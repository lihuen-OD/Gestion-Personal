# Notificaciones inteligentes de asistencia

Fecha: 2026-12-29
Estado: implementado y probado **sólo en local** (PostgreSQL descartable). Ninguna migración aplicada en bases compartidas.
Continúa: `NOTIFICATIONS_EVENT_ORDER.md` (cambia el criterio de orden), `NOTIFICATION_SHIFT_GROUP_SCOPE.md`, `SHIFT_EXIT_SINGLE_NOTIFICATION_POLICY_13G.md`, `MISSING_EXPECTED_ENTRY_15M19B.md`.

Dos funcionalidades independientes:

- **A. Agrupación** (global): una notificación por destinatario, legajo y jornada.
- **B. Evaluación flexible y diferida** (por grupo de turnos): `NORMAL` por defecto en todos los grupos.

## A. Agrupación

### A.1 Modelo

Una fila de `SystemNotification` con `operationalDate` **es** la notificación agrupada (`type = ASISTENCIA_JORNADA`, `entityType = Employee`, `entityId` = legajo). Así, visibilidad, permisos y enriquecimiento de `employee` funcionan sin reglas nuevas. Sus hechos están en `SystemNotificationIncident`.

| Garantía | Cómo |
|---|---|
| Una notificación por destinatario + legajo + jornada | Único `(recipientUserId, entityType, entityId, operationalDate)` |
| Un hecho no se repite | Único `(notificationId, entityType, entityId)` |
| Escrituras simultáneas | Una transacción: crea si falta (`ON CONFLICT DO NOTHING`), bloquea las filas en orden de `id` y agrega |
| Estado individual | Se lee de la entidad de origen (`ShiftAlert`, `WorkShift`, `AttendanceInactivityIncident`) al listar; no se copia |

Los avisos anteriores a la migración quedan con `operationalDate` NULL: no se fusionan ni se borran.

Entran `ALERTA_FICHADA`, `FALTA_SALIDA`, `FALTA_INGRESO` y `SIN_ACTIVIDAD_REGISTRADA`. No entran el intento de ingreso con jornada abierta, cierres, correcciones ni novedades pendientes. **No cambian los tiempos ni las condiciones de detección**: sólo dónde se escribe el aviso.

### A.2 Fecha de la jornada

`workShiftOperationalDateKey` (la misma que usa asistencia): un turno noche del 29/12 23:00 al 30/12 07:00 es la jornada del 29/12, aunque se fiche después de medianoche. En las faltas sin registro es la fecha operativa del incidente. Varios tramos de una fecha comparten notificación.

### A.3 Actividad, lectura y orden

| Suceso | Estado | `lastActivityAt` / `revision` |
|---|---|---|
| Primera incidencia | No leída | ahora / 1 |
| Otra incidencia, o alerta reabierta | Vuelve a no leída | ahora / +1 |
| Se corrige el texto o los minutos | Sin cambios | sin cambios |
| Se resuelve o descarta | Sin cambios (se ve el estado nuevo) | sin cambios |
| Reproceso idéntico | Ninguna escritura efectiva | sin cambios |

**Orden**: `lastActivityAt DESC, createdAt DESC, id DESC`. Reemplaza a `eventAt` como primera clave. Los avisos previos toman `lastActivityAt = eventAt` y conservan su lugar relativo. Desde/Hasta sigue filtrando por `eventAt`, que en las agrupadas es 00:00 Argentina de la jornada.

Consecuencia: un aviso recuperado por catch-up queda arriba, porque es actividad nueva; la tarjeta destaca "Jornada del dd/mm/aaaa". Antes quedaba en su lugar cronológico.

**Marcar como leída** recibe la `revision` que se estaba viendo. Si entró otra incidencia, no marca nada (`count: 0`) y la pantalla se actualiza.

### A.4 Permisos

Los destinatarios se resuelven por hecho, como antes: cada uno sólo tiene en su notificación las incidencias que le correspondían. El estado vigente se informa sólo si el legajo sigue en el alcance del usuario (`employeeAccessWhere`).

