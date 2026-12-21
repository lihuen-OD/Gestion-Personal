# Network Transfer: validación integral definitiva de NT0 a NT5, antes de integrar

Fecha: 2026-12-21. Rama `feat/network-transfer-optimization`, solo local, sin remoto ni push.

## Estado de la rama

| Commit | Fase |
|---|---|
| `16dfb96` | NT1: medición de transferencia por endpoint, worker y job, desactivada por defecto |
| `281ea08` | NT2: mantenimiento automático. Una carga de rotaciones por ciclo, `select` acotados y sin N+1 de alertas |
| `82b8b04` | NT3: carga acotada de rotaciones (celdas alcanzables, plantillas por id) |
| `86014f3` | Documentación: primera validación integral (NT1–NT3) |
| `f2a3aa9` | NT4: membresías sin la relación `crew` y cierre automático en lote |
| `2a6142a` | NT5: revalidación de fotos de fichadas (ETag, 304 y caché solo en memoria) |
| este commit | Validación definitiva: conexión segura en todos los scripts de medición y esta documentación |

NT0 fue la auditoría de solo lectura y no tiene commit.

**Diferencias contra `origin/pre-development` (`e826722`, base `db8d907`):**
- 54 archivos antes de este commit, +4072/−182: `backend/src`, `backend/scripts`, `frontend/src`, `docs/performance` y `backend/.env.example` (solo las variables de NT1, comentadas).
- `origin/pre-development` avanzó 2 commits (`8ecb104` y el merge `e826722`, exportación Finnegans). Solo tocan `frontend/src/utils/finnegansExportFile*` y no comparten archivos con la rama. `git merge-tree` no da conflictos.

**Esquema y migraciones: sin cambios.**
- No hay diferencias en `backend/prisma/`.
- `check-migration-history.ts origin/pre-development` responde "Sin migraciones nuevas" y "Ninguna migración existente cambió".
- `prisma validate` da OK.
- Tampoco cambian dependencias (`package*.json`), workflows ni configuración de despliegue.

## Controles de CI (los 4 jobs de `.github/workflows/ci.yml`, ejecutados en local)

| Job | Control | Resultado |
|---|---|---|
| backend | `prisma validate` y `prisma generate` | OK |
| backend | `npm run typecheck` | OK |
| backend | `npm run test` | 5193 tests pasan (602 opt-in omitidos, como en CI) |
| backend | `npm run build` | OK |
| database | historial de migraciones contra `origin/pre-development` | sin cambios |
| database | migraciones sobre base limpia y las 29 suites de integración | **29/29 suites, 596/596 tests** |
| frontend | `npm run test` | 2103 tests pasan |
| frontend | `npm run typecheck:e2e` | OK |
| frontend | `npm run build` (incluye `tsc -b`) | OK |
| fichador | `npm run test` | 606 tests pasan |
| fichador | `npm run typecheck:e2e` | OK |
| fichador | `npm run build` (con el chequeo de aislamiento del bundle) | OK: «Aislamiento del fichador: OK» |

**Cómo se ejecutaron las integraciones.** Se usó un clúster PostgreSQL descartable, porque algunos nombres de base de CI ya existen en el PostgreSQL local de uso diario:
- `initdb` en un directorio temporal, puerto 5544;
- se aplicó el historial completo de migraciones y se clonaron las 29 bases con los nombres exactos de CI;
- se corrió la lista de suites del workflow;
- al final se detuvo y se borró el clúster.

Los jobs `frontend` y `fichador` se corrieron porque NT5 toca `frontend/`. El fichador no cambia, pero se verificó igual.

**Base usada.** Se validó `HEAD` de la rama, no el merge con `origin/pre-development`: no se hizo merge. Como los 2 commits nuevos de arriba no comparten archivos con la rama, conviene que el PR vuelva a correr CI sobre el resultado integrado.

## Instrumentación desactivada por defecto

