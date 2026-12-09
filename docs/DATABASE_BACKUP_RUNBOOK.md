# Runbook: backup de PostgreSQL de producción

## Alcance

Este procedimiento respalda diariamente el esquema y los datos PostgreSQL de la base
**Neon Production** de Gestión Personal hacia una carpeta privada de Google Drive.

- **Sólo Production.** El workflow no respalda Neon development, demo ni ninguna otra
  base: ni por cron ni por ejecución manual. No existe un destino de prueba.
- Sólo se respalda PostgreSQL: **no** incluye fotos, documentos ni ningún otro archivo
  almacenado en Google Drive, Cloudinary u otro storage.
- No se modifican el backend, el frontend, el fichador, Prisma ni las migraciones.
- No se elimina ningún backup automáticamente: la retención es una etapa pendiente.
- El backup es de solo lectura y no altera la base de origen.

## Arquitectura

```text
Neon Production (PostgreSQL 18)
        │  URL directa, TLS, rol de backup de solo lectura
        ▼
GitHub Actions — .github/workflows/database-backup.yml
        │  GitHub Environment: production-backup (único)
        │  pg_dump 18 (contenedor oficial postgres:18-bookworm)
        │  → SQL plano → gzip -9
        │  → SHA-256
        ▼
rclone con cuenta de servicio
        ▼
Google Drive privado: carpeta propia de Gestión Personal (GDRIVE_FOLDER_ID)
```

La carpeta de Drive es **independiente** de la de Sistema de Seguros: otro
`GDRIVE_FOLDER_ID`, sin carpetas compartidas entre ambos sistemas.

El cron corre a las **05:00 de Argentina** (`0 8 * * *` UTC; Argentina es UTC-3 todo
el año). GitHub sólo ejecuta schedules desde la rama predeterminada (`main`) y puede
demorar algunos minutos la ejecución programada.

El workflow **no** se dispara en pull requests ni en pushes. Sólo tiene dos entradas:

- `schedule`, únicamente si la variable de repositorio `BACKUPS_ENABLED` vale
  exactamente `true`.
- `workflow_dispatch`, para la prueba de Drive y para backups manuales excepcionales.

## Jobs del workflow

| Job | Environment | Secretos que usa | Cuándo corre |
| --- | --- | --- | --- |
| `validate-request` | ninguno | ninguno (`permissions: {}`) | Todo dispatch; schedule sólo con `BACKUPS_ENABLED=true` |
| `drive-smoke-test` | `production-backup` | `GDRIVE_SERVICE_ACCOUNT_JSON` | Dispatch con `operation=drive-smoke-test` desde `main` |
| `backup` | `production-backup` | `NEON_BACKUP_DATABASE_URL`, `GDRIVE_SERVICE_ACCOUNT_JSON` | Schedule habilitado, o dispatch con `operation=backup` desde `main` y `confirm_production=PRODUCTION` |

`validate-request` falla con un error explícito si la rama no es `main` o si un backup
manual no trae la confirmación. En `schedule` **no** exige confirmación (el cron no tiene
inputs); exigirla bloquearía el cron en todas las ejecuciones. El job `backup` repite esas
condiciones en su `if` como defensa en profundidad: si no se cumplen, se saltea sin
resolver el environment.

Con `BACKUPS_ENABLED` distinto de `true`, el schedule saltea los tres jobs: la ejecución
aparece en Actions como salteada, sin errores.

## Controles de seguridad

- Los secretos viven sólo en el GitHub Environment `production-backup`, nunca en el
  código ni como secretos de repositorio.
- El environment está restringido a `main` (*Deployment branches*). Una rama de
  funcionalidad no puede resolver sus secretos aunque modifique el workflow.
- Cualquier ejecución manual exige `main`. Un backup manual exige además escribir
  `PRODUCTION` en `confirm_production`.
- El workflow no se ejecuta en pull requests ni en pushes, por lo que un PR o una rama de
  funcionalidad no recibe secretos.
- Permisos mínimos: `contents: read` a nivel workflow, `permissions: {}` en
  `validate-request`, y `actions/checkout` con `persist-credentials: false`.
- Los inputs llegan a los scripts por variables de entorno, no interpolados en el código
  del paso.
- `drive-smoke-test` no referencia `NEON_BACKUP_DATABASE_URL` en ningún paso: no la recibe
  como variable y no abre conexión a ninguna base. Sigue corriendo dentro de
  `production-backup` (ver "Riesgos y decisiones pendientes").
