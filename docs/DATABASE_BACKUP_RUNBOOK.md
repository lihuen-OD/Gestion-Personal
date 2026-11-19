# Runbook: backup de PostgreSQL de producción

## Alcance

Este procedimiento respalda diariamente el esquema y los datos PostgreSQL de la base
de producción de Gestión Personal en Neon hacia una carpeta privada de Google Drive.

- Sólo se respalda PostgreSQL: **no** incluye fotos, documentos ni ningún otro archivo
  almacenado en Google Drive, Cloudinary u otro storage.
- No se modifican el backend, el frontend, el fichador, Prisma ni las migraciones.
- No se elimina ningún backup automáticamente: la retención es una etapa pendiente.
- El backup es de solo lectura y no altera la base de origen.

## Arquitectura

```text
Neon PostgreSQL 18
  production (cron)  ·  development/demo (pruebas manuales)
        │  URL directa, TLS, rol de backup de solo lectura
        ▼
GitHub Actions — .github/workflows/database-backup.yml
        │  GitHub Environment: production-backup | development-backup
        │  pg_dump 18 (contenedor oficial postgres:18-bookworm)
        │  → SQL plano → gzip -9
        │  → SHA-256
        ▼
rclone con cuenta de servicio
        ▼
Google Drive privado: <carpeta raíz configurada en GDRIVE_FOLDER_ID>
```

El cron corre a las **05:00 de Argentina** (`0 8 * * *` UTC; Argentina es UTC-3 todo
el año) y siempre contra `production-backup`. GitHub sólo ejecuta schedules desde la rama
predeterminada (`main`) y puede demorar algunos minutos la ejecución programada.

El workflow **no** se dispara en pull requests ni en pushes. Sólo tiene dos entradas:

- `schedule`, únicamente si `BACKUPS_ENABLED` vale exactamente `true`; usa Production.
- `workflow_dispatch`, para pruebas de Drive y backups manuales; usa
  `development-backup` por defecto.

## Controles de seguridad

- Los secretos viven en GitHub Environments separados, nunca en el código ni en variables
  de repositorio:
  - `development-backup`: base de prueba (Neon development o demo).
  - `production-backup`: Neon Production.
- Las ejecuciones manuales usan `development-backup` por defecto. Un backup manual de
  Production exige elegir `production-backup`, ejecutar desde `main` y escribir
  `PRODUCTION` en el campo de confirmación.
- Cada job valida el destino en un job previo (`validate-target`) que no recibe secretos.
- El workflow no se ejecuta en pull requests ni en pushes, por lo que un PR o una rama de
  funcionalidad no recibe secretos.
- Los environments están restringidos a `main` (*Deployment branches*). Una rama de
  funcionalidad no puede resolver sus secretos aunque modifique el workflow.
- La URL de Neon se enmascara en logs. En GitHub Actions se pasa por archivo al
  contenedor y no aparece en la línea de comandos del runner; en ejecuciones locales sin
  Docker se pasa con `--dbname`, nunca se imprime.
- Los archivos temporales se crean con `umask 077` y se eliminan al finalizar.
- El backup usa un rol de PostgreSQL con permisos mínimos de lectura.
- La restauración sólo se permite sobre una base llamada `restore_test`, vacía y aislada.
- El cron permanece desactivado hasta configurar `BACKUPS_ENABLED=true` y los secretos.

> **Decisión pendiente:** `docs/GIT_WORKFLOW.md` §6.3 establece que ningún workflow de
> GitHub recibe credenciales de producción. Este workflow es una excepción deliberada
> solicitada para replicar el esquema de Sistema-de-Seguros. Antes de activarlo hay que
> aceptar y documentar esa excepción, o mover el workflow a un repositorio privado
> dedicado. La separación de environments, la restricción a `main` y la confirmación
> manual reducen la exposición, pero no eliminan la excepción.

## Configuración de GitHub

Se usan dos **GitHub Environments**, con secretos y variables separados:

| Environment | Base | Uso |
| --- | --- | --- |
| `development-backup` | Neon development o demo | Pruebas manuales de Drive y de backup. **Destino por defecto.** |
| `production-backup` | Neon Production | Cron diario y backup manual excepcional desde `main`. |

Nunca cargar la credencial de Production en `development-backup` ni reutilizar el mismo
rol o la misma carpeta de Drive para ambos destinos.

### Restricción de ramas antes de cargar secretos

Configurar en cada environment, en *Settings → Environments → Deployment branches*,
**sólo la rama `main`**. Hacerlo **antes** de cargar cualquier secreto:

1. Crear el environment vacío.
2. Restringirlo a `main`.
3. Recién entonces cargar sus secretos y variables.

Mientras un environment no esté restringido, cualquier rama que contenga una versión
modificada del workflow podría ejecutarlo manualmente y recibir sus secretos. En un
repositorio público esto expone credenciales reales. Si además se exige aprobación manual
(*Required reviewers*) en `production-backup`, un backup manual de Production queda
aprobado por una persona, no sólo por quien lo dispara.

