# Flujo Git, CI y CD

Vigente desde el 2026-11-03. Define cómo nace, se integra y llega a producción cada cambio. El repositorio es **público**: nunca se versionan credenciales, URLs con usuario o contraseña, ni datos reales.

```text
feat/* · fix/*  ──PR + CI──▶  development  ──PR + CI completo──▶  main  ──deploy manual──▶  producción
                              (integración y QA)                   (producción)
```

## 1. Ramas

| Rama | Rol | Nace de | Vuelve a | Reglas |
|---|---|---|---|---|
| `main` | Versión oficial de **producción** | — | — | Nunca se desarrolla sobre ella ni recibe pushes directos. Sólo recibe el PR `development → main` (o un `hotfix/*`, §4) |
| `development` | Integración y QA. Rama de trabajo del equipo | `main` (una vez) | `main`, por PR | Toda feature o corrección sale de acá y vuelve acá por PR. Nunca se reescribe (sin force push) |
| `feat/<nombre>` | Funcionalidad nueva | `development` | `development`, por PR | Temporal. Se borra después del merge si ya no se usa |
| `fix/<nombre>` | Corrección | `development` | `development`, por PR | Igual que `feat/*` |
| `hotfix/<nombre>` | Corrección urgente de producción | `main` | `main` y después `development` | Sólo con la estrategia de §4 |

Nombres en minúsculas y con guiones: `feat/francos-carga-horaria`, `fix/cache-asistencia`.

## 2. Flujo normal

```bash
git switch development
git pull --ff-only origin development
git switch -c feat/nombre
# commits pequeños y coherentes
git push -u origin feat/nombre
```

1. Abrir un PR `feat/nombre → development`.
2. Esperar el check **CI result** en verde (§5). Si falla, se corrige en la rama; nunca se debilita el CI para que pase.
3. Mergear con **merge commit**, para conservar los commits de la feature en la historia.
4. Si `development` avanzó mientras tanto, actualizar la rama con `git merge origin/development`. No usar rebase sobre una rama ya pusheada.

Las migraciones Prisma siguen [DATABASE_STANDARDS.md](DATABASE_STANDARDS.md): una carpeta nueva por cambio, con timestamp posterior a la última de `development`, sin editar nunca una migración existente. El CI lo verifica (§5.2).

## 3. Promoción a producción (`development → main`)

Cuando `development` tiene una versión completa y probada en QA:

1. Abrir el PR `development → main`. Es el **gateway de producción**: corre el CI completo, más el check de origen (`Promotion source`).
2. Revisar la lista de commits y de migraciones nuevas del PR. El job `Database` imprime las migraciones que el PR agrega respecto de `main`.
3. Mergear con **merge commit**, nunca squash ni rebase. Un squash deja a `main` con commits que no existen en `development` y cada promoción siguiente arrastra conflictos.
4. Recién con el merge en `main` corresponde el deploy de producción (§6), del SHA exacto de `main` con CI verde.
5. Alinear `development` con el merge commit, para que `main..development` muestre sólo trabajo pendiente:

   ```bash
   git switch development
   git pull --ff-only origin development
   git merge --ff-only origin/main
   git push origin development
   ```

## 4. Hotfix de producción

> **Propuesta, a confirmar por el equipo.** Todavía no se usó. Si se elige otra estrategia, actualizar este punto y el job `promotion-source` de `.github/workflows/ci.yml`, que hoy acepta `hotfix/*` como origen de un PR a `main`.

Sólo cuando producción tiene un problema que no puede esperar a la próxima promoción, y `development` tiene trabajo que todavía no debe salir:

1. `git switch -c hotfix/nombre origin/main`: la corrección mínima, con su test.
2. PR `hotfix/nombre → main`, con CI completo. Merge con merge commit y deploy (§6).
3. Inmediatamente después, PR `main → development` (o merge de `origin/main` en `development`), para que la corrección no se pierda en la próxima promoción. Nunca hacer cherry-pick silencioso.

