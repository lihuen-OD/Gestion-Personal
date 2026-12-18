import { describe, expect, it, vi } from "vitest";
import { createMigrationTestHarness, validateLocalIntegrationDatabase, isLocalIntegrationDatabaseUrl, resetLocalIntegrationDatabase, type ConnectedDatabase } from "./migrationTestHarness";

// FN2, Codex Review 1/3 (P1/P2) y 2/3 (P1) — FINNEGANS_NOVELTIES_INTEGRATION_PLAN.md §11.7/§11.8.
// Sin base: las URLs son ficticias y Prisma CLI está mockeado.
const LOCAL = "postgresql://user@localhost:5432/clock_it_fn2";
const ROLLBACK = "prisma/rollbacks/x.down.sql";
const LOCAL_SERVER: ConnectedDatabase = { database: "clock_it_fn2", serverAddress: "127.0.0.1/32" };

function setup(url: string | undefined, connected: ConnectedDatabase = LOCAL_SERVER) {
  const deps = { runPrisma: vi.fn(), connect: vi.fn().mockResolvedValue(connected), disconnect: vi.fn().mockResolvedValue(undefined) };
  return { deps, harness: createMigrationTestHarness("TEST_IT_DATABASE_URL", url, ROLLBACK, deps) };
}

describe("isLocalIntegrationDatabaseUrl", () => {
  it.each([
    [LOCAL, true],
    ["postgres://user@127.0.0.1:5432/clock_it_x", true],
    ["postgresql://user@[::1]:5432/clock_it_x", true],
    [`${LOCAL}?schema=public&connection_limit=1&connect_timeout=5&pool_timeout=5`, true],
    [undefined, false],
    ["no es una url", false],
    ["mysql://user@localhost:3306/clock_it_x", false],
    ["postgresql://user@db.example.com:5432/clock_it_x", false],
    ["postgresql://user@localhost.example.com:5432/clock_it_x", false],
    ["postgresql://user@localhost,db.example.com:5432/clock_it_x", false],
    ["postgresql://user@localhost:5432/produccion", false],
    ["postgresql://user@localhost:5432/clock_it_x/otra", false],
    [`${LOCAL}#frag`, false],
  ])("%s → %s", (url, expected) => expect(isLocalIntegrationDatabaseUrl(url)).toBe(expected));

  // Hostname local con parámetros que redirigen (o podrían redirigir) a otro servidor.
  it.each([
    "host=db.example.com",
    "host=%2Fvar%2Frun%2Fpostgresql",
    "hostaddr=10.0.0.5",
    "HOST=db.example.com",
    "port=6543",
    "dbname=produccion",
    "service=prod",
    "options=-c%20search_path%3Dotro",
    "sslmode=disable",
    "schema=public&host=db.example.com",
  ])("hostname local con ?%s → rechazada", (query) => {
    expect(isLocalIntegrationDatabaseUrl(`${LOCAL}?${query}`)).toBe(false);
  });

  // §11.9 (Codex Review 3/3): sólo `public` o sin parámetro `schema`.
  it.each([
    ["schema=public", true],
    ["connect_timeout=5", true],
    ["schema=otro", false],
    ["schema=", false],
    ["schema=PUBLIC", false],
    ["schema=public%2Cotro", false],
    ["schema=public&schema=public", false],
    ["schema=public&schema=otro", false],
    ["schema=otro&schema=public", false],
  ])("?%s → %s", (query, expected) => {
    expect(isLocalIntegrationDatabaseUrl(`${LOCAL}?${query}`)).toBe(expected);
  });

  it.each(["schema=otro", "schema=public&schema=public"])("?%s se rechaza antes de abrir la conexión y sin migraciones", async (query) => {
    const { deps, harness } = setup(`${LOCAL}?${query}`);
    await expect(harness.validate()).rejects.toThrow(/debe ser localhost/);
    await harness.restore();
    expect(deps.connect).not.toHaveBeenCalled();
    expect(deps.runPrisma).not.toHaveBeenCalled();
    expect(deps.disconnect).toHaveBeenCalledTimes(1);
  });
});