- `env.ts`: `NETWORK_TRANSFER_METRICS_ENABLED` vale `false` por defecto. Lo verifiqué en ejecución: sin la variable, `env.NETWORK_TRANSFER_METRICS_ENABLED === false`.
- Con la medición apagada:
  - el middleware `networkTransferScope` solo llama a `next()`;
  - `withTransferScope` y `withRootTransferScope` solo ejecutan la operación;
  - el reporter no arranca;
  - la extensión de Prisma no registra nada.
- Hay un test unitario de este comportamiento ("apagada, withTransferScope sólo ejecuta y no registra").
- `.env.example` documenta las tres variables, comentadas.
- NT2 a NT5 no dependen de la medición: funcionan igual con NT1 apagada.

## Seguridad de las fotografías (NT5, verificada otra vez)

- **Permisos en cada vista.** El 304 se decide después de `requireAuth`, del rol y del alcance por empleado, y antes de tocar Object Storage. Lo verifican dos pruebas:
  - unitaria: sin acceso responde 404 aunque el ETag coincida;
  - benchmark sobre la base real: un Nivel 3 sin grupos que envía el ETag vigente recibe 10 × 404 con **0 GET** a Object Storage.
- **Sin caché pública ni en disco.** Toda respuesta de foto sigue en `Cache-Control: no-store`, y el benchmark lo exige en cada 200 y 304. El frontend guarda las fotos solo en la memoria de la pestaña: 20 fotos u 8 MB como máximo, con descarte LRU.
- **Aislamiento de sesiones.** Cerrar sesión, cambiar de cuenta o fallar el login abre una generación nueva: aborta las descargas pendientes y descarta toda respuesta tardía de la generación anterior, sea foto o error.
- **Revocación.** Un 401, 403 o 404 o un error de red descartan la copia, que nunca se muestra en su lugar.
- Pruebas que lo cubren:
  - backend: 7 de revalidación y permisos;
  - frontend: 11 del caché (sesiones, respuestas tardías, desalojo antes del 304, los dos límites y revocación) y 1 de concurrencia en Asistencia.
  Todas pasan en esta validación.

## Conexión segura de los scripts de medición (este commit)

La validación de NT5 (`benchDatabaseUrl.ts`) ahora rige en los 5 scripts. La URL se valida **antes de importar Prisma o conectarse**:
- solo `postgresql://`;
- host loopback;
- nunca una plantilla `*_tpl`;
- el único parámetro admitido es `schema=public`, así que se rechazan `host` (socket Unix), `hostaddr`, `port`, `service`, `options`, TLS y similares;
- la URL de Prisma se reconstruye desde cero, hacia el proxy o directa a la base validada, sin copiar parámetros.

Bases autorizadas por script:

| Script | Bases autorizadas |
|---|---|
| `benchmark.mts` (NT1), `equivalence.mts` (NT2), `rotationLoaderEquivalence.mts` (NT3) | `nt_bench`, `nt_bench_edge*`, `nt_bench_open*` |
| `expireEquivalence.mts` (NT4, escribe) | solo clones `nt_bench_open*` |
| `photoBenchmark.mts` (NT5, siembra) | exactamente `nt_bench_photo` |

- **Pruebas:** `networkTransferBenchUrl.test.ts` suma 30 tests. Cubren URLs inválidas, bases autorizadas y rechazadas por script (incluidas plantillas, bases de otro script y bases remotas), parámetros de destino con base autorizada, y la URL reconstruida directa y por proxy.
- **Verificación de punta a punta.** Los 5 scripts abortan con exit 1 ante `?host=/tmp`, `?hostaddr=…`, `?port=…`, una plantilla o la base de otro script, sin conectarse ni escribir resultados.
- **Resultados.** Con la validación nueva, los scripts reprodujeron los mismos resultados:
  - obligaciones: `nt_bench` idéntico a NT1 y `nt_bench_edge` idéntico a NT2 (42 fechas cada uno);
  - cargador de rotaciones: 150.200 y 147.796 comparaciones OK;
  - cierre automático: `NT4_EXPIRE_EQ_OK` contra la referencia de NT4;
  - benchmarks: los mismos bytes y consultas de NT4 y NT5 (tabla siguiente).

