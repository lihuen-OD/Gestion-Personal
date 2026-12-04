# DevOps and Deployment Standards

## Objective

Make projects deployable, observable and stable in production.

## Performance and network plan

Before production deploy, review:

- `docs/PERFORMANCE_NETWORK_OPTIMIZATION_PLAN.md`

This plan defines how to measure endpoint latency, reduce network transfer, optimize database access, cache stable data and repeat the same process when new modules are added.

## Deployment checklist

Before deploy:
- build passes
- tests pass when available
- environment variables are configured
- database migrations are ready
- CORS is correct
- frontend points to correct backend
- backend connects to correct database
- logs do not expose secrets
- production error handling is enabled
- static files work if applicable

## Continuous Integration (CI)

### Where it lives

`.github/workflows/ci.yml` — four independent jobs, `backend`, `database`, `frontend` and `fichador`, run in parallel on every GitHub Actions run, plus `promotion-source` (PRs to `main` only) and the `ci-result` aggregate. The branch flow they protect (`feat/*`/`fix/*` → `development` → `main`), what runs on each event and which check to require in GitHub are in `docs/GIT_WORKFLOW.md`.

### When it runs

- Every push to `main` or `development`.
- Every pull request (against any base branch).
- Manually (`workflow_dispatch`).

In a pull request a new push cancels the previous run of that PR; pushes to `main`/`development` keep every run.

### What it validates

**`backend` job** (check name `Backend`, working directory `backend/`):
1. `npm ci` — install dependencies from the committed lockfile.
2. `npx prisma validate` — the Prisma schema is syntactically valid and internally consistent.
3. `npx prisma generate` — the Prisma Client can be generated from the current schema (this is what makes the TypeScript types used everywhere in `backend/src` resolve correctly).
4. `npm run typecheck` — the whole backend compiles under `tsc --noEmit`, no type errors.
5. `npm run test` — the full Vitest suite (unit tests; the repository/service layer is exercised through mocked Prisma clients, never a real database — see "No real database" below).
6. `npm run build` — the backend compiles to `dist/` the same way it would for a real deploy.

**`database` job** (check name `Database (migrations + integration)`, working directory `backend/`, ephemeral `postgres:18` service container on the runner):
1. `npm ci`, `npx prisma generate`.
2. Pull requests only: `npx tsx scripts/ci/check-migration-history.ts origin/<base>` — fails if the PR modifies, renames or deletes a migration that already exists in the target branch, touches `migration_lock.toml`, or adds a migration without `migration.sql`, with a malformed name, or sorting before the target's latest migration.
3. `npx tsx scripts/ci/migrate-clean-database.ts --clone=…` — replays the whole migration history on the empty ephemeral database, then requires `prisma migrate status` up to date and `prisma migrate diff --from-url … --to-schema-datamodel prisma/schema.prisma --exit-code` empty. `20260824170000_normalize_hour_concepts` needs the `HC-NORMAL` row that only `prisma/seed.ts` creates, so the script applies the history up to the migration before it, inserts that single row and finishes with `prisma migrate deploy`. The verified database is then cloned once per integration suite.
4. `npx vitest run <16 suites>` — the opt-in PostgreSQL integration suites that target the current schema (clock, clock perf, clock post-process, clock devices, clock maintenance, day offs, manual hours vs clock punch, controlled deletion, alta mínima de empleados, cobertura y recálculo de Novedades, alcance de Supervisión, destinatarios de notificaciones, asistencia y fichadas con rotación, y administración de rotaciones), each on its own clone. The two A8/M2 suites need a pre-M2 schema and stay manual (`docs/GIT_WORKFLOW.md` §5.2).

**`frontend` job** (check name `Frontend`, working directory `frontend/`):
1. `npm ci`.
2. `npm run test` — the Vitest suite.
3. `npm run typecheck:e2e` — the Playwright journeys compile (they are not run in CI).
4. `npm run build` — runs `tsc -b && vite build`; there is no separate `typecheck` script in the frontend, so type-checking happens as the first half of this same step.

**`fichador` job** (check name `Fichador`, working directory `fichador/`, standalone kiosk app since F1 of `docs/decisions/FICHADOR_STANDALONE_PWA_PLAN.md`):
1. `npm ci`.
2. `npm run test` — the Vitest suite.
3. `npm run typecheck:e2e` — the Playwright spec compiles (the e2e itself is not run in CI, same as the frontend journeys).
4. `npm run build` — `tsc -b && vite build`, then `scripts/check-bundle-isolation.mjs`, which fails the job if the kiosk imports anything outside `fichador/src` or its bundle contains admin modules.

