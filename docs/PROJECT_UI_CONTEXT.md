# Enterprise UI Design System

## This project's real screens (added 2026-08, do not remove)

The sections below are a generic design-system template shared across projects and still contain generic examples (insurance, asset management, etc.) — treat those as illustrations of the *pattern*, not as this project's actual content. This project's real screens, under `frontend/src/pages`, are:

* **Dashboard** — home KPIs and indicators (`DashboardPage.tsx`).
* **Legajos** — employee list/detail/create, with tabs for contact, address, transport, labor data, assignments, documents, field history (`EmployeesPage.tsx`, `EmployeeDetailPage.tsx`, `EmployeeCreatePage.tsx`).
* **Carga Horaria / Horas** — period review, approval, export (`HoursPage.tsx`, `EmployeeHoursPage.tsx`).
* **Asistencia** — tabs for punch problems, open and closed shifts, with a «Corregir horas» modal for missing-exit shifts (`AttendancePage.tsx`, `components/attendance/`). See «Asistencia — pestañas y «Corregir horas»» below.
* **Carga de horas** — monthly hours list (`HoursPage.tsx`) and per-employee grid (`EmployeeHoursPage.tsx`). Level 2/3 users who are responsible for a concept also see a «Conceptos asignados» tab (`AssignedHourConceptsPanel.tsx`): one concept at a time, one row per employee. Both grids use the same cell editor (`ManualConceptHoursDialog.tsx`). RRHH assigns responsibles from Conceptos horarios (`HourConceptResponsiblesPanel.tsx`). See `docs/decisions/HOUR_CONCEPT_RESPONSIBLES.md`.
* **Fichador** — time-clock kiosk UI without user session, by name search + photo. Since F6 it lives only in the standalone app (`fichador/`), authenticated per device (`ClockDevice`); since F11 the admin app has no `/fichador` route at all.
  * Since 2026-10-26 it has a hidden RRHH maintenance mode: a 5 s long press on the title plus a temporary code issued from Admin → Dispositivos de fichada (key icon, `MaintenanceCodeModal`). The employee-facing screen gets no new visible control.
  * See `docs/decisions/FICHADOR_MAINTENANCE_MODE.md` and `docs/fichador-kiosk/OPERACION_RRHH.md`.
* **Turnos** — shift templates, assignment, alerts (`ShiftsPage.tsx`, `ShiftDetailPage.tsx`, `ShiftAlertsPage.tsx`, `ShiftCreatePage.tsx`).
* **Novedades** — novelty create/approve/reject workflow, novelty types config (`NoveltiesPage.tsx`, `NoveltyTypesPage.tsx`, `NoveltyTypeDetailPage.tsx`).
* **Documentación** — document list/upload/category config (`DocumentsPage.tsx`, `DocumentCategoriesPage.tsx`).
* **Puestos** — positions, salary ranges, work conditions (`PuestosPage.tsx`, `PuestoDetailPage.tsx`, `PuestoCreatePage.tsx`).
* **Organigramas** — org chart (`OrganigramasPage.tsx`).
* **Auditoría** — audit log viewer, RRHH-only (`AuditPage.tsx`, `AuditParametersPage.tsx`).
* **Usuarios** — user/role admin (`UsersPage.tsx`).
* **Estructura Organizacional** — `OrgStructurePage.tsx` administra por separado **Organización** (Empresa → UN → Sector → Área), **Ubicaciones** (Provincia → Zona → Establecimiento → Unidad opcional) y **Centros de costo**, vinculables a ambos árboles. La reorganización aprobada está implementada hasta M2; los detalles del modelo vigente están en `docs/decisions/ORG_LOCATION_REORGANIZATION.md`.
* **Horas especiales / Conceptos horarios**, **Cierres mensuales**, **Exportación Finnegans**, **Notificaciones**, **Reportes**, **Configuración** — see `frontend/src/pages` for the corresponding file.

Match the reference UI system below for all of these — same sidebar/topbar/card/table/form/badge/spacing conventions — not a new visual identity per screen.

## Mandatory visual reference

This project must follow the reference UI images located in:

- `docs/reference-ui/dashboard-reference.png`
- `docs/reference-ui/list-reference.png`
- `docs/reference-ui/detail-reference.png`
- `docs/reference-ui/form-reference.png`
- `docs/reference-ui/sidebar-topbar-reference.png`

These images define the official visual target for the application.

The AI must not create a new interpretation of the design system.

The application must visually match the reference UI as closely as possible.

The business content may change depending on the project, but the visual system must remain the same.

Mandatory visual matches:

- Sidebar width, color, spacing and active state
- Topbar height, alignment and search style
- Page header hierarchy
- Background color
- Card border, radius, shadow and padding
- KPI card layout
- Table header, rows, spacing and badges
- Form layout, labels, inputs and actions
- Button style
- Badge style
- Typography scale
- Desktop-first density

## 1. Purpose

### Texto visible para usuarios

Las pantallas operativas deben mostrar lenguaje de negocio: nombres humanos,
estados traducidos y errores accionables. UUID, claves internas, códigos de
error y enums crudos quedan reservados para contratos, logs y auditoría
técnica. Los códigos de negocio deliberadamente editables en catálogos son
una excepción válida. Ver `docs/decisions/USER_FACING_TEXT_POLICY_15M11.md`.

### Revisión compositiva

Una corrección visual local requiere revisar la composición completa del
contenedor o pantalla afectada. Reducir o mover un componente no se considera
terminado si deja huecos accidentales, filas sincronizadas sin necesidad o un
recorrido visual desequilibrado alrededor suyo.

### Alertas por jornada

Las alertas se presentan agrupadas visualmente por empleado y jornada, no
como filas independientes. Cada card prioriza persona, legajo, fecha y turno;
resume severidad máxima y estado conjunto, y contiene las alertas hijas con
resolución individual. Los tipos que sólo sobreviven como datos históricos se
identifican como “Registro anterior” y nunca se ocultan.

### Un único acceso principal por módulo operativo (Etapa 15M.17)

