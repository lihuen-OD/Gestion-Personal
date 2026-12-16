# Franco por empleado y fecha (`EmployeeDayOff`)

**Estado:** implementado en `feat/francos-carga-horaria` (2026-11-03). **Desde 2026-12-14 (§19)** el franco base es el Descanso de la rotación y **desde 2026-12-15 (§20)** se gestionan excepciones individuales (asignar, quitar, trasladar) cuyas horas computan; §1–§18 describen los francos históricos, que conservan su comportamiento. Migración `20261103120000_add_employee_day_off` validada sólo contra PostgreSQL local desechable. **No aplicada** en staging, demo ni producción.

## 1. Problema

No existía forma de decir "esta persona no tiene que trabajar esta fecha" para un día puntual. El motor de obligación (`resolveWorkObligationCandidates`, 15M.19B) sólo conocía turnos, régimen y feriados. Un franco cargado de palabra producía:

- `FALTA_INGRESO` intradía y `SIN_ACTIVIDAD_REGISTRADA` diaria;
- una celda `—` en la grilla, indistinguible de "no se cargó nada";
- si la persona igual fichaba, horas automáticas que computaban sin que nadie las revisara.

## 2. Regla aprobada

Un franco significa: **ese empleado no tiene obligación de trabajar en esa fecha operativa.**

| Situación | Resultado |
|---|---|
| Franco sin actividad | Horas esperadas 0, horas automáticas 0, sin falta de ingreso, sin "Sin actividad registrada". Grilla: `Franco · 0 h`. |
| Franco con fichada | La fichada nunca se bloquea ni se modifica. Sus horas automáticas **no computan**. Se genera la alerta `ACTIVIDAD_EN_FRANCO` y su notificación. |
| Franco + reconocimiento manual | Un responsable usa la carga/corrección manual existente. Lo reconocido **sí computa**. El franco sigue activo; quedan ambas trazas. |

No se modela como `ShiftTemplate`, `ShiftAssignment`, `HourConcept`, `DoubleHourRule`, `Novelty`, `WorkRegime` ni como un `TimeEntry` de 0 h. Es una condición excepcional de `Empleado + Fecha`.

## 3. Modelo

```prisma
enum EmployeeDayOffStatus { ACTIVO CANCELADO }

model EmployeeDayOff {
  id, employeeId, date @db.Date, status @default(ACTIVO), notes?,
  createdByUserId?, updatedByUserId?, createdAt, updatedAt
  @@unique([employeeId, date])
  @@index([date, status])
}
```

- **Nunca se borra.** Cancelar deja `CANCELADO` y reactivar vuelve a `ACTIVO` sobre la misma fila (mismo patrón que `HolidayWorkAssignment`).
- `@@unique([employeeId, date])` es la garantía real contra duplicados. Además cubre las búsquedas por `employeeId + date`: un `@@index([employeeId, date])` sería redundante y no se creó.
- `date` es `@db.Date` (fecha calendario, `DATABASE_STANDARDS.md`); los instantes son `Timestamptz(3)`.
- Autoría: FK a `User` con `onDelete: SetNull`. Empleado: `Restrict`.
- `ShiftAlertType` suma `ACTIVIDAD_EN_FRANCO` (§9).
- No se agregaron tipos futuros (`DESCANSO`, etc.).

## 4. Fecha operativa de una jornada

`workShiftOperationalDateKey(startAt, template)` (`shifts/workShiftEvaluation.service.ts`) es la única definición. Reutiliza `closestOccurrence`, el mismo criterio con el que el sistema ya decide a qué ocurrencia de turno pertenece una jornada (`evaluateOutOfShiftWorkday`):

1. Si la jornada adoptó un turno (`WorkShift.shiftTemplateId`, lo fija la evaluación de ingreso), se toma la ocurrencia más cercana al ingreso. Si el ingreso cae dentro de `[inicio programado − 240 min, fin programado)`, la fecha operativa es la fecha argentina de **ese inicio programado**.
2. Si no, es la fecha argentina del ingreso (`argentinaDateKey(startAt)`), nunca `toISOString().slice(0, 10)`.

El margen de 240 min es `EARLY_ARRIVAL_REVIEW_THRESHOLD_MINUTES` (13A): más allá de eso un ingreso ya se trata como "muy anticipado". Casos cubiertos por test:

