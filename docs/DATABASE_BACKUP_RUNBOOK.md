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
Neon PostgreSQL 18 (rama production)
        │  URL directa, TLS, rol de backup de solo lectura
        ▼
GitHub Actions — .github/workflows/database-backup.yml
        │  pg_dump 18 (contenedor oficial postgres:18-bookworm)
        │  → SQL plano → gzip -9
        │  → SHA-256
        ▼
rclone con cuenta de servicio
        ▼
Google Drive privado: <carpeta raíz configurada en GDRIVE_FOLDER_ID>
```

El cron corre a las **05:00 de Argentina** (`0 8 * * *` UTC; Argentina es UTC-3 todo
el año). GitHub puede demorar algunos minutos la ejecución programada.

El workflow **no** se dispara en pull requests ni en pushes. Sólo tiene dos entradas:

- `schedule`, y únicamente si `BACKUPS_ENABLED` vale exactamente `true`.
- `workflow_dispatch`, para pruebas de Drive y backups manuales.

## Controles de seguridad

- Los secretos viven en el GitHub Environment `production-backup`, nunca en el código.
- El workflow no se ejecuta en pull requests, por lo que un PR no recibe secretos.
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
> dedicado.

## Configuración de GitHub

Environment requerido: `production-backup`.

Al activar, restringir el environment a la rama `main` (*Deployment branches*), para que
sólo la rama por defecto pueda obtener los secretos. Durante las pruebas previas a la
integración, usar un environment de prueba separado con credenciales de una base que no
sea Production.

### Secrets

| Nombre | Uso |
| --- | --- |
| `GDRIVE_SERVICE_ACCOUNT_JSON` | JSON completo de la cuenta de servicio de Google |
| `NEON_BACKUP_DATABASE_URL` | URL **directa** de Neon para el rol dedicado de backup |

### Variables

| Nombre | Ejemplo | Uso |
| --- | --- | --- |
| `GDRIVE_FOLDER_ID` | ID de la carpeta, no la URL completa | Raíz de backups en Drive |
| `BACKUPS_ENABLED` | `false` inicialmente | Habilita el cron solamente cuando vale `true` |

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
gestion-personal-production_<timestamp>.sql.gz
gestion-personal-production_<timestamp>.sql.gz.sha256
```

El timestamp es UTC (`AAAA-MM-DDTHH-MM-SSZ`). La clasificación diaria/semanal/mensual se
calcula con la fecha UTC del run: día 1 → `monthly`, domingo → `weekly`, resto → `daily`.
Los backups manuales usan el `tier` elegido en el dispatch.

No hay retención automática en esta etapa. La carpeta crece hasta que se implemente una
poda controlada (ver "Pendientes").

## Activación gradual

1. Mantener `BACKUPS_ENABLED=false`.
2. Crear la carpeta privada de Drive y compartirla con la cuenta de servicio.
3. Configurar `GDRIVE_SERVICE_ACCOUNT_JSON` y `GDRIVE_FOLDER_ID` en el environment.
4. Ejecutar manualmente `Neon production backup` con `drive-smoke-test` y confirmar el
   archivo en `connection-tests/`.
5. Crear un rol PostgreSQL de backup con permisos mínimos (ver abajo).
6. Probar `backup` contra una base de prueba (por ejemplo `development` o `demo`) usando
   un environment de prueba separado. No usar credenciales de Production para esta
   validación.
7. Restaurar ese dump en una base vacía temporal `restore_test` y validar Prisma, tablas,
   secuencias y conteos.
8. Configurar `NEON_BACKUP_DATABASE_URL` de Production en el environment, con aprobación
   explícita.
9. Ejecutar un backup manual de Production y restaurarlo en una base aislada.
10. Recién entonces cambiar `BACKUPS_ENABLED=true`.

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
como `NEON_BACKUP_DATABASE_URL` en GitHub.

## Operación manual

Desde *Actions → Neon production backup → Run workflow*:

| Operación | Efecto |
| --- | --- |
| `drive-smoke-test` | Sube un archivo inocuo a `connection-tests/` y verifica que exista |
| `backup` | Ejecuta el backup completo y lo sube con el `tier` elegido |

Un backup manual no requiere `BACKUPS_ENABLED=true`. La variable sólo controla el cron.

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

Descargar el `.sql.gz` y su `.sha256` a la misma carpeta:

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
6. Probar fallos: variable faltante, checksum alterado, gzip corrupto, destino no vacío y
   nombre de base distinto de `restore_test`.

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
Mantener los secretos únicamente en el environment, restringirlo a `main` y revisar
cualquier cambio al workflow antes de fusionarlo.
