# Decisión: la corrección manual fija el total hasta ese momento (punto de corte), las jornadas siguientes se acumulan, y las duraciones se ingresan en HH:MM

Fecha: 2026-12-14
Estado: aceptada; implementada en `feat/manual-hours-and-duration-input` (sin integrar)
Plan de origen: [`docs/plans/MANUAL_HOURS_AND_DURATION_INPUT_PLAN.md`](../plans/MANUAL_HOURS_AND_DURATION_INPUT_PLAN.md)
Complementa: [`WORKED_TIME_ACCOUNTING_MODEL.md`](WORKED_TIME_ACCOUNTING_MODEL.md), [`MANUAL_HOURS_VS_CLOCK_PUNCH.md`](MANUAL_HOURS_VS_CLOCK_PUNCH.md), [`HUMAN_DURATION_FORMAT_15M5.md`](HUMAN_DURATION_FORMAT_15M5.md), [`ATTENDANCE_NORMAL_HOURS_RECONCILIATION_15M4.md`](ATTENDANCE_NORMAL_HOURS_RECONCILIATION_15M4.md)

## Problema

Para la misma persona, fecha y concepto (`HourConceptBreakdown`), una fila `MANUAL` y una `AUTOMATIC` se **sumaban**. En el legajo 378 (05/12/2026), con base 12:00, Sereno automático 00:16 y corrección manual 09:00, el sistema computaba 09:16 de Sereno y 02:44 normales, en lugar de 09:00 y 03:00. La corrección no corregía nada: se apilaba sobre el valor automático.

Una primera versión de esta decisión hizo que la corrección reemplazara **para siempre** a todo lo automático de la clave y retuvo en revisión cualquier jornada nueva sobre Horas base fijadas por una persona. Eso perdía jornadas legítimas: después de corregir un día, una segunda jornada del fichador o una cargada a mano no sumaba (o quedaba retenida con alerta sin ninguna inconsistencia real).

Además, los campos de duración aceptaban horas decimales. "8.17" se interpretaba como 8,17 h (490 min), cuando la persona quería decir 8 h 17 min (497 min).

## Decisión

### 1. Tres operaciones distintas

| Operación | Efecto |
|---|---|
| Jornada del fichador | Acumula sus minutos. |
| Jornada cargada a mano (`POST /time-entries/work-shifts`, cualquier rol) | Acumula sus minutos, igual que el fichador. |
| Corrección manual del total de una fecha y concepto (Horas base o un concepto) | **Fija** el valor acumulado hasta ese momento. Las jornadas registradas después se siguen sumando. No es un bloqueo permanente y no genera alertas por sí sola. |

Casos de aceptación (todos con prueba contra PostgreSQL, ver "Pruebas"):

- **A.** 04:00 + 05:00 = 09:00, sean jornadas del fichador, cargadas a mano o mezcladas.
- **B.** Automático 04:00 → corrección 05:00 → jornada nueva 03:00 → **08:00**, sin conflicto.
- **C.** Automático 04:00 → corrección 05:00 → +03:00 = 08:00 → corrección 09:00 → +02:00 → **11:00**.
- **D.** Sereno automático 03:00 → corrección 09:16 → jornada nueva con 00:30 de Sereno → **09:46**. Lo automático anterior a la corrección no vuelve a contar.
- **E.** Automático 03:00 → corrección 00:00 → recálculo → 00:00 → jornada nueva 02:00 → **02:00**.
- **F.** Automático 04:00 → corrección 05:00 → +03:00 = 08:00. Recalcular todas las jornadas del día mantiene 08:00.
- **G.** Legajo 378: base 12:00, Sereno automático 00:16, corrección 09:00 → Sereno 09:00, normal 03:00, total 12:00.

### 2. Punto de corte: qué jornadas contempla una corrección

Una fecha sola no alcanza para separar "antes" de "después": una fichada puede llegar tarde, una jornada puede estar abierta al corregir, los tramos y los desgloses automáticos se regeneran con ids nuevos en cada recálculo. Tampoco sirven `source ADMIN`, `updatedAt`, `actualMinutes` ni que los minutos coincidan. La identidad estable es la **jornada** (`WorkShift.id`).

Modelo (migración `20261214120000_manual_hours_correction_cutoff`):

- `ManualHoursCorrection`: una por fila corregida. Apunta a una sola fila, `timeEntryId` (Horas base, con `baselineMinutes` = total fijado) o `breakdownId` (fila `MANUAL` de un concepto, cuyo valor ya es `minutes`); un `CHECK` lo garantiza. Se borra en cascada con su fila, así que revocar la fila `MANUAL` quita la corrección.
- `ManualHoursCorrectionShift(correctionId, workShiftId)`: jornadas que esa corrección contempla.
- `TimeEntry.accumulationTrackedAt`: marca las filas de Horas base escritas con esta regla (altas, acumulaciones, correcciones, filas de 0 h). Sin backfill.

