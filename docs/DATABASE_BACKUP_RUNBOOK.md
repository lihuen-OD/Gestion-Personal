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
        │  pg_dump 18 (imagen oficial postgres:18-bookworm fijada por digest)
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
  `production-backup` (ver "Riesgos residuales").
- En GitHub Actions, el script registra como secreto (`::add-mask::`) cada componente de
  la URL de Neon: usuario, contraseña, host, endpoint (`ep-…`) y base, codificados y
  decodificados, además de la URL completa. GitHub por sí solo enmascara sólo el valor
  completo de cada secreto. Cada valor se escapa según el protocolo de comandos de
  Actions (`%` → `%25`, CR → `%0D`, LF → `%0A`) y, si tiene saltos de línea, también se
  registra cada línea por separado: el log se enmascara línea por línea.
- La salida de error de `pg_dump` y del contenedor **nunca se imprime**: se guarda en el
  directorio temporal y el log sólo muestra una causa genérica (autenticación, conexión,
  TLS, permisos, versión, endpoint de Neon, Docker o "no clasificada") y el código de
  salida. El éxito o el fallo del backup siempre quedan visibles.
- La URL se pasa por archivo al contenedor y no aparece en la línea de comandos del
  runner; en ejecuciones locales sin Docker se pasa con `--dbname`, nunca se imprime.
- `actions/checkout` está fijada por SHA completo y la imagen de `pg_dump` por digest; el
  script rechaza una imagen sin digest y `docker run` no descarga imágenes por su cuenta
  (`--pull never`, tras un `docker pull` explícito del digest).
- Los archivos temporales se crean con `umask 077` y se eliminan al finalizar.
- El backup usa un rol de PostgreSQL con permisos mínimos de lectura.
- La restauración sólo se permite sobre una base llamada `restore_test`, vacía y aislada.
- El cron permanece desactivado hasta configurar `BACKUPS_ENABLED=true` y los secretos.

## Excepción de seguridad y riesgos

### Excepción vigente

`docs/GIT_WORKFLOW.md` §6.3 prohíbe que un workflow de GitHub reciba credenciales de
producción. **§6.4 registra la única excepción** (decisión del responsable, 2026-12-09):
este workflow y el environment `production-backup`, sólo para el backup lógico de Neon
Production hacia Drive. `ci.yml` y cualquier otro workflow siguen sin secretos; ningún
otro workflow puede declarar `production-backup`.

La excepción está **aprobada pero no activada** y la configuración **no está lista para
producción**. §6.4 fija las precondiciones (ruleset de `main`, escritura acotada,
configuración de Actions, P-1 y P-2 fusionados en `main`, revisión de workflows) y la
verificación de los controles efectivos de GitHub, que deben cumplirse y registrarse
antes de cargar `NEON_BACKUP_DATABASE_URL` o poner `BACKUPS_ENABLED=true`.

**Sin aprobación manual, por diseño.** El backup corre todos los días a las 05:00 sin
intervención humana, así que `production-backup` no usa *Required reviewers*: con esa
regla cada ejecución del cron quedaría esperando aprobación.

**Límite del environment.** Restringir `production-backup` a `main` no impide que **otro
workflow** que llegue a `main` declare ese environment y reciba sus secretos: la política
filtra por rama, no por archivo. Sin aprobación manual no hay una segunda barrera en el
environment: el control es qué entra a `main` (ruleset, escritura acotada y revisión de
workflows) y la configuración del repositorio descrita en §6.4.

El repositorio es **público**: el código del workflow y sus ejecuciones (logs, nombres de
jobs, resultados) son visibles para cualquiera. Los secretos no, pero cualquier dato que
se filtre en un log es público (ver "Protección de logs").

### Riesgos residuales

- **Escritura en `main` equivale a acceso a los secretos.** Mientras `main` no tenga
  protección (verificado el 2026-12-09: sin protección ni rulesets), cualquier persona o
  token con escritura puede publicar un workflow que lea `production-backup`.
