/**
 * NT5 — conexión del benchmark de fotos (photoBenchmark.mts). Se valida ANTES
 * de importar Prisma o abrir cualquier conexión:
 * - sólo postgresql://, host loopback y EXACTAMENTE la base descartable
 *   autorizada (la única donde se siembran datos sintéticos);
 * - ningún parámetro que cambie el destino o evite el proxy local (`host`
 *   con un socket Unix, `hostaddr`, `port`, `service`, `options`, TLS…): sólo
 *   se admite `schema=public`.
 * La URL que usa Prisma se reconstruye desde cero apuntando al proxy, sin
 * copiar parámetros de la original.
 */
export const PHOTO_BENCH_DATABASE = "nt_bench_photo";

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

export class BenchDatabaseUrlError extends Error {
  constructor(message: string) {
    super(`Abortado: ${message}`);
    this.name = "BenchDatabaseUrlError";
  }
}

export type BenchDatabaseTarget = { host: string; port: number; user: string; password: string; database: string };

export function parseLocalBenchDatabaseUrl(raw: string, database = PHOTO_BENCH_DATABASE): BenchDatabaseTarget {
  if (!raw) throw new BenchDatabaseUrlError(`NT_BENCH_DATABASE_URL es obligatoria (PostgreSQL local, base ${database}).`);
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new BenchDatabaseUrlError("NT_BENCH_DATABASE_URL no es una URL válida.");
  }
  if (url.protocol !== "postgresql:" && url.protocol !== "postgres:") throw new BenchDatabaseUrlError(`protocolo no admitido (${url.protocol}).`);
  if (!LOCAL_HOSTS.has(url.hostname)) throw new BenchDatabaseUrlError(`la base debe ser local (host ${url.hostname || "vacío"}).`);
  if (url.hash) throw new BenchDatabaseUrlError("la URL no admite fragmento.");
  let name: string;
  try {
    name = decodeURIComponent(url.pathname.slice(1));
  } catch {
    throw new BenchDatabaseUrlError("nombre de base inválido.");
  }
  if (name !== database) throw new BenchDatabaseUrlError(`la base debe ser exactamente ${database} (recibido "${name}").`);
  for (const key of new Set(url.searchParams.keys())) {
    if (key !== "schema") throw new BenchDatabaseUrlError(`parámetro de conexión no admitido: ${key}.`);
  }
  const schemas = url.searchParams.getAll("schema");
  if (schemas.length > 1 || (schemas.length === 1 && schemas[0] !== "public")) throw new BenchDatabaseUrlError("sólo se admite schema=public.");
  return {
    host: url.hostname.replace(/^\[|\]$/g, ""),
    port: url.port ? Number(url.port) : 5432,
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database: name,
  };
}

/** URL para Prisma: siempre al proxy local, sin parámetros heredados. */
export function proxiedBenchDatabaseUrl(target: BenchDatabaseTarget, proxyPort: number) {
  const url = new URL(`postgresql://127.0.0.1:${proxyPort}/${encodeURIComponent(target.database)}`);
  if (target.user) url.username = encodeURIComponent(target.user);
  if (target.password) url.password = encodeURIComponent(target.password);
  url.searchParams.set("schema", "public");
  return url.toString();
}