| Turno | Ingreso | Fecha operativa | Por qué |
|---|---|---|---|
| 23:00–07:00 | 22:55 del 10 | 10 | dentro de la ocurrencia del 10 |
| 23:00–07:00 | 00:15 del 11 (tarde) | **10** | pertenece a la noche del 10 |
| 00:00–08:00 | 23:50 del 9 | **10** | ingreso anticipado de la ocurrencia del 10 |
| 08:00–16:00 | 21:00 del 10 (extra) | 10 | la ocurrencia más cercana (11 08:00) está a 11 h: fuera de ventana |
| sin turno | 21:00 del 10 | 10 | fecha del ingreso |

La obligación sigue el mismo criterio: la obligación del día D es el turno programado que empieza el día D.

## 5. Precedencia

1. **Franco activo gana sobre la obligación ordinaria** (turno habilitado + régimen que obliga + día normal).
2. **Feriado + convocatoria + franco** es una contradicción y **se bloquea en la escritura**, en ambos sentidos:
   - guardar un franco `ACTIVO` con convocatoria `ACTIVA` ese día → `409 DAY_OFF_CONFLICTS_HOLIDAY_WORK`;
   - guardar una convocatoria `ACTIVA` con franco `ACTIVO` ese día → `409 HOLIDAY_WORK_CONFLICTS_DAY_OFF`.
   Ambos escritores toman el mismo advisory lock por `empleado + fecha` dentro de su transacción, así que dos guardados concurrentes no pueden dejar las dos filas activas.
3. Defensa en profundidad: si igual coexistieran (datos previos o un camino futuro), el motor de obligación aplica el franco después de la convocatoria. No hay resolución silenciosa en la escritura.

Feriado sin convocatoria: ya no había obligación; el franco no cambia nada.

## 6. Obligación laboral

`resolveWorkObligationCandidates(dateKey)` es la única fuente de verdad. Después de resolver turno, vigencia, día de semana, régimen y convocatoria, descarta a quien tiene `EmployeeDayOff ACTIVO` en `dateKey` (1 consulta por evaluación, sólo sobre los candidatos). `missingEntry` y `attendanceInactivity` **no** tienen filtros propios: heredan el resultado.

Al asignar un franco también se resuelven, en la misma transacción, los incidentes `PENDIENTE` de `AttendanceInactivityIncident` de esa persona y fecha (nota "Resuelto automáticamente: se asignó franco para esa fecha."). Cancelarlo no recrea incidentes: el catch-up de falta de ingreso sólo recorre días que aún no evaluó.

## 7. Contabilidad

### 7.1 Señal automática vs. reconocida (evidencia)

Se pidió reutilizar `TimeEntry.source === ADMIN` si alcanzaba. **No alcanza tal como estaba:**

1. La carga manual (`POST /time-entries`, `timeEntriesRepository.create`) **no escribe `source`**: queda `null`, no `ADMIN`.
2. Hay **una sola** fila `NORMAL_BASE` por empleado + fecha: `ensureNoDuplicate` bloquea una segunda carga y la fichada **fusiona** sus minutos en la fila existente (`closeOpenWorkShift`, `createFromWorkShift`). Si ya hubo fichada, el único camino manual es corregir esa fila (`PATCH /time-entries/:id`, con motivo si está aprobada).
3. Esa corrección **no tocaba `source`**: la fila seguía diciendo `KIOSK`/`PUBLIC_CLOCK_PHOTO`.
4. `ADMIN` sí identifica una jornada registrada a mano por un responsable (`createWorkShift`). El cierre manual de una jornada abierta por el fichador (`closeWorkShiftManually`) conserva el `source` de la jornada (F7.1), así que no la convierte en reconocida.

Nadie lee `TimeEntry.source` con fines de negocio (el frontend muestra el `source` de la jornada/fichada, no el de la fila de horas). **Adaptación mínima elegida, sin columna nueva:** `source` pasa a significar "qué canal fijó el valor vigente de las horas":

- fichada (crear o fusionar) → canal del fichador (sin cambios);
- **corrección manual de horas (`PATCH` con `hours`) → `ADMIN`** (cambio de una línea en `timeEntriesRepository.update`);
- carga manual → `null` (sin cambios).