- La URL de Neon se enmascara en logs. En GitHub Actions se pasa por archivo al
  contenedor y no aparece en la línea de comandos del runner; en ejecuciones locales sin
  Docker se pasa con `--dbname`, nunca se imprime.
- Los archivos temporales se crean con `umask 077` y se eliminan al finalizar.
- El backup usa un rol de PostgreSQL con permisos mínimos de lectura.
- La restauración sólo se permite sobre una base llamada `restore_test`, vacía y aislada.
- El cron permanece desactivado hasta configurar `BACKUPS_ENABLED=true` y los secretos.

## Riesgos y decisiones pendientes

### Contradicción con `docs/GIT_WORKFLOW.md`

`docs/GIT_WORKFLOW.md` establece:

- §5: el CI "nunca usa secretos y nunca toca una base real".
- §6.1: `ci.yml` es el único workflow, sin secretos.
- §6.3: "Ningún workflow de GitHub recibe credenciales de producción".

Este workflow recibe la URL de Neon Production y una credencial de Google Drive. **Esa
excepción no está autorizada.** Este runbook no cambia la política: documenta el conflicto
para que el responsable decida antes de activar nada. Mientras no haya una decisión
registrada, no cargar `NEON_BACKUP_DATABASE_URL` en `production-backup` ni poner
`BACKUPS_ENABLED=true`.

El repositorio es **público**: el código del workflow y sus ejecuciones (logs, nombres de
jobs, resultados) son visibles para cualquiera. Los secretos no, pero cualquier error que
los filtre sería público.

| Alternativa | Ventajas | Riesgos y costos |
| --- | --- | --- |
| **A. Excepción documentada** en `GIT_WORKFLOW.md` para este workflow, con environment restringido a `main`, *Required reviewers* y rol de solo lectura | Igual a Sistema de Seguros; sin infraestructura nueva | Credenciales de Production dentro de GitHub Actions de un repo público. Quien pueda fusionar en `main` puede cambiar el workflow y exfiltrar la URL; el rol de solo lectura igual permite leer todos los datos personales. Cambia la política vigente |
| **B. Repositorio privado dedicado** sólo para backups, que contenga estos scripts | Los secretos de Production no quedan en el repo público; la política de este repo se mantiene sin excepciones | Un repositorio más que mantener y versionar en paralelo; también necesita restricción de ramas y revisión |
| **C. Fuera de GitHub**: cron en infraestructura propia o de producción (por ejemplo un job programado del proveedor que ya tiene las credenciales de Production) | Coherente con §6.3: las credenciales sólo viven en servicios de producción | Requiere otro mecanismo de despliegue, monitoreo y alertas; menos visibilidad del historial |
| **D. Sólo backups nativos de Neon** (historial/PITR, snapshots) sin export externo | Sin credenciales nuevas fuera de Neon | No es una copia independiente del proveedor: no protege ante pérdida de la cuenta o del proyecto de Neon |

Cualquiera que se elija, el registro de la decisión (quién autoriza, alcance y fecha) debe
quedar en `GIT_WORKFLOW.md` o en un ADR en `docs/decisions/` antes de la activación.

### Otros riesgos conocidos

- **`drive-smoke-test` corre en `production-backup`.** Ningún paso referencia la URL de
  Neon, pero el job tiene acceso al contexto de secretos de ese environment: una versión
  modificada del workflow en `main` podría referenciarla. La restricción a `main` y la
  revisión de PR mitigan el riesgo. Alternativa de endurecimiento, no aplicada porque el
  alcance pide un único environment: un environment separado sólo con las credenciales de
  Drive (duplica la rotación de la cuenta de servicio).
- **Un backup manual lee y exporta datos personales de Production.** No es destructivo,
  pero es una operación sensible.
- **Sin entorno de prueba del workflow.** Al no haber destino development, la primera
  ejecución real del job `backup` es contra Production. Mitigación: validación local con
  un PostgreSQL desechable (ver "Validación local sin Production") y backup manual
  supervisado antes de habilitar el cron.

## Configuración de GitHub

Un único **GitHub Environment**: `production-backup`. No crear un environment de
development para este workflow.

### Restricción de ramas antes de cargar secretos

