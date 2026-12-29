# Alcance por grupos de turnos en las notificaciones

Estado: implementado (2026-12-17) en `fix/notification-shift-group-scope`. Sin migraciones ni cambios de datos: las notificaciones históricas no se borran.

Complementa: [`SHIFT_ROTATION_AUDIT_PLAN.md`](SHIFT_ROTATION_AUDIT_PLAN.md) §26 (R8, permisos de turnos por grupo), [`NOTIFICATIONS_EVENT_ORDER.md`](NOTIFICATIONS_EVENT_ORDER.md), [`HOUR_CONCEPT_RESPONSIBLES.md`](HOUR_CONCEPT_RESPONSIBLES.md).

## 1. Problema

Un Nivel 3 restringido por grupos de turnos (`User.shiftGroupScopeRestricted`, R8) recibía las notificaciones operativas de **todos** los legajos de su Nivel 2. Caso real: la usuaria Granja recibía avisos de empleados de Oficina y Taller.

Causa: `employeeNotificationRecipients.ts` agregaba como destinatario a todo Nivel 3 supervisado por el Nivel 2 responsable, sin aplicar la restricción por grupos que sí aplica el alcance de legajos (`employeeAccessWhere`). Además, el listado y el contador mostraban todas las filas guardadas del usuario, sin volver a autorizar.

## 2. Regla

| Usuario | Generación | Lectura (listado, total, campana, marcado) |
| --- | --- | --- |
| Nivel 1 | Sin cambios | Sin cambios |
| Nivel 2 | Sin cambios: avisos de sus legajos a cargo | Sin cambios |
| Nivel 3 sin restricción | Sin cambios: hereda todo su Nivel 2 | Sin cambios |
| Nivel 3 restringido | Sólo legajos en su alcance en la **fecha del hecho** | Sólo avisos de legajos en su alcance **vigente**, más los avisos generales |

- "En su alcance" es la regla de `employeeAccessWhere`: el legajo tiene como responsable vigente a un Nivel 2 ACTIVO que lo supervisa, y ese día pertenece (turno fijo HABILITADO o rotación vigente) a un grupo que tienen a la vez ese Nivel 2 y el Nivel 3.
- Los responsables por concepto horario no participan: no abren notificaciones adicionales.
- Un aviso de legajo (`ShiftAlert`, `WorkShift`, `Employee`, `AttendanceInactivityIncident`) sin referencia válida (sin `entityId` o con la entidad inexistente) no se puede autorizar: se oculta al Nivel 3 restringido. Los avisos generales (sin `entityType` o de otro tipo) siguen visibles.

## 3. Implementación

- **Generación** (`employeeNotificationRecipients.ts`): para cada Nivel 3 restringido involucrado, una consulta con `employeeAccessWhereOnDate` (nueva, en `employeeAccess.ts`; `employeeAccessWhere` la usa sin cambios) sobre los legajos del lote que podría heredar. Son 3 consultas por lote más 1 por Nivel 3 restringido distinto, nunca por legajo.
- **Lectura** (`notificationVisibility.ts` y `workforce.service.ts`): Nivel 1, Nivel 2 y Nivel 3 sin restricción siguen por el camino Prisma de siempre. El Nivel 3 restringido usa SQL. Cada sentencia (página, contenido, total, "hay más", contador de la campana y `UPDATE` de leído) abre con un CTE materializado que evalúa el alcance vigente en su propio instante. Después aplica el predicado `notificationVisibleSql` a sus filas. No hay IDs precalculados ni listas `notIn`. El contenido (legajo, incidencias agrupadas y su estado) sale de una sola sentencia que vuelve a autorizar cada aviso; el que dejó de ser visible desde que se leyó la página se descarta entero (`SMART_ATTENDANCE_NOTIFICATIONS.md` §A.4). El orden, los filtros y los cursores en SQL están junto a sus equivalentes Prisma en `notificationListing.ts`.
- **Gemela SQL de la regla** (`restrictedCargaHorariaEmployeeIdsSql` en `employeeAccess.ts`): misma regla que `restrictedCargaHorariaWhere`. Es más estricta en un solo punto: además exige que el propio Nivel 3 siga siendo Nivel 3 ACTIVO. Cambiar una implica cambiar la otra. Una prueba de integración compara ambas sobre una matriz de usuarios, fechas y cambios de permisos.
- **Caché**: el listado del Nivel 3 restringido **no usa** la caché de backend (`notificationsListCache`), ni para leer ni para escribir. Ninguna clave puede atar una respuesta al alcance vigente (ver §4, hallazgo 7). Los demás usuarios conservan la caché de 10 s. No hay otra caché de backend para notificaciones: el contador nunca se cacheó y todas las respuestas llevan `Cache-Control: no-store`.

