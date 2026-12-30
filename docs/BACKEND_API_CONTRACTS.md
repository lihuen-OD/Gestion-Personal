# Backend API Contracts

## Objetivo

Este documento resume los contratos HTTP actuales del backend real.

El frontend ya consume estos contratos de forma real a través de sus `*ApiService`; la migración de mocks a backend real está cerrada. Este documento existe para que cualquier cambio de contrato (nuevo endpoint, campo agregado/removido, query param nuevo) se documente en el mismo cambio que lo introduce, antes de que el código y el documento diverjan.

## Base local

```txt
Backend local: http://localhost:4002/api
```

Si el puerto `4002` está ocupado, usar el valor configurado en `backend/.env` y actualizar `frontend/.env`.

Todas las respuestas siguen el patrón:

```json
{
  "data": {}
}
```

### Tamaño del body y errores de body (F11)

El body JSON se limita por ruta (`backend/src/shared/http/bodyLimits.ts`):

| Ruta | Límite | Cuándo se parsea |
|---|---|---|
| Todas las demás | 1 MiB | Antes del routing (parser global) |
| `POST /api/clock/photo-punch` | 6 MiB | Después del límite por IP, `requireClockDevice()` y el límite por dispositivo |
| `POST /api/employees/:id/documents` | 36 MiB | Después de `requireAuth` y del rol |
| `POST /api/novelties/with-document` | 36 MiB | Después de `requireAuth` y del rol |

Un `Content-Length` declarado por encima del límite de su ruta se rechaza
antes de leer el body (y se cierra la conexión); un body chunked lo corta el
límite del parser. Errores, siempre con el formato `{ error: { code, message } }`
y nunca 500:

| Status | Código | Cuándo |
|---|---|---|
| 413 | `PAYLOAD_TOO_LARGE` | Body por encima del límite de su ruta |
| 400 | `INVALID_JSON` | JSON mal formado |
| 400 | `INVALID_REQUEST_BODY` | Body que no coincide con su `Content-Length` o request interrumpida |
| 415 | `UNSUPPORTED_MEDIA_TYPE` | Codificación o charset del body no soportados |

En las rutas de body grande, un request sin credencial responde 401 sin
que su body se lea. `JSON_BODY_LIMIT` ya no existe.

Los listados grandes pueden incluir metadatos de paginación sin cambiar `data`:

```json
{
  "data": [],
  "meta": {
    "total": 125,
    "page": 1,
    "pageSize": 50,
    "hasMore": true
  }
}
```

### Contrato de listados paginados: filtros, búsqueda, orden y paginación server-side

Toda pantalla que no tiene el dataset completo resuelve búsqueda, filtros, orden y paginación en el backend, en este orden: `WHERE` (filtros + búsqueda) → `ORDER BY` → `COUNT` → `OFFSET/LIMIT`. Nunca se ordena ni filtra en el frontend una página ya recortada.

Request (sin cambiar convenciones existentes):

```txt
page        1..10000 (default 1)
take        tamaño de página (máximo propio de cada endpoint; la respuesta lo informa como meta.pageSize)
search      texto libre, si el endpoint lo soporta
<filtros>   propios del módulo (companyId, status, period, ...)
sortBy      key pública de una whitelist explícita por endpoint (opcional)
sortOrder   asc | desc (opcional, default asc)
```

- `sortBy` fuera de la whitelist → `400 VALIDATION_ERROR` (mismo `validateQuery` que el resto de los parámetros). Nunca se pasa un nombre de campo del request a Prisma: cada endpoint traduce su key pública con un mapa propio (`backend/src/shared/validation/listSort.ts`).
- Sin `sortBy` se mantiene el orden de negocio default del endpoint (sin cambios respecto del comportamiento previo).
- Siempre se agrega un desempate estable por columna única (`id`) al final del `ORDER BY`, para que paginar no repita ni saltee filas con el mismo valor.
- Columnas nulables ordenan con `NULLS LAST` en ambas direcciones. Relaciones opcionales (sector, centro de costo, usuario) **no** se exponen como `sortBy`: Prisma no permite `nulls` sobre relaciones y en `DESC` los vacíos quedarían primero.
- Texto: la base usa collation `C.UTF-8` (orden por bytes). El orden server-side distingue mayúsculas y ubica iniciales acentuadas después de la Z; el orden natural/sin acentos (`localeCompare("es")`) aplica sólo a tablas client-side. Cambiarlo requiere una migración de collation ICU por columna — pendiente, fuera del alcance de la etapa de tablas.
- Booleanos de query: sólo `true`/`false` (`shared/validation/queryBoolean.ts`); antes `z.coerce.boolean()` interpretaba `"false"` como `true`.

Whitelists vigentes:

| Endpoint | `sortBy` | Default sin `sortBy` |
|---|---|---|
| `GET /api/employees` | `legajo`, `cuil`, `lastName`, `firstName`, `status` | estado, apellido, nombre |
| `GET /api/documents` | `legajo`, `employee`, `category`, `fileName`, `createdAt`, `expiresAt`, `status` | fecha de carga desc |
| `GET /api/novelties` | `legajo`, `employee`, `noveltyType`, `fromDate`, `status` | vigencia desde desc |
| `GET /api/audit` | `createdAt` | fecha desc |
| `GET /api/positions` | `name`, `status` | estado, nombre |
| `GET /api/positions/:id/employees` | `legajo`, `employee` | apellido, nombre |
| `GET /api/time-entries` (`view=flat`) | `legajo`, `employee`, `date`, `hourConcept`, `hours`, `status` | fecha desc, apellido |
| `GET /api/time-entries` (`view=byEmployee`), `GET /api/time-entries/period-employees` | `legajo`, `employee` (otra key de la whitelist de `/time-entries` cae al default) | apellido, nombre |
| `GET /api/hour-concepts/:id/employees`, `GET /api/work-regimes/:id/employees` | `legajo`, `employee` | apellido, nombre |

`status` ordena por el orden de declaración del enum (ciclo de vida), no alfabéticamente por la etiqueta.

**Sin truncado silencioso.** Ningún listado que la UI presente como completo puede cortarse en un `take` implícito. Los catálogos chicos que la pantalla necesita enteros se piden explícitamente completos: el frontend recorre `meta.hasMore` con `collectAllPages` (`frontend/src/services/api/listQuery.ts`, falla de forma visible si supera 50 páginas), o el endpoint es un catálogo completo documentado (`GET /api/org-structure`, `GET /api/positions/options` sin `take`). La rama cacheada "sin filtros" de los catálogos (`REPOSITORY_LIST_CACHE_MAX_ROWS`, 500) cae a la consulta paginada real si el catálogo la supera, en vez de informar un total recortado.

En errores:

```json
{
  "error": {
    "code": "ERROR_CODE",
    "message": "Readable error message"
  }
}
```

## Autenticación

### Login

```txt
POST /api/auth/login
```

Body:

```json
{
  "email": "usuario@example.com",
  "password": "<contraseña>"
}
```

Response:

```json
{
  "user": {
    "id": "uuid",
    "name": "Administrador RRHH",
    "email": "usuario@example.com",
    "role": "NIVEL_1_RRHH",
    "status": "ACTIVO"
  },
  "accessToken": "jwt",
  "refreshToken": "jwt"
}
```

### Renovar sesion

```txt
POST /api/auth/refresh
```

Body:

```json
{
  "refreshToken": "jwt"
}
```

Response:

```json
{
  "user": {
    "id": "uuid",
    "name": "Administrador RRHH",
    "email": "usuario@example.com",
    "role": "NIVEL_1_RRHH",
    "status": "ACTIVO"
  },
  "accessToken": "jwt",
  "refreshToken": "jwt"
}
```

### Usuario actual

```txt
GET /api/auth/me
Authorization: Bearer <token>
```

Response:

```json
{
  "data": {
    "id": "uuid",
    "name": "Administrador RRHH",
    "email": "usuario@example.com",
    "role": "NIVEL_1_RRHH",
    "status": "ACTIVO",
    "shiftGroupAccess": { "all": true, "groupIds": [] }
  }
}
```

`shiftGroupAccess` (R8.4) también viene en `user` de `POST /api/auth/login` y `/refresh`. Es el alcance por grupo de turnos resuelto en esa request (`all: true` para RRHH) y sólo sirve para que la UI muestre u oculte acciones: el backend lo vuelve a resolver en cada request y nunca lo toma del cliente.

## Roles

Roles soportados:

```txt
NIVEL_1_RRHH
NIVEL_2_SUPERVISION
NIVEL_3_CARGA_HORARIA
```

Regla general:

- `NIVEL_1_RRHH`: alcance global.
- `NIVEL_2_SUPERVISION` (regla corregida el 2026-11-26): legajos con un `EmployeeAssignment` `TIME_RESPONSIBLE` vigente asignado directamente al propio usuario. Sólo un usuario Nivel 2 `ACTIVO` puede ser responsable directo.
- `NIVEL_3_CARGA_HORARIA`: hereda dinámicamente la unión de los legajos de cada Nivel 2 `ACTIVO` que lo supervisa (`UserSupervisionAssignment`, configurado en `/api/users`). No copia asignaciones y una fila directa a nombre del Nivel 3 no abre alcance. Con varios Nivel 2 recibe la unión sin duplicados; al inactivar o cambiar el rol de un Nivel 2 deja de heredar sus legajos mientras esa condición no se cumpla. Fuente única: `backend/src/modules/employees/employeeAccess.ts`. **No** se limita por sector ni por otro nodo de la estructura, y `User.companyId/sectorId` no filtran datos. La reorganización de estructura (`docs/decisions/ORG_LOCATION_REORGANIZATION.md`) no cambia esta regla.

## Legajos

### Listar legajos

```txt
GET /api/employees
```

Query:

```txt
search
status
companyId
costCenterId
scopeLevel scopeNodeId scopeMode
locationZoneId locationEstablishmentId locationDate
reloadStatus
take
page
sortBy     legajo | cuil | lastName | firstName | status
sortOrder  asc | desc
```

Devuelve `meta` de paginacion. Las pantallas de listado deben consumir este endpoint de forma paginada y no pedir todos los legajos para calcular tarjetas. Ver "Contrato de listados paginados" arriba.

#### Filtros de estructura (A7, `docs/decisions/ORG_LOCATION_REORGANIZATION.md` §16)

Compartidos por `GET /api/employees`, `/api/employees/org-chart`, `/api/employees/options`, `/api/hour-concepts/:id/employees`, `/api/work-regimes/:id/employees` y `/api/shifts/holiday-work/candidates` (`shared/validation/employeeStructureQuery.ts` + `shared/prisma/employeeStructureWhere.ts`). Organización, ubicación y empresa empleadora son filtros distintos:

- `companyId`: empresa **empleadora** (`EmployeeCompany`).
- `scopeLevel` (`COMPANY|BUSINESS_UNIT|SECTOR|AREA`) + `scopeNodeId` + `scopeMode`: alcance del **puesto** asignado.
  - `WITHIN` ("Ubicado dentro de"): algún alcance es el nodo o un descendiente.
  - `COVERS` ("Abarca"): algún alcance es el nodo o un ancestro.
  - Los tres viajan juntos; **no hay modo por defecto** (D-7). Un filtro incompleto responde `400 VALIDATION_ERROR`.
- `locationZoneId` / `locationEstablishmentId`: una ubicación de trabajo con esa zona y/o establecimiento **vigente** el día `locationDate` (`YYYY-MM-DD`, por defecto hoy en Argentina). Zona y establecimiento se evalúan en la misma asignación; un establecimiento asignado con unidades específicas también cuenta. `locationDate` sin zona ni establecimiento → `400`.
- `reloadStatus`:
  - `PENDING`: sin puesto, puesto sin alcance o sin ninguna ubicación vigente o futura.
  - `COMPLETE`: lo contrario.
- M2 (`20261009150000`, aplicada a `development` el 2026-10-09) retiró `Employee.sectorId`: no hay filtro por sector anterior (un `sectorId` en la query se ignora) y las respuestas de legajos ya no traen `sector`/`sectorId`. La evidencia del sector anterior vive en `EmployeeLegacySectorPeriod`.
- Todos usan `some`/`none`: una persona con varios alcances o ubicaciones aparece una sola vez y `meta.total` cuenta personas.
- Se combinan siempre con el filtro de acceso del rol (`employeeAccessWhere`). El alcance del puesto **no** concede acceso.

Respuesta del listado, además de lo anterior:
- `position: { id, name, _count: { orgScopes } }`;
- `workLocations`: ubicaciones vigentes hoy, con zona y establecimientos;
- `_count.workLocations`: cantidad de ubicaciones vigentes o futuras.

### Resumen de legajos

```txt
GET /api/employees/summary
```

Devuelve contadores agregados para KPI cards:

```json
{
  "data": {
    "total": 120,
    "active": 110,
    "inactive": 10,
    "missingTimeResponsible": 4,
    "pendingTimeLoads": 8
  }
}
```

Reglas:

- Respeta el alcance del rol autenticado.
- No devuelve listas completas.
- Debe usarse para tarjetas del modulo Legajos en lugar de calcular desde `/api/employees` o `/api/time-entries`.

### Listar legajos para organigrama

```txt
GET /api/employees/org-chart
```

Endpoint optimizado para alimentar el organigrama sin traer el detalle completo del legajo. Sólo Nivel 1 (desde 2026-11-17 Organigramas es exclusivo de RRHH; Nivel 2 y Nivel 3 → `403 FORBIDDEN`).

Query:

```txt
search
status
companyId
positionId
costCenterId
scopeLevel scopeNodeId scopeMode
locationZoneId locationEstablishmentId locationDate
reloadStatus
take
page
```

Filtros de estructura: ver "Filtros de estructura (A7)". Cada fila agrega:
- `position.orgScopes`: nivel y nodo, como contexto organizacional;
- `workLocations`: vigentes hoy;
- `_count.workLocations`: vigentes o futuras.

La relación del organigrama sigue siendo el encargado directo. El alcance de Nivel 2 lo aplica sólo el backend: el frontend ya no filtra por sector.

`assignments[]` trae `type`, `personName` y `user: { name }`. Una asignación hecha sólo por usuario muestra el nombre del usuario; nunca se expone su email.

Reglas:

- Por defecto devuelve legajos `ACTIVO`.
- Respeta el alcance del rol autenticado.
- `NIVEL_1_RRHH` y `NIVEL_2_SUPERVISION` pueden consultar el organigrama.
- Devuelve `data` con datos mínimos de estructura, puesto, empresas y asignaciones, más `meta` de paginación.

### Ver detalle

```txt
GET /api/employees/:id
```

Incluye:

- datos personales;
- contacto;
- domicilio;
- empresas asociadas;
- puesto;
- sector;
- centro de costo;
- responsables/asignaciones;
- horas especiales habilitadas;
- movimientos laborales;
- transporte;
- documentos;
- novedades recientes.

### Grilla horaria de un legajo

```txt
GET /api/employees/:id/time-grid?period=YYYY-MM&includeDetails=false
```

Además del contrato operativo histórico (`employee`, `entries`, novedades y catálogos opcionales), devuelve la grilla del modelo de tiempo trabajado (`docs/decisions/WORKED_TIME_ACCOUNTING_MODEL.md`):

- `rows`: Horas base (`role: NORMAL_BASE`) siempre primera; luego un concepto por fila (`role: ADDITIONAL`), primero los `WITHIN_BASE` y después los `ADDITIVE_TO_WORKED_TOTAL`;
- `rows[].concept`: identidad estable (`id`, `code`, `systemRole`) y presentación (`name`, `kind`, `loadMode`, `status`, `workTreatment`);
- `rows[].enabled`: `false` para un concepto con horas en el período que hoy no está habilitado para el legajo (se muestra sólo lectura para que la grilla explique el total);
- `rows[].minutesByDay` y `rows[].totalMinutes`: minutos reales **efectivos** por fila (una corrección manual fija el total del día hasta que se guardó y se le suman las jornadas registradas después; `docs/decisions/MANUAL_BREAKDOWN_PRECEDENCE.md`);
- `rows[].manualMinutesByDay` y `rows[].automaticMinutesByDay` (desde 2026-12-14, sólo filas de concepto adicional): evidencia por día. `manualMinutesByDay[d]` existe —aunque valga 0— si hay corrección vigente; `automaticMinutesByDay[d]` es lo que calculó el sistema para todas las jornadas del día, se compute o no; `accumulatedMinutesByDay[d]` (desde la regla de punto de corte) es la parte de lo calculado que corresponde a jornadas no contempladas por la corrección y se suma a ella (`minutesByDay[d] = manualMinutesByDay[d] + accumulatedMinutesByDay[d]` en días corregidos). `minutesByDay` y `accumulatedMinutesByDay` ya descuentan lo calculado de jornadas en franco (no computa); `automaticMinutesByDay` lo conserva como evidencia bruta (`EMPLOYEE_DAY_OFF.md` §7.2);
- `accounting`: `PeriodAccounting` con `days[day]` — `baseMinutes`, `normalResidualMinutes`, `withinBaseMinutes`, `withinBaseCoveredMinutes`, `withinBaseOverlapMinutes`, `withinBaseExcessMinutes`, `additiveMinutes`, `totalWorkedMinutes`, `settlement { normalMinutes, withinBaseMinutes, additiveMinutes, totalMinutes }`, `concepts[{ hourConceptId, treatment, realMinutes, settlementMinutes }]`, `multiplier` (por día) y `hasSpecialMultiplier` (período);
- `totalWorkedMinutes`: total real = Horas base + conceptos `ADDITIVE_TO_WORKED_TOTAL` (nunca + `WITHIN_BASE`);
- `specialHoursByDay[day]`: `{ multiplier, ruleNames, conflict }` sólo para días con multiplicador > 1 (indicador visual; las horas del día viven en `accounting.days`).
- `dayOffsByDay[day]` (desde 2026-11-03, `docs/decisions/EMPLOYEE_DAY_OFF.md`): `{ status: "ACTIVO", source, notes, activityShifts, activityMinutes }` sólo para días con franco. `source` (desde 2026-12-14, §19): `MANUAL` (franco histórico) o `ROTATION` (Descanso de la rotación: sin `activity*`, sus horas computan). `activity*` es lo que registró el fichador en las jornadas de esa fecha operativa (evidencia); lo que computa está en `accounting.days[day]`. `accounting` (días y período) suma `dayOffUncountedMinutes`: Horas base automáticas que no computan por pertenecer a una jornada en franco.
- **Cobertura de novedades** (desde la etapa 4, `docs/decisions/NOVELTY_COVERAGE_ENGINE.md` §12, aditivo): `totalWorkedMinutes` sigue siendo sólo trabajo real.
  - `noveltyCoveredMinutes` (cobertura que cuenta) y `computableMinutes` (trabajo real + cobertura).
  - `accounting` agrega `noveltyCoveredMinutes`, `computableMinutes`, `settlement.noveltyMinutes` (ya incluido en `settlement.totalMinutes`) y `novelty`. Por día: `{ coveredMinutes, settlementMinutes, informativeMinutes, pendingApprovalMinutes, heldMinutes, reviewRequired, items[] }`; por período: lo mismo más `reviewDays`, `reviewDates` y `types[]`.
  - `noveltiesByDay[day]`: `[{ noveltyId, noveltyTypeId, code, label, uiColor, minutes, settlementMinutes, state, countsTowardTotal, reviewRequired, reviewReasons }]`, con `state` `COUNTED`, `INFORMATIVE`, `PENDING_APPROVAL` o `REVIEW_REQUIRED`.
  - `noveltyCoverageRows[]`: una fila por tipo de novedad del período, `{ noveltyType { id, code, name, uiColor }, countsTowardTotal, minutesByDay, settlementMinutesByDay, stateByDay, totals }`.
  - `novelties` (con `includeDetails`): `toDate` nulo es un único día; una novedad de un mes anterior sin fecha hasta ya no aparece.

Desde 2026-10-02 ya no existen `specialHourAdditionalMinutes`, `specialHourLiquidableTotalMinutes` ni `additionalMinutes`/`liquidableTotalMinutes` por día (duplicaban los conceptos dentro de la jornada). Los conceptos `AUTOMATIC` son de sólo lectura; los `MANUAL` y `BOTH` admiten la operación manual documentada a continuación.

Cacheado 60s en backend por usuario+legajo+query string (`employeeTimeGridCache`, `employees.controller.ts`). Se invalida (`clearEmployeeReadCaches()`) al guardar un desglose manual y, desde la Etapa 6L.4, también al crear/editar/enviar/aprobar/rechazar/devolver un `TimeEntry` (`POST`/`PATCH`/`:id/submit`/`:id/approve`/`:id/reject`/`:id/return` de `/time-entries`) — antes de 6L.4 esos seis endpoints no invalidaban este cache, así que una hora podía guardarse bien y el siguiente `GET /time-grid` de esa misma sesión seguir devolviendo la respuesta cacheada hasta por 60s.

#### Carga manual de desgloses adicionales

```txt
PUT /api/employees/:id/hour-concept-breakdowns/manual
```

Body de alta/actualización:

```json
{
  "date": "2026-08-12",
  "hourConceptId": "uuid-del-concepto",
  "minutes": 120,
  "observation": "Traslado autorizado"
}
```

Desde 2026-12-14 (`docs/decisions/MANUAL_BREAKDOWN_PRECEDENCE.md`) la corrección manual **fija el total** de la persona, fecha y concepto hasta ese momento: reemplaza a las filas `AUTOMATIC` de las jornadas que contempla (que se conservan como evidencia) y las de jornadas registradas después se suman. Guardar registra el punto de corte (`ManualHoursCorrection` + `ManualHoursCorrectionShift`, jornadas con tramos en la fecha y abiertas al guardar); la auditoría (`after.coveredShiftIds`) deja constancia de las jornadas contempladas. Una corrección anterior a esta regla (sin punto de corte) sigue reemplazando a todas las automáticas de su clave. PUT con `minutes = 0` guarda un **cero explícito** que sobrevive al recálculo; ya no elimina el registro. Para volver al cálculo automático se usa la revocación (abajo). No se expone DELETE porque el módulo `/employees` protege por contrato la ausencia de rutas de borrado HTTP. La API fija `source = MANUAL`; no acepta `source`, `status`, `priority` ni `countsAsWorked` desde el cliente.

Todo N1/N2/N3 autorizado guarda el desglose directamente como efectivo (`APROBADO`). Un mes `CERRADO` rechaza la operación para todos los roles hasta su reapertura.

Sólo admite conceptos adicionales habilitados, activos, no eliminados y con modo `MANUAL` o `BOTH`. Rechaza Normal, `AUTOMATIC`, conceptos fuera del legajo. Nivel 2/Nivel 3 conservan el alcance operativo por responsable de horas.

Tratamiento del concepto (`docs/decisions/WORKED_TIME_ACCOUNTING_MODEL.md`), independiente de `loadMode`:

- `WITHIN_BASE`: exige Horas base registradas ese día (TimeEntry `NORMAL_BASE` no rechazado) — si no hay, `409 WITHIN_BASE_REQUIRES_BASE_HOURS` ("No se puede cargar <Concepto> dentro de la jornada porque no hay horas base registradas para ese día."); la cobertura resultante (unión con los demás conceptos dentro de la jornada de ese día) no puede superar la base: `409 WITHIN_BASE_EXCEEDS_BASE_HOURS`. Nunca se convierte en horas adicionales.
- `ADDITIVE_TO_WORKED_TOTAL`: puede cargarse sin Horas base.
- Las validaciones de cobertura corren dentro de la transacción, con el lock persona+día tomado: dos guardados simultáneos de conceptos distintos no superan juntos la base.
- `expectedMinutes` (opcional) verifica el total efectivo que mostraba el editor. `expectedRevision` (opcional para clientes existentes) verifica también las jornadas del corte y la composición del desglose, aun si los minutos coinciden. La grilla entrega la revisión por celda en `editRevisionByDay`. Una diferencia responde `409 MANUAL_BREAKDOWN_STALE` sin escribir. Un recálculo idéntico conserva la revisión.
- Si el paso de Motor B de una salida de esa fecha aún no se confirmó para ese período, un concepto `BOTH` responde `409 MANUAL_BREAKDOWN_AUTOMATIC_PENDING`, incluso con cero minutos.
- Al guardar (minutes > 0) se congela `appliedMultiplier` con el motor de Hora Especial de esa fecha (mismo criterio que `TimeEntry.appliedMultiplier`).

Período cerrado (`MonthlyTimeClosure` en `ENVIADO`/`APROBADO`/`CORRECCION_PENDIENTE`) — **Etapa 15E**, alineado con `TimeEntry` (`docs/decisions/TIME_CLOSURE_CONSISTENCY_15E.md`): guardar o revocar una corrección responde `409 PERIOD_CLOSED` para todos los niveles, también RRHH (el guard se invoca con `explicitCorrection: false`): hay que reabrir el período antes de corregir. `observation` se guarda como nota de la corrección; no habilita escribir en un período protegido.

La base garantiza la idempotencia manual mediante el índice único parcial `HourConceptBreakdown_manual_unique` sobre empleado, fecha y concepto con `source = 'MANUAL'`. El índice no aplica a `AUTOMATIC`. Una carrera concurrente se reintenta una vez y, si persiste, responde `409` con código `MANUAL_BREAKDOWN_CONCURRENT_CONFLICT`.

#### Revocar una corrección manual

```http
POST /api/employees/:id/hour-concept-breakdowns/manual/revoke
```

Body: `{ "date": "2026-12-05", "hourConceptId": "uuid", "observation": "opcional" }`. Borra la fila `MANUAL` de esa clave y el día vuelve a computar las filas `AUTOMATIC`. Mismos permisos, alcance, guardia de período cerrado, lock persona+día y `409 MANUAL_BREAKDOWN_CONCURRENT_CONFLICT` que el PUT. Si se envía `expectedRevision`, se comprueba antes de eliminar. Para `WITHIN_BASE`, se valida la unión de cobertura que resultaría de restaurar lo automático, en la misma transacción y antes de borrar. Para `BOTH` también se verifica el paso de Motor B. Audita `DELETE` con el `before`. Idempotente: sin corrección vigente responde `{ "revoked": false }` y no audita.

#### Aprobación de desgloses manuales (retirada)

Los endpoints `POST /api/employees/:id/hour-concept-breakdowns/manual/:breakdownId/approve|reject|return` fueron retirados con la simplificación operativa: el desglose manual queda efectivo (`APROBADO`, con `approvedByUserId` = autor) al guardarlo.

#### Recálculo de desgloses automáticos

```txt
POST /api/employees/:id/hour-concept-breakdowns/recalculate-automatic
```

```json
{ "period": "2026-08" }
```

La operación toma exclusivamente intervalos reales de `WorkShift` completos con estado `PROCESADO`. Evalúa las reglas activas de conceptos adicionales `AUTOMATIC` o `BOTH` habilitados en el legajo, intersecta cada franja con el intervalo trabajado y parte el resultado por día calendario Argentina. Las reglas que cruzan medianoche se evalúan como una sola franja; las reglas solapadas de un mismo concepto se fusionan para no duplicar minutos, mientras conceptos distintos sí pueden superponerse.

El recálculo reemplaza en una transacción serializable todas las filas `source = AUTOMATIC` del empleado y período solicitados, crea el resultado con estado `BORRADOR` y conserva intactas las filas `MANUAL`. Este alcance amplio es aceptable temporalmente porque 6I es el único generador automático actual; si se incorporan otros generadores, deberán separar explícitamente su identidad antes de compartir el mismo empleado/período. No se eliminan datos de otros empleados ni períodos. Así se eliminan resultados obsoletos y la operación es idempotente. No lee `priority`, `countsAsWorked`, `TimeSegment` ni `TimeEntry`, y nunca modifica Horas normales ni `totalWorkedMinutes`. Un cierre `ENVIADO`, `APROBADO` o `CORRECCION_PENDIENTE` responde `409 PERIOD_CLOSED`; una carrera serializable se reintenta una vez y luego responde `409 AUTOMATIC_BREAKDOWN_CONCURRENT_CONFLICT`.

Consumido desde la acción "Recalcular automáticos" de `EmployeeHoursPage` (Etapa 6J), con el `employeeId` y el período visibles en la grilla. El frontend no agrega lógica de permisos propia: usa los mismos tres roles ya habilitados en el backend.

### Crear legajo

```txt
POST /api/employees
```

Uso actual: `NIVEL_1_RRHH`.

Alta mínima (migración `20261113120000_make_employee_cuil_optional`):
- Obligatorios: `legajo`, `dni`, `firstName`, `lastName`. Opcionales y nullable: `cuil`, `birthDate`, `gender`, `nationality`, además de puesto, centro de costo, empresas, domicilio y el resto de los datos. Si vienen informados conservan sus validaciones (CUIL 6–30 caracteres, fecha válida, longitudes).
- Unicidad (`409 EMPLOYEE_ALREADY_EXISTS`): legajo, DNI, Legajo Finnegans si se informa y CUIL **sólo si se informa**. Varios legajos pueden no tener CUIL (`Employee.cuil` es `NULL`; el índice único se conserva). Lo mismo en `PATCH /api/employees/:id`.
- `initialLaborMovement` es opcional; con él, el motivo (`reason`) es obligatorio. Sin él no se crea movimiento laboral y el legajo queda en el `status` enviado (por defecto `ACTIVO`).
- Un `address` sin ningún dato no crea domicilio.

A6 (`docs/decisions/ORG_LOCATION_REORGANIZATION.md` §15):
- `positionId`, si se envía, debe ser un puesto `ACTIVO` con al menos un alcance organizacional (`PositionOrgScope`). Si no: `400 EMPLOYEE_POSITION_INVALID`, `409 EMPLOYEE_POSITION_INACTIVE` o `409 EMPLOYEE_POSITION_PENDING_SCOPE`.
- El legajo no tiene sector propio (M2 retiró `Employee.sectorId`; un `sectorId` en el cuerpo se ignora). El alcance se lee del puesto; no se copia al legajo.
- Las ubicaciones de trabajo no se cargan en el alta: se asignan después con `/api/employees/:id/work-locations`.

### Actualizar legajo

```txt
PATCH /api/employees/:id
```

Uso actual: `NIVEL_1_RRHH`.

A6:
- Los requisitos de puesto se aplican sólo a un puesto **nuevo** (`positionId` distinto del actual). Un legajo que conserva su puesto anterior sin alcance puede seguir editando el resto de sus datos; quitar el puesto (`null`) no exige requisitos.
- Los requisitos (existe, no archivado, `ACTIVO`, con alcance) se **revalidan dentro de la transacción del guardado**, con la fila del puesto bloqueada (`FOR SHARE`) y contra el puesto vigente del legajo leído en esa transacción: un puesto inactivado entre la validación temprana y el guardado responde `409 EMPLOYEE_POSITION_INACTIVE` (o el código que corresponda) y no se escribe nada. Lo mismo en `POST /api/employees`.
- `sectorId` ya no existe en el legajo (M2): se ignora si se envía.

