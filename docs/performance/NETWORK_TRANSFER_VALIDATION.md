# Network Transfer — validación integral de NT1, NT2 y NT3 antes de integrar

Fecha: 2026-12-21. Rama `feat/network-transfer-optimization` (local, sin remoto). NT4 y NT5 quedan en pausa.

## Estado de la rama

| Commit | Fase |
|---|---|
| `16dfb96` | NT1 — medición de transferencia por endpoint, worker y job (desactivada por defecto) |
| `281ea08` | NT2 — mantenimiento automático: una carga de rotaciones por ciclo, `select` acotados, sin N+1 de alertas |
| `82b8b04` | NT3 — carga acotada de rotaciones (celdas alcanzables, plantillas por id) |

- Working tree limpio antes de esta validación.
- Diferencias contra `origin/pre-development` (base `db8d907`): 34 archivos, +2514/−141.
- `origin/pre-development` avanzó 2 commits (`8ecb104` y el merge `e826722`, exportación Finnegans). Sólo tocan `frontend/src/utils/finnegansExportFile*`; no hay archivos en común con la rama. `git merge-tree` contra `origin/pre-development`: sin conflictos.
- **Esquema y migraciones: sin cambios.** No hay diferencias en `backend/prisma/`. `check-migration-history.ts origin/pre-development` responde: "Ninguna migración existente cambió". `prisma validate` da OK.

## Controles de CI (job `backend` + job `database`)

| Control | Resultado |
|---|---|
| `prisma validate` | OK |
| `npm run typecheck` | OK |
| `npm run test` | 5138 tests, todos pasan (602 opt-in omitidos, como en CI) |
| `npm run build` (`tsc -p tsconfig.json`, salida a un directorio temporal) | OK, 667 archivos JS |
| Historial de migraciones | sin cambios en migraciones existentes |
| Migraciones sobre base limpia + 29 suites de integración de CI | **29/29 suites, 596/596 tests** |

Jobs `frontend` y `fichador`: la rama no toca `frontend/` ni `fichador/`, así que no se ejecutaron.

**`missingExitRowDate.integration`.** Estaba pendiente desde NT1 porque exige el nombre exacto `clock_it_ci_missing_exit_date`, y esa base ya existe en el PostgreSQL local de uso diario (no es de esta rama, no se tocó). Se resolvió con un clúster PostgreSQL descartable:
- `initdb` en un directorio temporal, puerto 5544, usuario `ci`;
- se aplicó el historial completo de migraciones y se clonaron las 29 bases con los nombres exactos de CI;
- se corrió la lista completa de suites de `.github/workflows/ci.yml`;
- al final se detuvo y se borró el clúster.

La suite pasó junto con las otras 28.

## Instrumentación desactivada por defecto

- `env.ts`: `NETWORK_TRANSFER_METRICS_ENABLED` tiene default `false`. Verificado en ejecución: sin la variable, `enabled=false`, `rate=0.2`, `interval=900000`.
- Apagada:
  - el middleware `networkTransferScope` sólo llama a `next()`;
  - `withTransferScope` y `withRootTransferScope` sólo ejecutan la operación;
  - `startNetworkTransferReporter` no arranca;
  - la extensión de Prisma no registra nada.
- Hay un test unitario de esto ("apagada, withTransferScope sólo ejecuta y no registra").
- `.env.example` documenta las tres variables comentadas.

## Resultados acumulados (benchmark local `nt_bench`, mediana de 3)

| Por tick de mantenimiento (60 s) | NT1 (base) | NT2 | NT3 |
|---|---:|---:|---:|
| Bytes reales servidor→cliente | 771.640 | 391.449 | **69.199 (−91,0 %)** |
| Consultas | 33 | 27 | 29 |
| Latencia p50 local | 47,2 ms | 27,4 ms | 19,7 ms |

Proyección: ≈ 1,0 GB/día menos de egreso. Datos con forma de producción, **no medidos en Neon todavía**. Detalle en `NETWORK_TRANSFER_NT1.md`, `NETWORK_TRANSFER_NT2.md` y `NETWORK_TRANSFER_NT3.md`.

## Procedimiento de medición en Development

Objetivo: comparar Network Transfer y latencia reales del backend de Development (Render, rama de Neon `development`) antes y después de NT2+NT3, con NT1 como instrumento en las dos ventanas. No necesita cambios en Neon: `pg_stat_statements` sigue sin habilitarse.

