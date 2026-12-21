/**
 * Conexión de los benchmarks y verificadores de Network Transfer (NT1–NT5).
 * Se valida ANTES de importar Prisma o abrir cualquier conexión:
 * - sólo postgresql://, host loopback y una base local AUTORIZADA para ese
 *   script (BENCH_DATABASES); nunca una plantilla `*_tpl`;
 * - ningún parámetro que cambie el destino o evite el proxy local (`host`
 *   con un socket Unix, `hostaddr`, `port`, `service`, `options`, TLS…): sólo
 *   se admite `schema=public`.
 * La URL que usa Prisma se reconstruye desde cero (al proxy o directa a la
 * base validada), sin copiar parámetros de la original.
 */
export const PHOTO_BENCH_DATABASE = "nt_bench_photo";

/** Bases locales autorizadas por script. Las plantillas `*_tpl` (fuente de los clones) nunca. */
export const BENCH_DATABASES = {
  /** benchmark.mts (NT1), equivalence.mts (NT2) y rotationLoaderEquivalence.mts (NT3). */
  maintenance: /^nt_bench(?:_(?:open|edge)(?:_[a-z0-9]+)*)?$/,
  /** expireEquivalence.mts (NT4): sólo clones de la plantilla con jornadas abiertas; los modifica. */
  expire: /^nt_bench_open(?:_[a-z0-9]+)*$/,
  /** photoBenchmark.mts (NT5): exactamente la base descartable de fotos. */
  photo: PHOTO_BENCH_DATABASE,
} as const;

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

export class BenchDatabaseUrlError extends Error {
  constructor(message: string) {
    super(`Abortado: ${message}`);
    this.name = "BenchDatabaseUrlError";
  }
}

export type BenchDatabaseTarget = { host: string; port: number; user: string; password: string; database: string };

export function parseLocalBenchDatabaseUrl(raw: string, database: string | RegExp = PHOTO_BENCH_DATABASE): BenchDatabaseTarget {
  const expected = typeof database === "string" ? database : database.source;
  if (!raw) throw new BenchDatabaseUrlError(`NT_BENCH_DATABASE_URL es obligatoria (PostgreSQL local, base ${expected}).`);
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
  const authorized = typeof database === "string" ? name === database : database.test(name);
  if (!authorized || name.endsWith("_tpl")) throw new BenchDatabaseUrlError(`base no autorizada para este script: "${name}" (esperado ${expected}).`);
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

/** URL para Prisma conectándose directo a la base validada, sin parámetros heredados. */
export function directBenchDatabaseUrl(target: BenchDatabaseTarget) {
  const host = target.host.includes(":") ? `[${target.host}]` : target.host;
  const url = new URL(`postgresql://${host}:${target.port}/${encodeURIComponent(target.database)}`);
  if (target.user) url.username = encodeURIComponent(target.user);
  if (target.password) url.password = encodeURIComponent(target.password);
  url.searchParams.set("schema", "public");
  return url.toString();
}