## 4. Hallazgos de Codex resueltos (3 revisiones, cupo R2 agotado)

| # | Revisión | Hallazgo | Resolución |
| --- | --- | --- | --- |
| 1 | 1.ª | P1: la lista de exclusión se calculaba antes de leer; un aviso insertado en el medio quedaba expuesto | Predicado positivo dentro de cada sentencia |
| 2 | 1.ª | P2: `notIn` con todos los IDs ocultos, sin límite | Filtrado en PostgreSQL con `EXISTS` por entidad; paginación en la base |
| 3 | 1.ª | P2: el marcado como leído no aplicaba el alcance | El mismo predicado dentro del `UPDATE` (no hay otra vía de marcado) |
| 4 | 2.ª | P1: los IDs del alcance se precalculaban y una revocación concurrente no regía | Alcance vigente en un CTE dentro de cada sentencia (gemela SQL) |
| 5 | 2.ª | P2: avisos de legajo con `entityId` nulo eran visibles | Exigen referencia válida y legajo autorizado |
| 6 | 2.ª | P2: pruebas dependientes del orden | Estado de permisos restaurado antes de cada prueba y datos propios en cada una |
| 7 | 3.ª | P1: carrera A → B → A en la caché (respuesta de B guardada bajo la clave de A) | Sin caché de backend para el Nivel 3 restringido |

## 5. Pruebas

- **Unitarias**: resolutor de destinatarios (alcance en la fecha del hecho, una consulta por Nivel 3 restringido, sin consultas extra si no hay ninguno) y controller (sin lectura ni escritura de caché para el restringido; caché intacta para el resto).
- **Integración contra PostgreSQL** (`employeeNotificationRecipients.integration.test.ts`, `NOTIFICATION_RECIPIENTS_IT_DATABASE_URL`), escenario Planta → Granja/Oficina/Taller:
  - **Generación**: productores reales (`ALERTA_FICHADA`, `FALTA_SALIDA` y `FALTA_INGRESO` en lote), pertenencia por fecha (turno fijo y rotación) y un grupo del Nivel 3 que su supervisor no tiene.
  - **Equivalencias**: la gemela SQL contra `employeeAccessWhere` en una matriz de 10 estados de permisos; el camino SQL contra el Prisma en filtros, páginas, cursores y campana.
  - **Visibilidad**: históricas ocultas sin borrarse, referencias no verificables y pérdida total del alcance.
  - **Concurrencia**: inserción intercalada; 6 revocaciones entre resolver el alcance y leer, contar o marcar (grupo del Nivel 3, grupo del supervisor, supervisión, supervisor inactivo, responsable vencido, Nivel 3 inactivo); carrera A → B → A por el controller con la caché real.
  - **Marcado como leído**: revocación y recuperación del grupo.
  - Cada prueba pasa sola y dentro del archivo.
- **Detección del defecto**: las regresiones de concurrencia, revocación y caché fallan con el algoritmo anterior (emulado temporalmente) y pasan con la corrección.
- **Resultado final**: suite completa del backend (267 archivos, 4752 pruebas), integraciones de notificaciones, R8, post-proceso de fichadas, francos y supervisión (136), typecheck y build en verde.

## 6. Riesgos residuales

- **Regla duplicada**: la gemela SQL tiene que mantenerse junto a `restrictedCargaHorariaWhere`. La prueba de equivalencia lo controla, pero corre como integración contra PostgreSQL.
- **Rendimiento con volumen real**: el Nivel 3 restringido recalcula el alcance en cada sentencia y no tiene caché de backend. La consulta a la entidad de origen se resuelve sobre las entidades de los legajos en alcance. Validado con `EXPLAIN` sólo en local; queda pendiente un `EXPLAIN ANALYZE` en staging.
- **Instante de cada sentencia**: cada sentencia ve una foto al empezar. Una revocación confirmada después rige desde la sentencia siguiente.
- **Caché del frontend**: guarda 10 s lo que esa sesión ya recibió; no permite obtener datos nuevos del backend.
- **Alternativa sin duplicación**: agregar `employeeId` a `SystemNotification` (migración y backfill). No se hizo.
