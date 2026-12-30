/**
 * Migración `20261223120000_finnegans_export_batch_selection` (FN6, D20,
 * docs/plans/FINNEGANS_NOVELTIES_INTEGRATION_PLAN.md §24): conservación de los
 * lotes históricos y sus filas (las que regeneran cada archivo), lotes previos
 * en NULL, restricción de formato y rollback.
 *
 * Opt-in: sólo corre con `FINNEGANS_EXPORT_SELECTION_IT_DATABASE_URL` →
 * `localhost`, base `clock_it*` PROPIA con el historial completo. VACÍA la base.
 */
import { execFileSync } from "node:child_process";
import path from "node:path";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compareInventories, FINNEGANS_EXPORT_SELECTION_CONFIG as CONFIG } from "../../shared/migrationInventory/migrationInventory";
import { takeInventory } from "../../shared/migrationInventory/migrationInventory.reader";
import { createMigrationTestHarness, resetLocalIntegrationDatabase } from "../../shared/migrationInventory/migrationTestHarness";

const ENV = "FINNEGANS_EXPORT_SELECTION_IT_DATABASE_URL";
const url = process.env[ENV];
const backendDir = path.resolve(__dirname, "../../..");
const MIGRATION = "20261223120000_finnegans_export_batch_selection";
const HASH = "a".repeat(64);

