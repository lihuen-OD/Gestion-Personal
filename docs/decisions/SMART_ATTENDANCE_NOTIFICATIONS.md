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

`workShiftOperationalDateKey` (la misma que usa asistencia): un turno noche del 29/12 23:00 al 30/12 07:00 es la jornada del 29/12, aunque se fiche después de medianoche. Si la jornada la gobierna la evaluación flexible, la fecha es la fijada en `WorkShiftAttendanceDate` (§B.2). En las faltas sin registro es la fecha operativa del incidente. Varios tramos de una fecha comparten notificación.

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

**Marcar como leída** exige la `revision` que se estaba viendo. Sin ella, o si entró otra incidencia, no marca nada (`count: 0`) y la pantalla se actualiza. La condición va en el mismo `UPDATE`, en los dos caminos de permisos. Los avisos individuales (sin `operationalDate`) se marcan sin revisión, como siempre.

### A.4 Permisos

Los destinatarios se resuelven por hecho, como antes: cada uno sólo tiene en su notificación las incidencias que le correspondían. El estado vigente se informa sólo si el legajo sigue en el alcance del usuario.

El contenido (incidencias, legajo, nombre y estado) sale así:

- **Nivel 3 restringido por grupos** (`restrictedNotificationPage`): filas, contenido, total y "hay más" salen de **una sola sentencia**, con el alcance vigente. No hay un segundo paso que autorizar ni un aviso que descartar: la respuesta corresponde entera a un instante. Una revocación confirmada antes de esa sentencia ya rige; una posterior rige en el pedido siguiente.
- **El resto** (`loadAttendanceIncidents`): sólo avisos propios, en una lectura aparte. Conservan lo ya recibido, por la decisión de `NOTIFICATION_SHIFT_GROUP_SCOPE.md`; el estado sí exige alcance.

Una incidencia que entra después de esa lectura no se pierde: marcar como leída con la revisión anterior no la oculta (A.3).

## B. Evaluación flexible y diferida

Para grupos donde es habitual que una persona haga un turno distinto del programado. El código no nombra ningún grupo ni turno: todo sale de la configuración.

### B.1 Modelo

| Tabla | Qué guarda |
|---|---|
| `ShiftGroupEvaluationMode` | Modalidad del grupo **con fecha**: `NORMAL` o `FLEXIBLE_DIFERIDO`; `shadow` sólo con `NORMAL`. Sin filas = `NORMAL` |
| `ShiftTemplateVersion` | Historia de horario, tolerancias, límites, grupo y estado de cada turno |
| `FlexibleShiftEvaluation` | Resultado por legajo y jornada (único; el de la sombra es otra fila), con copia del turno programado, el detectado, las fichadas y los umbrales usados |
| `WorkShiftAttendanceDate` | Fecha operativa fijada de cada jornada flexible, la entrada con la que se determinó y el grupo y turno programado con los que empezó |
| `FlexibleEvaluationRetry` | Evaluaciones sin terminar, por fecha y persona (las de la sombra, aparte). La fila se borra al resolverse |

`ShiftTemplateVersion` la escribe un **trigger** de `ShiftTemplate`, para que ningún camino de escritura (API, importaciones, SQL) la saltee. Un turno nuevo rige desde el día de su alta; un cambio o una baja, desde el día siguiente. La migración carga la versión vigente con fecha del día en que se aplica: no inventa historia anterior.

### B.2 Qué jornadas alcanza

La del legajo que ese día tiene **una sola** obligación, con horario, de un turno cuyo grupo está en `FLEXIBLE_DIFERIDO`. Siguen en la evaluación de siempre: turnos `SIN_HORARIO_FIJO` (tampoco son candidatos), días con varios bloques, francos, feriados sin convocatoria y todo grupo en `NORMAL`.

**Reglas de la fecha.** La obligación se resuelve con las reglas de turno vigentes ese día (`shiftTemplateAsOf.ts` sobre `ShiftTemplateVersion`): horario, tolerancias, estado y grupo, en turnos fijos, rotaciones, excepciones y convocatorias con turno propio. Cambiar o desactivar un turno después no reinterpreta la jornada ni elimina la obligación. `NORMAL` sigue leyendo la plantilla actual.

**Cada jornada pertenece a una sola fecha** (`sessionDateKeys`). 23–07 es del día en que empezó. Única regla al ingresar, al salir, al evaluar y al buscar evidencia en los chequeos de siempre. Las entradas se recorren en orden y cada una depende sólo de la **inmediata anterior**, ya resuelta:

1. Se comparan los turnos posibles de la fecha de la entrada y las dos vecinas, sean del grupo que sean: en una fecha flexible, los de su grupo; en las demás, lo programado y los turnos de los grupos vecinos. Gana el de inicio más cercano (llegar antes pesa el doble que llegar tarde).
2. Si la persona salió y volvió antes de que terminara el turno de su entrada anterior —el de la fecha a la que quedó asignada—, la nueva entrada va con ella, salvo que esté en horario para un turno de otra fecha.

Por eso, una vez empezada la jornada siguiente no se vuelve a la anterior.

Ejemplo: lunes 23–07 (grupo A) y martes 01–09 (grupo B). Una entrada el martes 00:30 es del martes; el lunes queda como posible ausencia. Con entradas lunes 23:00, martes 01:00 y martes 03:00, la última es del martes.

**Invariantes de atribución.** Todo productor nuevo tiene que respetarlos:

