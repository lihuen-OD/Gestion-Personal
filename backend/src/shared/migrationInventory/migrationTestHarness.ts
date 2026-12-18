/**
 * Guardas de una suite opt-in que revierte y reaplica una migración sobre una
 * base PostgreSQL local (FN2, docs/plans/FINNEGANS_NOVELTIES_INTEGRATION_PLAN.md
 * §11.7 y §11.8). Ningún comando de Prisma CLI corre antes de que la base pase
 * las verificaciones, y la restauración final sólo corre si la base se validó y
 * el rollback llegó a iniciarse. Un error de restauración se propaga; la
 * desconexión ocurre siempre.
 *
 * Destino de la conexión (§11.8, Codex Review 2/3): la URL se acepta sólo si su
 * host es loopback, la base es `clock_it*` y TODOS sus parámetros están en una
 * lista explícita de permitidos que no pueden cambiar el servidor (p. ej. se
 * rechaza `host=`, que en PostgreSQL redirige la conexión). Después, el servidor
 * conectado tiene que confirmar la base y una dirección loopback (o socket
 * local). La conexión de verificación y cada comando de Prisma reciben la misma
 * URL ya validada: el harness nunca usa otra.
 *
 * Los mensajes nunca incluyen la URL ni credenciales.
 */

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const LOOPBACK_SERVER_ADDRESSES = new Set(["127.0.0.1", "::1"]);
const DATABASE_PREFIX = "clock_it";
/** Parámetros de Prisma que no cambian el servidor ni la base (lista explícita). */
export const ALLOWED_URL_PARAMETERS: ReadonlySet<string> = new Set(["schema", "connection_limit", "connect_timeout", "pool_timeout"]);

export interface ConnectedDatabase {
  /** `current_database()`. */
  database: string | undefined;
  /** `inet_server_addr()::text` sin máscara; `null` = socket Unix local. */
  serverAddress: string | null | undefined;
}

export interface MigrationTestHarnessDeps {
  /** Ejecuta `npx prisma <args>` con `DATABASE_URL = validatedUrl`. */
  runPrisma: (args: string[], validatedUrl: string) => unknown;
  /** Abre la conexión de la suite con `validatedUrl` y lee base y dirección del servidor. */
  connect: (validatedUrl: string) => Promise<ConnectedDatabase>;
  /** Cierra la conexión de la suite (tolerante a que nunca se haya abierto). */
  disconnect: () => Promise<void>;
}

export function isLocalIntegrationDatabaseUrl(url: string | undefined): boolean {
  if (!url) return false;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== "postgresql:" && parsed.protocol !== "postgres:") return false;
  if (!LOCAL_HOSTS.has(parsed.hostname) || parsed.hash) return false;
  const database = parsed.pathname.slice(1);
  if (!database.startsWith(DATABASE_PREFIX) || database.includes("/")) return false;
  // §11.9 (Codex Review 3/3): la suite trunca e inventaria `public`; otro esquema
  // (o `schema` repetido, aunque sea `public`) haría que Prisma opere en otro lado.
  const schemas = parsed.searchParams.getAll("schema");
  if (schemas.length > 1 || (schemas.length === 1 && schemas[0] !== "public")) return false;
  return [...parsed.searchParams.keys()].every((key) => ALLOWED_URL_PARAMETERS.has(key));
}

/**
 * En GitHub Actions, PostgreSQL corre como contenedor de servicio publicado en
 * localhost: el servidor ve su propia IP de la red bridge de Docker
 * (172.16.0.0/12), no 127.0.0.1. Sólo ahí, y sólo en ese rango, se acepta. La
 * variable la define el runner, no el workflow; fuera de Actions la guarda sigue
 * exigiendo loopback o socket Unix.
 */
function isDockerBridgeAddressOnGithubActions(address: string, env: NodeJS.ProcessEnv) {
  if (env.GITHUB_ACTIONS !== "true") return false;
  const octets = address.split(".").map(Number);
  return octets.length === 4 && octets.every((octet) => Number.isInteger(octet) && octet >= 0 && octet <= 255) && octets[0] === 172 && octets[1]! >= 16 && octets[1]! <= 31;
}