describe.skipIf(!url)("Selección del lote Finnegans (D20) — migración", { timeout: 180_000 }, () => {
  let prisma: PrismaClient | undefined;
  let scopedEmployeeId = "";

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
  const selectionColumn = () => db().$queryRawUnsafe<Array<{ name: string }>>(`SELECT column_name AS name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'FinnegansExportBatch' AND column_name = 'selectionHash'`);
  const count = async (sql: string) => Number((await db().$queryRawUnsafe<Array<{ n: bigint }>>(sql))[0]!.n);
  // Filas de los lotes tal como las leen el historial y la descarga del archivo original.
  const storedFiles = () => db().$queryRawUnsafe<unknown[]>(`
    SELECT b.version, b.format::text, b.layout::text, b."applicationDate"::text, b.hash, b."rowCount", b.reason, b."scopeEmployeeId",
      coalesce(json_agg(json_build_array(i.legajo, i."noveltyCode", i."costCenter", i.value1, i."additionalData", i."applicationDate", i."validFrom", i."validTo", i.description, i."noveltyId") ORDER BY i.legajo, i."noveltyCode") FILTER (WHERE i.id IS NOT NULL), '[]') AS items
    FROM "public"."FinnegansExportBatch" b LEFT JOIN "public"."FinnegansExportBatchItem" i ON i."batchId" = b.id
    GROUP BY b.id ORDER BY b.period, b.version`);

  beforeAll(async () => {
    await harness.validate();
    await resetLocalIntegrationDatabase(ENV, url, {
      connect,
      listPublicTables: async () => (await db().$queryRawUnsafe<Array<{ name: string }>>(`SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public'`)).map((table) => table.name),
      execute: (sql) => db().$executeRawUnsafe(sql),
    });

    // Historial previo a FN6 (datos ficticios): un lote LEGACY_V1, uno en formato
    // de importación, uno filtrado por legajo (D14) y uno vacío, con auditoría.
    const user = await db().user.create({ data: { name: "rrhh", email: "rrhh@d20.local", passwordHash: "x", role: "NIVEL_1_RRHH" } });
    const [a, b] = await Promise.all(["00001", "00002"].map((legajo, index) => db().employee.create({ data: { legajo, dni: `9800000${index}`, firstName: "Prueba", lastName: `D20-${index}` } })));
    scopedEmployeeId = a!.id;
    const type = await db().noveltyType.create({ data: { code: "D20-LT", name: "Llegada tarde", uiColor: "blue", kind: "LICENCIA", status: "ACTIVO" } });
    const novelty = await db().novelty.create({ data: { employeeId: a!.id, noveltyTypeId: type.id, fromDate: new Date("2026-01-05T00:00:00.000Z"), status: "APROBADO" } });
    const item = (employeeId: string, legajo: string, extra: Record<string, string> = {}) => ({
      employeeId, noveltyId: employeeId === a!.id ? novelty.id : null, legajo, employeeName: "D20, Prueba", noveltyCode: "LT", detail: "Llegada tarde",
      costCenter: "", value1: "1", applicationDate: "05/01/2026", validFrom: "", validTo: "", ...extra,
    });
    const create = (version: number, data: Record<string, unknown>, items: ReturnType<typeof item>[]) => db().finnegansExportBatch.create({
      data: { period: "2026-01", version, format: "XLSX", hash: `h${version}`, rowCount: items.length, idempotencyKey: `d20-key-${version}`, createdByUserId: user.id, reason: version > 1 ? "Motivo ficticio" : null, ...data, items: { create: items } },
    });
    await create(1, {}, [item(a!.id, "00001"), item(b!.id, "00002")]);
    await create(2, { format: "XLS", layout: "FINNEGANS_IMPORT_V1", applicationDate: new Date("2026-01-31T00:00:00.000Z") }, [item(a!.id, "00001", { applicationDate: "31/01/2026", description: "Turno mañana ñ", additionalData: "" })]);
    const scoped = await create(3, { format: "XLS", layout: "FINNEGANS_IMPORT_V1", applicationDate: new Date("2026-01-31T00:00:00.000Z"), scopeEmployeeId: a!.id }, [item(a!.id, "00001", { applicationDate: "31/01/2026" })]);
    await create(4, {}, []);
    await db().auditLog.create({ data: { action: "EXPORT", entity: "FinnegansExport", entityId: scoped.id, description: "Exportación ficticia", userId: user.id } });
  });

  afterAll(() => harness.restore());

  it("rollback y nueva aplicación conservan todos los lotes y sus filas; los lotes previos quedan en NULL", async () => {
    const filesBefore = await storedFiles();
    harness.rollback();
    expect(await selectionColumn()).toEqual([]);

    const before = await takeInventory(db(), CONFIG);
    expect(before.newColumnValues).toMatchObject({ "FinnegansExportBatch.selectionHash": "ABSENT" });
    harness.deploy();
    const after = await takeInventory(db(), CONFIG);

    expect(compareInventories(before, after, CONFIG)).toMatchObject({ ok: true, migrationsAdded: [MIGRATION], changedTables: [], newColumnsWithValues: [], previousMigrationsAltered: [] });
    expect(after.tables.FinnegansExportBatch).toMatchObject({ rows: 4 });
    expect(after.tables.FinnegansExportBatchItem).toMatchObject({ rows: 4 });
    expect(await storedFiles()).toEqual(filesBefore);
    expect(await count(`SELECT count(*) AS n FROM "public"."FinnegansExportBatch" WHERE "selectionHash" IS NOT NULL`)).toBe(0);
    // El lote filtrado por legajo (D14) conserva su alcance.
    expect(await db().finnegansExportBatch.findFirstOrThrow({ where: { version: 3 }, select: { scopeEmployeeId: true, selectionHash: true } })).toEqual({ scopeEmployeeId: scopedEmployeeId, selectionHash: null });
  });

  it("restricción de formato: sólo SHA-256 hex en minúsculas", async () => {
    // Layout por defecto (LEGACY_V1, sin fecha): el CHECK de FN2 no interviene.
    const insert = (version: number, hash: string) => db().$executeRawUnsafe(
      `INSERT INTO "public"."FinnegansExportBatch" (id, period, version, format, hash, "rowCount", "idempotencyKey", "selectionHash") VALUES (gen_random_uuid()::text, '2026-03', $1, 'XLS'::"FinnegansExportFormat", 'h', 0, $2, $3)`,
      version, `d20-format-${version}`, hash,
    );
    for (const [index, invalid] of ["A".repeat(64), "a".repeat(63), "a".repeat(65), `${"a".repeat(63)}g`].entries()) {
      await expect(insert(index + 1, invalid), invalid).rejects.toThrow(/FinnegansExportBatch_selection_hash_format_check/);
    }
    await insert(9, HASH);
    expect(await count(`SELECT count(*) AS n FROM "public"."FinnegansExportBatch" WHERE "selectionHash" = '${HASH}'`)).toBe(1);
    await db().finnegansExportBatch.deleteMany({ where: { period: "2026-03" } });
  });

  it("el rollback se niega mientras un lote guarde una selección; sin ninguna revierte y conserva los lotes", async () => {
    const selected = await db().finnegansExportBatch.create({ data: { period: "2026-02", version: 1, format: "XLS", layout: "FINNEGANS_IMPORT_V1", applicationDate: new Date("2026-02-28T00:00:00.000Z"), hash: "hs", rowCount: 0, idempotencyKey: "d20-selected", selectionHash: HASH } });

    expect(() => harness.rollback()).toThrow(/Rollback abortado/);
    expect(await selectionColumn()).toEqual([{ name: "selectionHash" }]);
    expect(await db().finnegansExportBatch.findUniqueOrThrow({ where: { id: selected.id }, select: { selectionHash: true } })).toEqual({ selectionHash: HASH });

    await db().finnegansExportBatch.delete({ where: { id: selected.id } });
    const filesBefore = await storedFiles();
    expect(() => harness.rollback()).not.toThrow();
    expect(await selectionColumn()).toEqual([]);
    expect(await storedFiles()).toEqual(filesBefore);
    expect(await count(`SELECT count(*) AS n FROM "public"."_prisma_migrations" WHERE migration_name = '${MIGRATION}'`)).toBe(0);
    expect(await count(`SELECT count(*) AS n FROM pg_constraint WHERE conname = 'FinnegansExportBatch_selection_hash_format_check'`)).toBe(0);
  });
});
