#!/usr/bin/env bash

# Respaldo lógico de PostgreSQL (Neon Production) hacia Google Drive.
#
# Genera un dump SQL plano, lo comprime con gzip, calcula su SHA-256, lo sube a
# Drive con rclone y verifica que el archivo y el checksum existan en destino.
#
# Variables requeridas:
#   BACKUP_DATABASE_URL        URL directa (libpq) de PostgreSQL. No usar el pooler.
#   BACKUP_TIER                daily | weekly | monthly | pre-migration
#   GDRIVE_FOLDER_ID           ID de la carpeta raíz de backups en Drive.
#   GDRIVE_SERVICE_ACCOUNT_JSON JSON completo de la cuenta de servicio.
#   PG_DUMP_DOCKER_IMAGE       Opcional. Si está definida, pg_dump corre en esa
#                              imagen oficial fijada por digest
#                              (postgres:18-bookworm@sha256:<64 hex>). Si no, se
#                              usa el pg_dump del PATH.
#   BACKUP_FILE_PREFIX         Opcional. Prefijo del archivo generado; por defecto
#                              gestion-personal-production, que es el que fija el
#                              workflow. Otro prefijo sólo tiene sentido en pruebas
#                              locales contra un PostgreSQL desechable.
#
# Nunca imprime la URL de la base ni el JSON de la cuenta de servicio.
#
# Logs públicos (GitHub Actions en un repositorio público):
#   - En GitHub Actions registra como secreto (::add-mask::) cada componente de la
#     URL: usuario, contraseña, host, endpoint de Neon y base, además de la URL
#     completa. GitHub sólo enmascara el valor completo de cada secreto.
#   - La salida de error de pg_dump y del contenedor nunca se imprime: puede incluir
#     host, IP, usuario o fragmentos de datos. Se guarda en el directorio temporal
#     (umask 077, se borra al salir) y sólo se informa una causa genérica y el código
#     de salida. El éxito o el fallo del backup siempre quedan visibles.

set -Eeuo pipefail
set +x
umask 077

log() {
  printf '[%s] %s\n' "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" "$*"
}

fail() {
  log "ERROR: $*" >&2
  exit 1
}

require_command() {
  command -v "$1" >/dev/null 2>&1 || fail "Falta el comando requerido: $1"
}

require_variable() {
  local variable_name="$1"
  [[ -n "${!variable_name:-}" ]] || fail "Falta la variable requerida: ${variable_name}"
}

# Decodifica %XX de un componente de URL (libpq imprime los valores decodificados).
# Escribe el resultado en la variable nombrada en $2 con printf -v: una sustitución
# $(...) perdería los saltos de línea finales del valor decodificado.
percent_decode_into() {
  local escaped="${1//\\/\\\\}"
  printf -v "$2" '%b' "${escaped//%/\\x}"
}

# Escapa un valor para el protocolo de comandos de GitHub Actions: el runner
# decodifica %25, %0D y %0A en los datos de ::add-mask::. Sin esto, un % del valor
# se interpretaría como escape y un CR o LF partiría el comando, dejando el resto
# del valor como texto visible en el log.
escape_command_data() {
  local value="$1"
  value="${value//'%'/%25}"
  value="${value//$'\r'/%0D}"
  value="${value//$'\n'/%0A}"
  printf '%s' "$value"
}

emit_mask_command() {
  printf '::add-mask::%s\n' "$(escape_command_data "$1")"
}

# Registra un valor como secreto del log de GitHub Actions. Fuera de Actions no hace
# nada. El runner oculta la propia línea ::add-mask:: del log.
# Si el valor tiene CR o LF, además registra cada línea por separado: el log se
# enmascara línea por línea y un secreto multilínea completo nunca coincidiría.
mask_value() {
  [[ "${GITHUB_ACTIONS:-}" == "true" && -n "$1" ]] || return 0
  local value="$1" fragment
  emit_mask_command "$value"
  if [[ "$value" == *[$'\r\n']* ]]; then
    while IFS= read -r fragment || [[ -n "$fragment" ]]; do
      if [[ -n "$fragment" ]]; then
        emit_mask_command "$fragment"
      fi
    done <<< "${value//$'\r'/$'\n'}"
  fi
}

