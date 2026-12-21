# NT3 — Carga acotada de rotaciones

Rama `feat/network-transfer-optimization`, sobre NT2 (`281ea08`). Sin cambios de esquema, Neon, frecuencias ni caché entre ciclos.

## Cambio

`loadRotationConfiguration` (`rotationPlan.loader.ts`) devuelve el mismo contrato (`RotationConfiguration<LoadedRotationTemplate>`), pero trae sólo lo que `resolveRotationDayPlan` puede leer en `[fromKey, toKey]`.

| Consulta | NT2 | NT3 |
|---|---|---|
| Membresías vigentes | igual | igual |
| Rotaciones + equipos + versiones del rango | con todos los días, bloques y plantilla completa anidada en cada bloque (`join`) | sin días (`join`) |
| Días + bloques | — | sólo las celdas (versión, equipo con miembros, semana del ciclo, día de semana) alcanzables desde el rango (`reachableDayCells`); bloques con `shiftTemplateId` |
| Plantillas | repetidas por bloque | una vez por id; los bloques comparten el mismo objeto |

Detalle de `reachableDayCells`:
- Recorre a lo sumo un ciclo por (versión, equipo).
- Si el rango cubre el ciclo completo, pide `{ versionId, crewId }` sin enumerar celdas. Así los rangos largos (vista previa, descansos) no generan listas grandes.
- Sólo recorta por datos estructurales: equipos con miembros cargados, vigencia de la versión, y ciclo o ancla inválidos (en ese caso el resolver no lee días). Esos datos ningún consumidor los altera.
- **No** recorta por estado de rotación ni de equipo. La vista previa de una rotación INACTIVA la simula ACTIVA sobre esta misma configuración (`shiftExpectedPreview.service.ts`, `simulatedContext`). La integración `shiftRotationAdmin` detectó este caso en una primera versión que sí recortaba por estado; ahora lo cubren los tests diferenciales.

Se revisaron todos los consumidores:
- `expectedWorkday` (contexto de jornada, grilla y vista previa);
- `rotationObligation.service` (obligaciones, faltas, descansos, fichador);
- `holidayConvocationSchedule`;
- `shiftRotationTransitions` (validación de altas y bajas de miembros).

Todos resuelven sólo fechas dentro del rango que cargan, a través de `resolveRotationDayPlan`. Los lectores tipados (`WorkdayContextReader`, `RotationObligationReader`) suman `shiftRotationDay` y `shiftTemplate`.

## Equivalencia

| Prueba | Resultado |
|---|---|
| Diferencial aleatorio en memoria (`rotationPlan.loader.equivalence.test.ts`): 300 configuraciones × 8 rangos (de 1 a 120 días, cruzando fin de año) | Plan idéntico para cada empleado y fecha (más de 100.000 comparaciones), también con rotaciones y equipos simulados ACTIVOS. La muestra cubre SHIFTS, REST, CONTINUATION, NO_DAY_ROW, CREW_INACTIVE, INVALID_VERSION, NO_VERSION_IN_EFFECT, TEMPLATE_UNAVAILABLE, MULTIPLE_VERSIONS, MULTIPLE_MEMBERSHIPS, OVERLAPPING_BLOCKS y nocturnos. Mutaciones de control (día de semana corrido, ciclo truncado, recorte por estado): el test falla. |
| Diferencial contra PostgreSQL (`scripts/network-transfer/rotationLoaderEquivalence.mts`): consulta de NT2 contra NT3, 392 rangos (1, 2, 3, 7, 30 y 90 días) | `nt_bench`: 150.200 comparaciones idénticas. `nt_bench_edge`: 147.796 comparaciones idénticas. |
| Obligaciones de falta de ingreso (`equivalence.mts`), 42 fechas | `nt_bench`: idénticas a NT1 (`eq-before`) y a NT2 (`eq-after3`). `nt_bench_edge`: idénticas a la referencia generada con el cargador de NT2. |

Cambios aplicados al clon local `nt_bench_edge`:
- todas las rotaciones ACTIVAS;
- un equipo INACTIVO;
- ciclo distinto por equipo;
- días borrados;
- una plantilla INACTIVA;
- membresías que terminan a mitad de mes.

Planes obtenidos en `nt_bench_edge`: SHIFTS, REST, NO_DAY_ROW, CREW_INACTIVE y TEMPLATE_UNAVAILABLE. Las restricciones de la base impiden anclas que no sean lunes, ciclos inválidos y versiones o membresías superpuestas; esos casos los cubre el diferencial en memoria.