## B. Evaluación flexible y diferida

Para grupos donde es habitual que una persona haga un turno distinto del programado. El código no nombra ningún grupo ni turno: todo sale de la configuración.

### B.1 Modelo

| Tabla | Qué guarda |
|---|---|
| `ShiftGroupEvaluationMode` | Modalidad del grupo **con fecha**: `NORMAL` o `FLEXIBLE_DIFERIDO`; `shadow` sólo con `NORMAL`. Sin filas = `NORMAL` |
| `ShiftTemplateVersion` | Historia de horario, tolerancias, límites, grupo y estado de cada turno |
| `FlexibleShiftEvaluation` | Resultado por legajo y jornada (único), con copia del turno programado, el detectado, las fichadas y los umbrales usados |

`ShiftTemplateVersion` la escribe un **trigger** de `ShiftTemplate`, para que ningún camino de escritura (API, importaciones, SQL) la saltee. Un turno nuevo rige desde el día de su alta; un cambio o una baja, desde el día siguiente. La migración carga la versión vigente con fecha del día en que se aplica: no inventa historia anterior.

### B.2 Qué jornadas alcanza

La del legajo que ese día tiene **una sola** obligación, con horario, de un turno cuyo grupo está en `FLEXIBLE_DIFERIDO`. Siguen en la evaluación de siempre: turnos `SIN_HORARIO_FIJO` (tampoco son candidatos), días con varios bloques, francos, feriados sin convocatoria y todo grupo en `NORMAL`.

Fecha de la jornada: la del turno del grupo cuyo inicio queda más cerca de la entrada (llegar antes pesa el doble que llegar tarde). 23–07 es del día en que empezó. Se usa el mismo criterio al ingresar, al salir y al evaluar.

### B.3 Decisión (`flexibleShiftSelection.ts`)

1. El turno programado completo.
2. Otro turno del grupo completo → sin aviso, aunque parezca una tardanza del programado.
3. El incompleto más cercano; ante diferencias chicas, el programado. Sólo respecto del programado se **afirma** una tardanza o salida anticipada; respecto de otro turno es **posible**.
4. Nada calza, o dos turnos son indistinguibles → `HORARIO_NO_IDENTIFICADO`.

"Completo" = entrada y salida dentro de las tolerancias del turno detectado. Entrar antes, salir después o trabajar menos horas no avisan por sí solos.

Programado 07–15, con turnos 07–15, 15–23 y 23–07:

| Trabajado | Resultado |
|---|---|
| 07–15, 15–23, 23–07 | Sin aviso |
| 08–15 | Tardanza de 1 h |
| 16–23 | Posible tardanza de 1 h |
| 15–22 | Posible salida anticipada de 1 h |
| 16–22 | Ambas posibles, en una notificación |
| 10–18 | Horario no identificado; se conservan las 8 h |
| Sin fichadas | Posible ausencia, salvo franco, novedad u horas manuales |

Umbrales iniciales, **a revisar con los datos de la sombra**: 50 % del turno trabajado, 120 min de desvío máximo, 30 min para distinguir dos turnos, 30 min de margen.

### B.4 Cuándo

En el mantenimiento existente, después del fin más tardío de los turnos del grupo + su tolerancia + el margen (en el ejemplo, 07:50 del día siguiente). Si hay una jornada en curso, espera hasta su límite + el margen; después evalúa sin salida (`SALIDA_FALTANTE`), sin afirmar tardanza ni ausencia. Evaluación, alertas y avisos se confirman en una transacción: un reintento o una segunda instancia no duplican. Tras una caída recupera hasta 7 fechas por corrida.

Mientras tanto no se generan ingreso tarde o anticipado, salida anticipada o tardía, fuera de turno, jornada insuficiente ni falta de ingreso. **Siguen inmediatos** jornada extendida, conceptos, falta de salida, actividad en franco y problemas de configuración.

