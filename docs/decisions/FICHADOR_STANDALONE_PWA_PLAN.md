# Fichador como app independiente (PWA) — Etapa 1: diagnóstico y plan

> Estado: plan aprobado. **F0 cerrada para el entorno de desarrollo actual** (2026-10-06, ver [§18](#18-f0--implementación-y-resultado)); la medición de `TRUST_PROXY_HOPS` es requisito previo del primer deploy real del backend. F1 cerrada (2026-10-06, [§19](#19-f1--fichador-standalone-implementación)). **F2 cerrada a nivel de repositorio: READY FOR DEPLOY — validación real de infraestructura diferida** (2026-10-06, [§20](#20-f2--despliegue-independiente), decisión en §20.12); no bloquea el desarrollo local. **F3 implementada en local** (2026-10-06, [§21](#21-f3--pwa-local)). **F4 cerrada y migrada únicamente en staging** (2026-10-06, [§22](#22-f4--modelo-persistente-clockdevice)). **F5 implementada: enrolamiento individual y administración RRHH** ([§23](#23-f5--enrolamiento-y-administración-de-dispositivos)). **F6 cerrada definitivamente** (2026-10-07): autenticación individual obligatoria, validada con una fichada real controlada en staging ([§24](#24-f6--autenticación-individual-obligatoria-en-las-fichadas), §24.9). **F7 cerrada** (2026-10-13): `/api/clock/*` en paralelo con el legacy, `source = KIOSK`, cooldown y auditoría con el dispositivo como actor técnico, validada con una fichada real en staging ([§26](#26-f7--contrato-operativo-de-kiosco-backend)). **F7.1 cerrada** (2026-10-13): hardening de transición antes de F8 —el source de la jornada sobrevive al cutover legacy → `/api/clock` y el reintento idempotente de un cooldown conserva `retryAfterSeconds`— (§26.12–§26.13). **F8 cerrada** (2026-10-14): la PWA usa sólo `/api/clock/*`, recupera un resultado incierto con el mismo `requestId` (reenvío ante `404`), muestra el cooldown con cuenta regresiva y confirma con la hora del servidor antes de volver sola al inicio ([§27](#27-f8--cutover-del-cliente-a-apiclock)); F8.1 agrega una espera local corta si un cooldown llega sin `retryAfterSeconds` (§27.11). **F9 cerrada** (2026-10-14): heartbeat del dispositivo, conectividad derivada en el panel de RRHH, edición de nombre y establecimiento, limpieza de solicitudes `PENDING` abandonadas y "Kiosco · <dispositivo>" en Asistencia, validada en staging ([§28](#28-f9--heartbeat-y-gestión-operativa-de-dispositivos)). **F10 cerrada** (2026-10-15): pantalla encendida mientras el kiosco opera, cámara por fichada con la foto congelada durante el envío y pausa al pasar a segundo plano, jerarquía de acciones y guía de instalación y Acceso guiado; la validación en iPad real queda para F12 ([§29](#29-f10--operación-de-kiosco-pantalla-cámara-e-instalación)); F10.1 libera la cámara en el acto si no llega a arrancar o el detector no carga (§29.15). **F11 cerrada** (2026-10-15): retiro del alias `/time-entries/clock/*` y del `/fichador` del admin, límites de body por ruta con parseo después de autenticar, CSP del fichador enforced y auditoría de fichada en la misma transacción; `kioskId`, la clave no exportable y el rate limit compartido quedan diferidos con su razón ([§30](#30-f11--hardening-y-retiro-del-legado)). **Próxima etapa: F12 (piloto), pendiente de aprobación.**
> Los §1–§17 son el diagnóstico read-only original sobre `main @ 697968a` y describen el estado **previo** a F0 (por ejemplo, las rutas sin foto de §2 ya no existen).
> **Numeración:** la secuencia vigente de etapas es la de [§25](#25-secuencia-vigente-de-etapas-reconciliada-el-2026-10-07). Los números F6–F15 de §17 y las referencias a etapas futuras dentro de §12–§23 usan la numeración **original** y se leen con la tabla de equivalencias de §25.1.

---

## 0. Resumen ejecutivo

1. **El fichador ya es casi autocontenido en frontend**: 3 archivos propios (`TimeClockPage.tsx`, `FaceCaptureModal.tsx`, `timeClockApiService.ts`) + 5 dependencias chicas compartidas. Extraerlo es un **movimiento**, no una duplicación.
2. **El backend ya tiene una lógica de fichada sólida y reutilizable** (`clockPhotoPunchIdempotent` → `clockPhotoPunch`): timestamp de servidor, idempotencia por `requestId`, índice único "una jornada abierta por empleado", compensación de evidencia, auditoría. Lo que falta es **identidad**, no lógica.
3. **El modelo de seguridad actual es efectivamente público**: el "token de dispositivo" es un único secreto global (`CLOCK_DEVICE_TOKEN`) embebido en el bundle JS de la app administrativa, que se sirve sin login. Cualquiera que abra `gestion.*/fichador` puede extraerlo. Con él se puede: enumerar empleados activos con **DNI + legajo**, y **fichar entrada/salida de cualquier empleado sin foto** por endpoints legacy que el frontend ya no usa.
4. **`AttendancePunch.deviceId` y `kioskId` existen pero nunca se escriben**. No hay modelo de dispositivo. Hace falta `ClockDevice`.
5. **Rate limiting probablemente global**: Express no tiene `trust proxy`; detrás del proxy de Render todas las requests comparten IP → un único bucket de 30 req / 5 min para **todos** los kioscos. Un solo reintento de verificación (hasta 30 polls) puede agotarlo. La IP guardada en cada fichada probablemente es la del proxy.
6. **No hay nada de PWA** (sin manifest, sin service worker, sin íconos, sin `public/`). No hay `netlify.toml` en el repo (la configuración de deploy vive fuera del repo).

Recomendación: aprobar el plan F0–F15 de §17. F0 (higiene de backend, sin cambios de schema) se puede hacer ya y elimina los dos riesgos más graves sin esperar a la nueva app.

---

## 1. Mapa exacto del fichador actual

### 1.1 Frontend (`frontend/`)

| Archivo | Líneas | Rol | Destino |
|---|---|---|---|
| `src/pages/TimeClockPage.tsx` | 318 | Pantalla completa: búsqueda, estado, botones IN/OUT, orquestación del intento, verificación por polling | **Mover** a `fichador/` y reescribir sobre el nuevo API |
| `src/components/time-clock/FaceCaptureModal.tsx` | 275 | Cámara (`getUserMedia`), detección MediaPipe, brillo, captura JPEG + miniatura | **Mover** casi intacto (lógica de cámara reutilizable) |
| `src/services/api/timeClockApiService.ts` | 171 | 6 llamadas a `/time-entries/clock/*` con header `x-clock-device-token` | **Mover** y reescribir contra `/api/clock/*` |
| `src/pages/TimeClockPage.test.tsx` | 6 tests | Sin selector de concepto, payload IN/OUT, error de estado | **Mover** y ampliar |

Puntos de montaje y referencias en la app administrativa (a eliminar en el cutover):

- `src/App.tsx:38` — `lazy(() => import("./pages/TimeClockPage"))`
- `src/App.tsx:58` — ruta `/fichador` **sin login** (árbol no autenticado)
- `src/App.tsx:71` — ruta `/fichador` **dentro de `<AppShell>`** (con sidebar) si hay sesión
- `src/app/navigation.tsx:63` — link "Fichador" en el menú
- `.env*` — `VITE_CLOCK_DEVICE_TOKEN`
- `src/styles.css:1964-2246` — bloques `.clock-*` y `.face-*`

Dependencias compartidas que usa el fichador:

| Dependencia | Acoplamiento | Decisión |
|---|---|---|
| `services/api/apiClient.ts` (`apiRequest`, `ApiError`) | **Alto**: trae refresh de JWT, `sessionStorage` de tokens admin, mapa de ~90 códigos de error administrativos, evento global `app:api-error` | **No reutilizar.** El fichador tiene su propio cliente mínimo (~60 líneas) sin JWT |
| `components/ui/Button.tsx` (29), `Modal.tsx` (34), `LoadingState.tsx` (21) | Bajo, pero estilos pensados para escritorio denso | Reescribir versiones kiosco (targets táctiles grandes); son triviales |
| `utils/date.ts` (`formatDateTime`) | Bajo | Copiar la única función usada (formato Argentina) o pasar a módulo compartido (ver §5) |
| `styles.css` (tokens `:root`, `.button`, `.modal`, `.error`, `.eyebrow`) | Medio: 2566 líneas de CSS admin cargadas por el kiosco | Hoja propia en `fichador/` con los tokens de color/tipografía copiados conscientemente |
| `lucide-react`, `@mediapipe/tasks-vision` | Paquetes npm | Dependencias propias de `fichador/package.json` |
| `main.tsx`: `AuthProvider`, `ApiErrorNotice`, `AppDialogHost`, `BrowserRouter` | Envuelven al fichador hoy | **No** en la app nueva |

Timers y estados de `TimeClockPage`:

- reloj de pantalla: `setInterval` 1 s con hora del **dispositivo** (solo display);
- búsqueda: debounce 250 ms, mínimo 2 caracteres;
- intento: `requestId = crypto.randomUUID()` al tocar IN/OUT (`:119`, `:126`), reusado en reintento;
- "lento": aviso a los 4 s; timeout HTTP 20 s (`AbortSignal.timeout`);
- verificación tras error de red: polling a `/clock/attempts/:id` cada 1,5 s, **hasta 30 veces** (`:141-153`);
- si no se confirma: `attemptLocked` queda en `true` y la pantalla queda bloqueada con "avisá a RRHH" (`:191-201`) — **callejón sin salida hasta recargar**;
- jornada abierta > 20 h → habilita "Marcar nuevo ingreso".

Cámara (`FaceCaptureModal`):

- `getUserMedia({ facingMode: "user", 1280×720 })`, se abre por fichada y se cierra al confirmar/cancelar;
- MediaPipe BlazeFace cargado **en runtime desde CDNs de terceros** (`FaceCaptureModal.tsx:29-30`: `storage.googleapis.com` y `cdn.jsdelivr.net`);
- detección cada 220 ms, brillo < 42 → `LOW_LIGHT`, valida centrado y tamaño;
- captura foto 800 px q0.84 + miniatura 240 px q0.76 como data URL;
- envía `faceValidationStatus` calculado en el navegador (no verificado en servidor).

Autenticación actual del frontend del fichador: ninguna de usuario (`auth: false`), solo el header estático `x-clock-device-token` (`timeClockApiService.ts:9-12`).

### 1.2 Backend (`backend/`)

| Archivo | Rol |
|---|---|
| `src/modules/time-entries/timeEntries.routes.ts:35-53` | Router `/time-entries/clock/*`, rate limiter propio + `requireClockDeviceToken` |
| `src/middlewares/clockDeviceAuth.ts` | Comparación `timingSafeEqual` contra `env.CLOCK_DEVICE_TOKEN` (falla cerrado en production si falta) |
| `src/modules/time-entries/timeEntries.controller.ts:15-80` | 9 handlers de clock |
| `src/modules/time-entries/timeEntries.service.ts` | `clockSearch`, `clockStatusByEmployee`, `clockPunchAttemptStatus` (`:1254`), `clockPhotoPunchIdempotent` (`:1277`), `clockPhotoPunch` (`:1338`), legacy `clockIn/Out*` (`:1598-1729`), `clockAttemptHash` (`:709`), almacenamiento de evidencia (`:589`) |
| `src/modules/time-entries/timeEntries.repository.ts` | `searchEmployeesForClock` (`:1322`), `findClockValidationContext` (`:1372`), `createOpenWorkShift`/`rolloverExpiredOpenWorkShift`/`closeOpenWorkShift`, `createClockPunchAttempt` (`:498`), `punchEvidenceData` (`:177`) |
| `src/modules/time-entries/timeEntries.schemas.ts:108-152` | Zod: `clockByDniSchema`, `clockByEmployeeSchema`, `clockEmployeeSearchQuerySchema`, `clockPhotoPunchSchema` |
| `src/modules/time-entries/clockPunchMaintenance.ts` | Scheduler de 60 s: expira intentos `PROCESSING`, retención 30 días, jobs de inactividad (reutilizable para limpiar enrolamientos vencidos) |
| `scripts/clock-staging-matrix.ts` | Matriz de staging: usa **solo** `photo-punch` y `attempts` |

---

## 2. Rutas actuales

Todas bajo `/api/time-entries/clock`, montadas **antes** de `requireAuth`, con `clockRateLimiter` (30 req / 5 min por IP) + `requireClockDeviceToken`:

| Método y ruta | ¿La usa el frontend? | Qué hace | Observación |
|---|---|---|---|
| `GET /clock/employees?search=` | Sí | Busca activos por nombre/apellido (`contains`, 12 resultados) | Devuelve **DNI + legajo** |
| `POST /clock/status` `{employeeId}` | Sí | Jornada abierta + `hourConcepts` | `hourConcepts` ya no se usa en UI |
| `POST /clock/photo-punch` | Sí | Fichada con foto, idempotente | Camino oficial |
| `GET /clock/attempts/:requestId?employeeId=` | Sí | Estado del intento | |
| `POST /clock/in` `{employeeId}` | **No** | Ingreso **sin foto** | Legacy, sin idempotencia, sin auditoría |
| `POST /clock/out` `{employeeId}` | **No** | Salida **sin foto** | Ídem |
| `POST /clock/status-by-dni` `{dni}` | **No** | Estado por DNI | Legacy |
| `POST /clock/in-by-dni` `{dni}` | **No** | Ingreso **sin foto por DNI** | Legacy |
| `POST /clock/out-by-dni` `{dni}` | **No** | Salida **sin foto por DNI** | Legacy |

No existe ningún endpoint `/api/clock/*` ni nada relacionado con dispositivos.

---

## 3. Modelo de seguridad actual

**Cómo se protege `/fichador` (frontend):** no se protege. Es una ruta pública de la SPA administrativa. Si no hay sesión renderiza solo el fichador; si hay sesión RRHH en esa pestaña, lo renderiza **dentro del layout administrativo con sidebar**. Cualquier otra URL sin sesión muestra el `LoginPage` administrativo.

**Cómo se protege el backend:** un secreto compartido global (`x-clock-device-token`), igual para todos los kioscos, embebido en el chunk JS de `TimeClockPage` (que el bundle admin sirve públicamente). En dev/test/demo sin configurar, pasa todo (con warning).

**Reutilización de credenciales administrativas:** hoy no hay cruce: los endpoints admin exigen `Authorization: Bearer <JWT>` (`middlewares/auth.ts`) y no aceptan el token de kiosco; los `/clock/*` no leen el JWT. Esa separación natural hay que **preservarla y testearla** en la arquitectura nueva.

**Sesión compartida:** la autenticación admin no usa cookies (no hay `cookie-parser`); el JWT y el refresh viven en `sessionStorage` del origen `gestion.*` (`apiClient.ts:206-220`). Hoy el fichador comparte ese origen. Con un subdominio propio, el almacenamiento queda **aislado por origen** automáticamente.

**¿El frontend del fichador carga módulos administrativos?** Sí, parcialmente: el chunk principal incluye `AuthProvider`, `AppShell`, `navigation`, `LoginPage` y las 2566 líneas de CSS admin. Las páginas admin son lazy y no se descargan salvo navegación, pero las rutas existen.

---

## 4. Riesgos (estado actual)

| # | Riesgo | Severidad | Evidencia |
|---|---|---|---|
| R1 | Token de kiosco efectivamente público (bundle de un sitio sin login) | **Alta** | `timeClockApiService.ts:10`, `SECURITY_STANDARDS.md:72` lo reconoce |
| R2 | Fichar entrada/salida de cualquier empleado **sin foto** con `curl` (endpoints legacy por `employeeId` o DNI) | **Alta** | `timeEntries.routes.ts:47-48,51-53`; sin consumidores en frontend ni scripts |
| R3 | Enumeración de empleados activos con DNI y legajo (2 letras → 12 resultados) | **Alta** (PII) | `repository.ts:1322-1354`, `service.ts:1228` |
| R4 | Sin identidad de dispositivo: imposible saber qué kiosco fichó o revocar uno solo | Alta | `deviceId`/`kioskId` sin escrituras (grep vacío) |
| R5 | Rate limit probablemente global (sin `trust proxy` detrás de Render) → un actor o un pico de cambio de turno bloquea **todos** los kioscos; la IP auditada sería la del proxy | Alta (operativa) | `app.ts` sin `trust proxy`; `requestAuditContext` usa `req.ip`. **Verificar** en logs de Render (`ERR_ERL_UNEXPECTED_X_FORWARDED_FOR`) |
| R6 | El polling de verificación (hasta 30 req) consume el mismo bucket de 30 req | Media | `TimeClockPage.tsx:141-153` |
| R7 | Pantalla bloqueada tras intento no confirmado (requiere recargar) | Media (UX) | `TimeClockPage.tsx:191-205` |
| R8 | La respuesta de salida devuelve `entries` y `timeSegments` internos al kiosco y los persiste en `ClockPunchAttempt.response` | Media | `service.ts:1583-1584` |
| R9 | `express.json({limit: "40mb"})` global se parsea **antes** de la autenticación del kiosco | Media | `app.ts` |
| R10 | Validación facial reportada por el cliente | Media (conocido) | `service.ts:1344-1349`, `SECURITY_STANDARDS.md:57` |
| R11 | MediaPipe se baja de CDNs de terceros en cada uso: disponibilidad, CSP, cadena de suministro, incompatible con PWA offline-shell | Media | `FaceCaptureModal.tsx:29-30` |
| R12 | Kiosco expone el login administrativo y, si alguien inicia sesión en esa pestaña, la navegación admin completa | Media | `App.tsx:54-71` |
| R13 | Auditoría de fichada diferida con `setTimeout(500).unref()` → se pierde si el proceso cae; actor nulo (no hay usuario ni dispositivo) | Baja | `service.ts:696-707`; deuda §10 de `PERFORMANCE_STANDARDS.md` para caminos legacy |
| R14 | Sin cooldown: ingreso y salida del mismo empleado con segundos de diferencia generan una jornada de 0 min | Baja hoy; **Alta con reconocimiento facial automático** | `clockPhotoPunch` sólo bloquea doble ingreso abierto |

---

## 5. Archivos reutilizables

**Backend — se reutiliza tal cual (núcleo de la fichada, no se duplica):**

- `timeEntriesService.clockPhotoPunchIdempotent` / `clockPhotoPunch` / `clockPunchAttemptStatus`: se les agrega un parámetro `deviceContext` (id del dispositivo) y nada más. El nuevo módulo `clock` es una **capa de transporte** sobre ellos.
- Repositorio: `createOpenWorkShift`, `rolloverExpiredOpenWorkShift`, `closeOpenWorkShift`, `punchEvidenceData` (se extiende con `deviceId`), `createClockPunchAttempt`.
- `storeClockPunchPhoto`, `scheduleClockThumbnail`, `cleanupClockEvidence`, `decodeClockPhoto`.
- `clockPhotoPunchSchema` (base del nuevo schema, sin `employeeId` en la ruta de estado).
- `clockPunchMaintenance.ts` (scheduler de 60 s): se le suma la limpieza de enrolamientos vencidos sin crear otro `setInterval`.
- `createRateLimiter` (se le agrega `keyGenerator`).
- `shared/datetime/argentinaTime.ts`.

**Frontend:**

- `FaceCaptureModal.tsx`: la lógica de cámara/detección/captura se mueve intacta; solo cambian imports de UI.
- La lógica de orquestación de intento de `TimeClockPage` (requestId por intención, verificación) se reescribe sobre la nueva API, conservando la semántica.
- `utils/date.ts → formatDateTime`: una función; se copia al fichador (ver decisión de compartición abajo).

**Decisión sobre código compartido entre `frontend/` y `fichador/`:** **no crear paquete compartido en esta iniciativa.** Motivos:

1. Al terminar la migración, el código de fichada **sale** de `frontend/` (se borra), así que no queda duplicado: es un movimiento.
2. El único candidato real (`apiClient`) es justamente lo que el fichador **no** debe heredar (JWT, refresh, errores admin).
3. Lo que queda en común (tokens de color, `formatDateTime`, un `ApiError` de 10 líneas) no justifica workspaces/aliases entre apps con builds de Netlify independientes.

Si a futuro aparece código compartido sustancial (por ejemplo, el contrato de tipos del API de clock), la opción preferida es `shared/` en la raíz importado vía alias de Vite + `paths` de TS, sin npm workspaces. No se hace ahora.

## 6. Archivos a extraer / eliminar de la app administrativa

Se eliminan de `frontend/` **en el cutover (F12)**, no antes:

- `src/pages/TimeClockPage.tsx`, `src/pages/TimeClockPage.test.tsx`
- `src/components/time-clock/FaceCaptureModal.tsx`
- `src/services/api/timeClockApiService.ts`
- `App.tsx:38,58,71`, `navigation.tsx:63` (reemplazar el link por uno externo a `fichador.*` o quitarlo)
- `styles.css:1964-2246` (bloques `.clock-*`/`.face-*`)
- `@mediapipe/tasks-vision` de `frontend/package.json` (verificar que nada más lo importe)
- `VITE_CLOCK_DEVICE_TOKEN` de `.env.example` y del sitio de Netlify

Backend, también en el cutover: router `/time-entries/clock/*`, `clockDeviceAuth.ts` (+ test), `CLOCK_DEVICE_TOKEN` de `env.ts`, sección "Public clock endpoints" de `SECURITY_STANDARDS.md`.

Los endpoints legacy **sin foto** (`/clock/in`, `/clock/out`, `/*-by-dni`) y sus servicios `clockIn*`/`clockOut*`/`clockInResolved`/`clockOutResolved` se eliminan **ya en F0** (sin consumidores). Antes de borrar los servicios, confirmar que ningún otro módulo los invoque (hoy solo los usa el controller y tests).

---

## 7. Modelo `ClockDevice` propuesto

```prisma
enum ClockDeviceStatus {
  PENDING   // registrado, esperando aprobación de RRHH
  ACTIVE    // puede fichar
  REVOKED   // revocado; terminal, nunca vuelve a ACTIVE
}

model ClockDevice {
  id                String            @id @default(uuid())
  name              String?           // lo pone RRHH al aprobar; null mientras PENDING
  status            ClockDeviceStatus @default(PENDING)
  tokenHash         String            @unique   // SHA-256 hex del deviceSecret
  pairingCodeHash   String?           @unique   // SHA-256 hex; nunca el código en claro
  pairingExpiresAt  DateTime?         @db.Timestamptz(3)
  sectorId          String?           // metadata opcional; no autoriza fichadas
  activatedAt       DateTime?         @db.Timestamptz(3)
  activatedByUserId String?
  revokedAt         DateTime?         @db.Timestamptz(3)
  revokedByUserId   String?
  lastSeenAt        DateTime?         @db.Timestamptz(3)
  lastIp            String?
  lastUserAgent     String?
  lastAppVersion    String?
  createdAt         DateTime          @default(now()) @db.Timestamptz(3)
  updatedAt         DateTime          @updatedAt @db.Timestamptz(3)

  sector        Sector?             @relation(fields: [sectorId], references: [id], onDelete: SetNull)
  activatedBy   User?               @relation("ClockDeviceActivatedBy", fields: [activatedByUserId], references: [id], onDelete: SetNull)
  revokedBy     User?               @relation("ClockDeviceRevokedBy", fields: [revokedByUserId], references: [id], onDelete: SetNull)
  punches       AttendancePunch[]
  attempts      ClockPunchAttempt[]

  @@index([status, lastSeenAt])
  @@index([sectorId])
}
```

Cambios en modelos existentes:

- `AttendancePunch.deviceId` → FK a `ClockDevice` (`onDelete: Restrict`), con `@@index([deviceId, timestamp])`. Verificar en staging que toda la columna esté en `NULL` antes de agregar la FK (el código nunca la escribe).
- `AttendancePunch.kioskId` → **eliminar** en una migración posterior (sin uso; verificar `NULL` en staging).
- `ClockPunchAttempt.deviceId String?` → FK a `ClockDevice` (`onDelete: Restrict`), para atar el intento al dispositivo y que un dispositivo no pueda consultar intentos de otro.
- `WorkShiftSource`: las fichadas de dispositivo enrolado usan el valor **`KIOSK`** que ya existe en el enum, sin uso y ya rotulado "Kiosco" en `AttendancePage.tsx:72` y `auditLabels.ts:104`. Ningún código ramifica lógica por `PUBLIC_CLOCK_PHOTO` (solo labels), así que distinguir legacy vs. dispositivo no requiere enum nuevo.

Campos evaluados y **descartados**:

| Campo | Motivo |
|---|---|
| `code` | Duplica identificación: `pairingCode` resuelve el enrolamiento, `name` la identificación humana, `id` la técnica. Un tercer identificador obliga a mantener unicidad y formato sin uso concreto |
| `registeredAt` | Es `createdAt` |
| `lastTokenRotationAt` | No hay rotación automática en v1. Si un secreto se compromete: revocar y re-enrolar (1 minuto de RRHH). La rotación en caliente requiere handover en dos fases para no dejar kioscos bloqueados; no se justifica todavía |
| `revokeReason` | Va en la descripción del `AuditLog` de la revocación |
| `establishmentId` | F4 adoptó `sectorId` nullable como ubicación opcional pedida por producto. No se usa para autorización. Si el sector se elimina, `ON DELETE SET NULL` conserva el dispositivo y su historia sin ubicación |
| estado `EXPIRED` | Un PENDING vencido no tiene historial: se **borra físicamente** en el job de mantenimiento; el kiosco vuelve a registrarse |

Campo incluido que no estaba en la propuesta original: `lastAppVersion` — en PWA de iOS un service worker viejo puede quedar sirviendo una versión desactualizada durante días; el panel necesita verlo.

Reglas: un dispositivo `ACTIVE` o `REVOKED` con fichadas **nunca** se borra (consistente con la política de historial del repo); solo se revoca. Un `PENDING` puede borrarse.

---

## 8. Flujo de enrolamiento

```
iPad (PWA instalada)                Backend                         RRHH (gestion.*)
────────────────────                ───────                         ────────────────
1. abre fichador.*; IndexedDB vacío
2. POST /api/clock/device/register ─► crea ClockDevice PENDING
                                     genera deviceId, deviceSecret y pairingCode;
                                     persiste sólo sus hashes; expira en 10 min
   ◄─ {deviceId, deviceSecret, pairingCode, pairingExpiresAt}
3. guarda {deviceId, deviceSecret} en IndexedDB
4. muestra "Dispositivo no registrado / Código J7K4-P9QR / vence en 9:59"
5. polling GET /api/clock/device/status (cada 3 s, con su credencial)
                                                                    6. Configuración → Dispositivos
                                                                       → "Aprobar dispositivo"
                                                                       ingresa J7K4-P9QR + nombre
                                                                       (+ establecimiento)
                                     7. UPDATE ... WHERE status=PENDING ◄─ POST /api/clock-devices/approve
                                        AND pairingCodeHash=sha256(?)
                                        AND pairingExpiresAt>now()
                                        → ACTIVE, pairingCodeHash=NULL, activatedAt/By
                                        + AuditLog
8. status → ACTIVE ◄──────────────────
9. entra a la pantalla de fichada; en adelante arranca directo
```

Decisiones:

- **Quién genera el secreto:** el backend (`crypto.randomBytes(32)`, base64url, 43 caracteres) y lo devuelve **una sola vez** en la respuesta de `register`. El secreto ya existe en el dispositivo desde el paso 3, pero es **inerte** hasta la aprobación. Así "entregar la credencial definitiva" no requiere un segundo canal ni un endpoint de "retiro de token" (que sería otra ventana de ataque): aprobar = cambiar `status`.
- **Código:** 8 caracteres de alfabeto Crockford base32 sin ambiguos (`0123456789ABCDEFGHJKMNPQRSTVWXYZ`), generado con `crypto.randomInt`, mostrado como `XXXX-XXXX`, normalizado al ingresar (mayúsculas, sin guion, `O→0`, `I/L→1`). Espacio 32⁸ ≈ 10¹²; colisión entre PENDING imposible en la práctica y además bloqueada por el `@unique`.
- **Duración:** 10 minutos. Si vence, el kiosco muestra "Código vencido — generar nuevo" y vuelve a `register` (registro nuevo; el viejo lo borra el job).
- **Evitar reutilización:** el `UPDATE` condicional es atómico (`count === 1` o error) y pone `pairingCodeHash = NULL`. Un código aprobado o vencido no matchea nunca más. El código en claro sólo se devuelve al registrarlo; nunca se persiste ni se expone como `pairingCodeHash` en un DTO público.
- **Spam de registros:** `register` es público → rate limit propio por IP (por ejemplo 5 / 10 min) + tope global de PENDING simultáneos (por ejemplo 20; si se excede, `429`) + borrado de PENDING vencidos en el scheduler existente.
- **Ingeniería social** ("aprobame el código X" desde un teléfono ajeno): RRHH solo aprueba códigos que ve físicamente en el dispositivo. El panel muestra IP, user agent y antigüedad del PENDING para contrastar. Documentarlo en el instructivo del panel.
- **iOS — punto crítico:** una web app agregada a la pantalla de inicio tiene **almacenamiento separado de Safari**. Si se enrola en Safari y después se instala, la app instalada arranca sin credencial. La app debe detectar si corre standalone (`matchMedia("(display-mode: standalone)")` / `navigator.standalone`) y, si no, mostrar "Instalá la app desde Compartir → Agregar a inicio" **antes** de permitir el enrolamiento (con override de desarrollo).
- **Revocación:** `POST /api/clock-devices/:id/revoke` → `REVOKED`, `revokedAt/By`, `AuditLog`. Efecto inmediato: el middleware consulta la DB en cada request (lookup por PK; volumen bajo; **sin caché**). El kiosco recibe `403 CLOCK_DEVICE_REVOKED`, borra la credencial local y muestra "Dispositivo revocado"; puede volver a registrarse (queda PENDING, requiere aprobación nueva).

---

## 9. Estrategia de token

**Formato:** `Authorization: ClockDevice <deviceId>.<deviceSecret>`

- `deviceId`: UUID público (permite buscar por PK y loguear qué dispositivo falla sin exponer el secreto).
- `deviceSecret`: 256 bits aleatorios, base64url.
- Usar el header `Authorization` con un esquema propio da aislamiento gratis: `requireAuth` exige `Bearer ` y rechaza `ClockDevice` con 401; `requireClockDevice` rechaza `Bearer`.

**En backend:** se guarda solo `tokenHash = SHA-256(deviceSecret)`. Con 256 bits de entropía, bcrypt/argon2 no aportan (esos sirven para contraseñas de baja entropía) y agregarían latencia a cada fichada. La comparación se hace con `crypto.timingSafeEqual` sobre los hashes. El secreto en claro nunca se loguea (agregarlo a `piiRedaction` / `requestLogger`).

**En el dispositivo — opciones evaluadas:**

| Opción | Persistencia en PWA iOS | Exposición a XSS | Veredicto |
|---|---|---|---|
| Cookie `HttpOnly` | Requiere API en el mismo sitio (`api.empresa.com`). Si es CNAME a Render, ITP lo trata como cloaking y **limita la cookie a 7 días**. Agrega CSRF. El jar de cookies de la PWA también está separado de Safari | Baja | Descartada: frágil en iOS para una credencial de larga vida |
| `localStorage` | Sobrevive reinicios. Las web apps de pantalla de inicio están exentas del borrado de 7 días de ITP | Alta (cualquier script del origen la lee) | Aceptable |
| **IndexedDB** | Igual que `localStorage` | Igual que `localStorage` | **Elegida** |
| WebCrypto `CryptoKey` no exportable en IndexedDB + requests firmados | Igual | XSS puede **usar** la clave pero no **exfiltrarla** | Mejor seguridad, pero requiere firma por request, nonce y anti-replay. Queda como evolución en hardening (F12), con el mismo modelo `ClockDevice` (`tokenHash` → `publicKey`) |

Se elige IndexedDB (wrapper mínimo de ~30 líneas, sin librería) porque es el mismo lugar donde viviría una futura `CryptoKey` no exportable, así que la migración a firma no cambia el almacenamiento. Además:

- al enrolar, llamar `navigator.storage.persist()` (Safari 17+) para pedir que no se desaloje bajo presión de espacio;
- **recuperación:** si el almacenamiento se pierde, el kiosco simplemente vuelve a la pantalla de registro; RRHH aprueba de nuevo y revoca el registro viejo. Es una operación de un minuto, no un incidente;
- la mitigación real contra XSS es la superficie mínima: app chica, sin scripts de terceros (MediaPipe self-hosted), CSP estricta (§12).

No se usan IMEI, MAC, serial ni fingerprinting: Safari no los expone de forma fiable y no hacen falta.

---

## 10. Endpoints

**Namespace del dispositivo — `/api/clock/*`** (nuevo módulo `backend/src/modules/clock/`, capa de transporte sobre `time-entries`):

| Método y ruta | Auth | Rate limit | Respuesta |
|---|---|---|---|
| `POST /api/clock/device/register` | Pública | Por IP, 5 / 10 min + tope global de PENDING | `{deviceId, deviceSecret, pairingCode, pairingExpiresAt}` |
| `GET /api/clock/device/status` | Dispositivo `PENDING` o `ACTIVE` | Por dispositivo | `{status, name, pairingCode?, pairingExpiresAt?, serverTime}` |
| `POST /api/clock/device/heartbeat` | `ACTIVE` | Por dispositivo | `{status, serverTime}`; body `{appVersion}` |
| `GET /api/clock/employees?search=` | `ACTIVE` | Por dispositivo | `[{id, legajo, name, dniMasked}]` (ver nota) |
| `GET /api/clock/employees/:id/status` | `ACTIVE` | Por dispositivo | `{employee, openShift: {startAt} \| null}` (sin `hourConcepts`) |
| `POST /api/clock/punches` | `ACTIVE` | Por dispositivo | Resultado de fichada **recortado** (sin `entries`/`timeSegments`) |
| `GET /api/clock/punches/:requestId` | `ACTIVE` | Por dispositivo | Estado del intento; 404 si el intento es de otro dispositivo |

Notas:

- **Un solo endpoint de fichada** (`POST /api/clock/punches`, foto obligatoria) en lugar de `/punch` + `/photo-punch`. No existe camino sin foto en el namespace nuevo. El reconocimiento facial futuro agrega campos al mismo endpoint.
- `GET` para estado (es una lectura; hoy es `POST`).
- `dniMasked`: el kiosco necesita distinguir homónimos; legajo + últimos 3 dígitos del DNI (`***.***.678`) alcanzan sin exponer el DNI completo.
  > **Reemplazado en §32:** el kiosco muestra y recibe el DNI completo y ya no el legajo.
- No se agrega endpoint de "renovar código": si vence, se vuelve a registrar.

**Namespace administrativo — `/api/clock-devices/*`** (JWT + rol RRHH; **no** bajo `/api/clock`, para que los dos middlewares nunca se mezclen en un mismo router):

| Método y ruta | Uso |
|---|---|
| `GET /api/clock-devices` | Listado con conectividad derivada (§13) |
| `POST /api/clock-devices/approve` `{pairingCode, name, sectorId?}` | Aprobación |
| `PATCH /api/clock-devices/:id` `{name?, sectorId?}` | Renombrar o reubicar |
| `POST /api/clock-devices/:id/revoke` | Revocación |
| `DELETE /api/clock-devices/:id` | Solo para `PENDING` (409 en cualquier otro estado) |

Todas las escrituras administrativas pasan por `auditService.register` con `userId`.

Según CLAUDE.md, el módulo nuevo se documenta en `BACKEND_API_CONTRACTS.md`, `ARCHITECTURE_STANDARDS.md` y `PROJECT_CONTEXT.md` en el mismo cambio.

---

## 11. Middleware `requireClockDevice`

```ts
requireClockDevice({ allowPending?: boolean }): RequestHandler
```

1. Parsear `Authorization: ClockDevice <uuid>.<base64url43>`; formato inválido → `401 CLOCK_DEVICE_UNAUTHORIZED`.
2. `prisma.clockDevice.findUnique({ where: { id } })` (vía repositorio del módulo); no existe → `401 CLOCK_DEVICE_UNAUTHORIZED`.
3. `timingSafeEqual(sha256(secret), tokenHash)`; distinto → `401 CLOCK_DEVICE_UNAUTHORIZED`.
4. `REVOKED` → `403 CLOCK_DEVICE_REVOKED`.
5. `PENDING` y `!allowPending` → `403 CLOCK_DEVICE_PENDING`.
6. `req.clockDevice = { id, name, sectorId, status }` (augmentación de tipos de Express; **nunca** setea `req.user`).
7. Toque de presencia con throttle: si `lastSeenAt` tiene más de 60 s, `UPDATE lastSeenAt, lastIp, lastUserAgent` sin bloquear la respuesta (con `catch` logueado).

Reglas asociadas:

- El kiosco **solo** borra su credencial local ante `CLOCK_DEVICE_REVOKED` o `CLOCK_DEVICE_UNAUTHORIZED` confirmados. Nunca ante 5xx o error de red: un bug transitorio no debe forzar re-enrolar todos los kioscos.
- `trust proxy` con el número de saltos **medido** en el deploy real (`TRUST_PROXY_HOPS`, implementado en F0, ver §18.5). No se toma ningún valor de documentación ni de ejemplos externos: un valor incorrecto deja la IP del proxy o permite falsificarla vía `X-Forwarded-For`.
- Rate limiter de dispositivo con `keyGenerator: req => req.clockDevice.id`, montado **después** del middleware. Por IP solo para `register`.
- Body parser: montar el router `/api/clock` **antes** del `express.json({limit: "40mb"})` global, con su propio parser de 6 MB aplicado **después** de `requireClockDevice` (en `register`, 1 KB). Así nadie no autenticado sube 40 MB.
- **Aislamiento a testear explícitamente** (supertest sobre `createApp()`): credencial de dispositivo contra `/employees`, `/users`, `/workforce`, `/hour-concepts`, `/audit`, `/clock-devices` → 401; JWT válido de RRHH contra `/api/clock/punches` → 401.

---

## 12. PWA

Estado actual: no existe nada (sin `public/`, sin manifest, sin service worker, sin íconos, `index.html` sin metas de iOS).

Lo necesario en `fichador/`:

- `manifest.webmanifest`: `name`, `short_name: "Fichador"`, `start_url: "/"`, `scope: "/"`, `display: "standalone"`, `orientation` (definir con piloto: probablemente `portrait`), `background_color`/`theme_color`, íconos 192/512 + `maskable`.
- `index.html`: `<link rel="apple-touch-icon" sizes="180x180">`, `apple-mobile-web-app-capable`, `apple-mobile-web-app-status-bar-style`, `viewport-fit=cover` + `env(safe-area-inset-*)` en CSS.
- Service worker con `vite-plugin-pwa` (Workbox `generateSW`):
  - precache del app shell **y de MediaPipe** (WASM + `.tflite` self-hosted en `public/mediapipe/`, versión fijada), así la cámara no depende de CDNs de terceros;
  - `/api/*` en **NetworkOnly** (nunca cachear respuestas de fichada ni estado);
  - actualización: `registerType: "autoUpdate"` + recarga automática solo cuando el kiosco está ocioso (sin modal abierto ni intento en curso). Un kiosco no tiene a quién preguntarle "¿actualizar?".
- Instalabilidad en iOS: no existe `beforeinstallprompt`; mostrar instrucciones de "Agregar a inicio" cuando no corre standalone (ver §8).
- Kiosco: Screen Wake Lock API (Safari 16.4+) para que la pantalla no se apague; documentar "Acceso guiado" de iOS para bloquear el iPad dentro de la app.
- **A validar en el piloto:** en web apps standalone de iOS el permiso de cámara puede volver a pedirse tras relanzar la app según la versión de iOS. Medirlo en el iPad real antes de decidir si la cámara queda abierta permanentemente o se abre por fichada (hoy se abre por fichada).

---

## 13. Heartbeat y conectividad

- Cada **2 min** mientras la app está visible, más uno inmediato en `visibilitychange → visible` y en el evento `online`.
- Body `{appVersion}`; respuesta `{status, serverTime}`. Con `serverTime` el kiosco calcula el desfasaje y muestra un reloj corregido. El reloj del dispositivo nunca es autoridad.
- Si la respuesta es `REVOKED` → pantalla de revocado.
- Conectividad derivada **al leer** (no se persiste un estado):
  - **En línea:** `lastSeenAt` ≤ 5 min;
  - **Visto recientemente:** ≤ 60 min;
  - **Sin conexión:** > 60 min o nunca.
  - Umbrales como constantes del módulo, no como env vars, hasta que haya una necesidad real.
- iOS suspende JS con la pantalla apagada o la app en segundo plano: el heartbeat se detiene. Por eso el Wake Lock y el Acceso guiado son parte de la operación, no opcionales.
- Efecto secundario: un ping cada 2 min mantiene despierta la instancia de Render (evita cold starts en la primera fichada del día). Considerarlo en el costo del plan de Render.

---

## 14. Timestamp, idempotencia y offline

### 14.1 Timestamp — confirmado

La hora oficial **ya** sale del servidor: `const now = new Date()` en `clockPhotoPunch` (`service.ts:1343`), tomada al procesar la request y **antes** de subir la foto. El schema de entrada no acepta ningún timestamp del cliente. Se persiste en columnas `TIMESTAMPTZ`. Se mantiene igual. En el contrato nuevo: no se acepta ninguna hora del cliente, y la pantalla de confirmación muestra la hora que devuelve el servidor.

### 14.2 Idempotencia — estado actual

- `ClockPunchAttempt.requestId @unique` + `requestHash` (SHA-256 de empleado, tipo, concepto, estado facial, score, **foto y miniatura**).
- Mismo `requestId` y mismo payload → devuelve el resultado guardado (`COMPLETED`), el error guardado (`FAILED`) o `409 CLOCK_ATTEMPT_PROCESSING`.
- Mismo `requestId` y payload distinto → `409 CLOCK_IDEMPOTENCY_KEY_REUSED`.
- `PROCESSING` con más de 60 s → `FAILED` por timeout al consultarlo; el scheduler también los expira; retención de 30 días.
- Defensa de base de datos: índice único parcial `WorkShift_one_open_per_employee` (doble ingreso concurrente → 409 limpio); `WORK_SHIFT_ALREADY_CLOSED` (doble salida → 409).

### 14.3 Qué falta y propuesta

| Caso | Hoy | Propuesta |
|---|---|---|
| Doble click | `submitGuardRef` + botón deshabilitado + `requestId` por intención | Se mantiene |
| Reintento de red | Polling hasta 30 veces; si el intento **nunca llegó** al servidor (404 constante), pantalla bloqueada | Tras 2 respuestas 404, **reenviar el mismo payload con el mismo `requestId`** (seguro por la idempotencia; la foto capturada se conserva en memoria). Máximo 3 reenvíos y luego mensaje claro **sin bloquear** el kiosco |
| Polling consume el rate limit | Bucket compartido | Rate limit por dispositivo (§11) con un presupuesto que contemple la verificación |
| Dos fichadas idénticas en segundos (IN→IN) | Bloqueado por el índice único | Se mantiene |
| IN→OUT u OUT→IN del mismo empleado en segundos | **Permitido** (jornada de 0 min) | **Cooldown en backend**: si la última `AttendancePunch` válida del empleado tiene menos de `CLOCK_PUNCH_COOLDOWN_SECONDS` (default 60), responder `409 CLOCK_PUNCH_COOLDOWN` con "Ya registraste tu ingreso a las 08:01". Se evalúa dentro del flujo existente, antes de guardar la foto |
| Doble detección (reconocimiento automático futuro) | — | Cooldown de backend + ventana de supresión en cliente por empleado reconocido |
| Intento consultado desde otro kiosco | Requiere `employeeId` en query | El intento se ata a `deviceId`; otro dispositivo recibe 404 |

`requestId` sigue siendo UUID v4 global único; no hace falta unicidad compuesta con `deviceId`.

### 14.4 Offline — v1 no ficha sin conexión

- Estado "Sin conexión" si falla el heartbeat **o** `navigator.onLine === false` (en iOS `onLine` no es fiable por sí solo; el heartbeat manda).
- Con "Sin conexión" los botones de fichada quedan deshabilitados y se muestra un banner claro con el último contacto exitoso.
- El service worker nunca encola requests de `/api/*`.
- **Futuro, fuera de alcance:** una cola offline necesita hora confiable sin servidor (timestamp firmado por dispositivo con desfasaje conocido), reconciliación contra jornadas abiertas/cerradas por otros caminos y una política de RRHH para fichadas tardías. Es una etapa propia.

---

## 15. Deploy

> **Superseded for public staging by [PUBLIC_STAGING_PLAN.md](PUBLIC_STAGING_PLAN.md)
> (2026-10-16).** Esta sección conserva el diseño original. Desde entonces el
> repo versiona `fichador/netlify.toml` y `frontend/netlify.toml`, no hay
> todavía ningún backend desplegado y el destino elegido para public staging
> es Render Starter en la región `virginia`.

**Situación actual:** en el repo no hay `netlify.toml`, `_redirects` ni `_headers`; la configuración de Netlify (build, SPA fallback, env) vive en la UI. El backend está en Render y la base en Neon. `vite.config.ts` no tiene proxy: el frontend llama directo a `VITE_API_URL`. CORS es una allowlist explícita (`CORS_ORIGIN`, separada por comas, `credentials: true`).

**Propuesta:**

```
Netlify sitio "gestion"   base: frontend/   → gestion.empresa.com
Netlify sitio "fichador"  base: fichador/   → fichador.empresa.com
Render  backend único                        → api.empresa.com (dominio propio recomendado)
Neon    base única
```

- Un `netlify.toml` versionado **en cada base** (`frontend/netlify.toml`, `fichador/netlify.toml`): `command = "npm run build"`, `publish = "dist"`, fallback SPA `/* → /index.html 200`, y `ignore = "git diff --quiet $CACHED_COMMIT_REF $COMMIT_REF -- ."` para no rebuildear un sitio cuando solo cambió el otro.
- Headers del fichador (en su `netlify.toml`):
  - `Content-Security-Policy: default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:; connect-src 'self' https://api.empresa.com; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'self'; frame-ancestors 'none'` (MediaPipe necesita `'wasm-unsafe-eval'`);
  - `Permissions-Policy: camera=(self), microphone=(), geolocation=()`;
  - `Cache-Control: no-cache` para `sw.js` y `manifest.webmanifest`.
- Variables de entorno del fichador: solo `VITE_API_URL` y `VITE_APP_ENV`. **Ningún secreto en el bundle.**
- Backend: `CORS_ORIGIN=https://gestion.empresa.com,https://fichador.empresa.com` (más los equivalentes de staging). Puerto local del fichador: 5175 (5174 ya lo usa la app admin; agregarlo a `.env` local de CORS).
- CI (`.github/workflows/ci.yml`): job `fichador` con `npm ci`, `test` y `build`, igual que `frontend`.
- Staging primero: `fichador-staging` contra el backend de staging. Producción no se toca hasta F14.

---

## 16. Migración progresiva y riesgos técnicos

### 16.1 Convivencia

1. **F0:** se retiran los endpoints sin foto. El `/fichador` actual sigue funcionando (usa solo `photo-punch` y `attempts`).
2. **F1–F3:** la app nueva existe y se despliega, pero apunta a los endpoints **legacy** con el token compartido. Sirve para validar PWA, cámara e instalación en iPad sin esperar al backend nuevo. Mientras tanto, el token sigue siendo tan débil como hoy (sin regresión, sin mejora).
3. **F4–F9:** `/api/clock/*` con identidad de dispositivo convive con `/time-entries/clock/*`. La app nueva pasa a `/api/clock/*`; el `/fichador` viejo sigue vivo como respaldo.
4. **F12 (cutover):** se retiran `/time-entries/clock/*`, `CLOCK_DEVICE_TOKEN`, `VITE_CLOCK_DEVICE_TOKEN` y `/fichador` de la app admin (redirigir `/fichador` a `fichador.*` durante un tiempo).
5. Datos históricos: las fichadas viejas quedan con `deviceId = NULL` y `source = PUBLIC_CLOCK_PHOTO`. No hace falta backfill.

### 16.2 Riesgos técnicos

| Riesgo | Mitigación |
|---|---|
| Almacenamiento de PWA iOS separado de Safari | Enrolar solo en modo standalone (§8) |
| Pérdida de almacenamiento por presión de espacio o reinstalación | `storage.persist()`; re-enrolamiento barato |
| Service worker viejo pegado en kioscos | `autoUpdate` + recarga en ocio + `lastAppVersion` en el panel |
| Permiso de cámara repetido en standalone | Validar en piloto; definir si la cámara queda abierta |
| `trust proxy` mal configurado → IP falsificable | Verificar saltos en staging; test |
| Rate limiter en memoria (se reinicia con cada deploy, no comparte estado entre instancias) | Aceptable con una sola instancia de Render; si se escala horizontalmente, store compartido |
| Cold start de Render en la primera fichada | El heartbeat lo mitiga (§13) |
| Deriva del reloj del iPad | Solo display; reloj corregido con `serverTime` |
| Migración con FK sobre `AttendancePunch.deviceId` | Verificar `NULL` en staging; migración aplicada primero en staging |
| Fotos y futura biometría: datos personales (y biométricos = sensibles en la Ley 25.326) | Fuera del alcance técnico de este plan; requiere definición legal antes de F15 |

---

## 17. Etapas propuestas

> **Plan original, conservado como registro.** F0–F5 se ejecutaron con estos números; desde ahí la ejecución reagrupó etapas (F5 absorbió las F6 y F7 de abajo; F6 adelantó partes de F8 y F12). La secuencia vigente, con el alcance real de cada etapa pendiente, es la de [§25](#25-secuencia-vigente-de-etapas-reconciliada-el-2026-10-07).

Cada etapa cierra con `typecheck`, `test` y `build` en verde en backend, frontend y (desde F1) fichador, sin commit hasta revisión, sin push hasta confirmación y sin tocar producción. Las etapas que tocan `schema.prisma` aplican la migración **solo en staging**.

### F0 — Higiene de seguridad del backend actual (sin schema)
- **Objetivo:** cerrar R2, R5, R8 y R9 ya, sin esperar a la app nueva.
- **Cambios:** eliminar `POST /clock/in`, `/clock/out`, `/clock/status-by-dni`, `/clock/in-by-dni`, `/clock/out-by-dni` y sus servicios sin consumidores; `trust proxy` verificado; recortar la respuesta de salida (sin `entries`/`timeSegments`) y lo persistido en `ClockPunchAttempt.response`; quitar `hourConcepts` de `clock/status`; límite de body propio para `/clock` antes del parser global.
- **Archivos probables:** `timeEntries.routes.ts`, `timeEntries.controller.ts`, `timeEntries.service.ts`, `timeEntries.schemas.ts`, `app.ts`, tests de `service`/`controller`, `SECURITY_STANDARDS.md`, `PERFORMANCE_STANDARDS.md §10` (la deuda de los caminos legacy desaparece con ellos).
- **Riesgo:** bajo. Confirmar en logs de Render que nadie llama a esos endpoints.
- **Tests:** rutas eliminadas → 404; la salida no expone `entries`/`timeSegments`; `req.ip` toma `X-Forwarded-For` con un salto y no con dos; body > límite en `/clock` → 413 antes del handler.
- **Aceptación:** `clock-staging-matrix.ts` sigue verde en staging; `TimeClockPage` actual sin regresión.

### F1 — App `fichador/` separada (sobre el API legacy)
- **Objetivo:** app Vite + React + TS independiente, sin router ni layout administrativo, con la misma funcionalidad que el `/fichador` actual.
- **Archivos probables:** `fichador/{package.json, vite.config.ts, tsconfig*.json, index.html, src/main.tsx, src/App.tsx, src/api/clockClient.ts, src/features/punch/*, src/features/camera/FaceCaptureModal.tsx, src/ui/*, src/styles.css}`; `ci.yml`.
- **Riesgo:** bajo (no toca la app admin).
- **Tests:** port de los 6 tests de `TimeClockPage`; test de que el bundle no contiene `losod_access_token`, `/employees` ni rutas admin (grep sobre `dist/`); test de cliente API sin header `Authorization: Bearer`.
- **Aceptación:** `npm run build` en `fichador/` genera un bundle sin código administrativo; fichada IN/OUT funcional contra el backend local; cualquier URL distinta de `/` muestra el fichador o un 404 propio, nunca un login.

### F2 — Deploy independiente (staging)
- **Objetivo:** `fichador-staging.*` y `gestion-staging.*` desde el mismo repo, contra el mismo backend.
- **Archivos probables:** `frontend/netlify.toml`, `fichador/netlify.toml`, `backend/.env.example` (CORS), `DEVOPS_DEPLOYMENT_STANDARDS.md`, `LOCAL_DEVELOPMENT.md`.
- **Riesgo:** bajo-medio (versionar la configuración de Netlify que hoy vive en la UI; no romper el sitio admin).
- **Tests:** smoke manual; CORS desde el origen nuevo; `ignore` de Netlify verificado con un commit que solo toca `frontend/`.
- **Aceptación:** ambos sitios funcionan en staging; un cambio solo en `fichador/` no rebuildea `gestion`.

### F3 — PWA
- **Objetivo:** instalable en iPad/iPhone, standalone, con MediaPipe self-hosted y service worker sin caché de API.
- **Archivos probables:** `fichador/public/{manifest.webmanifest, icons/*, mediapipe/*}`, `vite.config.ts` (`vite-plugin-pwa`), `index.html`, `netlify.toml` (headers y CSP).
- **Riesgo:** medio (comportamiento de iOS).
- **Tests:** Lighthouse PWA installable; test unitario de la config del SW (`/api/` NetworkOnly); la cámara funciona en modo avión **hasta** el envío (el modelo carga desde caché).
- **Aceptación:** instalada en un iPad real, abre standalone, carga sin red el shell y el modelo, y nunca sirve respuestas de API desde caché.

### F4 — Modelo `ClockDevice` (schema)
- **Objetivo:** §7 completo.
- **Archivos probables:** `schema.prisma`, migración nueva, `DATABASE_STANDARDS.md`, `PROJECT_CONTEXT.md`.
- **Riesgo:** medio (FK sobre `AttendancePunch.deviceId`). Prerrequisito: query en staging que confirme `deviceId IS NULL` y `kioskId IS NULL` en todas las filas.
- **Tests:** `prisma validate`; migración aplicada en staging; `migrate status` limpio.
- **Aceptación:** schema migrado en staging; ningún cambio funcional visible.

### F5 — Middleware y enrolamiento (backend)
- **Objetivo:** `requireClockDevice`, `register`, `status`, `approve`, `revoke`, `rename`, `list`, `delete pending`; limpieza de PENDING vencidos en el scheduler existente.
- **Archivos probables:** `backend/src/modules/clock/*` (routes, controller, service, repository, schemas), `backend/src/modules/clock-devices/*` (admin) o un único módulo con dos routers; `middlewares/requireClockDevice.ts`; `routes.ts`; `app.ts`; `clockPunchMaintenance.ts`; `types/express.d.ts`; `BACKEND_API_CONTRACTS.md`; `ARCHITECTURE_STANDARDS.md`.
- **Riesgo:** medio-alto (seguridad).
- **Tests:** `*.service.test.ts` con repositorio mockeado: código de un solo uso, código vencido, aprobación concurrente (solo una gana), revocado → 403, pending → 403 en rutas ACTIVE, secreto incorrecto → 401, hash nunca loggeado; **tests de aislamiento** de §11 (supertest) en ambas direcciones; rate limit de `register`.
- **Aceptación:** enrolamiento completo vía `curl` en local/staging; los tests de aislamiento pasan.

### F6 — Panel "Dispositivos de fichada" (app admin)
- **Objetivo:** Configuración → Dispositivos de fichada: aprobar por código, listar con conectividad, renombrar, revocar con confirmación.
- **Archivos probables:** `frontend/src/pages/ClockDevicesPage.tsx`, `services/api/clockDeviceApiService.ts`, `App.tsx`, `SettingsPage.tsx`/`navigation.tsx`, CSS respetando el design system y `docs/reference-ui/`.
- **Riesgo:** bajo.
- **Tests:** service test, página (aprobar, revocar con diálogo, badges de conectividad), `RoleRoute` solo RRHH.
- **Aceptación:** RRHH aprueba un código real generado desde el fichador de staging; el QA visual de `UI_QA_CHECKLIST.md` pasa.

### F7 — Enrolamiento en el fichador
- **Objetivo:** pantallas "Instalá la app" / "Dispositivo no registrado + código + cuenta regresiva" / "Revocado"; almacenamiento en IndexedDB; `storage.persist()`; arranque automático si hay credencial `ACTIVE`.
- **Archivos probables:** `fichador/src/features/device/*`, `fichador/src/api/clockClient.ts`.
- **Riesgo:** medio (iOS).
- **Tests:** máquina de estados del dispositivo (sin credencial / pending / active / revoked / vencido); el cliente no borra la credencial ante 5xx o error de red.
- **Aceptación:** en un iPad real: instalar → código → aprobar → reiniciar el iPad → la app entra directo; revocar → la app lo muestra en menos de 2 min.

### F8 — Endpoints operativos `/api/clock/*`
- **Objetivo:** `employees`, `employees/:id/status`, `punches`, `punches/:requestId` sobre el núcleo existente; `deviceId` en `AttendancePunch` y `ClockPunchAttempt`; `source = KIOSK`; DNI enmascarado; cooldown; rate limit por dispositivo; auditoría con el dispositivo como actor en la descripción.
- **Archivos probables:** `modules/clock/*`, `timeEntries.service.ts` (parámetro `deviceContext`, cooldown), `timeEntries.repository.ts` (`punchEvidenceData` con `deviceId`), `env.ts` (`CLOCK_PUNCH_COOLDOWN_SECONDS`), tests.
- **Riesgo:** alto (toca el flujo de fichada; regla de CLAUDE.md: requiere tests de `time-entries`).
- **Tests:** la fichada persiste `deviceId` y `KIOSK`; el intento de otro dispositivo → 404; cooldown IN→OUT < 60 s → 409; el reintento con el mismo `requestId` devuelve el mismo resultado; la respuesta no contiene campos internos; `clock-staging-matrix.ts` adaptado al namespace nuevo.
- **Aceptación:** matriz de staging verde en el namespace nuevo; `AttendancePage` muestra "Kiosco" y el nombre del dispositivo.

### F9 — Flujo de fichada en la app nueva (cutover del cliente)
- **Objetivo:** la app usa solo `/api/clock/*`; reintento con el mismo payload ante 404 (§14.3); sin bloqueo permanente del kiosco; confirmación grande con la hora del servidor y retorno automático a la pantalla inicial a los N segundos; UI táctil de kiosco.
- **Archivos probables:** `fichador/src/features/punch/*`.
- **Riesgo:** medio.
- **Tests:** red caída a mitad del envío (respuesta perdida → verificación → resultado); request nunca llegada (404 → reenvío con el mismo `requestId`); `CLOCK_PUNCH_COOLDOWN`; el kiosco nunca queda bloqueado sin salida.
- **Aceptación:** prueba de caos manual en staging (cortar wifi en cada fase) sin fichadas duplicadas ni perdidas.

### F10 — Heartbeat y estado offline
- **Objetivo:** §13 y §14.4.
- **Archivos probables:** `fichador/src/features/device/heartbeat.ts`, `modules/clock/*`, panel admin (columna de conectividad y versión).
- **Riesgo:** bajo.
- **Tests:** umbrales de conectividad (función pura); botones deshabilitados sin conexión; reloj con desfasaje aplicado.
- **Aceptación:** en el panel, "En línea" → "Sin conexión" al apagar el wifi del iPad dentro de los umbrales definidos.

### F11 — Cámara y operación de kiosco
- **Objetivo:** Wake Lock, decisión cámara abierta/por fichada según la medición de F3/F7, manejo del permiso en standalone, instructivo de Acceso guiado.
- **Archivos probables:** `fichador/src/features/camera/*`, `docs/` (instructivo operativo).
- **Riesgo:** medio (dependiente de iOS).
- **Tests:** estados de permiso denegado / sin cámara / reconectar.
- **Aceptación:** 8 h de kiosco encendido en un iPad real sin intervención.

### F12 — Hardening y retiro del legacy
- **Objetivo:** CSP final verificada; eliminar `/time-entries/clock/*`, `clockDeviceAuth.ts`, `CLOCK_DEVICE_TOKEN`, `VITE_CLOCK_DEVICE_TOKEN`, `/fichador` y archivos de §6 de la app admin; redirect temporal `/fichador → fichador.*`; auditoría de fichada no diferida (o con reintento); evaluar firma con `CryptoKey` no exportable.
- **Archivos probables:** §6 completo, `SECURITY_STANDARDS.md` (reescribir la sección del fichador), `PROJECT_CONTEXT.md`.
- **Riesgo:** medio (borrado; no se puede ejecutar sin que todos los kioscos estén ya en la app nueva).
- **Tests:** las rutas viejas → 404; el bundle admin no contiene `x-clock-device-token` ni `mediapipe`; suite completa verde.
- **Aceptación:** cero tráfico a las rutas legacy durante 7 días previos (logs) antes de borrar.

### F13 — Piloto
- **Objetivo:** 1 iPad, 1 establecimiento, 2 semanas, en paralelo con el método actual.
- **Riesgo:** operativo.
- **Criterio de aceptación:** 0 fichadas perdidas o duplicadas; 0 re-enrolamientos no planificados; actualizaciones de SW aplicadas sin intervención; feedback de RRHH sobre el panel.

### F14 — Rollout
- **Objetivo:** producción por establecimiento; checklist de `engineering:deploy-checklist`; migraciones en producción **con aprobación explícita**.
- **Aceptación:** todos los kioscos enrolados y en línea en el panel; legacy retirado (F12) en producción.

### F15 — Reconocimiento facial (proyecto separado)
- Se mueve **después** del rollout: requiere enrolamiento de rostros, matching del lado del servidor (hoy la validación es solo del cliente), umbrales, fallback manual y **definición legal** sobre datos biométricos. Necesita su propio documento de diseño; el contrato de `POST /api/clock/punches` y el cooldown de F8 ya lo contemplan.

---

### Orden recomendado (resumen)

`F0 → F1 → F2 → F3 → F4 → F5 → F6 → F7 → F8 → F9 → F10 → F11 → F12 → F13 → F14` y luego `F15` como iniciativa aparte.

F0 es independiente y conviene hacerla primero. F1–F3 (frontend) y F4–F5 (backend) pueden avanzar en paralelo si hace falta.

---

## 18. F0 — implementación y resultado

Commits sobre `main` (sin push): `2305f9a`, `a77300f`, `f20aab6` y el commit de documentación que agrega esta sección. Sin cambios de schema ni migraciones.

### 18.1 Auditoría de consumidores (antes de borrar)

Búsqueda sobre todos los archivos versionados (`frontend/`, `backend/` incluidos `scripts/` y tests, `frontend/e2e/`, `docs/`):

| Ruta | Frontend actual | Fichador actual | Scripts / staging helpers | Tests | e2e | Docs |
|---|---|---|---|---|---|---|
| `GET /clock/employees` | `timeClockApiService.searchEmployees` | sí (búsqueda) | — | — | catálogo del journey 14G.1 (sólo texto) | sí |
| `POST /clock/status` | `timeClockApiService.status` | sí | — | sí | — | sí |
| `POST /clock/photo-punch` | `timeClockApiService.photoPunch` | sí | `clock-staging-matrix.ts` | sí | catálogo (sólo texto) | sí |
| `GET /clock/attempts/:requestId` | `timeClockApiService.attemptStatus` | sí (verificación) | `clock-staging-matrix.ts` | sí | — | — |
| `POST /clock/in` | `timeClockApiService.clockIn` **sin llamadores** | no | — | sólo tests unitarios del propio servicio | — | `SECURITY_STANDARDS.md` |
| `POST /clock/out` | `timeClockApiService.clockOut` **sin llamadores** | no | — | ídem | — | ídem |
| `POST /clock/status-by-dni` | — | no | — | — | — | — |
| `POST /clock/in-by-dni` | — | no | — | — | — | ídem |
| `POST /clock/out-by-dni` | — | no | — | — | — | ídem |

Los dos métodos `clockIn`/`clockOut` del frontend sólo se usaban como **tipos** (`ReturnType`) en `TimeClockPage`, nunca se invocaban.

### 18.2 Endpoints retirados

Todos bajo `/api/time-entries`, con `x-clock-device-token` y sin `requireAuth`:

| Método y ruta | Propósito original | Consumidor anterior | Por qué ya no se usaba |
|---|---|---|---|
| `POST /clock/in` `{employeeId}` | Ingreso sin foto por id | Fichador anterior a la fichada con foto (migración `20260708100000_public_clock_photo_evidence`) | Reemplazado por `photo-punch`; el frontend dejó de llamarlo |
| `POST /clock/out` `{employeeId}` | Salida sin foto por id | Ídem | Ídem |
| `POST /clock/status-by-dni` `{dni}` | Estado por DNI | Fichador "portal por DNI" original | La UI pasó a búsqueda por nombre (`/clock/employees` + `/clock/status`) |
| `POST /clock/in-by-dni` `{dni}` | Ingreso sin foto por DNI | Ídem | Ídem |
| `POST /clock/out-by-dni` `{dni}` | Salida sin foto por DNI | Ídem | Ídem |

Se eliminaron también el código que sólo servía a esas rutas: handlers del controller, `clockStatus`, `clockIn`, `clockInByEmployee`, `clockInResolved`, `clockOut`, `clockOutByEmployee`, `clockOutResolved`, `notifyOpenShiftAttempt`, `resolveClockEmployee(ById)`, `clockByDniSchema`, y del repositorio `findEmployeeByDniForClock`, `findEmployeeByIdForClock`, `findOpenWorkShift`, `createObservedPunch`. Las reglas que sólo se probaban por esos caminos (rollover por régimen, notificación de falta de salida, mapeo de P2002 y `WORK_SHIFT_ALREADY_CLOSED`, tolerancia a fallas de `evaluateShiftExit`) ahora se prueban sobre `clockPhotoPunch`, que usa los mismos helpers.

**Cierre del namespace:** si sólo se borraban las rutas, `POST /clock/in` caía en el `timeEntriesRouter.use(requireAuth)` siguiente y respondía **401**, no 404 (y con un JWT admin podía seguir hacia las rutas `/:id`). Las guardas pasaron a aplicarse por ruta y el namespace termina en `timeEntriesRouter.all(["/clock", "/clock/*"], notFoundHandler)`: toda ruta `/clock/*` no listada responde `404 ROUTE_NOT_FOUND`, con o sin token. Verificado con test HTTP y con una mutación (sin el 404 terminal, el test falla con 401).

**No queda ningún camino equivalente que fiche sin foto:** las únicas escrituras de `/clock` son `photo-punch`, cuyo schema exige `photo` (data URL, 200 B–4,5 MB) y `faceValidationStatus = VALID`, y cuyo servicio decodifica y guarda la imagen antes de abrir o cerrar la jornada.

### 18.3 Endpoints que siguen accesibles con el token temporal

| Método y ruta | Propósito | Lectura/escritura | Expone (desde F0) | Protección | Rate limit |
|---|---|---|---|---|---|
| `GET /clock/employees?search=` | Buscar empleado `ACTIVO` por nombre | Lectura | `id`, `legajo`, nombre, apellido, `dniSuffix` (3 dígitos); máx. 12, mín. 2 caracteres | token compartido | `CLOCK_RATE_LIMIT_*` por IP (30 / 5 min por defecto) |
| `POST /clock/status` | Jornada abierta del empleado elegido | Lectura | etiqueta de empleado + `openShift {id, startAt}` | ídem | ídem |
| `POST /clock/photo-punch` | Fichar con foto, idempotente | **Escritura** | etiqueta + `workShift` + `segments` (sin filas internas) | ídem + foto obligatoria | ídem |
| `GET /clock/attempts/:requestId?employeeId=` | Recuperar el resultado tras un corte de red | Lectura | lo mismo que `photo-punch`; exige que `employeeId` coincida | ídem | ídem |

> **Nota (§32):** la política de esta tabla para la identificación (legajo + `dniSuffix`) fue reemplazada: hoy la búsqueda acepta nombre, apellido o DNI y el contrato es `{ id, dni, firstName, lastName, name }`, sin legajo. Se conserva el texto como registro de F0.

Minimización aplicada en F0: DNI completo → `dniSuffix`; sin `hourConcepts` ni concepto de la jornada en `status`; sin `entries`/`timeSegments` en la salida; los intentos guardados antes de F0 se proyectan al mismo contrato al leerse. La búsqueda **se mantiene**: el fichador actual no tiene otra forma de identificar al empleado; su reemplazo restringido llega con `ClockDevice` (F8).

### 18.4 Token compartido actual

- Backend: `CLOCK_DEVICE_TOKEN` en `backend/.env` (gitignoreado) / env del hosting; middleware `backend/src/middlewares/clockDeviceAuth.ts`.
- Frontend: `VITE_CLOCK_DEVICE_TOKEN` en `frontend/.env` (gitignoreado) / env del sitio; leído en `frontend/src/services/api/timeClockApiService.ts:10` y enviado como `x-clock-device-token`.
- **No hay ningún secreto hardcodeado**: el valor local no aparece en ningún archivo versionado.
- **Sí termina en el bundle público**: verificado sobre el build local, el valor aparece literal en `dist/assets/TimeClockPage-*.js`, que el sitio admin sirve sin login. Moverlo a otra variable `VITE_*` no cambia nada, por eso no se tocó.

> **El secreto compartido sigue siendo una solución temporal y será reemplazado por `ClockDevice` (F4–F6).** Hasta entonces, quien lo extraiga puede buscar empleados activos por nombre (con DNI enmascarado), consultar su jornada abierta y fichar **con foto** en nombre de cualquiera. Ya no puede fichar sin foto ni ver el DNI completo.

### 18.5 `trust proxy`

**Topología.** Express no tenía `trust proxy`, así que `req.ip` era siempre la IP del socket. Todavía **no existe un deploy real del backend** (en el repo no hay ninguno referenciado; el destino previsto es Render, §15), así que no hay topología de producción para medir. Las fuentes externas sobre Render no coinciden entre sí en la cantidad de saltos, y por eso **ninguna se usa como valor**: no se asume 1, 2, 3 ni ningún otro número.

> **Dev Tunnels fue una herramienta temporal de revisión y no forma parte de la arquitectura de despliegue del Fichador.** Se usó sólo para compartir la app local con otra persona durante una revisión. No se mide ni se configura `TRUST_PROXY_HOPS` para él, y no es referencia para producción.

**Entorno de desarrollo actual:** backend local directo (`tsx watch`, puerto 4002) contra Neon, con `TRUST_PROXY_HOPS=0`: sin proxy delante, `req.ip` es la IP real del socket (`::1` / `127.0.0.1`), que es lo correcto en local. Las IPs que hoy guarda la base de prueba (68 fichadas con foto en 120 días con `::1`; 1884 `AuditLog` en 60 días con `::1` o `::ffff:127.0.0.1`) reflejan ese backend local y **no** dicen nada sobre la topología de producción.

**Configuración elegida:** número exacto de saltos, configurable por entorno, nunca `true`.

```
TRUST_PROXY_HOPS=0                    # default = comportamiento previo
CLIENT_IP_DIAGNOSTICS_ENABLED=false   # sonda de medición apagada
```

`app.set("trust proxy", trustProxySetting(env.TRUST_PROXY_HOPS))` es lo primero en `createApp()` (`backend/src/shared/http/clientIp.ts`). En production, si sigue en 0, se loguea un warning al arrancar. Nada lee headers de IP a mano: auditoría y `AttendancePunch.ipAddress` siguen saliendo de `req.ip` (`requestAuditContext` → evidencia → `punchEvidenceData`).

**Por qué no se fijó un número:** un valor menor al real deja la IP del proxy (el problema actual); uno **mayor** permite falsificar la IP con `X-Forwarded-For` (lo demuestra un test con 4 saltos sobre una cadena de 3). El valor se mide.

**Procedimiento de medición — requisito previo al primer deploy real del backend (y a cualquier cambio de proxy/CDN delante de él):**

1. En el entorno desplegado (nunca en local ni en Dev Tunnels), configurar `CLIENT_IP_DIAGNOSTICS_ENABLED=true` y reiniciar el backend.
2. Desde fuera (celular con datos móviles y otra red), abrir `https://<api>/api/health/client-ip`.
3. Leer `remoteAddress` (debe ser privada: es el proxy) y `xForwardedFor` / `xForwardedForEntries`. Si la cadena es `<tu IP pública>, <proxy>, …`, `TRUST_PROXY_HOPS` = cantidad de entradas que agregó la infraestructura (= `xForwardedForEntries` cuando el cliente no manda el header).
4. Configurar `TRUST_PROXY_HOPS`, reiniciar y comprobar que `ip` = tu IP pública (comparar con `trueClientIp`/`cfConnectingIp` si existen).
5. Prueba de falsificación: `curl -H "X-Forwarded-For: 6.6.6.6" https://<api>/api/health/client-ip` → `ip` **no** debe ser `6.6.6.6`.
6. Volver `CLIENT_IP_DIAGNOSTICS_ENABLED=false`.

**Resultado de los tests (app real `createApp()` con cadenas de proxies simuladas; los números de saltos de los tests son ilustrativos, no el valor de ningún entorno):**

| Caso | Resultado |
|---|---|
| Sin `trust proxy` | `req.ip` = socket (`127.0.0.1`) para cualquier `X-Forwarded-For` (comportamiento previo, documentado) |
| A/C) cadena simulada de 3 proxies con 3 saltos | `req.ip` = cliente (`203.0.113.7`) |
| A/C) 1 salto | `req.ip` = entrada agregada por el proxy |
| B) `X-Forwarded-For` falsificado (`6.6.6.6, …`) con el número exacto | ignorado: `req.ip` sigue siendo el cliente real |
| Número mayor al real (4 sobre 3) | `req.ip` = `6.6.6.6` → por eso se mide |
| Rate limit sin `trust proxy` | dos clientes distintos agotan el mismo bucket |
| Rate limit con `trust proxy` | bucket por IP; la misma IP con prefijo falso sigue en su bucket (429); otra IP sigue en 200 |
| `AttendancePunch.ipAddress` | el controller pasa la IP efectiva (no la falsificada) a la fichada; el servicio la pone en la evidencia; el repositorio la persiste en `attendancePunch.create` |

**Rate limiting auditado:** `express-rate-limit` 7.5.1, `keyGenerator` por defecto (`req.ip`), store en memoria por proceso. Fichador: 30 requests / 5 min por IP para las cuatro rutas juntas (`CLOCK_RATE_LIMIT_*`). Global: 300 / 15 min por IP. El rate limit por dispositivo queda para F10.

### 18.6 Logging de secretos

Revisado: `requestLogger` / `performanceLogger` loguean método, path saneado (sin query string, UUIDs → `:id`), status y tiempos, **nunca headers**. `errorHandler` registra en auditoría IP, user agent y path enmascarado en los 403, nunca headers. Los logs del fichador (`CLOCK_*`) llevan `requestId`, `employeeId`, códigos y tiempos. `AuditLog` guarda IP y user agent. Ningún camino escribe `x-clock-device-token`, `Authorization` ni cookies; no hizo falta sanear nada. La sonda nueva devuelve una lista cerrada de headers de IP y un test verifica que no refleja credenciales.

### 18.7 CORS

`CORS_ORIGIN` es una allowlist explícita (`parseCorsOrigins`: separa por comas, quita `/` finales, `*` queda literal y no actúa como comodín), con `credentials: true`, aunque la autenticación no usa cookies (Bearer y refresh por header/body). El fichador vive hoy en el **mismo origin** que la app admin (`/fichador`) y llama al API cross-origin (`VITE_API_URL`). El header propio `x-clock-device-token` pasa el preflight porque `cors` refleja los headers solicitados. **Para F2:** agregar `https://fichador.empresa.com` (y su equivalente de staging) a `CORS_ORIGIN`, mantener la allowlist sin comodines, y evaluar `credentials: false` si sigue sin haber cookies.

### 18.8 Riesgos residuales y deuda conocida

- **Token compartido público** (R1): mitigado en alcance, no resuelto. Reemplazo: `ClockDevice` (F4–F6).
- **Validación real de proxy/IP pendiente hasta que exista el deploy del backend:** el código está listo y probado, y en local directo `TRUST_PROXY_HOPS=0` es el valor correcto. En el deploy real, mientras no se mida y configure (§18.5), rate limiting e IP auditada agruparían a todos los clientes bajo la IP del proxy; producción lo avisa al arrancar. La medición y la prueba de falsificación son condición para habilitar ese deploy.
- **Fotos de otros:** con el token se puede fichar con una foto cualquiera por cualquier empleado; la validación facial sigue siendo del cliente (R10).
- **Body de 40 MB** (R9): el parser JSON global corre antes de la verificación del token. No se cambió en F0 porque el límite es global (afecta también `/auth/login`) y moverlo toca el orden de todos los middlewares; queda para F12.
- **Enumeración por nombre:** la búsqueda con 2 caracteres sigue permitiendo listar empleados activos (sin DNI completo), acotada por el rate limit por IP una vez configurado.
  > **Actualizado en §32:** desde §32 cada resultado lleva el DNI completo; el riesgo se acota con `ClockDevice` `ACTIVE`, los límites por IP y por dispositivo y el máximo de 12 resultados. El mínimo es de 2 caracteres también para el DNI (ver el riesgo aceptado en §32).
- **Despliegue desfasado:** si el backend nuevo convive un rato con el frontend viejo, la línea de identificación muestra sólo el legajo (sin el sufijo de DNI). No afecta la fichada.

### 18.9 Cierre de F0 (entorno de desarrollo actual)

| Criterio | Estado | Evidencia |
|---|---|---|
| Endpoints legacy sin foto eliminados | Cumplido | `2305f9a`; test HTTP: las 5 rutas → 404 con y sin token; smoke local directo: 404 |
| No existe bypass equivalente | Cumplido | namespace `/clock` cerrado con 404 terminal (test + mutación); única escritura = `photo-punch` con foto obligatoria |
| Exposición de datos del kiosco reducida | Cumplido | `a77300f`; tests de servicio y UI; smoke local: búsqueda devuelve `id, legajo, dniSuffix, firstName, lastName, name`, sin `dni` |
| `trust proxy` configurable y seguro | Cumplido | `f20aab6`; número exacto, nunca `true`, default 0, warning en production con 0 |
| Local funciona con `TRUST_PROXY_HOPS=0` | Cumplido | `.env` local no define la variable → 0 efectivo; diagnósticos apagados (sonda → 404); `/health` 200; `/clock/employees` 401 sin token, 200 con token |
| Tests con distintos hops | Cumplido | `app.trustProxy.test.ts`: 0, 1, 3 y sobreconteo 4; spoofing; buckets por IP; IP hasta `AttendancePunch.ipAddress` |
| Medición real documentada como requisito previo al deploy | Cumplido | §18.5, `SECURITY_STANDARDS.md` → "Client IP behind proxies", checklist de `DEVOPS_DEPLOYMENT_STANDARDS.md` |
| `CLIENT_IP_DIAGNOSTICS_ENABLED=false` por defecto | Cumplido | default del schema de env y de `.env.example` |

**Queda fuera de F0 por decisión:** medir `TRUST_PROXY_HOPS` (se hace en el primer deploy real del backend), cualquier configuración para Dev Tunnels, y producción.

### 18.10 Siguiente etapa recomendada

**F1** — app `fichador/` separada, sobre los cuatro endpoints vigentes. Pendiente de aprobación.

---

## 19. F1 — fichador standalone (implementación)

Sin cambios de backend, schema ni endpoints. Mismos cuatro endpoints de F0 y mismo token compartido temporal.

### 19.1 Arquitectura obtenida

```
Gestion-Personal/
├── backend/    API compartida (sin cambios en F1, salvo CORS_ORIGIN de ejemplo)
├── frontend/   Gestión Personal (admin); /fichador sigue vivo durante la transición
└── fichador/   app React/Vite independiente: sólo el fichador
```

El repo no tiene `package.json` raíz ni workspaces: `fichador/` sigue el mismo patrón que `frontend/` y `backend/` (paquete propio con su lockfile). Build independiente: `cd fichador && npm run build` → `fichador/dist`, sin compilar el admin.

```
fichador/
├── .env.example                 VITE_API_URL, VITE_CLOCK_DEVICE_TOKEN
├── .gitignore
├── index.html                   título "Fichador | Los O'Dwyer"
├── package.json / package-lock.json
├── vite.config.ts               puerto 5175 (strictPort), Vitest jsdom
├── tsconfig.json / tsconfig.app.json / tsconfig.e2e.json
├── playwright.config.ts         journey e2e en 5185, API mockeado, cámara falsa
├── e2e/kioskJourney.spec.ts
├── scripts/check-bundle-isolation.mjs
└── src/
    ├── main.tsx                 sin AuthProvider, router ni providers admin
    ├── App.tsx (+ test)         "/" → fichador; cualquier otra URL → 404 propio
    ├── styles.css               subconjunto del CSS admin (20 KB) + reglas del 404
    ├── pages/TimeClockPage.tsx (+ test), NotFoundPage.tsx
    ├── components/time-clock/FaceCaptureModal.tsx (+ test)
    ├── components/ui/Button.tsx, Modal.tsx, LoadingState.tsx
    ├── services/api/apiClient.ts (+ test), timeClockApiService.ts
    ├── utils/date.ts, argentinaDateKey.ts
    └── test/setupTests.ts
```

No hay `public/`: F1 no necesita assets propios (manifest e íconos son F3).

### 19.2 Qué se movió, copió o extrajo

Las rutas internas replican las del admin para que `diff` entre ambas copias sea directo mientras convivan.

| Archivo del fichador | Origen | Tipo | Diferencia con el admin |
|---|---|---|---|
| `pages/TimeClockPage.tsx` | `frontend/src/pages/TimeClockPage.tsx` | copia | errores de búsqueda/estado muestran el mensaje del cliente (sin conexión, 401, 429) con el texto anterior como fallback; `role="alert"` en el error. Flujo, `requestId` y verificación idénticos |
| `components/time-clock/FaceCaptureModal.tsx` | `frontend/src/components/time-clock/` | copia | distingue permiso denegado, sin cámara, cámara ocupada, sin HTTPS, falla de reproducción y falla de carga del detector (antes todo era "Permití el acceso a la cámara"); `role="status"` en el estado. Captura, compresión, detección, cleanup sin cambios |
| `services/api/timeClockApiService.ts` | `frontend/src/services/api/` | copia | sin las opciones `auth`/`apiCache` del cliente admin |
| `services/api/apiClient.ts` | — | **nuevo** | cliente propio sin JWT, refresh ni `sessionStorage`; `ApiError` (HTTP) y `NetworkError` (sin respuesta, a propósito no es `ApiError` para no cortar la verificación del intento); mensajes de negocio para 401/429/5xx |
| `components/ui/Button.tsx` | `frontend/src/components/ui/` | copia reducida | sin la variante `to` (`Link` de react-router-dom) |
| `components/ui/Modal.tsx` | `frontend/src/components/ui/` | copia | `role="dialog"`, `aria-modal`, `aria-label` |
| `components/ui/LoadingState.tsx` | `frontend/src/components/ui/` | copia reducida | sólo la variante `block` |
| `utils/date.ts`, `utils/argentinaDateKey.ts` | `frontend/src/utils/` | copia reducida | sólo `formatDateTime` y lo que necesita |
| `styles.css` | `frontend/src/styles.css` | **extraído** | 183 reglas cuyos selectores aplican al DOM del fichador, mismo orden de cascada (180 KB → 20 KB) + 3 reglas propias del 404 |
| `pages/TimeClockPage.test.tsx` | `frontend/src/pages/TimeClockPage.test.tsx` | copia + ampliado | 7 tests originales + 9 nuevos |

**Compartido:** nada a nivel de código. Siguiendo §5, no se creó paquete compartido: lo común es chico y la copia del admin se elimina en el cutover. **Deuda controlada:** mientras `/fichador` siga en el admin, un cambio funcional o visual del fichador se aplica en ambas copias.

**No se trajo:** `AuthContext`, `AppShell`, `navigation`, `RoleRoute`, `LoginPage`, `ApiErrorNotice`, `AppDialogHost`, cachés (`services/cache`), `react-router-dom`, `leaflet`, `xlsx`.

### 19.3 Dependencias npm

Mismas versiones exactas que el admin. Producción: `react`, `react-dom`, `lucide-react` (íconos usados), `@mediapipe/tasks-vision` (detector). Desarrollo: `vite`, `@vitejs/plugin-react`, `typescript`, `vitest`, `jsdom`, `@testing-library/react`, `@testing-library/user-event`, `@testing-library/jest-dom`, `@types/react`, `@types/react-dom`, `@playwright/test`.

### 19.4 `/fichador` del admin

Se mantiene sin cambios funcionales (opción A): es la referencia para comparar y validar el standalone, y retirarlo ahora no reduce ningún riesgo (los dos usan el mismo token y los mismos endpoints). Sólo se agregó un comentario en `frontend/src/App.tsx` que indica que se retira en el cutover (F12) junto con `TimeClockPage`, `FaceCaptureModal` y `timeClockApiService` del admin.

### 19.5 Configuración local

- **Variables** (`fichador/.env`, gitignoreado; ver `.env.example`): `VITE_API_URL` (local `http://localhost:4002/api`) y `VITE_CLOCK_DEVICE_TOKEN` (mismo valor que `CLOCK_DEVICE_TOKEN` del backend). **Esta credencial sigue siendo temporal y será retirada en F4–F6.** No hay valores versionados.
- **CORS:** el backend necesita `http://localhost:5175` en `CORS_ORIGIN` (lista explícita). `backend/.env.example` pasó de `http://localhost:5173` (desactualizado) a `http://localhost:5174,http://localhost:5175`. El `backend/.env` local no se modificó: hay que agregar el origin y reiniciar el backend. El dominio productivo se define en F2.
- **Puertos:** backend 4002, admin 5174, fichador 5175 (`strictPort`), e2e del fichador 5185.
- **Comandos:** `npm run dev`, `npm run test`, `npm run build` (incluye aislamiento), `npm run e2e`, `npm run typecheck:e2e`. Detalle en `docs/LOCAL_DEVELOPMENT.md`.
- **CI:** nuevo job `fichador` (test, typecheck del e2e, build con aislamiento).

### 19.6 Aislamiento

- **Rutas:** sin router. `/` (e `/index.html`) muestran el fichador; cualquier otra URL (`/legajos`, `/configuracion`, `/usuarios`, `/auditoria`, `/fichador`, …) muestra un 404 propio con "Ir al fichador" y no llama al API. Cubierto por test de componente y e2e.
- **Bundle:** `scripts/check-bundle-isolation.mjs` corre en cada `npm run build` y falla si (a) un import sale de `fichador/src` o usa `react-router-dom`/`leaflet`/`xlsx`, o (b) `dist` contiene marcas administrativas (nombres de páginas, rutas `/legajos`, `/configuracion`, `/usuarios`, `/auditoria`, `/cierres`, …, claves `losod_access_token`/`losod_refresh_token`, `/auth/login`, `/auth/refresh`, endpoints admin). Exige además los endpoints del fichador, para no dar un falso verde con un build vacío. Verificado con una mutación: importar el cliente admin desde `main.tsx` hace fallar el chequeo por las dos vías.

### 19.7 Tamaño del bundle (`fichador/dist`)

| Archivo | Tamaño | gzip |
|---|---|---|
| `index-*.js` (React + app) | 158,1 KB | 51,6 KB |
| `FaceCaptureModal-*.js` (lazy, MediaPipe JS) | 135,3 KB | 42,1 KB |
| `index-*.css` | 19,0 KB | 4,6 KB |
| `index.html` | 0,4 KB | 0,3 KB |
| **Total JS** | **293,3 KB** | **93,7 KB** |

El WASM y el modelo de MediaPipe se siguen bajando en runtime de los CDN (igual que en el admin); se precachean en F3. Sin dependencias administrativas en el bundle.

### 19.8 Validación

- **Tests:** fichador 47 (Vitest: flujo, búsqueda, DNI terminado en, estado, ingreso/salida, `requestId` nuevo por intención, verificación del mismo `requestId` tras perder la respuesta sin reenviar, 409 confirmado, doble envío, sin conexión, 401, 429, 5xx, timeout, errores de cámara, rutas) + 5 e2e (Playwright). Admin: 1182 sin cambios. Backend: 2143 sin cambios.
- **Visual:** capturas del admin `/fichador` y del standalone con el API mockeado y el reloj congelado, comparadas píxel a píxel a 1024, 820, 768 y 390 px. Pantalla inicial y resultados: 0 píxeles distintos en los cuatro anchos. Empleado seleccionado: 0 en 820, 1 en 390, y diferencias sólo dentro del input de búsqueda en 1024/768 (anillo de foco en transición al momento de la captura, no CSS). Modal de cámara: sólo cambia la línea de estado (nuevo mensaje del detector). 390 px: botones apilados, sin desborde.
- **Manual contra el API real, sin el admin levantado** (backend propio en 4003 sin schedulers, sólo lecturas): abre; búsqueda real 200 con legajo + "DNI terminado en" y ningún DNI completo; estado real 200 con exactamente un botón habilitado; cámara (falsa de Chromium) con stream activo y MediaPipe real cargado ("No se detectó una cara", confirmación deshabilitada); cancelar y volver al inicio; `/legajos` → 404; token inválido → 401 real → "Este dispositivo no está autorizado para fichar. Avisá a RRHH."; backend apagado → "No hay conexión con el servidor…" con ingreso deshabilitado; sin errores de consola. **No se envió ninguna fichada.**
- **Accesibilidad básica:** labels en input y botones (incluidos los de ícono), `role="dialog"` en el modal, `role="alert"` en errores, `role="status"`/`aria-live` en el estado de cámara y de envío, estados deshabilitados nativos. Contraste igual al admin.

### 19.9 Deuda y pendientes

- **Duplicación temporal** de `TimeClockPage`, `FaceCaptureModal`, `timeClockApiService` y del CSS del fichador entre admin y standalone hasta el cutover (F12).
- **Token compartido temporal** (F4–F6) y **body de 40 MB** antes de la verificación del token (F12), sin cambios.
- **No probado de punta a punta:** el envío real de una fichada (POST `photo-punch`) desde el standalone, para no escribir en la base compartida; el contrato y la orquestación están cubiertos por tests, y es el mismo servicio que usa el admin. Requiere autorización para hacerlo con un empleado de prueba.
- **Sin vuelta automática al inicio** tras una fichada exitosa: igual que hoy, se vuelve con "Cambiar empleado" (F9).
- **Verificación de 45 s** y bloqueo si el intento nunca llegó al servidor: igual que hoy (F9).
- **Fuente Inter y MediaPipe desde CDN:** igual que hoy; se resuelven con el precache de F3.
- **Sin chequeo de conectividad continuo:** la falta de backend se detecta al buscar (F10 heartbeat).

### 19.10 Siguiente etapa recomendada

**F2** — deploy independiente en staging (`netlify.toml` por app, CORS del origin real). Pendiente de aprobación.

---

## 20. F2 — despliegue independiente

> **Superseded for public staging by [PUBLIC_STAGING_PLAN.md](PUBLIC_STAGING_PLAN.md)
> (2026-10-16)** en lo que respecta a la infraestructura a crear (§20.1–§20.12
> quedan como registro de la auditoría y del cierre de F2 a nivel repo).

**Estado: cerrada a nivel de repositorio — READY FOR DEPLOY, validación real de infraestructura diferida** (decisión del 2026-10-06, §20.12). Toda la parte del repo está hecha y validada localmente. La validación contra infraestructura real (checklist de §20.9) se hace cuando se defina y contrate la infraestructura; no bloquea el desarrollo local ni las etapas siguientes.

### 20.1 Infraestructura encontrada (auditoría 2026-10-06)

| Pregunta | Respuesta | Evidencia |
|---|---|---|
| ¿Cómo se despliega hoy el admin? | **No se despliega.** Corre en local (`npm run dev`, 5174); se mostró una vez por VS Code Dev Tunnels (herramienta temporal, fuera de la arquitectura) | Sin `netlify.toml`, `vercel.json`, `render.yaml`, Dockerfile, `_redirects`/`_headers` ni scripts de deploy en el repo |
| ¿Hay backend público de testing/staging? | **No.** El backend corre local (4002) contra Neon; `APP_ENV=staging` en el `.env` local es el nombre de la base, no un deploy | Ninguna URL pública en el repo; las IPs guardadas son `::1` (§18.5); la mención a Render en `PROJECT_CONTEXT.md` es anticipatoria |
| ¿Netlify/Render configurados sólo desde paneles? | **No hay rastro.** Ninguna integración publica estados ni checks en GitHub | Los PRs #1–#3 sólo tienen los checks de GitHub Actions; sin statuses ni comentarios de bots de Netlify/Render |
| ¿Deploy previews? | **No existen** | Ídem |
| Dominios/orígenes reales | Sólo `http://localhost:5174`, `http://localhost:5175` y una URL temporal de Dev Tunnels | `backend/.env` local, `frontend/.env.tunnel.local` |
| CLIs de proveedores | Ninguna (`netlify`, `render`, `vercel`, `gh` no instaladas) | — |
| Node | CI usa 22 en los tres jobs; ningún `engines`/`.nvmrc`; local 24 | `.github/workflows/ci.yml` |

No se creó ningún sitio ni servicio: no hay acceso autorizado a ningún proveedor.

### 20.2 Estrategia

- **Proveedor de los frontends: Netlify**, un sitio por app (la preferencia del plan, §15; no contradice ninguna infraestructura existente porque no hay ninguna). Cada sitio con su base directory, build, variables, dominio y deploy propios.
- **Backend: un único servicio** (destino previsto Render, §15), compartido por los dos frontends, con una sola base. F2 no lo crea.
- **Resolución del API:** URL absoluta por sitio con `VITE_API_URL` (el admin ya lo hace así). Es el enfoque correcto para dos sitios en dominios distintos: sin proxy ni same-origin, cada frontend apunta explícitamente al mismo backend y el backend autoriza ambos origins por CORS. Un proxy `/api/*` en cada sitio de Netlify agregaría un salto más a la cadena de IPs (§18.5) y escondería el CORS real; no se usa.

### 20.3 Configuración versionada del fichador (`fichador/netlify.toml`)

| Item | Valor |
|---|---|
| Base directory (panel) | `fichador` |
| Build | `npm run build` (Netlify instala dependencias desde `package-lock.json` antes) = `tsc -b && vite build && write-hosting-headers && check-bundle-isolation` |
| Publish | `dist` |
| Node | `NODE_VERSION = "22"` (misma mayor que CI; un test lo verifica) |
| Builds omitidos | Netlify ya omite el build si el commit no toca el base directory |
| Deploy previews / branch deploys | cancelados (`ignore = "exit 0"` por contexto); además desactivarlos en el panel |
| SPA fallback | `/*` → `/index.html` 200: `/legajos` (y su recarga) muestran el 404 propio del fichador; nunca redirige al admin |
| Guard de deploy | dentro de Netlify (`NETLIFY=true`) el build falla si `VITE_API_URL` no es `https://` o falta `VITE_CLOCK_DEVICE_TOKEN` |

Headers generados en `dist/_headers` por `scripts/hosting-headers.mjs` (la CSP necesita el origin del backend de cada entorno):

| Header | Valor | Motivo |
|---|---|---|
| `X-Content-Type-Options` | `nosniff` | — |
| `Referrer-Policy` | `strict-origin-when-cross-origin` | no filtra paths al API ni a CDNs |
| `X-Frame-Options` | `DENY` | el kiosco no se embebe (enforced; `frame-ancestors` de la CSP report-only no bloquea) |
| `Strict-Transport-Security` | `max-age=31536000` | HTTPS obligatorio (cámara, PWA) |
| `Permissions-Policy` | `camera=(self), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()` | cámara sólo para el propio origin |
| `Content-Security-Policy-Report-Only` | ver abajo | |
| `Cache-Control` `/assets/*` | `public, max-age=31536000, immutable` | nombres con hash de Vite |
| `Cache-Control` `/`, `/index.html` | `no-cache` | una tablet nunca queda con un index viejo |

CSP de F2 (en F3 se reduce a `'self'` + API, ver §21.6): `default-src 'self'; script-src 'self' 'wasm-unsafe-eval' https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.35/wasm/; connect-src 'self' <origin del API> <misma ruta de jsDelivr> https://storage.googleapis.com/mediapipe-models/face_detector/; style-src 'self' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data: blob:; media-src 'self' blob: mediastream:; worker-src 'self' blob:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'`.

- Sin `'unsafe-inline'` ni `'unsafe-eval'`: el bundle no tiene inline, React aplica `style` vía CSSOM y el loader de MediaPipe no usa `eval`/`new Function` (auditado). `'wasm-unsafe-eval'` es lo mínimo para compilar su WASM.
- **Validada en modo enforcing en Chromium** con un emulador local del hosting y el MediaPipe real del CDN: flujo completo con 0 violaciones, detector cargado ("No se detectó una cara" con la cámara falsa), Inter cargada. Control negativo: sin `'wasm-unsafe-eval'` el detector falla y aparecen las violaciones.
- **Se publica como Report-Only** porque no pudo validarse en Safari/iPad sobre HTTPS. Pasa a enforced cuando se valide en el deploy real; en F3 los recursos de CDN pasan a self-hosted y la política se simplifica.
- Un test exige que las URLs de MediaPipe de la CSP coincidan con las de `FaceCaptureModal` y con la versión instalada.

### 20.4 Recursos externos que necesitaba el fichador en F2 (medidos en navegador)

> **Actualizado en F3 (§21):** MediaPipe e Inter pasaron a self-hosted. El fichador ya no carga nada de terceros y la CSP quedó en `'self'` + el origin del API. Esta tabla queda como registro de F2.

| Origen | Recurso | Directiva |
|---|---|---|
| `cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.35/wasm/` | loader JS (`<script>`) y `.wasm` | `script-src`, `connect-src` |
| `storage.googleapis.com/mediapipe-models/face_detector/` | modelo `blaze_face_short_range.tflite` | `connect-src` |
| `fonts.googleapis.com` | hoja de estilos de Inter (`@import`) | `style-src` |
| `fonts.gstatic.com` | archivos `.woff2` | `font-src` |

Todos son HTTPS y funcionan desde un origin HTTPS. Pasan a self-hosted en F3 (precache PWA).

### 20.5 CORS, preflight y credentials

- `CORS_ORIGIN` ya es una allowlist explícita separada por comas (`parseCorsOrigins`): soporta varios origins, normaliza la `/` final y un `*` queda literal (no es comodín). **No hizo falta cambiar el backend.**
- Preflight del fichador (`OPTIONS` con `POST`, `content-type`, `x-clock-device-token`): `204`, `Access-Control-Allow-Origin` = su origin, el header propio permitido (el paquete `cors` refleja los headers pedidos). Origins con sufijo (`fichador-test.example.com.evil.com`), subdominio, otro esquema o no listados no reciben permiso. Fijado por `backend/src/app.cors.test.ts`.
- **Credentials:** la configuración CORS es global y queda con `credentials: true`. El fichador no manda cookies (`fetch` cross-origin sin `credentials`) y el admin tampoco las usa (Bearer en header), así que `true` hoy no habilita nada; cambiarlo es una decisión global del backend, fuera de F2.
- Para el deploy, el backend necesita en `CORS_ORIGIN` los dos origins exactos (admin y fichador del entorno).

### 20.6 Aislamiento de sesión (validado en navegador)

Con una "sesión admin" simulada en el origin del admin (`losod_access_token` en `sessionStorage`), el fichador (otro origin) no ve `sessionStorage` ni `localStorage`, no manda `Authorization` ni cookies, sólo `x-clock-device-token`, y después de "cerrar sesión" en el admin sigue funcionando. El código del fichador no usa storage, cookies ni credentials. En local las cookies sí se ven entre `localhost:5174` y `:5175` (las cookies se aíslan por host, no por puerto); en el deploy son hosts distintos y el fichador no usa cookies.

### 20.7 Variables por app

Ver la tabla completa en `docs/DEVOPS_DEPLOYMENT_STANDARDS.md` → "Variables por app y entorno". Resumen del fichador: sólo `VITE_API_URL` y `VITE_CLOCK_DEVICE_TOKEN` (más `NODE_VERSION` en `netlify.toml`). **`VITE_CLOCK_DEVICE_TOKEN` no es secreto: Vite lo inlinea en el JavaScript. Es una credencial temporal hasta F4–F6**, y cada entorno público usa su propio valor (nunca el de un entorno productivo). Las variables de cada sitio son independientes: cambiar una sólo requiere redeploy de ese sitio.

### 20.8 Admin

No se versionó `frontend/netlify.toml`: si existiera un sitio del admin configurado desde el panel, un `netlify.toml` en su base directory pisaría esa configuración. La configuración recomendada para el sitio del admin (a confirmar antes de versionarla) es: base directory `frontend`, `npm run build`, publish `dist`, Node 22, SPA fallback `/*` → `/index.html` 200, y `Permissions-Policy` con `camera=(self)` mientras `/fichador` siga en el admin. El build, las rutas y las variables del admin no cambiaron en F2.

### 20.9 Checklist para la validación real (diferida, ver §20.12)

**A. Backend público de testing (bloqueante).** Requiere una decisión y acceso tuyos; F2 no crea servicios.
1. Crear el servicio (por ejemplo, Render web service sobre `backend/`, rama `main`) apuntando a una base **de testing** (no producción).
2. Variables: `NODE_ENV=production` (el token falla cerrado si falta), `APP_ENV=staging`, `TZ=America/Argentina/Cordoba`, `DATABASE_URL`, `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET`, almacenamiento, `CLOCK_DEVICE_TOKEN` **nuevo y exclusivo de testing** (`node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`), `CORS_ORIGIN=<origin admin test>,<origin fichador test>`, `TRUST_PROXY_HOPS=0` y `CLIENT_IP_DIAGNOSTICS_ENABLED=false` hasta medir.
3. **Antes de usarlo de verdad:** medir `TRUST_PROXY_HOPS` con el procedimiento de §18.5 (sonda activada sólo durante la medición) y volver a apagar la sonda.

**B. Sitio Netlify del fichador.**
1. Add new site → Import from Git → `lihuen-OD/Gestion-Personal`.
2. Site name: `gestion-personal-fichador-test`. Production branch: `main`. **Base directory: `fichador`** (build command y publish salen de `fichador/netlify.toml`; dejar vacíos en el panel).
3. Environment variables (scope Builds, contexto Production): `VITE_API_URL=https://<backend-test>/api` y `VITE_CLOCK_DEVICE_TOKEN=<el mismo CLOCK_DEVICE_TOKEN de testing>`. No cargar ninguna variable del admin.
4. Deploy contexts → Deploy previews: **None**; Branch deploys: **None**.
5. Sin dominio propio: usar la URL `https://gestion-personal-fichador-test.netlify.app`. No tocar DNS corporativo.
6. Agregar ese origin exacto a `CORS_ORIGIN` del backend de testing y redeployarlo.

**C. (Opcional) Sitio del admin de testing.** Mismo procedimiento con base directory `frontend` y la configuración de §20.8, con sus propias variables (`VITE_API_URL`, `VITE_DEMO_MODE=false`, `VITE_CLOCK_DEVICE_TOKEN` de testing mientras exista `/fichador`).

**D. Validación (la corro yo con la URL, sin fichar):**
1. HTTPS en la URL publicada.
2. Headers de §20.3 presentes.
3. Abrir sin sesión admin.
4. Buscar empleado y consultar estado (200, preflight 204 con `x-clock-device-token`).
5. Abrir la cámara: pide permiso, abre y carga el detector.
6. Cancelar.
7. `/legajos` y su recarga muestran el 404 del fichador.
8. Volver a `/`.
9. Token inválido muestra el mensaje de 401.
10. Backend caído muestra el mensaje de sin conexión.
11. Network sin errores CORS/CSP.
12. Revisar a 1024/820/768/390 y en un iPad/iPhone real; con eso, decidir si la CSP pasa a enforced.

### 20.10 Validación hecha (local)

- **Build aislado desde clon limpio** (sin `node_modules`, `dist` ni `.env` del admin): `npm ci && npm run build` y tests OK.
- **Guard de deploy simulando Netlify:**
  - sin variables, falla con el detalle de qué falta;
  - con `http://`, falla;
  - con https y token, genera `_headers` con el origin correcto y el bundle apunta a ese API.
- **Emulador local del hosting** (`_headers` + SPA fallback):
  - `/` con `no-cache`, assets `immutable`;
  - `X-Frame-Options`, `Permissions-Policy`;
  - `/legajos` y su recarga en el 404 propio;
  - CSP enforced sin violaciones.
- **CORS y preflight:** ver §20.5. **Sesión:** ver §20.6.
- **Tests:**
  - fichador: 63 unit/componente y 5 e2e, más typecheck, build y aislamiento;
  - admin: 1182 y build;
  - backend: 2143 + 7 de CORS, typecheck y build.

### 20.11 Fuera de F2 y pendientes

- **No incluido:** sin service worker, manifest ni PWA (F3), sin `ClockDevice` (F4–F6), sin cambios de schema, y `/fichador` sigue en el admin.
- **CSP:** sigue en report-only hasta validarla en Safari/iPad.
- **Recursos de CDN:** MediaPipe e Inter siguen bajando del CDN (F3).
- **Body de 40 MB:** se sigue procesando antes de verificar el token (F12).

### 20.12 Decisión: validación de infraestructura diferida (2026-10-06)

Por decisión de producto, todavía no se crea infraestructura pública ni se contratan servicios. **F2 queda cerrada a nivel de repositorio con estado READY FOR DEPLOY — validación real de infraestructura diferida.**

Se difiere, hasta que se defina y contrate la infraestructura:

- HTTPS real del sitio del fichador;
- CORS real entre los sitios desplegados y el backend;
- cámara (`getUserMedia`) y detector en un dominio público;
- medición de `TRUST_PROXY_HOPS` (sigue siendo **bloqueante para el primer deploy real del backend**, §18.5);
- creación y configuración del hosting (Netlify u otro) y del backend público;
- prueba real desde iPad/iPhone y decisión de pasar la CSP de Report-Only a enforced.

No es un bloqueo para el desarrollo local: las etapas siguientes (F3 en adelante) se trabajan y validan en local hasta entonces. Se mantienen sin cambios todos los artefactos de F2: `fichador/netlify.toml`, la generación de `dist/_headers` (headers de seguridad, CSP Report-Only, política de cache), el guard de deploy, `backend/src/app.cors.test.ts` y esta documentación. Al momento de desplegar, el checklist de §20.9 es el punto de partida; si las etapas posteriores cambian los recursos externos (por ejemplo F3 al self-hostear MediaPipe y fuentes), la CSP y el checklist se actualizan en esa misma etapa.

No se creó ningún servicio externo.

---

## 21. F3 — PWA (local)

Trabajada y validada **completamente en local** (decisión §20.12). Sin `ClockDevice`, enrolamiento, IndexedDB, heartbeat, fichadas offline, cambios de backend ni de schema. El `/fichador` del admin no cambió (sigue cargando MediaPipe e Inter de CDN hasta el cutover).

### 21.1 Decisiones tomadas

| Tema | Decisión | Motivo |
|---|---|---|
| Íconos | **Placeholder propio**: reloj blanco sobre el primario `#2563eb` | No hay logo oficial en el repo. Se reemplaza sin tocar código (`npm run icons` o PNG con los mismos nombres) |
| Orientación | **`any`** | El layout funciona en vertical y horizontal; se decide en el piloto |
| MediaPipe en precache | **Sólo la variante SIMD** (~11,5 MB con el modelo) | iOS 16.4+ y los navegadores actuales usan SIMD. La variante sin SIMD queda self-hosted con cache en runtime sólo si un equipo viejo la pide |
| Actualizaciones | **Automáticas cuando el kiosco está ocioso** | Un kiosco no tiene a quién preguntar "¿actualizar?" y nunca debe recargar en medio de una fichada |
| Service worker | `vite-plugin-pwa` 2.0.0 (Workbox `generateSW`) | Ya previsto en §12. Sin SW en `npm run dev` |

### 21.2 Manifest e instalación

- `manifest.webmanifest` generado desde `fichador/scripts/pwa-config.mjs`:
  - `name: "Fichador | Los O'Dwyer"`, `short_name: "Fichador"`, `lang: "es-AR"`;
  - `start_url`/`scope` `/`, `display: standalone`, `orientation: any`;
  - colores `#f8fafc`;
  - íconos 192, 512 y 512 maskable (dentro de la zona segura).
- `index.html`:
  - `apple-touch-icon` 180 y `apple-mobile-web-app-capable`/`-title`/`-status-bar-style`;
  - `mobile-web-app-capable`, `theme-color` y favicon SVG;
  - `viewport-fit=cover`.
- **Safe areas:** el padding de la página y del modal usan `max(<valor actual>, env(safe-area-inset-*))`. En navegador y escritorio (insets en 0) el layout queda igual.
- **Íconos placeholder:** los genera `scripts/generate-icons.mjs` con el Chromium de Playwright (sin dependencias nuevas). Fuente SVG en el script y PNG versionados en `public/icons/`.
- **iOS no tiene `beforeinstallprompt`.** Detectar el modo standalone y mostrar "Agregar a inicio" queda para F7 (enrolamiento, §8): el enrolamiento es el que lo exige.

### 21.3 Service worker y precache

`dist/sw.js` (Workbox), registrado manualmente (`src/pwa/registerServiceWorker.ts`, `registerType: prompt`). Precache de **20 entradas, 11,93 MB**:

| Grupo | Archivos | Tamaño |
|---|---|---|
| App | `index.html`, `index-*.js` (156 KB), `FaceCaptureModal-*.js` (132 KB), `index-*.css` (20 KB), `workbox-window` (6 KB) | ~315 KB |
| Fuente | Inter latin 400–900 `.woff2` (6 archivos) | ~142 KB |
| Íconos y manifest | favicon, 4 PNG, manifest | ~45 KB |
| MediaPipe | `vision_wasm_internal.js` (322 KB) + `.wasm` (11,15 MB) | ~11,5 MB |
| Modelo | `blaze_face_short_range.tflite` | 230 KB |

- `maximumFileSizeToCacheInBytes` = 12 MB (el WASM supera el default de 2 MB).
- `navigateFallback: index.html`: offline, cualquier ruta sigue cayendo en el 404 propio del fichador.
- **El API nunca se cachea:** está en otro origin y el único runtime cache es la variante MediaPipe sin SIMD (`CacheFirst`, 4 entradas). Un test verifica que la regla no matchea URLs del API.
- `cleanupOutdatedCaches`, sin `skipWaiting` ni `clientsClaim` automáticos.
- **Por qué no choca con la regla de caching del repo** (CLAUDE.md: revisar `frontend/src/services/cache` y `backend/src/shared/cache` antes de agregar uno): el SW sólo cachea assets estáticos versionados del fichador. No es un cache de datos y no se superpone con el cache SWR del admin (que el fichador no usa). Respeta `PERFORMANCE_STANDARDS.md`: los datos del fichador (estado, fichadas) siguen sin cache.

### 21.4 Recursos self-hosted

- **MediaPipe WASM:**
  - `scripts/mediapipe-assets.mjs` (plugin de Vite) lo sirve en dev y lo emite en `dist/mediapipe/wasm/` desde `node_modules/@mediapipe/tasks-vision/wasm`, la misma versión que el JS (0.10.35). No se copian ~21 MB al repo.
  - `FaceCaptureModal` usa `WASM_URL = "/mediapipe/wasm"`.
- **Modelo:**
  - versionado en `fichador/public/mediapipe/models/blaze_face_short_range.tflite` (230 KB, Apache-2.0, descargado de `storage.googleapis.com/mediapipe-models/...`);
  - un test verifica su SHA-256 `b4578f35…0152f`.
- **Inter:** `@fontsource/inter` 5.3.0 (OFL-1.1), sólo subset latin, pesos 400–900 en archivos estáticos (como antes con Google Fonts, porque el CSS usa 650 y 750). Se quitó el `@import` de Google Fonts.

### 21.5 Actualizaciones del kiosco

- `src/pwa/kioskUpdates.ts`: cuando el SW avisa que hay versión nueva (`onNeedRefresh`), la aplica (`updateServiceWorker(true)`: skipWaiting + recarga) en cuanto el kiosco está ocioso, chequeando cada 15 s. El SW consulta si hay versión nueva una vez por hora.
- **Ocioso** = sin texto de búsqueda, sin empleado elegido, sin cámara abierta, sin fichada en curso. `TimeClockPage` lo informa a `src/pwa/kioskActivity.ts` y lo libera al desmontarse.
- **Validado de punta a punta:**
  - build A servido y kiosco ocupado;
  - se publica el build B: durante 20 s ocupado no recargó;
  - al tocar "Cambiar empleado" recargó solo y quedó en la versión B.
- Los headers sirven `sw.js`, `manifest.webmanifest` y `/mediapipe/*` con `no-cache`, para que una tablet siempre detecte la versión nueva.

### 21.6 CSP y headers

- Sin terceros. La CSP queda en:

  ```
  default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self' <API>; style-src 'self'; font-src 'self'; img-src 'self' data: blob:; media-src 'self' blob: mediastream:; worker-src 'self' blob:; manifest-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'
  ```

- **Validada en modo enforcing en Chromium** (emulador local del hosting):
  - el SW controla la página;
  - Inter carga;
  - el detector carga;
  - 0 violaciones y **ningún request a hosts externos**.
- Sigue publicándose como Report-Only hasta la prueba en Safari/iPad (§20.12).

### 21.7 Offline

- **Sin red, la app abre desde el precache.** La búsqueda muestra "No hay conexión con el servidor…" con la fichada bloqueada, `/legajos` muestra el 404 propio, y la cámara con el detector funcionan (WASM y modelo desde el precache).
- **No hay fichadas offline ni cola** (fuera de alcance, §14.4).

### 21.8 Validación

- **Tests:** fichador 80 (Vitest), que suman a los de F1/F2 los de manifest, íconos reales, precache, API nunca cacheado, hash del modelo, actualizador e indicador ocupado/ocioso.
- **E2E dev:** 5, con el detector **real** cargado del mismo origin.
- **E2E PWA:** 2, contra `vite build` + `vite preview` (`npm run e2e:pwa`):
  - manifest y SW activos;
  - precache con WASM SIMD y modelo, sin la variante sin SIMD;
  - offline: shell, error claro, 404 y detector;
  - 0 requests externos.
- **Visual vs. `/fichador` del admin** (1024/820/768/390, API mockeado):
  - mismas posiciones y layout;
  - diferencias de antialiasing en el texto porque el archivo de Inter de `@fontsource` no es byte a byte el de Google, imperceptibles en un recorte ampliado 3x;
  - en el modal de cámara, el detector del standalone carga y el mensaje es más corto.
- **Admin:** 1182 tests y build sin cambios. **Backend:** 2150 tests, typecheck y build sin cambios.

### 21.9 Pendiente y diferido

- **Prueba en iPad/iPhone real** (diferida junto con la infraestructura, §20.12): requiere HTTPS en un host accesible desde el dispositivo. Cubre:
  - instalación en la pantalla de inicio;
  - storage separado de Safari;
  - permiso de cámara en standalone;
  - safe areas;
  - CSP enforced en WebKit.
- **Íconos definitivos** cuando haya logo oficial.
- **Fuera de F3:** detección de standalone e instrucciones de instalación (F7); Wake Lock y Acceso guiado (F11).
- `/fichador` del admin sigue con CDNs hasta el cutover (F12).

---

## 22. F4 — Modelo persistente `ClockDevice`

Implementada a nivel de código, tests y documentación el 2026-10-06. La
migración se aplicó después con aprobación explícita sólo sobre staging.
**Modelo persistente listo; autenticación por dispositivo todavía no activa.**

### 22.1 Modelo y relaciones

- `ClockDeviceStatus` tiene exactamente `PENDING`, `ACTIVE` y `REVOKED`.
- `ClockDevice` conserva `tokenHash` único, `pairingCodeHash` único y nullable,
  `pairingExpiresAt`, timestamps/usuarios de activación y revocación, última
  conexión, IP, user-agent y versión de app.
- `sectorId` es nullable y usa `ON DELETE SET NULL`: es metadata de ubicación,
  no autorización, y no bloquea la eliminación del sector.
- `AttendancePunch.deviceId` pasa a ser FK nullable con `ON DELETE RESTRICT` e
  índice por dispositivo/fecha. Las fichadas históricas permanecen en `NULL`.
- `ClockPunchAttempt.deviceId` se agrega nullable con `ON DELETE RESTRICT` e
  índice por dispositivo/inicio. Los intentos históricos permanecen en
  `NULL`; la asociación empezará a escribirse en F8.
- `AttendancePunch.kioskId` se conserva como legado. No se borra ni completa.
- `AttendancePunch.source` no cambia; ninguna fila histórica se convierte a
  `KIOSK`.

### 22.2 Migración aplicada sólo en staging

La migración `20261006150000_add_clock_device` es aditiva. Antes de crear el
enum, tabla, columna, índices o FKs, cuenta valores históricos no nulos en
`AttendancePunch.deviceId` y `AttendancePunch.kioskId`; si cualquiera existe,
aborta. No contiene `INSERT`, backfill, actualización de `source` ni borrado de
`kioskId`, y nunca inventa dispositivos para datos anteriores.

El diagnóstico read-only previo sobre staging encontró 79
`AttendancePunch`, con 0 `deviceId` y 0 `kioskId` no nulos, y 24
`ClockPunchAttempt`. La validación posterior conservó esos conteos, dejó todas
las relaciones históricas en `NULL` y confirmó 0 filas `ClockDevice`. No se
aplicó en producción.

### 22.3 Decisión criptográfica

El enrolamiento de F5 generará secretos de dispositivo de 256 bits con un CSPRNG.
Sólo se persistirá `SHA-256(secret)` en `tokenHash`; la comparación futura se
hará con `crypto.timingSafeEqual`. bcrypt/argon2 no aportan protección útil en
este caso porque el secreto es aleatorio y de alta entropía, no una contraseña
elegida por una persona. El secreto en claro se entrega una sola vez y nunca se
guarda. El código de pairing sigue el mismo criterio: se persiste únicamente
`pairingCodeHash`; el hash no forma parte de ningún DTO público.

### 22.4 Límites de F4

F4 no agregó endpoints, middleware de autenticación por dispositivo, pairing
funcional, heartbeat, panel de RRHH ni cambios en `frontend/` o `fichador/`.
La migración se aplicó y verificó sólo en staging; no se tocó producción. F5
agrega el enrolamiento descrito a continuación. Las rutas de fichada existentes
continúan usando temporalmente `CLOCK_DEVICE_TOKEN` hasta F6; F8 empezará a
escribir las relaciones y `WorkShiftSource.KIOSK`.

---

## 23. F5 — Enrolamiento y administración de dispositivos

F5 implementa el ciclo `PENDING → ACTIVE → REVOKED` sin migración adicional y
sin cambiar la autenticación de los cuatro endpoints `/time-entries/clock/*`.
Por lo tanto, el bloqueo visual del fichador para un equipo pendiente o revocado
es UX y no un control de seguridad de fichadas hasta F6.

### 23.1 Credencial y pairing

- Formato individual: `Authorization: ClockDevice <deviceId>.<secret>` en
  estado y renovación de pairing. No es JWT ni reemplaza todavía al header
  compartido de las fichadas.
- El secreto es `randomBytes(32)` en base64url; se entrega una vez y sólo se
  persiste su SHA-256. La comparación usa `timingSafeEqual`.
- Código de pairing de 8 caracteres legibles, sin ambiguos, vencimiento de 10
  minutos y sólo SHA-256 persistido. Registro y renovación devuelven el código
  claro únicamente en esa respuesta.
- El registro público no crea auditoría para evitar ruido/abuso; tiene rate
  limit y un máximo de solicitudes pendientes. Activación, revocación y borrado
  pendiente sí se auditan con texto humano y sin UUID/secretos/hashes visibles.
- Límites por ruta/IP: registro 5 cada 10 minutos, estado 120 cada 5 minutos,
  renovación 10 cada 10 minutos y resolución RRHH 10 cada 5 minutos. Además,
  el backend rechaza registros cuando ya hay 20 solicitudes `PENDING`.

### 23.2 API y transiciones

- Público: `POST /api/clock/device/register`, `GET /api/clock/device/status` y
  `POST /api/clock/device/pairing-code/refresh`.
- RRHH: listado/detalle en `/api/clock-devices`, resolución de código,
  activación, revocación y borrado físico sólo de un `PENDING` sin historia.
- Activar vuelve a validar el mismo código vigente dentro de la transición
  atómica, asigna nombre/sector y consume los campos de pairing. `REVOKED` es
  terminal; no se reactiva.
- Los DTO públicos usan una selección segura que nunca contiene `tokenHash` ni
  `pairingCodeHash`.

### 23.3 PWA y RRHH

- La PWA no se registra al cargar: exige el botón explícito **Configurar
  dispositivo**. Guarda `{id, secret}` en IndexedDB y coordina pestañas con Web
  Locks para evitar altas simultáneas.
- El código claro vive sólo en memoria. Tras recargar, el equipo conserva su
  identidad y debe generar un código nuevo; no crea otro dispositivo.
- Mientras está `PENDING`, consulta estado cada 7,5 segundos. `ACTIVE` muestra
  el fichador; `REVOKED` queda bloqueado. El service worker no cachea ninguna
  ruta del API de enrolamiento.
- RRHH usa un flujo de dos pasos: código → metadata segura → nombre/sector →
  aprobación. La pantalla administrativa nunca muestra UUID, enums internos ni
  credenciales.
- Política operativa: instalar la PWA en la pantalla de inicio; el navegador se
  permite para desarrollo local y muestra una advertencia informativa.

### 23.4 Fuera de alcance

F5 no implementa heartbeat, panel biométrico, fichadas offline, backfill,
dispositivos históricos, escritura de `AttendancePunch.deviceId`/
`ClockPunchAttempt.deviceId`, cambio de `AttendancePunch.source` ni retiro del
token compartido. Todo uso de identidad individual para autorizar y atribuir
una fichada pertenece a F6/F8.

### 23.5 Validación staging (2026-10-06)

Validada contra Neon staging (`APP_ENV=staging`, base `neondb`), nunca
producción. Se recorrió el ciclo real sin empleados ni fichadas: registro,
secreto entregado una vez y hash verificado en DB, `PENDING`, renovación sin
duplicar, invalidación/expiración de código, resolución RRHH, activación,
polling `ACTIVE`, revocación y polling `REVOKED`. Los DTO administrativos no
expusieron hashes/secretos. Los pendientes de prueba se borraron y quedó, por
trazabilidad de auditoría, un único `TEST F5 ciclo completo` revocado.

Conteos antes/después: `AttendancePunch` 79/79, `ClockPunchAttempt` 24/24,
`TimeEntry` 85/85 y `WorkShift` 46/46. La distribución de
`AttendancePunch.source` permaneció `ADMIN=4`, `PORTAL_DNI=7`,
`PUBLIC_CLOCK_PHOTO=68`; `deviceId`/`kioskId` históricos siguieron en `NULL`.
El estado final de migraciones quedó limpio.

---

## 24. F6 — Autenticación individual obligatoria en las fichadas

Implementada el 2026-10-06 sobre `main`, validada en staging, sin migración y
sin tocar producción. **El token compartido dejó de ser una credencial: cada
operación de fichada exige un `ClockDevice ACTIVE` autenticado
individualmente.** Comprometer un iPad ya no compromete a los demás.

Numeración: la etapa F6 original de §17 (panel RRHH) y la F7 (enrolamiento en
la PWA) se completaron dentro de F5. Esta F6 adelanta de la F8 original la
autenticación de las rutas operativas, la atribución `deviceId` y el rate
limit por dispositivo (que §18.5 asignaba a la F10 original), y de la F12
original el retiro del token compartido y de la copia del fichador en el
admin. Lo que quedaba de la F8 original (`source = KIOSK`, `/api/clock/*`,
cooldown y auditoría con el dispositivo como actor) es la **F7 vigente**
(§25.1).

### 24.1 Endpoints y middleware

- Rutas reales migradas (sin duplicar endpoints): `GET /time-entries/clock/employees`,
  `POST /time-entries/clock/status`, `POST /time-entries/clock/photo-punch` y
  `GET /time-entries/clock/attempts/:requestId`.
- Un único middleware, `requireClockDevice(options)` en
  `backend/src/modules/clock-devices/clockDeviceAuthentication.ts`, para
  enrolamiento y operación. Por defecto sólo `ACTIVE`; las rutas de
  enrolamiento declaran `allow: ALL_CLOCK_DEVICE_STATUSES`.
- Formato único, el de F5: `Authorization: ClockDevice <uuid>.<secret43>`.
- Errores: `401 CLOCK_DEVICE_INVALID_CREDENTIAL` (header ausente o mal
  formado, id inexistente o secreto incorrecto, respuesta idéntica),
  `403 CLOCK_DEVICE_NOT_ACTIVE` (`PENDING`), `403 CLOCK_DEVICE_REVOKED`,
  `404 CLOCK_ATTEMPT_NOT_FOUND`, `429` del limitador.
- Timing: un id bien formado siempre hace el lookup por PK y la comparación
  SHA-256 + `timingSafeEqual` (contra un hash señuelo si no existe). Un header
  mal formado se rechaza sin tocar la base (el formato no es secreto).
- `req.clockDevice = { id, status, name, sectorId }`; nunca `tokenHash`,
  `pairingCodeHash` ni `req.user`.

### 24.2 Atribución e idempotencia

- `AttendancePunch.deviceId` y `ClockPunchAttempt.deviceId` salen sólo de
  `req.clockDevice.id`. El body no puede elegirlos.
- IP y user-agent persistidos salen de la request. El fallback que tomaba
  `device.userAgent` del body si faltaba el header se eliminó.
- `kioskId` sigue como legado sin uso. `source` sigue en `PUBLIC_CLOCK_PHOTO`:
  el plan asigna `KIOSK` a F8 y F6 no lo adelanta.
- `requestId` sigue `@unique` global; no hubo cambio de schema. Aislamiento:
  - `GET attempts/:requestId` exige `attempt.deviceId === req.clockDevice.id`.
    Si es de otro dispositivo, histórico (`NULL`), de otro empleado o no
    existe, responde el mismo 404. Un `PROCESSING` vencido ajeno no se toca.
  - Un `photo-punch` que choca con un `requestId` de otro dispositivo
    responde `409 CLOCK_IDEMPOTENCY_KEY_REUSED`, igual que una clave reusada,
    sin devolver el resultado ni el error guardados.

### 24.3 Rate limit y presencia

- Orden de guardas:
  1. límite por IP **antes** de autenticar (`CLOCK_IP_RATE_LIMIT_MAX`,
     default 300 / 5 min), contra la fuerza bruta;
  2. `requireClockDevice()`;
  3. límite por dispositivo con clave = id **ya autenticado**
     (`CLOCK_RATE_LIMIT_MAX`, default 30 / 5 min, el mismo valor que antes era
     por IP).
- Un id inventado nunca crea bucket: lo verifica un test por el header
  `RateLimit-Limit`. Kioscos detrás de la misma IP ya no comparten el cupo
  chico.
- Presencia: en rutas operativas, `lastSeenAt/lastIp/lastUserAgent/lastAppVersion`
  se actualizan como máximo una vez por minuto por dispositivo. Es un
  `updateMany` condicionado y fire-and-forget, y un fallo nunca rechaza la
  request. El lookup ya trae `lastSeenAt`, así que decidir no cuesta otra
  consulta. No hay heartbeat (F10).
- `X-Clock-App-Version` (ya enviado en F5) es informativo, validado como
  versión corta y nunca autentica.

### 24.4 Retiro del token compartido

- Backend: borrados `middlewares/clockDeviceAuth.ts` y su test;
  `CLOCK_DEVICE_TOKEN` ya no está en `env.ts` ni en `.env.example`. El header
  `x-clock-device-token` no autentica nada (test explícito).
- `scripts/clock-staging-matrix.ts` pasa a crear su propio `ClockDevice ACTIVE`
  de prueba y a borrarlo en cleanup.
- Standalone:
  - sin `VITE_CLOCK_DEVICE_TOKEN` en código, tipos, `.env.example` ni configs
    de Playwright;
  - el guard de deploy **falla** si el hosting todavía lo define, para que el
    valor viejo no quede olvidado;
  - `check-bundle-isolation.mjs` falla si el bundle contiene
    `x-clock-device-token` o `VITE_CLOCK_DEVICE_TOKEN`, y exige `ClockDevice `.
- CORS: sin cambios de código. `cors` refleja los headers pedidos y los tests
  fijan el preflight `authorization, content-type` de `OPTIONS
  /clock/photo-punch` y de los GET con `authorization, x-clock-app-version`.
  CSP: sin cambios.

### 24.5 Admin `/fichador`

Decisión (opción B de la etapa): **deshabilitar**. La ruta, pública y
autenticada, renderiza `TimeClockMovedPage`, que:

- explica que las fichadas se hacen desde la app instalada;
- para RRHH, enlaza a Dispositivos de fichada;
- no busca empleados, no abre la cámara y no llama al API.

Como era código muerto con el header viejo, se borraron:

- `TimeClockPage` (+ test), `FaceCaptureModal` y `timeClockApiService`;
- el link "Fichador" del menú;
- el CSS `.clock-*`/`.face-*`/`.spin-icon` (sólo los usaba ese código);
- `@mediapipe/tasks-vision` del admin y `VITE_CLOCK_DEVICE_TOKEN` de
  `frontend/.env.example`.

La ruta se conserva por accesos directos viejos; su retiro o redirect final
sigue en F12. No queda ningún camino alternativo: el backend rechaza el token
viejo para cualquier cliente.

### 24.6 PWA

- `services/api/clockDeviceSession.ts` es el único lugar que arma la
  credencial. El Gate abre la sesión en memoria sólo cuando el backend
  confirma `ACTIVE`; `timeClockApiService` usa `clockDeviceRequest` y ningún
  componente maneja id/secret.
- Sin sesión, ningún request operativo sale a la red
  (`CLOCK_DEVICE_SESSION_MISSING` local).
- Ante `401/403` de dispositivo, la sesión se cierra **antes** de avisar al
  Gate. Así, la verificación de una fichada en curso no reintenta con la
  credencial rechazada.
- Comportamiento del Gate:
  - **REVOKED en medio de la sesión:** desmonta el fichador (sin empleados ni
    reintentos) y muestra "Este dispositivo fue deshabilitado por RRHH."
  - **INVALID_CREDENTIAL:** muestra "Este dispositivo perdió su autorización.
    Volvé a configurarlo."
  - **NOT_ACTIVE:** bloquea y vuelve a consultar el estado real.
  - **Red caída o 5xx:** muestra "Reintentar" y nunca ofrece borrar la
    identidad.
- La identidad local se borra sólo desde "Configurar como nuevo dispositivo"
  o "Reconfigurar dispositivo", con confirmación explícita.
- El service worker no maneja `/api`. El e2e PWA verifica que Cache Storage
  no contiene nada de `/clock` ni del origin del API.

### 24.7 Validación

- **Tests:**
  - backend 2250 (`typecheck`, `build` y `prisma validate` verdes);
  - fichador 103 unit + 7 e2e + 2 e2e PWA y build con chequeo de bundle;
  - admin 1183 + build, con el bundle sin `x-clock-device-token`,
    `/time-entries/clock` ni MediaPipe.
- **Staging (Neon `neondb`, `APP_ENV=staging`):** 25/25 verificaciones.
  - Dispositivos de prueba: `TEST F6 A/B` registrados y aprobados por el
    camino real y `TEST F6 C pendiente`.
  - `ACTIVE` busca (dataset mínimo) y consulta el estado de "32 Prueba".
    `PENDING` → 403. Credencial ausente, mal formada, de id inexistente o con
    secreto ajeno → 401. El token viejo → 401 en las rutas.
  - Un `photo-punch` `NO_FACE` del empleado de prueba (falla antes de foto,
    turno o alertas) grabó `ClockPunchAttempt.deviceId = A` aunque el body
    mandaba B, y no creó ninguna `AttendancePunch`.
  - Intentos: A lee el suyo; B recibe 404 y, al reusar el `requestId`, 409.
    Un intento histórico → 404.
  - La FK `AttendancePunch.deviceId` se probó con rollback (acepta A, rechaza
    un id inexistente).
  - Throttle de presencia verificado. Revocar A deja employees, photo-punch y
    attempts en 403 `REVOKED` y `/clock/device/status` en 200 `REVOKED`.
  - Cierre: A/B quedan `REVOKED` (trazabilidad, como F5), C se borró por el
    camino RRHH y el único intento escrito se eliminó.
- **Datos:** sin `AttendancePunch` real persistida, porque una entrada real
  dispara alertas de turno y notificaciones a usuarios de staging. Conteos
  idénticos antes y después:
  - `AttendancePunch` 79, `ClockPunchAttempt` 24, `TimeEntry` 85,
    `WorkShift` 46;
  - fuentes ADMIN 4 / PORTAL_DNI 7 / PUBLIC_CLOCK_PHOTO 68;
  - `deviceId` no nulo: 0 en ambas tablas.
- **Performance:** el middleware cuesta exactamente un round-trip a la base
  (mediana 174 ms desde la máquina local contra Neon us-east-1, idéntica a
  `SELECT 1`) más ~2 µs de SHA-256 + `timingSafeEqual`. No hay N+1 ni
  consultas extra. La presencia agrega como máximo una escritura por minuto
  por dispositivo, fuera del camino de la respuesta.

### 24.8 Variables legacy en infraestructura (auditado el 2026-10-07)

**No hay infraestructura real donde borrarlas.** La auditoría de §20.1 sigue
vigente:

- el repo no tiene configuración de Render, Vercel, Docker ni Procfile; el
  único archivo de hosting es `fichador/netlify.toml`, versionado y nunca
  conectado a un sitio;
- ningún commit ni PR tiene statuses o checks de Netlify/Render: sólo los de
  GitHub Actions (CI de `5c96865` en verde);
- no hay CLIs de proveedores instaladas ni acceso autorizado a sus paneles;
- el backend de staging es el proceso local contra Neon (`APP_ENV=staging`).

Por eso la limpieza de `CLOCK_DEVICE_TOKEN` y `VITE_CLOCK_DEVICE_TOKEN` en el
hosting **queda diferida junto con la infraestructura** (§20.12). No bloquea
F6. Cuando se cree el hosting, va como parte del checklist de §20.9:

- **Backend (Render u otro):** no definir `CLOCK_DEVICE_TOKEN`. El backend la
  ignora, porque `env.ts` ya no la declara.
- **Sitio del fichador (Netlify):** no definir `VITE_CLOCK_DEVICE_TOKEN`. El
  guard de deploy (`fichador/scripts/hosting-headers.mjs`, `assertDeployEnv`)
  hace **fallar** el build si está definida. Se verificó el 2026-10-07
  simulando Netlify: con la variable, `write-hosting-headers.mjs` sale con
  código 1; sin ella, sale con 0.
- **Sitio del admin:** no definir `VITE_CLOCK_DEVICE_TOKEN`. El admin ya no la
  lee y su bundle no contiene `x-clock-device-token`.
- **Kioscos:** se enrolan por pairing (§23); no hay credencial de build.

**Únicos restos:** los `.env` locales e ignorados por git siguen teniendo las
claves viejas (`backend/.env`: `CLOCK_DEVICE_TOKEN`; `frontend/.env`:
`VITE_CLOCK_DEVICE_TOKEN`). Ningún código las lee y pueden borrarse a mano. El
fichador no tiene `.env` local.

### 24.9 Cierre operativo: fichada real controlada en staging (2026-10-07)

**Resultado: 36/36 verificaciones. F6 queda cerrada definitivamente.** Se hizo
una sola fichada real, en staging (Neon `neondb`, `APP_ENV=staging`). Nunca
producción.

**Diseño de la prueba.**

- **Empleado:** "29 Prueba" (legajo 29). Es empleado de prueba, estaba sin
  jornada abierta y tiene asignado el turno "Prueba" (08:00–12:00, tolerancia
  ±15 min, todos los días).
- **Por qué este empleado y este horario:**
  - "32 Prueba" no tiene turno: su ingreso habría generado
    `TURNO_NO_IDENTIFICADO` y una notificación.
  - Un ingreso dentro de la tolerancia del turno propio no genera ninguna
    alerta de puntualidad.
- **Por qué un ingreso:** ningún empleado de prueba tenía jornada abierta, así
  que una salida exigía fabricar una.
- **Hora:** 07:55:51 ART, 4 min antes del turno, dentro de la tolerancia.

**Partes reales y partes simuladas.**

| Parte | Real o simulada |
|---|---|
| HTTP contra `createApp()` real (Express, CORS, helmet, limitadores, `requireClockDevice`, validación, controller, servicio, repositorio) | Real |
| Base de datos de staging | Real |
| Almacenamiento real de foto y thumbnail (2 `StorageFile` `ACTIVE`; el thumbnail diferido también se subió) | Real |
| Auditoría | Real |
| Enrolamiento (`register` → `status` → `resolve-pairing` → `activate`) y revocación por las rutas reales | Real |
| Backend levantado en `127.0.0.1:4003` **sin** `startClockPunchMaintenance` (sin scheduler propio) | Real, configuración de prueba |
| Captura de cámara y detector MediaPipe: no hay cámara en esta máquina. Se usó un JPEG del mismo formato que produce la PWA (`canvas.toDataURL("image/jpeg")`) y `faceValidationStatus = VALID`, que en producción también reporta el cliente (§3, R10) | Simulada |
| Cliente: un script con el mismo contrato de headers que `clockDeviceSession.ts` (`Authorization: ClockDevice <id>.<secret>`, `X-Clock-App-Version`), no la UI de la PWA | Simulado |
| Aprobación de RRHH: no hay credenciales en el entorno, así que se firmó un access token de 10 min para el usuario "Administrador RRHH" con el secreto JWT de staging y se usaron las rutas admin reales (`requireAuth` + rol); se salteó sólo el login | Parcialmente simulada |

**Dispositivos.**

- `TEST F6 E2E REAL`: hizo la fichada.
- `TEST F6 E2E REAL (aislamiento)`: se usó sólo para la prueba de
  aislamiento.

Los dos se enrolaron por pairing, se aprobaron sin sector y terminaron
`REVOKED`. No se reutilizó ningún dispositivo ni el token viejo.

**Verificado.**

- **`PENDING` en ruta operativa:** 403 `CLOCK_DEVICE_NOT_ACTIVE`.
- **Secuencia operativa:** `ACTIVE` →
  `GET /time-entries/clock/employees` (encuentra a 29 Prueba con
  `dniSuffix`, sin DNI) → `POST /status` (sin jornada abierta) →
  `POST /photo-punch` IN → `GET /attempts/:requestId` `COMPLETED`.
- **Body falsificado:** el body mandaba `deviceId` del otro dispositivo,
  `ipAddress: "6.6.6.6"`, `source: "KIOSK"` y `device.userAgent` falso, y la
  request agregaba `X-Forwarded-For: 6.6.6.6`. Nada de eso se usó:
  - `ClockPunchAttempt.deviceId` y `AttendancePunch.deviceId` quedaron con el
    dispositivo autenticado;
  - `ipAddress` quedó `127.0.0.1` (la IP del socket, con
    `TRUST_PROXY_HOPS=0`);
  - `userAgent` quedó el header real.
- **`source`:** `PUBLIC_CLOCK_PHOTO`. `KIOSK` corresponde a F7 (§25.5).
- **`kioskId`:** `NULL`.
- **Aislamiento entre dispositivos:**
  - el otro dispositivo consulta el intento → 404 `CLOCK_ATTEMPT_NOT_FOUND`;
  - el otro dispositivo reusa el `requestId` → 409
    `CLOCK_IDEMPOTENCY_KEY_REUSED`, sin `data`.
- **Idempotencia:** el reintento del mismo dispositivo devolvió la misma
  jornada.
- **Sin duplicados:** 1 `AttendancePunch`, 1 `WorkShift` y 1
  `ClockPunchAttempt`.
- **Jornada:** `WorkShift` `ABIERTO`, con el turno propio "Prueba" adoptado
  (`maxAllowedMinutes` 1200), 0 `TimeEntry` y 0 `TimeSegment`. Es lo esperado
  en un ingreso.
- **Presencia:** `lastSeenAt`, user-agent y `lastAppVersion` registrados.
- **Revocación:** revocado → 403 `CLOCK_DEVICE_REVOKED`.

**Efectos laterales.**

- **Esperados:**
  - `AttendancePunch`, `WorkShift`, `ClockPunchAttempt` y 2 `StorageFile`;
  - 11 `AuditLog`, todos de la prueba:
    - aprobación ×2;
    - `CREATE WorkShift`;
    - `UPDATE WorkShift` (falta de salida);
    - revocación ×2;
    - borrado del pendiente;
    - 4 `REJECT Route` de los 403 esperados (el `errorHandler` audita los
      403).
- **No hubo:** `ShiftAlert` ni `SystemNotification` por la prueba.
- **Inesperados de la prueba:** ninguno.
- **Concurrente, no de la prueba:** a las 07:28 el usuario levantó su backend
  local (:4002, con scheduler) contra staging. Ese scheduler generó 19
  notificaciones "Falta de ingreso" (07/10) y 5 "Sin actividad registrada"
  (06/10), antes y fuera de la prueba. Los efectos se atribuyeron por entidad
  (jornada, fichada, dispositivos, alertas) y por user-agent de prueba.
- **Efecto derivado, esperado y observado a las 08:20:** al vencer la
  tolerancia (08:15), ese scheduler creó "Falta de ingreso" del 07/10 para
  "30 Prueba", que tiene el mismo turno y no fichó, pero **no** para
  "29 Prueba". Esto confirma, de punta a punta, que la fichada del
  dispositivo cuenta como ingreso real para los monitores. La jornada de
  prueba siguió `FALTA_SALIDA`, sin alertas.

**Limpieza.**

- **Jornada abierta:** se cerró por el camino de RRHH "Marcar falta de
  salida" (`POST /time-entries/work-shifts/:id/missing-out`), con el motivo
  "TEST F6 E2E REAL: jornada de prueba del cierre operativo de F6 (no es
  asistencia real)…". Así ningún monitor (posible olvido de salida, cierre
  automático a las 20 h) genera alertas ni notificaciones sobre ella. No crea
  `TimeEntry`.