1. **Una fecha por jornada, fijada.** El primero que la necesita (normalmente, la evaluación del ingreso) la guarda en `WorkShiftAttendanceDate`; los demás la leen, en paralelo o días después. Nadie espera al post-proceso de la fichada: si está demorado, agotado o el proceso se reinició, quien la necesita la resuelve con la misma regla (`flexibleAttendanceDates`) y la deja fijada. La evaluación diferida fija también las jornadas vecinas que descartó. Cambiar asignación, grupo o turno no la mueve. Sólo se vuelve a determinar si se corrige la hora de entrada; los avisos ya enviados quedan donde estaban.
2. **La misma fecha en todos los avisos**: alertas inmediatas, falta de salida, olvido de salida, tardanza, salida anticipada, evaluación diferida, reintentos y evaluaciones agotadas. Quien avisa por `workShiftId` no calcula la fecha: la resuelve `recordAttendanceIncident`.
3. **Cada ausencia tiene un solo dueño.** Si la fecha es flexible, o ya se evaluó como tal, sólo la evaluación flexible la crea o la corrige por actividad. Falta de ingreso (intradiario, cola de ayer y fechas transcurridas) e inactividad la excluyen de **todos** sus pasos, no sólo del alta. Francos, novedades, feriados y la revisión de una persona siguen actuando sobre el incidente.
4. **Una entrada no justifica dos fechas.** La de una jornada fijada en una fecha tampoco es evidencia de ingreso para un turno `NORMAL` de otra, ni actividad del día en el control diario (tampoco su salida ni sus horas).
5. **Una jornada procesada en `NORMAL` sigue en `NORMAL`.** Si el paso de ingreso terminó y no fijó la fecha, no era flexible: un cambio posterior de asignación, grupo o turno no la vuelve a decidir, y los reingresos de esa fecha siguen con ella. La salida y los chequeos de siempre la controlan como hasta entonces y la evaluación diferida la omite. Regla única: `shiftsProcessedAsNormal`. Si se corrige la hora de entrada, sí se vuelve a decidir.
   **Y al revés: la que empezó en `FLEXIBLE_DIFERIDO` sigue flexible.** Si después la persona pasa a un grupo `NORMAL` o queda sin turno, la salida no se evalúa en `NORMAL` y la evaluación diferida la resuelve con el grupo y el turno guardados al empezar (`loadStartedShifts`). Si el grupo nuevo también es flexible, rige el nuevo. Un franco o feriado sin convocatoria cargado después sigue eximiendo.
6. **Una fecha evaluada conserva su obligación.** Al corregirla se usan el turno y el grupo con los que se evaluó, no la asignación actual.
7. **La sombra no participa.** Lo productivo carga sólo grupos en `FLEXIBLE_DIFERIDO`; uno en sombra es para él un grupo `NORMAL` más (§B.8).
8. **`NORMAL` y las horas no cambian.** Una jornada `NORMAL` no tiene fecha fijada y usa `workShiftOperationalDateKey`. Francos, horas manuales y liquidaciones usan siempre esa regla, también en jornadas flexibles.

### B.3 Decisión (`flexibleShiftSelection.ts`)

1. El turno programado completo.
2. Otro turno del grupo completo → sin aviso, aunque parezca una tardanza del programado.
3. El incompleto más cercano; ante diferencias chicas, el programado. Sólo respecto del programado se **afirma** una tardanza o salida anticipada; respecto de otro turno es **posible**.
4. Nada calza, dos turnos son indistinguibles o falta cobertura por un hueco → `HORARIO_NO_IDENTIFICADO`.

La cobertura es el tiempo trabajado dentro del turno, sin los huecos entre tramos y sin contar dos veces lo superpuesto. Entrar y salir en horario no alcanza: con 07:00–07:10 y 14:50–15:00 no se reconoce el turno. Debajo del 50 % sólo se acepta el programado si llegó en horario y se fue antes de la mitad (salida anticipada). Un resultado incompleto siempre tiene un hallazgo.

**Qué se afirma en los avisos:**

| Evidencia | Turno | Texto |
|---|---|---|
| Entrada y salida del programado | Confirmado | "después del inicio de su turno…" |
| Entrada y salida de otro turno, incompleto | Probable | "el turno más probable es…; si fuera ese turno…" |
| Falta la salida (`SALIDA_FALTANTE`) | Hipótesis por la entrada, aunque sea el programado | "falta registrar la salida… no se puede confirmar que lo haya trabajado" |
| Ninguno calza | No identificado | "sin que se reconozca ningún turno del grupo" |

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
| 07–07:10 y 14:50–15 | Horario no identificado (20 min trabajados) |
| Sin fichadas | Posible ausencia, salvo franco, novedad u horas manuales |

Umbrales iniciales, **a revisar con los datos de la sombra**: 50 % del turno trabajado, 120 min de desvío máximo, 30 min para distinguir dos turnos, 30 min de margen.

### B.4 Cuándo

En el mantenimiento existente, después del fin más tardío de los turnos del grupo + su tolerancia + el margen (en el ejemplo, 07:50 del día siguiente). Si hay una jornada en curso, espera hasta su límite + el margen; después evalúa sin salida (`SALIDA_FALTANTE`), sin afirmar tardanza ni ausencia. Un reingreso que todavía se está guardando y va a ser de esa fecha también la hace esperar, hasta que se confirma o vence su plazo (60 s); el de otra fecha o persona, no. Evaluación, alertas y avisos se confirman en una transacción: un reintento o una segunda instancia no duplican. Tras una caída recupera hasta 7 fechas por corrida.

**Pendientes y reintentos.** El recorrido por fechas nunca espera a una persona. Lo que falla o sigue en curso se anota en `FlexibleEvaluationRetry` **antes** de avanzar el punto de control, así no frena a nadie ni se pierde en un reinicio. Si falla la fecha completa, se anota la fecha (`target = "*"`).

Estados de la fila. "Reclamada" no es un valor de `status`: es `PENDIENTE` con el vencimiento del reclamo en `nextAttemptAt`.