Regla única (`workedTimeAccounting.isAutomaticTimeEntrySource`): **automática ⇔ `source` es un canal de fichador** (`PORTAL_DNI`, `PUBLIC_CLOCK_PHOTO`, `KIOSK`, `BIOTIME`, `FACIAL`). `null` y `ADMIN` son horas fijadas por una persona. Para desgloses, `HourConceptBreakdown.source` ya distinguía `AUTOMATIC`/`MANUAL`.

~~Una fichada nueva que se fusiona sobre una fila reconocida le devuelve el `source` del fichador.~~ **Reemplazado el 2026-11-03** por `docs/decisions/MANUAL_HOURS_VS_CLOCK_PUNCH.md`: una fichada nunca modifica horas fijadas por una persona (`null`/`ADMIN`). La fecha queda en revisión (`ACTIVIDAD_SOBRE_CARGA_MANUAL`), la fila reconocida sigue computando y, en un franco, la jornada nueva sigue generando además su alerta `ACTIVIDAD_EN_FRANCO`.

### 7.2 Qué deja de computar

Se resuelve en lectura, sin reescribir nada (`TimeEntry.hours` nunca cambia):

- **Horas base automáticas:** de la fila descontable (`dayOffExcludable`: `source` del fichador **o** `accumulationTrackedAt`, es decir, escrita con la regla de punto de corte de [`MANUAL_BREAKDOWN_PRECEDENCE.md`](MANUAL_BREAKDOWN_PRECEDENCE.md)) de la fecha calendario X se descuentan los minutos de `TimeSegment` de fecha X que pertenecen a jornadas del fichador (`WorkShift.source` ≠ `ADMIN`, estado `PROCESADO`/`OBSERVADO`) cuya **fecha operativa** tiene franco activo. Tope: los minutos de la fila. Así una jornada nocturna con franco el 10 descuenta también sus 7 h del 11, y un franco el 11 **no** descuenta las horas del turno nocturno legítimo del 10 que caen el 11.
- **Desgloses `AUTOMATIC`:** no computan si pertenecen a una jornada en franco (Motor B guarda `HourConceptBreakdown.workShiftId`). Un desglose automático sin jornada se atribuye por su fecha calendario.
- **Lo manual siempre computa:** filas manuales históricas (`source` `null`/`ADMIN` sin seguimiento), los tramos que una corrección de Horas base contempla, las jornadas `ADMIN` y los desgloses `MANUAL`. En una fila con seguimiento sólo se descuentan los tramos de fichadas en franco no contempladas, aunque una jornada `ADMIN` posterior haya cambiado el `source` de la fila. Corregir un concepto adicional nunca reconoce Horas base. En un día de franco sólo cuenta lo que una persona cargó o corrigió explícitamente. Si hace falta un concepto dentro de la jornada (p. ej. Sereno) sobre horas reconocidas, se carga manualmente.

Implementación única:

- `employee-day-offs/employeeDayOffAccounting.ts::loadDayOffAccounting` arma el índice (francos activos del rango con un día de margen a cada lado, minutos excluidos por empleado + fecha, jornadas excluidas). Sin francos en el rango hace **1 consulta** y devuelve un índice vacío. Con francos agrega **1 consulta** de jornadas acotada a esas fechas.
- `workedTimeAccounting.applyDayOffExclusions` aplica la exclusión; `accountEmployeePeriods`/`accountEmployeePeriod` la llaman. `DayAccounting`/`PeriodAccounting` suman `dayOffUncountedMinutes`.
- Consumidores que la pasan: grilla por legajo (`time-grid`), grilla de período (`period-employees`), "Por persona", export, cierre (`buildClosureSnapshots`), resumen de Carga de horas y "Horas cargadas" del dashboard. Los dos últimos agregan en SQL: con francos en el período leen sólo las filas automáticas de esas fechas y restan lo excluido con la misma función.

### 7.3 Casos de referencia (tests)

| Caso | Fila base | Computa |
|---|---|---|
| Franco sin actividad | — | 0 h, grilla `Franco · 0 h` |
| Franco + fichada 8 h | `KIOSK` 8 h | 0 h + alerta `ACTIVIDAD_EN_FRANCO` |
| Franco + fichada + corrección a 8 h | `ADMIN` 8 h | 8 h |
| Franco + carga manual 6 h (sin fichada) | `null` 6 h | 6 h |
| Franco cancelado después | `KIOSK` 8 h | 8 h (vuelve la contabilidad normal según fuente) |

