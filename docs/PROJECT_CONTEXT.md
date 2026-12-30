# Project Context

> Notificaciones de asistencia agrupadas (`docs/decisions/SMART_ATTENDANCE_NOTIFICATIONS.md`,
> 2026-12-29): una `SystemNotification` por destinatario, legajo y jornada
> operativa, con sus hechos en `SystemNotificationIncident`. El orden pasa a
> `lastActivityAt, createdAt, id DESC`. Migración sin aplicar en bases compartidas.
> Además, evaluación flexible y diferida por grupo de turnos (§B): todos los
> grupos en `NORMAL`; activarla o probarla en sombra requiere aprobación.

> Notificaciones por fecha efectiva (`docs/decisions/NOTIFICATIONS_EVENT_ORDER.md`,
> 2026-10-06): `SystemNotification.eventAt` (fecha del hecho de negocio,
> persistida e inmutable) es la que la pantalla muestra, ordena y filtra
> (Desde/Hasta). `createdAt` queda como metadata y desempate. Orden
> `eventAt, createdAt, id DESC`, "Cargar más" por cursor y refresco de la
> ventana visible: una notificación atrasada por catch-up aparece en su lugar
> cronológico. Migración aplicada sólo en staging.

> Etapa 15M.19D (`docs/decisions/NOTIFICATIONS_END_TO_END_ACCEPTANCE_15M19D.md`):
> cierre de aceptación/regresión de la serie 15M.19 (A: scheduler durable,
> B: obligación real + falta de ingreso, C: refresco automático). Sin
> features nuevas — se corrió toda la suite existente contra ~40 escenarios
> del pedido (varios días sin login, restarts, feriados, fines de semana,
> SIN_TURNO/FLEXIBLE, cross-midnight, overflow, polling, filtros,
> paginación, F5, login, timezone) y se cerraron los gaps reales con tests
> nuevos que cruzan módulos (algo que los tests unitarios de A/B/C no
> ejercían por diseño). **Un bug real encontrado y corregido**: bajo el
> filtro "No leídas" de `NotificationsPage`, una notificación marcada como
> leída desde otro cliente no desaparecía de la vista hasta un remount
> completo — el merge por id de 15M.19C asumía pertenencia monótona al
> filtro, válida para "Todas"/"Leídas" pero no para "No leídas" (única cuya
> pertenencia puede pasar de verdadera a falsa). Fix acotado a
> `NotificationsPage.tsx`: bajo ese filtro específico, el refresco silencioso
> reemplaza la lista en vez de fusionarla. Sin cambios de backend. Los 14
> criterios de cierre de la serie (`docs/decisions/NOTIFICATIONS_END_TO_END_ACCEPTANCE_15M19D.md`
> §8) cierran en PASS — **15M.19 A/B/C/D queda cerrada**, con dos riesgos
> residuales documentados (concurrencia real no ejercida contra Postgres
> real; validación de navegador real no ejecutada por restricciones del
> entorno de esta sesión).

> Etapa 15M.19C (`docs/decisions/NOTIFICATIONS_PAGE_LIVE_REFRESH_15M19C.md`):
> `NotificationsPage` dejó de depender de F5 — 15M.18 había diagnosticado que
> la página no se actualizaba mientras permanecía abierta, aunque el backend
> ya generaba notificaciones de forma independiente. Frontend-only: reutiliza
> polling (mismo intervalo que la campana del topbar, ahora una constante
> compartida `NOTIFICATIONS_POLL_INTERVAL_MS`), la misma capa de acceso
> (`workforceApiService.notifications`, sin cliente HTTP nuevo) y el mismo
> evento `app:notifications-changed` que ya usaba la campana — sin SSE/
> WebSocket. El refresco de fondo es silencioso (nunca skeleton, nunca
> reemplaza la lista entera) y fusiona por id para no perder páginas ya
> cargadas con "Cargar más" ni duplicar filas; el estado "leída" es monótono
> (un poll nunca revierte una lectura ya confirmada). Un fallo temporal de
> polling nunca vacía la lista visible. Cero cambios de backend/generación/
> scheduler/reglas de negocio.

> Etapa 15M.19B (`docs/decisions/MISSING_EXPECTED_ENTRY_15M19B.md`): se agregó
> el chequeo intradía de "falta de ingreso" que 15M.18 encontró que no existía
> — turno esperado + tolerancia de ingreso (`ShiftTemplate.entryToleranceAfterMinutes`)
> vencida + sin fichada. Nuevo `shifts/workObligation.service.ts` resuelve una
> única vez "¿existe obligación REAL de trabajar hoy?" (ShiftAssignment propia
> HABILITADA/vigente/aplicable al día de semana, régimen distinto de
> `SIN_TURNO`, feriado según la política de la fecha: por defecto todos salvo `EXCLUIDA`, o sólo `HolidayWorkAssignment` ACTIVA antes del corte) — reutilizado
> tanto por el chequeo intradía nuevo (`time-entries/missingEntry.service.ts`)
> como por el chequeo diario ya existente (`detectAttendanceInactivity`, que
> antes evaluaba "todo empleado activo" sin ninguna noción de turno/régimen,
> con riesgo real de falso positivo en descansos semanales). Ambas señales
> escriben la MISMA fila de `AttendanceInactivityIncident`
> (`employeeId`+`operationalDate`) — nunca duplican notificación entre sí — y
> se resuelve automáticamente ("motivo auditable", sin borrar histórico)
> cuando el empleado ficha después de haber sido detectado. **Sin ninguna
> migración**: el modelo ya tenía la forma necesaria. De paso se corrigió el
> bug de re-notificación de `flagOpenShiftOverflowForReview` ya identificado
> en 15M.18 (reenviaba la notificación y reabría alertas `RESUELTA` cada 60s).
> Reutiliza el mismo scheduler de 60s de 15M.19A, sin `setInterval` nuevo.
> Frontend sin tocar (15M.19C).

> Etapa 15M.19A (`docs/decisions/DURABLE_ATTENDANCE_INACTIVITY_SCHEDULER_15M19A.md`):
> el chequeo diario de "Sin actividad registrada" (`detectAttendanceInactivity`)
> dejó de depender de una variable en memoria del proceso Node
> (`lastInactivityDateKey`, en `clockPunchMaintenance.ts`) para recordar
> "hasta qué día procesó" — un restart/deploy/cold start de Render alrededor
> de la ventana diaria (01:00 ARG) perdía ese día para siempre, sin ningún
> backfill posible. Ahora un watermark persistido (`JobCheckpoint`, tabla
> nueva, una fila por job) más un catch-up ascendente y topeado por tick
> (`attendanceInactivityScheduler.ts`, nuevo) procesan cualquier fecha
> operativa completa pendiente entre el checkpoint y "ayer" — un reinicio ya
> no pierde días intermedios. No se tocó `detectAttendanceInactivity` en sí
> (sus exclusiones pendientes — descanso semanal, `ShiftAssignment` vigente,
> `WorkRegime` `SIN_TURNO`/`FLEXIBLE` — quedan para 15M.19B), ni el frontend,
> ni el bug ya detectado de re-notificación de `POSIBLE_OLVIDO_SALIDA`
> (`flagOpenShiftOverflowForReview`, también 15M.19B). Migración
> (`20260918100000_add_job_checkpoint`) generada y validada
> (`prisma validate`/`generate`/`migrate status` contra Neon), no aplicada
> (`migrate dev`/`deploy` no se ejecutaron).

> Etapa 15M.17: se eliminó un acceso operativo duplicado — la card
> "Exportación Finnegans" en `SettingsPage.tsx` (`/configuracion`) apuntaba a
> la misma ruta (`/configuracion/liquidacion`) que "Exportación" en el
> sidebar (`navigation.tsx`, grupo Gestión horaria, sólo Nivel 1). Se quitó
> únicamente la card; ruta, módulo, permisos, lógica de exportación y el
> acceso del sidebar quedaron sin cambios. Auditados Dashboard, Inicio de
> Gestión horaria y el resto de las pantallas: no se encontró ningún otro
> acceso operativo duplicado hacia el mismo destino. Ver
> `docs/PROJECT_UI_CONTEXT.md` "Un único acceso principal por módulo
> operativo".

> Etapa 15M.15: Novedades (`/novedades`) filtra por período mensual
> (`GET /novelties?period=YYYY-MM`), mismo concepto/patrón que Exportación
> Finnegans pero sin copiarla. Fecha de negocio: vigencia real
> (`fromDate`/`toDate`), nunca `createdAt`. Criterio de selección:
> intersección real contra el mes completo (una novedad aparece en todo mes
> que su vigencia toca, no sólo en el de `fromDate`) — mismo criterio que
> `novelties.dateRange.ts::noveltyCoversDay` generalizado a un rango, y
> **distinto** del criterio de dueño-único-por-`fromDate` que usa
> `finnegans-export` (Etapa 15L.3B.1) para no exportar la misma fila dos
> veces; son dos preguntas distintas sobre el mismo campo. Sin `toDate`: si
> el tipo permite rango (`allowsDateRange=true`) es una novedad vigente
> abierta y sigue apareciendo en meses posteriores; si no, es de un único día
> y sólo aparece en el mes de `fromDate`. Búsqueda y período se combinan
> siempre con AND. Vigencia se muestra en `DD/MM/YYYY`
> (`utils/date.ts::formatCalendarDate`), nunca ISO. Crear una novedad
> siempre refresca la lista desde el servidor (ya no hay atajo optimista) —
> el modal permite elegir cualquier fecha, así que la novedad creada puede
> caer fuera del período que se está mirando. Ver
> `docs/PROJECT_UI_CONTEXT.md` "Novedades por período" y
> `docs/BACKEND_API_CONTRACTS.md` "Novedades operativas". No se tocó
> aprobación, cálculos horarios, Motor A/B, Horas Especiales ni
> exportaciones.

> Etapa 15M.14: corrección global de scroll vertical en el App Shell.
> `.page-wrap` (`frontend/src/app/AppShell.tsx`) es el único propietario del
> scroll vertical de toda la aplicación; `html`/`body`/`#root`/`.app-shell`/
> `.workspace` no scrollean. Causa raíz: `.page-wrap` no tenía `contain:
> layout`, y contenido real con `display:grid`/columnas `auto` (ej.
> `.shift-alert-journey-header`, `.notification-row`) podía inflar el
> scrollHeight del documento por encima de lo que `.page-wrap` reportaba —
> generando un segundo scroll de página compitiendo con el de `.page-wrap`
> (scroll vacío después del contenido real, sidebar aparentando
> desacoplarse). Se agregó `contain: layout` a `.page-wrap`, lo que a su vez
> exigió portar `Modal` (`components/ui/Modal.tsx`) a `document.body` (ya lo
> hacía `AppDialogHost`) para que los modales sigan cubriendo todo el
> viewport. `AppShell` ahora resetea `.page-wrap.scrollTop` a `0` en cada
> cambio de ruta (antes no había ninguna política de scroll restoration). Ver
> `docs/PROJECT_UI_CONTEXT.md` "Política de scroll vertical" para la cadena
> completa y las reglas para código nuevo. No se tocó negocio/generación de
> alertas/cálculos.

> Etapa 15M.13: Alertas de turnos usa `workShiftId` como unidad visual de
> empleado + jornada. Cada card deriva en frontend la severidad máxima activa
> y el estado Pendiente/Parcialmente resuelta/Resuelta; conserva prioridad y
> resolución individual, y marca tipos legacy como “Registro anterior”. No se
> modificó generación, matching ni persistencia de alertas.

> Etapa 15M.12: el modal de carga/corrección horaria usa una composición
> explícita: resumen superior, aviso administrativo transversal y contenido
> fluido de formulario/novedad. Ya no depende de las columnas implícitas que
> podía crear `.form-wide`/`.form-actions`. Los valores editables mantienen el
> contrato de horas decimales y muestran simultáneamente su equivalencia
> humana en horas y minutos.

> Etapa 15M.11: la UI operacional no expone UUID, códigos de error ni enums
> internos. Las observaciones históricas generadas por fichadas se humanizan
> al presentarlas, sin migrar ni perder el dato persistido; las nuevas ya se
> guardan sin identificadores técnicos. Ver
> `docs/decisions/USER_FACING_TEXT_POLICY_15M11.md`.

