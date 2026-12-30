/**
 * Integración PostgreSQL de la convocatoria a feriados por defecto
 * (docs/decisions/HOLIDAY_DEFAULT_CONVOCATION.md): obligación, candidatos,
 * exclusiones, convocatorias expresas, novedades, incidentes, permisos,
 * período cerrado, concurrencia, volumen y corte histórico.
 *
 * Opt-in: sólo corre con `HOLIDAY_DEFAULT_IT_DATABASE_URL` → `localhost`, base
 * `clock_it*` PROPIA con el schema de este commit. VACÍA la base al empezar.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

const url = process.env.HOLIDAY_DEFAULT_IT_DATABASE_URL;
const day = (key: string) => new Date(`${key}T00:00:00.000Z`);
const at = (key: string, time: string) => new Date(`${key}T${time}:00-03:00`);

// Miércoles. El corte deja el 10/03 con convocatoria expresa y el 24/03 por defecto.
const LEGACY = "2027-03-10";
const CUTOVER = "2027-03-20";
const HOLIDAY = "2027-03-24";
const NEXT_DAY = "2027-03-25";

type Modules = {
  prisma: typeof import("../../shared/prisma/client").prisma;
  holidays: typeof import("./holidayWorkAssignment.service").holidayWorkAssignmentService;
  schemas: typeof import("./holidayWorkAssignment.schemas");
  transition: typeof import("../novelties/holidayDefaultCoverageTransition");
  obligation: typeof import("./workObligation.service");
  facts: typeof import("./unscheduledWork");
  missing: typeof import("../time-entries/missingEntry.service");
  inactivity: typeof import("../time-entries/attendanceInactivity.service");
  dayOffs: typeof import("../employee-day-offs/employeeDayOff.service").employeeDayOffService;
  novelties: typeof import("../novelties/novelties.service").noveltiesService;
  noveltySchemas: typeof import("../novelties/novelties.schemas");
  types: typeof import("../novelty-types/noveltyTypes.service").noveltyTypesService;
  typeSchemas: typeof import("../novelty-types/noveltyTypes.schemas");
  rules: typeof import("../workforce-management/workforce.service").workforceService;
  ruleSchemas: typeof import("../workforce-management/workforce.schemas");
  engine: typeof import("../time-entries/timeEntries.repository");
};

type Key = "fixed" | "fixedLeave" | "weekend" | "noShift" | "dayOff" | "rotationShift" | "rotationRest" | "rotationContinuation" | "rotationWorkday";

describe.skipIf(!url)("Convocatoria a feriados por defecto contra PostgreSQL local", () => {
  let m: Modules;
  let holder: PrismaClient;
  let rrhh = "";
  let supervisor = "";
  let morning = "";
  let afternoon = "";
  let vacaciones = "";
  let holidayRule = "";
  let normalConcept = "";
  let legajo = 100;
  let queries = 0;
  const id = {} as Record<Key, string>;

  const user = () => ({ id: rrhh, email: "rrhh@example.com", name: "rrhh", role: "NIVEL_1_RRHH" }) as Express.AuthUser;
  const n2 = () => ({ id: supervisor, email: "n2@example.com", name: "n2", role: "NIVEL_2_SUPERVISION" }) as Express.AuthUser;
  const save = (assignments: Array<Record<string, unknown>>, date = HOLIDAY, actor = user()) =>
    m.holidays.save(m.schemas.saveHolidayWorkAssignmentsSchema.parse({ date, assignments }), actor, { userId: actor.id });
  const exclude = (...employees: string[]) => employees.map((employeeId) => ({ employeeId, status: "EXCLUIDA" }));
  const nameOf = (employeeId: string) => (Object.entries(id).find(([, value]) => value === employeeId)?.[0] ?? employeeId) as Key;
  const obliged = async (date: string) => {
    const result = await m.obligation.resolveWorkObligationCandidates(date);
    return { scheduled: result.candidates.map((item) => nameOf(item.employeeId)).sort(), dayOnly: (result.convokedWithoutSchedule ?? []).map(nameOf).sort() };
  };
  const incidents = (employeeId: string, date = HOLIDAY) => holder.attendanceInactivityIncident.findMany({ where: { employeeId, operationalDate: day(date) }, orderBy: { scheduledStartAt: "asc" } });
  const coverage = (employeeId: string, date = HOLIDAY) => holder.noveltyDayCoverage.findFirstOrThrow({ where: { employeeId, date: day(date) } });

  const createEmployee = async () => {
    legajo += 1;
    const created = await holder.employee.create({ data: { legajo: String(legajo), dni: `42000${legajo}`, firstName: "Ana", lastName: `Defecto ${String(legajo).padStart(5, "0")}` } });
    await holder.laborMovement.create({ data: { employeeId: created.id, type: "ALTA", effectiveFrom: day("2027-01-01"), reason: "Ingreso" } });
    return created.id;
  };
  const assign = (employeeId: string, weekdays: number[] = []) => holder.shiftAssignment.create({ data: { employeeId, shiftTemplateId: morning, effectiveFrom: day("2027-01-01"), weekdays } });

  beforeAll(async () => {
    const parsed = new URL(url!);
    if (!["localhost", "127.0.0.1"].includes(parsed.hostname) || !parsed.pathname.slice(1).startsWith("clock_it")) throw new Error("HOLIDAY_DEFAULT_IT_DATABASE_URL debe ser localhost/clock_it*.");
    process.env.DATABASE_URL = url;
    delete (globalThis as { prisma?: unknown }).prisma;
    const [{ prisma }, { holidayWorkAssignmentService }, schemas, obligation, facts, missing, inactivity, { employeeDayOffService }, { noveltiesService }, noveltySchemas, { noveltyTypesService }, typeSchemas] = await Promise.all([
      import("../../shared/prisma/client"),
      import("./holidayWorkAssignment.service"),
      import("./holidayWorkAssignment.schemas"),
      import("./workObligation.service"),
      import("./unscheduledWork"),
      import("../time-entries/missingEntry.service"),
      import("../time-entries/attendanceInactivity.service"),
      import("../employee-day-offs/employeeDayOff.service"),
      import("../novelties/novelties.service"),
      import("../novelties/novelties.schemas"),
      import("../novelty-types/noveltyTypes.service"),
      import("../novelty-types/noveltyTypes.schemas"),
    ]);
    m = { prisma, holidays: holidayWorkAssignmentService, schemas, obligation, facts, missing, inactivity, dayOffs: employeeDayOffService, novelties: noveltiesService, transition: await import("../novelties/holidayDefaultCoverageTransition"), noveltySchemas, types: noveltyTypesService, typeSchemas, rules: (await import("../workforce-management/workforce.service")).workforceService, ruleSchemas: await import("../workforce-management/workforce.schemas"), engine: await import("../time-entries/timeEntries.repository") };
    const [connected] = await prisma.$queryRawUnsafe<Array<{ db: string }>>("SELECT current_database() AS db");
    if (!connected?.db.startsWith("clock_it")) throw new Error(`La app quedó conectada a ${connected?.db}, no a clock_it*: se aborta sin escribir.`);
    holder = new PrismaClient({ datasourceUrl: url });
    (globalThis as unknown as { prisma: { $on: (event: "query", callback: () => void) => void } }).prisma.$on("query", () => { queries += 1; });

    const tables = await prisma.$queryRawUnsafe<Array<{ name: string }>>(`SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`);
    await prisma.$executeRawUnsafe(`TRUNCATE TABLE ${tables.map((table) => `"${table.name}"`).join(", ")}`);

    await holder.holidayConvocationPolicy.create({ data: { effectiveFrom: day(CUTOVER), convokedByDefault: true } });
    rrhh = (await holder.user.create({ data: { name: "rrhh", email: "rrhh@example.com", passwordHash: "x", role: "NIVEL_1_RRHH" } })).id;
    supervisor = (await holder.user.create({ data: { name: "n2", email: "n2@example.com", passwordHash: "x", role: "NIVEL_2_SUPERVISION" } })).id;
    normalConcept = (await holder.hourConcept.create({ data: { code: "HC-NORMAL", name: "Hora normal", kind: "NORMAL", systemRole: "NORMAL_BASE" } })).id;
    morning = (await holder.shiftTemplate.create({ data: { code: "MANANA", name: "Mañana", startTime: "08:00", endTime: "16:00", expectedMinutes: 480 } })).id;
    afternoon = (await holder.shiftTemplate.create({ data: { code: "TARDE", name: "Tarde", startTime: "14:00", endTime: "22:00", expectedMinutes: 480 } })).id;
    const night = (await holder.shiftTemplate.create({ data: { code: "NOCHE", name: "Noche", startTime: "22:00", endTime: "06:00", crossesMidnight: true, expectedMinutes: 480 } })).id;
    const rule = await holder.doubleHourRule.create({ data: { name: "Feriados", recurrenceType: "FECHA", fromDate: day("2027-01-01"), multiplier: 2, kind: "FERIADO", reason: "it" } });
    holidayRule = rule.id;
    await holder.specialHourRuleDate.createMany({ data: [LEGACY, HOLIDAY].map((date) => ({ ruleId: rule.id, date: day(date) })) });
    vacaciones = (await m.types.create(m.typeSchemas.createNoveltyTypeSchema.parse({ name: "Vacaciones", kind: "VACACIONES", coverageMode: "FIXED_MINUTES", coverageFixedMinutes: 480, coverageDayRule: "WORK_OBLIGATION", coverageAppliesSpecialHours: true, coverageCountsTowardTotal: true, realWorkCompatibility: "INCOMPATIBLE" }))).id;

    for (const key of ["fixed", "fixedLeave", "weekend", "noShift", "dayOff", "rotationShift", "rotationRest", "rotationContinuation", "rotationWorkday"] as Key[]) id[key] = await createEmployee();
    await assign(id.fixed);
    await assign(id.fixedLeave);
    await assign(id.dayOff);
    await assign(id.weekend, [0, 6]);

    // Semana única: T = mañana; R = miércoles de descanso; N = martes de noche y miércoles de continuación.
    const group = await holder.shiftGroup.create({ data: { code: "G", name: "Grupo" } });
    const rotation = await holder.shiftRotation.create({ data: { code: "ROT", name: "Rotación", shiftGroupId: group.id } });
    const version = await holder.shiftRotationVersion.create({ data: { rotationId: rotation.id, cycleLengthWeeks: 1, anchorWeekStart: day("2027-01-04"), effectiveFrom: day("2027-01-04") } });
    const crews = { T: ["rotationShift"], R: ["rotationRest", "rotationWorkday"], N: ["rotationContinuation"] } as const;
    for (const [code, members] of Object.entries(crews)) {
      const crew = await holder.shiftRotationCrew.create({ data: { rotationId: rotation.id, code, name: code } });
      for (let weekday = 0; weekday < 7; weekday += 1) {
        const kind = code === "R" && weekday === 3 ? "REST" : code === "N" && weekday === 3 ? "CONTINUATION" : code === "N" && weekday !== 2 ? "REST" : "SHIFT";
        const created = await holder.shiftRotationDay.create({ data: { versionId: version.id, crewId: crew.id, cycleWeekIndex: 0, weekday, kind } });
        if (kind === "SHIFT") await holder.shiftRotationBlock.create({ data: { dayId: created.id, blockIndex: 0, shiftTemplateId: code === "N" ? night : morning } });
      }
      for (const member of members) await holder.shiftRotationCrewMember.create({ data: { crewId: crew.id, employeeId: id[member], effectiveFrom: day("2027-01-04") } });
    }
    // El Nivel 2 sólo tiene a su cargo a una persona.
    await holder.employeeAssignment.create({ data: { employeeId: id.fixed, userId: supervisor, type: "TIME_RESPONSIBLE", status: "ACTIVO", effectiveFrom: day("2026-01-01") } });
    await m.novelties.create(m.noveltySchemas.createNoveltySchema.parse({ employeeIds: [id.fixedLeave], noveltyTypeId: vacaciones, fromDate: LEGACY, toDate: NEXT_DAY }), user());
  }, 120_000);

  beforeEach(async () => {
    await holder.systemNotification.deleteMany({});
    await holder.attendanceInactivityIncident.deleteMany({});
    const rows = await holder.holidayWorkAssignment.findMany({ where: { status: { not: "CANCELADA" } } });
    for (const date of new Set(rows.map((row) => row.date.toISOString().slice(0, 10)))) await save(rows.filter((row) => row.date.toISOString().startsWith(date)).map((row) => ({ employeeId: row.employeeId, status: "CANCELADA" })), date);
    await holder.employeeDayOffBlock.deleteMany({});
    await holder.employeeDayOff.deleteMany({});
    await holder.employeeDayOff.create({ data: { employeeId: id.dayOff, date: day(HOLIDAY), kind: "DAY_OFF", status: "ACTIVO" } });
    await holder.employeeDayOff.create({ data: { employeeId: id.rotationWorkday, date: day(HOLIDAY), kind: "WORKDAY", status: "ACTIVO", blocks: { create: { blockIndex: 0, shiftTemplateId: afternoon } } } });
  });

  afterAll(async () => {
    await holder?.$disconnect();
    await m?.prisma.$disconnect();
    delete (globalThis as { prisma?: unknown }).prisma;
  });

  it("obligación: la de un día común (turno, rotación y franco quitado); descanso, franco, continuación y sin turno no obligan", async () => {
    expect(await obliged(HOLIDAY)).toEqual({ scheduled: ["fixed", "fixedLeave", "rotationShift", "rotationWorkday"], dayOnly: [] });
  });

  it("feriado anterior al corte: nadie obligado sin convocatoria; sólo el convocado; no admite exclusiones", async () => {
    expect(await obliged(LEGACY)).toEqual({ scheduled: [], dayOnly: [] });
    expect((await coverage(id.fixedLeave, LEGACY)).outcome).toBe("HOLIDAY_NOT_CONVOKED");
    await expect(save(exclude(id.fixed), LEGACY)).rejects.toMatchObject({ code: "HOLIDAY_WORK_EXCLUSION_NOT_AVAILABLE" });
    await save([{ employeeId: id.fixed, status: "ACTIVA" }, { employeeId: id.rotationContinuation, status: "ACTIVA" }], LEGACY);
    expect(await obliged(LEGACY)).toEqual({ scheduled: ["fixed"], dayOnly: ["rotationContinuation"] });
    expect(await m.holidays.listByDate(day(LEGACY), user())).toMatchObject({ convokedByDefault: false });
    await m.missing.checkMissingEntriesForElapsedDate(LEGACY, at("2027-03-11", "03:00"));
    await save([{ employeeId: id.fixed, status: "CANCELADA" }], LEGACY);
    // Comportamiento histórico intacto: cancelar no resuelve incidentes.
    expect((await incidents(id.fixed, LEGACY)).map((row) => row.status)).toEqual(["PENDIENTE"]);
  });

  it("candidatos: informan quién trabaja por defecto y el horario del franco quitado", async () => {
    const { items } = await m.holidays.candidates(m.schemas.holidayWorkCandidatesQuerySchema.parse({ date: HOLIDAY }), user());
    const works = Object.fromEntries(items.map((item) => [nameOf(item.id), item.worksByDefault]));
    expect(works).toEqual({ fixed: true, fixedLeave: true, rotationShift: true, rotationWorkday: true, weekend: false, noShift: false, dayOff: false, rotationRest: false, rotationContinuation: false });
    expect(items.find((item) => item.id === id.rotationWorkday)?.expectedSchedule).toMatchObject({ kind: "INDIVIDUAL_WORKDAY", blocks: [{ code: "TARDE" }] });
    const legacy = await m.holidays.candidates(m.schemas.holidayWorkCandidatesQuerySchema.parse({ date: LEGACY }), user());
    expect(legacy.items.every((item) => item.worksByDefault === false)).toBe(true);
  });

  it("excluir: sin obligación ni alertas; novedad en 0 h e incidentes pendientes resueltos; quitar la exclusión restituye todo", async () => {
    expect(await coverage(id.fixedLeave)).toMatchObject({ outcome: "COVERED", baseMinutes: 480 });
    await m.missing.checkMissingEntriesForElapsedDate(HOLIDAY, at(NEXT_DAY, "03:00"));
    expect((await incidents(id.fixed)).map((row) => row.status)).toEqual(["PENDIENTE"]);
    expect((await incidents(id.rotationShift)).map((row) => row.status)).toEqual(["PENDIENTE"]);
    expect(await incidents(id.rotationContinuation)).toEqual([]);

    await save(exclude(id.fixed, id.fixedLeave, id.rotationShift));
    expect(await obliged(HOLIDAY)).toEqual({ scheduled: ["rotationWorkday"], dayOnly: [] });
    expect(await coverage(id.fixedLeave)).toMatchObject({ outcome: "HOLIDAY_NOT_CONVOKED", baseMinutes: 0 });
    for (const employeeId of [id.fixed, id.rotationShift]) expect(await incidents(employeeId)).toEqual([expect.objectContaining({ status: "RESUELTA", reviewNote: expect.stringContaining("no debía trabajar") })]);
    expect((await incidents(id.rotationWorkday)).map((row) => row.status)).toEqual(["PENDIENTE"]);
    const notified = await holder.systemNotificationIncident.count();
    await m.missing.checkMissingEntriesForElapsedDate(HOLIDAY, at(NEXT_DAY, "03:00"));
    await m.inactivity.detectAttendanceInactivity(HOLIDAY);
    for (const employeeId of [id.fixed, id.rotationShift]) expect((await incidents(employeeId)).map((row) => row.status)).toEqual(["RESUELTA"]);
    // La fichada de un excluido es trabajo no programado, sin alertas de turno.
    expect(await m.facts.loadEntryDayFacts(id.fixed, HOLIDAY)).toEqual({ dayOff: false, holiday: true, convoked: false });

    await save([id.fixed, id.fixedLeave, id.rotationShift].map((employeeId) => ({ employeeId, status: "CANCELADA" })));
    expect((await obliged(HOLIDAY)).scheduled).toEqual(["fixed", "fixedLeave", "rotationShift", "rotationWorkday"]);
    expect(await coverage(id.fixedLeave)).toMatchObject({ outcome: "COVERED", baseMinutes: 480 });
    // La ausencia vuelve a quedar pendiente: misma fila, sin nota ni segundo aviso.
    for (const employeeId of [id.fixed, id.rotationShift]) expect((await incidents(employeeId)).map((row) => row.status)).toEqual(["PENDIENTE"]);
    await m.missing.checkMissingEntriesForElapsedDate(HOLIDAY, at(NEXT_DAY, "03:00"));
    await m.inactivity.detectAttendanceInactivity(HOLIDAY);
    for (const employeeId of [id.fixed, id.rotationShift]) expect(await incidents(employeeId)).toEqual([expect.objectContaining({ status: "PENDIENTE", scheduledStartAt: at(HOLIDAY, "08:00"), reviewNote: null, reviewedAt: null })]);
    expect(await holder.systemNotificationIncident.count()).toBe(notified);
    expect(await m.facts.loadEntryDayFacts(id.fixed, HOLIDAY)).toMatchObject({ convoked: true, convokedByDefault: true });
  });

  it("convocar expresamente a quien descansa: obligación de día o con turno propio; en franco se rechaza", async () => {
    await save([{ employeeId: id.rotationRest, status: "ACTIVA" }, { employeeId: id.noShift, status: "ACTIVA", shiftTemplateId: afternoon }]);
    expect(await obliged(HOLIDAY)).toEqual({ scheduled: ["fixed", "fixedLeave", "noShift", "rotationShift", "rotationWorkday"], dayOnly: ["rotationRest"] });
    await expect(save([{ employeeId: id.dayOff, status: "ACTIVA" }])).rejects.toMatchObject({ code: "HOLIDAY_WORK_CONFLICTS_DAY_OFF" });
    // Excluir a quien tiene franco no contradice nada.
    await save(exclude(id.dayOff));
  });

  it("continuación nocturna: nunca exige un ingreso nuevo; convocarla pide un turno", async () => {
    await expect(save([{ employeeId: id.rotationContinuation, status: "ACTIVA" }])).rejects.toMatchObject({ statusCode: 422, code: "HOLIDAY_WORK_CONTINUATION_TEMPLATE_REQUIRED" });
    expect(await holder.holidayWorkAssignment.count({ where: { employeeId: id.rotationContinuation, status: "ACTIVA", date: day(HOLIDAY) } })).toBe(0);
    await save([{ employeeId: id.rotationContinuation, status: "ACTIVA", shiftTemplateId: afternoon }]);
    expect((await obliged(HOLIDAY)).scheduled).toContain("rotationContinuation");
    // La noche que empieza la víspera sigue siendo obligación de la víspera, aun excluido en el feriado.
    await save(exclude(id.rotationContinuation));
    expect((await obliged("2027-03-23")).scheduled).toContain("rotationContinuation");
    // Una convocatoria que quedó sin turno por un cambio posterior tampoco exige ingreso.
    await holder.holidayWorkAssignment.updateMany({ where: { employeeId: id.rotationContinuation, date: day(HOLIDAY) }, data: { status: "ACTIVA", shiftTemplateId: null } });
    expect((await obliged(HOLIDAY)).dayOnly).toEqual([]);
  });

  it("cambio de horario: resuelve la falta del inicio anterior y conserva las vigentes", async () => {
    await m.missing.checkMissingEntriesForElapsedDate(HOLIDAY, at(NEXT_DAY, "03:00"));
    await save([{ employeeId: id.rotationShift, status: "ACTIVA", shiftTemplateId: afternoon }]);
    expect(await incidents(id.rotationShift)).toEqual([expect.objectContaining({ status: "RESUELTA", scheduledStartAt: at(HOLIDAY, "08:00") })]);
    await m.missing.checkMissingEntriesForElapsedDate(HOLIDAY, at(NEXT_DAY, "03:00"));
    await save([{ employeeId: id.rotationShift, status: "ACTIVA", shiftTemplateId: afternoon, notes: "Sólo observación" }]);
    expect((await incidents(id.rotationShift)).map((row) => [row.scheduledStartAt?.toISOString(), row.status])).toEqual([[at(HOLIDAY, "08:00").toISOString(), "RESUELTA"], [at(HOLIDAY, "14:00").toISOString(), "PENDIENTE"]]);
  });

  it("turno fijo: guardar sólo una observación conserva los incidentes vigentes, con y sin inicio programado; el de otro inicio se resuelve", async () => {
    const create = (time: string | null) => holder.attendanceInactivityIncident.create({ data: { employeeId: id.fixed, operationalDate: day(HOLIDAY), scheduledStartAt: time ? at(HOLIDAY, time) : null, observation: "it" } });
    await create(null);
    await create("08:00");
    await create("14:00");
    await save([{ employeeId: id.fixed, status: "ACTIVA", notes: "Sólo observación" }]);
    const rows = await incidents(id.fixed);
    expect(Object.fromEntries(rows.map((row) => [row.scheduledStartAt?.toISOString() ?? "día", row.status]))).toEqual({ día: "PENDIENTE", [at(HOLIDAY, "08:00").toISOString()]: "PENDIENTE", [at(HOLIDAY, "14:00").toISOString()]: "RESUELTA" });
  });

  describe("identidad y restitución de incidentes", () => {
    const missing = () => m.missing.checkMissingEntriesForElapsedDate(HOLIDAY, at(NEXT_DAY, "03:00"));
    const daily = () => m.inactivity.detectAttendanceInactivity(HOLIDAY);
    const cancel = (...employees: string[]) => save(employees.map((employeeId) => ({ employeeId, status: "CANCELADA" })));
    const states = async (employeeId: string) => (await incidents(employeeId)).map((row) => [row.scheduledStartAt?.toISOString() ?? "día", row.status]);
    const eight = at(HOLIDAY, "08:00").toISOString();
    const two = at(HOLIDAY, "14:00").toISOString();

    it("turno fijo 08:00 → 14:00 → 08:00: resuelve la falta obsoleta, detecta la nueva y restituye la original; un aviso por inicio", async () => {
      await missing();
      expect(await states(id.fixed)).toEqual([[eight, "PENDIENTE"]]);
      await save([{ employeeId: id.fixed, status: "ACTIVA", shiftTemplateId: afternoon }]);
      expect(await states(id.fixed)).toEqual([[eight, "RESUELTA"]]);
      await missing();
      await daily();
      expect(await states(id.fixed)).toEqual([[eight, "RESUELTA"], [two, "PENDIENTE"]]);
      await cancel(id.fixed);
      await missing();
      await daily();
      expect(await states(id.fixed)).toEqual([[eight, "PENDIENTE"], [two, "RESUELTA"]]);
      const rows = await incidents(id.fixed);
      for (const row of rows) expect(await holder.systemNotificationIncident.count({ where: { entityId: row.id, notification: { recipientUserId: rrhh } } })).toBe(1);
    });

    it.each([["falta de ingreso y después inactividad", [missing, daily], eight], ["inactividad y después falta de ingreso", [daily, missing], "día"]] as const)("%s: una sola ausencia y un solo aviso", async (_name, checks, start) => {
      for (const check of [...checks, ...checks]) await check();
      expect(await states(id.fixed)).toEqual([[start, "PENDIENTE"]]);
      expect(await holder.systemNotificationIncident.count({ where: { notification: { recipientUserId: rrhh }, entityId: (await incidents(id.fixed))[0]!.id } })).toBe(1);
      // Igual después de excluir y quitar la exclusión.
      await save(exclude(id.fixed));
      await cancel(id.fixed);
      for (const check of [...checks].reverse()) await check();
      expect(await states(id.fixed)).toEqual([[start, "PENDIENTE"]]);
    });

    it("falta e inactividad simultáneas: una sola ausencia", async () => {
      for (let round = 0; round < 6; round += 1) {
        await holder.attendanceInactivityIncident.deleteMany({});
        await Promise.all([missing(), daily(), missing()]);
        expect(await states(id.fixed)).toHaveLength(1);
      }
    });

    it("cambiar el horario no toca la inactividad diaria ni agrega otra falta", async () => {
      await daily();
      await save([{ employeeId: id.fixed, status: "ACTIVA", shiftTemplateId: afternoon }]);
      await missing();
      expect(await states(id.fixed)).toEqual([["día", "PENDIENTE"]]);
    });

    it("no restituye: revisión humana, novedad que justifica ni ingreso registrado", async () => {
      const people = [id.fixed, id.rotationShift, id.rotationWorkday];
      await missing();
      const [reviewed] = await incidents(id.rotationWorkday);
      await holder.attendanceInactivityIncident.update({ where: { id: reviewed!.id }, data: { status: "RESUELTA", reviewedByUserId: rrhh, reviewedAt: new Date(), reviewNote: "Avisó" } });
      await save(exclude(...people));
      await m.novelties.create(m.noveltySchemas.createNoveltySchema.parse({ employeeIds: [id.fixed], noveltyTypeId: vacaciones, fromDate: HOLIDAY, toDate: HOLIDAY }), user());
      const punch = await holder.attendancePunch.create({ data: { employeeId: id.rotationShift, type: "INGRESO", timestamp: at(HOLIDAY, "08:05") } });
      try {
        await cancel(...people);
        await missing();
        for (const employeeId of people) expect((await states(employeeId)).map(([, status]) => status)).toEqual(["RESUELTA"]);
        expect((await incidents(id.rotationWorkday))[0]).toMatchObject({ reviewedByUserId: rrhh, reviewNote: "Avisó" });
      } finally {
        await holder.attendancePunch.delete({ where: { id: punch.id } });
        await holder.novelty.deleteMany({ where: { employeeId: id.fixed } });
      }
      // Sin la novedad ni el ingreso, el propio chequeo restituye lo que resolvió la exclusión.
      await missing();
      expect(await states(id.fixed)).toEqual([[eight, "PENDIENTE"]]);
      expect(await states(id.rotationShift)).toEqual([[eight, "PENDIENTE"]]);
      expect((await incidents(id.rotationWorkday))[0]!.status).toBe("RESUELTA");
    });

    it("inactividad diaria justificada con horas cargadas: no se reabre; la falta de ingreso se registra aparte y una sola vez", async () => {
      await daily();
      await save(exclude(id.fixed));
      const { id: hourConceptId } = await holder.hourConcept.findFirstOrThrow({ where: { code: "HC-NORMAL" } });
      const entry = await holder.timeEntry.create({ data: { employeeId: id.fixed, hourConceptId, date: day(HOLIDAY), period: "2027-03", day: 24, hours: 8, totalMinutes: 480 } });
      try {
        await cancel(id.fixed);
        expect(await states(id.fixed)).toEqual([["día", "RESUELTA"]]);
        for (const check of [missing, daily, missing]) await check();
        expect((await states(id.fixed)).sort()).toEqual([[eight, "PENDIENTE"], ["día", "RESUELTA"]]);
      } finally {
        await holder.timeEntry.delete({ where: { id: entry.id } });
      }
    });

    it("francos: quitar uno conserva la falta vigente de un turno fijo; asignarlo la resuelve y, como siempre, no se restituye", async () => {
      const dayOff = (value: boolean) => m.dayOffs.save({ date: HOLIDAY, employees: [{ employeeId: id.fixed, dayOff: value, blocks: [] }] }, user(), { userId: rrhh });
      await missing();
      await holder.employeeDayOff.create({ data: { employeeId: id.fixed, date: day(HOLIDAY), kind: "DAY_OFF", status: "ACTIVO" } });
      await dayOff(false);
      expect(await states(id.fixed)).toEqual([[eight, "PENDIENTE"]]);
      await dayOff(true);
      await dayOff(false);
      await missing();
      await daily();
      expect(await states(id.fixed)).toEqual([[eight, "RESUELTA"]]);
    });

    it("feriado anterior al corte: la falta de turno fijo conserva la identidad por día", async () => {
      await save([{ employeeId: id.fixed, status: "ACTIVA" }], LEGACY);
      await m.missing.checkMissingEntriesForElapsedDate(LEGACY, at("2027-03-11", "03:00"));
      await m.inactivity.detectAttendanceInactivity(LEGACY);
      expect((await incidents(id.fixed, LEGACY)).map((row) => [row.scheduledStartAt, row.status])).toEqual([[null, "PENDIENTE"]]);
    });
  });

  describe("guardado de exclusiones y generación automática de incidentes a la vez", () => {
    // El generador ya leyó la obligación y espera el lock de jornada que tiene el guardado.
    const whileSaving = async (employeeId: string, change: Record<string, unknown>, detect: () => Promise<unknown>) => {
      let detection!: Promise<unknown>;
      await holder.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`employee-day:${employeeId}:${HOLIDAY}`}, 0))`;
        detection = detect();
        for (let attempt = 0; ; attempt += 1) {
          const [{ waiting }] = (await m.prisma.$queryRaw<Array<{ waiting: number }>>`SELECT count(*)::int AS waiting FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`) as [{ waiting: number }];
          if (waiting) break;
          if (attempt > 200) throw new Error("El generador no esperó el lock de jornada.");
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        const where = { date_employeeId: { date: day(HOLIDAY), employeeId } };
        await tx.holidayWorkAssignment.upsert({ where, create: { date: day(HOLIDAY), employeeId, ...change } as never, update: change });
      }, { timeout: 20_000 });
      await detection;
    };
    const missing = () => m.missing.checkMissingEntriesForElapsedDate(HOLIDAY, at(NEXT_DAY, "03:00"));

    it.each<[string, Key, () => Promise<unknown>]>([
      ["falta de ingreso de turno fijo", "fixed", missing],
      ["falta de ingreso por bloque de rotación", "rotationShift", missing],
      ["inactividad del día", "fixed", () => m.inactivity.detectAttendanceInactivity(HOLIDAY)],
    ])("%s: la exclusión gana; ni incidente ni aviso, y el resto se registra", async (_name, key, detect) => {
      await save([{ employeeId: id.weekend, status: "ACTIVA", shiftTemplateId: afternoon }]);
      await whileSaving(id[key], { status: "EXCLUIDA" }, detect);
      expect(await incidents(id[key])).toEqual([]);
      expect((await incidents(id.weekend)).map((row) => row.status)).toEqual(["PENDIENTE"]);
    });

    it("cambio de turno simultáneo: no queda la falta del inicio anterior", async () => {
      await whileSaving(id.rotationShift, { status: "ACTIVA", shiftTemplateId: afternoon }, missing);
      expect(await incidents(id.rotationShift)).toEqual([]);
      await holder.attendanceInactivityIncident.deleteMany({});
      await whileSaving(id.fixed, { status: "ACTIVA", shiftTemplateId: afternoon }, missing);
      expect(await incidents(id.fixed)).toEqual([]);
    });

    it("en cualquier orden real, un excluido nunca queda con un incidente pendiente", async () => {
      for (let round = 0; round < 8; round += 1) {
        await holder.attendanceInactivityIncident.deleteMany({});
        await Promise.all([missing(), save(exclude(id.fixed, id.rotationShift)), m.inactivity.detectAttendanceInactivity(HOLIDAY)]);
        expect(await holder.attendanceInactivityIncident.count({ where: { employeeId: { in: [id.fixed, id.rotationShift] }, status: "PENDIENTE" } })).toBe(0);
        await save([id.fixed, id.rotationShift].map((employeeId) => ({ employeeId, status: "CANCELADA" })));
      }
    });

    it("un incidente resuelto por una exclusión antes del aviso no se notifica", async () => {
      const incident = await holder.attendanceInactivityIncident.create({ data: { employeeId: id.fixed, operationalDate: day(HOLIDAY), observation: "it" } });
      await save(exclude(id.fixed));
      await m.inactivity.claimAndNotifyInactivityIncidents([incident], HOLIDAY, "FALTA_INGRESO", "Falta de ingreso", () => "it");
      expect(await holder.systemNotificationIncident.count({ where: { entityId: incident.id } })).toBe(0);
    });
  });

  // §7: empleados que no participan del feriado, configurados por RRHH en la regla.
  describe("exclusión general de la regla de feriado", () => {
    const setExcluded = (...employees: string[]) => m.rules.updateDoubleRule(holidayRule, m.ruleSchemas.updateDoubleRuleSchema.parse({ excludedEmployeeIds: employees }), { userId: rrhh });
    const patch = (input: Record<string, unknown>) => m.rules.updateDoubleRule(holidayRule, m.ruleSchemas.updateDoubleRuleSchema.parse(input), { userId: rrhh });
    const createRule = (input: Record<string, unknown>) => m.rules.createDoubleRule(m.ruleSchemas.doubleRuleSchema.parse({ recurrenceType: "FECHA", fromDate: HOLIDAY, dates: [{ date: HOLIDAY }], kind: "FERIADO", reason: "it", ...input }), user(), { userId: rrhh });
    const missing = () => m.missing.checkMissingEntriesForElapsedDate(HOLIDAY, at(NEXT_DAY, "03:00"));
    const daily = () => m.inactivity.detectAttendanceInactivity(HOLIDAY);
    const statuses = async (employeeId: string, date = HOLIDAY) => (await incidents(employeeId, date)).map((row) => row.status);
    const hours = (employeeId: string, date = HOLIDAY) => holder.timeEntry.create({ data: { employeeId, hourConceptId: normalConcept, date: day(date), period: date.slice(0, 7), day: Number(date.slice(8)), hours: 8, totalMinutes: 480, appliedMultiplier: 2 } });
    const multiplierOf = async (entryId: string) => Number((await holder.timeEntry.findUniqueOrThrow({ where: { id: entryId } })).appliedMultiplier);
    const engineAt = async (employeeId: string, date = HOLIDAY) => Number((await m.engine.evaluateSpecialHourRulesByDate(employeeId, [day(date)])).get(date)!.resolution!.multiplier);

    afterEach(async () => {
      await holder.monthlyTimeClosure.deleteMany({});
      await holder.doubleHourRule.deleteMany({ where: { id: { not: holidayRule } } });
      await patch({ kind: "FERIADO", status: "ACTIVO", excludedEmployeeIds: [], recurrenceType: "FECHA", dates: [{ date: LEGACY }, { date: HOLIDAY }], employeeIds: [] });
      await holder.timeEntry.deleteMany({});
    });

    it("sin obligación, faltas, inactividad ni avisos (fijo y rotación); la novedad queda en 0 h; quien no está excluido sigue igual", async () => {
      await setExcluded(id.fixed, id.fixedLeave, id.rotationShift, id.rotationWorkday);
      expect(await obliged(HOLIDAY)).toEqual({ scheduled: [], dayOnly: [] });
      expect(await coverage(id.fixedLeave)).toMatchObject({ outcome: "HOLIDAY_NOT_CONVOKED", baseMinutes: 0 });
      await missing();
      await daily();
      expect(await holder.attendanceInactivityIncident.count()).toBe(0);
      expect(await holder.systemNotificationIncident.count()).toBe(0);
      expect(await m.facts.loadEntryDayFacts(id.fixed, HOLIDAY)).toEqual({ dayOff: false, holiday: true, convoked: false });
      // El día siguiente es común: la exclusión no lo toca.
      expect((await obliged(NEXT_DAY)).scheduled).toEqual(expect.arrayContaining(["fixed", "rotationShift"]));
      await setExcluded(id.fixed);
      expect((await obliged(HOLIDAY)).scheduled).toEqual(["fixedLeave", "rotationShift", "rotationWorkday"]);
      expect(await coverage(id.fixedLeave)).toMatchObject({ outcome: "COVERED", baseMinutes: 480 });
    });

    it("trabaja igual: conserva sus horas con x1; el resto cobra el feriado; quitar la exclusión devuelve el multiplicador", async () => {
      const [own, other] = [await hours(id.fixed), await hours(id.rotationShift)];
      await setExcluded(id.fixed);
      expect([await multiplierOf(own.id), await multiplierOf(other.id)]).toEqual([1, 2]);
      expect(await holder.timeEntry.findUniqueOrThrow({ where: { id: own.id } })).toMatchObject({ totalMinutes: 480 });
      expect([await engineAt(id.fixed), await engineAt(id.rotationShift)]).toEqual([1, 2]);
      await setExcluded();
      expect(await multiplierOf(own.id)).toBe(2);
      const [last] = await holder.auditLog.findMany({ where: { entity: "DoubleHourRule", entityId: holidayRule }, orderBy: { createdAt: "desc" }, take: 1 });
      expect(last!.description).toContain("Vuelve a participar 1 empleado.");
    });

    it("convocatoria expresa (Nivel 2): restituye la obligación y la alerta de esa fecha, no el multiplicador; cancelarla vuelve a liberarla", async () => {
      await setExcluded(id.fixed);
      await save([{ employeeId: id.fixed, status: "ACTIVA" }], HOLIDAY, n2());
      expect((await obliged(HOLIDAY)).scheduled).toContain("fixed");
      expect(await m.facts.loadEntryDayFacts(id.fixed, HOLIDAY)).toEqual({ dayOff: false, holiday: true, convoked: true });
      await missing();
      expect(await statuses(id.fixed)).toEqual(["PENDIENTE"]);
      expect(await engineAt(id.fixed)).toBe(1);
      await save([{ employeeId: id.fixed, status: "CANCELADA" }], HOLIDAY, n2());
      expect(await statuses(id.fixed)).toEqual(["RESUELTA"]);
      expect((await obliged(HOLIDAY)).scheduled).not.toContain("fixed");
      // Excluir además la fecha no suma ni resta; quitarla deja la exclusión general.
      await save(exclude(id.fixed), HOLIDAY, n2());
      await save([{ employeeId: id.fixed, status: "CANCELADA" }], HOLIDAY, n2());
      expect((await obliged(HOLIDAY)).scheduled).not.toContain("fixed");
    });

    it("rotación: la convocatoria expresa repone su turno; la noche que empieza la víspera sigue siendo obligación de la víspera", async () => {
      await setExcluded(id.rotationShift, id.rotationContinuation, id.rotationRest);
      await save([{ employeeId: id.rotationShift, status: "ACTIVA" }, { employeeId: id.rotationRest, status: "ACTIVA" }]);
      expect(await obliged(HOLIDAY)).toMatchObject({ scheduled: expect.arrayContaining(["rotationShift"]), dayOnly: ["rotationRest"] });
      expect((await obliged("2027-03-23")).scheduled).toContain("rotationContinuation");
    });

    it("incidentes ya generados: se resuelven al excluir y se restituyen al quitar la exclusión, en la misma fila y sin otro aviso", async () => {
      await missing();
      const before = await incidents(id.fixed);
      const notified = await holder.systemNotificationIncident.count();
      await setExcluded(id.fixed, id.rotationShift);
      for (const employeeId of [id.fixed, id.rotationShift]) expect(await incidents(employeeId)).toEqual([expect.objectContaining({ status: "RESUELTA", reviewNote: expect.stringContaining("no debía trabajar") })]);
      expect(await statuses(id.rotationWorkday)).toEqual(["PENDIENTE"]);
      await missing();
      await daily();
      expect(await statuses(id.fixed)).toEqual(["RESUELTA"]);
      await setExcluded(id.rotationShift);
      expect(await incidents(id.fixed)).toEqual([expect.objectContaining({ id: before[0]!.id, status: "PENDIENTE", reviewNote: null })]);
      expect(await statuses(id.rotationShift)).toEqual(["RESUELTA"]);
      await missing();
      expect(await holder.systemNotificationIncident.count()).toBe(notified);
    });

    it("inactivar, quitar la fecha o eliminar la regla deja de liberar; una revisión humana no se toca", async () => {
      await missing();
      const [reviewed] = await incidents(id.rotationWorkday);
      await holder.attendanceInactivityIncident.update({ where: { id: reviewed!.id }, data: { status: "RESUELTA", reviewedByUserId: rrhh, reviewedAt: new Date(), reviewNote: "Avisó" } });
      await setExcluded(id.fixed, id.rotationWorkday);
      expect(await statuses(id.fixed)).toEqual(["RESUELTA"]);
      await patch({ status: "INACTIVO" });
      expect(await statuses(id.fixed)).toEqual(["PENDIENTE"]);
      await patch({ status: "ACTIVO" });
      expect(await statuses(id.fixed)).toEqual(["RESUELTA"]);
      await patch({ recurrenceType: "FECHA", dates: [{ date: LEGACY }] });
      expect(await statuses(id.fixed)).toEqual(["PENDIENTE"]);
      expect((await incidents(id.rotationWorkday))[0]).toMatchObject({ status: "RESUELTA", reviewNote: "Avisó" });

      // La regla propia de la fecha: crearla excluye; eliminarla restituye.
      const temporary = await createRule({ name: "Feriado puntual", excludedEmployeeIds: [id.fixed] });
      expect(await statuses(id.fixed)).toEqual(["RESUELTA"]);
      const preview = await m.rules.previewDoubleRuleDeletion(temporary.id);
      expect(JSON.stringify(preview)).toContain("1 empleado que no participa del feriado");
      expect(await statuses(id.fixed)).toEqual(["RESUELTA"]);
      await m.rules.removeDoubleRule(temporary.id, { userId: rrhh });
      expect(await statuses(id.fixed)).toEqual(["PENDIENTE"]);
      expect(await holder.doubleHourRuleExcludedEmployee.count({ where: { ruleId: temporary.id } })).toBe(0);
    });

    it("feriados superpuestos: pierde sólo el multiplicador de la regla que lo excluye y queda liberado mientras una lo excluya", async () => {
      const second = await createRule({ name: "Feriado local", multiplier: 1.5 });
      await setExcluded(id.fixed);
      expect([await engineAt(id.fixed), await engineAt(id.rotationShift)]).toEqual([1.5, 2]);
      expect((await obliged(HOLIDAY)).scheduled).not.toContain("fixed");
      await m.rules.updateDoubleRule(second.id, m.ruleSchemas.updateDoubleRuleSchema.parse({ excludedEmployeeIds: [id.fixed] }));
      await setExcluded();
      expect(await engineAt(id.fixed)).toBe(2);
      expect((await obliged(HOLIDAY)).scheduled).not.toContain("fixed");
    });

    it("«Limitar a empleados específicos» conserva su significado y la exclusión prevalece sobre esa lista", async () => {
      await patch({ employeeIds: [id.fixed, id.rotationShift], excludedEmployeeIds: [id.fixed] });
      expect([await engineAt(id.fixed), await engineAt(id.rotationShift), await engineAt(id.noShift)]).toEqual([1, 2, 1]);
      // Limitar sólo cambia el multiplicador: los demás siguen obligados.
      expect((await obliged(HOLIDAY)).scheduled).toEqual(["fixedLeave", "rotationShift", "rotationWorkday"]);
      await patch({ multiplier: 2 });
      expect(await holder.doubleHourRuleEmployee.count({ where: { ruleId: holidayRule } })).toBe(2);
      expect(await holder.doubleHourRuleExcludedEmployee.count({ where: { ruleId: holidayRule } })).toBe(1);
    });

    it("feriado anterior al corte: conserva la convocatoria expresa y sus incidentes", async () => {
      await save([{ employeeId: id.fixed, status: "ACTIVA" }], LEGACY);
      await m.missing.checkMissingEntriesForElapsedDate(LEGACY, at("2027-03-11", "03:00"));
      await setExcluded(id.fixed);
      expect((await obliged(LEGACY)).scheduled).toEqual(["fixed"]);
      expect(await statuses(id.fixed, LEGACY)).toEqual(["PENDIENTE"]);
    });

    it("período CERRADO: ni horas, ni novedad ni incidentes cambian; el resto sí", async () => {
      const [closed, open] = [await hours(id.fixedLeave), await hours(id.fixed)];
      await missing();
      await holder.attendanceInactivityIncident.create({ data: { employeeId: id.fixedLeave, operationalDate: day(HOLIDAY), observation: "it" } });
      await holder.monthlyTimeClosure.create({ data: { employeeId: id.fixedLeave, period: "2027-03", status: "CERRADO" } });
      await setExcluded(id.fixedLeave, id.fixed);
      expect([await multiplierOf(closed.id), await multiplierOf(open.id)]).toEqual([2, 1]);
      expect(await coverage(id.fixedLeave)).toMatchObject({ outcome: "COVERED", baseMinutes: 480 });
      expect(await statuses(id.fixedLeave)).toEqual(["PENDIENTE"]);
      expect(await statuses(id.fixed)).toEqual(["RESUELTA"]);
    });

    it("sólo reglas FERIADO; candidatos y listado informan la exclusión dentro del alcance de cada nivel", async () => {
      await setExcluded(id.fixed, id.rotationShift);
      await expect(patch({ kind: "OTRO" })).rejects.toMatchObject({ statusCode: 400, code: "DOUBLE_HOUR_RULE_EXCLUSION_REQUIRES_HOLIDAY" });
      const listed = async (actor: Express.AuthUser) => (await m.rules.doubleRules(actor)).find((rule) => rule.id === holidayRule)!.excludedEmployees.map((row) => nameOf(row.employeeId)).sort();
      expect(await listed(user())).toEqual(["fixed", "rotationShift"]);
      expect(await listed(n2())).toEqual(["fixed"]);
      const { items } = await m.holidays.candidates(m.schemas.holidayWorkCandidatesQuerySchema.parse({ date: HOLIDAY }), user());
      const flags = Object.fromEntries(items.map((item) => [nameOf(item.id), [item.worksByDefault, item.excludedByRule]]));
      expect(flags).toMatchObject({ fixed: [false, true], rotationShift: [false, true], fixedLeave: [true, false], weekend: [false, false] });
    });

    it("concurrencia: guardar la exclusión a la vez que los generadores nunca deja pendiente a quien no participa ni produce deadlocks", async () => {
      for (let round = 0; round < 8; round += 1) {
        await holder.attendanceInactivityIncident.deleteMany({});
        await setExcluded();
        await Promise.all([missing(), setExcluded(id.fixed, id.rotationShift), daily(), save([{ employeeId: id.rotationWorkday, status: round % 2 ? "EXCLUIDA" : "CANCELADA" }])]);
        for (const employeeId of [id.fixed, id.rotationShift]) expect(await statuses(employeeId)).not.toContain("PENDIENTE");
      }
      // Dos ediciones a la vez: queda una lista completa, no una mezcla.
      await Promise.all([setExcluded(id.fixed), setExcluded(id.rotationShift, id.fixedLeave)]);
      const stored = (await holder.doubleHourRuleExcludedEmployee.findMany({ where: { ruleId: holidayRule } })).map((row) => nameOf(row.employeeId)).sort();
      expect([["fixed"], ["fixedLeave", "rotationShift"]]).toContainEqual(stored);
    });

    it("volumen: excluir 400 personas con incidentes usa consultas que no crecen por persona", async () => {
      const people: string[] = [];
      for (let index = 0; index < 400; index += 1) people.push(await createEmployee());
      await holder.shiftAssignment.createMany({ data: people.map((employeeId) => ({ employeeId, shiftTemplateId: morning, effectiveFrom: day("2027-01-01"), weekdays: [] })) });
      const measure = async (group: string[]) => {
        await holder.attendanceInactivityIncident.deleteMany({});
        await holder.attendanceInactivityIncident.createMany({ data: group.map((employeeId) => ({ employeeId, operationalDate: day(HOLIDAY), observation: "it" })) });
        queries = 0;
        await setExcluded(...group);
        const used = queries;
        expect(await holder.attendanceInactivityIncident.count({ where: { status: "RESUELTA" } })).toBe(group.length);
        await setExcluded();
        return used;
      };
      const few = await measure(people.slice(0, 5));
      expect(await measure(people)).toBeLessThanOrEqual(few + 5);
      await holder.shiftAssignment.deleteMany({ where: { employeeId: { in: people } } });
    }, 60_000);
  });

  it("transición de novedades ya cargadas: dry-run sin escribir, aplica sólo el feriado por defecto, respeta cerrados e historial y es idempotente", async () => {
    const closed = id.rotationShift;
    await m.novelties.create(m.noveltySchemas.createNoveltySchema.parse({ employeeIds: [closed], noveltyTypeId: vacaciones, fromDate: HOLIDAY, toDate: HOLIDAY }), user());
    // Como quedaron calculadas antes de migrar.
    await holder.noveltyDayCoverage.updateMany({ where: { date: day(HOLIDAY) }, data: { outcome: "HOLIDAY_NOT_CONVOKED", baseMinutes: 0, expectedMinutes: 0 } });
    const closure = await holder.monthlyTimeClosure.create({ data: { employeeId: closed, period: "2027-03", status: "CERRADO" } });
    const rows = () => holder.noveltyDayCoverage.findMany({ orderBy: { id: "asc" } });
    const before = await rows();

    const holidays = await m.transition.findTransitionHolidays();
    expect(holidays).toEqual([HOLIDAY]);
    const dry = await m.transition.reconcileHolidayDefaultCoverage(holidays, false);
    expect(dry).toMatchObject({ mode: "dry-run", failures: [], holidays: [{ date: HOLIDAY, novelties: 2, changedDays: 1, protectedPeriodsSkipped: [`${closed}:2027-03`] }] });
    expect(await rows()).toEqual(before);

    const audits = () => holder.auditLog.count({ where: { entity: "NoveltyDayCoverage" } });
    const auditsBefore = await audits();
    expect((await m.transition.reconcileHolidayDefaultCoverage(holidays, true)).holidays).toEqual(dry.holidays);
    expect(await coverage(id.fixedLeave)).toMatchObject({ outcome: "COVERED", baseMinutes: 480 });
    expect(await coverage(closed)).toMatchObject({ outcome: "HOLIDAY_NOT_CONVOKED", baseMinutes: 0 });
    const untouched = (list: typeof before) => list.filter((row) => row.date.getTime() !== day(HOLIDAY).getTime());
    expect(untouched(await rows())).toEqual(untouched(before));
    expect(await audits()).toBe(auditsBefore + 1);

    const applied = await rows();
    expect((await m.transition.reconcileHolidayDefaultCoverage(holidays, true)).holidays).toMatchObject([{ changedDays: 0 }]);
    expect(await rows()).toEqual(applied);
    expect(await audits()).toBe(auditsBefore + 1);

    await holder.monthlyTimeClosure.delete({ where: { id: closure.id } });
    await holder.novelty.deleteMany({ where: { employeeId: closed } });
  });

  it("transición: una base no local exige confirmar el destino exacto", () => {
    const { assertTransitionTarget } = m.transition;
    expect(assertTransitionTarget("postgresql://u:p@localhost:5432/clock_it", undefined)).toBe("localhost/clock_it");
    expect(() => assertTransitionTarget("postgresql://u:p@db.example.com/app", undefined)).toThrow("--target=db.example.com/app");
    expect(() => assertTransitionTarget("postgresql://u:p@db.example.com/app", "db.example.com/otra")).toThrow();
    expect(assertTransitionTarget("postgresql://u:p@db.example.com/app", "db.example.com/app")).toBe("db.example.com/app");
  });

  it("un franco nuevo en el feriado se asigna sin cancelar nada (no hay convocatoria expresa) y anula la obligación", async () => {
    await m.dayOffs.save({ date: HOLIDAY, employees: [{ employeeId: id.fixed, dayOff: true, blocks: [] }] } as never, user(), { userId: rrhh });
    expect((await obliged(HOLIDAY)).scheduled).not.toContain("fixed");
  });

  it("alcance: el Nivel 2 excluye sólo a sus legajos; uno ajeno en el lote rechaza todo", async () => {
    await save(exclude(id.fixed), HOLIDAY, n2());
    await expect(save(exclude(id.fixed, id.rotationShift), HOLIDAY, n2())).rejects.toMatchObject({ statusCode: 403 });
    expect(await holder.holidayWorkAssignment.count({ where: { status: "EXCLUIDA", employeeId: id.rotationShift } })).toBe(0);
    expect((await m.holidays.listByDate(day(HOLIDAY), n2())).assignments.map((row) => [row.employeeId, row.status])).toEqual([[id.fixed, "EXCLUIDA"]]);
  });

  it("período CERRADO: no se excluye a nadie del lote (409, sin escribir)", async () => {
    const closure = await holder.monthlyTimeClosure.create({ data: { employeeId: id.fixed, period: "2027-03", status: "CERRADO" } });
    await expect(save(exclude(id.rotationShift, id.fixed))).rejects.toMatchObject({ statusCode: 409 });
    expect(await holder.holidayWorkAssignment.count({ where: { status: "EXCLUIDA" } })).toBe(0);
    await holder.monthlyTimeClosure.delete({ where: { id: closure.id } });
  });

  it("concurrencia: guardados simultáneos dejan un único estado coherente; franco y convocatoria expresa nunca coexisten", async () => {
    const results = await Promise.allSettled([save(exclude(id.fixed, id.rotationShift)), save([{ employeeId: id.rotationShift, status: "ACTIVA", shiftTemplateId: afternoon }, { employeeId: id.fixed, status: "ACTIVA", shiftTemplateId: afternoon }])]);
    expect(results.map((result) => result.status)).toEqual(["fulfilled", "fulfilled"]);
    const rows = await holder.holidayWorkAssignment.findMany({ where: { date: day(HOLIDAY), employeeId: { in: [id.fixed, id.rotationShift] } } });
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((row) => row.status)).size).toBe(1);
    expect(rows.every((row) => (row.status === "EXCLUIDA") === (row.shiftTemplateId === null))).toBe(true);

    await Promise.allSettled([
      save([{ employeeId: id.weekend, status: "ACTIVA" }]),
      m.dayOffs.save({ date: HOLIDAY, employees: [{ employeeId: id.weekend, dayOff: true, blocks: [] }] } as never, user(), { userId: rrhh }),
    ]);
    const convoked = await holder.holidayWorkAssignment.count({ where: { employeeId: id.weekend, status: "ACTIVA" } });
    const dayOff = await holder.employeeDayOff.count({ where: { employeeId: id.weekend, status: "ACTIVO" } });
    expect(convoked + dayOff).toBe(1);
  });

  it("volumen: excluir 600 personas es una transacción con consultas que no crecen por persona, con auditoría individual", async () => {
    const people = Array.from({ length: 600 }, (_, index) => ({ id: crypto.randomUUID(), legajo: `V${index}`, dni: `V${index}`, firstName: "Vol", lastName: `Vol ${index}` }));
    await holder.employee.createMany({ data: people });
    await holder.shiftAssignment.createMany({ data: people.map((person) => ({ employeeId: person.id, shiftTemplateId: morning, effectiveFrom: day("2027-01-01"), weekdays: [] })) });
    expect((await m.obligation.resolveWorkObligationCandidates(HOLIDAY)).candidates).toHaveLength(604);
    queries = 0;
    await save(exclude(...people.map((person) => person.id)));
    // Una auditoría por persona (después del commit); el resto es fijo.
    expect(queries - people.length).toBeLessThan(60);
    expect(await holder.auditLog.count({ where: { entity: "HolidayWorkAssignment", entityId: { in: people.map((person) => person.id) } } })).toBe(600);
    expect((await m.obligation.resolveWorkObligationCandidates(HOLIDAY)).candidates).toHaveLength(4);
    queries = 0;
    await save(exclude(...people.map((person) => person.id)));
    expect(queries).toBeLessThan(20);
  }, 60_000);

  it("corte de la migración: rige desde mañana y los feriados futuros ya preparados conservan la convocatoria expresa", async () => {
    const sql = readFileSync(join(__dirname, "../../../prisma/migrations/20261216120000_add_holiday_default_convocation/migration.sql"), "utf8");
    const insert = sql.slice(sql.indexOf("WITH cutover"), sql.lastIndexOf("COMMIT;"));
    const [{ today }] = (await holder.$queryRawUnsafe<Array<{ today: Date }>>(`SELECT (CURRENT_TIMESTAMP AT TIME ZONE 'America/Argentina/Cordoba')::date AS today`)) as [{ today: Date }];
    const plus = (days: number) => new Date(today.getTime() + days * 86_400_000);
    const rollback = new Error("rollback");
    await holder.$transaction(async (tx) => {
      await tx.holidayConvocationPolicy.deleteMany({});
      await tx.holidayWorkAssignment.deleteMany({});
      await tx.holidayWorkAssignment.createMany({ data: [
        { employeeId: id.fixed, date: plus(0), status: "ACTIVA" },
        { employeeId: id.fixed, date: plus(5), status: "ACTIVA" },
        { employeeId: id.fixed, date: plus(6), status: "ACTIVA" },
        { employeeId: id.fixed, date: plus(9), status: "CANCELADA" },
      ] });
      await tx.$executeRawUnsafe(insert);
      const rows = await tx.holidayConvocationPolicy.findMany({ orderBy: { effectiveFrom: "asc" } });
      expect(rows.map((row) => [row.effectiveFrom.getTime(), row.convokedByDefault])).toEqual([[plus(1).getTime(), true], [plus(5).getTime(), false], [plus(6).getTime(), false], [plus(7).getTime(), true]]);
      throw rollback;
    }).catch((error) => { if (error !== rollback) throw error; });
  });
});