- **Dispositivos:** los dos quedan `REVOKED`. La FK `RESTRICT` impide borrar
  uno con fichadas, y la política de F5 conserva los revocados.
- **Dispositivo `PENDING` sobrante:** lo dejó un primer intento del script,
  que abortó por leer mal la forma del error (`error.code`) antes de escribir
  nada más. Se borró por la ruta RRHH de borrado de pendientes sin historia.
- **Lo que se conserva, identificado como prueba:**
  - la fichada, el intento (el scheduler lo borra por retención a los 30
    días), la jornada `FALTA_SALIDA`, las 2 fotos y la auditoría;
  - motivo: no existe una política explícita de borrado de fichadas reales,
    y borrarlas rompería la trazabilidad de la auditoría y del dispositivo.
- **Sin SQL destructivo.**

**Conteos antes y después.**

| Tabla | Antes | Después |
|---|---|---|
| `AttendancePunch` | 79 | 80 |
| `ClockPunchAttempt` | 24 | 25 |
| `TimeEntry` | 85 | 85 |
| `WorkShift` | 46 | 47 |
| `ShiftAlert` | 91 | 91 |
| `SystemNotification` | 1016 | 1016 |
| `ClockDevice` | 3 | 5 |
| `AuditLog` | 2098 | 2109 |
| `StorageFile` | 163 | 165 |
| `TimeSegment` | 56 | 56 |
| `deviceId` no nulo (fichadas / intentos) | 0 / 0 | 1 / 1 |
| `source` | `ADMIN` 4, `PORTAL_DNI` 7, `PUBLIC_CLOCK_PHOTO` 68 | `ADMIN` 4, `PORTAL_DNI` 7, `PUBLIC_CLOCK_PHOTO` 69 |

