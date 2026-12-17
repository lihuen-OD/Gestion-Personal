/**
 * Migración `20261216150000_add_hour_concept_responsibles`
 * (docs/decisions/HOUR_CONCEPT_RESPONSIBLES.md): conservación de datos,
 * restricciones del modelo y rollback.
 *
 * Opt-in: sólo corre con `HOUR_CONCEPT_RESPONSIBLES_IT_DATABASE_URL` →
 * `localhost`, base `clock_it*` PROPIA con el historial completo. VACÍA la base.
 */
import { execFileSync } from "node:child_process";
import path from "node:path";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compareInventories, HOUR_CONCEPT_RESPONSIBLES_CONFIG as CONFIG } from "../../shared/migrationInventory/migrationInventory";
import { takeInventory } from "../../shared/migrationInventory/migrationInventory.reader";

const url = process.env.HOUR_CONCEPT_RESPONSIBLES_IT_DATABASE_URL;
const backendDir = path.resolve(__dirname, "../../..");
const MIGRATION = "20261216150000_add_hour_concept_responsibles";

const prismaCli = (args: string[]) =>
  execFileSync("npx", ["prisma", ...args], { cwd: backendDir, env: { ...process.env, DATABASE_URL: url! }, stdio: "pipe" }).toString();
const rollback = () => prismaCli(["db", "execute", "--schema", "prisma/schema.prisma", "--file", `prisma/rollbacks/${MIGRATION}.down.sql`]);

