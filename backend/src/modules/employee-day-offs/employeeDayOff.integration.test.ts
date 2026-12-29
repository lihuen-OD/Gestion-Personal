/**
 * Francos históricos (§19) y gestión individual (docs/decisions/EMPLOYEE_DAY_OFF.md §20) contra
 * PostgreSQL REAL: fichada real por la app (createApp → /clock/photo-punch), post-proceso durable
 * real y contabilidad real de la grilla. Los francos históricos se insertan directo; los nuevos, por el servicio. Sólo el object storage primario se reemplaza por uno en memoria.
 *
 * Opt-in: sólo corre con `DAY_OFF_IT_DATABASE_URL` → `localhost`, base `clock_it*` PROPIA con el
 * schema de este commit (migraciones aplicadas con `prisma db execute`, nunca `db push`). VACÍA la
 * base al empezar. Nunca usa el DATABASE_URL del .env y verifica `current_database()`.
 */
import { attendanceNotices } from "../workforce-management/attendanceNotices.fixture";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const url = process.env.DAY_OFF_IT_DATABASE_URL;

vi.mock("../../shared/storage/neonObjectStorage.provider", async () => ({
  neonObjectStorageProvider: (await import("../../shared/testing/inMemoryObjectStorage")).inMemoryObjectStorage.provider,
}));

const PHOTO = `data:image/jpeg;base64,${Buffer.alloc(6000, 1).toString("base64")}`;
const MINUTE = 60_000;
const EMPLOYEES = ["before", "concurrent", "holiday", "outside", "individual", "transfer", "closed", "neighbor"] as const;
type EmployeeKey = (typeof EMPLOYEES)[number];

type Modules = {
  env: typeof import("../../config/env").env;
  prisma: typeof import("../../shared/prisma/client").prisma;
  worker: typeof import("../clock/clockPunchPostProcess.worker");
  dayOffs: typeof import("./employeeDayOff.service").employeeDayOffService;
  activity: typeof import("./employeeDayOffActivity");
  employees: typeof import("../employees/employees.service").employeesService;
  timeEntries: typeof import("../time-entries/timeEntries.service").timeEntriesService;
  holiday: typeof import("../shifts/holidayWorkAssignment.service").holidayWorkAssignmentService;
  datetime: typeof import("../../shared/datetime/argentinaTime");
};

