/**
 * Precedencia de la corrección manual por concepto (docs/decisions/MANUAL_BREAKDOWN_PRECEDENCE.md)
 * contra PostgreSQL REAL: jornadas reales (createWorkShift), motor B real (desgloses AUTOMATIC),
 * correcciones manuales reales, contabilidad real de la grilla, locks y cierres reales.
 *
 * Opt-in: sólo corre con `MANUAL_PRECEDENCE_IT_DATABASE_URL` → `localhost`, base `clock_it*` PROPIA
 * con el schema de este commit. VACÍA la base al empezar. Nunca usa el DATABASE_URL del .env y
 * verifica `current_database()`.
 */
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const url = process.env.MANUAL_PRECEDENCE_IT_DATABASE_URL;

const DATE = "2026-12-05";
const PERIOD = "2026-12";
const DAY = "5";
// 08:00 → 20:00 hora Argentina (UTC-3): 12:00 de Horas base.
const SHIFT_START = new Date(`${DATE}T11:00:00.000Z`);
const SHIFT_END = new Date(`${DATE}T23:00:00.000Z`);
const EMPLOYEES = ["caseA", "caseB", "caseC", "caseD", "caseE", "held", "closed", "race", "additive"] as const;
type EmployeeKey = (typeof EMPLOYEES)[number];

type Modules = {
  prisma: typeof import("../../shared/prisma/client").prisma;
  employees: typeof import("./employees.service").employeesService;
  timeEntries: typeof import("../time-entries/timeEntries.service").timeEntriesService;
  automatic: typeof import("./automaticHourConceptBreakdowns.service").automaticHourConceptBreakdownsService;
};

