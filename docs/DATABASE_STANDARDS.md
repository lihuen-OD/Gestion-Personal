# Database Standards

## Objective

Design databases that are consistent, reliable, auditable and prepared for real business use.

## General rules

- Use clear table and field names.
- Avoid ambiguous fields.
- Avoid unnecessary duplication.
- Use relations correctly.
- Use constraints.
- Use indexes for frequent searches.
- Use migrations.
- Avoid destructive changes without explicit approval.
- Consider audit/history for important data.
- Consider soft delete for important records.
- Keep data integrity in the database, not only in code.

## Modeling checklist

Before adding a table or field:
- Does this data already exist?
- Is this an entity or an attribute?
- Is it required or optional?
- Does it need uniqueness?
- Does it need a relation?
- Does it need history?
- Does it need soft delete?
- Does it need an index?
- Will it be used in reports?
- Who can read or modify it?

## Employee must never be physically deleted (added 2026-08-14, Etapa 1 / Bloque 3)

`Employee` is the root of years of legal/payroll-relevant history: labor movements, field/block history, time entries, work shifts, attendance punches, novelties, documents, monthly closures, shift assignments/alerts, double-hour rules, and clock-punch attempts all reference it.

- **Deactivation ("baja") is the only supported way to remove an employee from active use.** It is a status change (`LaborMovement` of type `BAJA` → `Employee.status = INACTIVO`), never a row deletion. There is no `DELETE /employees/:id` route and no `employeesRepository`/`employeesService` `delete`/`remove` method — do not add one without a separate, explicit decision (this was deliberately scoped out of the current schema-hardening pass).
- As of migration `20260814120000_restrict_employee_cascades` (backend/prisma/migrations), every foreign key that pointed at `Employee` with `onDelete: Cascade` was changed to `onDelete: Restrict`. If any code ever calls `prisma.employee.delete()` while related rows exist (which is effectively always, for a real employee), Postgres will reject it instead of silently cascading the delete through the employee's entire history.
- `StorageFile.employeeId` remains `onDelete: SetNull` (files can outlive the employee reference) and `User.employeeId` remains as-is — neither was in scope for this change.
- Regression guard: `backend/src/modules/employees/employees.noHardDelete.test.ts` asserts there is no `DELETE` route on `/employees` and no `delete`/`remove` method on the repository or service. If you need a real "purge" capability in the future (e.g. GDPR-style erasure), treat it as its own reviewed feature — do not just relax these constraints.

## Dates and instants: TIMESTAMPTZ vs DATE, single shared helper (added 2026-08-18)

The schema draws a deliberate line between "something that happened at a specific moment" and "a calendar day/period," and every date-producing module must reuse the same helper instead of computing Argentina-local dates by hand.