> Etapa 15M.7C/15M.7C.1: `WorkRegime.kind` define la obligación de turno.
> `SIN_TURNO` y `TURNO_FLEXIBLE` no producen alertas por ausencia o
> incompatibilidad de turno; `TURNO_OBLIGATORIO` conserva ese control y sin
> régimen rige el fallback conservador. `POSIBLE_OLVIDO_SALIDA`,
> `JORNADA_EXTENDIDA` y `FALTA_SALIDA` siguen siendo controles de jornada
> independientes. Create/update y WorkRegimesPage normalizan configuraciones
> nuevas para evitar `alertOnOutOfShift=true` en kinds que no exigen turno.

> Etapa 15M.7D: una jornada cerrada con cero solapamiento contra su turno
> propio habilitado genera `JORNADA_FUERA_DE_TURNO` (`ADVERTENCIA`). La
> comparación usa intervalos reales semicerrados y contempla cross-midnight.
> Al confirmarse, las alertas pendientes de puntualidad de esa jornada se
> resuelven automáticamente sin borrar historial; duración, conceptos, horas
> reales y Horas Especiales permanecen independientes.

This is the main file to customize for each specific project.

## Project name

Sistema Integral de Gestión de Personal y Control Horario.

## Business objective

The objective of this project is to build an internal enterprise system to centralize and professionalize the management of personnel, employee files, organizational structure, working hours, attendance records, absences, documentation, transport information, dashboards, audit history and future payroll/liquidation support.

The system is intended to replace fragmented Excel/Google Sheets workflows with a structured, scalable and auditable application.

**Current state (updated after the 2026-08 technical audit): the system is no longer a frontend-only/mock prototype.** There is a real, production backend (Node/Express + TypeScript + Prisma + PostgreSQL, 25 modules under `backend/src/modules`) that the frontend consumes over HTTP. It includes JWT auth, backend-enforced role/employee-scope permissions, a real audit log, file storage (Google Drive/Cloudinary/local), and a fichador (time clock) flow without user session, authenticated per device (`ClockDevice`, since F6). A handful of `*MockService.ts` files remain in `frontend/src/services` as leftovers from the original mock-only phase — they are legacy, not the current data source, and most have already been removed once confirmed unused (see `docs/BACKEND_API_CONTRACTS.md` for the real endpoints). Before assuming any part of the system is "mock only", check `backend/src/modules` and `frontend/src/services/api` first.

## Users and roles

The system must support the following role model:

### Nivel 1 - RRHH

Global access to the system.

Can:

* View and manage all employees/legajos.
* View and manage all companies, business units, establishments, cost centers, sectors and positions.
* Create, update and deactivate employee files.
* Manage labor status, alta/baja laboral, personal data and labor data.
* View and manage documentation, absences, transport, hourly configuration and liquidation configuration.
* View dashboards and global indicators.
* Access audit and event history.
* Review, approve and correct working hour records.
* Configure administrative catalogs (org structure, positions, salary categories, hour concepts, novelty types, document categories, audit parameters).

### Nivel 2 - Supervisión / Gestión

Management/supervision access limited to their scope.

**As implemented today (business decision corrected on 2026-11-26):** a Nivel 2 user's backend scope is its own active, in-date `EmployeeAssignment` rows of type `TIME_RESPONSIBLE`. A Nivel 3 user has no direct scope: it dynamically inherits the union of the employees assigned to every active (`ACTIVO`) Nivel 2 that supervises it (`UserSupervisionAssignment`, configured in Usuarios y roles). Nothing is copied, so adding or removing an employee from a Nivel 2 updates every supervised Nivel 3 automatically; multiple Nivel 2 supervisors produce a deduplicated union. A direct row assigned to a Nivel 3 does not grant access. The single source is `backend/src/modules/employees/employeeAccess.ts`. Scope is **not** based on area, sector, establishment or business unit, and `User.companyId/sectorId` never filter data. `User.employeeId` ("Empleado vinculado") only identifies the person behind the account and never grants scope. Operational notifications use the same hierarchy: RRHH + direct active Nivel 2 responsible users + the active Nivel 3 users supervised by those Nivel 2 users (single source `backend/src/modules/workforce-management/employeeNotificationRecipients.ts`). A Nivel 3 restricted by shift groups (R8) only receives, sees, counts and marks notifications of employees within its scope; it never inherits all of its Nivel 2 (`docs/decisions/NOTIFICATION_SHIFT_GROUP_SCOPE.md`).

Can:

* View employees within their scope (Legajos de mi área).
* Review working hours, absences and operational information for their area (Gestión horaria).
* View employee information needed for management.

Cannot:

* Access full system configuration.
* Access global audit information.
* Modify sensitive HR data unless explicitly allowed.
* Access Dashboard, Puestos, Organigramas or Reportes de Gestión (business decision of 2026-11-17). The frontend routes are guarded by `RoleRoute` (Nivel 1 only) and the endpoints only those screens consume are Nivel 1 only (`GET /api/dashboard/metrics`, `GET /api/employees/org-chart`, `GET /api/positions`, `GET /api/positions/:id`, `GET /api/positions/:id/employees`). `GET /api/positions/options` stays open because Legajos uses it.

**Landing (2026-11-17):** Gestión horaria no longer has an "Inicio" screen. Nivel 1 lands on the Dashboard (`/`); Nivel 2 and Nivel 3 land on Asistencia (`/asistencia`). The old `/gestion-horaria` URL redirects to `/asistencia` for every level.

### Nivel 3 - Administrativo de Carga Horaria

Operational role focused on working hour entry.

Can:

* Search and view only employees assigned to them as responsible for working hour entry.
* Load working hours and related novelties/novedades.
* Review pending entries under their responsibility.
* Save and update working hour records according to permission rules.

Cannot:

* Access full employee files.
* Access complete documentation — since the 15D.4 stage (`docs/decisions/DOCUMENT_CATEGORY_AUTHORIZATION_15D4.md`), this is enforced per `DocumentCategory` (`viewRoles`/`uploadRoles`) rather than a blanket block: Nivel 3 can only view/upload documents in categories explicitly configured to allow their role, and always within their own employee scope. Categories not explicitly configured for Nivel 3 stay inaccessible to them, same practical effect as before that stage.
* Access global dashboards.
* Access system configuration.
* Access global audit.
* Modify organizational structure.

## Main modules

The system must include and connect the following modules:

### 1. Dashboard

Enterprise dashboard with HR and operational indicators.

Must show:

* Total employees.
* Active and inactive employees.
* New hires and terminations.
* Absences and novelty indicators.
* Pending working hour records.
* Employees without working hour responsible.
* Employees without direct manager.
* Documentation alerts.
* Transport indicators.
* Distribution by company, establishment, cost center, sector, category and position. Under the organizational reorganization (implemented), "by sector" must be redefined. Employees no longer have their own sector, and multi-location headcounts are non-additive: see decision D-8 in `docs/decisions/ORG_LOCATION_REORGANIZATION.md`.

Dashboard data must come from the real backend (`GET /dashboard`, backend-computed from Prisma queries — see "Main business rules" below), not from isolated hardcoded numbers or mock/localStorage services.

### 2. Legajos / Personas

Core module of the system.

The employee file is the central entity and must feed the rest of the system.

Main list must show only:

* Legajo
* CUIL
* Apellido
* Nombre
* Centro de costo
* Estado
* Acción

The detail page must be full-page, not a simple modal.

Employee detail tabs:

1. Información General
2. Contacto y Domicilio
3. Datos Laborales
4. Responsables / Asignaciones
5. Transporte
6. Configuración Horaria y Liquidación
7. Ausentismo / Novedades
8. Gestión Documental
9. Historial de Eventos
10. Auditoría

### 3. Datos Laborales

Must include:

* Empresa (empleadora)
* Centro de costo
* Puesto (con su alcance organizacional, sólo lectura)
* Ubicaciones de trabajo (zona + establecimientos completos o unidades específicas)
* Categoría de recibo
* Categoría interna
* Convenio
* Jornada laboral
* Turno habitual

These fields must not be plain text if the value exists in a main catalog or module. They must be selected from the real backend catalogs (`org-structure`, `positions`, `salary-categories` — see `docs/BACKEND_API_CONTRACTS.md`), not typed as free text or sourced from a mock service.

"Empresa" is the employer company (`EmployeeCompany`, with a primary flag). The employee has no business unit, establishment or sector field of its own.

**Model in effect** (implemented; `docs/decisions/ORG_LOCATION_REORGANIZATION.md`). Datos Laborales is organized in blocks:
- **A. Position and scope:** the position's organizational scope is shown read-only from the position and never copied into editable fields.
- **B. Work locations:** one or more dated assignments, each a zone plus selected establishments of that zone, with no overlapping assignments for the same person and zone.
- **C. Categories and labor data:** kept as today, including employer company, cost center, receipt/internal category, agreement and health insurance.
- **D. Responsables:** unchanged.

The employer company stays a separate concept from the position's scope. The employee's own sector field is retired.

Alta/Baja laboral must be handled as a single block, not as independent fields.

Labor movements must be stored as:

* ALTA
* BAJA

Each movement must include:

* effectiveFrom
* reason
* observation
* createdAt
* createdBy

Employee status must be calculated from labor movements.

### 4. Puestos

Reusable module for job positions.

A position is not free text. It is an entity selected from the employee file.

The position module must include:

* Position name / code / status
* Location/scope:
  * Organizational **scope** (implemented, `PositionOrgScope`; `docs/decisions/ORG_LOCATION_REORGANIZATION.md`): an organizational **scope** of one or more Organization nodes (company, business unit, sector or area). A selected node covers its descendants, including future ones, and redundant ancestor/descendant pairs are rejected. Zones and establishments are not part of a position's scope. All occupants of a position share exactly its scope, so the same role with different scopes needs different positions. See `docs/DATABASE_STANDARDS.md`.
* Salary categories, via `PositionSalaryCategory` (a position can have more than one associated category; there is no single "suggested category" field)
* Mission/purpose
* Responsibilities
* Internal/external relations
* Competencies
* Work conditions
* Performance indicators
* Evaluation criteria
* Assigned people

There is no `reportsTo`/"supervises" field on Position today — organizational reporting lines are not modeled at the position level.

The “Assigned people” tab must read employees from the Legajos module.

### 5. Estructura Organizacional

The organizational structure must support:

* Empresa
* Unidad de negocio
* Establecimiento
* Centro de costo
* Sector
* Puesto
* Categoría de recibo
* Categoría interna

These values must be managed as selectable data through the real `org-structure` backend module (`GET/POST/PATCH /api/org-structure/*`), not mocks.

**Model in effect** (implemented through M2 and applied to `development` on 2026-10-09; `docs/decisions/ORG_LOCATION_REORGANIZATION.md`): two independent sections, each with a single required parent per active node and its own administration:
* **A. Organization:** Company → Business unit → Sector → Area.
* **B. Locations:** Province → Zone → Establishment → Establishment unit (optional). Zones created before provinces keep `provinceId` null and show as pending reload (never inferred). A work location assigns each establishment either whole (`coverage: ESTABLISHMENT`) or an explicit set of its units (`coverage: UNITS`).

CostCenter remains the only many-to-many against the structure. The old-chain columns survive only as the shape of archived rows. See `docs/DATABASE_STANDARDS.md`.

They must feed:

* Legajos
* Dashboard
* Organigramas
* Carga horaria filters
* Reports
* Novedades
* Future payroll/liquidation flows

### 6. Responsables / Asignaciones

The system must clearly separate:

#### Encargado directo

Hierarchical or functional manager.

Used for:

* Organization charts.
* Reporting lines.
* Supervision.
* Team structure.

#### Responsable de carga horaria

User/person responsible for loading or reviewing working hours for an employee.

Used for:

* Carga horaria access.
* Assignment of employees to working hour administrators.
* Operational control.

These two concepts can coincide but must not be treated as the same field.