| Desde | Suceso | Hasta | Condición y efecto |
|---|---|---|---|
| — | No terminó (error o en curso) | `PENDIENTE` | Una fila por fecha y persona; si ya existe, queda la existente. Error: intento 1. En curso: 0 |
| `PENDIENTE` vencida | La toma un proceso (`claimDue`) | Reclamada | Sólo con menos de 30 intentos. Suma uno en la misma escritura; vence en la espera que corresponda, mínimo 10 min, contados desde ese momento |
| Reclamada | Evaluada, o ya no corresponde (`resolve`) | Se borra | Reclamo vigente |
| Reclamada | Sigue en curso (`wait`) | `PENDIENTE`, a 1 min | Reclamo vigente. Devuelve el intento |
| Reclamada | Falla (`fail`) y quedan intentos | `PENDIENTE`, a la espera que corresponda | Reclamo vigente |
| Reclamada | Falla el intento 30 | `AGOTADA` | Reclamo vigente. Aviso a RRHH en la misma transacción |
| Reclamada | El proceso muere, con intentos | `PENDIENTE` vencida | Al vencer el reclamo, sola |
| Reclamada | El proceso muere en el intento 30 (`exhaustInterrupted`) | `AGOTADA` | A las 12 h, cuando vence el reclamo. Ídem aviso |
| `AGOTADA` | Termina tarde el proceso que la había tomado | Se borra | Nadie la reinició: la evaluación quedó hecha |
| `PENDIENTE` por error o `AGOTADA` | RRHH pide reintentar | `PENDIENTE`, ya, 0 intentos | Auditado. Invalida cualquier reclamo anterior |

**Reclamo vigente** = mismo `attemptCount` y mismo `nextAttemptAt` que al tomarla, en la condición de la escritura. El número solo no alcanza: vuelve a 0 con un reinicio y baja al esperar.

- Un error se reintenta a 1 min, 2, 4… hasta cada 12 h, con un máximo de 30 intentos (más de 10 días). Después queda `AGOTADA` hasta que se pida reintentar por API, con un log crítico y un aviso a RRHH por fecha (`EVALUACION_NO_COMPLETADA`, sin nombres), confirmado en la misma transacción. La sombra sólo deja el log.
- Cerrar, posponer o dar por fallido un intento exige el reclamo vigente: un resultado viejo no pisa ni borra lo nuevo.
- Una jornada en curso se mira en cada tick y no gasta intentos: la acota su propio límite.
- El intento se cuenta al tomarlo, así una caída en el medio no genera un ciclo ni un intento 31. Hasta 100 por corrida, por orden de vencimiento y de a una fecha: cada una se reclama recién al trabajarla.
- Mientras trabaja, antes de cada persona, el proceso renueva el reclamo si le quedan menos de 5 min: una fecha larga no se la quita otra instancia ni gasta intentos. Si muere, vence a los 10 min como siempre.
- Dos horas distintas: la del inicio de la corrida decide qué fechas y jornadas terminaron; reclamos, esperas y vencimientos usan la de cada escritura.
- No duplicar depende de la evaluación (bloqueo y registro único), no de este registro.

`GET /api/shifts/groups/:id/flexible-evaluations/pending` los lista. Guarda el código del error, nunca el mensaje. Los logs tampoco lo llevan (`shared/errors/errorCode.ts`): un error de PostgreSQL incluye la fila rechazada, con nombre, legajo y texto del aviso. Se registran el código y el SQLSTATE.

Mientras tanto no se generan ingreso tarde o anticipado, salida anticipada o tardía, fuera de turno, jornada insuficiente ni falta de ingreso. **Siguen inmediatos** jornada extendida, conceptos, falta de salida, actividad en franco y problemas de configuración.

**Salida cerca del turno siguiente (rotación).** El fichador la señala comparando con el turno programado. En una jornada flexible se compara con el turno que la entrada empezó (el más cercano de los posibles, B.2):

| La salida | Qué se registra |
|---|---|
| Está dentro de ese turno o su tolerancia (alternativo completo) | Nada |
| Llegó después | `POSIBLE_OLVIDO_SALIDA` con el contexto, nunca `SALIDA_TARDIA`. Un solo aviso: si además hay jornada extendida o concepto no habilitado, avisa esa |

Si el posible olvido ya estaba pendiente, sigue pendiente sin otro aviso; si una persona ya lo revisó, no se reabre. En `NORMAL` y en sombra sigue siendo `SALIDA_TARDIA`.

**Concurrencia.** Jornadas, horas manuales, franco, novedad y exclusión de feriado se leen después de bloquear la jornada (día → cobertura, el orden de francos y faltas), en la transacción que escribe. El lock de fichada no se toma, porque haría fallar un ingreso real: si hay un ingreso en curso, la ausencia se pospone.

**Ausencias obsoletas (sólo evaluación real).** Durante 7 días, si aparece una jornada u horas de una fecha evaluada como `SIN_FICHADAS`, se recalcula: la ausencia pendiente pasa a resuelta con una nota (no se borra) y se avisa lo que corresponda. Lo que revisó una persona no se toca. `evaluatedAt` es la última evaluación.

Cualquier otro resultado es definitivo: una corrección manual posterior no lo rehace; la alerta se resuelve como cualquier otra.

### B.5 Horas y vencimientos

No se modifican horas, turno asignado, rotación, conceptos, cierres ni exportaciones: la jornada guarda lo mismo que en `NORMAL`.

`openShiftMonitor` y `expireOpenWorkShifts` no cambiaron: el límite se cuenta desde la entrada real. Única diferencia, sólo en jornadas flexibles abiertas cuya entrada **no** coincide con el turno adoptado: el límite es el mayor entre el que tenía **antes de adoptar**, el del turno y los de los turnos posibles, y no se avisa olvido de salida por el fin programado. Así un turno mal asociado con límite corto no la vence antes. En horario de su turno rige el límite de ese turno, como en `NORMAL`.