## Resultados acumulados (benchmarks locales; no medidos en Neon)

Mantenimiento automático, por tick (60 s), base con forma de producción (`nt_bench`):

| | NT1 (base) | NT2 | NT3 | NT4 (final) |
|---|---:|---:|---:|---:|
| Bytes reales servidor→cliente | 771.640 | 391.449 | 69.199 | **63.299 (−91,8 %)** |
| Consultas | 33 | 27 | 29 | 29 |
| Latencia p50 local | 47,2 ms | 27,4 ms | 19,7 ms | 18,6 ms |

- Con 80 jornadas abiertas (clon de `nt_bench_open_tpl`): de NT3 a NT4, 171.902 → 118.535 B por tick (−31 %), 49 → 31 consultas y p50 de 31,4 → 22,0 ms.
- **Proyección:** unos 1,0 GB/día menos de egreso de PostgreSQL, a 1440 ticks por día.

Fotos de fichadas (NT5), con Object Storage simulado (60 ms por GET) y 10 fotos de 110 KB:
- **Reapertura de una foto ya vista en la misma pestaña:**
  - Object Storage pasa de 112.640 B a 0;
  - la salida de Render pasa de 113.755 B a 1.072 B;
  - la latencia p50 pasa de unos 66 ms a unos 1,4 ms.
- **Primera vista:** sin cambios.
- **PostgreSQL:** unos 500 B por vista, sin cambios.
- **Sin ahorro por encima del límite del caché:** con 21 fotos reabiertas en el mismo orden, el desalojo deja todo igual que antes.

Detalle de cada fase en `NETWORK_TRANSFER_NT1.md` a `NETWORK_TRANSFER_NT5.md`.

## Procedimiento de medición en Development

**Objetivo:** comparar Network Transfer, Object Storage, salida de Render y latencia reales de Development (Render y rama de Neon `development`) antes y después de NT2–NT5. NT1 sirve como instrumento en las dos ventanas. No hace falta tocar Neon: `pg_stat_statements` sigue sin habilitarse.

**Requisitos:**
- despliegue manual de un SHA con CI verde (`docs/DEVOPS_DEPLOYMENT_STANDARDS.md`);
- `AUTOMATIC_JOBS_ENABLED` igual que hoy en Development;
- ningún otro despliegue ni cambio de configuración durante las ventanas.

**Pasos:**
1. **Integración** (requiere autorización): PR de la rama a la rama de integración que corresponda, según `docs/GIT_WORKFLOW.md`, con CI verde sobre el resultado integrado.
2. **Ventana A, línea de base (24 h):**
   - desplegar en Development el backend con **solo NT1** (`16dfb96` o su equivalente integrado);
   - mantener el frontend previo a NT5;
   - configurar `NETWORK_TRANSFER_METRICS_ENABLED=true`, `NETWORK_TRANSFER_METRICS_SAMPLE_RATE=0.2` y `NETWORK_TRANSFER_METRICS_REPORT_INTERVAL_MS=900000`.
3. **Ventana B (24 h, mismo día de la semana y misma franja de uso):**
   - desplegar el backend y el frontend con **NT1–NT5** (el `HEAD` integrado);
   - usar las mismas variables que en la ventana A.
4. **Datos a registrar en cada ventana:**
   - **PostgreSQL:** en Neon Console, proyecto `gestion-personal`, rama `development`, Monitoring / Usage: *Network transfer* diario. La API de consumo respondió 403 con el MCP de solo lectura, así que se lee en la consola.
   - **Object Storage:** en Neon Console, el uso de Object Storage (pedidos y transferencia), si está disponible en el plan. Si no, se toma solo la salida de Render.
   - **Render:** en el dashboard del servicio backend, *Bandwidth* (salida) diario.
   - **NT1:** los reportes cada 15 min en los logs de Render. Comparar sobre todo:
     - `maintenance > checkMissingExpectedEntries > rotation.loadConfiguration`;
     - `maintenance > checkMissingOutRisk` (incluye `expireOpenWorkShifts`);
     - el total por tick;
     - el alcance del endpoint `GET /time-entries/attendance/punches/:id/photo`.
   - **Fotos, prueba manual en la ventana B:** en DevTools, abrir la misma foto dos veces. La segunda vez debe responder `304`, con 1 KB aproximadamente y `Cache-Control: no-store`. Después de cerrar sesión, la primera apertura vuelve a ser un `200` completo.
   - **Latencia:** `durationMs` por alcance en los reportes de NT1 y la latencia de endpoints que ya registra el backend.
   - **Funcional:** incidentes de falta de ingreso, alertas `POSIBLE_OLVIDO_SALIDA` y cierres automáticos creados por día. Deben ser coherentes entre ventanas para la misma dotación.
