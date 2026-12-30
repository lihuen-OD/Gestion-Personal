/**
 * Agrupación de avisos de asistencia contra PostgreSQL real
 * (docs/decisions/SMART_ATTENDANCE_NOTIFICATIONS.md): una notificación por
 * destinatario, legajo y jornada, también con escrituras simultáneas.
 *
 * Opt-in: ATTENDANCE_NOTIFICATIONS_IT_DATABASE_URL=postgresql://…/clock_it_… (local, se vacía al empezar).
 */
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

const url = process.env.ATTENDANCE_NOTIFICATIONS_IT_DATABASE_URL;

async function loadModules() {
  const [{ prisma }, grouping, { workforceService }, runner, timeEntries, inactivity, listing, dayOff] = await Promise.all([
    import("../../shared/prisma/client"),
    import("./attendanceNotifications"),
    import("./workforce.service"),
    import("../shifts/workShiftEvaluationRunner"),
    import("../time-entries/timeEntries.service"),
    import("../time-entries/attendanceInactivity.service"),
    import("./notificationListing"),
    import("../employee-day-offs/employeeDayOffActivity"),
  ]);
  return { prisma, grouping, workforce: workforceService, runner, timeEntries, inactivity, listing, dayOff };
}

describe.skipIf(!url)("Notificaciones de asistencia agrupadas (PostgreSQL local)", () => {
  let holder: PrismaClient;
  let m: Awaited<ReturnType<typeof loadModules>>;
  let rrhh: Express.AuthUser;
  let responsible: Express.AuthUser;
  let outsider: Express.AuthUser;
  let employeeId: string;
  let otherEmployeeId: string;
  let night: { id: string };
  let morning: { id: string };

  const art = (value: string) => new Date(`${value}:00.000-03:00`);
  const query = (extra: object = {}) => ({ page: 1, take: 20, ...extra });
  const list = async (user: Express.AuthUser = rrhh, extra: object = {}) => (await m.workforce.notifications(query(extra) as never, user)).items as unknown as Array<{ id: string; revision: number; status: string; operationalDate: string | null; eventAt: Date; lastActivityAt: Date; employee?: { id: string }; incidents: Array<{ title: string; message: string; eventAt: Date; state: { kind: string; status: string; severity: string | null; resolutionNote: string | null } | null }> }>;
  const titles = (item: { incidents: Array<{ title: string }> }) => item.incidents.map((incident) => incident.title);
  const shift = (startAt: Date, shiftTemplateId: string | null, employee = employeeId, extra: object = {}) => holder.workShift.create({ data: { employeeId: employee, startAt, shiftTemplateId, source: "KIOSK", status: "ABIERTO", ...extra } });
  const alert = (workShiftId: string, type: string, actualAt: Date, employee = employeeId) => m.runner.createShiftAlert({ employeeId: employee, workShiftId, type: type as never, actualAt });
  const fact = (entityId: string, extra: object = {}) => ({ type: "ALERTA_FICHADA", title: `Hecho ${entityId}`, message: "m", entityType: "ShiftAlert", entityId, eventAt: art("2026-12-29T08:00"), ...extra });

  beforeAll(async () => {
    const parsed = new URL(url!);
    if (!["localhost", "127.0.0.1"].includes(parsed.hostname) || !parsed.pathname.slice(1).startsWith("clock_it")) throw new Error("ATTENDANCE_NOTIFICATIONS_IT_DATABASE_URL debe ser localhost/clock_it*.");
    process.env.DATABASE_URL = url;
    delete (globalThis as { prisma?: unknown }).prisma;
    m = await loadModules();
    const [connected] = await m.prisma.$queryRawUnsafe<Array<{ db: string }>>("SELECT current_database() AS db");
    if (!connected?.db.startsWith("clock_it")) throw new Error(`La app quedó conectada a ${connected?.db}: se aborta sin escribir.`);
    holder = new PrismaClient({ datasourceUrl: url });
  });

  beforeEach(async () => {
    const tables = await holder.$queryRawUnsafe<Array<{ name: string }>>(`SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`);
    await holder.$executeRawUnsafe(`TRUNCATE TABLE ${tables.map((table) => `"${table.name}"`).join(", ")}`);
    const user = async (name: string, role: string) => (await holder.user.create({ data: { name, email: `${name}@example.com`, passwordHash: "x", role: role as never } })) as unknown as Express.AuthUser;
    rrhh = await user("rrhh", "NIVEL_1_RRHH");
    responsible = await user("responsable", "NIVEL_2_SUPERVISION");
    outsider = await user("ajeno", "NIVEL_2_SUPERVISION");
    const employee = async (n: number) => (await holder.employee.create({ data: { legajo: `L${n}`, cuil: `20-${n}`, dni: `${n}`, firstName: "Prueba", lastName: `Persona ${n}` } })).id;
    employeeId = await employee(1);
    otherEmployeeId = await employee(2);
    await holder.employeeAssignment.create({ data: { employeeId, userId: responsible.id, type: "TIME_RESPONSIBLE", status: "ACTIVO" } });
    morning = await holder.shiftTemplate.create({ data: { code: "M", name: "Mañana", startTime: "07:00", endTime: "15:00", expectedMinutes: 480 } });
    night = await holder.shiftTemplate.create({ data: { code: "N", name: "Noche", startTime: "23:00", endTime: "07:00", crossesMidnight: true, expectedMinutes: 480 } });
  });

  afterAll(async () => {
    await holder?.$disconnect();
    await m?.prisma.$disconnect();
  });

  it("llegada tarde + salida anticipada + falta de salida de una jornada: UNA notificación por destinatario, con cada hecho individual", async () => {
    const work = await shift(art("2026-12-29T08:00"), morning.id);
    await alert(work.id, "INGRESO_TARDE", art("2026-12-29T08:00"));
    await alert(work.id, "SALIDA_ANTICIPADA", art("2026-12-29T14:00"));
    await holder.workShift.update({ where: { id: work.id }, data: { status: "FALTA_SALIDA" } });
    await m.timeEntries.notifyMissingExit(employeeId, work.id, work.startAt);

    for (const user of [rrhh, responsible]) {
      const items = await list(user);
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({ operationalDate: "2026-12-29", revision: 3, status: "NO_LEIDA", employee: { id: employeeId } });
      expect(titles(items[0]!).sort()).toEqual(["Falta registrar la salida", "Ingreso fuera de tolerancia", "Salida anticipada"]);
      expect(items[0]!.incidents.every((incident) => incident.state?.status === "PENDIENTE")).toBe(true);
      expect(await m.workforce.unreadNotificationCount(user)).toBe(1);
    }
    expect(await list(outsider)).toEqual([]);
  });

  it("turno noche: la salida del 30/12 pertenece a la jornada del 29/12; la noche del 28 queda aparte", async () => {
    const previous = await shift(art("2026-12-28T23:20"), night.id, employeeId, { status: "PROCESADO", endAt: art("2026-12-29T06:00") });
    const current = await shift(art("2026-12-29T23:30"), night.id);
    await alert(previous.id, "SALIDA_ANTICIPADA", art("2026-12-29T06:00"));
    await alert(current.id, "INGRESO_TARDE", art("2026-12-29T23:30"));
    await alert(current.id, "SALIDA_ANTICIPADA", art("2026-12-30T06:00"));

    const items = await list();
    expect(items.map((item) => [item.operationalDate, item.incidents.length])).toEqual([["2026-12-29", 2], ["2026-12-28", 1]]);
    // El filtro Desde/Hasta usa la fecha de la jornada, no la del hecho.
    expect((await list(rrhh, { dateFrom: "2026-12-30" }))).toEqual([]);
    expect((await list(rrhh, { dateFrom: "2026-12-29", dateTo: "2026-12-29" })).map((item) => item.operationalDate)).toEqual(["2026-12-29"]);
  });

  it("noche fichada pasada la medianoche (00:15 del 30): sigue siendo la jornada del 29", async () => {
    const work = await shift(art("2026-12-30T00:15"), night.id);
    await alert(work.id, "INGRESO_TARDE", art("2026-12-30T00:15"));
    expect((await list())[0]!.operationalDate).toBe("2026-12-29");
  });

  it("dos tramos y una falta de ingreso del mismo día se agrupan; legajos distintos no", async () => {
    const first = await shift(art("2026-12-29T08:00"), morning.id, employeeId, { status: "PROCESADO", endAt: art("2026-12-29T15:00") });
    const second = await shift(art("2026-12-29T16:00"), null);
    const other = await shift(art("2026-12-29T08:00"), morning.id, otherEmployeeId);
    await alert(first.id, "INGRESO_TARDE", first.startAt);
    await alert(second.id, "TURNO_NO_IDENTIFICADO", second.startAt);
    await alert(other.id, "INGRESO_TARDE", other.startAt, otherEmployeeId);
    const incident = await holder.attendanceInactivityIncident.create({ data: { employeeId, operationalDate: new Date("2026-12-29T00:00:00.000Z"), observation: "o" } });
    expect(await m.inactivity.claimAndNotifyInactivityIncidents([incident], "2026-12-29", "FALTA_INGRESO", "Falta de ingreso", () => "m")).toBe(2);

    const items = await list();
    expect(items.map((item) => [item.employee!.id, item.incidents.length]).sort()).toEqual([[employeeId, 3], [otherEmployeeId, 1]].sort());
    expect((await list(responsible)).map((item) => item.employee!.id)).toEqual([employeeId]);
  });

  it("incidencia nueva: vuelve a no leída y sube; reproceso idéntico: ningún cambio; texto nuevo: se corrige sin marcar ni mover", async () => {
    const record = (entityId: string, extra: object = {}, employee = employeeId) => m.grouping.recordAttendanceIncident([rrhh.id], { employeeId: employee, operationalDateKey: "2026-12-29" }, fact(entityId, extra));
    await record("a");
    await record("z", {}, otherEmployeeId);
    const [, first] = await list();
    expect(first!.employee!.id).toBe(employeeId);
    expect(await m.workforce.markNotificationRead(first!.id, rrhh, undefined, first!.revision)).toEqual({ count: 1 });

    const before = await holder.systemNotification.findUniqueOrThrow({ where: { id: first!.id }, include: { incidents: true } });
    await record("a");
    expect(await holder.systemNotification.findUniqueOrThrow({ where: { id: first!.id }, include: { incidents: true } })).toEqual(before);

    await record("a", { message: "Texto corregido", eventAt: art("2026-12-29T09:00") });
    const corrected = await holder.systemNotification.findUniqueOrThrow({ where: { id: first!.id }, include: { incidents: true } });
    expect(corrected).toMatchObject({ status: "LEIDA", revision: 1, lastActivityAt: before.lastActivityAt });
    expect(corrected.incidents[0]).toMatchObject({ message: "Texto corregido", eventAt: before.incidents[0]!.eventAt });

    await record("b");
    const items = await list();
    expect(items[0]).toMatchObject({ id: first!.id, status: "NO_LEIDA", revision: 2 });
    expect(items).toHaveLength(2);
  });

  it("resolver una alerta actualiza su estado sin volver a marcarla como no leída ni reordenar", async () => {
    const work = await shift(art("2026-12-29T08:00"), morning.id);
    const late = await alert(work.id, "INGRESO_TARDE", work.startAt);
    await alert(work.id, "SALIDA_ANTICIPADA", art("2026-12-29T14:00"));
    const [item] = await list();
    await m.workforce.markNotificationRead(item!.id, rrhh, undefined, item!.revision);
    await holder.shiftAlert.update({ where: { id: late.id }, data: { status: "RESUELTA", resolutionNote: "Justificada", resolvedAt: new Date() } });

    const [after] = await list();
    expect(after).toMatchObject({ status: "LEIDA", revision: item!.revision, lastActivityAt: item!.lastActivityAt });
    expect(after!.incidents.map((incident) => [incident.state!.kind, incident.state!.status, incident.state!.severity, incident.state!.resolutionNote])).toEqual([
      ["INGRESO_TARDE", "RESUELTA", "ADVERTENCIA", "Justificada"],
      ["SALIDA_ANTICIPADA", "PENDIENTE", "ADVERTENCIA", null],
    ]);
  });

  it("franco quitado y vuelto a cargar: la alerta reabierta cuenta como actividad nueva", async () => {
    const work = await shift(art("2026-12-29T08:00"), morning.id);
    await holder.$transaction((tx) => m.dayOff.ensureDayOffActivityAlert(tx as never, work));
    const [item] = await list();
    await m.workforce.markNotificationRead(item!.id, rrhh, undefined, item!.revision);
    await holder.$transaction((tx) => m.dayOff.resolveDayOffActivityAlerts(tx as never, [work.id]));
    await holder.$transaction((tx) => m.dayOff.ensureDayOffActivityAlert(tx as never, work));
    expect((await list())[0]).toMatchObject({ id: item!.id, status: "NO_LEIDA", revision: 2, incidents: [{ state: { status: "PENDIENTE" } }] });
  });

  it("marcar como leída lo que se veía no oculta una incidencia que entró después", async () => {
    const record = (entityId: string) => m.grouping.recordAttendanceIncident([rrhh.id], { employeeId, operationalDateKey: "2026-12-29" }, fact(entityId));
    await record("a");
    const [seen] = await list();
    await record("b");
    expect(await m.workforce.markNotificationRead(seen!.id, rrhh, undefined, seen!.revision)).toEqual({ count: 0 });
    expect(await m.workforce.unreadNotificationCount(rrhh)).toBe(1);
    // Otro usuario nunca puede marcarla.
    expect(await m.workforce.markNotificationRead(seen!.id, responsible, undefined, 2)).toEqual({ count: 0 });
  });

  // Los dos caminos de permisos: sin restricción y el Nivel 3 restringido por grupos.
  it.each(["sin restricción", "restringido por grupo"])("%s: una agrupada exige la revisión vigente; una individual se marca sin ella", async (path) => {
    let user = rrhh;
    let scope: { restricted: true; userId: string; dateKey: string } | undefined;
    if (path !== "sin restricción") {
      user = (await holder.user.create({ data: { name: "carga", email: "carga@example.com", passwordHash: "x", role: "NIVEL_3_CARGA_HORARIA" } })) as unknown as Express.AuthUser;
      const group = await holder.shiftGroup.create({ data: { code: "G", name: "Grupo" } });
      await holder.shiftTemplate.update({ where: { id: morning.id }, data: { shiftGroupId: group.id } });
      await holder.shiftAssignment.create({ data: { employeeId, shiftTemplateId: morning.id, effectiveFrom: new Date("2026-01-01T00:00:00Z") } });
      await holder.userSupervisionAssignment.create({ data: { supervisorUserId: responsible.id, supervisedUserId: user.id } });
      await holder.userShiftGroupScope.createMany({ data: [responsible.id, user.id].map((userId) => ({ userId, shiftGroupId: group.id })) });
      scope = { restricted: true, userId: user.id, dateKey: "2026-12-29" };
    }
    const mark = (id: string, revision?: number) => m.workforce.markNotificationRead(id, user, scope, revision);
    const record = (entityId: string) => m.grouping.recordAttendanceIncident([user.id], { employeeId, operationalDateKey: "2026-12-29" }, fact(entityId));
    const grouped = () => holder.systemNotification.findFirstOrThrow({ where: { recipientUserId: user.id, entityType: "Employee" } });
    await record("a");
    const { id } = await grouped();
    expect(await mark(id)).toEqual({ count: 0 });
    await record("b");
    expect(await mark(id, 1)).toEqual({ count: 0 });
    expect(await grouped()).toMatchObject({ status: "NO_LEIDA", revision: 2 });
    // Dos marcas a la vez con la revisión vigente: queda leída, sin error.
    await Promise.all([mark(id, 2), mark(id, 2)]);
    expect((await grouped()).status).toBe("LEIDA");
    // Marca e incidencia nueva a la vez, en cualquier orden: queda sin leer.
    await Promise.all([mark(id, 2), record("c")]);
    expect(await grouped()).toMatchObject({ status: "NO_LEIDA", revision: 3 });
    const single = await holder.systemNotification.create({ data: { recipientUserId: user.id, type: "AVISO", title: "General", message: "m" } });
    expect(await mark(single.id)).toEqual({ count: 1 });
  });

  it("incidencia en curso (sin confirmar) mientras se marca como leída: la marca espera y no la oculta", async () => {
    await m.grouping.recordAttendanceIncident([rrhh.id], { employeeId, operationalDateKey: "2026-12-29" }, fact("a"));
    const [seen] = await list();
    let marking!: Promise<{ count: number }>;
    await holder.$transaction(async (tx) => {
      await m.grouping.recordAttendanceIncident([rrhh.id], { employeeId, operationalDateKey: "2026-12-29" }, fact("b"), tx as never);
      marking = m.workforce.markNotificationRead(seen!.id, rrhh, undefined, seen!.revision);
      void marking.catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 150));
    });
    expect(await marking).toEqual({ count: 0 });
    expect((await list())[0]).toMatchObject({ status: "NO_LEIDA", revision: 2 });
  });

  it("20 hechos simultáneos, cada uno repetido, con destinatarios en distinto orden: una notificación, 20 incidencias, sin deadlocks", async () => {
    const recipients = [rrhh.id, responsible.id, outsider.id];
    await Promise.all(Array.from({ length: 40 }, (_, index) =>
      m.grouping.recordAttendanceIncident(index % 2 ? recipients : [...recipients].reverse(), { employeeId, operationalDateKey: "2026-12-29" }, fact(`hecho-${index % 20}`))));
    const groups = await holder.systemNotification.findMany({ include: { incidents: true } });
    expect(groups).toHaveLength(3);
    for (const group of groups) expect(group).toMatchObject({ revision: 20, incidents: { length: 20 } });
  });

  it("paginación por última actividad: sin repetidos ni pérdidas, mezclada con avisos individuales", async () => {
    for (let day = 1; day <= 7; day += 1) await m.grouping.recordAttendanceIncident([rrhh.id], { employeeId, operationalDateKey: `2026-12-0${day}` }, fact(`d${day}`));
    await holder.systemNotification.createMany({ data: [1, 2, 3].map((n) => ({ recipientUserId: rrhh.id, type: "AVISO", title: `General ${n}`, message: "m" })) });
    const seen: string[] = [];
    let page = await m.workforce.notifications(query({ take: 3 }) as never, rrhh);
    seen.push(...page.items.map((item) => item.id));
    while (page.meta.hasMore) {
      page = await m.workforce.notifications(query({ take: 3, after: m.listing.parseNotificationCursor(page.meta.nextCursor!) }) as never, rrhh);
      seen.push(...page.items.map((item) => item.id));
    }
    expect(page.meta.total).toBe(10);
    expect(new Set(seen).size).toBe(10);
    expect(seen).toEqual((await list()).map((item) => item.id));
  });

  it("legajo que salió del alcance: conserva el aviso recibido, sin mostrar cómo sigue", async () => {
    const work = await shift(art("2026-12-29T08:00"), morning.id);
    await alert(work.id, "INGRESO_TARDE", work.startAt);
    await holder.employeeAssignment.updateMany({ data: { status: "INACTIVO" } });
    expect((await list(responsible))[0]!.incidents[0]).toMatchObject({ title: "Ingreso fuera de tolerancia", state: null });
    await alert(work.id, "SALIDA_ANTICIPADA", art("2026-12-29T14:00"));
    expect((await list(responsible))[0]!.incidents).toHaveLength(1);
    expect((await list(rrhh))[0]!.incidents).toHaveLength(2);
  });
});