describe("createMigrationTestHarness — una conexión rechazada no ejecuta migraciones", () => {
  it.each([
    ["URL remota", "postgresql://user@db.example.com:5432/clock_it_x", LOCAL_SERVER],
    ["hostname local redirigido por host=", `${LOCAL}?host=db.example.com`, LOCAL_SERVER],
    ["URL local de otra base", "postgresql://user@localhost:5432/otra", LOCAL_SERVER],
    ["URL ausente", undefined, LOCAL_SERVER],
    ["URL correcta pero conectada a otra base", LOCAL, { database: "otra", serverAddress: "127.0.0.1/32" }],
    ["URL correcta pero servidor no local", LOCAL, { database: "clock_it_fn2", serverAddress: "10.0.0.5/32" }],
    ["URL correcta sin dirección de servidor legible", LOCAL, { database: "clock_it_fn2", serverAddress: undefined }],
  ] as const)("%s", async (_case, url, connected) => {
    const { deps, harness } = setup(url, connected);

    await expect(harness.validate()).rejects.toThrow();
    expect(() => harness.rollback()).toThrow(/no pasó las verificaciones/);
    expect(() => harness.deploy()).toThrow(/no pasó las verificaciones/);
    await harness.restore();

    expect(deps.runPrisma).not.toHaveBeenCalled();
    expect(deps.disconnect).toHaveBeenCalledTimes(1);
  });

  it("una URL rechazada ni siquiera abre la conexión de verificación", async () => {
    const { deps, harness } = setup(`${LOCAL}?host=db.example.com`);
    await expect(harness.validate()).rejects.toThrow(/debe ser localhost/);
    expect(deps.connect).not.toHaveBeenCalled();
  });

  it("los mensajes no incluyen la URL", async () => {
    const { harness } = setup("postgresql://secreto:clave@db.example.com:5432/clock_it_x");
    await expect(harness.validate()).rejects.toThrow(expect.objectContaining({ message: expect.not.stringContaining("clave") }));
  });
});

describe("createMigrationTestHarness — conexión validada y restauración", () => {
  it("la conexión de verificación y cada comando de Prisma usan exactamente la URL validada", async () => {
    const { deps, harness } = setup(LOCAL);
    await harness.validate();
    harness.rollback();
    harness.deploy();
    await harness.restore();

    expect(deps.connect).toHaveBeenCalledWith(LOCAL);
    expect(deps.runPrisma.mock.calls.map(([, target]) => target)).toEqual([LOCAL, LOCAL, LOCAL]);
  });

  it("acepta un socket Unix local (inet_server_addr nulo)", async () => {
    const { harness } = setup(LOCAL, { database: "clock_it_fn2", serverAddress: null });
    await expect(harness.validate()).resolves.toBeUndefined();
  });

  it("base validada sin rollback iniciado: no ejecuta migraciones al restaurar", async () => {
    const { deps, harness } = setup(LOCAL);
    await harness.validate();
    await harness.restore();
    expect(deps.runPrisma).not.toHaveBeenCalled();
    expect(deps.disconnect).toHaveBeenCalledTimes(1);
  });

  it("base validada y rollback iniciado: restaura con migrate deploy y desconecta", async () => {
    const { deps, harness } = setup(LOCAL);
    await harness.validate();
    harness.rollback();
    await harness.restore();
    expect(deps.runPrisma.mock.calls).toEqual([[["db", "execute", "--schema", "prisma/schema.prisma", "--file", ROLLBACK], LOCAL], [["migrate", "deploy"], LOCAL]]);
    expect(deps.disconnect).toHaveBeenCalledTimes(1);
  });

  it("un rollback que falla cuenta como iniciado: la restauración igual corre", async () => {
    const { deps, harness } = setup(LOCAL);
    await harness.validate();
    deps.runPrisma.mockImplementationOnce(() => { throw new Error("Rollback abortado"); });
    expect(() => harness.rollback()).toThrow(/Rollback abortado/);
    await harness.restore();
    expect(deps.runPrisma).toHaveBeenLastCalledWith(["migrate", "deploy"], LOCAL);
  });

  it("un error de restauración se propaga (la suite falla) y la desconexión ocurre igual", async () => {
    const { deps, harness } = setup(LOCAL);
    await harness.validate();
    harness.rollback();
    deps.runPrisma.mockImplementationOnce(() => { throw new Error("migrate deploy falló"); });

    await expect(harness.restore()).rejects.toThrow(/migrate deploy falló/);
    expect(deps.disconnect).toHaveBeenCalledTimes(1);
  });
});