- **Un solo mantenedor.** GitHub no deja aprobar el PR propio: no hay revisión de una
  segunda persona. El PR obligatorio con 0 aprobaciones y `CODEOWNERS` no protegen contra
  un error o una cuenta comprometida del propio responsable. Proteger la cuenta de GitHub
  con 2FA (llave de seguridad o app) y limitar los tokens personales es parte del control.
- **Sin aprobación del environment.** Cualquier job que corra desde `main` y declare
  `production-backup` recibe sus secretos sin que nadie lo vea antes. Es el costo aceptado
  de un cron sin intervención.
- **El rol de solo lectura igual lee todos los datos personales.** No puede modificar la
  base, pero una filtración de su URL expone la base completa.
- **`drive-smoke-test` corre en `production-backup`.** Ningún paso referencia la URL de
  Neon, pero el job tiene acceso al contexto de secretos de ese environment. Endurecimiento
  posible, no aplicado porque el alcance pide un único environment: un environment
  separado sólo con las credenciales de Drive.
- **Un backup manual lee y exporta datos personales de Production.** No es destructivo,
  pero es una operación sensible.
- **Salida de `rclone` sin sanear.** Sus errores se muestran tal cual: pueden incluir el
  ID de la carpeta, nombres de archivo o el correo de la cuenta de servicio, pero no la
  clave ni datos de Neon.
- **Dependencias no fijadas fuera de P-2.** `rclone` se instala desde los repositorios
  firmados de Ubuntu sin versión fija, y `ubuntu-latest` cambia con el tiempo. No reciben
  la URL de Neon, pero el job de backup sí recibe la credencial de Drive.
- **`actions/checkout` v4 declara Node 20.** Es el mismo commit que ya resolvía `v4`; si
  GitHub retira ese runtime, actualizar siguiendo "Actualización de dependencias
  fijadas".
- **Enmascarado de valores comunes.** Si el usuario o la base tienen nombres genéricos
  (por ejemplo `postgres`), GitHub los reemplaza por `***` en todo el log, incluso en
  textos inocuos. Usar el rol dedicado `gp_backup_prod`.
- **Sin entorno de prueba del workflow.** La primera ejecución real del job `backup` es
  contra Production. Mitigación: validación local (ver "Validación local sin Production")
  y backup manual supervisado antes de habilitar el cron.

### Controles P-1 y P-2

Implementados en `feat/automatic-database-backups` (P-1 y P-2 en `GIT_WORKFLOW.md` §6.4).
Siguen **bloqueando la activación** hasta que estén fusionados en `main`: no cargar
`NEON_BACKUP_DATABASE_URL` ni poner `BACKUPS_ENABLED=true` antes.

1. **P-1. Datos de conexión en logs públicos.** Enmascarado por componente y salida de
   error de `pg_dump` y del contenedor nunca impresa (ver "Controles de seguridad"). Lo
   cubre `scripts/tests/backup-neon-to-drive.test.sh` con errores ficticios que incluyen
   host, IP, usuario y un fragmento de datos, y con credenciales ficticias que contienen
   `%`, CR, LF y caracteres codificados: valida que cada `::add-mask::` sea un comando
   bien escapado, que el runner registre cada fragmento y que ninguno quede visible.
2. **P-2. Dependencias con acceso a secretos.** Verificadas el 2026-12-09 contra las
   fuentes oficiales:

   | Dependencia | Identificador fijado | Verificación |
   | --- | --- | --- |
   | `actions/checkout` | `11d5960a326750d5838078e36cf38b85af677262` (v4.4.0) | Tag `v4.4.0` del repositorio `actions/checkout`, release oficial no preliminar; commit con firma verificada por GitHub. Es el mismo commit al que apuntaba `v4` |
   | `postgres:18-bookworm` | `sha256:e742a2668255221388004f3a42b6150a2103f5054ab3a4a93ae9e4f01e551c35` | Índice multiplataforma de la imagen oficial `library/postgres` en Docker Hub; el digest coincide con el SHA-256 del índice descargado. Variante `linux/amd64`: `PG_MAJOR=18`, `PG_VERSION=18.7-1.pgdg12+5` |

   Pendiente de comprobar en la primera ejecución real (no verificable sin Docker local ni
   GitHub Actions): que el runner descargue la imagen por digest y que `pg_dump` 18.7
   genere el dump contra Neon.

