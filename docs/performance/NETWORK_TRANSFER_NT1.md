# NT1 — Medición de Network Transfer (2026-12-21)

Primera etapa del plan para reducir el Network Transfer de Neon. Sólo agrega medición: no cambia lógica, frecuencias, cachés, alertas ni el fichador.

## Por qué

Hasta el 21-12, el ciclo de diciembre de Neon marcaba 2,76 GB en production y 0,95 GB en development, con una base de ~52 MB. `pg_stat_statements` no está habilitada, y el plan no da consumo por hora. Por eso no había forma de atribuir el volumen a una consulta, un endpoint o un proceso automático. La auditoría NT0 apuntó al tick de mantenimiento, que corre cada 60 s y carga la configuración de rotación completa. NT1 lo mide.

## Qué mide

`backend/src/shared/observability/networkTransferMetrics.ts`, desde la extensión de Prisma (`shared/prisma/client.ts`):

- **Qué consultas**: todas las operaciones de modelo y las raw (`$queryRaw`, `$executeRaw`). La extensión pasó de `$allModels` a `$allOperations` de nivel superior. La guarda de tests, el presupuesto de la fichada (PERF-5A) y las métricas 14B.2 siguen aplicando sólo a operaciones de modelo, igual que antes.
- **Agrupación**: por alcance y operación, en memoria. Cada alcance acumula ejecuciones y duración. Cada operación acumula:
  - llamadas, duración y duración máxima;
  - filas de primer nivel;
  - tamaño estimado, muestreado y extrapolado.
- **Alcances**:
  - un request HTTP: `http GET /api/time-entries/attendance`, con el patrón de la ruta registrada;
  - el tick y cada uno de sus pasos: `maintenance > checkMissingExpectedEntries`;
  - el worker de post-proceso y cada paso: `postprocess.worker > step.entryEvaluation`. El tick y el worker abren un alcance raíz, así que un lote que una fichada adelanta con `setImmediate` nunca queda atribuido a ese request;
  - la carga de rotaciones: `… > rotation.loadConfiguration`.

  Los alcances anidados se componen con ` > `.
- **Tamaño estimado contra tráfico real**:
  - La estimación es lo que pesaría el resultado ya decodificado como JSON, más los bytes de los binarios.
  - No incluye el protocolo de PostgreSQL, TLS, los metadatos de columnas, BEGIN/COMMIT ni lo enviado al servidor.
  - La prueba reproducible mide el tráfico real con un proxy TCP. En esta etapa, el tráfico real fue 1,13 veces la estimación.

## Privacidad y costo

- **Privacidad**:
  - No se guardan SQL, argumentos, resultados ni IDs.
  - La etiqueta HTTP sale sólo de patrones registrados: el montaje del router, con sus parámetros como `:employeeId`, más `req.route.path`. Nunca sale de la URL recibida.
  - Express 4 no guarda el texto del montaje, así que el patrón se reconstruye desde la RegExp que generó al registrarlo. La URL recibida sólo decide qué montaje coincide.
  - Una forma no reconocida (por ejemplo, un montaje con RegExp) o un carácter fuera de `[A-Za-z0-9_-./:]` da la etiqueta fija.
  - `req.route` se captura al asignarse, porque al propagar un error Express restaura `baseUrl`.
  - Sin ruta coincidente, la etiqueta es fija: `http <método> (unmatched)`. Ahí entran los 404 y los requests cortados antes de la ruta (401, rate limit), y no agregan alcances.
  - Mientras dura el request, sus consultas se acumulan aparte y se vuelcan con la etiqueta al terminar.
  - El request termina con `finish`, o con `close` si el cliente cortó antes; sólo cuenta el primero de los dos. Las consultas que terminan después de un corte se registran igual con esa etiqueta.
  - Hay tests que verifican que ni los segmentos escritos por el usuario ni los valores de los resultados aparecen en el snapshot.
