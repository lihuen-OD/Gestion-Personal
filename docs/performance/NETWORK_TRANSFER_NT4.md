# NT4 — Frecuencias, caché y consultas pendientes

Rama `feat/network-transfer-optimization`, sobre NT3 (`82b8b04`) y la validación (`86014f3`). Sin cambios de esquema, Neon, frecuencias, TTL ni reglas funcionales.

## Implementado

### 1. Consulta de membresías de rotaciones (`rotationPlan.loader.ts`)

Antes, cada fila traía `crew: { rotationId }`. Con `relationJoins`, eso son un `LEFT JOIN LATERAL` y un JSON por fila, más el `id` implícito que Prisma agrega para la relación. Ahora la fila trae sólo `employeeId, crewId, effectiveFrom, effectiveTo`. La rotación de cada membresía sale de `crews` de la consulta de rotaciones, que pasa a filtrar por `crews: { some: { id: { in: crewIdsDeMiembros } } }`. Cada equipo pertenece a exactamente una rotación (FK obligatoria). Mismo contrato y la misma cantidad de consultas.

### 2. Cierre automático de jornadas excedidas (`timeEntries.repository.ts`, `expireOpenWorkShifts`)

| Antes (por tick de 60 s) | NT4 |
|---|---|
| `WorkShift.findMany` con la fila completa de hasta 100 jornadas abiertas (incluye `templateRulesSnapshot`) y el concepto completo | `select` de las 6 columnas que usa el cierre. Mismo filtro, orden y tope. |
| `resolveActiveWorkRegime` por cada jornada excedida (N consultas) | Una sola `resolveActiveWorkRegimesForDate(fecha, legajos)`, con el mismo criterio de vigencia y desempate (`effectiveFrom desc`, el primero por persona). La fecha de referencia es la misma porque se calcula con el mismo `now`. |
| `flagOpenShiftOverflowForReview` por cada jornada ALERT_ONLY, con su `findUnique` de la alerta | Una lectura (`findMany`, sólo `workShiftId`) de las alertas ya existentes. Sólo se llama a `flagOpenShiftOverflowForReview` para las que no tienen alerta, y esa función sigue verificando y creando de a una. |
| `employeeHourConcept.findFirst` por cada jornada vencida sin concepto | Un `findMany` por los legajos sin repetir; el primero por persona, como el `findFirst` (sin orden explícito, igual que antes). |

Se agregó un filtro opcional de empleados a `findActiveEmployeeWorkRegimesForDate` y `resolveActiveWorkRegimesForDate`. Sin el filtro, se comportan igual que antes.

## Evaluado y NO implementado

Cada uno de estos cambios sacrificaría actualidad o velocidad, o tiene un beneficio marginal.

| Tema | Hallazgo | Decisión |
|---|---|---|
| **Asistencia: refresco y caché** | La página refresca cada 15 s, sólo con la pestaña visible, con `networkFirst`. La caché del backend (`attendanceSummaryCache`) dura 10 s y su clave es por usuario y URL (el resumen depende del alcance del usuario). Como el TTL (10 s) es menor que el refresco (15 s), cada refresco de un mismo usuario va a la base; la caché sólo sirve para pestañas simultáneas y para el doble montaje. El mantenimiento automático (vencimientos, faltas) **no** invalida esa caché: hoy la frescura de esos cambios depende del TTL. El riesgo de cada jornada abierta se calcula con `now`, así que cambia aunque no cambien los datos. | Sin cambios. Subir el TTL o bajar la frecuencia demoraría la visibilidad de cierres automáticos y riesgos. Un “token de versión” no detectaría el cambio del riesgo con el tiempo. Requeriría autorización explícita. |
| **Consultas duplicadas por varios usuarios o pestañas** | Asistencia: la misma persona en varias pestañas comparte la caché si los pedidos caen dentro de los 10 s; usuarios distintos no la comparten, por diseño. Notificaciones: refresco de 60 s por pestaña visible (`startVisibleInterval`). El frontend ya deduplica en vuelo (14G.9). | Sin cambios. Coordinar pestañas (líder por `BroadcastChannel`) es una complejidad que no se justifica sin una medición en Development. Queda como opción para NT5. |
| **Procesos automáticos de Development** | `startAutomaticJobs` arranca el mantenimiento (60 s) y el worker de post-proceso (5 s). Los mismos procesos que en producción. | Sin cambios de código ni de frecuencia. Opción **de configuración** para el responsable: `AUTOMATIC_JOBS_ENABLED=false` en Development cuando no se prueban fichadas ni alertas. Hacerlo deja de ejercitar esos flujos. |
| **Polling del worker de post-proceso** | Un sondeo ocioso (`claimNext` sin trabajos) mide **43 B servidor→cliente y 125 B cliente→servidor** (sentencia preparada; proxy TCP, 50 llamadas). Cada 5 s son ≈ 0,74 MB/día de egreso. Las fichadas ya despiertan al worker en el acto (`kickClockPunchPostProcess`). | Sin cambios. Un intervalo adaptativo ahorraría < 1 MB/día y podría demorar reintentos con backoff, la recuperación de leases vencidos y los trabajos encolados por caminos que no lo despiertan. Contradice las restricciones. |