## Configuración de GitHub

Un único **GitHub Environment**: `production-backup`. No crear un environment de
development para este workflow.

### Environment antes de cargar secretos

Configurar en *Settings → Environments → production-backup* (estado verificado el
2026-12-09: el environment existe y admite sólo `main`; sin *Required reviewers*; bypass
de administradores habilitado):

1. *Deployment branches*: **sólo la rama `main`** (ya configurado). No ampliar a ramas
   `feat/*`.
2. *Required reviewers*: **no configurar**. El cron debe correr sin intervención humana;
   con esa regla cada ejecución programada quedaría esperando aprobación.
3. Desmarcar *Allow administrators to bypass configured protection rules*.
4. Recién entonces cargar secretos y variables, y sólo después de cumplir y verificar las
   demás precondiciones de `GIT_WORKFLOW.md` §6.4.

Mientras el environment no esté restringido, cualquier rama con una versión modificada
del workflow podría ejecutarlo manualmente y recibir sus secretos. Restringido a `main`,
sigue pudiendo pedirlo **cualquier workflow que llegue a `main`**, sin aprobación previa.
Por eso las protecciones de `main` y del repositorio (§6.4) son obligatorias, no
opcionales.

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

El workflow fija `pg_dump` en PostgreSQL 18, compatible con la versión mayor de Neon, con
la imagen fijada por digest. Para cambiarla, seguir "Actualización de dependencias
fijadas".

### Actualización de dependencias fijadas

Nunca reemplazar un SHA o un digest por un tag. Para actualizar, en un PR propio:

1. **`actions/checkout`:** tomar el tag de la release elegida en
   `https://github.com/actions/checkout/releases`, resolverlo con
   `GET https://api.github.com/repos/actions/checkout/git/ref/tags/<tag>` (si es un tag
   anotado, seguir el objeto hasta el commit) y usar el SHA completo de 40 caracteres con
   el tag como comentario. Revisar el changelog: un cambio de versión mayor puede cambiar
   el runtime de Node.
2. **Imagen de `pg_dump`:** obtener el digest del índice multiplataforma de
   `library/postgres:<tag>` en Docker Hub (por ejemplo
   `docker buildx imagetools inspect postgres:18-bookworm`, línea `Digest:`), comprobar
   que la variante `linux/amd64` tenga la versión mayor de Neon (`PG_MAJOR`) y escribirla
   como `postgres:<tag>@sha256:<digest>`.
3. Ejecutar `bash scripts/tests/backup-neon-to-drive.test.sh` y `actionlint`.
4. Tras fusionar, ejecutar un backup manual supervisado y probar una restauración antes
   de dejar el cron activo.

Revisar las actualizaciones de ambas al menos una vez por trimestre, para recibir
correcciones de seguridad: fijar por digest también congela las vulnerabilidades.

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

Precondiciones: workflow fusionado en `main` por el flujo normal de PR y todas las
condiciones de `GIT_WORKFLOW.md` §6.4 cumplidas y verificadas (ruleset de `main`,
lista de bypass del ruleset, escritura acotada, configuración de Actions, P-1 y P-2
fusionados), con el resultado registrado en su "Registro de verificación". La lista de
bypass del ruleset `Protect main - production` no se ve por la API pública: verificarla
en la interfaz o con una consulta autenticada, nunca asumirla vacía.

