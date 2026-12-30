/**
 * Migración `20261229130100_flexible_shift_evaluation` y su reversión
 * (docs/decisions/SMART_ATTENDANCE_NOTIFICATIONS.md §B.7): alta sobre turnos
 * preexistentes, trigger de versiones y negativa a revertir cuando se perdería
 * historia que "ShiftTemplate" no permite reconstruir.
 *
 * Opt-in: `FLEXIBLE_SHIFT_MIGRATION_IT_DATABASE_URL` → `localhost`, base
 * `clock_it*` PROPIA con el historial completo. VACÍA la base.
 */
import { execFileSync } from "node:child_process";
import path from "node:path";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createMigrationTestHarness, resetLocalIntegrationDatabase } from "../../shared/migrationInventory/migrationTestHarness";

const ENV = "FLEXIBLE_SHIFT_MIGRATION_IT_DATABASE_URL";
const url = process.env[ENV];
const MIGRATION = "20261229130100_flexible_shift_evaluation";

describe.skipIf(!url)("Evaluación flexible — migración y reversión", { timeout: 180_000 }, () => {
  let prisma: PrismaClient | undefined;
  const connect = async (validatedUrl: string) => {
    prisma ??= new PrismaClient({ datasourceUrl: validatedUrl });
    const [connected] = await prisma.$queryRawUnsafe<Array<{ db: string; addr: string | null }>>("SELECT current_database() AS db, inet_server_addr()::text AS addr");
    return { database: connected?.db, serverAddress: connected?.addr };
  };
  const harness = createMigrationTestHarness(ENV, url, `prisma/rollbacks/${MIGRATION}.down.sql`, {
    runPrisma: (args, validatedUrl) => execFileSync("npx", ["prisma", ...args], { cwd: path.resolve(__dirname, "../../.."), env: { ...process.env, DATABASE_URL: validatedUrl }, stdio: "pipe" }).toString(),
    connect,
    disconnect: async () => { await prisma?.$disconnect(); },
  });
  const db = () => prisma!;
  const rows = <T>(sql: string) => db().$queryRawUnsafe<T[]>(sql);
  const installed = async () => (await rows<{ n: number }>(`SELECT count(*)::int AS n FROM pg_tables WHERE schemaname = 'public' AND tablename IN ('ShiftTemplateVersion', 'ShiftGroupEvaluationMode', 'FlexibleShiftEvaluation')`))[0]!.n === 3;
  const history = () => rows<object>(`SELECT * FROM "public"."ShiftTemplateVersion" ORDER BY "templateId", "validFrom"`);
  const createTemplate = (code: string, extra: object = {}) => db().shiftTemplate.create({ data: { code, name: code, startTime: "07:00", endTime: "15:00", expectedMinutes: 480, ...extra } });

  const reset = () => resetLocalIntegrationDatabase(ENV, url, {
    connect,
    listPublicTables: async () => (await rows<{ name: string }>(`SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public'`)).map((table) => table.name),
    execute: (sql) => db().$executeRawUnsafe(sql),
  });

  beforeAll(async () => { await harness.validate(); });
  beforeEach(async () => {
    if (!(await installed())) harness.deploy();
    await reset();
  });
  afterAll(() => harness.restore());

  it("turnos preexistentes: sin historia propia se revierte y se vuelve a aplicar, conservando cada turno con una versión desde hoy", async () => {
    await createTemplate("M");
    await createTemplate("BAJA", { status: "INACTIVO" });
    const templates = await db().shiftTemplate.findMany({ orderBy: { code: "asc" } });
    harness.rollback();
    expect(await installed()).toBe(false);
    expect(await rows(`SELECT 1 FROM pg_trigger WHERE tgname = 'ShiftTemplate_version'`)).toEqual([]);
    expect(await rows(`SELECT 1 FROM "public"."_prisma_migrations" WHERE migration_name = '${MIGRATION}'`)).toEqual([]);
    harness.deploy();
    expect(await db().shiftTemplate.findMany({ orderBy: { code: "asc" } })).toEqual(templates);
    expect(await rows(`SELECT v.status::text, v."validFrom" = (now() AT TIME ZONE 'America/Argentina/Cordoba')::date AS today, v."startTime" FROM "public"."ShiftTemplateVersion" v ORDER BY v.code`)).toEqual([
      { status: "INACTIVO", today: true, startTime: "07:00" }, { status: "ACTIVO", today: true, startTime: "07:00" },
    ]);
  });

  it.each<[string, (id: string) => Promise<unknown>]>([
    ["modificación", (id) => db().shiftTemplate.update({ where: { id }, data: { exitToleranceAfterMinutes: 45 } })],
    ["modificación y vuelta atrás", async (id) => { await db().shiftTemplate.update({ where: { id }, data: { startTime: "06:00" } }); await db().shiftTemplate.update({ where: { id }, data: { startTime: "07:00" } }); }],
    ["desactivación", (id) => db().shiftTemplate.update({ where: { id }, data: { status: "INACTIVO" } })],
    ["eliminación", (id) => db().shiftTemplate.delete({ where: { id } })],
    ["única versión distinta del turno actual", async (id) => { await db().$executeRawUnsafe(`UPDATE "public"."ShiftTemplateVersion" SET "startTime" = '05:00' WHERE "templateId" = '${id}'`); }],
    ["única versión de un turno que ya no existe", async (id) => { await db().shiftTemplate.delete({ where: { id } }); await db().$executeRawUnsafe(`DELETE FROM "public"."ShiftTemplateVersion" WHERE status = 'INACTIVO'`); }],
  ])("historia que no se puede reconstruir (%s), sin grupos flexibles: se niega y no cambia nada", async (_name, change) => {
    const { id } = await createTemplate("M");
    await change(id);
    const before = await history();
    expect(before.length).toBeGreaterThan(0);
    expect(() => harness.rollback()).toThrow(/Rollback abortado/);
    expect(await installed()).toBe(true);
    expect(await history()).toEqual(before);
    expect(await rows(`SELECT 1 AS one FROM "public"."_prisma_migrations" WHERE migration_name = '${MIGRATION}'`)).toHaveLength(1);
  });

  it("con una modalidad configurada se niega", async () => {
    const group = await db().shiftGroup.create({ data: { code: "G", name: "G" } });
    await db().shiftGroupEvaluationMode.create({ data: { shiftGroupId: group.id, mode: "NORMAL", effectiveFrom: new Date("2027-01-01T00:00:00Z") } });
    expect(() => harness.rollback()).toThrow(/Rollback abortado/);
    expect(await db().shiftGroupEvaluationMode.count()).toBe(1);
  });
});
