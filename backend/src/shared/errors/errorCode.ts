/**
 * Código técnico de un error, para logs y registros de diagnóstico. Nunca el
 * mensaje: los de la base incluyen la fila rechazada, con nombres, legajos o el
 * texto de un aviso. Un fallo de PostgreSQL agrega su SQLSTATE ("23514").
 */
export function errorCode(error: unknown): string {
  if (!(error instanceof Error)) return "UNKNOWN";
  const { code, meta } = error as { code?: unknown; meta?: { code?: unknown } };
  const sqlState = technical(meta?.code) ?? /PostgresError \{ code: "([0-9A-Z]{5})"/.exec(error.message)?.[1];
  const base = technical(code) ?? technical(error.name) ?? "UNKNOWN";
  return (sqlState && sqlState !== base ? `${base}:${sqlState}` : base).slice(0, 100);
}

/** Sólo identificadores: cualquier otro texto podría ser un dato. */
const technical = (value: unknown) => (typeof value === "string" && /^[A-Za-z0-9_]+$/.test(value) ? value : undefined);
