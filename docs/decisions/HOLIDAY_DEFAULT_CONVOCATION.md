# Convocatoria a feriados por defecto

Fecha: 2026-12-15; §7 agregado el 2026-12-16. Continúa y modifica `WORKED_TIME_ACCOUNTING_MODEL.md` §20 (quién debe trabajar un feriado). La convocatoria no cambia cuánto vale la hora: multiplicadores y Horas Especiales siguen igual. La única excepción es quien RRHH deja fuera del feriado (§7).

## 1. Regla

Desde la fecha de corte, un feriado obliga a trabajar a quien ese día tendría que trabajar si no fuera feriado. En "Gestionar feriados" se desmarca a quien no debe hacerlo.

| Situación de la persona en el feriado | Sin cargar nada | Excluida | Convocada expresamente |
|---|---|---|---|
| Turno fijo, turno de rotación o franco quitado con horario | Trabaja su turno | No trabaja | Trabaja su turno o el elegido |
| Descanso de rotación, día sin turno, `SIN_TURNO`, franco quitado sin horario | No trabaja | Igual | Trabaja: con turno, si se elige; sin turno, se controla la ausencia del día |
| Continuación de una noche anterior | No se exige otro ingreso | Igual | Exige elegir un turno (`422 HOLIDAY_WORK_CONTINUATION_TEMPLATE_REQUIRED`) |
| Franco individual | No trabaja | Igual | Se rechaza (`409 HOLIDAY_WORK_CONFLICTS_DAY_OFF`) |

Quien está excluido y trabaja igual computa sus horas, con el valor del feriado si la regla lo alcanza (§7: a quien no participa del feriado no lo alcanza). Su fichada se trata como trabajo no programado. Excluir a alguien en el feriado no toca la noche que empezó la víspera.

## 2. Persistencia

- `HolidayWorkAssignmentStatus` agrega `EXCLUIDA`. `ACTIVA` es la convocatoria expresa y `CANCELADA` significa "sin excepción": decide la política de la fecha.
- `HolidayConvocationPolicy(effectiveFrom, convokedByDefault)`: rige la fila con mayor `effectiveFrom` que no supere la fecha. Sin fila rige la convocatoria expresa.

Se guarda la política por fecha, en lugar de crear una fila por empleado, para que las altas y los cambios de turno posteriores se reflejen solos.

## 3. Transición

La migración `20261216120000_add_holiday_default_convocation` inserta el corte en el día siguiente (fecha argentina):

- Hoy y todo lo anterior conservan exactamente la convocatoria expresa: ninguna hora, novedad, incidente ni cierre se reinterpreta.
- Un feriado futuro que ya tenía convocados también la conserva, porque se preparó con el criterio anterior. El día siguiente vuelve a regir el modelo nuevo.
- Una fecha con convocatoria expresa no admite exclusiones (`422 HOLIDAY_WORK_EXCLUSION_NOT_AVAILABLE`).

**Al desplegar:** la cobertura de novedades ya guardada sobre feriados futuros no se recalcula sola: ver §6.

Rollback: `prisma/rollbacks/20261216120000_add_holiday_default_convocation.down.sql`. Se niega si ya hay exclusiones o si el corte ya empezó a regir.

## 4. Resolución

`resolveExpectedShift` es el único lugar que decide: con convocatoria por defecto y sin convocatoria expresa resuelve el día como uno común. `resolveExpectedWorkday`, la obligación (faltas e inactividad), el fichador, las alertas, las novedades, la carga de horas y la vista previa lo consumen; ninguno repite la regla.

`convoked` sale siempre de la obligación de asistir (`WORK_OBLIGATION`). Una jornada que Novedades no puede resolver (`UNRESOLVED`, por falta de turno u horario) no convoca a nadie.

## 5. Guardado

`PUT /shifts/holiday-work/assignments` mantiene su contrato: lote atómico, alcance por legajo, `409 PERIOD_CLOSED`, locks por empleado y día, y auditoría por persona. Además, en las fechas con convocatoria por defecto:

- resuelve los incidentes pendientes de inactividad y falta de ingreso que quedaron sin obligación;
- recalcula la cobertura de novedades sólo de quienes cambiaron (como hasta ahora);
- acepta hasta 2000 personas por guardado.

**Guardado e incidentes a la vez.** En estas fechas, los generadores de falta de ingreso e inactividad toman el mismo lock de persona y día que el guardado y revalidan la obligación antes de crear (`shifts/holidayObligation.ts`). Si el incidente se creó antes, el guardado lo resuelve; si la exclusión se guardó antes, no se crea. Un incidente ya resuelto no se notifica.