## 8. Franco creado después de la fichada

En la **misma transacción** del guardado:

1. se escribe/reactiva el franco;
2. se crean las alertas `ACTIVIDAD_EN_FRANCO` (con notificación) de las jornadas del fichador cuya fecha operativa es esa fecha;
3. se resuelven los incidentes de inactividad pendientes de esa fecha;
4. se recalculan los snapshots de cierres **no protegidos** con snapshot (mismo criterio que la reinterpretación de Horas Especiales, §15 de `WORKED_TIME_ACCOUNTING_MODEL.md`).

La contabilidad no necesita reescritura: se deriva al leer, así que deja de computar en cuanto la transacción confirma. Fichadas, fotos, jornadas, tramos y horas quedan intactos.

Cancelar el franco resuelve las alertas `ACTIVIDAD_EN_FRANCO` pendientes de esas jornadas con una nota automática. Reactivarlo reabre sólo las que había resuelto esa nota; nunca reabre una alerta resuelta o descartada por una persona.

## 9. Fichada durante un franco

- El endpoint del fichador **no cambia**: ni rechaza ni consulta francos (cero latencia agregada, sin mensaje al empleado).
- El post-proceso durable (`ClockPunchPostProcessJob`) suma el paso `day-off-evaluation` a los jobs `ENTRY` y `ROLLOVER_ENTRY`, después de la evaluación de ingreso (que adopta el turno que define la fecha operativa).
- **`ShiftAlert` encaja:** exige `workShiftId`, y todo job del fichador nace con su jornada (`ClockPunchPostProcessJob.workShiftId` es obligatorio). La alerta describe exactamente eso: una jornada registrada en un día de franco. Se agregó `ACTIVIDAD_EN_FRANCO` a `ShiftAlertType` en vez de reutilizar un tipo ajeno.
- Idempotencia: la marca del paso (`stepsCompleted`) y, además, nunca se toca una alerta ya existente para `(workShiftId, ACTIVIDAD_EN_FRANCO)`. Un reintento no duplica alerta ni notificación, y nunca reabre una alerta resuelta por una persona (mismo guard que `flagOpenShiftOverflowForReview`).
- Severidad `ADVERTENCIA` (requiere decisión), notificación `ALERTA_FICHADA` a `attendanceRecipients` (RRHH activo + responsables de carga del legajo), igual que el resto de las alertas de fichada.
- Texto: título "Actividad registrada en día de franco"; mensaje "La persona tenía franco asignado para esta fecha y registró actividad. Revisá si corresponde reconocer horas trabajadas." Nunca "incumplimiento", "falta" ni "error del empleado".
- Las alertas de puntualidad/duración existentes (`INGRESO_TARDE`, etc.) no se tocaron.

## 10. API (`/api/employee-day-offs`)

| Método | Ruta | Uso |
|---|---|---|
| `GET` | `/?period=YYYY-MM` | Francos (ACTIVO y CANCELADO) visibles en el período. |
| `GET` | `/by-date?date=YYYY-MM-DD&search=&page=&take=` | Modal de la grilla: personas activas del alcance con su franco, convocatoria a feriado y estado de cierre de esa fecha. |
| `PUT` | `/` | Guardado en lote: `{ date, correctionReason?, employees: [{ employeeId, status, notes }] }`. |

- Lote de hasta 500 personas, sin duplicados. Cada ítem es un upsert independiente: nunca "reemplaza la fecha".
- Idempotente: un ítem sin cambios no escribe ni audita. Un `CANCELADO` sobre una fila inexistente no crea nada.
- Concurrencia: advisory lock por `empleado + fecha` dentro de la transacción, más el `@@unique` como garantía final (un `P2002` residual se traduce a 409).

## 11. Permisos

Los tres niveles operativos pueden leer y guardar, siempre dentro de `employeeAccessWhere(user)`:

- Nivel 1 RRHH: todo el padrón.
- Nivel 2: sus `EmployeeAssignment TIME_RESPONSIBLE` vigentes directos. Nivel 3: la unión heredada de los legajos de sus Nivel 2 activos (`PROJECT_CONTEXT.md` §Nivel 2).

El backend verifica el alcance de **cada** `employeeId` del lote antes de escribir: un UUID fuera del alcance devuelve `403 EMPLOYEE_SCOPE_FORBIDDEN` y no se guarda nada. Endpoints autenticados: aplica el limitador global (no son públicos).