1. Confirmar que `BACKUPS_ENABLED=false` como variable de **repositorio**.
2. Completar la configuración de `production-backup` (ver "Environment antes de cargar
   secretos") **antes** de cargar secretos.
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

## Gestión de credenciales

### Mínimo privilegio

- **Neon:** rol dedicado `gp_backup_prod` (ver "Rol de backup en Neon"): solo lectura,
  sin `CREATEDB`, `CREATEROLE`, `BYPASSRLS` ni superusuario, con
  `default_transaction_read_only`. Nunca usar el rol de la aplicación ni el owner de la
  base. URL directa con `sslmode=require`.
- **Google Drive:** cuenta de servicio **exclusiva** de los backups de Gestión Personal,
  distinta de la de Sistema de Seguros. Sin roles IAM en el proyecto de Google Cloud, sin
  delegación de dominio y compartida **sólo** con la carpeta de backups de Gestión
  Personal. Necesita permiso de edición para crear archivos: eso también le permite borrar
  backups de esa carpeta (ver "Limitaciones y pendientes").
- **GitHub:** los dos secretos viven sólo en `production-backup`. Nunca como secretos de
  repositorio u organización, que cualquier workflow puede leer sin pasar por el
  environment.

### Secretos fuera del código

- Nunca versionar la URL de Neon, la contraseña del rol ni el JSON de la cuenta de
  servicio: ni en el workflow, ni en scripts, docs, issues, comentarios de PR o mensajes de
  commit. `.gitignore` no es una barrera: un archivo forzado o pegado igual se publica.
- Las variables de GitHub (`vars.*`) son texto plano: sólo para valores no secretos como
  `GDRIVE_FOLDER_ID` y `BACKUPS_ENABLED`.
- Guardar las credenciales en el gestor de secretos del responsable; cargarlas en GitHub
  copiando desde ahí, sin dejarlas en archivos locales ni en el historial de la terminal.
- Si una credencial llega al repositorio, aunque sea en un commit revertido, se considera
  expuesta: revocar y rotar (ver abajo). Reescribir el historial no alcanza en un repo
  público.

### Protección de logs

Los logs de Actions de este repositorio son **públicos**.

- No agregar `set -x`, `env`, `printenv` ni impresiones de variables en los pasos que
  reciben secretos. Los scripts ya fuerzan `set +x` y nunca imprimen la URL ni el JSON.
- No habilitar el modo debug de Actions (`ACTIONS_STEP_DEBUG`, `ACTIONS_RUNNER_DEBUG`) ni
  re-ejecutar con *Enable debug logging* en este workflow.
- No subir el dump ni archivos temporales como artifacts del workflow.
- GitHub enmascara el valor completo de cada secreto, no sus partes. Por eso el script
  enmascara cada componente de la URL y nunca imprime la salida de error de `pg_dump`
  (P-1). No agregar pasos que impriman esa salida "para depurar": para diagnosticar un
  fallo, reproducirlo fuera de Actions con un PostgreSQL desechable.
- Si un secreto o una parte sensible aparece en un log: borrar los logs de esa ejecución
  y rotar la credencial de inmediato. Borrar el log no garantiza que nadie lo haya visto.

### Rotación y revocación

Rotar cada **6 meses**, al cambiar los mantenedores con escritura, y **de inmediato** ante
cualquier sospecha de exposición (log con datos sensibles, cuenta comprometida, ejecución
inesperada en *Actions* o en la actividad del environment). Rotar fuera de la ventana del
cron (08:00 UTC).

**Contraseña del rol de Neon:**

1. Generar una contraseña aleatoria nueva y guardarla en el gestor de secretos.
2. `ALTER ROLE gp_backup_prod PASSWORD '<nueva>';` (o desde la consola de Neon). La
   anterior deja de funcionar en el acto.
3. Actualizar `NEON_BACKUP_DATABASE_URL` en `production-backup`.
4. Ejecutar un backup manual supervisado o esperar el próximo cron y verificarlo.

**Clave de la cuenta de servicio de Drive:**

1. Crear una clave nueva para la cuenta de servicio en Google Cloud.
2. Actualizar `GDRIVE_SERVICE_ACCOUNT_JSON` en `production-backup`.
3. Ejecutar `drive-smoke-test` desde `main`.
4. Borrar la clave anterior en Google Cloud.

**Revocación de emergencia** (antes de investigar):

1. Poner `BACKUPS_ENABLED=false`.
2. Neon: `ALTER ROLE gp_backup_prod NOLOGIN;` y cortar sesiones abiertas con
   `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = 'gp_backup_prod';`
3. Google Cloud: borrar todas las claves de la cuenta de servicio o deshabilitarla.
4. GitHub: borrar los secretos de `production-backup`.
5. Revisar la actividad de la carpeta de Drive, las ejecuciones de *Actions* y los logs
   de conexión de Neon. Reactivar sólo con credenciales nuevas.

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

### 7. Prueba periódica de restauración

Un backup que no se restauró no está validado. La restauración en `restore_test` (pasos 2
a 5) es obligatoria:

- antes de poner `BACKUPS_ENABLED=true` por primera vez;
- al menos **una vez por trimestre**, con un backup programado reciente;
- después de cambiar `PG_DUMP_DOCKER_IMAGE`, la versión mayor de Neon o los scripts.

Registrar cada prueba (fecha, archivo restaurado, última migración, conteos y resultado)
y borrar la base `restore_test` al terminar: contiene datos personales de Production.

## Validación local sin Production

Las pruebas de desarrollo de los scripts se hacen sin credenciales reales, nunca contra
Neon (ni Production ni development) ni contra Drive:

1. `bash -n` sobre los scripts.
2. Validar la sintaxis YAML del workflow y `actionlint`.
3. `bash scripts/tests/backup-neon-to-drive.test.sh`: ejecuta el script de backup con
   mocks de `docker`, `pg_dump` y `rclone` en el `PATH`, valores ficticios y sin red.
   Usa `gzip` y SHA-256 reales y comprueba: dump, compresión, checksum, rutas de subida,
   imagen exigida por digest, URL fuera de los argumentos de `docker`, enmascarado por
   componente, y que ningún error de conexión muestre host, IP, usuario ni datos.
4. Validaciones de entrada de `backup-neon-to-drive.sh` con valores **ficticios**: variable
   faltante, `BACKUP_TIER` inválido, `BACKUP_FILE_PREFIX` inválido, URL con `-pooler` y
   URL con `schema=`. El script las rechaza antes de llamar a `pg_dump` o `rclone`. Fuera
   de la prueba con mocks, no ejecutarlo con una combinación de valores válida: llegaría
   al `pg_dump` y al `rclone` reales.
5. Restauración: generar un dump de prueba directamente con `pg_dump` 18 contra un
   PostgreSQL local desechable con datos sembrados (no con el script de backup),
   comprimirlo con `gzip`, calcular su `.sha256` y restaurarlo con
   `restore-neon-backup.sh` en una base vacía `restore_test`; comparar conteos.
6. Probar los fallos de la restauración: checksum alterado, gzip corrupto, destino no
   vacío y nombre de base distinto de `restore_test`.

El mock de `rclone` valida la lógica de subida y verificación del script, no la
integración real con Google Drive (autenticación de la cuenta de servicio, permisos de la
carpeta, cuotas). Esa parte sólo se verifica con `drive-smoke-test` desde `main` y con el
primer backup manual supervisado (ver "Activación"). La prueba no corre en el CI.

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
- **Automatización de la rotación** de la clave de la cuenta de servicio y de la
  contraseña del rol: hoy es manual (ver "Rotación y revocación").
- **Copias inmutables.** La cuenta de servicio puede borrar los backups de su carpeta; una
  clave filtrada permitiría eliminarlos. Falta una segunda copia fuera de su alcance.
- **Validación profunda post-restore** automatizada (hoy es manual y por muestreo).