describe.skipIf(!url)("Francos contra PostgreSQL local", () => {
  let m: Modules;
  let holder: PrismaClient;
  let server: Server;
  let baseUrl: string;
  let device: { id: string; secret: string };
  let originalPunchPhotoProvider: Modules["env"]["PUNCH_PHOTO_STORAGE_PROVIDER"];
  const ids: Record<string, string> = {};
  const employeeId = (key: EmployeeKey) => ids[key]!;
  let rrhh: Express.AuthUser;
  let supervisor: Express.AuthUser;

  async function punch(key: EmployeeKey, punchType: "IN" | "OUT") {
    const response = await fetch(`${baseUrl}/clock/photo-punch`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `ClockDevice ${device.id}.${device.secret}` },
      body: JSON.stringify({ requestId: randomUUID(), employeeId: employeeId(key), punchType, photo: PHOTO, faceValidationStatus: "VALID", faceDetectionScore: 0.97 }),
    });
    return response.status;
  }

  /** Retrocede la jornada abierta para producir minutos reales y salir del cooldown. */
  async function ageOpenShift(key: EmployeeKey, minutes: number) {
    const shift = await holder.workShift.findFirstOrThrow({ where: { employeeId: employeeId(key), status: "ABIERTO" } });
    const startAt = new Date(shift.startAt.getTime() - minutes * MINUTE);
    await holder.workShift.update({ where: { id: shift.id }, data: { startAt } });
    await holder.attendancePunch.update({ where: { id: shift.startPunchId! }, data: { timestamp: startAt } });
    return { workShiftId: shift.id, startAt };
  }

  /** IN → 60 min → OUT, con el post-proceso drenado. Devuelve la jornada y su fecha operativa (sin turno = fecha del ingreso). */
  async function workOneHour(key: EmployeeKey, beforeDrain?: (dateKey: string) => Promise<void>) {
    expect(await punch(key, "IN")).toBe(201);
    const { workShiftId, startAt } = await ageOpenShift(key, 60);
    const dateKey = m.datetime.argentinaDateKey(startAt);
    await beforeDrain?.(dateKey);
    await m.worker.drainClockPunchPostProcess({ employeeIds: [employeeId(key)] });
    expect(await punch(key, "OUT")).toBe(201);
    await m.worker.drainClockPunchPostProcess({ employeeIds: [employeeId(key)] });
    return { workShiftId, dateKey };
  }

  /** Total trabajado y minutos sin computar de la grilla real, sumando los períodos de la jornada. */
  async function gridTotals(key: EmployeeKey) {
    const entries = await holder.timeEntry.findMany({ where: { employeeId: employeeId(key) }, select: { period: true } });
    let worked = 0;
    let uncounted = 0;
    for (const period of new Set(entries.map((entry) => entry.period))) {
      const grid = await m.employees.getTimeGrid(employeeId(key), { period, includeDetails: false } as never, rrhh);
      worked += grid.accounting.totalWorkedMinutes;
      uncounted += grid.accounting.dayOffUncountedMinutes;
    }
    return { worked, uncounted };
  }

  const dayOffAlerts = (workShiftId: string) => holder.shiftAlert.findMany({ where: { workShiftId, type: "ACTIVIDAD_EN_FRANCO" } });
  const dayOffNotices = async (workShiftId: string) => attendanceNotices(holder, { entityType: "ShiftAlert", entityId: { in: (await dayOffAlerts(workShiftId)).map((alert) => alert.id) } });

  beforeAll(async () => {
    const parsed = new URL(url!);
    if (!["localhost", "127.0.0.1"].includes(parsed.hostname) || !parsed.pathname.slice(1).startsWith("clock_it")) {
      throw new Error("DAY_OFF_IT_DATABASE_URL debe ser localhost/clock_it*.");
    }
    process.env.DATABASE_URL = url;
    delete (globalThis as { prisma?: unknown }).prisma;
    const [{ createApp }, { env }, { prisma }, worker, { employeeDayOffService }, activity, { employeesService }, { timeEntriesService }, { holidayWorkAssignmentService }, datetime, credentials] = await Promise.all([
      import("../../app"),
      import("../../config/env"),
      import("../../shared/prisma/client"),
      import("../clock/clockPunchPostProcess.worker"),
      import("./employeeDayOff.service"),
      import("./employeeDayOffActivity"),
      import("../employees/employees.service"),
      import("../time-entries/timeEntries.service"),
      import("../shifts/holidayWorkAssignment.service"),
      import("../../shared/datetime/argentinaTime"),
      import("../../shared/security/clockDeviceCredentials"),
    ]);
    m = { env, prisma, worker, dayOffs: employeeDayOffService, activity, employees: employeesService, timeEntries: timeEntriesService, holiday: holidayWorkAssignmentService, datetime };
    const [connected] = await prisma.$queryRawUnsafe<Array<{ db: string }>>("SELECT current_database() AS db");
    if (!connected?.db.startsWith("clock_it")) throw new Error(`La app quedó conectada a ${connected?.db}, no a clock_it*: se aborta sin escribir.`);
    holder = new PrismaClient({ datasourceUrl: url });

    const tables = await prisma.$queryRawUnsafe<Array<{ name: string }>>(`SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`);
    await prisma.$executeRawUnsafe(`TRUNCATE TABLE ${tables.map((table) => `"${table.name}"`).join(", ")}`);
    await prisma.$executeRawUnsafe(`CREATE UNIQUE INDEX IF NOT EXISTS "WorkShift_one_open_per_employee" ON "WorkShift"("employeeId") WHERE status = 'ABIERTO' AND "endAt" IS NULL`);

    await holder.hourConcept.create({ data: { code: "HC-NORMAL", name: "Hora normal", kind: "NORMAL", systemRole: "NORMAL_BASE" } });
    const rrhhUser = await holder.user.create({ data: { name: "RRHH IT", email: "rrhh-dayoff@example.com", passwordHash: "x", role: "NIVEL_1_RRHH" } });
    const supervisorUser = await holder.user.create({ data: { name: "Supervisión IT", email: "sup-dayoff@example.com", passwordHash: "x", role: "NIVEL_2_SUPERVISION" } });
    rrhh = { id: rrhhUser.id, role: "NIVEL_1_RRHH" } as unknown as Express.AuthUser;
    supervisor = { id: supervisorUser.id, role: "NIVEL_2_SUPERVISION" } as unknown as Express.AuthUser;
    for (const [index, key] of EMPLOYEES.entries()) {
      const employee = await holder.employee.create({ data: { legajo: `FR-${index + 1}`, cuil: `20-7${index + 1}`, dni: `7${index + 1}`, firstName: "Prueba", lastName: `Franco ${key}` } });
      ids[key] = employee.id;
      // "outside" queda fuera del alcance del supervisor.
      if (key !== "outside") await holder.employeeAssignment.create({ data: { employeeId: employee.id, userId: supervisorUser.id, type: "TIME_RESPONSIBLE", status: "ACTIVO" } });
    }

    const secret = credentials.generateClockDeviceSecret();
    const created = await holder.clockDevice.create({ data: { name: "TEST FRANCOS", status: "ACTIVE", tokenHash: credentials.hashClockDeviceSecret(secret), activatedAt: new Date(), lastSeenAt: new Date() } });
    device = { id: created.id, secret };

    originalPunchPhotoProvider = env.PUNCH_PHOTO_STORAGE_PROVIDER;
    env.PUNCH_PHOTO_STORAGE_PROVIDER = "neon_object_storage";
    env.CLOCK_PUNCH_COOLDOWN_SECONDS = 60;
    server = createApp().listen(0);
    await new Promise<void>((resolve) => server.once("listening", () => resolve()));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}${env.API_PREFIX}`;
  }, 60_000);

  afterAll(async () => {
    if (m) m.env.PUNCH_PHOTO_STORAGE_PROVIDER = originalPunchPhotoProvider;
    m?.worker.stopClockPunchPostProcessWorker();
    await new Promise<void>((resolve) => server?.close(() => resolve()));
    await m?.prisma.$disconnect();
    await holder?.$disconnect();
    delete (globalThis as { prisma?: unknown }).prisma;
  });

  it("franco ANTES de fichar: la fichada se acepta y se conserva, sus horas no computan, el post-proceso alerta y notifica una sola vez; corregir las horas las reconoce", async () => {
    const { workShiftId, dateKey } = await workOneHour("before", async (key) => {
      // El franco ya existía cuando se procesa el ingreso.
      await holder.employeeDayOff.create({ data: { excludesAutomaticHours: true, employeeId: employeeId("before"), date: m.datetime.argentinaCalendarDate(key), createdByUserId: supervisor.id } });
    });

    // Evidencia intacta: fichadas, jornada, tramos y horas (TimeEntry.hours nunca se reescribe).
    expect(await holder.attendancePunch.count({ where: { employeeId: employeeId("before") } })).toBe(2);
    expect(await holder.workShift.findUniqueOrThrow({ where: { id: workShiftId } })).toMatchObject({ status: "PROCESADO", totalMinutes: 60 });
    expect((await holder.timeSegment.findMany({ where: { workShiftId } })).reduce((sum, segment) => sum + segment.minutes, 0)).toBe(60);
    const entries = await holder.timeEntry.findMany({ where: { employeeId: employeeId("before") } });
    expect(entries.reduce((sum, entry) => sum + Number(entry.hours) * 60, 0)).toBeCloseTo(60, 0);
    expect(entries.every((entry) => entry.source === "KIOSK")).toBe(true);

    // Franco con fichada → 0 h + alerta.
    expect(await gridTotals("before")).toEqual({ worked: 0, uncounted: 60 });
    expect(await dayOffAlerts(workShiftId)).toHaveLength(1);
    expect(await dayOffNotices(workShiftId)).toHaveLength(2); // RRHH + responsable

    // Reintento del paso (p. ej. otro worker): no duplica alerta ni notificación.
    await m.prisma.$transaction((tx) => m.activity.evaluateWorkShiftDayOff(workShiftId, { db: tx }));
    expect(await dayOffAlerts(workShiftId)).toHaveLength(1);
    expect(await dayOffNotices(workShiftId)).toHaveLength(2);

    // Reconocimiento editando la hora (efectiva al guardar): computa, el franco sigue.
    for (const entry of entries) {
      await m.timeEntries.update(entry.id, { hours: Number(entry.hours), observation: "Trabajó en su franco: se reconocen las horas" } as never, rrhh, { userId: rrhh.id });
    }
    expect(await gridTotals("before")).toEqual({ worked: 60, uncounted: 0 });
    expect(await holder.employeeDayOff.findFirstOrThrow({ where: { employeeId: employeeId("before"), date: m.datetime.argentinaCalendarDate(dateKey) } })).toMatchObject({ status: "ACTIVO" });
    expect(await holder.auditLog.count({ where: { entity: "TimeEntry", action: "UPDATE", entityId: { in: entries.map((entry) => entry.id) } } })).toBe(entries.length);
  });

  it("franco histórico ACTIVO y convocatoria al feriado del mismo día: la convocatoria se sigue bloqueando con 409", async () => {
    const date = "2026-12-25";
    // §20: sólo se convoca a un feriado del calendario y con horario resoluble (plantilla explícita).
    const feriado = await holder.doubleHourRule.create({ data: { name: "Navidad", recurrenceType: "FECHA", fromDate: m.datetime.argentinaCalendarDate(date), toDate: m.datetime.argentinaCalendarDate(date), multiplier: 2, kind: "FERIADO", reason: "it" } });
    await holder.specialHourRuleDate.create({ data: { ruleId: feriado.id, date: m.datetime.argentinaCalendarDate(date) } });
    const guardia = await holder.shiftTemplate.create({ data: { code: "GUARDIA-IT", name: "Guardia", startTime: "08:00", endTime: "16:00", expectedMinutes: 480 } });
    await holder.employeeDayOff.create({ data: { excludesAutomaticHours: true, employeeId: employeeId("holiday"), date: m.datetime.argentinaCalendarDate(date), createdByUserId: rrhh.id } });

    await expect(m.holiday.save({ date: m.datetime.argentinaCalendarDate(date), assignments: [{ employeeId: employeeId("holiday"), status: "ACTIVA", shiftTemplateId: guardia.id }] } as never, rrhh)).rejects.toMatchObject({ statusCode: 409 });
    expect(await holder.holidayWorkAssignment.count({ where: { employeeId: employeeId("holiday"), status: "ACTIVA" } })).toBe(0);
  });

  const dayKey = (key: EmployeeKey, dateKey: string) => holder.employeeDayOff.findUnique({ where: { employeeId_date: { employeeId: employeeId(key), date: m.datetime.argentinaCalendarDate(dateKey) } }, include: { blocks: true } });
  const saveOne = (key: EmployeeKey, date: string, dayOff: boolean, blocks: Array<{ shiftTemplateId: string }> = [], user = supervisor) =>
    m.dayOffs.save({ date, employees: [{ employeeId: employeeId(key), dayOff, blocks }] }, user, { userId: user.id });

  it("franco individual nuevo (§20): sus horas computan, la alerta es informativa; quitarlo la resuelve y reasignarlo la reabre, todo auditado", async () => {
    const { workShiftId, dateKey } = await workOneHour("individual", async (key) => {
      await saveOne("individual", key, true);
    });
    expect(await dayKey("individual", dateKey)).toMatchObject({ status: "ACTIVO", kind: "DAY_OFF", excludesAutomaticHours: false });
    expect(await gridTotals("individual")).toEqual({ worked: 60, uncounted: 0 });
    expect(await dayOffAlerts(workShiftId)).toEqual([expect.objectContaining({ status: "PENDIENTE", severity: "INFO" })]);

    // Quitar: la alerta pendiente se resuelve; las horas siguen computando.
    const removed = await saveOne("individual", dateKey, false);
    expect(removed.summary.changed).toBe(1);
    expect(await dayKey("individual", dateKey)).toMatchObject({ status: "CANCELADO" });
    expect(await dayOffAlerts(workShiftId)).toEqual([expect.objectContaining({ status: "RESUELTA" })]);
    expect(await gridTotals("individual")).toEqual({ worked: 60, uncounted: 0 });

    // Reasignar después de fichar: la misma alerta se reabre (sin duplicar).
    await saveOne("individual", dateKey, true);
    expect(await dayOffAlerts(workShiftId)).toEqual([expect.objectContaining({ status: "PENDIENTE", severity: "INFO" })]);
    // Guardar el mismo estado no escribe ni audita.
    expect((await saveOne("individual", dateKey, true)).summary).toMatchObject({ changed: 0, unchanged: 1 });
    const row = (await dayKey("individual", dateKey))!;
    expect((await holder.auditLog.findMany({ where: { entity: "EmployeeDayOff", entityId: row.id }, orderBy: { createdAt: "asc" } })).map((log) => log.action)).toEqual(["CREATE", "DEACTIVATE", "ACTIVATE"]);
  });

  it("sin rotación no hay horario que elegir: turnos al asignar o quitar se rechazan (422) y un quitar sin franco no escribe", async () => {
    const template = await holder.shiftTemplate.create({ data: { code: "MANIANA-IT", name: "Mañana", startTime: "06:00", endTime: "14:00", expectedMinutes: 480 } });
    await expect(saveOne("concurrent", "2026-12-09", true, [{ shiftTemplateId: template.id }])).rejects.toMatchObject({ statusCode: 422, code: "DAY_OFF_BLOCKS_NOT_ALLOWED" });
    await expect(saveOne("concurrent", "2026-12-09", false, [{ shiftTemplateId: template.id }])).rejects.toMatchObject({ statusCode: 422, code: "DAY_OFF_BLOCKS_NOT_ALLOWED" });
    expect((await saveOne("concurrent", "2026-12-09", false)).summary).toMatchObject({ changed: 0 });
    expect(await dayKey("concurrent", "2026-12-09")).toBeNull();
  });

  it("traslado atómico: el origen deja de ser franco y el destino lo es, con el mismo transferId; orígenes o destinos inválidos no escriben nada", async () => {
    await saveOne("transfer", "2026-12-10", true);
    const result = await m.dayOffs.transfer({ employeeId: employeeId("transfer"), fromDate: "2026-12-10", toDate: "2026-12-11", blocks: [], notes: "Cambio pedido" }, supervisor, { userId: supervisor.id });
    const [from, to] = [await dayKey("transfer", "2026-12-10"), await dayKey("transfer", "2026-12-11")];
    expect(from).toMatchObject({ status: "CANCELADO", transferId: result.transferId });
    expect(to).toMatchObject({ status: "ACTIVO", kind: "DAY_OFF", transferId: result.transferId, notes: "Cambio pedido" });
    const logs = await holder.auditLog.findMany({ where: { entity: "EmployeeDayOff", entityId: { in: [from!.id, to!.id] }, description: { contains: "Traslado de franco del 10/12/2026 al 11/12/2026" } } });
    expect(logs).toHaveLength(2);

    await expect(m.dayOffs.transfer({ employeeId: employeeId("transfer"), fromDate: "2026-12-10", toDate: "2026-12-12", blocks: [] }, supervisor)).rejects.toMatchObject({ statusCode: 409, code: "DAY_OFF_TRANSFER_SOURCE_NOT_DAY_OFF" });
    await saveOne("transfer", "2026-12-12", true);
    await expect(m.dayOffs.transfer({ employeeId: employeeId("transfer"), fromDate: "2026-12-11", toDate: "2026-12-12", blocks: [] }, supervisor)).rejects.toMatchObject({ statusCode: 409, code: "DAY_OFF_TRANSFER_TARGET_ALREADY_DAY_OFF" });
    expect(await dayKey("transfer", "2026-12-11")).toMatchObject({ status: "ACTIVO" });

    const byDate = await m.dayOffs.byDate({ date: "2026-12-11", employeeId: employeeId("transfer"), page: 1, take: 50 } as never, supervisor);
    expect(byDate.items).toEqual([expect.objectContaining({ dayOff: true, dayOffSource: "INDIVIDUAL", periodLocked: false })]);
    const legacy = await m.dayOffs.byDate({ date: "2026-12-25", employeeId: employeeId("holiday"), page: 1, take: 50 } as never, rrhh);
    expect(legacy.items).toEqual([expect.objectContaining({ dayOff: true, dayOffSource: "MANUAL" })]);
  });

  it("período cerrado (409 PERIOD_CLOSED), convocatoria al feriado (409) y persona fuera del alcance (403) no escriben nada", async () => {
    await holder.monthlyTimeClosure.create({ data: { employeeId: employeeId("closed"), period: "2027-01", status: "CERRADO" } });
    await expect(saveOne("closed", "2027-01-05", true)).rejects.toMatchObject({ statusCode: 409, code: "PERIOD_CLOSED" });
    expect(await dayKey("closed", "2027-01-05")).toBeNull();

    const date = "2026-12-08";
    const feriado = await holder.doubleHourRule.create({ data: { name: "Inmaculada", recurrenceType: "FECHA", fromDate: m.datetime.argentinaCalendarDate(date), toDate: m.datetime.argentinaCalendarDate(date), multiplier: 2, kind: "FERIADO", reason: "it" } });
    await holder.specialHourRuleDate.create({ data: { ruleId: feriado.id, date: m.datetime.argentinaCalendarDate(date) } });
    const guardia = await holder.shiftTemplate.create({ data: { code: "GUARDIA-IT-2", name: "Guardia", startTime: "08:00", endTime: "16:00", expectedMinutes: 480 } });
    await m.holiday.save({ date: m.datetime.argentinaCalendarDate(date), assignments: [{ employeeId: employeeId("closed"), status: "ACTIVA", shiftTemplateId: guardia.id }] } as never, rrhh);
    await expect(saveOne("closed", date, true, [], rrhh)).rejects.toMatchObject({ statusCode: 409, code: "DAY_OFF_CONFLICTS_HOLIDAY_WORK" });
    expect(await dayKey("closed", date)).toBeNull();

    await expect(saveOne("outside", "2026-12-16", true)).rejects.toMatchObject({ statusCode: 403, code: "EMPLOYEE_SCOPE_FORBIDDEN" });
  });

  it("Codex P1 — quitar un franco histórico del último día del mes protege y recalcula el mes vecino de su nocturno", async () => {
    const concept = await holder.hourConcept.findFirstOrThrow({ where: { code: "HC-NORMAL" } });
    const employee = employeeId("neighbor");
    await holder.employeeDayOff.create({ data: { excludesAutomaticHours: true, employeeId: employee, date: m.datetime.argentinaCalendarDate("2026-11-30") } });
    const startAt = new Date("2026-11-30T23:00:00-03:00");
    const endAt = new Date("2026-12-01T07:00:00-03:00");
    const midnight = new Date("2026-12-01T00:00:00-03:00");
    const shift = await holder.workShift.create({ data: { employeeId: employee, startAt, endAt, status: "PROCESADO", source: "KIOSK", totalMinutes: 480 } });
    await holder.timeSegment.createMany({ data: [
      { workShiftId: shift.id, employeeId: employee, date: m.datetime.argentinaCalendarDate("2026-11-30"), fromDateTime: startAt, toDateTime: midnight, minutes: 60, hourConceptId: concept.id, hourConceptName: concept.name },
      { workShiftId: shift.id, employeeId: employee, date: m.datetime.argentinaCalendarDate("2026-12-01"), fromDateTime: midnight, toDateTime: endAt, minutes: 420, hourConceptId: concept.id, hourConceptName: concept.name },
    ] });
    const closure = await holder.monthlyTimeClosure.create({ data: { employeeId: employee, period: "2026-12", status: "CERRADO", snapshot: { marker: "previo" } } });

    await expect(saveOne("neighbor", "2026-11-30", false, [], rrhh)).rejects.toMatchObject({ statusCode: 409, code: "PERIOD_CLOSED" });
    expect(await dayKey("neighbor", "2026-11-30")).toMatchObject({ status: "ACTIVO", excludesAutomaticHours: true });

    await holder.monthlyTimeClosure.update({ where: { id: closure.id }, data: { status: "ABIERTO" } });
    await saveOne("neighbor", "2026-11-30", false, [], rrhh);
    expect(await dayKey("neighbor", "2026-11-30")).toMatchObject({ status: "CANCELADO" });
    expect((await holder.monthlyTimeClosure.findUniqueOrThrow({ where: { id: closure.id } })).snapshot).not.toEqual({ marker: "previo" });
  });

  it("el listado respeta el alcance", async () => {
    const date = m.datetime.argentinaCalendarDate("2026-12-16");
    await holder.employeeDayOff.createMany({ data: [{ employeeId: employeeId("concurrent"), date }, { employeeId: employeeId("outside"), date }] });

    const listed = await m.dayOffs.list({ period: "2026-12", page: 1, take: 200 }, supervisor);
    expect(listed.items.map((item) => item.employeeId)).not.toContain(employeeId("outside"));
    expect(listed.items.map((item) => item.employeeId)).toContain(employeeId("concurrent"));
  });

  it("Codex ronda 3 P2 — un cambio posterior desvincula el traslado en ambas filas; la auditoría conserva la relación", async () => {
    const transferOf = async (fromDate: string, toDate: string) => (await m.dayOffs.transfer({ employeeId: employeeId("transfer"), fromDate, toDate, blocks: [] }, supervisor, { userId: supervisor.id })).transferId;
    await saveOne("transfer", "2026-12-20", true);
    const first = await transferOf("2026-12-20", "2026-12-21");
    // Restituir el franco del origen: ambas filas dejan de representar el traslado.
    await saveOne("transfer", "2026-12-20", true);
    const [origin, target] = [await dayKey("transfer", "2026-12-20"), await dayKey("transfer", "2026-12-21")];
    expect(origin).toMatchObject({ status: "ACTIVO", transferId: null });
    expect(target).toMatchObject({ status: "ACTIVO", transferId: null });
    const unlinkLog = await holder.auditLog.findFirstOrThrow({ where: { entity: "EmployeeDayOff", entityId: target!.id, description: { contains: "Se desvinculó el traslado" } } });
    expect(unlinkLog.before).toMatchObject({ transferId: first });
    expect(unlinkLog.after).toMatchObject({ transferId: null });

    // Trasladar otra vez el destino: el origen anterior queda sin un identificador huérfano.
    await saveOne("transfer", "2026-12-22", true);
    await transferOf("2026-12-22", "2026-12-23");
    const second = await transferOf("2026-12-23", "2026-12-24");
    expect(await dayKey("transfer", "2026-12-22")).toMatchObject({ status: "CANCELADO", transferId: null });
    expect(await dayKey("transfer", "2026-12-23")).toMatchObject({ status: "CANCELADO", transferId: second });
    expect(await dayKey("transfer", "2026-12-24")).toMatchObject({ status: "ACTIVO", transferId: second });
  });

  it("Codex ronda 3 P1 — lote de 500 personas: escritura agrupada, atómica y con una auditoría por fila", async () => {
    const BATCH = 500;
    await holder.employee.createMany({ data: Array.from({ length: BATCH }, (_, index) => ({ legajo: `LOTE-${index}`, cuil: `27-${index}`, dni: `9${index}`, firstName: "Lote", lastName: `Persona ${String(index).padStart(3, "0")}` })) });
    const people = (await holder.employee.findMany({ where: { legajo: { startsWith: "LOTE-" } }, select: { id: true } })).map((item) => item.id);
    await holder.employeeAssignment.createMany({ data: people.map((id) => ({ employeeId: id, userId: supervisor.id, type: "TIME_RESPONSIBLE" as const, status: "ACTIVO" as const })) });
    const date = "2026-12-28";
    const save = (dayOff: boolean) => m.dayOffs.save({ date, employees: people.map((id) => ({ employeeId: id, dayOff, blocks: [], notes: dayOff ? "Lote" : undefined })) }, supervisor, { userId: supervisor.id });

    let started = Date.now();
    const assigned = await save(true);
    const assignMs = Date.now() - started;
    expect(assigned.summary.changed).toBe(BATCH);
    expect(await holder.employeeDayOff.count({ where: { employeeId: { in: people }, date: m.datetime.argentinaCalendarDate(date), status: "ACTIVO", kind: "DAY_OFF", notes: "Lote" } })).toBe(BATCH);

    started = Date.now();
    const removed = await save(false);
    const removeMs = Date.now() - started;
    expect(removed.summary.changed).toBe(BATCH);
    expect(await holder.employeeDayOff.count({ where: { employeeId: { in: people }, status: "CANCELADO" } })).toBe(BATCH);
    expect(await holder.auditLog.count({ where: { entity: "EmployeeDayOff", entityId: { in: (await holder.employeeDayOff.findMany({ where: { employeeId: { in: people } }, select: { id: true } })).map((row) => row.id) } } })).toBe(BATCH * 2);
    console.info(`[lote ${BATCH}] alta ${assignMs} ms · baja ${removeMs} ms`);

    // Atómico: una persona fuera del alcance en el lote no deja escrito a nadie.
    // Se compara con lo que ya había: otras pruebas guardan francos en "hoy", que
    // puede ser esta misma fecha.
    const target = m.datetime.argentinaCalendarDate("2026-12-29");
    const before = await holder.employeeDayOff.findMany({ where: { date: target }, orderBy: { id: "asc" } });
    await expect(m.dayOffs.save({ date: "2026-12-29", employees: [...people.slice(1), employeeId("outside")].map((id) => ({ employeeId: id, dayOff: true, blocks: [] })) }, supervisor)).rejects.toMatchObject({ statusCode: 403 });
    expect(await holder.employeeDayOff.findMany({ where: { date: target }, orderBy: { id: "asc" } })).toEqual(before);
    expect(await holder.employeeDayOff.count({ where: { date: target, employeeId: { in: [...people, employeeId("outside")] } } })).toBe(0);
  }, 120_000);
});