Adopción y límite se escriben juntos y sólo si la jornada sigue abierta; si ya cerró, se registra el turno y el límite no cambia.

Fuera de alcance, sin cambios: `ALERT_ONLY` deja la jornada abierta indefinidamente.

### Duraciones en pantalla

`50 min`, `1 h`, `1 h 15 min`, `2 h`: sin decimales ni redondeo. Se usa `formatMinutes` (backend, textos de avisos) y `formatDurationMinutes` (frontend, diferencias en Alertas de turnos). Los datos y la API siguen en minutos. Los avisos ya guardados conservan su texto.

### B.6 Limitaciones conocidas

- Un turno alternativo completo tapa una tardanza real del programado si ambos se superponen. Riesgo aceptado.
- `JORNADA_EXTENDIDA` usa el máximo del turno adoptado, no el del detectado.
- Los días con varios bloques no son flexibles.
- La modalidad tiene pantalla (B.8); la sombra, los resultados y los pendientes se administran por API.
- Si falla la carga general de una fecha (no la de una persona), esa fecha espera completa hasta su reintento; las demás continúan.
- En sombra, las alertas actuales se comparan por tipo, no por minutos.
- Sólo una ausencia se recalcula sola (7 días). Anular una fichada o completar una salida después de evaluar no rehace el resultado.
- La historia de turnos empieza el día de la migración: para fechas anteriores se usa la plantilla actual.
- La aplicación no permite eliminar un turno que ya rigió. Borrarlo por SQL elimina en cascada sus asignaciones y, con ellas, la obligación.
- Las asignaciones y rotaciones usan su propia vigencia: corregirlas hacia atrás sí cambia lo que falta evaluar, no lo ya evaluado ni la fecha fijada de una jornada. Si una jornada empezó en `NORMAL`, ya avisó y después se la pasa hacia atrás a un grupo flexible, sus avisos pueden quedar en dos fechas.
- La actividad en franco se decide con la fecha de horas (`workShiftOperationalDateKey`), para coincidir con la exclusión de horas; el aviso se agrupa en la fecha fijada. En una noche alternativa fichada después de medianoche pueden ser días distintos.
- Quien vuelve tarde a su turno siguiente mientras el anterior no terminó (lunes 23–07, sale, y entra el martes 01:15 a un 01–09 con 10 min de tolerancia) cuenta como regreso a la noche del lunes: el martes queda con falta de ingreso, que RRHH revisa.
- Un reclamo cortado se reintenta a los 10 min o más; en el último intento, RRHH recibe el aviso hasta 12 h después.
- Si falla la lectura necesaria para atribuir una fichada, el chequeo de ese tick falla y se repite; no decide a ciegas.
- Con un grupo flexible activo, evaluar una fichada consulta las obligaciones de cuatro fechas. Medir el costo durante la sombra.

### B.7 Dependencias y orden de despliegue

1. Migraciones `20261229120000`, `20261229130000`, `20261229130100` (aditivas). Los valores de enum van en su propia migración porque PostgreSQL no permite usarlos en la transacción que los crea.
2. Backend: requiere las tres.
3. Frontend: requiere el backend nuevo para ver las incidencias agrupadas.

El fichador no cambia. Reversión: frontend y backend. **El esquema se deja**: las tablas son aditivas.

- **Antes de activar un grupo** (incluida la sombra): el código anterior funciona sin cambios.
- **Después de activar `FLEXIBLE_DIFERIDO`**: el código anterior **no** alcanza. Su cliente de Prisma no conoce los tres tipos de alerta nuevos y `/shifts/alerts` responde 500 cuando una página los incluye. Primera opción: volver el grupo a `NORMAL` (B.8), que no requiere desplegar. Si igual hay que volver el código, agregar antes los tres valores a `ShiftAlertType` en su `schema.prisma`; no lleva migración.

`prisma/rollbacks/20261229130100…` sólo sirve si no se perdería información. Aborta sin cambios si hay modalidades, evaluaciones, fechas fijadas o pendientes, o si `ShiftTemplateVersion` guarda algo que `ShiftTemplate` no permite reconstruir: basta con que un turno se haya modificado, desactivado o eliminado desde la migración. En uso normal eso ocurre pronto, así que no hay que contar con esta reversión. `20261229120000…` aborta si hay notificaciones agrupadas. Los valores de enum quedan.

### B.8 Activación (pendiente de aprobación expresa)

Nada queda activo al desplegar. Los cambios de modalidad rigen desde mañana o después y quedan auditados.

**Pantalla** (sólo RRHH): Configuración → Turnos → Grupos → Modalidad. Ofrece NORMAL y FLEXIBLE (`FLEXIBLE_DIFERIDO`), la fecha desde la que rige y el historial con su autor. Un cambio programado se anula eligiendo su misma fecha y la otra modalidad; la auditoría guarda lo reemplazado. La sombra no se muestra: es una herramienta de validación, por API.


1. Verificar en el entorno que los turnos del grupo tienen horario, tolerancias y límites correctos, y que hay una fila de `ShiftTemplateVersion` por turno.
2. Sombra: `PUT /api/shifts/groups/:id/evaluation-mode` con `{"mode":"NORMAL","shadow":true,"effectiveFrom":"AAAA-MM-DD"}`. No crea alertas ni avisos.
   Compara con las alertas y ausencias de la evaluación de siempre, así que sólo mira fechas que la falta de ingreso **y** la inactividad diaria ya terminaron (sus puntos de control). El resultado de un día aparece al siguiente, desde la 01:00. Si esos procesos están atrasados o fallan, espera; ídem por persona si una fichada no tiene su post-proceso terminado (si se agotó, es un error con reintentos).
   La sombra corre al final del mantenimiento, en su propia pasada: avance, pendientes y registros separados. Consulta datos y sólo escribe eso. No bloquea jornadas, no fija fechas, no cambia límites ni turnos, y si falla no afecta la evaluación real. Con la sombra activada o desactivada, el resultado productivo es idéntico.