Configurar en *Settings → Environments → production-backup → Deployment branches*
**sólo la rama `main`**. Hacerlo **antes** de cargar cualquier secreto:

1. Crear el environment vacío.
2. Restringirlo a `main`.
3. Recomendado: agregar *Required reviewers*, para que un backup (manual o programado)
   requiera la aprobación de una persona.
4. Recién entonces cargar sus secretos y variables.

Mientras el environment no esté restringido, cualquier rama que contenga una versión
modificada del workflow podría ejecutarlo manualmente y recibir sus secretos. En un
repositorio público esto expone credenciales reales. No ampliar la restricción a ramas
`feat/*`.

> Con *Required reviewers*, cada ejecución del cron queda esperando aprobación. Si se
> quiere un cron sin intervención, evaluar la aprobación sólo para ejecuciones manuales o
> aceptar explícitamente el cron sin revisión.

### Secrets (environment `production-backup`)

| Nombre | Valor |
| --- | --- |
| `GDRIVE_SERVICE_ACCOUNT_JSON` | JSON de la cuenta de servicio con acceso a la carpeta de Gestión Personal |
| `NEON_BACKUP_DATABASE_URL` | URL directa de Neon Production con el rol `gp_backup_prod` |

### Variables

| Nombre | Alcance | Ejemplo | Uso |
| --- | --- | --- | --- |
| `GDRIVE_FOLDER_ID` | Environment `production-backup` | ID de la carpeta, no la URL | Raíz de backups en Drive |
| `BACKUPS_ENABLED` | **Repositorio** | `false` inicialmente | Habilita el cron sólo cuando vale `true` |

`BACKUPS_ENABLED` **debe** ser una variable de **repositorio** de GitHub Actions
(*Settings → Secrets and variables → Actions → Variables*, pestaña *Variables*, sin
environment). Se evalúa en el `if` de los jobs, antes de que el environment esté resuelto.
Si se crea como variable de environment, el cron no la verá y quedará salteado en
silencio.

No reutilizar la `DATABASE_URL` pooled de Render. La URL de backup debe usar el endpoint
directo de Production e incluir `sslmode=require`. No debe incluir parámetros de Prisma
como `schema=`; el script los rechaza porque libpq no los acepta.

El workflow fija `pg_dump` en PostgreSQL 18, compatible con la versión mayor de Neon. Al
actualizar la versión mayor del servidor, actualizar `PG_DUMP_DOCKER_IMAGE`, ejecutar un
backup manual y probar una restauración antes de reactivar el cron.

`GDRIVE_FOLDER_ID` limita `rclone` directamente a la carpeta compartida con la cuenta de
servicio. No configurar `shared_with_me` junto con esa raíz: las subcarpetas creadas por
la cuenta de servicio no se consideran elementos "compartidos conmigo" y luego no pueden
verificarse ni reutilizarse.

## Estructura en Drive

```text
<GDRIVE_FOLDER_ID>/            # carpeta exclusiva de Gestión Personal
├── connection-tests/          # archivos de la prueba de acceso
├── daily/<timestamp>/         # backup diario (o semanal/mensual según el día)
├── weekly/<timestamp>/
├── monthly/<timestamp>/
└── pre-migration/<timestamp>/
```

Cada carpeta de backup contiene:

```text
gestion-personal-production_<timestamp>.sql.gz
gestion-personal-production_<timestamp>.sql.gz.sha256
```

El prefijo `gestion-personal-production` lo fija el workflow y distingue estos dumps de
los de Sistema de Seguros.

El timestamp es UTC (`AAAA-MM-DDTHH-MM-SSZ`). La clasificación diaria/semanal/mensual se
calcula con la fecha UTC del run (a las 08:00 UTC coincide con la fecha de Argentina):
día 1 → `monthly`, domingo → `weekly`, resto → `daily`. Los backups manuales usan el
`tier` elegido en el dispatch.

No hay retención automática en esta etapa. La carpeta crece hasta que se implemente una
poda controlada (ver "Limitaciones y pendientes").

## Activación

Precondición: decisión registrada sobre la contradicción con `GIT_WORKFLOW.md` (ver
"Riesgos y decisiones pendientes") y workflow fusionado en `main` por el flujo normal de
PR.

1. Confirmar que `BACKUPS_ENABLED=false` como variable de **repositorio**.
2. Crear el environment `production-backup`, restringirlo a `main` y, opcionalmente,
   agregar *Required reviewers*, **antes** de cargar secretos.