### Validación contra el puesto

```txt
GET /api/employees/:id/position-validation[?positionId=]
```

Uso actual: `NIVEL_1_RRHH`, `NIVEL_2_SUPERVISION`, `NIVEL_3_CARGA_HORARIA` (con alcance de legajo). A6:
- Puesto con alcance A5: `checks` vacío (no se exige ni compara un sector del legajo); el tono depende sólo de la categoría salarial.
- Puesto sin alcance (anterior): conserva las tres comparaciones de unidad de negocio, establecimiento y sector para consulta, y como mínimo queda `warning` con `title: "Puesto pendiente de recarga"`. Una discrepancia de categoría o estructura sigue siendo `danger`.

### Ubicaciones de trabajo (A6)

```txt
GET   /api/employees/:id/work-locations
POST  /api/employees/:id/work-locations
POST  /api/employees/:id/work-locations/:locationId/change
POST  /api/employees/:id/work-locations/:locationId/end
PATCH /api/employees/:id/work-locations/:locationId
```

Permisos: lectura `NIVEL_1_RRHH` y `NIVEL_2_SUPERVISION` con el mismo alcance que el detalle del legajo (fuera de alcance → `404 EMPLOYEE_NOT_FOUND`); escrituras sólo `NIVEL_1_RRHH`. `NIVEL_3_CARGA_HORARIA` → `403`.

Fechas: siempre clave de calendario `"YYYY-MM-DD"` (fechas inválidas como `2026-02-30` → `400 VALIDATION_ERROR`). Vigencia = intervalo cerrado `[effectiveFrom, effectiveTo]`; `effectiveTo: null` = abierta. `state` se calcula con el día de hoy en Argentina: `CURRENT`, `FUTURE` o `ENDED`.

Respuesta de lectura y de toda escritura (lista completa del legajo, ordenada por `effectiveFrom` descendente):

```json
{
  "data": [
    {
      "id": "uuid",
      "zone": { "id": "uuid", "code": "ZN", "name": "Arroyo Barú", "status": "ACTIVO", "province": { "id": "uuid", "name": "Entre Ríos" } },
      "establishments": [
        { "id": "uuid", "code": "OC", "name": "Oficina Central", "status": "ACTIVO", "zoneId": "uuid", "coverage": "ESTABLISHMENT", "units": [] },
        { "id": "uuid", "code": "LS", "name": "La Suiza", "status": "ACTIVO", "zoneId": "uuid", "coverage": "UNITS", "units": [{ "id": "uuid", "code": "LN", "name": "Lote Norte", "status": "ACTIVO" }] }
      ],
      "effectiveFrom": "2026-10-01",
      "effectiveTo": null,
      "state": "CURRENT",
      "reason": "Reasignación",
      "notes": null,
      "createdAt": "2026-10-07T15:48:00.000Z",
      "createdByName": "Administrador RRHH"
    }
  ]
}
```

Alta (`POST .../work-locations`, `201`) y cambio con nueva vigencia (`POST .../:locationId/change`, `201`) usan el mismo cuerpo:

```json
{
  "zoneId": "uuid",
  "establishments": [
    { "establishmentId": "uuid", "coverage": "ESTABLISHMENT" },
    { "establishmentId": "uuid", "coverage": "UNITS", "unitIds": ["uuid", "uuid"] }
  ],
  "effectiveFrom": "2026-10-01",
  "effectiveTo": null,
  "reason": "Motivo (2-600)",
  "notes": "Observación opcional"
}
```

- **Cambio desde D:** la ubicación indicada se cierra en `D − 1` y la nueva empieza en `D`, en una transacción. `D` debe ser posterior al inicio de la vigente (`409 WORK_LOCATION_CHANGE_DATE_INVALID`: eso es una corrección) y no posterior a su fin (`409 WORK_LOCATION_CHANGE_OUTSIDE_PERIOD`). Puede cambiar de zona. Misma zona, mismos establecimientos, misma cobertura y mismas unidades (sin importar el orden) → `409 WORK_LOCATION_CHANGE_EMPTY`.
- **Finalización** (`POST .../:locationId/end`, `200`): `{ "effectiveTo": "2026-12-31", "reason": "..." }`. Sólo para una vigencia abierta; si ya tiene fin → `409 WORK_LOCATION_ALREADY_ENDED` (usar corrección).
- **Corrección** (`PATCH .../:locationId`, `200`): corrige el mismo registro sin crear vigencia nueva. Campos opcionales `zoneId`, `establishments` (reemplaza la selección completa), `effectiveFrom`, `effectiveTo` (admite `null` para reabrir), `reason`, `notes`; `correctionReason` obligatorio. Sin diferencias → `400 WORK_LOCATION_CORRECTION_EMPTY`.

Validaciones comunes (servicio, dentro de la transacción; la base además tiene CHECK y exclusión `btree_gist`):
- Selección explícita: al menos un establecimiento (`400`); no existe "zona completa" (D-2 sigue pendiente).
- `WORK_LOCATION_ZONE_INVALID` (400), `WORK_LOCATION_ZONE_INACTIVE`, `WORK_LOCATION_ESTABLISHMENT_INVALID` (400), `WORK_LOCATION_ESTABLISHMENT_DUPLICATE`, `WORK_LOCATION_ESTABLISHMENT_ZONE_MISMATCH`, `WORK_LOCATION_ESTABLISHMENT_LEGACY` (establecimiento sin zona, del modelo anterior), `WORK_LOCATION_ESTABLISHMENT_INACTIVE` (409). Al corregir se conservan la zona y los establecimientos inactivos que ya tenía el registro.
- Cobertura explícita por establecimiento (`coverage`): `ESTABLISHMENT` = establecimiento completo, sin unidades (`400 WORK_LOCATION_UNITS_NOT_ALLOWED` si trae alguna); `UNITS` = sólo las unidades listadas, al menos una (`400 WORK_LOCATION_UNITS_REQUIRED`). Una lista vacía nunca significa "todas". Cada unidad debe existir (`400 WORK_LOCATION_UNIT_INVALID`), no estar archivada (`400 WORK_LOCATION_UNIT_ARCHIVED`), pertenecer a ese establecimiento (`409 WORK_LOCATION_UNIT_ESTABLISHMENT_MISMATCH`; la base lo garantiza además con una FK compuesta), no repetirse (`409 WORK_LOCATION_UNIT_DUPLICATE`) y estar activa (`409 WORK_LOCATION_UNIT_INACTIVE`; al corregir se conservan las inactivas que ya tenía el registro). Las asignaciones anteriores a las unidades se leen como `ESTABLISHMENT`.
- `400 WORK_LOCATION_INVALID_INTERVAL` si `effectiveTo < effectiveFrom`.
- `409 WORK_LOCATION_OVERLAP`: misma persona y zona superpuestas, incluidas vigencias futuras; el mensaje indica el período en conflicto. Zonas distintas pueden superponerse. Una violación de la exclusión por escritura concurrente devuelve el mismo código; un conflicto de serialización, `409 WORK_LOCATION_CONCURRENT_CHANGE`.
- `404 WORK_LOCATION_NOT_FOUND` si la ubicación no pertenece al legajo.

Cada escritura graba, en una única transacción `Serializable`: las filas, una fila de historial visible (`EmployeeBlockHistory`, sección `DATOS_LABORALES`, bloque `UBICACIONES_TRABAJO`, con valor anterior/nuevo y motivo; en la corrección, el motivo de la corrección) y un `AuditLog` (`entity: "EmployeeWorkLocation"`, `entityId` = legajo, `before`/`after` con nombres y fechas). Si la auditoría falla, todo se revierte. Los cachés derivados de auditoría se limpian después del commit. Ninguna escritura borra filas.

### Contacto

```txt
PUT /api/employees/:id/contact
```

Campos:

```json
{
  "email": "persona@empresa.com",
  "phone": "03447...",
  "mobile": "3447...",
  "emergencyContact": "Nombre",
  "emergencyRelation": "Familiar",
  "emergencyPhone": "3447..."
}
```

### Domicilio

```txt
PUT /api/employees/:id/address
```

Campos:

```json
{
  "province": "Entre Rios",
  "department": "Colon",
  "city": "Colon",
  "street": "12 de Abril",
  "streetNumber": "118",
  "postalCode": "E3285",
  "latitude": -32.2195104,
  "longitude": -58.135839,
  "mapLabel": "12 de Abril 118, Colon"
}
```

### Transporte

```txt
PUT /api/employees/:id/transport
```

Campos:

```json
{
  "usesCompanyTransport": true,
  "locality": "Colon",
  "pickupAddress": "12 de Abril 118",
  "pickupReference": "Frente a administracion",
  "busLine": "Colectivo empresa",
  "schedule": "06:30",
  "observation": "Observacion"
}
```

### Responsables / asignaciones

```txt
PUT /api/employees/:id/assignments
```

Body:

```json
{
  "assignments": [
    {
      "type": "DIRECT_MANAGER",
      "userId": "uuid"
    },
    {
      "type": "TIME_RESPONSIBLE",
      "userId": "uuid"
    }
  ]
}
```

`EmployeeAssignment.role` (`String?`, in `schema.prisma`) still exists in the schema and in `employeeAssignmentSchema` as an optional/nullable field, but it is legacy: it has no consumer anywhere in permissions, access scoping (`employeeAccess.ts`), notifications (`workforce.service.ts`), or hour calculation. The frontend stopped sending it from the "Responsable de carga horaria actual" modal (2026-09-15) — a user's real role/level is `User.role` (`RoleName`), managed only from Usuarios/Roles, and the assignment must never redefine or duplicate it. The column and the schema field were kept as-is (not migrated away) because old rows may still carry a value and dropping it was not required to fix the UI confusion; do not read it for any authorization decision.

Es el único write path de `EmployeeAssignment` (además del seed). Un `TIME_RESPONSIBLE` agregado o quitado cambia el alcance del responsable directo y el de todo Nivel 2 que lo supervise: después del commit se llama `invalidateEmployeeScopeCaches()` (`backend/src/modules/employees/employeeScopeCaches.ts`), que limpia todas las cachés de lectura backend cuya respuesta sale de `employeeAccessWhere` (Legajos, Horas/asistencia, Novedades, Documentos, Alertas, resumen de Turnos, Cierres/correcciones, Dashboard). El cambio de alcance es visible en la siguiente consulta, sin esperar TTL. Pendientes, Francos y Feriados no tienen caché backend; las cachés globales y las de notificaciones no se tocan.

### Horas especiales habilitadas

```txt
PUT /api/employees/:id/hour-concepts
```

Body:

```json
{
  "hourConceptIds": ["uuid"]
}
```

### Movimientos laborales

```txt
POST /api/employees/:id/labor-movements
```

Body:

```json
{
  "type": "BAJA",
  "effectiveFrom": "2026-06-22",
  "reason": "Motivo",
  "observation": "Observacion"
}
```

Reglas:

- El estado laboral se calcula desde los movimientos vigentes por `effectiveFrom`.
- `BAJA` con fecha vigente o pasada pasa el legajo a `INACTIVO`.
- `BAJA` futura queda programada y el legajo sigue `ACTIVO` hasta esa fecha.
- `ALTA` vigente vuelve a dejar el legajo `ACTIVO`.

### Sincronizar estados laborales

```txt
POST /api/employees/sync-labor-statuses
```

Uso:

- Recalcula estados de legajos desde movimientos laborales vigentes.
- Sirve para aplicar bajas futuras cuando llega la fecha efectiva.
- Requiere rol RRHH.
- Registra auditoria con cantidad de legajos revisados y actualizados.

Respuesta:

```json
{
  "data": {
    "scanned": 120,
    "updated": 3
  }
}
```

### Documentos del legajo

```txt
POST /api/employees/:id/documents
```

Body:

```json
{
  "categoryId": "uuid",
  "noveltyId": "uuid opcional",
  "fileName": "dni.pdf",
  "fileMimeType": "application/pdf",
  "fileSizeBytes": 1024,
  "fileBase64": "data:application/pdf;base64,...",
  "storageKey": "opcional si el archivo ya fue subido por otro flujo",
  "status": "VIGENTE",
  "notes": "Observacion documental opcional",
  "issuedAt": "2026-06-01",
  "expiresAt": "2027-06-01"
}
```

Notas:

- `fileBase64` permite enviar el archivo desde frontend sin depender de multipart.
- F11: esta ruta acepta un body de hasta 36 MiB (archivo de hasta 25 MiB en base64) y lo parsea recién después de `requireAuth` y del rol; el resto de la API, 1 MiB (ver "Tamaño del body y errores de body").
- Qué provider recibe el archivo lo decide el backend internamente (Etapa 15D.2, `docs/decisions/STORAGE_UPLOAD_POLICY_15D2.md`): `DOCUMENT_STORAGE_PROVIDER` para documentos de legajo, con fallback a `DEFAULT_STORAGE_PROVIDER` y luego a `STORAGE_PROVIDER` si no están configuradas — no es un valor que el cliente pueda elegir.
- Organización en Google Drive (`docs/decisions/F12_PERF_3_4.md`, "Layout humano en Drive"): `Legajos/<legajo> - <Nombre> <Apellido>/<carpeta por categoría>/AAAA-MM-DD_<Tipo>_<Nombre-Apellido>_<sufijo>.<ext>`. Sólo usa legajo, nombre y apellido (nunca puesto ni estructura organizacional). El nombre original enviado en `fileName` se conserva en `EmployeeDocument.fileName` y `StorageFile.originalFileName`, y es el nombre de descarga.
- `storageKey` sigue disponible para integraciones futuras donde el archivo ya venga subido por otro canal.
- Rol (Etapa 15D.4, `docs/decisions/DOCUMENT_CATEGORY_AUTHORIZATION_15D4.md`): `NIVEL_1_RRHH`/`NIVEL_2_SUPERVISION`/`NIVEL_3_CARGA_HORARIA` pueden llegar a la ruta; la autorización real es por categoría — RRHH siempre puede, los demás sólo si `categoryId` referencia una categoría existente cuyo `uploadRoles` incluye su rol **y** el legajo está dentro de su alcance (`employeeAccessWhere`). `categoryId` inexistente responde `404 DOCUMENT_CATEGORY_NOT_FOUND`; sin permiso de categoría responde `403 DOCUMENT_UPLOAD_FORBIDDEN` — ambos antes de tocar storage, para no dejar un archivo huérfano subido.

### Descargar / abrir documento

```txt
GET /api/documents/:id/download
```

Reglas:

- Requiere autenticacion. Rol: `NIVEL_1_RRHH`/`NIVEL_2_SUPERVISION`/`NIVEL_3_CARGA_HORARIA` (Etapa 15D.4 — antes Nivel 3 quedaba bloqueado por completo de `/api/documents`, ver `docs/decisions/DOCUMENT_CATEGORY_AUTHORIZATION_15D4.md`).
- Respeta el alcance del legajo asociado al documento (`employeeAccessWhere`) **y** que `category.viewRoles` incluya el rol del usuario (RRHH siempre puede). Ambas condiciones se resuelven a nivel de query — un documento fuera de alcance o de categoría no autorizada responde `404`, igual que uno inexistente; nunca revela que existe.
- En storage local sirve el archivo desde `backend/uploads`.
- En Cloudinary (Etapa 15D.3, `docs/decisions/CLOUDINARY_SECURE_DELIVERY_15D3.md`) el backend descarga el archivo del proveedor y lo sirve como respuesta autenticada — nunca redirige a una URL pública de Cloudinary, ni para documentos nuevos ni para los subidos antes de esta etapa.

## Eliminación controlada con dependencias

Protocolo común (`backend/src/shared/deletion/deletionPlan.ts`) de toda acción "Eliminar" de configuración con dependencias: estructura (empresa, unidad de negocio, sector, área, provincia, zona, establecimiento, unidad y centro de costo), puestos, reglas de horas especiales y conceptos horarios. Mismo permiso que el alta/edición de cada recurso (`NIVEL_1_RRHH`).

```txt
GET  /api/<recurso>/:id/deletion-preview
POST /api/<recurso>/:id/deletion        { token, confirmationText? }
```

- **Vista previa** (`200 { data: DeletionPreview }`): `target`, `groups[]` (`key`, `effect`, `label`, `consequence`, `count`, `items[]` — hasta 50 nombres), `blockers[]`, `requiresTypedConfirmation`, `confirmationText` y `token` (huella SHA-256 de todos los ids alcanzados). `effect`: `DELETE` (hijos propios y configuración exclusiva sin historia), `ARCHIVE` (lo que la historia necesita: sale de catálogos y selectores, se conserva), `UNLINK` (vínculo compartido o referencia opcional; la entidad compartida se conserva), `END` (vigencias de personas que terminan ayer, con su historia), `REVIEW` (queda incompleto: recargar o revisar), `RECALCULATE` (resultados que se recalculan en períodos no protegidos).
- **Confirmación:** se recalcula el plan dentro de la transacción de ejecución. Huella distinta → `409 DELETION_PREVIEW_CHANGED` con `preview` actualizada en el cuerpo (no en `details`); bloqueos → `409 DELETION_BLOCKED` con `preview`; nombre escrito incorrecto (si `requiresTypedConfirmation`: afecta personas, archiva o alcanza ≥ 10 registros) → `400 DELETION_CONFIRMATION_MISMATCH`; actor sin rol o inactivo, releído en la transacción → `403 DELETION_FORBIDDEN`; escritura concurrente → `409 DELETION_CONCURRENT_CHANGE`. Cualquier falla revierte todo; la auditoría se escribe dentro de la transacción y los cachés se limpian después del commit.
- **Nunca** se borran personas, horas, cierres, novedades, documentos ni fichadas; los cambios de datos de personas rigen **desde hoy** con la misma historia que un cambio manual (y su protección de períodos enviados/aprobados). Las reglas de horas especiales que referencian lo eliminado no se modifican: el destino se archiva y la regla queda en `REVIEW`.

| Recurso | Ruta base |
|---|---|
| Estructura | `/api/org-structure/{companies,business-units,sectors,areas,provinces,zones,establishments,establishment-units,cost-centers}` |
| Puestos | `/api/positions` |
| Reglas de horas especiales | `/api/workforce/double-hour-rules` |
| Conceptos horarios | `/api/hour-concepts` |

Los `DELETE` anteriores de esos recursos se conservan con su comportamiento propio (sin vista previa).

## Catálogos

### Estructura organizacional

> Etapa A2 de `docs/decisions/ORG_LOCATION_REORGANIZATION.md`: contrato **en código** en la rama `feat/org-location-reorg`, junto con la migración M1. **Todavía no está aplicado a ninguna base ni desplegado.** El frontend actual (`OrgStructurePage`) se adapta en A4. Hasta entonces, sus altas de sector, área y establecimiento con los padres anteriores responden 400.

Dos árboles independientes, cada nodo con un único padre obligatorio:

- **Organización:** Empresa → Unidad de negocio → Sector → Área.
- **Ubicaciones:** Provincia → Zona → Establecimiento → Unidad del establecimiento (opcional).

```txt
GET /api/org-structure
```

Devuelve `companies`, `businessUnits`, `sectors`, `areas`, `provinces`, `zones`, `establishments`, `establishmentUnits` (sin archivadas) y `costCenters`. `zones[].provinceId` es `null` sólo en zonas anteriores a la provincia (migración `20261009180000_location_province_establishment_units`): quedan **pendientes de recarga** y siguen en uso; la provincia no se infiere.

**Padre del modelo objetivo** de cada nodo:

| Nodo | Campo de padre |
|---|---|
| Unidad de negocio | `companyId` |
| Sector | `businessUnitId` |
| Área | `sectorId` |
| Zona | `provinceId` |
| Establecimiento | `zoneId` (más el domicilio) |
| Unidad del establecimiento | `establishmentId` |

**Padres del modelo anterior**: hasta M2 se devuelven además, **sólo de lectura**, `sectors[].areaId`, `areas[].establishmentId` y `establishments[].companyId/businessUnitId`.

**Clasificación legado/nuevo del sector (A8-3)**: `sectors[].isLegacy` es un dato **persistido** (`Sector.isLegacy`, fijado en el alta y backfilleado por la migración `20261008110000_sector_org_classification` con el criterio previo). El frontend lo recibe como `pendingReload`. Un sector **no** se clasifica por la ausencia de `businessUnitId`: M2 puede cambiar el padre sin re-interpretar la historia. El campo **no es editable**: `PATCH /org-structure/sectors/:id` lo ignora. Desde `20261008150000_org_catalog_archive_classification` (en código, **no aplicada a ninguna base compartida**) `areas[].isLegacy` y `establishments[].isLegacy` también son persistidos (backfill con el criterio previo: área sin `sectorId`, establecimiento sin `zoneId`), se fijan en el alta y no se re-derivan del padre actual.

**Cost centers:** traen sus vínculos M:N (`companies`, `businessUnits`, `sectors`, `areas`, `establishments`).

Nota: este endpoint se mantiene como overview completo para alimentar selects y formularios. Si la estructura crece mucho, se agregarán endpoints específicos paginados por entidad sin romper este contrato.

Altas/ediciones admin (sólo `NIVEL_1_RRHH`):

```txt
POST/PATCH /api/org-structure/companies        { code, name, status }
POST/PATCH /api/org-structure/business-units   { code, name, status, companyId }
POST/PATCH /api/org-structure/sectors          { code, name, status, businessUnitId }
POST/PATCH /api/org-structure/areas            { code, name, status, sectorId }
POST/PATCH /api/org-structure/provinces        { code, name, status }
POST/PATCH /api/org-structure/zones            { code, name, status, provinceId }
POST/PATCH /api/org-structure/establishments   { code, name, status, zoneId, province?, department?, city?, street?, streetNumber?, postalCode? }
POST/PATCH /api/org-structure/establishment-units { code, name, status, establishmentId }
POST/PATCH /api/org-structure/cost-centers     { code, name, status, companyIds[], businessUnitIds[], sectorIds[], areaIds[], establishmentIds[] }
```

Reglas:

- **Padre en el alta:** obligatorio en POST. En PATCH es opcional y nunca `null`.
  - El padre debe existir, estar `ACTIVO` y pertenecer al modelo objetivo. Si no, responde `400 ORG_STRUCTURE_INVALID_PARENT`, con el motivo en lenguaje de negocio.
  - Las altas no aceptan los padres del modelo anterior (`areaId`, `establishmentId`, `companyId`/`businessUnitId` del establecimiento): zod los descarta.
- **Cambio de padre:**
  - Un registro **legado** no se reubica en el árbol nuevo (`409 ORG_STRUCTURE_LEGACY_RECORD`). Sí puede corregir código, nombre y estado.
  - Un nodo **en uso** no cambia de padre (`409 ORG_STRUCTURE_PARENT_IN_USE`, con `details.dependencies`). Decisión D-9 del ADR, ratificada el 2026-10-07. Para reorganizar nodos en uso hará falta una operación explícita que contemple sus referencias; hoy no existe.
  - Excepción de recarga: asignar **por primera vez** la provincia a una zona anterior a la provincia se permite aunque esté en uso (no mueve nada de lo que la referencia). Cambiar una provincia ya asignada sigue la regla D-9. Una zona sin provincia puede corregir código, nombre o estado sin enviarla.
- **Código de unidad:** único dentro de su establecimiento (`409 UNIQUE_CONSTRAINT`). Una unidad archivada no se edita ni recibe asignaciones; ninguna entrada de la API escribe `archivedAt`.
- **Centros de costo:** no agregan vínculos nuevos a sectores, áreas o establecimientos legados (`400 ORG_STRUCTURE_LEGACY_LINK`) ni a registros archivados (`409 ORG_STRUCTURE_ARCHIVED_RECORD`). La API no toca los vínculos existentes; los que apunten a registros retirados por la limpieza (borrados o archivados) son **borrado autorizado** de esa limpieza (A8 §12.4), no se conservan.
- **Código de establecimiento:** único entre los establecimientos con zona (`409 UNIQUE_CONSTRAINT`). Hasta M2 la base conserva la unicidad legada por empresa.
- **Transacción y auditoría:**
  - Cada escritura corre en una transacción `Serializable`. Un cambio concurrente responde `409 ORG_STRUCTURE_CONCURRENT_CHANGE`.
  - La auditoría (`CREATE`/`UPDATE`/`DELETE`, con estado previo en `before`) se escribe **en la misma transacción**: si falla, el cambio se revierte.
  - Los cachés se limpian después del commit.

**Eliminación controlada con dependencias** (ver la sección común): la pantalla usa `GET /api/org-structure/<colección>/:id/deletion-preview` y `POST .../deletion`. El registro arrastra a sus hijos propios del modelo vigente; cada nodo se elimina si nada lo referencia como historia o se **archiva** si la historia lo necesita (períodos laborales, alcances históricos, ubicaciones pasadas, reglas, filas archivadas del modelo anterior). Al archivar, sectores, áreas y establecimientos se desprenden de su padre (CHECK de forma de M2); unidades de negocio, zonas y unidades lo conservan y su padre también se archiva. Desde hoy: ubicaciones de trabajo que regían se cierran ayer (o siguen con lo que queda; nunca se amplían a un establecimiento completo), las futuras se corrigen o cancelan; legajos pierden esa empresa empleadora o centro de costo; los puestos pierden sólo esos nodos de su alcance (sin nodos quedan pendientes de recarga). Se desvinculan `User.companyId` (administrativo) y `ClockDevice.establishmentId`; se retiran los vínculos de centros de costo (el centro se conserva). El overview excluye archivados y devuelve `reservedCodes` (códigos ocupados por archivados, para generar el siguiente).

Eliminación sólo sin dependencias (endpoint anterior, sin vista previa; sólo `NIVEL_1_RRHH`):

```txt
DELETE /api/org-structure/companies/:id
DELETE /api/org-structure/business-units/:id
DELETE /api/org-structure/sectors/:id
DELETE /api/org-structure/areas/:id
DELETE /api/org-structure/provinces/:id
DELETE /api/org-structure/zones/:id
DELETE /api/org-structure/establishments/:id
DELETE /api/org-structure/establishment-units/:id
DELETE /api/org-structure/cost-centers/:id
```

**Uso:** está pensada para corregir registros creados por error. La baja normal sigue siendo pasar `status` a `INACTIVO`, que es reversible.

**Condición:** sólo borra si el registro no tiene ninguna dependencia de negocio. Si tiene alguna, responde `409 ORG_STRUCTURE_HAS_DEPENDENCIES` con el motivo en lenguaje de negocio (`message`) y el detalle (`details.dependencies: [{ key, count, label }]`). Nunca borra ni desvincula en cadena.

**Dependencias:** se cuentan las del modelo objetivo y, hasta M2, también las del modelo anterior.

| Entidad | Bloquean la eliminación |
|---|---|
| Empresa | unidades de negocio, establecimientos (legado), empleados (`EmployeeCompany`), usuarios con alcance, centros de costo asociados, reglas de horas especiales, alcances de puestos |
| Unidad de negocio | sectores, establecimientos (legado), centros de costo asociados, alcances de puestos |
| Sector | áreas, empleados (legado), puestos (legado), usuarios con alcance (legado), centros de costo asociados, reglas de horas especiales, alcances de puestos |
| Área | sectores (legado), centros de costo asociados, alcances de puestos |
| Provincia | zonas |
| Zona | establecimientos |
| Establecimiento | áreas (legado), unidades, centros de costo asociados, ubicaciones de trabajo de legajos, dispositivos de fichada |
| Unidad del establecimiento | ubicaciones de trabajo de legajos (incluidas las históricas) |
| Centro de costo | empleados, reglas de horas especiales. Sus propios vínculos se borran explícitamente con él, no por CASCADE |

**Protección en la base:** la base no protege todos los casos del modelo anterior por sí sola (varias FK son `ON DELETE SET NULL` y `EmployeeCompany` es `CASCADE`). Las FKs nuevas de M1 sí son `RESTRICT`: los padres nuevos, los alcances de puestos, las ubicaciones de legajos, `ClockDevice.establishmentId` y las cuatro dimensiones de `DoubleHourRule`. Por eso el conteo y el borrado corren en una transacción `Serializable`, y un alta concurrente de una dependencia hace fallar la operación (`409 ORG_STRUCTURE_CONCURRENT_CHANGE`).

**Resultado:**
- Inexistente → `404 RECORD_NOT_FOUND`.
- Cada eliminación queda en auditoría (`action: DELETE`) dentro de la misma transacción.

Ver `backend/src/modules/org-structure/orgStructure.dependencies.ts`.

#### Registros archivados (A8-1, `docs/decisions/A8_M2_PREPARATION.md` §12)

> La columna llega con la migración aditiva `20261008150000_org_catalog_archive_classification` (aplicada a `development` el 2026-10-09). En `development` no hay registros archivados: la limpieza autorizada retiró la estructura anterior en lugar de archivarla (`A8_M2_PREPARATION.md` §12.15).

`archivedAt` (en `Company`, `BusinessUnit`, `Establishment`, `Area`, `Sector`, `Position`, `EstablishmentUnit` y, desde `20261013120000_archive_province_zone_cost_center`, `Province`, `Zone` y `CostCenter`) marca un registro que la historia necesita conservar: del modelo anterior (limpieza A8) o retirado por una eliminación controlada. Es distinto de `isLegacy` (origen, inmutable) y de `status` (`INACTIVO` es un nodo vivo y reactivable; archivado es congelado y de un solo sentido).

- **No existe endpoint de archivo ni de desarchivo.** El único escritor es la transacción de limpieza (`scripts/org-reorg-cleanup.ts`); sólo la restauración controlada (`scripts/org-reorg-restore.ts`) lo revierte, junto con toda la limpieza.
- **Entrada:** ningún schema acepta `archivedAt` (`POST`/`PATCH` de catálogo y de puestos con ese campo → `400`).
- **Listados y selectores:** `GET /org-structure`, `GET /positions` y `GET /positions/options` excluyen archivados (`archivedAt IS NULL`).
- **Inmutable:** `PATCH`/`DELETE` de un registro archivado → `409 ORG_STRUCTURE_ARCHIVED_RECORD` (puestos: `409 POSITION_ARCHIVED`).
- **Nunca destino de una relación nueva** (lo ya existente no se valida de nuevo si no cambia):