## 12. Períodos cerrados

Un franco reinterpreta horas, así que respeta `MonthlyTimeClosure` igual que una corrección horaria (`assertClosurePeriodsWritable`, lock compartido dentro de la transacción):

- Período `ENVIADO`/`APROBADO`/`CORRECCION_PENDIENTE`, Nivel 2/3 → `409 PERIOD_CLOSED`.
- RRHH → permitido sólo con `correctionReason` (si falta, `400 DAY_OFF_CORRECTION_REASON_REQUIRED`). El motivo queda en la auditoría.
- Como en la corrección directa de RRHH de una hora (§14.2 de `WORKED_TIME_ACCOUNTING_MODEL.md`, deuda conocida), el snapshot de un cierre protegido **no** se reconstruye. La grilla y el export leen datos vigentes.
- Un ítem sin cambios en un período cerrado no falla (no escribe nada).

## 13. Auditoría

Un `AuditLog` por fila que cambia, después del commit, con before/after, usuario, empleado y fecha:

- `CREATE` — "Se asignó franco a {Apellido, Nombre · Legajo N} para el {dd/mm/aaaa}."
- `DEACTIVATE` — "Se canceló el franco de … para el …."
- `ACTIVATE` — "Se reactivó el franco de … para el …."
- `UPDATE` — "Se actualizó la nota del franco de … para el …."

Con motivo de corrección de período cerrado se agrega " Motivo: …". Los recálculos de snapshot se auditan con `auditClosureRecalculations`.

## 14. Cachés

- Backend: `clearWorkedTimeDerivedReadCaches()` (grilla por legajo, grilla de período, Por persona, resumen, asistencia, dashboard y cierres), `clearShiftAlertReadCaches()` y `clearNotificationsListCache()`. El módulo nuevo no agrega cachés.
- Frontend: `WORKED_TIME_DERIVED_CACHE_FAMILIES` + `shift-alerts` + `notifications`.

## 15. UI

- Carga de horas (`/horas`): acción "Gestionar francos" en el encabezado y "Gestionar franco" en el detalle de cada celda (mismo modal y mismo servicio). Fecha → personas del alcance con búsqueda → selección múltiple → "Asignar franco" / "Cancelar franco" → guardar → la grilla se refresca sola.
- Celda de franco: `Franco` + horas computadas (`0 h` si no hay nada reconocido) con estilo propio. `—` sigue significando "sin horas registradas".
- Grilla por legajo y panel de cierre: la fila de Horas base muestra el franco del día y, si hubo actividad no computada, la cantidad en el detalle.

## 16. Rollback manual

Ver `backend/prisma/migrations/20261103120000_add_employee_day_off/ROLLBACK.md`. Resumen: quitar el código que usa el modelo, borrar alertas `ACTIVIDAD_EN_FRANCO`, recrear `ShiftAlertType` sin el valor, `DROP TABLE "EmployeeDayOff"`, `DROP TYPE "EmployeeDayOffStatus"` y borrar la fila de `_prisma_migrations`. Las filas `TimeEntry` corregidas a mano quedan con `source = ADMIN` (sin efecto sin franco).

## 17. Límites conocidos

- Una jornada en estado `OBSERVADO` por período protegido no cargó horas, pero sus tramos existen. Si en esa fecha hubo otra jornada y RRHH asigna un franco por corrección, el tope por fila evita minutos negativos pero puede descontar de más. Requiere período cerrado + franco por corrección + dos jornadas el mismo día.
- La reparación técnica de Horas normales (`reconcile-normal-hours.ts`, CLI de staging) reescribe el `source` desde la jornada: una fila reconocida que repare vuelve a ser automática.
- Las alertas de puntualidad/duración de una jornada en franco se siguen generando como hasta hoy.

## 18. Validación (2026-11-03)