3. Dejarla al menos un ciclo completo de rotación. Revisar `GET /api/shifts/groups/:id/flexible-evaluations?dateFrom&dateTo`:
   - `onlyCurrent`: avisos que dejarían de enviarse; confirmar que eran cambios de turno.
   - `onlyFlexible`: avisos nuevos; confirmar que corresponden.
   - `HORARIO_NO_IDENTIFICADO`: si son muchos, falta un turno o hay que ajustar umbrales.
4. Con aprobación: FLEXIBLE desde la pantalla, o el mismo `PUT` con `{"mode":"FLEXIBLE_DIFERIDO","shadow":false,…}`.
5. Al día siguiente, después del último turno, comprobar que hay una evaluación por legajo obligado y que `flexible-evaluations/pending` no tiene filas con `reason: "ERROR"` (en los logs, `FLEXIBLE_SHIFT_EVALUATION_FAILED` y `…_EXHAUSTED`).

Desactivar: NORMAL desde la pantalla, o `PUT` con `{"mode":"NORMAL","shadow":false,…}`. Las evaluaciones y alertas anteriores se conservan.

### B.9 Pruebas

`flexibleShiftSelection.test.ts` (reglas) y `clock/flexibleShift.integration.test.ts` (fichadas reales por la app contra PostgreSQL, `FLEXIBLE_SHIFT_IT_DATABASE_URL`). `shifts/flexibleShiftEvaluation.migration.integration.test.ts` cubre la migración y su reversión (`FLEXIBLE_SHIFT_MIGRATION_IT_DATABASE_URL`).

### B.10 Revisión adversarial (2026-12-29)

| Hallazgo | Corrección | Sección |
|---|---|---|
| Ausencia falsa por leer antes de bloquear | Lectura bajo bloqueo y corrección de ausencias obsoletas | B.4 |
| Obligación resuelta con la plantilla actual | Reglas vigentes en la fecha | B.2 |
| Una fichada justificaba dos fechas | Una sola fecha por jornada | B.2 |
| Límite original perdido al adoptar el turno | Una escritura condicionada, con el límite previo | B.5 |
| Agrupada marcada como leída sin revisión | Revisión obligatoria en el `UPDATE` | A.3 |
| Rollback que borraba historia de turnos | Se niega si no es reconstruible | B.7 |

Cada una tiene pruebas de regresión que fallaban con el código anterior.

### B.11 Segunda revisión (2026-12-29)

| Hallazgo | Corrección | Sección |
|---|---|---|
| Un fallo persistente frenaba las fechas nuevas | Reintentos separados del recorrido | B.4 |
| Extremos en horario sin cobertura quedaban sin hallazgo | Cobertura real; el hueco no se acepta | B.3 |
| Listado de evaluaciones sin paginar | Página y resumen resueltos en la base | Contrato de API |

Al probar la concurrencia apareció además un choque al crear el punto de control por primera vez con varias instancias (`jobCheckpoint.repository.ts`, `upsert`): ahora es una inserción que tolera el duplicado.

### B.12 Tercera revisión (2026-12-29)

| Hallazgo | Causa | Corrección |
|---|---|---|
| La falta de ingreso resolvía ausencias flexibles | La fecha flexible se excluía al crear, no al resolver | Un solo filtro para todos los pasos; una fecha evaluada sigue siendo flexible (invariantes 3, 4 y 5) |
| La sombra le quitaba fichadas a una jornada real | Una única carga mezclaba turnos reales y simulados | Dos vistas, dos pasadas, registros y pendientes separados (invariante 6) |
| Avisos de una jornada en dos fechas | Los inmediatos calculaban la fecha con el turno adoptado; el diferido, con los posibles | Fecha fijada y compartida (invariantes 1 y 2) |

Pruebas en `clock/flexibleShift.integration.test.ts`, "atribución única".

### B.13 Estabilización final (2026-12-29)

| Hallazgo | Causa | Corrección |
|---|---|---|
| El control diario sin horario creaba ausencias falsas | La exclusión flexible sólo miraba a los obligados con horario | Se decide sobre los tres orígenes: con horario, convocados sin turno y control diario |
| Una lectura que respondía tarde ocultaba una incidencia nueva | La página aplicaba la respuesta sin comparar la revisión ni el filtro vigente | Se compara con la fila y el filtro actuales; el total se descuenta una sola vez |
| Nombre, legajo y texto del aviso en logs | Se registraba `error.message` | Sólo código, SQLSTATE e identificadores técnicos |
| Costo cuadrático por persona | Se filtraban todas las obligaciones por cada persona | Índice por persona, una vez por fecha |

**Auditoría transversal.** Se buscó el mismo patrón en el resto de la feature:

