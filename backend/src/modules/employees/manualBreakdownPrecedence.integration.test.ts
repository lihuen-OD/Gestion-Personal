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
const EMPLOYEES = [
  "caseA", "caseB", "caseC", "caseD", "caseE", "held", "closed", "race", "additive",
  // Regla de acumulación con punto de corte (MANUAL_BREAKDOWN_PRECEDENCE.md).
  "adminTwice", "mixed", "accB", "accC", "accD", "accE", "accEConcept", "openAtCorrection", "late",
  "revokeAcc", "rejected", "midnight", "month", "raceBase",
  // Revisión Codex (hallazgos 1–4): francos y conciliación sobre filas con punto de corte.
  "francoAdmin", "francoOrderAdmin", "francoOrderKiosk", "francoConcept", "francoRecognized", "unlinked", "francoEditor",
  // Revisión Codex adversarial: revisión vieja, grilla desactualizada y carrera WITHIN_BASE.
  "superseded", "stale", "withinRace", "pendingMotorB", "revokeWithin", "sameMinutes",
] as const;
// Empleados con el Sereno de dos franjas (17–20 y 21–23 h): permite una
// jornada posterior que vuelva a generar Sereno sin solaparse con la primera.
const SERENO_TWO_WINDOWS: readonly EmployeeKey[] = ["accD", "accEConcept", "revokeAcc", "francoEditor", "stale"];
type EmployeeKey = (typeof EMPLOYEES)[number];

type Modules = {
  prisma: typeof import("../../shared/prisma/client").prisma;
  employees: typeof import("./employees.service").employeesService;
  timeEntries: typeof import("../time-entries/timeEntries.service").timeEntriesService;
  automatic: typeof import("./automaticHourConceptBreakdowns.service").automaticHourConceptBreakdownsService;
  repository: typeof import("../time-entries/timeEntries.repository").timeEntriesRepository;
  reconciliation: typeof import("../time-entries/normalHoursReconciliation.service").normalHoursReconciliationService;
  conflicts: typeof import("../time-entries/manualHoursConflict.service").manualHoursConflictService;
};