describe.skipIf(!url)("Corrección manual por concepto: precedencia contra PostgreSQL local", () => {
  let m: Modules;
  let holder: PrismaClient;
  let rrhh: Express.AuthUser;
  const ids: Record<string, string> = {};
  const concepts: Record<"normal" | "serenoShort" | "serenoLong" | "colectivo", string> = { normal: "", serenoShort: "", serenoLong: "", colectivo: "" };
  const employeeId = (key: EmployeeKey) => ids[key]!;

  // Las Horas base de una jornada nacen en BORRADOR y la grilla computa las
  // APROBADO/EN_REVISION: el fixture las aprueba, como en la operación real.
  async function shift(key: EmployeeKey, startAt: Date, endAt: Date, source: "KIOSK" | "ADMIN" = "KIOSK") {
    const created = await m.timeEntries.createWorkShift({ employeeId: employeeId(key), startAt, endAt, source, confirm: true } as never, rrhh, { userId: rrhh.id });
    await holder.timeEntry.updateMany({ where: { employeeId: employeeId(key), status: "BORRADOR" }, data: { status: "APROBADO", approvedByUserId: rrhh.id, approvedAt: new Date() } });
    return created as unknown as { workShift: { id: string } };
  }
  const saveManual = (key: EmployeeKey, hourConceptId: string, minutes: number) =>
    m.employees.upsertManualHourConceptBreakdown(employeeId(key), { date: DATE, hourConceptId, minutes }, rrhh, { userId: rrhh.id });
  const revoke = (key: EmployeeKey, hourConceptId: string) =>
    m.employees.revokeManualHourConceptBreakdown(employeeId(key), { date: DATE, hourConceptId, observation: "Volver al cálculo automático" }, rrhh, { userId: rrhh.id });
  const recalculate = (key: EmployeeKey) => m.automatic.recalculate(employeeId(key), PERIOD, rrhh, { userId: rrhh.id });
  // AUTOMATIC primero (orden explícito: el enum de Prisma no ordena alfabéticamente).
  const breakdowns = async (key: EmployeeKey, hourConceptId: string) =>
    (await holder.hourConceptBreakdown.findMany({ where: { employeeId: employeeId(key), hourConceptId } }))
      .sort((a, b) => a.source.localeCompare(b.source));

  async function day(key: EmployeeKey) {
    const grid = await m.employees.getTimeGrid(employeeId(key), { period: PERIOD, includeDetails: false } as never, rrhh);
    const accounting = (grid as unknown as { accounting: import("../time-entries/workedTimeAccounting").PeriodAccounting }).accounting;
    const dayAccounting = accounting.days[DAY];
    const concept = (hourConceptId: string) => dayAccounting?.concepts.find((item) => item.hourConceptId === hourConceptId)?.realMinutes ?? 0;
    return {
      base: dayAccounting?.baseMinutes ?? 0,
      normal: dayAccounting?.settlement.normalMinutes ?? 0,
      total: dayAccounting?.totalWorkedMinutes ?? 0,
      concept,
      rows: (grid as unknown as { rows: Array<{ concept: { id: string }; minutesByDay: Record<string, number>; manualMinutesByDay?: Record<string, number>; automaticMinutesByDay?: Record<string, number> }> }).rows,
    };
  }

  beforeAll(async () => {
    const parsed = new URL(url!);
    if (!["localhost", "127.0.0.1"].includes(parsed.hostname) || !parsed.pathname.slice(1).startsWith("clock_it")) {
      throw new Error("MANUAL_PRECEDENCE_IT_DATABASE_URL debe ser localhost/clock_it*.");
    }
    process.env.DATABASE_URL = url;
    delete (globalThis as { prisma?: unknown }).prisma;
    const [{ prisma }, { employeesService }, { timeEntriesService }, { automaticHourConceptBreakdownsService }] = await Promise.all([
      import("../../shared/prisma/client"),
      import("./employees.service"),
      import("../time-entries/timeEntries.service"),
      import("./automaticHourConceptBreakdowns.service"),
    ]);
    m = { prisma, employees: employeesService, timeEntries: timeEntriesService, automatic: automaticHourConceptBreakdownsService };
    const [connected] = await prisma.$queryRawUnsafe<Array<{ db: string }>>("SELECT current_database() AS db");
    if (!connected?.db.startsWith("clock_it")) throw new Error(`La app quedó conectada a ${connected?.db}, no a clock_it*: se aborta sin escribir.`);
    holder = new PrismaClient({ datasourceUrl: url });

    const tables = await prisma.$queryRawUnsafe<Array<{ name: string }>>(`SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`);
    await prisma.$executeRawUnsafe(`TRUNCATE TABLE ${tables.map((table) => `"${table.name}"`).join(", ")}`);

    concepts.normal = (await holder.hourConcept.create({ data: { code: "HC-NORMAL", name: "Hora normal", kind: "NORMAL", systemRole: "NORMAL_BASE" } })).id;
    // Sereno dentro de la jornada (WITHIN_BASE), automático + manual. Dos reglas
    // distintas reproducen los casos A (00:16 automático) y B (03:00 automático).
    const serenoShort = await holder.hourConcept.create({ data: { code: "HC-SERENO-16", name: "Sereno corto", kind: "SERENO", loadMode: "BOTH", workTreatment: "WITHIN_BASE" } });
    await holder.hourConceptRule.create({ data: { hourConceptId: serenoShort.id, startTime: "19:44", endTime: "20:00" } });
    const serenoLong = await holder.hourConcept.create({ data: { code: "HC-SERENO-3", name: "Sereno", kind: "SERENO", loadMode: "BOTH", workTreatment: "WITHIN_BASE" } });
    await holder.hourConceptRule.create({ data: { hourConceptId: serenoLong.id, startTime: "17:00", endTime: "20:00" } });
    const colectivo = await holder.hourConcept.create({ data: { code: "HC-COLECTIVO", name: "Colectivo", kind: "TRANSPORTE", loadMode: "BOTH", workTreatment: "ADDITIVE_TO_WORKED_TOTAL" } });
    await holder.hourConceptRule.create({ data: { hourConceptId: colectivo.id, startTime: "19:00", endTime: "20:00" } });
    concepts.serenoShort = serenoShort.id;
    concepts.serenoLong = serenoLong.id;
    concepts.colectivo = colectivo.id;

    const rrhhUser = await holder.user.create({ data: { name: "RRHH IT", email: "rrhh-precedence@example.com", passwordHash: "x", role: "NIVEL_1_RRHH" } });
    rrhh = { id: rrhhUser.id, role: "NIVEL_1_RRHH" } as unknown as Express.AuthUser;
    for (const [index, key] of EMPLOYEES.entries()) {
      const employee = await holder.employee.create({ data: { legajo: `MP-${index + 1}`, cuil: `20-7${index + 1}`, dni: `7${index + 1}000000`, firstName: "Prueba", lastName: `Precedencia ${key}` } });
      ids[key] = employee.id;
      await holder.employeeHourConcept.create({ data: { employeeId: employee.id, hourConceptId: concepts.normal } });
      const extra = key === "caseA" ? concepts.serenoShort : key === "additive" ? concepts.colectivo : key === "caseD" || key === "caseE" ? null : concepts.serenoLong;
      if (extra) await holder.employeeHourConcept.create({ data: { employeeId: employee.id, hourConceptId: extra } });
    }
  }, 60_000);

  afterAll(async () => {
    await m?.prisma.$disconnect();
    await holder?.$disconnect();
    delete (globalThis as { prisma?: unknown }).prisma;
  });

  it("caso A (regresión legajo 378, 05/12): base 12:00, Sereno automático 00:16, corrección 09:00 → Sereno 09:00, normal 03:00, total 12:00", async () => {
    await shift("caseA", SHIFT_START, SHIFT_END);
    expect((await breakdowns("caseA", concepts.serenoShort)).map((row) => [row.source, row.minutes])).toEqual([["AUTOMATIC", 16]]);

    await saveManual("caseA", concepts.serenoShort, 540);

    const result = await day("caseA");
    expect(result).toMatchObject({ base: 720, normal: 180, total: 720 });
    expect(result.concept(concepts.serenoShort)).toBe(540); // antes: 556 (09:16)
    // La evidencia automática se conserva.
    expect((await breakdowns("caseA", concepts.serenoShort)).map((row) => [row.source, row.minutes])).toEqual([["AUTOMATIC", 16], ["MANUAL", 540]]);
    const row = result.rows.find((item) => item.concept.id === concepts.serenoShort)!;
    expect(row.minutesByDay[DAY]).toBe(540);
    expect(row.manualMinutesByDay?.[DAY]).toBe(540);
    expect(row.automaticMinutesByDay?.[DAY]).toBe(16);
  });

  it("caso B: base 12:00, Sereno automático 03:00, corrección 09:16 → Sereno 09:16, normal 02:44, total 12:00", async () => {
    await shift("caseB", SHIFT_START, SHIFT_END);
    await saveManual("caseB", concepts.serenoLong, 556);

    const result = await day("caseB");
    expect(result.concept(concepts.serenoLong)).toBe(556);
    expect(result).toMatchObject({ base: 720, normal: 164, total: 720 });
  });

  it("caso C: corrección a 00:00 sobrevive al recálculo automático; restaurar vuelve al automático y se audita", async () => {
    await shift("caseC", SHIFT_START, SHIFT_END);
    await saveManual("caseC", concepts.serenoLong, 0);
    await recalculate("caseC");

    let result = await day("caseC");
    expect(result.concept(concepts.serenoLong)).toBe(0);
    expect(result).toMatchObject({ normal: 720, total: 720 });
    expect((await breakdowns("caseC", concepts.serenoLong)).map((row) => [row.source, row.minutes])).toEqual([["AUTOMATIC", 180], ["MANUAL", 0]]);

    await expect(revoke("caseC", concepts.serenoLong)).resolves.toEqual({ revoked: true });

    result = await day("caseC");
    expect(result.concept(concepts.serenoLong)).toBe(180);
    expect(result).toMatchObject({ normal: 540, total: 720 });
    const audits = await holder.auditLog.findMany({ where: { entity: "HourConceptBreakdown", action: "DELETE" } });
    expect(audits).toEqual([expect.objectContaining({ userId: rrhh.id, description: expect.stringContaining("Se restauró el cálculo automático de Sereno") })]);
    // Idempotente: sin corrección vigente no escribe ni audita.
    await expect(revoke("caseC", concepts.serenoLong)).resolves.toEqual({ revoked: false });
    expect(await holder.auditLog.count({ where: { entity: "HourConceptBreakdown", action: "DELETE" } })).toBe(1);
  });

  it("caso D: dos jornadas automáticas del mismo día (04:00 + 05:00) sin corrección → 09:00 en una sola fila", async () => {
    await shift("caseD", SHIFT_START, new Date(`${DATE}T15:00:00.000Z`));
    await shift("caseD", new Date(`${DATE}T17:00:00.000Z`), new Date(`${DATE}T22:00:00.000Z`));

    const rows = await holder.timeEntry.findMany({ where: { employeeId: employeeId("caseD") } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ totalMinutes: 540, actualMinutes: 540, source: "KIOSK" });
    expect(await day("caseD")).toMatchObject({ base: 540, total: 540 });
  });

  it("caso E: Horas base 08:17 → 497 minutos exactos en persistencia, relectura y contabilidad", async () => {
    const created = await m.timeEntries.create({ employeeId: employeeId("caseE"), hourConceptId: concepts.normal, date: new Date(`${DATE}T00:00:00.000Z`), hours: 497 / 60, minutes: 497 }, rrhh, { userId: rrhh.id }) as { id: string };

    const stored = await holder.timeEntry.findUniqueOrThrow({ where: { id: created.id } });
    expect(stored).toMatchObject({ totalMinutes: 497, actualMinutes: 497 });
    expect(Math.round(Number(stored.hours) * 60)).toBe(497);
    expect(await day("caseE")).toMatchObject({ base: 497, total: 497 });

    await m.timeEntries.update(created.id, { minutes: 556, hours: 556 / 60 }, rrhh, { userId: rrhh.id });
    const updated = await holder.timeEntry.findUniqueOrThrow({ where: { id: created.id } });
    expect(updated).toMatchObject({ totalMinutes: 556, actualMinutes: 556, source: "ADMIN" });
    expect(await day("caseE")).toMatchObject({ base: 556, total: 556 });
  });

  it("D7: alta manual de jornada sobre Horas base corregidas por RRHH → no suma; jornada en revisión y la corrección queda intacta", async () => {
    await shift("held", SHIFT_START, SHIFT_END);
    const [base] = await holder.timeEntry.findMany({ where: { employeeId: employeeId("held") } });
    await m.timeEntries.update(base!.id, { minutes: 600, hours: 10 }, rrhh, { userId: rrhh.id });

    const created = await shift("held", new Date(`${DATE}T23:30:00.000Z`), new Date("2026-12-06T02:00:00.000Z"), "ADMIN");

    const rows = await holder.timeEntry.findMany({ where: { employeeId: employeeId("held") } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ totalMinutes: 600, source: "ADMIN" });
    expect(await holder.workShift.findUniqueOrThrow({ where: { id: created.workShift.id } })).toMatchObject({ status: "OBSERVADO" });
    expect(await holder.shiftAlert.findMany({ where: { workShiftId: created.workShift.id, type: "ACTIVIDAD_SOBRE_CARGA_MANUAL" } })).toHaveLength(1);
    expect(await holder.timeSegment.count({ where: { workShiftId: created.workShift.id } })).toBeGreaterThan(0);
    expect((await day("held")).base).toBe(600);
  });

  it("ADDITIVE: la corrección también reemplaza al automático (Colectivo 01:00 automático, manual 00:30 → total 12:30)", async () => {
    await shift("additive", SHIFT_START, SHIFT_END);
    expect((await day("additive")).total).toBe(780);

    await saveManual("additive", concepts.colectivo, 30);

    const result = await day("additive");
    expect(result.concept(concepts.colectivo)).toBe(30);
    expect(result).toMatchObject({ base: 720, normal: 720, total: 750 });
  });

  it("período cerrado: guardar o restaurar una corrección se rechaza sin escribir", async () => {
    await shift("closed", SHIFT_START, SHIFT_END);
    await saveManual("closed", concepts.serenoLong, 120);
    await holder.monthlyTimeClosure.create({ data: { employeeId: employeeId("closed"), period: PERIOD, status: "CERRADO", closedAt: new Date(), closedByUserId: rrhh.id } });

    await expect(saveManual("closed", concepts.serenoLong, 60)).rejects.toMatchObject({ statusCode: 409 });
    await expect(revoke("closed", concepts.serenoLong)).rejects.toMatchObject({ statusCode: 409 });
    expect((await breakdowns("closed", concepts.serenoLong)).find((row) => row.source === "MANUAL")).toMatchObject({ minutes: 120 });
  });

  it("concurrencia: correcciones simultáneas y un recálculo en paralelo dejan UNA sola fila MANUAL con uno de los valores pedidos", async () => {
    await shift("race", SHIFT_START, SHIFT_END);
    const values = [60, 120, 240, 0, 300];

    const outcomes = await Promise.allSettled([...values.map((minutes) => saveManual("race", concepts.serenoLong, minutes)), recalculate("race")]);

    // Ninguna falla con algo que no sea el 409 de concurrencia documentado.
    for (const outcome of outcomes) {
      if (outcome.status === "rejected") expect(outcome.reason).toMatchObject({ statusCode: 409 });
    }
    const manualRows = (await breakdowns("race", concepts.serenoLong)).filter((row) => row.source === "MANUAL");
    expect(manualRows).toHaveLength(1);
    expect(values).toContain(manualRows[0]!.minutes);
    expect((await day("race")).concept(concepts.serenoLong)).toBe(manualRows[0]!.minutes);
  });
});