| Qué se buscó | Resultado |
|---|---|
| Procesos tradicionales sobre ausencias flexibles | Al devolver la obligación de un feriado se podía reabrir una ausencia que la evaluación flexible había descartado: ahora vale el resultado de esa evaluación. Falta de ingreso, por turno y por bloque, ya compartían un único filtro. Franco, exclusión de feriado y revisión de RRHH se aplican a cualquier ausencia, a propósito |
| Lecturas que pisan algo más nuevo | Corregido también en la carga inicial, el refresco, "Cargar más" y la campana. En el backend la revisión ya se valida dentro del `UPDATE` |
| Escrituras sin validar el estado | La resolución automática de la falta de ingreso podía pisar una revisión de RRHH, y un reintento viejo, uno nuevo. Las demás validan el estado o corren bajo el lock de la jornada |
| Datos personales en logs | Corregido en evaluación, sombra, avisos y chequeos de asistencia. Ver límites abajo |
| Consultas repetidas | La carga es por lote y fecha. Al evaluar, cada persona usa su propia transacción (necesaria para bloquear y aislar fallos). También eran cuadráticas la corrección de ausencias y el filtro por legajos de las obligaciones |
| Efectos de la sombra | Ninguno. El aviso de agotados la excluye |
| Fecha operativa entre productores | Una sola regla (`flexibleAttendanceDateKey`); sin diferencias nuevas. La excepción de franco sigue en B.6 |
| Reintentos agotados | Sólo se veían por API y log: ahora avisan a RRHH |

**Límites que quedan**

- `ClockPunchPostProcessJob` guarda en la base la última línea del mensaje de error (diseño anterior). No va a logs, pero puede incluir el texto de un aviso.
- Otros módulos (exportaciones, archivo de fotos, desgloses, errores HTTP) siguen registrando `error.message`; no son parte de esta feature.
- Sin el mensaje, diagnosticar una falla exige reproducirla o mirar los logs de la base.
- El listado del backend tiene una caché breve: una respuesta puede traer una revisión anterior. La página conserva la más nueva que ya mostró, pero una pestaña recién abierta puede tardar en verla.
- El reintento de agotadas sigue siendo por API.

Pruebas: `clock/flexibleShift.integration.test.ts` ("estabilización"), `shifts/flexibleShiftPolicy.test.ts` (equivalencia y costo, contando lecturas y no tiempo), `shared/errors/errorCode.test.ts`, `NotificationsPage.test.tsx` ("respuestas fuera de orden") y `AppShell.test.tsx`.

### B.14 Revisiones independientes y criterio de cierre

El responsable del proyecto autorizó el 2026-12-29 ampliar el cupo de revisiones de Codex **para esta fase**. Hasta esa fecha se usaron 1 adversarial y 3 estándar.

**Justificación.** Cada revisión encontró problemas reales en ausencias, concurrencia o datos personales, y las correcciones de §B.13 vuelven a tocar esas áreas.

**Máximo.** No hay un número fijo: lo reemplaza el criterio de cierre. Corresponde una nueva revisión si hay:

- cambios significativos posteriores a la última;
- hallazgos pendientes de verificar;
- riesgos importantes en ausencias, concurrencia, migraciones, permisos o datos personales.

**Cierre.** La fase se cierra cuando se cumple todo:

1. Pruebas, tipos, builds y migraciones correctos sobre el commit final.
2. Última revisión sobre el diff completo, sin hallazgos bloqueantes (P1, o P2 que afecte ausencias, avisos, horas, concurrencia o datos personales). Los demás quedan corregidos o aceptados con su motivo.
3. Riesgos residuales documentados.
4. Aprobación expresa del responsable.

Cumplido el criterio, no se piden más revisiones. La ampliación no vale para otras fases o proyectos, ni autoriza push, PR, despliegues, migraciones remotas, sombra o activación.

| Revisión | Alcance | Estado |
|---|---|---|
| Quinta | Diff completo contra `origin/pre-development` | 2 P1 y 2 P2, corregidos (§B.15) |
| Sexta | Diff completo contra `origin/pre-development` | 2 P1 y 1 P2, corregidos (§B.16) |
| Séptima | Diff completo contra `origin/pre-development` | 3 P2, corregidos (§B.17) |
| Octava | Diff completo contra `origin/pre-development` | 2 P2, corregidos (§B.18) |
| Novena | Diff completo contra `origin/pre-development` | 2 P1 y 1 P2, corregidos (§B.20) |
| Décima | Diff completo contra `origin/pre-development` | Pendiente |

### B.15 Quinta revisión: atribución y reintentos (2026-12-29)

| Hallazgo | Causa | Corrección |
|---|---|---|
| P1: reingreso nocturno en la jornada anterior equivocada | Se tomaba la primera entrada compatible, y su turno más cercano en vez del asignado | Recorrido en orden: sólo cuenta la inmediata anterior, con su fecha y su turno ya resueltos (B.2) |
| P1: una fichada sin post-proceso justificaba otra fecha | Sin fecha fijada se suponía `NORMAL` | Los chequeos la resuelven con la regla común y la fijan (B.2, invariante 1) |
| P2: un reintento viejo borraba uno nuevo | El borrado sólo miraba el `id` | Todas las escrituras exigen el reclamo vigente (B.4) |
| P2: caída en el último intento → intento 31 | El límite sólo se aplicaba al registrar el fallo | Se aplica al tomar la fila; el reclamo vencido pasa a `AGOTADA` con su aviso (B.4) |

La auditoría de los dos subsistemas encontró además, ya corregido:

- El número de intento se repite después de un reinicio manual o de una espera: un reclamo viejo podía pasar por vigente.
- Los primeros reclamos vencían en 1 min: otra instancia podía repetir un intento lento. Ahora duran al menos 10.
- La evaluación diferida no fijaba las jornadas vecinas que descartaba: un cambio de asignación anterior a su post-proceso podía moverlas a la fecha ya evaluada como ausencia.
- El control diario contaba como actividad del día la de una noche flexible de la fecha anterior.
- La lectura de turnos con la misma vigencia no tenía un orden fijo.

**Por qué se resuelve y no se pospone.** Posponer exigiría recordar cada caso (el punto de control de una fecha transcurrida no vuelve atrás) y un post-proceso agotado lo dejaría esperando para siempre. Resolver usa la misma regla y el mismo registro único, así que el orden entre el chequeo y el post-proceso no cambia el resultado.

