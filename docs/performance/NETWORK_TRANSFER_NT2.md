# NT2 — Optimización del mantenimiento automático

Rama `feat/network-transfer-optimization`, sobre NT1 (`16dfb96`). Sin cambios de esquema, Neon, frecuencias ni caché entre ciclos.

## Cambios

| Área | Antes | Después |
|---|---|---|
| `checkMissingExpectedEntries` (rotaciones) | Dos cargas completas de configuración de rotaciones por tick: hoy (`resolveWorkObligationCandidates`) y ayer (`resolveRotationBlockCandidates`) | Una sola `resolveRotationObligations({ dateKeys: [ayer, hoy] })` por ciclo (`resolveMissingEntryInputs`), proyectada por fecha con `projectRotationObligations`. Vive sólo dentro de la llamada; no hay caché entre ciclos. |
| Turnos fijos (`shiftAssignment.findMany`) | `include: { shiftTemplate: true }` (todas las columnas) | `select` de los campos que usan las reglas (`shiftTemplateLikeSelect` + `controlsDailyAbsence`), validado en tipos contra `ShiftTemplateLike`. |
| `checkMissingOutRisk` | `workShift.findMany` con `include` completo + un `shiftAlert.findUnique` por jornada en riesgo (N+1) | `select` mínimo + un único `shiftAlert.findMany` (sólo si hay jornadas MISSING_OUT). La creación sigue usando `createShiftAlertIfAbsent` (atómica), así que la deduplicación concurrente no cambia. |

La resolución de rotaciones es por (empleado, fecha): `resolveRotationDayPlan` filtra membresías y versiones con `isInEffect` por fecha. Por eso proyectar una carga de dos fechas sobre una fecha da el mismo resultado que cargar esa fecha sola. El prefetch sólo se usa sin filtro `onlyEmployeeIds`.

## Equivalencia funcional

`scripts/network-transfer/equivalence.mts` toma un snapshot de los candidatos de obligación de hoy y de los bloques de rotación de ayer para cada fecha, y lo compara contra otro snapshot. Lee la referencia antes de escribir y rechaza `--out`/`--compare` que identifiquen el mismo archivo, aunque sea por una ruta relativa o un enlace simbólico (`equivalenceIo.ts`). Recorre las fechas con `nextCalendarDateKey`.

- Base `nt_bench` (forma de producción: 142 empleados, 30 asignaciones fijas, 7 rotaciones, 525 bloques, 100 miembros), del 2026-11-20 al 2026-12-31.
- Antes vs después: **`NT_EQ_OK 42 fechas idénticas`** (repetido tras la revisión de Codex). Son 1102 candidatos de hoy (900 fijos y 202 de rotación) y 197 de ayer.

## Benchmark (NT1, 20 ticks por fase, mediana de 3 corridas)

Línea base: NT1 final (`fix3-r1..3`). NT2: `nt2-r1..3`. Todas las corridas son válidas (no hubo fallas de pasos).

| Métrica por tick | NT1 | NT2 | Ahorro |
|---|---:|---:|---:|
| Bytes reales servidor→cliente (`tick:off`) | 772,344 | 392,227 | **−49.2 %** |
| Bytes reales servidor→cliente (`tick:on@1`) | 771,640 | 391,449 | **−49.3 %** |
| Bytes reales cliente→servidor (`tick:on@1`) | 46,068 | 32,712 | −29.0 % |
| Bytes estimados de resultados | 685,451 | 344,460 | −49.7 % |
| Consultas | 33 | 27 | −18.2 % |
| Latencia p50 (`tick:off`) | 48.8 ms | 28.8 ms | −41.0 % |
| Latencia p95 (`tick:off`) | 60.5 ms | 40.2 ms | −33.6 % |
| CPU del proceso | 36.7 ms | 23.2 ms | −36.9 % |

Desglose:
- Cargas de rotaciones: 2 → 1 por tick (−319,743 B estimados). Una carga aislada sigue igual: 365,271 B reales, 2 consultas.
- `ShiftAssignment.findMany`: 39,181 → 17,941 B estimados (−54 %).
- −4 consultas auxiliares (régimen, franco, regla de doble hora, feriado): ahora se resuelven una vez para ambas fechas.
- `checkMissingOutRisk`: el benchmark no tiene jornadas abiertas en riesgo, así que no mide esta mejora. Con N jornadas en riesgo pasa de N lecturas de alerta a 1, lo que está cubierto por un test unitario.

A escala: un tick cada 60 s ahorra unos 380 KB × 1440 ≈ **0.55 GB/día** de egreso, unos **16 GB/mes**. Es una proyección con datos con la forma de producción; el valor real depende del volumen y de si cada tick ejecuta el paso completo.

## Validación

- `tsc --noEmit`: limpio.
- Suite unitaria: 5128 tests, todos pasan. Se actualizaron los mocks para las formas nuevas de consulta y se agregaron tests de regresión:
  - una sola carga de rotaciones compartida (`missingEntry.rotation.test.ts`);
  - `projectRotationObligations` (`workObligation.service.test.ts`);
  - una sola lectura de alertas, omisión de las ya alertadas, `select` mínimo y ninguna lectura sin jornadas en riesgo (`openShiftMonitor.service.test.ts`);
  - forma del `select` de asignaciones (A8 en `shiftBehavior.characterization.test.ts`);
  - la referencia del verificador nunca se pisa y el recorrido de fechas es correcto (`networkTransferEquivalence.test.ts`).
- Revisión de Codex (3.ª del cupo): un P2 (el snapshot podía pisar la referencia) y un P3 (aritmética de fechas propia), ambos corregidos. El benchmark repetido después de las correcciones (`nt2fix-r1..3`) dio −49,3 % de bytes, 27 consultas y p50 27,4 ms.
- Integración contra PostgreSQL local, bases propias que se eliminaron al terminar: 10 suites, 219 tests, todos pasan. Son rotationAttendance, rotationClock, plantaSimulation, shiftRotationAdmin, holidayDefaultConvocation, unscheduledShift, clockPunchPostProcess, clockPunchPerf, clockDeviceMaintenance y manualBreakdownLatency.

## Pendiente (fuera de NT2)

- `expireOpenWorkShifts`: consulta de régimen por jornada que supera el límite (N+1). Ocurre poco.