- **Nada se persiste en la base**. Sale por stdout como `network_transfer_metrics`, en ventanas que se reinician en cada reporte.
- **Memoria acotada**: hasta 300 alcances y 100 operaciones por alcance; lo que excede va a `(other)`.
- **Estimación acotada**: recorre como máximo 500 000 nodos por resultado y, si se corta, lo reporta como truncado. El tope se controla antes de leer cada hijo, así que una colección enorme nunca se copia a la pila. Las claves se recorren con `for…in`, sin materializarlas.
- **Apagada**: la extensión sólo evalúa un booleano y no crea contexto de AsyncLocalStorage.

## Uso

| Variable | Defecto | |
|---|---|---|
| `NETWORK_TRANSFER_METRICS_ENABLED` | `false` | Activa la medición. |
| `NETWORK_TRANSFER_METRICS_SAMPLE_RATE` | `0.2` | p > 0: se estima el tamaño de una de cada k = 1/p llamadas (redondeado) de cada operación. Conteo, filas y duración se registran siempre. |

## Muestreo e incertidumbre

- **Muestreo sistemático**: por alcance y operación se mide una de cada k llamadas, empezando en un desfase al azar entre 0 y k−1. Cada medición pesa k (Horvitz-Thompson), así que cada llamada tiene probabilidad 1/k de medirse y el total estimado no tiene sesgo, tampoco para las operaciones infrecuentes.
- **Por qué no una moneda por llamada**: daba el mismo valor esperado con más varianza. En la prueba, al 0,2, las tres corridas dieron 471–757 KB contra 685 KB reales; con el muestreo sistemático dieron 685 451 B en las tres.
- **Exactas y estimadas**: una operación es `exact` sólo si todas sus llamadas se midieron con peso 1, es decir, con p = 1. Con p < 1, aunque se haya medido la única llamada, es una estimación ponderada: vale k veces lo medido y nunca se presenta como exacta.
- **Operaciones infrecuentes**: una operación con menos de k llamadas en la ventana puede no medirse; promediando ventanas su aporte es el correcto. Una estimación con menos de 5 muestras se marca `lowConfidence`, y el snapshot cuenta esas operaciones por alcance.
- **Mediciones cortas**: para pruebas controladas conviene p = 1 (~1 % de costo). Para mediciones largas, p = 0,2.
- **Sesgo posible**: sólo si el tamaño de los resultados se repite con un período exactamente k. No se vio en el dominio.
| `NETWORK_TRANSFER_METRICS_REPORT_INTERVAL_MS` | `900000` | Intervalo del log; `0` lo desactiva. |

## Prueba reproducible

`backend/scripts/network-transfer/benchmark.mts` corre sólo contra PostgreSQL local, en una base `nt_bench*`:

```bash
createdb nt_bench
DATABASE_URL=postgresql://<user>@localhost:5432/nt_bench npx tsx scripts/ci/migrate-clean-database.ts
NT_BENCH_DATABASE_URL=postgresql://<user>@localhost:5432/nt_bench NT_BENCH_WORKDIR=<dir fuera del repo> \
  node --expose-gc --import tsx scripts/network-transfer/benchmark.mts --seed --label=antes-nt2
# Corridas siguientes, sin --seed y con otra etiqueta.
```

- **Datos**: siembra sintética, con legajos `NTB-*`, que reproduce la forma de producción al 21-12: 142 empleados, 29 plantillas, 30 asignaciones fijas, 7 rotaciones (8 versiones, 630 días, 525 bloques) y 100 miembros.
- **Reloj**: fijo, miércoles 16-12 a las 13:00 ART, más el tiempo real transcurrido.
- **Fases**: 2 ticks de calentamiento y luego 20 ticks en cada una de estas fases: medición apagada, muestreo 1, muestreo 0,2 y apagada otra vez (para ver la deriva). Además, 20 cargas aisladas de rotación.
- **Resultado**: JSON en `<workdir>/results/` con el tráfico real, la estimación, consultas, CPU, p50 y p95, memoria y el snapshot por alcance.
- **Corridas inválidas**: el tick captura sus errores y sólo los loguea. La prueba captura los `console.error` de cada tick, incluido el calentamiento. Si aparece alguno, aborta, escribe `INVALID-<label>-<fecha>.json` con los nombres de evento y sale con 1. Nunca deja un informe parcial que parezca válido.