Si `development` ya está lista para salir, no hace falta un hotfix: se corrige con `fix/*` sobre `development` y se promueve normalmente (§3).

## 5. CI (`.github/workflows/ci.yml`)

El CI valida; nunca despliega, nunca usa secretos y nunca toca una base real. Detalle de cada paso y comandos locales: [DEVOPS_DEPLOYMENT_STANDARDS.md](DEVOPS_DEPLOYMENT_STANDARDS.md) → "Continuous Integration".

### 5.1 Qué corre en cada evento

| Evento | Backend | Database | Frontend | Fichador | Promotion source | CI result |
|---|---|---|---|---|---|---|
| PR `feat/*` / `fix/*` → `development` | ✔ | ✔ (con historial contra `development`) | ✔ | ✔ | omitido | ✔ |
| Push / merge a `development` | ✔ | ✔ (sin chequeo de historial) | ✔ | ✔ | omitido | ✔ |
| PR `development` → `main` | ✔ | ✔ (con historial contra `main`) | ✔ | ✔ | ✔ | ✔ |
| Push / merge a `main` | ✔ | ✔ (sin chequeo de historial) | ✔ | ✔ | omitido | ✔ |
| Manual (`workflow_dispatch`) | ✔ | ✔ (sin chequeo de historial) | ✔ | ✔ | omitido | ✔ |

En un PR, un push nuevo cancela la corrida anterior. En `main` y `development` cada push conserva la suya.

| Job (nombre del check) | Qué valida |
|---|---|
| `Backend` | `npm ci`, `prisma validate`, `prisma generate`, `typecheck`, tests unitarios (Prisma mockeado), `build` |
| `Database (migrations + integration)` | Historial de migraciones (sólo en PR), migraciones sobre base limpia y las suites de integración contra PostgreSQL real (§5.2) |
| `Frontend` | `npm ci`, tests, `typecheck:e2e` (compila los journeys de Playwright) y `build` (`tsc -b` + Vite) |
| `Fichador` | `npm ci`, tests, `typecheck:e2e` y `build` (`tsc -b` + Vite + headers + aislamiento del bundle) |
| `Promotion source (PR to main)` | Un PR a `main` sólo puede salir de `development` o `hotfix/*`, y de este mismo repositorio |
| `CI result` | Falla si cualquier job anterior falló o se canceló. Un job omitido no cuenta como falla. Es el check a exigir (§7) |

**Lint:** ningún paquete tiene ESLint ni script `lint`, así que el CI no lo corre. Agregarlo es una decisión aparte, con su propia limpieza inicial.

### 5.2 Gate de migraciones e integración (job `Database`)

Corre sobre un PostgreSQL 18 efímero del runner (la misma versión mayor que Neon). Los dos scripts rechazan cualquier host que no sea `localhost`, así que nunca pueden apuntar a Neon.

| Pregunta | Cómo se responde |
|---|---|
| ¿El schema es válido? | `prisma validate` en el job `Backend` |
| ¿El historial es consistente? | En cada PR, `backend/scripts/ci/check-migration-history.ts` contra el merge-base con la rama destino. Falla si una migración existente se modificó, renombró o borró, si cambió `migration_lock.toml`, o si una nueva no tiene `migration.sql`, no respeta el formato `<14 dígitos>_<nombre>` u ordena antes que la última del destino |
| ¿Una base limpia llega al schema por migraciones? | `backend/scripts/ci/migrate-clean-database.ts` aplica las 71+ migraciones sobre una base vacía. Después, `prisma migrate status` tiene que estar al día |
| ¿Los cambios de schema están versionados? | El mismo script compara con `prisma migrate diff --exit-code`: la base migrada tiene que ser exactamente `schema.prisma`. Si falta una migración, imprime el SQL faltante y falla |