A user's real role/level (`User.role` — Nivel 1 RRHH / Nivel 2 Supervisión / Nivel 3 Administrativo de Carga Horaria) is managed **only** from Usuarios/Roles and is the single source of truth for permissions. Assigning someone as Responsable de carga horaria (`EmployeeAssignment`) never redefines or duplicates that role — the assignment modal (2026-09-15) has no role selector and shows no role at all, editable or informational; a lookup by name (`personName`) against `User` is not reliable enough (names are not a unique key) to justify one. If a real, ID-based need to show that role ever comes up, it must be read from `User.role` of the linked person (never hardcoded, never inferred from the fact that they were assigned) and stay strictly read-only.

### 7. Carga Horaria

Working hour entry must be employee-based, not cost-center-based.

Correct flow:

1. Select period.
2. Search employee by legajo, DNI, CUIL, first name or last name.
3. Show employee data.
4. Load the employee's real worked time in Horas normales and, when applicable, its additional concept breakdowns and/or novelties.
5. Save records linked to employeeId.

The responsible user must only see employees assigned to them as responsible for working hour entry.

### Semántica de segmentos de conceptos horarios (Etapa 15M.7A)

Hora normal es la base universal y conserva la duración real completa de la jornada. Los conceptos horarios adicionales se rigen por `workTreatment` (dentro de la jornada o adicionales al total, ver "Modelo oficial de Conceptos Horarios"). Si ninguna regla adicional cubre un tramo, ese tramo sigue siendo Hora normal sin concepto adicional: no requiere revisión y no genera una nueva alerta `SEGMENTO_SIN_CLASIFICAR`. El estado interno `SIN_CONCEPTO_COMPATIBLE` permanece temporalmente como metadata neutral por compatibilidad; las alertas históricas siguen siendo legibles. Motor A aporta evidencia técnica y no determina totales pagables; Motor B continúa siendo el dueño de `HourConceptBreakdown`.

### Elegibilidad automática de conceptos (Etapa 15M.7B)

Motor A y Motor B comparten la misma semántica de elegibilidad automática: concepto habilitado al empleado, activo, no eliminado, `loadMode = AUTOMATIC | BOTH` y regla activa. Un concepto `MANUAL` nunca se presenta como detección automática, aunque exista una regla histórica activa; sigue disponible exclusivamente para su flujo manual. `BOTH` conserva ambos flujos. Los `TimeSegment` históricos no se migran.

Centro de costo can be displayed as information or secondary filter, but it must not be the main axis of the loading process.

Working hour records must be prepared for future BioTime integration. The official functional model is described in "Modelo oficial de Conceptos Horarios" below: Horas base is always the base grid; within-the-workday concepts classify part of it, and additive concepts (worked time outside the fichada) increase the real worked total.

Each time entry should support:

* employeeId
* date
* startTime
* endTime
* totalMinutes
* hourType
* source: MANUAL | BIOTIME | CORRECTION_MANUAL | IMPORTED
* status
* observation
* createdBy
* updatedBy
* sourceEventIds if applicable in the future

The current persisted/API shape may still express the previous per-concept classification model. That is implementation debt, not the business rule to preserve. See "Modelo oficial de Conceptos Horarios" below and `docs/decisions/CONCEPTOS_HORARIOS_ADITIVOS.md`.

**Monthly closure integrity:** `MonthlyTimeClosure` has the operational states `ABIERTO` and `CERRADO`. Any N1/N2/N3 with employee scope can close directly; open or incomplete shifts started in the period (`ABIERTO`, or unreviewed `FALTA_SALIDA`/`FALTA_INGRESO`/`INVALIDO`), unfinished clock post-processing, undecided manual-vs-clock conflicts and novelty coverage reviews block consolidation, and the error names employee, date and cause. Observation reviews, inactivity (no-record) incidents and other shift alerts are informational and do not block. `CERRADO` blocks all normal changes for every role until an authorized user reopens it with a mandatory audited reason. Reopening an exported month requires explicit acknowledgement and never modifies immutable export batches.