Requisitos:
- Despliegue manual de un SHA con CI verde (`docs/DEVOPS_DEPLOYMENT_STANDARDS.md`).
- `AUTOMATIC_JOBS_ENABLED` igual que hoy en Development.
- Sin otros despliegues ni cambios de configuración durante las ventanas.

1. **Integración** (requiere autorización): PR de la rama a la rama de integración que corresponda (`pre-development` → `development`, según `docs/GIT_WORKFLOW.md`), con CI verde.
2. **Ventana A, línea de base (24 h):**
   - desplegar en Development el SHA con **sólo NT1** (`16dfb96` o su equivalente integrado);
   - configurar `NETWORK_TRANSFER_METRICS_ENABLED=true`, `NETWORK_TRANSFER_METRICS_SAMPLE_RATE=0.2` y `NETWORK_TRANSFER_METRICS_REPORT_INTERVAL_MS=900000`.
3. **Ventana B (24 h, mismo día de la semana y franja de uso):** desplegar el SHA con **NT1+NT2+NT3** (`82b8b04` o equivalente), con las mismas variables.
4. **Datos a registrar en cada ventana:**
   - Neon Console → proyecto `gestion-personal` → rama `development` → Monitoring / Usage: *Network transfer* diario. La API de consumo devolvió 403 con el MCP de solo lectura, así que se lee en la consola.
   - Logs de Render: los reportes periódicos de NT1, cada 15 min (alcance, operación, llamadas, filas, bytes estimados, duración, `exact` y `lowConfidence`). Comparar sobre todo `maintenance > checkMissingExpectedEntries > rotation.loadConfiguration`, `maintenance > checkMissingOutRisk` y el total por tick.
   - Latencia: `durationMs` por alcance de los mismos reportes, y la latencia de endpoints que ya registra el backend.
   - Funcional: cantidad de incidentes de falta de ingreso y de alertas `POSIBLE_OLVIDO_SALIDA` creados por día. Deben ser coherentes entre ventanas para la misma dotación y fechas.
5. **Criterio de éxito:**
   - el egreso diario de la rama baja en forma consistente con unos 322–700 KB por tick;
   - la latencia por tick no empeora;
   - no hay errores nuevos en los logs;
   - no hay diferencias funcionales inexplicadas.
6. **Cierre:** `NETWORK_TRANSFER_METRICS_ENABLED=false` (o quitar la variable) y reiniciar. Documentar los números reales en este archivo.

Producción: sólo después de validar en Development, con su propio despliegue manual y la misma lectura de Neon. Hoy no está autorizado.

## Rollback

- **Sólo código, sin migraciones ni datos:** volver a desplegar el SHA anterior (despliegue manual en Render). No queda estado persistido de NT1; las métricas viven en memoria.
- **Apagar la medición sin redeploy de código:** `NETWORK_TRANSFER_METRICS_ENABLED=false` y reiniciar el servicio.
- **Revertir por fase:** `git revert 82b8b04` (NT3), luego `281ea08` (NT2), luego `16dfb96` (NT1), en ese orden. NT3 sólo toca el cargador y sus lectores; NT2, los servicios de mantenimiento. Cada revert deja un estado que pasó CI en esta validación.
- **Señales para hacer rollback:**
  - cambios en la cantidad de faltas de ingreso o alertas de olvido de salida que no se expliquen por la dotación;
  - errores `loadRotationConfiguration: plantilla … no encontrada`, que no deberían ocurrir por la FK con Restrict;
  - aumento de la latencia del tick o de endpoints de rotaciones y vista previa.

## Riesgos pendientes

- **No medido en Neon:** los ahorros son de benchmark local; falta la medición en Development de arriba.
- **Latencia en Neon:** NT3 suma 2 consultas por carga de rotaciones (4 en lugar de 2) y cada una cuesta un viaje de red. En local la latencia total baja, pero hay que confirmarlo con la latencia real de Development.
- **Bytes enviados:** el texto de la consulta con la lista de celdas suma ~4 KB de ingreso por carga, que no es egreso.
- **Orden no determinista de candidatos** (preexistente): membresías y asignaciones sin ORDER BY. NT2 y NT3 no lo cambian.
- **Pendientes fuera de alcance:** la consulta de membresías (≈22 KB por carga) y el N+1 de régimen en `expireOpenWorkShifts`. Quedan para NT4/NT5, en pausa.
- **Rama de integración:** la rama sale de `pre-development`, y `AGENTS.md` describe `development` como integración. Hay que confirmar el destino del PR.