function isLocalServer(connected: ConnectedDatabase, env: NodeJS.ProcessEnv) {
  if (connected.serverAddress === null) return true;
  const address = connected.serverAddress?.split("/")[0];
  return !!address && (LOOPBACK_SERVER_ADDRESSES.has(address) || isDockerBridgeAddressOnGithubActions(address, env));
}

/**
 * FN3 §17 (Codex Review 3/3 de FN3): la misma guarda, reutilizable por cualquier
 * suite que escriba en una base local. Valida la URL (mismas reglas), abre la
 * conexión con esa URL y exige que el servidor confirme EXACTAMENTE la base
 * pedida y una dirección local. Devuelve la URL validada; si algo falla, lanza
 * sin haber ejecutado nada más.
 */
export async function validateLocalIntegrationDatabase(envName: string, url: string | undefined, connect: (validatedUrl: string) => Promise<ConnectedDatabase>, env: NodeJS.ProcessEnv = process.env): Promise<string> {
  if (!url || !isLocalIntegrationDatabaseUrl(url)) {
    throw new Error(`${envName} debe ser localhost/${DATABASE_PREFIX}* sin parámetros fuera de: ${[...ALLOWED_URL_PARAMETERS].join(", ")} (schema sólo "public", una vez).`);
  }
  const expected = decodeURIComponent(new URL(url).pathname.slice(1));
  const connected = await connect(url);
  if (connected.database !== expected) throw new Error(`Conectado a una base distinta de la pedida (${DATABASE_PREFIX}*): se aborta.`);
  if (!isLocalServer(connected, env)) throw new Error("El servidor conectado no es local: se aborta.");
  return url;
}

/**
 * FN3 §17: vacía las tablas de `public` (salvo `_prisma_migrations`) de una base
 * local recién validada. Los nombres van calificados con `public` y entre
 * comillas: nunca dependen del `search_path`. Sin validación no hay TRUNCATE.
 */
export async function resetLocalIntegrationDatabase(
  envName: string,
  url: string | undefined,
  deps: { connect: (validatedUrl: string) => Promise<ConnectedDatabase>; listPublicTables: () => Promise<string[]>; execute: (sql: string) => Promise<unknown> },
): Promise<string> {
  const validatedUrl = await validateLocalIntegrationDatabase(envName, url, deps.connect);
  const tables = (await deps.listPublicTables()).filter((name) => name !== "_prisma_migrations");
  if (tables.length) await deps.execute(`TRUNCATE TABLE ${tables.map((name) => `"public"."${name.replace(/"/g, '""')}"`).join(", ")}`);
  return validatedUrl;
}

export function createMigrationTestHarness(envName: string, url: string | undefined, rollbackFile: string, deps: MigrationTestHarnessDeps) {
  let validatedUrl: string | null = null;
  let rollbackStarted = false;

  const requireValidatedUrl = () => {
    if (!validatedUrl) throw new Error(`${envName}: la base no pasó las verificaciones de seguridad; no se ejecuta ningún comando de migración.`);
    return validatedUrl;
  };

  return {
    async validate() {
      validatedUrl = await validateLocalIntegrationDatabase(envName, url, deps.connect);
    },

    rollback() {
      const target = requireValidatedUrl();
      rollbackStarted = true;
      deps.runPrisma(["db", "execute", "--schema", "prisma/schema.prisma", "--file", rollbackFile], target);
    },

    deploy() {
      deps.runPrisma(["migrate", "deploy"], requireValidatedUrl());
    },

    /** Para `afterAll`: deja la base con el historial completo si la suite la revirtió. */
    async restore() {
      try {
        if (validatedUrl && rollbackStarted) deps.runPrisma(["migrate", "deploy"], validatedUrl);
      } finally {
        await deps.disconnect();
      }
    },
  };
}