Al guardar una corrección (`recordManualCorrection`, dentro de la misma transacción y con el lock persona+día):

- contempla las jornadas que ya tienen tramos en esa fecha (cualquier estado, también las retenidas), y
- las jornadas **abiertas** sin salida (abiertas o vencidas) que empezaron ese día o el anterior, y no después de `now`. La corrección fija el total del día incluida esa jornada; si cierra después, sus minutos no se suman otra vez. Así una salida olvidada que se registra más tarde no duplica.
- Las correcciones sucesivas **agregan** jornadas a las contempladas, nunca las sacan. Solo mover la fila a otra fecha (`update()` con otra fecha o concepto) reinicia la cobertura.
- Una jornada registrada después de la corrección (otra fichada, una carga a mano, una fichada que llega tarde o una jornada anterior en el reloj pero registrada después) no está contemplada: se acumula.

Concurrencia: la corrección y la salida del fichador o el alta de jornada toman el mismo lock persona+día. O la jornada terminó antes (sus tramos existen y queda contemplada) o espera a la corrección y se acumula. Nunca las dos cosas.

### 3. Cálculo efectivo (regla única)

**Conceptos.** `resolveEffectiveBreakdowns` (`backend/src/modules/time-entries/workedTimeAccounting.ts`) es la única implementación. Para una clave `employeeId | dateKey | hourConceptId` con una fila no automática que el consumidor cuenta:

- una fila `AUTOMATIC` cuya jornada está contemplada por la corrección **no computa** (evidencia);
- una fila `AUTOMATIC` de una jornada no contemplada **se suma** a la corrección;
- una fila `AUTOMATIC` sin `workShiftId` no computa (no se puede ubicar respecto del corte);
- una corrección sin punto de corte (fila `MANUAL` anterior a esta migración) desplaza a todas las automáticas de la clave, como en la versión anterior (criterio conservador, ver "Datos históricos").

Las lecturas agregadas usan la misma función: `prismaBreakdownPrecedenceView` y `breakdownPrecedenceSelect` llevan `workShiftId` y la cobertura de la corrección; `periodEffectiveAdditiveMinutes` (`effectiveBreakdownTotals.ts`) agrupa también por `workShiftId`.

**Horas base.** Hay una sola fila acumulativa por persona y fecha, así que la regla se aplica al escribir. `baseAccumulation(fila, jornada)` decide qué hace una jornada con la fila existente:

- `CONTEMPLATED`: la corrección vigente ya la contempla → sus tramos quedan como evidencia y la fila no cambia;
- `ADD`: se acumula (fila automática, fila escrita con esta regla, o jornada no contemplada por la corrección);
- `LEGACY_REVIEW`: fila fijada por una persona antes de esta regla (sin corrección ni `accumulationTrackedAt`) → la revisión de siempre (`OBSERVADO` + alerta `ACTIVIDAD_SOBRE_CARGA_MANUAL`, [`MANUAL_HOURS_VS_CLOCK_PUNCH.md`](MANUAL_HOURS_VS_CLOCK_PUNCH.md)).

La aplican la salida del fichador y el cierre manual (`closeOpenWorkShift`) y el alta de jornada (`createFromWorkShift`). La retención que agregó la primera versión cuando la única razón era una corrección previa (D7) se quitó.

Se mantiene para todos los consumidores:

- La precedencia se aplica **después** del filtro de estado. Una fila `RECHAZADO` no se cuenta y no desplaza nada; una pendiente desplaza solo donde se cuentan pendientes.
- Las filas `AUTOMATIC` no se borran ni se ocultan con estados. El motor B (`replaceAutomatic`) las recrea con ids nuevos y nunca toca las `MANUAL`; como la cobertura es por jornada, recalcular no cambia el efectivo.
- `WITHIN_BASE` y `ADDITIVE_TO_WORKED_TOTAL` conservan sus reglas. La precedencia decide cuántos minutos tiene el concepto; el tratamiento decide cómo impactan en el total. Multiplicadores, feriados, rotaciones y coberturas no cambian.
- Consumidores alineados: resumen de período y por persona, grilla por legajo (`buildEmployeeTimeGrid`), dashboard, francos (`employeeDayOffAccounting`), contexto `WITHIN_BASE` (`findWithinBaseDayContext`), export Finnegans y cierre mensual (todos por el modelo de contabilidad).