Ningún dato histórico cambió.

**Herramientas.** `backend/scripts/clock-staging-matrix.ts` no se usó: crea
empleados descartables y borra todo en su cleanup. Además tiene un error de
tipos preexistente: crea un `NoveltyType` con `origin`, un campo que el modelo
ya no tiene (TS2353). `scripts/` está fuera del `tsconfig`, así que no rompe
`npm run typecheck` ni CI. Con `tsx` fallaría en runtime en el escenario
"novelty-blocked-day". No se corrigió porque no impedía esta validación; queda
como deuda de tooling.

---

## 25. Secuencia vigente de etapas (reconciliada el 2026-10-07)

Ésta es la **única** numeración válida. §17 queda como registro del plan
original: F0–F5 se ejecutaron con sus números, pero F5 y F6 reagruparon
alcance. Por eso, desde F6, los números de §17 ya no coinciden con lo
ejecutado. No se implementó ninguna etapa nueva al reconciliar.

### 25.1 Etapas

| Etapa | Alcance | Origen en §17 | Estado |
|---|---|---|---|
| F0 | Higiene de seguridad del backend (rutas sin foto, minimización, `trust proxy`) | F0 | Cerrada (§18) |
| F1 | App `fichador/` separada | F1 | Cerrada (§19) |
| F2 | Deploy independiente (`netlify.toml`, headers, CORS) | F2 | Cerrada a nivel repo; infraestructura real diferida (§20.12) |
| F3 | PWA (manifest, SW, self-hosting, CSP) | F3 | Cerrada en local; iPad real diferido (§21.9) |
| F4 | Modelo `ClockDevice` | F4 | Cerrada; migración sólo en staging (§22) |
| F5 | Enrolamiento backend, panel RRHH (aprobar por código, revocar, borrar pendiente) y enrolamiento en la PWA | F5 + F6 + F7 | Cerrada (§23) |
| F6 | Autenticación individual obligatoria en `/time-entries/clock/*`, `deviceId` en fichadas e intentos, rate limit por dispositivo, retiro del token compartido y de la copia del fichador en el admin | autenticación y atribución de F8; rate limit por dispositivo de F10 (§18.5); retiro de token y copia admin de F12 | **Cerrada definitivamente** el 2026-10-07 (§24.9) |
| F7 | Contrato operativo de kiosco (backend): `/api/clock/*` convive con `/time-entries/clock/*`; `source = KIOSK` en las fichadas nuevas de dispositivo; cooldown entre fichadas distintas; auditoría con el dispositivo como actor; matriz de staging en el namespace nuevo. ("Kiosco · <dispositivo>" en Asistencia se movió a F9, §26.11) | resto de F8 | **Cerrada** el 2026-10-13 (§26) |
| F8 | Cutover del cliente: la PWA usa sólo `/api/clock/*`; reenvío con el mismo `requestId` ante 404 (§14.3); el kiosco nunca queda bloqueado; confirmación con la hora del servidor y retorno automático | F9 | **Cerrada** el 2026-10-14 (§27) |
| F9 | Heartbeat y gestión operativa de dispositivos: ping con `serverTime` y estado sin conexión (§13, §14.4); conectividad derivada en el panel; renombrar y cambiar sector; limpieza automática de `PENDING` vencidos; Asistencia muestra "Kiosco · <dispositivo>" (movido desde F7) | F10 + lo pendiente de la gestión de F5/F6 originales (`rename`, limpieza de pendientes, conectividad) | **Cerrada** el 2026-10-14 (§28). "Cambiar sector" se implementó como cambiar **establecimiento**: M2 retiró el sector del dispositivo |
| F10 | Cámara y operación de kiosco: Wake Lock, cámara abierta vs. por fichada, permiso en standalone, instrucciones de instalación ("Agregar a inicio") y de Acceso guiado | F11 + instrucciones de instalación de F7 (hoy sólo hay un aviso genérico en el Gate) | **Cerrada** el 2026-10-15 (§29). La cámara sigue abriéndose por fichada; la validación en iPad real pasa a F12 (§29.13) |
| F11 | Hardening y retiro del legado: retirar `/time-entries/clock/*` tras 7 días sin tráfico; retirar la ruta `/fichador` del admin y `AttendancePunch.kioskId`; límite de body antes de autenticar (R9); CSP enforced; auditoría de fichada no diferida; evaluar `CryptoKey` no exportable; store compartido de rate limit si hay más de una instancia (§25.3) | resto de F12 | **Cerrada** el 2026-10-15 (§30). El criterio de 7 días no aplicó (nunca hubo rollout, §30.3). `kioskId` (migración), la clave no exportable (cambio de protocolo) y el store compartido (una sola instancia) quedan diferidos |
| F12 | Validación local cerrada + compatibilidad física en los dispositivos finalmente elegidos, sobre staging público real. La matriz candidata incluye iPadOS y Android, pero sólo son obligatorios los tipos seleccionados para el despliegue | F13 | **F12-local PASS**; infraestructura LAN técnicamente validada y prueba física diferida; device compatibility y public staging pendientes ([decisión vigente](FICHADOR_F12_LOCAL_CLOSURE_AND_DEVICE_COMPATIBILITY.md)) |
| F13 | Rollout a producción, con aprobación explícita para migraciones; no incluye la creación de staging | F14 | **No iniciada**; bloqueada hasta cerrar F12 device compatibility en staging público |
| F14 | Reconocimiento facial: proyecto aparte, requiere definición legal | F15 | Fuera de esta iniciativa |

