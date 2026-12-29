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