Con ambos environments restringidos a `main`, una ejecución manual desde una rama de
funcionalidad no resuelve sus secretos y falla. Las pruebas de la fase A se hacen entonces
desde `main`, una vez integrado el workflow. No ampliar la restricción a ramas `feat/*`.

### Secrets

| Nombre | `development-backup` | `production-backup` |
| --- | --- | --- |
| `GDRIVE_SERVICE_ACCOUNT_JSON` | Cuenta de servicio | Cuenta de servicio |
| `NEON_BACKUP_DATABASE_URL` | URL directa de la base de prueba | URL directa de Neon Production |

### Variables

| Nombre | Alcance | Ejemplo | Uso |
| --- | --- | --- | --- |
| `GDRIVE_FOLDER_ID` | Por environment | ID de la carpeta, no la URL | Raíz de backups en Drive |
| `BACKUPS_ENABLED` | **Repositorio** | `false` inicialmente | Habilita el cron sólo cuando vale `true` |

`BACKUPS_ENABLED` **debe** ser una variable de **repositorio** de GitHub Actions
(*Settings → Secrets and variables → Actions → Variables*, pestaña *Variables*, sin
environment). Se evalúa en el `if` del job, antes de que el environment esté resuelto. Si
se crea como variable de environment, el cron no la verá y quedará salteado en silencio.

Las variables de environment (`GDRIVE_FOLDER_ID`) sí se cargan dentro de cada environment,
con una carpeta de Drive distinta por destino.

No reutilizar la `DATABASE_URL` pooled de Render. La URL de backup debe usar el endpoint
directo de la rama correcta e incluir `sslmode=require`. No debe incluir parámetros de
Prisma como `schema=`; el script los rechaza porque libpq no los acepta.

El workflow fija `pg_dump` en PostgreSQL 18, compatible con la versión mayor de Neon. Al
actualizar la versión mayor del servidor, actualizar `PG_DUMP_DOCKER_IMAGE`, ejecutar un
backup manual y probar una restauración antes de reactivar el cron.

`GDRIVE_FOLDER_ID` limita `rclone` directamente a la carpeta compartida con la cuenta de
servicio. No configurar `shared_with_me` junto con esa raíz: las subcarpetas creadas por
la cuenta de servicio no se consideran elementos "compartidos conmigo" y luego no pueden
verificarse ni reutilizarse.

## Estructura en Drive

```text
<GDRIVE_FOLDER_ID>/
├── connection-tests/          # archivos de la prueba de acceso
├── daily/<timestamp>/         # backup diario (o semanal/mensual según el día)
├── weekly/<timestamp>/
├── monthly/<timestamp>/
└── pre-migration/<timestamp>/
```

Cada carpeta de backup contiene:

```text
# environment production-backup (cron y backup manual de Production)
gestion-personal-production_<timestamp>.sql.gz
gestion-personal-production_<timestamp>.sql.gz.sha256

# environment development-backup (pruebas)
gestion-personal-development_<timestamp>.sql.gz
gestion-personal-development_<timestamp>.sql.gz.sha256
```

Cada environment apunta a su propia carpeta de Drive: los dumps de prueba no se mezclan
con los de Production. Usar además prefijos distintos evita restaurar por error un dump de
development creyendo que es de Production.

El timestamp es UTC (`AAAA-MM-DDTHH-MM-SSZ`). La clasificación diaria/semanal/mensual se
calcula con la fecha UTC del run: día 1 → `monthly`, domingo → `weekly`, resto → `daily`.
Los backups manuales usan el `tier` elegido en el dispatch.

No hay retención automática en esta etapa. La carpeta crece hasta que se implemente una
poda controlada (ver "Pendientes").

## Activación gradual

La activación tiene dos fases independientes. Production no se habilita hasta que la
fase de prueba esté cerrada y validada.

### Fase A — Pruebas con Neon development

1. Confirmar que `BACKUPS_ENABLED=false` como variable de **repositorio**.
2. Crear el environment `development-backup` y restringirlo a `main`.
3. Crear una carpeta privada de Drive para pruebas y compartirla con la cuenta de
   servicio.
4. Cargar en `development-backup`:
   - `GDRIVE_SERVICE_ACCOUNT_JSON`
   - `GDRIVE_FOLDER_ID`
   - `NEON_BACKUP_DATABASE_URL` con la URL directa de Neon development o demo.
5. Crear el rol de backup de solo lectura en esa base (ver "Rol de backup en Neon").
6. Desde *Actions → Neon database backup → Run workflow*, ejecutar `drive-smoke-test` con
   `target_environment=development-backup` y confirmar el archivo en `connection-tests/`.
7. Ejecutar `backup` con `target_environment=development-backup` y el `tier` deseado.
8. Restaurar ese dump en una base vacía `restore_test` y validar Prisma, tablas,
   secuencias y conteos (ver "Restauración segura").
9. Comparar los conteos con la base de prueba de origen.

Ningún paso de esta fase usa credenciales ni carpeta de Production.

### Fase B — Activación de Production

1. Crear el environment `production-backup` y restringirlo a `main` **antes** de cargar
   secretos. Opcional pero recomendado: agregar *Required reviewers*.
2. Crear la carpeta privada definitiva de Drive y compartirla con la cuenta de servicio de
   Production.