**`promotion-source` job** (check name `Promotion source (PR to main)`, pull requests to `main` only): fails unless the PR comes from `development` (or `hotfix/*`, `docs/GIT_WORKFLOW.md` §4) in this same repository. Skipped on every other event.

**`ci-result` job** (check name `CI result`): runs after all the others, even when one failed, and fails if any of them failed or was cancelled (a skipped `promotion-source` is fine). It is the single check to mark as required in branch protection.

If any job fails, the run is reported as failed on the commit/PR. **A failing CI run must be fixed before merging** — it means one of the checks above broke, not that anything was deployed or changed on any real environment (this workflow never deploys and never touches a real database, see below).

### No real database, no real secrets

- `DATABASE_URL`, `JWT_ACCESS_SECRET` and `JWT_REFRESH_SECRET` in the `backend` and `database` jobs are **placeholder values hardcoded directly in the workflow file** (e.g. `postgresql://ci:ci@localhost:5432/ci_dummy`), not real secrets. They exist only so that `backend/src/config/env.ts` (which validates these as required at import time) doesn't throw, and so `prisma validate`/`prisma generate` have a syntactically valid connection string to parse. The unit test suite mocks the Prisma client module-by-module (`vi.mock("../../shared/prisma/client", ...)`) and never opens a real connection, confirmed by running the full suite locally with these same dummy values.
- The only database CI ever connects to is the `database` job's ephemeral PostgreSQL container, created empty for the run and destroyed with it. `prisma migrate deploy` runs only there, through `scripts/ci/migrate-clean-database.ts`, which refuses any non-`localhost` host and any non-empty database. The integration suites refuse any non-`localhost` URL as well. CI never runs `prisma migrate dev`/`db push`/`migrate reset`, never runs the seed, and never connects to Neon (development, staging or production).
- CI never deploys anything anywhere. It is a validation gate only; deploys are manual and separate (`docs/GIT_WORKFLOW.md` §6).

### What to run locally before pushing

Backend (`cd backend`):
```bash
npm run typecheck
npm run test
npm run build
```
(`prisma validate`/`prisma generate` are worth running too if you touched `prisma/schema.prisma`: `npx prisma validate && npx prisma generate`.)

If you touched `prisma/schema.prisma` or `prisma/migrations`, also run the migration gate against a new, empty local database (never Neon), as shown in `docs/GIT_WORKFLOW.md` §5.2:
```bash
createdb ci_migrations
DATABASE_URL=postgresql://<user>@localhost:5432/ci_migrations npx tsx scripts/ci/migrate-clean-database.ts
npx tsx scripts/ci/check-migration-history.ts origin/development
```

Frontend (`cd frontend`):
```bash
npm run test
npm run typecheck:e2e
npm run build
```

Fichador (`cd fichador`):
```bash
npm run test
npm run typecheck:e2e
npm run build
```

If all of these pass locally with your real `.env` in place, CI should pass too — the only behavioral difference is that CI uses placeholder env values instead of your real `.env`.

## Environment variables

Document every required variable:
- name
- purpose
- example value without secret
- required/optional
- used by frontend/backend
- production notes

Never commit real secrets.

### Variables por app y entorno (F2 del fichador standalone)

Tres apps desplegadas por separado (`docs/decisions/FICHADOR_STANDALONE_PWA_PLAN.md` §20): admin (`frontend/`), fichador (`fichador/`), backend (`backend/`). Cada frontend tiene sus propias variables en su propio sitio; cambiar una sólo requiere redeploy de ese sitio. **Toda variable `VITE_*` es pública** (Vite la inlinea en el JavaScript). Sin valores reales acá.