**Por qué el script y no sólo `prisma migrate deploy`.** La migración histórica `20260824170000_normalize_hour_concepts` exige que exista la fila `HC-NORMAL`. Esa fila la crea `prisma/seed.ts`, no ninguna migración, así que en una base vacía la migración aborta (conocido desde la Etapa 10D). Como las migraciones aplicadas no se editan, el script aplica el historial hasta la anterior, inserta esa única fila (la misma que tiene toda base real) y completa el resto con `migrate deploy`. Si esa migración desapareciera o cambiara de nombre, el script falla y obliga a revisarlo.

**Suites de integración.** Cada suite opt-in recibe su propia copia de la base recién migrada (`CREATE DATABASE … TEMPLATE`), porque todas vacían su base al empezar.

- **Corren en CI (8):**
  - `clock/clock`, `clock/clockPunchPerf` y `clock/clockPunchPostProcess`;
  - `clock-devices/clockDevices` y `clock-devices/clockDeviceMaintenance`;
  - `employee-day-offs/employeeDayOff`;
  - `time-entries/manualHoursConflict`;
  - `org-structure/controlledDeletion`.
- **Quedan afuera (2):** `org-structure/reorg/m2Migration` y `org-structure/reorg/cleanupRestore`. Las dos necesitan un schema **previo a M2**:
  - la primera, por diseño: ejecuta la migración M2 dentro de una transacción revertida;
  - la segunda, porque su fixture inserta un `Establishment` activo con los padres legacy, que la CHECK `Establishment_archive_shape_check` de M2 rechaza.

  Son el registro de la limpieza A8/M2, que ya corrió el 2026-10-09 (ver `docs/decisions/A8_M2_PREPARATION.md`). Se ejecutan sólo a mano, sobre una base migrada hasta antes de M2.

**Correrlo localmente** (Postgres.app o cualquier PostgreSQL local, con bases nuevas y vacías):

```bash
cd backend
createdb ci_migrations
DATABASE_URL=postgresql://<usuario>@localhost:5432/ci_migrations \
  npx tsx scripts/ci/migrate-clean-database.ts --clone=clock_it_ci,deletion_it_ci
CLOCK_IT_DATABASE_URL=postgresql://<usuario>@localhost:5432/clock_it_ci \
  npx vitest run src/modules/clock/clock.integration.test.ts
npx tsx scripts/ci/check-migration-history.ts origin/development
```

## 6. CD (despliegue)

### 6.1 Estado actual (verificado el 2026-11-03)

| Mecanismo | Estado | Evidencia |
|---|---|---|
| GitHub Actions | **No despliega nada.** Sólo valida | `.github/workflows/ci.yml` es el único workflow; sin secretos ni pasos de deploy |
| Integraciones de Netlify / Render en GitHub | **Sin rastro.** Ningún deployment, environment, status ni check de terceros | API de GitHub: 0 deployments y 0 environments; el último commit de `main` sólo tiene los checks de Actions (igual que en la auditoría de F2) |
| Admin producción (Netlify, base `frontend`) | Configuración versionada en `frontend/netlify.toml`: build en Netlify, deploy previews y branch deploys apagados | El panel no es verificable desde el repo |
| Fichador producción (Netlify, base `fichador`) | Ídem, `fichador/netlify.toml` | Ídem |
| Admin development (Cloudflare Workers, root `frontend`) | Worker `gestion-personal-dev` con Workers Builds conectado sólo a `development`; `preview_urls: false` y, aparte, builds de otras ramas apagados en el panel; configuración versionada en `frontend/wrangler.jsonc` (`PUBLIC_STAGING_PLAN.md` §6). El sitio DEV de Netlify fue eliminado | El panel de Cloudflare no es verificable desde el repo. Despliegue efectivo pendiente: estado en `PUBLIC_STAGING_PLAN.md` §6 |
| Fichador development (Cloudflare Workers, root `fichador`) | Worker `fichador-dev` con Workers Builds conectado sólo a `development` (include paths `fichador/**`); `preview_urls: false` y, aparte, builds de otras ramas apagados en el panel; configuración versionada en `fichador/wrangler.jsonc` (`PUBLIC_STAGING_PLAN.md` §6). El sitio DEV de Netlify fue eliminado | Ídem. Builds temporalmente desactivados en el panel |
| Backend (Render) | Documentado en `PUBLIC_STAGING_PLAN.md` §4: rama `main`, deploy **manual** de un SHA con CI verde (auto-deploy apagado), pre-deploy `prisma migrate deploy` con `DIRECT_URL` | No hay `render.yaml`. El servicio real sólo es verificable en el panel |
| Neon `development` (rama de prueba) | Base de staging/testing. 71 migraciones aplicadas, incluidas `20261026120000_add_clock_device_maintenance_access` y `20261103120000_add_employee_day_off` | `prisma migrate status` en sólo lectura: "up to date"; `migrate diff` contra `schema.prisma`: vacío |
| Producción | No está descripta en el repositorio: otra configuración y otra base | — |

