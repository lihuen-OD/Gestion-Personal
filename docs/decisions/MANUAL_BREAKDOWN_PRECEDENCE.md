# Decisión: la corrección manual reemplaza al cálculo automático, y las duraciones se ingresan en HH:MM

Fecha: 2026-12-14
Estado: aceptada; implementada en `feat/manual-hours-and-duration-input` (sin integrar)
Plan de origen: [`docs/plans/MANUAL_HOURS_AND_DURATION_INPUT_PLAN.md`](../plans/MANUAL_HOURS_AND_DURATION_INPUT_PLAN.md)
Complementa: [`WORKED_TIME_ACCOUNTING_MODEL.md`](WORKED_TIME_ACCOUNTING_MODEL.md), [`MANUAL_HOURS_VS_CLOCK_PUNCH.md`](MANUAL_HOURS_VS_CLOCK_PUNCH.md), [`HUMAN_DURATION_FORMAT_15M5.md`](HUMAN_DURATION_FORMAT_15M5.md), [`ATTENDANCE_NORMAL_HOURS_RECONCILIATION_15M4.md`](ATTENDANCE_NORMAL_HOURS_RECONCILIATION_15M4.md)

## Problema

Para la misma persona, fecha y concepto (`HourConceptBreakdown`), una fila `MANUAL` y una `AUTOMATIC` se **sumaban**. En el legajo 378 (05/12/2026), con base 12:00, Sereno automático 00:16 y corrección manual 09:00, el sistema computaba 09:16 de Sereno y 02:44 normales, en lugar de 09:00 y 03:00. La corrección no corregía nada: se apilaba sobre el valor automático.

Además, los campos de duración aceptaban horas decimales. "8.17" se interpretaba como 8,17 h (490 min), cuando la persona quería decir 8 h 17 min (497 min).

## Decisión

### 1. Precedencia (regla única)

Para cada clave `employeeId | dateKey | hourConceptId`, si existe una fila **no automática** que el consumidor cuenta, esa fila **es** el valor efectivo y las filas `AUTOMATIC` de la clave quedan fuera del cómputo.

- La regla está en un único lugar: `resolveEffectiveBreakdowns` (`backend/src/modules/time-entries/workedTimeAccounting.ts`). Las lecturas agregadas en SQL usan el mismo criterio a través de `prismaBreakdownPrecedenceView` y `periodEffectiveAdditiveMinutes` (`effectiveBreakdownTotals.ts`).
- Consumidores alineados: resumen de período y por persona, grilla por legajo (`buildEmployeeTimeGrid`), dashboard, contabilidad de francos (`employeeDayOffAccounting`), contexto `WITHIN_BASE` del día (`findWithinBaseDayContext`), export y cierre mensual (todos pasan por el modelo de contabilidad).
- La precedencia se aplica **después** del filtro de estado de cada consumidor. Una fila `RECHAZADO` no se cuenta y por lo tanto no desplaza a la automática. Una manual pendiente desplaza a la automática solo en los consumidores que cuentan pendientes.
- Las filas `AUTOMATIC` **no se borran ni se ocultan con estados**: quedan como evidencia. El motor B (`replaceAutomatic`) las sigue recreando y nunca toca las `MANUAL`.
- `WITHIN_BASE` y `ADDITIVE_TO_WORKED_TOTAL` conservan sus reglas. La precedencia decide **cuántos minutos** tiene el concepto; el tratamiento decide **cómo** impactan en el total.
- La acumulación de varias filas automáticas sin corrección no cambia: 04:00 + 05:00 = 09:00.

### 2. Cero explícito y restauración

- `PUT /employees/:id/hour-concept-breakdowns/manual` con `minutes: 0` guarda una fila `MANUAL` de 0 minutos. Es un valor explícito que reemplaza al automático y sobrevive a los recálculos. Antes, 0 borraba la corrección.
- Volver al cálculo automático es una acción separada: `POST /employees/:id/hour-concept-breakdowns/manual/revoke` (`{ date, hourConceptId, observation? }`). Borra la fila `MANUAL`, audita `DELETE` con el `before` y es idempotente (`{ revoked: false }` si no había corrección). Se eligió `POST …/revoke` en lugar de `DELETE` con cuerpo, por compatibilidad de clientes y proxies.
- Ambas operaciones toman el lock persona+día (`lockEmployeeDays`), respetan el guardia de período cerrado (409) y los permisos vigentes, y auditan `before`/`after`. Si una carrera contra el índice único parcial de `MANUAL` persiste tras el reintento, responden 409 `MANUAL_BREAKDOWN_CONCURRENT_CONFLICT`.
- La grilla expone `manualMinutesByDay` y `automaticMinutesByDay` por fila, para que la UI muestre la evidencia ("Calculado por el sistema: X") y distinga una celda en cero explícito ("0m") de una celda vacía.

### 3. Horas base que fija una persona

Las correcciones de Horas base (`TimeEntry`) ya tenían precedencia frente al fichador ([`MANUAL_HOURS_VS_CLOCK_PUNCH.md`](MANUAL_HOURS_VS_CLOCK_PUNCH.md)). Dos procesos la saltaban:

- **Alta manual de jornada** (`POST /time-entries/work-shifts`, `createFromWorkShift`). Hacía MERGE desde `actualMinutes` sin lock. Ahora toma `lockEmployeeDays` sobre las fechas candidatas. Si alguna tiene Horas base no automáticas, la jornada y sus tramos se registran como evidencia, no se escribe Horas base, la jornada queda `OBSERVADO` con alerta `ACTIVIDAD_SOBRE_CARGA_MANUAL` y se notifica (`notifyManualHoursConflict`). Es el mismo mecanismo que la salida del fichador (D7). Sin horas manuales, la acumulación de jornadas automáticas no cambia (240 + 300 = 540).
- **Reconciliación 15M.4.** Las fechas con Horas base manuales o `ADMIN` se excluyen, tanto en dry-run como en reparación, con la acción `SKIPPED_MANUAL_HOURS`, sin escrituras ni auditoría de cambio.

### 4. `actualMinutes`

Se verificó que la contabilidad nunca lee `actualMinutes` y que es un alias de `totalMinutes` (8F). `create()` y `update()` de `TimeEntry` ahora lo escriben igual a `totalMinutes`, y `update()` toma el lock. No se alinean datos históricos (ver "Datos históricos").

### 5. Duraciones en HH:MM

- Un solo parser: `parseDurationInput` (`frontend/src/utils/duration.ts`). Acepta `8:17`, `08:17`, `8h17`, `8h`, `8 17` y `8` (horas enteras). Devuelve `empty`, `value` (minutos) o `invalid` con un mensaje. Rechaza decimales con un mensaje explícito y minutos ≥ 60. Cada campo fija sus límites (`minMinutes`, `maxMinutes`).
- Un solo componente: `DurationInput` (`frontend/src/components/ui/DurationInput.tsx`). Usa `type="text"` con `inputMode="text"` para que el teclado de iOS, iPadOS y Android tenga ":". También acepta "8h30" y "8 30" como alternativa cómoda. Valida al salir del campo y normaliza a `HH:MM`.
- Vacío ≠ cero: vacío no envía valor (o es "sin definir" donde el campo lo admite) y `00:00` es un cero explícito.
- El backend de `/time-entries` acepta `minutes` (entero 0–1440) o `hours`, nunca ambos. La UI envía `minutes`, así 08:17 llega como 497 sin pasar por decimales.
- Pantallas adoptadas: Carga de horas (Horas base y conceptos), Asistencia → corregir horas, Cobertura de novedad, Tipo de novedad (duración fija), Novedad (duración y cantidad informativa), Regímenes laborales (alerta de jornada extendida) y Plantilla de turno (mínimo y máximo informativo, alerta de olvido de salida y límite absoluto).
- Sin cambios: horas de reloj (entrada y salida), multiplicadores, márgenes de tolerancia en minutos (0–180) y cantidades que no son duraciones.

## Consecuencias y limitaciones

- **Despliegue**: cada clave que hoy tiene `MANUAL` + `AUTOMATIC` pasa de la suma al valor manual. Es la corrección buscada, pero puede revelar **compensaciones** (alguien cargó 08:44 para que la suma diera 09:00). Antes de desplegar hay que correr la auditoría de solo lectura `backend/scripts/audit/manual-breakdown-coexistence.sql` y revisar el resultado con el negocio.
- **Períodos cerrados**: su snapshot no cambia. Corregirlos sigue requiriendo reabrir el período.
- **D7**: una segunda jornada cargada por RRHH (`ADMIN`) sobre un día que ya tiene Horas base `ADMIN` también queda retenida. Antes se sumaba. Se resuelve en Alertas de turnos, igual que con el fichador.
- **Novedades**: `quantityHours` es `Decimal(8,2)`. Una duración HH:MM se guarda redondeada a centésimas de hora y la ida y vuelta para 0–744 h no pierde el minuto entero. El export Finnegans no cambia de formato.
- **Sin migraciones**: no hizo falta cambiar el esquema. El índice único parcial de `MANUAL` ya existía.
- `WorkShiftSegmentsPanel` sigue rotulando "Minutos reales" y "Minutos computados". Desde este cambio ambos valen lo mismo en filas nuevas. El rótulo queda como pendiente de UI.
- El frontend no tiene ESLint configurado. La verificación de estilo se hizo con `tsc` y los tests.

## Datos históricos (D4)

No se ejecuta ninguna reparación. La consulta de auditoría, de solo lectura, lista:

1. claves con `MANUAL` y `AUTOMATIC` contadas a la vez, con los minutos de cada una, el valor anterior (suma) y el nuevo (manual);
2. candidatas a compensación o amplificación;
3. el estado del período;
4. las filas de Horas base manuales o `ADMIN` con `actualMinutes` distinto de `totalMinutes` o nulo.

Correrla en Production requiere autorización aparte.

## Pruebas

- Unitarias: `workedTimeAccounting.test.ts`, `effectiveBreakdownTotals`, repositorios y servicios de employees y time-entries, reconciliación, `duration.test.ts`, `DurationInput.test.tsx` y las páginas adoptadas.
- Integración PostgreSQL: `manualBreakdownPrecedence.integration.test.ts` (opt-in con `MANUAL_PRECEDENCE_IT_DATABASE_URL`, base `clock_it*`, incluida en CI) cubre los casos A–E, D7, ADDITIVE, el período cerrado y la concurrencia.