**Estado documental vigente (2026-10-15):** F0–F11.1 están cerradas;
F12-local está en PASS. La compatibilidad física no falló: se difirió a un
staging público con HTTPS válido porque todavía no se eligió el hardware
final. F13 continúa siendo producción y no empezó. Ver la decisión de cierre
de F12 para la evidencia, matriz y gates completos.

**Equivalencias** para leer §12–§23 y los comentarios históricos:

| Número en §12–§23 | Número vigente |
|---|---|
| F6, F7 | dentro de F5 |
| F8 | F7; su autenticación y atribución ya se hicieron en F6 |
| F9 | F8 |
| F10 | F9; su rate limit por dispositivo ya se hizo en F6 |
| F11 | F10 |
| F12 | F11; el retiro del token y de la copia admin ya se hizo en F6 |
| F13 | F12 |
| F14 | F13 |
| F15 | F14 |

La migración `20261006150000_add_clock_device` dice "legado hasta F12". Es
inmutable (cambiarla altera su checksum), así que ese "F12" se lee como F11.

**Dónde queda cada tema:**

| Tema | Etapa |
|---|---|
| Gestión operativa de dispositivos: aprobar y revocar | F5 (hecha) |
| Gestión operativa de dispositivos: renombrar, cambiar sector, limpiar pendientes, conectividad | F9 |
| Instrucciones de instalación | F10 |
| Namespace `/api/clock/*`: crear | F7 |
| Namespace `/api/clock/*`: el cliente lo usa | F8 |
| Retiro de `/time-entries/clock/*` | F11 |
| `WorkShiftSource.KIOSK` | F7 |
| Cooldown | F7 |
| Asistencia: "Kiosco · <dispositivo>" | F9 |
| Heartbeat | F9 |
| Retiro definitivo del legado (rutas, `/fichador` del admin, `kioskId`) | F11 |