5. **Criterio de éxito:**
   - el egreso diario de PostgreSQL baja en forma consistente con unos 700 KB por tick;
   - la latencia por tick no empeora;
   - las reaperturas de fotos responden 304;
   - no hay errores nuevos ni diferencias funcionales inexplicadas.
6. **Cierre:** volver a `NETWORK_TRANSFER_METRICS_ENABLED=false` (o quitar la variable), reiniciar y documentar acá los números reales.

**Producción:** solo después de validar en Development, con su propio despliegue manual y la misma lectura. Hoy no está autorizado.

## Rollback

- **Solo código, sin migraciones ni datos:** volver a desplegar el SHA anterior en Render (backend) y en el hosting del frontend. No queda estado persistido: las métricas de NT1 y las fotos de NT5 viven en memoria.
- **Apagar la medición sin redeploy:** `NETWORK_TRANSFER_METRICS_ENABLED=false` y reiniciar.
- **Revertir por fase**, en este orden: `git revert` del commit de esta validación (solo scripts y documentación), luego `2a6142a` (NT5), `f2a3aa9` (NT4), `82b8b04` (NT3), `281ea08` (NT2) y `16dfb96` (NT1).
  - NT5 toca el endpoint de la foto y la página de Asistencia.
  - NT4 y NT2 tocan los servicios de mantenimiento.
  - NT3 toca el cargador de rotaciones.
- **NT5 admite cualquier orden de despliegue entre backend y frontend:**
  - un frontend con NT5 frente a un backend sin NT5 no recibe ETag y descarga como antes;
  - un backend con NT5 frente a un frontend sin NT5 no recibe `If-None-Match` y responde 200 como antes.
- **Señales para hacer rollback:**
  - cambios en faltas de ingreso, alertas de olvido de salida o cierres automáticos que la dotación no explique;
  - errores `loadRotationConfiguration: plantilla … no encontrada` o `rotationIdOf` (no deberían ocurrir por las FK con Restrict);
  - fotos que no abren o que se muestran después de cerrar sesión;
  - aumento de la latencia del tick o de los endpoints de rotaciones y vista previa.

## Riesgos pendientes

- **No medido en Neon:** todos los ahorros vienen de benchmarks locales; falta la medición en Development descrita arriba.
- **Latencia en Neon:** NT3 suma consultas por carga de rotaciones, y cada una cuesta un viaje de red. En local la latencia total baja, pero hay que confirmarlo en Development.
- **NT5 depende del uso:** solo ahorra en reaperturas dentro de la misma pestaña, hasta 20 fotos u 8 MB. No hay datos de producción de esa frecuencia.
- **Orden no determinista de candidatos** (preexistente): membresías y asignaciones sin `ORDER BY`. NT2 a NT4 no lo cambian.
- **Evaluado y no implementado** (sin mediciones reales o por seguridad):
  - frecuencia y TTL de Asistencia, coordinación de pestañas y polling del worker (ver NT4);
  - URLs prefirmadas, caché HTTP o persistente de fotos y caché de fotos en el backend (ver NT5).
- **Preexistente, fuera de alcance:** CORS no expone `Content-Disposition`, así que en producción el modal se titula «Foto de fichada» en lugar del nombre del archivo. No se corrige, por indicación expresa.
- **Rama de integración:** la rama sale de `pre-development`, y `AGENTS.md` describe `development` como integración. Hay que confirmar el destino del PR.
