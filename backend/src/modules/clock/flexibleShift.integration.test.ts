/**
 * Evaluación flexible y diferida por grupo (docs/decisions/SMART_ATTENDANCE_NOTIFICATIONS.md §B)
 * contra PostgreSQL REAL: fichadas por la app (/clock/photo-punch), post-proceso durable, tick de
 * vencimientos y evaluador. El grupo, sus turnos y sus modalidades son datos de la prueba.
 *
 * Opt-in: FLEXIBLE_SHIFT_IT_DATABASE_URL=postgresql://localhost/clock_it_… propia. VACÍA la base.
 */
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { attendanceNotices } from "../workforce-management/attendanceNotices.fixture";

const url = process.env.FLEXIBLE_SHIFT_IT_DATABASE_URL;

vi.mock("../../shared/storage/neonObjectStorage.provider", async () => ({
  neonObjectStorageProvider: (await import("../../shared/testing/inMemoryObjectStorage")).inMemoryObjectStorage.provider,
}));

const PHOTO = `data:image/jpeg;base64,${Buffer.alloc(6000, 1).toString("base64")}`;
// Martes 10/11/2026: ni feriado ni fin de semana.
const D = "2026-11-10";
/** "07:00" de D; "+07:00" del día siguiente; "-23:00" del anterior. */
const at = (time: string) => new Date(+new Date(`${D}T${time.replace(/[+-]/, "")}:00-03:00`) + (time[0] === "+" ? 1 : time[0] === "-" ? -1 : 0) * 86_400_000);
const day = (dateKey: string) => new Date(`${dateKey}T00:00:00.000Z`);
const DUE = "+08:00"; // 23–07 termina 07:00 + 20 de tolerancia + 30 de margen = 07:50.

async function loadModules() {
  const [{ createApp }, { env }, { prisma }, worker, { timeEntriesRepository }, credentials, evaluation, missing, inactivity, monitor, modes, runner, dayLock, { workforceService }, timeEntries, maintenance] = await Promise.all([
    import("../../app"), import("../../config/env"), import("../../shared/prisma/client"), import("./clockPunchPostProcess.worker"),
    import("../time-entries/timeEntries.repository"), import("../../shared/security/clockDeviceCredentials"), import("../shifts/flexibleShiftEvaluation.service"),
    import("../time-entries/missingEntry.service"), import("../time-entries/attendanceInactivity.service"), import("../shifts/openShiftMonitor.service"),
    import("../shifts/shiftGroupEvaluationMode.service"),
    import("../shifts/workShiftEvaluationRunner"), import("../employee-day-offs/employeeDayLock"), import("../workforce-management/workforce.service"),
    import("../time-entries/timeEntries.service"), import("../time-entries/clockPunchMaintenance"),
  ]);
  return { createApp, env, prisma, worker, repo: timeEntriesRepository, credentials, evaluation, missing, inactivity, monitor, modes: modes.shiftGroupEvaluationModeService, runner, dayLock, workforce: workforceService, timeEntries, maintenance };
}