| Relación | Respuesta |
|---|---|
| Padre organizacional (`companyId` de UN, `businessUnitId` de sector, `sectorId` de área) en alta o reubicación | `409 ORG_STRUCTURE_ARCHIVED_RECORD` (antes que legado o inactivo) |
| Vínculo nuevo de centro de costo | `409 ORG_STRUCTURE_ARCHIVED_RECORD` |
| Alcance nuevo de puesto (`PositionOrgScope`) | `409 POSITION_SCOPE_ARCHIVED` |
| Puesto asignado a un legajo (alta/edición; revalidado dentro de la transacción del guardado) | `400 EMPLOYEE_POSITION_ARCHIVED` |
| Empresa empleadora nueva del legajo (`EmployeeCompany`; sólo las que el legajo no tenía, revalidadas dentro de la transacción del guardado con `FOR SHARE`) | `400 EMPLOYEE_COMPANY_ARCHIVED` |
| Establecimiento de una ubicación de trabajo | `400 WORK_LOCATION_ESTABLISHMENT_ARCHIVED` |
| Establecimiento de un dispositivo de fichada | `400 CLOCK_DEVICE_ESTABLISHMENT_ARCHIVED` |
| Empresa del alcance de un usuario (`User.companyId`, nullable y administrativa, D-14) | `400 USER_COMPANY_ARCHIVED` |
| `DoubleHourRule.companyId/sectorId/positionId` en alta, o asignación **nueva** en edición (revalidada dentro de la transacción con `FOR SHARE`, contra las FKs leídas allí) | `400 DOUBLE_HOUR_RULE_DESTINATION_ARCHIVED`; una FK que la regla ya tenía se conserva sin cambio (sólo sobreviven a la limpieza las referencias con R3 aprobada) |

- **Códigos:** un archivado sigue ocupando su `code` (y `name` en empresas): reusarlo choca con el único de la base (`409 UNIQUE_CONSTRAINT`). Los establecimientos nuevos se validan por `(zoneId, code)` excluyendo archivados, también al cambiar de zona sin cambiar el código.
- Historia, motor de horas especiales y vigencias resuelven siempre **por ID**: las referencias históricas a un archivado nunca se rechazan.

### Usuarios

```txt
GET /api/users
GET /api/users/:id
POST /api/users
PATCH /api/users/:id
POST /api/users/:id/reset-password
```

Query de listado:

```txt
search
role
status
take
page
```

Uso: `NIVEL_1_RRHH`. Cuerpo de `POST`/`PATCH` (además de `name`, `email`, `role`, `status`, `companyId`, `employeeId`; `password` sólo en el alta — en la edición la contraseña se cambia por `POST /:id/reset-password`):

```txt
supervisedUserIds?: uuid[]   // sólo Nivel 2; lista completa, sin repetidos (máx. 200)
shiftGroupIds?: uuid[]       // R8.4: sólo Nivel 2; lista completa, sin repetidos (máx. 200)
```

- `shiftGroupIds` (R8.4, ADR §26.5): grupos de turnos que administra un Nivel 2. Mismo contrato que `supervisedUserIds`: reemplaza la lista y, si se omite, la conserva.
  - Otro rol con lista no vacía → `400 USER_SHIFT_GROUPS_REQUIRE_SUPERVISOR_ROLE`. Un Nivel 3 no tiene grupos propios: los hereda.
  - Grupo inexistente → `400 USER_SHIFT_GROUP_INVALID`. Grupo INACTIVO que se agrega → `409 SHIFT_GROUP_INACTIVE` (uno ya asignado se puede conservar). Repetidos → `400 VALIDATION_ERROR`. Carrera → `409 USER_SHIFT_GROUP_CONCURRENT_UPDATE`.
  - Quien deja de ser Nivel 2 pierde sus grupos en la misma transacción. Inactivarlo los conserva sin efecto, y vuelven a regir al reactivarlo.
  - Auditoría: `entity: "UserShiftGroupScope"`, `entityId` = Nivel 2, `before`/`after` = `{ shiftGroups: [{ id, code, name }] }` y descripción con códigos y nombres.
  - Rige desde la request siguiente: el alcance se resuelve por request, sin caché.

- `supervisedUserIds` reemplaza la lista de Nivel 3 supervisados; omitirlo la conserva. Sólo la acepta un usuario cuyo rol final sea `NIVEL_2_SUPERVISION` (otro rol con lista no vacía → `400 USER_SUPERVISION_REQUIRES_SUPERVISOR_ROLE`). Cada id debe ser un usuario existente con rol `NIVEL_3_CARGA_HORARIA` y distinto del propio (si no → `400 USER_SUPERVISION_INVALID_TARGET`). Repetidos → `400 VALIDATION_ERROR`.
- Cambio de rol: quien deja de ser Nivel 2 deja de supervisar a todos; quien deja de ser Nivel 3 deja de estar supervisado. Ocurre en la misma transacción que la edición y se audita.
- Usuario, relaciones y auditoría se escriben en una sola transacción (`entity: "UserSupervisionAssignment"`, `entityId` = Nivel 2, descripción con nombres y emails de los agregados/quitados).
- `employeeId` ("Empleado vinculado") identifica a la persona de la cuenta; **no** define alcance. Es único: si ya pertenece a otro usuario → `409 EMPLOYEE_ALREADY_LINKED_TO_USER` ("Este empleado ya está vinculado a otro usuario."), validado antes de escribir; el P2002 de una carrera se mapea al mismo error. Empleado inexistente → `400 USER_EMPLOYEE_NOT_FOUND`. Email repetido → `409 EMAIL_ALREADY_EXISTS`.
- Respuesta: el usuario incluye `supervisedUsers` y `supervisorUsers` (`{ id, name, email, role, status }[]`). Nunca `passwordHash`. R8.4 agrega:
  - `shiftGroups` (`{ id, code, name, status, sortOrder }[]`): los grupos asignados, sólo para un Nivel 2.
  - `inheritedShiftGroups` (`{ group, viaSupervisors: { id, name, email }[] }[]`): sólo para un Nivel 3. Es la unión de los grupos de sus supervisores que sigan siendo Nivel 2 y estén ACTIVOS. Es informativo: la autorización la decide `shifts/shiftGroupAccess.ts` en cada request.
- Alta y edición llaman `invalidateEmployeeScopeCaches()` (el mismo helper que `PUT /api/employees/:id/assignments`), porque rol y supervisión cambian el alcance de otros usuarios: visible en la siguiente consulta, sin esperar TTL. `reset-password` no cambia alcance y no lo llama.

### Parametros de auditoria

```txt
GET /api/audit-parameters
POST /api/audit-parameters
PATCH /api/audit-parameters/:id
```

Query de listado:

```txt
search
scope
severity
status
requiresReason
take
page
```

Uso actual: `NIVEL_1_RRHH`.

Define reglas configurables de trazabilidad por modulo:

- eventos auditados;
- severidad;
- motivo obligatorio;
- fecha efectiva obligatoria;
- roles visibles;
- notificaciones;
- retencion.

### Categorias salariales

```txt
GET /api/salary-categories
POST /api/salary-categories
PATCH /api/salary-categories/:id
```

Query de listado:

```txt
search
family
status
take
page
```

Uso:

- lectura para roles autenticados;
- alta/edicion para roles administradores.

Alimenta:

- rango salarial en Puestos;
- seleccionables de categoria interna en Legajos;
- comparacion puesto vs categoria.

### Categorías documentales

```txt
GET /api/document-categories
POST /api/document-categories
PATCH /api/document-categories/:id
```

Query de listado:

```txt
search
kind
scope
status
mandatory
expires
take
page
```

`uploadRoles`/`viewRoles`/`approvalRoles` se guardan como `Json` con las ETIQUETAS en español del rol (`"Nivel 1 - RRHH"`, `"Nivel 2 - Supervisión / Gestión"`, `"Nivel 3 - Administrativo de Carga Horaria"`) — no el enum `RoleName` que trae el usuario autenticado. Desde la Etapa 15D.4 (`docs/decisions/DOCUMENT_CATEGORY_AUTHORIZATION_15D4.md`), `viewRoles`/`uploadRoles` ya se aplican server-side en listado/descarga/carga de documentos (antes existían en el modelo pero el backend no los usaba para autorizar); `approvalRoles` sigue sin un flujo de aprobación documental real conectado.

### Horas especiales

> Modelo vigente: `docs/decisions/WORKED_TIME_ACCOUNTING_MODEL.md`. Horas base (NORMAL_BASE) es obligatoria; cada concepto adicional declara `workTreatment` (`WITHIN_BASE` clasifica horas de la base; `ADDITIVE_TO_WORKED_TOTAL` suma al total trabajado).

```txt
GET /api/hour-concepts
GET /api/hour-concepts/next-code
POST /api/hour-concepts
PATCH /api/hour-concepts/:id
DELETE /api/hour-concepts/:id
```

Query de listado:

```txt
search
kind
status
take
page
```

Campos principales:

```json
{
  "code": "HC-NORMAL",
  "name": "Hora normal",
  "kind": "NORMAL",
  "status": "ACTIVO",
  "countsAsWorked": true,
  "workTreatment": null
}
```

`workTreatment` (`WITHIN_BASE` | `ADDITIVE_TO_WORKED_TOTAL`) es obligatorio en `POST` para todo concepto adicional y opcional en `PATCH`; `NORMAL_BASE` lo tiene en `null` (CHECK `HourConcept_work_treatment_check`). Es una clasificación corregible por RRHH aunque el concepto ya tenga horas: el `PATCH` actualiza el concepto y, en la misma transacción, recalcula los snapshots de los cierres afectados. Los desgloses conservan sus minutos y toda lectura los interpreta con el tratamiento vigente. Queda auditado con el tratamiento anterior y el nuevo, el usuario y el alcance (desgloses, legajos, períodos y cierres). La respuesta sigue siendo `{ data: HourConcept }`.

`GET /api/hour-concepts/next-code` (sólo RRHH) consulta directamente todos los códigos `HOR-*` físicamente existentes y devuelve `{ data: { code: "HOR-005" } }` con el **primer número libre**. No usa el listado cacheado/paginado del navegador; una eliminación definitiva vuelve reutilizable su hueco. `UNIQUE(code)` sigue siendo la autoridad ante dos altas concurrentes: `POST` responde `409 HOUR_CONCEPT_UNIQUE_CONSTRAINT` y la UI solicita otro código sin perder los demás campos del formulario.

No hay baja lógica (`deletedAt` se eliminó en la migración `20261003100000`) ni `?includeDeleted`:

La migración limpia todas las filas `deletedAt IS NOT NULL` de la política anterior con la misma preservación de jornadas de la eliminación definitiva. Si detecta un `TimeEntry` legacy asociado, aborta completa antes de modificar datos e informa los códigos implicados para auditoría manual.

- **Deshabilitar** = `PATCH { status: "INACTIVO" }`. Conserva el concepto y su historia e impide nuevas cargas, asignaciones y clasificación automática.
- **Eliminar** = `DELETE /api/hour-concepts/:id` (o el flujo con vista previa `GET .../:id/deletion-preview` + `POST .../:id/deletion`, ver la sección común). Es definitivo y no admite `?force`. Se rechaza (`409 PERIOD_CLOSED`) si algún desglose, tramo o jornada del concepto cae en un período enviado o aprobado. En una transacción borra los desgloses, reglas y habilitaciones por legajo del concepto, reclasifica a Hora normal los `TimeSegment`/`WorkShift` que lo referenciaban, desvincula `Novelty.targetHourConceptId`, borra el concepto (el código queda libre) y recalcula los cierres afectados. Fichadas, jornadas y Horas base se conservan.
  - Respuesta: `{ data: { concept: { id, code, name }, deletedBreakdowns, deletedRules, deletedEmployeeAssignments, reclassifiedSegments, reclassifiedWorkShifts, unlinkedNovelties, recalculatedClosures } }`.
  - Errores: `409 HOUR_CONCEPT_SYSTEM_MANAGED` (Hora normal), `409 HOUR_CONCEPT_HAS_LEGACY_TIME_ENTRIES` (hay `TimeEntry` del concepto del modelo previo a 6L; no se borra nada) y `409 HOUR_CONCEPT_CHANGED_DURING_DELETE` (se cargaron horas mientras se eliminaba; la transacción no borró nada).

`countsAsWorked` queda deprecado como criterio para calcular el total trabajado. Mientras continúe en el contrato por compatibilidad, no debe interpretarse como autorización para sumar un concepto adicional a Horas normales.

### Responsables de carga de un concepto (`HourConceptResponsible`)

Sólo Nivel 1 (`docs/decisions/HOUR_CONCEPT_RESPONSIBLES.md`). Sin caché.

```txt
GET /api/hour-concepts/:id/responsibles?page&take
GET /api/hour-concepts/:id/responsibles/:userId
GET /api/hour-concepts/:id/responsible-candidates?search&page&take
PUT /api/hour-concepts/:id/responsibles/:userId
DELETE /api/hour-concepts/:id/responsibles/:userId
```

- `GET .../responsibles` → `{ data: [{ user: { id, name, email, role, status }, coversAllEmployees, employeeCount, updatedAt }], meta: { total, page, pageSize, hasMore } }`, por nombre. `take`: 20 por defecto, 50 como máximo. Sólo resume el alcance.
- `GET .../responsibles/:userId` → la misma fila más `employees: [{ id, legajo, firstName, lastName, status }]`. Es lo que se lee al editar; su `updatedAt` es la versión que se envía al guardar.
- `GET .../responsible-candidates` → `{ data: [{ id, name, email, role }], meta }`: usuarios activos de Nivel 2 o 3 que todavía no son responsables del concepto. `search` busca cada palabra en nombre o email.
- `PUT` (alta o modificación) `{ coversAllEmployees, employeeIds?, expectedUpdatedAt }`. `employeeIds` (1 a 500) sólo con `coversAllEmployees: false`. `expectedUpdatedAt` es obligatorio: `null` para un alta, o el `updatedAt` leído. Guardar lo mismo no escribe ni audita. Responde la fila del listado.
- `DELETE` → `{ data: { revoked: true } }`.
- Errores: `404 USER_NOT_FOUND`, `404 HOUR_CONCEPT_NOT_FOUND`, `404 HOUR_CONCEPT_RESPONSIBLE_NOT_FOUND`; `409 HOUR_CONCEPT_RESPONSIBLE_ROLE_NOT_ALLOWED`, `_USER_INACTIVE`, `_NOT_ALLOWED` (concepto base, inactivo o sin carga manual) y `_STALE` (cambió desde que se leyó: no se guarda nada y hay que volver a leer el detalle); `409 HOUR_CONCEPT_NOT_ENABLED`; `409 EMPLOYEE_INACTIVE`.
- Al eliminar un concepto, la respuesta suma `deletedResponsibles`.

### Carga de conceptos asignados (`/assigned-hour-concepts`)

Sólo Nivel 2 y 3, para los conceptos y empleados que tienen asignados como responsables. No usa ni amplía el alcance habitual. Sin caché.

```txt
GET /api/assigned-hour-concepts
GET /api/assigned-hour-concepts/:conceptId/grid
PUT /api/assigned-hour-concepts/:conceptId/employees/:employeeId/hours
POST /api/assigned-hour-concepts/:conceptId/employees/:employeeId/hours/revoke
```

- `GET /` → `{ data: [{ id, name, loadMode, workTreatment }] }`. Lista vacía si no tiene asignaciones.
- `GET .../grid`: `period` (obligatorio), `search` (legajo, apellido o nombre), `page`, `take` (máx. 50), `sortBy` (`legajo` | `employee`), `sortOrder`. → `{ data: { concept, period, items: [{ employee: { id, legajo, firstName, lastName }, periodClosed, minutesByDay, totalMinutes, manualMinutesByDay, automaticMinutesByDay, accumulatedMinutesByDay, editRevisionByDay }] }, meta: { total, page, pageSize, hasMore } }`. Nunca incluye horas base, otros conceptos, novedades ni francos. `editRevisionByDay` es propio de este canal: cada celda (empleado, concepto y fecha) tiene una revisión firmada con un secreto del servidor, distinta de la de la grilla habitual, así que dos celdas nunca coinciden. Cambia cuando cambia la de la grilla habitual.
- `PUT .../hours` `{ date, minutes, observation?, expectedRevision }` → `{ data: { saved: true } }`. `POST .../hours/revoke` `{ date, observation?, expectedRevision }` → `{ data: { revoked } }`. `expectedRevision` es obligatorio, es la de `editRevisionByDay` para esa misma celda y no se aceptan otros campos. La de otra celda, otro concepto o la grilla habitual responde `409 MANUAL_BREAKDOWN_STALE`. Escriben la misma fila `MANUAL` que la carga habitual, con sus mismas validaciones.
- Errores: `404 ASSIGNED_HOURS_NOT_FOUND` (concepto o empleado no asignado, inexistente o revocado: siempre el mismo); `409 ASSIGNED_HOURS_NOT_ALLOWED` (rechazo contable, sin cifras ni causa); `409 PERIOD_CLOSED`, `MANUAL_BREAKDOWN_STALE`, `MANUAL_BREAKDOWN_AUTOMATIC_PENDING`, `MANUAL_BREAKDOWN_CONCURRENT_CONFLICT`; `429 ASSIGNED_HOURS_RATE_LIMITED` (150 escrituras cada 5 minutos por usuario).

### Reglas de conceptos horarios (`HourConceptRule`)

> Contrato actual/deuda conocida: la clasificación exclusiva documentada debajo todavía existe en la implementación, pero contradice el modelo aditivo objetivo. `priority`, el concepto “ganador” y la exclusión global por solapamiento quedan deprecados y pendientes de rediseño. En el modelo oficial, reglas activas pueden derivar desgloses independientes y superpuestos a partir de la misma fichada.
>
> Etapa 15I (`docs/decisions/ENABLED_HOUR_CONCEPT_CLASSIFICATION_15I.md`): `classifyWorkShiftSegments` ya no recibe todas las `HourConceptRule` activas del sistema — el caller (`classifySegmentsForEmployee`, `timeEntries.service.ts`) las filtra primero a sólo las reglas de conceptos que el empleado tiene habilitados (`EmployeeHourConcept`). Una regla activa de un concepto que el empleado no tiene asignado ya no compite por sus tramos ni genera `CONCEPTO_NO_HABILITADO` — ese status queda como salvaguarda legacy/defensiva, no como resultado esperado.

Define CUÁNDO aplica un concepto horario (franja diaria recurrente), no su nombre — eso lo define RRHH en `HourConcept`. Usado por la clasificación automática de jornadas (`classifyWorkShiftSegments`). Lectura para cualquier autenticado; escritura solo RRHH. No hay `DELETE`: una regla histórica se inactiva (`status: INACTIVO`), nunca se borra.

```txt
GET /api/hour-concept-rules
GET /api/hour-concept-rules/:id
POST /api/hour-concept-rules
PATCH /api/hour-concept-rules/:id
PATCH /api/hour-concept-rules/:id/status
GET /api/hour-concepts/:hourConceptId/rules
```

Query de listado (`GET /api/hour-concept-rules`): `hourConceptId`, `status`, `crossesMidnight`, `page`, `take`. Orden de respuesta siempre `priority desc, startTime asc`.

Campos principales:

```json
{
  "hourConceptId": "uuid",
  "startTime": "21:00",
  "endTime": "04:00",
  "crossesMidnight": true,
  "priority": 1,
  "status": "ACTIVO"
}
```

Validación de solapamiento (409 `HOUR_CONCEPT_RULE_AMBIGUOUS_OVERLAP`): dos reglas **activas** con **la misma priority** no pueden superponerse en horario — la clasificación no podría desambiguar cuál gana. Con prioridades distintas, sí pueden superponerse (gana la de mayor priority). El chequeo es **global** (compara contra reglas de todos los conceptos, no solo el mismo `hourConceptId`), porque así compara la clasificación real. Reglas `INACTIVO` nunca participan del chequeo ni de la clasificación.

La regla anterior se conserva aquí solamente para describir fielmente el comportamiento actual del endpoint. No debe reutilizarse como requisito del rediseño.

### Tipos de novedades

```txt
GET /api/novelty-types
POST /api/novelty-types
PATCH /api/novelty-types/:id
```

Query de listado:

```txt
search
kind
status
exportsToFinnegans
take
page
```

**Etapa 15L.6** (`docs/decisions/NOVELTY_TYPE_LEGACY_REMOVAL_15L6.md`, breaking
interno — sólo lo consume el frontend de este mismo repo): se eliminaron los
campos legacy `origin`, `allowsDateTo`, `hasValidity`, `blocksTimeEntry`,
`setsWorkedHoursToZero`, `timeImpact` y la relación 1:N
`finnegansLinks`/`FinnegansNoveltyLink`, migrada a columnas planas
`finnegansCode`/`finnegansName` (1:1 físico, mismo patrón que
`finnegansValueUnit`/`finnegansRequiresValidity`):

```json
{
  "code": "NOV-LLEGADA-TARDE",
  "name": "Llegada tarde",
  "uiColor": "amber",
  "kind": "HORARIA",
  "exportsToFinnegans": true,
  "requiresApproval": false,
  "requiresDocumentation": false,
  "allowsHours": true,
  "allowsDateRange": false,
  "timeEntryBehavior": "NO_BLOQUEA",
  "finnegansValueUnit": "HOURS",
  "finnegansRequiresValidity": false,
  "finnegansCode": "TARDANZA",
  "finnegansName": "Tardanza"
}
```

Si `exportsToFinnegans=true`, `finnegansCode`/`finnegansName` y
`finnegansValueUnit` son obligatorios (`400
NOVELTY_TYPE_FINNEGANS_LINK_REQUIRED` / `NOVELTY_TYPE_FINNEGANS_VALUE_UNIT_REQUIRED`).
`allowsHours=true` + `finnegansValueUnit=DAYS` está prohibido (`400
NOVELTY_TYPE_HOURS_DAYS_CONFLICT`, Etapa 15L.5) — estructuralmente inviable,
ese tipo nunca tendría `quantityDays` para exportar.

**FN2/FN3 (2026-12-18, `docs/plans/FINNEGANS_NOVELTIES_INTEGRATION_PLAN.md` §11/§13):**
`POST`/`PATCH` aceptan y las respuestas incluyen `finnegansPeriodStrategy`
(`null` | `START_MONTH` | `MONTHLY_SPLIT`; `null` = comportamiento histórico:
sin cobertura, mes de inicio; con cobertura, división mensual) y
`finnegansIncludeDescription` (`false` por defecto; exporta la observación de la
novedad en DESCRIPCION). `finnegansValueUnit` admite `FIXED_ZERO` (Valor 1 = `0`
sin perder horas, días ni unidades en el sistema). Un `PATCH` parcial no inyecta
defaults. Con el estado resultante (fila actual + patch), `MONTHLY_SPLIT` +
`HOURS` sin cobertura y `START_MONTH` + cobertura + `HOURS`/`DAYS` responden
`400 NOVELTY_TYPE_FINNEGANS_PERIOD_STRATEGY_CONFLICT` (D9); con `FIXED_ZERO` o
`UNIT` cualquier combinación es válida. Ningún tipo cambia por esta etapa.

**Color (`uiColor`, paleta fija de 22, 2026-11-16):** `blue`, `orange`,
`violet`, `emerald`, `red`, `cyan`, `fuchsia`, `yellow`, `pine`, `pink`,
`indigo`, `lime`, `brown`, `sky`, `tangerine`, `purple`, `green`, `rose`,
`slate`, `amber`, `magenta`, `teal` (los 15 nombres anteriores siguen
valiendo). En el alta es opcional: sin color, el backend elige el primero de la
paleta que ningún tipo usa o, si están todos en uso, el menos repetido
(`novelty-types/noveltyTypeColors.ts`). Nunca depende del nombre ni del código
y no limita la cantidad de tipos: los colores pueden repetirse.

**Cobertura horaria** (`docs/decisions/NOVELTY_COVERAGE_ENGINE.md`, etapa 1,
aditivo): `POST`/`PATCH` aceptan y todas las lecturas devuelven:

```json
{
  "coverageMode": "FIXED_MINUTES",
  "coverageFixedMinutes": 480,
  "coverageDayRule": "WORK_OBLIGATION",
  "coverageWeekdays": [],
  "coverageOnDayOff": null,
  "coverageOnHoliday": null,
  "coverageAppliesSpecialHours": true,
  "coverageCountsTowardTotal": true,
  "realWorkCompatibility": "INCOMPATIBLE",
  "requiresObservation": false
}
```

- `coverageMode`: `NONE` (default) · `FIXED_MINUTES` · `MANUAL_MINUTES` · `EXPECTED_SCHEDULE`.
- `coverageDayRule`: `EVERY_DAY` (default) · `SELECTED_WEEKDAYS` · `WORK_OBLIGATION`. `coverageWeekdays`: 0 = domingo … 6 = sábado; el backend los devuelve sin repetidos y ordenados.
- `coverageOnDayOff`: `NO_COVERAGE` · `COVER`. `coverageOnHoliday`: `NO_COVERAGE` · `COVER` · `ONLY_IF_CONVOKED`. Sin default: obligatorios con `FIXED_MINUTES` + `EVERY_DAY`/`SELECTED_WEEKDAYS`, y `null` en cualquier otro caso.
- `realWorkCompatibility`: `COMPATIBLE` (default) · `INCOMPATIBLE`. `coverageAppliesSpecialHours`, `coverageCountsTowardTotal` y `requiresObservation` default `false`.
- Configuración incoherente → `400 NOVELTY_TYPE_COVERAGE_CONFIG_INVALID` con el motivo en lenguaje de negocio. En `PATCH` se valida la fila resultante (actual + patch); un `PATCH` sin campos de cobertura conserva la configuración actual.
- En la etapa 1 esta configuración todavía no produce cobertura ni cambia ningún total.

### Puestos

```txt
GET /api/positions
GET /api/positions/:id
GET /api/positions/:id/employees
POST /api/positions
PATCH /api/positions/:id
DELETE /api/positions/:id
```

Roles: `GET /api/positions`, `GET /api/positions/:id` y `GET /api/positions/:id/employees` son sólo Nivel 1 desde 2026-11-17 (el módulo Puestos y Horario laboral son exclusivos de RRHH; Nivel 2 y Nivel 3 → `403 FORBIDDEN`). `GET /api/positions/options` sigue abierto a cualquier usuario autenticado porque lo consumen los selects de Legajos. Las escrituras siguen siendo sólo Nivel 1.

Archivo (A8-1): listado y opciones excluyen puestos archivados; `PATCH`/`DELETE` de un archivado → `409 POSITION_ARCHIVED`; un nodo archivado no puede ser alcance nuevo (`409 POSITION_SCOPE_ARCHIVED`). Ver "Registros archivados" en Estructura organizacional.

Query de listado:

```txt
search
status
scopeLevel=COMPANY|BUSINESS_UNIT|SECTOR|AREA
scopeNodeId=<uuid>
scopeMode=WITHIN|COVERS
salaryRangeCategory
take
page
```

Los tres parámetros de alcance se envían juntos. `WITHIN` significa que algún alcance del puesto es el nodo o un descendiente; `COVERS`, que es el nodo o un ancestro. No son equivalentes. Zonas y establecimientos no son niveles válidos.

El body A5 usa `orgScopes: [{ level, nodeId }]` (uno o más) y `salaryCategoryIds`. Un nodo abarca sus descendientes. El backend rechaza referencias inexistentes (`POSITION_SCOPE_INVALID`), nodos legados (`POSITION_SCOPE_LEGACY`), nodos inactivos agregados por primera vez (`POSITION_SCOPE_INACTIVE`) y duplicados/ancestro+descendiente (`POSITION_SCOPE_REDUNDANT`). Crear y reemplazar alcances, categorías y auditoría ocurre en una transacción `Serializable`; los cachés se invalidan después del commit.

`Position.sectorId` continúa sólo como forma de los puestos archivados (CHECK de M2). Los puestos anteriores con `sectorId` y sin `orgScopes` se informan como pendientes de recarga: una edición que no toca alcance los conserva, sin conversión automática. Las altas nuevas no aceptan ni escriben `sectorId`.

Eliminación controlada (`GET /api/positions/:id/deletion-preview` + `POST /api/positions/:id/deletion`, ver la sección común): las personas quedan sin puesto desde hoy (con historia); si alguien lo tuvo o una regla lo usa, el puesto se archiva y su alcance vigente se cierra desde hoy; si nadie lo usó, se borra con su configuración propia.

`DELETE /api/positions/:id` (etapa A2 de la reorganización):

- **Se inactiva, no se borra,** si el puesto tiene personas asignadas o una regla de horas especiales lo referencia (`DoubleHourRule.positionId`). Responde con el puesto inactivo.
  - Antes, un puesto sin personas se borraba aunque una regla lo referenciara. La FK `SET NULL` dejaba esa regla sin restricción de puesto: aplicaba a todos.
- **Se borra** si no tiene dependencias. Primero se borran explícitamente sus alcances organizativos y sus categorías. Responde `null`.
- **Transacción y auditoría:** corre en una transacción `Serializable` (`409 POSITION_CONCURRENT_CHANGE`), con la auditoría dentro de ella.

`GET /api/positions/:id/employees` devuelve los legajos activos asignados al puesto para la solapa de personas asignadas, incluyendo legajo, nombre, empresas, sector, centro de costo, categoria interna y estado. Paginado (`page`, `take` default 25 / máx. 100, `sortBy=legajo|employee`, `sortOrder`) con `meta` real — antes `take: 500` fijo sin meta. `meta.total` es la cantidad real de personas asignadas.

`GET /api/positions/options` sin `take` devuelve el catálogo completo (antes default 300); `includeAssignedCount` acepta sólo `true`/`false`.

## Novedades operativas

### Listar

```txt
GET /api/novelties
```

Query:

```txt
employeeId
noveltyTypeId
status
from
to
period
exportable
search
take
page
```

`from`/`to` filtran únicamente por `fromDate` (sin intersección de rango) — sin caller real hoy. `period` (Etapa 15M.15, `"YYYY-MM"`) es distinto: selecciona por intersección real de vigencia contra el mes completo, mismo criterio de negocio que `novelties.dateRange.ts::noveltyCoversDay` generalizado de "cubre este día" a "toca este mes" — no el mismo criterio que usa `finnegans-export` (Etapa 15L.3B.1, dueño único por `fromDate`, sin intersección, para no exportar la misma fila dos veces). Con `toDate` cargado: interseca si el rango `[fromDate, toDate]` toca el mes. Sin `toDate` la novedad es de un único día (`fromDate`) para cualquier tipo, también si `allowsDateRange=true`, y sólo aparece en el mes de `fromDate` (`novelties.dateRange.ts::noveltyOverlapsRangeWhere`, `docs/decisions/NOVELTY_COVERAGE_ENGINE.md` §12.9; antes de esa etapa un tipo con rango se trataba como vigente abierto). Usado por `NoveltiesPage.tsx` (filtro server-side, se combina por AND con `search`/`status`/etc., nunca OR).

Las pantallas de listado deben usar los datos de empleado incluidos en cada novedad cuando alcance para mostrar legajo/persona. No deben pedir todos los legajos solo para resolver nombres.

### Crear individual o masiva