- **Real instants** (a clock punch, a `WorkShift`'s `createdAt`/`updatedAt`, `approvedAt`/`rejectedAt`, etc.) are stored as `TIMESTAMPTZ(3)`. Postgres keeps these as absolute UTC instants; there is no ambiguity about what timezone they were written in.
- **Calendar-only fields** (a `Novelty`'s `fromDate`/`toDate`, a `TimeEntry.date`, a monthly closure `period`) are stored with `@db.Date` — they represent a day, not a moment, and must not carry a time-of-day or timezone component.
- `backend/src/shared/datetime/argentinaTime.ts` is the single shared helper for every Argentina-aware date/time calculation (current date/time in `America/Argentina/Cordoba`, day boundaries, formatting). Do not call `new Date()` + manual offset math, `toLocaleDateString` with an implicit timezone, or write a second helper in a module — import this one. If you find a module that still does its own date math, consolidate it into this helper rather than adding a fourth implementation.
- The backend process also sets `TZ=America/Argentina/Cordoba` (see `docs/DEVOPS_DEPLOYMENT_STANDARDS.md`) as defense-in-depth, but code must not rely on the process timezone instead of the explicit helper — the helper is authoritative even if `TZ` is ever misconfigured in some environment.

## Organizational structure: model in effect (updated 2026-10-09)

The reorganization in `docs/decisions/ORG_LOCATION_REORGANIZATION.md` is **implemented**: code through M2 (`20261009150000_org_location_contract_m2`), applied to `development` on 2026-10-09 (`docs/decisions/A8_M2_PREPARATION.md` §12.15). Production and demo are not migrated.

### Model in effect

- Two independent trees, each active node with exactly **one required parent**:
  - **Organization:** `Company → BusinessUnit → Sector → Area` (`BusinessUnit.companyId`, `Sector.businessUnitId`, `Area.sectorId`).
  - **Locations:** `Province → Zone → Establishment → EstablishmentUnit` (`Zone.provinceId`, `Establishment.zoneId`, `EstablishmentUnit.establishmentId`). `Zone.provinceId` is nullable only for zones created before provinces (pending reload, never inferred). An establishment has no company: legal ownership of a place is not the organizational scope of a position.
  - **Work-location coverage:** `EmployeeWorkLocationEstablishment.coverage` is explicit (`ESTABLISHMENT` = whole establishment, `UNITS` = only the rows in `EmployeeWorkLocationUnit`); an empty unit list never means "all". The composite FK `(unitId, establishmentId) → EstablishmentUnit(id, establishmentId)` guarantees in the database that an assigned unit belongs to the assigned establishment (`ON DELETE/UPDATE RESTRICT`).
  - **Controlled deletion (`backend/src/shared/deletion`):** deleting structure, positions, special-hour rules or hour concepts goes through a backend preview + token-confirmed execution in one transaction (audit inside). Nodes referenced by history are **archived** (`archivedAt`, one-way; `Province`, `Zone`, `CostCenter` gained the column in `20261013120000_archive_province_zone_cost_center`), never deleted; archived `Sector`/`Area`/`Establishment` rows are detached from their parent per the M2 shape CHECKs. People's data changes from today through the normal history mechanisms. A `DoubleHourRule` scope is never nulled: its target is archived and the rule is flagged for review.
- Position scope: `PositionOrgScope` (see "Position" below). Employee work locations: `EmployeeWorkLocation` (+ `EmployeeWorkLocationEstablishment`). Labor history over time: `EmployeePositionPeriod`, `EmployeeCostCenterPeriod`, `EmployeeEmployerPeriod(+Company)` and `EmployeeLegacySectorPeriod` (evidence of the retired employee sector).
- `Employee.sectorId`, `User.sectorId` and `ClockDevice.sectorId` were **dropped** by M2. A `ClockDevice` location is `establishmentId`.
- An employee's companies come from the M:N `EmployeeCompany` (employer company + `isPrimary`), not from the tree.
- **Legacy columns kept only as the shape of archived rows (D-B2, no purge):** `Sector.areaId`, `Area.establishmentId`, `Establishment.companyId/businessUnitId`, `Position.sectorId` and `@@unique([companyId, code])`. Row CHECKs (`*_archive_shape_check`, not modeled by Prisma) enforce archived ⇒ no new parent, active ⇒ new parent. Do not add readers or writers of these columns for active rows, and do not add a second parent FK.
- A sector's legacy/new classification is the persisted `Sector.isLegacy` (A8-3), never re-derived from a current parent (ADR §20, hallazgo 1).
- New parent FKs and the history FKs use `onDelete: Restrict`; `DoubleHourRule.companyId/sectorId/costCenterId/positionId` are `RESTRICT`. `EmployeeCompany.companyId`, `PositionSalaryCategory` and the `CostCenter*` joins remain `CASCADE`.
- Multi-parent relations are not introduced without a proven business need. `CostCenter` remains the only approved many-to-many against the structure (against both trees). Do not "simplify" it into a singular FK.

### Rules for data changes on these models

- Schema changes follow staged expand/contract migrations applied per environment (`prisma migrate deploy` cannot pick a single pending migration).
- Never use `CASCADE` or `SET NULL` as a cleanup shortcut.
- For a `DoubleHourRule`, `NULL` scope means "no restriction". Never free a reference by setting its scope to `NULL`, and never delete the rule to free it. Both widen or erase special-hour history. See the ADR §6 for the only valid treatments.
- Any destructive data operation needs explicit authorization, a verified restorable backup and a gated transactional script with in-transaction conservation checks. It never deletes or re-keys employees or touches person-related records outside the authorized scope. Production and demo are out of scope.

### Catalog archive: `archivedAt` vs `isLegacy` vs `status` (added 2026-10-09, A8-1)

Migration `20261008150000_org_catalog_archive_classification` (additive; applied to `development` on 2026-10-09) adds `archivedAt TIMESTAMPTZ NULL` (no default) to `Company`, `BusinessUnit`, `Establishment`, `Area`, `Sector` and `Position`, and persists `isLegacy` on `Area` and `Establishment` (as A8-3 did for `Sector`). Spec: `docs/decisions/A8_M2_PREPARATION.md` §12.

- Three separate axes, never derived from each other:
  - `archivedAt IS NOT NULL` = archived: an old-model row kept only because history references it. Frozen, one-way, excluded from every active listing/selector, never the target of a new relation.
  - `isLegacy` = origin (old vs. new model). Set at creation, never re-derived from the current parent.
  - `status` = operational state. `INACTIVO` is still a live, editable, reactivable node.
- Single writer: only the cleanup transaction (`backend/scripts/org-reorg-cleanup.ts`) sets `archivedAt`, for exactly the plan's `retained` set, with an `AuditLog` row per record. No API input, service or endpoint writes or clears it; only the controlled restore (`org-reorg-restore.ts`) reverts it, together with the whole cleanup, before M2.
- No purge during this transition (D-B2): archived rows and their old-model parent columns stay as-is.
- Archived rows keep occupying their unique codes (no code reuse). New establishments are unique by `(zoneId, code)` among non-archived rows.
- History tables, the special-hour engine and labor periods always resolve by ID; they never reject or rewrite a reference to an archived row.

## Position: salary categories and organizational scope (updated 2026-10-07)

`Position` previously stored denormalized location text (`areaDepartment`, `sectorName`, `businessUnitName`, `establishmentName`, and their plural/array variants) and a `salaryRangeCategories` array, in parallel with real relations. These legacy fields have been removed from the schema (migration `20260818090000_drop_position_legacy_fields`). `Position.areaId` was removed as vestigial at the same time.

- `PositionSalaryCategory` (a join table against `SalaryCategory`) is the only source of a position's salary category/categories. A position can have more than one. There is no single "suggested category" scalar field on `Position`.
- A position's location is its organizational **scope**, `PositionOrgScope` (implemented). `Position.sectorId` survives only as the shape of archived positions.
  - A position has one or more nodes of the Organization tree.
  - A selected node covers its descendants, computed on read and never materialized.
  - Ancestor/descendant pairs are rejected as redundant.
  - Zones and establishments are never part of a position's scope.
  - All occupants of a position share exactly its scope. People with the same role but different scopes need different positions.
- Do not reintroduce any denormalized name/array field on `Position`, and do not copy a position's scope into editable employee fields.

## Authorship fields: real FK to User, never Cascade from User (added 2026-08-18)

Fields that record who performed an action (`createdByUserId`, `updatedByUserId`, `approvedByUserId`, `rejectedByUserId`, `reviewedByUserId`, `resolvedByUserId`, `uploadedByUserId`, `assignedByUserId`, `disabledByUserId`, etc.) are real, optional foreign keys to `User`, not bare unlinked ID columns.

- Every authorship FK uses `onDelete: SetNull`. A `User` row can be deactivated/removed without being blocked by, or silently destroying, historical records that reference it — the FK is set to null and the historical row survives.
- Never use `onDelete: Cascade` from `User` to a historical/audit-relevant record. Deleting a user must not delete the history of what they did.
- `AuditParameter.createdBy`/`updatedBy` are a special case: they were renamed to `createdByUserId`/`updatedByUserId` (real FK) plus new `createdByUserName`/`updatedByUserName` text snapshot fields. Pre-existing rows whose original value was the literal string `"Sistema"` were backfilled with `createdByUserId`/`updatedByUserId = null` and `createdByUserName`/`updatedByUserName = "Sistema"` — the snapshot preserves that label without inventing a fake user.
- When you need to show "who did this" in a UI list without an extra join (e.g. a table of hundreds of rows), prefer adding a text snapshot column (like `AuditParameter` above) over loosening the FK's `onDelete` behavior.

## Constraints

Use constraints for:
- required relationships
- uniqueness
- valid enum/status values
- non-null required fields
- referential integrity

Hand-written `CHECK` constraints (added 2026-11-13, `20261113180000_add_novelty_coverage_engine`): PostgreSQL treats a CHECK that evaluates to `NULL` as satisfied. Any expression over nullable columns (`col BETWEEN 1 AND 1440`, `cardinality(arr)`, `arr <@ ARRAY[...]`) must be guarded with `IS NOT NULL`/`COALESCE`, or the whole expression wrapped in `COALESCE((...), false)`. Test each CHECK with the NULL case, not only with wrong values: the first version of that migration accepted a fixed-minutes novelty type with no minutes.

Case-insensitive uniqueness (added 2026-11-19, `20261119120000_add_shift_groups`): Prisma's `@unique` is case-sensitive in PostgreSQL, so it is not a second line of defense for a "unique regardless of case" business rule. Add a hand-written unique index on `lower(col)` in the migration (Prisma does not model expression indexes and does not compare them in `migrate diff`; document it in a comment on the model), keep `@unique` if Prisma needs the exact key, normalize whitespace in the app and enforce the same shape with a CHECK so whitespace variants cannot bypass the index. Validate duplicates in the service with the same semantics as `lower()` — not `mode: "insensitive"`, which can compile to `ILIKE` and treat `_`, `%` and `\` as pattern characters — and map `P2002` to the domain 409.

Uniqueness that treats NULL as a value (added 2026-11-21, `20261121090000_attendance_incident_block_key`): a unique key with a nullable column where "one row with NULL" must also be unique (e.g. one day-level incident per employee and date, plus one per shift block). Prisma does not model `NULLS NOT DISTINCT` and would compare or regenerate the index as a plain `@@unique`, so use a hand-written unique **expression** index with `COALESCE(col, <sentinel that can never be a real value>)` (e.g. `'-infinity'::timestamptz`) — Prisma ignores expression indexes in `migrate diff`, and `createMany({ skipDuplicates: true })` (`ON CONFLICT DO NOTHING` without target) honors it. Drop the old `@@unique` from the schema, document the index in a comment on the model, and never use `findUnique`/`upsert` on that uniqueness: insert with `createMany({ skipDuplicates })` and read/update by fields or id. On a table with data, create the new unique index before dropping the old one, with pre- and post-condition checks in the migration.

## Indexes

Consider indexes for:
- foreign keys
- frequent filters
- search fields
- date ranges
- status fields
- user ownership fields
- report filters

Do not add indexes blindly. Every index has write/storage cost.

## Migrations

Migrations should:
- be reviewed before deploy
- avoid data loss
- include backfill strategy when needed
- be reversible when possible
- be documented if risky

History rules, enforced by the CI `database` job (`docs/GIT_WORKFLOW.md` §5.2):
- a migration that already exists on the target branch is never edited, renamed or deleted — a correction is a new migration;
- a new migration folder is `<14-digit timestamp>_<snake_case_name>`, contains `migration.sql`, and sorts after the latest migration of the target branch;
- the full history must replay on a clean PostgreSQL and produce exactly `schema.prisma` (`prisma migrate diff --exit-code` empty). The only bootstrap allowed is the `HC-NORMAL` seed row that `20260824170000_normalize_hour_concepts` requires; a new migration must never depend on seed or environment-specific data.

Applying migrations to a database with existing data (shared environments and production; added 2026-11-25, R4.9D.4):
- take a data-preservation inventory before and after with `backend/scripts/db/migration-inventory.ts` (`snapshot` → apply → `snapshot` → `compare`). It runs read-only, stores only counts and md5 aggregates (no row values), and `compare` must report every pre-existing table identical (columns the migration adds are excluded and must stay NULL), no previous migration altered, dropped tables empty beforehand and the new structure present. Any unexplained difference fails the change;
- rehearse first on a disposable copy that keeps the same data (a Neon child branch or a restored dump), never on the shared branch;
- review `_prisma_migrations.checksum` against the sha256 of each repository `migration.sql` (`migration-inventory.ts checksums`). `migrate deploy` does not detect a migration that was applied from a different version of its file. Known case (B1, SHIFT_ROTATION_AUDIT_PLAN.md §25.20): Neon `development` applied other versions of `20260826120000_special_hour_rules_scope_calendar_priority` and `20261002120000_add_hour_concept_work_treatment`. Production must be checked and any mismatch explained before deploying; applied migrations are still never edited.

Hand-written rollbacks (`backend/prisma/rollbacks/*.down.sql`, added 2026-10-09):
- run in one transaction and lock the affected tables before checking anything;
- **abort without changes** when dropping a column or table would lose information that cannot be re-derived — e.g. any history row (`20261008090000`), any archived row, or a persisted classification that differs from the criterion the previous code would re-derive (`20261008150000`);
- say in their header what SQL cannot check (code that must be reverted first). `prisma migrate resolve --rolled-back` only applies to a **failed** migration (P3012): to revert a successfully applied one, the rollback deletes its own row from `_prisma_migrations` inside its transaction (pattern of `20261009150000_org_location_contract_m2`, `20261120180000` and `20261121090000`), so `prisma migrate status` shows it pending again. Older rollback headers that still cite `resolve --rolled-back` for applied migrations are inaccurate. Data that a rollback refuses to drop is reverted through its controlled procedure, never by forcing the rollback.

## Audit and history

Use audit/history when:
- changing employee/user/business-critical data
- changing permissions
- changing financial values
- deleting important records
- changing statuses
- performing admin actions

Audit should capture:
- who changed it
- what changed
- previous value
- new value
- when it changed
- reason if applicable

## ClockDevice: identidad persistente del fichador (F4, 2026-10-06)

`ClockDevice` representa la identidad individual y revocable de cada equipo de
fichada. F4 deja listo el modelo persistente; la autenticación por dispositivo
todavía no está activa y el token compartido legacy continúa temporalmente.

- Estados exactos: `PENDING`, `ACTIVE`, `REVOKED`. `REVOKED` es terminal; un
  nuevo enrolamiento crea otro registro.
- Los secretos futuros son 256 bits aleatorios. Nunca se persisten en claro:
  `tokenHash` guarda SHA-256 y es único. La comparación futura usa
  `crypto.timingSafeEqual` sobre hashes. No se usa bcrypt/argon2 porque el
  secreto tiene alta entropía y no es una contraseña humana.
- El código de pairing tampoco se persiste en claro: sólo
  `pairingCodeHash` (SHA-256, unique) y su vencimiento. Ningún DTO público
  devuelve el hash.
- `sectorId` es metadata opcional, no un límite de autorización. Usa
  `onDelete: SetNull`: eliminar un sector conserva el dispositivo y su
  historia, pero lo deja sin ubicación. En el modelo objetivo (no
  implementado, `docs/decisions/ORG_LOCATION_REORGANIZATION.md`) esta
  ubicación pasa a `establishmentId?` del árbol de Ubicaciones, con el mismo
  carácter de metadata y sin restringir fichadas.
- `activatedByUserId` y `revokedByUserId` son autoría opcional con
  `onDelete: SetNull`.
- `AttendancePunch.deviceId` y `ClockPunchAttempt.deviceId` son FKs nullable
  con `onDelete: Restrict`. La historia anterior a F4 permanece en `NULL` y no
  se inventan dispositivos históricos.
- `AttendancePunch.kioskId` permanece temporalmente como columna legacy. F4 no
  la elimina ni la completa.
- F4 no cambia `AttendancePunch.source`; `WorkShiftSource.KIOSK` empezará a
  usarse cuando se implemente el flujo autenticado posterior.

La migración de F4 aborta antes de crear estructura si detecta cualquier
`AttendancePunch.deviceId` o `AttendancePunch.kioskId` histórico no nulo. Es
aditiva: no contiene inserts, backfills ni actualizaciones de `source`.

### Ciclo de vida operativo (F5)

F5 usa el modelo existente sin otra migración. El registro crea exclusivamente
un `ClockDevice(PENDING)`; nunca crea/backfillea fichadas ni intentos. La
activación es una transición condicional y atómica que exige el hash del código
vigente, asigna nombre/sector/autor y limpia `pairingCodeHash` y
`pairingExpiresAt`. Sólo `ACTIVE` puede pasar a `REVOKED`; `REVOKED` es terminal.
El único hard delete permitido es un `PENDING` sin `AttendancePunch` ni
`ClockPunchAttempt`. Desde F6 las fichadas e intentos nuevos guardan
`deviceId` del dispositivo autenticado (el histórico sigue en `NULL`).

### Fichadas de kiosco y cooldown (F7, sin migración)

- Las fichadas nuevas que entran por `/api/clock/*` se guardan con
  `WorkShiftSource.KIOSK`. El alias legacy `/time-entries/clock/*`, que
  escribía `PUBLIC_CLOCK_PHOTO`, se retiró en F11 sin migración:
  `PUBLIC_CLOCK_PHOTO` sigue siendo un valor válido del enum para la
  historia. No hay backfill: `ADMIN`, `PORTAL_DNI` y los `PUBLIC_CLOCK_PHOTO`
  existentes no cambian.
- `AttendancePunch.kioskId` sigue en el schema (F11 lo dejó diferido): no
  tiene lectores ni escritores y en staging está en `NULL` en todas las
  fichadas. Retirarlo es una migración con guarda (abortar si hubiera algún
  valor) que necesita autorización propia (plan §30.8).
- Semántica de `source` (F7.1, válida para todos los caminos):
  `AttendancePunch.source` = canal de esa fichada; `WorkShift.source` = canal
  que originó la jornada (nunca se reescribe al cerrarla); `TimeEntry.source`
  = `WorkShift.source` de la jornada que produjo esas horas. Cierre por
  fichada o manual de RRHH, expiración automática, rollover y reparación de
  horas normales aplican la misma regla.
- El cooldown entre fichadas distintas del mismo empleado no agrega columnas
  ni índices: lee la última `AttendancePunch` no `RECHAZADA` con el índice
  existente `(employeeId, timestamp)` (Index Scan Backward, verificado con
  `EXPLAIN` en staging). La concurrencia se resuelve con un advisory lock de
  transacción por empleado (`clock-punch:<employeeId>`, no bloqueante), tomado
  como primera sentencia de la transacción de escritura y antes de los locks
  de cierre (`closure:<employeeId>:<period>`), en un orden fijo.
- `ClockPunchAttempt` no tiene columna de canal: el canal queda en la fichada
  (`source`) y el rechazo por cooldown en `errorCode = CLOCK_PUNCH_COOLDOWN`.
- `ClockPunchAttempt.response` (F7.1): en un `COMPLETED` es el resultado
  público; en un `FAILED` sólo guarda metadata pública del error que no tiene
  columna propia, hoy `{ "error": { "retryAfterSeconds": N } }`, para que el
  reintento del mismo `requestId` y `GET attempts` reproduzcan el error
  original. Allowlist explícita (`clockAttemptErrorMeta.ts`): nunca
  `AppError.details` ni datos internos. Sin migración.
- `AuditLog` tampoco cambia: el dispositivo como actor técnico va en
  `after.actorClockDeviceId` (metadata) con `userId = NULL`.

### Operación de dispositivos (F9, sin migración)

- **Presencia.** `lastSeenAt`, `lastIp`, `lastUserAgent` y `lastAppVersion`
  (columnas que ya existían) se escriben con la actividad autenticada: un
  `UPDATE` condicional como máximo por minuto por equipo en rutas operativas y
  de mantenimiento (`touchIfStale`), y en cada `status`. Desde 2026-12 la PWA
  no envía heartbeat, así que un kiosco ocioso no escribe nada
  (`docs/decisions/DEVICE_IDLE_PRESENCE.md`). El heartbeat, conservado por compatibilidad, sigue
  condicionado a `status = 'ACTIVE'` en el mismo `WHERE`.
- **Sin conectividad.** No hay columna `online` ni conexión derivada:
  `lastSeenAt` es la última actividad autenticada. El índice
  `(status, lastSeenAt)` cubre el listado.
- **Edición.** Sólo toca `name` y `establishmentId` de un `PENDING` o
  `ACTIVE`. `REVOKED` sigue terminal y conserva su nombre, que Asistencia
  muestra como nombre actual del equipo (no hay snapshot por fichada).
- **Hard delete.** Además del borrado manual de F5, la limpieza automática
  borra `PENDING` abandonados con un criterio estricto:
  - nunca activados ni revocados;
  - con el código vencido;
  - creados y sin contacto hace más de 24 h;
  - sin `AttendancePunch` ni `ClockPunchAttempt`.

  Repite las condiciones en cada `DELETE` y deja auditado cada borrado. Nunca
  usa `CASCADE`; las FK de fichadas e intentos siguen `Restrict`.
- **Asistencia.** Lee `AttendancePunch.device.name` por la relación existente,
  en la misma consulta. No se duplica el nombre en `WorkShift` ni en
  `TimeEntry`.

### Acceso de mantenimiento (migración `20261026120000_add_clock_device_maintenance_access`)

Diseño: `docs/decisions/FICHADOR_MAINTENANCE_MODE.md`.

- **Columnas.** Cinco columnas aditivas en `ClockDevice`, sin tabla nueva:
  - `maintenanceCodeHash` y `maintenanceCodeExpiresAt`;
  - `maintenanceCodeFailedAttempts` (`DEFAULT 0`);
  - `maintenanceSessionHash` y `maintenanceSessionExpiresAt`.

  Los instantes son `TIMESTAMPTZ(3)`. Sólo se guardan hashes SHA-256, nunca
  el código ni el token.
- **Un código y una sesión por equipo**, como `pairingCodeHash`. Generar otro
  código reemplaza al anterior en la misma columna. La historia (quién lo
  generó, cuándo se usó y los rechazos) vive en `AuditLog`, con la entidad
  `ClockDeviceMaintenance`.
- **Reglas en el `WHERE`.** El consumo es un `UPDATE` condicionado a hash,
  vencimiento, intentos y `ACTIVE`; el intento fallido incrementa sólo contra
  un código vigente; la revocación limpia código y sesión en el mismo `UPDATE`
  que pasa a `REVOKED`.
- **CHECKs**, que Prisma no modela:
  - `ClockDevice_maintenance_code_shape_check` y
    `ClockDevice_maintenance_session_shape_check`: hash y vencimiento van
    juntos;
  - `ClockDevice_maintenance_active_only_check`: sólo un `ACTIVE` puede tener
    código o sesión.
- **Rollback.** `backend/prisma/rollbacks/20261026120000_add_clock_device_maintenance_access.down.sql`
  no aborta: las columnas sólo guardan estado efímero (5 y 10 minutos).
  Primero se revierte el código.
- **Dónde está aplicada.** Sólo en una base local desechable `clock_it*`. No
  está aplicada en `development`/staging, producción ni demo; en staging entra
  con el `prisma migrate deploy` del pre-deploy autorizado.