## Línea de base (pre-development `db8d907`, 3 corridas)

| Medición | Por ejecución |
|---|---:|
| Tick completo: tráfico real servidor→backend | **771 640 B** (idéntico en las 3 corridas) |
| Tick completo: consultas | 33 |
| `rotation.loadConfiguration`, una carga: tráfico real | **365 271 B** |
| Cargas de rotación por tick | 2 (hoy y ayer, en `checkMissingExpectedEntries`) → 624,5 KB estimados, **~95 % del tick** |
| `ShiftAssignment.findMany` (con `include: { shiftTemplate: true }`) | 38,3 KB estimados |
| Resto del tick (11 pasos) | < 5 KB |
| Tráfico real / estimación | 1,13 (tick) · 1,14 (rotación) |

Dentro de la carga de rotación, `ShiftRotation.findMany` (días y bloques anidados) pesa 290 KB y `ShiftRotationCrewMember.findMany`, 22 KB. La rotación de mayor volumen está `INACTIVO` y se carga igual (ver NT3).

A 1 tick por minuto son ~45 MB por hora con el backend despierto. Production promedió ~22 MB por hora de cómputo activo de Neon. Las dos cifras no son comparables directamente:

- la siembra es sintética;
- el tiempo activo de Neon no coincide con el tiempo despierto del backend.

La prueba sirve para comparar antes y después con el mismo volumen, no para proyectar la factura.

## Sobrecarga de la instrumentación

| | Tiempo propio por tick | CPU por tick (apagada → encendida) | p50 por tick |
|---|---:|---:|---:|
| Muestreo 1 | 0,52–0,55 ms (~1 %) | 35,4–36,9 → 34,2–36,8 ms | 46,9–50,7 → 47,0–48,7 ms |
| Muestreo 0,2 | 0,10–0,14 ms (~0,2 %) | → 33,0–34,2 ms | → 46,3–47,2 ms |

Las diferencias de CPU, latencia y memoria quedan dentro de la variación entre corridas.

## Después de corregir la revisión de Codex (3 corridas)

| | Línea de base | Con las correcciones |
|---|---:|---:|
| Tick: tráfico real | 771 640 B | 771 640 B |
| Carga de rotación: tráfico real | 365 271 B | 365 271 B |
| Tick p50 (apagada) | 46,9–50,7 ms | 47,8–49,2 ms |
| Tiempo propio por tick, muestreo 1 | 0,52–0,55 ms | 0,50–0,52 ms |
| Tiempo propio por tick, muestreo 0,2 | 0,10–0,14 ms | 0,12–0,14 ms |
| Estimación del tick al 0,2 (real estimado: 685 451 B) | 684 401–686 921 B* | 685 451 B en las 3 |
| Después de la 2.ª revisión: tráfico del tick / de la rotación | | 772 344–772 388 B / 365 271 B |
| Después de la 2.ª revisión: tiempo propio por tick (muestreo 1 / 0,2) | | 0,68–0,69 / 0,16 ms (~1,4 % / 0,3 %) |

\* La línea de base usaba un extrapolador con sesgo para las operaciones infrecuentes.

## Límites

- **Fichada y endpoints**: la prueba no mide el camino de la fichada ni los endpoints. En esos casos la evidencia sale de activar la medición en un entorno con uso real.
- **Bytes reales por consulta**: el proxy da bytes reales por fase, no por consulta. Para atribuir bytes exactos por sentencia haría falta `pg_stat_statements`, que no se habilitó.

## Criterio para NT2 y NT3

Correr la prueba con la misma base y las mismas fases. Comparar `wireBytesToClientPerRun` del tick y de la carga de rotación, `queriesPerRun` y la latencia. Además, las suites de integración de falta de ingreso, rotaciones y simulación de planta deben dar el mismo resultado funcional.
