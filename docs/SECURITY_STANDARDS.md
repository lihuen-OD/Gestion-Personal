# Security Standards

## Objective

Every system must be secure by default.

Security must be reviewed in every change that touches:
- authentication
- authorization
- users
- roles
- permissions
- files
- payments
- personal data
- business-critical data
- admin panels
- database access
- external integrations

## Golden rules

- Never trust the frontend.
- Validate on the backend.
- Enforce permissions on the backend.
- Never expose secrets.
- Never store plain passwords.
- Never log tokens or credentials.
- Never return sensitive fields unless required.
- Prefer deny-by-default.
- Fail safely.

## Authentication

Check:
- endpoints that require authentication are protected
- tokens are validated
- expired tokens are rejected
- password hashing is strong
- login errors do not leak unnecessary information
- sessions/tokens are stored safely

## Authorization

Check:
- roles are enforced server-side
- users can only access allowed resources
- admin endpoints are protected
- ownership is validated
- permissions are not only hidden in the UI

## Public clock endpoints (fichador)

The fichador has no user session, so its four operational routes are not behind `requireAuth`. Since F6 of the standalone fichador plan (`docs/decisions/FICHADOR_STANDALONE_PWA_PLAN.md`) each of them requires an individually authenticated **`ClockDevice` in status `ACTIVE`** (see "Clock device authentication" below). Since F7 they live under the device namespace `/api/clock/*` (module `clock`). The deprecated alias under `/api/time-entries/clock/*` that F7 kept for the F6 PWA was **retired in F11** (plan §30): its routes answer `404 ROUTE_NOT_FOUND` with or without a credential. These are the **only** operational routes reachable with a device credential:

| Route (`/api/clock/…`) | Purpose | Exposes |
|---|---|---|
| `GET /employees?search=` | Search `ACTIVO` employees by first name, last name or DNI (min 2 chars for names and DNI alike, `CLOCK_SEARCH_MIN_LENGTH`; max 12 results; never by legajo) | id, **full DNI**, first/last name (no legajo) |
| `POST /status` | Open shift of the selected employee | same employee label + open shift `{id, startAt}` |
| `POST /photo-punch` | Clock in/out **with photo**, idempotent by `requestId`, with per-employee cooldown | employee label, shift times/totals, segment labels |
| `GET /attempts/:requestId?employeeId=` | State of a punch attempt **of the same device** (network-failure recovery) | same as photo-punch |