### 4. Procesos revisados

- **Reconciliación 15M.4.** Esperado de un día corregido = `baselineMinutes` + tramos `PROCESADO` de jornadas no contempladas (`expectedBaseMinutes`). Así reconciliar nunca pierde la corrección ni duplica lo contemplado. El análisis y la relectura de `repair` cargan las filas vinculadas a una jornada **y** las que tienen corrección registrada aunque no tengan `workShiftId` (`reconcilableBaseRowWhere`): una carga manual hecha con una jornada abierta queda sin vínculo y no debe leerse como faltante (revisión Codex, hallazgo 3). Las cargas manuales históricas sin corrección ni jornada siguen afuera. Las filas manuales históricas y los días corregidos con más de una fila se saltan (`SKIPPED_MANUAL_HOURS`), también en la relectura dentro de la transacción.
- **Revisión de horas manuales** (`manualHoursConflict.service`). Decidir MANTENER sobre una fila histórica registra una corrección con el total vigente: la jornada revisada queda contemplada y las siguientes acumulan. USAR FICHADA **no** registra corrección: la fila pasa a valer lo fichado y queda con seguimiento (`accumulationTrackedAt`); si la jornada cae en franco sus horas siguen sin computar, porque nadie las reconoció.
- **Francos.** Los tramos de jornadas contempladas por una corrección de Horas base de esa fecha no se excluyen otra vez (`excludedBaseMinutes`): ya están dentro del total que fijó la persona. Sólo cuentan correcciones de Horas base (`NORMAL_BASE`): cargar o corregir un concepto adicional por `/time-entries` no registra corrección ni reconoce Horas base (revisión Codex, hallazgo 2; si la fila cambia a un concepto adicional, su corrección se borra).
- **Francos sobre filas con seguimiento.** Una fila de Horas base es descontable por francos si su `source` es del fichador **o** tiene `accumulationTrackedAt` (`AccountingBaseEntry.dayOffExcludable`), sin importar quién cargó la última jornada (una jornada `ADMIN` posterior cambia el `source` de la fila). Se descuentan sólo los tramos de fichadas en franco no contempladas, con tope en la fila: lo reconocido (corrección) y lo `ADMIN` computan (revisión Codex, hallazgo 1). Registrar una corrección marca siempre la fila con seguimiento. Las filas manuales históricas (sin corrección ni seguimiento) siguen computando completas.
- **Vencimiento y rotación.** Las filas de 0 h que crean se marcan con `accumulationTrackedAt`. Una fecha con Horas base fijadas no recibe fila de 0 h (sin cambios).
- **Reintentos e idempotencia.** Repetir la misma corrección no duplica cobertura (`skipDuplicates`). Repetir una salida del fichador sigue resuelto por el intento idempotente existente.
- **Cruce de medianoche y de mes.** Cada fecha compara contra la fila de esa fecha y su propia corrección: una jornada nocturna suma su tramo en cada día.
- **Períodos cerrados.** Corregir, revocar o resolver una revisión con MANTENER o USAR FICHADA responde 409 para todos los niveles si la operación toca un período cerrado.
- Permisos, roles, alcances, circuitos de aprobación y estados no cambian.

### 5. Cero explícito y restauración

- `PUT /employees/:id/hour-concept-breakdowns/manual` con `minutes: 0` guarda una fila `MANUAL` de 0 minutos. Es un valor explícito que reemplaza al automático y sobrevive a los recálculos. Antes, 0 borraba la corrección.
- Volver al cálculo automático es una acción separada: `POST /employees/:id/hour-concept-breakdowns/manual/revoke` (`{ date, hourConceptId, observation? }`). Borra la fila `MANUAL`, audita `DELETE` con el `before` y es idempotente (`{ revoked: false }` si no había corrección). Se eligió `POST …/revoke` en lugar de `DELETE` con cuerpo, por compatibilidad de clientes y proxies.
- Ambas operaciones toman el lock persona+día (`lockEmployeeDays`), respetan el guardia de período cerrado (409) y los permisos vigentes, y auditan `before`/`after`. Si una carrera contra el índice único parcial de `MANUAL` persiste tras el reintento, responden 409 `MANUAL_BREAKDOWN_CONCURRENT_CONFLICT`.
- En conceptos `BOTH`, guardar o revocar espera que se confirme el paso de Motor B de las salidas que tienen tramos del día. El reemplazo del Motor B y la mutación de la corrección se serializan por persona y período. Revocar un `WITHIN_BASE` valida bajo el lock del día la unión de cobertura que resultaría, antes de borrar.
- El editor fija la revisión al abrir la celda. Si cambian las jornadas del corte o la composición del desglose, incluso con los mismos minutos, la API responde 409. La grilla se actualiza y el usuario debe volver a abrir la celda para revisar el dato vigente antes de guardar o restaurar.
- Revocar restaura el cálculo automático de **todas** las jornadas del día sin duplicar: la corrección y su cobertura se borran en cascada y las automáticas vuelven a computar (03:00 + 00:30 = 03:30 en el caso D).
- La grilla expone por fila `manualMinutesByDay` (corrección vigente), `automaticMinutesByDay` (lo calculado de todas las jornadas, evidencia bruta, incluye jornadas en franco) y `accumulatedMinutesByDay` (lo calculado de jornadas posteriores a la corrección que se suma, ya sin las jornadas en franco). `minutesByDay` (valor efectivo) también descuenta lo que el franco excluye (`isDayOffExcludedBreakdown`, la misma regla que la contabilidad), así que abrir el editor y guardar sin cambios no reincorpora horas excluidas (revisión Codex, hallazgo 4). Al revocar, la celda queda vacía hasta la relectura de la grilla (no se adivina con la evidencia bruta). La UI muestra "Calculado por el sistema: X", el valor de la corrección y lo acumulado; el editor abre con el total que computa hoy y distingue un cero explícito ("0m") de una celda vacía.
- Horas base no tiene endpoint de revocación: se corrige con otro valor (que contempla todo lo registrado hasta ese momento).