**Hallazgo preexistente, no causado por NT3:** el orden de los candidatos no es determinista. Las membresías y asignaciones se consultan sin ORDER BY, y dos corridas del mismo código pueden devolverlos en distinto orden. El verificador ahora los compara como multiconjunto (`canonical` en `equivalenceIo.ts`, con tests). No se cambió el servicio.

## Benchmark (`nt_bench`, 20 ticks por fase, mediana de 3 corridas válidas)

| Por tick | NT1 | NT2 | NT3 | vs NT1 | vs NT2 |
|---|---:|---:|---:|---:|---:|
| Bytes reales servidor→cliente | 771.640 | 391.449 | **69.199** | **−91,0 %** | **−82,3 %** |
| Bytes reales cliente→servidor | 46.068 | 32.712 | 37.104 | −19,5 % | +13,4 % |
| Consultas | 33 | 27 | 29 | −12 % | +2 |
| Latencia p50 (local) | 47,2 ms | 27,4 ms | 19,6 ms | −58,5 % | −28,5 % |
| Latencia p95 (local) | 51,1 ms | 30,8 ms | 23,3 ms | −54,4 % | −24,4 % |

Carga aislada de rotaciones:
- 365.271 → 35.192 B reales (**−90,4 %**);
- 2 → 4 consultas;
- p50 de 17,4 → 5,3 ms.

Desglose estimado por carga: membresías 22,5 KB (sin cambio, ahora es la consulta más grande), días 18,1 KB, rotaciones y versiones 6,2 KB, plantillas 4,5 KB.

Contrapartidas:
- **Consultas:** +2 por carga de rotaciones. En Neon cada una suma un viaje de red. En local la latencia total igual baja, porque se transfiere y se deserializa 10 veces menos.
- **Bytes enviados:** el texto de la consulta con la lista de celdas suma unos 4 KB por carga en sentido cliente→servidor. Es ingreso, no egreso.

Proyección (un tick cada 60 s): unos 322 KB menos por tick frente a NT2, o sea ≈ **0,46 GB/día** adicionales; ≈ **1,0 GB/día** (≈ 30 GB/mes) frente a NT1. Se mide con datos con la forma de producción; el valor real depende del volumen.

## Validación

- `tsc --noEmit`: limpio.
- Suite unitaria: 5138 tests, todos pasan. Incluye los nuevos tests del cargador (forma de las consultas, plantillas compartidas, rotación INACTIVA, sin versiones) y el diferencial.
- Integración contra PostgreSQL local, en bases propias eliminadas al terminar: 13 suites, 335 tests, todos pasan. Son rotationAttendance, rotationClock, plantaSimulation, shiftRotationAdmin, holidayDefaultConvocation, unscheduledShift, shiftGroupScope, userSupervision, employeeNotificationRecipients, clockPunchPostProcess, clockPunchPerf, clockDeviceMaintenance y manualBreakdownLatency.

## Revisión de Codex (adicional, autorizada para NT3)

Dos hallazgos P2, ambos corregidos con tests de regresión:

- **Agrupación cuadrática de días por versión.** Ahora es `groupByVersion`: O(N), con un arreglo por versión y `push`. El test agrupa 100.000 filas en menos de 250 ms; con la versión cuadrática reintroducida tarda 8,1 s y falla.
- **Verificador diferencial que daba éxito sin comparar nada.** `assertCompared` lo impide: con una base migrada vacía, el script responde `NT3_EQ_EMPTY` y termina con exit 1.

Después de las correcciones se repitieron todas las validaciones:
- typecheck;
- suite unitaria (5138);
- las 13 integraciones (335 tests);
- los diferenciales en `nt_bench` y `nt_bench_edge`;
- la equivalencia contra NT1 y NT2;
- el benchmark (`nt3fix-r1..3`).

El benchmark se mantiene: 69.199 B por tick (−91,0 % frente a NT1, −82,3 % frente a NT2), 29 consultas y p50 de 19,7 ms.

## Pendiente (fuera de NT3)

- La consulta de membresías (22,5 KB) es ahora la mayor de la carga.
- Orden no determinista de los candidatos (preexistente).
- N+1 de régimen en `expireOpenWorkShifts` (de NT2).
