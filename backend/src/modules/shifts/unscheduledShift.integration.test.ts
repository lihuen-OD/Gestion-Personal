/**
 * Integración PostgreSQL de los turnos sin horario fijo
 * (docs/decisions/UNSCHEDULED_SHIFT_TEMPLATES.md §5): restricciones de la base,
 * permisos por HTTP, fichadas, jornada abierta, ausencia diaria, feriados,
 * novedades, cambio de asignación, cierre y concurrencia.
 *
 * Opt-in: sólo corre con `UNSCHEDULED_SHIFT_IT_DATABASE_URL` → `localhost`, base
 * `clock_it*` PROPIA con el schema de este commit. VACÍA la base al empezar.
 */
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { PrismaClient } from "@prisma/client";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const url = process.env.UNSCHEDULED_SHIFT_IT_DATABASE_URL;
const day = (key: string) => new Date(`${key}T00:00:00.000Z`);
const at = (key: string, time: string) => new Date(`${key}T${time}:00-03:00`);

// Semana de lunes a viernes; el miércoles es feriado con convocatoria expresa.
const MONDAY = "2026-11-16";
const TUESDAY = "2026-11-17";
const HOLIDAY = "2026-11-18";
const THURSDAY = "2026-11-19";
const FRIDAY = "2026-11-20";
const SATURDAY = "2026-11-21";
const WEEKDAYS = [1, 2, 3, 4, 5];

type Api = { status: number; code?: string; message?: string; data: any };