**Qué se despliega automáticamente hoy:** nada desde GitHub. Los paneles de Cloudflare, Netlify y Render pueden igual tener builds automáticos configurados (los Workers de Cloudflare compilan `development` cuando sus builds están activos). Por ejemplo, un sitio de Netlify enlazado al repo construye en cada push a su rama de producción, salvo que se hayan detenido los builds (lo que `PUBLIC_STAGING_PLAN.md` §6 recomienda). Hay que verificarlo en cada panel (§8).

### 6.2 Contradicción a resolver

`PUBLIC_STAGING_PLAN.md` §4 hace que staging despliegue desde `main`. Con este flujo `main` es producción, así que staging sólo vería un cambio después de que ya llegó a producción. Mientras no se reconfigure, **staging y producción no deben seguir la misma rama**.

### 6.3 Modelo objetivo

| Entorno | Rama | Base | Disparador | Migraciones |
|---|---|---|---|---|
| Staging / QA | `development` | Neon `development` | Deploy manual de un SHA de `development` con **CI result** verde (o auto-deploy, si el equipo lo decide) | Pre-deploy `prisma migrate deploy` con el `DIRECT_URL` de staging |
| Producción | `main` | Neon de producción | Deploy **manual** de un SHA de `main` con **CI result** verde, sólo después del merge del PR `development → main` | Pre-deploy `prisma migrate deploy` con el `DIRECT_URL` de producción, después de un backup o punto de restore |

Nunca se despliega desde un PR, desde `feat/*` / `fix/*` ni desde un deploy preview. Ningún workflow de GitHub recibe credenciales de producción, con la única excepción acotada de §6.4.

### 6.4 Excepción: backup de Neon Production (`database-backup.yml`)

**Decisión (2026-12-09, responsable del repositorio):** se permite que **un único workflow**, `.github/workflows/database-backup.yml`, reciba credenciales de producción a través de **un único GitHub Environment**, `production-backup`, con el solo fin de generar el backup lógico diario de Neon Production y subirlo a Google Drive. Es el mismo mecanismo que usa Sistema de Seguros. El procedimiento operativo está en [DATABASE_BACKUP_RUNBOOK.md](DATABASE_BACKUP_RUNBOOK.md).

Alcance cerrado. La excepción **no** se extiende a:

- `ci.yml` ni a ningún otro workflow, presente o futuro: siguen sin secretos y sin bases reales (§5);
- deploys, migraciones ni escrituras sobre Production: el workflow sólo lee, con un rol de solo lectura;
- otros environments, otros secretos ni otras bases (Neon development o demo incluidas).

Ampliar el alcance (otro workflow, otro environment, otro secreto de producción, otro uso) requiere una decisión nueva registrada en esta sección. Reutilizar `production-backup` desde otro workflow está **prohibido**.