## Equivalencia

- **Cargador de rotaciones** (`rotationLoaderEquivalence.mts`, consulta de NT2 contra la actual):
  - `nt_bench`: 150.200 comparaciones idénticas;
  - `nt_bench_edge`: 147.796 idénticas.
  
  El diferencial aleatorio en memoria también se adaptó al nuevo filtro y pasa.
- **Obligaciones de falta de ingreso** (`equivalence.mts`, 42 fechas): idénticas a NT1 (`eq-before`) y a NT2 (`eq-after3`) en `nt_bench`, y a la referencia de NT2 en `nt_bench_edge`.
- **Cierre automático** (`expireEquivalence.mts`, nuevo): sobre `nt_bench_open` (clon con 80 jornadas abiertas):
  - 10 excedidas ALERT_ONLY;
  - 10 excedidas sin concepto, con concepto NORMAL de respaldo;
  - 60 dentro del límite.

  Se ejecutaron dos ticks de `expireOpenWorkShifts` + `checkMissingOutRisk` con el código de NT3 (`HEAD`) y con el de NT4. El estado final es **idéntico**: jornadas, filas de 0 h, alertas y la idempotencia del segundo tick.
- **Tests de regresión** (`timeEntries.repository.test.ts`, “consultas en lote (NT4)”):
  - forma de la consulta de candidatas;
  - sin consultas extra cuando no hay jornadas excedidas;
  - un régimen y un concepto por lote, con legajos sin repetir;
  - una lectura de alertas, salteando las ya marcadas.

  Los mocks de los tests anteriores se adaptaron con un `findMany` que delega en el `findFirst` por persona; los tests no cambiaron. También hay tests de `canonicalRows`.

## Benchmark (mediana de 3 corridas válidas)

`nt_bench` (sin jornadas abiertas):

| Por tick | NT1 | NT2 | NT3 | NT4 | vs NT1 | vs NT3 |
|---|---:|---:|---:|---:|---:|---:|
| Bytes reales servidor→cliente | 771.640 | 391.449 | 69.199 | **63.299** | −91,8 % | −8,5 % |
| Consultas | 33 | 27 | 29 | 29 | −12 % | = |
| p50 local | 47,2 ms | 27,4 ms | 19,7 ms | 18,9 ms | −60 % | −4 % |
| Carga de rotaciones (bytes reales) | 365.271 | 365.271 | 35.192 | **29.292** | −92 % | −16,8 % |

`nt_bench_open` (80 jornadas abiertas, escenario de jornada laboral):

| Por tick | NT3 | NT4 | Ahorro |
|---|---:|---:|---:|
| Bytes reales servidor→cliente | 171.902 | **118.535** | **−31,0 %** |
| Consultas | 49 | **31** | −36,7 % |
| p50 / p95 local | 31,4 / 34,6 ms | 22,3 / 25,8 ms | −29 % / −25 % |
| `expireOpenWorkShifts` (estimado) | 98 KB, 21 consultas | 25 KB, 3 consultas | −75 % |