### 6. `actualMinutes`

Se verificó que la contabilidad nunca lee `actualMinutes` y que es un alias de `totalMinutes` (8F). `create()` y `update()` de `TimeEntry` ahora lo escriben igual a `totalMinutes`, y `update()` toma el lock. No se alinean datos históricos (ver "Datos históricos").

### 7. Duraciones en HH:MM

- Un solo parser: `parseDurationInput` (`frontend/src/utils/duration.ts`). Acepta `8:17`, `08:17`, `8h17`, `8h`, `8 17` y `8` (horas enteras). Devuelve `empty`, `value` (minutos) o `invalid` con un mensaje. Rechaza decimales con un mensaje explícito y minutos ≥ 60. Cada campo fija sus límites (`minMinutes`, `maxMinutes`).
- Un solo componente: `DurationInput` (`frontend/src/components/ui/DurationInput.tsx`). Usa `type="text"` con `inputMode="text"` para que el teclado de iOS, iPadOS y Android tenga ":". También acepta "8h30" y "8 30" como alternativa cómoda. Valida al salir del campo y normaliza a `HH:MM`.
- Vacío ≠ cero: vacío no envía valor (o es "sin definir" donde el campo lo admite) y `00:00` es un cero explícito.
- El backend de `/time-entries` acepta `minutes` (entero 0–1440) o `hours`, nunca ambos. La UI envía `minutes`, así 08:17 llega como 497 sin pasar por decimales.
- Pantallas adoptadas: Carga de horas (Horas base y conceptos), Asistencia → corregir horas, Cobertura de novedad, Tipo de novedad (duración fija), Novedad (duración y cantidad informativa), Regímenes laborales (alerta de jornada extendida) y Plantilla de turno (mínimo y máximo informativo, alerta de olvido de salida y límite absoluto).
- Sin cambios: horas de reloj (entrada y salida), multiplicadores, márgenes de tolerancia en minutos (0–180) y cantidades que no son duraciones.

## Consecuencias y limitaciones

