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
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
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
  const [{ createApp }, { env }, { prisma }, worker, { timeEntriesRepository }, credentials, evaluation, missing, inactivity, monitor, modes] = await Promise.all([
    import("../../app"), import("../../config/env"), import("../../shared/prisma/client"), import("./clockPunchPostProcess.worker"),
    import("../time-entries/timeEntries.repository"), import("../../shared/security/clockDeviceCredentials"), import("../shifts/flexibleShiftEvaluation.service"),
    import("../time-entries/missingEntry.service"), import("../time-entries/attendanceInactivity.service"), import("../shifts/openShiftMonitor.service"),
    import("../shifts/shiftGroupEvaluationMode.service"),
  ]);
  return { createApp, env, prisma, worker, repo: timeEntriesRepository, credentials, evaluation, missing, inactivity, monitor, modes: modes.shiftGroupEvaluationModeService };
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

  async function punch(employeeId: string, punchType: "IN" | "OUT", instant: Date) {
    vi.setSystemTime(instant);
    const response = await fetch(`${baseUrl}/clock/photo-punch`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `ClockDevice ${device.id}.${device.secret}` },
      body: JSON.stringify({ requestId: randomUUID(), employeeId, punchType, photo: PHOTO, faceValidationStatus: "VALID", faceDetectionScore: 0.97 }),
    });
    expect({ status: response.status, body: response.status === 201 ? null : await response.json() }).toEqual({ status: 201, body: null });
    await m.worker.drainClockPunchPostProcess({ employeeIds: [employeeId] });
  }
  /** Una jornada fichada; `to` null = sin salida. */
  async function work(employeeId: string, from: string, to: string | null) {
    await punch(employeeId, "IN", at(from));
    if (to) await punch(employeeId, "OUT", at(to));
  }
  const mode = (value: "NORMAL" | "FLEXIBLE_DIFERIDO", shadow = false, from = "2026-11-10", shiftGroupId = groupId) =>
    holder.shiftGroupEvaluationMode.create({ data: { shiftGroupId, mode: value, shadow, effectiveFrom: day(from) } });
  const evaluate = async (time = DUE) => { vi.setSystemTime(at(time)); return m.evaluation.runFlexibleShiftEvaluations(at(time)); };
  const result = (employeeId: string, dateKey = D) => holder.flexibleShiftEvaluation.findUnique({ where: { employeeId_operationalDate: { employeeId, operationalDate: day(dateKey) } } });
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
      await m.repo.expireOpenWorkShifts(at(time));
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
    expect(await messages(person.rotation)).toMatch(/Serían 1 h de tardanza\..*Serían 50 min de salida anticipada\./);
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
    const report = await m.modes.evaluations(groupId, { dateFrom: D, dateTo: D });
    expect(report.summary).toEqual({ total: 2, outcomes: { TURNO_ALTERNATIVO: 1, PROGRAMADO_INCOMPLETO: 1 }, comparison: { bothNotify: 1, onlyCurrent: 1, onlyFlexible: 0, noneNotifies: 0 } });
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
  });
});
