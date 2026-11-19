#!/usr/bin/env bash

# Restauración segura de un backup lógico en una base aislada.
#
# Uso:
#   RESTORE_DATABASE_URL='postgresql://.../restore_test?...' \
#     bash scripts/restore-neon-backup.sh <backup.sql.gz>
#
# Si RESTORE_DATABASE_URL no está definida, se solicita de forma interactiva.
#
# Controles:
#   - El destino debe llamarse exactamente restore_test.
#   - El destino debe estar vacío (sin tablas fuera de los esquemas del sistema).
#   - Se verifica el SHA-256 y la integridad gzip antes de escribir.
#   - Se exige escribir RESTAURAR para continuar.
#   - Se rechaza el endpoint -pooler y cualquier URL que no sea PostgreSQL.
#
# Nunca se ejecuta contra Production.

set -Eeuo pipefail
set +x
umask 077

fail() {
  printf 'ERROR: %s\n' "$*" >&2
  exit 1
}

require_command() {
  command -v "$1" >/dev/null 2>&1 || fail "Falta el comando requerido: $1"
}

sha256_check() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum -c "$1"
  else
    shasum -a 256 -c "$1"
  fi
}

readonly BACKUP_PATH="${1:-}"
[[ -n "$BACKUP_PATH" ]] ||
  fail "Uso: RESTORE_DATABASE_URL='postgresql://.../restore_test' bash scripts/restore-neon-backup.sh <backup.sql.gz>"
[[ -f "$BACKUP_PATH" ]] || fail "No existe el backup: $BACKUP_PATH"

readonly CHECKSUM_PATH="${BACKUP_PATH}.sha256"
[[ -f "$CHECKSUM_PATH" ]] || fail "No existe el checksum: $CHECKSUM_PATH"

require_command psql
require_command gzip

RESTORE_DATABASE_URL="${RESTORE_DATABASE_URL:-}"
if [[ -z "$RESTORE_DATABASE_URL" ]]; then
  printf 'Pegá la URL directa de PostgreSQL para la base restore_test y presioná Enter:\n'
  IFS= read -r -s RESTORE_DATABASE_URL
  printf '\n'
fi

cleanup() {
  unset RESTORE_DATABASE_URL
}
trap cleanup EXIT

[[ "$RESTORE_DATABASE_URL" =~ ^postgres(ql)?:// ]] ||
  fail "La URL debe ser de PostgreSQL"
[[ "$RESTORE_DATABASE_URL" != *"-pooler."* ]] ||
  fail "Usá el endpoint directo de Neon, no el endpoint -pooler"

readonly URL_WITHOUT_QUERY="${RESTORE_DATABASE_URL%%\?*}"
readonly DATABASE_NAME="${URL_WITHOUT_QUERY##*/}"
[[ "$DATABASE_NAME" == "restore_test" ]] ||
  fail "La base destino debe llamarse restore_test (recibido: ${DATABASE_NAME})"

readonly AUTHORITY_AND_PATH="${URL_WITHOUT_QUERY#*://}"
authority="${AUTHORITY_AND_PATH%%/*}"
authority="${authority#*@}"
if [[ "$authority" == \[*\]:* ]]; then
  host="${authority%%\]:*}"
  host="${host#\[}"
else
  host="${authority%%:*}"
fi
case "$host" in
  localhost|127.0.0.1|::1)
    readonly SSL_MODE="disable"
    ;;
  *)
    readonly SSL_MODE="require"
    ;;
esac

# libpq no acepta parámetros de Prisma (schema=, connection_limit=, etc.).
# Se reconstruye la URL con el único parámetro necesario para la conexión.
readonly DESTINATION_URL="${URL_WITHOUT_QUERY}?sslmode=${SSL_MODE}"

readonly DESTINATION="$(psql "$DESTINATION_URL" \
  -X \
  --set ON_ERROR_STOP=on \
  --tuples-only \
  --no-align \
  --command "SELECT current_database() || '|' || current_user;")"

[[ "$DESTINATION" == restore_test\|* ]] ||
  fail "Destino inesperado: ${DESTINATION}"

readonly EXISTING_TABLES="$(psql "$DESTINATION_URL" \
  -X \
  --set ON_ERROR_STOP=on \
  --tuples-only \
  --no-align \
  --command "SELECT COUNT(*) FROM pg_tables WHERE schemaname NOT IN ('pg_catalog', 'information_schema');")"

[[ "$EXISTING_TABLES" == '0' ]] ||
  fail "restore_test no está vacía; tiene ${EXISTING_TABLES} tablas"

(
  cd "$(dirname "$BACKUP_PATH")"
  sha256_check "$(basename "$CHECKSUM_PATH")"
)
gzip -t "$BACKUP_PATH"

printf 'Destino verificado: %s\n' "$DESTINATION"
printf 'Backup y checksum válidos. Escribí RESTAURAR para continuar: '
IFS= read -r CONFIRMATION || fail "Restauración cancelada"
[[ "$CONFIRMATION" == 'RESTAURAR' ]] || fail "Restauración cancelada"

printf 'Restaurando el backup...\n'
gzip -dc "$BACKUP_PATH" |
  psql "$DESTINATION_URL" \
    -X \
    --single-transaction \
    --set ON_ERROR_STOP=on

readonly RESTORED_TABLES="$(psql "$DESTINATION_URL" \
  -X \
  --set ON_ERROR_STOP=on \
  --tuples-only \
  --no-align \
  --command "SELECT COUNT(*) FROM pg_tables WHERE schemaname NOT IN ('pg_catalog', 'information_schema');")"

readonly MIGRATIONS="$(psql "$DESTINATION_URL" \
  -X \
  --set ON_ERROR_STOP=on \
  --tuples-only \
  --no-align \
  --command "SELECT CASE WHEN to_regclass('public._prisma_migrations') IS NULL THEN 'sin _prisma_migrations' ELSE (SELECT COUNT(*)::text FROM public._prisma_migrations) END;")"

printf 'RESTAURACIÓN COMPLETADA\n'
printf 'Tablas restauradas: %s\n' "$RESTORED_TABLES"
printf 'Migraciones Prisma: %s\n' "$MIGRATIONS"
