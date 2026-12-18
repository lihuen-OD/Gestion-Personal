/**
 * Migración `20261218120000_finnegans_import_format` (FN2,
 * docs/plans/FINNEGANS_NOVELTIES_INTEGRATION_PLAN.md §11): conservación de
 * datos, defaults de las columnas nuevas, restricciones y rollback.
 *
 * Opt-in: sólo corre con `FINNEGANS_IMPORT_FORMAT_IT_DATABASE_URL` →
 * `localhost`, base `clock_it*` PROPIA con el historial completo. VACÍA la base.
 */
import { execFileSync } from "node:child_process";
import path from "node:path";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compareInventories, FINNEGANS_IMPORT_FORMAT_CONFIG as CONFIG } from "../../shared/migrationInventory/migrationInventory";
import { takeInventory } from "../../shared/migrationInventory/migrationInventory.reader";
import { createMigrationTestHarness, resetLocalIntegrationDatabase } from "../../shared/migrationInventory/migrationTestHarness";

const url = process.env.FINNEGANS_IMPORT_FORMAT_IT_DATABASE_URL;
const backendDir = path.resolve(__dirname, "../../..");
const MIGRATION = "20261218120000_finnegans_import_format";

describe.skipIf(!url)("Formato de importación Finnegans — migración", { timeout: 180_000 }, () => {
  let prisma: PrismaClient;
  let ids: { user: string; employee: string; type: string; batch: string };
  // §11.7/§11.8 (Codex Review 1/3 y 2/3): ningún comando de Prisma CLI antes de
  // validar la base; conexión y comandos usan sólo la URL validada; la
  // restauración del afterAll sólo si hubo rollback y sus errores se propagan.
  const connect = async (validatedUrl: string) => {
    prisma ??= new PrismaClient({ datasourceUrl: validatedUrl });
    const [connected] = await prisma.$queryRawUnsafe<Array<{ db: string; addr: string | null }>>("SELECT current_database() AS db, inet_server_addr()::text AS addr");
    return { database: connected?.db, serverAddress: connected?.addr };
  };
  const harness = createMigrationTestHarness("FINNEGANS_IMPORT_FORMAT_IT_DATABASE_URL", url, `prisma/rollbacks/${MIGRATION}.down.sql`, {
    runPrisma: (args, validatedUrl) => execFileSync("npx", ["prisma", ...args], { cwd: backendDir, env: { ...process.env, DATABASE_URL: validatedUrl }, stdio: "pipe" }).toString(),
    connect,
    disconnect: async () => { await prisma?.$disconnect(); },
  });
  const rollback = () => harness.rollback();

  beforeAll(async () => {
    await harness.validate();
    // FN3 §18.5: mismo vaciado guardado y calificado con `public` que las demás suites.
    await resetLocalIntegrationDatabase("FINNEGANS_IMPORT_FORMAT_IT_DATABASE_URL", url, {
      connect,
      listPublicTables: async () => (await prisma.$queryRawUnsafe<Array<{ name: string }>>(`SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public'`)).map((table) => table.name),
      execute: (sql) => prisma.$executeRawUnsafe(sql),
    });

    // Estado como el de producción: tipos con nombre Finnegans, sin código, sin
    // unidad y sin exportar; más un historial de exportación y un cierre con la
    // configuración congelada (datos ficticios).
    const user = await prisma.user.create({ data: { name: "rrhh", email: "rrhh@fn2.local", passwordHash: "x", role: "NIVEL_1_RRHH" } });
    const employee = await prisma.employee.create({ data: { legajo: "00123", dni: "99000123", firstName: "Prueba", lastName: "FN2" } });
    const type = await prisma.noveltyType.create({ data: { code: "FN2-ENF", name: "Enfermedad", uiColor: "#000000", kind: "LICENCIA", finnegansName: "Enfermedad" } });
    await prisma.noveltyType.create({ data: { code: "FN2-LT", name: "Llegada tarde", uiColor: "#000000", kind: "HORARIA", exportsToFinnegans: true, finnegansCode: "LT", finnegansName: "Llegada tarde", finnegansValueUnit: "HOURS" } });
    await prisma.novelty.create({ data: { employeeId: employee.id, noveltyTypeId: type.id, fromDate: new Date("2026-01-30T00:00:00.000Z"), toDate: new Date("2026-02-02T00:00:00.000Z"), observation: "Motivo ficticio" } });
    const frozen = { model: "FINNEGANS_CONFIG_V1", types: [{ noveltyTypeId: type.id, name: "Enfermedad", status: "ACTIVO", exportsToFinnegans: false, finnegansCode: null, finnegansValueUnit: null, finnegansRequiresValidity: false, coverageMode: "NONE" }] };
    await prisma.monthlyTimeClosure.create({ data: { employeeId: employee.id, period: "2026-01", status: "CERRADO", snapshot: { accounting: {}, finnegans: frozen }, closedByUserId: user.id, closedAt: new Date("2026-02-01T12:00:00.000Z") } });
    const batch = await prisma.finnegansExportBatch.create({
      data: {
        period: "2026-01", version: 1, format: "XLSX", hash: "h1", rowCount: 1, idempotencyKey: "fn2-key-1", createdByUserId: user.id,
        items: { create: [{ employeeId: employee.id, legajo: "00123", employeeName: "FN2, Prueba", noveltyCode: "LT", detail: "Llegada tarde", costCenter: "", value1: "1", applicationDate: "05/01/2026", validFrom: "", validTo: "" }] },
      },
    });
    ids = { user: user.id, employee: employee.id, type: type.id, batch: batch.id };
  });

  afterAll(() => harness.restore());

  it("rollback y nueva aplicación conservan todos los datos; las columnas nuevas quedan en su default", async () => {
    rollback();
    const before = await takeInventory(prisma, CONFIG);
    expect(before.newColumnValues).toMatchObject({ "NoveltyType.finnegansIncludeDescription": "ABSENT", "FinnegansExportBatch.layout": "ABSENT" });
    harness.deploy();
    const after = await takeInventory(prisma, CONFIG);

    expect(compareInventories(before, after, CONFIG)).toMatchObject({ ok: true, migrationsAdded: [MIGRATION], changedTables: [], newColumnsWithValues: [], previousMigrationsAltered: [] });
    expect(after.tables.NoveltyType).toMatchObject({ rows: 2 });
    expect(after.tables.FinnegansExportBatchItem).toMatchObject({ rows: 1 });
    // Ninguna configuración se habilita ni cambia.
    expect(await prisma.noveltyType.findMany({ orderBy: { code: "asc" }, select: { exportsToFinnegans: true, finnegansCode: true, finnegansValueUnit: true, finnegansPeriodStrategy: true, finnegansIncludeDescription: true } })).toEqual([
      { exportsToFinnegans: false, finnegansCode: null, finnegansValueUnit: null, finnegansPeriodStrategy: null, finnegansIncludeDescription: false },
      { exportsToFinnegans: true, finnegansCode: "LT", finnegansValueUnit: "HOURS", finnegansPeriodStrategy: null, finnegansIncludeDescription: false },
    ]);
    expect(await prisma.finnegansExportBatch.findUniqueOrThrow({ where: { id: ids.batch }, select: { format: true, layout: true, applicationDate: true } })).toEqual({ format: "XLSX", layout: "LEGACY_V1", applicationDate: null });
    expect(await prisma.finnegansExportBatchItem.findFirstOrThrow({ select: { additionalData: true, description: true, legajo: true } })).toEqual({ additionalData: "", description: "", legajo: "00123" });
  });

  it("layout y fecha de aplicación son coherentes; los valores nuevos de enum se pueden usar", async () => {
    const insertBatch = (key: string, version: number, layout: string, applicationDate: string | null) =>
      prisma.$executeRawUnsafe(
        `INSERT INTO "FinnegansExportBatch" ("id", "period", "version", "format", "layout", "applicationDate", "hash", "rowCount", "idempotencyKey") VALUES ($1, '2026-01', $2, 'XLS', $3::"FinnegansExportLayout", $4::date, 'h', 0, $1)`,
        key, version, layout, applicationDate,
      );
    await expect(insertBatch("fn2-bad-1", 2, "FINNEGANS_IMPORT_V1", null)).rejects.toThrow(/FinnegansExportBatch_layout_application_date_check/);
    await expect(insertBatch("fn2-bad-2", 2, "LEGACY_V1", "2026-01-31")).rejects.toThrow(/FinnegansExportBatch_layout_application_date_check/);
    await insertBatch("fn2-ok", 2, "FINNEGANS_IMPORT_V1", "2026-01-31");
    await prisma.finnegansExportBatchItem.create({ data: { batchId: "fn2-ok", employeeId: ids.employee, legajo: "00123", employeeName: "FN2, Prueba", noveltyCode: "ENF", detail: "Enfermedad", costCenter: "", value1: "0", applicationDate: "31/01/2026", validFrom: "30/01/2026", validTo: "02/02/2026", description: "Motivo ficticio" } });
    await prisma.noveltyType.update({ where: { id: ids.type }, data: { finnegansValueUnit: "FIXED_ZERO", finnegansPeriodStrategy: "START_MONTH", finnegansIncludeDescription: true } });
    expect(await prisma.finnegansExportBatch.count({ where: { format: "XLS", layout: "FINNEGANS_IMPORT_V1" } })).toBe(1);
  });

  // §11.8 (Codex Review 2/3, P2): autocontenido. Prepara cada dato que debe
  // impedir la reversión y no depende de los casos anteriores (se puede correr
  // solo con `-t "el rollback se niega"`).
  it("el rollback se niega mientras haya datos con el formato nuevo; sin ellos revierte", async () => {
    const clearNewFormatData = async () => {
      await prisma.finnegansExportBatch.deleteMany({ where: { OR: [{ format: "XLS" }, { layout: "FINNEGANS_IMPORT_V1" }] } });
      await prisma.finnegansExportBatchItem.updateMany({ data: { additionalData: "", description: "" } });
      await prisma.noveltyType.updateMany({ data: { finnegansPeriodStrategy: null, finnegansIncludeDescription: false } });
      await prisma.noveltyType.updateMany({ where: { finnegansValueUnit: "FIXED_ZERO" }, data: { finnegansValueUnit: null } });
    };
    const blockers: Array<[string, () => Promise<unknown>]> = [
      ["tipo con FIXED_ZERO", () => prisma.noveltyType.update({ where: { id: ids.type }, data: { finnegansValueUnit: "FIXED_ZERO" } })],
      ["tipo con estrategia de período", () => prisma.noveltyType.update({ where: { id: ids.type }, data: { finnegansPeriodStrategy: "MONTHLY_SPLIT" } })],
      ["tipo con descripción", () => prisma.noveltyType.update({ where: { id: ids.type }, data: { finnegansIncludeDescription: true } })],
      ["exportación XLS", () => prisma.finnegansExportBatch.create({ data: { id: "fn2-block", period: "2026-02", version: 1, format: "XLS", layout: "FINNEGANS_IMPORT_V1", applicationDate: new Date("2026-02-28T00:00:00.000Z"), hash: "h", rowCount: 0, idempotencyKey: "fn2-block" } })],
      ["fila con descripción", () => prisma.finnegansExportBatchItem.updateMany({ where: { batchId: ids.batch }, data: { description: "Motivo ficticio" } })],
    ];
    await clearNewFormatData();
    for (const [label, block] of blockers) {
      await block();
      expect(rollback, label).toThrow(/Rollback abortado/);
      await clearNewFormatData();
    }
    expect(await prisma.finnegansExportBatch.count()).toBe(1);

    expect(rollback).not.toThrow();
    const columns = await prisma.$queryRawUnsafe<Array<{ name: string }>>(`SELECT column_name AS name FROM information_schema.columns WHERE table_name = 'FinnegansExportBatch' AND column_name IN ('layout', 'applicationDate')`);
    expect(columns).toEqual([]);
    expect(await prisma.$queryRawUnsafe<Array<{ n: bigint }>>(`SELECT count(*) AS n FROM "FinnegansExportBatchItem"`)).toEqual([{ n: 1n }]);
  });
});