**Lo que el environment no protege.** Que `production-backup` admita sólo la rama `main` **no impide por sí solo** que otro workflow que llegue a `main` declare `environment: production-backup` y reciba sus secretos: la política de rama filtra por rama, no por archivo de workflow. Lo mismo vale para un job disparado en el contexto de `main` (por ejemplo `pull_request_target`, `workflow_run`, `schedule` o `workflow_dispatch` de otro archivo). Quien pueda escribir en `main` puede, en la práctica, leer los secretos. Por eso la excepción depende de controlar **qué entra a `main`**, además del environment.

**Diseño: ejecución automática sin intervención humana.** El backup debe correr todos los días a las 05:00 sin que nadie lo apruebe. Por eso `production-backup` **no** usa *Required reviewers*: con esa regla, cada ejecución del cron quedaría esperando aprobación y los días sin aprobación no habría backup. La consecuencia es que el environment no tiene una segunda barrera: entrega sus secretos a cualquier job que corra desde `main` y lo pida. Todo el control recae en **qué entra a `main`** y en la configuración del repositorio.

**Estado verificado de GitHub (2026-12-09, API pública, sin autenticación; ruleset de `main` re-verificado el mismo día tras configurarlo):**

| Control | Estado |
|---|---|
| Repositorio | Público, de una cuenta de usuario; rama predeterminada `main` |
| Ruleset de `main` | `Protect main - production` (id `29103863`), **activo**: `pull_request` con 0 aprobaciones, `required_status_checks` con `CI result`, `non_fast_forward` y `deletion` |
| Diferencias del ruleset con §7 | No exige rama al día (`strict_required_status_checks_policy: false`); permite merge, squash y rebase (§7 recomienda sólo merge commits) |
| Lista de bypass del ruleset | **No verificada.** La API pública no devuelve `bypass_actors` (comprobado el 2026-12-09 en `GET /repos/lihuen-OD/Gestion-Personal/rulesets/29103863` sin autenticación). No se asume vacía |
| Protección o rulesets en `development` | **Ninguno** (§7 sigue pendiente) |
| `CODEOWNERS` | Se agrega en `.github/CODEOWNERS` con esta excepción; sin efecto obligatorio |
| `production-backup`: ramas permitidas | Sólo `main` |
| `production-backup`: *Required reviewers* | No configurado, **por diseño** (cron sin intervención) |
| `production-backup`: bypass de administradores | Habilitado (`can_admins_bypass: true`) |
| Colaboradores con escritura | **No verificado** (requiere autenticación) |
| Permisos de Actions (acciones permitidas, `GITHUB_TOKEN`, PR de forks) | **No verificado** (requiere autenticación) |

**Protecciones de `main` con un solo mantenedor.** GitHub no deja aprobar el PR propio, así que ningún control puede exigir la revisión de una segunda persona. Lo que sí se puede configurar en un repositorio público de cuenta de usuario:

| Control | Dónde | Qué aporta | Qué no aporta |
|---|---|---|---|
| PR obligatorio con **0 aprobaciones** | Ruleset de `main` (§7) | Sin push directo: todo cambio queda en un PR revisable y pasa por el CI | No frena a la cuenta del responsable ni a un token suyo: pueden abrir y fusionar su propio PR |
| `CI result` obligatorio, rama al día | Ruleset de `main` | Nada roto llega a `main` | El CI no evalúa si un workflow pide `production-backup` |
| Bloquear force-push y borrado | Ruleset de `main` | Historial de `main` inmutable y auditable | — |
| Sin lista de bypass (o sólo emergencia registrada) | Ruleset de `main` | Las reglas aplican también al administrador | — |
| Escritura sólo para el responsable | *Settings → Collaborators* | Reduce quién puede llevar un workflow a `main`, es decir, quién puede leer los secretos | — |
| PR de forks: aprobación para todo colaborador externo | *Settings → Actions → General* | Un PR externo no corre workflows sin que el responsable lo apruebe | Un PR de fork ya no recibe secretos; el riesgo real es `pull_request_target`, que se prohíbe en la revisión |
| `GITHUB_TOKEN` de solo lectura por defecto y sin permiso para crear o aprobar PR | *Settings → Actions → General* | Un workflow no puede fusionar ni aprobar cambios por sí mismo | — |
| Acciones permitidas: sólo las de GitHub y las seleccionadas | *Settings → Actions → General* | Limita el código de terceros que puede correr en jobs con secretos | No cubre imágenes Docker (ver P-2) |
| 2FA en la cuenta; tokens personales mínimos, sin permiso `workflow` salvo necesidad | Cuenta de GitHub | Protege la única identidad que puede cambiar `main` | — |