**Costo.** Sin grupos flexibles: una lectura más, de una tabla vacía, por chequeo con fichadas. Con ellos, sólo se atribuyen las fichadas que coinciden con una obligación y cuyo ingreso no se evaluó; turnos y obligaciones se cargan en lote.

Pruebas: `flexibleShiftPolicy.test.ts` ("a qué fecha pertenece cada entrada", con 3.000 combinaciones en las que resolver al fichar y al evaluar da lo mismo) y `flexibleShift.integration.test.ts` ("reingresos entre dos noches", "fichada confirmada cuyo post-proceso no corrió", "reclamos superpuestos e interrupciones").

### B.16 Sexta revisión: alertas inmediatas, permisos y páginas (2026-12-29)

| Hallazgo | Causa | Corrección |
|---|---|---|
| P1: la salida de rotación reactivaba `SALIDA_TARDIA` | El respaldo de rotación se aplicaba después de excluir las alertas horarias, y con el turno programado | Se decide con el turno que la entrada empezó y nunca afirma una salida tardía (B.4) |
| P1: las incidencias agrupadas se leían sin volver a autorizar | La segunda consulta sólo usaba los identificadores de la primera | Una sentencia autorizada para todo el contenido (desde §B.17, la misma de la página) |
| P2: un día partido entre páginas parecía completo | Se comparaba el día del hecho con el de la última actividad como si el orden fuera por hecho | Sólo están completos los días posteriores a la última actividad cargada |

**Por qué alcanza ese criterio.** Lo que falta cargar tiene actividad igual o anterior a la de la última fila, y ningún aviso tiene actividad anterior a su hecho (los previos a la migración la tienen igual; los nuevos, la del momento en que se crean). Mientras el día pueda seguir, la tarjeta lo avisa y no dice "Todas leídas". Las jornadas agrupadas por el backend son una sola notificación y nunca se parten.

**Auditoría focalizada.**

| Qué se buscó | Resultado |
|---|---|
| Otros respaldos que salteen la evaluación diferida | Ninguno. Se revisaron todos los que crean alertas: ingreso con y sin bloque, cambio de bloque, salida, riesgo de olvido, vencimiento, franco y horas manuales. Quedan inmediatas sólo las de B.4 |
| Consultas secundarias con identificadores ya autorizados | El mismo problema tenían el nombre y el legajo de **todos** los avisos del listado, y el estado de las incidencias, que usaba los grupos leídos al autenticar. Corregido en la misma sentencia. Las evaluaciones flexibles y sus pendientes son sólo de RRHH |
| Agrupaciones y contadores | "Todas leídas" podía ser falso en un día partido. Total, campana y "hay más" se cuentan en la base; "grupos visibles" ya dice que es lo cargado |

**Costo.** El listado del Nivel 3 restringido pasa a 4 consultas en total (antes, 3 más las del contenido). El resto no suma ninguna.

**Queda igual, a propósito:** el fichador sigue pidiendo confirmar esa salida aunque el alternativo esté completo, porque no conoce la modalidad. No cambia horas ni bloquea.

### B.17 Séptima revisión: sombra, paginación y evidencia (2026-12-29)

| Hallazgo | Causa | Corrección |
|---|---|---|
| P2: la sombra comparaba con datos incompletos | Corría antes de recuperar las fechas atrasadas y su comparación queda fija | Proceso aparte, al final, que no pasa de la última fecha terminada por los dos controles tradicionales (B.8) |
| P2: una revocación podía cortar la paginación | Página y contenido eran dos lecturas: lo descartado en el medio dejaba la página vacía y sin cursor | Una sola sentencia (A.4) |
| P2: sin salida se afirmaba el turno alternativo | El texto no distinguía un turno incompleto de una entrada sin salida | El texto depende de la evidencia (B.3). También el de la salida de rotación en modo flexible |

**Por qué puntos de control y no sólo el orden.** El orden dentro de un ciclo no cubre un catch-up que falla, que llega a su tope de fechas o que corre en otra instancia. El punto de control avanza sólo con la fecha terminada, y sirve para los tres casos.

**Por qué una sentencia no debilita §B.16.** Lo que aquella corrección exigía era no leer contenido con una autorización vieja. Ahora autorización y contenido son la misma lectura. Tampoco hay reintentos, así que revocar repetidamente no produce ciclos.

**Límites.**

- Si los controles tradicionales quedan detenidos, la sombra espera sin límite y no lo avisa por sí misma; lo muestran los registros de esos controles.
- Una corrección hecha después de comparar (horas manuales, una fichada cargada tarde) no rehace la comparación (garantizado desde §B.18).
- Un aviso cuyo contenido se envió antes de la revocación no se puede retirar del navegador que ya lo recibió.
- "No registró la salida del turno de…", en un cambio de turno, es anterior a la feature y nombra el turno **programado**. No se tocó.

### B.18 Octava revisión: reclamos y comparación fija (2026-12-29)

| Hallazgo | Causa | Corrección |
|---|---|---|
| P2: un reclamo podía nacer vencido | Se tomaba con la hora de inicio de la corrida, que puede haber demorado más que el reclamo | Hora de cada escritura, y un reclamo por fecha en vez de uno para todas (B.4) |
| P2: la comparación en sombra cambiaba después | La corrección de ausencias corría también en sombra | Sólo corre en la real, y una fila en sombra no se reescribe por ningún camino: recorrido, reintento ni corrección |

**Límites.**

- El reclamo se renueva entre personas (validación previa a la integración). Sólo se pierde si una carga o una única persona demora más de 5 min; en ese caso se gasta un intento, sin duplicar avisos.
- En sombra, `onlyFlexible` cuenta ausencias que la evaluación real habría corregido sola al cargarse horas o fichadas. Tenerlo en cuenta al revisar los resultados (B.8).
- Las comparaciones anteriores a esta corrección no se restauran. La sombra nunca se activó fuera de las pruebas.