describe.skipIf(!url)("Responsables de conceptos horarios — migración", { timeout: 180_000 }, () => {
  let prisma: PrismaClient;
  let ids: { rrhh: string; n2: string; n3: string; within: string; additive: string; employee: string; other: string };

  beforeAll(async () => {
    const parsed = new URL(url!);
    if (!["localhost", "127.0.0.1"].includes(parsed.hostname) || !parsed.pathname.slice(1).startsWith("clock_it")) {
      throw new Error("HOUR_CONCEPT_RESPONSIBLES_IT_DATABASE_URL debe ser localhost/clock_it*.");
    }
    prisma = new PrismaClient({ datasourceUrl: url });
    const [connected] = await prisma.$queryRawUnsafe<Array<{ db: string }>>("SELECT current_database() AS db");
    if (!connected?.db.startsWith("clock_it")) throw new Error(`Conectado a ${connected?.db}: se aborta.`);
    const tables = await prisma.$queryRawUnsafe<Array<{ name: string }>>(`SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`);
    await prisma.$executeRawUnsafe(`TRUNCATE TABLE ${tables.map((table) => `"${table.name}"`).join(", ")}`);

    const user = (name: string, role: "NIVEL_1_RRHH" | "NIVEL_2_SUPERVISION" | "NIVEL_3_CARGA_HORARIA") =>
      prisma.user.create({ data: { name, email: `${name}@hcr.local`, passwordHash: "x", role } });
    const employee = (n: string) => prisma.employee.create({ data: { legajo: `HCR-${n}`, dni: `9900000${n}`, firstName: "Prueba", lastName: n } });
    const [rrhh, n2, n3] = [await user("n1", "NIVEL_1_RRHH"), await user("n2", "NIVEL_2_SUPERVISION"), await user("n3", "NIVEL_3_CARGA_HORARIA")];
    const within = await prisma.hourConcept.create({ data: { code: "HCR-W", name: "Dentro", kind: "OTRO", loadMode: "BOTH", workTreatment: "WITHIN_BASE" } });
    const additive = await prisma.hourConcept.create({ data: { code: "HCR-A", name: "Adicional", kind: "OTRO", loadMode: "MANUAL", workTreatment: "ADDITIVE_TO_WORKED_TOTAL" } });
    const [first, second] = [await employee("1"), await employee("2")];
    await prisma.employeeHourConcept.create({ data: { employeeId: first.id, hourConceptId: within.id } });
    await prisma.hourConceptBreakdown.create({ data: { employeeId: first.id, hourConceptId: within.id, date: new Date("2026-12-01T00:00:00.000Z"), period: "2026-12", day: 1, minutes: 60, source: "MANUAL" } });
    ids = { rrhh: rrhh.id, n2: n2.id, n3: n3.id, within: within.id, additive: additive.id, employee: first.id, other: second.id };
  });

  afterAll(async () => {
    try { prismaCli(["migrate", "deploy"]); } catch { /* el caso ya reportó el error */ }
    await prisma?.$disconnect();
  });

  it("rollback y nueva aplicación conservan todos los datos existentes", async () => {
    rollback();
    const before = await takeInventory(prisma, CONFIG);
    expect(before.structuralTables).toEqual({ HourConceptResponsible: "ABSENT", HourConceptResponsibleEmployee: "ABSENT" });
    prismaCli(["migrate", "deploy"]);
    const after = await takeInventory(prisma, CONFIG);
    expect(compareInventories(before, after, CONFIG)).toMatchObject({ ok: true, migrationsAdded: [MIGRATION], changedTables: [], createdTablesMissing: [] });
    expect(after.structuralTables).toEqual({ HourConceptResponsible: 0, HourConceptResponsibleEmployee: 0 });
    expect(after.tables.HourConceptBreakdown).toMatchObject({ rows: 1 });
  });

  it("admite conceptos dentro de la jornada y adicionales; una fila por concepto y usuario", async () => {
    const specific = await prisma.hourConceptResponsible.create({
      data: { hourConceptId: ids.within, userId: ids.n2, coversAllEmployees: false, createdByUserId: ids.rrhh, employees: { create: [{ employeeId: ids.employee, createdByUserId: ids.rrhh }, { employeeId: ids.other }] } },
    });
    await prisma.hourConceptResponsible.create({ data: { hourConceptId: ids.additive, userId: ids.n2, coversAllEmployees: true } });
    await prisma.hourConceptResponsible.create({ data: { hourConceptId: ids.within, userId: ids.n3, coversAllEmployees: true } });
    await expect(prisma.hourConceptResponsible.create({ data: { hourConceptId: ids.within, userId: ids.n2, coversAllEmployees: true } })).rejects.toMatchObject({ code: "P2002" });
    await expect(prisma.hourConceptResponsibleEmployee.create({ data: { responsibleId: specific.id, employeeId: ids.employee } })).rejects.toMatchObject({ code: "P2002" });
    // El alcance nunca se asume: la columna no tiene valor por defecto.
    await expect(prisma.$executeRaw`INSERT INTO "HourConceptResponsible" ("id", "hourConceptId", "userId", "updatedAt") VALUES ('sin-alcance', ${ids.additive}, ${ids.n3}, now())`).rejects.toThrow(/23502|null value/i);
  });

  it("recrear la habilitación del legajo no borra asignaciones", async () => {
    await prisma.employeeHourConcept.deleteMany({ where: { employeeId: ids.employee } });
    await prisma.employeeHourConcept.create({ data: { employeeId: ids.employee, hourConceptId: ids.within } });
    expect(await prisma.hourConceptResponsibleEmployee.count()).toBe(2);
  });

  it("concepto, usuario y empleado asignados no se borran; la autoría queda en nulo", async () => {
    // SQL directo: el código de error de Prisma varía entre FK propias y en cascada.
    const remove = (table: string, id: string) => prisma.$executeRawUnsafe(`DELETE FROM "${table}" WHERE "id" = $1`, id);
    await expect(remove("HourConcept", ids.additive)).rejects.toThrow(/HourConceptResponsible_hourConceptId_fkey/);
    await expect(remove("User", ids.n2)).rejects.toThrow(/HourConceptResponsible_userId_fkey/);
    await expect(remove("Employee", ids.other)).rejects.toThrow(/HourConceptResponsibleEmployee_employeeId_fkey/);
    await remove("User", ids.rrhh);
    expect(await prisma.hourConceptResponsible.count({ where: { createdByUserId: { not: null } } })).toBe(0);
    expect(await prisma.hourConceptResponsible.count()).toBe(3);
    expect(await prisma.hourConceptResponsibleEmployee.count()).toBe(2);
  });

  it("el rollback se niega con responsables; revocar borra sólo sus filas y lo habilita", async () => {
    expect(rollback).toThrow(/Rollback abortado/);
    expect(await prisma.hourConceptResponsible.count()).toBe(3);
    await prisma.hourConceptResponsible.deleteMany();
    expect(await prisma.hourConceptResponsibleEmployee.count()).toBe(0);
    expect(await prisma.employeeHourConcept.count()).toBe(1);
    expect(await prisma.hourConceptBreakdown.count()).toBe(1);
    expect(rollback).not.toThrow();
  });
});