Rules:
- guard order per route (plan §33, single source `backend/src/modules/clock/clockRateLimits.ts`): (1) a per-IP cap **before** authentication (`CLOCK_IP_RATE_LIMIT_MAX`) that counts only requests **without** a recently verified credential (missing, malformed, invented, or a device's first request after a restart), so it bounds database lookups for invented credentials while many verified kiosks behind one NAT, or someone flooding that network without a credential, never block the verified devices; (2) a rejected-credential guard keyed by IP **and** credential fingerprint (`CLOCK_AUTH_FAILURE_RATE_LIMIT_MAX` per 15 min, counts only completed `401` rejections from `requireClockDevice`, never in-flight or business `401`s), so a misconfigured device blocks only itself; (3) `requireClockDevice()`; (4) a per-device quota **per operation** keyed by the **already authenticated** device id (search 450/5 min + 1800/h, status 100, photo-punch 60, attempts 120, heartbeat 10, device status 60, maintenance 10/15 min and 30), so an invented device id never creates a bucket and search can never exhaust status, punch or recovery. "Recently verified" is an in-memory set of credential fingerprints (never the secret) that passed authentication with an allowed status in the last 10 minutes; any `401`/`403` removes the fingerprint. The six exact operational routes (`GET /clock/employees`, `POST /clock/status`, `POST /clock/photo-punch`, `GET /clock/attempts/:requestId`, `POST /clock/heartbeat`, `GET /clock/device/status`) are exempt from the global API limiter because they carry all four layers (tested); every other route, including unknown `/api/clock/*` paths, enrollment and maintenance, still counts there. Rejections are `429` with `Retry-After` and a JSON body `{ error: { code, message, retryAfterSeconds } }`, logged once per key and window as `RATE_LIMITED` (code, route pattern, device id, and IP only for pre-auth layers; never the query string or the requestId). `photo-punch` parses its body (up to 6 MiB) only **after** these guards (see "Request body limits"). The per-IP layer only works with a correct `TRUST_PROXY_HOPS` (see "Client IP behind proxies")
- the punch channel is decided by the server, never by the client: `/api/clock/*` records `source = KIOSK` (`PUBLIC_CLOCK_PHOTO` remains only as a historical value from the retired alias and the F6 fichador); a `source` or `deviceId` in the body is dropped by the schema. Historical punches are never rewritten
- **cooldown (F7)** is a business rule, not a rate limit: a different punch (new `requestId`) of the same employee within `CLOCK_PUNCH_COOLDOWN_SECONDS` of their last non-rejected `AttendancePunch` — from any device — gets `409 CLOCK_PUNCH_COOLDOWN`. It is measured with the server clock only. Idempotency runs first (a retry of the same `requestId` returns the stored result, never a cooldown). It is race-proof: the write transaction starts with a **non-blocking per-employee advisory lock** (`pg_try_advisory_xact_lock(hashtextextended('clock-punch:<employeeId>', 0))`) and only then reads the last punch, so two simultaneous punches of the same employee on two kiosks produce exactly one `AttendancePunch`; the loser fails immediately (no waiting, no global lock, other employees unaffected). The lock is always taken before the closure locks (D-5), so the lock order is fixed
- the `/clock` namespaces are closed: any other `/api/clock/*` path, and every `/time-entries/clock/*` path (including the four routes of the alias retired in F11), answers `404 ROUTE_NOT_FOUND` with or without a credential and never falls through to `requireAuth` or the `/:id` routes. **There is no photo-less punch path** — `POST /clock/in`, `/clock/out`, `/clock/status-by-dni`, `/clock/in-by-dni` and `/clock/out-by-dni` were removed in F0 (they let anyone clock any employee in/out by id or DNI)
- **full DNI on the kiosk (plan §32, replaces the F0 `legajo` + `dniSuffix` policy):** the employee label is `{ id, dni, firstName, lastName, name }`, and the fichador shows the person as "Apellido Nombre" + "DNI <full>". This is a deliberate decision: the routes still require an individually authenticated `ClockDevice` `ACTIVE`, no route became public, no rate limit was removed. The legajo is no longer sent to the fichador (it stays internal: audit, storage, Drive). The DNI is never added to logs, telemetry, `localStorage`/IndexedDB, photo file names, Drive paths or URLs, except the `search` text the search endpoint already takes: the request logger drops the query string and the `403` audit description (`describeRequestPath`) redacts `search=` to `search=:texto`. The stored punch attempt (`ClockPunchAttempt.response`, retention-limited) holds the same public result, so it now includes the full DNI. **Accepted enumeration risk:** an active device can list up to 12 active employees with full DNI per search, from 2 characters (a name fragment or 2 DNI digits). Systematic enumeration is bounded by the per-device search quota (§33: 450 per 5 min and 1800 per hour, separate from status/punch); the device credential lives on the kiosk. Measured locally (plan §33): with a valid credential, 450 searches in ≈ 0.9 s already list 629 of 640 active synthetic employees, and the previous shared limit (30 per 5 min) allowed the same searches in ≈ 75 minutes, so neither quota is what protects the roster: the controls are the individual revocable credential, the device in a supervised place, active-only results, the 12-result cap and the `RATE_LIMITED` log of a device that exhausts its search quota (code `CLOCK_SEARCH_RATE_LIMITED` with its device id), which is the anomaly signal to watch. Revoking the `ClockDevice` is the response. The previously known issue (search sharing the device quota with status and photo-punch, plan §32) is fixed by §33. DNI matching ignores separators in SQL (`regexp_replace(dni, '[^0-9]', '', 'g')`), parameterized; the stored DNI is never rewritten
- CUIL, the legajo, enabled hour concepts and internal `TimeEntry`/`TimeSegment` rows never leave the backend through these routes; attempts stored with an earlier contract (before F0 or with `legajo` + `dniSuffix`) are projected to the current public shape when read back (`dni: null` when the stored result has no full DNI)
- **`faceValidationStatus` on the photo-punch endpoint is a client-reported result (MediaPipe running in the browser), not a server-side biometric verification.** The backend only checks that the client claims a valid detection — it never re-validates the uploaded photo against the employee's identity. Treat it as an anti-mistake UX signal, not a security control, until real server-side face matching is implemented
- idempotency is enforced via `ClockPunchAttempt.requestId` (unique); concurrent double ingress is also blocked at the database level by the partial unique index `WorkShift_one_open_per_employee` (mapped to a clean 409, not a 500)

### Clock device authentication (`ClockDevice`, F5 enrollment + F6 enforcement)

There is **no shared kiosk secret anymore**. The former `x-clock-device-token` header and the `CLOCK_DEVICE_TOKEN` / `VITE_CLOCK_DEVICE_TOKEN` variables were removed in F6: the header authenticates nothing (`401`), and the fichador build fails if the hosting still defines the retired variable. Compromising one iPad no longer compromises every kiosk.

Credential, the only accepted format: `Authorization: ClockDevice <uuid>.<base64url-secret>`. The secret is 32 random bytes (`randomBytes(32)`), returned once at registration and stored by the PWA in IndexedDB (never in Cache Storage: `/api` is never handled by the service worker). The database stores only its SHA-256 (`tokenHash`); verification hashes the presented secret and uses `timingSafeEqual`. bcrypt/argon2 are intentionally not used because this is a high-entropy random secret, not a human password.

**Local protection of the device secret (F11 evaluation, plan §30.8):** the secret stays as is. Wrapping it with a non-extractable `CryptoKey` kept in the same IndexedDB would be security theater: any code that can read IndexedDB in that origin can also call `decrypt` with the stored key. A real improvement needs a protocol change: a non-extractable private key that signs each request, with a public key registered at enrollment. It is deferred to its own stage after F12 device compatibility, using evidence from the selected hardware in public staging.

`requireClockDevice()` (`backend/src/modules/clock-devices/clockDeviceAuthentication.ts`) is the single middleware for every device route under `/api/clock/*`:
- malformed header, unknown id and wrong secret answer the same `401 CLOCK_DEVICE_INVALID_CREDENTIAL`; a well-formed id always performs the primary-key lookup and the hash comparison (against a dummy hash when the id does not exist), so the response never says which part failed
- valid credential in a non-allowed state: `403 CLOCK_DEVICE_REVOKED` or `403 CLOCK_DEVICE_NOT_ACTIVE`. Operational routes allow only `ACTIVE`; the enrollment routes (`/clock/device/status`, `/clock/device/pairing-code/refresh`) explicitly allow every state so a `PENDING` device can check its approval (automatically only during the bounded 10-minute pairing window) and a `REVOKED` one can learn it was revoked
- it attaches `req.clockDevice = { id, status, name }` and never `tokenHash`, `pairingCodeHash` or `req.user`. A JWT never opens a device route and a device credential never opens an admin route (both directions covered by `app.clockDeviceIsolation.test.ts`)
- cost: one indexed lookup by primary key plus a SHA-256 (~2 µs); no cache, so a revocation is effective on the very next request
- **A device's location (`ClockDevice.establishmentId`, Locations tree) is metadata, not authorization.** An `ACTIVE` device can search and punch any active employee, including employees outside its establishment; `ClockDevice.sectorId` was dropped by M2 of the org reorganization (`docs/decisions/ORG_LOCATION_REORGANIZATION.md`). Restricting a device to its location is an open business decision (plan §25.2); never assume location = permission.
- **Known debt — rate limits are in-memory per process** (`express-rate-limit` default store). With the single backend instance planned today the configured quotas are exact; with N instances each one keeps its own buckets, so the effective per-IP and per-device limits become N× the configured values, and every deploy/restart resets them. A shared store (e.g. Redis) is future hardening (plan §25.3), not implemented. **F11 decision (plan §30.9):** keep the in-memory store while the backend runs as a single instance; moving to more than one instance requires a shared store for every limiter (global, login/refresh, enrollment, clock per-IP/per-device, heartbeat) **before** scaling out. There is no shared infrastructure today, and Redis is not added just for this

Attribution: `AttendancePunch.deviceId` and `ClockPunchAttempt.deviceId` are written **only** from `req.clockDevice.id`; the request body cannot choose them, and the punch IP / user-agent come from the request (`req.ip`, `User-Agent`), never from the body. Historical rows keep `deviceId = NULL`; there is no backfill. `requestId` stays globally unique: an attempt can only be read (`GET …/attempts/:requestId`) or replayed (`POST …/photo-punch` with the same key) by the device that created it — another device, or a pre-F6 attempt without a device, gets the same `404` / `409 CLOCK_IDEMPOTENCY_KEY_REUSED` as an unknown key, never the stored result.

Technical actor in the audit trail (F7): a device is never turned into a `User`. The punch `AuditLog` (`CREATE WorkShift`) keeps `userId = NULL` (no human actor), names the device in the human description (`… desde el dispositivo de fichada "<nombre>" …`, never its UUID) and stores the technical actor only in metadata (`after.actorClockDeviceId`, plus `after.source`); the admin audit UI hides `*Id` keys. No hash, secret or pairing data is ever written. A device cannot forge another actor: the id and name come from `requireClockDevice`. Rejected punches (cooldown, open/closed shift, face validation) are traced by `ClockPunchAttempt` (`FAILED` + `errorCode` + `deviceId`), not by `AuditLog`, so a device cannot turn retries into audit spam.

Audit durability (F11): the punch `AuditLog` is written **inside the same transaction** that writes the punch and its shift (`auditService.registerWithin`), for entry, exit and the new entry after a missed exit. A confirmed punch therefore always has its audit row. If the audit insert fails, the punch is rolled back: the evidence is compensated and the attempt ends `FAILED` with `503 CLOCK_TEMPORARY_FAILURE`. A retry of the same `requestId` replays that result, and a new `requestId` punches from scratch, so there is never a duplicate punch or audit. Before F11 it was a deferred, unawaited write (500 ms `setTimeout`) that a crash could lose.

Presence: on operational and maintenance routes the middleware refreshes `lastSeenAt`, `lastIp`, `lastUserAgent` and `lastAppVersion` at most once per minute per device, conditionally and without blocking the response. `X-Clock-App-Version` is informative only and validated as a short version string; it never takes part in authentication.

Heartbeat (F9): `POST /api/clock/heartbeat`. Since `DEVICE_IDLE_PRESENCE` (`docs/decisions/DEVICE_IDLE_PRESENCE.md`) the PWA no longer sends it; the endpoint stays, unchanged, for kiosks still on an older version, and removing it is blocked until the whole fleet is verified (ADR §10).

- **Guards:** a per-IP limiter before authentication, `requireClockDevice()`
  (`ACTIVE` only; no JWT, no body identity), then a per-device limiter keyed
  by the authenticated id (10 / 5 min). Both are separate instances from the
  operational limiters, so presence never eats the punch quota.
- **Write:** IP, user-agent and version come from the request and the header;
  the body is never read. A single `UPDATE … WHERE status = 'ACTIVE'` keeps a
  device revoked mid-request from being marked as seen.
- **Response:** device id, name, status and establishment, plus `serverTime`.
  Never hashes, IP or user-agent.
- **No audit:** each ping is technical presence and writes no `AuditLog` row.
- **Not cached:** the service worker never caches it, like every other `/api`
  call.
- **No connectivity claim:** the derived `connectivity` field was removed.
  `lastSeenAt` is only the last authenticated activity; no screen states that
  a device is online.

Revocation without heartbeat (`DEVICE_IDLE_PRESENCE` §6): an idle `ACTIVE`
kiosk sends no requests, so a revocation takes effect on the device's **next
request**, not within a minute. Until then the revoked kiosk may keep showing
the clock, but it cannot search, read a shift, open or renew maintenance, or
record or recover a punch: every such request gets `403 CLOCK_DEVICE_REVOKED`
before any business logic (and, in `photo-punch`, before the photo is parsed),
and the PWA closes its session and blocks. Authorization is still checked
against PostgreSQL on every request; there is no authorization cache.
Transient failures (network, `502/503/504` without a `CLOCK_*` code, timeouts)
never close the session or clear the stored identity; only an explicit
`401/403` `CLOCK_DEVICE_*` does.

RRHH device management (F9): `PATCH /api/clock-devices/:id`.

- **Access:** `requireAuth` plus the RRHH role, like the rest of
  `/api/clock-devices`.
- **Body:** a `.strict()` schema that accepts only `name` and
  `establishmentId`. Status, credentials, timestamps and presence are
  rejected, so there is no mass assignment.
- **Edits:** a `REVOKED` device is not editable. Every real change writes an
  `UPDATE` audit row with before/after (name, establishment) and the RRHH
  user. No hashes, IP or user-agent are ever stored in it.
- **Stale `PENDING` cleanup:** automatic, system actor, audited. It deletes
  only never-activated devices with no punches and no attempts; the
  conditions are repeated in every `DELETE`, and the FKs stay `Restrict`.

Kiosk operation (F10, fichador only):

- **Captured photo:** lives only in memory, in the capture modal's state for
  that intent. It is never written to `localStorage`, IndexedDB, Cache
  Storage or files, and it is discarded when the modal closes. The camera is
  stopped as soon as the photo is captured, on cancel/close/unmount, on a lost
  credential and when the app goes to the background.
- **Browser vs installed app:** on iOS they do not share storage. The device
  credential is **never** carried between them: no secret in URLs, query
  strings, the clipboard or shared storage. The installed app enrolls as a new
  device and RRHH approves it.
- **Guided Access and Wake Lock:** these are usage aids. The app cannot
  enable or verify Guided Access. Neither replaces RRHH approval, device
  revocation or the device lock.

Logging: request logs never include headers; `/health/client-ip` never echoes `Authorization`; the presence-update failure log carries only the device id and the error message; `CLOCK_ATTEMPT_FAILED` carries request/employee/device ids, source and the error code, never the photo, the credential or the token hash. Body size and malformed-JSON errors are never logged (F11): the raw body could be a photo or a document. A rejected device request (`403`) is recorded by the global "Acceso denegado" audit rule like any other forbidden request; searches, status reads and attempt polling add no audit noise. A punch that is confirmed writes exactly one `AuditLog` row (see "Technical actor" above).

### Individual device enrollment (F5)

Pairing codes have 8 non-ambiguous characters, expire after 10 minutes and are
also stored only as SHA-256. Clear codes exist only in the register/refresh
response and PWA memory. Admin DTOs are allow-listed and never include either
hash or any secret. Registration, status, refresh and RRHH resolution have
separate rate limits; registration also caps concurrent pending requests.

Only Nivel 1 RRHH can list, resolve, activate, revoke or delete a pending
device. Activation/revocation/deletion are audited with human text. Public
registration deliberately does not create AuditLog rows to avoid an
unauthenticated audit-spam vector.

**Boundary:** since F6 the device state is enforced server-side on every punch route; the PWA lock screens for `PENDING`/`REVOKED` are UX on top of that control, not the control itself. The admin app has no fichador: since F11 it does not even have a `/fichador` route.

### Device maintenance access (fichador maintenance mode)

Design and threat model: `docs/decisions/FICHADOR_MAINTENANCE_MODE.md`. There is **no master PIN**: nothing in the code, in `VITE_*`, in browser storage, and nothing shared between devices.

- **Issuing.** A Nivel 1 RRHH user generates a code per `ACTIVE` device (`POST /api/clock-devices/:id/maintenance-code`).
  - The code is 6 digits from `crypto.randomInt`, expires after 5 minutes and is single use.
  - It is stored only as `SHA-256("clock-maintenance:<deviceId>:<code>")`, so it is bound to that device.
  - A new code replaces the previous one.
  - It is returned once with `Cache-Control: no-store` and is never logged or audited.
- **Redeeming.** The fichador redeems the code with its own device credential (`POST /api/clock/maintenance/session`, `ACTIVE` only).
  - Consumption is a single conditional `UPDATE`: hash, expiry, failed-attempt count and `ACTIVE`. Concurrent redemptions of one code yield exactly one session.
  - Unknown, expired, burned, already used and other-device codes all return the same `401 CLOCK_MAINTENANCE_CODE_INVALID`.
- **Brute force.**
  - A per-IP limiter runs before authentication.
  - Then 10 redemptions per 15 minutes per authenticated device.
  - 5 failed attempts burn the active code. That counter lives in the database, so it holds across instances, unlike the in-memory limiters.
- **Session.** It lasts 10 minutes and its token is 32 random bytes, stored only as SHA-256.
  - It travels in `X-Clock-Maintenance-Session` **in addition to** the device credential. It never replaces or modifies the device's durable `tokenHash`, and the device token is never treated as an administrative session.
  - Expiry is enforced by the server clock.
- **Revocation.** It clears the code and the session in the same `UPDATE`. `ClockDevice_maintenance_active_only_check` forbids maintenance state on a non-`ACTIVE` row, and every maintenance route requires `ACTIVE`, so a revoked device keeps no residual maintenance session.
- **Audit** (entity `ClockDeviceMaintenance`):
  - `CREATE`: issued, by the RRHH user;
  - `LOGIN`: redeemed, with the device as technical actor (`userId = NULL`);
  - `REJECT`: rejected, **only while a code is active** (at most 5 rows per issued code).
  - Rejections without an active code only produce the log `CLOCK_MAINTENANCE_CODE_REJECTED`, so a device cannot spam the audit trail.
- **Boundary.** The PWA maintenance screen is not an OS lock. Keeping people inside the fichador is the job of the OS kiosk mode (Android lock task / Apple Guided Access or Single App Mode / ChromeOS kiosk; see `docs/fichador-kiosk/`).

### Hosting headers of the fichador site

`fichador/scripts/hosting-headers.mjs` generates `dist/_headers`: `nosniff`, `strict-origin-when-cross-origin`, `X-Frame-Options: DENY`, HSTS, `Permissions-Policy` with the camera for its own origin only, and a CSP limited to `'self'` and the environment's API origin (since F3 MediaPipe and Inter are self-hosted; no `unsafe-inline`/`unsafe-eval`, only `'wasm-unsafe-eval'`, which MediaPipe needs to compile its WASM).

- **Enforced since F11** (it was Report-Only since F2). It is validated against the real build in Chromium: the app, the service worker and the real MediaPipe detector load with zero violations (`fichador/e2e/csp.pwa.ts`), and without `'wasm-unsafe-eval'` the detector fails. **Physical Safari/Chrome device coverage is not complete yet**: it belongs to F12 device compatibility in public staging, using only the hardware types ultimately selected.
- `securityHeaders()` is the single source for `_headers`, emitted by the Vite build plugin from its resolved environment. `vite preview` reads the built `_headers` security block (and refuses missing CSP), never recalculates it from the preview environment. `vite dev` keeps its existing behavior without hosting CSP (HMR and React Refresh use inline scripts); never weaken the production policy for dev.
- `connect-src` uses exactly the `VITE_API_URL` the bundle sees, including custom build modes. Netlify builds validate the resolved URL before emitting assets: HTTPS required; localhost/loopback, credentials and wildcard hosts rejected. Changing the preview environment cannot change the built API or its CSP; rebuild to change either.
- Never add `'unsafe-inline'`, `'unsafe-eval'`, wildcards or third-party origins; `scripts/hosting-headers.test.mjs` fails if they appear.
- The admin app has no hosting config in the repo yet, so its CSP is defined with its deploy. The backend API responses use `helmet()` defaults.

Details: plan §20.3 and §30.5.

## Request body limits (F11)

The JSON body is limited per route (`backend/src/shared/http/bodyLimits.ts`), never with one large global limit:

- **1 MiB** global parser for everything else (the largest legitimate normal body is ~100 KB).
- **`POST /api/clock/photo-punch`, 6 MiB** (schema maximum ~5.1 MB; real photos are under 100 KB in base64) and **`POST /api/employees/:id/documents`** and **`POST /api/novelties/with-document`, 36 MiB** (base64 of a 25 MiB file) skip the global parser and parse their own body **after** authentication and authorization, so an unauthenticated request never gets its body parsed.
- A declared `Content-Length` above the route limit is rejected with `413` before reading the body, and the connection is closed. Chunked bodies are bounded by each parser's own limit.
- body-parser errors map to `413 PAYLOAD_TOO_LARGE`, `400 INVALID_JSON` / `INVALID_REQUEST_BODY` and `415 UNSUPPORTED_MEDIA_TYPE`, never `500`, and they are **not logged** (the raw body could be a punch photo or a document).
- A new large-body route must be added to `largeBodyRoutes` **and** mount `jsonBody(limit)` after its guards; either one alone fails closed.

## Client IP behind proxies (`trust proxy`)

`req.ip` feeds rate limiting, `AuditLog.ipAddress` and `AttendancePunch.ipAddress`. Express trusts exactly `TRUST_PROXY_HOPS` proxy hops (`backend/src/shared/http/clientIp.ts`, applied first thing in `createApp()`):

- `0` (default) = do not trust `X-Forwarded-For`; `req.ip` is the socket address. This is the correct value for **direct local development**. Behind a proxy (e.g. the future backend deploy) it means **every client shares the proxy's IP** — one rate-limit bucket for everybody and the proxy's address in audit/punch records. Production logs a startup warning while it stays at 0
- `N` = the exact number of proxies between the client and Express. Entries a client prepends to `X-Forwarded-For` never become `req.ip`. **A value above the real count lets a client choose its IP**, so the value is measured, never guessed, and `true` is never used
- **measuring it is a prerequisite of the first real backend deploy** (and of any later proxy/CDN change in front of it). Do not take the value from external docs or examples (no assumed 1, 2 or 3). VS Code Dev Tunnels was only a temporary review tool and is not part of the deployment architecture: it is not measured or configured
- measure it in the deployed environment with `CLIENT_IP_DIAGNOSTICS_ENABLED=true` + `GET /api/health/client-ip` (own rate limit, returns only the caller's IP and proxy chain, never credentials), following the procedure in the plan's F0 section; turn the probe off afterwards
- nothing reads client IP headers manually; always use `req.ip`

## Input validation

Validate:
- required fields
- data types
- lengths
- formats
- enums
- dates
- numbers and ranges
- IDs
- file types
- file sizes

## Sensitive data

Never expose:
- passwords
- password hashes
- refresh tokens
- private tokens
- API keys
- database URLs
- SMTP credentials
- internal stack traces
- private environment variables

### PII por rol — estado y decisiones pendientes

- Nivel 3 no accede al legajo integral (los endpoints operativos que necesita devuelven datos redactados, ver `redactPiiForRole`). Desde la Etapa 15D.4 (`docs/decisions/DOCUMENT_CATEGORY_AUTHORIZATION_15D4.md`) ya NO está bloqueado por completo de `/api/documents` — puede ver/listar/descargar/subir sólo los documentos de categorías cuyo `viewRoles`/`uploadRoles` lo incluya explícitamente, y siempre dentro de su alcance por empleado (`employeeAccessWhere`). Por default (categorías no configuradas explícitamente para Nivel 3) el efecto práctico sigue siendo "sin acceso", igual que antes de esta etapa.
- Supervisión conserva PII completa por decisión actual. Un recorte posterior debe validar primero sus pantallas de gestión.
- La evidencia fotográfica de asistencia continúa disponible para Nivel 3 y queda pendiente de una decisión específica de producto y seguridad.

## CORS

Production CORS must:
- allow only known frontend origins
- avoid `*` when credentials are used
- be configured with environment variables
- be reviewed after deploy URL changes

## Upload security

For file uploads:
- validate MIME type
- validate extension
- validate size
- rename files safely
- avoid executable paths
- store outside source code when possible
- restrict access if files are private
- scan or sanitize when needed

## Database security

Check:
- ORM is used safely
- raw queries are parameterized
- users cannot access unauthorized records
- destructive operations require permission
- soft delete/audit is considered for important records

## Error security

Errors must not expose:
- stack traces in production
- SQL details
- internal file paths
- secrets
- tokens
- private server info

## Dependency security

Before adding dependencies:
- verify need
- prefer maintained libraries
- avoid abandoned packages
- check known vulnerabilities
- avoid huge dependencies for small tasks