### B.19 Validación previa a la integración (2026-12-29)

Sobre PostgreSQL local descartable y datos sintéticos (50 usuarios, 2.000 legajos, 1.000.000 de avisos).

| Comprobación | Resultado |
|---|---|
| Una fecha que demora más que el reclamo, con dos evaluadores | Defecto: el segundo gastaba un intento (sin duplicar avisos). Corregido renovando el reclamo (B.4) |
| Migraciones sobre datos previos | 17 s con 1.000.000 de avisos, con `SystemNotification` bloqueada mientras tanto. Huella idéntica en todas las tablas al migrar, revertir y reaplicar |
| Backend anterior sobre el esquema nuevo | Mismas respuestas. Su integración pasa, salvo una prueba que ya fallaba por la fecha del día |
| Volver al código anterior con un grupo activado | Falla `/shifts/alerts`; ver B.7 |
| Corte abrupto y reinicio con tareas automáticas | Sin pérdidas ni duplicados |
| Listado del Nivel 3 restringido, 140.000 avisos propios | p50 67–100 ms; 40 pedidos simultáneos, p95 hasta 501 ms |
| Resultado productivo con y sin sombra | Idéntico |

El costo del listado crece con el historial del usuario: casi todo es contar el total. Falta medirlo con el volumen de staging.

### B.20 Novena revisión: reingreso, modalidad histórica y conexiones (2026-12-30)

Los tres hallazgos se reprodujeron con pruebas que fallan sin la corrección.

| Hallazgo | Causa | Corrección |
|---|---|---|
| Incidencia definitiva con un reingreso en curso (P1) | Una jornada abierta ya hacía esperar, pero un ingreso todavía sin confirmar sólo frenaba la ausencia | Espera si ese ingreso se atribuiría a la fecha que se evalúa (B.4) |
| Jornada `NORMAL` tomada como flexible al salir (P1) | La salida volvía a decidir la modalidad con la asignación actual. Sólo la evidencia de ingreso miraba si la entrada ya se había procesado | La comprobación pasó a la regla que comparten entrada, salida, avisos, evaluación y chequeos de siempre (B.2, invariante 5) |
| Consultas globales dentro de una transacción (P2) | Los pasos del post-proceso pedían una segunda conexión: con tantos pasos simultáneos como conexiones, ninguno terminaba (`P2024`) | Todo lo que leen la evaluación de ingreso y la de salida va por la transacción del paso. El pool no cambió |

La tercera causa es en parte anterior a esta fase: en `pre-development` los mismos pasos ya fallan con una sola conexión. La fase le sumaba una lectura incluso con todos los grupos en `NORMAL`. Se corrigió el recorrido completo, porque arreglar sólo lo nuevo no lo resolvía. Las consultas son las mismas; cambia por qué conexión van.

**Riesgos residuales**

- Un reingreso posterior al cierre de la evaluación no la reabre; sólo una ausencia se corrige sola (B.6).
- Caso inverso: si la entrada fue flexible y antes de la salida la persona pasa a un grupo `NORMAL`, la salida se evalúa en `NORMAL` y la evaluación diferida no toma la fecha. No hay avisos falsos ni cambia la fecha, pero una llegada tarde de esa jornada no se avisa: estaba diferida. Corregido en §B.21.
- Los pasos hacen sus lecturas de a una, por la misma conexión, en vez de en paralelo. El límite de 30 s por paso no cambió.
- La salida, los avisos y los chequeos de siempre no se bloquean entre sí al cambiar una asignación: si el cambio se guarda justo mientras se procesa la entrada, rige lo que ese paso haya leído.

**Verificación.** 15 de las 18 regresiones iniciales fallaban sin la corrección (las otras 3 son resguardos); hay una más para la entrada corregida y devuelta a su hora original. Con una sola conexión pasan entrada, salida, feriado convocado y jornada reemplazada, con todos los grupos en `NORMAL` y con uno flexible. Integración 841/841, unitarias 5396, frontend 2186, sin diferencias de esquema.

### B.21 Cierre funcional: cambio de modalidad y pantalla (2026-12-30)

| Tema | Antes | Ahora |
|---|---|---|
| Jornada que empezó flexible y pasa a `NORMAL` antes de evaluarse | La salida se evaluaba en `NORMAL` y la evaluación diferida omitía a la persona: se perdía la llegada tarde y, si el cambio era posterior a la salida, todo el resultado | Conserva modalidad, grupo y turno con los que empezó (B.2, invariante 5) |
| Configurar la modalidad | Sólo por API | Pantalla para RRHH (B.8) |
| Reemplazar un cambio programado | La auditoría no decía qué se había reemplazado | Guarda el valor anterior; dos cambios simultáneos se ordenan bloqueando el grupo |

`WorkShiftAttendanceDate` suma `shiftGroupId` y `scheduledShift`. Se editó la migración `20261229130100`, que todavía no se aplicó en ninguna base remota.

**Riesgo residual.** El cambio de grupo de la persona, a diferencia del cambio de modalidad, sí puede tener efecto el mismo día. Las jornadas ya empezadas conservan la suya; una que todavía no empezó usa la asignación nueva.

**Verificación.** 15 pruebas de integración nuevas: 13 de cambio de modalidad o de grupo, en ambas direcciones y con turno nocturno, y 2 de configuración. Las que reproducen el defecto fallaban sin la corrección. Integración 856/856, unitarias 5395, frontend 2200, fichador 606, sin diferencias de esquema. Pantalla revisada de 390 a 1920 px; los niveles 2 y 3 no la ven y la API les responde 403.