**Identidad del incidente.** En estas fechas, la falta de ingreso de un turno fijo guarda el inicio programado que la originó (`scheduledStartAt`, igual que las de rotación). La inactividad diaria queda sin inicio. Al cambiar el horario se resuelven sólo las faltas de inicios que ya no rigen. Una ausencia tiene un solo incidente vigente: con el lock tomado, cada generador revisa si el otro ya la registró. Los días comunes y los feriados anteriores conservan la identidad por día, y los registros sin inicio no se reinterpretan. No requiere migración.

**Restitución.** Si la obligación vuelve a existir (se quita la exclusión o se repone el horario), el incidente que el sistema había resuelto por ese motivo vuelve a quedar pendiente en la misma fila, sin repetir el aviso. Cada fila se revisa con su propia evidencia: la inactividad diaria exige que no haya ninguna actividad ese día; la falta de ingreso, que no haya un ingreso de ese turno. Una novedad vigente justifica ambas. Si el día tiene horas cargadas pero falta el ingreso, la inactividad queda resuelta y se registra la falta de ingreso aparte. Nunca se restituyen los revisados por una persona ni los resueltos por un ingreso o un franco (`time-entries/holidayIncidents.ts`).

## 6. Transición de novedades ya cargadas

`npm run novelties:coverage:holiday-default` (en `backend/`) recalcula la cobertura sólo en los feriados con convocatoria por defecto. No toca fechas anteriores al corte, feriados que conservan la convocatoria expresa ni períodos cerrados. Es idempotente y usa una transacción por feriado.

1. Desplegar la migración y el backend nuevo. El script se corre después, para incluir las novedades cargadas en el medio.
2. Respaldar la base (en Neon, una rama).
3. Dry-run, en un horario de poco uso: toma el lock global de cobertura mientras calcula cada feriado. En una base no local exige `--target=<host>/<base>`.
4. Revisar `changedDays`, `pendingReviewDays`, `droppedResolutions`, `protectedPeriodsSkipped` y `failures`. Una resolución manual se descarta sólo si el día ya se puede calcular, y queda auditada.
5. Aplicar: `-- --apply --backup=<archivo nuevo, fuera del repo> --target=<host>/<base>`. El archivo guarda las filas previas de esos feriados.
6. Repetir el dry-run: `changedDays` tiene que dar 0 en todos. Un feriado en `failures` no se escribió; se corrige la causa y se vuelve a correr.
7. Reiniciar el backend, o esperar a que venzan sus cachés, para ver los valores nuevos.

Reversión: restaurar la rama, o las filas del respaldo si todavía no hubo otros cambios sobre esos días.

## 7. Empleados que no participan del feriado

En Configuración → Horas Especiales, una regla `FERIADO` puede tener empleados que no participan (`DoubleHourRuleExcludedEmployee`, sólo RRHH). Vale para todas las fechas de la regla.

| | Excluido en la regla | Además, convocado expresamente esa fecha |
|---|---|---|
| Multiplicador de esa regla | No lo recibe | No lo recibe |
| Obligación, faltas, inactividad y avisos | Ninguna | Las de su turno o el elegido |
| Novedades | Día de feriado sin obligación (0 h) | Según la obligación de ese día |
| Fichadas y horas | Se registran y computan normalmente | Igual |

- **Multiplicador.** El motor descarta la regla para esa persona antes de evaluar el resto del alcance. Prevalece sobre «Limitar a empleados específicos», que conserva su significado. Las demás reglas que caigan ese día se siguen aplicando, incluido otro feriado que no la excluya.
- **Obligación.** Si dos reglas `FERIADO` caen en la misma fecha, alcanza con que una la excluya. `loadHolidayRuleExclusions` / `holidayRuleExclusions` (`shifts/holidayConvocationPolicy.ts`) es la única fuente y sólo interviene con convocatoria por defecto: un feriado con convocatoria expresa conserva su criterio de asistencia.
- **Encargados.** Nivel 2 y 3 convocan o excluyen por fecha (§5) y ven quién no participa dentro de su alcance, pero no modifican la regla.
- **Cambios posteriores.** Guardar la regla sigue la misma política que cualquier otra edición (`WORKED_TIME_ACCOUNTING_MODEL.md` §15): en los períodos abiertos recalcula multiplicadores y novedades de todas las fechas de la regla, también las pasadas. Los períodos cerrados no cambian. En las fechas con convocatoria por defecto, los incidentes de quien entra o sale de la exclusión se resuelven o restituyen como en §5. Lo mismo al inactivar, cambiar las fechas o eliminar la regla.
- **Concurrencia.** El guardado de la regla tiene el lock global de cobertura; los generadores de incidentes lo toman compartido después del de persona y día.
- **Validación.** Sólo una regla `FERIADO` admite exclusiones (`400 DOUBLE_HOUR_RULE_EXCLUSION_REQUIRES_HOLIDAY`). Para cambiar la clasificación hay que enviar la lista vacía.

Migración `20261216130000_add_double_hour_rule_excluded_employees`: aditiva, la tabla nace vacía y ninguna regla existente cambia. Su rollback se niega si hay excluidos.