- Backend: 199 archivos / 3263 tests en verde (79 omitidos: integraciones opt-in), `tsc --noEmit`, `npm run build`, `prisma validate`.
- Integración contra PostgreSQL local real (`DAY_OFF_IT_DATABASE_URL`, base `clock_it_dayoff`): fichada real por `/clock/photo-punch` y post-proceso real; franco antes y después de la fichada, reintento sin duplicados, reconocimiento por `PATCH`, cancelación y reactivación, dos guardados concurrentes, franco vs. convocatoria en paralelo y UUID fuera del alcance (6/6). También se corrieron las integraciones existentes del fichador (`CLOCK_POSTPROCESS_IT_DATABASE_URL` 10/10, `CLOCK_IT_DATABASE_URL` 21/21).
- Migración: schema anterior + migración = schema nuevo, rollback de `ROLLBACK.md` → schema anterior, reaplicación limpia ("No difference" en los tres pasos).
- Frontend: 118 archivos / 1293 tests, `tsc -b`, build.
- QA visual con la app real (backend y Vite locales contra una base QA desechable, Playwright): 1366, 1440, 1920, tablet 820 y mobile 390 sin scroll horizontal de página ni errores de consola; celda `Franco · 0 h` y `Franco · 6h` (reconocido) en la grilla de período y por legajo, detalle del día, modal (selección múltiple, convocado deshabilitado, guardado con refresco de la grilla sin recargar) y alerta en "Alertas de turnos".

## 19. Franco = Descanso de la rotación (2026-12-14, `feat/unify-rotation-rest-days`)

**Regla de 2026-12-14 (reemplazada en parte por §20).** La única forma de asignar un franco nuevo era el **Descanso** de la grilla de la rotación. "Gestionar francos" (Carga de horas) y su escritura (`PUT /api/employee-day-offs`, `GET /by-date`) se retiraron.

| Situación (día de Descanso de la rotación) | Resultado |
|---|---|
| Sin fichada | Grilla `Franco · 0 h`. Sin falta de ingreso ni inactividad (la obligación ya era `ROTATION_REST_DAY` → sin obligación). |
| Con fichada | La fichada sigue igual y **sus horas computan completas** (sin exclusión, sin aprobación ni reconocimiento). Una `ACTIVIDAD_EN_FRANCO` por jornada, severidad `INFO`, con su notificación ("las horas se contabilizan normalmente y no requieren aprobación"). Reemplaza a la informativa `TRABAJO_NO_PROGRAMADO` que generaba R4.5. |
| Corrección/carga manual | Reglas de siempre (la grilla muestra lo corregido). |

**Criterio único** (`shifts/rotationEntry.ts::isRotationRestDay`): el motivo `ROTATION_REST_DAY` que el resolver central da a la fecha (WORK_OBLIGATION). Así se respetan vigencias, ciclos por equipo y la precedencia: feriado no convocado, convocatoria (con o sin plantilla), régimen `SIN_TURNO` y franco manual histórico lo preceden. Un día sin configuración (`MISSING`) o contradictorio (`CONFLICT`) nunca es franco. La fecha es la del ingreso, después de la asignación a bloque: un nocturno del día anterior que termina en el descanso queda en su bloque (horas intactas, sin alerta de franco).

**Implementación.**
- Fichada: `classifyRotationEntry` (puro, en el request, sin consultas nuevas) → `UNSCHEDULED/REST` → la evaluación de ingreso del post-proceso crea `ACTIVIDAD_EN_FRANCO` si no existe (idempotente ante reintentos; nunca reabre una resuelta).
- Grilla: `rotationObligation.service.ts::loadRotationRestDayKeys` (mismas consultas en lote que la obligación) → `dayOffMarksWithin` agrega la marca `source: "ROTATION"` en `time-grid` y `period-employees`. No escribe ningún registro (nada anticipado) ni toca el índice de exclusión, así que totales, resumen, dashboard, export y cierres ya son coherentes: computan lo trabajado.

**Francos manuales históricos.** Las filas `EmployeeDayOff` se conservan (nunca se borran) con su semántica de §1–§18 (obligación, exclusión de horas automáticas, alerta `ADVERTENCIA`), para no modificar retroactivamente liquidaciones. Se leen por `GET /api/employee-day-offs` y en las grillas con `source: "MANUAL"`. Siguen bloqueando la convocatoria al feriado de ese día (`409 HOLIDAY_WORK_CONFLICTS_DAY_OFF`). Límite: un franco manual futuro cargado antes de este cambio ya no se puede cancelar desde la aplicación.


## 20. Excepciones individuales sobre la rotación (2026-12-15, `feat/rotation-continuation-day-off`)