# Enmascara cada componente de una URL postgres://usuario:clave@host:puerto/base?...
# El puerto no se enmascara: es público (5432) y ocultarlo arruinaría el log.
mask_connection_details() {
  local url="$1" rest authority userinfo hostport host user password database endpoint value decoded
  rest="${url#*://}"
  authority="${rest%%/*}"
  authority="${authority%%\?*}"
  database="${rest#"$authority"}"
  database="${database#/}"
  database="${database%%\?*}"
  if [[ "$authority" == *@* ]]; then
    userinfo="${authority%@*}"
    hostport="${authority##*@}"
  else
    userinfo=""
    hostport="$authority"
  fi
  user="${userinfo%%:*}"
  password=""
  [[ "$userinfo" != *:* ]] || password="${userinfo#*:}"
  if [[ "$hostport" == \[* ]]; then
    host="${hostport#\[}"
    host="${host%%\]*}"
  else
    host="${hostport%%:*}"
  fi
  # Neon identifica el compute por el primer segmento del host (ep-…).
  endpoint="${host%%.*}"

  mask_value "$url"
  for value in "$user" "$password" "$host" "$database" "$endpoint" "${endpoint%-pooler}"; do
    mask_value "$value"
    percent_decode_into "$value" decoded
    mask_value "$decoded"
  done
}

# Traduce la salida de error de pg_dump o del contenedor a una causa genérica, sin
# imprimir ninguna línea original.
describe_dump_failure() {
  local status="$1" error_path="$2"
  if (( status == 125 )); then
    printf 'Docker no pudo iniciar el contenedor de pg_dump'
  elif grep -qiE 'password authentication failed|authentication failed' "$error_path"; then
    printf 'autenticación rechazada por PostgreSQL (rol o contraseña)'
  elif grep -qiE 'role .* does not exist|database .* does not exist' "$error_path"; then
    printf 'el rol o la base indicados no existen'
  elif grep -qiE 'server version mismatch' "$error_path"; then
    printf 'la versión de pg_dump es anterior a la del servidor'
  elif grep -qiE 'permission denied' "$error_path"; then
    printf 'el rol no tiene permiso de lectura sobre algún objeto'
  elif grep -qiE 'could not translate host name|Name or service not known|could not connect|Connection refused|timeout expired|timed out' "$error_path"; then
    printf 'no se pudo conectar con el servidor PostgreSQL'
  elif grep -qiE 'SSL|certificate' "$error_path"; then
    printf 'falló la negociación TLS'
  elif grep -qiE 'Endpoint ID|endpoint (has been|is) (disabled|suspended)|endpoint (could not be|was not|not) found' "$error_path"; then
    # Frases de Neon con espacios: no coinciden con el host (ep-…), que no los tiene.
    printf 'Neon rechazó el endpoint (inexistente, deshabilitado o sin compute)'
  elif grep -qiE 'docker|Error response from daemon' "$error_path"; then
    printf 'error de Docker al ejecutar pg_dump'
  else
    printf 'causa no clasificada'
  fi
}

# macOS trae shasum; Ubuntu (GitHub Actions) trae sha256sum. Ambos escriben el
# checksum con el mismo formato "hash  archivo" y aceptan -c para verificarlo.
sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1"
  else
    shasum -a 256 "$1"
  fi
}

require_variable BACKUP_DATABASE_URL
require_variable GDRIVE_FOLDER_ID
require_variable GDRIVE_SERVICE_ACCOUNT_JSON

readonly BACKUP_TIER="${BACKUP_TIER:-daily}"
case "$BACKUP_TIER" in
  daily|weekly|monthly|pre-migration) ;;
  *) fail "BACKUP_TIER debe ser daily, weekly, monthly o pre-migration" ;;