| App | Variable | Local | Testing | Producción futura | Notas |
|---|---|---|---|---|---|
| Admin | `VITE_API_URL` | `http://localhost:4002/api` | `https://<backend-test>/api` | `https://<api>/api` | URL absoluta del backend compartido |
| Admin | `VITE_DEMO_MODE` | `false` (`true` sólo en `.env.local` para accesos rápidos) | `false` | `false` | `true` publica credenciales demo en el bundle |
| Admin | `VITE_DEMO_*_EMAIL` / `_PASSWORD` | sólo `.env.local` | no definir | no definir | ídem |
| Fichador | `VITE_API_URL` | `http://localhost:4002/api` | `https://<backend-test>/api` | `https://<api>/api` | en el hosting el build exige `https://` |
| Fichador | `VITE_APP_VERSION` | opcional | opcional | opcional | versión informativa que ve el panel de RRHH; nunca autentica |
| Fichador | `NODE_VERSION` | — | `22` (build variable del Worker `fichador-dev` de Cloudflare) | `22` (en `fichador/netlify.toml`) | misma mayor que CI; `wrangler` exige ≥ 22.12 |
| Admin | `NODE_VERSION` | — | `22` (build variable del Worker de Cloudflare) | `22` (en `frontend/netlify.toml`) | misma mayor que CI; `wrangler` exige ≥ 22.12 |
| Backend | `NODE_VERSION` | — | `22` (panel del hosting) | `22` | sin ella Render usa su default (24.x) |
| Backend | `CORS_ORIGIN` | `http://localhost:5174,http://localhost:5175` | `https://<admin-test>,https://<fichador-test>` | `https://gestion.<dominio>,https://fichador.<dominio>` | lista explícita, sin `*` ni comodines de subdominio |
| Backend | `CLOCK_RATE_LIMIT_WINDOW_MS` / `CLOCK_IP_RATE_LIMIT_MAX` / `CLOCK_SEARCH_RATE_LIMIT_MAX` / `CLOCK_SEARCH_HOURLY_RATE_LIMIT_MAX` / `CLOCK_STATUS_RATE_LIMIT_MAX` / `CLOCK_PUNCH_RATE_LIMIT_MAX` / `CLOCK_ATTEMPT_RATE_LIMIT_MAX` / `CLOCK_AUTH_FAILURE_RATE_LIMIT_MAX` | sin definir (defaults: `300000` / `300` / `450` / `1800` / `100` / `60` / `120` / `10`) | ídem salvo medición | ídem salvo medición | cupos de `/api/clock/*` (plan del fichador §33): por IP antes de autenticar sólo para tráfico sin credencial verificada, por dispositivo y por operación, y credenciales rechazadas por IP y credencial. `CLOCK_RATE_LIMIT_MAX` ya no existe: si el hosting la define, se ignora; si define `CLOCK_IP_RATE_LIMIT_MAX`, revisar que no quede un valor viejo |
| Backend | `CLOCK_PUNCH_COOLDOWN_SECONDS` | `60` (o sin definir) | `60` | `60` | F7: segundos mínimos entre dos fichadas **distintas** del mismo empleado (reloj del servidor, cualquier dispositivo). Entero 0–300; `0` lo desactiva (sólo para diagnóstico o para la matriz de staging); fuera de rango el backend no arranca. No es un rate limit ni la idempotencia |
| Backend | `TRUST_PROXY_HOPS` | `0` | medido (§18.5) | medido | nunca copiado de documentación |
| Backend | `CLIENT_IP_DIAGNOSTICS_ENABLED` | `false` | `false` (`true` sólo durante la medición) | `false` | |
| Backend | `NODE_ENV` / `APP_ENV` | `development` / `local` o `staging` | `production` / `staging` | `production` / `production` | |
| Backend | resto (`DATABASE_URL`, `JWT_*`, `TZ`, almacenamiento, límites) | ver `backend/.env.example` | base de testing | base de producción | |

`APP_ENV` y `VITE_APP_ENV` en `frontend/.env.example` no los lee el código del admin.

### `TZ` (backend, added 2026-08-14)