// FN3 §17 (Codex Review 3/3 de FN3): la guarda reutilizada por las suites que
// vacían una base local. Una conexión rechazada nunca llega al TRUNCATE.
describe("resetLocalIntegrationDatabase", () => {
  const setupReset = (connected: ConnectedDatabase = LOCAL_SERVER, tables = ["Employee", "_prisma_migrations", "Weird\"Name"]) => {
    const deps = { connect: vi.fn(async () => connected), listPublicTables: vi.fn(async () => tables), execute: vi.fn(async () => undefined) };
    return deps;
  };

  it.each([
    ["sin URL", undefined, LOCAL_SERVER],
    ["otro esquema", `${LOCAL}?schema=otro`, LOCAL_SERVER],
    ["esquema repetido", `${LOCAL}?schema=public&schema=public`, LOCAL_SERVER],
    ["host remoto", "postgresql://user@db.example.com:5432/clock_it_fn2", LOCAL_SERVER],
    ["parámetro host=", `${LOCAL}?host=db.example.com`, LOCAL_SERVER],
    ["base que no es clock_it*", "postgresql://user@localhost:5432/produccion", LOCAL_SERVER],
    ["conectada a otra base clock_it*", LOCAL, { database: "clock_it_otra", serverAddress: "127.0.0.1/32" }],
    ["conectada a una base con el prefijo de la pedida", LOCAL, { database: "clock_it_fn2_copia", serverAddress: "127.0.0.1/32" }],
    ["servidor no local", LOCAL, { database: "clock_it_fn2", serverAddress: "10.0.0.5/32" }],
  ] as const)("rechaza %s sin listar ni truncar nada", async (_label, url, connected) => {
    const deps = setupReset(connected);
    await expect(resetLocalIntegrationDatabase("TEST_IT_DATABASE_URL", url, deps)).rejects.toThrow(/se aborta|debe ser/);
    expect(deps.listPublicTables).not.toHaveBeenCalled();
    expect(deps.execute).not.toHaveBeenCalled();
  });

  it("una URL rechazada ni siquiera abre la conexión", async () => {
    const deps = setupReset();
    await expect(resetLocalIntegrationDatabase("TEST_IT_DATABASE_URL", `${LOCAL}?schema=otro`, deps)).rejects.toThrow();
    expect(deps.connect).not.toHaveBeenCalled();
  });

  it("base validada: trunca sólo tablas de public, calificadas y entre comillas, sin _prisma_migrations", async () => {
    const deps = setupReset();
    expect(await resetLocalIntegrationDatabase("TEST_IT_DATABASE_URL", `${LOCAL}?schema=public`, deps)).toBe(`${LOCAL}?schema=public`);
    expect(deps.connect).toHaveBeenCalledWith(`${LOCAL}?schema=public`);
    expect(deps.execute).toHaveBeenCalledWith('TRUNCATE TABLE "public"."Employee", "public"."Weird""Name"');
  });
});

describe("validateLocalIntegrationDatabase — PostgreSQL como contenedor de servicio en GitHub Actions", () => {
  const URL_OK = "postgresql://ci:ci@localhost:5432/clock_it_ci";
  const connectedAt = (serverAddress: string) => async (): Promise<ConnectedDatabase> => ({ database: "clock_it_ci", serverAddress });
  const ACTIONS = { GITHUB_ACTIONS: "true" } as NodeJS.ProcessEnv;

  it.each(["172.17.0.2/32", "172.18.0.5/32", "172.31.255.254/32"])("en GitHub Actions acepta la IP bridge de Docker %s", async (address) => {
    await expect(validateLocalIntegrationDatabase("TEST_IT_DATABASE_URL", URL_OK, connectedAt(address), ACTIONS)).resolves.toBe(URL_OK);
  });

  it.each(["10.0.0.5/32", "192.168.1.10/32", "172.15.0.2/32", "172.32.0.2/32", "8.8.8.8/32", "fd00::1/128"])("en GitHub Actions sigue rechazando %s", async (address) => {
    await expect(validateLocalIntegrationDatabase("TEST_IT_DATABASE_URL", URL_OK, connectedAt(address), ACTIONS)).rejects.toThrow(/no es local/);
  });

  it.each([{}, { GITHUB_ACTIONS: "false" }, { CI: "true" }])("fuera de GitHub Actions (%o) rechaza la IP bridge de Docker", async (env) => {
    await expect(validateLocalIntegrationDatabase("TEST_IT_DATABASE_URL", URL_OK, connectedAt("172.17.0.2/32"), env as NodeJS.ProcessEnv)).rejects.toThrow(/no es local/);
  });

  it("aun en GitHub Actions exige la URL local: un host remoto se rechaza sin conectar", async () => {
    const connect = vi.fn(connectedAt("172.17.0.2/32"));
    await expect(validateLocalIntegrationDatabase("TEST_IT_DATABASE_URL", "postgresql://ci:ci@db.example.com:5432/clock_it_ci", connect, ACTIONS)).rejects.toThrow(/debe ser/);
    expect(connect).not.toHaveBeenCalled();
  });
});
