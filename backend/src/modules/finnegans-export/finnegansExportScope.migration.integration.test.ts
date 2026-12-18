/**
 * Migración `20261218150000_finnegans_export_batch_scope` (FN3, D14,
 * docs/plans/FINNEGANS_NOVELTIES_INTEGRATION_PLAN.md §18): conservación de
 * datos, lotes previos en NULL, verificación de lotes históricos y rollback.
 *
 * Opt-in: sólo corre con `FINNEGANS_EXPORT_SCOPE_IT_DATABASE_URL` →
 * `localhost`, base `clock_it*` PROPIA con el historial completo. VACÍA la base.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compareInventories, FINNEGANS_EXPORT_SCOPE_CONFIG as CONFIG } from "../../shared/migrationInventory/migrationInventory";
import { takeInventory } from "../../shared/migrationInventory/migrationInventory.reader";
import { createMigrationTestHarness, resetLocalIntegrationDatabase } from "../../shared/migrationInventory/migrationTestHarness";

const ENV = "FINNEGANS_EXPORT_SCOPE_IT_DATABASE_URL";
const url = process.env[ENV];
const backendDir = path.resolve(__dirname, "../../..");
const MIGRATION = "20261218150000_finnegans_export_batch_scope";

/** La consulta de `scripts/db/finnegans-export-scope-verify.sql`, tal cual. */
function verificationSelect() {
  const sql = readFileSync(path.join(backendDir, "scripts/db/finnegans-export-scope-verify.sql"), "utf8");
  const match = /BEGIN READ ONLY;\s*(SELECT[\s\S]*?);\s*ROLLBACK;/.exec(sql);
  if (!match) throw new Error("No se encontró la consulta de verificación.");
  return match[1]!;
}