- **Despliegue**: cada clave que hoy tiene `MANUAL` + `AUTOMATIC` pasa de la suma al valor manual (las filas `MANUAL` existentes no tienen punto de corte y desplazan a todas las automáticas de su clave). Es la corrección buscada, pero puede revelar **compensaciones** (alguien cargó 08:44 para que la suma diera 09:00). Antes de desplegar hay que correr la auditoría de solo lectura `backend/scripts/audit/manual-breakdown-coexistence.sql` y revisar el resultado con el negocio.
- **Períodos cerrados**: su snapshot no cambia. Corregirlos sigue requiriendo reabrir el período.
- **Carga anticipada**: una persona que carga Horas base de un día y después ficha ese día acumula (carga + jornada). Es la regla pedida: la carga fija el total de lo registrado hasta ese momento y la jornada posterior es nueva. Antes, esa jornada quedaba retenida para revisión. Si una carga anticipada pretendía representar la jornada que todavía no se fichó, hay que corregir el total después de la fichada.
- **Filas históricas**: las Horas base fijadas por una persona antes de esta migración no tienen corrección ni seguimiento. Para ellas sigue la revisión con alerta (no se puede saber si una jornada nueva ya estaba incluida). Se resuelve en Alertas de turnos; la decisión registra el punto de corte y desde ahí acumula.
- **Novedades**: `quantityHours` es `Decimal(8,2)`. Una duración HH:MM se guarda redondeada a centésimas de hora y la ida y vuelta para 0–744 h no pierde el minuto entero. El export Finnegans no cambia de formato.
- **Migración aditiva** `20261214120000_manual_hours_correction_cutoff`: dos tablas nuevas, una columna nullable y un `CHECK`. No borra ni modifica columnas ni datos; no hay backfill. El esquema es compatible con el binario anterior (ignora las tablas nuevas), pero **las escrituras no**: si el binario anterior edita una fila que el nuevo ya corrigió, cambia sus horas sin actualizar el corte y la conciliación 15M.4 puede volver al valor anterior. Por eso el despliegue es un corte único, sin convivencia de versiones: se aplica la migración, se detienen las instancias anteriores y recién después el nuevo recibe tráfico. **Rollback**: volver al binario anterior es seguro mientras no escriba sobre filas corregidas; si lo hizo, antes de volver a desplegar el nuevo hay que correr la auditoría `manual-breakdown-coexistence.sql` y no ejecutar `repair` de 15M.4 hasta revisar esas fechas.
- `WorkShiftSegmentsPanel` sigue rotulando "Minutos reales" y "Minutos computados". Desde este cambio ambos valen lo mismo en filas nuevas. El rótulo queda como pendiente de UI.
- El frontend no tiene ESLint configurado. La verificación de estilo se hizo con `tsc` y los tests.

## Datos históricos (D4)

No se ejecuta ninguna reparación ni backfill. La migración no reinterpreta en silencio: lo que no tiene punto de corte se trata con el criterio conservador de antes.

| Categoría | Tratamiento | Cómo se identifica |
|---|---|---|
| Fila `MANUAL` de concepto anterior a la migración | Desplaza a todas las automáticas de su clave, también las de jornadas registradas después de la migración. | `HourConceptBreakdown` `MANUAL` sin `ManualHoursCorrection`. |
| Horas base fijadas por una persona (`source` nulo o `ADMIN`) sin corrección ni `accumulationTrackedAt` | Una jornada nueva queda en revisión; 15M.4 la saltea. | `TimeEntry` `NORMAL_BASE` con esos campos nulos. |
| Carga anticipada (fecha de la fila posterior a su creación) | Igual que la fila anterior si es histórica; si es nueva, acumula. | `date` > `createdAt` en hora Argentina. |

La consulta de solo lectura `backend/scripts/audit/manual-breakdown-coexistence.sql` lista estas categorías, además de:

1. claves con `MANUAL` y `AUTOMATIC` contadas a la vez, con los minutos de cada una, el valor anterior (suma) y el nuevo (manual);
2. candidatas a compensación o amplificación;
3. el estado del período;
4. las filas de Horas base manuales o `ADMIN` con `actualMinutes` distinto de `totalMinutes` o nulo.

Estrategia de reparación (requiere autorización independiente, no implementada): para una fila histórica de concepto, registrar un punto de corte con las jornadas cuyas automáticas existían antes de `updatedAt` de la fila, revisando caso por caso las ambiguas; para Horas base, resolver las revisiones pendientes en Alertas de turnos, que registran el punto de corte. Correr la consulta en Production requiere autorización aparte.

## Pruebas

- Unitarias: `workedTimeAccounting.test.ts`, `effectiveBreakdownTotals`, repositorios y servicios de employees y time-entries, reconciliación, `duration.test.ts`, `DurationInput.test.tsx` y las páginas adoptadas.
- Integración PostgreSQL: `manualBreakdownPrecedence.integration.test.ts` (opt-in con `MANUAL_PRECEDENCE_IT_DATABASE_URL`, base `clock_it*`, incluida en CI) cubre los casos A–G, dos o más jornadas `ADMIN`, `ADMIN` + fichador, jornada abierta al corregir, registro tardío, correcciones sucesivas y reintentos, cero y jornada nueva, Sereno acumulado, `WITHIN_BASE` y `ADDITIVE`, recálculos repetidos y 15M.4 (dry-run y reparación), revocación, corrección rechazada, cruce de medianoche y de mes, filas históricas con revisión y decisión, período cerrado y concurrencia (correcciones y jornadas en paralelo verifican el invariante "total = corrección + jornadas no contempladas").
- `manualHoursConflict.integration.test.ts` y `missingExitRowDate.integration.test.ts` cubren la revisión sobre filas históricas y la acumulación de cargas nuevas con el fichador real (salida, reintento, nocturna, carrera, vencimiento).