```txt
POST /api/novelties
```

Body:

```json
{
  "employeeIds": ["uuid"],
  "noveltyTypeId": "uuid",
  "fromDate": "2026-06-22",
  "toDate": "2026-06-25",
  "quantityHours": 1,
  "quantityDays": 1,
  "observation": "Observacion",
  "targetHourConceptId": "uuid opcional"
}
```

Reglas:

- Si quien crea es RRHH, la novedad nace `APROBADO` directo. Para cualquier otro rol decide `NoveltyType.requiresApproval` (Etapa 15L.2A): `false` la crea `APROBADO`; `true` la deja `PENDIENTE`.
- Valida si el tipo permite horas o fecha hasta.
- Valida vigencia cuando corresponde.
- **Cobertura horaria, etapa 1** (`docs/decisions/NOVELTY_COVERAGE_ENGINE.md`): en un tipo `coverageMode=MANUAL_MINUTES` el backend deriva `quantityMinutes = round(quantityHours × 60)` (el cliente no lo envía) y rechaza más de 24 h en el día (`400 NOVELTY_MANUAL_QUANTITY_EXCEEDS_DAY`). En cualquier otro tipo `quantityMinutes` es `null`. Las lecturas de novedades devuelven `quantityMinutes`.
- **Cobertura horaria, etapa 3** (ADR §6). Crear una novedad genera, en la misma transacción, su cobertura diaria (`NoveltyDayCoverage`): una fila por día de toda novedad no rechazada, nunca un `TimeEntry`. Todavía no suma a ningún total.
  - Validaciones nuevas:
    - `400 NOVELTY_MANUAL_QUANTITY_REQUIRED`: tipo de cantidad manual sin `quantityHours`.
    - `400 NOVELTY_COVERAGE_RANGE_TOO_LONG`: más de 366 días.
    - `400 NOVELTY_COVERAGE_TOO_LARGE`: más de 20 000 días-legajo.
    - `400 NOVELTY_OBSERVATION_REQUIRED`: el tipo exige observación.
  - Fechas: `toDate` nulo es siempre un único día (`fromDate`), también en tipos que admiten rango; nunca un rango abierto. Lo mismo vale para el bloqueo de nueva carga en `/api/time-entries`.
  - Historia laboral faltante para una regla con alcance → `409 SPECIAL_HOUR_SCOPE_HISTORY_MISSING`, y no se crea nada.
  - Período ya enviado a cierre, en un tipo que registra tiempo:
    - otro rol → `409 PERIOD_CLOSED`;
    - RRHH sin motivo → `400 NOVELTY_CORRECTION_REASON_REQUIRED`;
    - RRHH con `correctionReason` (5 a 600 caracteres, campo opcional del body) → corrige y lo audita.
- **Etapa 15G.1** (`docs/decisions/NOVELTIES_AS_ADMINISTRATIVE_JUSTIFICATION_15G1.md`): crear una novedad **nunca** crea ni modifica `TimeEntry` — esto aplica sin importar `status` (`PENDIENTE`/`APROBADO`), rol de quien crea, ni `timeEntryBehavior` del tipo. El fichador y la carga horaria manual (`/api/time-entries`) son la única fuente de verdad de horas reales; Novedades es justificación administrativa.
- **Etapa 15G.3** (`docs/decisions/NOVELTY_OVERLAP_DUPLICATE_RULES_15G3.md`): rechaza (409) crear una novedad del **mismo `noveltyTypeId`** para el **mismo empleado** cuando su rango de fechas (`fromDate`/`toDate`, `toDate` nulo tratado como igual a `fromDate`) coincide o se superpone con una novedad ya activa (cualquier `status` salvo `RECHAZADO`):
  - `NOVELTY_DUPLICATE` — el rango coincide exactamente con el existente.
  - `NOVELTY_OVERLAP` — el rango sólo se superpone parcialmente.
  - En carga masiva (`employeeIds` con más de un legajo), si **cualquiera** tiene un conflicto se rechaza el lote completo — no crea parcialmente al resto.
  - El mensaje (`error.message`) identifica el tipo de novedad y el/los legajo(s) en conflicto (p. ej. `Ya existe una novedad "Vacaciones" para el legajo 100 que se superpone con el rango de fechas seleccionado.`) — nunca un id/UUID técnico.
  - **No** evalúa compatibilidad entre `NoveltyType` distintos (dos tipos diferentes pueden seguir superponiéndose sin bloqueo) — ver el documento de decisión para el alcance exacto.
- **Cobertura horaria, etapa 8** (ADR §15.1): un tipo con `requiresDocumentation=true` se rechaza en esta ruta con `400 NOVELTY_DOCUMENTATION_REQUIRED` (se crea con `POST /api/novelties/with-document`). Los tipos sin documentación obligatoria no cambian.

### Crear con documento (etapa 8)

```txt
POST /api/novelties/with-document
```

Mismos roles, body y reglas que `POST /api/novelties`, más `document`, con los mismos campos y límites que un documento de legajo (`POST /api/employees/:id/documents`). El body (hasta 36 MiB) se parsea recién después de `requireAuth` y del rol.

```json
{
  "employeeIds": ["uuid"],
  "noveltyTypeId": "uuid",
  "fromDate": "2026-11-23",
  "toDate": null,
  "observation": "Certificado médico",
  "document": { "fileName": "certificado.pdf", "fileMimeType": "application/pdf", "fileSizeBytes": 48213, "fileBase64": "...", "notes": "opcional" }
}
```

- Hasta **25 personas** por alta con documento (`400 NOVELTY_DOCUMENT_TOO_MANY_EMPLOYEES`, validado antes de cualquier lectura o subida); sin documento, `POST /api/novelties` sigue admitiendo 250.
- Antes de tocar el storage valida lo mismo que el alta (alcance, tipo, rol de carga, solapamiento) más la categoría documental de novedades (activa, alcance `NOVEDAD`; `409 NOVELTY_DOCUMENT_CATEGORY_MISSING` si no hay) y su permiso de subida (`403 DOCUMENT_UPLOAD_FORBIDDEN`).
- Sube una copia del archivo por legajo (cada documento vive en la carpeta de su legajo) y después crea, en una transacción, novedades, cobertura, `StorageFile` y `EmployeeDocument` (con `noveltyId`, estado `VIGENTE`).
- Si una subida falla, borra las anteriores y responde `502 NOVELTY_DOCUMENT_UPLOAD_FAILED` (un archivo inválido responde su `4xx` de validación). Si la transacción falla, borra los archivos subidos y responde el error del alta. Nunca queda una novedad sin su documento; si el borrado compensatorio falla, el archivo queda huérfano en el storage, sin filas, y se registra como error crítico.
- Respuesta: igual que `POST /api/novelties`.

### Ver una novedad

```txt
GET /api/novelties/:id
```

FN6-5 (`docs/plans/FINNEGANS_NOVELTIES_INTEGRATION_PLAN.md` §24.10): la novedad tal como está guardada (mismo cuerpo que la respuesta de `PATCH`), para corregirla con el formulario de carga. Mismos roles y alcance que `PATCH`: fuera de alcance o inexistente → `404 NOVELTY_NOT_FOUND`. Sólo lectura: no audita ni se cachea.

### Corregir

```txt
PATCH /api/novelties/:id
```

Roles operativos (RRHH, Supervisión, Carga horaria) dentro del alcance del legajo (fuera de alcance → `404 NOVELTY_NOT_FOUND`) y de los roles de carga del tipo. Body parcial: `noveltyTypeId`, `fromDate`, `toDate`, `quantityHours`, `quantityDays`, `observation`, `targetHourConceptId` (al menos uno). Aplica las mismas validaciones que el alta (tipo activo, cantidades, solapamiento excluyendo la propia fila), recalcula la cobertura diaria en la misma transacción y deja la novedad efectiva (`APROBADO`). Un período `CERRADO` (el anterior o el nuevo) responde `409 PERIOD_CLOSED` para todos los roles cuando el tipo registra tiempo (`coverageMode` distinto de `NONE`); un tipo sin tiempo no cuenta para el cierre (`docs/decisions/NOVELTY_COVERAGE_ENGINE.md` §6.3). No exige ni modifica la documentación: los `EmployeeDocument` vinculados por `noveltyId` se conservan.

Los endpoints `POST /api/novelties/:id/approve|reject` y `POST /api/novelties/bulk-approve` fueron retirados: toda novedad nace efectiva (`APROBADO`) al guardarse y no se notifica a RRHH.

### Eliminar

```txt
DELETE /api/novelties/:id
```

Roles operativos dentro del alcance del legajo. Borrado físico con auditoría; la cobertura diaria cae por `Cascade`. `409 NOVELTY_DELETE_HAS_DOCUMENTS` si tiene documentos asociados; `409 NOVELTY_DELETE_EXPORTABLE_APPROVED` si está `APROBADO` y su tipo exporta a Finnegans. **Etapa 3:** en un período ya enviado a cierre exige el body opcional `{ "correctionReason": "..." }` (`400 NOVELTY_CORRECTION_REASON_REQUIRED`).

### Cobertura diaria (etapa 3, `docs/decisions/NOVELTY_COVERAGE_ENGINE.md` §6)

```txt
POST /api/novelties/coverage-preview
GET  /api/novelties/:id/coverage
POST /api/novelties/:id/coverage-days/:date/resolution
```

Roles operativos (RRHH, Supervisión, Carga horaria). Los tres respetan el alcance del legajo.

**Vista previa:** el mismo motor que la persistencia, sin escribir. Mismos permisos que la carga (roles de carga del tipo, alcance). Body:

```json
{ "employeeIds": ["uuid"], "noveltyTypeId": "uuid", "fromDate": "2026-11-16", "toDate": "2026-11-22", "quantityHours": null }
```

`employeeIds`: 1 a 50. `quantityHours` sólo para cantidad manual (≤ 24). Respuesta:

```json
{
  "noveltyType": { "id": "uuid", "code": "VAC", "name": "Vacaciones" },
  "initialStatus": "PENDIENTE",
  "employees": [{
    "employee": { "id": "uuid", "legajo": "101", "firstName": "Ana", "lastName": "Pérez" },
    "days": [{
      "date": "2026-11-22", "outcome": "COVERED", "scheduleReviewReason": null, "reviewStatus": "NOT_REQUIRED",
      "label": "Cubre", "expectedMinutes": 480, "baseMinutes": 480, "resolution": null, "resolvedBaseMinutes": null,
      "effectiveBaseMinutes": 480, "multiplier": 2, "computedMinutes": 960, "countsTowardTotal": true,
      "workedMinutes": 0, "stateWhenApproved": "COUNTED", "reviewReasons": []
    }],
    "totals": { "days": 7, "coveredDays": 5, "pendingReviewDays": 0, "baseMinutes": 2400, "computedMinutes": 2880 }
  }]
}
```

**Etapa 8 (aditivo, `NOVELTY_COVERAGE_ENGINE.md` §15):** `initialStatus` es el estado con que se crearía la novedad (`APROBADO` para RRHH o si el tipo no requiere aprobación; si no, `PENDIENTE`, mismo criterio que el alta). Por día, `workedMinutes` es el trabajo real ya registrado (mismo criterio que la grilla por legajo) y `stateWhenApproved` / `reviewReasons` son el resultado de `accountNoveltyDay` evaluando la novedad como aprobada: `COUNTED`, `INFORMATIVE` o `REVIEW_REQUIRED` con sus motivos (`REAL_WORK_ON_INCOMPATIBLE`, `REAL_WORK_EXCEEDS_EXPECTED`, `REAL_WORK_WITHOUT_EXPECTED`, `SCHEDULE_UNRESOLVED`). Sigue sin escribir nada; una novedad con conflicto se puede guardar igual y queda para revisión. La vista previa evalúa la novedad sola: no anticipa `COVERAGE_TOTAL_EXCEEDS_EXPECTED` (P5) contra otras novedades ya cargadas ese día; lo marca la contabilidad al guardarla.

- `outcome`: `COVERED`, `NO_COVERAGE`, `WEEKDAY_NOT_INCLUDED`, `NO_WORK_OBLIGATION`, `HOLIDAY_NOT_CONVOKED`, `HOLIDAY_EXCLUDED`, `DAY_OFF`, `OUTSIDE_EMPLOYMENT` o `SCHEDULE_UNRESOLVED` (0 h provisional, a revisar; `scheduleReviewReason` dice por qué).
- `label` es el texto legible para mostrar.
- `computedMinutes` = minutos base efectivos (los resueltos, si hay resolución) × `multiplier`.
- Errores: los mismos `400`/`409` de validación que la carga.

**Consulta:** las filas persistidas con la misma forma por día, más `shiftTemplate { code, name }`, `resolvedBy` (nombre), `resolvedAt` y `resolutionNote`, y `totals`. Desde §17 (aditivo), `novelty` incluye `quantityMinutes` y `noveltyType.coverageMode` / `noveltyType.coverageFixedMinutes`, para mostrar el valor configurado en el detalle del día. Desde §18 (aditivo), la respuesta incluye `canAdjust` (el usuario puede ajustar días: RRHH o un rol de carga del tipo) y `noveltyType.allowedLoadRoles` en las novedades.

**Resolución** de un día en revisión (`:date` = `AAAA-MM-DD`). Body:

```json
{ "resolution": "SET_BASE_MINUTES", "baseMinutes": 480, "note": "Trabajaba domingos de 8 h", "correctionReason": null }
```

- `resolution`: `CONFIRMED_ZERO` (sin `baseMinutes`), `SET_BASE_MINUTES` (`baseMinutes` 1..1440) o `RESTORE_AUTOMATIC` (sin `baseMinutes`; deshace una resolución manual y recalcula el día; sin resolución previa → `409 NOVELTY_COVERAGE_DAY_NOT_RESOLVED`). `note` es obligatoria (5 a 600).
- **Desde §19 del ADR:** el ajuste admite cualquier valor entre 0 y el máximo del día (`FIXED_MINUTES` → `coverageFixedMinutes`; `MANUAL_MINUTES` → la cantidad cargada; `EXPECTED_SCHEDULE` → la jornada conocida, sin tope propio si es desconocida; `NONE` → nada). Fuera de rango → `400 NOVELTY_COVERAGE_RESOLUTION_NOT_ALLOWED`.
- **§18 (histórico, ampliado por §19):** cualquier día con fila de cobertura admite un ajuste, sólo a 0 h o al valor del tipo: `FIXED_MINUTES` → `coverageFixedMinutes`; `MANUAL_MINUTES` → la cantidad cargada; `EXPECTED_SCHEDULE` → la jornada conocida del día (horas libres sólo con la jornada sin resolver). Otro valor → `400 NOVELTY_COVERAGE_RESOLUTION_NOT_ALLOWED`. Con trabajo real incompatible o si el valor deja el día por encima de la jornada con otras coberturas (P5) → `400 NOVELTY_COVERAGE_RESOLUTION_NOT_ALLOWED`; con trabajo compatible que supera la jornada → `400 NOVELTY_COVERAGE_EXCEEDS_EXPECTED`. Tipo `NONE` → `409 NOVELTY_COVERAGE_DAY_NOT_IN_REVIEW`. El ajuste prevalece en los recálculos hasta `RESTORE_AUTOMATIC`.
- **§17 (histórico):** un día `COVERED`, esté o no en revisión, admite sólo `CONFIRMED_ZERO` (excepción administrativa); `SET_BASE_MINUTES` → `400 NOVELTY_COVERAGE_RESOLUTION_NOT_ALLOWED`. Un día `SCHEDULE_UNRESOLVED` admite `SET_BASE_MINUTES` libre sólo en tipos `EXPECTED_SCHEDULE`; en `FIXED_MINUTES` sólo igual a `coverageFixedMinutes`.
- Días `SCHEDULE_UNRESOLVED`, incluida la corrección de una resolución anterior.
- Desde la etapa 4, también un día `COVERED` en conflicto con el trabajo real (ADR §12.4):
  - tipo incompatible: sólo `CONFIRMED_ZERO`; `SET_BASE_MINUTES` → `400 NOVELTY_COVERAGE_RESOLUTION_NOT_ALLOWED`;
  - tipo compatible: `SET_BASE_MINUTES` con trabajo + minutos ≤ jornada esperada (`400 NOVELTY_COVERAGE_EXCEEDS_EXPECTED`).
- Desde la auditoría de la etapa 10 (P5, ADR §12.4), un día `COVERED` cuyas coberturas, sumadas con el trabajo real, superan la jornada esperada (`COVERAGE_TOTAL_EXCEEDS_EXPECTED`): sólo `CONFIRMED_ZERO` sobre una de ellas; `SET_BASE_MINUTES` → `400 NOVELTY_COVERAGE_RESOLUTION_NOT_ALLOWED`. El día se evalúa con todas las coberturas no rechazadas de la persona, igual que la grilla.
- Otro día → `409 NOVELTY_COVERAGE_DAY_NOT_IN_REVIEW`. Día fuera de la novedad → `404 NOVELTY_COVERAGE_DAY_NOT_FOUND`; novedad rechazada → `409 NOVELTY_COVERAGE_REJECTED`.
- Roles de carga del tipo (o RRHH). Aplica el multiplicador del motor de Horas Especiales sobre los minutos resueltos y guarda los minutos reales del día.
- Mismo guard de cierres que la carga.

### Recálculo automático de la cobertura (etapa 5, `docs/decisions/NOVELTY_COVERAGE_ENGINE.md` §13)

Sin endpoints nuevos ni cambios de forma en las respuestas. Estos endpoints recalculan la cobertura de novedades alcanzada **en su misma transacción** (si el recálculo falla, el cambio no se guarda) y limpian las cachés derivadas:

- `POST /api/employees/:id/labor-movements` (ALTA/BAJA) y `PATCH /api/employees/:id` con cambio de datos laborales;
- `PATCH /api/positions/:id` con cambio de alcance y las eliminaciones controladas que retiran datos laborales;
- `POST/PATCH/DELETE /api/shifts/assignments` (asignaciones de turno; ahora transaccionales);
- `PATCH /api/workforce/shift-templates/:id` cuando cambia la jornada y `POST /api/workforce/shift-templates/:id/replace-schedule` desde la fecha efectiva;
- escrituras de rotaciones que alteran versión, membresía, activación o finalización (`source: SHIFT_ROTATION_CHANGED`);
- `POST/PATCH /api/employees/:employeeId/work-regimes` (asignación, edición y cierre de vigencia) y `PATCH /api/work-regimes/:id` cuando cambia el tipo (ahora transaccionales);
- `PUT /api/shifts/holiday-work/assignments` (convocatorias a feriado; el guardado de francos `PUT /api/employee-day-offs` volvió el 2026-12-15 como excepciones individuales, EMPLOYEE_DAY_OFF.md §20);
- alta, edición, inactivación y eliminación de reglas de Horas Especiales (`/api/workforce/double-hour-rules`);
- `PATCH /api/novelty-types/:id` cuando cambia un campo de cobertura.

Errores nuevos posibles en esos endpoints: `409 SPECIAL_HOUR_SCOPE_HISTORY_MISSING` si una regla con alcance necesita historia laboral que falta para un día de un período abierto con cobertura que aplica multiplicadores (mismo código y criterio que la reinterpretación de horas). Los períodos enviados o aprobados nunca se reinterpretan: el cambio se guarda y la auditoría informa los períodos no tocados. Los snapshots de cierres no protegidos se reconstruyen con `recalculation.reason = "NOVELTY_COVERAGE_CHANGED"`.

### Fichador (`clock`, F7)

Módulo `backend/src/modules/clock/` (F7 de `docs/decisions/FICHADOR_STANDALONE_PWA_PLAN.md`, §26): capa de transporte del kiosco sobre el núcleo de fichada de `time-entries` (no tiene servicio propio). Monta el namespace del dispositivo `/api/clock/*`: el enrolamiento de `clock-devices` (`/device/*`, ver "Dispositivos de fichada"), el heartbeat (F9) y las cuatro rutas operativas.

```txt
GET  /api/clock/employees?search=
POST /api/clock/status
POST /api/clock/photo-punch
GET  /api/clock/attempts/:requestId?employeeId=
```

**El alias legacy `/api/time-entries/clock/*` se retiró en F11** (plan §30): había quedado desde F7 para la PWA de F6 y la PWA no lo usa desde F8. Sus cuatro rutas responden `404 ROUTE_NOT_FOUND`, con o sin credencial, igual que cualquier otra ruta bajo ese prefijo.

Semántica de `source` (F7.1): `AttendancePunch.source` = canal de **esa** fichada; `WorkShift.source` = canal que **originó** la jornada (nunca se reescribe); `TimeEntry.source` = `WorkShift.source`. Toda fichada nueva es `KIOSK`. `PUBLIC_CLOCK_PHOTO` queda como valor histórico (fichadas del alias y del fichador de F6): una jornada histórica `PUBLIC_CLOCK_PHOTO` todavía abierta y cerrada por `/api/clock` queda con salida `KIOSK` y jornada y horas `PUBLIC_CLOCK_PHOTO`; en un rollover, la jornada vieja y su `TimeEntry` de 0 h conservan su source y la nueva es `KIOSK`. El `source` lo decide el servidor, nunca el cliente: cualquier `source` o `deviceId` del body se descarta (el schema no los acepta). Las fichadas históricas no se reescriben (no hay backfill).

Kiosco sin sesión de usuario. Desde F6 cada ruta operativa exige un `ClockDevice` **ACTIVE** autenticado individualmente con `Authorization: ClockDevice <deviceId>.<secret>` (`requireClockDevice()`); no existe token compartido y `x-clock-device-token` ya no autentica nada. Orden de guardas (§33): tope por IP previo a autenticar (`CLOCK_IP_RATE_LIMIT_MAX`, sólo tráfico sin credencial ya verificada), cupo de credenciales rechazadas por IP y credencial (`CLOCK_AUTH_FAILURE_RATE_LIMIT_MAX` cada 15 min), `requireClockDevice()`, cupo propio de la operación por dispositivo autenticado, y recién después validación del body.

**Fichador — cupos y 429 (§33).** Cupos por dispositivo y por operación, en ventanas de `CLOCK_RATE_LIMIT_WINDOW_MS` (5 min): búsqueda `CLOCK_SEARCH_RATE_LIMIT_MAX` (450) más `CLOCK_SEARCH_HOURLY_RATE_LIMIT_MAX` (1800/h), jornada `CLOCK_STATUS_RATE_LIMIT_MAX` (100), fichada `CLOCK_PUNCH_RATE_LIMIT_MAX` (60), intentos `CLOCK_ATTEMPT_RATE_LIMIT_MAX` (120). Agotar uno no afecta a los otros ni a otro dispositivo. Las seis rutas exactas `GET /clock/employees`, `POST /clock/status`, `POST /clock/photo-punch`, `GET /clock/attempts/:requestId`, `POST /clock/heartbeat` y `GET /clock/device/status` no cuentan en el limitador global de la API (`RATE_LIMIT_MAX`); toda otra ruta, incluidas las desconocidas bajo `/api/clock/*`, el enrolamiento y el mantenimiento, sí. Un cupo agotado responde `429` con header `Retry-After` y body `{ "error": { "code", "message", "retryAfterSeconds" } }`; códigos: `CLOCK_SEARCH_RATE_LIMITED`, `CLOCK_STATUS_RATE_LIMITED`, `CLOCK_PUNCH_RATE_LIMITED`, `CLOCK_ATTEMPT_RATE_LIMITED`, `CLOCK_DEVICE_RATE_LIMITED` (heartbeat, estado, mantenimiento), `CLOCK_NETWORK_RATE_LIMITED` (tope por IP), `CLOCK_AUTH_RATE_LIMITED` (credencial rechazada repetidamente) y `CLOCK_ENROLLMENT_RATE_LIMITED` (registro y refresh). Un `429` en `photo-punch` es definitivo: la fichada no se procesó; el cliente no reintenta solo. No requieren `requireAuth` (y un JWT no las abre). `photo-punch` parsea su body (hasta 6 MiB) recién después de esas guardas (ver "Tamaño del body y errores de body"). Cualquier otra ruta bajo `/api/clock/*` o `/api/time-entries/clock/*` responde `404 ROUTE_NOT_FOUND` con o sin credencial (F0 del fichador standalone retiró `POST /clock/in`, `/clock/out`, `/clock/status-by-dni`, `/clock/in-by-dni` y `/clock/out-by-dni`, que fichaban sin foto). Ver `docs/SECURITY_STANDARDS.md` → "Public clock endpoints (fichador)".

Errores de dispositivo y de fichada:

| Status | Código | Cuándo |
|---|---|---|
| 401 | `CLOCK_DEVICE_INVALID_CREDENTIAL` | Header ausente o mal formado, id inexistente o secreto incorrecto (respuesta idéntica en los tres casos) |
| 403 | `CLOCK_DEVICE_NOT_ACTIVE` | Credencial válida de un dispositivo `PENDING` |
| 403 | `CLOCK_DEVICE_REVOKED` | Credencial válida de un dispositivo `REVOKED` |
| 404 | `CLOCK_ATTEMPT_NOT_FOUND` | `attempts/:requestId` inexistente, de otro dispositivo, histórico sin dispositivo o de otro empleado |
| 409 | `CLOCK_PUNCH_COOLDOWN` | (F7) Fichada **distinta** (otro `requestId`) del mismo empleado dentro de `CLOCK_PUNCH_COOLDOWN_SECONDS` de su última fichada, o mientras otra fichada suya se está confirmando. Trae `error.retryAfterSeconds` |
| 409 | `CLOCK_IDEMPOTENCY_KEY_REUSED` | `requestId` ya usado con otro payload o por otro dispositivo |
| 409 | `CLOCK_EXIT_CONFIRMATION_REQUIRED` | (R4.4, sólo miembros de rotación) SALIDA de una jornada con bloque que cae en el tramo de entrada de un turno posterior con el anterior ya terminado (posible olvido de salida). **No se registró nada.** Trae `error.clockGuidance` |
| 409 | `CLOCK_SHIFT_LIMIT_EXCEEDED` | (R4.4) SALIDA de una jornada con bloque que superó su límite absoluto (`maxAllowedMinutes`), con o sin confirmación. **No se registró nada** (queda un AuditLog `REJECT` del intento); el mantenimiento la deja en `FALTA_SALIDA` 0 h. Trae `error.clockGuidance` |
| 409 | `CLOCK_SHIFT_OVERLAP` | (R4.4) La salida de una jornada con bloque se superpondría con otra jornada con horas del empleado (regla `WORK_SHIFT_OVERLAP`). No se registró nada |
| 409 | `CLOCK_SHIFT_CHANGED` | La jornada cambió mientras se confirmaba: rollover en carrera, o (R4.4) un `exitConfirmation.openShiftId` que ya no es la jornada abierta |
| 429 | (rate limiter) | Cupo por IP o por dispositivo agotado |
| 503 | `CLOCK_TEMPORARY_FAILURE` | La fichada no se confirmó (por ejemplo, falló la escritura de la jornada o de su auditoría, F11): no quedó nada registrado y el intento queda `FAILED` |

**Cooldown (F7).** Ventana mínima entre dos fichadas distintas del mismo empleado, desde cualquier dispositivo: cuenta toda `AttendancePunch` no `RECHAZADA` del empleado con `timestamp` > hora del servidor − `CLOCK_PUNCH_COOLDOWN_SECONDS` (default 60; 0 lo desactiva). Nunca usa el reloj del dispositivo. No es la idempotencia: un reintento del mismo `requestId` se resuelve antes y nunca recibe cooldown. Se evalúa después de la validación facial y del estado del legajo, y **antes** de las reglas de jornada (un ingreso repetido dentro de la ventana responde cooldown, no `CLOCK_ALREADY_OPEN`) y de guardar la foto. El intento rechazado queda `FAILED` con `CLOCK_PUNCH_COOLDOWN`/409, su `deviceId`, `employeeId` y `requestId`; reintentarlo con el mismo `requestId` repite el mismo 409 **con el mismo `retryAfterSeconds` original** (F7.1: queda guardado en el intento, no se recalcula con el reloj); una fichada nueva necesita un `requestId` nuevo. `GET …/attempts/:requestId` de ese intento devuelve `status: FAILED`, `response: null` y `error: { code, message, httpStatus, retryAfterSeconds }`; un intento fallido por otro motivo no trae `retryAfterSeconds`. No genera `AuditLog` (como el resto de los rechazos de fichada).

```json
{
  "error": {
    "code": "CLOCK_PUNCH_COOLDOWN",
    "message": "Ya registraste una fichada hace instantes. Esperá unos segundos antes de volver a fichar.",
    "retryAfterSeconds": 42
  }
}
```

`retryAfterSeconds` (entero 1..ventana, calculado con la hora del servidor) es un campo público de `AppError`: a diferencia de `details`, el `errorHandler` lo devuelve también en production. El mensaje no incluye horas, segundos ni ids; la UI del kiosco (F8) arma su texto con `retryAfterSeconds`.

Atribución (F6/F7): la fichada y el intento guardan `deviceId = req.clockDevice.id` (`AttendancePunch.deviceId`, `ClockPunchAttempt.deviceId`); cualquier `deviceId` del body se descarta. IP y user-agent persistidos salen de la request, nunca del body (`device.*` es sólo contexto informativo de la cámara). `requestId` sigue siendo único global: reutilizarlo desde otro dispositivo responde `409 CLOCK_IDEMPOTENCY_KEY_REUSED` sin exponer el resultado guardado. Auditoría de la fichada (`AuditLog` `CREATE WorkShift`, una por fichada confirmada, escrita en la misma transacción que la jornada desde F11): el dispositivo es el **actor técnico** —`userId` nulo, descripción con su nombre (`Ingreso con foto registrado desde el dispositivo de fichada "<nombre>" para legajo N.`) y `after = { workShiftId, employeeId, source, actorClockDeviceId }`—; nunca hay hash, secreto ni UUID en el texto visible. Búsqueda, estado y polling de intentos no auditan. En A7 el dispositivo se administra con `establishmentId`; la UI muestra `Provincia › Zona · Establecimiento` cuando hay provincia y `Zona · Establecimiento` cuando no la hay. Es metadata física del aparato: no infiere ni restringe la ubicación laboral de las personas que puede buscar o fichar un dispositivo `ACTIVE`.

Contrato de empleado en las cuatro respuestas (plan §32, vigente): `{ id, dni, firstName, lastName, name }` — `dni` es el DNI completo tal como está guardado; el legajo no se devuelve (sigue siendo interno: auditoría, storage, Drive). `dni` sólo es `null` al leer un intento guardado con el contrato anterior. Reemplaza el contrato F0 `{ id, legajo, dniSuffix, firstName, lastName, name }` (`dniSuffix` = últimos 3 dígitos), retirado en §32.