**Definitive export requires an approved closure (Etapa 15E.2, `docs/decisions/TIME_EXPORT_CLOSURE_GATE_15E2.md`):** `GET /time-entries/export(.csv)` — the export used for liquidación — only produces a file when every employee it would include has a `MonthlyTimeClosure` in `APROBADO` for that period; otherwise it rejects the whole request (`409 MONTHLY_CLOSURE_NOT_APPROVED`), never a partial file. The existing `includeInReview=true` query param is the preview path (includes `EN_REVISION` rows too) and is exempt from this gate; its response is explicitly marked `definitive: false`. Finnegans export (`/finnegans-export/*`) only exports novedades, never hours; since the Etapa 15L.3A below it has its own, separate monthly-closure gate (own error codes, own preview/definitive contract) — this rule (15E.2's) still does not apply there.

**Panel de revisión visual previo al cierre (Etapa 15K, `docs/decisions/MONTHLY_CLOSURE_REVIEW_PANEL_15K.md`):** `MonthlyClosuresPage.tsx` (`/cierres`) agrega una acción "Revisar horas" por fila, para los 3 niveles, que abre un panel read-only (`MonthlyClosureReviewPanel` + `MonthlyHoursReviewGrid`, ambos en `frontend/src/components/hours/`) con KPIs (total trabajado, equivalencia para liquidación si aplica, incidencias y novedades del período; desde 2026-10-02 también la composición del período, ver `docs/decisions/WORKED_TIME_ACCOUNTING_MODEL.md`) y la grilla mensual del legajo — misma fuente (`GET /employees/:id/time-grid`, carga lazy sólo al seleccionar un empleado) y mismos helpers que `EmployeeHoursPage.tsx`, que no se modificó. El panel es puramente informativo: no agrega ningún bloqueo ni acción de cierre nueva — enviar/aprobar/devolver siguen siendo exactamente las mismas acciones de antes de esta etapa.

**Retiro controlado de campos legacy en Tipos de Novedad (Etapa 15L.6, `docs/decisions/NOVELTY_TYPE_LEGACY_REMOVAL_15L6.md`):** las etapas 15L.2A/B/C dejaron el modelo nuevo de `NoveltyType` (`timeEntryBehavior`/`allowsDateRange`/`finnegansValueUnit`/`finnegansRequiresValidity`) conviviendo con los campos legacy que reemplazaba, sincronizados por compatibilidad (`noveltyTypes.sync.ts`). Auditados uno por uno contra consumidores reales, se confirmó que ninguno tenía ya lectura productiva propia — se eliminaron `origin`, `allowsDateTo`, `hasValidity`, `blocksTimeEntry`, `setsWorkedHoursToZero`, `timeImpact` (campos y el enum `NoveltyTimeImpact`), y `noveltyTypes.sync.ts` completo (dead code sin nada más que sincronizar). `timeImpact="REGISTRA_HORAS_NO_TRABAJADAS"` se confirmó redundante con `allowsHours=true` en el único `NoveltyType` real que lo usaba — se eliminó la rama de UI (`NoveltyModal.tsx`/`EmployeeHoursPage.tsx`) sin inventar ningún reemplazo. `FinnegansNoveltyLink` (relación 1:N) se migró a 1:1 físico (`NoveltyType.finnegansCode`/`finnegansName`, mismo patrón que `finnegansValueUnit`/`finnegansRequiresValidity`) tras confirmar con datos reales que ningún tipo tenía más de un vínculo activo — la tabla se eliminó junto con `finnegansExport.principalLink.ts` (dead code). También se eliminaron, auditados como sin consumidor real: `Novelty.affectsSettlement` (frontend, alias puro de `exportsToFinnegans`) y `NoveltyType.history`/`NoveltyTypeHistoryRecord` (placeholder hardcodeado a `[]` desde 15L.2B, sin endpoint ni UI). Migración de Prisma generada pero no aplicada (mismo motivo que 15L.2A/15L.4: única base Neon real disponible) — copia primero el vínculo principal de cada tipo a las columnas nuevas antes de eliminar la tabla.

**Normalización de cantidades en Novedades — `quantityDays`/`quantityHours` (Etapa 15L.5, `docs/decisions/NOVELTY_QUANTITY_SEMANTICS_15L5.md`):** el backend pasa a ser la única autoridad de `quantityDays` — antes se calculaba en el frontend (`NoveltyModal.tsx`/`EmployeeHoursPage.tsx`, lógica duplicada) recortando el conteo al mes de `fromDate` (`30/07→02/08` daba `2` en vez de `4`). Nuevo helper compartido `calendarDaysInclusive` (`backend/src/shared/datetime/argentinaTime.ts`, junto a `periodFromCalendarDate`/`dayOfMonthFromCalendarDate`, mismo criterio de fecha-calendario-ya-normalizada) calcula días calendario inclusivos del rango real completo, sin recortar al mes de exportación (ese período lo sigue decidiendo sólo `fromDate`, 15L.3B.1, sin tocar). `novelties.service.ts::resolveQuantities` ignora y recalcula siempre `quantityDays` cuando `NoveltyType.allowsHours=false` (nunca confía en lo que mande el cliente); `quantityHours` sigue siendo 100% manual cuando `allowsHours=true`. Auditoría confirmó que `quantityDays` tiene un consumidor real fuera de Finnegans (bandeja de pendientes, listado de Novedades) — por eso se calcula siempre que `allowsHours=false`, no sólo cuando `finnegansValueUnit=DAYS`. Nueva validación en `noveltyTypes.service.ts`: `allowsHours=true + finnegansValueUnit=DAYS` queda prohibida (`400 NOVELTY_TYPE_HOURS_DAYS_CONFLICT`) — sin evidencia real de esa combinación y estructuralmente inviable (ese tipo nunca tendría `quantityDays` para exportar). El exportador Finnegans no se tocó — ya leía `quantityDays` tal cual, sólo que ahora ese valor es canónico. Frontend: nuevo `frontend/src/utils/noveltyDateRange.ts` (helper único, ya no duplicado) sólo para previsualización ("Cantidad de días: 4"); el payload de creación ya no manda ningún `quantityDays` calculado.

**Historial, versionado e idempotencia de exportaciones Finnegans (Etapa 15L.4, `docs/decisions/FINNEGANS_EXPORT_HISTORY_IDEMPOTENCY_15L4.md`):** cada exportación definitiva exitosa deja evidencia persistente — nuevos modelos `FinnegansExportBatch` (período, versión correlativa por período con `@@unique([period, version])`, formato, hash SHA-256 del contenido, motivo, `idempotencyKey` única, quién/cuándo, `previousBatchId`) y `FinnegansExportBatchItem` (snapshot de las 7 columnas exportadas como texto congelado, más `employeeName`/`detail` de presentación; `noveltyId` nullable con `onDelete: SetNull` para sobrevivir al hard-delete existente de `Novelty`). El endpoint definitivo pasó de `GET .../novelties` (sin preview) + `GET .../novelties.csv` (ambos retirados, sin caller real) a un único `POST /finnegans-export/novelties/export` (`{period, format, reexportReason?, idempotencyKey}`) — reexportar un período ya exportado es posible sin límite pero siempre explícito (motivo obligatorio, exigido por el backend) y protegido contra duplicados por doble click/retry (`idempotencyKey` única; mismo key devuelve el mismo batch ya creado, sin revalidar ni versionar de nuevo). `GET /finnegans-export/history?period=` y `GET /finnegans-export/history/:batchId` exponen el historial y el detalle con diff (`added`/`removed`/`modified`) contra la versión anterior — sin ids técnicos en ningún texto de presentación. Readiness y cierre mensual (15L.3A) y selección mensual por `fromDate` (15L.3B.1) quedan sin ningún cambio de regla — una reexportación revalida exactamente lo mismo que la primera. Migración de Prisma generada pero no aplicada (mismo motivo que 15L.2A: única base Neon real disponible).

**Propiedad mensual única de novedades en exportación Finnegans (Etapa 15L.3B.1, `docs/decisions/FINNEGANS_EXPORT_MONTHLY_OWNERSHIP_15L3B.md`):** el período de exportación de una novedad se determina exclusivamente por su `fromDate` — `toDate` ya no participa en la selección (`finnegansExport.repository.ts::buildWhere`: `fromDate: { gte, lte }` de los límites del mes, sin ninguna cláusula sobre `toDate`). Una novedad `30/07→02/08` se exporta una única vez, en julio, con el rango real completo (`Fecha desde=30/07`, `Fecha hasta=02/08`, sin recortar); una novedad abierta (`toDate=null`) se exporta una única vez, en el mes de su `fromDate`, sin repetirse en los meses siguientes. Como preview/definitivo/CSV ya compartían una única función de selección (15L.3A), el cambio (un solo archivo) se propaga automáticamente a los tres sin tocar `service.ts`/`controller.ts`. El gate de cierre mensual queda coherente sin ningún cambio de código: sólo se exige el cierre del mes dueño de cada novedad. Hallazgo documentado, no resuelto: el frontend (`NoveltyModal.tsx`/`EmployeeHoursPage.tsx`) ya recorta `quantityDays` al mes de `fromDate` al calcularlo (lógica duplicada, sin validación de backend contra el rango) — deuda técnica para una etapa futura.

**Exportación Finnegans sobre modelo normalizado + gate de cierre mensual (Etapa 15L.3A, `docs/decisions/FINNEGANS_EXPORT_NORMALIZED_15L3A.md`):** `finnegans-export/*` migró de los campos legacy (`hasValidity` OR, `quantityHours→quantityDays→"1"`) a `NoveltyType.finnegansValueUnit`/`finnegansRequiresValidity` (15L.2A), sin ningún `if` por nombre de tipo. `GET /finnegans-export/novelties?period=YYYY-MM&preview=true` sólo informa (nunca exige cierre, nunca audita); sin `preview` (y siempre `.novelties.csv`) es la exportación definitiva: revalida todo, exige que **cada fila** esté lista (vínculo Finnegans activo, unidad de Valor 1, cantidad, vigencia — si no, `409 FINNEGANS_EXPORT_NOT_READY`) y que el `MonthlyTimeClosure` de **cada empleado incluido** (sólo los que tienen alguna novedad candidata, nunca toda la nómina) esté `APROBADO` (si no, `409 FINNEGANS_MONTHLY_CLOSURE_NOT_APPROVED`) — nunca una exportación parcial. La respuesta trae un objeto `readiness` (`ready`/`totalRows`/`readyRows`/`blockedRows`/`reasons` humanos, sin ids) y cada fila un `estado` (sólo para la UI de preview, nunca en el CSV/XLSX). `FinnegansExportPage.tsx` separó preview (carga automática al cambiar de período) de definitivo (sólo al click en "Exportar", siempre vuelve a pedirle el resultado al backend — nunca genera el `.xlsx` con filas de preview ni filtradas por búsqueda). Legacy sin tocar: columnas de `NoveltyType`, `FinnegansNoveltyLink` (sigue 1:N), historial/idempotencia de exportaciones (15L.4). La semántica de solapamiento mensual (mencionada como deuda al cerrar esta etapa) quedó resuelta por la Etapa 15L.3B.1 (bullet de arriba).

**Migración de consumidores al modelo normalizado (Etapa 15L.2C, `docs/decisions/NOVELTY_TYPE_CONSUMER_MIGRATION_15L2C.md`):** `findBlockingNovelty` (`time-entries/timeEntries.repository.ts`) pasó de un OR entre 3 campos legacy a una única condición `noveltyType.timeEntryBehavior === "BLOQUEA_NUEVA_CARGA"`. `noveltyCoversDay`, `attendanceInactivity.service.ts`, `novelties.service.ts` (validaciones de fecha/vigencia) y las pantallas operativas `NoveltyModal.tsx`/`EmployeeHoursPage.tsx` migraron sus lecturas de `allowsDateTo`→`allowsDateRange` y `hasValidity`→`finnegansRequiresValidity`. `origin` se confirmó sin ningún consumidor productivo (antes y después). Quedan deliberadamente sin migrar (documentado, no un olvido): el valor `timeImpact="REGISTRA_HORAS_NO_TRABAJADAS"` (sin equivalente en el enum nuevo de 2 valores) y todo uso de `hasValidity` dentro de `finnegans-export/*` (fuera de alcance). Se eliminó `NoveltyTypeHistoryTab.tsx` (huérfano, sin imports ni tests). Cero columnas de Prisma eliminadas, cero cambios al exportador Finnegans.

**Rediseño frontend de Tipos de Novedad (Etapa 15L.2B, `docs/decisions/NOVELTY_TYPE_FRONTEND_REDESIGN_15L2B.md`):** `/configuracion/tipos-novedades` (creación, detalle y listado) se rediseñó sobre el modelo normalizado de 15L.2A: ya no muestra `origin` ni los 3 campos horarios legacy (usa un único selector "Comportamiento" = `timeEntryBehavior`), la sección Finnegans trabaja con un solo "vínculo principal" (aunque `FinnegansNoveltyLink[]` sigue siendo 1:N sin tocar) con unidad de Valor 1 explícita (`finnegansValueUnit`), y se quitó la pestaña "Historial" (seguía hardcodeada vacía). `NoveltyModal` (creación de novedades) ahora filtra el catálogo por `allowedLoadRoles` del usuario. Cambios de backend mínimos para sostener esto: `exportConcept` deja de ser obligatorio, el enum de colores quedó unificado 1:1 con el frontend, y se agregó una validación de coherencia (`exportsToFinnegans=true` exige vínculo + unidad definida). **Corrección posterior (Etapa 15L.2B.1):** `allowsHours` y `finnegansValueUnit` quedaron desacoplados por completo, en ambas direcciones — `NoveltyModal` decide qué cantidad enviar mirando únicamente `allowsHours` (nunca `finnegansValueUnit`, que sólo es la interpretación de exportación); ver `docs/decisions/NOVELTY_TYPE_FRONTEND_REDESIGN_15L2B.md` §19.

**Normalización aditiva de Tipos de Novedad (Etapa 15L.2A, `docs/decisions/NOVELTY_TYPE_MODEL_NORMALIZATION_15L2A.md`):** `NoveltyType` gana un modelo nuevo, aditivo y sincronizado con el legacy (nunca lo reemplaza todavía): `timeEntryBehavior` (`NO_BLOQUEA`/`BLOQUEA_NUEVA_CARGA`, reemplaza en la práctica a `blocksTimeEntry`/`setsWorkedHoursToZero`/`timeImpact`), `allowsDateRange` (reemplaza `allowsDateTo`), `finnegansRequiresValidity` (reemplaza `hasValidity` a nivel de tipo), `finnegansValueUnit` (`HOURS`/`DAYS`/`UNIT`, nullable — nunca se infiere `DAYS`/`UNIT` sin evidencia) y `notes` (antes se editaba en el frontend y se perdía siempre al guardar; ahora persiste). Un create/update que manda cualquiera de los campos nuevos los trata como fuente de verdad y fuerza los legacy correspondientes a una combinación coherente; uno que sólo manda legacy los sincroniza igual (`noveltyTypes.sync.ts`) — nunca queda una combinación contradictoria, y `setsWorkedHoursToZero` nunca vuelve a escribirse `true` desde código nuevo. `requiresApproval` pasa a tener efecto real en `noveltiesService.create()`: RRHH sigue creando siempre `APROBADO`; para Nivel 2/3, `requiresApproval=false` autoaprueba (antes el campo era decorativo, sólo el rol de RRHH decidía). `quantityHours`/`quantityDays`: se rechaza mandar ambas cantidades a la vez (`NOVELTY_QUANTITY_UNIT_CONFLICT`) — la validación original de esta etapa también rechazaba según `finnegansValueUnit`, pero se quitó en la Etapa 15L.2B.1 por mezclar capacidad operativa con interpretación de exportación (ver `docs/decisions/NOVELTY_TYPE_FRONTEND_REDESIGN_15L2B.md` §19); la capacidad operativa de cargar horas sigue dependiendo únicamente de `allowsHours` (`NOVELTY_HOURS_NOT_ALLOWED`, sin cambios). `NoveltyType.code` puede omitirse en `POST /novelty-types` — el backend genera el próximo correlativo con reintento ante colisión de concurrencia (antes sólo lo calculaba el frontend). Nada de esto tocó `TimeEntry`, `MonthlyTimeClosure`, la exportación Finnegans ni la relación 1:N con `FinnegansNoveltyLink` — quedan exactamente igual, ver el documento de decisión para el detalle completo y lo que queda pendiente para 15L.2B.

### 8. Control de Asistencia / Future BioTime Integration

The system may later integrate with BioTime/ZKTeco or another biometric attendance system.

The current frontend must be prepared conceptually for this future flow:

Biometric device → BioTime → API → attendance events → daily attendance → reviewed time entries.

The system itself must not perform biometric recognition.

Future data model concepts:

* attendance_devices
* biometric_enrollments
* attendance_events
* daily_attendance
* attendance_exceptions

Manual working hour entry must remain possible even after future integration.

### 9. Novedades / Ausentismo

Novedades must always be linked to an existing employee.

Must support:

* Tipo de novedad
* Fecha desde
* Fecha hasta
* Cantidad
* Motivo
* Observación
* Impacta liquidación
* Estado

Novedades must be visible from:

* Employee detail
* Dashboard
* Working hour review
* Event history
* Audit

### 10. Transporte

Transport information must be linked to the employee file.

Must include:

* Uses company transport
* Origin locality/city
* Route
* Observations
* Effective date
* Reason for change

Transport must be handled as a block with history, not as isolated field history.

Transport data must feed dashboard indicators and reports.

### 11. Gestión Documental

Documents must be linked to employeeId.

Must support:

* Document type
* Document name
* Upload file (real storage backend: Google Drive/Cloudinary/local — see `docs/BACKEND_API_CONTRACTS.md` → Documentos/Storage)
* Expiration date if applicable
* Status
* Observations

Documents must appear in:

* Employee file
* Dashboard alerts
* Event history
* Audit

### 12. Organigramas

Organization charts must read employees from Legajos.

They must not use duplicated or hardcoded employees.

There must be two conceptual views:

1. Functional organization chart based on direct manager.
2. Category-based organization chart.

Hierarchy must come from the employee's direct manager. As implemented, that is `EmployeeAssignment` rows of type `DIRECT_MANAGER`, stored by `personName`. There are no `directManagerId`/`directManagerName` fields. When an employee has several direct managers, the functional view uses the first one. That treatment must not change silently.

It must not use working hour responsible as hierarchy. The category-based view is a salary view. It does not replace the real hierarchy. Under the reorganization (implemented), the functional view keeps the direct-manager hierarchy; the position's organizational scope does not replace it (see `docs/decisions/ORG_LOCATION_REORGANIZATION.md` §3.4).

Category-based layout must use:

1. Categoría interna
2. Categoría de recibo
3. Sin categoría

### 13. Auditoría / Historial

Every important change must generate audit/history when applicable.

Must support:

* Alta/Baja laboral
* Labor data changes
* Address changes
* Direct manager changes
* Working hour responsible changes
* Transport changes
* Hour configuration changes
* Novedades
* Documents
* Manual corrections

Domicilio must be handled as a single block history, not field-by-field.

### Modules implemented since this list was written

The backend has 25 modules under `backend/src/modules`. The following exist and are in production use but were missing from the numbered list above — check `backend/src/modules/<name>` and `docs/BACKEND_API_CONTRACTS.md` before assuming a module doesn't exist:

* **shifts** (`shiftTemplate`, `shiftAssignment`, `shiftAlert`) — turnos: plantillas de turno, asignación a empleados, alertas de jornada abierta/vencida. Added 2026-07-23.
* **work-regimes** (`WorkRegime`, `EmployeeWorkRegime`) — régimen laboral configurable por RRHH (turno obligatorio/flexible/sin turno; rollover automático o alerta crítica ante jornada abierta excedida) y su asignación a empleados con vigencia histórica. Instancias como Cosecha/Riego/Campaña son datos, no código. Added 2026-08-19.
* **workforce-management** — reglas de horas dobles, cierres mensuales, notificaciones internas del sistema.
* **finnegans-export** — exportación de novedades (nunca horas/liquidación) al sistema externo Finnegans; preview vs. definitivo con gate de cierre mensual propio (Etapa 15L.3A; retirado en FN6, `docs/plans/FINNEGANS_NOVELTIES_INTEGRATION_PLAN.md` §24: el cierre `CERRADO` sólo fija la configuración congelada), selección mensual única por `fromDate` (Etapa 15L.3B.1), historial/versionado/idempotencia de exportaciones definitivas (Etapa 15L.4); desde la etapa 9 del motor de cobertura, los tipos con cobertura exportan desde la cobertura diaria y se dividen por mes, con la configuración congelada en el cierre (`docs/decisions/NOVELTY_COVERAGE_ENGINE.md` §16).
* **audit-parameters** — configuración de qué se audita/notifica/retiene (nota: hoy es solo configuración, no controla aún el pipeline real de auditoría).
* **salary-categories**, **hour-concepts**, **novelty-types**, **document-categories** — catálogos configurables reales (tablas, no enums) que alimentan Legajos/Novedades/Documentación.
* **storage** — capa de almacenamiento de archivos (Google Drive/Cloudinary/local) compartida por documentos y evidencia fotográfica del fichador.
* **health** — endpoint de healthcheck.
* **dashboard** — métricas agregadas del home.
* **labor-history** — módulo interno, sin rutas HTTP, que registra y consulta por fecha las vigencias de puesto, centro de costo, sector legado, empresas empleadoras y alcance del puesto para el motor de horas especiales (A7/D-5).
* **clock** — capa de transporte del fichador (F7 del plan del fichador standalone): namespace del dispositivo `/api/clock/*` (enrolamiento de `clock-devices` + rutas operativas, fichadas `KIOSK`); desde F11 es el único: el alias legacy `/time-entries/clock/*` se retiró (404). Sin servicio propio: el núcleo de la fichada sigue en `time-entries`. Added 2026-10-13.
* **employee-day-offs** (`EmployeeDayOff`) — franco por empleado y fecha: esa persona no tiene obligación de trabajar esa fecha operativa. Anula la obligación (`resolveWorkObligationCandidates`: sin falta de ingreso ni "Sin actividad registrada"), sus horas automáticas de fichador no computan (lo cargado o corregido por una persona sí), la fichada nunca se bloquea y genera la alerta `ACTIVIDAD_EN_FRANCO` para revisión. "Gestionar francos" vive en Carga de horas. Ver `docs/decisions/EMPLOYEE_DAY_OFF.md`. Added 2026-11-03 (migración no aplicada todavía en staging/demo/producción).
* **Fichada sobre horas cargadas a mano** (`time-entries`): una salida del fichador nunca se rechaza ni modifica horas fijadas por una persona; si la fecha ya tenía carga manual, la jornada queda en revisión (`ShiftAlert` `ACTIVIDAD_SOBRE_CARGA_MANUAL`), computan las horas manuales y un responsable decide en Carga de horas "Mantener carga manual" o "Usar horas fichadas". Ver `docs/decisions/MANUAL_HOURS_VS_CLOCK_PUNCH.md`. Added 2026-11-03 (migración de enum no aplicada todavía fuera de PostgreSQL local).
* **clock-devices** — identidad individual de los dispositivos de fichada (`ClockDevice`): enrolamiento por código, aprobación/revocación RRHH y el middleware `requireClockDevice`. Desde F9 también hace la operación de los equipos: presencia como última actividad autenticada (`lastSeenAt`; desde 2026-12 sin conectividad derivada y con `POST /api/clock/heartbeat` conservado sólo por compatibilidad, ver `docs/decisions/DEVICE_IDLE_PRESENCE.md`), edición RRHH de nombre y establecimiento (`PATCH /api/clock-devices/:id`) y limpieza automática de solicitudes `PENDING` abandonadas. Desde 2026-10-26 también da el acceso de mantenimiento: código temporal de RRHH (`POST /api/clock-devices/:id/maintenance-code`) y sesión corta del fichador (`/api/clock/maintenance/session`); ver `docs/decisions/FICHADOR_MAINTENANCE_MODE.md`.

## Main business rules

* Legajos/Personas is the central module of the system.
* Main modules must feed secondary modules.
* Components must not invent data if the data already belongs to another module.
* No duplicated mock data inside visual components.
* Selectable business data must come from centralized mock services.
* Employee status is calculated from labor movements.
* Alta/Baja laboral is one business block.
* Domicilio is one business block.
* Encargado directo and Responsable de carga horaria are different concepts.
* `User.role` is the only source of truth for a user's real role/level; the Responsable de carga horaria assignment does not redefine or duplicate it (no editable role selector in that modal — fixed 2026-09-15, see `docs/BACKEND_API_CONTRACTS.md` "Responsables / asignaciones").
* Carga horaria is employee-based, not cost-center-based.
* Centro de costo is structural/reporting information, not the main access rule for time entry.
* Dashboard indicators are calculated by the backend (`GET /dashboard`) from real Prisma queries, cached briefly (see `docs/CACHING_STRATEGY.md`).
* The system already has a real backend/API; do not build new frontend-only mock flows for functionality the backend already implements.
* Do not add a new `*MockService.ts` without first checking whether a real `*ApiService.ts` under `frontend/src/services/api` already covers it.

## Modelo oficial de Conceptos Horarios

This section is the primary source of truth for working-hour concepts. If another document, an API contract, the current UI, or the current persistence model conflicts with it, this business decision prevails for future design and implementation. Existing behavior will be corrected incrementally; this documentation update does not claim that the application already complies.

### Horas base (Hora normal / NORMAL_BASE): jornada registrada obligatoria

* Every employee always has Horas base (`HourConcept.systemRole = NORMAL_BASE`); it is not optional and is not enabled through the employee file.
* Horas base is the real registered workday (fichador or manual load for clock failures or authorized adjustments). It is persisted as-is (`TimeEntry.hours`) and is never rewritten to subtract concepts.
* In the UI it is labelled "Horas base". "Horas normales" means the derived residual: Horas base minus the time classified by concepts inside the workday.

### Conceptos horarios adicionales: tratamiento explícito (`HourConcept.workTreatment`)

Since 2026-10-02 (`docs/decisions/WORKED_TIME_ACCOUNTING_MODEL.md`, which replaces the earlier rule "concepts never increase the worked total"):

* `WITHIN_BASE` ("Dentro de la jornada", e.g. Sereno): classifies minutes already contained in Horas base. It does not increase the worked total; it reduces Horas normales residuales. It cannot be loaded on a day without Horas base, and its coverage cannot exceed the base.
* `ADDITIVE_TO_WORKED_TOTAL` ("Horas adicionales", e.g. Colectivo, Camioneta): worked time outside the fichada. It increases the worked total and is never subtracted from the base.
* `loadMode` (Manual / Automático / Manual y automático) describes how a concept is loaded, never whether it adds to the total.
* Each additional concept is enabled per employee from the legajo. Only enabled concepts appear or can be loaded for that employee.

Formulas (single implementation: `backend/src/modules/time-entries/workedTimeAccounting.ts`):

* Total worked = Horas base + additive concepts (never + within-base concepts).
* Horas normales = max(0, Horas base − union coverage of within-base concepts).
* Settlement equivalent = Horas normales × multiplier + each concept × its own multiplier.

Example: base 8 h, Sereno 3 h, Colectivo 1 h gives `Horas normales 5 + Sereno 3 + Colectivo 1 = 9 h` real. On a Sunday ×2 the settlement equivalent is `10 + 6 + 2 = 18 h`.

### Modos de carga y reglas automáticas

Every additional concept must support one of these loading modes:

* Manual.
* Automático.
* Manual y automático.

Automatic concepts are derived from fichadas using an active/inactive time rule with hora desde, hora hasta and cruza medianoche, and they persist the real covered interval. Sereno is a typical within-the-workday case. Colectivo and Camioneta are typical manual additive cases: RRHH loads them in the grid. They never create a TimeEntry, but they do increase the worked total.

The fichador records the real worked interval in Horas base. Active automatic rules may additionally derive one or more concept breakdowns from that same interval. Within-base concepts may overlap each other, but an overlapping minute is subtracted from Horas normales only once (union coverage).

### Impacto en legajo, grilla, liquidación y cierres

* Legajo enables only additional concepts; Horas normales is always available by default.
* The grid always displays Horas normales plus the additional concepts enabled for that employee.
* Grid, summaries, review inbox, exports, monthly closure snapshots and the dashboard all read the same accounting projection: total worked = Horas base + additive concepts, with the settlement equivalent built from non-duplicated categories. No consumer re-implements the formula.
* Novedades remain separate employee/day-or-period events; they are not hour concepts.

### Modelo anterior de prioridad/exclusividad queda deprecado

The existing `priority` field and any rule where one concept “wins” a time overlap belong to the previous exclusive-classification model. They are deprecated and pending future removal. `countsAsWorked` must not be used to decide whether a concept adds to the real worked total; `workTreatment` is the only source for that. `hourConceptId` and `TimeSegment` may remain as current implementation details, but must not be interpreted as proof that a work interval can belong to only one concept.

Until the staged redesign is implemented, current backend, frontend, schema, migrations and historical technical documents may still reflect exclusive classification. Do not extend that behavior as if it were the target model. The migration path and compatibility decisions are recorded in `docs/decisions/CONCEPTOS_HORARIOS_ADITIVOS.md`.

**Etapa 15I update (`docs/decisions/ENABLED_HOUR_CONCEPT_CLASSIFICATION_15I.md`):** the legacy `TimeSegment` classifier (`hourConceptClassification.ts`) now only evaluates `HourConceptRule`s for concepts the employee actually has enabled (`classifySegmentsForEmployee`, `timeEntries.service.ts`, filters `activeRules` by `enabledHourConceptIds` before classifying) — working a night schedule no longer classifies a segment as an unassigned additional concept (e.g. Sereno) just because a matching rule exists somewhere in the system for a different population. Hora normal remains the universal fallback; `CONCEPTO_NO_HABILITADO` is unreachable through this path now and only remains as a defensive/legacy branch. This closes part of the exclusive-classification gap for `TimeSegment` specifically — `priority`, the "winning" concept semantics and the rest of the deprecated model described above are still present exactly as documented.

**Etapa 15M.2 update (`docs/decisions/ATTENDANCE_AUTO_BREAKDOWN_SYNC_15M2.md`):** closing a real `WorkShift` (fichador exit or an admin close/create) now automatically regenerates that employee/period's `HourConceptBreakdown` (`AUTOMATIC`/`BOTH`) — before this stage, the additive generator (`automaticHourConceptBreakdownsService`) had no real caller outside an explicit admin endpoint that, since Etapa 6L.4, did not even have a UI button left calling it; a correctly-closed shift could show up right in Asistencia (`TimeSegment`) while never appearing in the monthly hours grid. The engine itself, its eligibility rules (`HourConcept.loadMode`) and its idempotent replace-by-period persistence did not change; only the missing trigger was added, isolated so a Motor B failure (including a locked `MonthlyTimeClosure`) never reverts or blocks an already-persisted punch/close. The Motor A/`loadMode` gap described by that historical stage was closed in 15M.7B (`docs/decisions/MOTOR_A_LOAD_MODE_ALIGNMENT_15M7B.md`). The separate remaining gap is that a late punch can still update Hora normal on an already-closed period while its automatic breakdown stays stale until the closure reopens or a manual recalculation runs.

**Etapa 15M.3 update (`docs/decisions/ATTENDANCE_TIME_GRID_REAL_DATA_FIX_15M3.md`):** confirmed with a real, anonymized production case (read-only query against the Neon database) that Hora normal itself (`TimeEntry` `NORMAL_BASE`), not just the additive breakdown, could silently lose real minutes — a shift classified by Motor A into more than one `TimeSegment` of the same calendar date (e.g. because an `AUTOMATIC` additional concept's rule only covers part of the shift) had each segment overwrite the same stale in-memory snapshot inside `closeOpenWorkShift` instead of accumulating on top of the previous segment's write, so only the last segment's minutes (plus whatever existed before that call) survived. Root-caused to a specific commit (`d47dcdd`, 2026-09-02, "optimize closeOpenWorkShift transaction to prevent timeout errors", Etapa 13F) that replaced a fresh per-segment lookup with a single pre-loop snapshot for performance — confirming the regression was real and dated, not a `hours`/`totalMinutes` rounding issue and not a divergence between `GET /time-entries/period-employees` and `GET /employees/:id/time-grid` (both read the exact same `TimeEntry` rows with the exact same status/systemRole filter). Fixed by grouping segments by calendar date before writing `TimeEntry`, so exactly one row gets created/updated per date regardless of how many segments Motor A produced for it. The pre-existing, already-corrupted historical rows this left behind were diagnosed and partially repaired in Etapa 15M.4 (see below) — no longer purely a proposed backfill.

**Etapa 15M.4 update (`docs/decisions/ATTENDANCE_NORMAL_HOURS_RECONCILIATION_15M4.md`):** built a read-only-by-default reconciliation tool (`backend/scripts/reconcile-normal-hours.ts` + `backend/src/modules/time-entries/normalHoursReconciliation.*`) that recomputes each employee/date's real `TimeEntry` `NORMAL_BASE` total from `WorkShift`(`PROCESADO`)/`TimeSegment` — the only trustworthy source, since the corrupted `TimeEntry` rows can't be used to fix themselves — classifies every date (`OK`/`MISSING_TIME_ENTRY`/`UNDERCOUNT`/`OVERCOUNT`/`DUPLICATE`/`MIXED_STATUS`/`LEGACY_INCONSISTENT`), and only writes in an explicit `--mode=repair` (default is always `--mode=dry-run`, gated further by `APP_ENV=staging`). A global dry-run over September 2026 found the Etapa 13F regression was systemic (10 employees active that period, 12 of 26 employee-dates inconsistent); with the user's explicit approval after reviewing that dry-run, only legajo 30's three affected dates were actually repaired (duplicates consolidated into one canonical row with the extra row's minutes zeroed out rather than deleted — audited, never a hard delete; Motor B re-run automatically afterward to regenerate that employee/period's additive breakdown). The other employees the dry-run flagged were deliberately left untouched, pending a separate, explicitly-approved repair pass.

**Etapa 15M.4B update (same decision doc):** that separate pass ran next — a fresh global dry-run (never trusting the prior one) reconfirmed legajo 30 fully `OK` and found 9 remaining employee-dates across legajos 09/10/27/29/32 (2 `UNDERCOUNT`, 1 `OVERCOUNT`, 6 `DUPLICATE`). Using the same tool with no redesign and no policy change, `--mode=repair --period=2026-09` (no legajo filter, letting the tool's own dry-run decide scope) repaired all 9 in their own per-employee-date transactions — 0 errors, 0 rows hard-deleted, Motor B regenerated for all 5 affected employees, and a final dry-run came back with **0 inconsistencies of any kind across all 26 active employee-dates in September 2026**, with legajo 30 unchanged (16/09 still exactly 250 min).

**Etapa 15M.5 update (`docs/decisions/HUMAN_DURATION_FORMAT_15M5.md`):** separately from the 13F/15M.x data-correctness chain above, Gestión Horaria's UI (`HoursPage.tsx`, `EmployeeHoursPage.tsx`, `MonthlyHoursReviewGrid.tsx`, `MonthlyClosureReviewPanel.tsx`) and the dashboard's "Horas cargadas" KPI displayed every duration as a raw decimal-hours string (`formatHours`, just `.toFixed(2)`) — a reconciled, perfectly correct 141-minute shift (legajo 29, or legajo 30's 250 minutes from 15M.4) still rendered as `"2.35 h"`/`"4.17 h"`, which reads as "2 hours 35" but is mathematically 2h21min (`0.35 × 60 = 21`, not 35). Asistencia (`AttendancePage.tsx`) already had its own correct minutes-based formatter; this stage promoted a single canonical one (`formatDurationMinutes`, `frontend/src/utils/hours.ts`) that both screens now share, migrated every duration display in Carga Horaria and the dashboard KPI to it (preferring an already-available minutes field over converting from decimal wherever one exists), and deleted `formatHours` once it had zero remaining callers. Pure frontend/display-only — no backend endpoint, `TimeEntry`, `WorkShift`, `TimeSegment`, Motor A/B, export file (CSV/XLSX) or Finnegans logic changed; only how an already-correct number gets shown to a human.

**Etapa 15M.9 update:** monthly concept grids are explicitly treated as
high-density surfaces. They render the same real minute values through
`formatCompactDurationMinutes` (`10h 43m`, never decimal hours), keep each day
at 88 px on desktop, expose horizontal scrolling, and pin the concept column
while scrolling. Normal surfaces and KPI continue using the long formatter.

## Tech stack

Frontend:

* React 18 + TypeScript + Vite + react-router-dom.
* No global state library — a single `AuthContext` plus page-local state.
* `frontend/src/services/api/*ApiService.ts` are the real data layer (calls the backend over HTTP).
* `frontend/src/services/cache` implements a stale-while-revalidate cache (LRU memory + IndexedDB) used by most API services.
* Route-level code splitting (`React.lazy`) for every page; heavy libs (`xlsx`, `leaflet`/`react-leaflet`) are dynamically imported only where used. Since F6 the admin app no longer ships MediaPipe nor any punch code, and since F11 it has no `/fichador` route at all.

Fichador standalone (`fichador/`, since F1 of `docs/decisions/FICHADOR_STANDALONE_PWA_PLAN.md`):

* Separate React 18 + TypeScript + Vite app with its own `package.json`/lockfile (no workspaces), port 5175. Only the time clock: no router, no `AuthContext`/JWT, no admin modules — enforced at build time by `fichador/scripts/check-bundle-isolation.mjs`.
* Four operational endpoints, each authenticated since F6 with the device's own `ClockDevice` credential (`Authorization: ClockDevice <id>.<secret>`, kept in IndexedDB); only `ACTIVE` devices operate. There is no shared kiosk token anymore. Since F7 the backend serves them under `/api/clock/*` (punches recorded as `KIOSK`); since F8 the PWA calls only `/api/clock/*` (enforced by its bundle check); F11 retired the deprecated alias `/time-entries/clock/*` (now 404; `PUBLIC_CLOCK_PHOTO` remains as a historical source) and the admin `/fichador` page.
* Punch cooldown since F7: two **different** punches (different `requestId`) of the same employee within `CLOCK_PUNCH_COOLDOWN_SECONDS` (default 60, server clock, any device, either namespace) get `409 CLOCK_PUNCH_COOLDOWN` with `retryAfterSeconds`; a retry of the same `requestId` is resolved by idempotency first and never hits the cooldown, and since F7.1 it returns the same `retryAfterSeconds` as the original response (stored in the attempt). A per-employee non-blocking advisory lock inside the write transaction makes it race-proof.
* Source semantics (F7.1): `AttendancePunch.source` is the channel of each punch, `WorkShift.source` the channel that opened the shift (never rewritten), and `TimeEntry.source` always the shift's source — so a shift opened through the legacy alias and closed through `/api/clock` keeps `PUBLIC_CLOCK_PHOTO` for the shift and its hours, with a `KIOSK` exit punch.
* Punch flow since F8 (`fichador/src/features/punch/punchSubmission.ts`, plan §27):
  * One `requestId` per intent. An uncertain result (no response, client timeout, a 5xx without a `CLOCK_*` code, or `PROCESSING`) is recovered through `GET /api/clock/attempts/:requestId` with that same id. Two consecutive `404`s resend the identical POST, at most 3 times. When the ~45 s budget runs out the result is "not confirmed": the kiosk is freed and the employee status is refreshed.
  * Cooldown is shown with a local countdown from the original `retryAfterSeconds`. If it is missing (pre-F7.1 attempt, outdated backend), a short local fallback of 5 s applies (F8.1); a valid `0` is respected.
  * Success shows the server time (`HH:mm`, Argentina) and the kiosk returns to idle after 3.5 s.
  * No offline punches: no camera and no request without a connection.
* Idle presence since 2026-12 (`docs/decisions/DEVICE_IDLE_PRESENCE.md`; replaces the F9 heartbeat of plan §28):
  * An `ACTIVE` kiosk sends no periodic request: no heartbeat (the hook and client method were removed; the bundle check forbids `/clock/heartbeat`). Traffic comes only from real activity, always authenticated. The backend keeps `POST /api/clock/heartbeat` for older kiosks; removing it is blocked until the whole fleet is verified.
  * `lastSeenAt` is the last authenticated activity (status, operational and maintenance routes), not a current connection. Admin **Dispositivos de fichada** shows "Autorización" and "Última actividad autenticada" separately and never says "En línea"; the backend no longer returns `connectivity`.
  * The admin list loads on open, once when the page becomes visible again, with "Actualizar" and after each mutation; it has no interval. RRHH can rename a device and change its establishment, which is physical metadata and never restricts which employees can punch on it.
  * A revocation takes effect on the kiosk's next request (`403`, session closed, Gate blocked); an idle revoked kiosk may keep showing the clock until then.
  * Cold-start reads: 90 s budget for the search and the initial device check, bounded retries only for fast transient search failures, stale searches aborted, and an informative notice after 4 s.
  * Asistencia shows kiosk punches as "Kiosco · <current device name>".
* Hardening since F11 (plan §30):
  * Only `/api/clock/*`: the legacy alias `/time-entries/clock/*` answers 404; the admin has no `/fichador`.
  * Request bodies: 1 MiB global; `photo-punch` (6 MiB), employee documents and novelties with a document (36 MiB) parse their body only after their guards; oversized or malformed bodies get 413/400, never 500 (`backend/src/shared/http/bodyLimits.ts`).
  * The fichador CSP is enforced (`_headers` and `vite preview`), validated with the real build and MediaPipe in Chromium; physical Safari/Chrome coverage is deferred to the F12 device matrix in public staging.
  * The punch `AuditLog` is written inside the punch transaction: a confirmed punch always has its audit, and an audit failure rolls the punch back (503, attempt `FAILED`).
  * Deferred with evidence: dropping `AttendancePunch.kioskId` (needs an authorized migration), a non-extractable signing key for devices (protocol change) and a shared rate-limit store (only needed with more than one backend instance).
* Kiosk operation since F10 (plan §29), fichador only:
  * Screen kept awake: `useClockWakeLock` runs while the device is `ACTIVE`, its session is open and the page is visible. It is best-effort: without the API it does nothing and it never loops.
  * The camera still opens per punch, never all day. On confirm, the captured photo stays frozen on screen (in memory only) while the punch is sent and recovered, and the camera is already off. Recovery never reopens the camera or creates a new `requestId`.
  * Going to the background with the camera open stops it and discards the intent. The kiosk then shows "La cámara se pausó…" and never reopens the camera by itself.
  * The primary action follows the employee status: ingreso, salida with an open shift, or "nuevo ingreso" with an expired one. "Actualizar estado" is a refresh icon.
  * The setup screen guides installation before pairing, with iOS "Agregar a pantalla de inicio" steps only on iOS. It also has a short "Cómo dejar este equipo listo" checklist; Acceso guiado is explained there as a usage aid, not security. No credential is ever transferred between the browser and the installed app.
  * F12-local closed in PASS on Mac. Physical device compatibility is deliberately deferred to public staging and will cover the hardware actually selected (candidate matrix: iPadOS and Android; iPhone only if applicable).
* Device maintenance mode (2026-10-26, `docs/decisions/FICHADOR_MAINTENANCE_MODE.md`, `fichador/src/features/maintenance/`):
  * RRHH generates a temporary code per `ACTIVE` device in Admin → Dispositivos de fichada: 6 digits, 5 minutes, single use, bound to that device. There is no master PIN anywhere.
  * On the kiosk, a 5-second long press on the "Fichador de personal" heading opens "Acceso de mantenimiento". The code buys a 10-minute maintenance session: a separate token, kept only in memory, sent next to the device credential.
  * While the session is open it replaces the fichador with diagnostics plus "Volver al fichador", "Recargar aplicación" and "Reconfigurar dispositivo". Reconfigure clears only the local identity, behind a typed confirmation.
  * Revocation still happens only in Admin and closes maintenance mode too.
  * The OS kiosk lock (Android lock task, Apple Guided Access or Single App Mode, ChromeOS kiosk) is a separate layer, documented and not yet validated in `docs/fichador-kiosk/`.
* Installable PWA since F3 (`vite-plugin-pwa`): precached app shell, self-hosted MediaPipe (SIMD WASM + model) and Inter, so it opens and runs the face detector offline; the API is never cached and punches require the backend. Updates apply automatically only while the kiosk is idle.
* Enrolamiento since F5: explicit setup, `{id, secret}` in IndexedDB, pairing code only in memory, pending approval check every 7.5 seconds only during a 10-minute window from the code's generation or renewal (then «Consultar aprobación» on demand; since 2026-12) and an UX gate for `PENDING`/`REVOKED`. Since F6 the gate opens an in-memory device session only on `ACTIVE`; every operational request carries `Authorization: ClockDevice …` (`fichador/src/services/api/clockDeviceSession.ts`), and a `401`/`403` device rejection mid-session closes the fichador immediately (revoked → "deshabilitado por RRHH", lost credential → reconfigure with confirmation). Operational policy prefers installed standalone mode (since F10 the setup screen guides it); browser mode remains available for local development.

Backend:

* Node.js + Express + TypeScript, under `backend/src`.
* Modular monolith: 25 modules under `backend/src/modules`, each generally following controller → service → repository → schemas (zod) → routes. `labor-history` is intentionally internal and has no HTTP router: it owns dated engine-scope history used transactionally by `employees`, `positions` and `time-entries`.
* JWT auth (`backend/src/modules/auth`), role/employee-scope authorization enforced server-side (`backend/src/middlewares/authorization.ts` + per-module `employeeAccessWhere`), a generic audit-log helper (`backend/src/modules/audit`), and a shared TTL cache (`backend/src/shared/cache`).

Database:

* PostgreSQL, accessed via Prisma (`backend/prisma/schema.prisma`, 54+ models, 31+ enums).
* Migrations live in `backend/prisma/migrations`; run `npm run prisma:migrate:dev` from `backend/` to apply new ones locally.
* Do not model new persistent business data in frontend TypeScript interfaces/mocks — add it to the Prisma schema and a backend module instead.

Deployment:

* See `docs/DEVOPS_DEPLOYMENT_STANDARDS.md` and `docs/LOCAL_DEVELOPMENT.md` for the current setup.

External services:

* Current phase should avoid production external services.
* Geolocation/address APIs may be prototyped only if explicitly requested.
* Future possible integrations:

  * BioTime/ZKTeco for biometric attendance.
  * Georef Argentina for geographic administrative data.
  * OpenStreetMap/Leaflet for maps.
  * Future payroll/ERP integration.

## Architecture notes

Required principles:

* Components should not own business data directly — fetch through the relevant `*ApiService`.
* Business logic that must always be enforced (validation, permissions, calculations that affect payroll) belongs in the backend; frontend checks are UX-only.
* Types/interfaces must be explicit and reusable.
* Use IDs to connect modules.
* Avoid hardcoded business data inside components.
* Avoid overengineering.
* Reuse an existing shared service/util before writing a new one — grep for the concept first.

Real data services (current, under `frontend/src/services/api`):

* employeeApiService
* positionApiService
* timeEntryApiService
* noveltyApiService
* documentApiService / documentCategoryApiService
* userApiService
* auditApiService
* orgStructureApiService, salaryCategoryApiService, hourConceptApiService, noveltyTypeApiService, shiftAssignmentApiService, and others — one per backend module, see `docs/BACKEND_API_CONTRACTS.md`.

A small number of `*MockService.ts` files remain under `frontend/src/services` (legacy, pre-backend). Before adding a new one, confirm no real `*ApiService` already exists for that data, and confirm the mock you're about to touch isn't dead code (check for real importers first).

## Data model notes

Field-level model shapes are not duplicated here — they drift from the real schema every time it changes (this section previously listed field names that had not matched the real models for several stages). For the authoritative field list of any model (`Employee`, `Position`, `TimeEntry`, `Novelty`, `EmployeeDocument`, `AuditLog`, etc.), read `backend/prisma/schema.prisma` directly; for the request/response shapes exposed over the API, read `docs/BACKEND_API_CONTRACTS.md`. Do not guess a field name from memory or from this file — grep the schema.

A few structural decisions worth knowing before you read the schema:

* **Organizational model in effect** (`docs/decisions/ORG_LOCATION_REORGANIZATION.md`, implemented through M2):
  * Separate Organization (`Company → BusinessUnit → Sector → Area`) and Locations (`Province → Zone → Establishment → EstablishmentUnit`) trees.
  * Position scope via `PositionOrgScope`; employee work locations via `EmployeeWorkLocation`; labor history over time via the `Employee*Period` tables.
  * The employee has no sector of its own: `Employee.sectorId` (and `User.sectorId`, `ClockDevice.sectorId`) were dropped by M2. The employee's companies come from `EmployeeCompany` (employer company, with `isPrimary`).
  * `Position.sectorId` and the other old-chain parent columns survive only as the shape of archived rows.
* Position's salary category is a many-to-many via `PositionSalaryCategory`, not a single field.
* Authorship fields (`createdByUserId`, `approvedByUserId`, `uploadedByUserId`, etc.) are real optional FKs to `User` with `onDelete: SetNull` — see `docs/DATABASE_STANDARDS.md`.
* **Fichador F4/F5:** `ClockDevice` modela la identidad persistente individual con estados `PENDING`/`ACTIVE`/`REVOKED`, hashes de token/pairing, establecimiento opcional (el sector se retiró en M2) y trazabilidad. La migración F4 fue aplicada y verificada sólo en staging. F5 implementa enrolamiento, estado, pairing y administración RRHH; los secretos nunca se guardan en claro. `AttendancePunch.deviceId` y `ClockPunchAttempt.deviceId` siguen nullable y sin escritura histórica; `kioskId` continúa legado. **Desde F6 la autenticación individual es obligatoria en las cuatro rutas de fichada** (sólo `ACTIVE`; `PENDING`/`REVOKED` → 403) y las fichadas/intentos nuevos guardan `deviceId` desde la autenticación; el histórico queda en `NULL`. **Desde F7** las fichadas nuevas por `/api/clock/*` se guardan con `source = KIOSK` (el alias legacy conserva `PUBLIC_CLOCK_PHOTO`; el histórico no se reescribe), hay cooldown entre fichadas distintas del mismo empleado y la auditoría identifica al dispositivo como actor técnico (sin migración). **Desde F9**, también sin migración:
  * la presencia (`lastSeenAt`, IP, user-agent, versión) se actualiza con la actividad autenticada; desde 2026-12 la PWA no envía heartbeat y no hay conectividad derivada (`docs/decisions/DEVICE_IDLE_PRESENCE.md`);
  * RRHH edita nombre y establecimiento de `PENDING`/`ACTIVE` con auditoría (`REVOKED` sigue terminal);
  * el tick de mantenimiento borra `PENDING` abandonados sin historia (> 24 h sin contacto, código vencido, nunca activados), con auditoría;
  * Asistencia trae `device.name` de cada fichada en la misma consulta.
* **Validación F5 staging (2026-10-06):** ciclo real completo sin fichar ni usar empleados; 79 `AttendancePunch`, 24 intentos, 85 horas y 46 jornadas sin cambios. Quedó un único dispositivo `TEST F5 ciclo completo` revocado para conservar su auditoría y 0 pendientes. Migraciones limpias; producción no fue tocada.

## Security rules specific to this project

Current state (backend already enforces this — see `docs/SECURITY_STANDARDS.md`):

* Roles and employee-scope access are enforced server-side (`backend/src/middlewares/authorization.ts` + `employeeAccessWhere` per module), not only hidden in the UI.
* Do not expose sensitive employee data unnecessarily in UI, even though the backend already scopes it.
* The fichador endpoints (`/api/clock/*`; the alias `/time-entries/clock/*` was retired in F11) have no user session: they require an individually authenticated `ClockDevice` in `ACTIVE`, carry per-IP and per-device rate limiters and only expose active employees — see `docs/SECURITY_STANDARDS.md` → "Public clock endpoints" and "Clock device authentication".
* Face-liveness validation on the photo-punch flow is client-reported (MediaPipe in the browser), not a server-side biometric verification — do not treat it as a security control.
* Sensitive changes (employee edits, time-entry corrections, novelty approvals, monthly closures, correction requests, login, permission-denied attempts, document access) go through `auditService.register` — see `backend/src/modules/audit`.
* Employee documents/photos are stored via the storage module (Google Drive/Cloudinary/local) with server-side mime/extension/size validation; do not bypass it with ad-hoc upload handling.
* Biometric data: only face-detection metadata (status/score) and the punch photo evidence itself are stored; no raw biometric templates.

### Deudas deliberadamente pendientes después del saneamiento 2026-08

* Supervisión conserva PII completa por decisión actual; cualquier recorte requiere validar sus pantallas de gestión.
* La evidencia fotográfica de asistencia sigue disponible para Nivel 3 y requiere una decisión específica de producto/seguridad.
* El fichador ya no usa token compartido (retirado en F6): cada request de fichada se autentica y atribuye a su `ClockDevice`. F7 agregó `/api/clock/*`, `source = KIOSK` y el cooldown. F8 pasó la PWA a `/api/clock/*`, con recuperación por el mismo `requestId`, cooldown con cuenta regresiva y confirmación con la hora del servidor. F9 agregó el heartbeat, la conectividad, la gestión operativa de dispositivos y "Kiosco · <dispositivo>" en Asistencia. F10 agregó la operación de kiosco: pantalla encendida, foto congelada durante el envío, pausa de la cámara en segundo plano, jerarquía de acciones y guía de instalación y Acceso guiado. F11 retiró el alias `/time-entries/clock/*` y el `/fichador` del admin, limitó el body por ruta (parseo después de autenticar en foto y documentos), pasó la CSP del fichador a enforced y escribe la auditoría de la fichada en su misma transacción; `AttendancePunch.kioskId`, la clave no exportable y el rate limit compartido quedaron diferidos con su razón. **F12-local cerró en PASS**; la infraestructura LAN quedó técnicamente validada y la compatibilidad física se difirió a public staging hasta elegir el hardware final. F13 sigue siendo rollout a producción y no empezó. Ver `docs/decisions/FICHADOR_F12_LOCAL_CLOSURE_AND_DEVICE_COMPATIBILITY.md` y la secuencia vigente del plan §25.
* El organigrama advierte cuando alcanza el límite de 1000 empleados, pero todavía no implementa paginación completa.
* La regla de conceptos horarios aditivos ya está definida, pero su implementación continúa pendiente y puede no coincidir con backend, frontend o esquema actuales.
* El tratamiento de solapamientos de novedades **entre tipos distintos** (p. ej. Ausencia + Llegada tarde, Vacaciones + Licencia médica) continúa pendiente de definición de negocio — la Etapa 15G.3 sólo resolvió el caso "mismo tipo" (ver bullet debajo).
* **Motor de cobertura horaria de Novedades** (`docs/decisions/NOVELTY_COVERAGE_ENGINE.md`, aprobado 2026-11-13, implementación por etapas en `feat/novelties-coverage-engine`; implementadas la etapa 1 —modelo y configuración del tipo—, la etapa 2 —jornada esperada por legajo y fecha, `shifts/expectedWorkday.ts`, sin efecto en alertas— , la etapa 3 —motor y persistencia de la cobertura diaria, vista previa, resolución manual, relación laboral desde `LaborMovement`— la etapa 4 —contabilidad con cobertura: total computable, liquidación, grillas, resumen, export, cierre V2 y bloqueo de envío con días en revisión— y la etapa 5 —recálculo automático y atómico de la cobertura al cambiar relación o historia laboral, turnos, plantillas, regímenes, francos, convocatorias, reglas de Horas Especiales o la configuración del tipo, sólo en el alcance de cada evento, sin tocar períodos protegidos y reconstruyendo snapshots abiertos—, la etapa 6 —grilla `/horas` y `/horas/:id` con chips de cobertura, revisión manual y cierre—, la etapa 7 —alta y edición de Tipos de Novedad con preguntas de negocio—, la etapa 8 —carga guiada por el tipo con vista previa de cobertura y documentación obligatoria garantizada por el backend— y la etapa 9 —Finnegans desde la cobertura diaria, con la configuración congelada en el snapshot del cierre—): reemplaza parcialmente 15G.1. Cada Tipo de Novedad configura si registra tiempo (fijo, manual o según la jornada que el empleado tenía que cumplir), qué días cuenta, francos, feriados, multiplicadores de Horas Especiales, si suma al total y si puede coexistir con trabajo real. La cobertura se guarda aparte (`NoveltyDayCoverage`) y nunca escribe `TimeEntry`. Una novedad APROBADA que suma aporta cobertura al total computable, nunca al total trabajado (trabajo real).
* **Etapa 15G/15G.1** (`docs/decisions/NOVELTIES_AS_ADMINISTRATIVE_JUSTIFICATION_15G1.md`): decisión funcional final — el fichador y la carga horaria manual son la única fuente de verdad de horas reales; Novedades es justificación administrativa. Una novedad nunca crea, modifica ni pone en 0 un `TimeEntry`, sin importar su `status` o los campos horarios de su tipo (`setsWorkedHoursToZero`/`blocksTimeEntry`/`timeImpact`); `timeImpact = REGISTRA_HORAS_NO_TRABAJADAS` sigue sin ningún efecto real (decorativo). Una novedad `APROBADA` con esos campos sólo puede impedir cargar manualmente una hora nueva ese día (bloqueo preventivo, no modificación). El descuento parcial de horas y la relación con Finnegans/liquidación siguen pendientes de decisión de negocio; el solapamiento de novedades del **mismo tipo** se resolvió en la Etapa 15G.3 (ver bullet siguiente) — entre tipos **distintos** sigue pendiente.
* **Etapa 15G.2** (`docs/decisions/ALERT_TO_NOVELTY_FLOW_15G2.md`): "Notificación/Alerta → Crear Novedad" ya está conectado, usando siempre el mismo endpoint/flujo normal de creación (sin endpoint nuevo para crear la novedad, sin tocar `schema.prisma`, sin vínculo estructurado en DB entre la alerta y la novedad — la trazabilidad es sólo textual, dentro de `Novelty.observation`) y sin `employeeApiService.getById` (el empleado mínimo ya viene resuelto en la notificación/alerta). **Punto único principal: `NotificationsPage.tsx`** (`SystemNotification`, agrega todas las notificaciones del fichador) — cubre los 4 casos pedidos: llegada tarde/salida temprana (`ALERTA_FICHADA`), falta de fichada/olvido de salida (`FALTA_SALIDA`) y **"no asistió"** (`SIN_ACTIVIDAD_REGISTRADA`), sólo cuando la notificación ya trae `employee` resuelto por el backend. Para lograr el caso "no asistió" se tocó backend puntualmente: `workforce.service.ts::notifications()` ahora también enriquece `entityType = "AttendanceInactivityIncident"` con `employee` mínimo (mismo patrón/`select` liviano ya usado para `ShiftAlert`/`WorkShift`/`Employee`). **`ShiftAlertsPage` ya NO tiene ninguna acción de crear novedad** (se quitó por completo, no quedó como secundaria) — sigue siendo sólo consulta/análisis de alertas de turno. `AttendancePage → Problemas de fichada` queda como acceso complementario (útil operativamente, no el flujo principal). Crear la novedad no cambia el estado de la alerta/notificación ni descuenta horas. **Ajuste UX (previo al commit):** la observación precargada nunca incluye un id/UUID técnico de la notificación/incidente/jornada de origen (regla general del proyecto: ningún texto operativo visible muestra ids técnicos) — es un texto puramente humano ("Origen: alerta del fichador...", ver `ALERT_TO_NOVELTY_FLOW_15G2.md` §3.3); como no hay vínculo estructurado en DB ni id textual, la trazabilidad técnica exacta queda como deuda futura si se necesita.
* **Etapa 15G.3** (`docs/decisions/NOVELTY_OVERLAP_DUPLICATE_RULES_15G3.md`): `noveltiesService.create()` bloquea (409) crear una novedad del **mismo `noveltyTypeId`** para el **mismo empleado** cuando su rango de fechas coincide exactamente con una novedad ya activa (`NOVELTY_DUPLICATE`) o se superpone parcialmente con ella (`NOVELTY_OVERLAP`) — `noveltiesRepository.findOverlapping()`, corrido antes de `createMany`. Ignora `RECHAZADO` (una novedad rechazada nunca bloquea); en carga masiva, un solo legajo en conflicto rechaza el lote completo, sin crear el resto en silencio. El mensaje de error identifica el tipo y el/los legajo(s) en conflicto, nunca un id/UUID técnico. **No** evalúa compatibilidad entre `NoveltyType` distintos (Ausencia + Llegada tarde, Vacaciones + Licencia médica siguen sin bloquearse) — el modelo actual no tiene ningún campo que permita inferir esa incompatibilidad con seguridad; queda documentado como deuda para una etapa futura si se define una matriz de compatibilidad real. No se tocó `schema.prisma` ni la lógica de horas/`TimeEntry`.

## Important flows

### Employee creation

1. RRHH creates new employee file.
2. System initializes complete employee object.
3. Labor movement ALTA is created.
4. Employee status becomes active.
5. Audit/event history is created.
6. Employee becomes available to related modules.

### Employee labor status

1. RRHH creates ALTA or BAJA movement.
2. System stores movement with effective date and reason.
3. Employee status is calculated from movements.
4. History and audit are updated.

**Employee must never be physically deleted** (see `docs/DATABASE_STANDARDS.md` for the full rationale). "Baja" is always this status-change flow, never a `DELETE`/`prisma.employee.delete()`. Since 2026-08-14 the database enforces this too: every FK pointing at `Employee` is `onDelete: Restrict`, not `Cascade` — a physical delete would be rejected by Postgres while any related record (time entries, documents, novelties, history, etc.) exists.

### Address update

1. User opens Domicilio actual.
2. User selects Modificar domicilio.
3. System requests effective date and reason.
4. User updates full address block.
5. System saves new current address.
6. Address history is created.
7. Audit is created.

### Position assignment

1. User selects position from Puestos module.
2. System stores positionId and positionName.
3. Employee file updates labor data.
4. Position module can show assigned people from Legajos.

### Working hour entry

1. User selects period.
2. User searches employee.
3. System only shows employees assigned to that user if role is Nivel 3.
4. User loads hours.
5. Time entry is saved with source MANUAL.
6. Record can be reviewed, approved, corrected or rejected according to permissions.

### Future BioTime attendance flow

1. Employee clocks in/out on biometric device.
2. BioTime stores attendance transaction.
3. Future backend imports attendance events.
4. System creates daily attendance summary.
5. Time entries are preloaded.
6. Administrative user reviews exceptions.
7. Approved records feed working hour/liquidation flow.

### Organization chart

1. System reads employees from Legajos.
2. Hierarchy uses direct manager.
3. Category view uses internal/receipt category.
4. Filters use organizational structure data.

## Environment variables

See `backend/.env.example` and `frontend/.env.example` for the real, current list (DB connection, JWT secrets, storage provider credentials, rate-limit tuning, `VITE_API_URL`, etc.). Both `.env` files are gitignored; never commit real secrets.

## Commands

Backend (`backend/`):

```bash
npm install
npm run dev              # tsx watch
npm run typecheck
npm run test             # vitest run
npm run build
npm run prisma:migrate:dev
npm run prisma:studio
```

Frontend (`frontend/`):

```bash
npm install
npm run dev              # vite
npm run test             # vitest run
npm run build            # tsc -b && vite build
```

## AI-specific instructions for this project

* Always read this file before making structural or functional changes — and cross-check it against `ls backend/src/modules` / `ls frontend/src` first, since this file has previously gone stale relative to the real code.
* Do not invent business rules, endpoints, tables or env vars without checking the codebase.
* This system has a real backend/database/production APIs already — do not propose building them "from scratch" or treat the system as frontend-only/mock.
* Any new `backend/src/modules/<name>` must be added, in the same change, to `docs/BACKEND_API_CONTRACTS.md` and to the module list in this file and in `docs/ARCHITECTURE_STANDARDS.md`.
* Do not change API contracts without reviewing frontend/backend impact.
* Do not modify the database schema without documenting the migration and its impact; avoid schema changes that aren't strictly necessary for the task at hand.
* No change to `employees`, `time-entries`, `novelties`, or `auth` business logic is complete without an accompanying test (see the patterns in each module's `*.service.test.ts`).
* Before adding a new `*MockService.ts`, check whether a real `*ApiService.ts` already covers it, and whether an existing mock with the same purpose has zero real importers (in which case delete it instead of adding a parallel one).
* Do not reimplement date/time/timezone math per module — `backend/src/shared/datetime/argentinaTime.ts` is the single shared helper for Argentina-aware date/time handling; reuse it instead of writing a new implementation. Real instants (things that happened at a point in time, e.g. clock punches) are stored as `TIMESTAMPTZ`; calendar-only fields (e.g. a novelty's `fromDate`/`toDate`) are stored as `@db.Date`. See `docs/DATABASE_STANDARDS.md`.
* The organizational reorganization is **implemented** (code through M2, applied to `development` on 2026-10-09; production and demo not migrated). Read `docs/decisions/ORG_LOCATION_REORGANIZATION.md` and `docs/decisions/A8_M2_PREPARATION.md` §12.15 before touching org structure, positions, employee labor data, `CostCenter*`, `DoubleHourRule` scope or `ClockDevice` location.
  * Model in effect: Organization and Locations trees, `PositionOrgScope`, `EmployeeWorkLocation`, `Employee*Period` history. Old-chain columns (`Sector.areaId`, `Area.establishmentId`, `Establishment.companyId/businessUnitId`, `Position.sectorId`) exist only as the shape of archived rows: no new readers or writers for active rows, no second parent FK.
  * `CostCenter` stays the only many-to-many against the structure. See `docs/DATABASE_STANDARDS.md`.
  * Catalog archive (A8-1, migration applied to `development`): `archivedAt` on the six catalog tables is written only by the cleanup script, never by the API; archived rows are excluded from active listings and rejected as targets of new relations. It is a separate axis from `isLegacy` (origin) and `status` (operational). See `docs/DATABASE_STANDARDS.md` and `docs/decisions/A8_M2_PREPARATION.md` §12.
* `PositionSalaryCategory` is the official source of a position's salary category/categories. Do not reintroduce a denormalized area/establishment/business-unit/company name or a single "suggested category" field on `Position`, and do not copy a position's scope into editable employee fields. See `docs/DATABASE_STANDARDS.md`.
* Legacy org-structure cleanup already ran on `development` (2026-10-09, `backend/scripts/dev-org-wipe.ts`, `A8_M2_PREPARATION.md` §12.15):
  * **Any further destructive data operation** needs new explicit authorization, a verified restorable backup and a gated transactional script with in-transaction conservation checks.
  * **Never:** delete or re-key legajos; delete hours, novelties, documents, fichadas, audit or other person-related records outside the authorized scope; touch production or demo; free a `DoubleHourRule` reference by nulling its scope or deleting the rule.
* Authorship fields (`createdByUserId`, `approvedByUserId`, `uploadedByUserId`, etc.) are real optional FKs to `User` with `onDelete: SetNull` — never `Cascade` from `User` to a historical record, and never delete a `User` row that has related history. See `docs/DATABASE_STANDARDS.md`.
* Do not add a new frontend caching mechanism without checking `frontend/src/services/cache` (SWR) and `backend/src/shared/cache` (TTL) first.
* Any public (unauthenticated) endpoint must declare its own abuse protection (rate limiting at minimum) — the global API rate limiter is not sufficient on its own.
* Branches (`docs/GIT_WORKFLOW.md`): `main` = production, `development` = integration and QA; `feat/*`/`fix/*` start from `development` and return to it by PR; only `development` (or a `hotfix/*`) reaches `main`, by PR.
* CI (`.github/workflows/ci.yml`) runs backend/database/frontend/fichador on every push to `main` or `development` and every pull request: typecheck+test+build, the migration gate on a clean ephemeral PostgreSQL and the PostgreSQL integration suites — see `docs/DEVOPS_DEPLOYMENT_STANDARDS.md`. It never deploys and never touches a real database; a failing run must be fixed before merging (`CI result` is the check to require).
* Before starting any large feature (e.g. a new module like Turnos, or a schema-affecting change), do analysis + a written plan first, and only then implement; close the feature with tests, a successful `typecheck`/`test`/`build`, and a validation summary — do not skip straight to code on multi-step work.
* Document every assumption.
* Preserve compatibility with existing data.
* Prioritize professional enterprise UX; the system must feel integrated, not like isolated screens.