### 25.2 Decisión vigente: el sector del dispositivo no autoriza

`ClockDevice.sectorId` describe **dónde está instalado** el dispositivo. RRHH lo
elige al aprobar y es opcional. **No restringe nada:**

- un dispositivo `ACTIVE` puede buscar y fichar a cualquier empleado `ACTIVO`,
  también a los de otros sectores;
- `requireClockDevice` lo expone en `req.clockDevice.sectorId`, pero ninguna
  ruta lo usa para filtrar;
- borrar el sector lo deja en `NULL` (`ON DELETE SET NULL`, §22.1).

Que un dispositivo sólo pueda fichar a empleados de su sector (o de su
establecimiento) es una **decisión de negocio futura, sin etapa asignada**.
Implementarla cambiaría la búsqueda y el estado del kiosco, y necesita
definir qué pasa con empleados sin sector, rotativos o con más de un lugar de
trabajo. Hasta entonces, nadie debe asumir que sector = permiso.

### 25.3 Deuda conocida: rate limit en memoria por proceso

Los cuatro limitadores del fichador usan el store por defecto de
`express-rate-limit`, que es memoria del proceso:

- el límite por IP previo a la autenticación;
- el límite por dispositivo;
- los del enrolamiento;
- el global.

Con **una sola instancia** del backend (lo previsto) los cupos configurados
son exactos. Con **N instancias**, cada una cuenta por separado:

- el límite efectivo por IP y por dispositivo pasa a ser N veces el
  configurado;
- cada deploy o reinicio pone los contadores en cero.

Se registra como hardening futuro (F11, o antes si se escala
horizontalmente): un store compartido, por ejemplo Redis. **No se implementa
ahora.** Ya figuraba como riesgo en §16.2.

### 25.4 Decisiones de infraestructura pendientes

- **Deploy previews y branch deploys del fichador:** siguen apagados
  (`fichador/netlify.toml`). El motivo original (token en el bundle) ya no
  existe. Los motivos actuales están en `DEVOPS_DEPLOYMENT_STANDARDS.md`:
  - CORS sin comodines;
  - no hay backend de previews;
  - hace falta un enrolamiento por origin.

  Se decide cuando exista el hosting.
- **Hosting DEV en Cloudflare (2026-12):** el fichador y el admin de
  development pasan a Cloudflare Workers Static Assets
  (`fichador/wrangler.jsonc`, `PUBLIC_STAGING_PLAN.md` §6); los sitios DEV de
  Netlify fueron eliminados y producción sigue en Netlify. Las previews siguen
  apagadas. El cambio de origin obliga a re-enrolar cada kiosco (la identidad
  está en la IndexedDB del origin) y a revocar los `ClockDevice` del origin
  anterior.
- **Variables legacy del hosting:** no se definen al crear la infraestructura
  (§24.8).
- **`TRUST_PROXY_HOPS`:** se mide en el primer deploy real del backend (§18.5).
  Es bloqueante para el piloto.

### 25.5 Alcance confirmado de F7 (implementado: ver §26)

- **`source`:** hoy toda fichada nueva de dispositivo se guarda como
  `PUBLIC_CLOCK_PHOTO`, y así se verificó en la fichada real de §24.9. F7 la
  cambia a `KIOSK` sólo para las fichadas nuevas autenticadas por
  `ClockDevice`. El histórico no se convierte (§16.1). El valor `KIOSK` ya
  existe en el enum, así que no hace falta migración.
- **Idempotencia vs. cooldown.** No mezclar los dos conceptos:
  - La **idempotencia ya existe**: es *la misma request* (mismo `requestId` y
    mismo payload) reintentada. Devuelve el resultado guardado y no crea otra
    fichada. Desde F6, un `requestId` sólo vale para el dispositivo que lo
    creó.
  - El **cooldown no existe todavía**: son *fichadas distintas* (otro
    `requestId`) del mismo empleado demasiado cerca en el tiempo, por ejemplo
    un ingreso seguido de una salida a los 20 s. F7 lo agrega en el backend
    (`CLOCK_PUNCH_COOLDOWN_SECONDS`, `409 CLOCK_PUNCH_COOLDOWN`, §14.3),
    evaluado antes de guardar la foto.
- **Namespace:** F7 crea `/api/clock/*` en paralelo, sin romper la PWA actual.
  F8 migra el cliente. F11 retira `/time-entries/clock/*`.

---

## 26. F7 — Contrato operativo de kiosco (backend)

Implementada el 2026-10-13 sobre `main` (a partir de `43d76df`) y validada con
una fichada real controlada en staging (§26.9). Sin migración ni cambios de
schema. La PWA y el admin no cambiaron en runtime. Producción no se tocó.

### 26.1 Punto de partida

- Desde `8ef2307` (cierre de F6), `main` sumó 64 commits, ninguno del fichador.
  Tres afectan a F7:
  - A7/M2: `ClockDevice.sectorId` pasó a `establishmentId`. Sigue siendo
    metadata y no autoriza nada (§25.2).
  - D-5: las transacciones de fichada toman advisory locks de cierre
    (`closure:<employeeId>:<period>`).
  - `auditService.registerWithin`, que F7 no usa: la auditoría de fichada
    sigue diferida hasta F11.
- La rama `development` tenía 15 commits más que no están en `main`
  (deletion, provincias). F7 se hizo sobre `main` por decisión explícita.
  La base de staging ya tiene aplicadas dos migraciones de `development`; no
  tocan tablas del fichador.

### 26.2 Arquitectura y rutas

```
/api/clock/*  ───────────────┐
                              ├─ mountClockOperationalRoutes ─ guardas (1 instancia) ─ clockController ─ timeEntriesService
/api/time-entries/clock/*  ──┘   (legacy: + Deprecation)        IP → requireClockDevice → dispositivo
```

- Módulo nuevo `backend/src/modules/clock/`, con `clock.routes.ts` y
  `clock.controller.ts`.
  - Es una capa de transporte. El núcleo de la fichada (idempotencia,
    cooldown, jornada y evidencia) sigue en `timeEntriesService` y no se
    duplica.
  - Es dueño de `/api/clock`, donde también monta el enrolamiento de
    `clock-devices` (`/device/*`, sin cambios).
- `time-entries` ya no tiene handlers de fichada. Su router reutiliza
  `mountClockOperationalRoutes` con prefijo `/clock` y conserva el 404
  terminal de F0.
- Rutas: mismos nombres que el legacy, para que F8 sólo cambie la base.
  Los nombres de §10 (`/punches`, `GET …/status`) quedan descartados.

| Nuevo (`source = KIOSK`) | Legacy (`source = PUBLIC_CLOCK_PHOTO`, deprecado) |
|---|---|
| `GET /api/clock/employees?search=` | `GET /api/time-entries/clock/employees?search=` |
| `POST /api/clock/status` | `POST /api/time-entries/clock/status` |
| `POST /api/clock/photo-punch` | `POST /api/time-entries/clock/photo-punch` |
| `GET /api/clock/attempts/:requestId?employeeId=` | `GET /api/time-entries/clock/attempts/:requestId?employeeId=` |

- La autenticación es exactamente la de F6: `requireClockDevice()`, sólo
  `ACTIVE`; `PENDING` → 403 `CLOCK_DEVICE_NOT_ACTIVE`, `REVOKED` → 403
  `CLOCK_DEVICE_REVOKED`, credencial inválida → 401.
- Requests y responses son idénticos entre los dos namespaces.
- La minimización de F0 se mantiene: `dniSuffix`, sin conceptos ni filas
  internas.

### 26.3 Source

- El controller recibe el canal de la ruta que lo monta. `/api/clock/*`
  escribe `KIOSK`; el legacy escribe `PUBLIC_CLOCK_PHOTO`, como en F6.
- El valor llega a la `AttendancePunch` de esa fichada y, si la fichada abre
  la jornada, a `WorkShift.source`. El `TimeEntry` toma el source de la
  jornada, no el de la salida (F7.1, §26.12).
- El body no puede elegirlo: el schema descarta `source` y `deviceId`.
- No hay backfill: `ADMIN`, `PORTAL_DNI` y los `PUBLIC_CLOCK_PHOTO` existentes
  no cambian.
- Ninguna lógica ramifica por source; sólo hay etiquetas. Asistencia ya
  rotula `KIOSK` como "Kiosco".
- Un reintento idempotente que llega por el otro namespace devuelve el
  resultado guardado.

### 26.4 Cooldown

- **Configuración:** `CLOCK_PUNCH_COOLDOWN_SECONDS`, entero de 0 a 300 con
  default 60 (el valor del plan, §14.3). `0` lo desactiva. Fuera de rango, el
  backend no arranca. No requiere migración.
- **Semántica:** se mide por empleado, sin importar dispositivo ni canal.
  - Bloquea una fichada **distinta** (otro `requestId`) si existe una
    `AttendancePunch` no `RECHAZADA` del empleado con
    `timestamp > ahora(servidor) − ventana`.
  - El reloj del dispositivo nunca participa.
  - Aplica también al alias legacy: la regla es del empleado y el canal no
    puede ser un bypass.
- **Orden dentro de una fichada:**
  1. Alta del intento por `requestId`: idempotencia. Un reintento, o un
     `requestId` ajeno, se resuelve acá y nunca ve el cooldown.
  2. Validación facial y legajo activo.
  3. Cooldown (chequeo previo, que evita subir la foto).
  4. Reglas de jornada (por eso un IN repetido dentro de la ventana responde
     cooldown y no `CLOCK_ALREADY_OPEN`).
  5. Foto.
  6. Transacción, con el cooldown con autoridad.
- **Concurrencia:** la primera sentencia de cada transacción de escritura del
  kiosco (ingreso, rollover y salida) es
  `pg_try_advisory_xact_lock(hashtextextended('clock-punch:<employeeId>', 0))`.
  - Si otra fichada del mismo empleado tiene el lock, esta pierde al instante,
    sin esperas ni timeouts.
  - Con el lock tomado, una segunda sentencia lee la última fichada
    confirmada. Si cae en la ventana, la transacción se revierte y la foto ya
    subida se compensa.
  - Son dos sentencias a propósito: unidas, el snapshot sería previo al lock.
  - El lock va antes que los de cierre, en un orden único, así que no hay
    ciclo posible.
  - El lock es por empleado: empleados distintos no se bloquean.
  - El cierre manual de RRHH no lo usa.
- **Respuesta:** `409 CLOCK_PUNCH_COOLDOWN` con mensaje humano sin horas, ids
  ni segundos y `error.retryAfterSeconds`.
  - `retryAfterSeconds` es un campo público nuevo de `AppError` y, a
    diferencia de `details`, se devuelve también en production.
  - El intento queda `FAILED` con `CLOCK_PUNCH_COOLDOWN`/409 y su `deviceId`,
    `employeeId` y `requestId`.
  - Repetir ese `requestId` devuelve el mismo 409 con el mismo
    `retryAfterSeconds` original (F7.1, §26.13); una fichada nueva usa un
    `requestId` nuevo.
- **No es un rate limit:** los cupos por IP y por dispositivo no cambian y
  ahora son compartidos entre namespaces (§26.6).

### 26.5 Auditoría con el dispositivo como actor técnico

- El `ClockDevice` no se convierte en `User`: `AuditLog.userId` queda `NULL`.
- La descripción visible lleva el nombre del dispositivo:
  `Ingreso con foto registrado desde el dispositivo de fichada "<nombre>" para legajo N.`
  (o `Salida con foto registrada …`; si no tiene nombre, `sin nombre`).
- La metadata lleva `after = { workShiftId, employeeId, source, actorClockDeviceId }`.
  La UI de auditoría oculta las claves `*Id`.
- Nunca se escriben hash, secreto ni pairing.
- Sin spam:
  - búsqueda, estado y polling de intentos no auditan;
  - los rechazos (cooldown, jornada, facial) quedan en `ClockPunchAttempt`
    (`FAILED`), no en `AuditLog`;
  - una fichada confirmada escribe una sola fila.
- La falla de storage, que ya se auditaba, ahora también nombra al
  dispositivo.

### 26.6 Rate limit, CORS y deprecación

- Las guardas son una sola instancia montada en los dos namespaces: un bucket
  por IP y uno por dispositivo, nunca uno por namespace. Usar ambos no
  duplica el cupo, y hay un test que lo cubre.
- CORS: sin cambios de código. Los tests fijan el preflight de `/api/clock/*`
  (`authorization`, `content-type`, `x-clock-app-version`).
- Las respuestas del legacy llevan `Deprecation: @1791849600` (RFC 9745,
  2026-10-13).
  - No está expuesto por CORS, así que la PWA no lo ve.
  - No cambia el comportamiento.
- Secuencia:
  - **F7:** conviven los dos namespaces.
  - **F8:** la PWA usa sólo `/api/clock/*` (reenvío con el mismo `requestId`,
    UX del cooldown con `retryAfterSeconds`).
  - **F11:** se retira `/time-entries/clock/*` tras 7 días sin tráfico.

### 26.7 Archivos

- **Backend:**
  - `modules/clock/{clock.routes.ts, clock.controller.ts}` (nuevos);
  - `modules/time-entries/clockPunchCooldown.ts` (nuevo);
  - `timeEntries.{routes,controller,service,repository}.ts`;
  - `routes.ts`, `config/env.ts`, `shared/errors/{AppError,errorHandler}.ts`;
  - `.env.example`;
  - `scripts/clock-staging-matrix.ts` (namespace nuevo; requiere
    `CLOCK_PUNCH_COOLDOWN_SECONDS=0`; su TS2353 preexistente, §24.9, sigue
    como deuda de tooling).
- **Docs:** este plan, `BACKEND_API_CONTRACTS`, `SECURITY_STANDARDS`,
  `PROJECT_CONTEXT`, `ARCHITECTURE_STANDARDS`, `DATABASE_STANDARDS`,
  `LOCAL_DEVELOPMENT` y `DEVOPS_DEPLOYMENT_STANDARDS`.

### 26.8 Tests

- **Unitarios y HTTP (backend 2799 verdes):**
  - servicio: source por canal, cooldown dentro y fuera de la ventana,
    desactivado, orden respecto de la idempotencia y de las reglas de
    jornada, carreras mapeadas con compensación, intento `FAILED`,
    auditoría;
  - repositorio: lock por empleado, orden lock → consulta → escritura, orden
    respecto de los locks de cierre, sin guard para RRHH;
  - helpers puros;
  - controller;
  - HTTP sobre `createApp` en los dos namespaces: matriz de autenticación,
    source, `Deprecation`, cupo compartido, enrolamiento, 404;
  - aislamiento JWT ↔ dispositivo;
  - CORS.
- **Integración contra PostgreSQL real**
  (`modules/clock/clock.integration.test.ts`): opt-in con
  `CLOCK_IT_DATABASE_URL` (sólo `localhost`/`clock_it*`; descarta el cliente
  Prisma global y verifica `current_database()` antes de escribir). Cubre 9
  casos:
  - dos dispositivos con el mismo empleado en simultáneo producen una sola
    fichada;
  - reintento idempotente;
  - cooldown;
  - intentos aislados;
  - auditoría;
  - búsqueda y estado sin auditoría;
  - salida real fuera de la ventana;
  - empleados distintos en paralelo;
  - legacy `PUBLIC_CLOCK_PHOTO` con cooldown compartido;
  - lock tomado por otra transacción: falla en menos de 1,5 s y otro empleado
    pasa;
  - dos transacciones sin chequeo previo: escribe exactamente una.

  Se corrió 8 veces, todas verdes.
- **Fichador:** 103 verdes. **Admin:** 1229 verdes. Ninguno de los dos tuvo
  cambios.

### 26.9 Validación en staging (2026-10-13)

**Resultado: 24/24 verificaciones.** Entorno: Neon `ep-gentle-resonance`, con
`APP_ENV=staging`; nunca producción.

**Cómo se probó:**

- Backend propio en `:4003` con `AUTOMATIC_JOBS_ENABLED=false`.
- Script con el contrato HTTP de la PWA.
- Foto JPEG sintética con el formato de la PWA (`canvas.toDataURL`).
- Storage real (Google Drive).
- Aprobación RRHH con un token de 20 min de "Administrador RRHH", igual que en
  §24.9.
- La alerta `TURNO_NO_IDENTIFICADO` se aceptó explícitamente antes de correr.

**Dispositivos:** `TEST F7 A` y `TEST F7 B`, enrolados por pairing y aprobados
por RRHH. Los dos terminaron `REVOKED`.

**Empleado:** "32 Prueba" (legajo 32), sin turno, sin jornada abierta y sin
régimen.

**Verificado:**

- **Credenciales:**
  - `PENDING` → 403;
  - secreto ajeno, sin credencial o JWT de RRHH en `/api/clock` → 401;
  - revocado → 403 `REVOKED` en los dos namespaces.
- **Lecturas:**
  - `GET /api/clock/employees` devuelve `dniSuffix` sin DNI;
  - `POST /api/clock/status` no devuelve conceptos.
- **Carrera real:** A y B, mismo empleado, requestIds distintos y
  simultáneos.
  - B ganó con 201. A recibió 409 `CLOCK_PUNCH_COOLDOWN` con
    `retryAfterSeconds` 60.
  - A había pasado el chequeo previo y subido la foto: lo cortó el guard de
    la transacción y la foto quedó compensada (`StorageFile` `DELETED`).
- **Idempotencia:** el reintento del `requestId` ganador devolvió 201 con la
  misma jornada.
- **Cooldown:**
  - salida con `requestId` nuevo a los 18 s → 409, `retryAfterSeconds` 42;
  - la misma salida por el legacy → 409 y `Deprecation: @1791849600`;
  - el legacy `employees` sigue en 200.
- **Intentos:**
  - el dueño ve `COMPLETED`;
  - el otro dispositivo recibe 404;
  - el rechazado figura `FAILED`/`CLOCK_PUNCH_COOLDOWN`;
  - el reuso del `requestId` desde otro dispositivo → 409
    `CLOCK_IDEMPOTENCY_KEY_REUSED` sin datos.
- **Fuera de la ventana** (después de 61 s): un IN nuevo → 409
  `CLOCK_ALREADY_OPEN`. Las reglas de jornada vuelven a mandar.
- **Base:**
  - una sola `AttendancePunch` nueva: `INGRESO`, **`KIOSK`**, `deviceId` = B,
    IP y user-agent de la request (el body traía `source: "ADMIN"`,
    `deviceId` de B y un user-agent falso);
  - `WorkShift` `KIOSK`;
  - 5 intentos, cada uno con su `deviceId` y su código;
  - `AuditLog`: `"Ingreso con foto registrado desde el dispositivo de fichada \"TEST F7 B\" para legajo 32."`,
    con `userId` nulo y `actorClockDeviceId` = B.
- **Plan de la consulta del cooldown:** Index Scan Backward sobre
  `AttendancePunch_employeeId_timestamp_idx`. No hace falta un índice nuevo.

**Limpieza:**

- La jornada se cerró por "Marcar falta de salida" de RRHH con el motivo
  `TEST F7: …` y quedó `FALTA_SALIDA`. No genera `TimeEntry`.
- Los dos dispositivos quedaron revocados, sin borrado físico.
- No se usó SQL.
- Se conservan como evidencia de prueba la fichada, la jornada, los 5
  intentos, la auditoría y las 2 fotos activas.
- También se conserva **la alerta `TURNO_NO_IDENTIFICADO` (PENDIENTE) y su
  notificación**. RRHH puede resolverla desde Alertas de turno.

| Tabla | Antes | Después |
|---|---|---|
| `AttendancePunch` | 80 | 81 |
| `ClockPunchAttempt` | 25 | 30 |
| `WorkShift` | 47 | 48 |
| `TimeEntry` / `TimeSegment` | 85 / 56 | 85 / 56 |
| `ShiftAlert` | 91 | 92 (la aceptada) |
| `SystemNotification` | 1196 | 1197 (la de esa alerta) |
| `AuditLog` | 2199 | 2211 |
| `ClockDevice` | 5 | 7 |
| `StorageFile` | 165 | 168 (foto + miniatura del ganador; foto del perdedor compensada) |
| `source` | ADMIN 4, PORTAL_DNI 7, PUBLIC_CLOCK_PHOTO 69 | igual + **KIOSK 1** |
| `deviceId` no nulo (fichadas / intentos) | 1 / 1 | 2 / 6 |

Las 12 filas de `AuditLog` son todas de la prueba:

- 2 `ACTIVATE`;
- 1 `CREATE WorkShift`;
- 1 `UPDATE WorkShift` (falta de salida);
- 2 `DEACTIVATE`;
- 6 `REJECT Route`, de los 403 esperados (`PENDING` ×2 y `REVOKED` ×4).

Ningún dato histórico cambió.

### 26.10 Performance

Medido desde esta máquina contra Neon us-east-1, con `SELECT 1` en una
mediana de 323 ms ese momento.

| Medición | Mediana | Qué es |
|---|---|---|
| Consulta del cooldown | 246 ms | ≈ 1 ida y vuelta (RTT); Index Scan Backward |
| Lock de prueba aislado | 710 ms | BEGIN + lock + COMMIT de una transacción interactiva |

- Dentro de la transacción real, el guard suma 2 sentencias: el lock y la
  lectura.
- Costo agregado por fichada: 1 consulta previa más 2 sentencias en la
  transacción, sin N+1. Con el backend junto a la base (RTT de 1–5 ms), se
  estima en menos de 15 ms.
- La autenticación sigue costando un lookup por PK, como en F6. Búsqueda y
  estado tardaron 663 y 608 ms.
- La fichada de la carrera tardó 17,3 s, dominada por el upload real de la
  foto a Drive (10,1 s). Un rechazo por cooldown, sin foto, tardó 1,7 s.

### 26.11 Decisiones y desvíos respecto del plan original

- **"Kiosco · <dispositivo>" en Asistencia → F9** (decisión del 2026-10-13).
  Requiere tocar el DTO de asistencia y el admin. Con `KIOSK`, Asistencia ya
  muestra "Kiosco" sin cambios.
- **Código:** `CLOCK_PUNCH_COOLDOWN`, el de §14.3/§25.5. No se usó
  `…_ACTIVE`.
- **Mensaje:** §14.3 proponía "Ya registraste tu ingreso a las 08:01". F7 no
  incluye horas ni segundos porque el intento lo guarda y lo repite. La UI de
  F8 compone el texto con `retryAfterSeconds`.
- **Lock no bloqueante** (`pg_try_…`) en lugar de esperar al otro: una
  fichada simultánea del mismo empleado pierde al instante en vez de ocupar
  una conexión del pool.
- **Cooldown también en el legacy:** no cambia nada para la PWA, que muestra
  el `message` de cualquier 409.
- **Pendiente:**
  - F8 (cliente);
  - F9 (heartbeat y gestión operativa, incluido el nombre del dispositivo en
    Asistencia);
  - F11 (retiro del legacy, auditoría de fichada no diferida, R9).

### 26.12 F7.1 — Semántica final de `source` a través del cutover

Hardening de transición antes de F8 (2026-10-13). No hubo migración ni se
cambió ningún dato histórico.

**El problema.** Antes de F8 la PWA ficha por el alias legacy. Una jornada
abierta por el legacy (`PUBLIC_CLOCK_PHOTO`) y cerrada después del cutover por
`/api/clock` (`KIOSK`) quedaba inconsistente: `WorkShift` `PUBLIC_CLOCK_PHOTO`
pero `TimeEntry` `KIOSK`.

**La causa.** `closeOpenWorkShift` escribía el `TimeEntry` (alta y
actualización) con `input.source`, el canal de la request de salida. Era el
único camino que lo hacía: `expireOpenWorkShifts`, el rollover y la reparación
de horas normales ya usaban el source de la jornada.

**Semántica final:**

| Campo | Significa | Se escribe con |
|---|---|---|
| `AttendancePunch.source` | Canal de **esa** fichada | El canal de la request (la ruta), en ingreso, salida y rollover |
| `WorkShift.source` | Canal que **originó** la jornada | El canal del ingreso que la abrió; nunca se reescribe |
| `TimeEntry.source` | Origen de la jornada que produjo esas horas | `WorkShift.source`, leído dentro de la transacción de cierre |

**El cambio.** En `closeOpenWorkShift`, el `TimeEntry` toma el
`WorkShift.source` persistido, que devuelve el mismo `update` que vincula la
salida, sin consulta extra. La salida (`AttendancePunch`) sigue usando el
canal de la request. No hay ramas por valor (`if KIOSK`).

**Casos cubiertos por tests (unitarios y PostgreSQL real):**

| Caso | Ingreso | Salida | `WorkShift` | `TimeEntry` |
|---|---|---|---|---|
| Legacy IN → KIOSK OUT (cutover) | `PUBLIC_CLOCK_PHOTO` | `KIOSK` | `PUBLIC_CLOCK_PHOTO` | `PUBLIC_CLOCK_PHOTO` |
| KIOSK IN → KIOSK OUT | `KIOSK` | `KIOSK` | `KIOSK` | `KIOSK` |
| Legacy IN → legacy OUT | `PUBLIC_CLOCK_PHOTO` | `PUBLIC_CLOCK_PHOTO` | `PUBLIC_CLOCK_PHOTO` | `PUBLIC_CLOCK_PHOTO` |

**Rollover** (jornada legacy vencida + IN por `/api/clock`):

- la jornada vieja queda `FALTA_SALIDA` y conserva `PUBLIC_CLOCK_PHOTO`;
- su `TimeEntry` de 0 h también es `PUBLIC_CLOCK_PHOTO`;
- la fichada y la jornada nuevas son `KIOSK`.

Ya era así; ahora está fijado por tests.

**Efecto colateral, intencional.** El cierre manual de RRHH sobre una jornada
de kiosco pasa por el mismo `closeOpenWorkShift`. Antes dejaba el `TimeEntry`
como `ADMIN`; ahora toma el source de la jornada. La intervención sigue
identificada por:

- la salida `ADMIN`;
- la observación `Cierre manual: …`;
- su `AuditLog`.

Ningún consumidor (backend, admin ni exportaciones) lee `TimeEntry.source`
para filtrar o mostrar. La reparación de horas normales ya lo reconstruía con
el source de la jornada.

### 26.13 F7.1 — Metadata pública de error en intentos idempotentes

**El problema.** El primer cooldown respondía `retryAfterSeconds`, pero
`ClockPunchAttempt` sólo guardaba `errorCode`, `errorMessage` y `httpStatus`.
Un cliente que perdía la respuesta y reintentaba el mismo `requestId`
recuperaba el error sin `retryAfterSeconds`, y `GET attempts` tampoco lo
traía.

**Persistencia, sin migración.** `ClockPunchAttempt.response` (JSON, nullable)
sólo se usaba para el resultado de un `COMPLETED`; en un `FAILED` quedaba
`NULL`.

- Desde F7.1, un `FAILED` cuyo `AppError` traía `retryAfterSeconds` guarda en
  `response` `{ "error": { "retryAfterSeconds": N } }`
  (`time-entries/clockAttemptErrorMeta.ts`, que escribe y relee esa forma).
- Es una allowlist explícita: código, mensaje y status siguen en sus columnas,
  y nunca se persiste `AppError.details`, stack ni datos internos.
- Los errores que no traen `retryAfterSeconds` no escriben `response` y
  mantienen el contrato anterior.
- Una forma inválida al releer se ignora.

**Contrato:**

| | Primer request | Reintento del mismo `requestId` | `GET /api/clock/attempts/:requestId` |
|---|---|---|---|
| Cooldown | `409` + `error.retryAfterSeconds: N` | `409` + **el mismo** `N` | `status: FAILED`, `response: null`, `error: { code, message, httpStatus, retryAfterSeconds: N }` |
| Otro error | sin `retryAfterSeconds` | igual | `error` sin `retryAfterSeconds` |

**Reglas:**

- El `N` guardado es el de la respuesta original. No se recalcula con el reloj
  ni se decrementa en la base. F8 decide cómo mostrar la cuenta regresiva.
- `GET attempts` de un `FAILED` nunca devuelve la metadata como `response`.
- El aislamiento de F6 no cambia: otro dispositivo recibe 404 o
  `CLOCK_IDEMPOTENCY_KEY_REUSED`, sin `retryAfterSeconds`.

**`AppError`:** `publicRetryAfterSeconds` es el único criterio de un valor
válido (entero finito ≥ 0). Se aplica al construir el error y al releerlo de
la base, así que un valor inválido nunca se publica.

**Validación de F7.1.** Fue local, con PostgreSQL real; no hizo falta otra
fichada en staging.

- Backend: 2826 tests verdes (27 opt-in salteados), typecheck, build y
  `prisma validate`.
- Integración (`clock.integration.test.ts`): 14/14 en 4 corridas. Los casos
  nuevos son los tres de source por HTTP real (con la jornada envejecida 90
  minutos en la base de test, para que la salida genere horas reales), el
  rollover (jornada legacy envejecida 21 h) y la recuperación de
  `retryAfterSeconds` (reintento después de 1,5 s, `GET attempts`, fila
  guardada y aislamiento).
- Mutaciones: volver a `input.source` en el `TimeEntry`, o reintentar sin la
  metadata guardada, hace fallar los casos de integración y los unitarios
  correspondientes.
- Fichador y admin no cambiaron (ni contratos que consuman).

---

## 27. F8 — Cutover del cliente a `/api/clock/*`

Implementada el 2026-10-14 sobre `main` (a partir de `f5d733e`). Sólo cambió
`fichador/`: ni backend, ni schema, ni admin. Las rutas legacy
`/api/time-entries/clock/*` siguen vivas, con su header `Deprecation`, hasta
F11. Producción no se tocó.

### 27.1 Namespace

- Las cuatro rutas operativas salen de una única fuente,
  `clockEndpoints` en `fichador/src/services/api/timeClockApiService.ts`:
  `/clock/employees`, `/clock/status`, `/clock/photo-punch` y
  `/clock/attempts/:requestId`. Todas llevan `Authorization: ClockDevice …`
  (F6); ninguna lleva JWT.
- El cliente no manda `source`, `deviceId` ni una hora propia: el backend los
  decide (§26.3, §24.2). Las fichadas de la PWA quedan `KIOSK`.
- `npm run build` falla si el bundle contiene `time-entries` o
  `/time-entries/clock`, o si le falta alguna de las cuatro rutas
  (`scripts/check-bundle-isolation.mjs`). La regla se probó por mutación:
  una marca legacy inyectada en `dist` hace fallar el chequeo.

### 27.2 Una intención, un `requestId`

- El `requestId` (`crypto.randomUUID()`) nace al tocar **Marcar
  ingreso/salida** y se conserva durante toda la captura y la recuperación.
- Se descarta al terminar la intención: éxito, error definitivo o resultado
  no confirmado. La siguiente intención siempre tiene uno nuevo.
- Doble tap: dos guardas síncronas (`intentLock` al abrir la cámara,
  `submitLock` al confirmar) llegan antes del re-render. Resultado: una sola
  intención y un solo POST.

### 27.3 Envío y recuperación

`fichador/src/features/punch/punchSubmission.ts`, fuera de React (la página
sólo muestra etapas y resultados):

| Respuesta del POST | Lectura | Qué hace el cliente |
|---|---|---|
| `201` | Cierta | Éxito |
| Error HTTP con código del backend (negocio, dispositivo, cooldown, `5xx` `CLOCK_*`) | Cierta | Lo muestra, sin reintentar |
| Sin respuesta (red, timeout de 20 s del cliente), `5xx` sin código `CLOCK_*` (proxy/gateway) o `CLOCK_ATTEMPT_PROCESSING` | Incierta: la fichada pudo registrarse | Consulta `GET /clock/attempts/:requestId` con el **mismo** `requestId` |

Recuperación:

- Esperas antes de cada consulta: 0,5 / 1 / 1,5 / 2 / 3 / 3 / 3 / 4 / 4 / 4 /
  4 / 4,5 / 5 / 5 s. Son ≤ 14 consultas y ~44,5 s en total, holgado para un
  upload de foto de ~10 s (§26.10).
- Peor caso de una intención: 18 requests (1 POST, 14 consultas y 3
  reenvíos), dentro del cupo por dispositivo de 30 cada 5 min (§24.3).
- `COMPLETED` → éxito con el `response` guardado.
- `FAILED` → el error guardado, incluido `retryAfterSeconds` (§26.13).
- `PROCESSING` → sigue consultando; la UI pasa a "confirmando".
- **`404` = el backend todavía no tiene el intento.** Tras 2 `404` seguidos
  se reenvía **el mismo POST** (mismo `requestId` y mismo payload; es seguro
  por la idempotencia), hasta 3 veces (§14.3).
- Red, `5xx` o `429` en la consulta: sigue dentro del presupuesto.
- `401`/`403` del dispositivo: corta. La sesión ya se cerró y el Gate bloquea
  (F6).
- Presupuesto agotado sin respuesta cierta → **no confirmado**: mensaje
  "No pudimos confirmar el estado de esta fichada. Esperá unos segundos y
  volvé a intentar.", el estado del legajo se vuelve a consultar y el kiosco
  queda libre. Un nuevo intento usa otro `requestId`; si la anterior sí se
  registró, el cooldown o el estado de la jornada lo dicen.
- Un `requestId` que el backend no reconoce como propio
  (`CLOCK_IDEMPOTENCY_KEY_REUSED`) no se "arregla" con otro id: mensaje
  "No pudimos recuperar esta fichada. Volvé a iniciar el proceso." En
  desarrollo deja un `console.warn` con el código y nada más; el build de
  producción no lo incluye.

### 27.4 Qué ve la persona

Etapas dentro del modal de cámara. Durante el envío, el estado del detector
de rostros se oculta y las acciones quedan deshabilitadas. Nunca dice
"fallida" mientras el resultado es incierto.

| Etapa | Cuándo | Texto |
|---|---|---|
| Enviando | POST en curso | "Registrando fichada…" / "Guardando evidencia fotográfica. No cierres esta pantalla." |
| Lento | POST en curso después de 4 s | "Esto puede demorar unos segundos porque estamos guardando la evidencia…" |
| Verificando | Respuesta perdida; se consulta el intento | "Estamos verificando si la fichada se registró…" / "No vuelvas a fichar…" |
| Confirmando | El intento está `PROCESSING` | "Estamos confirmando tu fichada…" |