describe.skipIf(!url)("Turnos sin horario fijo contra PostgreSQL local", () => {
  let holder: PrismaClient;
  let server: Server;
  let baseUrl = "";
  let secret = "";
  let prisma: typeof import("../../shared/prisma/client").prisma;
  let m: {
    runner: typeof import("./workShiftEvaluationRunner");
    monitor: typeof import("./openShiftMonitor.service");
    missing: typeof import("../time-entries/missingEntry.service");
    inactivity: typeof import("../time-entries/attendanceInactivity.service");
    obligation: typeof import("./workObligation.service");
    timeEntries: typeof import("../time-entries/timeEntries.service").timeEntriesService;
    novelties: typeof import("../novelties/novelties.service").noveltiesService;
    noveltySchemas: typeof import("../novelties/novelties.schemas");
    types: typeof import("../novelty-types/noveltyTypes.service").noveltyTypesService;
    typeSchemas: typeof import("../novelty-types/noveltyTypes.schemas");
  };
  const users: Record<string, { id: string; email: string; role: string; name: string }> = {};
  const group: Record<string, string> = {};
  let normalConcept = "";
  let scheduled = "";
  let controlled = "";
  let free = "";
  let legajo = 100;

  const rrhh = () => users.rrhh as unknown as Express.AuthUser;

  async function api(user: string, method: string, path: string, body?: unknown): Promise<Api> {
    const actor = users[user]!;
    const token = jwt.sign({ sub: actor.id, email: actor.email, role: actor.role }, secret, { expiresIn: "15m" });
    const response = await fetch(`${baseUrl}${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await response.text();
    const json = text ? JSON.parse(text) : null;
    return { status: response.status, code: json?.error?.code, message: json?.error?.message, data: json?.data };
  }

  const createEmployee = async (responsible?: string) => {
    legajo += 1;
    const created = await holder.employee.create({ data: { legajo: String(legajo), dni: `43000${legajo}`, firstName: "Ana", lastName: `Libre ${legajo}` } });
    await holder.laborMovement.create({ data: { employeeId: created.id, type: "ALTA", effectiveFrom: day("2026-01-01"), reason: "Ingreso" } });
    if (responsible) await holder.employeeAssignment.create({ data: { employeeId: created.id, userId: users[responsible]!.id, type: "TIME_RESPONSIBLE", status: "ACTIVO", effectiveFrom: day("2026-01-01") } });
    return created.id;
  };
  const assign = (user: string, shiftTemplateId: string, employeeIds: string[], weekdays = WEEKDAYS) =>
    api(user, "POST", "/shifts/assignments", { employeeIds, shiftTemplateId, effectiveFrom: "2026-11-01", weekdays });
  /** Dato inconsistente: dos turnos sin horario a la vez. La API ya no lo permite. */
  const forceAssign = (shiftTemplateId: string, employeeId: string) =>
    holder.shiftAssignment.create({ data: { employeeId, shiftTemplateId, status: "HABILITADO", effectiveFrom: day("2026-11-01"), weekdays: WEEKDAYS } });
  const worker = async (template: string, weekdays = WEEKDAYS) => {
    const id = await createEmployee();
    expect((await assign("rrhh", template, [id], weekdays)).status).toBeLessThan(300);
    return id;
  };

  /** Ingreso evaluado por el camino productivo de la entrada. */
  const enter = async (employeeId: string, startAt: Date) => {
    await holder.attendancePunch.create({ data: { employeeId, type: "INGRESO", timestamp: startAt } });
    const shift = await holder.workShift.create({ data: { employeeId, hourConceptId: normalConcept, hourConceptName: "Hora normal", source: "KIOSK", status: "ABIERTO", startAt } });
    await m.runner.evaluateShiftEntry(employeeId, shift.id, startAt);
    return shift.id;
  };
  const exit = (shiftId: string, endAt: Date) => m.timeEntries.closeWorkShiftManually(shiftId, { endAt, reason: "Prueba" } as never, rrhh(), { userId: users.rrhh!.id } as never);
  const alertsOf = async (employeeId: string) => (await holder.shiftAlert.findMany({ where: { employeeId }, orderBy: { type: "asc" } })).map((row) => row.type);
  const incidents = (employeeId: string) => holder.attendanceInactivityIncident.findMany({ where: { employeeId }, orderBy: { operationalDate: "asc" } });

  beforeAll(async () => {
    const parsed = new URL(url!);
    if (!["localhost", "127.0.0.1"].includes(parsed.hostname) || !parsed.pathname.slice(1).startsWith("clock_it")) throw new Error("UNSCHEDULED_SHIFT_IT_DATABASE_URL debe ser localhost/clock_it*.");
    process.env.DATABASE_URL = url;
    delete (globalThis as { prisma?: unknown }).prisma;
    const [{ createApp }, { env }, client] = await Promise.all([import("../../app"), import("../../config/env"), import("../../shared/prisma/client")]);
    prisma = client.prisma;
    secret = env.JWT_ACCESS_SECRET;
    const [connected] = await prisma.$queryRawUnsafe<Array<{ db: string }>>("SELECT current_database() AS db");
    if (!connected?.db.startsWith("clock_it")) throw new Error(`La app quedó conectada a ${connected?.db}, no a clock_it*: se aborta sin escribir.`);
    holder = new PrismaClient({ datasourceUrl: url });
    m = {
      runner: await import("./workShiftEvaluationRunner"),
      monitor: await import("./openShiftMonitor.service"),
      missing: await import("../time-entries/missingEntry.service"),
      inactivity: await import("../time-entries/attendanceInactivity.service"),
      obligation: await import("./workObligation.service"),
      timeEntries: (await import("../time-entries/timeEntries.service")).timeEntriesService,
      novelties: (await import("../novelties/novelties.service")).noveltiesService,
      noveltySchemas: await import("../novelties/novelties.schemas"),
      types: (await import("../novelty-types/noveltyTypes.service")).noveltyTypesService,
      typeSchemas: await import("../novelty-types/noveltyTypes.schemas"),
    };
    const tables = await prisma.$queryRawUnsafe<Array<{ name: string }>>(`SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`);
    await prisma.$executeRawUnsafe(`TRUNCATE TABLE ${tables.map((table) => `"${table.name}"`).join(", ")}`);

    for (const [key, role] of [["rrhh", "NIVEL_1_RRHH"], ["n2", "NIVEL_2_SUPERVISION"], ["n3", "NIVEL_3_CARGA_HORARIA"]] as const) {
      users[key] = await holder.user.create({ data: { name: key, email: `${key}@unscheduled.local`, passwordHash: "x", role } });
    }
    for (const code of ["GRANJAS", "OBRA"]) group[code] = (await holder.shiftGroup.create({ data: { code, name: code } })).id;
    await holder.userShiftGroupScope.create({ data: { userId: users.n2!.id, shiftGroupId: group.GRANJAS! } });
    await holder.userSupervisionAssignment.create({ data: { supervisorUserId: users.n2!.id, supervisedUserId: users.n3!.id } });
    normalConcept = (await holder.hourConcept.create({ data: { code: "HC-NORMAL", name: "Hora normal", kind: "NORMAL", systemRole: "NORMAL_BASE" } })).id;
    scheduled = (await holder.shiftTemplate.create({ data: { code: "GR-08", name: "Granja 08", startTime: "08:00", endTime: "16:00", expectedMinutes: 480, shiftGroupId: group.GRANJAS } })).id;
    const rule = await holder.doubleHourRule.create({ data: { name: "Feriados", recurrenceType: "FECHA", fromDate: day("2026-01-01"), multiplier: 2, kind: "FERIADO", reason: "it" } });
    await holder.specialHourRuleDate.create({ data: { ruleId: rule.id, date: day(HOLIDAY) } });

    server = createApp().listen(0);
    await new Promise((resolve) => server.once("listening", resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;

    const create = (code: string, controlsDailyAbsence: boolean) => api("rrhh", "POST", "/workforce/shift-templates", { code, name: `Granja ${code}`, scheduleType: "SIN_HORARIO_FIJO", controlsDailyAbsence, shiftGroupId: group.GRANJAS });
    const [first, second] = [await create("GR-CONTROL", true), await create("GR-LIBRE", false)];
    expect([first.status, second.status]).toEqual([201, 201]);
    controlled = first.data.id;
    free = second.data.id;
  }, 120_000);

  afterAll(async () => {
    await new Promise((resolve) => (server ? server.close(resolve) : resolve(null)));
    await holder?.$disconnect();
    await prisma?.$disconnect();
    delete (globalThis as { prisma?: unknown }).prisma;
  });

  it("la base: los turnos existentes son programados y las combinaciones inválidas se rechazan", async () => {
    expect(await holder.shiftTemplate.findUniqueOrThrow({ where: { id: scheduled } })).toMatchObject({ scheduleType: "PROGRAMADO", controlsDailyAbsence: false });
    expect(await holder.shiftTemplate.findUniqueOrThrow({ where: { id: controlled } })).toMatchObject({ startTime: null, endTime: null, expectedMinutes: null, minimumMinutesForCompliance: null, controlsDailyAbsence: true });
    for (const data of [
      { startTime: null, endTime: null },
      { startTime: "08:00", endTime: null },
      { startTime: "08:00", endTime: "16:00", controlsDailyAbsence: true },
      { scheduleType: "SIN_HORARIO_FIJO" as const, startTime: "00:00", endTime: "23:59" },
      { scheduleType: "SIN_HORARIO_FIJO" as const, startTime: null, endTime: null, expectedMinutes: 480 },
    ]) await expect(holder.shiftTemplate.create({ data: { code: "MAL", name: "Inválido", ...data } })).rejects.toThrow(/ShiftTemplate_schedule_type_check/);
  });

  it("edición: horas, cambio de tipo y reemplazo de horario rechazados", async () => {
    const path = `/workforce/shift-templates/${free}`;
    expect(await api("rrhh", "PATCH", path, { scheduleType: "PROGRAMADO", startTime: "08:00", endTime: "16:00" })).toMatchObject({ status: 409, code: "SHIFT_TEMPLATE_TYPE_IMMUTABLE" });
    expect(await api("rrhh", "PATCH", path, { startTime: "08:00" })).toMatchObject({ status: 400, code: "SHIFT_TEMPLATE_SCHEDULE_NOT_ALLOWED" });
    expect((await api("rrhh", "PATCH", path, { name: "Granja libre" })).status).toBe(200);
    expect((await api("rrhh", "POST", "/workforce/shift-templates", { code: "X-1", name: "Con horas", scheduleType: "SIN_HORARIO_FIJO", startTime: "00:00", endTime: "23:59" })).status).toBe(400);
    expect(await api("rrhh", "POST", `${path}/replace-schedule/preview`, { startTime: "08:00", endTime: "16:00", effectiveFrom: "2099-01-01", code: "GR-N", name: "Nuevo" })).toMatchObject({ status: 422, code: "SHIFT_TEMPLATE_UNSCHEDULED" });
  });

  it("permisos: Nivel 2 y 3 asignan sólo en su grupo y a sus legajos", async () => {
    // El Nivel 3 hereda grupo y legajos de quien lo supervisa.
    const own = { n2: await createEmployee("n2"), n3: await createEmployee("n2") };
    const foreign = await createEmployee();
    const other = await api("rrhh", "POST", "/workforce/shift-templates", { code: "OB-LIBRE", name: "Obra libre", scheduleType: "SIN_HORARIO_FIJO", shiftGroupId: group.OBRA });
    for (const user of ["n2", "n3"] as const) {
      expect((await assign(user, free, [own[user]])).status).toBeLessThan(300);
      expect((await assign(user, free, [foreign])).status).toBeGreaterThanOrEqual(403);
      expect((await assign(user, other.data.id, [own[user]])).status).toBeGreaterThanOrEqual(403);
      const visible = (await api(user, "GET", "/workforce/shift-templates")).data.map((item: { code: string }) => item.code);
      expect(visible).toContain("GR-LIBRE");
      expect(visible).not.toContain("OB-LIBRE");
    }
    expect(await holder.shiftAssignment.count({ where: { employeeId: foreign } })).toBe(0);
    expect((await api("n2", "PATCH", `/workforce/shift-templates/${other.data.id}`, { name: "Tomado" })).status).toBeGreaterThanOrEqual(403);
  });

  it("cambiar el código de un turno sin horario: Nivel 2 y 3 no alteran a legajos fuera de su alcance", async () => {
    const create = async (code: string, extra: object = { scheduleType: "SIN_HORARIO_FIJO" }) => (await api("rrhh", "POST", "/workforce/shift-templates", { code, name: `Granja ${code}`, shiftGroupId: group.GRANJAS, ...extra })).data.id as string;
    const rename = (user: string, id: string, code: string) => api(user, "PATCH", `/workforce/shift-templates/${id}`, { code });
    const codeOf = async (id: string) => (await holder.shiftTemplate.findUniqueOrThrow({ where: { id } })).code;
    const own = await createEmployee("n2");
    const foreign = await createEmployee();
    const foreignDisabled = await createEmployee();
    const [low, high, disabledOnly, ownOnly] = [await create("PR-10"), await create("PR-20"), await create("PR-30"), await create("PR-40")];
    const timed = await create("PR-50", { startTime: "08:00", endTime: "16:00", entryToleranceBeforeMinutes: 0, entryToleranceAfterMinutes: 0, exitToleranceBeforeMinutes: 0, exitToleranceAfterMinutes: 0 });
    for (const [template, employeeId] of [[low, foreign], [disabledOnly, foreignDisabled], [ownOnly, own], [timed, foreignDisabled]] as const) {
      expect((await assign("rrhh", template, [employeeId])).status).toBeLessThan(300);
    }
    await forceAssign(high, foreign);
    await holder.shiftAssignment.updateMany({ where: { shiftTemplateId: disabledOnly }, data: { status: "DESHABILITADO" } });

    for (const user of ["n2", "n3"] as const) {
      // Con PR-05 pasaría a regir `high` para un legajo ajeno.
      expect(await rename(user, high, "PR-05")).toMatchObject({ status: 403, code: "EMPLOYEE_SCOPE_FORBIDDEN" });
      expect(await rename(user, disabledOnly, "PR-06")).toMatchObject({ status: 403, code: "EMPLOYEE_SCOPE_FORBIDDEN" });
      // Sin legajos ajenos, o sin efecto operativo, sigue permitido.
      expect((await rename(user, ownOnly, `PR-4-${user}`)).status).toBe(200);
      expect((await rename(user, timed, `PR-5-${user}`)).status).toBe(200);
      expect((await api(user, "PATCH", `/workforce/shift-templates/${high}`, { code: "PR-20", name: `Nombre ${user}` })).status).toBe(200);
    }
    expect([await codeOf(high), await codeOf(disabledOnly)]).toEqual(["PR-20", "PR-30"]);
    const before = await enter(foreign, at(MONDAY, "09:00"));
    expect(await holder.workShift.findUniqueOrThrow({ where: { id: before } })).toMatchObject({ shiftTemplateId: low });

    // RRHH sí puede: rige desde la próxima entrada y la jornada previa no cambia.
    await exit(before, at(MONDAY, "12:00"));
    expect((await rename("rrhh", high, "PR-05")).status).toBe(200);
    const after = await enter(foreign, at(TUESDAY, "09:00"));
    expect(await holder.workShift.findUniqueOrThrow({ where: { id: after } })).toMatchObject({ shiftTemplateId: high });
    expect(await holder.workShift.findUniqueOrThrow({ where: { id: before } })).toMatchObject({ shiftTemplateId: low });
  });

  it("límites y estado de una plantilla con asignaciones deshabilitadas: mismo alcance y mismas fichadas pendientes", async () => {
    const tolerances = { entryToleranceBeforeMinutes: 0, entryToleranceAfterMinutes: 0, exitToleranceBeforeMinutes: 0, exitToleranceAfterMinutes: 0 };
    for (const [prefix, extra] of [["LT", { startTime: "08:00", endTime: "16:00", ...tolerances }], ["LU", { scheduleType: "SIN_HORARIO_FIJO" }]] as const) {
      const create = async (code: string) => (await api("rrhh", "POST", "/workforce/shift-templates", { code, name: `Límites ${code}`, shiftGroupId: group.GRANJAS, ...extra })).data.id as string;
      const [foreignTemplate, ownTemplate] = [await create(`${prefix}-AJENO`), await create(`${prefix}-PROPIO`)];
      const [foreign, own] = [await createEmployee(), await createEmployee("n2")];
      expect((await assign("rrhh", foreignTemplate, [foreign], [])).status).toBeLessThan(300);
      expect((await assign("rrhh", ownTemplate, [own], [])).status).toBeLessThan(300);
      await holder.shiftAssignment.updateMany({ where: { shiftTemplateId: { in: [foreignTemplate, ownTemplate] } }, data: { status: "DESHABILITADO" } });
      const patch = (user: string, id: string, body: object) => api(user, "PATCH", `/workforce/shift-templates/${id}`, body);

      for (const [user, limit] of [["n2", 900], ["n3", 960]] as const) {
        expect(await patch(user, foreignTemplate, { absoluteOpenShiftLimitMinutes: limit })).toMatchObject({ status: 403, code: "EMPLOYEE_SCOPE_FORBIDDEN" });
        expect(await patch(user, foreignTemplate, { status: "INACTIVO" })).toMatchObject({ status: 403, code: "EMPLOYEE_SCOPE_FORBIDDEN" });
        expect((await patch(user, foreignTemplate, { name: `Nombre ${user}` })).status).toBe(200);
        expect((await patch(user, ownTemplate, { absoluteOpenShiftLimitMinutes: limit })).status).toBe(200);
      }
      expect(await holder.shiftTemplate.findUniqueOrThrow({ where: { id: foreignTemplate } })).toMatchObject({ absoluteOpenShiftLimitMinutes: 1200, status: "ACTIVO" });

      // Ingreso todavía sin evaluar: ni RRHH cambia los límites que va a adoptar.
      const punch = await holder.attendancePunch.create({ data: { employeeId: foreign, type: "INGRESO", timestamp: at(MONDAY, "09:00") } });
      const shift = await holder.workShift.create({ data: { employeeId: foreign, hourConceptId: normalConcept, hourConceptName: "Hora normal", source: "KIOSK", status: "ABIERTO", startAt: at(MONDAY, "09:00") } });
      const job = await holder.clockPunchPostProcessJob.create({ data: { attendancePunchId: punch.id, workShiftId: shift.id, employeeId: foreign, kind: "ENTRY", payload: {} } });
      expect(await patch("rrhh", foreignTemplate, { absoluteOpenShiftLimitMinutes: 900 })).toMatchObject({ status: 409, code: "SHIFT_TEMPLATE_RULES_PENDING_PUNCHES" });
      await m.runner.evaluateShiftEntry(foreign, shift.id, at(MONDAY, "09:00"));
      await holder.clockPunchPostProcessJob.delete({ where: { id: job.id } });
      expect((await patch("rrhh", foreignTemplate, { absoluteOpenShiftLimitMinutes: 900 })).status).toBe(200);
      expect(await holder.workShift.findUniqueOrThrow({ where: { id: shift.id } })).toMatchObject({ shiftTemplateId: foreignTemplate, maxAllowedMinutes: 1200 });
    }
  });

  it("fichadas a cualquier hora: horas completas y ninguna alerta de horario", async () => {
    const employeeId = await worker(free);
    for (const [start, end, minutes] of [[at(MONDAY, "13:37"), at(MONDAY, "14:07"), 30], [at(TUESDAY, "22:30"), at(HOLIDAY, "02:30"), 240]] as const) {
      const shiftId = await enter(employeeId, start);
      await exit(shiftId, end);
      expect(await holder.workShift.findUniqueOrThrow({ where: { id: shiftId } })).toMatchObject({ shiftTemplateId: free, status: "PROCESADO", totalMinutes: minutes });
    }
    expect(await alertsOf(employeeId)).toEqual([]);
    const hours = await holder.timeEntry.aggregate({ where: { employeeId, hourConceptId: normalConcept }, _sum: { totalMinutes: true } });
    expect(hours._sum.totalMinutes).toBe(270);
  });

  it("olvido de salida: avisa a las 10 h del ingreso, una sola vez", async () => {
    const employeeId = await worker(free);
    await enter(employeeId, at(THURSDAY, "09:00"));
    await m.monitor.checkMissingOutRisk(at(THURSDAY, "18:55"));
    expect(await alertsOf(employeeId)).toEqual([]);
    await m.monitor.checkMissingOutRisk(at(THURSDAY, "19:05"));
    await m.monitor.checkMissingOutRisk(at(THURSDAY, "19:20"));
    expect(await alertsOf(employeeId)).toEqual(["POSIBLE_OLVIDO_SALIDA"]);
  });

  it("ausencia diaria: sólo con control, en día laboral y sin actividad; repetida y en paralelo, una sola fila", async () => {
    const absent = await worker(controlled);
    const present = await worker(controlled);
    const notControlled = await worker(free);
    const dayOff = await worker(controlled);
    const weekendOnly = await worker(controlled, [0, 6]);
    await holder.employeeDayOff.create({ data: { employeeId: dayOff, date: day(FRIDAY), kind: "DAY_OFF", status: "ACTIVO" } });
    await exit(await enter(present, at(FRIDAY, "20:00")), at(FRIDAY, "21:00"));

    await m.missing.checkMissingEntriesForElapsedDate(FRIDAY, at(SATURDAY, "03:00"));
    expect(await incidents(absent)).toEqual([]);
    await Promise.all([1, 2, 3].map(() => m.inactivity.detectAttendanceInactivity(FRIDAY)));
    await m.inactivity.detectAttendanceInactivity(FRIDAY);
    expect(await incidents(absent)).toEqual([expect.objectContaining({ status: "PENDIENTE", scheduledStartAt: null, operationalDate: day(FRIDAY) })]);
    for (const employeeId of [present, notControlled, dayOff, weekendOnly]) expect(await incidents(employeeId)).toEqual([]);

    // Pasar a un turno programado no borra el incidente: lo decide una persona.
    const [current] = await holder.shiftAssignment.findMany({ where: { employeeId: absent } });
    expect((await api("rrhh", "DELETE", `/shifts/assignments/${current!.id}`)).status).toBeLessThan(300);
    expect((await assign("rrhh", scheduled, [absent])).status).toBeLessThan(300);
    expect(await incidents(absent)).toHaveLength(1);
  });

  it("feriado con convocatoria expresa: nadie obligado sin convocatoria; el convocado, sólo por el día", async () => {
    const employeeId = await worker(free);
    expect((await m.obligation.resolveWorkObligationCandidates(HOLIDAY)).unscheduledWithDailyControl).toBeUndefined();
    const candidate = (await api("rrhh", "GET", `/shifts/holiday-work/candidates?date=${HOLIDAY}`)).data;
    const rows = (candidate.items ?? candidate) as Array<{ id: string; expectedSchedule: unknown }>;
    expect(rows.find((row) => row.id === employeeId)?.expectedSchedule).toMatchObject({ kind: "UNSCHEDULED", blocks: [] });
    expect((await api("rrhh", "PUT", "/shifts/holiday-work/assignments", { date: HOLIDAY, assignments: [{ employeeId, status: "ACTIVA", shiftTemplateId: free }] })).status).toBeGreaterThanOrEqual(400);
    expect((await api("rrhh", "PUT", "/shifts/holiday-work/assignments", { date: HOLIDAY, assignments: [{ employeeId, status: "ACTIVA" }] })).status).toBe(200);
    const result = await m.obligation.resolveWorkObligationCandidates(HOLIDAY);
    expect(result.candidates.some((item) => item.employeeId === employeeId)).toBe(false);
    expect(result.convokedWithoutSchedule).toContain(employeeId);
  });

  it("un solo turno sin horario fijo a la vez: alta, edición y rehabilitación", async () => {
    const employeeId = await worker(free);
    const post = (shiftTemplateId: string, effectiveFrom: string, weekdays = WEEKDAYS) => api("rrhh", "POST", "/shifts/assignments", { employeeIds: [employeeId], shiftTemplateId, effectiveFrom, weekdays });
    const conflict = { status: 409, code: "SHIFT_ASSIGNMENT_UNSCHEDULED_OVERLAP" };
    const refused = await post(controlled, "2026-12-01", [0, 6]);
    expect(refused).toMatchObject(conflict);
    expect(refused.message).toContain("GR-LIBRE");
    // Uno programado sí puede convivir: ese día manda su horario.
    expect((await post(scheduled, "2026-11-01", [1])).status).toBeLessThan(300);

    // Vigencias consecutivas: permitido; volver a superponerlas, no.
    const first = await holder.shiftAssignment.findFirstOrThrow({ where: { employeeId, shiftTemplateId: free } });
    const patch = (id: string, body: object) => api("rrhh", "PATCH", `/shifts/assignments/${id}`, body);
    expect((await patch(first.id, { effectiveTo: "2026-11-30" })).status).toBe(200);
    expect((await post(controlled, "2026-12-01")).status).toBeLessThan(300);
    expect(await patch(first.id, { effectiveTo: "2026-12-01" })).toMatchObject(conflict);
    expect(await patch(first.id, { effectiveTo: null })).toMatchObject(conflict);

    const second = await holder.shiftAssignment.findFirstOrThrow({ where: { employeeId, shiftTemplateId: controlled } });
    expect((await patch(second.id, { status: "DESHABILITADO" })).status).toBe(200);
    expect((await patch(first.id, { effectiveTo: null })).status).toBe(200);
    expect(await patch(second.id, { status: "HABILITADO" })).toMatchObject(conflict);
    expect(await post(controlled, "2026-12-01")).toMatchObject(conflict);
  });

  it("superposición simultánea: dos altas, o rehabilitar y alargar a la vez, dejan una sola", async () => {
    for (let round = 0; round < 5; round += 1) {
      const employeeId = await createEmployee();
      const results = await Promise.all([assign("rrhh", free, [employeeId]), assign("rrhh", controlled, [employeeId])]);
      expect(results.map((item) => item.status).sort()).toEqual([expect.any(Number), 409]);
      expect(await holder.shiftAssignment.count({ where: { employeeId } })).toBe(1);

      // La misma asignación, editada dos veces a la vez: ninguna combinación puede terminar superpuesta.
      const other = await createEmployee();
      const row = (shiftTemplateId: string, data: object) => holder.shiftAssignment.create({ data: { employeeId: other, shiftTemplateId, effectiveFrom: day("2026-11-01"), weekdays: [], ...data } });
      const closed = await row(free, { status: "DESHABILITADO", effectiveTo: day("2026-11-30") });
      await row(controlled, { status: "HABILITADO", effectiveFrom: day("2026-12-01") });
      await Promise.all([{ status: "HABILITADO" }, { effectiveTo: null }].map((body) => api("rrhh", "PATCH", `/shifts/assignments/${closed.id}`, body)));
      const final = await holder.shiftAssignment.findUniqueOrThrow({ where: { id: closed.id } });
      expect(final.status === "HABILITADO" && final.effectiveTo === null).toBe(false);
    }
  });

  it("superposición con un turno de otro grupo: Nivel 2 y 3 ven el conflicto sin el turno ajeno", async () => {
    const other = await api("rrhh", "POST", "/workforce/shift-templates", { code: "OB-SECRETO", name: "Obra reservada", scheduleType: "SIN_HORARIO_FIJO", shiftGroupId: group.OBRA });
    const employeeId = await createEmployee("n2");
    expect((await assign("rrhh", other.data.id, [employeeId])).status).toBeLessThan(300);
    for (const user of ["n2", "n3"]) {
      const refused = await assign(user, free, [employeeId]);
      expect(refused).toMatchObject({ status: 409, code: "SHIFT_ASSIGNMENT_UNSCHEDULED_OVERLAP" });
      expect(refused.message).toContain("otro turno sin horario fijo");
      expect(refused.message).not.toMatch(/OB-SECRETO|Obra reservada/);
    }
  });

  it("varias entradas y salidas el mismo día: se suman todos los períodos, sin alertas ni ausencia", async () => {
    const employeeId = await worker(controlled);
    for (const [start, end] of [["06:10", "09:40"], ["11:00", "12:15"], ["19:30", "21:00"]] as const) await exit(await enter(employeeId, at(FRIDAY, start)), at(FRIDAY, end));
    const shifts = await holder.workShift.findMany({ where: { employeeId }, orderBy: { startAt: "asc" } });
    expect(shifts.map((shift) => [shift.shiftTemplateId, shift.status, shift.totalMinutes])).toEqual([210, 75, 90].map((minutes) => [controlled, "PROCESADO", minutes]));
    expect((await holder.timeEntry.aggregate({ where: { employeeId, hourConceptId: normalConcept }, _sum: { totalMinutes: true } }))._sum.totalMinutes).toBe(375);
    expect(await alertsOf(employeeId)).toEqual([]);
    await m.inactivity.detectAttendanceInactivity(FRIDAY);
    expect(await incidents(employeeId)).toEqual([]);
  });

  it("datos inconsistentes: la ausencia diaria mira sólo el turno que rige", async () => {
    const create = async (code: string, controlsDailyAbsence: boolean) => (await api("rrhh", "POST", "/workforce/shift-templates", { code, name: code, scheduleType: "SIN_HORARIO_FIJO", controlsDailyAbsence, shiftGroupId: group.GRANJAS })).data.id as string;
    const [a, b, c] = [await create("IN-1", false), await create("IN-2", true), await create("IN-3", false)];
    const [free1, controlled2] = [await createEmployee(), await createEmployee()];
    for (const [template, employeeId] of [[b, free1], [a, free1], [c, controlled2], [b, controlled2]] as const) await forceAssign(template, employeeId);
    const controlledIds = (await m.obligation.resolveWorkObligationCandidates(FRIDAY)).unscheduledWithDailyControl ?? [];
    expect([controlledIds.includes(free1), controlledIds.includes(controlled2)]).toEqual([false, true]);
  });

  it("dos turnos sin horario fijo (dato inconsistente): los límites congelados no dependen del orden de asignación", async () => {
    const limits: unknown[] = [];
    for (const order of [[free, controlled], [controlled, free]]) {
      const employeeId = await createEmployee();
      for (const template of order) await forceAssign(template, employeeId);
      const shiftId = await enter(employeeId, at(THURSDAY, "09:00"));
      limits.push((await holder.workShift.findUniqueOrThrow({ where: { id: shiftId } })).shiftTemplateId);
    }
    expect(limits).toEqual([controlled, controlled]);
  });

  it("novedades: días laborales sin resolver y sin minutos; al pasar a un turno programado se recalculan", async () => {
    const employeeId = await worker(controlled);
    const type = await m.types.create(m.typeSchemas.createNoveltyTypeSchema.parse({ name: "Licencia", kind: "LICENCIA", coverageMode: "EXPECTED_SCHEDULE", coverageDayRule: "WORK_OBLIGATION", coverageAppliesSpecialHours: false, coverageCountsTowardTotal: true, realWorkCompatibility: "INCOMPATIBLE" }));
    await m.novelties.create(m.noveltySchemas.createNoveltySchema.parse({ employeeIds: [employeeId], noveltyTypeId: type.id, fromDate: FRIDAY, toDate: SATURDAY }), rrhh());
    const coverage = () => holder.noveltyDayCoverage.findMany({ where: { employeeId }, orderBy: { date: "asc" } });
    expect((await coverage()).map((row) => [row.outcome, row.expectedMinutes, row.baseMinutes, row.reviewStatus])).toEqual([["SCHEDULE_UNRESOLVED", null, 0, "PENDING"], ["NO_WORK_OBLIGATION", 0, 0, "NOT_REQUIRED"]]);
    await m.inactivity.detectAttendanceInactivity(FRIDAY);
    expect(await incidents(employeeId)).toEqual([]);

    const [current] = await holder.shiftAssignment.findMany({ where: { employeeId } });
    await api("rrhh", "DELETE", `/shifts/assignments/${current!.id}`);
    expect((await assign("rrhh", scheduled, [employeeId])).status).toBeLessThan(300);
    expect((await coverage())[0]).toMatchObject({ outcome: "COVERED", baseMinutes: 480 });
  });

  it("franco quitado con horario y rotación rechazan el turno", async () => {
    const rotation = await api("rrhh", "POST", "/shifts/rotations", { code: "ROT", name: "Rotación", shiftGroupId: group.GRANJAS, crews: [{ code: "A", name: "A", sortOrder: 0 }] });
    expect(rotation.status).toBe(201);
    const crewId = (await holder.shiftRotationCrew.findFirst({ where: { rotationId: rotation.data.id } }))?.id
      ?? (await holder.shiftRotationCrew.create({ data: { rotationId: rotation.data.id, code: "A", name: "A" } })).id;
    const days = [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ crewId, cycleWeekIndex: 0, weekday, kind: "SHIFT", blocks: [{ blockIndex: 0, shiftTemplateId: free }] }));
    const version = await api("rrhh", "POST", `/shifts/rotations/${rotation.data.id}/versions`, { cycleLengthWeeks: 1, anchorWeekStart: "2099-01-05", effectiveFrom: "2099-01-05", days });
    expect(version).toMatchObject({ status: 422, code: "ROTATION_TEMPLATE_UNSCHEDULED" });

    const employeeId = await createEmployee();
    const restored = await api("rrhh", "PUT", "/employee-day-offs", { date: FRIDAY, employees: [{ employeeId, dayOff: false, blocks: [{ shiftTemplateId: free }] }] });
    expect(restored).toMatchObject({ status: 422, code: "DAY_OFF_TEMPLATE_INVALID" });
  });

  it("cierre mensual: el turno no agrega bloqueos y las horas quedan cerradas", async () => {
    const employeeId = await worker(free);
    await exit(await enter(employeeId, at("2026-11-12", "10:00")), at("2026-11-12", "15:00"));
    const closed = await api("rrhh", "POST", "/workforce/closures/close", { period: "2026-11", employeeIds: [employeeId] });
    expect(closed.status).toBeLessThan(300);
    expect(await holder.monthlyTimeClosure.findFirstOrThrow({ where: { employeeId, period: "2026-11" } })).toBeTruthy();
    expect((await holder.timeEntry.aggregate({ where: { employeeId }, _sum: { totalMinutes: true } }))._sum.totalMinutes).toBe(300);
  });
});