describe.skipIf(!url)("Alcance del lote Finnegans (D14) — migración", { timeout: 180_000 }, () => {
  let prisma: PrismaClient | undefined;
  const batchIds = { twoEmployees: "", browser: "", empty: "" };

  const connect = async (validatedUrl: string) => {
    prisma ??= new PrismaClient({ datasourceUrl: validatedUrl });
    const [connected] = await prisma.$queryRawUnsafe<Array<{ db: string; addr: string | null }>>("SELECT current_database() AS db, inet_server_addr()::text AS addr");
    return { database: connected?.db, serverAddress: connected?.addr };
  };
  const harness = createMigrationTestHarness(ENV, url, `prisma/rollbacks/${MIGRATION}.down.sql`, {
    runPrisma: (args, validatedUrl) => execFileSync("npx", ["prisma", ...args], { cwd: backendDir, env: { ...process.env, DATABASE_URL: validatedUrl }, stdio: "pipe" }).toString(),
    connect,
    disconnect: async () => { await prisma?.$disconnect(); },
  });
  const db = () => prisma!;
  const scopeColumn = () => db().$queryRawUnsafe<Array<{ name: string }>>(`SELECT column_name AS name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'FinnegansExportBatch' AND column_name = 'scopeEmployeeId'`);
  const classify = () => db().$transaction(async (tx) => {
    await tx.$executeRawUnsafe("SET TRANSACTION READ ONLY");
    return tx.$queryRawUnsafe<Array<{ id: string; employees: number; classification: string }>>(verificationSelect());
  });

  beforeAll(async () => {
    await harness.validate();
    await resetLocalIntegrationDatabase(ENV, url, {
      connect,
      listPublicTables: async () => (await db().$queryRawUnsafe<Array<{ name: string }>>(`SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public'`)).map((table) => table.name),
      execute: (sql) => db().$executeRawUnsafe(sql),
    });

    // Historial previo a D14 (datos ficticios): un lote con dos legajos, uno con
    // un legajo creado desde el navegador y uno vacío sin auditoría.
    const user = await db().user.create({ data: { name: "rrhh", email: "rrhh@d14.local", passwordHash: "x", role: "NIVEL_1_RRHH" } });
    const [a, b] = await Promise.all(["00001", "00002"].map((legajo, index) => db().employee.create({ data: { legajo, dni: `9900000${index}`, firstName: "Prueba", lastName: `D14-${index}` } })));
    const item = (employeeId: string, legajo: string) => ({ employeeId, legajo, employeeName: "D14, Prueba", noveltyCode: "LT", detail: "Llegada tarde", costCenter: "", value1: "1", applicationDate: "05/01/2026", validFrom: "", validTo: "" });
    const create = (version: number, items: ReturnType<typeof item>[]) => db().finnegansExportBatch.create({
      data: { period: "2026-01", version, format: "XLSX", hash: `h${version}`, rowCount: items.length, idempotencyKey: `d14-key-${version}`, createdByUserId: user.id, reason: version > 1 ? "Motivo ficticio" : null, items: { create: items } },
    });
    batchIds.twoEmployees = (await create(1, [item(a!.id, "00001"), item(b!.id, "00002")])).id;
    batchIds.browser = (await create(2, [item(a!.id, "00001")])).id;
    batchIds.empty = (await create(3, [])).id;
    await db().auditLog.create({ data: { action: "EXPORT", entity: "FinnegansExport", entityId: batchIds.browser, description: "Exportación ficticia", userId: user.id, userAgent: "Mozilla/5.0 (prueba)" } });
  });

  afterAll(() => harness.restore());

  it("verificación previa: clasifica los lotes históricos; rollback y nueva aplicación conservan todo y dejan los lotes previos en NULL", async () => {
    harness.rollback();
    expect(await scopeColumn()).toEqual([]);
    expect(await classify()).toEqual([
      expect.objectContaining({ id: batchIds.twoEmployees, employees: 2, classification: "SIN_FILTRO_POR_DATOS" }),
      expect.objectContaining({ id: batchIds.browser, employees: 1, classification: "SIN_FILTRO_POR_CLIENTE" }),
      expect.objectContaining({ id: batchIds.empty, employees: 0, classification: "REVISAR" }),
    ]);

    const before = await takeInventory(db(), CONFIG);
    expect(before.newColumnValues).toMatchObject({ "FinnegansExportBatch.scopeEmployeeId": "ABSENT" });
    harness.deploy();
    const after = await takeInventory(db(), CONFIG);

    expect(compareInventories(before, after, CONFIG)).toMatchObject({ ok: true, migrationsAdded: [MIGRATION], changedTables: [], newColumnsWithValues: [], previousMigrationsAltered: [] });
    expect(after.tables.FinnegansExportBatch).toMatchObject({ rows: 3 });
    expect(after.tables.FinnegansExportBatchItem).toMatchObject({ rows: 3 });
    expect(await db().finnegansExportBatch.findMany({ orderBy: { version: "asc" }, select: { version: true, scopeEmployeeId: true } })).toEqual([
      { version: 1, scopeEmployeeId: null }, { version: 2, scopeEmployeeId: null }, { version: 3, scopeEmployeeId: null },
    ]);
    // La consulta no depende de la columna nueva: da lo mismo después de migrar.
    expect((await classify()).map((row) => row.classification)).toEqual(["SIN_FILTRO_POR_DATOS", "SIN_FILTRO_POR_CLIENTE", "REVISAR"]);
  });

  it("el rollback se niega mientras un lote guarde un alcance; sin ninguno revierte y conserva los lotes", async () => {
    const employee = await db().employee.findFirstOrThrow({ where: { legajo: "00001" } });
    const scoped = await db().finnegansExportBatch.create({ data: { period: "2026-02", version: 1, format: "XLSX", hash: "hs", rowCount: 0, idempotencyKey: "d14-scoped", scopeEmployeeId: employee.id } });

    expect(() => harness.rollback()).toThrow(/Rollback abortado/);
    expect(await scopeColumn()).toEqual([{ name: "scopeEmployeeId" }]);
    expect(await db().finnegansExportBatch.findUniqueOrThrow({ where: { id: scoped.id }, select: { scopeEmployeeId: true } })).toEqual({ scopeEmployeeId: employee.id });

    await db().finnegansExportBatch.delete({ where: { id: scoped.id } });
    expect(() => harness.rollback()).not.toThrow();
    expect(await scopeColumn()).toEqual([]);
    expect(await db().$queryRawUnsafe<Array<{ n: bigint }>>(`SELECT count(*) AS n FROM "public"."FinnegansExportBatch"`)).toEqual([{ n: 3n }]);
    expect(await db().$queryRawUnsafe<Array<{ n: bigint }>>(`SELECT count(*) AS n FROM "public"."_prisma_migrations" WHERE migration_name = '${MIGRATION}'`)).toEqual([{ n: 0n }]);
  });
});