**Rotaciones en el fichador (R4.4, `docs/decisions/SHIFT_ROTATION_AUDIT_PLAN.md` §25.6).** Sólo cambia para miembros de una rotación (o jornadas con bloque); turnos fijos y no miembros responden exactamente igual. Un miembro **sin rotación efectiva en la fecha de la fichada** (membresía vencida o futura, rotación INACTIVA) se trata como no miembro salvo que la fichada se asigne a un bloque de D−1/D+1 (R4.5.1, §25.8). Contrato aditivo:
- Request: `exitConfirmation?: { openShiftId: uuid, nextBlockKey: string }`, sólo con `punchType: "OUT"` (con `IN` → `VALIDATION_ERROR`). Entra en el hash de idempotencia sólo si viene.
- La entrada se asigna al bloque programado (`assignInstantToBlock`) y la jornada nace con `shiftTemplateId`, `shiftTemplateSource` (`ROTATION`/`HOLIDAY_CONVOCATION`), `scheduledStartAt` y `maxAllowedMinutes` congelados. Una ENTRADA asignada a un bloque **posterior** al de la jornada abierta se acepta siempre (aun `ALERT_ONLY` y < 1200 min): la anterior pasa a `FALTA_SALIDA` sin `endAt`, `endPunchId` ni horas (`TimeEntry` 0 h) y la respuesta trae `previousOpenShift` como en el rollover.
- (R4.5, §25.7) Lo mismo con una jornada abierta **sin bloque** (abierta antes de la ventana de un bloque, no programada, en franco o sin configuración) cuando la nueva ENTRADA se asigna a un bloque válido que empieza después de esa jornada y el ingreso de la jornada abierta no pertenecía a ese mismo bloque. Nunca adopta el bloque sobre la jornada anterior ni suma sus horas. Una ENTRADA que no se asigna a ningún bloque, un doble toque de la misma llegada y los turnos fijos siguen con `CLOCK_ALREADY_OPEN`. La respuesta y el contrato no cambian; el payload interno del job (`blockChange.previousBlock`) pasa a opcional.
- `error.clockGuidance` (público, también en production, como `retryAfterSeconds`; se guarda en el intento FAILED y `GET …/attempts/:requestId` lo devuelve en `error.clockGuidance`): `{ kind: "EXIT_CONFIRMATION_REQUIRED" | "SHIFT_LIMIT_EXCEEDED", openShiftId, openShiftStartAt, previousBlock: { startAt, endAt }, nextBlock: { key, startAt } | null, exitAt, exitDurationMinutes }`. El kiosco muestra horas, nunca ids.
- Confirmar: SALIDA con **otro** `requestId` y `exitConfirmation` de la guía. El servidor revalida: otra jornada abierta → `CLOCK_SHIFT_CHANGED`; otro turno siguiente → vuelve a preguntar; límite, superposición, horas manuales y períodos protegidos se aplican siempre. Reintentar el mismo `requestId` repite exactamente la misma pregunta.

Búsqueda `GET /api/clock/employees?search=` (2 a 80 caracteres): sólo empleados `ACTIVO`, máximo 12, orden apellido/nombre. Coincide por nombre, por apellido, por varias palabras repartidas entre nombre y apellido (en cualquier orden) o por DNI. El DNI se compara contra `Employee.dni` **ignorando separadores** (`regexp_replace(dni, '[^0-9]', '', 'g') LIKE '%<dígitos>%'`, SQL parametrizado; el dato guardado no se modifica) sólo si el término es numérico (dígitos con puntos, espacios o guiones) y tiene al menos 2 dígitos (`CLOCK_SEARCH_MIN_LENGTH`, el mismo mínimo que nombre y apellido): `32`, `324`, `3240`, `32401`, `32401118` y `32.401.118` encuentran tanto `32.401.118` como `32401118`. Nunca busca por legajo. `clock/status` devuelve `{ employee, openShift: { id, startAt } | null }` (sin conceptos horarios). La respuesta de salida de `photo-punch` devuelve `employee`, `workShift` (`id`, `startAt`, `endAt`, `totalMinutes`, `totalHours`) y `segments` (etiquetas para pantalla), sin las filas internas de `TimeEntry`/`TimeSegment`.

```json
{
  "requestId": "uuid",
  "employeeId": "uuid",
  "punchType": "IN",
  "photo": "data:image/jpeg;base64,...",
  "thumbnail": "data:image/jpeg;base64,...",
  "faceValidationStatus": "VALID",
  "faceDetectionScore": 0.94,
  "device": { "userAgent": "...", "platform": "...", "language": "...", "cameraLabel": "..." }
}
```

Evidencia (F12-PERF-3/4, `docs/decisions/F12_PERF_3_4.md`): la foto se sube al primary de `PUNCH_PHOTO_STORAGE_PROVIDER` antes de la transacción, en la key `attendance/<año>/<mes>/<deviceId>/<requestId>.<ext>`. Su `StorageFile`, y con primary `neon_object_storage` su `StorageArchiveJob` hacia Google Drive, se escriben en la misma transacción que la fichada; la copia en Drive va a `Fichadas/<AAAA>/<MM - Mes>/<DD>/<legajo - Nombre Apellido>/AAAA-MM-DD_HH-mm_<INGRESO|SALIDA>_<requestId corto>.<ext>` (hora argentina). Una fichada no confirmada no deja filas y su objeto se compensa. Google Drive nunca está en el camino del `201`. `thumbnail` se sigue validando, pero ya no se guarda.

Post-proceso (PERF-5D, `docs/decisions/F12_PERF_5.md`): el `201` confirma fichada, jornada, `TimeEntry` y `TimeSegment` (con evidencia, auditoría e intento `COMPLETED`). Lo derivado ya no se calcula antes de responder: alertas de turno (`ShiftAlert`) y sus avisos (`SystemNotification`), la adopción del turno del ingreso (`WorkShift.shiftTemplateId`), el aviso `FALTA_SALIDA` y la resolución de `POSIBLE_OLVIDO_SALIDA` del rollover, y los desgloses automáticos de Motor B (`HourConceptBreakdown`). Ese trabajo queda en un job `ClockPunchPostProcessJob` (`ENTRY` / `ROLLOVER_ENTRY` / `EXIT`) escrito en la misma transacción que la fichada, y aparece segundos después. Una fichada nunca se confirma sin su job: si el job no se puede escribir, la fichada se revierte entera. Un fallo del post-proceso nunca invalida la fichada: el job reintenta con backoff y, agotado, queda `FAILED` (con `lastErrorCode`/`lastErrorMessage` y log `CLOCK_POSTPROCESS_FAILED`). La respuesta del endpoint no cambia.

Etapa 6K — el fichador registra únicamente entrada/salida, nunca un tipo de jornada:

- `hourConceptId` ya no se pide ni se manda desde la UI. El campo sigue existiendo en el schema como opcional, sólo por compatibilidad con clientes viejos; ya no hay `superRefine` que lo exija en `IN`.
- El backend resuelve internamente la Hora normal canónica por `HourConcept.systemRole = NORMAL_BASE` (no por `kind = "NORMAL"`, que es la etiqueta legacy) — ver `findDefaultHourConcept` en `timeEntries.repository.ts`. La resolución es directa contra `HourConcept` (igual que la grilla aditiva), sin exigir un vínculo `EmployeeHourConcept` por legajo: Normal es la base universal, no un concepto adicional habilitado por legajo.
- Si un cliente viejo todavía manda `hourConceptId` en `IN` y ese id resuelve a un concepto que **no** es la base canónica (por ejemplo Sereno o Colectivo), el backend lo rechaza explícitamente con `409 CLOCK_HOUR_CONCEPT_NOT_ALLOWED` — no se acepta silenciosamente ni se ignora. Esta restricción es específica del fichador (`resolveShiftConcept(..., { restrictToNormalBase: true })`).
- El fichador no crea `HourConceptBreakdown` ni dispara el recálculo automático (Etapa 6I/6J); sólo abre/cierra `WorkShift` y, al cerrar, sigue generando `TimeEntry`/`TimeSegment` de Horas normales como antes.

Etapa 6L — el `TimeEntry` que se genera al cerrar cualquier jornada (fichador público, DNI, o alta/cierre manual de RRHH) siempre usa la Hora normal canónica, independientemente de qué concepto haya intersectado el clasificador legacy en cada tramo:

- **`POST /time-entries/work-shifts` (alta manual RRHH) ya no puede generar un `TimeEntry` de un concepto adicional.** El contrato de request no cambió — `hourConceptId` sigue siendo opcional y RRHH puede seguir enviando cualquier concepto habilitado (Sereno, Colectivo, etc.) — pero ese valor ya sólo alimenta la partición interna de `TimeSegment` (evidencia técnica del clasificador `HourConceptRule`/`priority`); el `TimeEntry` real que representa el trabajo (`totalMinutes`/`hours`, lo que cuenta como Horas normales) siempre se resuelve por separado contra `HourConcept.systemRole = NORMAL_BASE`, ignorando el `hourConceptId` recibido para ese fin. Antes de esta etapa, esta ruta sí generaba `TimeEntry` con el concepto pedido.
- `POST /time-entries/work-shifts/:id/close-manual` no cambió: ya resolvía Normal sin id desde antes.
- `TimeSegment` no cambió: sigue guardando el `hourConceptId`/`hourConceptRuleId`/`conceptStatus` que produce el clasificador legacy por `HourConceptRule`/`priority`, tal cual como evidencia técnica. `priority` sigue sin gobernar ningún dato del modelo nuevo — ver `docs/decisions/CONCEPTOS_HORARIOS_ADITIVOS.md` (Etapa 6L) para el detalle completo y la deuda pendiente.

## Carga horaria — CRUD y flujo de aprobación

> Estado de transición: el CRUD actual exige `hourConceptId` por registro y valida conceptos habilitados. El rediseño deberá garantizar Horas normales para todos los empleados sin asignación y tratar los demás `hourConceptId` como desgloses habilitados desde el legajo. Hasta entonces, esta sección es contrato técnico vigente, no fuente de verdad del cálculo funcional.

### Listar

```txt
GET /api/time-entries
```

Query:

```txt
employeeId
hourConceptId
status
period
from
to
take
page
```

### Crear carga

```txt
POST /api/time-entries
```

Body:

```json
{
  "employeeId": "uuid",
  "hourConceptId": "uuid",
  "date": "2026-06-23",
  "hours": 8,
  "observation": "Observacion"
}
```

Desde 2026-12-14 la duración puede enviarse como `minutes` (entero 0–1440) en lugar de `hours`; se exige exactamente uno de los dos (en `PATCH` ambos son opcionales pero no pueden venir juntos). La UI envía `minutes` para que una carga HH:MM (08:17 = 497) no pase por decimales. `actualMinutes` se escribe igual a `totalMinutes` al crear y al editar.

Reglas:

- Una sola fila por persona, fecha y concepto. Si ya existe, `409 TIME_ENTRY_DUPLICATED`; si la existente la fijó el fichador, `409 TIME_ENTRY_CLOCK_HOURS_EXIST` (se corrige esa carga, no se carga otra). La verificación se repite dentro de la transacción con el lock persona+día que también toma la salida del fichador (`docs/decisions/MANUAL_HOURS_VS_CLOCK_PUNCH.md`).
- Crea en `BORRADOR` — **excepto si quien carga es RRHH** (Etapa 6L.3): en ese caso queda `APROBADO` directo, con `approvedByUserId`/`approvedAt` propios, sin pasar por `BORRADOR`/`EN_REVISION`. Nivel 2/3 mantienen `BORRADOR`. La decisión es por rol del usuario autenticado (`req.user.role`), nunca por un campo del body — el cliente no puede pedir el estado.
- Valida que la hora especial esté habilitada para el legajo.
- Evita duplicado por empleado + fecha + concepto.
- Permite `0` horas para registros generados o asociados a novedades bloqueantes.
- Rechaza horas negativas y más de 24 horas por registro.
- **Etapa 15E** (`docs/decisions/TIME_CLOSURE_CONSISTENCY_15E.md`): si `MonthlyTimeClosure` del empleado/período (derivado de `date`) está `ENVIADO`/`APROBADO`/`CORRECCION_PENDIENTE`, responde `409 MONTHLY_CLOSURE_LOCKED` — **sin excepción de rol, ni siquiera RRHH**. No existe una vía de "corrección" para crear una fila nueva en un período cerrado; para eso hay que reabrir el cierre primero (`POST /workforce/closures/:id/return`, ver más abajo).
- **Etapa 15G.1** (`docs/decisions/NOVELTIES_AS_ADMINISTRATIVE_JUSTIFICATION_15G1.md`): si el día está cubierto por una `Novelty` con `status = APROBADO` cuyo `noveltyType` tenga `timeEntryBehavior = BLOQUEA_NUEVA_CARGA`, responde `409 TIME_ENTRY_DAY_BLOCKED_BY_NOVELTY`. Antes de esta etapa bastaba con que la novedad no estuviera `RECHAZADO` (una `PENDIENTE` ya bloqueaba); ahora sólo `APROBADO` bloquea. Esto es sólo bloqueo preventivo de carga **nueva** — nunca modifica un `TimeEntry` existente.

### Editar

```txt
PATCH /api/time-entries/:id
```

Desde 2026-11-03, editar `hours` fija `source = ADMIN` en la fila: las horas pasan a ser "reconocidas por una persona" aunque la fila haya nacido de una fichada (`workShiftId`/`timeSegmentId` no cambian). Es la señal que usan los francos para computar horas reconocidas (`docs/decisions/EMPLOYEE_DAY_OFF.md` §7.1).

Toda carga de N1/N2/N3 queda efectiva (`APROBADO`) al crearla o editarla, con `approvedByUserId` = autor. Con el período `CERRADO` responde `409 PERIOD_CLOSED` (crear: `409 MONTHLY_CLOSURE_LOCKED`) para todos los roles hasta reabrirlo; ya no existe la corrección directa de RRHH con `correctionReason`.

### Envío y aprobación (retirados)

`POST /api/time-entries/:id/submit|approve|reject|return` y la bandeja `GET /api/pending` (módulo `pending`) fueron retirados con la simplificación operativa. Las revisiones reales que siguen vigentes (fichadas observadas, jornadas, conflicto carga manual vs. fichada, cobertura de novedades) se resuelven desde Carga de horas y Asistencia, por N1/N2/N3 dentro de su alcance.

## Documentos

### Listar documentos

```txt
GET /api/documents
```

Query:

```txt
employeeId
categoryId
status
search
take
page
```

Reglas:

- Requiere autenticacion. Rol: `NIVEL_1_RRHH`/`NIVEL_2_SUPERVISION`/`NIVEL_3_CARGA_HORARIA` (Etapa 15D.4).
- Devuelve datos minimos de categoria y empleado para renderizar la tabla.
- Las pantallas de listado no deben pedir `/api/employees` solo para mostrar legajo/persona.
- El listado debe mantenerse paginado; las subidas de documentos pueden cargar legajos bajo demanda al abrir el modal.
- Filtra por `employeeAccessWhere` (alcance) y por `category.viewRoles` (Etapa 15D.4) — RRHH ve todo; Supervisión/Nivel 3 sólo ven documentos de categorías cuyo `viewRoles` incluya su rol, dentro de su alcance. El filtro va en la query (no en memoria), así `meta.total`/`hasMore` quedan correctos.

## Carga horaria — listados y resúmenes

### Listar cargas

```txt
GET /api/time-entries
```

Query:

```txt
period=YYYY-MM
employeeId
hourConceptId
status
search
costCenterId
from
to
take
page
```

Reglas:

- Devuelve `meta` de paginacion.
- `search` filtra por datos del empleado: legajo, legajo Finnegans, CUIL, DNI, nombre o apellido.
- `costCenterId` filtra por centro de costo del empleado.
- La bandeja de revision de Horas debe usar `status=EN_REVISION` y paginacion, no descargar todas las cargas del periodo.

### Resumen del periodo

```txt
GET /api/time-entries/summary
```

Query:

```txt
period=YYYY-MM
```

Response:

```json
{
  "data": {
    "activeEmployees": 110,
    "employeesWithEntries": 82,
    "pendingEmployees": 28,
    "countableHours": 1540,
    "coveredHours": 96,
    "computableHours": 1636,
    "coverage": 75
  }
}
```

Reglas:

- Respeta el alcance del rol autenticado.
- Debe usarse para KPI cards del modulo Horas.
- `pendingEmployees` = personas activas sin horas computables en el período ("Sin horas cargadas"). `reviewEmployees` fue retirado junto con el circuito de aprobación.
- Evita traer todas las cargas del periodo solo para calcular contadores.
- `countableHours` ("Total trabajado" en la UI) = Horas base (`TimeEntry` `NORMAL_BASE` APROBADO/EN_REVISION) + horas de conceptos `ADDITIVE_TO_WORKED_TOTAL` (`HourConceptBreakdown` sin RECHAZADO). Nunca suma conceptos `WITHIN_BASE` (ver `docs/decisions/WORKED_TIME_ACCOUNTING_MODEL.md`).
- Desde la etapa 4 (`docs/decisions/NOVELTY_COVERAGE_ENGINE.md` §12), aditivo: `coveredHours` = cobertura de novedades que cuenta (APROBADA, suma, sin revisión) y `computableHours` = `countableHours` + `coveredHours`. `countableHours` no cambia: sigue siendo trabajo real.

### Personas del periodo para tabla

```txt
GET /api/time-entries/period-employees
```

Query:

```txt
period=YYYY-MM
search
costCenterId
take
page
```

Response:

```json
{
  "data": [
    {
      "employee": {
        "id": "uuid",
        "legajo": "000001",
        "firstName": "Nombre",
        "lastName": "Apellido"
      },
      "summary": {
        "total": 160,
        "status": "APROBADO"
      }
    }
  ],
  "meta": {
    "total": 120,
    "page": 1,
    "pageSize": 25,
    "hasMore": true
  }
}
```

Reglas:

- Respeta el alcance del rol autenticado.
- Devuelve empleados activos paginados.
- Calcula total y estado solo para los empleados visibles.
- Debe usarse para la tabla principal de Horas en lugar de descargar todos los legajos y todas las cargas del periodo.
- Desde 2026-10-02 `summary = { incidents, status, accounting, dailyBreakdown }` (el JSON de ejemplo de arriba es anterior). `accounting` es el `PeriodAccounting` del legajo (ver time-grid) con `days`; Horas base = `TimeEntry` `NORMAL_BASE` APROBADO/EN_REVISION y conceptos = `HourConceptBreakdown` sin RECHAZADO. `dailyBreakdown[]` = `{ day, novelty, specialHourRuleNames, specialHourConflict }` sólo para días con horas o novedad. Ya no existen `total`, `normal`, `special`, `specialHourAdditionalHours` ni `specialHourLiquidableTotal`. La vista "Por persona" (`GET /time-entries?view=byEmployee`) devuelve `summary = { status, accounting (sin days), specialHourRuleNames, specialHourConflict }`. Desde 2026-11-03 `dailyBreakdown[]` también lleva `dayOff: { source, notes, activityShifts, activityMinutes } | null` (`source` desde 2026-12-14: `MANUAL` | `ROTATION`, ver Francos) e incluye los días con franco aunque no tengan horas; la contabilidad de la grilla, "Por persona", el export, el resumen y el dashboard excluyen las horas automáticas de jornadas en franco (`docs/decisions/EMPLOYEE_DAY_OFF.md` §7). Desde 2026-11-04 `dailyBreakdown[].novelty = { label, uiColor, noveltyTypeId } | null`: `label` une los nombres de todas las novedades que cubren el día; `uiColor` y `noveltyTypeId` sólo vienen si los comparten todas (si no, `null`, y la grilla usa un estilo neutro propio; nunca se elige una por orden de consulta). `uiColor` es el valor guardado y puede ser un color histórico inválido: el cliente lo resuelve igual que el catálogo (fallback determinístico por id del tipo). Con franco y novedad el mismo día vienen ambos.
- Desde la etapa 4 (`docs/decisions/NOVELTY_COVERAGE_ENGINE.md` §12), aditivo:
  - `accounting` incluye la cobertura de novedades (ver time-grid).
  - Cada `dailyBreakdown[]` agrega `totalWorkedMinutes`, `noveltyCoveredMinutes`, `computableMinutes` y `novelties[]` (misma forma que `noveltiesByDay` del time-grid), e incluye los días que sólo tienen cobertura.
  - `novelty` se conserva por compatibilidad. `toDate` nulo es un único día: la marca ya no se extiende a los días siguientes.

## Exportaciones

### Finnegans novedades — preview

```txt
GET /api/finnegans-export/novelties
```

Query:

```txt
period=YYYY-MM   (obligatorio)
employeeId       (opcional)
preview=true     (aceptado por compatibilidad textual; este GET siempre se
                   trata como preview desde la Etapa 15L.4 — la exportación
                   definitiva se movió a POST, ver abajo)
```

**Etapa 15L.3A** (`docs/decisions/FINNEGANS_EXPORT_NORMALIZED_15L3A.md`):
`from`/`to`/`includePending` se retiraron (sin caller real, incompatibles con
el gate de cierre mensual). Este GET nunca exige cierre mensual aprobado,
nunca audita y nunca crea historial.

Respuesta JSON (`{ data: { period, rows, readiness, hash, lastExport, exportBatches, retired } }`):

```txt
readiness.ready        boolean
readiness.totalRows    number
readiness.readyRows    number
readiness.blockedRows  number
readiness.reasons      string[]  (motivos humanos, sin ids técnicos)
hash                    string   (SHA-256 del dataset actual, Etapa 15L.4 §7)
lastExport              FinnegansExportBatchSummary & { sameAsCurrent: boolean } | null  (FN6: heredado; compara con el último lote completo, sin sentido con selecciones parciales: usar exportState)
exportBatches           { id, version, createdAt, createdByName }[]  (FN6: sólo los lotes que referencian las filas y `retired`)
retired                 FinnegansRetiredExport[]  (FN6: incluidas en archivos del período que hoy ya no se exportarían)
```

Cada fila trae, además de las columnas de abajo, un campo `estado`
(`LISTO`/`FALTA_CANTIDAD`/`FALTA_CONFIGURACION`/`REVISION_PENDIENTE`) — sólo
para la UI de preview, nunca se exporta en el CSV/XLSX. FN6
(`docs/plans/FINNEGANS_NOVELTIES_INTEGRATION_PLAN.md` §24) suma, también sólo para la UI:

```txt
exportable        boolean   (fila lista; el cierre mensual ya no bloquea, D15)
reasonCodes       string[]  (motivos de bloqueo de la fila; [] si es exportable)
rangeInProgress   boolean   (el rango de la fila termina hoy o después; exportable, con aviso, D17)
exportState       { status: "NEW" | "EXPORTED" | "MODIFIED", fileCount: number, lastBatchId: string | null }
fixes             ("NOVELTY" | "NOVELTY_TYPE" | "COVERAGE")[]  (FN6-5: dónde se resuelve el bloqueo; [] si es exportable)
noveltyTypeId     string    (FN6-5: referencia técnica para abrir la configuración del tipo; nunca se muestra ni entra en hashes ni archivos)
```

`fixes` depende del tipo (§24.10): código o unidad faltantes → `NOVELTY_TYPE`; cantidad faltante → `NOVELTY` si el tipo la carga (horas en tipos con horas, días calculados con las fechas en el resto) y `NOVELTY_TYPE` si no; fecha hasta faltante → `NOVELTY` en un tipo con rango (en uno sin rango la vigencia es `fromDate`); días en revisión o sin cobertura calculada → `COVERAGE`, que se resuelve en Gestión horaria de la persona en el período (§24.11; el frontend usa el `employeeId` que cada fila ya trae). Con la configuración congelada de un cierre `CERRADO` (§24.12) nunca hay `NOVELTY_TYPE` (cambiar el tipo no cambia ese período), y si el cierre no guardó si el tipo admitía rango, la fecha hasta faltante no tiene corrección.

`exportState` se calcula por novedad **y período** con los lotes del período (los de otros meses no
cuentan): `fileCount` = archivos generados que la incluyeron; `MODIFIED` = sus columnas difieren de la
última inclusión (sin `FECHAAPLICACION`; contra un lote `LEGACY_V1`, sólo las columnas en común).
"Exportada" significa incluida en un archivo generado, **no** importada en Finnegans. `retired[]`
(`reason`: `REJECTED` | `DELETED` | `NOT_APPROVED` | `NO_LONGER_EXPORTED`, con legajo, nombre, detalle,
código, Valor 1, vigencia, `fileCount` y `lastBatchId`) conserva a la vista el historial de novedades
rechazadas o eliminadas después de exportarlas; es informativo y nunca se exporta. Más de 10.000
novedades candidatas → `422 FINNEGANS_EXPORT_TOO_MANY_CANDIDATES` (`details.limit`): el conjunto nunca
se recorta en silencio (también en la exportación definitiva).

**Etapa 9 de cobertura** (`docs/decisions/NOVELTY_COVERAGE_ENGINE.md` §16):

- Novedad de un tipo **con cobertura** (`coverageMode` distinto de `NONE`): una fila por novedad y **mes**. Entra en cada mes que alcanza su rango (no sólo en el de `fromDate`); `Fecha Aplicación` (y la vigencia, si el tipo la exige) es la porción del mes. Valor 1:
  - `HOURS`: suma de la base efectiva (resoluciones manuales incluidas) de sus días del mes que cuentan o son informativos, **sin multiplicador**. Nunca `quantityHours`. Sin horas en el mes → sin fila.
  - `DAYS`: días corridos de la porción del mes.
  - `UNIT`: `1`, sólo en el mes de `fromDate`.
  - Un día en revisión deja la fila en `REVISION_PENDIENTE` (sin valor); sin cobertura calculada, `FALTA_CANTIDAD`.
- Novedad de un tipo **sin cobertura**: sin cambios (15L.3A/15L.3B.1/15L.5).
- **Configuración del período (§16.2; FN6, D16):** preview y exportación definitiva usan, por novedad, la configuración de Finnegans congelada en el snapshot del cierre `CERRADO` del legajo (un cierre `ABIERTO`, aunque conserve su snapshot, usa la vigente; de los cierres sólo se lee `snapshot.finnegans`) (código, unidad, vigencia, nombre, si exporta, si está activo, si tiene cobertura). Si el cierre no existe, es anterior a esa congelación o no incluye el tipo, usan el tipo vigente. Un cambio posterior del tipo no altera el período ni aparece como "cambio desde la última exportación".

### Finnegans novedades — exportación definitiva (Etapa 15L.4)

```txt
POST /api/finnegans-export/novelties/export
```

Reemplaza al GET sin `preview` y a `GET .../novelties.csv` de 15L.3A
(ambos retirados — sin ningún caller real). FN6-3 (plan §24.7, D18): exporta una
**selección** de novedades, revisada antes con `POST .../novelties/export/review`
(abajo). Body:

```txt
{
  period: "YYYY-MM",                (obligatorio)
  format: "XLSX" | "CSV" | "XLS",   (obligatorio)
  noveltyIds: string[],             (obligatorio: UUID, de 1 a 10.000, sin repetidos)
  confirmationFingerprint: string,  (obligatorio en todos los formatos: la huella
                                      devuelta por la revisión de esta selección)
  acknowledgePreviouslyExported?: boolean,  (true obligatorio si la selección incluye
                                      novedades ya incluidas en archivos del período)
  reexportReason?: string,          (5–500 caracteres; obligatorio en ese mismo caso;
                                      si viene sin ser necesario, se guarda igual)
  idempotencyKey: string,           (obligatorio, UUID — un reintento con la misma
                                      key nunca crea una versión nueva)
  employeeId?: string,              (FN6, D20: ya no se admite → 400
                                      FINNEGANS_EXPORT_SCOPE_WITH_SELECTION)
}
```

Revalida todo desde cero y sin efectos si algo falla, en este orden:

1. Alguna novedad seleccionada ya no se exporta en el período (no aprobada, de otro período, de un tipo que no exporta o inexistente) → `409 FINNEGANS_EXPORT_SELECTION_NOT_EXPORTABLE` (`details.noveltyIds`).
2. Días de cobertura en revisión en la selección → `409 FINNEGANS_EXPORT_COVERAGE_REVIEW_PENDING` ("No se puede generar la exportación porque hay N días de novedades pendientes de revisión.").
3. Filas de la selección incompletas → `409 FINNEGANS_EXPORT_NOT_READY` (`details.noveltyIds`). Las filas no seleccionadas no bloquean (D15).
4. Límites XLS (FN4, abajo).
5. Huella distinta de la actual → `409 FINNEGANS_EXPORT_CONTENT_CHANGED`.
6. Si la selección incluye novedades ya incluidas en archivos del período: sin `acknowledgePreviouslyExported: true` → `409 FINNEGANS_EXPORT_REEXPORT_CONFIRMATION_REQUIRED` (`details.composition`); sin motivo → `400 FINNEGANS_EXPORT_REASON_REQUIRED`.

Una selección sólo de novedades nuevas no exige confirmación ni motivo, aunque el
período ya tenga lotes. FN6, D15: el cierre mensual no se exige y
`FINNEGANS_MONTHLY_CLOSURE_NOT_APPROVED` ya no se emite. Si autoriza, crea un
`FinnegansExportBatch` (con `selectionHash`, D20, y `scopeEmployeeId: null`) +
snapshot de filas (`FinnegansExportBatchItem`) y audita (`AuditLog`,
`action: EXPORT`, `entity: FinnegansExport`, `entityId: batch.id`; la descripción
resume la composición y `after` suma `selectionHash` y `composition`).

Respuesta JSON (`{ data: { period, rows, readiness, batch } }`):

```txt
batch.id              string  (referencia de navegación, no se muestra como texto)
batch.version          number
batch.format            "XLSX" | "CSV"
batch.createdAt          string (ISO)
batch.createdByName      string | null
batch.rowCount           number
batch.reason             string | null
batch.isReexport         boolean  (version > 1: el período ya tenía archivos; no implica
                                   que la selección repita novedades, ver composition)
batch.sameAsPrevious     boolean  (hash igual al batch anterior)
batch.diff               { added, removed, modified } | null  (null en v1; contra el lote
                                   anterior completo, poco útil con selecciones parciales)
batch.composition        { new, reexportedUnchanged, reexportedModified }  (FN6, D19)
```

`composition` clasifica cada fila del archivo contra su última inclusión en un
lote **anterior** del mismo período (misma comparación que `exportState`): nueva,
reexportada sin cambios o reexportada con cambios. Las filas sin novedad
(eliminada) se emparejan por legajo interno, código, detalle, vigencia y valor.

### Finnegans novedades — revisión de la selección (FN6-3)

```txt
POST /api/finnegans-export/novelties/export/review
```