> Los módulos operativos tienen un único acceso principal. Configuración no
> duplica módulos operativos ya presentes en la navegación principal.

`Exportación` (Finnegans, `/configuracion/liquidacion`) es una operación de
Gestión horaria — vive en el sidebar (`navigation.tsx`, grupo "Gestión
horaria", sólo Nivel 1) y ahí se queda. `SettingsPage.tsx` (`/configuracion`)
dejó de repetirla como card: esa pantalla es para parámetros, catálogos y
reglas configurables (Turnos, Regímenes laborales, Tipos de novedades,
Conceptos horarios, Categorías documentales, etc.), no para reflejar accesos
operativos que ya tienen su propio lugar en la navegación principal. Antes de
agregar una card nueva a Configuración, confirmar que no exista ya un enlace
al mismo destino en el sidebar u otro punto de navegación principal.

### Feedback temporal vs banners persistentes (Etapa 15M.16)

> Los mensajes de éxito de acciones completadas son feedback temporal, no
> contenido persistente.

> Los banners persistentes se reservan para condiciones que continúan
> vigentes o requieren acción.

En la práctica:

* **Toast temporal** (`.toast`, `position: fixed`, no reserva altura ni
  desplaza contenido): confirma que una acción ya terminó — "Novedad
  creada", "Empleados agregados correctamente", "Regla horaria guardada
  correctamente", etc. Debe desaparecer solo, sin acción del usuario.
  Duración estándar: `TOAST_SUCCESS_MS` (2200 ms,
  `frontend/src/utils/toast.ts`) — mismo valor que ya usan ~10 pantallas
  (`WorkRegimesPage`, `HourConceptsPage`, `AssociatedEmployeesPanel`,
  `EmployeeDetailPage`, etc.); código nuevo debe importar esa constante en
  vez de inventar un número distinto. Debe llevar `role="status"` (o la live
  region que corresponda) para que un lector de pantalla lo anuncie sin
  robar foco.
* **Banner persistente** (`.form-error`, `.info-note`, etc., dentro del
  flujo normal de la página): se usa para una condición que sigue vigente —
  error de red, cierre mensual bloqueado, configuración incompleta,
  advertencia que exige una acción. No debe autodesaparecer solo porque
  "ya pasó un rato" — sigue siendo cierto hasta que la condición cambie.
* Antes de esta etapa, `NotificationsPage.tsx` y `AttendancePage.tsx` (mismo
  flujo compartido, Etapa 15G.2, "Crear novedad" desde una alerta/
  notificación) mostraban el toast de éxito sin el `setTimeout` que le
  faltaba — quedaba anclado en pantalla para siempre. Corregido agregando el
  mismo auto-cierre que ya usa el resto de los `.toast` de la app; no se creó
  un sistema de toasts nuevo.

### Notificaciones — refresco automático sin F5 (Etapa 15M.19C)

`NotificationsPage.tsx` se actualiza automáticamente mediante polling
coherente con la campana del topbar. Las nuevas notificaciones aparecen sin
recargar la página. Mismo intervalo (`NOTIFICATIONS_POLL_INTERVAL_MS`,
`workforceApiService.ts` — antes hardcodeado sólo en `AppShell.tsx`), misma
capa de acceso (`workforceApiService.notifications`, sin cliente HTTP
paralelo), mismo mecanismo de reacción inmediata que ya usaba la campana
(`app:notifications-changed`), sin SSE/WebSocket. El refresco de fondo es
silencioso: nunca muestra el skeleton de carga completa, nunca reemplaza la
lista entera (se fusiona por id, preservando páginas ya cargadas con "Cargar
más"), y un fallo temporal de red nunca vacía lo que ya está en pantalla — el
siguiente tick reintenta solo. Ver `docs/decisions/NOTIFICATIONS_PAGE_LIVE_REFRESH_15M19C.md`.

**Corrección (Etapa 15M.19D)**: "se fusiona por id, preservando páginas ya
cargadas" de arriba sólo es correcto para un filtro de pertenencia monótona
("Todas"/"Leídas" — una fila que ya matcheaba nunca deja de matchear). Bajo
el filtro "No leídas" la pertenencia SÍ puede pasar a falsa (otro cliente
marca la fila como leída) — ahí el refresco silencioso reemplaza la lista
completa en vez de fusionarla, para que la fila desaparezca de inmediato en
el próximo refresco. Ver `docs/decisions/NOTIFICATIONS_END_TO_END_ACCEPTANCE_15M19D.md` §5.3.

### Novedades por período (Etapa 15M.15)

`NoveltiesPage.tsx` (`/novedades`) filtra por un período mensual principal,
mismo concepto y patrón visual que `FinnegansExportPage.tsx` (`input
type="month"` + `formatPeriodLabel()`, `frontend/src/utils/period.ts`) pero
sin copiar su contenido (sin textos de Finnegans, sin columnas ni acciones de
exportación).

* **Fecha de negocio**: la vigencia real de la novedad (`Novelty.fromDate`/
  `toDate`), nunca `createdAt`/`updatedAt`.
* **Criterio de intersección** (server-side, `GET /novelties?period=YYYY-MM`,
  ver `docs/BACKEND_API_CONTRACTS.md`): una novedad aparece en todo período
  mensual con el que su vigencia real tenga intersección — no sólo en el mes
  de `fromDate`. Con `toDate` cargado, interseca si el rango toca el mes. Sin
  `toDate`: si `NoveltyType.allowsDateRange=true` es una novedad vigente
  abierta y aparece en el mes de inicio y en todos los posteriores; si
  `allowsDateRange=false` es de un único día y sólo aparece en ese mes. Mismo
  criterio de negocio que `novelties.dateRange.ts::noveltyCoversDay`
  (generalizado de "cubre este día" a "toca este mes") — **no** el mismo
  criterio que usa `finnegans-export` (Etapa 15L.3B.1: dueño único por
  `fromDate`, sin intersección, para no exportar la misma fila dos veces).
  Son dos preguntas distintas sobre el mismo campo, cada una resuelta para su
  propio propósito.
* **Búsqueda + período**: se combinan siempre con AND (nunca OR) en el mismo
  pedido al backend; cambiar el texto de búsqueda no resetea el período.
* **Formato humano**: fechas de vigencia en `DD/MM/YYYY`
  (`frontend/src/utils/date.ts::formatCalendarDate`), nunca ISO. El período
  mismo se muestra como "septiembre de 2026" (`formatPeriodLabel`), nunca
  como `"2026-09"` fuera del valor interno del `<input type="month">`.
* **Crear novedad**: el modal permite elegir cualquier fecha, sin atarla al
  período que se está mirando — por eso, después de crear, la pantalla
  siempre refresca desde el servidor (ya no hay un atajo optimista que
  insertara la fila directo en la lista visible); una novedad creada fuera
  del período seleccionado no debe quedar visible por error.

### Asistencia — pestañas y «Corregir horas» (2026-12)

`AttendancePage.tsx` (`/asistencia`) se organiza en tres pestañas (`Tabs`):
**Problemas de fichada** (por defecto), **Jornadas abiertas** y **Jornadas
cerradas**. Las tablas viven en `frontend/src/components/attendance/`
(`AttendanceProblemsTable`, `AttendanceShiftsTable`, `AttendanceRowActions`).

* **Contadores**: cada pestaña muestra el total de la misma respuesta que
  llena su tabla (Problemas: `meta.total` con los filtros activos; jornadas:
  `summary.totals.open/closed` de la fecha del encabezado). Sin dato
  confiable (cargando o error) no se muestra número. El KPI «Problemas del
  día» está acotado a la fecha y puede diferir de la pestaña filtrada.
* **Sin pedidos al cambiar de pestaña**: los tres paneles quedan montados
  (los inactivos con `hidden`). La pestaña y los filtros de Problemas se
  reflejan en la URL (`tab`, `date`, `observationDate`, `type`, `status`,
  `q`) con `replace`; los valores por defecto no se escriben. `?date=` sin
  `observationDate` (enlace desde Cierres mensuales) abre «Jornadas abiertas».
* **Filtros**: `FilterPanel` compartido (búsqueda, fecha del problema,
  tipo, estado Pendientes/Resueltos).
* **Estados**: `LoadingState` en la carga inicial; `ErrorState` con
  «Reintentar» ante un error (nunca un vacío falso); `EmptyState` sólo para
  resultados realmente vacíos.
* **Acciones de fila**: dos grupos que no se parten por dentro — las
  acciones principales con texto (`RowAction`: «Corregir horas», «Resolver»,
  «Cerrar») y las secundarias como ícono con nombre accesible y tooltip
  (`IconAction`: crear novedad, tramos, foto, observar, olvido de salida,
  ver carga). En columnas angostas el grupo de íconos baja entero.
* **Responsive**: hasta 900 px, cada problema de fichada se muestra como
  tarjeta (sólo CSS, con `data-label` por celda: mismo markup y mismas
  acciones). Las tablas de jornadas mantienen scroll horizontal dentro de
  `TableShell`.
* **«Corregir horas»** (sólo problemas `FALTA_SALIDA`): abre
  `MissingExitHoursModal` sin salir de Asistencia. Flujo: corregir horas →
  guardar → resolver con motivo obligatorio.
  * Muestra el empleado, el ingreso registrado y dos fechas: la de inicio y
    el día siguiente (jornada que cruza la medianoche, aunque cambie el mes;
    cada fecha se guarda en su período). Las filas son los conceptos
    habilitados del legajo: Horas base y los manuales se editan; los
    automáticos se muestran como «Lo calcula el sistema».
  * Reutiliza la grilla: lee `getTimeGrid` (uno o dos períodos) y guarda con
    `timeEntryApiService.save` y `saveManualHourConceptBreakdown`, con el
    payload, la validación y los mensajes compartidos de
    `frontend/src/utils/hoursSave.ts`.
  * No sugiere horas: el día sin carga y el registro automático de 0 h
    arrancan vacíos, y una carga de una persona muestra su valor. Sólo se
    guardan los campos modificados; el 0 h existente se corrige (no se crea
    otra fila). No crea ninguna fichada de salida.
  * Si un guardado falla, se informa sin perder lo escrito; lo ya guardado
    pasa a ser la base y no se repite en el reintento. Si falla la
    resolución, las horas no se vuelven a guardar y el motivo se conserva.
  * «Abrir en Carga de horas» mantiene el enlace a la grilla completa:
    `/horas/{employeeId}?period&date&shift&from=attendance-problem&returnTo=…`.
    Allí, un banner de contexto indica el estado del día, el día queda
    resaltado y su modal abre **sin** la sugerencia de 8 h.
  * `returnTo` se valida de forma estricta (sólo `/asistencia` con una
    lista cerrada de parámetros) y se reconstruye a partir de los valores
    validados (`frontend/src/utils/attendanceHoursLink.ts`). Al volver, se
    restauran los filtros y la fila del problema queda resaltada.
  * «Resolver» sigue disponible como acción aparte, con motivo obligatorio y
    auditada en el backend.

### Política de scroll vertical (Etapa 15M.14)

La aplicación tiene un único propietario del scroll vertical principal:
`.page-wrap` (dentro de `AppShell`, `frontend/src/app/AppShell.tsx`). Cadena
completa:

```text
html            -> overflow:hidden, sin scroll propio
body            -> overflow:hidden, sin scroll propio
#root           -> overflow:hidden, sin scroll propio
.app-shell      -> height:100vh, overflow:hidden (enmarca, no scrollea)
.sidebar        -> position:fixed, height:100vh (independiente del scroll)
.workspace      -> height:100vh, overflow:hidden (enmarca, no scrollea)
.topbar         -> position:sticky, altura fija dentro de .workspace
.page-wrap      -> height:calc(100vh - 64px), overflow-y:auto, contain:layout
                   ← ÚNICO propietario del scroll vertical
```

Reglas derivadas, no negociables para código nuevo:

* Ninguna pantalla debe agregar un segundo scroll vertical de página
  (`overflow-y:auto`/`scroll` en un wrapper propio que compita con
  `.page-wrap`). Scroll interno propio sólo se justifica para necesidades
  explícitas: scroll horizontal de grillas/tablas anchas (ver
  `docs/decisions/` de la grilla mensual), o el scroll interno de un modal
  (`.modal-body{overflow:auto}`).
  * El final visual del contenido debe coincidir con el final desplazable de
  la página: no debe poder seguir haciendo scroll después de terminado el
  contenido real.
* `.page-wrap` lleva `contain: layout` a propósito: sin esto, contenido real
  de una página (cualquier `display:grid` con columnas `auto`, por ejemplo
  `.shift-alert-journey-header`/`.notification-row`) podía inflar
  `document.documentElement.scrollHeight` por encima de lo que `.page-wrap`
  reportaba, generando un segundo scroll de documento por accidente (el
  defecto visual corregido en esta etapa: scroll vacío después del contenido
  real, sidebar aparentando desacoplarse). Cualquier pantalla nueva con un
  grid similar queda cubierta automáticamente por este único punto — no hace
  falta (ni corresponde) repetir `contain` por pantalla.
* Consecuencia directa de `contain: layout` en `.page-wrap`: cualquier
  overlay que necesite cubrir el viewport completo (sidebar incluido) —
  modales, popovers — debe montarse vía `createPortal(..., document.body)`,
  nunca inline dentro del árbol de una página. `Modal`
  (`frontend/src/components/ui/Modal.tsx`) ya lo hace así, igual que
  `AppDialogHost` y `OverflowCell`. Un overlay `position:fixed` renderizado
  inline dentro de `.page-wrap` quedaría contenido a los límites de
  `.page-wrap` (no cubriría sidebar/topbar) en vez de al viewport.
* Scroll restoration entre rutas es centralizado en `AppShell`: cada cambio
  de `location.pathname` resetea `.page-wrap.scrollTop` a `0` (incluye
  navegación por sidebar/links y los botones atrás/adelante del navegador,
  ya que ambos cambian la ruta de React Router). No existía restauración de
  posición previa a esta etapa, así que la política elegida es simple:
  toda ruta nueva abre arriba. No agregar `window.scrollTo(0,0)` manual en
  páginas individuales — el reset ya es responsabilidad de `AppShell`.
* `100vh` en el shell es intencional (no reemplazar por `100dvh` sin motivo
  concreto): el layout ya resuelve el caso desktop/notebook/tablet; un
  reemplazo masivo no es parte de esta política y podría introducir un
  problema distinto en navegadores móviles con chrome dinámico.

This document defines the official visual and user experience direction for all internal company applications.

It must be used as the base design system for every frontend project developed for the company, including but not limited to:

* HR management systems
* Employee records / legajos
* Time tracking systems
* Document management systems
* Insurance management systems
* Asset management systems
* Policy and claim management systems
* Finance dashboards
* Operational dashboards
* Internal admin platforms
* ERP / CRM-like modules

The main goal is to ensure that every application built for the company has the same professional visual identity, layout structure, component style, spacing, density, typography and user experience standards.

All applications must feel like they belong to the same enterprise ecosystem.

The frontend must never look like a generic AI-generated prototype. It must look like a real business application designed for daily professional use.

---

## 2. Product Personality

All company applications must communicate:

* Professionalism
* Trust
* Structure
* Operational clarity
* Business seriousness
* Modern enterprise quality
* Clean visual hierarchy
* Long-term maintainability
* Consistency across modules
* Usability for office workers and administrative teams

The design should feel similar in quality and structure to modern enterprise SaaS platforms such as:

* Linear
* Odoo Enterprise
* HubSpot Admin
* Monday.com dashboards
* Replit interface polish
* Modern ERP / CRM systems
* Professional internal tools

The goal is not to copy these products, but to reach a similar level of polish, consistency and usability.

---

## 3. Global Design Direction

The visual style must be:

* Desktop-first
* Enterprise-focused
* Clean and modern
* Compact but readable
* Information-dense without being visually overloaded
* Neutral and professional
* Consistent across all screens
* Suitable for long working sessions

Avoid landing-page aesthetics inside business modules.

Do not use:

* Oversized hero sections
* Random gradients
* Decorative shapes without purpose
* Large empty spaces
* Cards that look like marketing blocks
* Mobile-first layouts stretched to desktop
* Inconsistent shadows
* Inconsistent border radius
* Random colors
* Placeholder-looking screens
* Fake dashboards without business context

Prefer:

* Sidebar navigation
* Topbar aligned with the content
* Clear module structure
* Professional dashboards
* Full-width tables
* Compact KPI cards
* Grouped forms
* Detail pages with tabs or sections
* Clear filters
* Predictable actions
* Strong information hierarchy

---

## 4. Platform Priority

The main platform priority is desktop.

Most users will work from:

* Desktop PCs
* Notebooks
* Office monitors

The UI must be validated in the following screen sizes:

* 1366x768
* 1440x900
* 1920x1080
* Tablet
* Mobile

Desktop must never look like a mobile layout stretched across a large screen.

Mobile must remain usable, but it is secondary unless a specific project states otherwise.

---

## 5. Default Layout Structure

Every internal application should follow the same base structure:

```text
App Shell
├── Sidebar
├── Topbar
└── Main Content Area
```

### Sidebar

The sidebar must be used for primary navigation on desktop.

It should include:

* Company/app logo or system name
* Main modules
* Grouped navigation sections when needed
* Active page indicator
* Collapsible behavior if appropriate
* User/settings area at the bottom when useful

Sidebar style:

* Fixed on desktop
* Neutral dark or light enterprise style
* Clear active state
* Icons aligned with labels
* No icon/text overlap
* No excessive decoration

Recommended sidebar width:

```text
Expanded: 240px - 280px
Collapsed: 72px - 88px
```

### Topbar

The topbar should be aligned with the main content area.

It may include:

* Page title
* Breadcrumbs
* Search
* Notifications
* User menu
* Main page actions
* Date/context selector
* Company/business unit selector if applicable

The topbar must not feel disconnected from the page.

### Main Content

The main content must use the available desktop width.

Avoid narrow centered containers in admin screens.

Recommended content behavior:

```text
Max width: none or 100%
Padding desktop: 24px - 32px
Padding tablet: 20px - 24px
Padding mobile: 16px
```

Use full-width layouts for:

* Dashboards
* Tables
* Reports
* Admin lists
* Operational pages

Use constrained layouts only for:

* Login
* Simple settings
* Small forms
* Confirmation screens

---

## 6. Color System

All apps must use the same base enterprise color palette unless a specific project requires a custom brand.

### Primary Color

Use a deep, professional blue as the default primary color.

```css
--color-primary-50: #eff6ff;
--color-primary-100: #dbeafe;
--color-primary-200: #bfdbfe;
--color-primary-300: #93c5fd;
--color-primary-400: #60a5fa;
--color-primary-500: #2563eb;
--color-primary-600: #1d4ed8;
--color-primary-700: #1e40af;
--color-primary-800: #1e3a8a;
--color-primary-900: #172554;
```

Recommended main primary:

```css
--color-primary: #1d4ed8;
```

This color should be used for:

* Primary buttons
* Active navigation
* Important links
* Focus states
* Main highlights
* Selected states

### Secondary Color

Use a professional slate/gray system.

```css
--color-slate-50: #f8fafc;
--color-slate-100: #f1f5f9;
--color-slate-200: #e2e8f0;
--color-slate-300: #cbd5e1;
--color-slate-400: #94a3b8;
--color-slate-500: #64748b;
--color-slate-600: #475569;
--color-slate-700: #334155;
--color-slate-800: #1e293b;
--color-slate-900: #0f172a;
```

### Background Colors

Use soft enterprise backgrounds.

```css
--color-bg-app: #f8fafc;
--color-bg-surface: #ffffff;
--color-bg-subtle: #f1f5f9;
--color-bg-muted: #e2e8f0;
```

Avoid pure white walls without hierarchy.

The application background should usually be light gray/off-white, while cards and tables should use white surfaces.

### Text Colors

```css
--color-text-primary: #0f172a;
--color-text-secondary: #475569;
--color-text-muted: #64748b;
--color-text-disabled: #94a3b8;
--color-text-inverse: #ffffff;
```

### Border Colors

```css
--color-border-light: #e2e8f0;
--color-border-default: #cbd5e1;
--color-border-strong: #94a3b8;
```

### Status Colors

Use consistent colors for states.

```css
--color-success: #16a34a;
--color-success-bg: #dcfce7;

--color-warning: #d97706;
--color-warning-bg: #fef3c7;

--color-danger: #dc2626;
--color-danger-bg: #fee2e2;

--color-info: #2563eb;
--color-info-bg: #dbeafe;

--color-neutral: #64748b;
--color-neutral-bg: #f1f5f9;
```

Status colors must be used consistently across all projects.

Examples:

* Active / Vigente / Confirmado: success
* Pending / Pendiente / En revisión: warning
* Cancelled / Rechazado / Baja / Error: danger
* Draft / Borrador / Informativo: neutral or info

---

## 7. Typography

Use a modern, readable sans-serif font.

Recommended fonts:

* Inter
* Source Sans 3
* Manrope
* Roboto
* IBM Plex Sans

Default recommendation:

```css
--font-family-base: "Inter", system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
```

### Font Sizes

```css
--font-size-xs: 12px;
--font-size-sm: 13px;
--font-size-md: 14px;
--font-size-base: 15px;
--font-size-lg: 18px;
--font-size-xl: 22px;
--font-size-2xl: 28px;
```

### Usage

Page title:

```css
font-size: 24px - 28px;
font-weight: 650 - 700;
```

Section title:

```css
font-size: 18px - 20px;
font-weight: 600;
```

Card title:

```css
font-size: 14px - 16px;
font-weight: 600;
```

Table text:

```css
font-size: 13px - 14px;
```

Form labels:

```css
font-size: 13px;
font-weight: 500;
```

Helper text:

```css
font-size: 12px - 13px;
```

Avoid oversized typography in admin modules.

---

## 8. Spacing System

Use a consistent spacing scale.

```css
--space-1: 4px;
--space-2: 8px;
--space-3: 12px;
--space-4: 16px;
--space-5: 20px;
--space-6: 24px;
--space-8: 32px;
--space-10: 40px;
--space-12: 48px;
```

Default rules:

* Page padding desktop: 24px - 32px
* Card padding: 16px - 24px
* Table cell padding: 10px - 14px
* Form field gap: 16px - 20px
* Section gap: 24px - 32px
* Related elements must stay visually close
* Avoid huge vertical gaps between connected content

The interface must feel comfortable and professional, not empty.

---

## 9. Border Radius

Use moderate border radius.

```css
--radius-sm: 6px;
--radius-md: 8px;
--radius-lg: 12px;
--radius-xl: 16px;
```

Recommended:

* Buttons: 8px
* Inputs: 8px
* Cards: 12px
* Modals: 16px
* Badges: 999px or 6px depending on style

Avoid excessive roundness unless required by the project brand.

---

## 10. Shadows and Borders

Enterprise systems should use borders more than heavy shadows.

Recommended surface style:

```css
border: 1px solid var(--color-border-light);
box-shadow: 0 1px 2px rgba(15, 23, 42, 0.04);
```

Avoid:

* Strong floating cards
* Inconsistent shadows
* Dark shadows on every element
* Glassmorphism unless specifically required

Use subtle depth only where it improves hierarchy.

---

## 11. Buttons

All apps must use consistent button styles.

### Primary Button

Used for the main action of a screen.

Examples:

* Crear legajo
* Nueva póliza
* Guardar cambios
* Cargar horas
* Subir documento
* Generar informe

Style:

```css
background: var(--color-primary);
color: white;
border-radius: 8px;
height: 36px - 40px;
font-weight: 500 - 600;
```

### Secondary Button

Used for secondary actions.

Examples:

* Cancelar
* Ver detalle
* Exportar
* Limpiar filtros

Style:

```css
background: white;
color: var(--color-text-primary);
border: 1px solid var(--color-border-default);
```

### Danger Button

Used for destructive actions.

Examples:

* Eliminar
* Dar de baja
* Anular póliza
* Rechazar documento

Style:

```css
background: var(--color-danger);
color: white;
```

### Button Rules

* Primary action must be visually clear.
* Do not show many primary buttons on the same screen.
* Secondary actions must not compete with the main action.
* Icons inside buttons must be aligned correctly.
* Button height must be consistent.
* Buttons must not change style randomly between modules.

---

## 12. Cards

Cards are one of the main visual elements of the system.

All cards must use the same structure.

### Base Card

A standard card must include:

* Clear title
* Optional subtitle
* Consistent padding
* Consistent border
* Consistent radius
* Proper internal spacing
* Optional actions aligned to the right

Recommended style:

```css
background: var(--color-bg-surface);
border: 1px solid var(--color-border-light);
border-radius: 12px;
padding: 20px;
box-shadow: 0 1px 2px rgba(15, 23, 42, 0.04);
```

### KPI Cards

KPI cards must include:

* Label
* Main value
* Optional description
* Optional trend
* Optional icon
* Optional status badge

Example structure:

```text
[Icon] Total activos
       1.284
       +8% respecto al mes anterior
```

KPI card rules:

* Use 3 or 4 columns on desktop.
* Use consistent height.
* Values must not overflow.
* Icons must not overlap text.
* Avoid oversized cards.
* Avoid fake metrics without context.

---

## 13. Tables

Tables are critical in enterprise applications.

They must be clean, readable and full-width.

Tables should include:

* Clear column headers
* Proper alignment
* Consistent row height
* Status badges
* Predictable action column
* Empty state
* Loading state
* Error state
* Pagination when needed
* Search/filter area above the table

### Table Rules

* Use full available width.
* Align text to the left.
* Align numeric values to the right when appropriate.
* Align dates consistently.
* Use badges for statuses.
* Keep actions in the last column.
* Avoid too many buttons per row.
* Prefer dropdown action menus when many actions exist.
* Avoid horizontal overflow when possible.
* For mobile, use responsive cards or horizontal scroll depending on complexity.

### Recommended Table Density

```css
Header height: 40px - 44px
Row height: 44px - 52px
Cell padding: 10px - 14px
Font size: 13px - 14px
```

---

## 14. Forms

Forms must look professional, grouped and easy to complete.

### Form Structure

Forms must be divided into logical sections.

Examples for employee records:

* Datos personales
* Datos laborales
* Contacto y domicilio
* Transporte
* Responsables
* Configuración
* Historial

Examples for insurance management:

* Datos del activo
* Datos de póliza
* Cobertura
* Productor asesor
* Documentación
* Siniestros
* Estado financiero

### Layout

Desktop:

* Use 2-column layouts when useful.
* Use 3-column layouts only for short fields.
* Use full-width fields for long text.
* Group related fields in cards or sections.

Mobile:

* Stack fields vertically.
* Use 1-column layout.

### Form Rules

* Labels must always be visible.
* Required fields must be clearly marked.
* Validation messages must be consistent.
* Inputs must have consistent height.
* Selects/autocomplete must be used for catalog data.
* Avoid free text when data belongs to a controlled list.
* Primary submit action must be visible.
* Cancel action must be available.
* Do not overload forms with too many fields without grouping.

---

## 15. Detail Pages

Detail pages must provide a clear view of one entity.

Examples:

* Employee detail
* Asset detail
* Policy detail
* Claim detail
* Document detail
* Company detail
* Producer detail

### Detail Page Structure

Recommended structure:

```text
Page Header
├── Entity title
├── Status badge
├── Main actions

Summary Card
├── Key data
├── Related indicators

Tabs / Sections
├── General information
├── Documents
├── History
├── Financial data
├── Related records
├── Audit log
```

### Detail Page Rules

* Show entity summary near the top.
* Use badges for status.
* Use tabs for complex information.
* Avoid opening too many modals for primary workflows.
* Related records should be displayed in tables or structured lists.
* Audit/history must be visually clear when relevant.
* Primary actions must be visible but not overwhelming.

---

## 16. Dashboards

Dashboards must be useful, compact and business-oriented.

A dashboard should include:

* KPI cards
* Relevant charts
* Recent activity
* Alerts or pending tasks
* Important tables
* Filters by date, area, status or company when needed

### Dashboard Rules

* Use 3 or 4 KPI cards per row on desktop.
* Avoid oversized KPI cards.
* Avoid empty hero sections.
* Use charts only when they add value.
* Do not use fake charts without context.
* Include loading, empty and error states.
* Use available desktop width properly.
* Group related indicators.

### Dashboard Examples

For employee/time tracking systems:

* Legajos activos
* Altas del mes
* Bajas del mes
* Horas cargadas
* Pendientes de aprobación
* Incidencias recientes

For insurance systems:

* Activos asegurados
* Pólizas vigentes
* Pólizas por vencer
* Siniestros abiertos
* Documentos pendientes
* Costo mensual/anual asegurado

For document management:

* Documentos cargados
* Documentos pendientes
* Documentos vencidos
* Última actividad
* Documentos por área
* Validaciones pendientes

---

## 17. Navigation Standards

Navigation must be predictable and consistent across all apps.

### Sidebar Navigation Example

```text
Dashboard

Gestión
- Legajos
- Carga de horas
- Documentos
- Activos
- Pólizas
- Siniestros

Administración
- Usuarios
- Roles y permisos
- Configuración
- Catálogos

Reportes
- Reportes
- Indicadores
- Auditoría
```

### Navigation Rules

* Use clear labels.
* Avoid duplicate paths.
* Highlight the active page.
* Group modules logically.
* Do not overload the sidebar.
* Use icons only when they help recognition.
* Icons must be the same visual style.
* Mobile navigation must remain usable.

---

## 18. Status Badges

Statuses must be represented with consistent badges.

### Badge Examples

```text
Activo
Vigente
Pendiente
En revisión
Aprobado
Rechazado
Vencido
Por vencer
Borrador
Anulado
Finalizado
```

### Badge Rules

* Use color consistently.
* Text must be short.
* Avoid long labels inside badges.
* Use neutral badges for informational states.
* Use warning for pending/attention states.
* Use danger for expired/error/cancelled states.
* Use success for active/approved states.

---

## 19. Empty, Loading and Error States

Every screen must include states.

### Empty State

Used when there is no data.

It should include:

* Clear title
* Short explanation
* Optional primary action

Example:

```text
No hay pólizas cargadas

Todavía no se registraron pólizas para este activo.
Podés crear una nueva póliza para comenzar el seguimiento.
[Crear póliza]
```

### Loading State

Use:

* Skeleton loaders
* Table row placeholders
* Card placeholders

Avoid:

* Blank screens
* Layout jumping
* Generic spinners everywhere

### Error State

Use:

* Clear message
* Explanation if possible
* Retry action when relevant

Example:

```text
No se pudo cargar la información

Ocurrió un problema al obtener los datos.
Intentá nuevamente o contactá al área de sistemas.
[Reintentar]
```

---

## 20. Permissions and Blocked States

Enterprise applications must handle permissions clearly.

Examples:

* User cannot edit a record.
* User cannot view a module.
* User can only read information.
* User requires admin permission.
* Record is locked by status.

Blocked states must explain why the action is unavailable.

Example:

```text
No tenés permisos para editar esta póliza.

Tu usuario puede visualizar la información, pero no modificarla.
Solicitá permisos al administrador del sistema si necesitás realizar cambios.
```

---

## 21. Audit and History

For enterprise systems, history is important.

Use audit/history views for:

* Employee record changes
* Policy updates
* Asset ownership changes
* Document approvals
* Claim status changes
* Time tracking approvals
* User permission changes

History records should show:

* Date of change
* User who made the change
* Previous value
* New value
* Reason or comment when available
* Effective date if applicable

Recommended visual structure:

```text
Fecha de registro
Usuario
Campo modificado
Valor anterior
Valor nuevo
Fecha de vigencia
Motivo
```

For complex entities, history may be shown:

* Inside tabs
* Under each important field
* In an audit timeline
* In a dedicated history table

---

## 22. Responsive Behavior

Desktop is the priority, but mobile must be usable.

### Desktop

* Sidebar visible.
* Topbar visible.
* Tables full-width.
* KPI cards in 3 or 4 columns.
* Forms in 2 columns when appropriate.
* Detail pages use tabs/sections.

### Tablet

* Sidebar may collapse.
* Cards use 2 columns.
* Tables may scroll horizontally.
* Forms may use 1 or 2 columns depending on width.

### Mobile

* Sidebar becomes drawer or bottom navigation.
* Content stacks vertically.
* Tables may become cards or horizontal scroll.
* Primary actions remain visible.
* Forms use 1 column.
* Filters collapse into a panel or drawer.

---

## 23. Component Consistency Rules

All projects must reuse shared components when possible.

Recommended reusable components:

* AppShell
* Sidebar
* Topbar
* PageHeader
* Card
* KpiCard
* DataTable
* Badge
* Button
* Input
* Select
* DatePicker
* Modal
* Drawer
* Tabs
* EmptyState
* LoadingState
* ErrorState
* ConfirmDialog
* FilterBar
* SearchInput
* Pagination
* AuditTimeline
* DetailSection

Do not create a new visual style for each module.

A button in the insurance app must look like a button in the HR app.

A card in the document system must look like a card in the time tracking system.

A table in the asset system must look like a table in the employee system.

---

## 24. Frontend Development Rules

**Note (added 2026-08-18): this section is generic template guidance for a frontend-only/mock starting phase. It does not describe this project.** This project already has a real backend (Express/Prisma/PostgreSQL, 21 modules) and the frontend already consumes it through real `*ApiService` clients — see `docs/PROJECT_CONTEXT.md` and `docs/BACKEND_API_CONTRACTS.md`. Do not use this section to justify adding a backend, a database, or mock services to this project; it only applies verbatim when this doc kit is reused to bootstrap a new, genuinely frontend-only project.

When building frontend-only projects:

* Do not create a backend.
* Do not create a real database.
* Do not create real APIs.
* Use mock services.
* Use localStorage only if persistence is needed.
* Keep services replaceable by future API calls.
* Do not hardcode business data inside components.
* Use clean TypeScript models.
* Use reusable components.
* Keep business logic out of templates.
* Separate layout, components, pages, services and models.

Recommended structure:

```text
src/
├── app/
│   ├── core/
│   ├── shared/
│   ├── layout/
│   ├── features/
│   ├── models/
│   ├── services/
│   └── app.routes.ts
```

Recommended shared UI structure:

```text
shared/
├── components/
│   ├── button/
│   ├── card/
│   ├── table/
│   ├── badge/
│   ├── empty-state/
│   ├── loading-state/
│   ├── modal/
│   └── form-field/
```

---

## 25. AI-Generated UI Prevention Rules

The UI must not show common AI-generated issues.

Avoid:

* Random card sizes
* Icons too large
* Icons overlapping text
* Excessive spacing
* Generic fake dashboards
* Inconsistent buttons
* Different border radius per component
* Random gradients
* Mixed shadows
* Unclear page hierarchy
* Tables with bad alignment
* Forms with inconsistent input heights
* Text overflowing cards
* Mobile layouts stretched to desktop
* Placeholder text left in final screens
* Decorative sections without business value
* Repeated generic cards with no purpose

Always review:

* Alignment
* Spacing
* Density
* Hierarchy
* Readability
* Consistency
* Responsiveness
* Business usability

---

## 26. Standard Screen Acceptance Criteria

A screen is acceptable only if:

* It looks professional on desktop.
* It is usable on mobile.
* It uses the shared layout structure.
* Cards are aligned.
* Text does not overflow.
* Buttons are consistent.
* Tables are readable.
* Forms are clean and grouped.
* Empty states exist.
* Loading states exist.
* Error states exist.
* Main actions are clear.
* Secondary actions are predictable.
* Statuses use badges.
* Data relationships are understandable.
* The page uses available desktop width.
* The page does not look like a generic AI-generated interface.

---

## 27. Required Visual Validation Per Project

Every project must visually validate these screens:

* Login
* Dashboard
* List pages
* Detail pages
* Create forms
* Edit forms
* Settings
* Users and roles
* Reports
* Empty states
* Loading states
* Error states
* Permission blocked states
* Tables with few records
* Tables with many records
* Forms with validation errors
* Long text content
* Responsive mobile navigation
* Responsive tablet layout

---

## 28. Recommended Default Theme

Unless a project defines a specific brand, use this default enterprise theme:

```css
:root {
  --font-family-base: "Inter", system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;

  --color-primary: #1d4ed8;
  --color-primary-hover: #1e40af;
  --color-primary-light: #dbeafe;

  --color-bg-app: #f8fafc;
  --color-bg-surface: #ffffff;
  --color-bg-subtle: #f1f5f9;

  --color-text-primary: #0f172a;
  --color-text-secondary: #475569;
  --color-text-muted: #64748b;
  --color-text-inverse: #ffffff;

  --color-border-light: #e2e8f0;
  --color-border-default: #cbd5e1;

  --color-success: #16a34a;
  --color-success-bg: #dcfce7;

  --color-warning: #d97706;
  --color-warning-bg: #fef3c7;

  --color-danger: #dc2626;
  --color-danger-bg: #fee2e2;

  --color-info: #2563eb;
  --color-info-bg: #dbeafe;

  --radius-sm: 6px;
  --radius-md: 8px;
  --radius-lg: 12px;
  --radius-xl: 16px;

  --shadow-card: 0 1px 2px rgba(15, 23, 42, 0.04);

  --space-1: 4px;
  --space-2: 8px;
  --space-3: 12px;
  --space-4: 16px;
  --space-5: 20px;
  --space-6: 24px;
  --space-8: 32px;
}
```

---

## 29. Final Design Goal

Every company application must feel like part of the same professional software ecosystem.

A user should be able to move from one internal system to another and immediately recognize:

* Same layout structure
* Same navigation logic
* Same card design
* Same table design
* Same form style
* Same buttons
* Same colors
* Same typography
* Same status badges
* Same level of polish

The final result must look like a serious enterprise platform, not a collection of unrelated prototypes.

The UI must support real business work, daily operations, data management, document tracking, employee management, insurance management, financial analysis and reporting.

---

## 30. Global Date Formatting Policy (Etapa 15M.21)

The app is Argentina-only. Every date shown to a user, anywhere in the UI (tables, cards, timelines, modals, tooltips, toasts, banners, notifications, audit trails, exports' on-screen previews), must be presented as:

```text
DD/MM/AAAA
```

When it includes a time, it must be:

```text
DD/MM/AAAA · HH:mm
```

Example: `21/09/2026` or `21/09/2026 · 14:35`.

Never show a user a raw technical value such as `2026-09-21`, `2026-09-21T14:35:00.000Z`, `2026-09` (a bare period), a `Date.toString()`, or a 12-hour time with `a. m.`/`p. m.` — Node's ICU data defaults the `es-AR` locale to 12-hour time unless `hour12: false` is set explicitly.

### Calendar dates vs. timestamps — never treat them the same

* **Calendar date** (`@db.Date` in Prisma — `TimeEntry.date`, `Novelty.fromDate`/`toDate`, `effectiveFrom`/`effectiveTo`, `birthDate`, `operationalDate`, holiday dates): represents a day with no associated time. Format it **without** any timezone conversion — re-parsing it as an instant and converting to Argentina time can shift it a day backward. Frontend: `formatCalendarDate` (`frontend/src/utils/date.ts`). Backend, for copy embedded in notification/audit text: `formatArgentinaDate` (`backend/src/shared/datetime/argentinaTime.ts`).
* **Instant / timestamp** (`@db.Timestamptz` — `createdAt`, `updatedAt`, `startAt`, `endAt`, `actualAt`, `uploadedAt`, `disabledAt`): represents a real moment. It **must** be converted to Argentina time (`America/Argentina/Cordoba`, UTC-3, no DST) before display. Frontend: `formatInstantDate` / `formatInstantTime` / `formatDateTime` (`frontend/src/utils/date.ts`). Backend: `formatArgentinaTime` for the time part, `argentinaDateParts`/`argentinaDateKey` for the date part (`backend/src/shared/datetime/argentinaTime.ts`).
* A monthly period (`"YYYY-MM"`, e.g. `TimeEntry.period`, `MonthlyTimeClosure.period`) is humanized as `"septiembre de 2026"`, never shown as `"2026-09"`. Frontend: `formatPeriodLabel` (`frontend/src/utils/period.ts`). Backend: `humanizePeriodEs` (`backend/src/shared/datetime/argentinaTime.ts`).

Reuse these canonical helpers — do not add a new ad-hoc `toLocaleDateString`/`toLocaleString`/`Intl.DateTimeFormat` call per screen. Each redundant formatter is another place the 12-hour/AM-PM default or a day-shift bug can silently reappear.

This rule does **not** apply to: the technical `value` of an `<input type="date">`/`type="month">` (`YYYY-MM-DD`/`YYYY-MM` is correct there), URL query params, CSV/TXT/API export formats required by external integrations (e.g. Finnegans), or internal request/response payload fields meant to be formatted by the consumer.