esac

readonly BACKUP_FILE_PREFIX="${BACKUP_FILE_PREFIX:-gestion-personal-production}"
[[ "$BACKUP_FILE_PREFIX" =~ ^[a-z0-9][a-z0-9-]*$ ]] ||
  fail "BACKUP_FILE_PREFIX sólo admite minúsculas, números y guiones"

[[ "$BACKUP_DATABASE_URL" =~ ^postgres(ql)?:// ]] ||
  fail "BACKUP_DATABASE_URL debe ser una URL de PostgreSQL"

# Antes de cualquier otra salida que pueda depender de la conexión.
mask_connection_details "$BACKUP_DATABASE_URL"

[[ "$BACKUP_DATABASE_URL" != *"-pooler."* ]] ||
  fail "Usá el endpoint directo de Neon, no el endpoint -pooler"
[[ "$BACKUP_DATABASE_URL" != *"?schema="* && "$BACKUP_DATABASE_URL" != *"&schema="* ]] ||
  fail "Quitá el parámetro schema=...: es de Prisma y libpq lo rechaza"

require_command gzip
require_command rclone

if [[ -z "${PG_DUMP_DOCKER_IMAGE:-}" ]]; then
  require_command pg_dump
else
  require_command docker
  [[ "$PG_DUMP_DOCKER_IMAGE" =~ ^postgres:[0-9]+([.][0-9]+)?-bookworm@sha256:[0-9a-f]{64}$ ]] ||
    fail "PG_DUMP_DOCKER_IMAGE debe ser la imagen oficial fijada por digest: postgres:18-bookworm@sha256:<64 hex>"
fi

readonly TIMESTAMP="$(date -u '+%Y-%m-%dT%H-%M-%SZ')"
readonly BACKUP_FILENAME="${BACKUP_FILE_PREFIX}_${TIMESTAMP}.sql.gz"
readonly CHECKSUM_FILENAME="${BACKUP_FILENAME}.sha256"
readonly TEMPORARY_DIRECTORY="$(mktemp -d)"
readonly BACKUP_PATH="${TEMPORARY_DIRECTORY}/${BACKUP_FILENAME}"
readonly CHECKSUM_PATH="${TEMPORARY_DIRECTORY}/${CHECKSUM_FILENAME}"
readonly SERVICE_ACCOUNT_PATH="${TEMPORARY_DIRECTORY}/google-service-account.json"
readonly RCLONE_CONFIG_PATH="${TEMPORARY_DIRECTORY}/rclone.conf"
readonly DATABASE_URL_PATH="${TEMPORARY_DIRECTORY}/database-url"
readonly DUMP_ERROR_PATH="${TEMPORARY_DIRECTORY}/pg_dump.stderr"

cleanup() {
  unset BACKUP_DATABASE_URL GDRIVE_SERVICE_ACCOUNT_JSON
  if [[ -n "${TEMPORARY_DIRECTORY:-}" && -d "$TEMPORARY_DIRECTORY" ]]; then
    rm -rf -- "$TEMPORARY_DIRECTORY"
  fi
}
trap cleanup EXIT

printf '%s' "$GDRIVE_SERVICE_ACCOUNT_JSON" > "$SERVICE_ACCOUNT_PATH"
unset GDRIVE_SERVICE_ACCOUNT_JSON

cat > "$RCLONE_CONFIG_PATH" <<EOF
[backup-drive]
type = drive
scope = drive
service_account_file = ${SERVICE_ACCOUNT_PATH}
root_folder_id = ${GDRIVE_FOLDER_ID}
EOF

export RCLONE_CONFIG="$RCLONE_CONFIG_PATH"

log "Iniciando backup lógico (${BACKUP_TIER})"

if [[ -n "${PG_DUMP_DOCKER_IMAGE:-}" ]]; then
  # La descarga se hace aparte para que su salida (sin datos de conexión) no se mezcle
  # con la de pg_dump, y para que docker run no descargue nada por su cuenta.
  log "Descargando la imagen de pg_dump fijada por digest"
  docker pull --quiet "$PG_DUMP_DOCKER_IMAGE" >/dev/null ||
    fail "No se pudo descargar la imagen de pg_dump fijada por digest"

  # La URL se pasa por archivo para que no quede en la línea de comandos.
  printf '%s\n' "$BACKUP_DATABASE_URL" > "$DATABASE_URL_PATH"
  unset BACKUP_DATABASE_URL
fi

run_pg_dump() {
  if [[ -n "${PG_DUMP_DOCKER_IMAGE:-}" ]]; then
    docker run --rm --pull never \
      --volume "${DATABASE_URL_PATH}:/run/secrets/database-url:ro" \
      "$PG_DUMP_DOCKER_IMAGE" \
      sh -ceu \
      'IFS= read -r database_url < /run/secrets/database-url; [ -n "$database_url" ]; exec pg_dump --dbname="$database_url" "$@"' \
      sh \
        --format=plain \
        --encoding=UTF8 \
        --no-owner \
        --no-privileges \
        --no-password
  else
    pg_dump \
      --dbname="$BACKUP_DATABASE_URL" \
      --format=plain \
      --encoding=UTF8 \
      --no-owner \
      --no-privileges \
      --no-password
  fi
}

# La salida de error de pg_dump se guarda, nunca se imprime (ver encabezado).
set +e
run_pg_dump 2> "$DUMP_ERROR_PATH" | gzip -9 > "$BACKUP_PATH"
pipeline_status=("${PIPESTATUS[@]}")
set -e

unset BACKUP_DATABASE_URL

dump_status="${pipeline_status[0]}"
gzip_status="${pipeline_status[1]}"

if (( dump_status != 0 )); then
  log "pg_dump falló: $(describe_dump_failure "$dump_status" "$DUMP_ERROR_PATH")" >&2
  fail "El backup no se generó (código ${dump_status}). El detalle técnico no se muestra para no exponer datos de conexión"
fi
(( gzip_status == 0 )) || fail "La compresión gzip falló (código ${gzip_status})"

if [[ -s "$DUMP_ERROR_PATH" ]]; then
  log "pg_dump terminó bien y emitió $(wc -l < "$DUMP_ERROR_PATH" | tr -d ' ') línea(s) de aviso; no se muestran"
fi

gzip -t "$BACKUP_PATH"
[[ -s "$BACKUP_PATH" ]] || fail "El backup generado está vacío"

(
  cd "$TEMPORARY_DIRECTORY"
  sha256_file "$BACKUP_FILENAME" > "$CHECKSUM_FILENAME"
)

readonly REMOTE_DIRECTORY="${BACKUP_TIER}/${TIMESTAMP}"

log "Subiendo backup y checksum a Google Drive"
rclone copyto \
  "$BACKUP_PATH" \
  "backup-drive:${REMOTE_DIRECTORY}/${BACKUP_FILENAME}" \
  --drive-stop-on-upload-limit \
  --retries 3 \
  --low-level-retries 10 \
  --log-level NOTICE

rclone copyto \
  "$CHECKSUM_PATH" \
  "backup-drive:${REMOTE_DIRECTORY}/${CHECKSUM_FILENAME}" \
  --drive-stop-on-upload-limit \
  --retries 3 \
  --low-level-retries 10 \
  --log-level NOTICE

remote_listing="$(rclone lsf "backup-drive:${REMOTE_DIRECTORY}" --files-only)"
grep -Fxq "$BACKUP_FILENAME" <<< "$remote_listing" || fail "No se encontró el backup remoto"
grep -Fxq "$CHECKSUM_FILENAME" <<< "$remote_listing" || fail "No se encontró el checksum remoto"

log "Backup completado: ${BACKUP_TIER}/${TIMESTAMP}/${BACKUP_FILENAME}"
log "Backup y checksum verificados en el destino remoto"