3. Crear el rol `gp_backup_prod` en Neon Production (ver abajo).
4. Cargar `NEON_BACKUP_DATABASE_URL`, `GDRIVE_SERVICE_ACCOUNT_JSON` y `GDRIVE_FOLDER_ID`
   en `production-backup`. `BACKUPS_ENABLED` sigue en `false` a nivel repositorio.
5. Desde `main`, ejecutar manualmente `drive-smoke-test` con
   `target_environment=production-backup` y confirmar el archivo en `connection-tests/`.
6. Desde `main`, ejecutar manualmente `backup` con
   `target_environment=production-backup`, `tier=pre-migration` y
   `confirm_production=PRODUCTION`.
7. Restaurar ese dump en una base aislada `restore_test` y validar conteos.
8. Recién entonces cambiar la variable de repositorio `BACKUPS_ENABLED=true`.
9. Verificar la primera ejecución del cron en la pestaña Actions.

Si cualquiera de los pasos falla, volver `BACKUPS_ENABLED` a `false` antes de continuar.

### Rol de backup en Neon

Crear un rol dedicado, distinto del rol de la aplicación, sin permisos de escritura. Usar
un rol por destino: `gp_backup_dev` en la base de prueba y `gp_backup_prod` en Production,
con contraseñas independientes:

```sql
CREATE ROLE gp_backup_prod LOGIN PASSWORD '<contraseña aleatoria>' INHERIT
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
GRANT CONNECT ON DATABASE <base_produccion> TO gp_backup_prod;
GRANT pg_read_all_data TO gp_backup_prod;
ALTER ROLE gp_backup_prod SET default_transaction_read_only = on;
```

`INHERIT` es necesario para que `pg_read_all_data` aplique. El rol no debe poder crear,
modificar ni borrar datos. Repetir el bloque en la base de prueba con `gp_backup_dev` y
otra contraseña. Guardar cada contraseña en el gestor de secretos y cargarla sólo como
`NEON_BACKUP_DATABASE_URL` en el environment correspondiente.

## Operación manual

Desde *Actions → Neon database backup → Run workflow*:

| Campo | Valor |
| --- | --- |
| `operation` | `drive-smoke-test` (por defecto) o `backup` |
| `target_environment` | `development-backup` (por defecto) o `production-backup` |
| `tier` | Sólo para `backup`: `daily`, `weekly`, `monthly` o `pre-migration` |
| `confirm_production` | Escribir `PRODUCTION` sólo para un backup manual de Production |

| Operación | Efecto |
| --- | --- |
| `drive-smoke-test` | Sube un archivo inocuo a `connection-tests/` del environment elegido y verifica que exista |
| `backup` | Ejecuta el backup completo y lo sube al environment elegido con el `tier` indicado |

Un backup manual no requiere `BACKUPS_ENABLED=true`. La variable sólo controla el cron.

### Advertencias sobre ejecución manual

- El destino por defecto es `development-backup`. No cambiarlo a Production por costumbre.
- Un `backup` manual con `target_environment=production-backup` **lee y exporta datos
  personales de Production**. No es destructivo, pero debe tratarse como operación
  sensible.
- Ese backup manual sólo se acepta desde `main` y con `confirm_production=PRODUCTION`. En
  cualquier otra rama o sin la confirmación, `validate-target` falla antes de resolver el
  environment.
- El `drive-smoke-test` no recibe `NEON_BACKUP_DATABASE_URL`: no abre conexión a ninguna
  base.
- No ejecutar un backup de Production para "probar" el workflow. Para eso existe
  `development-backup`.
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

Descargar el `.sql.gz` y su `.sha256` a la misma carpeta. Los dumps de Production se
llaman `gestion-personal-production_<timestamp>.sql.gz`; los de prueba,
`gestion-personal-development_<timestamp>.sql.gz`. Verificar el prefijo antes de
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

Las pruebas de desarrollo se hacen contra un PostgreSQL local o un contenedor, nunca
contra Neon Production:

1. `bash -n` sobre los tres scripts.
2. Validar la sintaxis YAML del workflow.
3. Generar un dump con un PostgreSQL de prueba (por ejemplo PostgreSQL 18 local) usando
   el script de backup y un `rclone` simulado o una carpeta local.
4. Verificar gzip, SHA-256 y que el SQL contenga las tablas sembradas.
5. Restaurar ese dump en una base vacía `restore_test` y comparar conteos.
6. Probar fallos: variable faltante, checksum alterado, gzip corrupto, destino no vacío,
   nombre de base distinto de `restore_test` y `BACKUP_FILE_PREFIX` inválido.
7. Repetir el backup con `BACKUP_FILE_PREFIX=gestion-personal-development` y confirmar el
   nombre del archivo.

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

Riesgo conocido: el repositorio de Gestion-Personal es público y
`docs/GIT_WORKFLOW.md` §6.3 prohíbe que un workflow reciba credenciales de producción.
Mantener los secretos únicamente en cada environment, restringir ambos a `main`, no cargar
credenciales de Production en `development-backup` y revisar cualquier cambio al workflow
antes de fusionarlo.