3. Crear una carpeta privada de Drive exclusiva para Gestión Personal (distinta de la de
   Sistema de Seguros) y compartirla con la cuenta de servicio.
4. Cargar `GDRIVE_SERVICE_ACCOUNT_JSON` y `GDRIVE_FOLDER_ID` en `production-backup`.
5. Desde `main`, ejecutar `drive-smoke-test` y confirmar el archivo en
   `connection-tests/`. Este paso todavía no necesita la credencial de Neon.
6. Crear el rol `gp_backup_prod` en Neon Production (ver abajo) y cargar
   `NEON_BACKUP_DATABASE_URL` en `production-backup`.
7. Desde `main`, ejecutar `backup` con `tier=pre-migration` y
   `confirm_production=PRODUCTION`.
8. Restaurar ese dump en una base aislada `restore_test` y validar conteos (ver
   "Restauración segura").
9. Recién entonces cambiar la variable de repositorio `BACKUPS_ENABLED=true`.
10. Verificar la primera ejecución del cron en la pestaña Actions.

Si cualquiera de los pasos falla, volver `BACKUPS_ENABLED` a `false` antes de continuar.

### Rol de backup en Neon

Crear un rol dedicado, distinto del rol de la aplicación, sin permisos de escritura:

```sql
CREATE ROLE gp_backup_prod LOGIN PASSWORD '<contraseña aleatoria>' INHERIT
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
GRANT CONNECT ON DATABASE <base_produccion> TO gp_backup_prod;
GRANT pg_read_all_data TO gp_backup_prod;
ALTER ROLE gp_backup_prod SET default_transaction_read_only = on;
```

`INHERIT` es necesario para que `pg_read_all_data` aplique. El rol no debe poder crear,
modificar ni borrar datos. Guardar la contraseña en el gestor de secretos y cargarla sólo
como `NEON_BACKUP_DATABASE_URL` en `production-backup`.

## Operación manual

Desde *Actions → Neon production backup → Run workflow*, siempre sobre `main`:

| Campo | Valor |
| --- | --- |
| `operation` | `drive-smoke-test` (por defecto) o `backup` |
| `tier` | Sólo para `backup`: `daily`, `weekly`, `monthly` o `pre-migration` |
| `confirm_production` | Sólo para `backup`: escribir exactamente `PRODUCTION` |

| Operación | Efecto |
| --- | --- |
| `drive-smoke-test` | Sube un archivo inocuo a `connection-tests/` de la carpeta de Production y verifica que exista. No usa la credencial de Neon |
| `backup` | Ejecuta el backup completo de Neon Production y lo sube con el `tier` indicado |

Un backup manual no requiere `BACKUPS_ENABLED=true`. La variable sólo controla el cron.

### Advertencias sobre ejecución manual

- Un `backup` manual **lee y exporta datos personales de Production**. No es destructivo,
  pero debe tratarse como operación sensible. No ejecutarlo para "probar" el workflow:
  para eso existe `drive-smoke-test` y la validación local.
- Desde una rama distinta de `main`, o sin `confirm_production=PRODUCTION`,
  `validate-request` falla antes de que se resuelva el environment.
- `BACKUPS_ENABLED=false` **no** bloquea las ejecuciones manuales: sólo desactiva el cron.

## Restauración segura

### 1. Contener el incidente

1. Identificar la hora del borrado o la corrupción.
2. Detener temporalmente las escrituras del backend si el incidente sigue activo.
3. Preservar Production para investigación.
4. Elegir un backup anterior al incidente.

### 2. Crear un destino aislado

1. Crear una branch de recuperación con compute propio en Neon, o un proyecto temporal.
2. Crear dentro de ese destino una base PostgreSQL vacía llamada **`restore_test`**.
3. Obtener la URL **directa** de esa base.
4. Verificar hostname, branch y nombre de base antes de continuar.

Una branch clonada de Production ya contiene datos. No cargar el dump encima de esas
tablas: crear una base vacía dentro del destino o usar un proyecto limpio.

### 3. Descargar y validar

Descargar el `.sql.gz` y su `.sha256` a la misma carpeta. Verificar que el nombre empiece
con `gestion-personal-production_` (y no con un prefijo de otro sistema) antes de
restaurar.