La evaluación es única: una corrección manual posterior no la rehace; la alerta se resuelve como cualquier otra.

### B.5 Horas y vencimientos

No se modifican horas, turno asignado, rotación, conceptos, cierres ni exportaciones: la jornada guarda lo mismo que en `NORMAL`.

`openShiftMonitor` y `expireOpenWorkShifts` no cambiaron: el límite se cuenta desde la entrada real. Única diferencia, sólo en jornadas flexibles abiertas cuya entrada **no** coincide con el turno adoptado: el límite es el mayor entre los turnos posibles y el que ya tenía, y no se avisa olvido de salida por el fin programado. Así un turno mal asociado con límite corto no la vence antes. Nunca acorta un límite ni toca una jornada cerrada.

Fuera de alcance, sin cambios: `ALERT_ONLY` deja la jornada abierta indefinidamente.

### Duraciones en pantalla

`50 min`, `1 h`, `1 h 15 min`, `2 h`: sin decimales ni redondeo. Se usa `formatMinutes` (backend, textos de avisos) y `formatDurationMinutes` (frontend, diferencias en Alertas de turnos). Los datos y la API siguen en minutos. Los avisos ya guardados conservan su texto.

### B.6 Limitaciones conocidas

- Un turno alternativo completo tapa una tardanza real del programado si ambos se superponen. Riesgo aceptado.
- `JORNADA_EXTENDIDA` usa el máximo del turno adoptado, no el del detectado.
- Los días con varios bloques no son flexibles.
- La modalidad se administra por API; no hay pantalla.
- En sombra, las alertas actuales se comparan por tipo, no por minutos.

### B.7 Dependencias y orden de despliegue

1. Migraciones `20261229120000`, `20261229130000`, `20261229130100` (aditivas). Los valores de enum van en su propia migración porque PostgreSQL no permite usarlos en la transacción que los crea.
2. Backend: requiere las tres.
3. Frontend: requiere el backend nuevo para ver las incidencias agrupadas.

El fichador no cambia. Reversión: primero frontend y backend, después `prisma/rollbacks/20261229130100…` y `20261229120000…`; ambos abortan si ya hay datos nuevos. Los valores de enum quedan.

### B.8 Activación (pendiente de aprobación expresa)

Nada queda activo al desplegar. Los cambios de modalidad rigen desde mañana o después y quedan auditados.

1. Verificar en el entorno que los turnos del grupo tienen horario, tolerancias y límites correctos, y que hay una fila de `ShiftTemplateVersion` por turno.
2. Sombra: `PUT /api/shifts/groups/:id/evaluation-mode` con `{"mode":"NORMAL","shadow":true,"effectiveFrom":"AAAA-MM-DD"}`. No crea alertas ni avisos.
3. Dejarla al menos un ciclo completo de rotación. Revisar `GET /api/shifts/groups/:id/flexible-evaluations?dateFrom&dateTo`:
   - `onlyCurrent`: avisos que dejarían de enviarse; confirmar que eran cambios de turno.
   - `onlyFlexible`: avisos nuevos; confirmar que corresponden.
   - `HORARIO_NO_IDENTIFICADO`: si son muchos, falta un turno o hay que ajustar umbrales.
4. Con aprobación: mismo `PUT` con `{"mode":"FLEXIBLE_DIFERIDO","shadow":false,…}`.
5. Al día siguiente, después del último turno, comprobar que hay una evaluación por legajo obligado y que no aparece `FLEXIBLE_SHIFT_EVALUATION_FAILED` en los logs.

Desactivar: `PUT` con `{"mode":"NORMAL","shadow":false,…}`. Las evaluaciones y alertas anteriores se conservan.

### B.9 Pruebas

`flexibleShiftSelection.test.ts` (reglas) y `clock/flexibleShift.integration.test.ts` (fichadas reales por la app contra PostgreSQL, `FLEXIBLE_SHIFT_IT_DATABASE_URL`).