Solo lectura: no crea lote ni audita. Mismo rol que el resto del módulo (RRHH).
Body: `{ period, format, applicationDate?, noveltyIds }`, con las mismas reglas que el
POST (`applicationDate` sólo con `XLS`; fuera de rango, `400
FINNEGANS_EXPORT_APPLICATION_DATE_OUT_OF_RANGE` antes de consultar). Aplica las
validaciones 1 a 4 del POST. Más de 10.000 ids → `400` de validación (el body admite
hasta 1 MiB). Respuesta `{ data }`:

```txt
period, format, layout, applicationDate   ("YYYY-MM-DD" | null)
selectionHash                 string   (SHA-256 de los ids únicos ordenados, D20)
confirmationFingerprint       string   (se envía tal cual en el POST)
selectedCount                 number   (filas de la selección)
composition                   { new, reexportedUnchanged, reexportedModified }
rangeInProgressCount          number   (filas con rango que termina hoy o después, D17)
requiresReexportConfirmation  boolean  (el POST exigirá acknowledgePreviouslyExported y motivo)
rows[]                        las filas exactas que se guardarán: columnas del POST (Legajo, Novedad,
                              Centro de costo, Valor 1, Fecha Aplicación, Fecha desde, Fecha hasta)
                              + sourceId, employeeId, employeeName, detail, estado ("LISTO")
                              + exportState { status, fileCount, lastBatchId } + rangeInProgress
import?                       sólo XLS: { applicationDate, rows (nueve columnas + aviso D11), warnings }
```

**Lo revisado es lo exportado.** `rows` e `import.rows` se arman con los mismos
snapshots que cubre la huella y con las mismas funciones que la respuesta del POST,
el reintento y el historial. La huella (`FINNEGANS_CONFIRMATION_V2`) cubre cada campo
que se guarda por fila (identidad de la novedad, legajo interno, las nueve columnas,
nombre y detalle), además del rango real, el `aviso`, la cantidad de archivos que ya
la incluyeron y el último lote. Del lote cubre el `selectionHash`, el resumen de
advertencias, el layout y la fecha de aplicación. Por eso, si el POST acepta la
huella, guarda y responde exactamente esas filas (sin `exportState` ni
`rangeInProgress`). Cualquier cambio posterior a la revisión, aunque sea en un dato
visible que no se exporta (nombre), o que otra exportación incluya alguna de esas
novedades, cambia la huella y el POST responde `409 FINNEGANS_EXPORT_CONTENT_CHANGED`.

**Consumo en el frontend (FN6-4, `FinnegansExportPage` + `FinnegansReviewModal`):**

1. La vista previa sólo sirve para elegir: no es lo que se confirma.
2. Al pedir la exportación, se llama a `/review` con la selección, el formato y la fecha de aplicación.
3. El modal de confirmación muestra `review.rows` (en XLS, `review.import.rows` con su `aviso`), la `composition` y `rangeInProgressCount`, nunca las filas de la vista previa. Marca las filas que difieren de la vista previa (por `sourceId`), comparando todo lo visible: las nueve columnas, persona, detalle, aviso, rango en curso y estado de exportación. Si hubo diferencias, al cancelar actualiza la vista previa.
4. Si `requiresReexportConfirmation`, pide la confirmación explícita y el motivo.
5. Al confirmar, envía el POST con la misma selección, formato y fecha, la `confirmationFingerprint` de esa revisión y una `idempotencyKey` creada para esa confirmación. Los reintentos de red reutilizan esa key; una revisión nueva usa una key nueva.
6. Errores:
   - Sin respuesta o `5xx`: el resultado es incierto; el reintento reenvía el mismo pedido con la misma key (si el lote se había creado, se recibe ese mismo lote).
   - `409 CONTENT_CHANGED` o `409 IDEMPOTENCY_KEY_CONFLICT`: descarta la revisión y pide una nueva (con key nueva) antes de volver a confirmar. Nunca reenvía una huella vieja.
   - `409 SELECTION_NOT_EXPORTABLE`, `409 NOT_READY` o `409 COVERAGE_REVIEW_PENDING`: descarta la revisión, actualiza la vista previa y quita de la selección lo que ya no es exportable. Para la cobertura muestra el mensaje del servidor (personas y días). No usa `details.noveltyIds`, que en producción no se envía.
   - `409 REEXPORT_CONFIRMATION_REQUIRED` o `400 REASON_REQUIRED`: pide la confirmación o el motivo; si la revisión no los pedía, pide una revisión nueva.
   - `403`: sin permiso. Los mensajes a RRHH nunca muestran el código técnico.
7. El archivo descargado se arma con `rows` (o `import.rows`) de la respuesta del POST, que son las filas guardadas.

### Finnegans novedades — formato de importación (FN3)

`docs/plans/FINNEGANS_NOVELTIES_INTEGRATION_PLAN.md` §13. Sólo con
`format: "XLS"` (preview: `GET .../novelties?period=…&format=XLS`); sin
`format` o con `XLSX`/`CSV` todo sigue como arriba (layout `LEGACY_V1`).

Campos adicionales, sólo válidos con `XLS` (si no, `400` de validación):

```txt
applicationDate?: "YYYY-MM-DD"  (preview y POST; default: último día del período;
                                 admitida del día 1 del período al último del mes
                                 siguiente; si no, 400 FINNEGANS_EXPORT_APPLICATION_DATE_OUT_OF_RANGE,
                                 antes de cualquier consulta o efecto)
```

FN6-3: `confirmationFingerprint` ya no es exclusivo de `XLS`: es obligatorio en
todos los formatos y sale de la revisión de la selección (arriba).

Con `XLS`, `hash` de la preview es el del contenido de nueve columnas (incluye
la fecha de aplicación y la descripción) y `lastExport.sameAsCurrent` exige el
mismo layout. La preview, el POST y `GET /history/:batchId` (para lotes
`FINNEGANS_IMPORT_V1`) devuelven además:

```txt
import.applicationDate   "YYYY-MM-DD"
import.rows[]            LEGAJO, NOVEDAD, CENTROCOSTO, VALOR1, DATOADICIONAL,
                         FECHAAPLICACION (dd/mm/aaaa), FECHADESDE, FECHAHASTA,
                         DESCRIPCION (en ese orden; LEGAJO siempre texto, con
                         ceros iniciales; CENTROCOSTO y DATOADICIONAL vacíos)
                         + employeeName, detail, estado, aviso
                         (null | RANGO_SUPERPUESTO | MISMAS_FECHAS | FILA_IDENTICA)
import.warnings          { total, overlappingRanges, sameDates, identicalRows }
```

`hash` es el del contenido exportable (el que se guarda en el lote; los hashes
históricos no cambian). FN6-3: `import.confirmationFingerprint` se retiró de la
preview y del POST; la huella de lo que RRHH confirma la da sólo la revisión de la
selección.

`aviso` (D11) compara filas del mismo LEGAJO y NOVEDAD y marca sólo la
categoría más fuerte; nunca se elimina ni se fusiona una fila. En un lote
guardado `aviso` es `null` (no se recalcula). Como la huella es obligatoria y
cubre las advertencias, confirmar la revisión equivale a confirmarlas: FN6-3
retira `409 FINNEGANS_EXPORT_WARNINGS_CONFIRMATION_REQUIRED`. El lote
guarda `layout: "FINNEGANS_IMPORT_V1"`, `applicationDate` y por fila
`additionalData`/`description`; el `AuditLog` agrega `layout`, `applicationDate`
y `confirmedWarnings`. `batch` (POST e historial) suma `layout`
(`LEGACY_V1` | `FINNEGANS_IMPORT_V1`) y `applicationDate` (`"YYYY-MM-DD"` | `null`);
`batch.format` admite `"XLS"`.

Concurrencia (plan §14 y §24.7, cualquier formato): la creación del lote revalida en
una única transacción y en este orden:

1. El rol del usuario (`403 FORBIDDEN`).
2. Un lock por período de exportación (serializa a los exportadores del período).
3. Los cierres de la selección, bajo su lock compartido (la fuente de configuración, D16, no cambia a mitad de la exportación).
4. `Novelty` y `NoveltyType` de la selección `FOR SHARE`: hasta el commit, ninguna edición, aprobación, rechazo, eliminación ni cambio de tipo las altera.
5. La selección releída: si falta una novedad, alguna fila dejó de estar lista o la huella difiere → `409 FINNEGANS_EXPORT_CONTENT_CHANGED`.
6. Los límites XLS y la regla de reexportación (`REEXPORT_CONFIRMATION_REQUIRED` / `REASON_REQUIRED`), con la composición releída.

Lote, filas (las releídas) y `AuditLog` se escriben juntos. Dos exportaciones simultáneas
de la misma novedad: una gana y la otra responde `409 FINNEGANS_EXPORT_CONTENT_CHANGED`
(su huella ya no incluye el archivo nuevo); selecciones disjuntas no se bloquean más
allá del lock del período. Cambios que no pasan por esos locks (datos del legajo,
cobertura diaria) se ven como `MODIFIED` en la próxima exportación.

Idempotencia (D20): la identidad del pedido es período, formato, fecha de aplicación,
motivo, `selectionHash` y alcance nulo. El atajo se resuelve antes de validar la
selección. Un pedido que falla con `409 FINNEGANS_EXPORT_CONTENT_CHANGED` mientras
otro con la misma key ganó recibe el lote ganador: pedidos simultáneos con la misma
key reciben el mismo lote y dejan un solo registro de auditoría. Es el único rechazo
que se recupera, porque es el único que puede causar el lote ganador (incluye las
mismas novedades y cambia el estado de exportación que cubre la huella). Cualquier
otro rechazo (permiso, selección, confirmación, motivo, límites) es del propio pedido
y se propaga. FN6-3: antes de devolver un lote ya guardado (atajo, lote ganador o
carrera por la key), se vuelve a leer el rol y el estado del usuario. Si ya no es
RRHH activo, responde `403 FORBIDDEN`, nunca el lote. Una key reutilizada con otros datos, con otra selección o la de
un lote anterior a FN6 (`selectionHash` nulo, o alcance por legajo D14) responde
`409 FINNEGANS_EXPORT_IDEMPOTENCY_KEY_CONFLICT`. Plan §16: `rows` e `import.rows` de la creación salen de las filas
persistidas, igual que en el reintento y el historial (en XLS, la fecha de aplicación
elegida en ambos).

Plan §17: `period` (preview, POST e historial, cualquier formato) debe ser
`YYYY-MM` con mes `01`–`12`; `2026-00` o `2026-13` responden `400` de validación
antes de consultar datos o calcular fechas. Plan §18 (D14): el lote guarda el
alcance del POST (`scopeEmployeeId`: el `employeeId` filtrado, o `null` = todo el
período; los lotes anteriores quedan en `null`). Una `idempotencyKey` reutilizada con
otro legajo, o pasando de un legajo a todo el período o al revés, responde `409
FINNEGANS_EXPORT_IDEMPOTENCY_KEY_CONFLICT`, también entre pedidos simultáneos (uno crea
el lote; los demás reciben 409). El alcance no se expone todavía en `batch`. FN6-3
(D20): el POST ya no acepta `employeeId` (`400 FINNEGANS_EXPORT_SCOPE_WITH_SELECTION`);
los lotes D14 existentes conservan su alcance y su descarga. La preview sigue
admitiendo el filtro por legajo.

FN4 §20: con `XLS`, más de 65.535 filas (límite de una hoja BIFF8) responde `422
FINNEGANS_EXPORT_XLS_ROW_LIMIT_EXCEEDED` (`details: { rowCount, maxRows }`) antes de crear
el lote o auditar; nunca se trunca. XLSX/CSV sin cambios.

FN4 §21: con `XLS`, una celda de más de 4.110 caracteres (UTF-16), que es el límite del escritor
BIFF8 con SST, responde `422 FINNEGANS_EXPORT_XLS_CELL_TOO_LONG` (`details: { row, column,
length, maxLength }`, sin el contenido) antes de crear el lote o auditar; nunca se trunca.

### Finnegans novedades — historial (Etapa 15L.4)

```txt
GET /api/finnegans-export/history?period=YYYY-MM
GET /api/finnegans-export/history/:batchId
```

El primero devuelve `{ data: { period, batches } }` — batches del período,
más nueva primero, cada uno con la misma forma que `batch` de arriba más
`diff` contra su versión anterior inmediata. El segundo devuelve
`{ data: { batch, rows, diff } }` — metadata + snapshot completo de filas
(mismo formato que las columnas de exportación) + diff contra el anterior.
FN6-3 (D19): cada lote del listado suma `composition`, y el detalle la devuelve
junto a `diff` (`{ data: { batch, rows, import, diff, composition } }`). Se calcula
con los lotes anteriores del mismo período: el listado, en memoria con los lotes que
ya lee; el detalle, con una consulta agregada. Los lotes y sus filas no cambian:
la descarga del archivo original es la misma. Ambos exigen el mismo rol que el resto del módulo (RRHH) — sin ids
técnicos expuestos en ningún texto de presentación.

Columnas (CSV/XLSX, sin cambios de nombre ni de orden desde 15L.3A):

```txt
Legajo
Novedad
Centro de costo
Valor 1
Fecha Aplicación
Fecha desde
Fecha hasta
```

### Horas por persona

```txt
GET /api/time-entries/export
GET /api/time-entries/export.csv
```

Query:

```txt
period=YYYY-MM
employeeId
includeInReview=false
```

**Etapa 15E.2** (`docs/decisions/TIME_EXPORT_CLOSURE_GATE_15E2.md`): con `includeInReview=false` (el default — export **definitivo**, para liquidación), el endpoint exige que `MonthlyTimeClosure` esté `APROBADO` para **cada** empleado que aparecería en el resultado. Si algún empleado no tiene cierre para ese período, o lo tiene en `ABIERTO`/`ENVIADO`/`DEVUELTO`/`CORRECCION_PENDIENTE`, responde `409 MONTHLY_CLOSURE_NOT_APPROVED` — nunca genera un archivo parcial. Con `includeInReview=true` (vista previa — incluye filas `EN_REVISION` además de `APROBADO`), el gate no aplica; la respuesta JSON incluye `definitive: false` para marcar explícitamente que no es apta para liquidación (`definitive: true` en el export normal). Este campo es aditivo — no cambia las columnas del `.csv`, que sólo lee `rows`.

Antes de 15E.2, este endpoint filtraba sólo por `TimeEntry.status` y nunca consultaba `MonthlyTimeClosure` — quedó documentado como deuda en `docs/decisions/TIME_CLOSURE_CONSISTENCY_15E.md` §8 y cerrado acá.

Respuesta JSON (desde 2026-10-02, `docs/decisions/WORKED_TIME_ACCOUNTING_MODEL.md`): `{ total, columns[{ key, kind: "text" | "hours" }], rows[Record<string,string>], definitive }`. El `.csv` usa exactamente `columns` en el mismo orden.

Columnas:

```txt
CUIL | Apellido | Nombre | Legajo | Empresa | Centro de costo
Horas base
Horas normales
<Concepto> (horas reales)            -- una por concepto con horas en el período (dentro de la jornada primero)
Total trabajado                      -- Horas base + conceptos ADDITIVE_TO_WORKED_TOTAL (sólo trabajo real)
Cubierto por novedades               -- etapa 4: sólo si alguien tiene cobertura que cuenta
Total computable                     -- etapa 4: Total trabajado + Cubierto por novedades
Horas normales (para liquidación)
<Concepto> (para liquidación)        -- una por concepto
Novedades (para liquidación)         -- etapa 4: cobertura × multiplicador
Equivalencia para liquidación        -- suma de los componentes anteriores (incluye novedades)
Reglas de horas especiales aplicadas
Conflicto de reglas
Estado
```

- Todos los valores salen de la contabilidad única (`workedTimeAccounting.ts`); el multiplicador de cada desglose es su propio snapshot (`HourConceptBreakdown.appliedMultiplier`).
- Conceptos con el mismo nombre se distinguen por código: `Traslado (TR-1) (horas reales)`.
- Incluye a quienes sólo tienen horas adicionales en el período (sin `TimeEntry`), y el gate de cierre aprobado también los alcanza.
- Ejemplo obligatorio (base 8, Sereno 3, Colectivo 1, domingo ×2): `Horas base 8`, `Horas normales 5`, `Sereno (horas reales) 3`, `Colectivo (horas reales) 1`, `Total trabajado 9`, `Horas normales (para liquidación) 10`, `Sereno (para liquidación) 6`, `Colectivo (para liquidación) 2`, `Equivalencia para liquidación 18`.
- Se eliminaron `Horas especiales`, `Horas trabajadas totales`, `Horas especiales (equivalente liquidable)`, `Conceptos horarios (equivalente liquidable)`, `Adicional por horas especiales` y `Total liquidable` (8F/11B), que duplicaban los conceptos dentro de la jornada.
- `TimeEntry.hours`/`totalMinutes` siguen siendo siempre minutos reales (Etapa 8F).

## Auditoría

```txt
GET /api/audit
```

Query:

```txt
entity
entityId
userId
action
take
page
```

Acciones críticas ya auditadas:

- creación/edición de legajos;
- contacto;
- domicilio;
- transporte;
- documentos (incluye descarga/visualización, acción `EXPORT`);
- movimientos laborales;
- asignaciones;
- horas habilitadas;
- novedades (incluye aprobación/rechazo);
- carga horaria;
- cierres mensuales (envío, aprobación, devolución) y correcciones de horas (creación, aprobación, rechazo) — `workforceService`;
- login (éxito y fallo, acción `LOGIN`) y accesos denegados/403 (acción `REJECT`);
- exportaciones;
- catálogos principales.

## Módulos agregados (2026-08)

Estos módulos existen y están en uso real, pero no tenían sección en este documento. Rutas confirmadas contra `backend/src/modules/*/*.routes.ts` — ver el código fuente de cada uno para el detalle exacto de payloads/respuestas.

### Régimen laboral (`work-regimes`, montado en `/api/work-regimes` y `/api/employees/:employeeId/work-regimes`)

WorkRegime es 100% configurable por RRHH — `kind` (`TURNO_OBLIGATORIO`/`TURNO_FLEXIBLE`/`SIN_TURNO`) y `openShiftOverflowAction` (`ROLLOVER`/`ALERT_ONLY`) son comportamientos genéricos; instancias concretas (Cosecha, Riego, Campaña, Oficina flexible, etc.) son datos, nunca valores hardcodeados. `EmployeeWorkRegime` asigna un régimen a un empleado con vigencia (`effectiveFrom`/`effectiveTo`); no se permiten dos asignaciones vigentes solapadas para el mismo empleado (409 `WORK_REGIME_ASSIGNMENT_OVERLAP`). Todas las rutas requieren `requireAuth`; lectura abierta a cualquier rol autenticado, escritura solo RRHH.

| Método | Ruta | Rol | Descripción |
|---|---|---|---|
| GET | `/work-regimes` | cualquiera autenticado | Listar regímenes (filtros `status`, `kind`, `search`) |
| GET | `/work-regimes/:id` | cualquiera autenticado | Detalle de un régimen |
| POST | `/work-regimes` | RRHH | Crear régimen (409 si `code` ya existe) |
| PATCH | `/work-regimes/:id` | RRHH | Editar régimen (parcial) |
| PATCH | `/work-regimes/:id/status` | RRHH | Activar/inactivar (audita `ACTIVATE`/`DEACTIVATE`) |
| GET | `/employees/:employeeId/work-regimes` | cualquiera autenticado | Historial de asignaciones, orden `effectiveFrom desc` |
| GET | `/employees/:employeeId/work-regimes/current?date=YYYY-MM-DD` | cualquiera autenticado | Régimen vigente a esa fecha (`data: null` si no hay ninguno) |
| POST | `/employees/:employeeId/work-regimes` | RRHH | Asignar régimen con vigencia (404 si `employeeId`/`workRegimeId` no existen; 409 si se solapa). R4.6: un `SIN_TURNO` superpuesto con una membresía de rotación responde `409 WORK_REGIME_OVERLAPS_ROTATION` |
| PATCH | `/employees/:employeeId/work-regimes/:assignmentId` | RRHH | Editar una asignación (re-chequea solapamiento y la incompatibilidad `SIN_TURNO`/rotación) |
| PATCH | `/employees/:employeeId/work-regimes/:assignmentId/close` | RRHH | Cerrar vigencia (`effectiveTo`) |

### Turnos (`shifts`, montado en `/api/shifts`)

Todas las rutas requieren `requireAuth`.

**Alcance por grupo de turnos (R8.2, `docs/decisions/SHIFT_ROTATION_AUDIT_PLAN.md` §26).** Las lecturas de este módulo y `GET /api/workforce/shift-templates` combinan el alcance de legajos (`employeeAccessWhere`) con el alcance por grupo (`shifts/shiftGroupAccess.ts`). Nivel 1 ve todo. Nivel 2 ve los grupos de sus filas `UserShiftGroupScope`. Nivel 3 hereda, en vivo, los grupos de los Nivel 2 `ACTIVOS` que lo supervisan. Sin grupos no hay acceso, nunca acceso global. Las escrituras siguen siendo sólo de RRHH hasta R8.3.
- `GET /groups`, `GET /rotations`, `GET /assignments/summary` y `GET /workforce/shift-templates`: sólo grupos administrables. Una plantilla sin grupo es sólo de Nivel 1.
- `GET /rotations/:id`, `/rotations/:id/versions/:versionId`, `/rotations/:id/members` y `GET /expected?rotationId=`: una rotación de un grupo no administrable responde `404 ROTATION_NOT_FOUND`, igual que una inexistente.
- `GET /assignments?shiftTemplateId=` con una plantilla no administrable devuelve `[]`. Sin ese filtro (vista del legajo) sigue mostrando todos los turnos fijos de los legajos del alcance.
- Personas dentro de una rotación propia: sólo las del alcance de legajos. `GET /rotations/:id` agrega `hiddenMemberCount` y `GET /rotations/:id/members` agrega `meta.hiddenCount`. Los avisos (`issues`) que nombran a una persona oculta, o a un turno fijo de otro grupo, se devuelven con texto genérico (mismo `code` y `severity`, sin `employeeId`).
- `GET /expected` para Nivel 2/3: los bloques con plantilla de otro grupo (o sin grupo) llevan `template.id = null`, `template.code = null` y `templateHidden: true`; conservan horario, fuente y obligación. `expectedWorkday.shiftTemplateIds` omite esas plantillas, `planning.origin` es `null` si pertenece a otra rotación y `planning.detail` va vacío.
- Las cachés de respuesta (`/assignments/summary`, `/workforce/shift-templates`) incluyen en la clave la huella del alcance resuelto en cada request: un grupo asignado o revocado rige en la request siguiente.

**Escrituras de Nivel 2/3 (R8.3).** Abiertas a los 3 roles operativos: asignaciones fijas (`POST/PATCH/DELETE /assignments`), rotaciones con sus equipos, versiones, membresías, activación y finalización (`/rotations…`), y plantillas con su reemplazo de horario (`/api/workforce/shift-templates…`). Cada servicio verifica el alcance (`shifts/shiftWriteAccess.ts`). La administración de grupos (`/groups`) sigue siendo sólo de RRHH. Las convocatorias (`PUT /holiday-work/assignments`) se abren a Nivel 1, 2 y 3 por **legajo**, no por grupo (`WORKED_TIME_ACCOUNTING_MODEL.md` §20): todo el lote dentro de `employeeAccessWhere` o `403 EMPLOYEE_SCOPE_FORBIDDEN`; período enviado/aprobado: Nivel 2/3 → `409 PERIOD_CLOSED`, RRHH con `correctionReason` (sin él, `400 HOLIDAY_WORK_CORRECTION_REASON_REQUIRED`). La convocatoria sólo define la obligación de asistir: no reinterpreta horas y recalcula la cobertura de novedades sólo de los legajos cambiados. Validación del horario (§20.1): `422 HOLIDAY_WORK_DATE_NOT_HOLIDAY`, `HOLIDAY_WORK_ROTATION_CONFLICT`, `HOLIDAY_WORK_TEMPLATE_INVALID`; un conflicto de rotación resuelto con plantilla devuelve `scheduleWarning` en la fila. `GET /holiday-work/candidates?date=` agrega `dayOff`, `periodLocked`, `expectedSchedule` y `worksByDefault`. `shiftWriteRoutes.test.ts` inventaría qué rutas están abiertas.
- Recurso de otro grupo identificado en la ruta (rotación, plantilla, asignación, membresía de un legajo fuera de alcance): `404` igual que inexistente (`ROTATION_NOT_FOUND`, `SHIFT_TEMPLATE_NOT_FOUND`, `SHIFT_ASSIGNMENT_NOT_FOUND`). Plantilla ajena o sin grupo en `POST /assignments`: `404 SHIFT_TEMPLATE_NOT_FOUND`.
- Grupo en el body (alta o cambio de grupo de una rotación o plantilla, incluido `null`): `403 SHIFT_GROUP_FORBIDDEN`.
- Efectos indirectos (R8.3.1, ADR §26.4): también exigen todos los legajos realmente afectados activar o desactivar una rotación, crear, editar o borrar versiones y activar o inactivar equipos de una rotación ACTIVA, y editar horario, tolerancias, límites o estado de una plantilla, o borrarla (fijos vigentes —habilitados o no—, convocatorias futuras y miembros de rotaciones ACTIVAS que la usan). Los cambios descriptivos sólo exigen el grupo.
- Legajos: toda escritura sobre personas exige que todos estén en el alcance. Si falta uno, `403 EMPLOYEE_SCOPE_FORBIDDEN` sin escribir nada. Aplica a altas fijas masivas, altas de miembros, finalización (con todas las membresías que cierra o cancela) y vista previa o reemplazo de horario (fijos y convocatorias pendientes afectadas).
- Efectos laterales: `closeFixedAssignments` con un fijo de otro grupo (o sin grupo) responde `409 ROTATION_FIXED_ASSIGNMENT_OUT_OF_SCOPE` sin cerrar nada. `ROTATION_FIXED_ASSIGNMENT_OVERLAP` muestra `template: null` en lugar del código ajeno.
- Mensajes para Nivel 2/3 (R8.7): si todo lo que menciona el conflicto (grupos y legajos) está en su alcance, el mensaje es el completo. Si no, o si no se puede comprobar: `SHIFT_ASSIGNMENT_OVERLAPS_ROTATION` y `ROTATION_MEMBERSHIP_OVERLAP` sin rotación ajena; `ROTATION_TRANSITION_OVERLAP` y `ROTATION_FINALIZE_STALE` sin `details`; `ROTATION_TEMPLATE_OTHER_GROUP` sin códigos; `ROTATION_ACTIVATION_RETROACTIVE` sin nombres; `issues` y conflictos de asistencia con texto genérico para personas fuera del alcance. `ROTATION_ATTENDANCE_HISTORY_CONFLICT.details.conflicts[]` agrega `employeeId` para Nivel 1. Las respuestas de escritura (rotación, `restsAtTransition`, `transitionOverlaps`) aplican la misma visibilidad que las lecturas.

| Método | Ruta | Rol | Descripción |
|---|---|---|---|
| GET | `/assignments` | RRHH/Supervisión/Carga Horaria | Listar asignaciones de turno |
| GET | `/assignments/summary` | RRHH/Supervisión/Carga Horaria | Conteos agregados por turno (`total`, `enabled`, `disabled`, `other`), respetando alcance por empleado |
| POST | `/assignments` | RRHH | Asignar turno a un empleado. R4.6: `409 SHIFT_ASSIGNMENT_OVERLAPS_ROTATION` si la vigencia coincide con una membresía; `409 ROTATION_TRANSITION_OVERLAP` si el primer turno fijo invade un bloque nocturno del último día de la rotación. `409 SHIFT_ASSIGNMENT_UNSCHEDULED_OVERLAP` si el turno no tiene horario fijo y la persona ya tiene otro sin horario fijo `HABILITADO` con vigencia superpuesta (aunque los días de semana no coincidan); todo o nada en altas masivas. El mensaje nombra el turno existente sólo si su grupo es administrable |
| PATCH | `/assignments/:id` | RRHH | Editar una asignación, con las mismas protecciones contra rotaciones y contra dos turnos sin horario fijo cuando queda `HABILITADO` |
| DELETE | `/assignments/:id` | RRHH | Quitar una asignación |
| GET | `/alerts` | RRHH/Supervisión/Carga Horaria | Listar alertas de jornada abierta/vencida |
| POST | `/alerts/:id/resolve` | RRHH/Supervisión/Carga horaria (alcance por legajo) | Resolver una alerta |
| GET | `/holiday-work/dates?from&to` | RRHH/Supervisión/Carga Horaria | Fechas de feriado disponibles para convocar (Etapa 12D) |
| GET | `/holiday-work/candidates?shiftTemplateId&withoutShift&search&page&take` | RRHH/Supervisión/Carga Horaria | Empleados candidatos a convocar (con o sin turno habitual) |
| GET | `/holiday-work/assignments?date` | RRHH/Supervisión/Carga Horaria | Convocatorias y exclusiones de una fecha |
| PUT | `/holiday-work/assignments` | RRHH | Guardar convocatorias (upsert por empleado, ver abajo) |
| GET | `/groups?status` | RRHH/Supervisión/Carga Horaria | Grupos de turnos (lugar), ver abajo |
| POST | `/groups` | RRHH | Crear grupo de turnos |
| PATCH | `/groups/:id` | RRHH | Editar código, nombre, orden o estado |
| DELETE | `/groups/:id` | RRHH | Eliminar un grupo sin plantillas ni rotaciones |
| GET | `/groups/:id/evaluation-mode` | RRHH | Modalidad de evaluación vigente y su historia |
| PUT | `/groups/:id/evaluation-mode` | RRHH | Definir la modalidad desde una fecha futura |
| GET | `/groups/:id/flexible-evaluations` | RRHH | Resultados de la evaluación flexible o en sombra (`dateFrom`, `dateTo`, hasta 31 días; `page`, `take`) |
| GET | `/groups/:id/flexible-evaluations/pending` | RRHH | Evaluaciones sin terminar (`page`, `take`) |
| POST | `/groups/:id/flexible-evaluations/pending/retry` | RRHH | Reintentar ya lo que falló, agotado incluido |

#### Evaluación flexible por grupo

Fuente: `docs/decisions/SMART_ATTENDANCE_NOTIFICATIONS.md` §B.