```bash
sha256sum --check gestion-personal-production_<timestamp>.sql.gz.sha256
gzip -t gestion-personal-production_<timestamp>.sql.gz
```

En macOS, si no hay `sha256sum`, usar `shasum -a 256 -c`.

### 4. Restaurar

```bash
RESTORE_DATABASE_URL='postgresql://.../restore_test?sslmode=require' \
  bash scripts/restore-neon-backup.sh gestion-personal-production_<timestamp>.sql.gz
```

El script verifica checksum y gzip, exige que la base se llame `restore_test` y esté
vacía, y pide escribir `RESTAURAR`. La restauración corre en una sola transacción: si
falla, no deja la base a medio restaurar.

### 5. Verificar

Consultas mínimas sobre `restore_test`:

```sql
SELECT COUNT(*) FROM public._prisma_migrations;

SELECT COUNT(*) FROM public."Employee";
SELECT COUNT(*) FROM public."WorkShift";
SELECT COUNT(*) FROM public."Novelty";
SELECT COUNT(*) FROM public."User";
SELECT COUNT(*) FROM public."AuditLog";
SELECT COUNT(*) FROM public."StorageFile";
SELECT COUNT(*) FROM public."ClockPunchAttempt";
```

Además:

- Comparar los conteos con el estado esperado del momento del backup.
- Verificar que la última migración de `_prisma_migrations` sea la esperada.
- Revisar secuencias y relaciones entre empleados, fichadas, novedades y auditoría.
- Probar login y endpoints críticos con un backend aislado apuntando a `restore_test`.
- No ejecutar seeds ni jobs automáticos durante la prueba.

### 6. Recuperar el servicio

La primera opción es apuntar temporalmente Render a la base restaurada, actualizando
juntas `DATABASE_URL` y `DIRECT_URL` para que ambas correspondan al mismo destino. Hacer
smoke tests antes de reabrir escrituras. No borrar la base dañada hasta cerrar el
incidente.

## Validación local sin Production

Las pruebas de desarrollo de los scripts se hacen sin credenciales reales, nunca contra
Neon (ni Production ni development) ni contra Drive:

1. `bash -n` sobre los tres scripts.
2. Validar la sintaxis YAML del workflow y `actionlint`.
3. Validaciones de entrada de `backup-neon-to-drive.sh` con valores **ficticios**: variable
   faltante, `BACKUP_TIER` inválido, `BACKUP_FILE_PREFIX` inválido, URL con `-pooler` y
   URL con `schema=`. El script las rechaza antes de llamar a `pg_dump` o `rclone`. No
   ejecutarlo con una combinación de valores válida: llegaría a `pg_dump` y a `rclone`.
4. Restauración: generar un dump de prueba directamente con `pg_dump` 18 contra un
   PostgreSQL local desechable con datos sembrados (no con el script de backup),
   comprimirlo con `gzip`, calcular su `.sha256` y restaurarlo con
   `restore-neon-backup.sh` en una base vacía `restore_test`; comparar conteos.
5. Probar los fallos de la restauración: checksum alterado, gzip corrupto, destino no
   vacío y nombre de base distinto de `restore_test`.

El tramo de subida (`rclone` → Drive) **no tiene simulación local**: el script siempre
genera una configuración `type = drive` y escribe en `backup-drive:`, y el repositorio no
incluye un mock de `rclone` validado. Ese tramo sólo se verifica con `drive-smoke-test`
desde `main` y con el primer backup manual supervisado (ver "Activación"). Agregar un mock
validado de `rclone` queda como pendiente.

## Limitaciones y pendientes

Esta etapa replica el sistema de Seguros sin agregar:

- **Cifrado adicional** de los dumps antes de subirlos. Los archivos contienen datos
  personales (DNI, legajos, datos salariales y de salud) y hoy dependen del cifrado en
  reposo de Google Drive y de los permisos de la carpeta.
- **Retención automática** (30 diarios / 12 mensuales). Hoy no se borra nada; el
  almacenamiento crece indefinidamente.
- **Monitoreo externo** (dead-man switch). Si GitHub deshabilita el cron por inactividad
  o el workflow falla, no hay alerta fuera de GitHub.
- **PITR / restore point de Neon** como complemento para un RPO menor a 24 horas.
- **Rotación programada** de la clave de la cuenta de servicio y de la contraseña del rol.
- **Validación profunda post-restore** automatizada (hoy es manual y por muestreo).