**`CODEOWNERS`: qué aporta hoy y qué necesita una segunda persona.**

- *Hoy, con un solo mantenedor:* documenta qué rutas controlan el acceso a los secretos (workflows, scripts de backup, el runbook, este documento y el propio `CODEOWNERS`); pide automáticamente la revisión del responsable cuando un PR **de otra persona** toca esas rutas; marca esos archivos como de propietario declarado. **No bloquea nada.**
- *Necesita una segunda persona:* *Require review from Code Owners* y aprobaciones obligatorias en el ruleset. Si se activan con un solo mantenedor, sus propios PR no pueden fusionarse sin bypass. Activarlos recién cuando haya un segundo revisor con escritura, y entonces subir *Required approvals* a 1.

**Pendientes obligatorios.** Bloquean la activación: no cargar `NEON_BACKUP_DATABASE_URL` ni poner `BACKUPS_ENABLED=true` hasta cerrarlos.

- **P-1. Datos de conexión en logs públicos — implementado en `feat/automatic-database-backups`, sin fusionar.** `scripts/backup-neon-to-drive.sh` registra como secreto (`::add-mask::`) cada componente de la URL (usuario, contraseña, host, endpoint de Neon y base, codificados y decodificados) y nunca imprime la salida de error de `pg_dump` ni del contenedor: sólo una causa genérica y el código de salida. Cubierto por `scripts/tests/backup-neon-to-drive.test.sh`. Se cierra al fusionarse en `main`.
- **P-2. Dependencias con acceso a secretos — implementado en `feat/automatic-database-backups`, sin fusionar.** `actions/checkout` fijada por SHA completo (`11d5960a326750d5838078e36cf38b85af677262`, v4.4.0) en los dos jobs con environment, e imagen `postgres:18-bookworm` fijada por digest del índice oficial (`sha256:e742a2668255221388004f3a42b6150a2103f5054ab3a4a93ae9e4f01e551c35`, PostgreSQL 18.7 en `linux/amd64`), verificados el 2026-12-09. El script rechaza una imagen sin digest. Procedimiento de actualización en el runbook. Se cierra al fusionarse en `main`.
- **P-3. Controles efectivos de GitHub verificados.** Ver "Verificación" abajo. Parcial: reglas del ruleset de `main` verificadas; faltan la lista de bypass del ruleset, el bypass de administradores del environment, colaboradores y permisos de Actions (ver "Registro de verificación").

**Precondiciones de activación.** Mientras alguna no se cumpla, la excepción está aprobada pero **no activada**:

1. Ruleset de `main` con los controles de la tabla anterior (§7), configurado y verificado. Reglas verificadas el 2026-12-09; decidir si se ajustan las dos diferencias con §7.
2. **Lista de bypass del ruleset `Protect main - production` verificada y registrada** en "Registro de verificación" (abajo). Resultado esperado: vacía. Si tiene algún actor, cada uno debe quedar registrado con su justificación (sólo emergencias) y quien lo tenga puede saltarse el PR y el CI, es decir, llevar a `main` un workflow que lea los secretos. **No cargar credenciales de producción mientras esa fila esté pendiente.**
3. Escritura limitada al responsable y la configuración de *Settings → Actions → General* de la tabla, verificadas.
4. `production-backup` restringido sólo a `main` (ya verificado) y bypass de administradores deshabilitado.
5. P-1 y P-2 fusionados en `main` (implementados en la rama, pendientes de PR).
6. Revisión explícita, en todo PR, de cualquier cambio en `.github/workflows/`: buscar `production-backup`, `secrets.`, `pull_request_target` y `workflow_run`. Un PR que agregue `production-backup` a un workflow distinto de `database-backup.yml` se rechaza.
7. Credenciales de mínimo privilegio, protección de logs, rotación y restauración validada según el runbook.