describe.skipIf(!url)("Corrección manual por concepto: precedencia contra PostgreSQL local", () => {
  let m: Modules;
  let holder: PrismaClient;
  let rrhh: Express.AuthUser;
  const ids: Record<string, string> = {};
  const concepts: Record<"normal" | "serenoShort" | "serenoLong" | "serenoTwo" | "colectivo", string> = { normal: "", serenoShort: "", serenoLong: "", serenoTwo: "", colectivo: "" };
  const legajos: Record<string, string> = {};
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

  const at = (dateKey: string, hhmm: string) => new Date(`${dateKey}T${hhmm}:00.000-03:00`);
  const baseRows = async (key: EmployeeKey, dateKey = DATE) =>
    (await holder.timeEntry.findMany({ where: { employeeId: employeeId(key), hourConceptId: concepts.normal, date: new Date(`${dateKey}T00:00:00.000Z`) } })).map((row) => row.totalMinutes);
  async function correctBase(key: EmployeeKey, minutes: number, dateKey = DATE) {
    const [row] = await holder.timeEntry.findMany({ where: { employeeId: employeeId(key), hourConceptId: concepts.normal, date: new Date(`${dateKey}T00:00:00.000Z`) } });
    await m.timeEntries.update(row!.id, { minutes, hours: minutes / 60 }, rrhh, { userId: rrhh.id });
    return row!.id;
  }
  const reconcile = (key: EmployeeKey, period = PERIOD) => m.reconciliation.dryRun({ legajo: legajos[key]!, period });
  const alerts = (key: EmployeeKey) => holder.shiftAlert.count({ where: { employeeId: employeeId(key), type: "ACTIVIDAD_SOBRE_CARGA_MANUAL" } });

  const franco = (key: EmployeeKey, dateKey = DATE) =>
    holder.employeeDayOff.create({ data: { excludesAutomaticHours: true, employeeId: employeeId(key), date: new Date(`${dateKey}T00:00:00.000Z`), status: "ACTIVO" } });
  // Camino SQL del resumen de Carga de horas y del dashboard: suma de filas
  // computables menos lo que el franco deja sin computar.
  async function sqlCountedBase(key: EmployeeKey) {
    const { periodDayOffUncountedMinutes } = await import("../employee-day-offs/employeeDayOffAccounting");
    const rows = await holder.timeEntry.findMany({ where: { employeeId: employeeId(key), hourConceptId: concepts.normal, period: PERIOD, status: { in: ["APROBADO", "EN_REVISION"] } } });
    const uncounted = await periodDayOffUncountedMinutes(PERIOD, { id: employeeId(key) });
    return rows.reduce((sum, row) => sum + row.totalMinutes, 0) - uncounted.baseMinutes;
  }

  async function day(key: EmployeeKey, period = PERIOD, dayOfMonth = DAY) {
    const grid = await m.employees.getTimeGrid(employeeId(key), { period, includeDetails: false } as never, rrhh);
    const accounting = (grid as unknown as { accounting: import("../time-entries/workedTimeAccounting").PeriodAccounting }).accounting;
    const dayAccounting = accounting.days[dayOfMonth];
    const concept = (hourConceptId: string) => dayAccounting?.concepts.find((item) => item.hourConceptId === hourConceptId)?.realMinutes ?? 0;
    return {
      base: dayAccounting?.baseMinutes ?? 0,
      normal: dayAccounting?.settlement.normalMinutes ?? 0,
      total: dayAccounting?.totalWorkedMinutes ?? 0,
      concept,
      rows: (grid as unknown as { rows: Array<{ concept: { id: string }; minutesByDay: Record<string, number>; manualMinutesByDay?: Record<string, number>; automaticMinutesByDay?: Record<string, number>; editRevisionByDay: Record<string, string> }> }).rows,
    };
  }

  beforeAll(async () => {
    const parsed = new URL(url!);
    if (!["localhost", "127.0.0.1"].includes(parsed.hostname) || !parsed.pathname.slice(1).startsWith("clock_it")) {
      throw new Error("MANUAL_PRECEDENCE_IT_DATABASE_URL debe ser localhost/clock_it*.");
    }
    process.env.DATABASE_URL = url;
    delete (globalThis as { prisma?: unknown }).prisma;
    const [{ prisma }, { employeesService }, { timeEntriesService }, { automaticHourConceptBreakdownsService }, { timeEntriesRepository }, { normalHoursReconciliationService }, { manualHoursConflictService }] = await Promise.all([
      import("../../shared/prisma/client"),
      import("./employees.service"),
      import("../time-entries/timeEntries.service"),
      import("./automaticHourConceptBreakdowns.service"),
      import("../time-entries/timeEntries.repository"),
      import("../time-entries/normalHoursReconciliation.service"),
      import("../time-entries/manualHoursConflict.service"),
    ]);
    m = {
      prisma, employees: employeesService, timeEntries: timeEntriesService, automatic: automaticHourConceptBreakdownsService,
      repository: timeEntriesRepository, reconciliation: normalHoursReconciliationService, conflicts: manualHoursConflictService,
    };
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
    const serenoTwo = await holder.hourConcept.create({ data: { code: "HC-SERENO-2F", name: "Sereno dos franjas", kind: "SERENO", loadMode: "BOTH", workTreatment: "WITHIN_BASE" } });
    await holder.hourConceptRule.create({ data: { hourConceptId: serenoTwo.id, startTime: "17:00", endTime: "20:00" } });
    await holder.hourConceptRule.create({ data: { hourConceptId: serenoTwo.id, startTime: "21:00", endTime: "23:00" } });
    concepts.serenoTwo = serenoTwo.id;
    concepts.serenoShort = serenoShort.id;
    concepts.serenoLong = serenoLong.id;
    concepts.colectivo = colectivo.id;

    const rrhhUser = await holder.user.create({ data: { name: "RRHH IT", email: "rrhh-precedence@example.com", passwordHash: "x", role: "NIVEL_1_RRHH" } });
    rrhh = { id: rrhhUser.id, role: "NIVEL_1_RRHH" } as unknown as Express.AuthUser;
    for (const [index, key] of EMPLOYEES.entries()) {
      const employee = await holder.employee.create({ data: { legajo: `MP-${index + 1}`, cuil: `20-7${index + 1}`, dni: `7${index + 1}000000`, firstName: "Prueba", lastName: `Precedencia ${key}` } });
      ids[key] = employee.id;
      legajos[key] = employee.legajo;
      await holder.employeeHourConcept.create({ data: { employeeId: employee.id, hourConceptId: concepts.normal } });
      const extra = key === "caseA" ? concepts.serenoShort
        : key === "additive" ? concepts.colectivo
        : SERENO_TWO_WINDOWS.includes(key) ? concepts.serenoTwo
        : key === "caseD" || key === "caseE" ? null
        : concepts.serenoLong;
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

  it("fila manual anterior a la regla (sin punto de corte ni seguimiento): la jornada nueva queda en revisión; decidir MANTENER registra la corrección y la jornada siguiente ya acumula", async () => {
    await shift("held", SHIFT_START, SHIFT_END);
    const [base] = await holder.timeEntry.findMany({ where: { employeeId: employeeId("held") } });
    await m.timeEntries.update(base!.id, { minutes: 600, hours: 10 }, rrhh, { userId: rrhh.id });
    // Simula la fila histórica: escrita antes de esta migración (sin corrección ni accumulationTrackedAt).
    await holder.manualHoursCorrection.deleteMany({ where: { timeEntryId: base!.id } });
    await holder.timeEntry.update({ where: { id: base!.id }, data: { accumulationTrackedAt: null } });

    const created = await shift("held", at(DATE, "20:30"), at(DATE, "23:00"), "ADMIN");

    const rows = await holder.timeEntry.findMany({ where: { employeeId: employeeId("held") } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ totalMinutes: 600, source: "ADMIN" });
    expect(await holder.workShift.findUniqueOrThrow({ where: { id: created.workShift.id } })).toMatchObject({ status: "OBSERVADO" });
    const [alert] = await holder.shiftAlert.findMany({ where: { workShiftId: created.workShift.id, type: "ACTIVIDAD_SOBRE_CARGA_MANUAL" } });
    expect(alert).toBeDefined();
    expect(await holder.timeSegment.count({ where: { workShiftId: created.workShift.id } })).toBeGreaterThan(0);
    expect((await day("held")).base).toBe(600);
    // 15M.4 no reinterpreta la fila histórica.
    expect((await reconcile("held")).summary.totalDatesNeedingRepair).toBe(0);

    await m.conflicts.resolve(alert!.id, { decision: "KEEP_MANUAL" } as never, rrhh, { userId: rrhh.id });
    const correction = await holder.manualHoursCorrection.findUniqueOrThrow({ where: { timeEntryId: base!.id }, include: { coveredShifts: true } });
    expect(correction.baselineMinutes).toBe(600);
    expect(correction.coveredShifts.map((item) => item.workShiftId)).toContain(created.workShift.id);

    await shift("held", at(DATE, "23:15"), at(DATE, "23:45"), "ADMIN");
    expect(await baseRows("held")).toEqual([600 + 30]);
    expect(await holder.shiftAlert.count({ where: { employeeId: employeeId("held"), type: "ACTIVIDAD_SOBRE_CARGA_MANUAL" } })).toBe(1);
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
  // ── Regla de acumulación con punto de corte (MANUAL_BREAKDOWN_PRECEDENCE.md) ──
  // Una jornada (fichador o manual) acumula; una corrección fija el total
  // hasta ese momento y las jornadas que todavía no contemplaba se suman.

  it("acumulación A: dos jornadas ADMIN del mismo día (04:00 + 05:00) → 09:00, sin retención ni alerta", async () => {
    await shift("adminTwice", at(DATE, "08:00"), at(DATE, "12:00"), "ADMIN");
    await shift("adminTwice", at(DATE, "14:00"), at(DATE, "19:00"), "ADMIN");

    expect(await baseRows("adminTwice")).toEqual([540]);
    expect(await alerts("adminTwice")).toBe(0);
    expect(await holder.workShift.count({ where: { employeeId: employeeId("adminTwice"), status: "OBSERVADO" } })).toBe(0);
    expect(await day("adminTwice")).toMatchObject({ base: 540, total: 540 });
    expect((await reconcile("adminTwice")).summary.totalDatesNeedingRepair).toBe(0);
  });

  it("acumulación A: fichador + jornada ADMIN (y al revés por la salida del fichador) → 09:00", async () => {
    await shift("mixed", at(DATE, "08:00"), at(DATE, "12:00"), "ADMIN");
    const open = await m.repository.createOpenWorkShift({ employeeId: employeeId("mixed"), source: "KIOSK", startAt: at(DATE, "14:00") });
    await m.timeEntries.closeWorkShiftManually(open.id, { endAt: at(DATE, "19:00"), reason: "Cierre de prueba" }, rrhh, { userId: rrhh.id });

    expect(await baseRows("mixed")).toEqual([540]);
    expect(await alerts("mixed")).toBe(0);
  });

  it("acumulación B: automático 04:00 → corrección 05:00 → jornada nueva 03:00 = 08:00, sin conflicto", async () => {
    await shift("accB", at(DATE, "08:00"), at(DATE, "12:00"));
    await correctBase("accB", 300);
    await shift("accB", at(DATE, "14:00"), at(DATE, "17:00"), "ADMIN");

    expect(await baseRows("accB")).toEqual([480]);
    expect(await alerts("accB")).toBe(0);
    expect(await day("accB")).toMatchObject({ base: 480, total: 480 });
  });

  it("acumulación C + F: correcciones sucesivas (05:00, +03:00, 09:00, +02:00 = 11:00); recalcular y reconciliar no duplica ni pierde la corrección", async () => {
    await shift("accC", at(DATE, "06:00"), at(DATE, "10:00"));
    const rowId = await correctBase("accC", 300);
    await shift("accC", at(DATE, "11:00"), at(DATE, "14:00"));
    expect(await baseRows("accC")).toEqual([480]);

    await correctBase("accC", 540);
    // Reintento idéntico: no duplica cobertura ni cambia el valor.
    await correctBase("accC", 540);
    await shift("accC", at(DATE, "15:00"), at(DATE, "17:00"), "ADMIN");
    expect(await baseRows("accC")).toEqual([660]);

    const correction = await holder.manualHoursCorrection.findUniqueOrThrow({ where: { timeEntryId: rowId }, include: { coveredShifts: true } });
    expect(correction.baselineMinutes).toBe(540);
    expect(correction.coveredShifts).toHaveLength(2); // las dos jornadas anteriores a la última corrección

    await recalculate("accC");
    await recalculate("accC");
    expect((await reconcile("accC")).summary.totalDatesNeedingRepair).toBe(0);
    await m.reconciliation.repair({ legajo: legajos.accC!, period: PERIOD });
    expect(await baseRows("accC")).toEqual([660]);
    expect(await day("accC")).toMatchObject({ base: 660, total: 660 });
    expect(await alerts("accC")).toBe(0);
  });

  it("acumulación D: Sereno automático 03:00 → corrección 09:16 → jornada nueva con 00:30 de Sereno → 09:46 (lo automático anterior no vuelve a contar)", async () => {
    await shift("accD", SHIFT_START, SHIFT_END);
    await saveManual("accD", concepts.serenoTwo, 556);
    await shift("accD", at(DATE, "21:00"), at(DATE, "21:30"), "ADMIN");

    const result = await day("accD");
    expect(result.concept(concepts.serenoTwo)).toBe(586);
    expect(result).toMatchObject({ base: 750, normal: 164, total: 750 });
    const row = result.rows.find((item) => item.concept.id === concepts.serenoTwo)!;
    expect(row.manualMinutesByDay?.[DAY]).toBe(556);
    expect((row as { accumulatedMinutesByDay?: Record<string, number> }).accumulatedMinutesByDay?.[DAY]).toBe(30);

    // Recalcular regenera los automáticos (ids nuevos) sin cambiar el efectivo.
    await recalculate("accD");
    await recalculate("accD");
    expect((await day("accD")).concept(concepts.serenoTwo)).toBe(586);
    expect((await breakdowns("accD", concepts.serenoTwo)).filter((item) => item.source === "MANUAL").map((item) => item.minutes)).toEqual([556]);
  });

  it("acumulación E: corrección a 00:00 sobrevive al recálculo; una jornada nueva de 02:00 deja 02:00 (Horas base)", async () => {
    await shift("accE", at(DATE, "08:00"), at(DATE, "11:00"));
    await correctBase("accE", 0);
    await recalculate("accE");
    expect((await reconcile("accE")).summary.totalDatesNeedingRepair).toBe(0);
    expect(await baseRows("accE")).toEqual([0]);

    await shift("accE", at(DATE, "13:00"), at(DATE, "15:00"), "ADMIN");
    expect(await baseRows("accE")).toEqual([120]);
    expect(await day("accE")).toMatchObject({ base: 120, total: 120 });
  });

  it("acumulación E (concepto): Sereno 03:00 → corrección 00:00 → recálculo 00:00 → jornada con 01:00 de Sereno → 01:00", async () => {
    await shift("accEConcept", SHIFT_START, SHIFT_END);
    await saveManual("accEConcept", concepts.serenoTwo, 0);
    await recalculate("accEConcept");
    expect((await day("accEConcept")).concept(concepts.serenoTwo)).toBe(0);

    await shift("accEConcept", at(DATE, "21:00"), at(DATE, "22:00"), "ADMIN");
    expect((await day("accEConcept")).concept(concepts.serenoTwo)).toBe(60);
  });

  it("jornada abierta al corregir: la corrección la contempla; su salida no vuelve a sumar ni genera alerta; una jornada posterior sí suma", async () => {
    await shift("openAtCorrection", at(DATE, "06:00"), at(DATE, "10:00"));
    const open = await m.repository.createOpenWorkShift({ employeeId: employeeId("openAtCorrection"), source: "KIOSK", startAt: at(DATE, "11:00") });
    const rowId = await correctBase("openAtCorrection", 600);
    const correction = await holder.manualHoursCorrection.findUniqueOrThrow({ where: { timeEntryId: rowId }, include: { coveredShifts: true } });
    expect(correction.coveredShifts.map((item) => item.workShiftId)).toContain(open.id);

    await m.timeEntries.closeWorkShiftManually(open.id, { endAt: at(DATE, "15:00"), reason: "Salida de prueba" }, rrhh, { userId: rrhh.id });
    expect(await baseRows("openAtCorrection")).toEqual([600]);
    expect(await holder.timeSegment.count({ where: { workShiftId: open.id } })).toBeGreaterThan(0); // evidencia
    expect(await alerts("openAtCorrection")).toBe(0);
    expect((await reconcile("openAtCorrection")).summary.totalDatesNeedingRepair).toBe(0);

    await shift("openAtCorrection", at(DATE, "16:00"), at(DATE, "17:00"), "ADMIN");
    expect(await baseRows("openAtCorrection")).toEqual([660]);
  });

  it("registro tardío: una jornada anterior en el reloj pero registrada después de la corrección es nueva y suma", async () => {
    await shift("late", at(DATE, "12:00"), at(DATE, "16:00"));
    await correctBase("late", 300);
    await shift("late", at(DATE, "07:00"), at(DATE, "09:00"), "ADMIN");

    expect(await baseRows("late")).toEqual([420]);
    expect(await alerts("late")).toBe(0);
  });

  it("revocar la corrección por concepto restaura lo automático de TODAS las jornadas sin duplicar (03:00 + 00:30)", async () => {
    await shift("revokeAcc", SHIFT_START, SHIFT_END);
    await saveManual("revokeAcc", concepts.serenoTwo, 556);
    await shift("revokeAcc", at(DATE, "21:00"), at(DATE, "21:30"), "ADMIN");
    expect((await day("revokeAcc")).concept(concepts.serenoTwo)).toBe(586);

    await revoke("revokeAcc", concepts.serenoTwo);
    expect((await day("revokeAcc")).concept(concepts.serenoTwo)).toBe(210);
    expect(await holder.manualHoursCorrection.count({ where: { breakdown: { employeeId: employeeId("revokeAcc") } } })).toBe(0);
  });

  it("corrección por concepto RECHAZADA no desplaza nada: rige lo automático; APROBADA sí", async () => {
    await shift("rejected", SHIFT_START, SHIFT_END);
    await saveManual("rejected", concepts.serenoLong, 60);
    expect((await day("rejected")).concept(concepts.serenoLong)).toBe(60);

    await holder.hourConceptBreakdown.updateMany({ where: { employeeId: employeeId("rejected"), source: "MANUAL" }, data: { status: "RECHAZADO" } });
    expect((await day("rejected")).concept(concepts.serenoLong)).toBe(180);
  });

  it("jornada que cruza medianoche después de una corrección: suma en cada fecha sólo su tramo", async () => {
    await shift("midnight", at(DATE, "08:00"), at(DATE, "12:00"));
    await correctBase("midnight", 300);
    await shift("midnight", at(DATE, "22:00"), at("2026-12-06", "02:00"), "ADMIN");

    expect(await baseRows("midnight")).toEqual([420]);
    expect(await baseRows("midnight", "2026-12-06")).toEqual([120]);
    expect((await reconcile("midnight")).summary.totalDatesNeedingRepair).toBe(0);
  });

  it("jornada que cruza de mes después de una corrección: el 31/12 acumula su tramo y el 01/01 nace con el suyo", async () => {
    await shift("month", at("2026-12-31", "08:00"), at("2026-12-31", "12:00"));
    await correctBase("month", 300, "2026-12-31");
    await shift("month", at("2026-12-31", "22:00"), at("2027-01-01", "03:00"), "ADMIN");

    expect(await baseRows("month", "2026-12-31")).toEqual([420]);
    expect(await baseRows("month", "2027-01-01")).toEqual([180]);
    expect((await day("month", "2027-01", "1")).base).toBe(180);
  });

  it("concurrencia: correcciones y jornadas nuevas en paralelo sobre la misma fecha dejan una sola fila igual a «corrección + jornadas no contempladas»", async () => {
    await shift("raceBase", at(DATE, "06:00"), at(DATE, "10:00"));
    const [row] = await holder.timeEntry.findMany({ where: { employeeId: employeeId("raceBase") } });

    const outcomes = await Promise.allSettled([
      m.timeEntries.update(row!.id, { minutes: 300, hours: 5 }, rrhh, { userId: rrhh.id }),
      m.timeEntries.createWorkShift({ employeeId: employeeId("raceBase"), startAt: at(DATE, "11:00"), endAt: at(DATE, "13:00"), source: "ADMIN", confirm: true } as never, rrhh, { userId: rrhh.id }),
      m.timeEntries.update(row!.id, { minutes: 360, hours: 6 }, rrhh, { userId: rrhh.id }),
      m.timeEntries.createWorkShift({ employeeId: employeeId("raceBase"), startAt: at(DATE, "14:00"), endAt: at(DATE, "15:00"), source: "ADMIN", confirm: true } as never, rrhh, { userId: rrhh.id }),
    ]);
    for (const outcome of outcomes) {
      if (outcome.status === "rejected") expect(outcome.reason).toMatchObject({ statusCode: 409 });
    }
    await holder.timeEntry.updateMany({ where: { employeeId: employeeId("raceBase"), status: "BORRADOR" }, data: { status: "APROBADO" } });

    const rows = await holder.timeEntry.findMany({ where: { employeeId: employeeId("raceBase") }, include: { manualCorrection: { include: { coveredShifts: true } } } });
    expect(rows).toHaveLength(1);
    const covered = new Set(rows[0]!.manualCorrection!.coveredShifts.map((item) => item.workShiftId));
    const segments = await holder.timeSegment.findMany({ where: { workShift: { employeeId: employeeId("raceBase") } } });
    const expected = rows[0]!.manualCorrection!.baselineMinutes! + segments.filter((item) => !covered.has(item.workShiftId)).reduce((sum, item) => sum + item.minutes, 0);
    expect(rows[0]!.totalMinutes).toBe(expected);
    expect(await alerts("raceBase")).toBe(0);
  });

  // ── Revisión Codex: francos y conciliación con el punto de corte ──
  // EMPLOYEE_DAY_OFF.md §7.2 + MANUAL_BREAKDOWN_PRECEDENCE.md: lo que computa
  // no depende de quién cargó la última jornada de la fila.

  it("hallazgo 1 — franco: corrección 05:00 → fichada en franco 02:00 → jornada ADMIN 01:00 = 06:00 computables (la fila pasa a ADMIN y la fichada sigue excluida)", async () => {
    await franco("francoAdmin");
    await shift("francoAdmin", at(DATE, "08:00"), at(DATE, "12:00"));
    expect((await day("francoAdmin")).base).toBe(0);
    await correctBase("francoAdmin", 300);
    expect((await day("francoAdmin")).base).toBe(300);
    await shift("francoAdmin", at(DATE, "13:00"), at(DATE, "15:00"));
    expect((await day("francoAdmin")).base).toBe(300);
    await shift("francoAdmin", at(DATE, "16:00"), at(DATE, "17:00"), "ADMIN");

    const [row] = await holder.timeEntry.findMany({ where: { employeeId: employeeId("francoAdmin"), hourConceptId: concepts.normal } });
    expect(row).toMatchObject({ totalMinutes: 480, source: "ADMIN" }); // evidencia completa en la fila
    expect(await day("francoAdmin")).toMatchObject({ base: 360, total: 360 });
    expect(await sqlCountedBase("francoAdmin")).toBe(360);
    expect((await reconcile("francoAdmin")).summary.totalDatesNeedingRepair).toBe(0);

    await recalculate("francoAdmin");
    await recalculate("francoAdmin");
    await m.reconciliation.repair({ legajo: legajos.francoAdmin!, period: PERIOD });
    expect(await baseRows("francoAdmin")).toEqual([480]);
    expect(await day("francoAdmin")).toMatchObject({ base: 360, total: 360 });
  });

  it("hallazgo 1 — franco, orden ADMIN → fichada → ADMIN: computa sólo lo ADMIN en cada paso (02:00, 02:00, 03:00)", async () => {
    await franco("francoOrderAdmin");
    await shift("francoOrderAdmin", at(DATE, "08:00"), at(DATE, "10:00"), "ADMIN");
    expect((await day("francoOrderAdmin")).base).toBe(120);
    await shift("francoOrderAdmin", at(DATE, "11:00"), at(DATE, "13:00"));
    expect((await day("francoOrderAdmin")).base).toBe(120);
    await shift("francoOrderAdmin", at(DATE, "14:00"), at(DATE, "15:00"), "ADMIN");
    expect(await baseRows("francoOrderAdmin")).toEqual([300]);
    expect((await day("francoOrderAdmin")).base).toBe(180);
    expect(await sqlCountedBase("francoOrderAdmin")).toBe(180);
  });

  it("hallazgo 1 — franco, orden fichada → ADMIN: la fila queda ADMIN y la fichada sigue sin computar (02:00 de 04:00)", async () => {
    await franco("francoOrderKiosk");
    await shift("francoOrderKiosk", at(DATE, "08:00"), at(DATE, "10:00"));
    expect((await day("francoOrderKiosk")).base).toBe(0);
    await shift("francoOrderKiosk", at(DATE, "11:00"), at(DATE, "13:00"), "ADMIN");
    const [row] = await holder.timeEntry.findMany({ where: { employeeId: employeeId("francoOrderKiosk"), hourConceptId: concepts.normal } });
    expect(row).toMatchObject({ totalMinutes: 240, source: "ADMIN" });
    expect((await day("francoOrderKiosk")).base).toBe(120);
    expect(await sqlCountedBase("francoOrderKiosk")).toBe(120);
  });

  it("hallazgo 2 — franco: cargar y corregir un concepto adicional no registra corrección ni reconoce las Horas base excluidas", async () => {
    await franco("francoConcept");
    await shift("francoConcept", at(DATE, "08:00"), at(DATE, "12:00"));
    const created = await m.timeEntries.create({ employeeId: employeeId("francoConcept"), hourConceptId: concepts.serenoLong, date: new Date(`${DATE}T00:00:00.000Z`), hours: 1, minutes: 60 } as never, rrhh, { userId: rrhh.id });
    expect(await holder.manualHoursCorrection.count({ where: { timeEntryId: (created as { id: string }).id } })).toBe(0);
    expect((await day("francoConcept")).base).toBe(0);

    await m.timeEntries.update((created as { id: string }).id, { minutes: 90, hours: 1.5 }, rrhh, { userId: rrhh.id });
    expect(await holder.manualHoursCorrection.count({ where: { timeEntryId: (created as { id: string }).id } })).toBe(0);
    expect((await day("francoConcept")).base).toBe(0);
    expect(await sqlCountedBase("francoConcept")).toBe(0);
  });

  it("hallazgo 2 — franco: una corrección de Horas base sí reconoce explícitamente las horas de la fichada en franco", async () => {
    await franco("francoRecognized");
    await shift("francoRecognized", at(DATE, "08:00"), at(DATE, "12:00"));
    expect((await day("francoRecognized")).base).toBe(0);
    await correctBase("francoRecognized", 240);
    expect(await day("francoRecognized")).toMatchObject({ base: 240, total: 240 });
    expect(await sqlCountedBase("francoRecognized")).toBe(240);
  });

  it("hallazgo 3 — carga manual con la jornada abierta: la fila queda sin workShiftId; conciliar da OK y reparar no escribe ni crea otra fila", async () => {
    const open = await m.repository.createOpenWorkShift({ employeeId: employeeId("unlinked"), source: "KIOSK", startAt: at(DATE, "08:00") });
    await m.timeEntries.create({ employeeId: employeeId("unlinked"), hourConceptId: concepts.normal, date: new Date(`${DATE}T00:00:00.000Z`), hours: 5, minutes: 300 } as never, rrhh, { userId: rrhh.id });
    await m.timeEntries.closeWorkShiftManually(open.id, { endAt: at(DATE, "12:00"), reason: "Salida de prueba" }, rrhh, { userId: rrhh.id });

    const [row] = await holder.timeEntry.findMany({ where: { employeeId: employeeId("unlinked"), hourConceptId: concepts.normal }, include: { manualCorrection: { include: { coveredShifts: true } } } });
    expect(row).toMatchObject({ totalMinutes: 300, workShiftId: null });
    expect(row!.manualCorrection!.coveredShifts.map((item) => item.workShiftId)).toContain(open.id);
    expect((await reconcile("unlinked")).summary.totalDatesNeedingRepair).toBe(0);

    await m.reconciliation.repair({ legajo: legajos.unlinked!, period: PERIOD });
    const after = await holder.timeEntry.findMany({ where: { employeeId: employeeId("unlinked"), hourConceptId: concepts.normal } });
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ id: row!.id, totalMinutes: 300, updatedAt: row!.updatedAt });

    // Una jornada posterior se suma y la conciliación sigue en OK.
    await shift("unlinked", at(DATE, "14:00"), at(DATE, "15:00"), "ADMIN");
    expect(await baseRows("unlinked")).toEqual([360]);
    expect((await reconcile("unlinked")).summary.totalDatesNeedingRepair).toBe(0);
  });

  it("hallazgo 4 — franco: Sereno corregido 09:16 + fichada posterior con 00:30 de Sereno → celda 09:16 sin acumulado; abrir y guardar sin cambios deja 09:16", async () => {
    await franco("francoEditor");
    await shift("francoEditor", SHIFT_START, SHIFT_END, "ADMIN");
    await saveManual("francoEditor", concepts.serenoTwo, 556);
    await shift("francoEditor", at(DATE, "21:00"), at(DATE, "21:30"));

    const before = await day("francoEditor");
    const row = before.rows.find((item) => item.concept.id === concepts.serenoTwo)! as { minutesByDay: Record<string, number>; manualMinutesByDay?: Record<string, number>; accumulatedMinutesByDay?: Record<string, number>; automaticMinutesByDay?: Record<string, number> };
    expect(row.minutesByDay[DAY]).toBe(556);
    expect(row.manualMinutesByDay?.[DAY]).toBe(556);
    expect(row.accumulatedMinutesByDay?.[DAY]).toBeUndefined();
    expect(row.automaticMinutesByDay?.[DAY]).toBe(210); // evidencia bruta intacta
    expect(before.concept(concepts.serenoTwo)).toBe(556);
    expect(before.base).toBe(720);

    // El editor abre con lo que computa (minutesByDay) y se guarda igual.
    await saveManual("francoEditor", concepts.serenoTwo, row.minutesByDay[DAY]!);
    await recalculate("francoEditor");
    const after = await day("francoEditor");
    expect(after.concept(concepts.serenoTwo)).toBe(556);
    expect((after.rows.find((item) => item.concept.id === concepts.serenoTwo) as { accumulatedMinutesByDay?: Record<string, number> }).accumulatedMinutesByDay?.[DAY]).toBeUndefined();
    expect((await breakdowns("francoEditor", concepts.serenoTwo)).filter((item) => item.source === "MANUAL").map((item) => item.minutes)).toEqual([556]);
  });

  // ── Revisión Codex adversarial ──

  it("revisión vieja: corregir Horas base después de la alerta y luego USAR FICHADA → 409 sin pisar la corrección; MANTENER la conserva", async () => {
    await shift("superseded", SHIFT_START, SHIFT_END);
    const [base] = await holder.timeEntry.findMany({ where: { employeeId: employeeId("superseded") } });
    await m.timeEntries.update(base!.id, { minutes: 600, hours: 10 }, rrhh, { userId: rrhh.id });
    await holder.manualHoursCorrection.deleteMany({ where: { timeEntryId: base!.id } });
    await holder.timeEntry.update({ where: { id: base!.id }, data: { accumulationTrackedAt: null } });
    const created = await shift("superseded", at(DATE, "20:30"), at(DATE, "23:00"), "ADMIN");
    const [alert] = await holder.shiftAlert.findMany({ where: { workShiftId: created.workShift.id, type: "ACTIVIDAD_SOBRE_CARGA_MANUAL" } });

    await correctBase("superseded", 720);
    await shift("superseded", at(DATE, "23:15"), at(DATE, "23:45"), "KIOSK");
    expect(await holder.timeEntry.findUniqueOrThrow({ where: { id: base!.id } })).toMatchObject({ source: "KIOSK", totalMinutes: 750 });
    await expect(m.conflicts.resolve(alert!.id, { decision: "USE_CLOCK" } as never, rrhh, { userId: rrhh.id })).rejects.toMatchObject({ statusCode: 409, code: "MANUAL_HOURS_CONFLICT_SUPERSEDED" });
    expect(await baseRows("superseded")).toEqual([750]);
    expect((await holder.manualHoursCorrection.findUniqueOrThrow({ where: { timeEntryId: base!.id } })).baselineMinutes).toBe(720);

    const closure = await holder.monthlyTimeClosure.create({ data: { employeeId: employeeId("superseded"), period: PERIOD, status: "CERRADO" } });
    const before = await holder.manualHoursCorrection.findUniqueOrThrow({ where: { timeEntryId: base!.id } });
    await expect(m.conflicts.resolve(alert!.id, { decision: "KEEP_MANUAL" } as never, rrhh)).rejects.toMatchObject({ code: "PERIOD_CLOSED" });
    expect(await holder.manualHoursCorrection.findUniqueOrThrow({ where: { timeEntryId: base!.id } })).toEqual(before);
    expect(await holder.shiftAlert.findUniqueOrThrow({ where: { id: alert!.id } })).toMatchObject({ status: "PENDIENTE" });
    await holder.monthlyTimeClosure.update({ where: { id: closure.id }, data: { status: "ABIERTO" } });
    await m.conflicts.resolve(alert!.id, { decision: "KEEP_MANUAL" } as never, rrhh, { userId: rrhh.id });
    expect(await baseRows("superseded")).toEqual([750]);
    expect((await reconcile("superseded")).summary.totalDatesNeedingRepair).toBe(0);
  });

  it("grilla desactualizada: si entró una jornada desde que se abrió el editor, guardar el total visto → 409 sin escribir; con el total vigente se guarda", async () => {
    await shift("stale", SHIFT_START, SHIFT_END);
    const seen = (await day("stale")).concept(concepts.serenoTwo);
    expect(seen).toBe(180);
    await shift("stale", at(DATE, "21:00"), at(DATE, "21:30"), "ADMIN");

    const save = (expectedMinutes: number) => m.employees.upsertManualHourConceptBreakdown(employeeId("stale"), { date: DATE, hourConceptId: concepts.serenoTwo, minutes: seen, expectedMinutes }, rrhh, { userId: rrhh.id });
    await expect(save(seen)).rejects.toMatchObject({ statusCode: 409, code: "MANUAL_BREAKDOWN_STALE" });
    expect((await breakdowns("stale", concepts.serenoTwo)).filter((item) => item.source === "MANUAL")).toHaveLength(0);
    expect((await day("stale")).concept(concepts.serenoTwo)).toBe(210);

    await save(210);
    expect((await day("stale")).concept(concepts.serenoTwo)).toBe(180);
  });

  it("Motor B pendiente impide cubrir una salida ya registrada, incluso si el job quedó en FAILED", async () => {
    const employee = employeeId("pendingMotorB");
    const { workShift } = await shift("pendingMotorB", SHIFT_START, SHIFT_END);
    // Reproduce el estado confirmado por la salida: horas y tramos ya
    // existen, y todavía falta el paso durable del Motor B.
    await holder.hourConceptBreakdown.deleteMany({ where: { employeeId: employee, source: "AUTOMATIC" } });
    const punch = await holder.attendancePunch.create({ data: { employeeId: employee, timestamp: SHIFT_END, type: "SALIDA", source: "KIOSK" } });
    const job = await holder.clockPunchPostProcessJob.create({ data: {
      employeeId: employee, workShiftId: workShift.id, attendancePunchId: punch.id, kind: "EXIT",
      status: "FAILED", periods: [PERIOD], payload: {},
    } });
    await expect(saveManual("pendingMotorB", concepts.serenoLong, 0)).rejects.toMatchObject({ code: "MANUAL_BREAKDOWN_AUTOMATIC_PENDING" });
    expect(await breakdowns("pendingMotorB", concepts.serenoLong)).toEqual([]);

    await m.automatic.recalculateForEmployeePeriod({ employeeId: employee, period: PERIOD, withinTransaction: async (tx) => {
      await tx.clockPunchPostProcessJob.update({ where: { id: job.id }, data: { stepsCompleted: [`breakdowns:${PERIOD}`] } });
    } });
    expect((await day("pendingMotorB")).concept(concepts.serenoLong)).toBe(180);
    await saveManual("pendingMotorB", concepts.serenoLong, 120);
    expect((await day("pendingMotorB")).concept(concepts.serenoLong)).toBe(120);
  });

  it("revocar WITHIN_BASE conserva la corrección si lo automático excede la base", async () => {
    await shift("revokeWithin", SHIFT_START, SHIFT_END);
    await correctBase("revokeWithin", 120);
    const correction = await saveManual("revokeWithin", concepts.serenoLong, 60);
    await expect(revoke("revokeWithin", concepts.serenoLong)).rejects.toMatchObject({ code: "WITHIN_BASE_EXCEEDS_BASE_HOURS" });
    expect(await holder.manualHoursCorrection.findUnique({ where: { breakdownId: correction.id } })).toBeTruthy();
    expect((await day("revokeWithin")).concept(concepts.serenoLong)).toBe(60);
    await correctBase("revokeWithin", 180);
    await expect(revoke("revokeWithin", concepts.serenoLong)).resolves.toEqual({ revoked: true });
    expect((await day("revokeWithin")).concept(concepts.serenoLong)).toBe(180);
  });

  it("la revisión de grilla resiste un recálculo idéntico y detecta otra jornada aunque Sereno siga en 03:00", async () => {
    const key = "sameMinutes";
    const hourConceptId = concepts.serenoLong;
    const cell = async () => (await day(key)).rows.find((row) => row.concept.id === hourConceptId)!;
    await shift(key, SHIFT_START, SHIFT_END);
    const before = await cell();
    await recalculate(key);
    expect((await cell()).editRevisionByDay[DAY]).toBe(before.editRevisionByDay[DAY]);
    await shift(key, at(DATE, "21:00"), at(DATE, "21:30"), "ADMIN");
    const after = await cell();
    expect(after.minutesByDay[DAY]).toBe(before.minutesByDay[DAY]);
    const save = (expectedRevision: string) => m.employees.upsertManualHourConceptBreakdown(employeeId(key), {
      date: DATE, hourConceptId, minutes: 60, expectedMinutes: 180, expectedRevision,
    }, rrhh);
    await expect(save(before.editRevisionByDay[DAY]!)).rejects.toMatchObject({ code: "MANUAL_BREAKDOWN_STALE" });
    await expect(save(after.editRevisionByDay[DAY]!)).resolves.toMatchObject({ minutes: 60 });
  });

  it("carrera WITHIN_BASE: dos conceptos dentro de la jornada guardados a la vez no superan juntos las Horas base", async () => {
    await holder.employeeHourConcept.create({ data: { employeeId: employeeId("withinRace"), hourConceptId: concepts.serenoShort } });
    await shift("withinRace", at(DATE, "08:00"), at(DATE, "16:00"));
    const save = (hourConceptId: string) => m.employees.upsertManualHourConceptBreakdown(employeeId("withinRace"), { date: DATE, hourConceptId, minutes: 300 }, rrhh, { userId: rrhh.id });

    const outcomes = await Promise.allSettled([save(concepts.serenoLong), save(concepts.serenoShort)]);

    expect(outcomes.filter((item) => item.status === "fulfilled")).toHaveLength(1);
    const [rejected] = outcomes.filter((item): item is PromiseRejectedResult => item.status === "rejected");
    expect(rejected!.reason).toMatchObject({ statusCode: 409 });
    expect(await holder.hourConceptBreakdown.count({ where: { employeeId: employeeId("withinRace"), source: "MANUAL" } })).toBe(1);
  });
});