- `PUT` recibe `{ mode: "NORMAL" | "FLEXIBLE_DIFERIDO", shadow: boolean, effectiveFrom: "AAAA-MM-DD" }`. `shadow` sólo con `NORMAL`. `effectiveFrom` hoy o anterior → `400 SHIFT_GROUP_MODE_NOT_FUTURE`. Repetir la fecha reemplaza el cambio programado.
- `GET`/`PUT` devuelven `{ current: { mode, shadow, effectiveFrom }, history: [...] }`, con `createdAt` y `createdByName` en cada cambio. Sin configuración: `NORMAL`, `effectiveFrom: null`.
- `GET /groups` agrega a cada grupo, **sólo para RRHH**, `evaluation: { mode, next: { mode, effectiveFrom } | null }`: la modalidad vigente y el próximo cambio programado. No informa la sombra.
- La pantalla muestra `FLEXIBLE_DIFERIDO` como FLEXIBLE y siempre envía `shadow: false`; la sombra sólo se maneja por API.
- `flexible-evaluations` devuelve `{ summary: { total, outcomes, comparison }, items, meta: { total, page, pageSize, hasMore } }`. `page` desde 1; `take` 1–100 (50 por defecto). `summary` es de **todo el rango**, no de la página. `comparison` (sólo filas en sombra): `bothNotify`, `onlyCurrent`, `onlyFlexible`, `noneNotifies`. Orden: fecha descendente, legajo, `id`. `scheduledShift` y `detectedShift` traen sólo `{ code, startTime, endTime }`; los umbrales no se devuelven. `detectedShift` sólo está confirmado con `TURNO_PROGRAMADO`, `TURNO_ALTERNATIVO` y `PROGRAMADO_INCOMPLETO`: con `ALTERNATIVO_INCOMPLETO` es el más probable y con `SALIDA_FALTANTE`, una hipótesis por la entrada. Las filas en sombra aparecen cuando los controles diarios terminaron la fecha (normalmente, al día siguiente).
- `…/pending` devuelve `{ summary: { PENDIENTE?, AGOTADA? }, items, meta }`. Cada ítem: `{ id, operationalDate, shadow, scope: "EMPLEADO" | "FECHA", status: "PENDIENTE" | "AGOTADA", reason: "EN_CURSO" | "ERROR", attemptCount, nextAttemptAt, lastErrorCode, createdAt, employee | null }`. Una fecha completa (`FECHA`) aparece en todos los grupos. `lastErrorCode` puede ser `INTENTO_INTERRUMPIDO`: el proceso se cortó durante el último intento.
- `…/pending/retry` devuelve `{ count }` y queda auditado. No toca las que están en curso.
- Valores nuevos de `type` en `/alerts` (aditivos): `POSIBLE_INGRESO_TARDE`, `POSIBLE_SALIDA_ANTICIPADA`, `HORARIO_NO_IDENTIFICADO`. Sólo los crean grupos en `FLEXIBLE_DIFERIDO`.

#### Filtros del listado de alertas (`GET /alerts`)

Query: `employeeId`, `workShiftId`, `type`, `severity`, `status` (`PENDIENTE` por defecto, `ALL` = todos), `search` (nombre, apellido, legajo o DNI), `dateFrom`, `dateTo`, `before` (cursor) y `take` (1–50, 20 por defecto). Todo se resuelve en el `where` antes de paginar, combinado siempre con `employeeAccessWhere(user)` (niveles y grupos de turnos); `meta.total` cuenta el mismo `where` sin el cursor.

- `dateFrom` / `dateTo` (opcionales, `AAAA-MM-DD`): días calendario Argentina, inclusive en ambos extremos, sobre `ShiftAlert.actualAt` (la fecha del hecho, la misma del `eventAt` de su notificación), nunca sobre `createdAt`. Un solo día: `dateFrom = dateTo`. `dateFrom` posterior a `dateTo` → `400` "La fecha «Desde» no puede ser posterior a «Hasta»". Sin fechas el listado no cambia.
- Orden y cursor siguen siendo `createdAt DESC, id DESC` / `before`. La caché backend de 15 s (`shiftAlertListCache`) usa la URL completa como clave, así que cada rango es una entrada distinta.

#### Trabajo no programado en alertas (`/alerts`) — R4.5

Fuente: `docs/decisions/SHIFT_ROTATION_AUDIT_PLAN.md` §25.7. Dos valores nuevos de `type` (aditivos; el filtro `?type=` los acepta):
- `TRABAJO_NO_PROGRAMADO`: jornada sin turno exigible (día que la asignación fija no incluye, descanso de una rotación, feriado sin convocatoria, fuera de los bloques del día). Clasificación **informativa**: se crea con `status: "RESUELTA"`, `severity: "INFO"`, `resolvedByUserId: null`, `resolvedAt` = alta y `resolutionNote` con el motivo; nunca genera `SystemNotification`, nunca se reabre y `POST /alerts/:id/resolve` responde `SHIFT_ALERT_ALREADY_RESOLVED` como con cualquier alerta no pendiente. No aparece con el filtro por defecto (`PENDIENTE`). Los regímenes `SIN_TURNO`, `TURNO_FLEXIBLE` y `alertOnOutOfShift = false` no la generan.
- `INGRESO_FUERA_DE_VENTANA`: ingreso de un miembro de rotación antes de la ventana de asignación de su bloque posterior del mismo día (antes `TURNO_NO_IDENTIFICADO`). `PENDIENTE`, `ADVERTENCIA`, con aviso inmediato, no suprimible por régimen; no satisface el bloque.

`TURNO_NO_IDENTIFICADO` queda sólo para quien ficha sin ninguna asignación HABILITADA vigente (configuración legacy). En franco o feriado no convocado no se generan alertas de turno (puntualidad, salida anticipada/tardía, jornada insuficiente o fuera de turno); sí `ACTIVIDAD_EN_FRANCO`, jornada extendida y las de falta u olvido de salida.

#### Grupos de turnos (`/groups`) — R3.1

Fuente: `docs/decisions/SHIFT_ROTATION_AUDIT_PLAN.md` §23. Un grupo (`ShiftGroup`) es el lugar / ámbito operativo principal de un turno (Planta, Granja, Oficina, Taller…), **no** su función: la función sigue en `ShiftTemplate.categoryName` ("Sereno", "Administrativo"). Es sólo clasificación: ningún cálculo (resolución del turno esperado, alertas, falta de ingreso, Novedades, horas, cierres, fichador) lo lee, y ninguna operación de grupos recalcula cobertura ni reevalúa jornadas.

- Forma: `{ id, code, name, sortOrder, status: "ACTIVO" | "INACTIVO", templateCount, createdAt, updatedAt }`. Orden: `sortOrder` y después `name`.
- `GET /groups?status=ACTIVO|INACTIVO`: `status` opcional (sin él, todos). Los 3 roles operativos. El alcance por grupo para Nivel 2/3 (`UserShiftGroupScope`) es una etapa posterior (R8); hoy la escritura es sólo RRHH.
- `POST /groups` — body `{ code, name, sortOrder? }` (`sortOrder` entero 0–9999, default 0). `code` (2–30) y `name` (2–60) se normalizan (sin espacios en los extremos, espacios internos colapsados); `code` se guarda además en MAYÚSCULAS. Ambos deben ser únicos **sin distinguir mayúsculas** («Planta» y «PLANTA» son el mismo nombre): `409 SHIFT_GROUP_DUPLICATE`. El servicio valida antes de escribir y la base lo garantiza con índices únicos sobre `lower(code)` y `lower(name)` (una carrera entre dos altas también termina en 409). Un grupo nace `ACTIVO`.
- `PATCH /groups/:id` — body parcial `{ code?, name?, sortOrder?, status? }` (al menos un campo). `404 SHIFT_GROUP_NOT_FOUND`; duplicados → `409 SHIFT_GROUP_DUPLICATE`. **Inactivar no desclasifica**: las plantillas ya asociadas conservan el grupo y siguen funcionando igual; sólo deja de poder asociarse a plantillas nuevas.
- `DELETE /groups/:id`: sólo si el grupo no tiene plantillas ni rotaciones asociadas; si tiene alguna, `409 SHIFT_GROUP_IN_USE` con un mensaje que sugiere inactivarlo. Las FK `ShiftTemplate.shiftGroupId` y `ShiftRotation.shiftGroupId` son `RESTRICT` (segunda defensa: una asociación concurrente también responde 409).
- Auditoría: entidad `ShiftGroup` (`CREATE`, `UPDATE`, `ACTIVATE`, `DEACTIVATE`, `DELETE`) con código y nombre en la descripción, nunca el id.
- Caché: toda escritura de grupos invalida la caché backend del catálogo de plantillas (`GET /workforce/shift-templates`), que incluye el grupo de cada plantilla.

#### Administración de rotaciones (`/rotations`) — R4.6

Fuente: `docs/decisions/SHIFT_ROTATION_AUDIT_PLAN.md` §25.9. Lecturas: RRHH, Supervisión y Carga Horaria. Escrituras: sólo RRHH. Las fechas son calendario `AAAA-MM-DD`, inclusivas; alta, cambio de equipo y cambios de una rotación activa empiezan como mínimo mañana. No hay alcance por grupo todavía (R8).

| Método | Ruta | Contrato principal |
|---|---|---|
| GET / POST | `/rotations` | Lista con `health`; alta `{ code, name, shiftGroupId, observation? }`, siempre `INACTIVO` |
| GET / PATCH / DELETE | `/rotations/:id` | Detalle con `issues`; código/grupo sólo antes de regir; borrado sólo `INACTIVO` y sin membresías |
| POST | `/rotations/:id/activate` | Exige diagnóstico sin errores y ninguna membresía iniciada hoy o antes |
| POST | `/rotations/:id/deactivate` | Sólo si nunca rigió; en otro caso debe finalizarse con fecha |
| POST | `/rotations/:id/finalize/preview` | Body `{ lastDay }`; devuelve cierres, cancelaciones futuras, transiciones y `confirmationToken` |
| POST | `/rotations/:id/finalize` | Body `{ lastDay, confirm: true, confirmationToken }`; recalcula bajo lock, token viejo → `ROTATION_FINALIZE_STALE` |
| POST / PATCH | `/rotations/:id/crews`, `/rotations/:id/crews/:crewId` | Crear/editar equipos; `INACTIVO` sólo si nunca tuvieron membresías |
| POST | `/rotations/:id/versions` | Crea versión completa `{ effectiveFrom, anchorWeekStart, crewCycleWeeks?, cycleLengthWeeks?, days[] }` y cierra la anterior en X−1 |
| GET / PATCH / DELETE | `/rotations/:id/versions/:versionId` | Grilla completa; PATCH/DELETE sólo futuras. PATCH admite `expectedUpdatedAt` y responde `ROTATION_VERSION_STALE` si cambió |
| GET | `/rotations/:id/members?at=&history=` | Membresías con legajo, equipo y vigencia |
| POST | `/rotations/:id/crews/:crewId/members` | `{ employeeIds, effectiveFrom, effectiveTo?, closeFixedAssignments? }`; la opción explícita cierra fijos en X−1 dentro de la misma transacción |
| POST | `/rotations/:id/members/:memberId/close` | `{ lastDay }`; conserva completo ese día, incluidos bloques nocturnos |
| POST | `/rotations/:id/members/:memberId/move` | `{ toCrewId, effectiveFrom }`; cierre X−1 + alta X atómicos |
| DELETE | `/rotations/:id/members/:memberId` | Cancela únicamente un alta futura que nunca rigió |

`crewCycleWeeks` asigna de 1 a 12 semanas por ID de equipo en cada versión. Si se envía, debe cubrir a todos los equipos activos y a los equipos con días en la grilla. Vigencia y lunes de semana A se comparten. Las solicitudes anteriores siguen aceptando `cycleLengthWeeks` como única duración. Las versiones con ciclos por equipo requieren `crewCycleWeeks` al editarlas.

Las versiones son contiguas y la grilla se guarda completa: cada día `SHIFT` tiene bloques, cada `REST` y cada `CONTINUATION` (continuación de jornada: el día en que termina el nocturno del día anterior; sin obligación y sin franco) no los tienen, una `CONTINUATION` exige que el día anterior del ciclo del equipo tenga un bloque que pase la medianoche (`422 ROTATION_GRID_INVALID` con `CONTINUATION_WITHOUT_PREVIOUS_NIGHT`), todos los turnos están `ACTIVO` y pertenecen al mismo `ShiftGroup`. `DAY_MISSING` es bloqueante para un equipo con miembros. Las escrituras toman lock de la rotación, revalidan el estado, serializan la cobertura por legajo, recalculan Novedades y auditan en la misma transacción. Conflictos de vigencia, `SIN_TURNO`, fijo superpuesto, configuración incompleta y transiciones nocturnas responden 409 con código de dominio. Restricciones reales P2002/P2003, SQLSTATE 23P01/23001 quedan como última defensa y se traducen, nunca se exponen como errores Prisma/PostgreSQL.

La finalización es una confirmación de dos pasos. El token SHA-256 no es un secreto: representa el conjunto canónico y sus `updatedAt`. Las versiones/membresías futuras se auditan con snapshot completo antes de borrarse; si auditoría, recálculo o cualquier escritura falla, se revierte toda la operación. La rotación permanece `ACTIVO` y su finalización se deriva de que no tiene versión/membresía abierta.

#### Vista previa de horarios de rotación (`/expected`) — R4.7

`GET /api/shifts/expected?rotationId=<uuid>&from=AAAA-MM-DD&to=AAAA-MM-DD&page=1&take=25` devuelve la programación guardada de los miembros de una rotación para un rango inclusivo de hasta 42 días. `take` admite 1–100. Lectura: RRHH, Supervisión y Carga Horaria; los empleados se filtran **antes de paginar** con `employeeAccessWhere`. La selección incluye cualquier membresía de esa rotación que intersecte `[from,to]`, aunque sea futura, haya terminado o cambie de equipo dentro del rango; un empleado con varias filas históricas aparece una sola vez.

Respuesta: `{ data, context, meta }`. `meta` usa `{ total, page, pageSize, hasMore }`. `context` identifica la rotación y el rango e incluye:

```json
{
  "persistedStatus": "INACTIVO",
  "readOnly": true,
  "previewMode": "HYPOTHETICAL_INACTIVE",
  "affectsRealObligations": false
}
```

Para una rotación `ACTIVO`, `previewMode` es `CURRENT_CONFIGURATION`. Para una `INACTIVO`, el servidor cambia a `ACTIVO` **sólo una copia en memoria de la rotación solicitada durante ese request**: no escribe, no audita, no recalcula, no cambia obligaciones reales ni modifica el estado de otras rotaciones.

Cada elemento de `data` contiene el empleado y una celda por cada fecha solicitada, nunca por los días vecinos internos. La celda informa membresía/equipo/versión/semana A–B, plan (`SHIFTS | REST | MISSING | CONFLICT | FIXED_ASSIGNMENT | UNSCHEDULED | NONE`), resolución operativa, jornada esperada de Novedades, franco/feriado/convocatoria/régimen, transición y advertencias estructuradas. Los problemas `MISSING`/`CONFLICT` no se ocultan aunque otra precedencia suprima la obligación.

Cada bloque devuelve `operationalDate`, `scheduledStartAt`, `scheduledEndAt` y `durationMinutes`. Un bloque nocturno pertenece exclusivamente a su fecha de inicio: el de viernes 19:00–sábado 07:00 se devuelve en la celda del viernes con timestamps reales y **no** se duplica el sábado. El servicio resuelve D−1/D+1 sólo para calcular transiciones de borde. `restMinutes` es un dato factual; R4.7 no declara descanso insuficiente porque no existe un umbral de negocio vigente.

No hay `POST` de borrador en R4.7. La salud y posibilidad de activación continúan siendo responsabilidad de `GET /rotations/:id` y `POST /rotations/:id/activate` de R4.6.

#### Asignaciones de trabajo en feriados (`/holiday-work/*`) — Etapa 12D

- `GET /holiday-work/dates?from=YYYY-MM-DD&to=YYYY-MM-DD` (rango máximo 400 días): delega en `workforceService.holidayDatesInRange` (`workforce-management`, reutiliza `calendarPreview(kind=FERIADO)` sin duplicar el cálculo de calendario — ver `docs/decisions/SPECIAL_HOUR_RULE_CLASSIFICATION_12A.md`). Devuelve `[{ date, rules: [{ id, name }] }]` — nunca `multiplier`/`priority`/`hasOverlap`/`hasConflict` (eso es de liquidación, no de esta pantalla).
- `GET /holiday-work/candidates`: empleados `status=ACTIVO` dentro del alcance del usuario (`employeeAccessWhere`), paginados (`take` máximo 500, default 100). `shiftTemplateId` filtra por `shiftAssignments` `HABILITADO`; `withoutShift=true` filtra a quienes no tienen ninguna. Devuelve, por empleado, su sector y sus turnos habituales activos. Con `date` en convocatoria por defecto, `excludedByRule: true` indica que la regla de feriado lo deja fuera: `worksByDefault` es `false` y sólo trabaja si se lo convoca (`HOLIDAY_DEFAULT_CONVOCATION.md` §7).
- `GET /holiday-work/assignments?date=YYYY-MM-DD`: `{ date, convokedByDefault, assignments }` con las excepciones en efecto (`ACTIVA` y `EXCLUIDA`) de esa fecha, dentro del alcance del usuario.
- **Convocatoria por defecto** (`docs/decisions/HOLIDAY_DEFAULT_CONVOCATION.md`): con `convokedByDefault=true` trabajan todos los que tienen obligación ese día salvo los `EXCLUIDA`; con `false` (fechas anteriores al corte o ya preparadas), sólo los `ACTIVA`. `EXCLUIDA` en una fecha `false` → `422 HOLIDAY_WORK_EXCLUSION_NOT_AVAILABLE`. Convocar sin plantilla a quien continúa una noche anterior → `422 HOLIDAY_WORK_CONTINUATION_TEMPLATE_REQUIRED`. Máximo 2000 elementos por guardado.
- `PUT /holiday-work/assignments` — body `{ date, assignments: [{ employeeId, status?, shiftTemplateId?, expectedStartTime?, expectedEndTime?, notes? }] }` (`status` default `ACTIVA`). **Cada entrada es un upsert independiente para `(date, employeeId)` — nunca reemplaza todas las convocatorias ya guardadas para la fecha.** Un empleado no incluido en el body no se toca. `status=CANCELADA` desactiva sin borrar la fila (mismo criterio que `ShiftAssignment` `DESHABILITADO`); un `employeeId` repetido en el mismo body se rechaza. No crea `TimeSegment`/`TimeEntry`, no toca `DoubleHourRule` ni ninguna tabla de liquidación, no dispara notificaciones. Desde 2026-11-03 convocar (`ACTIVA`) a alguien con franco activo esa fecha responde `409 HOLIDAY_WORK_CONFLICTS_DAY_OFF` (`docs/decisions/EMPLOYEE_DAY_OFF.md` §5).

### Fichadas sobre horas cargadas a mano (`/api/time-entries/manual-hours-conflicts`)

`docs/decisions/MANUAL_HOURS_VS_CLOCK_PUNCH.md`. La revisión es la `ShiftAlert` `ACTIVIDAD_SOBRE_CARGA_MANUAL` de una jornada del fichador que cayó en una fecha con horas fijadas por una persona: la salida se registró, la jornada quedó `OBSERVADO` sin cargar horas y computan las horas manuales hasta que alguien decide. Roles RRHH, Supervisión y Carga horaria, siempre dentro de `employeeAccessWhere(user)`. Sin caché backend propia.

```txt
GET  /api/time-entries/manual-hours-conflicts?period=YYYY-MM[&employeeId=uuid]
POST /api/time-entries/manual-hours-conflicts/:id/resolve
```

- `GET`: revisiones pendientes y resueltas cuyas fechas tocan el período. Cada ítem: `{ id, employee: { id, legajo, firstName, lastName }, operationalDate, status: "PENDIENTE" | "RESUELTA", decision: "KEEP_MANUAL" | "USE_CLOCK" | null, resolvedAt, resolvedByName, shift: { id, startAt, endAt, totalMinutes }, days: [{ date, manualMinutes, manualStatus, clockMinutes, countedMinutes }], manualMinutes, clockMinutes, differenceMinutes }`. Una nocturna es un solo ítem con dos `days`. En una resuelta, `manualMinutes`/`clockMinutes` son los que vio quien decidió (auditoría de la decisión) y `countedMinutes`, lo que computa hoy.
- `POST .../resolve` — body `{ decision: "KEEP_MANUAL" | "USE_CLOCK", correctionReason? }`. Devuelve el ítem actualizado.
  - `USE_CLOCK`: la fila de Horas base de cada fecha pasa a valer lo fichado (`source` del fichador, `APROBADO`); la jornada pasa a `PROCESADO`; snapshots de cierres no protegidos reconstruidos; Motor B después del commit.
  - `KEEP_MANUAL`: conserva la cantidad de horas y registra el punto de corte de la carga vigente.
  - Errores: `403 EMPLOYEE_SCOPE_FORBIDDEN` (fuera del alcance), `404 MANUAL_HOURS_CONFLICT_NOT_FOUND`, `409 MANUAL_HOURS_CONFLICT_ALREADY_RESOLVED` (otra decisión ya tomada; repetir la misma no cambia nada), `409 PERIOD_CLOSED` (cualquiera de las dos decisiones toca un período cerrado, para todos los niveles), `409 SPECIAL_HOUR_SCOPE_HISTORY_MISSING` (motor de Horas Especiales, sin escrituras).
  - Auditoría `ShiftAlert` `UPDATE` en la misma transacción, con empleado, fecha operativa, horas manuales y fichadas por fecha, decisión, usuario y motivo.
- `POST /api/shifts/alerts/:id/resolve` sobre este tipo → `409 SHIFT_ALERT_REQUIRES_HOURS_DECISION`.
- La salida del fichador (`/api/clock/photo-punch`) y el cierre manual de RRHH ya no responden `CLOCK_LOCKED_TIME_ENTRY` por una carga manual del día.

### Francos (`employee-day-offs`, montado en `/api/employee-day-offs`)

`docs/decisions/EMPLOYEE_DAY_OFF.md` §19–§20. Excepciones individuales sobre la rotación: franco (`DAY_OFF`) o día trabajado en un Descanso (`WORKDAY`, con 0..10 turnos). Requiere `requireAuth`, roles RRHH/Supervisión/Carga Horaria, dentro de `employeeAccessWhere(user)`. Sin caché backend propia; las escrituras invalidan cobertura de novedades, alertas y notificaciones.

| Método | Ruta | Descripción |
|---|---|---|
| GET | `/?period=YYYY-MM&status?&page&take` | Excepciones del período (`ACTIVO`/`CANCELADO`). `{ data: [{ id, employeeId, date, status, kind, excludesAutomaticHours, transferId, notes, blocks: [{ blockIndex, shiftTemplate }], createdAt, updatedAt, employee }], meta }`. `take` ≤ 500. |
| GET | `/by-date?date=YYYY-MM-DD&search?&employeeId?&page&take` | Personas activas del alcance para esa fecha: `{ data: { date, items: [{ employee, dayOff, effectiveRest, dayOffSource: MANUAL\|INDIVIDUAL\|ROTATION\|null, exception, rotation: { planKind, blocks: [{ shiftTemplateId, code, startTime, endTime }] } \| null, holidayWork, periodLocked }] }, meta }`. `rotation` es la grilla sin excepciones (sugiere el horario); `effectiveRest` indica un Descanso no reemplazado por feriado no convocado, convocatoria ni `SIN_TURNO` (sólo entonces es franco de rotación y admite horario). `take` ≤ 200. |
| PUT | `/` | `{ date, employees: [{ employeeId, dayOff: boolean, blocks?: [{ shiftTemplateId }] (≤10), notes? }] }` (1..500). Estado deseado por persona; los turnos sólo al quitar un Descanso de rotación. `{ data: { date, items, summary: { changed, unchanged, activityAlerts, resolvedActivityAlerts, resolvedInactivityIncidents } } }`. Errores: 400 validación/`DAY_OFF_DUPLICATE_EMPLOYEE`, 403 `EMPLOYEE_SCOPE_FORBIDDEN`, 409 `PERIOD_CLOSED`/`DAY_OFF_CONFLICTS_HOLIDAY_WORK`/`DAY_OFF_BLOCKS_OVERLAP`/`DAY_OFF_CONCURRENT_UPDATE`, 422 `DAY_OFF_BLOCKS_NOT_ALLOWED`/`DAY_OFF_TEMPLATE_INVALID`. |
| POST | `/transfer` | `{ employeeId, fromDate, toDate (≠ fromDate), blocks?, notes? }`. Atómico: `fromDate` deja de ser franco (con turnos opcionales si era Descanso) y `toDate` pasa a serlo, con el mismo `transferId`. `{ data: { transferId, items, summary } }`. Además de los errores de `PUT`: 409 `DAY_OFF_TRANSFER_SOURCE_NOT_DAY_OFF`/`DAY_OFF_TRANSFER_TARGET_ALREADY_DAY_OFF`. |

Grillas (`time-grid` y `period-employees`): franco con `source: "ROTATION"` (Descanso sin excepción), `"INDIVIDUAL"` (franco nuevo) o `"MANUAL"` (histórico). Sólo los `MANUAL` excluyen horas automáticas (`dayOffUncountedMinutes`); un `WORKDAY` quita la marca del Descanso.

### Gestión de fuerza laboral (`workforce-management`, montado en `/api/workforce`)

Todas las rutas requieren `requireAuth`.

| Método | Ruta | Rol | Descripción |
|---|---|---|---|
| GET | `/closures` | todos los operativos | Cierres mensuales por período. Responde `{ data, meta: { closedEmployeesFingerprint } }`: SHA-256 (hex, 64) de los `employeeId` con estado `CERRADO` de esa misma respuesta, sin repetir y ordenados (también desde el cache de 15 s). Es la huella que reenvía `POST /closures/hours-export` con `ALL_CLOSED`. |
| GET | `/closures/blockers` | todos los operativos, según alcance | Vista previa `?period=YYYY-MM` de lo que impide cerrar, con el mismo criterio que `/closures/close`. Responde `{ period, employees: [{ employee: { id, legajo, firstName, lastName }, blockers: [{ id, type: OPEN_SHIFT\|INCOMPLETE_SHIFT\|MANUAL_CLOCK_CONFLICT\|NOVELTY_REVIEW, date, title, reason, action, resolution: { module, label, path } }] }], totals }`, sólo de legajos del alcance aún no `CERRADO`. Una jornada sin fin que empezó el último día del mes anterior también figura si su máximo permitido cruza al período. Sin cache. El 409 `CLOSURE_HAS_OPERATIONAL_BLOCKERS` de `/closures/close` trae el mismo detalle en `details.employees` (oculto en producción): la UI vuelve a consultar este endpoint. |
| POST | `/closures/close` | todos los operativos, según alcance | Cierra definitivamente `{ period, employeeIds }`. Procesa y verifica postprocesos. Bloquea (`409 CLOSURE_HAS_OPERATIONAL_BLOCKERS`, mensaje con persona, fecha y causa) sólo lo que puede cambiar horas: jornada `ABIERTO`, jornada `FALTA_SALIDA`/`FALTA_INGRESO`/`INVALIDO` sin revisar que empezó en el período, y fichada sobre horas manuales sin decidir; además `409 CLOSURE_HAS_PENDING_NOVELTY_REVIEW`. Observaciones de jornadas completas o fichadas, faltas sin registro (inactividad) y demás alertas de turno son informativas y no bloquean. |
| POST | `/closures/hours-export` | sólo RRHH | Exportación mensual de horas para liquidación (`docs/decisions/MONTHLY_CLOSURE_HOURS_EXPORT_CM1.md`). Cuerpo `{ period, scope: "SELECTED", employeeIds }` (1–500; 501 o más → `400 VALIDATION_ERROR`) o `{ period, scope: "ALL_CLOSED", expectedEmployeeCount, closedEmployeesFingerprint }` (cantidad: entero positivo seguro, sin máximo; huella: la de `GET /closures` del mismo período, obligatoria). Responde el archivo `.xlsx` (`Content-Disposition: attachment; filename="horas_liquidacion_YYYY-MM.xlsx"`, `Cache-Control: no-store`) armado sólo desde los snapshots de cierres `CERRADO`, sin recalcular. Todo o nada: `409 CLOSURE_EXPORT_HAS_OPEN_EMPLOYEES` (selección con legajos abiertos o sin cierre), `409 CLOSURE_EXPORT_UNSUPPORTED_CLOSURE` (cierre sin composición para liquidación), `409 CLOSURE_EXPORT_SCOPE_CHANGED` (el conjunto de cerrados no es el de la huella del listado o cambió entre la lectura inicial y el lock, aunque la cantidad sea igual, o la cantidad no coincide con `expectedEmployeeCount`, incluido el paso a cero; `details.employeeCount` = cantidad actual), `409 CLOSURE_EXPORT_EMPTY` (defensa, no alcanzable con las validaciones actuales), `403 EMPLOYEE_SCOPE_FORBIDDEN`. Los mensajes nombran los legajos (los `details` se ocultan en producción). Lock compartido de cierre por legajo + período; `AuditLog` `EXPORT` / `MonthlyClosureHoursExport` en la misma transacción. Independiente de Finnegans. |
| POST | `/closures/:id/reopen` | todos los operativos, según alcance | Reabre con `{ reason, acknowledgeExportedHistory }`. El motivo y actor quedan auditados. Si hubo exportación, exige confirmación explícita y preserva todas las versiones históricas. |
| GET / POST | `/notifications`, `/notifications/:id/read`, `/notifications-unread-count` | todos | Notificaciones internas del sistema |
| GET / POST / PATCH / DELETE | `/shift-templates*` | RRHH (escritura) | Plantillas de turno. Cada item del `GET` incluye grupo e `inUseFromTomorrow`. R4.6 protege historia y ofrece reemplazo fechado; ver abajo. |
| POST | `/shift-templates/:id/replace-schedule/preview` | RRHH | Vista previa determinística de reemplazo fechado, sin escrituras |
| POST | `/shift-templates/:id/replace-schedule` | RRHH | Confirma el reemplazo con token; divide/reapunta asignaciones y devuelve dependencias pendientes |
| GET / POST / PATCH / DELETE | `/double-hour-rules*` | RRHH (escritura) | Reglas de Horas Especiales (`DoubleHourRule`) |
| GET | `/double-hour-rules/calendar?from&to&kind` | todos los operativos | Preview de calendario de Horas Especiales (ver abajo) |

#### Plantillas: historia y reemplazo de horario — R4.6

`GET /shift-templates` conserva `shiftGroupId` y `shiftGroup: { id, code, name, status, sortOrder } | null` y agrega `inUseFromTomorrow: boolean`, calculado en la misma consulta a partir de asignaciones habilitadas, convocatorias activas y versiones de rotación vigentes/futuras.

Una plantilla **ya rigió** si existe una asignación fija (cualquier estado) con `effectiveFrom <= hoy`, una convocatoria con fecha `<= hoy`, una `WorkShift`, o un bloque de versión con `effectiveFrom <= hoy`. En ese caso:

- cambiar `startTime`/`endTime` → `409 SHIFT_TEMPLATE_SCHEDULE_LOCKED`;
- inactivar, cambiar de grupo o borrar → `409 SHIFT_TEMPLATE_HISTORY_LOCKED`;
- tolerancias y límites sí pueden cambiar para el futuro, excepto si hay entradas sin postprocesar de personas con el turno asignado, habilitado o no (`PENDING`, `PROCESSING` o `FAILED`): `409 SHIFT_TEMPLATE_RULES_PENDING_PUNCHES`.

**Turnos sin horario fijo** (`docs/decisions/UNSCHEDULED_SHIFT_TEMPLATES.md`). Cada plantilla informa `scheduleType: PROGRAMADO | SIN_HORARIO_FIJO` y `controlsDailyAbsence: boolean`. En `SIN_HORARIO_FIJO`, `startTime`, `endTime`, `expectedMinutes` y `minimumMinutesForCompliance` son siempre `null` y las tolerancias, 0; el alta puede omitirlos. Sin `scheduleType`, el alta es `PROGRAMADO`, igual que antes.

- enviar horas en el alta sin horario → `400 VALIDATION_ERROR`; en la edición → `400 SHIFT_TEMPLATE_SCHEDULE_NOT_ALLOWED`;
- cambiar `code` tiene efecto operativo (entre varios turnos sin horario de una persona rige el de menor código): con legajos asignados fuera del alcance → `403 EMPLOYEE_SCOPE_FORBIDDEN`; con entradas sin procesar → `409 SHIFT_TEMPLATE_RULES_PENDING_PUNCHES`;
- cambiar `scheduleType` de una plantilla existente → `409 SHIFT_TEMPLATE_TYPE_IMMUTABLE`;
- `replace-schedule` (y su vista previa) → `422 SHIFT_TEMPLATE_UNSCHEDULED`; usarla en una versión de rotación → `422 ROTATION_TEMPLATE_UNSCHEDULED`; en el horario de un franco quitado → `422 DAY_OFF_TEMPLATE_INVALID`.

Los candidatos de una convocatoria pueden traer `expectedSchedule.kind = "UNSCHEDULED"` y la vista previa, `planning.kind = "UNSCHEDULED"` con obligación `DAY`; en ambos casos sin bloques.

Una plantilla que aún no rigió se edita normalmente. Borrarla si aparece en cualquier bloque de rotación responde `409 SHIFT_TEMPLATE_IN_ROTATION`, aunque la versión sea futura. Las asignaciones y convocatorias siguen usando sus errores de referencia existentes.

Preview de reemplazo: body `{ effectiveFrom, startTime, endTime, code, name }`, con `effectiveFrom >= mañana`. Devuelve la plantilla origen, asignaciones con acción `SPLIT` o `REPOINT`, `pendingDependencies` (`holidayAssignments`, `rotationVersions`), `complete` y `confirmationToken`. Confirmación: el mismo body más `{ confirmationToken, acknowledgePendingDependencies? }`. Token desactualizado → `409 SHIFT_TEMPLATE_REPLACEMENT_STALE`; dependencias sin reconocimiento → `409 SHIFT_TEMPLATE_REPLACEMENT_DEPENDENCIES`.

Al confirmar se crea una plantilla `ACTIVO` que copia grupo, tolerancias, límites y umbrales; las asignaciones habilitadas que atraviesan X se cierran en X−1 y recrean desde X, y las futuras se reapuntan. Convocatorias y versiones de rotación se informan pero nunca se modifican en silencio; si se reconocen, la respuesta queda `complete: false` hasta resolverlas. Todo ocurre en una transacción SERIALIZABLE, con lock de plantilla y legajos, auditoría y recálculo de cobertura desde X.

#### Notificaciones (`/notifications`) — fecha efectiva, filtros, cursor y enriquecimiento de `employee`

`GET /notifications` siempre filtra por `recipientUserId` del usuario autenticado (nunca notificaciones de otro usuario). Query (docs/decisions/NOTIFICATIONS_EVENT_ORDER.md):

- `status?=NO_LEIDA|LEIDA`
- `dateFrom?`/`dateTo?` = `AAAA-MM-DD`, días calendario Argentina inclusive, sobre `eventAt`. `dateFrom > dateTo` → 400 con mensaje de negocio.
- `after?=<cursor>` (página siguiente) o `through?=<cursor>` (ventana visible hasta esa fila inclusive), excluyentes.
- `page?` (compatibilidad, sólo sin cursor) y `take?` (default 20, máximo 100).

Orden: `lastActivityAt DESC, createdAt DESC, id DESC`. El cursor es el `meta.nextCursor` de una respuesta anterior (`"<lastActivityAt>_<createdAt>_<id>"`). Respuesta: `{ data, meta: { total, page, pageSize, hasMore, nextCursor } }`.

Cada item trae `id, type, priority, title, message, entityType?, entityId?, link?, status, eventAt, createdAt`:
- `eventAt` es la fecha efectiva del hecho (inmutable, fijada al crear la notificación). Es la que se muestra y filtra.
- `createdAt` es solo la creación técnica de la fila. Reemplaza al `eventDate` derivado de 15M.19E.

También trae `operationalDate` (`AAAA-MM-DD` o `null`), `lastActivityAt` y `revision`. Con `operationalDate`, es una **notificación de asistencia agrupada** (`type: "ASISTENCIA_JORNADA"`, `entityType: "Employee"`; docs/decisions/SMART_ATTENDANCE_NOTIFICATIONS.md): una por destinatario, legajo y jornada, con `incidents: [{ id, type, priority, title, message, entityType, link?, eventAt, state }]` en orden de ocurrencia. `state` es el estado vigente de ese hecho (`{ kind, status: PENDIENTE|RESUELTA|DESCARTADA, severity, differenceMinutes, resolvedAt, resolutionNote }`) o `null` si el legajo ya no está en el alcance del usuario. Desde esta etapa `ALERTA_FICHADA`, `FALTA_SALIDA`, `FALTA_INGRESO` y `SIN_ACTIVIDAD_REGISTRADA` llegan como `incidents[].type`; los avisos anteriores conservan su fila individual.

`POST /notifications/:id/read` acepta `{ revision? }`, la versión que el usuario estaba viendo. En una **agrupada** (`operationalDate` no nulo) es obligatoria: sin ella, o si entró otra incidencia después, no marca y responde `{ data: { count: 0 } }`. Un aviso individual se marca sin `revision`, como siempre.

Sólo para 4 valores de `entityType` llega además un `employee` ya resuelto (`{ id, legajo, firstName, lastName }`, select liviano — nunca el legajo completo):

- `ShiftAlert` (alertas de turno: llegada tarde, salida anticipada, etc. — `type: "ALERTA_FICHADA"`).
- `WorkShift` (falta de salida/olvido — `type: "FALTA_SALIDA"`).
- `Employee` (intento de ingreso con jornada abierta — `type: "INTENTO_INGRESO_JORNADA_ABIERTA"`).
- `AttendanceInactivityIncident` (**"no asistió"**, `type: "SIN_ACTIVIDAD_REGISTRADA"` — agregado en la Etapa 15G.2, docs/decisions/ALERT_TO_NOVELTY_FLOW_15G2.md; antes de esta etapa este `entityType` no traía `employee`).

El resto de `entityType` (cierres, correcciones, novedades pendientes) no trae `employee`. El enriquecimiento sólo consulta el entityId de la página actual (nunca recorre todo el histórico) y usa un `select` mínimo — no dispara ningún fetch de legajo completo.

#### Destinatarios de las notificaciones operativas del legajo (desde 2026-11-17)

`ALERTA_FICHADA` (todas las alertas de turno/fichada, incluida `ACTIVIDAD_EN_FRANCO`), `FALTA_SALIDA`, `FALTA_INGRESO` y `SIN_ACTIVIDAD_REGISTRADA` se crean, por legajo, para la unión deduplicada de:

- **RRHH:** usuarios `ACTIVO` con rol `NIVEL_1_RRHH`.
- **Responsables directos:** usuarios `NIVEL_2_SUPERVISION` `ACTIVO` con un `EmployeeAssignment` `TIME_RESPONSIBLE` vigente sobre el legajo. Vigente = mismo criterio que el alcance (`activeTimeResponsibleWhere` en `employeeAccess.ts`): `status` nulo/`ACTIVO`/`Activo`, `effectiveFrom` nulo o ≤ fecha, `effectiveTo` nulo o ≥ fecha (inclusivos).
- **Nivel 3 heredados:** por cada responsable directo, los usuarios `NIVEL_3_CARGA_HORARIA` `ACTIVO` que ese Nivel 2 supervisa (`UserSupervisionAssignment`). Roles y estados de ambos lados se verifican al resolver: una relación desfasada no concede el aviso. `EmployeeAssignment.role` nunca se usa. Un Nivel 3 **restringido por grupos de turnos** (R8) sólo recibe el aviso si el legajo está en su alcance en la fecha del hecho (`employeeAccessWhereOnDate`); nunca hereda todo el Nivel 2 (desde 2026-12-17, `docs/decisions/NOTIFICATION_SHIFT_GROUP_SCOPE.md`).

Cada usuario recibe cada hecho una sola vez aunque llegue por varias vías. La vigencia se evalúa en la fecha del hecho, no en la de procesamiento: `ShiftAlert.actualAt` (alertas), inicio de la jornada (`FALTA_SALIDA`) y fecha operativa del incidente (`FALTA_INGRESO` / `SIN_ACTIVIDAD_REGISTRADA`). El cambio aplica a eventos nuevos: no hay backfill de notificaciones anteriores. Fuente única: `backend/src/modules/workforce-management/employeeNotificationRecipients.ts` (resolución en batch, a lo sumo 3 consultas por lote). El resto de las notificaciones (`NOVEDAD_PENDIENTE`, `CIERRE_MENSUAL`, `CORRECCION_HORARIA`) siguen siendo sólo para RRHH.

**Lectura para el Nivel 3 restringido (desde 2026-12-17).** `GET /notifications`, `GET /notifications-unread-count` y `POST /notifications/:id/read` sólo devuelven, cuentan o marcan avisos de legajos en su alcance **vigente**, más los avisos generales. Un aviso de legajo sin referencia válida se oculta. El alcance se evalúa dentro de cada sentencia SQL. Para estos usuarios el listado no usa la caché de backend. Las filas históricas no se borran. Mismo contrato y formato de respuesta; Nivel 1, Nivel 2 y Nivel 3 sin restricción no cambian. Detalle: `docs/decisions/NOTIFICATION_SHIFT_GROUP_SCOPE.md`.

#### Horas Especiales (`/double-hour-rules*`) — Etapa 8B (extendido en 12B)

**Historia temporal del alcance (A7/D-5; módulo interno `labor-history`).** No agrega rutas propias. Las altas/ediciones de Legajos y Puestos amplían sus contratos existentes:

- Si cambia `positionId`, `costCenterId` o `companies`, el body debe incluir `laborChange: { effectiveFrom: "YYYY-MM-DD", reason: string }`.
- Si cambia `orgScopes` de un puesto, el body debe incluir `scopeChange: { effectiveFrom: "YYYY-MM-DD", reason: string }`.
- El cambio de columna vigente, la nueva vigencia, el historial visible y `AuditLog` se escriben en la misma transacción `Serializable`. Una superposición concurrente responde `409 LABOR_HISTORY_CONCURRENT_CHANGE`.
- Fechas futuras no se programan (`409 LABOR_HISTORY_FUTURE_DATE_NOT_SUPPORTED`) y una fecha anterior al inicio de la vigencia actual no reescribe historia (`409 LABOR_HISTORY_DATE_BEFORE_CURRENT_PERIOD`).
- Si el intervalo alcanzado contiene un cierre `ENVIADO`, `APROBADO` o `CORRECCION_PENDIENTE`, se rechaza dentro de la transacción (`409 PERIOD_CLOSED`).
- El motor resuelve cada dimensión según la fecha trabajada. Si una regla restringe una dimensión sin cobertura histórica, responde `409 SPECIAL_HOUR_SCOPE_HISTORY_MISSING`; nunca completa el pasado con el valor actual.
- No hay inicialización automática de filas anteriores. Las cargas normales o atrasadas funcionan cuando todas las dimensiones que la regla necesita tienen cobertura real para esa fecha.

**Sector en reglas (A7, D-4).** Un sector anterior compara el sector anterior vigente ese día según `EmployeeLegacySectorPeriod` (nunca una columna actual del legajo); un sector nuevo usa “Ubicado dentro de” sobre los alcances del puesto (sector igual o área hija). Un alcance superior no hereda reglas sectoriales.
- Un sector inexistente → `400 DOUBLE_HOUR_RULE_SECTOR_INVALID`.
- La validación ocurre antes de la transacción: un rechazo no escribe ni reinterpreta horas.
- Reenviar el sector que la regla ya tiene, o editar otras dimensiones (por ejemplo "Domingos", por empresa empleadora), no cambia su alcance.
- `companyId` es la empresa **empleadora** del legajo (`EmployeeCompany`).

`DELETE /double-hour-rules/:id` elimina físicamente la regla y responde `{ data: { mode: "DELETED", id } }` sólo cuando puede retirar su traza y reinterpretar las horas sin tocar historia protegida. Dentro de la transacción la regla pasa primero a `INACTIVO` (el motor sólo lee reglas activas) y recién después se reinterpreta "como si no existiera" — hasta 2026-10-13 la reinterpretación corría con la regla todavía activa, no cambiaba multiplicadores y borraba aplicaciones también en períodos protegidos. La pantalla usa el flujo con vista previa (`GET /double-hour-rules/:id/deletion-preview`, que reinterpreta en una transacción revertida, y `POST /double-hour-rules/:id/deletion`; ver la sección común) con la auditoría dentro de la transacción.
- Si existe traza dentro de un cierre `ENVIADO`, `APROBADO` o `CORRECCION_PENDIENTE`, responde `409 DOUBLE_HOUR_RULE_PROTECTED_HISTORY` y no escribe nada.
- En los demás casos, la misma transacción retira su traza, borra la regla y reinterpreta las horas afectadas.
- Para conservar una regla sin que aplique se usa `PATCH` con `status: "INACTIVO"`.
- El modo `INACTIVATED` del DELETE ya no existe. Ver `docs/decisions/WORKED_TIME_ACCOUNTING_MODEL.md` §15, "Eliminar vs. inactivar".

Body de `POST`/`PATCH` (todos los campos de scope y `dates` son opcionales; `updateDoubleRuleSchema` acepta un subconjunto parcial):

```json
{
  "name": "Domingo Pañol",
  "recurrenceType": "SEMANAL",
  "fromDate": "2026-01-01",
  "toDate": null,
  "weekdays": [0],
  "multiplier": 2.5,
  "priority": 5,
  "kind": "DOMINGO",
  "companyId": "uuid-o-null",
  "sectorId": "uuid-o-null",
  "costCenterId": "uuid-o-null",
  "positionId": "uuid-o-null",
  "dates": [{ "date": "2026-12-25", "isActive": true }],
  "employeeIds": [],
  "excludedEmployeeIds": [],
  "reason": "..."
}
```

- `excludedEmployeeIds` (opcional, máximo 1000; sólo `kind: "FERIADO"`): empleados que no participan de los feriados de la regla. No reciben su multiplicador ni quedan obligados a asistir por defecto; prevalece sobre `employeeIds`. En `PATCH`, omitirlo conserva la lista y enviarlo la reemplaza. Con otra clasificación responde `400 DOUBLE_HOUR_RULE_EXCLUSION_REQUIRES_HOLIDAY` (para reclasificar hay que enviar `[]`). El `GET` devuelve `excludedEmployees: [{ employee: { id, legajo, firstName, lastName } }]`, limitado al alcance de legajos de quien consulta. Ver `docs/decisions/HOLIDAY_DEFAULT_CONVOCATION.md` §7.
- `employeeIds` ya no es obligatorio (antes exigía `.min(1)`) — `[]` significa "sin restricción por persona". `companyId`/`sectorId`/`costCenterId`/`positionId` son independientes y opcionales; todas las dimensiones configuradas (incluida `employeeIds` cuando no está vacío) combinan con **AND**. Sin ninguna configurada, la regla alcanza a cualquier empleado que efectivamente trabaje/fiche. Por eso un `null` **amplía** la regla. M1 llevó esas cuatro FK a `RESTRICT` y el servicio prohíbe liberar una referencia dejando el alcance en `null` o borrando la regla cuando existe historia protegida. D-4 quedó ratificada: `sectorId` usa el sector anterior del legajo para nodos legados y “Ubicado dentro de” sobre el alcance vigente del puesto para nodos nuevos (sector igual o área hija), sin herencia desde alcances superiores.
- `priority` (default `0`, mayor gana) resuelve superposición: si 2+ reglas activas matchean el mismo tramo, gana la de mayor prioridad; si empatan en la mayor, se marca conflicto (`SpecialHourRuleApplication.wasConflicting = true`) y se aplica el multiplicador mayor entre las empatadas como resolución determinística — no bloquea la fichada. Política fija por ahora (no configurable por regla); ver `docs/decisions/HORAS_ESPECIALES_8B.md` para lo que queda pendiente.
- `dates` sólo aplica cuando `recurrenceType = "FECHA"` — reemplaza el uso de `fromDate` como "la única fecha": una regla FECHA puede tener muchas fechas (feriados) o una sola. `fromDate`/`toDate` enviados para una regla FECHA se ignoran — el backend los recalcula como min/max de `dates`.
- `kind` (`FERIADO | DOMINGO | JORNADA_ESPECIAL | OTRO`, default `OTRO` — Etapa 12B): clasificación estructurada, independiente de `name` (que sigue siendo sólo texto visible, nunca se usa para lógica ni de matching ni de liquidación). Reglas creadas antes de esta etapa quedaron en `OTRO` por default de la migración, sin inferencia por nombre — requieren reclasificación explícita desde la UI. Ver `docs/decisions/SPECIAL_HOUR_RULE_CLASSIFICATION_12A.md`/`SPECIAL_HOUR_RULE_CLASSIFICATION_12B.md`.
- `GET /double-hour-rules/calendar?from=YYYY-MM-DD&to=YYYY-MM-DD&kind=FERIADO` (rango máximo 400 días; `kind` opcional, Etapa 12B): para cada fecha con al menos una regla `ACTIVO` cuyo calendario matchea (y cuyo `kind` coincide, si se pasó el filtro), devuelve `{ date, rules: [{ id, name, priority, multiplier, kind }], hasOverlap, hasConflict }`. Sin `kind`, comportamiento idéntico al de antes de la Etapa 12B (sin filtro). Es un preview de **configuración** (heurístico de alcance, sin fichadas reales) — la resolución exacta por empleado sigue ocurriendo sólo en el motor al fichar.

### Dashboard (`dashboard`, montado en `/api/dashboard`)

`GET /metrics` (sólo Nivel 1 desde 2026-11-17: Dashboard y Reportes de Gestión son exclusivos de RRHH; Nivel 2 y Nivel 3 → `403 FORBIDDEN`) — métricas agregadas del home (empleados, altas/bajas, novedades, pendientes de carga horaria, alertas documentales, etc.). Cacheado ~30s en backend, ver `backend/src/modules/dashboard/dashboard.cache.ts`. El KPI `loadedHours` ("Horas cargadas") es el total trabajado real del período: Horas base (`TimeEntry` `NORMAL_BASE` APROBADO/EN_REVISION) + conceptos `ADDITIVE_TO_WORKED_TOTAL` (`HourConceptBreakdown` sin RECHAZADO); nunca suma conceptos `WITHIN_BASE` (base 8 + Sereno 3 + Colectivo 1 → 9, no 8 ni 12). Ver `docs/decisions/WORKED_TIME_ACCOUNTING_MODEL.md`.

### Storage (`storage`, montado en `/api/storage`)

Capa compartida de archivos (documentos, evidencia fotográfica del fichador). Todas las rutas requieren `requireAuth`.

| Método | Ruta | Rol | Descripción |
|---|---|---|---|
| GET | `/files/:id` | RRHH/Supervisión/Carga Horaria | Metadata del archivo (audita `EXPORT`) |
| GET | `/files/:id/preview` | idem | Preview inline (mismo handler que download) |
| GET | `/files/:id/download` | idem | Descarga (audita `EXPORT`) |
| DELETE | `/files/:id` | RRHH | Archivar/eliminar (audita `DELETE`) |

`preview`/`download` nunca redirigen a una URL pública del proveedor — resuelven por `StorageFile.storageProvider` persistido (Etapa 15D.1) y devuelven el archivo como respuesta autenticada del backend. Para Cloudinary esto es obligatorio desde la Etapa 15D.3 (`docs/decisions/CLOUDINARY_SECURE_DELIVERY_15D3.md`): `getPublicUrl` no entrega ninguna URL permanente utilizable por el cliente.

### Dispositivos de fichada (`clock-devices`, F5)

DTO seguro de dispositivo: `id`, `name`, `status`, `establishmentId`, `establishment` (con `zone`),
timestamps de activación/revocación/última actividad autenticada
(`lastSeenAt`)/creación, última IP, user-agent y versión. Nunca incluye
`tokenHash`, `pairingCodeHash` ni secreto. **Cambio de contrato
(`DEVICE_IDLE_PRESENCE`, 2026-12):** se retiró el campo `connectivity`
(`ONLINE`/`OFFLINE`/`NEVER_SEEN`) que F9 agregaba en las rutas RRHH y en el
diagnóstico de mantenimiento. El backend ya no deriva conexión: `lastSeenAt` es
la última operación autenticada, no una conexión actual (ver
`docs/decisions/DEVICE_IDLE_PRESENCE.md`).

Rutas públicas, con rate limit independiente:

| Método | Ruta | Auth | Descripción |
|---|---|---|---|
| POST | `/api/clock/device/register` | IP/rate limit | Crea `PENDING`; devuelve una vez `{ device, secret }`, con código claro y vencimiento dentro de `device` |
| GET | `/api/clock/device/status` | `Authorization: ClockDevice <id>.<secret>`, cualquier estado | Estado seguro y actualización de la metadata de última actividad; un `REVOKED` recibe `200` con su estado para poder mostrarlo. La PWA lo llama al abrir y, en `PENDING`, cada 7,5 s sólo durante la ventana de vinculación de 10 minutos |
| POST | `/api/clock/device/pairing-code/refresh` | idem | Sólo `PENDING`; invalida el código anterior y devuelve código/vencimiento nuevos |
| POST | `/api/clock/heartbeat` | `Authorization: ClockDevice …`, sólo `ACTIVE` | F9. Sin body. Actualiza `lastSeenAt`, `lastIp` y `lastUserAgent` de la request, y `lastAppVersion` del header `X-Clock-App-Version`; el body nunca se lee. Responde `{ device: { id, name, status, establishment }, serverTime }`. No audita. Si el equipo fue revocado entre la autenticación y la escritura → `403 CLOCK_DEVICE_REVOKED`. No existe en el alias legacy. **Compatibilidad:** la PWA ya no lo llama (`DEVICE_IDLE_PRESENCE`); se conserva para kioscos con versiones anteriores y su retiro está bloqueado hasta verificar toda la flota (ADR §10) |
| POST | `/api/clock/maintenance/session` | `Authorization: ClockDevice …`, sólo `ACTIVE` | Modo mantenimiento. Body `.strict()` `{ code }` (6 dígitos). Canjea el código de RRHH de **este** dispositivo, que es de un solo uso, y responde `201 { token, expiresAt, expiresInSeconds, device }` (`Cache-Control: no-store`). Código inexistente, vencido, anulado, usado o de otro equipo → siempre `401 CLOCK_MAINTENANCE_CODE_INVALID` |
| GET | `/api/clock/maintenance/session` | idem + `X-Clock-Maintenance-Session: <token>` | Diagnóstico del equipo y segundos restantes: `{ expiresAt, expiresInSeconds, device, serverTime }`. Sesión inválida o vencida → `401 CLOCK_MAINTENANCE_SESSION_INVALID` |
| DELETE | `/api/clock/maintenance/session` | idem | Cierra la sesión de ese token. Siempre `204` (idempotente) |

Rate limits (§33 del plan del fichador): registro `5/10 min` y refresh `10/10
min` por IP; estado (`GET /clock/device/status`) `60/5 min` por dispositivo
autenticado; además hay un máximo operativo de 20 solicitudes pendientes. La
resolución RRHH usa `10/5 min`, separada de las anteriores. El heartbeat (F9)
tiene su propio cupo, `10/5 min` por dispositivo ya autenticado, que nunca
consume el de las fichadas. El modo mantenimiento también: `10/15 min` por
dispositivo para canjear códigos y `30/5 min` para leer o cerrar la sesión;
además, 5 intentos fallidos anulan el código vigente (contador en la base).
Estado, heartbeat y mantenimiento pasan antes por las mismas capas previas a
autenticar que las rutas operativas (ver "Fichador — cupos y 429").

Rutas RRHH (`Bearer` JWT + Nivel 1):

| Método | Ruta | Descripción |
|---|---|---|
| GET | `/api/clock-devices?status=&search=&establishmentId=&page=&take=` | Listado paginado |
| GET | `/api/clock-devices/:id` | Detalle seguro |
| POST | `/api/clock-devices/resolve-pairing` | Resuelve `{ pairingCode }` a metadata segura de un pendiente vigente |
| POST | `/api/clock-devices/:id/activate` | `{ pairingCode, name, establishmentId? }`; consume pairing y activa atómicamente |
| PATCH | `/api/clock-devices/:id` | F9. Body `.strict()` `{ name?, establishmentId? }`, al menos uno; cualquier otro campo → `400 VALIDATION_ERROR`. Detalle abajo |
| POST | `/api/clock-devices/:id/revoke` | Transición terminal `ACTIVE → REVOKED`. También borra el código y la sesión de mantenimiento en el mismo `UPDATE` |
| POST | `/api/clock-devices/:id/maintenance-code` | Genera un código de mantenimiento: 6 dígitos, vence a los 5 min, de un solo uso y sólo para ese dispositivo. Reemplaza al anterior. Responde `201 { code, expiresAt, expiresInSeconds }` (`Cache-Control: no-store`); el código no se persiste ni se audita en claro. Límite `10/5 min` por usuario. Un dispositivo no `ACTIVE` → `409 CLOCK_MAINTENANCE_DEVICE_NOT_ACTIVE` |
| DELETE | `/api/clock-devices/:id` | Sólo `PENDING` sin fichadas/intentos |

**Modo mantenimiento.** Diseño y amenazas en
`docs/decisions/FICHADOR_MAINTENANCE_MODE.md`.

- El `device` de las rutas de sesión es el diagnóstico del propio equipo:
  `name`, `status`, `establishment { name, zone { name } }`, `activatedAt`,
  `lastSeenAt` y `lastAppVersion`. Sin id, IP, user-agent ni hashes. Estas
  rutas también registran presencia (`recordPresence`).
- La auditoría usa la entidad `ClockDeviceMaintenance`:
  - `CREATE`: código generado (usuario RRHH);
  - `LOGIN`: ingreso desde el fichador (`userId = NULL`, `after.actorClockDeviceId`);
  - `REJECT`: código rechazado, sólo si había uno vigente (como mucho 5 por
    código).

**`PATCH /api/clock-devices/:id` (F9):**

- Editable sólo en `PENDING` o `ACTIVE`; un `REVOKED` → `409 CLOCK_DEVICE_NOT_EDITABLE`.
- Nombre: trim, entre 2 y 120 caracteres.
- `establishmentId`: un establecimiento `ACTIVO`, con zona y no archivado
  (`400 CLOCK_DEVICE_ESTABLISHMENT_INVALID` / `CLOCK_DEVICE_ESTABLISHMENT_ARCHIVED`).
  `null` = sin establecimiento.
- Audita `UPDATE` con antes/después; sin cambios reales no escribe.
- Invalida las cachés de Asistencia.

Desde F6 la misma credencial individual es la única que autentica las rutas
operativas `/api/clock/*` (F7; el alias `/api/time-entries/clock/*` se retiró
en F11) (sólo `ACTIVE`; ver "Fichador (`clock`, F7)"). Desde F7 el
router de enrolamiento se monta dentro de `clockRouter` (módulo `clock`), con
las mismas rutas y límites.

**Presencia (F9, redefinida en `DEVICE_IDLE_PRESENCE`):** `lastSeenAt` es la
última actividad autenticada del dispositivo:

- `status`, en cada llamada;
- las rutas operativas y las de modo mantenimiento, con throttle de 1 minuto;
- el heartbeat, sólo si lo envía un kiosco con una versión anterior.

Un kiosco `ACTIVE` ocioso no envía nada, así que `lastSeenAt` no indica si el
equipo está conectado ahora y ninguna respuesta lo afirma. El panel lo muestra
como "Última actividad autenticada", separado de la autorización, y carga sin
polling. La ubicación del dispositivo es física y no restringe a quién se puede
fichar.

**Limpieza automática (F9).** El tick de mantenimiento (con
`AUTOMATIC_JOBS_ENABLED`) borra hasta 50 `PENDING` por pasada que cumplan
todo esto:

- nunca activados;
- con el código vencido;
- creados y sin contacto desde hace más de 24 h;
- sin fichadas ni intentos.

Cada borrado se audita con el sistema como actor.

**Asistencia (F9).** `GET /api/time-entries/attendance` y
`/attendance/observations` traen `device: { name } | null` en `startPunch`,
`endPunch` y en la fichada observada, en la misma consulta (sin N+1). Es el
nombre **actual** del dispositivo. El admin muestra "Kiosco · <nombre>" para
`KIOSK`.

### Health (`health`, montado en `/api/health`)

`GET /` — healthcheck (sin auth). `GET /performance` — métricas de performance del proceso (sin auth). Uso operativo/monitoreo, no de negocio.

`GET /client-ip` — sonda de medición de proxies (F0 del fichador standalone): sólo existe con `CLIENT_IP_DIAGNOSTICS_ENABLED=true` (si no, 404), sin auth, rate limit propio (20 / 5 min). Devuelve `{ ip, ips, remoteAddress, trustProxy, xForwardedFor, xForwardedForEntries, xRealIp, forwarded, trueClientIp, cfConnectingIp }` del propio llamador, nunca headers de credenciales. Se usa para fijar `TRUST_PROXY_HOPS` y se apaga después.

## Pendientes técnicos de contrato

- Paginación avanzada: varios listados críticos ya soportan `page`, `take` y `meta`; falta extenderlo al resto de catálogos y evaluar cursor pagination para volúmenes muy altos.
- XLSX backend: hoy exportaciones CSV/JSON; el frontend puede generar XLSX o se puede sumar streaming XLSX después.
- Nota (2026-08): los ítems "document upload real" y "refresh tokens" que estaban listados aquí ya están implementados (`POST /employees/:id/documents` vía storage managed upload; `POST /auth/refresh`) — se removieron de esta lista porque ya no son pendientes.