**Regla vigente** (reemplaza la gestión retirada en §19). Desde Carga de horas («Gestionar francos», encabezado y detalle del día) se **asigna, quita o traslada** el franco de una persona, también el que viene de la rotación. La excepción es sólo de esa persona y fecha: el resto del equipo sigue su grilla. Prevalece sobre la rotación; la convocatoria a feriado sigue bloqueando un franco (y viceversa). El franco de rotación es el **Descanso efectivo** (mismo criterio que `isRotationRestDay`): un feriado no convocado, una convocatoria o el régimen `SIN_TURNO` lo reemplazan, así que ese día no se muestra como franco ni se puede trasladar.

**Modelo** (`EmployeeDayOff`, una fila por persona + fecha, nunca se borra):

| Fila | Significado |
|---|---|
| `DAY_OFF` `ACTIVO` | Franco individual. Sin obligación ese día. |
| `WORKDAY` `ACTIVO` | Se quitó el Descanso de la rotación. 0..10 turnos en `EmployeeDayOffBlock` (FK compuesta `(dayOffId, dayOffKind)` → sólo filas `WORKDAY`). Con turnos, rigen como bloques `OVERRIDE` (fichada, puntualidad, faltas); sin turnos trabaja sin obligación de horario. |
| `CANCELADO` | Rige la rotación / el turno fijo. |
| `transferId` | Las dos filas de un traslado vigente (origen deja de ser franco; destino lo es), escritas en la misma transacción. Un cambio posterior de cualquiera de ellas (otro guardado u otro traslado) desvincula ambas filas y audita la desvinculación; la relación histórica queda en la auditoría. |

**Horas.** `excludesAutomaticHours` distingue la contabilidad: las filas anteriores a esta etapa quedaron en `true` (franco histórico, §1–§18: horas automáticas excluidas, alerta `ADVERTENCIA`, grilla `source: "MANUAL"`); las nuevas en `false` (CHECK: un `WORKDAY` nunca excluye) → lo trabajado **computa normalmente**, alerta `ACTIVIDAD_EN_FRANCO` `INFO`, grilla `source: "INDIVIDUAL"`. No se reinterpretan liquidaciones anteriores.

**Continuación de jornada** (`SHIFT_ROTATION_AUDIT_PLAN.md` §27): un franco individual en un día de continuación no afecta al nocturno anterior (su fecha operativa es el día previo).

**Guardado** (`employeeDayOff.service.ts`, una transacción, timeout 30 s): lock por persona + día (`lockEmployeeDays`) → lock de cobertura → turnos activos (`422 DAY_OFF_TEMPLATE_INVALID`) → estado deseado (`nextState`; turnos sólo al quitar un Descanso de rotación, si no `422 DAY_OFF_BLOCKS_NOT_ALLOWED`) → período cerrado (`409 PERIOD_CLOSED`; al quitar un franco histórico también los meses de los tramos de sus jornadas, p. ej. el nocturno del último día, que además se recalculan) → convocatoria (`409 DAY_OFF_CONFLICTS_HOLIDAY_WORK`) → escritura en lote (consultas acotadas, independientes del tamaño; hasta 500 personas) → superposición entre los turnos elegidos y con los bloques efectivos vecinos, también cuando quitar un franco restituye el turno de la rotación (`409 DAY_OFF_BLOCKS_OVERLAP`; una resolución de bloques por fecha, sin N+1) → alertas de actividad (crea/reabre `INFO` al ganar franco, resuelve al perderlo), incidentes de inactividad (al ganar franco, todos los pendientes de la fecha; al cambiar o quitar el horario de un día sin franco, sólo los de inicios que dejaron de ser obligación), cobertura de novedades y snapshots de cierres. Auditoría `EmployeeDayOff` (CREATE/ACTIVATE/DEACTIVATE/UPDATE, con antes/después y el traslado en la descripción) después del commit. El controlador invalida cobertura, alertas y notificaciones; el frontend, las familias derivadas de horas + `shift-alerts` + `notifications`. Un ítem que no cambia no escribe ni audita. Alcance: `403 EMPLOYEE_SCOPE_FORBIDDEN` si alguna persona del lote está fuera de `employeeAccessWhere`.

**Rollback.** `prisma/rollbacks/20261215190000_employee_day_off_exceptions.down.sql` se niega si hay filas `WORKDAY`, no históricas, con `transferId` o turnos; sin ellas, vuelve al esquema anterior conservando los francos históricos.