**Verificación.** La configuración **no está lista para producción** hasta registrar en esta sección, con fecha, el resultado de estas comprobaciones:

| Control | Cómo verificarlo |
|---|---|
| Ruleset de `main` | `GET /repos/lihuen-OD/Gestion-Personal/rules/branches/main` (público) debe listar `pull_request`, `required_status_checks` con `CI result`, `non_fast_forward` y `deletion` |
| Bypass del ruleset | Interfaz: *Settings → Rules → Rulesets → Protect main - production → Bypass list*. O consulta **autenticada** con permiso de administración: `GET /repos/lihuen-OD/Gestion-Personal/rulesets/29103863`, campo `bypass_actors` (debe ser `[]`). Sin autenticación ese campo no aparece: su ausencia no prueba que esté vacía |
| Environment | `GET /repos/lihuen-OD/Gestion-Personal/environments/production-backup` (público): política sólo `main` y `can_admins_bypass: false` |
| Colaboradores | *Settings → Collaborators*, o `GET /repos/lihuen-OD/Gestion-Personal/collaborators` autenticado |
| Permisos de Actions | `GET /repos/lihuen-OD/Gestion-Personal/actions/permissions` y `.../actions/permissions/workflow` autenticados, o la pantalla de *Settings → Actions → General* |
| P-1 y P-2 | Revisión del workflow fusionado en `main` |

**Registro de verificación.** Completar cada fila (fecha, quién verificó, método y resultado) antes de cargar `NEON_BACKUP_DATABASE_URL`. Una fila "pendiente" bloquea la carga de credenciales de producción.

| Control | Fecha | Verificó | Método | Resultado |
|---|---|---|---|---|
| Reglas del ruleset de `main` | 2026-12-09 | Claude Code (API pública) | `GET .../rules/branches/main` | `pull_request` (0 aprobaciones), `required_status_checks` (`CI result`), `non_fast_forward`, `deletion`; diferencias con §7 anotadas arriba |
| Lista de bypass del ruleset | — | — | — | **Pendiente** (requiere interfaz o consulta autenticada) |
| Environment: sólo `main` | 2026-12-09 | Claude Code (API pública) | `GET .../environments/production-backup` y `.../deployment-branch-policies` | Sólo `main` |
| Environment: bypass de administradores | — | — | — | **Pendiente**: hoy `can_admins_bypass: true` |
| Colaboradores con escritura | — | — | — | **Pendiente** |
| Permisos de Actions | — | — | — | **Pendiente** |
| P-1 y P-2 en `main` | — | — | — | **Pendiente** (en la rama, sin fusionar) |

Mejora futura, no aplicada (cambia `ci.yml`): un chequeo del CI que falle si un workflow distinto de `database-backup.yml` menciona `production-backup`. Evita errores y frena PR ajenos, pero no protege contra el propio responsable, que también puede editar el chequeo.

Revisión de la excepción: al sumar o quitar mantenedores, ante cualquier incidente de credenciales y, como mínimo, una vez por año.

## 7. Protección de ramas (configuración manual en GitHub)

Hoy `main` y `development` **no tienen protección ni rulesets** (verificado el 2026-11-03). Se configura en *Settings → Rules → Rulesets → New branch ruleset*, o en *Settings → Branches → Add branch protection rule*. El check `CI result` aparece en el buscador una vez que corrió al menos una vez.