**Éxito.** "Entrada registrada" o "Salida registrada", nombre y apellido, y
la hora **del servidor** en `HH:mm`, hora Argentina (`formatTime`): el
`startAt` del ingreso o el `endAt` de la salida. Nunca usa el reloj del
equipo. Si el ingreso cerró por rollover una jornada vieja, lo aclara. A los
3,5 s el kiosco vuelve solo al inicio (búsqueda vacía, sin empleado), sin
recargar la app ni tocar la credencial.

**Cooldown** (`409 CLOCK_PUNCH_COOLDOWN`, directo o recuperado de un intento
`FAILED`):

- Aviso ámbar: "Ya registraste una fichada hace unos segundos." / "Podés
  volver a intentar en N s.".
- La cuenta regresiva es local, con el `retryAfterSeconds` original; no
  consulta al backend.
- Se calcula en cada render contra un deadline fijo, así que nunca muestra un
  segundo de más ni habilita tarde.
- Al llegar a 0 habilita los botones; no ficha sola.
- Sin `retryAfterSeconds` aplica una espera local corta, con la misma cuenta
  regresiva (F8.1, §27.11).

**Errores definitivos:**

- Se muestra el `message` del backend.
- Si el código indica que la jornada cambió (`CLOCK_ALREADY_OPEN`,
  `CLOCK_NO_OPEN_SHIFT`, `CLOCK_ALREADY_CLOSED`, `CLOCK_SHIFT_CHANGED`), el
  estado del legajo se refresca en silencio antes del próximo intento.

**Dispositivo revocado o credencial inválida** en cualquier momento, también
durante la recuperación: no hay mensaje en el fichador. El Gate de F6 lo
bloquea ("Dispositivo deshabilitado") y no hay reintentos.

### 27.5 Sin conexión

No hay fichadas offline. Con `navigator.onLine === false`:

- al tocar Marcar ingreso/salida no se abre la cámara;
- al confirmar, no sale el POST y el intento se descarta.

En los dos casos se muestra "Sin conexión. No se puede registrar la
fichada." Si la red se corta con el POST ya enviado, es un resultado incierto
y sigue §27.3.

### 27.6 Actualizaciones de la PWA y recarga

- `kioskActivity` marca el kiosco ocupado con búsqueda escrita, empleado
  elegido, cámara abierta, envío o verificación en curso, y mientras se ve un
  resultado. Una actualización del service worker nunca se aplica en medio
  de una fichada (F3).
- **Limitación aceptada:** el `requestId` vive sólo en memoria. Si la página
  se recarga durante el envío (cierre de Safari, recarga manual), ese
  `requestId` se pierde y no se recupera.
  - Al volver, el estado del legajo muestra si la fichada quedó.
  - Una fichada nueva dentro de la ventana recibe cooldown.
  - Persistir intentos en vuelo (IndexedDB) queda fuera de F8; se reevalúa si
    el piloto (F12) lo muestra como problema real.

### 27.7 Archivos

| Archivo | Cambio |
|---|---|
| `src/services/api/timeClockApiService.ts` | `clockEndpoints`, timeout del POST (20 s), tipos del intento |
| `src/services/api/apiClient.ts` | `ApiError.retryAfterSeconds`, `apiErrorFromStored`, mensajes de `REUSED`/`PROCESSING` |
| `src/features/punch/punchSubmission.ts` (nuevo) | Envío y recuperación (§27.3) |
| `src/pages/TimeClockPage.tsx` | Intención con `requestId`, etapas, éxito con auto-reset, cooldown, offline, refresh de estado |
| `src/components/time-clock/FaceCaptureModal.tsx` | Etapas del envío. Corrección: la detección se detiene al capturar |
| `src/utils/date.ts` | `formatTime` (HH:mm, Argentina) |
| `src/styles.css` | Éxito, cooldown y correcciones visuales (§27.8) |
| `scripts/check-bundle-isolation.mjs`, `scripts/pwa-config.test.mjs` | Namespace nuevo obligatorio, legacy y detector falso prohibidos |
| `vite.config.ts`, `playwright.config.ts`, `e2e/support/fakeTasksVision.ts` (nuevo) | Detector de rostros falso **sólo** para E2E (`FICHADOR_E2E_FAKE_FACE=1`, servidor 5186) |
| `e2e/punchFlow.spec.ts` (nuevo), `e2e/kioskJourney.spec.ts`, `e2e/offlineShell.pwa.ts` | Flujos de §27.9 |

### 27.8 Revisión visual

Se capturaron 15 estados en iPad vertical (820×1180), iPad horizontal
(1180×820) y escritorio (1440×900), con el API mockeado, cámara falsa de
Chromium y el detector falso: listo, búsqueda, seleccionado, ingreso abierto,
cámara, enviando, lento, verificando, confirmando, éxito de ingreso, éxito de
salida, cooldown, sin red, error definitivo y revocado.

Cada captura se controló también por script: sin UUID ni códigos técnicos
visibles, sin overflow horizontal, modal dentro del viewport, y durante el
envío sin estado del detector, sin "fallida", sin acciones habilitadas y sin
scroll en el modal.

Defectos encontrados y corregidos. Todos venían del CSS de F1 y F8 los dejó a
la vista:

1. En pantallas de 981 px o más, el fondo del modal quedaba desplazado 256 px:
   era el CSS copiado del admin, que tiene sidebar.
2. En horizontal, el video ocupaba todo el alto y dejaba fuera del viewport
   el estado del envío y las acciones. Ahora el video conserva 4:3 y achica
   su ancho según el alto disponible.
3. Durante el envío aparecía un falso "La imagen está muy oscura": el loop de
   detección seguía corriendo con la cámara ya apagada. Ahora se detiene al
   capturar y el estado del detector se oculta mientras se envía.
4. Los botones de ícono deshabilitados se veían activos: la X del modal
   mientras se confirma y "Actualizar estado" sin empleado. Ahora tienen el
   mismo tratamiento que `.button:disabled`.

Observaciones no corregidas (comportamiento previo, fuera de alcance):

- Con un ingreso abierto, "Marcar salida" (botón secundario) pesa menos que
  "Marcar ingreso" deshabilitado (primario atenuado). Es jerarquía heredada;
  se revisa con la operación de kiosco (F10).
- Al capturar, la cámara se libera y el video queda negro durante el envío;
  la etapa lo explica. Mostrar la foto congelada sería un cambio de cámara
  (F10).
- "Actualizar estado" usa el ícono de lupa.

### 27.9 Tests

Unitarios (Vitest): 155 en 12 archivos, más 30 de scripts. Los nuevos o
ampliados en F8:

- `punchSubmission.test.ts` (26):
  - certeza vs. incertidumbre;
  - `COMPLETED`, `FAILED` con `retryAfterSeconds` y `PROCESSING`;
  - `404` → reenvío del mismo input, con el tope de reenvíos;
  - presupuesto agotado → no confirmado;
  - auth en la consulta;
  - cancelación.
- `TimeClockPage.test.tsx`, bloque F8 (15):
  - éxito con hora del servidor y auto-reset; `endAt` en la salida;
  - `requestId` nuevo por intención;
  - respuesta perdida → mismo id; `PROCESSING` → `COMPLETED`;
  - cuenta regresiva sin llamadas al backend; cooldown recuperado por
    consulta;
  - sin red antes de abrir y al confirmar;
  - no confirmado → refresh e id nuevo;
  - `REUSED`; refresh por jornada cambiada;
  - revocado; doble tap;
  - claves exactas del payload.
- `FaceCaptureModal.test.tsx` (4 etapas).
- `apiClient.test.ts`: contrato `/api/clock` y ausencia de `time-entries` y
  del token retirado.

E2E (Playwright), 15 en total:

- `kioskJourney` (7) sobre el detector real.
- `punchFlow` (8) sobre el detector falso:
  - éxito por `/api/clock` con vuelta al inicio;
  - cuenta regresiva del cooldown;
  - respuesta perdida;
  - POST que nunca llegó (`404` ×2 → reenvío idéntico);
  - revocación durante la fichada;
  - backend lento;
  - doble tap;
  - sin red.

PWA E2E (2): instalable; y sin red, donde la fichada se bloquea con estado
claro y el detector se sirve del precache.

**Contra el backend real (local).** Backend de `main` sobre PostgreSQL local
`clock_it`, con `AUTOMATIC_JOBS_ENABLED=false` y
`CLOCK_PUNCH_COOLDOWN_SECONDS=5`, y el fichador con el detector falso. Pasaron:

- ingreso con hora del servidor;
- cooldown real con cuenta regresiva;
- respuesta perdida real (la request llega al backend y la respuesta se
  aborta), recuperada con una sola consulta;
- POST que nunca llegó: `404` ×2 y reenvío del mismo id → `201`.

En la base quedaron 4 intentos (`COMPLETED`, `FAILED` por cooldown,
`COMPLETED`, `COMPLETED`) y 3 fichadas, todas `KIOSK` y con el `deviceId` del
equipo de prueba. Ninguna duplicada; 0 requests al namespace legacy.

**Staging: sin fichada nueva, a propósito.** No aportaría evidencia que no
exista ya:

- El backend no cambió en F8, y §26.9 ya validó en staging `/api/clock`,
  `KIOSK` y el cooldown con una fichada real.
- El cliente se validó contra ese mismo código del backend sobre PostgreSQL
  real.
- Una fichada en staging exige cámara y rostro reales, y genera otra alerta.

La primera fichada real de la PWA por `/api/clock` queda para la validación
en equipo de F10/F12.

**Búsquedas de cierre.**

- `rg "time-entries/clock" fichador/src fichador/e2e` → sólo un comentario
  en `timeClockApiService.ts`.
- `rg "time-entries"` además encuentra tests que verifican la **ausencia**
  (`apiClient.test.ts`, `kioskJourney.spec.ts`, `punchFlow.spec.ts`) y la
  marca prohibida del chequeo de aislamiento.
- El token retirado sólo aparece en guardas: tests de ausencia, el rechazo de
  `hosting-headers.mjs` y las marcas prohibidas del aislamiento.
- `dist/`:
  - 0 `time-entries`;
  - 0 marcas del detector falso y del token retirado;
  - las cuatro rutas `/clock/*` presentes.

### 27.10 Pendiente (no es F8)

- F9: heartbeat, gestión operativa de dispositivos y "Kiosco · <dispositivo>"
  en Asistencia.
- F10: Wake Lock, cámara y Acceso guiado.
- F11: retiro de `/time-entries/clock/*` tras 7 días sin tráfico y el resto
  del hardening de §25.1.

### 27.11 F8.1 — Cooldown sin `retryAfterSeconds`

Hardening del cliente (2026-10-14). Backend y semántica normal sin cambios.

- **El problema.** Con F8, un `409 CLOCK_PUNCH_COOLDOWN` sin
  `retryAfterSeconds` no tenía deadline. La cuenta regresiva daba 0, los
  botones quedaban habilitados en el acto y el aviso no se iba.
- **Por qué es sólo defensa.** El backend actual (F7.1) siempre manda
  `retryAfterSeconds`, también al reintentar y en `GET attempts`. Puede faltar
  en un intento guardado antes de F7.1, en un backend desactualizado o en una
  respuesta incompleta.
- **La regla.** `FALLBACK_COOLDOWN_SECONDS = 5` (`TimeClockPage.tsx`) se usa
  sólo cuando falta el valor (`??`). Un `0` válido del backend se respeta y no
  bloquea.