Proyección: en horario laboral, con decenas de jornadas abiertas, NT4 ahorra ≈ 53 KB por tick frente a NT3 (≈ 76 MB por día de 24 h con 80 abiertas). En `nt_bench` ahorra ≈ 6 KB por tick. Falta medirlo en Development.

## Validación

- `tsc --noEmit`: limpio.
- Suite unitaria: 5156 tests, todos pasan. `app.trustProxy.test.ts` falló una vez en una corrida completa y pasó 3 de 3 veces aislado y en la corrida siguiente. Es intermitente, no está relacionado con NT4 y queda registrado.
- Integración de CI completa: **29/29 suites, 596 tests**, en un clúster PostgreSQL descartable (puerto 5544), eliminado al terminar.
- Caché e invalidaciones: NT4 no toca cachés, TTL ni invalidaciones; sus tests de la suite unitaria pasan sin cambios.
- Concurrencia: `flagOpenShiftOverflowForReview` y `createShiftAlertIfAbsent` siguen siendo la garantía atómica. Las integraciones con concurrencia (clockDeviceMaintenance, manualHoursConflict, rotationAttendance, entre otras) pasan.

## Revisión de Codex (NT4)

Dos hallazgos P2 sobre el verificador `expireEquivalence.mts`, ambos corregidos sin tocar servicios funcionales:

- **Equivalencia sin cobertura.**
  - Antes de escribir, el script exige que el clon tenga jornadas excedidas; si no, termina con `NT4_EXPIRE_EMPTY` y exit 1.
  - Al final, `assertExpireCoverage` (en `equivalenceIo.ts`) exige que se hayan ejercitado el cierre automático, el régimen de solo alerta y el concepto de respaldo, y que el segundo tick no cree alertas ni cierre nada (prevención de duplicados). Si falta algo, no escribe el snapshot.
  - Cobertura medida en `nt_bench_open`: 20 excedidas, 10 cerradas, 10 marcadas ALERT_ONLY, 10 con concepto de respaldo, y 0 alertas y 0 cierres en el segundo tick.
- **Argumentos validados antes de escribir.** `prepareSnapshotIo` (en `equivalenceIo.ts`; `writeSnapshotAndLoadReference` ahora lo reutiliza) valida todo antes de conectarse a la base: `--out` obligatorio, rutas distintas (también por ruta relativa o enlace), referencia existente y con JSON válido (se lee en ese momento) y carpeta de destino existente.
  - Verificado con un hash de `WorkShift`, `TimeEntry` y `ShiftAlert` antes y después de cada corrida:
    - sin `--out`, con la referencia inexistente, con `--out` igual a `--compare` y con la carpeta de destino inexistente: exit 1 y el clon queda **intacto**;
    - con un clon sin jornadas excedidas: exit 1, el clon queda intacto y no se escribe snapshot;
    - control: una corrida válida sí modifica el clon.
- Tests de regresión nuevos:
  - 5 casos de E/S inválida que no escriben nada, más el camino válido;
  - 7 casos de cobertura.
- Equivalencia repetida, intercambiando archivos (sin `git stash`): NT3 (`HEAD`) contra NT4 da `NT4_EXPIRE_EQ_OK`, con cobertura completa en ambas.
- Benchmark de confirmación (`nt4fix-r1..3`, `open-nt4fix-r1..3`): `nt_bench` 63.299 B por tick (−91,8 % frente a NT1); `nt_bench_open` 118.535 B, 31 consultas y p50 de 22,0 ms.

## Pendiente para NT5 (en pausa)

- Medición real en Development (procedimiento en `NETWORK_TRANSFER_VALIDATION.md`), incluida la frecuencia real de pestañas y usuarios simultáneos en Asistencia.
- Con datos reales, decidir sobre la coordinación entre pestañas y la invalidación del resumen de Asistencia desde el mantenimiento. Lo segundo **mejoraría** la frescura y permitiría razonar el TTL, pero es un cambio funcional que requiere autorización.
- `checkMissingOutRisk` (35 KB con 70 abiertas) ya está acotado desde NT2: incluye `templateRulesSnapshot`, que el cálculo de riesgo necesita.