| Opción | `main` | `development` |
|---|---|---|
| Require a pull request before merging | Sí | Sí |
| Required approvals | 0 si hay un solo mantenedor (GitHub no deja aprobar el PR propio); 1 cuando haya un segundo revisor | 0 |
| Require status checks to pass | Sí: **`CI result`** | Sí: **`CI result`** |
| Require branches to be up to date before merging | Sí | Opcional (no recomendado: obliga a re-correr el CI por cada merge ajeno) |
| Block force pushes | Sí | Sí |
| Restrict deletions | Sí | Sí |
| Do not allow bypassing the above settings | Sí (si se deja bypass para administradores, usarlo sólo en emergencias y registrarlo) | Recomendado |

- **Un solo check obligatorio.** `CI result` ya depende de los demás jobs. Si además se quieren exigir individualmente, sus nombres son `Backend`, `Database (migrations + integration)`, `Frontend` y `Fichador`.
- **`Promotion source (PR to main)` no se marca.** Se omite fuera de los PRs a `main`, y `CI result` ya lo incluye.
- **Renombres.** Si se renombra un job, hay que actualizar los checks exigidos.
- **Merge.** En *Settings → General → Pull Requests* se recomienda permitir sólo **merge commits** (§2 y §3).

## 8. Pendientes de configuración manual

- **GitHub:** protección de `main` y `development` (§7) y método de merge. Opcional: *Automatically delete head branches*.
- **GitHub, excepción de backups (§6.4):** ruleset de `main` y su lista de bypass, configuración de *Settings → Actions → General*, bypass de administradores deshabilitado en `production-backup` y revisión de colaboradores con escritura; verificar y registrar cada control. Junto con P-1 y P-2, son precondiciones para cargar la credencial de Neon Production.
- **Render:**
  - verificar qué rama sigue el servicio de staging, si el auto-deploy está apagado y el pre-deploy;
  - pasar staging a `development` (§6.2–§6.3) y crear o confirmar el servicio de producción sobre `main`, con su propio entorno.
- **Cloudflare (admin y fichador development):** `CORS_ORIGIN` de Render staging ya incluye `https://gestion-personal-dev.lihuen.workers.dev` y `https://fichador-dev.lihuen.workers.dev`; los despliegues reales siguen pendientes de verificación.
  - antes de cada despliegue, en cada Worker: build `npm run build:cloudflare`, deploy `npx wrangler deploy`, única rama `development` y *Builds for non-production branches* apagado (`preview_urls: false` no lo reemplaza);
  - los builds sólo funcionan cuando `feat/cloudflare-dev-hosting` y `feat/cloudflare-fichador-dev` estén en `development`; recién ahí reactivar los builds del fichador;
  - después del primer despliegue, verificar el preflight CORS desde cada origin, enrolar cada kiosco en el origin nuevo y revocar desde RRHH los `ClockDevice` del origin DEV de Netlify eliminado.
- **Netlify (sólo producción):** verificar en cada sitio (admin y fichador) que la rama de producción es `main`, que *Deploy previews* y *Branch deploys* estén en *None* y si los builds automáticos están detenidos.
- **Neon:**
  - confirmar que las credenciales de producción existen sólo en los servicios de producción;
  - confirmar el punto de restore antes de la primera promoción con migraciones nuevas: `20261026120000` y `20261103120000` todavía no están en producción.

## 9. Registro: puesta en marcha del flujo (2026-11-03)

- **`main`:** `6e9e03e` antes y después; no se modificó.
- **`development`:**
  - antes: `b8c8e47`, ya contenida en `main` por el merge `cc8e4fc` (0 commits propios y 49 detrás), así que se adelantó a `main` por fast-forward, sin perder nada;
  - después: se integraron con `--no-ff`, en este orden, `fix/staging-fichador-ajustes` (modo mantenimiento del fichador y corrección de caché de asistencia, 6 commits) y `feat/francos-carga-horaria` (francos, 5 commits). El árbol resultante es idéntico al de `feat/francos-carga-horaria`, que es lo validado en local. Sin conflictos.
- **CI:** este documento y el gate de migraciones entraron por `feat/ci-development-flow`.