- **Purpose:** process timezone. Defense-in-depth mitigation found during the Fechas/Timezone audit: `backend/src/shared/datetime/argentinaTime.ts` already uses an explicit `America/Argentina/Cordoba` timezone for every Argentina-aware calculation and does not depend on this variable, but setting it protects against any future code that uses process-local `Date` methods (`setHours`, `getDate`, `toLocaleDateString` without an explicit `timeZone`) instead of the shared helper.
- **Example:** `TZ=America/Argentina/Cordoba`
- **Required/optional:** optional but strongly recommended in every environment (local, CI, staging, production).
- **Used by:** backend only.
- **Production notes:** set it in the actual process/container environment (Docker `ENV`, systemd unit, hosting platform's environment config panel), not only in a `.env` file loaded by `dotenv` at runtime — some Node.js/V8 versions do not reliably re-resolve the process timezone from a value set after the process has already started reading dates. Most cloud/container base images default to UTC, not Argentina time, if this is left unset.

## Frontend deploy

Two independent static sites (F2 of `docs/decisions/FICHADOR_STANDALONE_PWA_PLAN.md`): the admin (base directory `frontend`; SPA fallback, basic security headers, previews and branch deploys off; its CSP is deferred) and the fichador (base directory `fichador`, versioned config in `fichador/netlify.toml`, headers generated into `dist/_headers`). Never build both in one site nor serve the fichador under an admin path.

The admin has two hostings:
- **development → Cloudflare Workers Static Assets.** Worker `gestion-personal-dev` (`https://gestion-personal-dev.lihuen.workers.dev`), Workers Builds connected only to `development`, root directory `frontend`, build `npm run build:cloudflare` (validates the effective `VITE_*` before `vite build`: HTTPS non-loopback `VITE_API_URL`, explicit `VITE_DEMO_MODE=false`), deploy `npx wrangler deploy`. Two independent preview controls, both required: `preview_urls: false` (no preview URLs) and *Builds for non-production branches* off in the panel (no builds of other branches); verify the latter before every deploy. Versioned config: `frontend/wrangler.jsonc` (assets-only Worker, no `main`; SPA fallback via `not_found_handling`), `frontend/cloudflare/_headers` (same values as `netlify.toml`; keep both in sync) and `frontend/scripts/cloudflare-assets.mjs` (wrangler `build.command`, second barrier even without build variables: rejects a bundle with the local API fallback or `VITE_DEMO_*`, then copies `_headers` into `dist/`). `wrangler` is pinned as an exact devDependency. Details: `docs/decisions/PUBLIC_STAGING_PLAN.md` §6.
- **production → Netlify**, `frontend/netlify.toml`, unchanged. Build the admin only on the hosting with `VITE_API_URL` and `VITE_DEMO_MODE=false` — never publish a locally built `dist/` (see `docs/decisions/PUBLIC_STAGING_PLAN.md` §6).

The fichador **development** build is served by Cloudflare Workers Static Assets: Worker `fichador-dev` (`https://fichador-dev.lihuen.workers.dev`), Workers Builds connected only to `development`, root directory `fichador`, include paths `fichador/**`, build `npm run build:cloudflare`, deploy `npx wrangler deploy`. Versioned config: `fichador/wrangler.jsonc` (assets-only Worker, SPA fallback), `scripts/cloudflare-build.mjs` (validates the effective `VITE_*` before `vite build`, same rules as the Netlify build) and `scripts/cloudflare-assets.mjs` (wrangler `build.command`, second barrier even without build variables: required PWA files, CSP `connect-src`, `_headers` identical to `hosting-headers.mjs`). Headers are the same generated `dist/_headers`. The new origin requires re-enrolling every kiosk (IndexedDB is per origin). `fichador/netlify.toml` and `npm run build` stay unchanged and Netlify-compatible. Details: `docs/decisions/PUBLIC_STAGING_PLAN.md` §6.

Fichador deploy previews and branch deploys stay **off** (`ignore = "exit 0"` per context in `fichador/netlify.toml`). The original reason — the temporary shared token embedded in every published bundle — no longer exists: F6 removed it and the build fails if `VITE_CLOCK_DEVICE_TOKEN` is defined. The current reasons are:
- `CORS_ORIGIN` is an exact allowlist with no wildcards, so a preview URL (a new origin per build) cannot reach the backend unless it is added explicitly;
- there is no separate preview backend, and pointing previews at the shared testing backend would expose unreviewed code to its data;
- each origin needs its own `ClockDevice` enrollment (IndexedDB is per origin), so a preview kiosk is never the enrolled kiosk.

Enabling previews is a **pending infrastructure decision** (FICHADOR_STANDALONE_PWA_PLAN.md §25.4), to be taken when the real hosting exists (§20.12). Do not enable them just because the token is gone.

Check:
- correct build command
- correct output directory
- SPA fallback/rewrite configured
- public environment variables
- API base URL
- assets
- cache behavior

## Backend deploy

Public staging (provider, region, build / pre-deploy / start commands, env, worker phases and deploy order): `docs/decisions/PUBLIC_STAGING_PLAN.md`. Which branch each environment deploys (staging ← `development`, production ← `main`, always a manual deploy of a SHA with `CI result` green, never from a PR) and what is pending to configure in Render/Netlify/Neon: `docs/GIT_WORKFLOW.md` §6. The migration always runs before the code (`prisma migrate deploy` in the pre-deploy step, never `migrate dev`, `db push` or `reset`).

Check:
- correct start command
- correct port handling
- production environment
- database connection
- migrations
- CORS origins
- **blocking before the first real backend deploy:** `TRUST_PROXY_HOPS` measured on that environment's real proxy chain (never taken from docs or examples; see `docs/SECURITY_STANDARDS.md` → "Client IP behind proxies" and `docs/decisions/FICHADOR_STANDALONE_PWA_PLAN.md` §18.5), spoofing check passed, and `CLIENT_IP_DIAGNOSTICS_ENABLED` back to `false`
- file upload storage
- external service credentials
- health endpoint if available

## Database deploy

Check:
- migration order
- destructive changes
- backup before risky migrations
- indexes
- permissions
- connection pooling
- SSL when required

## Observability

Production systems should have:
- useful logs
- error tracking when possible
- health checks when possible
- clear failure messages
- monitoring for critical services when possible

## Rollback thinking

Before risky deploys:
- know what changed
- know how to revert
- backup important data
- separate schema migration from app change if needed