describe.skipIf(!url)("Evaluación flexible por grupo contra PostgreSQL local", () => {
  let m: Awaited<ReturnType<typeof loadModules>>;
  let holder: PrismaClient;
  let server: Server;
  let baseUrl: string;
  let device: { id: string; secret: string };
  let rrhh: string;
  let groupId: string;
  let normalGroupId: string;
  const template: Record<"M" | "T" | "N" | "ST" | "O", string> = { M: "", T: "", N: "", ST: "", O: "" };
  const person: Record<"rotation" | "fixed" | "normal" | "unscheduled", string> = { rotation: "", fixed: "", normal: "", unscheduled: "" };

  async function punch(employeeId: string, punchType: "IN" | "OUT", instant: Date, process = true, extra: object = {}) {
    vi.setSystemTime(instant);
    const response = await fetch(`${baseUrl}/clock/photo-punch`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `ClockDevice ${device.id}.${device.secret}` },
      body: JSON.stringify({ requestId: randomUUID(), employeeId, punchType, photo: PHOTO, faceValidationStatus: "VALID", faceDetectionScore: 0.97, ...extra }),
    });
    expect({ status: response.status, body: response.status === 201 ? null : await response.json() }).toEqual({ status: 201, body: null });
    if (process) await m.worker.drainClockPunchPostProcess({ employeeIds: [employeeId] });
  }
  /** Una jornada fichada; `to` null = sin salida. */
  async function work(employeeId: string, from: string, to: string | null) {
    await punch(employeeId, "IN", at(from));
    if (to) await punch(employeeId, "OUT", at(to));
  }
  const mode = (value: "NORMAL" | "FLEXIBLE_DIFERIDO", shadow = false, from = "2026-11-10", shiftGroupId = groupId) =>
    holder.shiftGroupEvaluationMode.create({ data: { shiftGroupId, mode: value, shadow, effectiveFrom: day(from) } });
  /** Lo real y, si algún grupo está en sombra, su comparación con lo tradicional dado por terminado hasta ayer. */
  const evaluateAt = async (now: Date) => {
    const total = await m.evaluation.runFlexibleShiftEvaluations(now);
    if (await holder.shiftGroupEvaluationMode.count({ where: { shadow: true } })) {
      const yesterday = new Date(+day(new Date(+now - 3 * 3_600_000).toISOString().slice(0, 10)) - 86_400_000);
      for (const key of ["attendance-inactivity-daily", "missing-entry-catchup"]) await holder.jobCheckpoint.upsert({ where: { key }, create: { key, lastProcessedDate: yesterday }, update: { lastProcessedDate: yesterday } });
      await m.evaluation.runFlexibleShadowEvaluations(now);
    }
    return total;
  };
  const evaluate = async (time = DUE) => { vi.setSystemTime(at(time)); return evaluateAt(at(time)); };
  const result = (employeeId: string, dateKey = D) => holder.flexibleShiftEvaluation.findFirst({ where: { employeeId, operationalDate: day(dateKey) }, orderBy: { shadow: "asc" } });
  const alerts = async (employeeId: string) => (await holder.shiftAlert.findMany({ where: { employeeId, status: "PENDIENTE" }, orderBy: { type: "asc" } })).map((row) => [row.type, row.differenceMinutes]);
  const notices = async (employeeId: string) => (await attendanceNotices(holder, { notification: { entityId: employeeId } }, rrhh)).map((row) => [row.title, row.operationalDate!.toISOString().slice(0, 10)]);
  const hours = async (employeeId: string) => ({
    shifts: (await holder.workShift.findMany({ where: { employeeId }, orderBy: { startAt: "asc" } })).map((row) => [row.startAt.toISOString(), row.endAt?.toISOString() ?? null, row.totalMinutes, row.status, row.shiftTemplateId, row.scheduledStartAt?.toISOString() ?? null]),
    entries: (await holder.timeEntry.findMany({ where: { employeeId }, orderBy: { date: "asc" } })).map((row) => [row.date.toISOString(), row.totalMinutes]),
    breakdowns: (await holder.hourConceptBreakdown.findMany({ where: { employeeId } })).length,
  });
  /** Los chequeos de siempre, tal como los corre el mantenimiento. */
  async function currentChecks(...times: string[]) {
    for (const time of times) {
      vi.setSystemTime(at(time));
      for (const item of (await m.repo.expireOpenWorkShifts(at(time))).items) await m.timeEntries.notifyMissingExit(item.employeeId, item.workShiftId, item.startAt);
      await m.monitor.checkMissingOutRisk(at(time));
      await m.missing.checkMissingExpectedEntries(at(time));
    }
  }

  async function seed() {
    const tables = await holder.$queryRawUnsafe<Array<{ name: string }>>(`SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`);
    await holder.$executeRawUnsafe(`TRUNCATE TABLE ${tables.map((table) => `"${table.name}"`).join(", ")}`);
    await holder.hourConcept.create({ data: { code: "HC-NORMAL", name: "Hora normal", kind: "NORMAL", systemRole: "NORMAL_BASE" } });
    rrhh = (await holder.user.create({ data: { name: "RRHH IT", email: "rrhh-flex@example.com", passwordHash: "x", role: "NIVEL_1_RRHH" } })).id;
    groupId = (await holder.shiftGroup.create({ data: { code: "GF", name: "Grupo flexible" } })).id;
    normalGroupId = (await holder.shiftGroup.create({ data: { code: "GN", name: "Grupo normal" } })).id;
    const schedule = (code: string, startTime: string, endTime: string, shiftGroupId: string, extra: object = {}) => holder.shiftTemplate.create({ data: { code, name: code, startTime, endTime, crossesMidnight: endTime <= startTime, expectedMinutes: 480, entryToleranceBeforeMinutes: 10, entryToleranceAfterMinutes: 10, exitToleranceBeforeMinutes: 20, exitToleranceAfterMinutes: 20, shiftGroupId, ...extra } });
    template.M = (await schedule("M", "07:00", "15:00", groupId)).id;
    template.T = (await schedule("T", "15:00", "23:00", groupId)).id;
    template.N = (await schedule("N", "23:00", "07:00", groupId)).id;
    template.O = (await schedule("O", "07:00", "15:00", normalGroupId)).id;
    template.ST = (await holder.shiftTemplate.create({ data: { code: "ST", name: "Sin horario", scheduleType: "SIN_HORARIO_FIJO", absoluteOpenShiftLimitMinutes: 600, shiftGroupId: groupId, entryToleranceBeforeMinutes: 0, entryToleranceAfterMinutes: 0, exitToleranceBeforeMinutes: 0, exitToleranceAfterMinutes: 0 } })).id;
    await holder.shiftTemplateVersion.updateMany({ data: { validFrom: day("2026-01-01") } });
    for (const [index, key] of (Object.keys(person) as Array<keyof typeof person>).entries()) {
      person[key] = (await holder.employee.create({ data: { legajo: `FX-${index + 1}`, cuil: `20-7${index}`, dni: `7${index}`, firstName: "Prueba", lastName: key } })).id;
    }
    for (const [key, code] of [["fixed", "M"], ["normal", "O"], ["unscheduled", "ST"]] as const) {
      await holder.shiftAssignment.create({ data: { employeeId: person[key], shiftTemplateId: template[code], effectiveFrom: day("2026-11-01") } });
    }
    const rotation = await holder.shiftRotation.create({ data: { code: "RF", name: "Rotación", shiftGroupId: groupId } });
    const version = await holder.shiftRotationVersion.create({ data: { rotationId: rotation.id, cycleLengthWeeks: 1, anchorWeekStart: day("2026-11-02"), effectiveFrom: day("2026-11-02") } });
    const crew = await holder.shiftRotationCrew.create({ data: { rotationId: rotation.id, code: "A", name: "A" } });
    for (let weekday = 0; weekday < 7; weekday += 1) {
      const rotationDay = await holder.shiftRotationDay.create({ data: { versionId: version.id, crewId: crew.id, cycleWeekIndex: 0, weekday, kind: "SHIFT" } });
      await holder.shiftRotationBlock.create({ data: { dayId: rotationDay.id, blockIndex: 0, shiftTemplateId: template.M } });
    }
    await holder.shiftRotationCrewMember.create({ data: { crewId: crew.id, employeeId: person.rotation, effectiveFrom: day("2026-11-02") } });
    const secret = m.credentials.generateClockDeviceSecret();
    const created = await holder.clockDevice.create({ data: { name: "TEST FLEX", status: "ACTIVE", tokenHash: m.credentials.hashClockDeviceSecret(secret), activatedAt: new Date(), lastSeenAt: new Date() } });
    device = { id: created.id, secret };
  }

  beforeAll(async () => {
    const parsed = new URL(url!);
    if (!["localhost", "127.0.0.1"].includes(parsed.hostname) || !parsed.pathname.slice(1).startsWith("clock_it")) throw new Error("FLEXIBLE_SHIFT_IT_DATABASE_URL debe ser localhost/clock_it*.");
    process.env.DATABASE_URL = url;
    delete (globalThis as { prisma?: unknown }).prisma;
    m = await loadModules();
    const [connected] = await m.prisma.$queryRawUnsafe<Array<{ db: string }>>("SELECT current_database() AS db");
    if (!connected?.db.startsWith("clock_it")) throw new Error(`La app quedó conectada a ${connected?.db}: se aborta sin escribir.`);
    holder = new PrismaClient({ datasourceUrl: url });
    m.env.PUNCH_PHOTO_STORAGE_PROVIDER = "neon_object_storage";
    m.env.CLOCK_PUNCH_COOLDOWN_SECONDS = 60;
    server = m.createApp().listen(0);
    await new Promise<void>((resolve) => server.once("listening", () => resolve()));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}${m.env.API_PREFIX}`;
    vi.useFakeTimers({ toFake: ["Date"] });
  }, 60_000);

  beforeEach(async () => {
    vi.setSystemTime(at("05:00"));
    await seed();
  }, 60_000);

  afterAll(async () => {
    vi.useRealTimers();
    m?.worker.stopClockPunchPostProcessWorker();
    await new Promise<void>((resolve) => server?.close(() => resolve()));
    await m?.prisma.$disconnect();
    await holder?.$disconnect();
    delete (globalThis as { prisma?: unknown }).prisma;
  });

  describe.each(["rotation", "fixed"] as const)("FLEXIBLE_DIFERIDO, programado 07–15 (%s)", (who) => {
    beforeEach(() => mode("FLEXIBLE_DIFERIDO"));

    it.each<[string, string, string, string, unknown[], string[]]>([
      ["07–15", "07:00", "15:00", "TURNO_PROGRAMADO", [], []],
      ["15–23", "15:00", "23:00", "TURNO_ALTERNATIVO", [], []],
      ["14:50–23 (dentro del horario de la mañana)", "14:50", "23:00", "TURNO_ALTERNATIVO", [], []],
      ["23–07", "23:00", "+07:00", "TURNO_ALTERNATIVO", [], []],
      ["08–15", "08:00", "15:00", "PROGRAMADO_INCOMPLETO", [["INGRESO_TARDE", 60]], ["Ingreso fuera de tolerancia"]],
      ["16–23", "16:00", "23:00", "ALTERNATIVO_INCOMPLETO", [["POSIBLE_INGRESO_TARDE", 60]], ["Posible llegada tarde"]],
      ["15–22", "15:00", "22:00", "ALTERNATIVO_INCOMPLETO", [["POSIBLE_SALIDA_ANTICIPADA", 60]], ["Posible salida anticipada"]],
      ["16–22", "16:00", "22:00", "ALTERNATIVO_INCOMPLETO", [["POSIBLE_INGRESO_TARDE", 60], ["POSIBLE_SALIDA_ANTICIPADA", 60]], ["Posible llegada tarde", "Posible salida anticipada"]],
      ["10–18", "10:00", "18:00", "HORARIO_NO_IDENTIFICADO", [["HORARIO_NO_IDENTIFICADO", 480]], ["Horario no identificado"]],
    ])("%s", async (_name, from, to, outcome, expectedAlerts, expectedTitles) => {
      await currentChecks("07:11");
      await work(person[who], from, to);
      await currentChecks("+00:30");
      await m.inactivity.detectAttendanceInactivity(D);
      // Nada se avisa ni se registra como incidencia antes de terminar la jornada.
      expect(await alerts(person[who])).toEqual([]);
      expect(await notices(person[who])).toEqual([]);

      await evaluate();
      expect(await result(person[who])).toMatchObject({ outcome, shadow: false, scheduledShift: { code: "M", startTime: "07:00" } });
      expect(await alerts(person[who])).toEqual(expect.arrayContaining(expectedAlerts));
      expect(await alerts(person[who])).toHaveLength(expectedAlerts.length);
      expect((await notices(person[who])).sort()).toEqual(expectedTitles.map((title) => [title, D]).sort());
      // Todas las incidencias de la jornada, en una sola notificación.
      expect(await holder.systemNotification.count({ where: { recipientUserId: rrhh, entityId: person[who] } })).toBe(expectedTitles.length ? 1 : 0);
      expect(await holder.attendanceInactivityIncident.count()).toBeLessThanOrEqual(3); // sólo de otros legajos
      expect(await holder.attendanceInactivityIncident.count({ where: { employeeId: person[who] } })).toBe(0);
    });

    it("sin fichadas: una posible ausencia, recién al terminar todos los turnos", async () => {
      await currentChecks("07:11", "12:00", "+00:30");
      await evaluate("+07:30");
      expect(await holder.attendanceInactivityIncident.count({ where: { employeeId: person[who] } })).toBe(0);
      await evaluate();
      await evaluate("+08:01");
      await m.missing.checkMissingEntriesForElapsedDate(D, at("+08:02"));
      await m.inactivity.detectAttendanceInactivity(D);
      expect(await notices(person[who])).toEqual([["Posible ausencia", D]]);
      expect(await holder.attendanceInactivityIncident.count({ where: { employeeId: person[who], operationalDate: day(D) } })).toBe(1);
    });

    it("horas, jornadas y grilla idénticas a NORMAL; el turno programado no se reescribe", async () => {
      await work(person[who], "10:00", "18:00");
      await evaluate();
      const flexible = await hours(person[who]);
      expect(flexible.shifts[0]!.slice(0, 4)).toEqual([at("10:00").toISOString(), at("18:00").toISOString(), 480, "PROCESADO"]);
      await holder.shiftGroupEvaluationMode.deleteMany();
      await holder.$executeRawUnsafe(`TRUNCATE TABLE "WorkShift", "TimeEntry", "AttendancePunch", "ClockPunchAttempt", "ClockPunchPostProcessJob", "HourConceptBreakdown", "ShiftAlert", "FlexibleShiftEvaluation" CASCADE`);
      await work(person[who], "10:00", "18:00");
      expect(await hours(person[who])).toEqual(flexible);
    });
  });

  it("grupo NORMAL: sin intervención aunque otro grupo sea flexible (tardanza y falta de ingreso inmediatas)", async () => {
    await mode("FLEXIBLE_DIFERIDO");
    await currentChecks("07:11");
    expect(await notices(person.normal)).toEqual([["Falta de ingreso", D]]);
    await work(person.normal, "08:00", "14:00");
    expect((await alerts(person.normal)).map(([type]) => type)).toEqual(["INGRESO_TARDE", "SALIDA_ANTICIPADA"]);
    expect(await holder.systemNotification.count({ where: { entityId: person.normal, recipientUserId: rrhh } })).toBe(1);
    await evaluate();
    expect(await result(person.normal)).toBeNull();
  });

  it("los avisos muestran la duración en horas y minutos; la alerta conserva los minutos", async () => {
    await mode("FLEXIBLE_DIFERIDO");
    await work(person.fixed, "08:15", "15:00");
    await work(person.rotation, "16:00", "22:10");
    await evaluate();
    const messages = async (employeeId: string) => (await attendanceNotices(holder, { notification: { entityId: employeeId } }, rrhh)).map((row) => row.message).join(" | ");
    expect(await messages(person.fixed)).toContain("1 h 15 min después del inicio");
    expect(await alerts(person.fixed)).toEqual([["INGRESO_TARDE", 75]]);
    expect(await messages(person.rotation)).toMatch(/la tardanza sería de 1 h\..*se habría ido 50 min antes del fin\./);
  });

  describe("salida cerca del turno siguiente de la rotación (sexta revisión)", () => {
    // D: tarde 15–23. D+1: mañana 07–15. Salir cerca de las 07:00 exige confirmarlo en el fichador.
    beforeEach(async () => {
      await holder.shiftRotationBlock.updateMany({ where: { day: { weekday: 2 } }, data: { shiftTemplateId: template.T } });
    });
    async function leaveConfirming(from: string, to: string) {
      await punch(person.rotation, "IN", at(from));
      const open = await holder.workShift.findFirstOrThrow({ where: { employeeId: person.rotation, status: "ABIERTO" } });
      await punch(person.rotation, "OUT", at(to), true, { exitConfirmation: { openShiftId: open.id, nextBlockKey: `${person.rotation}|${at("+07:00").toISOString()}` } });
      const payload = (await holder.clockPunchPostProcessJob.findFirstOrThrow({ where: { workShiftId: open.id, kind: "EXIT" } })).payload;
      expect(payload).toMatchObject({ rotationExit: { confirmed: true } });
    }
    const messages = async () => (await attendanceNotices(holder, { notification: { entityId: person.rotation } }, rrhh)).map((row) => row.message);

    it("alternativo completo (noche 23–07): ninguna alerta, ni al salir ni después", async () => {
      await mode("FLEXIBLE_DIFERIDO");
      await leaveConfirming("22:50", "+07:00");
      expect(await alerts(person.rotation)).toEqual([]);
      expect(await notices(person.rotation)).toEqual([]);
      await evaluate();
      expect(await result(person.rotation)).toMatchObject({ outcome: "TURNO_ALTERNATIVO", scheduledShift: { code: "T" }, detectedShift: { code: "N" } });
      expect(await notices(person.rotation)).toEqual([]);
    });

    it("alternativo terminado con su tolerancia vencida: posible olvido respecto de ESE turno, nunca salida tardía", async () => {
      await mode("FLEXIBLE_DIFERIDO");
      await leaveConfirming("22:50", "+07:40");
      expect(await alerts(person.rotation)).toEqual([["POSIBLE_OLVIDO_SALIDA", 40]]);
      expect(await messages()).toEqual([expect.stringMatching(/07:40, cerca de su turno de las 07:00, y confirmó .*ingresado a las 22:50: por la entrada podría ser el turno de las 23:00 a las 07:00, que ya había terminado/)]);
    });

    it("turno original, salida recién al otro día: un único aviso de posible olvido con su contexto, antes y después de evaluar", async () => {
      await mode("FLEXIBLE_DIFERIDO");
      await leaveConfirming("15:00", "+06:55");
      const expected = [["Posible olvido de salida", D]];
      expect(await alerts(person.rotation)).toEqual([["POSIBLE_OLVIDO_SALIDA", 475]]);
      expect(await notices(person.rotation)).toEqual(expected);
      expect(await messages()).toEqual([expect.stringContaining("Revisá si corresponde a una jornada extendida o a un olvido de salida.")]);
      await evaluate();
      expect(await result(person.rotation)).toMatchObject({ outcome: "TURNO_PROGRAMADO" });
      expect(await notices(person.rotation)).toEqual(expected);
    });

    it("jornada extendida: un único aviso, con el contexto; el posible olvido queda registrado sin segundo aviso", async () => {
      await holder.shiftTemplate.update({ where: { id: template.T }, data: { maximumInformativeMinutes: 600 } });
      await mode("FLEXIBLE_DIFERIDO");
      await leaveConfirming("15:00", "+06:55");
      expect((await alerts(person.rotation)).map(([type]) => type).sort()).toEqual(["JORNADA_EXTENDIDA", "POSIBLE_OLVIDO_SALIDA"]);
      expect(await notices(person.rotation)).toEqual([["Jornada extendida", D]]);
      expect(await messages()).toEqual([expect.stringContaining("olvido de salida")]);
    });

    it("posible olvido que una persona ya revisó con la jornada abierta: la salida no lo reabre ni avisa otra vez", async () => {
      await holder.shiftTemplate.update({ where: { id: template.T }, data: { missingOutAlertAfterMinutes: 30 } });
      await mode("FLEXIBLE_DIFERIDO");
      await punch(person.rotation, "IN", at("15:00"));
      const open = await holder.workShift.findFirstOrThrow({ where: { employeeId: person.rotation } });
      await m.runner.createShiftAlert({ employeeId: person.rotation, workShiftId: open.id, type: "POSIBLE_OLVIDO_SALIDA", actualAt: at("23:45") });
      await holder.shiftAlert.updateMany({ data: { status: "DESCARTADA", resolvedAt: at("23:50"), resolutionNote: "Revisada" } });
      const revision = async () => (await holder.systemNotification.findFirstOrThrow({ where: { entityId: person.rotation, recipientUserId: rrhh } })).revision;
      const before = await revision();
      await punch(person.rotation, "OUT", at("+06:55"), true, { exitConfirmation: { openShiftId: open.id, nextBlockKey: `${person.rotation}|${at("+07:00").toISOString()}` } });
      expect(await holder.shiftAlert.findFirstOrThrow({ where: { type: "POSIBLE_OLVIDO_SALIDA" } })).toMatchObject({ status: "DESCARTADA", resolutionNote: "Revisada" });
      expect(await holder.shiftAlert.count({ where: { type: "SALIDA_TARDIA" } })).toBe(0);
      expect(await revision()).toBe(before);
    });

    it("posible olvido todavía pendiente al salir: sigue pendiente, sin un segundo aviso", async () => {
      await mode("FLEXIBLE_DIFERIDO");
      await punch(person.rotation, "IN", at("15:00"));
      const open = await holder.workShift.findFirstOrThrow({ where: { employeeId: person.rotation } });
      await m.runner.createShiftAlert({ employeeId: person.rotation, workShiftId: open.id, type: "POSIBLE_OLVIDO_SALIDA", actualAt: at("23:45") });
      await punch(person.rotation, "OUT", at("+06:55"), true, { exitConfirmation: { openShiftId: open.id, nextBlockKey: `${person.rotation}|${at("+07:00").toISOString()}` } });
      expect(await holder.shiftAlert.findFirstOrThrow({ where: { type: "POSIBLE_OLVIDO_SALIDA" } })).toMatchObject({ status: "PENDIENTE", resolvedAt: null, resolutionNote: null });
      expect(await notices(person.rotation)).toEqual([["Posible olvido de salida", D]]);
      expect((await holder.systemNotification.findFirstOrThrow({ where: { entityId: person.rotation, recipientUserId: rrhh } })).revision).toBe(1);
    });

    it("salida tardía que no cae cerca de otro turno: sin alerta inmediata (la modalidad no informa salidas tardías)", async () => {
      await mode("FLEXIBLE_DIFERIDO");
      await work(person.rotation, "15:00", "+00:30");
      await evaluate();
      expect(await notices(person.rotation)).toEqual([]);
    });

    it("sin salida y con ingreso al turno siguiente: la falta de salida se avisa como siempre, una vez", async () => {
      await mode("FLEXIBLE_DIFERIDO");
      await punch(person.rotation, "IN", at("15:00"));
      await punch(person.rotation, "IN", at("+07:00"));
      expect((await holder.workShift.findMany({ orderBy: { startAt: "asc" } })).map((row) => row.status)).toEqual(["FALTA_SALIDA", "ABIERTO"]);
      expect(await notices(person.rotation)).toEqual([["Falta registrar la salida", D]]);
      await evaluate();
      expect(await notices(person.rotation)).toEqual([["Falta registrar la salida", D]]);
    });

    it.each([["NORMAL", false], ["sombra", true]] as const)("%s: la salida tardía inmediata, exactamente como siempre", async (_name, shadow) => {
      if (shadow) await mode("NORMAL", true);
      await leaveConfirming("22:50", "+07:00");
      expect(await alerts(person.rotation)).toEqual([["INGRESO_TARDE", 470], ["SALIDA_TARDIA", 480]]);
      expect((await notices(person.rotation)).map(([title]) => title)).toEqual(expect.arrayContaining(["Salida fuera de tolerancia"]));
      expect((await messages()).join()).toContain("Registró la salida a las 07:00 del turno de las 15:00 a las 23:00, cerca de su turno de las 07:00, y confirmó en el fichador");
      if (shadow) {
        await evaluate();
        expect(await alerts(person.rotation)).toEqual([["INGRESO_TARDE", 470], ["SALIDA_TARDIA", 480]]);
      }
    });
  });

  it("sin horario fijo: nunca es candidato ni genera una falsa ausencia", async () => {
    await mode("FLEXIBLE_DIFERIDO");
    await work(person.unscheduled, "10:00", "16:00");
    await evaluate();
    expect(await result(person.unscheduled)).toBeNull();
    expect(await alerts(person.unscheduled)).toEqual([]);
    expect(await holder.attendanceInactivityIncident.count({ where: { employeeId: person.unscheduled } })).toBe(0);
    expect(JSON.stringify(await holder.flexibleShiftEvaluation.findMany())).not.toContain('"ST"');
  });

  it("sombra: registra y compara; las alertas y avisos actuales son exactamente los de NORMAL", async () => {
    const scenario = async () => {
      await currentChecks("07:11");
      await work(person.rotation, "15:00", "23:00");
      await work(person.fixed, "08:00", "15:00");
      await evaluate();
      const summary = { alerts: [await alerts(person.rotation), await alerts(person.fixed)], notices: [await notices(person.rotation), await notices(person.fixed)] };
      return summary;
    };
    const normal = await scenario();
    expect(await holder.flexibleShiftEvaluation.count()).toBe(0);
    vi.setSystemTime(at("05:00"));
    await seed();
    await mode("NORMAL", true);
    expect(await scenario()).toEqual(normal);
    expect(await result(person.rotation)).toMatchObject({ shadow: true, outcome: "TURNO_ALTERNATIVO", findings: [], currentFindings: ["FALTA_REGISTRADA"] });
    expect(await result(person.fixed)).toMatchObject({ shadow: true, outcome: "PROGRAMADO_INCOMPLETO", currentFindings: expect.arrayContaining(["INGRESO_TARDE"]) });
    const report = await m.modes.evaluations(groupId, { dateFrom: D, dateTo: D, page: 1, take: 50 });
    expect(report.summary).toEqual({ total: 2, outcomes: { TURNO_ALTERNATIVO: 1, PROGRAMADO_INCOMPLETO: 1 }, comparison: { bothNotify: 1, onlyCurrent: 1, onlyFlexible: 0, noneNotifies: 0 } });
  });

  describe("sombra: se compara recién cuando lo tradicional terminó (séptima revisión)", { timeout: 30_000 }, () => {
    const NEXT = "2026-11-11";
    const later = (time: string, days: number) => new Date(+at(time) + days * 86_400_000);
    /** El tick de mantenimiento completo, tal como corre en el servidor. */
    const tick = async (now: Date) => { vi.setSystemTime(now); await m.maintenance.maintainClockPunchAttempts(); };
    const checkpoints = (dateKey: string) => holder.jobCheckpoint.createMany({ data: ["attendance-inactivity-daily", "missing-entry-catchup"].map((key) => ({ key, lastProcessedDate: day(dateKey) })) });
    const shadows = async (employeeId: string) => (await holder.flexibleShiftEvaluation.findMany({ where: { employeeId, shadow: true }, orderBy: { operationalDate: "asc" } })).map((row) => [row.operationalDate.toISOString().slice(0, 10), row.outcome, row.currentFindings]);
    const absent = (dateKey: string) => [dateKey, "SIN_FICHADAS", ["FALTA_REGISTRADA"]];
    let spies: Array<{ mockRestore: () => void }>;
    beforeEach(async () => {
      spies = (["error", "warn", "info"] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => undefined));
      await checkpoints("2026-11-09");
      await mode("NORMAL", true);
    });
    afterEach(() => spies.forEach((spy) => spy.mockRestore()));

    it("servidor detenido más de un día: la ausencia recuperada en el mismo tick cuenta como aviso de siempre", async () => {
      await tick(later("08:00", 2));
      expect(await shadows(person.fixed)).toEqual([absent(D), absent(NEXT)]);
      expect(await shadows(person.rotation)).toEqual([absent(D), absent(NEXT)]);
      const report = await m.modes.evaluations(groupId, { dateFrom: D, dateTo: NEXT, page: 1, take: 50 });
      expect(report.summary.comparison).toEqual({ bothNotify: 4, onlyCurrent: 0, onlyFlexible: 0, noneNotifies: 0 });
    });

    it("recuperación parcial (tope de fechas por tick): sólo compara las fechas ya recuperadas", async () => {
      const limits = { missing: m.env.MISSING_ENTRY_MAX_CATCHUP_DATES, inactivity: m.env.ATTENDANCE_INACTIVITY_MAX_CATCHUP_DATES };
      Object.assign(m.env, { MISSING_ENTRY_MAX_CATCHUP_DATES: 1, ATTENDANCE_INACTIVITY_MAX_CATCHUP_DATES: 2 });
      try {
        await tick(later("08:00", 2));
        expect(await shadows(person.fixed)).toEqual([absent(D)]);
        await tick(later("08:01", 2));
        expect(await shadows(person.fixed)).toEqual([absent(D), absent(NEXT)]);
      } finally {
        Object.assign(m.env, { MISSING_ENTRY_MAX_CATCHUP_DATES: limits.missing, ATTENDANCE_INACTIVITY_MAX_CATCHUP_DATES: limits.inactivity });
      }
    });

    it("recuperación que falla: no registra ninguna comparación ni la da por hecha; al recuperarse, la completa", async () => {
      await holder.$executeRawUnsafe(`ALTER TABLE "AttendanceInactivityIncident" ADD CONSTRAINT it_catchup CHECK (false) NOT VALID`);
      try {
        await tick(later("08:00", 2));
        expect(await holder.flexibleShiftEvaluation.count()).toBe(0);
      } finally {
        await holder.$executeRawUnsafe(`ALTER TABLE "AttendanceInactivityIncident" DROP CONSTRAINT it_catchup`);
      }
      await tick(later("08:01", 2));
      expect(await shadows(person.fixed)).toEqual([absent(D), absent(NEXT)]);
    });

    it("fichada cuyas alertas todavía no se procesaron: espera, sin gastar intentos", async () => {
      await punch(person.fixed, "IN", at("08:00"), false);
      await punch(person.fixed, "OUT", at("15:00"), false);
      await tick(at("+08:00"));
      expect(await result(person.fixed)).toBeNull();
      expect(await shadows(person.rotation)).toEqual([absent(D)]);
      expect(await holder.flexibleEvaluationRetry.findMany()).toEqual([expect.objectContaining({ employeeId: person.fixed, shadow: true, reason: "EN_CURSO", attemptCount: 0 })]);
      await m.worker.drainClockPunchPostProcess({ employeeIds: [person.fixed] });
      await tick(at("+08:02"));
      expect(await shadows(person.fixed)).toEqual([[D, "PROGRAMADO_INCOMPLETO", ["INGRESO_TARDE"]]]);
      expect(await holder.flexibleEvaluationRetry.count()).toBe(0);
    });

    it("post-proceso agotado: no se registra la comparación; queda como error reintentable", async () => {
      await punch(person.fixed, "IN", at("08:00"), false);
      await punch(person.fixed, "OUT", at("15:00"), false);
      await holder.clockPunchPostProcessJob.updateMany({ data: { status: "FAILED" } });
      await tick(at("+08:00"));
      expect(await result(person.fixed)).toBeNull();
      expect(await holder.flexibleEvaluationRetry.findMany()).toEqual([expect.objectContaining({ employeeId: person.fixed, shadow: true, reason: "ERROR", lastErrorCode: "CLOCK_POSTPROCESS_FAILED", attemptCount: 1 })]);
    });

    it("sin puntos de control tradicionales todavía (primer arranque): espera", async () => {
      await holder.jobCheckpoint.deleteMany();
      await m.evaluation.runFlexibleShadowEvaluations(at("+08:00"));
      expect(await holder.flexibleShiftEvaluation.count()).toBe(0);
    });

    it("varias instancias recuperando y comparando a la vez: una comparación por fecha, siempre con la ausencia tradicional", async () => {
      const now = later("08:00", 2);
      vi.setSystemTime(now);
      const [{ runAttendanceInactivityCatchUp }, { runMissingEntryCatchUp }] = await Promise.all([import("../time-entries/attendanceInactivityScheduler"), import("../time-entries/missingEntryScheduler")]);
      await Promise.all([
        ...Array.from({ length: 3 }, () => m.evaluation.runFlexibleShadowEvaluations(now)),
        ...Array.from({ length: 2 }, async () => { await runAttendanceInactivityCatchUp(now); await runMissingEntryCatchUp(now); await m.evaluation.runFlexibleShadowEvaluations(now); }),
      ]);
      await tick(later("08:01", 2));
      expect(await shadows(person.fixed)).toEqual([absent(D), absent(NEXT)]);
      expect(await shadows(person.rotation)).toEqual([absent(D), absent(NEXT)]);
      expect(await holder.flexibleEvaluationRetry.count()).toBe(0);
    });

    it("la recuperación pendiente de un grupo en sombra no demora la evaluación real de otro", async () => {
      await holder.shiftGroupEvaluationMode.deleteMany();
      await mode("FLEXIBLE_DIFERIDO");
      await mode("NORMAL", true, D, normalGroupId);
      await holder.jobCheckpoint.deleteMany();
      await m.evaluation.runFlexibleShiftEvaluations(at("+08:00"));
      await m.evaluation.runFlexibleShadowEvaluations(at("+08:00"));
      expect(await result(person.fixed)).toMatchObject({ shadow: false, outcome: "SIN_FICHADAS" });
      expect(await result(person.normal)).toBeNull();
    });
  });

  describe("sombra: una comparación hecha no se reescribe (octava revisión)", { timeout: 30_000 }, () => {
    const rows = () => holder.flexibleShiftEvaluation.findMany({ where: { shadow: true }, orderBy: [{ operationalDate: "asc" }, { employeeId: "asc" }] });
    const comparison = async () => (await m.modes.evaluations(groupId, { dateFrom: D, dateTo: D, page: 1, take: 50 })).summary;
    const manualHours = async () => {
      const concept = await holder.hourConcept.findFirstOrThrow();
      await holder.timeEntry.create({ data: { employeeId: person.fixed, hourConceptId: concept.id, date: day(D), period: "2026-11", day: 10, hours: 8, totalMinutes: 480 } });
    };
    const lateShift = (from: string, to: string) => holder.workShift.create({ data: { employeeId: person.fixed, startAt: at(from), endAt: at(to), totalMinutes: (+at(to) - +at(from)) / 60_000, status: "PROCESADO" } });
    beforeEach(async () => {
      await mode("NORMAL", true);
      await currentChecks("+08:00");
      await evaluate();
    });

    it.each<[string, () => Promise<unknown>]>([
      ["horas manuales", manualHours],
      ["fichada tardía del turno programado", () => lateShift("07:00", "15:00")],
      ["fichada tardía de otro turno, incompleta", () => lateShift("16:00", "23:00")],
      ["fichada tardía nocturna", () => lateShift("23:00", "+07:00")],
    ])("%s después de comparar: la fila y los indicadores quedan como estaban", async (_name, change) => {
      const [original, summary] = [await rows(), await comparison()];
      expect(original.map((row) => row.outcome)).toEqual(["SIN_FICHADAS", "SIN_FICHADAS"]);
      vi.setSystemTime(at("+08:01"));
      await change();
      await evaluate("+08:02");
      await evaluate("+09:00");
      expect((await rows()).filter((row) => row.operationalDate.getTime() === day(D).getTime())).toEqual(original);
      expect(await comparison()).toEqual(summary);
      expect(await holder.flexibleEvaluationRetry.count()).toBe(0);
    });

    it("reintentos (de la persona y de la fecha completa) con la comparación ya hecha: se cierran sin tocarla", async () => {
      const original = await rows();
      const { flexibleEvaluationRetryRepository: retries } = await import("../shifts/flexibleEvaluationRetry.repository");
      vi.setSystemTime(at("+08:01"));
      await manualHours();
      await retries.record(D, [{ employeeId: person.fixed, shiftGroupId: groupId, reason: "ERROR", error: new Error() }, { employeeId: null, shiftGroupId: null, reason: "ERROR", error: new Error() }], at("+08:01"), true);
      vi.setSystemTime(at("+09:00"));
      await Promise.all(Array.from({ length: 3 }, () => evaluateAt(at("+09:00"))));
      expect(await rows()).toEqual(original);
      expect(await holder.flexibleEvaluationRetry.count()).toBe(0);
    });
  });

  describe("sin salida no se afirma qué turno se hizo (séptima revisión)", () => {
    const lateMessage = async (employeeId: string) => (await attendanceNotices(holder, { title: "Posible llegada tarde", notification: { entityId: employeeId } }, rrhh)).map((row) => row.message);
    beforeEach(() => mode("FLEXIBLE_DIFERIDO"));

    it.each<[string, string, string, string]>([
      ["tarde", "16:00", "+12:10", "Ingresó a las 16:00 y falta registrar la salida. Por la entrada podría ser el turno T (15:00 a 23:00), pero no se puede confirmar que lo haya trabajado; tenía programado M (07:00 a 15:00). Si fuera ese turno, la tardanza sería de 1 h."],
      ["noche", "+00:15", "+20:30", "Ingresó a las 00:15 y falta registrar la salida. Por la entrada podría ser el turno N (23:00 a 07:00), pero no se puede confirmar que lo haya trabajado; tenía programado M (07:00 a 15:00). Si fuera ese turno, la tardanza sería de 1 h 15 min."],
    ])("alternativo (%s) sin salida: hipótesis, falta de salida y tardanza posible; sin horas ni salida inventadas", async (_name, from, due, expected) => {
      await work(person.fixed, from, null);
      await currentChecks(due);
      await evaluate(due);
      expect(await result(person.fixed)).toMatchObject({ outcome: "SALIDA_FALTANTE" });
      expect(await lateMessage(person.fixed)).toEqual([expected]);
      expect((await notices(person.fixed)).map(([title]) => title).sort()).toEqual(["Falta registrar la salida", "Posible llegada tarde"]);
      expect(await holder.workShift.findFirstOrThrow({ where: { employeeId: person.fixed } })).toMatchObject({ status: "FALTA_SALIDA", endAt: null, totalMinutes: 0 });
    });

    it("programado sin salida: ídem, respecto de su turno", async () => {
      await work(person.fixed, "07:50", null);
      await currentChecks("+04:00");
      await evaluate();
      expect(await lateMessage(person.fixed)).toEqual(["Ingresó a las 07:50 y falta registrar la salida. Su turno programado es M (07:00 a 15:00), pero no se puede confirmar que lo haya trabajado. Si fue ese turno, la tardanza sería de 50 min."]);
    });

    it("varias sesiones, la última sin salida: tampoco afirma el turno", async () => {
      await work(person.fixed, "16:00", "18:00");
      await work(person.fixed, "19:00", null);
      await currentChecks("+15:10");
      await evaluate("+15:11");
      expect(await result(person.fixed)).toMatchObject({ outcome: "SALIDA_FALTANTE" });
      expect(await lateMessage(person.fixed)).toEqual([expect.stringMatching(/^Ingresó a las 16:00 y falta registrar una salida de la jornada\. Por la entrada podría ser el turno T .*no se puede confirmar/)]);
    });

    it("alternativo con salida, incompleto: turno probable, no confirmado", async () => {
      await work(person.fixed, "16:00", "23:00");
      await evaluate();
      expect(await lateMessage(person.fixed)).toEqual(["Ingresó a las 16:00. Por el horario trabajado, el turno más probable es T (15:00 a 23:00); tenía programado M (07:00 a 15:00). Si fuera ese turno, la tardanza sería de 1 h."]);
    });
  });

  it("jornada en curso al llegar la hora: se espera; al cerrarse se evalúa una vez", async () => {
    await mode("FLEXIBLE_DIFERIDO");
    await work(person.fixed, "23:00", null);
    expect(await evaluate()).toMatchObject({ postponed: 1 });
    expect(await result(person.fixed)).toBeNull();
    await punch(person.fixed, "OUT", at("+08:30"));
    await evaluate("+08:31");
    expect(await result(person.fixed)).toMatchObject({ outcome: "TURNO_ALTERNATIVO", detectedShift: { code: "N" } });
    expect(await notices(person.fixed)).toEqual([]);
  });

  it("falta de salida: vence como siempre, sin horas ni salida inventadas; no afirma tardanza ni ausencia", async () => {
    await mode("FLEXIBLE_DIFERIDO");
    await work(person.fixed, "15:00", null);
    await currentChecks("+10:59");
    expect((await holder.workShift.findFirstOrThrow({ where: { employeeId: person.fixed } })).status).toBe("ABIERTO");
    await currentChecks("+11:01");
    expect(await holder.workShift.findFirstOrThrow({ where: { employeeId: person.fixed } })).toMatchObject({ status: "FALTA_SALIDA", endAt: null, totalMinutes: 0 });
    await evaluate("+11:02");
    expect(await result(person.fixed)).toMatchObject({ outcome: "SALIDA_FALTANTE", findings: [] });
  });

  it("régimen que sólo alerta: la jornada sigue abierta y la evaluación no espera indefinidamente", async () => {
    await mode("FLEXIBLE_DIFERIDO");
    const regime = await holder.workRegime.create({ data: { code: "AO", name: "Sólo alerta", kind: "TURNO_OBLIGATORIO", openShiftOverflowAction: "ALERT_ONLY" } });
    await holder.employeeWorkRegime.create({ data: { employeeId: person.fixed, workRegimeId: regime.id, effectiveFrom: day("2026-11-01") } });
    await work(person.fixed, "15:00", null);
    await currentChecks("+11:20");
    expect(await evaluate("+11:21")).toMatchObject({ postponed: 1 });
    await evaluate("+11:31");
    expect(await result(person.fixed)).toMatchObject({ outcome: "SALIDA_FALTANTE" });
    expect((await holder.workShift.findFirstOrThrow({ where: { employeeId: person.fixed } })).status).toBe("ABIERTO");
  });

  it("turno mal asociado con límite corto: no vence antes que el turno posible; en horario conserva su límite", async () => {
    await holder.shiftTemplate.update({ where: { id: template.M }, data: { absoluteOpenShiftLimitMinutes: 540, missingOutAlertAfterMinutes: 30 } });
    await holder.shiftTemplateVersion.deleteMany({ where: { templateId: template.M, validFrom: { gt: day("2026-06-01") } } });
    await holder.shiftTemplateVersion.updateMany({ where: { templateId: template.M }, data: { absoluteOpenShiftLimitMinutes: 540 } });
    await mode("FLEXIBLE_DIFERIDO");
    const limit = async (employeeId: string) => (await holder.workShift.findFirstOrThrow({ where: { employeeId } })).maxAllowedMinutes;
    await work(person.rotation, "07:05", null);
    expect(await limit(person.rotation)).toBe(540);
    await work(person.fixed, "14:50", null);
    expect(await limit(person.fixed)).toBe(1200);
    await currentChecks("+00:10"); // 9 h 20 min abierta: con 540 ya habría vencido.
    expect((await holder.workShift.findFirstOrThrow({ where: { employeeId: person.fixed } })).status).toBe("ABIERTO");
    expect(await alerts(person.fixed)).toEqual([]);
  });

  it("dos evaluadores a la vez y reintentos: una evaluación, una alerta, un aviso", async () => {
    await mode("FLEXIBLE_DIFERIDO");
    await work(person.fixed, "16:00", "22:00");
    vi.setSystemTime(at(DUE));
    await Promise.all(Array.from({ length: 4 }, () => m.evaluation.runFlexibleShiftEvaluations(at(DUE))));
    await evaluate("+08:05");
    expect(await holder.flexibleShiftEvaluation.count({ where: { employeeId: person.fixed } })).toBe(1);
    expect(await alerts(person.fixed)).toHaveLength(2);
    expect(await holder.systemNotification.findMany({ where: { entityId: person.fixed, recipientUserId: rrhh } })).toEqual([expect.objectContaining({ revision: 2 })]);
    expect(await notices(person.rotation)).toEqual([["Posible ausencia", D]]);
  });

  it("un fallo al avisar revierte todo y el próximo tick lo completa", async () => {
    await mode("FLEXIBLE_DIFERIDO");
    await work(person.fixed, "16:00", "23:00");
    await holder.$executeRawUnsafe(`ALTER TABLE "SystemNotificationIncident" ADD CONSTRAINT it_fail CHECK (false) NOT VALID`);
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(await evaluate()).toMatchObject({ evaluated: 0, failed: 2 });
    errors.mockRestore();
    await holder.$executeRawUnsafe(`ALTER TABLE "SystemNotificationIncident" DROP CONSTRAINT it_fail`);
    expect(await holder.flexibleShiftEvaluation.count()).toBe(0);
    expect(await alerts(person.fixed)).toEqual([]);
    expect(await evaluate("+08:01")).toMatchObject({ evaluated: 2, failed: 0 });
    expect(await notices(person.fixed)).toEqual([["Posible llegada tarde", D]]);
  });

  it("turno agregado después: rige desde su vigencia, no reinterpreta la jornada anterior", async () => {
    await mode("FLEXIBLE_DIFERIDO");
    await work(person.fixed, "09:00", "14:00");
    const added = await holder.shiftTemplate.create({ data: { code: "M9", name: "M9", startTime: "09:00", endTime: "14:00", expectedMinutes: 300, shiftGroupId: groupId } });
    await holder.shiftTemplateVersion.updateMany({ where: { templateId: added.id }, data: { validFrom: day("2026-11-11") } });
    await evaluate();
    expect((await result(person.fixed))!.outcome).toBe("PROGRAMADO_INCOMPLETO");
    await work(person.fixed, "+09:00", "+14:00");
    vi.setSystemTime(at("+23:59"));
    await m.evaluation.runFlexibleShiftEvaluations(new Date(+at("+08:00") + 86_400_000));
    expect(await result(person.fixed, "2026-11-11")).toMatchObject({ outcome: "TURNO_ALTERNATIVO", detectedShift: { code: "M9" } });
  });

  it("volver a NORMAL: la fecha nueva se evalúa como siempre y la historia queda", async () => {
    await mode("FLEXIBLE_DIFERIDO");
    await mode("NORMAL", false, "2026-11-11");
    await work(person.fixed, "16:00", "23:00");
    await evaluate();
    await work(person.fixed, "+08:00", "+15:00");
    expect((await alerts(person.fixed)).map(([type]) => type).sort()).toEqual(["INGRESO_TARDE", "POSIBLE_INGRESO_TARDE"]);
    expect(await result(person.fixed)).toMatchObject({ outcome: "ALTERNATIVO_INCOMPLETO" });
    expect((await notices(person.fixed)).map(([, date]) => date).sort()).toEqual([D, "2026-11-11"]);
  });

  it("franco, novedad u horas manuales: no es una ausencia", async () => {
    await mode("FLEXIBLE_DIFERIDO");
    await holder.employeeDayOff.create({ data: { employeeId: person.fixed, date: day(D) } });
    const type = await holder.noveltyType.create({ data: { code: "LIC", name: "Licencia", uiColor: "blue", kind: "LICENCIA", status: "ACTIVO" } });
    await holder.novelty.create({ data: { employeeId: person.rotation, noveltyTypeId: type.id, fromDate: day(D), status: "APROBADO" } });
    await evaluate();
    expect(await holder.attendanceInactivityIncident.count({ where: { employeeId: { in: [person.fixed, person.rotation] } } })).toBe(0);
    expect(await result(person.rotation)).toMatchObject({ outcome: "NOVEDAD" });

    await seed();
    await mode("FLEXIBLE_DIFERIDO");
    const concept = await holder.hourConcept.findFirstOrThrow();
    await holder.timeEntry.create({ data: { employeeId: person.fixed, hourConceptId: concept.id, date: day(D), period: "2026-11", day: 10, hours: 8, totalMinutes: 480 } });
    await evaluate();
    expect(await result(person.fixed)).toMatchObject({ outcome: "HORAS_MANUALES" });
    expect(await notices(person.fixed)).toEqual([]);
  });

  it("corrección manual de una jornada vencida antes de evaluar: se evalúa con el horario corregido", async () => {
    await mode("FLEXIBLE_DIFERIDO");
    await work(person.fixed, "15:00", null);
    const shift = await holder.workShift.findFirstOrThrow({ where: { employeeId: person.fixed } });
    await holder.workShift.update({ where: { id: shift.id }, data: { status: "CERRADO_MANUAL", endAt: at("23:00"), totalMinutes: 480 } });
    await evaluate();
    expect(await result(person.fixed)).toMatchObject({ outcome: "TURNO_ALTERNATIVO" });
  });

  // Regresiones de la revisión adversarial (SMART_ATTENDANCE_NOTIFICATIONS.md §B.10).
  describe("concurrencia de la ausencia", () => {
    beforeEach(() => mode("FLEXIBLE_DIFERIDO"));
    const absences = (employeeId: string, status?: "PENDIENTE") => holder.attendanceInactivityIncident.count({ where: { employeeId, ...(status ? { status } : {}) } });
    const manualHours = async (db: Pick<PrismaClient, "timeEntry"> = holder) => {
      const concept = await holder.hourConcept.findFirstOrThrow();
      await db.timeEntry.create({ data: { employeeId: person.fixed, hourConceptId: concept.id, date: day(D), period: "2026-11", day: 10, hours: 8, totalMinutes: 480 } });
    };
    const lateShift = (from: string, to: string, db: Pick<PrismaClient, "workShift"> = holder) => db.workShift.create({ data: { employeeId: person.fixed, startAt: at(from), endAt: at(to), totalMinutes: (+at(to) - +at(from)) / 60_000, status: "PROCESADO" } });
    const waitForBlockedLock = async () => {
      for (let attempt = 0; attempt < 200; attempt += 1) {
        const [row] = await holder.$queryRawUnsafe<[{ n: number }]>(`SELECT count(*)::int AS n FROM pg_locks l JOIN pg_database d ON d.oid = l.database WHERE d.datname = current_database() AND l.locktype = 'advisory' AND NOT l.granted`);
        if (row.n) return;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      throw new Error("El evaluador no llegó a esperar el bloqueo.");
    };

    it.each<[string, string, (tx: PrismaClient) => Promise<unknown>]>([
      ["carga manual", "HORAS_MANUALES", (tx) => manualHours(tx)],
      ["jornada registrada", "TURNO_ALTERNATIVO", (tx) => lateShift("15:00", "23:00", tx)],
      ["franco", "FRANCO", (tx) => tx.employeeDayOff.create({ data: { employeeId: person.fixed, date: day(D) } })],
    ])("%s confirmada entre la lectura y el bloqueo: no hay ausencia", async (_name, outcome, write) => {
      vi.setSystemTime(at(DUE));
      let evaluating!: Promise<unknown>;
      await holder.$transaction(async (tx) => {
        await m.dayLock.lockEmployeeDays(tx as never, [{ employeeId: person.fixed, dateKey: D }]);
        evaluating = m.evaluation.runFlexibleShiftEvaluations(at(DUE));
        void evaluating.catch(() => undefined);
        await waitForBlockedLock();
        await write(tx as never);
      }, { timeout: 15_000 });
      await evaluating;
      expect(await result(person.fixed)).toMatchObject({ outcome });
      expect(await absences(person.fixed)).toBe(0);
      expect(await notices(person.fixed)).toEqual([]);
      // La ausencia válida de otra persona no se pierde.
      expect(await notices(person.rotation)).toEqual([["Posible ausencia", D]]);
    });

    it("fichada de ingreso en curso: se pospone, y al confirmarse se evalúa con ella", async () => {
      vi.setSystemTime(at(DUE));
      const attempt = await holder.clockPunchAttempt.create({ data: { requestId: randomUUID(), employeeId: person.fixed, punchType: "INGRESO", requestHash: "x", startedAt: at(DUE) } });
      expect(await evaluate()).toMatchObject({ postponed: 1 });
      expect(await result(person.fixed)).toBeNull();
      await holder.$transaction([lateShift("15:00", "23:00") as never, holder.clockPunchAttempt.update({ where: { id: attempt.id }, data: { status: "COMPLETED" } })]);
      await evaluate("+08:01");
      expect(await result(person.fixed)).toMatchObject({ outcome: "TURNO_ALTERNATIVO" });
      expect(await absences(person.fixed)).toBe(0);
    });

    it("salida real, franco de otra persona y varios evaluadores a la vez: sin deadlocks, ausencias falsas ni duplicados", async () => {
      const deadlocks = async () => (await holder.$queryRawUnsafe<[{ n: number }]>("SELECT deadlocks::int AS n FROM pg_stat_database WHERE datname = current_database()"))[0].n;
      const before = await deadlocks();
      await punch(person.fixed, "IN", at("23:00"));
      vi.setSystemTime(at(DUE));
      const evaluators = Array.from({ length: 4 }, () => m.evaluation.runFlexibleShiftEvaluations(at(DUE)));
      await Promise.all([...evaluators, punch(person.fixed, "OUT", at(DUE)), holder.$transaction(async (tx) => {
        await m.dayLock.lockEmployeeDays(tx as never, [{ employeeId: person.rotation, dateKey: D }]);
        await tx.employeeDayOff.create({ data: { employeeId: person.rotation, date: day(D) } });
      })]);
      await evaluate("+08:30");
      expect(await deadlocks()).toBe(before);
      expect(await result(person.fixed)).toMatchObject({ outcome: "TURNO_ALTERNATIVO" });
      expect(await absences(person.fixed)).toBe(0);
      expect(await holder.flexibleShiftEvaluation.count({ where: { employeeId: person.fixed, operationalDate: day(D) } })).toBe(1);
      expect(await absences(person.rotation)).toBeLessThanOrEqual(1);
    });

    it("horas manuales cargadas después de evaluar: la ausencia se corrige una sola vez", async () => {
      await evaluate();
      expect(await absences(person.fixed, "PENDIENTE")).toBe(1);
      await manualHours();
      await Promise.all(Array.from({ length: 3 }, () => m.evaluation.runFlexibleShiftEvaluations(at(DUE))));
      await evaluate("+08:02");
      expect(await result(person.fixed)).toMatchObject({ outcome: "HORAS_MANUALES", findings: [] });
      expect(await absences(person.fixed, "PENDIENTE")).toBe(0);
      expect(await absences(person.fixed)).toBe(1); // resuelta, no borrada
      expect(await absences(person.rotation, "PENDIENTE")).toBe(1);
    });

    it("jornada que aparece después de evaluar: resuelve la ausencia y avisa lo que corresponde, sin duplicar", async () => {
      await evaluate();
      await lateShift("16:00", "23:00");
      await evaluate("+08:01");
      await evaluate("+08:02");
      expect(await result(person.fixed)).toMatchObject({ outcome: "ALTERNATIVO_INCOMPLETO" });
      expect(await absences(person.fixed, "PENDIENTE")).toBe(0);
      expect(await alerts(person.fixed)).toEqual([["POSIBLE_INGRESO_TARDE", 60]]);
      expect((await notices(person.fixed)).map(([title]) => title).sort()).toEqual(["Posible ausencia", "Posible llegada tarde"]);
    });

    it("ausencia ya revisada por una persona: no se modifica", async () => {
      await evaluate();
      await holder.attendanceInactivityIncident.updateMany({ where: { employeeId: person.fixed }, data: { status: "DESCARTADA", reviewedByUserId: rrhh, reviewNote: "Revisada" } });
      await manualHours();
      await evaluate("+08:01");
      expect(await holder.attendanceInactivityIncident.findFirst({ where: { employeeId: person.fixed } })).toMatchObject({ status: "DESCARTADA", reviewNote: "Revisada" });
    });
  });

  describe("versión del turno vigente en la fecha", () => {
    const LATER = [["cambio de horario", { startTime: "05:00", endTime: "13:00" }], ["desactivación", { status: "INACTIVO" as const }], ["cambio de grupo", {}]] as const;
    beforeEach(() => mode("FLEXIBLE_DIFERIDO"));
    const change = async (name: string, id: string, data: object) => holder.shiftTemplate.update({ where: { id }, data: name === "cambio de grupo" ? { shiftGroupId: normalGroupId } : data });

    it.each(LATER)("%s durante una jornada nocturna, turno fijo: se evalúa con las reglas de su fecha", async (name, data) => {
      await holder.shiftAssignment.updateMany({ where: { employeeId: person.fixed }, data: { shiftTemplateId: template.N } });
      await punch(person.fixed, "IN", at("23:00"));
      await change(name, template.N, data);
      await punch(person.fixed, "OUT", at("+07:00"));
      await evaluate();
      expect(await result(person.fixed)).toMatchObject({ outcome: "TURNO_PROGRAMADO", scheduledShift: { code: "N", startTime: "23:00" } });
      expect(await alerts(person.fixed)).toEqual([]);
      expect(await notices(person.fixed)).toEqual([]);
    });

    it.each(LATER)("%s antes de evaluar: no elimina la obligación pendiente (fijo y rotación)", async (name, data) => {
      await change(name, template.M, data);
      await currentChecks("07:11", "+00:30");
      expect(await notices(person.fixed)).toEqual([]);
      await evaluate();
      for (const who of [person.fixed, person.rotation]) {
        expect(await result(who)).toMatchObject({ outcome: "SIN_FICHADAS", scheduledShift: { code: "M", startTime: "07:00" } });
        expect(await notices(who)).toEqual([["Posible ausencia", D]]);
      }
    });

    it("convocatoria a un feriado con su propio turno: rige ese turno, con las reglas de la fecha", async () => {
      const rule = await holder.doubleHourRule.create({ data: { name: "Feriado IT", recurrenceType: "FECHA", fromDate: day(D), toDate: day(D), multiplier: 2, kind: "FERIADO", reason: "it" } });
      await holder.specialHourRuleDate.create({ data: { ruleId: rule.id, date: day(D) } as never });
      for (const employeeId of [person.fixed, person.rotation]) await holder.holidayWorkAssignment.create({ data: { employeeId, date: day(D), shiftTemplateId: template.T } });
      await work(person.fixed, "15:00", "23:00");
      await work(person.rotation, "16:00", "23:00");
      await holder.shiftTemplate.update({ where: { id: template.T }, data: { startTime: "17:00", endTime: "01:00", crossesMidnight: true } });
      await evaluate();
      expect(await result(person.fixed)).toMatchObject({ outcome: "TURNO_PROGRAMADO", scheduledShift: { code: "T", startTime: "15:00" } });
      expect(await alerts(person.rotation)).toEqual([["INGRESO_TARDE", 60]]);
    });

    it("la app impide reescribir o eliminar un turno que ya rigió", async () => {
      const actor = { user: { id: rrhh, role: "NIVEL_1_RRHH" }, scope: { all: true } } as never;
      await expect(m.workforce.removeShiftTemplate(template.M, actor)).rejects.toMatchObject({ statusCode: 409 });
      await expect(m.workforce.updateShiftTemplate(template.M, { startTime: "06:00" }, actor)).rejects.toMatchObject({ statusCode: 409 });
    });
  });

  describe("cada fichada pertenece a una sola jornada", () => {
    const MON = "2026-11-09";
    let early: string; // 01–09, otro grupo
    const monday = (time: string) => new Date(+at(time) - 86_400_000);
    const sessionsOf = async (dateKey: string) => ((await result(person.fixed, dateKey))?.sessions ?? []) as Array<{ id: string }>;
    const evaluateBoth = async () => { vi.setSystemTime(at("+08:00")); await m.evaluation.runFlexibleShiftEvaluations(monday("+08:00")); await evaluate("+08:00"); };

    async function changeGroup(mondayTemplate: string, tuesdayMode: "NORMAL" | "FLEXIBLE_DIFERIDO") {
      const other = await holder.shiftGroup.create({ data: { code: "GB", name: "Grupo B" } });
      early = (await holder.shiftTemplate.create({ data: { code: "B1", name: "B1", startTime: "01:00", endTime: "09:00", expectedMinutes: 480, entryToleranceBeforeMinutes: 40, entryToleranceAfterMinutes: 10, exitToleranceBeforeMinutes: 20, exitToleranceAfterMinutes: 20, shiftGroupId: other.id } })).id;
      await holder.shiftTemplateVersion.updateMany({ where: { templateId: early }, data: { validFrom: day("2026-01-01") } });
      await mode("FLEXIBLE_DIFERIDO", false, MON);
      await mode(tuesdayMode, false, MON, other.id);
      await holder.shiftAssignment.deleteMany({ where: { employeeId: person.fixed } });
      await holder.shiftAssignment.create({ data: { employeeId: person.fixed, shiftTemplateId: mondayTemplate, effectiveFrom: day(MON), effectiveTo: day(MON) } });
      await holder.shiftAssignment.create({ data: { employeeId: person.fixed, shiftTemplateId: early, effectiveFrom: day(D) } });
    }

    it("lunes 23–07 en un grupo y martes 01–09 en otro, entrada martes 00:30: justifica sólo el martes", async () => {
      await changeGroup(template.N, "FLEXIBLE_DIFERIDO");
      await work(person.fixed, "00:30", "09:00");
      await evaluateBoth();
      expect(await result(person.fixed, D)).toMatchObject({ outcome: "TURNO_PROGRAMADO", scheduledShift: { code: "B1" } });
      expect(await result(person.fixed, MON)).toMatchObject({ outcome: "SIN_FICHADAS", scheduledShift: { code: "N" } });
      expect(await notices(person.fixed)).toEqual([["Posible ausencia", MON]]);
    });

    it("trabaja sólo la noche del lunes: justifica sólo el lunes", async () => {
      await changeGroup(template.N, "FLEXIBLE_DIFERIDO");
      await punch(person.fixed, "IN", monday("23:00"));
      await punch(person.fixed, "OUT", at("07:00"));
      await evaluateBoth();
      expect(await result(person.fixed, MON)).toMatchObject({ outcome: "TURNO_PROGRAMADO" });
      expect(await result(person.fixed, D)).toMatchObject({ outcome: "SIN_FICHADAS" });
    });

    it("dos jornadas, una por grupo: cada una en su fecha, sin repetirse", async () => {
      await changeGroup(template.T, "FLEXIBLE_DIFERIDO");
      await punch(person.fixed, "IN", monday("15:00"));
      await punch(person.fixed, "OUT", monday("23:00"));
      await work(person.fixed, "00:55", "09:00");
      await evaluateBoth();
      const [first, second] = [await sessionsOf(MON), await sessionsOf(D)];
      expect([first.length, second.length]).toEqual([1, 1]);
      expect(first[0]!.id).not.toBe(second[0]!.id);
      expect(await notices(person.fixed)).toEqual([]);
    });

    it("el martes está en un grupo NORMAL: la entrada es del martes, con avisos inmediatos, y el lunes queda ausente", async () => {
      await changeGroup(template.N, "NORMAL");
      await work(person.fixed, "01:20", "09:00");
      expect((await alerts(person.fixed)).map(([type]) => type)).toEqual(["INGRESO_TARDE"]);
      await evaluateBoth();
      expect(await result(person.fixed, D)).toBeNull();
      expect(await result(person.fixed, MON)).toMatchObject({ outcome: "SIN_FICHADAS" });
    });

    it("varias fichadas de una misma noche, con regreso cerca del turno siguiente: una sola jornada", async () => {
      await mode("FLEXIBLE_DIFERIDO");
      await holder.shiftAssignment.updateMany({ where: { employeeId: person.fixed }, data: { shiftTemplateId: template.N } });
      await work(person.fixed, "23:00", "+04:00");
      await work(person.fixed, "+05:00", "+07:00");
      await evaluate("+08:00");
      expect(await result(person.fixed)).toMatchObject({ outcome: "TURNO_PROGRAMADO" });
      expect(await sessionsOf(D)).toHaveLength(2);
      vi.setSystemTime(new Date(+at("+08:00") + 86_400_000));
      await m.evaluation.runFlexibleShiftEvaluations(new Date(+at("+08:00") + 86_400_000));
      expect(await result(person.fixed, "2026-11-11")).toMatchObject({ outcome: "SIN_FICHADAS" });
    });

    it("día con varios bloques después de un día flexible: sus fichadas no justifican el día anterior", async () => {
      await mode("FLEXIBLE_DIFERIDO", false, MON);
      const tuesday = await holder.shiftRotationDay.findFirstOrThrow({ where: { weekday: 2 } });
      const mondayDay = await holder.shiftRotationDay.findFirstOrThrow({ where: { weekday: 1 } });
      await holder.shiftRotationBlock.updateMany({ where: { dayId: mondayDay.id }, data: { shiftTemplateId: template.N } });
      await holder.shiftRotationBlock.create({ data: { dayId: tuesday.id, blockIndex: 1, shiftTemplateId: template.T } });
      await work(person.rotation, "07:02", "15:00");
      await work(person.rotation, "15:02", "23:00");
      await evaluateBoth();
      expect(await result(person.rotation, D)).toBeNull();
      expect(await result(person.rotation, MON)).toMatchObject({ outcome: "SIN_FICHADAS", sessions: [] });
    });

    // Quinta revisión (SMART_ATTENDANCE_NOTIFICATIONS.md §B.15).
    const incidents = async (employeeId: string) => (await holder.attendanceInactivityIncident.findMany({ where: { employeeId }, orderBy: { operationalDate: "asc" } })).map((row) => [row.operationalDate.toISOString().slice(0, 10), row.status]);
    const pinned = async (employeeId: string) => (await holder.workShift.findMany({ where: { employeeId }, include: { attendanceDate: true }, orderBy: { startAt: "asc" } })).map((row) => row.attendanceDate?.operationalDate.toISOString().slice(0, 10) ?? null);
    const drain = () => m.worker.drainClockPunchPostProcess({ employeeIds: [person.fixed, person.rotation] });

    describe("reingresos entre dos noches", () => {
      it.each([["al ingresar", true], ["recién al evaluar", false]])("lunes 23–07 y martes 01–09, tres tramos (fecha resuelta %s): el de las 03:00 es del martes y las horas no cambian", async (_name, process) => {
        const night = async () => {
          for (const [type, instant] of [["IN", monday("23:00")], ["OUT", at("00:50")], ["IN", at("01:00")], ["OUT", at("02:30")], ["IN", at("03:00")], ["OUT", at("09:00")]] as const) await punch(person.fixed, type, instant, process);
        };
        await changeGroup(template.N, "FLEXIBLE_DIFERIDO");
        await night();
        await evaluateBoth();
        const shifts = await holder.workShift.findMany({ where: { employeeId: person.fixed }, orderBy: { startAt: "asc" } });
        expect(shifts).toHaveLength(3);
        expect((await sessionsOf(MON)).map((row) => row.id)).toEqual([shifts[0]!.id]);
        expect((await sessionsOf(D)).map((row) => row.id)).toEqual([shifts[1]!.id, shifts[2]!.id]);
        expect(await pinned(person.fixed)).toEqual([MON, D, D]);
        expect(await result(person.fixed, D)).toMatchObject({ outcome: "TURNO_PROGRAMADO" });
        await drain();
        expect(await pinned(person.fixed)).toEqual([MON, D, D]);
        const flexible = await hours(person.fixed);

        vi.setSystemTime(at("05:00"));
        await seed();
        await changeGroup(template.N, "NORMAL");
        await holder.shiftGroupEvaluationMode.deleteMany();
        await night();
        await drain();
        // Sin modalidades: mismas jornadas, minutos y grilla (los turnos se recrean con otro id).
        const minutes = ({ shifts: rows, entries, breakdowns }: Awaited<ReturnType<typeof hours>>) => ({ shifts: rows.map((row) => row.slice(0, 4)), entries, breakdowns });
        expect(minutes(await hours(person.fixed))).toEqual(minutes(flexible));
      });
    });

    describe("fichada confirmada cuyo post-proceso no corrió", () => {
      /** Rotación: lunes 23–07 del grupo flexible, martes 01–09 de un grupo NORMAL. */
      const rotationNights = async () => {
        await changeGroup(template.N, "NORMAL");
        const [mondayDay, tuesday] = await Promise.all([1, 2].map((weekday) => holder.shiftRotationDay.findFirstOrThrow({ where: { weekday } })));
        await holder.shiftRotationBlock.updateMany({ where: { dayId: mondayDay!.id }, data: { shiftTemplateId: template.N } });
        await holder.shiftRotationBlock.updateMany({ where: { dayId: tuesday!.id }, data: { shiftTemplateId: early } });
      };

      it("turno fijo: la entrada del lunes 23:00 no justifica el 01–09 del martes, ni antes ni después de atribuirla", async () => {
        await changeGroup(template.N, "NORMAL");
        await punch(person.fixed, "IN", monday("23:00"), false);
        await currentChecks("01:11");
        expect(await incidents(person.fixed)).toEqual([[D, "PENDIENTE"]]);
        expect(await pinned(person.fixed)).toEqual([MON]);
        await drain();
        await currentChecks("01:12");
        expect(await incidents(person.fixed)).toEqual([[D, "PENDIENTE"]]);
        expect(await notices(person.fixed)).toEqual([["Falta de ingreso", D]]);
      });

      it("turno fijo, fecha transcurrida y post-proceso agotado (FAILED): la ausencia se registra igual", async () => {
        await changeGroup(template.N, "NORMAL");
        await punch(person.fixed, "IN", monday("23:00"), false);
        await punch(person.fixed, "OUT", at("07:00"), false);
        await holder.clockPunchPostProcessJob.updateMany({ data: { status: "FAILED", attemptCount: 12 } });
        vi.setSystemTime(at("+01:00"));
        await m.missing.checkMissingEntriesForElapsedDate(D, at("+01:00"));
        await m.missing.checkMissingEntriesForElapsedDate(D, at("+01:01"));
        expect(await incidents(person.fixed)).toEqual([[D, "PENDIENTE"]]);
      });

      it("bloque de rotación: un reingreso de la noche del lunes no justifica el bloque del martes", async () => {
        await rotationNights();
        await punch(person.rotation, "IN", monday("23:00"), false);
        await punch(person.rotation, "OUT", at("02:00"), false);
        await punch(person.rotation, "IN", at("02:30"), false);
        await currentChecks("02:35");
        expect(await incidents(person.rotation)).toEqual([[D, "PENDIENTE"]]);
        await drain();
        await currentChecks("02:40");
        expect(await incidents(person.rotation)).toEqual([[D, "PENDIENTE"]]);
        expect(await pinned(person.rotation)).toEqual([MON, MON]);
      });

      it("sin falsas ausencias: la entrada que sí es del martes lo justifica sin esperar al post-proceso", async () => {
        await changeGroup(template.N, "NORMAL");
        await punch(person.fixed, "IN", at("00:55"), false);
        await currentChecks("01:11", "01:30");
        expect(await incidents(person.fixed)).toEqual([]);
        expect(await pinned(person.fixed)).toEqual([null]);
        await drain();
        await currentChecks("01:40");
        expect(await incidents(person.fixed)).toEqual([]);
      });

      it("una falta ya registrada no se resuelve con una fichada pendiente de otra fecha; sí con la propia", async () => {
        await changeGroup(template.N, "NORMAL");
        await currentChecks("01:11");
        // La fichada de la noche se sincronizó tarde.
        await punch(person.fixed, "IN", monday("23:00"), false);
        await punch(person.fixed, "OUT", at("00:50"), false);
        await currentChecks("01:13");
        expect(await incidents(person.fixed)).toEqual([[D, "PENDIENTE"]]);
        await punch(person.fixed, "IN", at("01:08"), false);
        await currentChecks("01:16");
        expect(await incidents(person.fixed)).toEqual([[D, "RESUELTA"]]);
      });

      it("control diario: la noche fijada en el lunes no es actividad del martes sin horario", async () => {
        await changeGroup(template.N, "NORMAL");
        await holder.shiftTemplate.update({ where: { id: template.ST }, data: { controlsDailyAbsence: true, shiftGroupId: normalGroupId } });
        await holder.shiftAssignment.updateMany({ where: { employeeId: person.fixed, effectiveFrom: day(D) }, data: { shiftTemplateId: template.ST } });
        await punch(person.fixed, "IN", monday("23:00"), false);
        await punch(person.fixed, "OUT", at("07:00"), false);
        vi.setSystemTime(at("+00:05"));
        await m.inactivity.detectAttendanceInactivity(D);
        expect(await incidents(person.fixed)).toEqual([[D, "PENDIENTE"]]);
        // Con actividad propia del martes, no hay incidencia.
        await holder.attendanceInactivityIncident.deleteMany();
        await punch(person.fixed, "IN", at("16:00"), false);
        await m.inactivity.detectAttendanceInactivity(D);
        expect(await incidents(person.fixed)).toEqual([]);
      });

      it("intercalación: el post-proceso fija la fecha mientras corre el control; queda una sola y el control usa ésa", async () => {
        await changeGroup(template.N, "NORMAL");
        await punch(person.fixed, "IN", monday("23:00"), false);
        const shift = await holder.workShift.findFirstOrThrow({ where: { employeeId: person.fixed } });
        let check: Promise<void> | undefined;
        await holder.$transaction(async (tx) => {
          await tx.workShiftAttendanceDate.create({ data: { workShiftId: shift.id, operationalDate: day(MON), shiftGroupId: groupId, scheduledShift: { templateId: template.N, startTime: "23:00", endTime: "07:00", startAt: monday("23:00").toISOString(), endAt: at("07:00").toISOString() }, entryAt: shift.startAt } });
          check = currentChecks("01:11");
          await new Promise((resolve) => setTimeout(resolve, 400));
          expect(await holder.attendanceInactivityIncident.count({ where: { employeeId: person.fixed } })).toBe(0);
        });
        await check;
        expect(await incidents(person.fixed)).toEqual([[D, "PENDIENTE"]]);
        expect(await pinned(person.fixed)).toEqual([MON]);
      });

      it("varios controles y el post-proceso a la vez: una fecha, una falta, un aviso", async () => {
        await changeGroup(template.N, "NORMAL");
        await punch(person.fixed, "IN", monday("23:00"), false);
        vi.setSystemTime(at("01:11"));
        await Promise.all([drain(), ...Array.from({ length: 4 }, () => m.missing.checkMissingExpectedEntries(at("01:11")))]);
        expect(await pinned(person.fixed)).toEqual([MON]);
        expect(await incidents(person.fixed)).toEqual([[D, "PENDIENTE"]]);
        expect(await notices(person.fixed)).toEqual([["Falta de ingreso", D]]);
      });

      it("la evaluación diferida deja fijada la jornada vecina que descartó: un cambio posterior no se la devuelve", async () => {
        await changeGroup(template.N, "FLEXIBLE_DIFERIDO");
        await punch(person.fixed, "IN", at("00:40"), false);
        await punch(person.fixed, "OUT", at("09:00"), false);
        vi.setSystemTime(monday("+08:00"));
        await m.evaluation.runFlexibleShiftEvaluations(monday("+08:00"));
        vi.setSystemTime(at("09:01"));
        expect(await result(person.fixed, MON)).toMatchObject({ outcome: "SIN_FICHADAS" });
        await holder.shiftAssignment.deleteMany({ where: { employeeId: person.fixed, effectiveFrom: day(D) } });
        await drain();
        expect(await pinned(person.fixed)).toEqual([D]);
      });

      it("con el post-proceso hecho no vuelve a resolver las NORMAL; sin grupos flexibles sólo mira que no los haya", async () => {
        await changeGroup(template.N, "NORMAL");
        const spies = { modes: vi.spyOn(m.prisma.shiftGroupEvaluationMode, "findMany"), versions: vi.spyOn(m.prisma.shiftTemplateVersion, "findMany"), pins: vi.spyOn(m.prisma.workShiftAttendanceDate, "findMany") };
        const evidence = async () => {
          for (const spy of Object.values(spies)) spy.mockClear();
          await m.inactivity.findEmployeeIdsWithMatchingEntryEvidence([{ employeeId: person.normal, scheduledStartAt: at("07:00"), template: { startTime: "07:00" } }]);
          return Object.values(spies).map((spy) => spy.mock.calls.length);
        };
        try {
          await punch(person.normal, "IN", at("07:01"));
          expect(await evidence()).toEqual([1, 0, 1]);
          // Pendientes de atribuir: los turnos se cargan una vez, sean cuantas personas sean.
          await punch(person.fixed, "IN", monday("23:00"), false);
          await punch(person.rotation, "IN", monday("23:00"), false);
          const candidates = [person.fixed, person.rotation].map((employeeId) => ({ employeeId, scheduledStartAt: at("01:00"), template: { startTime: "01:00" } }));
          const loads = async (items: typeof candidates) => { await holder.workShiftAttendanceDate.deleteMany(); spies.versions.mockClear(); await m.inactivity.findEmployeeIdsWithMatchingEntryEvidence(items); return spies.versions.mock.calls.length; };
          const one = await loads(candidates.slice(0, 1));
          expect(one).toBeGreaterThan(0);
          expect(await loads(candidates)).toBe(one);
          await holder.shiftGroupEvaluationMode.deleteMany();
          await punch(person.normal, "OUT", at("15:00"), false);
          await holder.clockPunchPostProcessJob.updateMany({ data: { stepsCompleted: [], status: "PENDING" } });
          const [modes, versions] = await evidence();
          expect([modes, versions]).toEqual([1, 0]);
          expect(await pinned(person.normal)).toEqual([null]);
        } finally { for (const spy of Object.values(spies)) spy.mockRestore(); }
      });
    });
  });

  // Segunda revisión (SMART_ATTENDANCE_NOTIFICATIONS.md §B.11).
  // Recorren muchos días: con la máquina cargada superan los 5 s por defecto, y una
  // prueba vencida sigue corriendo sobre la base de la siguiente.
  describe("evaluaciones pendientes y reintentos", { timeout: 30_000 }, () => {
    const keyOf = (offset: number) => new Date(+day(D) + offset * 86_400_000).toISOString().slice(0, 10);
    /** Corre el evaluador a las 08:00 (+ minutos) del día siguiente a D + offset. */
    const runAfter = async (offset: number, minutes = 0) => {
      const now = new Date(+at(DUE) + offset * 86_400_000 + minutes * 60_000);
      vi.setSystemTime(now);
      return evaluateAt(now);
    };
    const pending = () => holder.flexibleEvaluationRetry.findMany({ orderBy: [{ operationalDate: "asc" }, { target: "asc" }] });
    /** Un fallo real y persistente de la base para una persona. */
    const breakFor = (employeeId: string) => holder.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION it_break() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW."employeeId" = '${employeeId}' THEN RAISE EXCEPTION 'falla IT'; END IF; RETURN NEW; END $$`)
      .then(() => holder.$executeRawUnsafe(`CREATE OR REPLACE TRIGGER it_break BEFORE INSERT ON "FlexibleShiftEvaluation" FOR EACH ROW EXECUTE FUNCTION it_break()`));
    const repair = () => holder.$executeRawUnsafe(`DROP TRIGGER IF EXISTS it_break ON "FlexibleShiftEvaluation"`);
    beforeEach(() => mode("FLEXIBLE_DIFERIDO"));
    afterEach(repair);

    it("fallo persistente de una persona durante diez días: las demás se siguen evaluando; al repararse se recupera todo, sin duplicar", async () => {
      await breakFor(person.fixed);
      for (let offset = 0; offset < 10; offset += 1) await runAfter(offset);
      for (let offset = 0; offset < 10; offset += 1) expect([keyOf(offset), (await result(person.rotation, keyOf(offset)))?.outcome]).toEqual([keyOf(offset), "SIN_FICHADAS"]);
      expect(await holder.flexibleShiftEvaluation.count({ where: { employeeId: person.fixed } })).toBe(0);
      const rows = await pending();
      expect(rows.map((row) => [row.operationalDate.toISOString().slice(0, 10), row.employeeId, row.status, row.reason])).toEqual(Array.from({ length: 10 }, (_, offset) => [keyOf(offset), person.fixed, "PENDIENTE", "ERROR"]));
      // Con espera creciente, no en cada tick.
      expect(await runAfter(9, 0.5)).toMatchObject({ evaluated: 0, failed: 0 });

      await repair();
      // "Reinicio": nada vive en memoria. Varios evaluadores a la vez.
      await Promise.all(Array.from({ length: 4 }, () => runAfter(11)));
      expect(await pending()).toEqual([]);
      expect(await holder.flexibleShiftEvaluation.count({ where: { employeeId: person.fixed } })).toBe(12);
      const own = await notices(person.fixed);
      expect(own).toHaveLength(12);
      expect(new Set(own.map(([, date]) => date)).size).toBe(12);
      expect(await runAfter(11, 5)).toEqual({ evaluated: 0, postponed: 0, failed: 0 });
      expect(await notices(person.fixed)).toHaveLength(12);
    });

    it("los reintentos se agotan, no se pierden y se pueden volver a pedir", async () => {
      await breakFor(person.fixed);
      await runAfter(0);
      let failures = 0;
      for (let offset = 1; offset < 60; offset += 1) {
        await holder.flexibleEvaluationRetry.updateMany({ where: { operationalDate: day(D) }, data: { nextAttemptAt: at("05:00") } });
        await runAfter(0, offset);
      }
      failures = (await pending())[0]!.attemptCount;
      expect(failures).toBe(30);
      expect((await pending())[0]).toMatchObject({ status: "AGOTADA", reason: "ERROR" });
      await repair();
      expect(await runAfter(0, 100)).toMatchObject({ evaluated: 0, failed: 0 });

      expect(await m.modes.pendingEvaluations(groupId, { page: 1, take: 10 })).toMatchObject({
        summary: { AGOTADA: 1 }, meta: { total: 1, page: 1, pageSize: 10, hasMore: false },
        items: [{ operationalDate: D, scope: "EMPLEADO", status: "AGOTADA", reason: "ERROR", attemptCount: 30, employee: { id: person.fixed } }],
      });
      expect(await m.modes.pendingEvaluations(normalGroupId, { page: 1, take: 10 })).toMatchObject({ items: [], meta: { total: 0 } });
      expect(await m.modes.retryPendingEvaluations(normalGroupId, { userId: rrhh })).toEqual({ count: 0 });
      expect(await m.modes.retryPendingEvaluations(groupId, { userId: rrhh })).toEqual({ count: 1 });
      await runAfter(0, 101);
      expect(await result(person.fixed)).toMatchObject({ outcome: "SIN_FICHADAS" });
      expect(await pending()).toEqual([]);
      expect(await notices(person.fixed)).toEqual([["Posible ausencia", D]]);
    });

    it("fallo de una fecha completa: se registra y las fechas siguientes continúan", async () => {
      const original = m.prisma.shiftAssignment.findMany;
      m.prisma.shiftAssignment.findMany = (() => Promise.reject(new Error("falla de fecha IT"))) as never;
      try { await runAfter(0); } finally { m.prisma.shiftAssignment.findMany = original; }
      expect((await pending()).map((row) => [row.operationalDate.toISOString().slice(0, 10), row.target, row.employeeId])).toEqual([[D, "*", null]]);
      expect(await m.modes.pendingEvaluations(groupId, { page: 1, take: 10 })).toMatchObject({ items: [{ scope: "FECHA", employee: null }] });
      await runAfter(1, 10);
      expect(await pending()).toEqual([]);
      for (const offset of [0, 1]) expect(await result(person.fixed, keyOf(offset))).toMatchObject({ outcome: "SIN_FICHADAS" });
      expect(await notices(person.fixed)).toHaveLength(2);
    });

    it("jornada en curso con un límite de varios días: espera ella sola, sin gastar intentos", async () => {
      await work(person.fixed, "07:00", null);
      await holder.workShift.updateMany({ where: { employeeId: person.fixed }, data: { maxAllowedMinutes: 10 * 1440 } });
      for (let offset = 0; offset < 9; offset += 1) await runAfter(offset);
      expect(await result(person.rotation, keyOf(8))).toMatchObject({ outcome: "SIN_FICHADAS" });
      expect((await pending()).filter((row) => row.operationalDate.getTime() === day(D).getTime())).toEqual([expect.objectContaining({ employeeId: person.fixed, reason: "EN_CURSO", status: "PENDIENTE", attemptCount: 0 })]);
      await runAfter(11);
      expect(await result(person.fixed)).toMatchObject({ outcome: "SALIDA_FALTANTE" });
    });

    // Quinta revisión (SMART_ATTENDANCE_NOTIFICATIONS.md §B.15).
    describe("reclamos superpuestos e interrupciones", () => {
      const HALF_DAY = 13 * 60;
      let errors: ReturnType<typeof vi.spyOn>;
      beforeEach(() => { errors = vi.spyOn(console, "error").mockImplementation(() => undefined); });
      afterEach(() => errors.mockRestore());
      const repo = async () => (await import("../shifts/flexibleEvaluationRetry.repository")).flexibleEvaluationRetryRepository;
      const row = async () => (await pending()).find((item) => item.employeeId === person.fixed);
      const exhaustedNotices = () => holder.systemNotification.findMany({ where: { type: "EVALUACION_NO_COMPLETADA" } });
      /** Otra instancia toma el mismo pendiente, ya vencido. */
      const claimAsOther = async (now: Date) => {
        await holder.flexibleEvaluationRetry.updateMany({ data: { nextAttemptAt: at("05:00") } });
        return (await (await repo()).claimDue(now, 10, false)).find((item) => item.employeeId === person.fixed)!;
      };
      /** `action` justo antes de que el proceso escriba el resultado de su intento. */
      const before = async (method: "deleteMany" | "updateMany", action: () => Promise<unknown>, run: () => Promise<unknown>) => {
        const delegate = m.prisma.flexibleEvaluationRetry as unknown as Record<string, (args: never) => unknown>;
        const original = delegate[method]!;
        let done = false;
        delegate[method] = async (args: never) => { if (!done) { done = true; await action(); } return original.call(delegate, args); };
        try { await run(); } finally { delegate[method] = original; }
        expect(done).toBe(true);
      };
      const failOnce = async () => { await breakFor(person.fixed); await runAfter(0); await repair(); };

      it.each<[string, () => Promise<unknown>]>([
        ["evaluación guardada", async () => undefined],
        ["evaluación saltada (ya estaba hecha)", async () => {
          await holder.flexibleShiftEvaluation.create({ data: { employeeId: person.fixed, operationalDate: day(D), shiftGroupId: groupId, shadow: false, outcome: "TURNO_PROGRAMADO", scheduledShift: {}, findings: [], sessions: [], thresholds: {} } });
        }],
      ])("%s por el primero, que termina después de que otro lo reclamó: no borra el reclamo nuevo", async (_name, prepare) => {
        await failOnce();
        await prepare();
        let other: Awaited<ReturnType<typeof claimAsOther>> | undefined;
        await before("deleteMany", async () => { other = await claimAsOther(at("+09:00")); }, () => runAfter(0, 5));
        expect(await row()).toMatchObject({ id: other!.id, attemptCount: other!.attemptCount, status: "PENDIENTE" });
        // El segundo termina y encuentra la jornada ya evaluada: ahora sí se cierra.
        await (await repo()).resolve([other!]);
        expect(await pending()).toEqual([]);
        expect(await holder.flexibleShiftEvaluation.count({ where: { employeeId: person.fixed, operationalDate: day(D) } })).toBe(1);
      });

      it("reinicio manual entre medio: el contador vuelve a empezar y el resultado viejo tampoco coincide", async () => {
        await failOnce();
        await holder.flexibleEvaluationRetry.updateMany({ data: { attemptCount: 0 } });
        let other: Awaited<ReturnType<typeof claimAsOther>> | undefined;
        await before("deleteMany", async () => {
          expect((await row())!.attemptCount).toBe(1);
          await m.modes.retryPendingEvaluations(groupId, { userId: rrhh });
          other = await claimAsOther(at("+09:00"));
          expect(other.attemptCount).toBe(1); // mismo número de intento que el reclamo viejo
        }, () => runAfter(0, 5));
        expect(await row()).toMatchObject({ id: other!.id, attemptCount: 1 });
      });

      it("fallo y espera atrasados: no cambian el estado del reclamo nuevo", async () => {
        await failOnce();
        await breakFor(person.fixed);
        let other: Awaited<ReturnType<typeof claimAsOther>> | undefined;
        await before("updateMany", async () => { other = await claimAsOther(at("+09:00")); }, () => runAfter(0, 5));
        expect(await row()).toEqual(other);
        await repair();
        // En curso: el que espera tarde no le devuelve el intento al otro.
        await work(person.fixed, "23:00", null);
        await holder.flexibleEvaluationRetry.updateMany({ data: { nextAttemptAt: at("05:00") } });
        await before("updateMany", async () => { other = await claimAsOther(at("+09:30")); }, () => runAfter(0, 90));
        expect(await row()).toEqual(other);
      });

      it("el proceso muere con el último intento tomado: no hay intento 31, queda AGOTADA, un aviso, y RRHH lo puede reiniciar", async () => {
        await failOnce();
        await holder.flexibleEvaluationRetry.updateMany({ data: { attemptCount: 29, nextAttemptAt: at("05:00") } });
        const [claimed] = await (await repo()).claimDue(at("+08:05"), 10, false); // y muere acá
        expect(claimed!.attemptCount).toBe(30);
        // Mientras el reclamo vale, nadie lo toca.
        await runAfter(0, 60);
        expect(await row()).toMatchObject({ status: "PENDIENTE", attemptCount: 30 });
        expect(await exhaustedNotices()).toHaveLength(0);

        await Promise.all(Array.from({ length: 4 }, () => runAfter(0, HALF_DAY)));
        await runAfter(0, HALF_DAY + 5);
        expect(await row()).toMatchObject({ status: "AGOTADA", reason: "ERROR", attemptCount: 30 });
        expect(await result(person.fixed)).toBeNull();
        expect(await exhaustedNotices()).toEqual([expect.objectContaining({ recipientUserId: rrhh, status: "NO_LEIDA" })]);
        expect(await m.modes.pendingEvaluations(groupId, { page: 1, take: 10 })).toMatchObject({ summary: { AGOTADA: 1 }, items: [{ status: "AGOTADA", attemptCount: 30 }] });

        expect(await m.modes.retryPendingEvaluations(groupId, { userId: rrhh })).toEqual({ count: 1 });
        await runAfter(0, HALF_DAY + 10);
        expect(await result(person.fixed)).toMatchObject({ outcome: "SIN_FICHADAS" });
        expect(await pending()).toEqual([]);
        expect(await exhaustedNotices()).toHaveLength(1);
      });

      it("ídem con una jornada que estaba en curso y con la fecha completa: quedan AGOTADA y reiniciables", async () => {
        const retries = await repo();
        await runAfter(0); // el recorrido ya pasó por D
        await holder.flexibleShiftEvaluation.deleteMany();
        await retries.record(D, [{ employeeId: person.fixed, shiftGroupId: groupId, reason: "EN_CURSO" }, { employeeId: null, shiftGroupId: null, reason: "ERROR", error: new Error() }], at("05:00"), false);
        await holder.flexibleEvaluationRetry.updateMany({ data: { attemptCount: 29, nextAttemptAt: at("05:00") } });
        expect(await retries.claimDue(at("+08:05"), 10, false)).toHaveLength(2);
        await runAfter(0, HALF_DAY);
        expect((await pending()).map((item) => [item.target === "*", item.status, item.reason])).toEqual([[true, "AGOTADA", "ERROR"], [false, "AGOTADA", "ERROR"]]);
        expect(await exhaustedNotices()).toHaveLength(1);
        expect(await m.modes.retryPendingEvaluations(groupId, { userId: rrhh })).toEqual({ count: 2 });
      });

      it("sombra: se agota igual, sin aviso", async () => {
        await holder.shiftGroupEvaluationMode.deleteMany();
        await mode("NORMAL", true);
        const retries = await repo();
        await retries.record(D, [{ employeeId: person.fixed, shiftGroupId: groupId, reason: "ERROR", error: new Error() }], at("05:00"), true);
        await holder.flexibleEvaluationRetry.updateMany({ data: { attemptCount: 30, nextAttemptAt: at("05:00") } });
        await runAfter(0);
        expect(await row()).toMatchObject({ status: "AGOTADA", attemptCount: 30, shadow: true });
        expect(await exhaustedNotices()).toHaveLength(0);
      });

      it("interrupción en cada paso: nada se pierde ni se duplica", async () => {
        const delegate = m.prisma.flexibleEvaluationRetry as unknown as Record<string, (args: never) => unknown>;
        const crashOn = async (method: string, minutes: number) => {
          const original = delegate[method]!;
          delegate[method] = () => Promise.reject(new Error("caída IT"));
          try { await runAfter(0, minutes).catch(() => undefined); } finally { delegate[method] = original; }
        };
        await breakFor(person.fixed);
        await crashOn("createMany", 0); // falló y murió antes de anotarlo: el punto de control no avanzó
        expect(await pending()).toEqual([]);
        await runAfter(0, 1);
        expect(await row()).toMatchObject({ status: "PENDIENTE", attemptCount: 1 });
        await crashOn("updateMany", 20); // murió antes de registrar el fallo: el intento ya estaba contado
        expect(await row()).toMatchObject({ status: "PENDIENTE", attemptCount: 2 });
        await repair();
        await crashOn("deleteMany", 60); // evaluó y murió antes de cerrar el pendiente
        expect(await result(person.fixed)).toMatchObject({ outcome: "SIN_FICHADAS" });
        expect(await row()).toMatchObject({ status: "PENDIENTE", attemptCount: 3 });
        await runAfter(0, 120);
        expect(await pending()).toEqual([]);
        expect(await notices(person.fixed)).toEqual([["Posible ausencia", D]]);

        // Agotar: el aviso falla → tampoco queda agotada; al vencer el reclamo se completan juntos.
        await holder.flexibleShiftEvaluation.deleteMany();
        await (await repo()).record(D, [{ employeeId: person.fixed, shiftGroupId: groupId, reason: "ERROR", error: new Error() }], at("05:00"), false);
        await holder.flexibleEvaluationRetry.updateMany({ data: { attemptCount: 29 } });
        await breakFor(person.fixed);
        await holder.$executeRawUnsafe(`ALTER TABLE "SystemNotification" ADD CONSTRAINT it_no_notice CHECK (type::text <> 'EVALUACION_NO_COMPLETADA') NOT VALID`);
        try { await runAfter(0, 130).catch(() => undefined); } finally { await holder.$executeRawUnsafe(`ALTER TABLE "SystemNotification" DROP CONSTRAINT it_no_notice`); }
        expect(await row()).toMatchObject({ status: "PENDIENTE", attemptCount: 30 });
        expect(await exhaustedNotices()).toHaveLength(0);
        await runAfter(0, 130 + HALF_DAY);
        expect(await row()).toMatchObject({ status: "AGOTADA", attemptCount: 30 });
        expect(await exhaustedNotices()).toHaveLength(1);
      });

      // Octava revisión: la corrida empezó hace rato, pero el reclamo se toma ahora.
      describe("mantenimiento demorado", () => {
        const advance = (minutes: number) => vi.setSystemTime(new Date(Date.now() + minutes * 60_000));
        /** Corre la fecha siguiente a D; recorrerla demora `minutes`, y recién después se reintenta lo de D. */
        const slowRun = async (minutes: number) => {
          const delegate = m.prisma.flexibleEvaluationRetry as unknown as Record<string, (args: never) => unknown>;
          const original = delegate.findMany!;
          let done = false;
          delegate.findMany = (args: never) => { if (!done) { done = true; advance(minutes); } return original.call(delegate, args); };
          try { return await runAfter(1); } finally { delegate.findMany = original; }
        };

        it.each([["un intento más", 1, 15], ["el último intento", 29, 13 * 60]])("dos evaluadores, %s: el segundo no toma ni agota lo que el primero está trabajando", async (_name, attemptCount, minutes) => {
          await failOnce();
          await holder.flexibleEvaluationRetry.updateMany({ data: { attemptCount } });
          await before("deleteMany", async () => {
            const claimed = (await row())!;
            expect(claimed).toMatchObject({ status: "PENDIENTE", attemptCount: attemptCount + 1 });
            expect(+claimed.nextAttemptAt).toBeGreaterThan(Date.now());
            await m.evaluation.runFlexibleShiftEvaluations(new Date());
            expect(await row()).toEqual(claimed);
          }, () => slowRun(minutes));
          expect(await pending()).toEqual([]);
          expect(await exhaustedNotices()).toHaveLength(0);
          expect(await result(person.fixed)).toMatchObject({ outcome: "SIN_FICHADAS" });
          expect((await notices(person.fixed)).filter(([, date]) => date === D)).toHaveLength(1);
        });

        it("fallo, espera y primer registro: la próxima vez se cuenta desde que terminó, no desde que empezó la corrida", async () => {
          await failOnce();
          await breakFor(person.fixed);
          await slowRun(15);
          const rows = (await pending()).filter((item) => item.employeeId === person.fixed);
          expect(rows.map((item) => [item.operationalDate.toISOString().slice(0, 10), item.attemptCount, (+item.nextAttemptAt - Date.now()) / 60_000])).toEqual([[D, 2, 2], [keyOf(1), 1, 1]]);
          await repair();
          await holder.flexibleEvaluationRetry.deleteMany();
          await holder.flexibleShiftEvaluation.deleteMany();
          await work(person.fixed, "23:00", null);
          await holder.workShift.updateMany({ data: { maxAllowedMinutes: 10 * 1440 } });
          await (await repo()).record(D, [{ employeeId: person.fixed, shiftGroupId: groupId, reason: "EN_CURSO" }], at("05:00"), false);
          await holder.jobCheckpoint.deleteMany();
          await slowRun(15);
          expect(await row()).toMatchObject({ reason: "EN_CURSO", attemptCount: 0, nextAttemptAt: new Date(Date.now() + 60_000) });
        });

        it("último intento que falla: AGOTADA una vez, con un aviso", async () => {
          await failOnce();
          await holder.flexibleEvaluationRetry.updateMany({ data: { attemptCount: 29 } });
          await breakFor(person.fixed);
          // El otro evaluador corre apenas el primero tomó el reclamo.
          const original = m.prisma.$queryRaw.bind(m.prisma) as (...args: unknown[]) => Promise<unknown>;
          let claims = 0;
          let rival: Awaited<ReturnType<typeof row>>;
          const spy = vi.spyOn(m.prisma, "$queryRaw").mockImplementation((async (...args: unknown[]) => {
            const taken = await original(...args);
            if ((args[0] as TemplateStringsArray).join("").includes(`"attemptCount" + 1`) && (claims += 1) === 1) {
              await m.evaluation.runFlexibleShiftEvaluations(new Date());
              rival = await row();
            }
            return taken;
          }) as never);
          try { await slowRun(13 * 60); } finally { spy.mockRestore(); }
          expect(claims).toBeGreaterThan(1);
          expect(rival).toMatchObject({ status: "PENDIENTE", attemptCount: 30 });
          expect((await pending())[0]).toMatchObject({ status: "AGOTADA", attemptCount: 30, lastErrorCode: expect.not.stringContaining("INTERRUMPIDO") });
          expect(await exhaustedNotices()).toHaveLength(1);
        });

        it("varias fechas pendientes y la primera demora: la siguiente se reclama recién al llegarle el turno", async () => {
          await breakFor(person.fixed);
          await runAfter(0);
          await runAfter(1, 0.5);
          await repair();
          await holder.flexibleEvaluationRetry.updateMany({ where: { operationalDate: day(D) }, data: { nextAttemptAt: at("05:00") } });
          expect(await pending()).toHaveLength(2);
          await before("deleteMany", async () => {
            expect((await pending()).map((item) => item.attemptCount)).toEqual([3, 1]); // la segunda, todavía sin tomar
            advance(15);
            await m.evaluation.runFlexibleShiftEvaluations(new Date());
          }, () => runAfter(1, 5));
          expect(await pending()).toEqual([]);
          expect(await holder.flexibleShiftEvaluation.count({ where: { employeeId: person.fixed } })).toBe(2);
        });

        describe("una sola fecha demora más que el reclamo (dos personas, 6 min cada una)", () => {
          type Transaction = (...args: unknown[]) => Promise<unknown>;
          /** Cada evaluación de una persona demora 6 min; `afterLast` corre al terminar la segunda, antes de cerrar los pendientes. */
          const slowPeople = async (afterLast: () => Promise<unknown>, run: () => Promise<unknown>) => {
            const original = m.prisma.$transaction.bind(m.prisma) as Transaction;
            let calls = 0;
            const spy = vi.spyOn(m.prisma, "$transaction").mockImplementation((async (...args: unknown[]) => {
              const call = (calls += 1);
              const own = call === 2 || call === 3; // la primera es la que agota interrumpidos
              try { return await original(...args); } finally {
                if (own) advance(6);
                if (call === 3) await afterLast();
              }
            }) as never);
            try { await run(); } finally { spy.mockRestore(); }
            expect(calls).toBeGreaterThanOrEqual(3);
          };
          const error = { reason: "ERROR" as const, error: new Error() };
          const annotate = async (kind: "personas" | "fecha completa") => {
            const items = kind === "personas"
              ? [person.fixed, person.rotation].map((employeeId) => ({ employeeId, shiftGroupId: groupId, ...error }))
              : [{ employeeId: null, shiftGroupId: null, ...error }];
            await (await repo()).record(D, items, at("05:00"), false);
          };
          const states = async () => (await pending()).map((item) => [item.status, item.attemptCount]);

          it.each([["personas", 2], ["fecha completa", 1]] as const)("%s: el segundo evaluador no gasta intentos ni duplica avisos", async (kind, rows) => {
            await annotate(kind);
            let seen: unknown;
            await slowPeople(async () => { await m.evaluation.runFlexibleShiftEvaluations(new Date()); seen = await states(); }, () => runAfter(0));
            expect(seen).toEqual(Array.from({ length: rows }, () => ["PENDIENTE", 2]));
            expect(await pending()).toEqual([]);
            for (const who of [person.fixed, person.rotation]) expect(await notices(who)).toEqual([["Posible ausencia", D]]);
          });

          it("si las dos fallan, cuenta un solo intento y el siguiente se programa desde que terminó", async () => {
            await annotate("personas");
            await holder.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION it_break() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'falla IT'; END $$`);
            await holder.$executeRawUnsafe(`CREATE OR REPLACE TRIGGER it_break BEFORE INSERT ON "FlexibleShiftEvaluation" FOR EACH ROW EXECUTE FUNCTION it_break()`);
            await slowPeople(() => m.evaluation.runFlexibleShiftEvaluations(new Date()), () => runAfter(0));
            expect((await pending()).map((item) => [item.status, item.attemptCount, (+item.nextAttemptAt - Date.now()) / 60_000])).toEqual([["PENDIENTE", 2, 2], ["PENDIENTE", 2, 2]]);
          });

          it("si el primero muere a mitad de camino, otro lo recupera al vencer el reclamo renovado, con un intento más", async () => {
            await annotate("personas");
            const delegate = m.prisma.flexibleEvaluationRetry as unknown as Record<string, unknown>;
            const original = delegate.deleteMany;
            delegate.deleteMany = () => Promise.reject(new Error("caída IT"));
            try { await slowPeople(async () => undefined, () => runAfter(0).catch(() => undefined)); } finally { delegate.deleteMany = original; }
            await m.evaluation.runFlexibleShiftEvaluations(new Date());
            expect(await states()).toEqual([["PENDIENTE", 2], ["PENDIENTE", 2]]); // el reclamo todavía vale
            advance(11);
            await Promise.all([1, 2].map(() => m.evaluation.runFlexibleShiftEvaluations(new Date())));
            expect(await pending()).toEqual([]);
            for (const who of [person.fixed, person.rotation]) expect(await notices(who)).toHaveLength(1);
          });

          it("último intento: ni se agota mientras trabaja ni hay intento 31", async () => {
            await annotate("personas");
            await holder.flexibleEvaluationRetry.updateMany({ data: { attemptCount: 29 } });
            // Un reclamo del último intento dura 12 h: se lo deja con 10 min, como si ya hubiera pasado casi todo.
            const retries = await repo();
            const claimDue = retries.claimDue.bind(retries);
            const short = vi.spyOn(retries, "claimDue").mockImplementationOnce(async (...args) => {
              const rows = await claimDue(...args);
              const nextAttemptAt = new Date(Date.now() + 10 * 60_000);
              await holder.flexibleEvaluationRetry.updateMany({ data: { nextAttemptAt } });
              return rows.map((item) => ({ ...item, nextAttemptAt }));
            });
            let seen: unknown;
            try { await slowPeople(async () => { await m.evaluation.runFlexibleShiftEvaluations(new Date()); seen = await states(); }, () => runAfter(0)); } finally { short.mockRestore(); }
            expect(seen).toEqual([["PENDIENTE", 30], ["PENDIENTE", 30]]);
            expect(await pending()).toEqual([]);
            expect(await exhaustedNotices()).toHaveLength(0);
          });

          it("RRHH reinicia mientras trabaja: renovar no pisa el reinicio", async () => {
            await annotate("personas");
            const { flexibleEvaluationRetryRepository: retries } = await import("../shifts/flexibleEvaluationRetry.repository");
            vi.setSystemTime(at("08:00"));
            const claimed = await retries.claimDue(new Date(), 10, false);
            await m.modes.retryPendingEvaluations(groupId, { userId: rrhh });
            const restarted = await pending();
            advance(6);
            await retries.renew(claimed, new Date());
            expect(await pending()).toEqual(restarted);
          });
        });

        it("cada fecha se toma aparte, empezando por la que más espera", async () => {
          const retries = await repo();
          const who = (employeeId: string) => ({ employeeId, shiftGroupId: groupId, reason: "ERROR" as const, error: new Error() });
          await retries.record(keyOf(1), [who(person.fixed), who(person.rotation)], at("05:00"), false);
          await retries.record(D, [who(person.fixed)], at("05:30"), false);
          const dates = async () => (await retries.claimDue(at("08:00"), 10, false)).map((item) => item.operationalDate.toISOString().slice(0, 10));
          expect([await dates(), await dates(), await dates()]).toEqual([[keyOf(1), keyOf(1)], [D], []]);
        });
      });

      it("un intento lento no se vuelve a tomar mientras trabaja", async () => {
        await failOnce();
        const retries = await repo();
        const first = await retries.claimDue(at("+08:05"), 10, false);
        expect(first).toHaveLength(1);
        expect(await retries.claimDue(at("+08:12"), 10, false)).toEqual([]);
        // Si murió, lo toma otro al vencer el plazo.
        expect(await retries.claimDue(at("+08:16"), 10, false)).toHaveLength(1);
      });
    });

    it("sin grupos flexibles no registra pendientes ni evalúa", async () => {
      await holder.shiftGroupEvaluationMode.deleteMany();
      await breakFor(person.normal);
      expect(await runAfter(0)).toEqual({ evaluated: 0, postponed: 0, failed: 0 });
      expect(await pending()).toEqual([]);
    });
  });

  it("extremos en horario con casi nada trabajado: horario no identificado, sin tocar horas; NORMAL sigue igual", async () => {
    const short = async (employeeId: string) => { await work(employeeId, "07:00", "07:10"); await work(employeeId, "14:50", "15:00"); };
    await short(person.normal);
    const normalBefore = { hours: await hours(person.normal), alerts: await alerts(person.normal) };
    expect(normalBefore.alerts.length).toBeGreaterThan(0);
    await mode("FLEXIBLE_DIFERIDO");
    await short(person.fixed);
    const before = await hours(person.fixed);
    await evaluate();
    expect(await result(person.fixed)).toMatchObject({ outcome: "HORARIO_NO_IDENTIFICADO" });
    expect((await alerts(person.fixed)).filter(([type]) => type === "HORARIO_NO_IDENTIFICADO")).toEqual([["HORARIO_NO_IDENTIFICADO", 20]]);
    expect(await hours(person.fixed)).toEqual(before);
    expect({ hours: await hours(person.normal), alerts: await alerts(person.normal) }).toEqual(normalBefore);
    expect(await result(person.normal)).toBeNull();
  });

  it("resultados paginados en la base: orden estable, totales de todo el filtro y aislamiento por grupo", async () => {
    const people = Array.from({ length: 230 }, (_, index) => ({ id: randomUUID(), legajo: `PG-${String(index).padStart(3, "0")}`, cuil: `27-${index}`, dni: `9${index}`, firstName: "P", lastName: "G" }));
    await holder.employee.createMany({ data: people });
    const row = (employeeId: string, index: number, dateKey: string, shiftGroupId = groupId) => ({ employeeId, shiftGroupId, operationalDate: day(dateKey), shadow: true, outcome: index % 2 ? "TURNO_PROGRAMADO" : "SIN_FICHADAS", scheduledShift: { code: "M", startTime: "07:00", endTime: "15:00", templateId: "t" }, findings: index % 2 ? [] : [{ type: "POSIBLE_AUSENCIA" }], sessions: [], currentFindings: index % 3 ? [] : ["INGRESO_TARDE"], thresholds: { big: true } });
    await holder.flexibleShiftEvaluation.createMany({ data: [...people.map((item, index) => row(item.id, index, D)), row(people[0]!.id, 1, "2026-11-11"), row(people[1]!.id, 1, "2026-11-20"), row(people[2]!.id, 1, "2026-11-11", normalGroupId)] });
    const query = { dateFrom: D, dateTo: "2026-11-11", take: 100 };
    const pages = [];
    for (const page of [1, 2, 3, 4]) pages.push(await m.modes.evaluations(groupId, { ...query, page }));
    expect(pages.map((page) => [page.items.length, page.meta])).toEqual([
      [100, { total: 231, page: 1, pageSize: 100, hasMore: true }], [100, { total: 231, page: 2, pageSize: 100, hasMore: true }],
      [31, { total: 231, page: 3, pageSize: 100, hasMore: false }], [0, { total: 231, page: 4, pageSize: 100, hasMore: false }],
    ]);
    const seen = pages.flatMap((page) => page.items);
    expect(new Set(seen.map((item) => item.id)).size).toBe(231);
    expect(seen.map((item) => [item.operationalDate, item.employee.legajo])).toEqual([["2026-11-11", "PG-000"], ...people.map((item) => [D, item.legajo])]);
    for (const page of pages) expect(page.summary).toEqual({ total: 231, outcomes: { SIN_FICHADAS: 115, TURNO_PROGRAMADO: 116 }, comparison: { bothNotify: 39, onlyCurrent: 38, onlyFlexible: 76, noneNotifies: 78 } });
    expect(seen[0]).not.toHaveProperty("thresholds");
    expect(seen[0]!.scheduledShift).toEqual({ code: "M", startTime: "07:00", endTime: "15:00" });
    expect(await m.modes.evaluations(normalGroupId, { ...query, page: 1 })).toMatchObject({ summary: { total: 1 }, items: [{ employee: { legajo: "PG-002" } }] });
  });

  describe("límite de la jornada abierta", () => {
    const shiftOf = (employeeId: string) => holder.workShift.findFirstOrThrow({ where: { employeeId } });
    beforeEach(async () => {
      await holder.shiftTemplate.updateMany({ where: { shiftGroupId: groupId }, data: { absoluteOpenShiftLimitMinutes: 540 } });
      await holder.shiftTemplateVersion.updateMany({ data: { absoluteOpenShiftLimitMinutes: 540 } });
      await mode("FLEXIBLE_DIFERIDO");
    });

    it.each([["14:50", "mismo día"], ["22:50", "cruza la medianoche"]])("entrada %s en otro turno (%s): conserva un límite original mayor que los del grupo", async (from) => {
      await work(person.fixed, from, null);
      expect((await shiftOf(person.fixed)).maxAllowedMinutes).toBe(1200);
      // Repetir el post-proceso no lo cambia.
      for (let run = 0; run < 2; run += 1) await m.runner.evaluateShiftEntry(person.fixed, (await shiftOf(person.fixed)).id, at(from));
      expect(await shiftOf(person.fixed)).toMatchObject({ maxAllowedMinutes: 1200, status: "ABIERTO", shiftTemplateId: template.M });
    });

    it("en horario de su turno: rige el límite de su turno, como siempre", async () => {
      await work(person.fixed, "07:05", null);
      expect((await shiftOf(person.fixed)).maxAllowedMinutes).toBe(540);
    });

    it("post-proceso después del cierre: registra el turno adoptado y no toca el límite ni las horas", async () => {
      await punch(person.fixed, "IN", at("07:05"), false);
      await punch(person.fixed, "OUT", at("15:00"), false);
      const closed = await shiftOf(person.fixed);
      await m.worker.drainClockPunchPostProcess({ employeeIds: [person.fixed] });
      const after = await shiftOf(person.fixed);
      expect(after).toMatchObject({ status: "PROCESADO", maxAllowedMinutes: closed.maxAllowedMinutes, totalMinutes: closed.totalMinutes, shiftTemplateId: template.M });
      expect(after.endAt).toEqual(closed.endAt);
    });
  });

  // Tercera revisión (SMART_ATTENDANCE_NOTIFICATIONS.md §B.12).
  describe("atribución única: ausencias, sombra y fecha operativa", () => {
    const MON = "2026-11-09";
    const incidents = async (employeeId: string) => (await holder.attendanceInactivityIncident.findMany({ where: { employeeId }, orderBy: [{ operationalDate: "asc" }] })).map((row) => [row.operationalDate.toISOString().slice(0, 10), row.status]);
    const schedule = async (code: string, startTime: string, endTime: string, shiftGroupId: string) => {
      const { id } = await holder.shiftTemplate.create({ data: { code, name: code, startTime, endTime, crossesMidnight: endTime <= startTime, expectedMinutes: 480, entryToleranceBeforeMinutes: 10, entryToleranceAfterMinutes: 10, exitToleranceBeforeMinutes: 20, exitToleranceAfterMinutes: 20, shiftGroupId } });
      await holder.shiftTemplateVersion.updateMany({ where: { templateId: id }, data: { validFrom: day("2026-01-01") } });
      return id;
    };
    const newGroup = async (code: string) => (await holder.shiftGroup.create({ data: { code, name: code } })).id;
    /** Lunes con un turno y desde el martes con otro. */
    const assign = async (monday: string, tuesday: string) => {
      await holder.shiftAssignment.deleteMany({ where: { employeeId: person.fixed } });
      await holder.shiftAssignment.create({ data: { employeeId: person.fixed, shiftTemplateId: monday, effectiveFrom: day("2026-11-01"), effectiveTo: day(MON) } });
      await holder.shiftAssignment.create({ data: { employeeId: person.fixed, shiftTemplateId: tuesday, effectiveFrom: day(D) } });
    };
    /** Las jornadas agrupadas de una persona para RRHH: fecha y títulos. */
    const groups = async (employeeId: string) => (await holder.systemNotification.findMany({ where: { entityId: employeeId, recipientUserId: rrhh, operationalDate: { not: null } }, include: { incidents: { orderBy: { type: "asc" } } }, orderBy: { operationalDate: "asc" } }))
      .map((row) => [row.operationalDate!.toISOString().slice(0, 10), row.incidents.map((incident) => incident.title).sort()]);

    describe("el proceso tradicional no resuelve ausencias de la evaluación flexible", () => {
      it("fecha transcurrida, turno fijo: la entrada 00:15 de la noche anterior no justifica el día siguiente", async () => {
        await mode("FLEXIBLE_DIFERIDO", false, MON);
        await work(person.fixed, "00:15", "07:00");
        await evaluate();
        expect(await result(person.fixed)).toMatchObject({ outcome: "SIN_FICHADAS" });
        await m.missing.checkMissingEntriesForElapsedDate(D, at("+08:01"));
        await evaluate("+08:02");
        expect(await incidents(person.fixed)).toEqual([[D, "PENDIENTE"]]);
      });

      it("fecha transcurrida, bloque de rotación: ídem", async () => {
        await mode("FLEXIBLE_DIFERIDO", false, MON);
        await work(person.rotation, "03:30", "07:00");
        await evaluate();
        await m.missing.checkMissingEntriesForElapsedDate(D, at("+08:01"));
        await evaluate("+08:02");
        expect(await incidents(person.rotation)).toEqual([[D, "PENDIENTE"]]);
      });

      it("control intradiario, con la evaluación ya hecha el mismo día: ídem", async () => {
        const other = await newGroup("GD");
        await assign(template.M, await schedule("D1", "07:00", "15:00", other));
        await mode("FLEXIBLE_DIFERIDO", false, MON);
        await mode("FLEXIBLE_DIFERIDO", false, MON, other);
        await work(person.fixed, "00:15", "06:58");
        await evaluate("15:51");
        expect(await incidents(person.fixed)).toEqual([[D, "PENDIENTE"]]);
        await currentChecks("15:52", "18:00");
        expect(await incidents(person.fixed)).toEqual([[D, "PENDIENTE"]]);
      });

      it("la ausencia ya registrada sigue siendo de la evaluación flexible aunque después cambie la asignación", async () => {
        await mode("FLEXIBLE_DIFERIDO", false, MON);
        await work(person.fixed, "00:15", "07:00");
        await evaluate();
        await holder.shiftAssignment.updateMany({ where: { employeeId: person.fixed }, data: { shiftTemplateId: template.O } });
        await m.missing.checkMissingEntriesForElapsedDate(D, at("+08:01"));
        await m.inactivity.detectAttendanceInactivity(D);
        expect(await incidents(person.fixed)).toEqual([[D, "PENDIENTE"]]);
        // Y se corrige con las reglas con las que se evaluó: 15–23 es un turno de aquel grupo.
        await holder.workShift.create({ data: { employeeId: person.fixed, startAt: at("15:00"), endAt: at("23:00"), totalMinutes: 480, status: "PROCESADO" } });
        await evaluate("+08:03");
        expect(await incidents(person.fixed)).toEqual([[D, "RESUELTA"]]);
        expect(await result(person.fixed)).toMatchObject({ outcome: "TURNO_ALTERNATIVO", scheduledShift: { code: "M" } });
      });

      it("NORMAL: la falta de ingreso se sigue resolviendo sola con el ingreso", async () => {
        await mode("FLEXIBLE_DIFERIDO", false, MON);
        await currentChecks("07:11");
        expect(await incidents(person.normal)).toEqual([[D, "PENDIENTE"]]);
        await work(person.normal, "08:00", "15:00");
        await currentChecks("15:01");
        expect(await incidents(person.normal)).toEqual([[D, "RESUELTA"]]);
      });

      it("al pasar a un grupo NORMAL, la noche flexible anterior no justifica el día siguiente", async () => {
        await mode("FLEXIBLE_DIFERIDO", false, MON);
        await assign(template.M, template.O);
        await work(person.fixed, "00:15", "06:58");
        await currentChecks("07:11", "07:12");
        expect(await incidents(person.fixed)).toEqual([[D, "PENDIENTE"]]);
        expect(await groups(person.fixed)).toEqual([[D, ["Falta de ingreso"]]]);
      });
    });

    describe("la sombra no cambia nada real", () => {
      /** Todo lo productivo, sin identificadores. */
      const productive = async () => ({
        shifts: (await holder.workShift.findMany({ orderBy: [{ startAt: "asc" }, { employeeId: "asc" }] })).map((row) => [row.startAt.toISOString(), row.endAt?.toISOString() ?? null, row.totalMinutes, row.status, row.maxAllowedMinutes, Boolean(row.shiftTemplateId), row.scheduledStartAt?.toISOString() ?? null, (row.templateRulesSnapshot as { absoluteOpenShiftLimitMinutes?: number } | null)?.absoluteOpenShiftLimitMinutes ?? null]),
        hours: [await hours(person.fixed), await hours(person.rotation)].map(({ entries, breakdowns }) => ({ entries, breakdowns })),
        alerts: (await holder.shiftAlert.findMany({ orderBy: [{ actualAt: "asc" }, { type: "asc" }] })).map((row) => [row.type, row.status, row.actualAt!.toISOString(), row.differenceMinutes]),
        incidents: [await incidents(person.fixed), await incidents(person.rotation), await incidents(person.normal)],
        dates: (await holder.workShiftAttendanceDate.findMany({ orderBy: { entryAt: "asc" } })).map((row) => [row.entryAt.toISOString(), row.operationalDate.toISOString()]),
        notices: [await groups(person.fixed), await groups(person.rotation), await groups(person.normal)],
        evaluations: (await holder.flexibleShiftEvaluation.findMany({ where: { shadow: false }, orderBy: [{ operationalDate: "asc" }, { employee: { legajo: "asc" } }] })).map((row) => [row.operationalDate.toISOString(), row.outcome, (row.findings as Array<{ type: string; minutes: number | null }>).map((item) => [item.type, item.minutes]), (row.sessions as unknown[]).length]),
      });
      const days = async (...times: string[]) => { for (const time of times) { await currentChecks(time); await evaluate(time); } await m.missing.checkMissingEntriesForElapsedDate(MON, at("+20:00")); await m.missing.checkMissingEntriesForElapsedDate(D, at("+20:00")); await m.inactivity.detectAttendanceInactivity(MON); await m.inactivity.detectAttendanceInactivity(D); await evaluate("+20:01"); };

      /** GX: grupo que se prueba en sombra, con un turno que arranca pasada la medianoche. */
      async function setup(first: "FLEXIBLE" | "SOMBRA", shadow: boolean) {
        vi.setSystemTime(new Date(+at("05:00") - 86_400_000));
        await seed();
        const other = await newGroup("GX");
        const [x1, x2, x3] = [await schedule("X1", "08:00", "16:00", other), await schedule("X2", "00:30", "08:30", other), await schedule("X3", "22:30", "06:30", other)];
        await holder.shiftTemplate.updateMany({ where: { id: { in: [x1, x2, x3] } }, data: { absoluteOpenShiftLimitMinutes: 1300 } });
        await holder.shiftTemplateVersion.deleteMany({ where: { templateId: { in: [x1, x2, x3] }, validFrom: { gt: day("2026-01-01") } } });
        await holder.shiftTemplateVersion.updateMany({ where: { templateId: { in: [x1, x2, x3] } }, data: { absoluteOpenShiftLimitMinutes: 1300 } });
        await assign(...(first === "FLEXIBLE" ? [template.M, x1] : [x1, template.M]) as [string, string]);
        await mode("FLEXIBLE_DIFERIDO", false, MON);
        if (shadow) await mode("NORMAL", true, MON, other);
      }

      it.each<[string, "FLEXIBLE" | "SOMBRA", string, string | null]>([
        ["flexible → sombra, noche que también calza en un turno de la sombra", "FLEXIBLE", "00:20", "07:00"],
        ["flexible → sombra, sin salida", "FLEXIBLE", "00:20", null],
        ["flexible → sombra, entrada nocturna en horario", "FLEXIBLE", "-23:00", "07:00"],
        ["sombra → flexible, noche del día en sombra", "SOMBRA", "-22:40", "06:30"],
        ["sombra → flexible, entrada pasada la medianoche", "SOMBRA", "00:20", "07:00"],
        ["sombra → flexible, mañana del día flexible", "SOMBRA", "07:05", "15:00"],
      ])("%s: idéntico con y sin sombra", async (_name, first, from, to) => {
        const run = async (shadow: boolean) => {
          await setup(first, shadow);
          await work(person.fixed, from, to);
          await days("07:11", "08:11", "15:20", "23:59", "+07:11", "+08:00", "+09:10");
          return productive();
        };
        const without = await run(false);
        expect(without.evaluations.length).toBeGreaterThan(0);
        expect(await holder.flexibleShiftEvaluation.count({ where: { shadow: true } })).toBe(0);
        expect(await run(true)).toEqual(without);
        // La comparación se registró.
        expect(await holder.flexibleShiftEvaluation.count({ where: { shadow: true } })).toBeGreaterThan(0);
      });

      it("la jornada nocturna queda en la fecha flexible aunque el turno en sombra esté más cerca", async () => {
        await setup("FLEXIBLE", true);
        await work(person.fixed, "00:20", "07:00");
        await evaluate();
        expect(await result(person.fixed, MON)).toMatchObject({ shadow: false, outcome: "ALTERNATIVO_INCOMPLETO", detectedShift: { code: "N" } });
        expect((await incidents(person.fixed)).filter(([dateKey]) => dateKey === MON)).toEqual([]);
      });

      it("una sombra que falla no frena ni reprograma lo real", async () => {
        await setup("FLEXIBLE", true);
        await work(person.fixed, "00:20", "07:00");
        await holder.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION it_shadow() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.shadow THEN RAISE EXCEPTION 'falla IT'; END IF; RETURN NEW; END $$`);
        await holder.$executeRawUnsafe(`CREATE OR REPLACE TRIGGER it_shadow BEFORE INSERT ON "FlexibleShiftEvaluation" FOR EACH ROW EXECUTE FUNCTION it_shadow()`);
        const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
        try {
          expect(await evaluate()).toMatchObject({ failed: 0 });
          expect(await result(person.fixed, MON)).toMatchObject({ outcome: "ALTERNATIVO_INCOMPLETO" });
          expect(await result(person.rotation)).toMatchObject({ outcome: "SIN_FICHADAS" });
        } finally {
          errors.mockRestore();
          await holder.$executeRawUnsafe(`DROP TRIGGER IF EXISTS it_shadow ON "FlexibleShiftEvaluation"`);
        }
      });
    });

    describe("una sola fecha operativa por jornada", () => {
      const shiftOf = (employeeId: string) => holder.workShift.findFirstOrThrow({ where: { employeeId }, orderBy: { startAt: "asc" } });
      const nightGroup = [MON, ["Falta registrar la salida", "Posible llegada tarde"]];
      const monday = async () => (await groups(person.fixed)).filter(([dateKey]) => dateKey === MON);

      it("programado de día, trabaja la noche y ficha pasada la medianoche: falta de salida y tardanza en una sola notificación", async () => {
        await mode("FLEXIBLE_DIFERIDO", false, MON);
        await work(person.fixed, "00:15", null);
        await currentChecks("20:20");
        expect((await shiftOf(person.fixed)).status).toBe("FALTA_SALIDA");
        await evaluate();
        expect(await groups(person.fixed)).toEqual([nightGroup, [D, ["Posible ausencia"]]]);
      });

      it("rotación: ídem, con el bloque congelado en la entrada", async () => {
        await mode("FLEXIBLE_DIFERIDO", false, MON);
        await work(person.rotation, "03:30", null);
        await currentChecks("23:40");
        await evaluate();
        expect((await groups(person.rotation)).filter(([, titles]) => titles!.includes("Falta registrar la salida"))).toEqual([[MON, expect.any(Array)]]);
        expect((await groups(person.rotation)).map(([dateKey]) => dateKey)).toEqual([MON, D]);
      });

      it("cambio de grupo después de la entrada: los avisos siguientes van a la misma fecha", async () => {
        await mode("FLEXIBLE_DIFERIDO", false, MON);
        await work(person.fixed, "00:15", null);
        await holder.shiftAssignment.updateMany({ where: { employeeId: person.fixed }, data: { shiftTemplateId: template.O } });
        await currentChecks("20:20");
        expect((await groups(person.fixed)).filter(([, titles]) => titles!.includes("Falta registrar la salida"))).toEqual([[MON, ["Falta registrar la salida"]]]);
      });

      it("reintento después de un fallo, y evaluación agotada que se vuelve a pedir: la misma fecha", async () => {
        await mode("FLEXIBLE_DIFERIDO", false, MON);
        await work(person.fixed, "00:15", null);
        await currentChecks("20:20");
        await holder.$executeRawUnsafe(`ALTER TABLE "FlexibleShiftEvaluation" ADD CONSTRAINT it_fail CHECK (false) NOT VALID`);
        const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
        await evaluate();
        errors.mockRestore();
        await holder.$executeRawUnsafe(`ALTER TABLE "FlexibleShiftEvaluation" DROP CONSTRAINT it_fail`);
        await holder.flexibleEvaluationRetry.updateMany({ data: { status: "AGOTADA" } });
        await evaluate("+12:00");
        expect(await monday()).toEqual([[MON, ["Falta registrar la salida"]]]);
        await holder.flexibleEvaluationRetry.updateMany({ data: { status: "PENDIENTE", attemptCount: 0, nextAttemptAt: at("+12:00") } });
        await evaluate("+12:01");
        expect(await groups(person.fixed)).toEqual([nightGroup, [D, ["Posible ausencia"]]]);
      });

      it("productores simultáneos: una sola notificación por destinatario, persona y fecha", async () => {
        await mode("FLEXIBLE_DIFERIDO", false, MON);
        await work(person.fixed, "00:15", null);
        vi.setSystemTime(at(DUE));
        await m.repo.expireOpenWorkShifts(at("20:20"));
        const shift = await shiftOf(person.fixed);
        await Promise.all([
          ...Array.from({ length: 3 }, () => m.evaluation.runFlexibleShiftEvaluations(at(DUE))),
          ...(["JORNADA_EXTENDIDA", "CONCEPTO_NO_HABILITADO", "ACTIVIDAD_SOBRE_CARGA_MANUAL"] as const).map((type) => m.runner.createShiftAlert({ employeeId: person.fixed, workShiftId: shift.id, type, actualAt: at("20:20") })),
          ...Array.from({ length: 2 }, () => holder.$transaction((tx) => m.runner.createShiftAlert({ employeeId: person.fixed, workShiftId: shift.id, type: "POSIBLE_OLVIDO_SALIDA", actualAt: at("20:20"), db: tx as never }))),
        ]);
        expect((await groups(person.fixed)).map(([dateKey]) => dateKey)).toEqual([MON, D]);
        expect((await monday())[0]![1]).toHaveLength(5);
        expect((await groups(person.fixed))[1]).toEqual([D, ["Posible ausencia"]]);
      });

      it("la fecha queda fijada con la entrada; sólo se vuelve a determinar si se corrige esa hora", async () => {
        await mode("FLEXIBLE_DIFERIDO", false, MON);
        await work(person.fixed, "00:15", null);
        const pinned = async () => (await holder.workShiftAttendanceDate.findMany()).map((row) => [row.operationalDate.toISOString().slice(0, 10), row.entryAt.toISOString()]);
        expect(await pinned()).toEqual([[MON, at("00:15").toISOString()]]);
        const { id } = await shiftOf(person.fixed);
        await holder.workShift.update({ where: { id }, data: { startAt: at("07:02"), endAt: at("15:00"), status: "PROCESADO", totalMinutes: 478 } });
        await evaluate();
        expect(await pinned()).toEqual([[D, at("07:02").toISOString()]]);
        expect(await result(person.fixed)).toMatchObject({ outcome: "TURNO_PROGRAMADO" });
        expect(await result(person.fixed, MON)).toMatchObject({ outcome: "SIN_FICHADAS" });
      });

      it("NORMAL: la fecha de sus avisos es la de siempre aunque haya grupos flexibles", async () => {
        const run = async () => {
          await work(person.normal, "00:15", null);
          await currentChecks("20:20");
          return groups(person.normal);
        };
        const before = await run();
        vi.setSystemTime(at("05:00"));
        await seed();
        await mode("FLEXIBLE_DIFERIDO", false, MON);
        expect(await run()).toEqual(before);
        expect(await holder.workShiftAttendanceDate.count({ where: { workShift: { employeeId: person.normal } } })).toBe(0);
      });
    });
  });

  // Novena revisión (SMART_ATTENDANCE_NOTIFICATIONS.md §B.20).
  describe("reingreso todavía sin confirmar al evaluar (novena revisión)", () => {
    const attemptAt = (employeeId: string, time: string) => holder.clockPunchAttempt.create({ data: { requestId: randomUUID(), employeeId, punchType: "INGRESO", requestHash: "x", startedAt: at(time) } });
    const confirmed = (id: string) => holder.clockPunchAttempt.update({ where: { id }, data: { status: "COMPLETED" } });
    /** El grupo sólo tiene ese turno, así que su fecha se evalúa apenas termina. */
    const onlyShift = async (code: "M" | "N") => {
      const others = (["M", "T", "N"] as const).filter((item) => item !== code).map((item) => template[item]);
      await holder.shiftTemplateVersion.updateMany({ where: { templateId: { in: others } }, data: { status: "INACTIVO" } });
      await holder.shiftAssignment.updateMany({ where: { employeeId: person.fixed }, data: { shiftTemplateId: template[code] } });
      await holder.employee.update({ where: { id: person.rotation }, data: { status: "INACTIVO" } });
    };

    it.each<["M" | "N", string, string[][], string, string, string]>([
      ["M", "un tramo", [["07:00", "11:00"]], "15:51", "17:00", "17:01"],
      ["M", "varios tramos", [["07:00", "09:00"], ["10:00", "12:00"]], "15:51", "17:00", "17:01"],
      ["N", "cruza la medianoche", [["23:00", "+03:00"]], "+07:51", "+09:00", "+09:01"],
    ])("turno %s, %s: no hay incidencia definitiva hasta que el reingreso termina; después, una sola", async (code, _name, sessions, back, out, later) => {
      await onlyShift(code);
      await mode("FLEXIBLE_DIFERIDO");
      for (const [from, to] of sessions) await work(person.fixed, from!, to!);
      const attempt = await attemptAt(person.fixed, back);
      expect(await evaluate(back)).toMatchObject({ evaluated: 0, postponed: 1 });
      expect(await evaluate(back)).toMatchObject({ evaluated: 0 });
      // La espera no gasta intentos ni deja nada registrado.
      expect(await result(person.fixed)).toBeNull();
      expect(await notices(person.fixed)).toEqual([]);
      expect(await holder.flexibleEvaluationRetry.findMany({ where: { attemptCount: { gt: 0 } } })).toEqual([]);

      await confirmed(attempt.id);
      await punch(person.fixed, "IN", at(back));
      expect(await evaluate(back)).toMatchObject({ evaluated: 0 });
      expect(await result(person.fixed)).toBeNull(); // ya es una jornada abierta
      await punch(person.fixed, "OUT", at(out));
      await evaluate(later);
      const saved = await result(person.fixed);
      expect(saved!.sessions).toHaveLength(sessions.length + 1);
      const [alertsAfter, noticesAfter] = [await alerts(person.fixed), await notices(person.fixed)];
      // Lo que RRHH decide después no lo cambia otra corrida, ni se duplica nada.
      await holder.shiftAlert.updateMany({ where: { employeeId: person.fixed }, data: { status: "DESCARTADA", resolutionNote: "Revisada" } });
      await evaluate(later);
      expect(await holder.shiftAlert.findMany({ where: { employeeId: person.fixed, NOT: { status: "DESCARTADA", resolutionNote: "Revisada" } } })).toEqual([]);
      expect(await holder.shiftAlert.count({ where: { employeeId: person.fixed } })).toBe(alertsAfter.length);
      expect(await notices(person.fixed)).toEqual(noticesAfter);
      expect(await holder.flexibleShiftEvaluation.count({ where: { employeeId: person.fixed, operationalDate: day(D) } })).toBe(1);
    });

    it("el reingreso queda sin salida: se evalúa al vencer, sin afirmar una salida", async () => {
      await onlyShift("M");
      await mode("FLEXIBLE_DIFERIDO");
      await work(person.fixed, "07:00", "11:00");
      const attempt = await attemptAt(person.fixed, "15:51");
      await evaluate("15:51");
      await confirmed(attempt.id);
      await punch(person.fixed, "IN", at("15:51"));
      await currentChecks("+11:52");
      await evaluate("+11:53");
      expect(await result(person.fixed)).toMatchObject({ outcome: "SALIDA_FALTANTE" });
    });

    it("ingreso que es de otra fecha, de otra persona, o intento muerto: no frena esta evaluación", async () => {
      await mode("FLEXIBLE_DIFERIDO");
      await work(person.fixed, "07:00", "15:00");
      await work(person.rotation, "07:00", "11:00");
      await attemptAt(person.fixed, "+07:59"); // turno del día siguiente
      expect(await evaluate()).toMatchObject({ evaluated: 2, postponed: 0 });
      expect(await result(person.fixed)).toMatchObject({ outcome: "TURNO_PROGRAMADO" });
      expect(await result(person.rotation)).toMatchObject({ outcome: "PROGRAMADO_INCOMPLETO" });
    });

    it("el intento que nunca se confirmó deja de esperarse al vencer su plazo", async () => {
      await onlyShift("M");
      await mode("FLEXIBLE_DIFERIDO");
      await work(person.fixed, "07:00", "11:00");
      await attemptAt(person.fixed, "15:51");
      expect(await evaluate("15:51")).toMatchObject({ postponed: 1 });
      await evaluate("15:53");
      expect(await result(person.fixed)).toMatchObject({ outcome: "PROGRAMADO_INCOMPLETO" });
    });
  });

  describe("jornada procesada en NORMAL: un cambio posterior no la vuelve flexible (novena revisión)", () => {
    /** RRHH le cambia el turno desde esa misma fecha: termina la asignación anterior y crea la del grupo flexible. */
    const toFlexible = async () => {
      await holder.shiftAssignment.updateMany({ where: { employeeId: person.normal }, data: { effectiveTo: day("2026-11-09") } });
      await holder.shiftAssignment.create({ data: { employeeId: person.normal, shiftTemplateId: template.M, effectiveFrom: day(D) } });
    };
    const snapshot = async () => ({
      alerts: (await holder.shiftAlert.findMany({ where: { employeeId: person.normal }, orderBy: { type: "asc" } })).map((row) => [row.type, row.status, row.differenceMinutes]),
      notices: (await notices(person.normal)).sort(),
      hours: await hours(person.normal),
      incidents: (await holder.attendanceInactivityIncident.findMany({ where: { employeeId: person.normal }, orderBy: { operationalDate: "asc" } })).map((row) => [row.status, row.operationalDate.toISOString().slice(0, 10)]),
    });
    /** El mismo recorrido sin ningún grupo flexible y con uno: tienen que dar exactamente lo mismo. */
    async function sameAsNormal(run: () => Promise<unknown>, onlyD = false) {
      const results = [];
      for (const flexible of [false, true]) {
        vi.setSystemTime(at("05:00"));
        await seed();
        if (flexible) await mode("FLEXIBLE_DIFERIDO");
        await run();
        results.push(await snapshot());
      }
      if (onlyD) for (const item of results) item.incidents = item.incidents.filter(([, dateKey]) => dateKey === D);
      // Los ids de las plantillas cambian en cada siembra.
      for (const item of results) item.hours.shifts = item.hours.shifts.map((row) => row.filter((_, index) => index !== 4)) as typeof item.hours.shifts;
      expect(results[1]).toEqual(results[0]);
      return results[1]!;
    }
    const notReinterpreted = async () => {
      expect(await holder.workShiftAttendanceDate.count({ where: { workShift: { employeeId: person.normal } } })).toBe(0);
      expect(await result(person.normal)).toBeNull();
    };

    it("entrada tarde, cambio de asignación y salida anticipada: mismas alertas y avisos que NORMAL; la evaluación diferida no la toma", async () => {
      const after = await sameAsNormal(async () => {
        await currentChecks("07:11");
        await punch(person.normal, "IN", at("08:00"));
        await toFlexible();
        await currentChecks("08:05");
        await punch(person.normal, "OUT", at("13:00"));
        await currentChecks("13:05");
        await m.inactivity.detectAttendanceInactivity(D);
        await evaluate();
      }, true);
      expect(after.alerts.map(([type]) => type)).toEqual(expect.arrayContaining(["INGRESO_TARDE", "SALIDA_ANTICIPADA"]));
      await notReinterpreted();
    });

    it("sale y vuelve a entrar después del cambio: la fecha entera sigue en NORMAL, sin mezclar modalidades", async () => {
      await sameAsNormal(async () => {
        await work(person.normal, "07:00", "11:00");
        await toFlexible();
        await work(person.normal, "12:00", "15:00");
        await currentChecks("15:30");
        await evaluate();
      }, true);
      await notReinterpreted();
    });

    it("falta de salida después del cambio: vence y avisa igual que NORMAL", async () => {
      await sameAsNormal(async () => {
        await punch(person.normal, "IN", at("08:00"));
        await toFlexible();
        await currentChecks("+04:30");
        await evaluate();
      }, true);
      await notReinterpreted();
    });

    it("sólo rige para esa jornada: la siguiente, ya con la asignación nueva, es flexible", async () => {
      await mode("FLEXIBLE_DIFERIDO");
      await work(person.normal, "08:00", "15:00");
      await toFlexible();
      await work(person.normal, "+08:00", "+15:00");
      expect(await holder.shiftAlert.count({ where: { employeeId: person.normal, type: "INGRESO_TARDE" } })).toBe(1);
      vi.setSystemTime(new Date(+at(DUE) + 86_400_000));
      await evaluateAt(new Date(+at(DUE) + 86_400_000));
      expect(await result(person.normal)).toBeNull();
      expect(await result(person.normal, "2026-11-11")).toMatchObject({ outcome: "PROGRAMADO_INCOMPLETO" });
    });

    it("si se corrige expresamente la hora de entrada, se vuelve a determinar", async () => {
      await mode("FLEXIBLE_DIFERIDO");
      await work(person.normal, "08:00", "15:00");
      await toFlexible();
      await holder.workShift.updateMany({ where: { employeeId: person.normal }, data: { startAt: at("07:00"), totalMinutes: 480 } });
      await evaluate();
      expect(await result(person.normal)).toMatchObject({ outcome: "TURNO_PROGRAMADO" });
    });

    it("jornada flexible cuya entrada se corrige y se vuelve a la hora original: sigue siendo flexible", async () => {
      await mode("FLEXIBLE_DIFERIDO");
      await work(person.fixed, "08:00", "15:00");
      const { id } = await holder.workShift.findFirstOrThrow({ where: { employeeId: person.fixed } });
      const moveEntry = async (time: string) => {
        await holder.workShift.update({ where: { id }, data: { startAt: at(time) } });
        await m.runner.evaluateShiftExit(person.fixed, id, at("15:00"));
      };
      await moveEntry("07:00");
      await moveEntry("08:00");
      await evaluate();
      expect(await result(person.fixed)).toMatchObject({ outcome: "PROGRAMADO_INCOMPLETO" });
      expect(await alerts(person.fixed)).toEqual([["INGRESO_TARDE", 60]]);
    });

    it("cambio antes de procesar la entrada: todavía no se evaluó, así que rige la asignación nueva", async () => {
      await mode("FLEXIBLE_DIFERIDO");
      await punch(person.normal, "IN", at("08:00"), false);
      await toFlexible();
      await punch(person.normal, "OUT", at("15:00"));
      expect(await alerts(person.normal)).toEqual([]);
      await evaluate();
      expect(await result(person.normal)).toMatchObject({ outcome: "PROGRAMADO_INCOMPLETO" });
    });
  });

  describe("jornada que empezó flexible: un cambio posterior no la vuelve NORMAL (cierre funcional)", () => {
    /** RRHH le cambia el turno desde esa misma fecha: termina la asignación flexible y, si hay otra, la crea. */
    const reassign = async (templateId: string | null) => {
      await holder.shiftAssignment.updateMany({ where: { employeeId: person.fixed }, data: { effectiveTo: day("2026-11-09") } });
      if (templateId) await holder.shiftAssignment.create({ data: { employeeId: person.fixed, shiftTemplateId: templateId, effectiveFrom: day(D) } });
    };
    const toNormal = () => reassign(template.O);
    const allAlerts = async () => (await holder.shiftAlert.findMany({ where: { employeeId: person.fixed }, orderBy: { type: "asc" } })).map((row) => [row.type, row.differenceMinutes]);
    beforeEach(() => mode("FLEXIBLE_DIFERIDO"));

    it.each<[string, string, string, string, unknown[], string[]]>([
      ["tardanza del programado", "08:00", "15:00", "PROGRAMADO_INCOMPLETO", [["INGRESO_TARDE", 60]], ["Ingreso fuera de tolerancia"]],
      ["tardanza y salida anticipada de otro turno", "16:00", "22:00", "ALTERNATIVO_INCOMPLETO", [["POSIBLE_INGRESO_TARDE", 60], ["POSIBLE_SALIDA_ANTICIPADA", 60]], ["Posible llegada tarde", "Posible salida anticipada"]],
      ["otro turno completo", "15:00", "23:00", "TURNO_ALTERNATIVO", [], []],
    ])("%s: mismo resultado si pasa a NORMAL antes o después de salir, o si no cambia", async (_name, from, to, outcome, expectedAlerts, titles) => {
      for (const when of ["sin cambio", "antes de salir", "después de salir"]) {
        vi.setSystemTime(at("05:00"));
        await seed();
        await mode("FLEXIBLE_DIFERIDO");
        await punch(person.fixed, "IN", at(from));
        if (when === "antes de salir") await toNormal();
        await punch(person.fixed, "OUT", at(to));
        if (when === "después de salir") await toNormal();
        // Los chequeos de siempre tampoco la toman: ni falta de ingreso ni ausencia por el turno nuevo.
        await currentChecks("+00:30");
        await m.missing.checkMissingEntriesForElapsedDate(D, at("+00:31"));
        await m.inactivity.detectAttendanceInactivity(D);
        expect([when, await allAlerts()]).toEqual([when, []]);
        await evaluate();
        await evaluate("+08:30");
        expect([when, await result(person.fixed)]).toMatchObject([when, { outcome, scheduledShift: { code: "M" } }]);
        expect([when, await allAlerts()]).toEqual([when, expectedAlerts]);
        expect([when, (await notices(person.fixed)).sort()]).toEqual([when, titles.map((title) => [title, D])]);
        expect(await holder.attendanceInactivityIncident.count({ where: { employeeId: person.fixed } })).toBe(0);
      }
    }, 30_000);

    it.each(["fixed", "rotation"] as const)("se queda sin turno (%s): la tardanza se informa igual", async (who) => {
      await punch(person[who], "IN", at("08:00"));
      if (who === "fixed") await reassign(null);
      else await holder.shiftRotationCrewMember.updateMany({ where: { employeeId: person.rotation }, data: { effectiveTo: day("2026-11-09") } });
      await punch(person[who], "OUT", at("15:00"));
      await evaluate();
      expect(await alerts(person[who])).toEqual([["INGRESO_TARDE", 60]]);
      expect(await notices(person[who])).toEqual([["Ingreso fuera de tolerancia", D]]);
    });

    it("sale y vuelve a entrar después del cambio: una sola jornada flexible, con todos sus tramos", async () => {
      await work(person.fixed, "07:00", "11:00");
      await toNormal();
      await work(person.fixed, "12:00", "15:00");
      await evaluate();
      expect(await result(person.fixed)).toMatchObject({ outcome: "TURNO_PROGRAMADO", sessions: [expect.anything(), expect.anything()] });
      expect(await allAlerts()).toEqual([]);
    });

    it("jornada en curso al llegar la hora: espera y se evalúa al cerrarse", async () => {
      await punch(person.fixed, "IN", at("23:30"));
      await toNormal();
      expect(await evaluate()).toMatchObject({ postponed: 1 });
      await punch(person.fixed, "OUT", at("+08:05"));
      await evaluate("+08:10");
      expect(await result(person.fixed)).toMatchObject({ outcome: "ALTERNATIVO_INCOMPLETO" });
      expect(await alerts(person.fixed)).toEqual([["POSIBLE_INGRESO_TARDE", 30]]);
    });

    it("franco cargado después de entrar: no hay turno exigible y no se informa tardanza", async () => {
      await punch(person.fixed, "IN", at("08:00"));
      await toNormal();
      await holder.employeeDayOff.create({ data: { employeeId: person.fixed, date: day(D) } });
      await punch(person.fixed, "OUT", at("15:00"));
      await evaluate();
      expect((await allAlerts()).filter(([type]) => type !== "ACTIVIDAD_EN_FRANCO")).toEqual([]);
      expect(await result(person.fixed)).toBeNull();
    });

    it("la jornada se anula: no queda nada que evaluar con el turno anterior", async () => {
      await work(person.fixed, "08:00", "15:00");
      await toNormal();
      await holder.workShift.updateMany({ where: { employeeId: person.fixed }, data: { status: "ANULADO" } });
      await evaluate();
      expect(await result(person.fixed)).toBeNull();
      expect(await allAlerts()).toEqual([]);
      expect(await notices(person.fixed)).toEqual([]);
    });

    it("sólo rige para esa jornada: la siguiente se evalúa en NORMAL, en el momento", async () => {
      await work(person.fixed, "08:00", "15:00");
      await toNormal();
      await punch(person.fixed, "IN", at("+08:00"));
      expect(await allAlerts()).toEqual([["INGRESO_TARDE", 60]]);
      await punch(person.fixed, "OUT", at("+15:00"));
      vi.setSystemTime(new Date(+at(DUE) + 86_400_000));
      await evaluateAt(new Date(+at(DUE) + 86_400_000));
      expect(await allAlerts()).toEqual([["INGRESO_TARDE", 60], ["INGRESO_TARDE", 60]]);
      expect((await notices(person.fixed)).sort()).toEqual([["Ingreso fuera de tolerancia", D], ["Ingreso fuera de tolerancia", "2026-11-11"]]);
      expect(await holder.flexibleShiftEvaluation.count({ where: { employeeId: person.fixed } })).toBe(1);
    });

    it("cambio, salida y varios evaluadores a la vez: una evaluación, sin duplicar avisos", async () => {
      await punch(person.fixed, "IN", at("08:00"));
      await Promise.all([toNormal(), punch(person.fixed, "OUT", at("15:00"))]);
      vi.setSystemTime(at(DUE));
      await Promise.all(Array.from({ length: 4 }, () => m.evaluation.runFlexibleShiftEvaluations(at(DUE))));
      expect(await allAlerts()).toEqual([["INGRESO_TARDE", 60]]);
      expect(await notices(person.fixed)).toEqual([["Ingreso fuera de tolerancia", D]]);
    });
  });

  describe("cambio de modalidad del grupo con una noche en el medio (cierre funcional)", () => {
    const NEXT = "2026-11-11";
    const night = async () => {
      await holder.shiftAssignment.updateMany({ where: { employeeId: person.fixed }, data: { shiftTemplateId: template.N } });
      await punch(person.fixed, "IN", at("+00:20"));
      await punch(person.fixed, "OUT", at("+07:00"));
    };

    it("FLEXIBLE → NORMAL: la noche que empezó antes se evalúa como flexible; la siguiente avisa en el momento", async () => {
      await mode("FLEXIBLE_DIFERIDO");
      await mode("NORMAL", false, NEXT);
      await night();
      expect(await alerts(person.fixed)).toEqual([]);
      await evaluate();
      expect(await alerts(person.fixed)).toEqual([["INGRESO_TARDE", 80]]);
      expect(await notices(person.fixed)).toEqual([["Ingreso fuera de tolerancia", D]]);
      await punch(person.fixed, "IN", new Date(+at("+23:00") + 60 * 60_000));
      expect(await alerts(person.fixed)).toEqual([["INGRESO_TARDE", 80], ["INGRESO_TARDE", 60]]);
      expect(await result(person.fixed, NEXT)).toBeNull();
    });

    it("NORMAL → FLEXIBLE: la noche que empezó antes avisa en el momento y no se reinterpreta; la siguiente se difiere", async () => {
      await mode("FLEXIBLE_DIFERIDO", false, NEXT);
      await night();
      const before = { alerts: await alerts(person.fixed), notices: await notices(person.fixed) };
      expect(before.alerts).toContainEqual(["INGRESO_TARDE", 80]);
      await evaluate();
      expect({ alerts: await alerts(person.fixed), notices: await notices(person.fixed) }).toEqual(before);
      expect(await result(person.fixed)).toBeNull();
      await punch(person.fixed, "IN", new Date(+at("+23:00") + 60 * 60_000));
      expect(await alerts(person.fixed)).toEqual(before.alerts);
      expect(await holder.workShiftAttendanceDate.findMany({ select: { operationalDate: true } })).toEqual([{ operationalDate: day(NEXT) }]);
    });
  });

  describe("conexiones: nada pide otra dentro de una transacción (novena revisión)", { timeout: 90_000 }, () => {
    /** La app con su propio pool, chico. Con una sola conexión, una lectura global dentro de una transacción no puede terminar. */
    async function withPool<T>(connections: number, run: (small: Awaited<ReturnType<typeof loadModules>>) => Promise<T>): Promise<T> {
      const reduced = new URL(url!);
      reduced.searchParams.set("connection_limit", String(connections));
      reduced.searchParams.set("pool_timeout", "8");
      const previous = (globalThis as { prisma?: unknown }).prisma;
      delete (globalThis as { prisma?: unknown }).prisma;
      process.env.DATABASE_URL = reduced.toString();
      vi.resetModules();
      const small = await loadModules();
      try { return await run(small); } finally {
        small.worker.stopClockPunchPostProcessWorker();
        await small.prisma.$disconnect();
        process.env.DATABASE_URL = url;
        (globalThis as { prisma?: unknown }).prisma = previous;
      }
    }
    const jobs = async () => (await holder.clockPunchPostProcessJob.findMany({ orderBy: { createdAt: "asc" } })).map((job) => [job.kind, job.status, job.attemptCount]);

    it.each([["NORMAL", 1], ["NORMAL", 2], ["FLEXIBLE_DIFERIDO", 1], ["FLEXIBLE_DIFERIDO", 2]] as const)("grupos en %s, %i conexión(es), varias personas a la vez", async (value, connections) => {
      if (value !== "NORMAL") await mode(value);
      const people = [person.fixed, person.rotation, person.normal, person.unscheduled];
      for (const employeeId of people) await punch(employeeId, "IN", at("08:00"), false);
      const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
      try {
        await withPool(connections, async (small) => {
          const drain = () => Promise.all(people.map((employeeId) => small.worker.drainClockPunchPostProcess({ employeeIds: [employeeId] })));
          await drain();
          expect(await jobs()).toEqual(people.map(() => ["ENTRY", "COMPLETED", 1]));
          for (const employeeId of people) await punch(employeeId, "OUT", at("14:00"), false);
          await drain();
          expect((await jobs()).filter(([kind]) => kind === "EXIT")).toEqual(people.map(() => ["EXIT", "COMPLETED", 1]));
          vi.setSystemTime(at(DUE));
          await Promise.all([small.evaluation.runFlexibleShiftEvaluations(at(DUE)), small.missing.checkMissingEntriesForElapsedDate(D, at(DUE))]);
        });
      } finally { errors.mockRestore(); }
      const deferred = value === "NORMAL" ? null : { outcome: "PROGRAMADO_INCOMPLETO" };
      for (const employeeId of [person.fixed, person.rotation]) {
        if (deferred) expect(await result(employeeId)).toMatchObject(deferred);
        else expect(await result(employeeId)).toBeNull();
        expect((await alerts(employeeId)).map(([type]) => type).sort()).toEqual(expect.arrayContaining(["INGRESO_TARDE", "SALIDA_ANTICIPADA"]));
      }
      expect((await alerts(person.normal)).map(([type]) => type)).toEqual(["INGRESO_TARDE", "SALIDA_ANTICIPADA"]);
    });

    it.each(["NORMAL", "FLEXIBLE_DIFERIDO"] as const)("grupos en %s, 1 conexión: feriado convocado, jornada sin salida reemplazada por otra y vencimiento", async (value) => {
      if (value !== "NORMAL") await mode(value);
      const rule = await holder.doubleHourRule.create({ data: { name: "Feriado IT", recurrenceType: "FECHA", fromDate: day(D), toDate: day(D), multiplier: 2, kind: "FERIADO", reason: "it" } });
      await holder.specialHourRuleDate.create({ data: { ruleId: rule.id, date: day(D) } as never });
      await holder.holidayWorkAssignment.create({ data: { employeeId: person.fixed, date: day(D), shiftTemplateId: template.M } });
      const people = [person.fixed, person.rotation, person.normal];
      for (const employeeId of people) await punch(employeeId, "IN", at("08:00"), false);
      const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
      try {
        await withPool(1, async (small) => {
          const drain = () => Promise.all(people.map((employeeId) => small.worker.drainClockPunchPostProcess({ employeeIds: [employeeId] })));
          await drain();
          for (const employeeId of people) await punch(employeeId, "IN", at("+07:00"), false);
          await drain();
          expect((await jobs()).sort()).toEqual([...people.map(() => ["ENTRY", "COMPLETED", 1]), ...people.map(() => ["ROLLOVER_ENTRY", "COMPLETED", 1])]);
          vi.setSystemTime(at("+12:00"));
          await small.evaluation.runFlexibleShiftEvaluations(at("+12:00"));
        });
        expect(errors).not.toHaveBeenCalled();
      } finally { errors.mockRestore(); }
      for (const employeeId of people) expect((await notices(employeeId)).filter(([title]) => title === "Falta registrar la salida")).toHaveLength(1);
      expect((await result(person.fixed))?.outcome ?? null).toBe(value === "NORMAL" ? null : "SALIDA_FALTANTE");
    });
  });

  describe("historia y configuración", () => {
    it("versiones de plantilla: un alta rige ese día, un cambio desde el siguiente y lo irrelevante no crea versión", async () => {
      const [{ today }] = await holder.$queryRawUnsafe<[{ today: string }]>(`SELECT (now() AT TIME ZONE 'America/Argentina/Cordoba')::date::text AS today`);
      const created = await holder.shiftTemplate.create({ data: { code: "V", name: "V", startTime: "09:00", endTime: "14:00", expectedMinutes: 300, shiftGroupId: groupId } });
      const versions = async () => (await holder.shiftTemplateVersion.findMany({ where: { templateId: created.id }, orderBy: { validFrom: "asc" } })).map((row) => [Math.round((+row.validFrom - +day(today)) / 86_400_000), row.startTime, row.status]);
      await holder.shiftTemplate.update({ where: { id: created.id }, data: { description: "sin efecto" } });
      expect(await versions()).toEqual([[0, "09:00", "ACTIVO"]]);
      await holder.shiftTemplate.update({ where: { id: created.id }, data: { startTime: "10:00" } });
      expect(await versions()).toEqual([[0, "09:00", "ACTIVO"], [1, "10:00", "ACTIVO"]]);
      await holder.shiftTemplate.delete({ where: { id: created.id } });
      expect(await versions()).toEqual([[0, "09:00", "ACTIVO"], [1, "10:00", "INACTIVO"]]);
    });

    it("modalidad: por defecto NORMAL; sólo cambia desde mañana y queda auditada", async () => {
      vi.setSystemTime(at("12:00"));
      expect((await m.modes.get(groupId)).current).toMatchObject({ mode: "NORMAL", shadow: false });
      await expect(m.modes.set(groupId, { mode: "FLEXIBLE_DIFERIDO", shadow: false, effectiveFrom: D })).rejects.toMatchObject({ code: "SHIFT_GROUP_MODE_NOT_FUTURE" });
      const after = await m.modes.set(groupId, { mode: "FLEXIBLE_DIFERIDO", shadow: false, effectiveFrom: "2026-11-11" }, { userId: rrhh });
      expect(after).toMatchObject({ current: { mode: "NORMAL" }, history: [{ mode: "FLEXIBLE_DIFERIDO", effectiveFrom: "2026-11-11" }] });
      expect(await holder.auditLog.count({ where: { entity: "ShiftGroup", entityId: groupId } })).toBe(1);
    });

    it("listado: modalidad vigente y próximo cambio que la modifica; la sombra se informa como NORMAL", async () => {
      vi.setSystemTime(at("12:00"));
      await mode("FLEXIBLE_DIFERIDO");
      await mode("FLEXIBLE_DIFERIDO", false, "2026-11-12");
      await mode("NORMAL", false, "2026-11-15");
      await mode("NORMAL", true, "2026-11-01", normalGroupId);
      expect(await m.modes.overview()).toEqual(new Map([
        [groupId, { mode: "FLEXIBLE_DIFERIDO", next: { mode: "NORMAL", effectiveFrom: "2026-11-15" } }],
        [normalGroupId, { mode: "NORMAL", next: null }],
      ]));
    });

    it("reemplazar un cambio programado conserva los anteriores, informa el autor y audita lo reemplazado, también con dos a la vez", async () => {
      vi.setSystemTime(at("12:00"));
      await mode("FLEXIBLE_DIFERIDO");
      const set = (value: "NORMAL" | "FLEXIBLE_DIFERIDO") => m.modes.set(groupId, { mode: value, shadow: false, effectiveFrom: "2026-11-12" }, { userId: rrhh });
      await Promise.all([set("NORMAL"), set("NORMAL"), set("NORMAL")]);
      const { history } = await set("FLEXIBLE_DIFERIDO");
      expect(history.map((row) => [row.effectiveFrom, row.mode, row.createdByName])).toEqual([["2026-11-12", "FLEXIBLE_DIFERIDO", "RRHH IT"], ["2026-11-10", "FLEXIBLE_DIFERIDO", null]]);
      const logs = await holder.auditLog.findMany({ where: { entity: "ShiftGroup", entityId: groupId } });
      const before = logs.map((row) => (row.before as { mode?: string } | null)?.mode ?? null);
      expect(before.filter((value) => value === null)).toHaveLength(1);
      expect(before.filter((value) => value === "NORMAL")).toHaveLength(3);
    });
  });

  // Estabilización final (SMART_ATTENDANCE_NOTIFICATIONS.md §B.13).
  describe("estabilización: control diario, logs, escrituras concurrentes y reintentos agotados", () => {
    const incidents = async (employeeId: string) => (await holder.attendanceInactivityIncident.findMany({ where: { employeeId }, orderBy: [{ operationalDate: "asc" }, { scheduledStartAt: "asc" }] })).map((row) => [row.operationalDate.toISOString().slice(0, 10), row.status]);
    /** El turno deja de tener horario; `controlsDailyAbsence`: exige actividad en el día. */
    const removeSchedule = (id: string, controlsDailyAbsence: boolean) => holder.shiftTemplate.update({ where: { id }, data: { scheduleType: "SIN_HORARIO_FIJO", startTime: null, endTime: null, crossesMidnight: false, controlsDailyAbsence, expectedMinutes: null, entryToleranceBeforeMinutes: 0, entryToleranceAfterMinutes: 0, exitToleranceBeforeMinutes: 0, exitToleranceAfterMinutes: 0 } });
    const holiday = async (employeeId: string) => {
      const rule = await holder.doubleHourRule.create({ data: { name: "Feriado IT", recurrenceType: "FECHA", fromDate: day(D), toDate: day(D), multiplier: 2, kind: "FERIADO", reason: "it" } });
      await holder.specialHourRuleDate.create({ data: { ruleId: rule.id, date: day(D) } as never });
      await holder.holidayWorkAssignment.create({ data: { employeeId, date: day(D) } });
    };
    /** El control diario corre a las 00:05, antes que la evaluación flexible, y otra vez después. */
    const daily = async (time: string) => { vi.setSystemTime(at(time)); return m.inactivity.detectAttendanceInactivity(D); };

    describe("control diario sin horario", () => {
      beforeEach(() => mode("FLEXIBLE_DIFERIDO"));

      it.each([["pasa a control diario sin horario", false], ["convocatoria a feriado que queda sin horario", true]])("%s: la fecha sigue siendo de la evaluación flexible", async (_name, convoked) => {
        if (convoked) await holiday(person.fixed);
        await removeSchedule(template.M, !convoked);
        await daily("+00:05");
        expect(await incidents(person.fixed)).toEqual([]);
        // Trabajó el turno de la noche, con el ingreso pasada la medianoche.
        await work(person.fixed, "+00:20", "+07:00");
        await evaluate();
        expect(await result(person.fixed)).toMatchObject({ outcome: "ALTERNATIVO_INCOMPLETO" });
        await daily("+09:00");
        expect(await incidents(person.fixed)).toEqual([]);
        expect(await notices(person.fixed)).toEqual([["Posible llegada tarde", D]]);
      });

      it("ausencia real: una sola incidencia, de la evaluación flexible, aunque el control diario se repita", async () => {
        await removeSchedule(template.M, true);
        await daily("+00:05");
        await evaluate();
        await daily("+09:00");
        await daily("+09:05");
        expect(await incidents(person.fixed)).toEqual([[D, "PENDIENTE"]]);
        expect(await notices(person.fixed)).toEqual([["Posible ausencia", D]]);
      });

      it("fecha ya evaluada: una asignación posterior a control diario no la vuelve a juzgar", async () => {
        await work(person.fixed, "+00:20", "+07:00");
        await evaluate();
        await holder.shiftTemplate.update({ where: { id: template.ST }, data: { controlsDailyAbsence: true } });
        await holder.shiftAssignment.updateMany({ where: { employeeId: person.fixed }, data: { shiftTemplateId: template.ST } });
        await daily("+09:00");
        expect(await incidents(person.fixed)).toEqual([]);
      });

      it("lo que nunca fue flexible conserva su control diario: S/T del grupo, NORMAL que pierde el horario y convocado sin turno", async () => {
        await holder.shiftTemplate.update({ where: { id: template.ST }, data: { controlsDailyAbsence: true } });
        await removeSchedule(template.O, true);
        await daily("+00:05");
        for (const who of [person.unscheduled, person.normal]) expect(await notices(who)).toEqual([["Sin actividad registrada", D]]);
        await holder.attendanceInactivityIncident.deleteMany();
        await holder.shiftAssignment.deleteMany({ where: { employeeId: person.normal } });
        await holiday(person.normal);
        await daily("+00:10");
        expect(await incidents(person.normal)).toEqual([[D, "PENDIENTE"]]);
      });
    });

    it("feriado: al devolver la obligación no se reabre una ausencia que la evaluación flexible descartó", async () => {
      await mode("FLEXIBLE_DIFERIDO");
      await evaluate();
      expect(await incidents(person.fixed)).toEqual([[D, "PENDIENTE"]]);
      const { HOLIDAY_RELEASED_NOTE } = await import("../shifts/holidayObligation");
      await holder.attendanceInactivityIncident.updateMany({ where: { employeeId: person.fixed }, data: { status: "RESUELTA", reviewNote: HOLIDAY_RELEASED_NOTE } });
      const restore = () => m.prisma.$transaction((tx) => m.inactivity.restoreIncidentsWithObligation(tx, D, new Map([[person.fixed, [at("07:00")]]])));
      // Trabajó el turno de la noche: la ausencia ya no corresponde.
      await holder.workShift.create({ data: { employeeId: person.fixed, startAt: at("+00:20"), endAt: at("+07:00"), totalMinutes: 400, status: "PROCESADO" } });
      await evaluate("+08:05");
      expect(await result(person.fixed)).toMatchObject({ outcome: "ALTERNATIVO_INCOMPLETO" });
      await restore();
      expect(await incidents(person.fixed)).toEqual([[D, "RESUELTA"]]);
      // Si sigue siendo una ausencia, sí vuelve.
      await holder.flexibleShiftEvaluation.updateMany({ where: { employeeId: person.fixed }, data: { outcome: "SIN_FICHADAS" } });
      await restore();
      expect(await incidents(person.fixed)).toEqual([[D, "PENDIENTE"]]);
    });

    it("NORMAL: la resolución automática no pisa la decisión de RRHH tomada mientras corría", async () => {
      await currentChecks("07:11");
      await work(person.normal, "08:00", "15:00");
      const original = m.prisma.attendanceInactivityIncident.updateMany;
      m.prisma.attendanceInactivityIncident.updateMany = (async (args: never) => {
        await holder.attendanceInactivityIncident.updateMany({ where: { employeeId: person.normal }, data: { status: "DESCARTADA", reviewedByUserId: rrhh, reviewNote: "Avisó" } });
        return original.call(m.prisma.attendanceInactivityIncident, args);
      }) as never;
      try { await currentChecks("15:01"); } finally { m.prisma.attendanceInactivityIncident.updateMany = original; }
      expect(await holder.attendanceInactivityIncident.findFirst({ where: { employeeId: person.normal } })).toMatchObject({ status: "DESCARTADA", reviewNote: "Avisó", reviewedByUserId: rrhh });
    });

    describe("fallos: logs y avisos", () => {
      const PRIVATE = /Prueba|fixed|rotation|FX-|no registra fichadas|Posible ausencia/;
      const logged = (spy: { mock: { calls: unknown[][] } }) => spy.mock.calls.map((call) => JSON.stringify(call, (_key, value) => (value instanceof Error ? `${value.name} ${value.message}` : value)));
      let spy: ReturnType<typeof vi.spyOn>;
      beforeEach(() => { spy = vi.spyOn(console, "error").mockImplementation(() => undefined); });
      afterEach(async () => {
        spy.mockRestore();
        await holder.$executeRawUnsafe(`ALTER TABLE "SystemNotificationIncident" DROP CONSTRAINT IF EXISTS it_fail`);
        await holder.$executeRawUnsafe(`DROP TRIGGER IF EXISTS it_leak ON "FlexibleShiftEvaluation"`);
      });
      /** La base rechaza el aviso y su error incluye la fila entera (nombre, legajo y texto). */
      const rejectNotices = () => holder.$executeRawUnsafe(`ALTER TABLE "SystemNotificationIncident" ADD CONSTRAINT it_fail CHECK (title = '') NOT VALID`);

      it("la publicación de una ausencia falla: el log sólo tiene códigos, fecha e identificador técnico", async () => {
        await mode("FLEXIBLE_DIFERIDO");
        await rejectNotices();
        expect(await evaluate()).toMatchObject({ failed: 2 });
        const lines = logged(spy);
        expect(lines).toHaveLength(2);
        for (const line of lines) {
          expect(line).toContain("FLEXIBLE_SHIFT_EVALUATION_FAILED");
          expect(line).toContain(D);
          expect(line).toContain("23514"); // qué restricción falló sigue siendo diagnosticable
          expect(line).not.toMatch(PRIVATE);
        }
        expect((await holder.flexibleEvaluationRetry.findMany()).map((row) => row.lastErrorCode).join()).not.toMatch(PRIVATE);
      });

      it("sombra: ídem", async () => {
        await mode("NORMAL", true);
        await holder.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION it_leak() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Prueba fixed, legajo FX-2'; END $$`);
        await holder.$executeRawUnsafe(`CREATE OR REPLACE TRIGGER it_leak BEFORE INSERT ON "FlexibleShiftEvaluation" FOR EACH ROW EXECUTE FUNCTION it_leak()`);
        await evaluate();
        expect(logged(spy).length).toBeGreaterThan(0);
        for (const line of logged(spy)) expect(line).not.toMatch(PRIVATE);
        spy.mockClear();
        const original = m.prisma.shiftGroupEvaluationMode.findMany;
        m.prisma.shiftGroupEvaluationMode.findMany = (() => Promise.reject(new Error("Prueba fixed, legajo FX-2"))) as never;
        try { await m.evaluation.runFlexibleShadowEvaluations(at("+08:10")); } finally { m.prisma.shiftGroupEvaluationMode.findMany = original; }
        expect(logged(spy).join()).toContain("FLEXIBLE_SHIFT_SHADOW_RUN_FAILED");
        expect(logged(spy).join()).not.toMatch(PRIVATE);
      });

      it("alerta inmediata y falta de salida que no se pudieron avisar: ídem", async () => {
        await work(person.normal, "07:00", null);
        await rejectNotices();
        const shift = await holder.workShift.findFirstOrThrow({ where: { employeeId: person.normal } });
        await m.runner.createShiftAlert({ employeeId: person.normal, workShiftId: shift.id, type: "INGRESO_TARDE", actualAt: shift.startAt, differenceMinutes: 60 });
        await m.timeEntries.notifyMissingExit(person.normal, shift.id, shift.startAt);
        const lines = logged(spy);
        expect(lines.join()).toMatch(/SHIFT_ALERT_NOTIFY_FAILED.*MISSING_EXIT_NOTIFY_FAILED/);
        for (const line of lines) expect(line).not.toMatch(/Failing row|fuera de tolerancia|Falta de salida|Prueba/);
      });

      it("reintentos agotados: RRHH recibe un único aviso por fecha, sin nombres; la sombra no avisa", async () => {
        await mode("FLEXIBLE_DIFERIDO");
        await rejectNotices();
        await evaluate();
        await holder.flexibleEvaluationRetry.updateMany({ data: { attemptCount: 29, nextAttemptAt: at("05:00") } });
        await Promise.all([evaluate("+08:10"), evaluate("+08:10")]);
        expect((await holder.flexibleEvaluationRetry.findMany()).map((row) => row.status)).toEqual(["AGOTADA", "AGOTADA"]);
        const own = await holder.systemNotification.findMany({ where: { type: "EVALUACION_NO_COMPLETADA" } });
        expect(own.reduce((sum, row) => sum + Number(/^(\d+)/.exec(row.message)?.[1]), 0)).toBe(2);
        expect(own.every((row) => row.recipientUserId === rrhh && row.status === "NO_LEIDA" && row.operationalDate === null)).toBe(true);
        expect(JSON.stringify(own)).not.toMatch(/Prueba|FX-/);
        const before = own.length;
        await evaluate("+08:20");
        expect(await holder.systemNotification.count({ where: { type: "EVALUACION_NO_COMPLETADA" } })).toBe(before);

        await holder.flexibleEvaluationRetry.updateMany({ data: { shadow: true, status: "PENDIENTE", attemptCount: 29, nextAttemptAt: at("05:00") } });
        await holder.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION it_leak() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'x'; END $$`);
        await holder.$executeRawUnsafe(`CREATE OR REPLACE TRIGGER it_leak BEFORE INSERT ON "FlexibleShiftEvaluation" FOR EACH ROW EXECUTE FUNCTION it_leak()`);
        await holder.shiftGroupEvaluationMode.updateMany({ data: { mode: "NORMAL", shadow: true } });
        await evaluate("+08:30");
        expect((await holder.flexibleEvaluationRetry.findMany({ where: { shadow: true } })).map((row) => row.status)).toContain("AGOTADA");
        expect(await holder.systemNotification.count({ where: { type: "EVALUACION_NO_COMPLETADA" } })).toBe(before);
      });
    });

    it("un reintento pedido por RRHH mientras se intentaba no queda pisado por el resultado viejo", async () => {
      const { flexibleEvaluationRetryRepository: retries, MAX_RETRY_ATTEMPTS } = await import("../shifts/flexibleEvaluationRetry.repository");
      const now = at("12:00");
      await retries.record(D, [{ employeeId: person.fixed, shiftGroupId: groupId, reason: "ERROR", error: new Error() }, { employeeId: person.rotation, shiftGroupId: groupId, reason: "ERROR", error: new Error() }], at("05:00"), false);
      await holder.flexibleEvaluationRetry.updateMany({ data: { attemptCount: MAX_RETRY_ATTEMPTS - 1 } });
      const rows = await retries.claimDue(now, 10, false);
      await m.modes.retryPendingEvaluations(groupId, { userId: rrhh });
      await retries.fail(rows[0]!, new Error(), now);
      await retries.wait([rows[1]!], now);
      expect((await holder.flexibleEvaluationRetry.findMany()).map((row) => [row.status, row.attemptCount, row.reason])).toEqual([["PENDIENTE", 0, "ERROR"], ["PENDIENTE", 0, "ERROR"]]);
    });
  });
});