- **Qué hace.** Muestra la misma UX y la misma cuenta regresiva ("Podés
  volver a intentar en 5 s."), con los dos botones deshabilitados. Es 100 %
  local: sin requests y sin reusar el `requestId`. Al llegar a 0 habilita
  según el estado del legajo, sin fichar sola.
- **Por qué 5 s.** Alcanza para que un reintento inmediato o un doble toque
  no vuelvan a ofrecer la fichada. No pretende ser la ventana real del
  backend: el cliente no la conoce y no debe inventarla. Si se reintenta antes
  de tiempo, el backend responde otra vez cooldown con su tiempo exacto, y el
  rechazo es barato porque se evalúa antes de guardar la foto (§26.4).
- **Tests.** 3 unitarios y 1 E2E. Una mutación que cambia `??` por `||` o
  quita el fallback hace fallar los unitarios. El E2E falla contra el código
  previo a F8.1.

---

## 28. F9 — Heartbeat y gestión operativa de dispositivos

> **Reemplazado en parte (2026-12):** la PWA ya no envía heartbeat, el backend
> ya no deriva `connectivity` y el panel no consulta cada 30 s. El endpoint
> `POST /api/clock/heartbeat` se conserva por compatibilidad. Lo vigente está en
> `docs/decisions/DEVICE_IDLE_PRESENCE.md`; esta sección queda como registro
> histórico de F9 (la edición RRHH, la limpieza de `PENDING` y Asistencia de
> §28.5–§28.7 siguen vigentes).

Implementada el 2026-10-14 sobre `main` (a partir de `49895de`) y validada en
staging (§28.11). Sin migración ni cambios de schema: `ClockDevice` ya tenía
`name`, `establishmentId`, `lastSeenAt`, `lastIp`, `lastUserAgent` y
`lastAppVersion`. Las rutas legacy siguen vivas y producción no se tocó.

### 28.1 Decisiones que reemplazan §13 y §14.4

| Tema | Propuesta original (§13, §14.4) | F9 |
|---|---|---|
| Frecuencia | Cada 2 min | Cada 60 s, más uno al abrir y uno al volver a primer plano |
| "En línea" | `lastSeenAt` ≤ 5 min | ≤ 150 s (tolera un heartbeat perdido) |
| Estados | En línea / visto recientemente / sin conexión | En línea / sin conexión / sin conexión registrada |
| Versión de app | En el body | Header `X-Clock-App-Version` (ya existía) |
| `serverTime` | Reloj corregido en el kiosco | Llega, pero no ajusta ningún reloj (§28.4) |
| PWA "sin conexión" por heartbeat | Banner y botones deshabilitados | No: la PWA no muestra nada; sin red ya lo resuelve el flujo de F8 |
| Revocado | Respuesta `REVOKED` | `403 CLOCK_DEVICE_REVOKED`, mismo mecanismo de F6 |

### 28.2 Heartbeat (backend)

- `POST /api/clock/heartbeat`, sin body. No existe en el alias legacy.
- Guardas, en orden:
  1. límite por IP **propio**, antes de autenticar (`CLOCK_IP_RATE_LIMIT_MAX`
     en `CLOCK_RATE_LIMIT_WINDOW_MS`);
  2. `requireClockDevice()`: sólo `ACTIVE`; `PENDING`/`REVOKED` → 403 y
     credencial inválida → 401;
  3. límite por dispositivo ya autenticado: 10 cada 5 min.

  Ninguno comparte bucket con las rutas de fichada: el heartbeat nunca gasta
  el cupo operativo.
- Escribe `lastSeenAt`, `lastIp` (`req.ip`, respeta `TRUST_PROXY_HOPS`),
  `lastUserAgent` (header) y `lastAppVersion` (header validado; uno inválido
  no pisa el anterior). Es un único `UPDATE … WHERE id AND status = 'ACTIVE'`:
  un equipo revocado entre la autenticación y la escritura recibe
  `403 CLOCK_DEVICE_REVOKED` y no queda marcado como visto.
- El body no se lee: un `ip`, `userAgent`, `deviceId` o `appVersion` ahí se
  ignora.
- Respuesta: `{ device: { id, name, status, establishment }, serverTime }`.
  Nunca hashes, IP, user-agent ni quién lo aprobó.
- No genera `AuditLog`: es presencia técnica, no un evento de negocio.
- Escritura: un `UPDATE` por minuto por equipo, sin throttle adicional.

### 28.3 Conectividad derivada

- Una sola fuente: `clockDeviceConnectivity` (backend,
  `clock-devices/clockDeviceConnectivity.ts`), con
  `CLOCK_DEVICE_ONLINE_WINDOW_MS = 150 s`. El admin sólo traduce el valor.
- Sólo un `ACTIVE` tiene conectividad: `ONLINE`, `OFFLINE` o `NEVER_SEEN`
  (sin `lastSeenAt`). `PENDING` y `REVOKED` → `null`. Un revocado nunca se
  muestra "en línea", aunque haya consultado `/device/status` hace segundos.
- `lastSeenAt` es el **último contacto válido**: heartbeat, rutas operativas
  (presencia con throttle de 60 s, F6) o `/device/status`. Antes de F9 sólo
  había presencia eventual (un equipo abierto sin uso no hablaba); con el
  heartbeat explícito, "sin conexión" pasa a significar algo.
- No se persiste ningún `online`: se calcula al leer, así un equipo que deja
  de hablar pasa solo a "sin conexión".

### 28.4 PWA

- `useClockDeviceHeartbeat` (`features/device/`) lo monta `ClockDeviceGate`
  sólo con el equipo `ACTIVE` y la sesión abierta, así que no hay heartbeat en
  `PENDING`, `REVOKED` ni sin credencial. No tiene UI y no vive en
  `TimeClockPage`.
- Manda uno al habilitarse, uno cada 60 s y uno al volver a primer plano
  (`visibilitychange`), con 15 s de separación mínima para no hacer ráfagas.
  Nunca manda dos a la vez y tiene un timeout de 15 s.
- Corre independiente de la fichada: no la bloquea ni toca su `requestId`.
- Ante red, 5xx o 429, silencio (el panel lo verá "sin conexión").
- Ante 401/403 del dispositivo, deja de mandar: `clockDeviceRequest` cierra la
  sesión y el Gate bloquea (F6).
- iOS suspende el JS de una PWA en segundo plano, así que la conectividad es
  best-effort. Por eso se manda uno apenas la app vuelve a estar visible.
- `serverTime` llega pero no ajusta ningún reloj: la hora oficial de una
  fichada ya la da el backend (F8).
- Corrección asociada en `clockDeviceSession`: un rechazo cierra la sesión si
  la credencial rechazada es la activa **por valor** (id y secreto), no por
  referencia.
  - El Gate puede reabrir la sesión con otra copia de la misma identidad
    mientras un request vuela. En desarrollo pasa siempre, con la
    verificación duplicada de StrictMode.
  - Con la comparación por referencia, el 403 de ese heartbeat no cerraba la
    sesión: el E2E de "revocado sin uso" fallaba 4 de cada 6 veces.
  - El rechazo de una credencial **anterior** (equipo reconfigurado entre
    medio) se sigue ignorando.
- El service worker nunca cachea `/api/clock/heartbeat` (`pwa-config.test`).
  El build exige la ruta en el bundle (`check-bundle-isolation`).
- Los tests unitarios del fichador ya no pueden salir a la red: un `fetch` sin
  stub falla como "sin conexión" (`src/test/setupTests.ts`).

### 28.5 Gestión RRHH

- **`PATCH /api/clock-devices/:id`** (`requireAuth`, rol RRHH). Body
  `.strict()` con `{ name?, establishmentId? }`: estado, credenciales, fechas o
  presencia en el body se **rechazan** con 400, no se ignoran.
- **Qué se puede editar:**
  - `PENDING` y `ACTIVE` son editables.
  - **`REVOKED` no**: `409 CLOCK_DEVICE_NOT_EDITABLE`. Es terminal y su
    nombre sigue identificando sus fichadas en Asistencia.
  - Un `PENDING` puede nombrarse antes de aprobarlo; la aprobación precarga
    ese nombre y ese establecimiento.
- **Validación:**
  - Nombre: trim, entre 2 y 120 caracteres.
  - Establecimiento: la misma regla que la activación, extraída a una función
    compartida sin cambiar el comportamiento de `activate`. Tiene que existir,
    estar `ACTIVO`, tener zona (modelo vigente Zona → Establecimiento) y no
    estar archivado. Si no cumple: `CLOCK_DEVICE_ESTABLISHMENT_ARCHIVED` o
    `CLOCK_DEVICE_ESTABLISHMENT_INVALID`.
  - `null` = sin establecimiento: el schema es nullable y la activación ya lo
    admitía.
- **La ubicación es física:** describe dónde está instalado el equipo y no
  restringe a quién se puede buscar o fichar ahí (§25.2). El modal lo dice.
- **Auditoría:**
  - `AuditLog` `UPDATE` con `before`/`after` = `{ name, establishmentId,
    establishment }` y el usuario de RRHH como actor; sin hashes, IP ni
    user-agent.
  - Sin cambios reales no se escribe ni se audita.
  - Activar, revocar y borrar siguen auditados como en F5.
- **Invalidación:** renombrar invalida las cachés de lectura de Asistencia en
  el backend (`clearTimeEntriesReadCaches`) y en el frontend (familia
  `time-entries`). La integración real lo detectó: sin la invalidación,
  Asistencia mostraba el nombre viejo hasta el TTL.
- **Listado:**
  - Columnas: dispositivo (con fecha de alta o revocación debajo), estado,
    conexión (punto y etiqueta, no un chip), establecimiento, última conexión
    (`DD/MM/AAAA · HH:mm`), versión y acciones (editar, revocar, eliminar
    solicitud).
  - IP y user-agent no se muestran. Siguen en el contrato del listado, como
    desde F5.
- **Refresco:**
  - Silencioso cada 30 s, sólo con la pantalla abierta y visible.
  - Sin skeleton y sin tocar modales ni filtros.
  - Si falla, la lista queda y aparece el aviso "No pudimos actualizar el
    estado de los dispositivos.". Nunca convierte todo en "sin conexión" por
    un fallo propio.
  - Después de editar, revocar o eliminar, también refresca en silencio.
- Cumple `PERFORMANCE_STANDARDS.md`: carga inicial separada del refresco, nada
  se blanquea, errores dentro de su sección, el catálogo de establecimientos se
  carga al abrir un modal y no hay cachés nuevas.

### 28.6 Limpieza de solicitudes `PENDING` abandonadas

- **Criterio:**
  - `PENDING`, nunca activado ni revocado;
  - código vencido;
  - creado **y** sin ningún contacto desde hace más de 24 h
    (`STALE_PENDING_DEVICE_MS`);
  - sin fichadas ni intentos.

  Un equipo que sigue en la pantalla de espera consulta su estado cada 7,5 s,
  así que nunca llega al umbral.
- Corre como un paso más del tick de mantenimiento existente
  (`clockPunchMaintenance`, sólo con `AUTOMATIC_JOBS_ENABLED`), sin un
  `setInterval` nuevo. Un error en ese paso no corta el resto del tick.
- **Seguridad del borrado:**
  - Hasta 50 por tick.
  - Cada `DELETE` repite todas las condiciones: si entre la lectura y el
    borrado RRHH lo aprobó o el equipo volvió a conectarse, no se toca.
  - Nunca toca `ACTIVE` ni `REVOKED`. Además, las FK `Restrict` impiden
    borrar un equipo con historia.
- Cada borrado queda en `AuditLog` (`DELETE`, sistema como actor).
- El borrado manual de un pendiente sin historia (F5) no cambió.
- Al habilitar los jobs con F9 desplegado, se borrarán los `PENDING`
  abandonados que haya. En staging había 0.

### 28.7 Asistencia: "Kiosco · <dispositivo>"

- **Backend:** las dos consultas de Asistencia (`attendanceSummary` y
  `attendanceObservations`) traen `device: { name }` en `startPunch`,
  `endPunch` y la fichada observada, en la misma consulta. Para observaciones
  es un `include`: siguen todos los campos de la fichada.
- **Sin N+1, medido.** El endpoint emite exactamente 2 sentencias SQL con 1 o
  con 3 jornadas: el preview `relationJoins` resuelve la relación con un JOIN.
- **Frontend** (`attendanceSourceLabel`):
  - `KIOSK` con dispositivo → "Kiosco · <nombre>";
  - `KIOSK` histórico sin dispositivo → "Kiosco";
  - `PUBLIC_CLOCK_PHOTO` conserva "Fichador con foto", aunque desde F6 tenga
    dispositivo;
  - el resto no cambia;
  - un origen desconocido muestra "Origen no identificado", nunca el enum.

  La fila de una jornada usa `WorkShift.source` y el dispositivo de su fichada
  de ingreso.
- **Nombre ACTUAL, sin snapshot.** Renombrar el equipo cambia también cómo se
  ven sus fichadas anteriores. Un revocado conserva su nombre (FK `Restrict`).
  Si el negocio necesita el nombre histórico exacto, queda para otra etapa.
- No se duplica el nombre en `WorkShift` ni en `TimeEntry`: la atribución
  sigue siendo `AttendancePunch.deviceId`.

### 28.8 Archivos

| Área | Archivos |
|---|---|
| Backend | `clock-devices/clockDeviceConnectivity.ts` (nuevo), `clockDevices.{repository,service,schemas,controller,routes}.ts`, `time-entries/clockPunchMaintenance.ts`, `time-entries/timeEntries.repository.ts` |
| Admin | `pages/ClockDevicesPage.tsx`, `services/api/clockDeviceApiService.ts`, `services/api/attendanceApiService.ts`, `pages/AttendancePage.tsx`, `utils/attendanceSource.ts` (nuevo), `styles.css` |
| Fichador | `features/device/useClockDeviceHeartbeat.ts` (nuevo), `features/device/ClockDeviceGate.tsx`, `services/api/timeClockApiService.ts`, `services/api/clockDeviceSession.ts`, `test/setupTests.ts`, `scripts/check-bundle-isolation.mjs`, `scripts/pwa-config.test.mjs` |

### 28.9 Tests

**Backend:** 2886 en verde (33 opt-in salteados), además de typecheck, build
y `prisma validate`. Lo nuevo o ampliado:

- conectividad (10);
- heartbeat por HTTP sobre la app real (12):
  - `ACTIVE`/`PENDING`/`REVOKED`;
  - 401;
  - body falsificado;
  - versión inválida;
  - sin secretos ni `AuditLog`;
  - revocado durante la escritura;
  - sin alias legacy;
  - cupo propio, que no consume el operativo;
- schema del `PATCH` (17);
- servicio (16):
  - heartbeat;
  - edición: auditoría, sin cambios, `REVOKED`, carrera y `PENDING`;
  - limpieza;
  - conectividad en el listado;
- repositorio (9), contrato del módulo, preflight CORS del heartbeat y
  consultas de Asistencia.

**PostgreSQL real** (`clockDevices.integration.test.ts`, base propia
`clock_it_devices`), 6 casos:

- el heartbeat actualiza la presencia desde la request;
- `PENDING`/`REVOKED` no la actualizan;
- conectividad en el listado y vuelta a "en línea";
- `PATCH` con auditoría y rechazos;
- fichada `KIOSK` → Asistencia con el nombre actual (también renombrado y
  revocado) y medición de sentencias;
- matriz de limpieza: 2 borrados y 8 conservados, entre ellos con intento,
  con fichada, activado alguna vez, con código vigente, todavía consultando,
  `ACTIVE` y `REVOKED` viejos.

Corre junto con la de F7: 20/20 en paralelo.

**Admin:** 1247 en verde, más typecheck y build. Nuevos:

- página de dispositivos: estados y conectividad, edición, refresco
  silencioso, pausa con la pestaña oculta y modal intacto;
- servicio (`PATCH` e invalidación);
- `attendanceSourceLabel` (11);
- Asistencia con "Kiosco · <nombre>".

**Fichador:** 175 unitarios, 30 de scripts, build con aislamiento, E2E 17/17
y PWA E2E 2/2. Nuevos:

- hook (10);
- Gate (4);
- sesión por valor (2);
- E2E "revocado sin uso: el heartbeat lo bloquea solo".

Las dos E2E de revocación pasaron 16/16 en corridas repetidas.

**Mutaciones:**

- comparar la sesión por referencia hace fallar el test nuevo de la sesión;
- sin la invalidación de cachés, la integración muestra el nombre viejo en
  Asistencia.

### 28.10 Validación local con stack real y revisión visual

**El stack.** Backend del worktree en una base local con datos sembrados en
todos los estados (`APP_ENV=local`, sin jobs), con el admin y el fichador
apuntando a él. Resultados:

- un heartbeat real lleva a un equipo "sin conexión" a "en línea" y actualiza
  la versión;
- un heartbeat de un revocado → 403;
- el fichador real manda un solo heartbeat al abrir y la base registra
  `lastSeenAt`, la versión del header y el user-agent del navegador;
- renombrar desde el modal se refleja en el acto en Asistencia.

**La revisión.** Listado a 1366, 1440 y 1920; tablet 1024; modal en desktop y
mobile 390; aviso de refresco fallido; toast; Asistencia. Defectos encontrados
y corregidos:

1. A 1366×768 la columna Acciones quedaba cortada: el `minWidth` de la tabla
   (1040) superaba el ancho disponible. Se bajó a 960.
2. El modal de edición heredaba dos columnas implícitas (regla global
   `.form-stack>.form-actions`) y el error se veía como texto gris suelto.
   Ahora tiene grilla explícita (dos campos en desktop, una columna en mobile)
   y el error usa `.error`.
3. El aviso de refresco fallido usaba `.form-error`, que no tiene estilo
   propio. Ahora es un aviso con tono warning e ícono.

**Observaciones sin corregir (fuera de alcance):**

- el `Modal` compartido del admin no expone `role="dialog"`;
- en tablet la tabla scrollea dentro de su contenedor, que es el patrón
  compartido de la app.

### 28.11 Validación en staging (2026-10-14)

Backend aislado de este worktree en `:4003` contra staging
(`ep-gentle-resonance`, `APP_ENV=staging`), con
`AUTOMATIC_JOBS_ENABLED=false`. Verificación por lecturas Prisma.

Staging tiene dos migraciones de `development` que `main` no conoce
(`…province_establishment_units` y `…archive_province_zone_cost_center`).
F9 sólo escribe `ClockDevice` y `AuditLog`, cuyas columnas son idénticas, y
lee campos que existen en ambos.

| Paso | Resultado |
|---|---|
| Registro + `PATCH` del `PENDING` (`"  TEST F9  "`) | Nombre recortado, sin conectividad; la aprobación precargó el nombre |
| Heartbeat real | 200, `serverTime` del backend, `lastSeenAt` avanzó, versión y user-agent del header; IP y versión del body ignoradas |
| Conectividad | En línea → 155 s sin contacto → **sin conexión** → heartbeat → en línea |
| Renombrar + establecimiento | "TEST F9 renombrado", "Arroyo Barú · Oficina Central"; un body con `status` → 400 |
| AuditLog | `UPDATE` (pendiente), `ACTIVATE`, `UPDATE` (nombre y ubicación), todos del usuario RRHH, sin secretos; 0 filas por heartbeat |
| Asistencia (sólo lectura, sin fichada nueva) | La fichada `KIOSK` de F7 trae el nombre "TEST F7 B" (equipo revocado). La legacy de F6 trae su dispositivo y el admin conserva "Fichador con foto". Las históricas no traen dispositivo |
| Revocar | Heartbeat → `403 CLOCK_DEVICE_REVOKED`, sin conectividad, `PATCH` → 409 |
| Limpieza | Sobre un `PENDING` de prueba envejecido sólo en esa fila. Se verificó antes que era el único candidato y la limpieza real lo borró, con auditoría del sistema. Los 8 `REVOKED` quedaron intactos y una segunda corrida borró 0 |

**Queda en staging:**

- "TEST F9 renombrado" (`REVOKED`), como los equipos de prueba de F5–F7, con
  su auditoría;
- la auditoría del pendiente borrado.

No se creó ninguna fichada ni alerta.

### 28.12 Pendiente (no es F9)

- F10: Wake Lock, cámara persistente y congelada durante el envío, jerarquía
  de botones, ícono de "Actualizar estado", instalación e instrucciones para
  iPad, Acceso guiado.
- F11: retiro de `/time-entries/clock/*`, `AttendancePunch.kioskId` y el
  `/fichador` del admin, más el hardening de body limit y CSP.
- Sin etapa asignada:
  - `role="dialog"` en el `Modal` compartido del admin;
  - un snapshot del nombre del dispositivo por fichada, si el negocio lo pide.
- Sigue documentada la deuda de `expireOpenWorkShifts` (auditoría y caché,
  `PERFORMANCE_STANDARDS.md` §10).

## 29. F10 — Operación de kiosco: pantalla, cámara e instalación

Implementada el 2026-10-15 sobre `main` (a partir de `d03ee79`). Sólo cambia
el fichador: sin backend, sin migraciones y sin dependencias nuevas. Las rutas
legacy siguen vivas y producción no se tocó. La validación en un iPad real
queda para F12 (§29.12).

### 29.1 Decisiones

| Tema | Propuesta original | F10 |
|---|---|---|
| Cámara | Abierta todo el día o por fichada | **Por fichada**, como hasta ahora. Abierta todo el día deja la luz de la cámara encendida frente a quien pasa, gasta batería y CPU (el detector corre en loop) e iOS corta el stream en segundo plano de todos modos |
| Pantalla encendida | Wake Lock | Wake Lock **best-effort**, sin UI ni reintentos en loop |
| Imagen durante el envío | — | La foto tomada queda congelada (antes se veía el video en negro) |
| Selector de cámara | — | No: no hay evidencia de que haga falta. Sigue `facingMode: "user"` |
| Orientación | — | Libre (`orientation: "any"` en el manifest, sin cambios) |
| Instalación | Instrucciones "Agregar a inicio" | Tarjeta en la configuración inicial, con pasos de iOS sólo en iOS |
| Acceso guiado | Instrucciones | Sólo texto. No es un control de seguridad |
| Mensajes del detector | — | Sin histéresis: no hubo evidencia de parpadeo. Se observa en el piloto (F12) |

### 29.2 Pantalla encendida

- `useClockWakeLock` (`features/device/`) lo monta `ClockDeviceGate` con la
  misma condición que el heartbeat: equipo `ACTIVE` y sesión abierta. No hay
  Wake Lock en la configuración, en `PENDING`, en `REVOKED` ni sin credencial.
- Pide `navigator.wakeLock.request("screen")` sólo con la página visible.
  - El sistema lo libera al pasar a segundo plano; al volver se pide de nuevo.
  - Nunca hay dos pedidos a la vez, y un pedido que se resuelve después de
    desmontar se libera en el acto.
- Sin la API (o si el sistema la rechaza, por ejemplo con batería baja) no
  hace nada: no muestra errores y no reintenta. En desarrollo deja un
  `console.info` con el nombre del error.
- Al revocar el equipo, el Gate bloquea y el hook se desmonta: libera el lock.
- Es best-effort: el bloqueo automático del iPad puede seguir apagando la
  pantalla. La guía de preparación pide dejar el equipo conectado a la
  corriente.

### 29.3 Ciclo de vida de la cámara

- Se abre al iniciar cada fichada y se cierra siempre del mismo modo
  (`stopCamera`, idempotente): cancela el loop, cierra el detector, detiene los
  tracks y desconecta el video. Corre al confirmar, cancelar, cerrar,
  desmontar, perder la credencial y pasar a segundo plano.
- **Foto congelada.** Al confirmar, la foto capturada reemplaza al video y la
  cámara se apaga en el mismo momento. Queda a la vista en "Registrando
  fichada…", "Verificando…" y "Confirmando…".
  - Vive sólo en memoria, en el estado del modal, durante esa intención. No se
    guarda en `localStorage`, IndexedDB, Cache Storage ni archivos.
  - Si el resultado es definitivo (éxito, cooldown, rechazo, no confirmado),
    el modal se cierra y la foto se descarta con él.
  - La recuperación de F8 (mismo `requestId`, reenvío ante `404`) no reabre la
    cámara, no vuelve a correr el detector y no genera otro `requestId`.
- **Espejo.** La vista previa y la foto congelada se ven en espejo, como un
  espejo real. La evidencia enviada se captura en orientación natural, sin
  transformar el canvas (test de `captureCompressedPhoto`).
- Una cámara que termina de abrir después de que el modal se cerró se apaga
  en el acto, y un detector creado tarde se cierra.

### 29.4 Segundo plano durante la captura

Si el fichador pasa a segundo plano con la cámara abierta y sin confirmar:

1. se apaga la cámara y se invalida la captura;
2. se descarta la intención: su `requestId` nunca se envió;
3. al volver, el fichador muestra "La cámara se pausó. Volvé a iniciar la
   captura." y **no reabre la cámara solo**;
4. la próxima captura es una intención nueva, con otro `requestId`.

Si ya se confirmó, la fichada sigue su curso: la cámara ya estaba apagada y el
envío no depende de la visibilidad.

### 29.5 Al volver a primer plano

En este orden y sin depender uno de otro:

1. heartbeat (F9);
2. Wake Lock;
3. la cámara **nunca** se reabre sola;
4. una actualización pendiente se aplica sólo si el kiosco está ocioso (F3).
   Cámara abierta, foto congelada, envío en curso o un aviso en pantalla
   cuentan como ocupado.

Sin conexión no cambió: no se abre la cámara ni sale ningún request (F8).

### 29.6 Permiso de cámara

Mensajes en lenguaje de uso, sin nombres técnicos de error. Con el permiso
bloqueado en iOS: "El acceso a la cámara está bloqueado. Activalo desde
Ajustes del dispositivo y volvé al fichador." Es genérico a propósito: la ruta
exacta en Ajustes cambia entre versiones de iPadOS.

### 29.7 Jerarquía de acciones

Sólo cambia el énfasis visual; qué botón está habilitado sigue saliendo del
estado del empleado (`canClockIn`/`canClockOut`).

| Estado | Acción principal |
|---|---|
| Sin ingreso abierto | Marcar ingreso |
| Ingreso abierto | Marcar salida |
| Ingreso abierto vencido (> 20 h) | Marcar nuevo ingreso |

"Actualizar estado" pasa a un ícono de refresco, que gira y queda
deshabilitado mientras se actualiza.

### 29.8 Instalación y preparación del equipo

- **Configuración inicial**, en una tarjeta (no un banner):
  - En el navegador: "Instalá el fichador en este equipo". Recomienda
    instalar **antes** de configurar y abrir siempre desde el ícono.
  - En iPad/iPhone suma los pasos: Compartir → "Agregar a pantalla de inicio"
    → abrir desde el nuevo ícono, y aclara que lo configurado en el navegador
    no pasa al ícono instalado.
  - Si el navegador ofrece su propio aviso de instalación
    (`beforeinstallprompt`, Chromium), aparece "Instalar en este equipo". Si
    no, una indicación genérica del menú del navegador.
  - Abierto desde el ícono instalado: "Fichador instalado en este equipo".
- **Esperando aprobación** en iOS desde el navegador: aviso de que, si
  después lo agregan a la pantalla de inicio, van a tener que configurarlo de
  nuevo. En escritorio y Android no se muestra: el ícono instalado comparte el
  almacenamiento del navegador.
- **"Cómo dejar este equipo listo"** (desplegable): instalar, configurar con
  el código de RRHH, permitir la cámara, Acceso guiado y corriente.
- **Acceso guiado** se explica como ayuda de uso que se activa desde la
  accesibilidad del iPad. La app no puede activarlo ni comprobarlo, y no
  reemplaza la aprobación de RRHH ni el bloqueo del equipo.
- **Sin traspaso de credenciales entre el navegador y el ícono instalado.**
  No hay secretos en la URL, el portapapeles ni ningún almacenamiento
  compartido. En iOS se configura de nuevo desde el ícono, y RRHH aprueba ese
  equipo.
- La pantalla no usa términos técnicos (PWA, service worker, IndexedDB, Wake
  Lock, standalone). Hay un test que lo exige.
- Detección:
  - instalado: `display-mode: standalone` o `navigator.standalone`
    (`pwa/platform.ts`);
  - iOS: user agent, más `MacIntel` con pantalla táctil para el iPad que se
    presenta como Mac. Se usa sólo para elegir el texto de instalación.

### 29.9 Seguridad

F10 no reintroduce:

- token compartido;
- JWT;
- rutas de administración;
- el namespace legacy en tiempo de ejecución;
- un secreto en la URL o en logs;
- una foto persistida en el equipo.

`check-bundle-isolation` sigue en verde. MediaPipe queda en el chunk diferido
de la cámara: el aviso de cámara pausada vive en `captureMessages.ts` para no
arrastrarlo al bundle principal.

### 29.10 Archivos

| Área | Archivos |
|---|---|
| Nuevos | `pwa/platform.ts`, `pwa/installPrompt.ts`, `features/device/useClockWakeLock.ts`, `features/device/DeviceSetupGuide.tsx`, `components/time-clock/captureMessages.ts` |
| Modificados | `features/device/ClockDeviceGate.tsx`, `components/time-clock/FaceCaptureModal.tsx`, `pages/TimeClockPage.tsx`, `main.tsx`, `styles.css` |
| E2E | `e2e/punchFlow.spec.ts`, `e2e/kioskJourney.spec.ts` |

### 29.11 Tests

**Unitarios:** 224 en verde con `vitest run`: 194 de `src` y 30 de scripts.
Son 49 nuevos:

- Wake Lock (9): sólo con el equipo `ACTIVE` y la página visible, lo pide de
  nuevo al volver, sin pedidos duplicados, lo libera al desmontar o si llega
  tarde, y sin la API no hace nada;
- detección de instalación e iOS, y aviso de instalación (11);
- guía de instalación (9): iOS en el navegador, instalado, escritorio, botón
  de instalación, aviso en `PENDING` y ningún término técnico;
- Gate (7): Wake Lock en `ACTIVE`/`PENDING`/`REVOKED`, lo libera al revocar,
  sin la API, guía en el navegador e instalado;
- modal de cámara (8): foto congelada con la cámara apagada, evidencia en
  orientación natural, segundo plano antes de confirmar, cámara que llega
  tarde, limpieza al desmontar, captura nueva por intención, nada persistido y
  permiso bloqueado en iOS;
- página (5): jerarquía en los tres estados, ícono de refresco y aviso de
  cámara pausada con `requestId` nuevo.

**Además:** `tsc -b`, typecheck de E2E, build con aislamiento del bundle.

**E2E:** 19/19 y PWA E2E 2/2. Nuevos o ampliados:

- la foto congelada a la vista durante un envío lento, con el video
  desconectado;
- segundo plano con la cámara abierta: tracks detenidos, modal cerrado,
  aviso, la cámara no se reabre, ninguna fichada enviada y la siguiente
  captura funciona;
- con un ingreso abierto, "Marcar salida" es la acción principal;
- la configuración inicial recomienda instalar y no muestra términos
  técnicos.

### 29.12 Revisión visual

Con un harness local (API mockeado, detector falso, cámara falsa de Chromium)
se capturaron 75 pantallas:

- **Tamaños de kiosco:** iPad vertical 820×1180, iPad horizontal 1180×820,
  1024×768 y escritorio 1440×900.
- **Pantallas de kiosco:** inicio, búsqueda, empleado seleccionado, ingreso
  abierto, jornada vencida, cámara lista, foto congelada en el envío, éxito,
  cooldown, sin conexión, cámara pausada, permiso denegado y revocado.
- **Configuración** (también a 390 de ancho): navegador de escritorio,
  navegador de iPad, instalado y esperando aprobación en iPad.
- **Modal de cámara** a 390.

Ninguna pantalla tiene scroll horizontal.

Se encontró y corrigió un defecto: a 390 el ícono de "Registrando fichada…"
se encogía hasta un punto porque el texto ocupaba el ancho. El ícono ya no se
encoge (`.face-status > svg`).

### 29.13 iPad real: diferido a F12

No hubo un iPad disponible. **No se validó en un dispositivo iOS real:**

- Wake Lock (su soporte en apps agregadas a la pantalla de inicio depende de
  la versión de iPadOS);
- el permiso de cámara en el modo instalado;
- la pausa de la cámara al cambiar de app;
- el aviso y los pasos de "Agregar a pantalla de inicio";
- Acceso guiado.

Todo eso pasa a la checklist del piloto (F12), junto con observar si los
mensajes del detector parpadean con luz real.

### 29.14 Pendiente (no es F10)

- F11: retiro de `/time-entries/clock/*`, `AttendancePunch.kioskId` y el
  `/fichador` del admin, más el hardening de body limit y CSP.
- F12: la validación en iPad real de §29.13.
- Sigue documentada la deuda de `expireOpenWorkShifts` (auditoría y caché,
  `PERFORMANCE_STANDARDS.md` §10).

### 29.15 F10.1 — La cámara se libera también si no llega a arrancar

Revisión posterior a F10 (2026-10-15), sólo en `FaceCaptureModal`. Sin
cambios de negocio ni del flujo de fichada.

- **Borde:** con la cámara ya concedida, si `video.play()` fallaba o no había
  elemento de video, el modal mostraba el error, pero el stream quedaba
  encendido hasta cerrarlo. Lo mismo pasaba si el detector de rostros no
  cargaba: la cámara seguía encendida sin poder confirmar, porque `confirm`
  exige una detección válida.
- **Ahora:** en los tres casos, el mismo `stopCamera()` la apaga en el acto
  (tracks, `srcObject` y detector) antes de mostrar el mensaje.
- **Mensajes sin cambios:** una falla de `getUserMedia` usa
  `cameraErrorMessage` (permiso, sin cámara, ocupada). Una falla posterior
  muestra `unexpected` y nunca "cámara ocupada". El detector sigue con
  `detectorUnavailable`.
- **Si la corrida ya se había detenido** (desmontaje, StrictMode o segundo
  plano), el catch no vuelve a apagar nada ni cambia el estado: el aviso de
  cámara pausada se mantiene.
- **Tests:** 4 nuevos en `FaceCaptureModal.test.tsx`:
  - `play()` falla: la cámara se apaga, sin detector, con el modal
    cancelable;
  - `play()` falla después de pausarse;
  - el detector falla en sus dos puntos de carga.

  Pasan a fallar si se saca cada `stopCamera()`, si el mensaje se decide por
  `streamRef` (mostraría "ocupada") o si se saca la guarda de corrida
  detenida. El caso sin elemento de video no tiene test: forzarlo exige
  falsear el render del modal. Usa la misma salida que `play()`.

## 30. F11 — Hardening y retiro del legado

Implementada el 2026-10-15 sobre `main` (a partir de `2abcde5`). Sin
migraciones ni cambios de schema. Producción no se tocó. En staging sólo hubo
lecturas.

| Punto | Estado |
|---|---|
| Alias HTTP `/api/time-entries/clock/*` | **Retirado** (§30.3) |
| `/fichador` del admin | **Retirado** (§30.4) |
| Límites de body | **Implementado** (§30.5) |
| CSP del fichador | **Implementado** (enforced, §30.6) |
| Auditoría de fichada no diferida | **Implementado** (§30.7) |
| `AttendancePunch.kioskId` | **Diferido**: necesita una migración autorizada (§30.8) |
| `CryptoKey` no exportable | **Diferido**: cambia el protocolo (§30.9) |
| Rate limit multi-instancia | **Mantenido** en memoria, decisión documentada (§30.10) |
| `TRUST_PROXY_HOPS` | **Sin cambios**: se mide en el primer deploy (§18.5) |
| `PUBLIC_CLOCK_PHOTO` | **Mantenido** como valor histórico |

### 30.1 Diagnóstico inicial

- **Legado que existía:**
  - el alias `/api/time-entries/clock/*` (cuatro rutas, el mismo montaje que
    `/api/clock/*` con source `PUBLIC_CLOCK_PHOTO` y header `Deprecation`);
  - la página informativa `/fichador` del admin, en sus variantes pública e
    interna, sin entrada en el menú;
  - `AttendancePunch.kioskId`;
  - las guardas y tests del token compartido retirado en F6.
- **Consumidores en `main`:** ninguno. El bundle del fichador ya prohibía el
  alias desde F8; el admin y los scripts de staging usan `/api/clock`. Sólo
  lo referenciaban tests y docs.
- **Consumidor fuera de `main`:** la rama `development` todavía tiene el
  fichador de F6, que llama al alias. Corre contra el backend de esa misma
  rama, que conserva su propio alias, así que el retiro en `main` no lo
  afecta hasta que las ramas se reconcilien (riesgo en §30.14).
- **Deploy real:** no existe (§18.5, §20.12). No hay kioscos instalados ni
  marcadores apuntando al admin.

### 30.2 Evidencia de staging (sólo lectura)

Script de `SELECT` en una transacción `READ ONLY` contra el staging del
fichador (`ep-gentle-resonance`):

| Dato | Valor |
|---|---|
| `AttendancePunch` | 81 en total; `kioskId` no nulo: **0**; con `deviceId`: 2 |
| Fichadas por source | `PUBLIC_CLOCK_PHOTO` 69, `PORTAL_DNI` 7, `ADMIN` 4, `KIOSK` 1 |
| Jornadas por source | `PUBLIC_CLOCK_PHOTO` 47, `KIOSK` 1 |
| Fichadas por el alias después del cutover F8 (2026-10-14) | **0** |
| `ClockDevice` | 8, todos `REVOKED`; **ninguno `ACTIVE`** que pudiera autenticarse en el alias |
| Fotos de fichada (`StorageFile` `FICHADAS`) | 92; p50 36 KB, p95 40 KB, máximo **52,9 KB** |
| Miniaturas | 76; máximo **6,6 KB** |
| Fichadas con dispositivo con su `AuditLog` | 2 de 2. La de F6 tiene el texto anterior a F7, "Ingreso publico con foto…" |

### 30.3 Alias HTTP — retirado

**Decisión sobre "7 días sin tráfico" (§25.1): opción A, no aplica.** Nunca
hubo rollout. Lo que importa es si algún cliente real podía usar el alias, y
la respuesta es no:

- no hay deploy;
- en staging no hubo tráfico por el alias desde F8;
- en staging no queda ningún dispositivo `ACTIVE`;
- producción no tiene `ClockDevice` (F4 sólo se migró en staging), así que
  nadie puede autenticarse ahí.

No se afirma una medición de 7 días que no existe.

**Se retiró:**

- el montaje de las cuatro rutas en `time-entries`;
- `markLegacyClockRoute` y el header `Deprecation`;
- `mountClockOperationalRoutes`: las rutas se montan directo en `clockRouter`;
- el `source` por ruta: el controller fija `KIOSK` y `ClockPunchSource` es
  sólo `KIOSK`;
- los tests exclusivos del alias.

**Se mantuvo:**

- el cierre explícito `timeEntriesRouter.all(["/clock", "/clock/*"],
  notFoundHandler)`: todo `/time-entries/clock/*` responde `404
  ROUTE_NOT_FOUND`, con o sin credencial, y nunca cae en `requireAuth` ni en
  `/:id`. El 404 es el genérico del proyecto y no dice que la ruta existió;
- `PUBLIC_CLOCK_PHOTO` en el enum, en Asistencia ("Fichador con foto") y en
  los datos;
- la semántica de F7.1: una jornada histórica `PUBLIC_CLOCK_PHOTO` abierta se
  cierra o reemplaza por `/api/clock` conservando su source.

**Tests:**

- el contrato F6 del dispositivo (credenciales, presencia, cupos) se movió de
  `time-entries/timeEntries.clockRoutes.test.ts` a
  `clock/clockOperational.routes.test.ts`, contra `/api/clock`;
- nuevos tests fijan el alias en 404, con y sin credencial, sin llamar al
  repositorio de dispositivos;
- la integración con PostgreSQL siembra las jornadas `PUBLIC_CLOCK_PHOTO`
  históricas con el repositorio y verifica que el alias no escribe nada.

**Mutación:** volver a montar `clockRouter` bajo `/time-entries/clock` hace
fallar 13 tests.

### 30.4 `/fichador` del admin — retirado

Desde F6 sólo informaba dónde se ficha, no estaba en el menú y no hay deploy
con kioscos que la tengan guardada.

- **Se retiró:** las dos rutas, `TimeClockMovedPage` con su test y su CSS.
- **Ahora `/fichador` se comporta como cualquier ruta desconocida:** login
  sin sesión, redirección al inicio con sesión.
- **Journey de performance:** conserva la zona "I. Fichador" como retirada,
  sin nada que medir.
- **Tests nuevos:** ningún nivel del menú ofrece `/fichador`, y `/fichador`
  sin sesión muestra el login (pasa a fallar si se vuelve a montar la
  página).
- **Visual:** sin revisión. No cambió ninguna entrada de menú ni pantalla.

### 30.5 Límites de body — implementado

Antes había un único `express.json({ limit: "40mb" })` global. Cualquier
ruta, con o sin credencial, parseaba hasta 40 MB antes de su guarda. Además,
los errores de body-parser llegaban como **500** (el `errorHandler` sólo
conocía `AppError`).

| Ruta | Límite | Cálculo | Se parsea |
|---|---|---|---|
| Resto de la API | 1 MiB | El body normal más grande son las operaciones masivas (≤ 1000 ids, ~100 KB) | Antes del routing |
| `POST /api/clock/photo-punch` | 6 MiB | Schema: foto ≤ 4.500.000 caracteres + miniatura ≤ 600.000 ≈ 5,1 MB. Real: JPEG de 800 px a calidad 0,84, ≤ 53 KB (≤ 71 KB en base64) más miniatura ≤ 7 KB | Después del límite por IP, `requireClockDevice()` y el límite por dispositivo |
| `POST /api/employees/:id/documents` | 36 MiB | Archivo ≤ 25 MiB → `fileBase64` ≤ 35 MiB más metadatos | Después de `requireAuth` y del rol |

El límite de la foto sigue al schema, para que el parser nunca rechace algo
que el schema acepta. Bajar el schema al tamaño real sería un cambio de
contrato y no se hizo en F11.

- **Mecanismo** (`shared/http/bodyLimits.ts`):
  - una guarda de `Content-Length` rechaza con 413 un tamaño declarado por
    encima del límite de su ruta, sin leer el body, y cierra la conexión;
  - el parser global de 1 MiB saltea las dos rutas grandes, que montan
    `jsonBody(limit)` después de sus guardas;
  - un body chunked (sin `Content-Length`) lo corta el límite propio de cada
    parser.
- **Una desincronización falla cerrada:**
  - una ruta en la tabla sin `jsonBody` responde 400 (body sin parsear);
  - un `jsonBody` sin entrada en la tabla queda cortado en 1 MiB.
- **Errores** (`shared/errors/bodyParserErrors.ts`):
  - `413 PAYLOAD_TOO_LARGE`;
  - `400 INVALID_JSON` e `INVALID_REQUEST_BODY`;
  - `415 UNSUPPORTED_MEDIA_TYPE`;
  - nunca 500. No se loguean: el error de body-parser trae el body crudo.
- **`JSON_BODY_LIMIT` se eliminó.** Los límites siguen a los schemas, y un
  `.env` con `40mb` ya no puede reabrir el agujero. Una línea vieja en un
  `.env` local se ignora.
- **Tests** (`app.bodyLimits.test.ts` sobre la app real, más
  `bodyLimits.test.ts`):
  - body normal, foto real, máximo del schema por encima de 1 MiB;
  - JSON inválido de 2 MB sin credencial → 401 (no se parsea);
  - JSON mal formado → 400;
  - `Content-Length` excesivo con y sin auth → 413;
  - chunked excesivo → 413;
  - ruta normal autenticada con body grande → 413;
  - documentos por encima de 1 MiB → al servicio, sin sesión → 401, más de
    36 MiB → 413;
  - el match de las rutas (mayúsculas, barra final, método, prefijo).
- **Mutaciones:** cada una hace fallar tests:
  - parser global de 40 MB;
  - sin el mapeo de errores;
  - foto sin su parser;
  - foto parseada antes de autenticar.

### 30.6 CSP y headers — CSP del fichador enforced

- La CSP de F2/F3 sólo admite `'self'`, el origin del API del entorno y
  `'wasm-unsafe-eval'`. No tiene `unsafe-inline`, `unsafe-eval`, wildcards ni
  terceros. Ahora sale como `Content-Security-Policy`, no Report-Only.
- `securityHeaders()` es la fuente única del `_headers` del hosting y de
  `vite preview`. Así el build local y la PWA E2E corren con la misma
  política.
- `vite dev` no manda CSP, porque HMR y React Refresh usan scripts inline. La
  política de producción no se relaja por eso.
- `connect-src` sale del mismo `VITE_API_URL` que ve el bundle (`loadEnv`).
  Con la CSP enforced, una diferencia bloquearía todo el API.
- Se quitó `interest-cohort=()` de `Permissions-Policy`: es FLoC, ya
  abandonado, y hace que Chrome loguee un error. `camera=(self)` sigue.
- **E2E nuevo** (`e2e/csp.pwa.ts`, contra el build real):
  - el header es enforced;
  - la app, el service worker y el detector **real** de MediaPipe cargan sin
    violaciones;
  - sin `'wasm-unsafe-eval'` el detector no carga y el test falla
    (verificado);
  - los tests unitarios fallan con `'unsafe-eval'`, con un wildcard o si la
    CSP vuelve a Report-Only.
- **Diferido a F12:** Safari/iPad sobre HTTPS. Si Safari bloqueara algo, el
  piloto lo ve al configurar el primer equipo, porque el detector no carga.
  No hay pérdida de datos.
- **Admin:** no tiene configuración de hosting en el repo. Su CSP se define
  con su deploy (**diferido**).
- **Backend:** mantiene los defaults de `helmet()` (CSP para JSON, HSTS,
  nosniff, frame protection). Sin cambios.

### 30.7 Auditoría de fichada — implementada en la transacción

**Antes:** `scheduleClockAudit` hacía un `setTimeout` de 500 ms, con `unref`,
y un `register` sin `await`. La fichada respondía 201 antes de escribir el
`AuditLog`. Una caída del proceso en esa ventana, o un insert fallido, dejaba
la fichada sin auditoría y sólo un `console.error`.

En staging no se perdió ninguna (§30.2): era un riesgo latente.

**Opciones evaluadas:**

| Opción | Evaluación |
|---|---|
| **A, misma transacción** | Elegida. Ya es el patrón del proyecto: `auditService.registerWithin`, usado en org-structure, positions y employees |
| B, `await` después del commit | Sigue perdiendo la auditoría si el proceso cae entre el commit y el insert, y no tiene una respuesta buena si el insert falla después del commit |
| C, outbox | Excesivo para un solo insert |

**Implementación:**

- Las tres transacciones de fichada (`createOpenWorkShift`,
  `rolloverExpiredOpenWorkShift`, `closeOpenWorkShift`) reciben un
  `ClockPunchAuditWriter` y lo ejecutan adentro, con la jornada ya escrita.
- Los cachés derivados de la auditoría se limpian después del commit.
- El cierre manual de RRHH no pasa writer: audita aparte, como antes.

**Política si la auditoría falla:**

1. la transacción entera se revierte: no hay fichada ni jornada;
2. la evidencia se compensa;
3. el intento queda `FAILED` con `503 CLOCK_TEMPORARY_FAILURE`;
4. un reintento del mismo `requestId` repite ese resultado;
5. un `requestId` nuevo (la próxima intención de la PWA) ficha de cero.

Nunca hay dos fichadas ni dos auditorías. La PWA trata ese 503 como "no se
registró", porque tiene código `CLOCK_*` (F8).

**Costo:** un `INSERT` más dentro de la transacción, en vez del mismo
`INSERT` 500 ms después y afuera. Medido contra PostgreSQL local: +0,22 ms en
p50 (1,16 → 1,38 ms) por transacción de ingreso. Contra una base remota es
aproximadamente un round trip. Sin N+1 ni hashes extra.

**Tests:**

- **servicio:**
  - writer en ingreso, salida y rollover;
  - sin timers;
  - cachés después del commit;
  - falla de auditoría → revertida y intento `FAILED`;
- **PostgreSQL** (`clock_it`):
  - auditoría presente apenas responde el 201, sin esperas;
  - exactamente una por fichada (ingreso y salida);
  - falla inyectada en `registerWithin` → sin fichada, jornada ni
    auditoría, evidencia `DELETED`, reintento sin duplicar, `requestId`
    nuevo con una sola auditoría.

**Mutaciones:**

- auditoría fuera de la transacción y sin `await` → fallan 2 tests de
  PostgreSQL;
- sin limpiar cachés → falla 1;
- ingreso sin writer → fallan 2.

**No se tocó:** la deuda de `expireOpenWorkShifts`, que escribe horas sin
`AuditLog` (`PERFORMANCE_STANDARDS.md` §10). Es otro camino, el job de
vencimiento, y sigue pendiente de su propia etapa.

### 30.8 `AttendancePunch.kioskId` — diferido (checkpoint)

**Auditoría del campo:**

- `String?`, sin default, FK ni índice;
- ningún lector ni escritor en el código, ni exportaciones o reportes que lo
  usen;
- sólo lo menciona `clockDevice.schema.test.ts`, que fija que F4 no lo
  borró;
- en staging, 0 valores en 81 fichadas;
- la migración F4 aborta si encuentra valores.

Retirarlo es seguro en staging, pero **es una migración**: también correría
en producción en F13, donde no se puede verificar sin autorización. F11 no
crea migraciones sin autorización explícita, así que no se creó.

**Propuesta para cuando se autorice** (etapa propia, también se puede hacer
junto con la migración de producción de F13):

1. migración con guarda: `RAISE EXCEPTION` si `count(*) WHERE "kioskId" IS
   NOT NULL > 0`, igual que F4;
2. `DROP COLUMN` sólo si pasa;
3. actualizar `clockDevice.schema.test.ts` y `DATABASE_STANDARDS.md`.

Sin backfill a `deviceId`: no hay relación demostrable entre los dos campos.

### 30.9 `CryptoKey` no exportable — evaluado, diferido

**Hoy:** el secreto (32 bytes aleatorios) vive en IndexedDB, viaja en cada
request y el backend guarda sólo su SHA-256. Quien pueda ejecutar JS en el
origin del fichador o leer su almacenamiento puede copiarlo y usarlo desde
otro lado hasta que RRHH revoque el equipo.

**Opciones:**

| Opción | Evaluación |
|---|---|
| Cifrar el secreto con una `CryptoKey` no exportable guardada en la misma IndexedDB | Teatro de seguridad. `extractable: false` impide exportar la clave, no usarla: cualquier código del origin que lee IndexedDB también puede llamar `decrypt` |
| Par ECDSA P-256 con la privada no exportable | Mejora real: el secreto no se puede copiar a otro equipo y un XSS sólo puede usarla mientras corre ahí. Pero cambia el protocolo |

El cambio de protocolo incluye:

- registrar la clave pública en el enrolamiento;
- firmar cada request (método, ruta, timestamp, hash del body) y protegerla
  contra replay;
- verificar la firma en el backend;
- re-enrolar los equipos existentes.

**Decisión:** diferido a una etapa propia después del piloto. Necesita
evidencia de iPad real sobre la persistencia de una `CryptoKey` en IndexedDB
en el modo instalado, y vale la pena sólo si el piloto confirma el modelo de
amenaza. No hubo prueba en iOS: no se afirma compatibilidad.

### 30.10 Rate limit multi-instancia — mantenido en memoria

**Implementación:** `express-rate-limit` con el store en memoria por
proceso. Cupos:

- global de la API;
- login y refresh;
- enrolamiento (registro, estado, refresco y resolución);
- fichador: por IP antes de autenticar y por dispositivo después;
- heartbeat, con instancias propias.

Con el retiro del alias, cada ruta del fichador tiene un solo montaje: ya no
hay buckets compartidos entre namespaces que cuidar.

**Impacto:**

- con una instancia, los cupos son exactos;
- con N instancias, cada una cuenta aparte (cupo efectivo N×);
- un reinicio los resetea.

**Decisión:** mantener mientras el backend corra en una instancia (Render,
§15). Pasar a más de una exige antes un store compartido para **todos** los
limitadores. No hay infraestructura compartida hoy y no se agrega Redis sólo
por esto. Quedó documentado en `SECURITY_STANDARDS.md`.

### 30.11 Variables

| Variable | Estado |
|---|---|
| `CLOCK_DEVICE_TOKEN` | Ningún lector; no está en el schema de env (Zod ignora claves desconocidas) ni en `.env.example`. Quedan sólo las guardas que prueban que ya no autentica y el chequeo de build que rechaza `VITE_CLOCK_DEVICE_TOKEN`. El `backend/.env` local del usuario (no versionado) todavía tiene la línea: conviene borrarla, no se tocó |
| `JSON_BODY_LIMIT` | Eliminada (§30.5) |
| `CLOCK_*`, `RATE_LIMIT_*`, `TRUST_PROXY_HOPS`, `CLIENT_IP_DIAGNOSTICS_ENABLED` | Todas con consumidores; sin cambios |
| Fichador | Sólo `VITE_API_URL` |

### 30.12 Inventario final de endpoints del fichador

**Públicos (enrolamiento, cada uno con su límite):**

- `POST /api/clock/device/register`, sin credencial;
- `GET /api/clock/device/status`, cualquier estado;
- `POST /api/clock/device/pairing-code/refresh`, cualquier estado.

**Operativos, sólo `ACTIVE`:**

- `POST /api/clock/heartbeat`;
- `GET /api/clock/employees`;
- `POST /api/clock/status`;
- `POST /api/clock/photo-punch`;
- `GET /api/clock/attempts/:requestId`.

**Administración RRHH** (`requireAuth` + rol), bajo `/api/clock-devices`:

- `GET /`;
- `POST /resolve-pairing`;
- `GET /:id`;
- `POST /:id/activate`;
- `PATCH /:id`;
- `POST /:id/revoke`;
- `DELETE /:id` (sólo un pendiente sin historia).

**Legacy:** ninguno. Todo `/api/time-entries/clock/*` responde 404.

### 30.13 Validación final

| App | Resultado |
|---|---|
| Backend | typecheck, build y 2939 tests (33 opt-in salteados) en verde. PostgreSQL real: `clock.integration` 14/14 y `clockDevices.integration` 6/6 |
| Admin | typecheck, build y 1245 tests en verde |
| Fichador | `tsc -b`, typecheck de E2E y 234 tests en verde (incluye 36 de scripts); build con aislamiento del bundle; E2E 19/19; PWA E2E 3/3 |

`git diff --check` limpio. Las mutaciones están en cada sección.

### 30.14 Pendiente y riesgos para F12

- **Safari/iPad:** CSP enforced, Wake Lock, cámara y Acceso guiado (§29.13).
- **Persistencia de IndexedDB en iOS:** si el sistema borra el
  almacenamiento del ícono instalado, el equipo pierde su credencial y hay
  que reconfigurarlo. Observarlo en el piloto; evaluar
  `navigator.storage.persist()` si pasa.
- **`TRUST_PROXY_HOPS`:** se mide en el primer deploy (bloqueante, §18.5).
- **Reconciliación de `development` con `main`:**
  - el fichador de `development` (F6) llama al alias retirado;
  - al integrar las ramas, el fichador tiene que salir de `main`;
  - `check-bundle-isolation` rechaza el build si el alias vuelve al bundle.
- **`kioskId`:** migración con guarda cuando se autorice (§30.8).
- **Deuda:** `expireOpenWorkShifts` sin auditoría.
- **Storage:** se observó `CLOCK_STORAGE_ORPHAN_EVIDENCE_DETECTED` con
  `count: 10`, preexistente y no asociado a un punch nuevo. Se investiga en
  una etapa separada antes de producción; F12 no modifica ni limpia la DB.

### 30.15 F11.1 — confirmación atómica del intento

**Causa y ventana anterior.** F11 hizo atómicas la fichada y su `AuditLog`,
pero `ClockPunchAttempt` pasaba de `PROCESSING` a `COMPLETED` después del
commit y su error se limitaba a un log. Una caída en ese `UPDATE` podía dejar
la fichada, la jornada y la auditoría confirmadas mientras recovery seguía
viendo `PROCESSING` y luego la declaraba no confirmada.

**Invariante nueva.** Ingreso, salida y rollover escriben `AttendancePunch`,
`WorkShift`, las horas/tramos que correspondan, `AuditLog` y
`ClockPunchAttempt COMPLETED + response` dentro de la misma transacción. La
confirmación exige `requestId`, `employeeId`, `deviceId`, `punchType` y estado
`PROCESSING`; actualizar una cantidad distinta de una fila aborta todo. Un
attempt vencido por TTL o ya terminal nunca se resucita ni puede confirmar
una fichada nueva.

El resultado persistido se construye con los mismos builders que el resultado
público. Incluye `previousOpenShift` en rollover y excluye foto/thumbnail,
DNI completo, credenciales y filas internas. `storedAttemptResponse()` sigue
proyectando intentos históricos al contrato vigente.

> **Nota (§32):** desde §32 el resultado público (y por lo tanto el persistido)
> incluye el DNI completo y ya no el legajo.

**Fallos y efectos posteriores.** Si falla auditoría o `COMPLETED`, la
transacción revierte, la evidencia original se compensa, el intento pasa a
`FAILED` con `503 CLOCK_TEMPORARY_FAILURE` y el mismo `requestId` reproduce
ese error. Thumbnail, invalidaciones de cache y evaluaciones best-effort sólo
empiezan después del commit. Si `failClockPunchAttempt` también falla por una
caída de base, puede quedar `PROCESSING` hasta que el mantenimiento/consulta
por TTL vuelva a intentar marcarlo `FAILED`; agregar retries durables queda
diferido porque requiere un mecanismo nuevo y no afecta la atomicidad de la
fichada.

**Concurrencia.** El índice único de `requestId`, el advisory lock por
empleado, el cooldown authoritative dentro de la transacción y el índice de
una sola jornada abierta siguen vigentes. Dos requests con el mismo
`requestId` producen una fichada y una auditoría; el segundo obtiene el
resultado terminal o `CLOCK_ATTEMPT_PROCESSING`. Requests distintos del mismo
empleado conservan las garantías de F7.

**Validación PostgreSQL y mutaciones.** `clock.integration.test.ts` cubre IN,
OUT, rollover, TTL/dispositivo ajeno y mismo `requestId` concurrente con un
trigger temporal restringido al UUID objetivo. El helper elimina trigger y
función antes y en `finally`, incluso si falla la instalación parcial. Tres
corridas consecutivas dieron 19/19 y `clockDevices.integration.test.ts` dio
6/6; al finalizar quedaron 0 triggers y 0 funciones `f111_fail_completion`.
Las mutaciones de quitar el writer transaccional, tragar su error o permitir
completar sin `PROCESSING` fueron detectadas. Mover auditoría después de
`COMPLETED` mantuvo el rollback ante fallo porque ambas escrituras siguen en
la misma transacción; se conserva el orden negocio → auditoría → completion
por claridad.

**Performance.** Se agregó un único `UPDATE ClockPunchAttempt` al final de la
transacción crítica. No cambió ningún timeout: ingreso/rollover mantienen el
default y salida conserva `timeout: 10_000`. No hay N+1 ni consultas nuevas
dentro del lock aparte de ese update fail-closed; la integración local no
mostró una ampliación relevante del tiempo total frente al ruido normal de
I/O. No se agregó cache, dependencia ni migración.

## 31. F12-A — preparación del piloto controlado

> **Decisión posterior (2026-10-15):** esta preparación sigue siendo válida
> como diseño del futuro staging público, pero ya no conduce a una prueba
> exclusiva de iPad por LAN. F12-local cerró en PASS y la compatibilidad
> física se ejecutará en public staging contra la matriz de hardware realmente
> seleccionada. Ver
> [FICHADOR_F12_LOCAL_CLOSURE_AND_DEVICE_COMPATIBILITY.md](FICHADOR_F12_LOCAL_CLOSURE_AND_DEVICE_COMPATIBILITY.md).

> **Superseded for public staging by [PUBLIC_STAGING_PLAN.md](PUBLIC_STAGING_PLAN.md)
> (2026-10-16)** en §31.3 (variables), §31.6 (storage) y §31.8 (señales de
> log). Después de F12-PERF-3/4/5 el primary de las fotos es Neon Object
> Storage con copia asíncrona a Drive, el thumbnail ya no se guarda y el
> post-proceso de la fichada es un job durable. Siguen vigentes §31.7
> (`TRUST_PROXY_HOPS`), §31.9 (checklist por dispositivo) y §31.10 (rollback).

Preparada el 2026-10-15 sobre `main` en `51dd7a4`. Es una etapa de
infraestructura y validación: **cero cambios de runtime, schema o UI**. No se
creó ningún recurso externo, no se desplegó, no se enroló ningún dispositivo
y no se ejecutó ninguna fichada. F12-B empieza sólo cuando todos los gates de
esta sección estén completos.

### 31.1 Arquitectura aislada del piloto

```text
iPad (Safari / app instalada) ──HTTPS──> https://<fichador-piloto>
                                            │
                                            └──HTTPS──> https://<backend-piloto>/api
Admin RRHH piloto ────────────HTTPS──> https://<admin-piloto> ──HTTPS──┘
                                                              │
                                        PostgreSQL piloto <───┤
                                        Storage piloto <──────┘
```

Los cinco recursos son independientes de producción: backend de una sola
instancia, sitio estático del fichador, sitio estático del admin, DB y storage.
No hay configuración versionada de hosting para backend ni admin; deben
crearse/configurarse manualmente. El fichador sí tiene `fichador/netlify.toml`
con build, SPA fallback y deploy previews/branch deploys apagados.

URLs pendientes de asignación:

| Recurso | URL/origen a completar |
|---|---|
| Backend | `https://<backend-piloto>`; API `https://<backend-piloto>/api` |
| Fichador | `https://<fichador-piloto>` |
| Admin | `https://<admin-piloto>` |

### 31.2 Gates manuales antes de desplegar

- [ ] Elegir proveedor/región y **una sola instancia** de backend. Más de una
  requiere antes un store compartido para todos los rate limits (§25.3).
- [ ] Crear DB piloto, distinta de producción, con backup/snapshot previo.
- [ ] Crear storage piloto privado, distinto del de producción.
- [ ] Crear los dos sitios estáticos separados (`frontend/` y `fichador/`).
- [ ] Asignar las tres URLs HTTPS estables; no usar preview URLs.
- [ ] Configurar secretos sólo en los paneles de cada servicio.
- [ ] Verificar CI verde para el SHA exacto que se despliega.
- [ ] Verificar migraciones de la DB piloto antes de iniciar el backend.
- [ ] Construir el fichador con su `VITE_API_URL` final y comprobar `_headers`.
- [ ] Medir `TRUST_PROXY_HOPS` (§31.7); es bloqueante para F12-B.
- [ ] Desactivar la sonda de IP y hacer el smoke test previo al iPad.

### 31.3 Variables del backend piloto

No se registran valores reales en este documento.

| Grupo | Variables | Política para piloto |
|---|---|---|
| Obligatorias sin default útil | `DATABASE_URL`, `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET` | DB piloto y secretos aleatorios exclusivos del piloto (mínimo 16 caracteres por schema; usar mayor entropía). Nunca reutilizar producción |
| Entorno explícito | `NODE_ENV=production`, `APP_ENV=staging`, `PORT` si el proveedor no lo inyecta, `API_PREFIX=/api`, `TZ=America/Argentina/Cordoba` | No depender de defaults de desarrollo |
| CORS | `CORS_ORIGIN=https://<admin-piloto>,https://<fichador-piloto>` | Sólo origins, sin path, barra final ni wildcard |
| Proxy | `TRUST_PROXY_HOPS=<medido>`, `CLIENT_IP_DIAGNOSTICS_ENABLED=false` | La sonda se habilita sólo durante la medición |
| Auth | `JWT_ACCESS_EXPIRES_IN=15m`, `JWT_REFRESH_EXPIRES_IN=7d` | Defaults aceptables; confirmar política del piloto |
| Rate limits | `RATE_LIMIT_WINDOW_MS=900000`, `RATE_LIMIT_MAX=300`, `LOGIN_RATE_LIMIT_WINDOW_MS=900000`, `LOGIN_RATE_LIMIT_MAX=10`, `REFRESH_RATE_LIMIT_WINDOW_MS=900000`, `REFRESH_RATE_LIMIT_MAX=30`, `CLOCK_RATE_LIMIT_WINDOW_MS=300000`, `CLOCK_RATE_LIMIT_MAX=30`, `CLOCK_IP_RATE_LIMIT_MAX=300` | Defaults aceptables para una instancia; observar 429 durante el piloto |
| Fichada | `CLOCK_PUNCH_COOLDOWN_SECONDS=60`, `CLOCK_ATTEMPT_PROCESSING_TTL_MS=60000`, `CLOCK_ATTEMPT_RETENTION_DAYS=30`, `CLOCK_ATTEMPT_MAINTENANCE_INTERVAL_MS=60000` | Defaults aprobados; no usar cooldown 0 en el piloto |
| Jobs | `AUTOMATIC_JOBS_ENABLED` y variables de inactividad/catch-up | Decidir conscientemente. Si la DB piloto contiene datos compartidos de staging, revisar impacto de jobs antes de usar `true`; no dejar dos backends ejecutándolos sobre la misma DB |
| Observabilidad | `PERFORMANCE_LOGGING_ENABLED=true`, `PERFORMANCE_LOGGING_SAMPLE_RATE=1`, `PERFORMANCE_LOG_INCLUDE_QUERY_METRICS=true`, umbrales `1000/3000` ms | Recomendado durante piloto controlado; revisar volumen y sanitización |
| Storage | `PUNCH_PHOTO_STORAGE_PROVIDER` más credenciales del provider elegido | Debe apuntar sólo al storage piloto (§31.6) |
| Migraciones | `DIRECT_URL` si el proveedor la necesita para `prisma migrate status/deploy` | Opcional y secreta; no usar contra producción |

No definir `CLOCK_DEVICE_TOKEN` ni `JSON_BODY_LIMIT`: están retiradas. No
ejecutar el demo seed ni configurar credenciales demo reales.

### 31.4 Variables de los sitios estáticos

**Fichador:** `VITE_API_URL=https://<backend-piloto>/api` es obligatoria en el
hosting y el build falla si no es HTTPS. `VITE_APP_VERSION` es opcional pero
recomendable (SHA corto o versión del piloto) para verla en RRHH.
`FICHADOR_E2E_FAKE_FACE` es sólo una variable de proceso de Playwright: no se
define en el sitio. `VITE_CLOCK_DEVICE_TOKEN` está prohibida y hace fallar el
build.

**Admin:** `VITE_API_URL=https://<backend-piloto>/api` y
`VITE_DEMO_MODE=false`. No definir `VITE_DEMO_*` en el deploy. El repo no trae
configuración de hosting/headers del admin: es un gate manual de
infraestructura, no un cambio requerido por el fichador.

### 31.5 CORS, HTTPS y CSP

- `CORS_ORIGIN` contiene exactamente los origins HTTPS del admin y fichador.
- `cors` refleja los headers del preflight; los tests existentes cubren
  `Authorization: ClockDevice ...`. El admin usa Bearer/refresh en body y
  `credentials: true` sigue habilitado.
- Backend, admin y fichador deben responder por HTTPS con certificados
  válidos. HTTP/localhost no cuenta como evidencia del piloto.
- El build genera `dist/_headers`. Verificar en la respuesta real del
  fichador `Content-Security-Policy` (no Report-Only), HSTS,
  `Permissions-Policy: camera=(self)` y `connect-src` con exactamente el
  origin del backend piloto.
- No agregar wildcard, `unsafe-inline`, `unsafe-eval` ni origins de terceros.

### 31.6 DB y storage

**DB:** usar una DB piloto/staging, nunca producción. Antes del deploy:

1. guardar backup/snapshot e identificar host y nombre sin pegarlos en logs;
2. ejecutar `npx prisma migrate status` apuntando explícitamente a esa DB;
3. comparar `_prisma_migrations` con `backend/prisma/migrations` y resolver
   cualquier drift antes de escribir;
4. confirmar que están las migraciones de `ClockPunchAttempt`, `ClockDevice`,
   `deviceId` y ubicación vigente del dispositivo;
5. documentar migraciones adicionales provenientes de `development`. El
   antecedente de §26.1 registra dos en staging; no se asume que siga igual;
6. no generar migraciones. F11.1 no cambió schema.

**Storage:** `local` no es aceptable en un host efímero. Para el piloto se
prefiere Google Drive porque el flujo de fichadas ya fue validado allí en
staging; requiere `PUNCH_PHOTO_STORAGE_PROVIDER=google_drive`,
`GOOGLE_DRIVE_ENABLED=true`, root folder y service account exclusivos del
piloto. Alternativamente puede elegirse Cloudinary autenticado, pero debe
validarse primero upload, descarga y borrado reales con una cuenta piloto.
Confirmar carpeta/bucket privado, permisos mínimos, cuota, retención y que
foto original y thumbnail creen dos `StorageFile` vinculados. Probar cleanup
con un rechazo controlado antes del iPad, sin usar storage productivo.

> **Superseded (2026-10-16):** para public staging, el primary de las fotos es
> Neon Object Storage de staging (`PUNCH_PHOTO_STORAGE_PROVIDER=neon_object_storage`)
> con copia asíncrona a Google Drive de prueba (`StorageArchiveJob`). Desde
> F12-PERF-3 cada fichada crea un solo `StorageFile` (el thumbnail se valida
> pero ya no se guarda). Ver [PUBLIC_STAGING_PLAN.md](PUBLIC_STAGING_PLAN.md) §5 y §13.

### 31.7 Medición obligatoria de `TRUST_PROXY_HOPS`

No hace falta un endpoint nuevo: existe `GET /api/health/client-ip`, apagado
por default, limitado y sin credenciales ni cookies.

1. Desplegar el backend piloto con `TRUST_PROXY_HOPS=0` y
   `CLIENT_IP_DIAGNOSTICS_ENABLED=true`.
2. Desde una red cuya IP pública pueda verificarse, pedir
   `GET https://<backend-piloto>/api/health/client-ip` y guardar `ip`,
   `remoteAddress`, `xForwardedFor`, cantidad/orden de entradas y headers del
   proveedor/CDN.
3. Repetir desde una segunda salida real (por ejemplo datos móviles) para
   distinguir cliente y proxies estables.
4. Repetir enviando a propósito un valor falso a la izquierda de
   `X-Forwarded-For`. El valor elegido finalmente nunca debe convertir esa
   entrada controlada por el cliente en `req.ip`.
5. Contar desde la derecha sólo los proxies realmente controlados por la
   plataforma entre el socket y el cliente. Configurar ese número exacto
   (0–5), reiniciar y repetir ambos orígenes más el intento de spoofing.
6. PASS: `req.ip` coincide con cada cliente real, cambia entre ambas redes y
   no coincide con la entrada falsa; `remoteAddress`/cadena explican todos los
   saltos. Si no, ajustar y repetir; nunca probar valores al azar en piloto.
7. Fijar el valor verificado, poner
   `CLIENT_IP_DIAGNOSTICS_ENABLED=false`, reiniciar y confirmar 404 en la
   sonda. Repetir la medición si se agrega o retira CDN/proxy.

### 31.8 Smoke test previo y observabilidad

> **Superseded (2026-10-16):** el smoke y las señales vigentes están en
> [PUBLIC_STAGING_PLAN.md](PUBLIC_STAGING_PLAN.md) §14 y §15. Lo de abajo
> menciona el thumbnail y sus logs (`CLOCK_PHOTO_THUMBNAIL_*`), que ya no
> existen, y no incluye `clock_punch_timing`, `clock_punch_query_budget`,
> `CLOCK_POSTPROCESS_*` ni `STORAGE_ARCHIVE_*`.

Antes del iPad, con un legajo exclusivamente de prueba o persona autorizada:

- health 200 y `appEnv=staging`;
- login RRHH real, listado de dispositivos y resolución de pairing;
- registro PENDING → aprobación → ACTIVE → heartbeat/ONLINE;
- búsqueda, status, IN, cooldown, OUT y consulta de recovery por el mismo
  `requestId`;
- una sola fichada/auditoría por intención; response guardado en COMPLETED;
- original y thumbnail en storage piloto; descarga protegida y cleanup;
- revocar el dispositivo de smoke test al terminar, sin borrar historia.

Logs/mediciones existentes a observar:

| Señal | Evidencia |
|---|---|
| HTTP, heartbeat, auth/recovery, 401/403/409/429/5xx | log JSON de request: ruta sanitizada, status, duración, requestId y queries |
| Fichada | `CLOCK_PHOTO_PUNCH_TOTAL_TIMING` y `CLOCK_PHOTO_PUNCH_PHASE_TIMING` |
| Storage | `CLOCK_PHOTO_STORAGE_TIMING`, `CLOCK_PHOTO_THUMBNAIL_TIMING` y errores `CLOCK_*STORAGE*`/`CLOCK_PHOTO_THUMBNAIL_FAILED` |
| Attempt | 201 + fila `COMPLETED`; `CLOCK_ATTEMPT_FAILED` o `CLOCK_PUNCH_POST_COMMIT_STEP_FAILED` en error |
| Device | `lastSeenAt`, `lastIp`, `lastAppVersion`, estado ONLINE/OFFLINE y `CLOCK_DEVICE_PRESENCE_UPDATE_FAILED` |
| Auditoría | un `AuditLog` por fichada, activación y revocación |
| CSP/cámara/red | consola remota de Safari y mensajes de la PWA, sin agregar telemetría todavía |

Nunca registrar foto/base64, thumbnail, `Authorization`, secreto del device,
hashes, JWT, pairing hash ni URLs/credenciales de DB/storage.

### 31.9 Checklist de iPad para F12-B

Registrar cada fila como `PASS`, `FAIL`, `OBSERVAR` o `NO PROBADO`, con fecha,
iPad/iPadOS, versión desplegada y evidencia breve.

| Área | Escenario | Criterio PASS |
|---|---|---|
| Instalación | Abrir HTTPS en Safari, Agregar a inicio y abrir el ícono | Modo standalone, sin barra de Safari y sin errores CSP |
| Enrolamiento | Configurar desde el ícono, pairing RRHH, ACTIVE | Credencial sólo en la app instalada; heartbeat y panel “En línea” |
| Cámara | Permiso inicial, captura válida y foto congelada | Preview fluida; al confirmar se apagan tracks y queda la captura |
| Cámara | Permiso denegado/bloqueado | Mensaje accionable, sin request ni fichada |
| Background | Cambiar de app antes de confirmar y volver | Cámara apagada; no reabre sola; la próxima intención usa requestId nuevo |
| Wake Lock | Visible, background/foreground, batería/corriente | Se mantiene cuando iPadOS lo permite y se readquiere al volver; cualquier limitación se marca OBSERVAR |
| IN | Ingreso real controlado | Hora del servidor, una fichada, audit y attempt COMPLETED |
| Cooldown | Nueva intención dentro de 60 s | 409 con cuenta regresiva; no duplica |
| OUT | Salida luego del cooldown | Cierra la misma jornada y genera horas/tramos esperados |
| Recovery | Interrumpir la respuesta sin cambiar la intención | Consulta/reenvío conserva el mismo requestId y nunca duplica |
| PWA | Reload y actualización mientras está idle/ocupada | SW activo; actualización sólo idle; no interrumpe cámara/envío/aviso |
| Offline | Carga previa online, luego sin red | Shell y detector abren; fichada bloqueada claramente; al volver la red recupera |
| Persistencia | Cerrar/reabrir y reiniciar iPad | Mantiene credencial. Si iOS limpia storage: OBSERVAR, reenrolar y documentar |
| Orientación | Portrait y landscape | Sin overflow, solapamiento ni controles inaccesibles |
| Acceso guiado | Activar, bloquear/salir y volver | Reduce salidas accidentales; documentar que no es control de seguridad |
| RRHH | Presencia, nombre/ubicación, fichada en Asistencia | Dispositivo y actor técnico correctos, sin DNI completo en el kiosco (desde §32: DNI completo y sin legajo en el kiosco) |

Una fila crítica de fichada, duplicación, seguridad, storage, CSP o recovery en
`FAIL` bloquea el piloto. `OBSERVAR` sólo se admite para comportamiento
best-effort/plataforma (Wake Lock o persistencia iOS) con workaround operativo
documentado. `NO PROBADO` nunca permite cerrar F12.

### 31.10 Rollback y cierre de F12-A

Rollback del piloto, en orden:

1. revocar el `ClockDevice` desde RRHH (bloqueo server-side inmediato);
2. despublicar/proteger el sitio del fichador o retirar su acceso, sin borrar
   historia ni reutilizar el origin para otro entorno;
3. detener la instancia del backend piloto si el problema es general;
4. conservar DB, `AuditLog`, attempts, fichadas y `StorageFile` para análisis;
5. rotar secretos/credenciales sólo si hay sospecha de exposición;
6. restaurar desde snapshot únicamente ante corrupción confirmada y con plan
   revisado; nunca como limpieza rutinaria.

**Bloqueos actuales para F12-B:** faltan crear/asignar manualmente backend,
admin, fichador, DB y storage aislados; completar URLs y secretos; verificar
migraciones/drift; medir `TRUST_PROXY_HOPS`; confirmar headers/CORS reales;
elegir el legajo/persona autorizada y el iPad/iPadOS. Ninguno requiere hoy un
cambio de código. El próximo paso es crear esos recursos manualmente, llenar
la checklist de gates y ejecutar el smoke test previo; recién después se
agenda la prueba física de §31.9.

## 32. Identificación por DNI completo en el fichador (2026-11-17)

**Decisión.** Reemplaza la política F0 (legajo + últimos 3 dígitos del DNI,
`dniSuffix`). El fichador identifica a la persona como:

```text
Gomez Ana          ← "Apellido Nombre" (en la búsqueda: "Gomez, Ana")
DNI 30123456       ← DNI completo
```

y nunca muestra el legajo. El legajo sigue existiendo y usándose internamente
(auditoría, nombres de fotos, storage, Drive); esta etapa sólo deja de
exponerlo en el fichador.

**Contrato.** Las cuatro rutas operativas de `/api/clock/*` devuelven el
empleado como `{ id, dni, firstName, lastName, name }`. `legajo` y `dniSuffix`
salen del contrato; `clockDniSuffix()` se eliminó. Un intento guardado con un
contrato anterior se proyecta al vigente al leerse (`dni: null` si no guardó
el DNI completo; el kiosco sólo usa el nombre del resultado). Detalle en
`docs/BACKEND_API_CONTRACTS.md` → "Fichador (`clock`, F7)".

**Búsqueda.** Nombre, apellido, "nombre apellido" en cualquier orden o DNI;
sólo `ACTIVO`, mínimo 2 caracteres, máximo 12 resultados, nunca por legajo.
`Employee.dni` es texto libre sin normalizar al guardar (puede estar como
"32.401.118"), así que un término numérico se compara contra el DNI **sin
separadores**: `regexp_replace(dni, '[^0-9]', '', 'g') LIKE '%<dígitos>%'`, en
SQL parametrizado y sin modificar el dato guardado. Así "32", "324", "3240",
"32401", "32401118" y "32.401.118" encuentran tanto "32.401.118" como
"32401118" (la versión anterior comparaba variantes del término y no
encontraba el comienzo de un DNI guardado con puntos). Rendimiento medido en
PostgreSQL local con 20.000 empleados: peor caso (8 dígitos sin coincidencia,
recorre la tabla) ≈ 3,8 ms, menor que la búsqueda por nombre ya existente
(`ILIKE '%…%'`, ≈ 8,7 ms); con coincidencias, el índice
`(status, lastName, firstName)` corta en 12 filas (≈ 0,1 ms). No se agrega
índice: `LIKE '%…%'` no usa B-tree y un índice de expresión trigram exigiría
`pg_trgm` y una migración; reevaluar si el padrón supera ~100.000 legajos.
El mínimo es único para nombre,
apellido y DNI: 2 caracteres (`CLOCK_SEARCH_MIN_LENGTH`), y la búsqueda es
progresiva mientras se escribe (debounce de 250 ms; una respuesta vieja nunca
pisa a la vigente). La primera versión de §32 exigía 4 dígitos para el DNI; se
unificó en 2 a pedido del usuario el mismo día.

**Límite de solicitudes (análisis, sin cambios aplicados).** Las cuatro rutas
operativas comparten UN cupo por dispositivo (`CLOCK_RATE_LIMIT_MAX` = 30 cada
5 min). Medido contra un backend real: escribir un DNI de 8 dígitos a ritmo
normal (≈ 320 ms por tecla, más que el debounce de 250 ms) dispara 7 búsquedas;
con la consulta de estado son 8–9 solicitudes por persona antes de fichar. A la
tercera persona dentro de la misma ventana, `POST /clock/status` respondió
`429` con `Retry-After` ≈ 230 s: **las búsquedas pueden bloquear fichadas
legítimas** en un cambio de turno. Además, el limitador global de la API
(`RATE_LIMIT_MAX` = 300 cada 15 min por IP) también cuenta las rutas del
fichador. Propuesta pendiente de aprobación: cupos separados por dispositivo
para búsqueda y para estado/fichada/intentos, de modo que agotar la búsqueda
nunca impida fichar; ver el informe de la etapa. **Aplicado en §33.**

**Riesgo de enumeración (aceptado).** Desde 2 caracteres un dispositivo
`ACTIVE` puede listar hasta 12 empleados activos con su DNI completo por
consulta. Bajar el DNI de 4 a 2 dígitos no abre una puerta nueva: 2 letras de
nombre o apellido ya devolvían el DNI completo de hasta 12 personas. Lo que
acota una enumeración sistemática es: credencial individual revocable,
límite por dispositivo (`CLOCK_RATE_LIMIT_MAX`, 30 cada 5 min por defecto,
compartido con estado y fichada), límite por IP y el máximo de 12 resultados.
**No resuelto:** no hay cupo de búsquedas separado ni alerta por patrones de
enumeración, y quien tenga acceso al equipo (o extraiga su credencial) podría
recorrer el padrón activo en algunas horas. La respuesta operativa es revocar
el `ClockDevice`.

**Pantallas del fichador.** Búsqueda (label/aria "Buscar por nombre, apellido
o DNI", placeholder "Nombre, apellido o DNI"; cada resultado "Apellido,
Nombre" + "DNI <completo>" con los dígitos coincidentes resaltados), empleado
seleccionado ("Apellido Nombre" + "DNI <completo>"), visor de cámara
("Apellido Nombre · DNI <completo>") y pantalla de éxito ("Apellido Nombre",
sin DNI: es una confirmación breve, no una identificación). Ninguna muestra
el legajo.

**Seguridad y privacidad.** El DNI completo pasa a ser visible en el
dispositivo de fichada. Se mantiene sin cambios: `/api/clock/*` exige un
`ClockDevice` `ACTIVE` autenticado individualmente, ninguna ruta se volvió
pública, los límites por IP y por dispositivo siguen igual, guards y flujo de
fichada no cambian. El DNI no se agrega a logs, telemetría (`clock_punch_timing`
no lleva datos de la persona), `localStorage`/IndexedDB, nombres de fotos,
rutas de Drive ni URLs, salvo el texto `search` que la búsqueda ya usaba: el
request logger descarta el query string y la descripción de auditoría de un
`403` redacta `search=` a `search=:texto` (`describeRequestPath`). El intento
persistido (`ClockPunchAttempt.response`, con retención limitada) guarda el
mismo resultado público, por lo que incluye el DNI completo.

**Despliegue.** Publicar primero el fichador y después el backend: el fichador
nuevo tolera la respuesta vieja (sin `dni` oculta la línea del DNI), pero un
fichador viejo con el backend nuevo mostraría "Legajo undefined" hasta que el
service worker actualice la PWA.

**Verificación.** Tests de repositorio (búsqueda por nombre, apellido, nombre +
apellido, DNI completo, con puntos, fragmentos de 2, 3 y 4 dígitos, INACTIVO, DNI de otro, sin
legajo) y de servicio (contrato de búsqueda, estado, fichada e intentos
guardados F0/pre-F0); Vitest del fichador (identidad, búsqueda por DNI,
label); Playwright (búsqueda por DNI, sin legajo, sin desborde en 320x568,
390x844, 844x390, 1366x768 y 1920x1080, DNI ausente de consola y
almacenamiento); PWA (CSP y offline shell).

## 33. Capacidad simultánea: cupos por operación, buscador y pruebas de carga (2026-11-17)

Objetivo: fichadas simultáneas en oficinas y establecimientos reales, con 30
personas en 5 minutos en la primera oficina y 100 en 5 minutos como capacidad
general, en equipos con IP pública compartida o propia. Sin cambios de schema,
de reglas de asistencia, de autenticación `ClockDevice`, de idempotencia, de
cooldown ni de transacciones. Sin cambios del pool de PostgreSQL ni de
timeouts: las pruebas no mostraron espera de conexión (`transaction_acquire`
p95 < 1 ms localmente).

### 33.1 Qué limitaba

- Las cuatro rutas operativas compartían **un** cupo por dispositivo de 30
  cada 5 minutos: con el debounce de 250 ms, buscar consumía casi todo el cupo
  y `POST /clock/status` respondía `429` (§32).
- El limitador global de la API (300 cada 15 minutos por IP) también contaba
  el fichador, el heartbeat y el uso administrativo de la misma red.
- El tope por IP de las rutas del fichador (300 cada 5 minutos) contaba todo
  el tráfico de la red, legítimo o no.
- El `429` era texto plano, sin código ni `retryAfterSeconds` (CORS no expone
  `Retry-After`): el fichador no podía distinguir causas ni informar la espera.

Línea de base medida contra el código anterior (`base30`, §33.5): 30 personas
en fila frente a 1 equipo → **8 fichadas**, 139 respuestas `429`, 21 personas
no llegaron a encontrarse en el buscador y 1 recibió `429` en la jornada.

### 33.2 Cupos

Única fuente: `backend/src/modules/clock/clockRateLimits.ts`. Valores por
defecto en `config/env.ts` (rangos validados; documentados en
`.env.example` y `DEVOPS_DEPLOYMENT_STANDARDS.md`). Capas de cada ruta de
dispositivo, en orden:

| Capa | Clave | Valor | Justificación |
|---|---|---|---|
| Tope por IP antes de autenticar (`CLOCK_IP_RATE_LIMIT_MAX`) | IP | 300 / 5 min | Cuenta **sólo** solicitudes sin credencial ya verificada (ausente, mal formada, inventada, o la primera de un equipo tras un reinicio). Acota los lookups de credenciales inventadas; el tráfico de equipos verificados lo acotan sus cupos, así que ni 200 fichadas detrás de una IP (899 solicitudes medidas) ni una inundación sin credencial bloquean a un equipo verificado |
| Credenciales rechazadas (`CLOCK_AUTH_FAILURE_RATE_LIMIT_MAX`) | IP + huella de la credencial | 10 / 15 min | Cuenta sólo `401` de `requireClockDevice` ya ocurridos (no los `401` de negocio ni requests en curso). Un equipo mal configurado se bloquea a sí mismo; los vecinos de la IP presentan otra credencial |
| Búsqueda (`CLOCK_SEARCH_RATE_LIMIT_MAX`, `CLOCK_SEARCH_HOURLY_RATE_LIMIT_MAX`) | dispositivo | 450 / 5 min y 1800 / h | Un equipo atiende ≤ ~33 personas cada 5 min (medido: 30 en fila en 274 s). Peor caso legítimo ≈ 13 consultas por persona (tecleo de 300 ms por letra, apellido frecuente que siempre devuelve 12, nombre completo): 33 × 13 ≈ 430. Por hora, 4 ventanas al máximo |
| Jornada (`CLOCK_STATUS_RATE_LIMIT_MAX`) | dispositivo | 100 / 5 min | 40 personas × 2 (consulta + refresco) + margen |
| Fichada (`CLOCK_PUNCH_RATE_LIMIT_MAX`) | dispositivo | 60 / 5 min | 40 personas; con red mala cada fichada tarda ~45 s y el ritmo cae a ~7 (con 3 reenvíos ≈ 28) |
| Intentos (`CLOCK_ATTEMPT_RATE_LIMIT_MAX`) | dispositivo | 120 / 5 min | ~7 recuperaciones completas × 14 consultas |
| Heartbeat / estado del enrolamiento / mantenimiento | dispositivo | 10 / 60 / 10 por 15 min y 30 | Sin cambios salvo el estado: antes 120 / 5 min **por IP** (3 tablets pendientes detrás de una red lo agotaban), ahora 60 / 5 min por dispositivo |

- **Limitador global:** las seis rutas exactas `GET /clock/employees`,
  `POST /clock/status`, `POST /clock/photo-punch`,
  `GET /clock/attempts/:requestId`, `POST /clock/heartbeat` y
  `GET /clock/device/status` no cuentan (`isExemptFromGlobalRateLimit`, por
  método y path exactos). Las variantes (otras mayúsculas, barra final,
  `HEAD`), las rutas desconocidas bajo `/api/clock/*`, el enrolamiento, el
  mantenimiento y todo el admin siguen contando. `clockRateLimits.test.ts`
  verifica sobre la app real que cada ruta exenta tiene sus capas propias.
- **Credencial verificada:** conjunto en memoria de huellas (SHA-256 truncado
  del header, nunca el secreto) que pasaron `requireClockDevice` con un estado
  permitido en los últimos 10 minutos; cualquier `401` o `403` la borra, así
  que un equipo revocado vuelve a contar desde su primer `403`.
- **Memoria del proceso:** como antes (§30.10), todos los cupos viven en una
  instancia. Con más de una instancia hace falta un store compartido.

### 33.3 Buscador del fichador

`fichador/src/features/clock/employeeSearchCache.ts`, sólo en memoria (sin
`localStorage`, `sessionStorage` ni IndexedDB), vigente 60 s y vaciado al
volver al inicio o al cambiar de persona. Sin respuesta conocida con certeza
consulta al backend como antes. Se reutiliza:

1. la misma consulta para el backend: mismos dígitos de DNI ("33" = "33." =
   "3-3"), o el mismo nombre ASCII sin distinguir mayúsculas;
2. una consulta más específica que una respuesta **completa** (menos de 12)
   del mismo tipo: DNI cuyos dígitos contienen a los anteriores (en cualquier
   posición), o nombre que contiene al anterior. Se filtra con la regla del
   backend (nombre, apellido, cada palabra; DNI sin separadores) y en su orden.

Equivalencia exacta con `ILIKE`: el filtrado sólo se aplica si la consulta es
ASCII sin comodines (`%`, `_`, `\`) y los nombres candidatos tienen sólo ASCII
o letras latinas acentuadas habituales; fuera de eso, al backend. Supuesto: la
base no usa una configuración regional turca (en `en_US`, `C.UTF-8` o ICU,
`A-Z → a-z` es igual que en JavaScript). Paridad medida contra el backend
real (escenario `parity`): 5376 consultas, 57 030 pares, 17 284 resueltos en
memoria, **0 diferencias** (nombres con tildes, ñ, ü, apóstrofos, guiones,
compuestos, mayúsculas, NFD y signo Kelvin; DNI con puntos, espacios, guiones
y subcadenas).

Efecto medido: con nombres frecuentes cada respuesta llega a 12 y no se puede
reutilizar, así que el ahorro real está en el DNI y en las repeticiones
(en el navegador: "33.333.333" hizo 2 consultas en lugar de 8). La corrección
del problema la dan los cupos separados, no el caché. El debounce de 250 ms se
mantiene: subirlo sumaría demora visible y los cupos ya contemplan el peor
caso de tecleo.

### 33.4 `429` y mensajes

`429` con `Retry-After` y body `{ error: { code, message, retryAfterSeconds } }`
(contrato en `BACKEND_API_CONTRACTS.md`). El fichador distingue búsqueda
("Se hicieron muchas búsquedas seguidas en este equipo. Esperá N y volvé a
buscar."), cupo del equipo, red y credencial rechazada, siempre con la espera
y, salvo la búsqueda, "Si se repite, avisá a RRHH". Nunca reintenta solo: un
`429` en `photo-punch` es definitivo (la fichada no se procesó). El backend
registra el primer rechazo de cada clave y ventana como `RATE_LIMITED` (código,
patrón de ruta, dispositivo, e IP sólo en las capas previas a autenticar),
nunca la búsqueda ni el `requestId`.

### 33.5 Pruebas de carga

`backend/scripts/clock-load/run.mts` (cómo correrlo en su encabezado). Sólo
PostgreSQL local `clock_load*`, empleados y dispositivos sintéticos
(`LOAD-*`, `PAR-*`), backend lanzado aislado (sin `.env`, fotos en un
directorio temporal, sin Object Storage ni Neon, sólo el worker del
post-proceso) y kioscos virtuales con el recorrido del cliente real: tecleo
de 150-350 ms por letra con el caché real del fichador, jornada, cámara de 2 a
3,5 s, fichada con foto única de ~100 KB, recuperación con el mismo
`requestId`, pantalla de éxito de 3,5 s y heartbeat por minuto. Cada escenario
corre en tiempo real (5 min) con equipos e IPs propios y después verifica en la
base: una fichada por intento confirmado, ningún duplicado, a lo sumo una
jornada abierta por persona, cada foto con el hash enviado y del empleado
correcto, sin archivos ni filas huérfanas, intentos sin `PROCESSING` y
post-proceso drenado.

Resultados **locales** (MacBook, PostgreSQL 18 local, disco local; los
escenarios de volumen corrieron con búsqueda 300/1200, antes de subirla a
450/1800, sin ningún `429`):

| Escenario | Confirmadas | En ≤ 5 min | 429 | 5xx | Duplicados | Fotos OK | Fichada p50/p95/p99 (ms) | Búsquedas por persona | Solicitudes de la IP más cargada | Conexiones PG máx. | RSS máx. (MB) |
|---|---|---|---|---|---|---|---|---|---|---|---|
| base30 (código anterior) | 8/30 | 8 | 139 | 0 | 0 | 8 | 20.6/51/51 | 5.07 | 173 | 2 | 177.5 |
| s30_1dev (1 equipo) | 30/30 | 30 | 0 | 0 | 0 | 30 | 16.6/55.7/75 | 2.03 | 126 | 8 | 144.2 |
| s30_3dev (3 equipos, 1 IP) | 30/30 | 30 | 0 | 0 | 0 | 30 | 16.6/37.7/56.1 | 1.8 | 120 | 9 | 115.1 |
| s30_legacy (sin caché) | 30/30 | 29 | 0 | 0 | 0 | 30 | 16.4/54.9/55.1 | 1.73 | 117 | 9 | 110.4 |
| s30_keystroke (1 consulta por tecla) | 30/30 | 30 | 0 | 0 | 0 | 30 | 17.4/39.6/68 | 2.8 | 149 | 9 | 108.6 |
| s100_dist (10 equipos, 10 IP) | 100/100 | 100 | 0 | 0 | 0 | 100 | 19.7/25.1/41.6 | 1.9 | 49 | 10 | 117.4 |
| s100_1ip (10 equipos, 1 IP) | 100/100 | 100 | 0 | 0 | 0 | 100 | 18.7/24.9/27.7 | 1.9 | 440 | 10 | 118 |
| s100_2ip (10 equipos, 2 IP) | 100/100 | 100 | 0 | 0 | 0 | 100 | 18.1/24.7/33.5 | 2.25 | 240 | 9 | 123.2 |
| s150 (15 equipos, 3 IP) | 150/150 | 150 | 0 | 0 | 0 | 150 | 17.7/26.1/57.6 | 2.06 | 248 | 10 | 158.9 |
| s200_1ip (20 equipos, 1 IP) | 200/200 | 200 | 0 | 0 | 0 | 200 | 23.5/39.4/68.3 | 2.04 | 899 | 13 | 225.3 |
| s200_dist (20 equipos, 20 IP) | 200/200 | 200 | 0 | 0 | 0 | 200 | 23.1/34.5/64.3 | 1.94 | 53 | 13 | 225.3 |

En todos: CPU media del backend ≤ 3,5 %, `transaction_acquire` p95 < 1 ms,
10 consultas SQL por ingreso y ~25 por salida, post-proceso drenado en < 0,5 s.

Escenarios funcionales y de abuso (`special`, con los cupos finales):

- dispositivo revocado: `403 CLOCK_DEVICE_REVOKED` en búsqueda, jornada,
  fichada y heartbeat; 0 fichadas;
- mismo `requestId`: el reenvío idéntico devuelve el mismo resultado y uno con
  otro payload `409 CLOCK_IDEMPOTENCY_KEY_REUSED`; 11 fichadas para 11 intentos;
- timeout del cliente (corte entre 2 y 120 ms): 10/10 confirmadas, 4 por
  recuperación del intento, 10 fichadas en la base;
- mismo empleado desde dos equipos a la vez (20 personas): 20 éxitos, 20
  `409 CLOCK_PUNCH_COOLDOWN`, ninguna persona con dos fichadas;
- ráfaga de 60 fichadas simultáneas detrás de una IP: 60/60, p99 108 ms, fotos
  íntegras;
- búsquedas abusivas: 450 `200` y luego `429 CLOCK_SEARCH_RATE_LIMITED`; la
  jornada y la fichada de ese equipo siguen funcionando;
- credencial mal configurada: 10 × `401` y luego `429 CLOCK_AUTH_RATE_LIMITED`;
  el vecino de la misma IP sigue con `200`;
- inundación sin credencial desde una IP: 299 × `401` y luego
  `429 CLOCK_NETWORK_RATE_LIMITED`; el equipo verificado de esa red sigue con
  `200`, uno nunca verificado en esa red queda bloqueado hasta verificar desde
  otra o que venza la ventana.

Navegador real (Chromium contra el backend aislado, 390x844 y 1366x768): nombre
compuesto, DNI con puntos, salida con foto, cooldown de negocio, `429` de
búsqueda con su mensaje, bloqueo por revocación, sin errores de consola ni
desborde horizontal.

### 33.6 Hallazgos de las pruebas

- `express-rate-limit` con `skipSuccessfulRequests` cuenta cada request **en
  curso**: la primera versión del cupo de credenciales devolvió `429` a un
  equipo legítimo con 20 requests simultáneas. Se reemplazó por un contador
  propio que sólo suma rechazos ocurridos (regresión en `clockRateLimits.test.ts`).
- Con un único equipo, 30 personas en fila tardan 4,5-5 min (≈ 9 s por persona
  con tecleo y cámara ágiles): el límite es físico, no del backend. Para la
  primera oficina se recomiendan **2 o más equipos**.
- `ILIKE` distingue tildes: "Perez" no encuentra "Pérez" (comportamiento
  previo, fuera de este alcance; pendiente de decisión de producto).
- Riesgo de enumeración: con una credencial válida, 450 búsquedas en ≈ 0,9 s
  listan 629 de 640 personas sintéticas; con el cupo anterior las mismas
  búsquedas tomaban ≈ 75 min. Ningún cupo protege el padrón de un dispositivo
  comprometido; los controles son la credencial individual revocable, el
  equipo en un lugar supervisado y el registro `RATE_LIMITED` (ver
  `SECURITY_STANDARDS.md`).

### 33.7 Pendiente antes de producción (staging, con autorización)

- Medir `TRUST_PROXY_HOPS` en Render (§18.5). Con el valor por defecto `0`,
  todo el tráfico comparte la IP del proxy: el tope previo a autenticar y el
  global agrupan a todos los clientes. **Bloquea el piloto.**
- Revisar en Render que no queden definidos `CLOCK_IP_RATE_LIMIT_MAX` con un
  valor viejo ni `CLOCK_RATE_LIMIT_MAX` (ya no se lee).
- Medir latencia Render ↔ Neon (≈ 10-25 consultas secuenciales por fichada),
  `connection_limit`/`pool_timeout` efectivos de `DATABASE_URL` (por parámetro,
  sin exponer la URL) y el tamaño de la instancia.
- Medir la subida real a Neon Object Storage (timeout 5 s) bajo concurrencia.
- Repetir una carga reducida (30 y 100 en 5 min) contra un backend de staging
  con base y storage aislados, nunca con datos ni storage de producción.
