/**
 * Destinatarios de notificaciones operativas del legajo (RRHH + responsables
 * directos Nivel 2 + Nivel 3 heredados) contra PostgreSQL REAL: el
 * resolver con sus filtros reales (estado de usuarios, vigencia de
 * TIME_RESPONSIBLE, roles cambiados) y los productores reales escribiendo
 * SystemNotification dentro de una transacción, como el post-proceso durable.
 *
 * Opt-in: sólo corre con `NOTIFICATION_RECIPIENTS_IT_DATABASE_URL` →
 * `localhost`, base `clock_it*` PROPIA con el schema de este commit
 * (migraciones aplicadas, nunca `db push`). VACÍA la base al empezar. Nunca usa
 * el DATABASE_URL del .env y verifica `current_database()`.
 */
import { attendanceNotices } from "./attendanceNotices.fixture";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const url = process.env.NOTIFICATION_RECIPIENTS_IT_DATABASE_URL;

type Modules = {
  prisma: typeof import("../../shared/prisma/client").prisma;
  recipients: typeof import("./employeeNotificationRecipients");
  runner: typeof import("../shifts/workShiftEvaluationRunner");
  dayOff: typeof import("../employee-day-offs/employeeDayOffActivity");
  timeEntries: typeof import("../time-entries/timeEntries.service");
  inactivity: typeof import("../time-entries/attendanceInactivity.service");
  workforce: typeof import("./workforce.service").workforceService;
  datetime: typeof import("../../shared/datetime/argentinaTime");
  groupAccess: typeof import("../shifts/shiftGroupAccess");
  visibility: typeof import("./notificationVisibility");
  controller: typeof import("./workforce.controller").workforceController;
  cache: typeof import("./workforce.cache");
};

const TODAY = "2026-11-17";
const N1 = "NIVEL_1_RRHH";
const N2 = "NIVEL_2_SUPERVISION";
const N3 = "NIVEL_3_CARGA_HORARIA";

describe.skipIf(!url)("Destinatarios de notificaciones del legajo contra PostgreSQL local", () => {
  let m: Modules;
  let holder: PrismaClient;
  const user: Record<string, string> = {};
  const employee: Record<string, string> = {};
  let shiftCounter = 0;

  async function createUser(key: string, role: string, status: "ACTIVO" | "INACTIVO" = "ACTIVO") {
    const created = await holder.user.create({ data: { name: key, email: `${key}@example.com`, passwordHash: "x", role: role as never, status } });
    user[key] = created.id;
  }

  const assign = (employeeKey: string, userKey: string, data: Record<string, unknown> = {}) =>
    holder.employeeAssignment.create({ data: { employeeId: employee[employeeKey]!, userId: user[userKey]!, type: "TIME_RESPONSIBLE", status: "ACTIVO", ...data } });

  const supervise = (supervisor: string, supervised: string) =>
    holder.userSupervisionAssignment.create({ data: { supervisorUserId: user[supervisor]!, supervisedUserId: user[supervised]! } });

  const names = (ids: string[]) => ids.map((id) => Object.keys(user).find((key) => user[key] === id) ?? id).sort();
  const resolve = async (employeeKey: string, dateKey = TODAY) => names(await m.recipients.resolveEmployeeNotificationRecipients(employee[employeeKey]!, dateKey));

  /** Filas de SystemNotification de una entidad: destinatarios (por nombre) y cuenta total. */
  async function notices(entityId: string) {
    const rows = await attendanceNotices(holder, { entityId });
    return { recipients: names(rows.map((row) => row.recipientUserId)), count: rows.length, types: Array.from(new Set(rows.map((row) => row.type))) };
  }

  async function clockShift(employeeKey: string, startAt: Date) {
    shiftCounter += 1;
    return holder.workShift.create({ data: { employeeId: employee[employeeKey]!, source: "KIOSK", status: "PROCESADO", startAt, endAt: new Date(startAt.getTime() + 60 * 60_000), totalMinutes: 60 } });
  }

  beforeAll(async () => {
    const parsed = new URL(url!);
    if (!["localhost", "127.0.0.1"].includes(parsed.hostname) || !parsed.pathname.slice(1).startsWith("clock_it")) {
      throw new Error("NOTIFICATION_RECIPIENTS_IT_DATABASE_URL debe ser localhost/clock_it*.");
    }
    process.env.DATABASE_URL = url;
    delete (globalThis as { prisma?: unknown }).prisma;
    const [{ prisma }, recipients, runner, dayOff, timeEntries, inactivity, { workforceService }, datetime, groupAccess, visibility, { workforceController }, cache] = await Promise.all([
      import("../../shared/prisma/client"),
      import("./employeeNotificationRecipients"),
      import("../shifts/workShiftEvaluationRunner"),
      import("../employee-day-offs/employeeDayOffActivity"),
      import("../time-entries/timeEntries.service"),
      import("../time-entries/attendanceInactivity.service"),
      import("./workforce.service"),
      import("../../shared/datetime/argentinaTime"),
      import("../shifts/shiftGroupAccess"),
      import("./notificationVisibility"),
      import("./workforce.controller"),
      import("./workforce.cache"),
    ]);
    m = { prisma, recipients, runner, dayOff, timeEntries, inactivity, workforce: workforceService, datetime, groupAccess, visibility, controller: workforceController, cache };
    const [connected] = await prisma.$queryRawUnsafe<Array<{ db: string }>>("SELECT current_database() AS db");
    if (!connected?.db.startsWith("clock_it")) throw new Error(`La app quedó conectada a ${connected?.db}, no a clock_it*: se aborta sin escribir.`);
    holder = new PrismaClient({ datasourceUrl: url });

    const tables = await prisma.$queryRawUnsafe<Array<{ name: string }>>(`SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`);
    await prisma.$executeRawUnsafe(`TRUNCATE TABLE ${tables.map((table) => `"${table.name}"`).join(", ")}`);

    await createUser("rrhh", N1);
    await createUser("rrhhInactivo", N1, "INACTIVO");
    await createUser("joaquin", N3);
    await createUser("maria", N3);
    await createUser("eugenia", N2);
    await createUser("n2Inactiva", N2, "INACTIVO");
    await createUser("n2Ajena", N2);
    await createUser("n2Doble", N2);
    await createUser("n3Ajeno", N3);
    await createUser("n3Inactivo", N3, "INACTIVO");
    await createUser("exN3", N2); // era Nivel 3 supervisado y cambió de rol
    await createUser("exN2", N3); // era Nivel 2 responsable/supervisor y cambió de rol
    await createUser("n2Vencido", N2);
    await createUser("n2Futuro", N2);
    await createUser("n2Vigente", N2);
    for (const [index, legajo] of ["OFICINA", "AJENO", "INACT", "EXN3", "EXN2", "VIGENCIA", "DOBLE", "DOS_N3", "FECHA", "REVOCA"].entries()) {
      const created = await holder.employee.create({ data: { legajo, cuil: `20-9${index}`, dni: `9${index}`, firstName: "Prueba", lastName: legajo } });
      employee[legajo] = created.id;
    }
    // Regla: responsable directo = Nivel 2 ACTIVO; los Nivel 3 ACTIVOS que supervisa heredan.
    // Caso real: 01 Oficina → Eugenia (N2) → Joaquín (N3). Eugenia también supervisa a un N3 inactivo.
    await assign("OFICINA", "eugenia");
    await supervise("eugenia", "joaquin");
    await supervise("eugenia", "n3Inactivo");
    // N2 no relacionada: responsable de otro legajo, con su propio N3.
    await assign("AJENO", "n2Ajena");
    await supervise("n2Ajena", "n3Ajeno");
    // Responsable N2 inactiva: ni recibe ni transmite.
    await assign("INACT", "n2Inactiva");
    await supervise("n2Inactiva", "joaquin");
    // Relaciones desfasadas (rol cambiado de cualquiera de los dos lados).
    await assign("EXN3", "n2Ajena");
    await holder.userSupervisionAssignment.create({ data: { supervisorUserId: user.n2Ajena!, supervisedUserId: user.exN3! } });
    await assign("EXN2", "exN2", { effectiveFrom: new Date("2026-01-01T00:00:00.000Z") });
    await holder.userSupervisionAssignment.create({ data: { supervisorUserId: user.exN2!, supervisedUserId: user.maria! } });
    // Vigencia de TIME_RESPONSIBLE (extremos inclusivos, @db.Date).
    await assign("VIGENCIA", "n2Vencido", { effectiveTo: new Date("2026-11-16T00:00:00.000Z") });
    await assign("VIGENCIA", "n2Futuro", { effectiveFrom: new Date("2026-11-18T00:00:00.000Z") });
    await assign("VIGENCIA", "n2Vigente", { effectiveFrom: new Date(`${TODAY}T00:00:00.000Z`), effectiveTo: new Date(`${TODAY}T00:00:00.000Z`) });
    await supervise("n2Vencido", "maria");
    // Joaquín heredado de dos N2 responsables del mismo legajo; n2Doble supervisa a dos N3.
    await supervise("n2Doble", "joaquin");
    await supervise("n2Doble", "maria");
    await assign("DOBLE", "eugenia");
    await assign("DOBLE", "n2Doble");
    await assign("DOS_N3", "n2Doble");
    // Fecha de referencia: Eugenia fue responsable hasta el 31/10.
    await assign("FECHA", "eugenia", { effectiveTo: new Date("2026-10-31T00:00:00.000Z") });
    // Legajo para la revocación (no comparte asignaciones con el resto).
    await assign("REVOCA", "eugenia");
  }, 60_000);

  afterAll(async () => {
    await m?.prisma.$disconnect();
    await holder?.$disconnect();
    delete (globalThis as { prisma?: unknown }).prisma;
  });

  describe("resolver contra PostgreSQL", () => {
    it("caso real 01 Oficina: RRHH activo + Joaquín + Eugenia; nunca RRHH inactivo ni N2 inactiva ni N2 ajena (1, 2, 3, 5, 6, 7)", async () => {
      expect(await resolve("OFICINA")).toEqual(["eugenia", "joaquin", "rrhh"]);
      expect(await resolve("AJENO")).toEqual(["n2Ajena", "n3Ajeno", "rrhh"]);
    });

    it("responsable N2 inactiva: no recibe y no transmite; un N3 inactivo supervisado tampoco recibe (8)", async () => {
      expect(await resolve("INACT")).toEqual(["rrhh"]);
    });

    it("relación existente pero el supervisado ya no es N3: no hereda (4, 9)", async () => {
      expect(await resolve("EXN3")).toEqual(["n2Ajena", "n3Ajeno", "rrhh"]);
    });

    it("responsable que ya no es N2: ni recibe ni transmite a quien supervisaba (10)", async () => {
      expect(await resolve("EXN2")).toEqual(["rrhh"]);
    });

    it("vigencia: vencida o futura no recibe ni hereda; vigente con extremos inclusivos sí (11, 12, 13); null/null ya cubierto por OFICINA (14)", async () => {
      expect(await resolve("VIGENCIA")).toEqual(["n2Vigente", "rrhh"]);
      expect(await resolve("VIGENCIA", "2026-11-16")).toEqual(["maria", "n2Vencido", "rrhh"]);
      expect(await resolve("VIGENCIA", "2026-11-18")).toEqual(["n2Futuro", "rrhh"]);
    });

    it("N3 heredado de dos N2 responsables del mismo legajo: un solo userId; un N2 con dos N3: ambos (15, 16)", async () => {
      const doble = await m.recipients.resolveEmployeeNotificationRecipients(employee.DOBLE!, TODAY);
      expect(names(doble)).toEqual(["eugenia", "joaquin", "maria", "n2Doble", "rrhh"]);
      expect(doble.filter((id) => id === user.joaquin)).toHaveLength(1);
      const dos = await m.recipients.resolveEmployeeNotificationRecipients(employee.DOS_N3!, TODAY);
      expect(names(dos)).toEqual(["joaquin", "maria", "n2Doble", "rrhh"]);
    });

    it("batch: un Map por legajo, igual al resultado individual", async () => {
      const keys = ["OFICINA", "INACT", "DOBLE"];
      const map = await m.recipients.resolveEmployeeNotificationRecipientsBatch(keys.map((key) => employee[key]!), TODAY);
      for (const key of keys) expect(names(map.get(employee[key]!)!)).toEqual(await resolve(key));
    });
  });

  describe("productores reales → SystemNotification", () => {
    it("ALERTA_FICHADA (alerta de turno, en la tx del post-proceso): RRHH + Eugenia + Joaquín, sin duplicados; Joaquín (N3) la ve en su listado", async () => {
      const shift = await clockShift("OFICINA", new Date("2026-11-17T11:20:00.000Z"));
      const alert = await m.prisma.$transaction((tx) => m.runner.createShiftAlert({ employeeId: employee.OFICINA!, workShiftId: shift.id, type: "INGRESO_TARDE", actualAt: shift.startAt, differenceMinutes: 20, db: tx }));

      expect(await notices(alert.id)).toEqual({ recipients: ["eugenia", "joaquin", "rrhh"], count: 3, types: ["ALERTA_FICHADA"] });

      // Frontend: la pantalla Notificaciones lista por recipientUserId = usuario autenticado.
      const listed = await m.workforce.notifications({ page: 1, take: 50 } as never, { id: user.joaquin!, role: N3 } as Express.AuthUser);
      expect(listed.items).toContainEqual(expect.objectContaining({ operationalDate: "2026-11-17", employee: expect.objectContaining({ id: employee.OFICINA }), incidents: [expect.objectContaining({ state: expect.objectContaining({ kind: "INGRESO_TARDE", status: "PENDIENTE" }) })] }));
    });

    it("ACTIVIDAD_EN_FRANCO: hereda el Nivel 3 y un reintento del paso no duplica", async () => {
      const shift = await clockShift("OFICINA", new Date("2026-11-15T12:00:00.000Z"));
      const run = () => m.prisma.$transaction((tx) => m.dayOff.ensureDayOffActivityAlert(tx, { id: shift.id, employeeId: shift.employeeId, startAt: shift.startAt }));
      expect(await run()).toBe(true);
      const alert = await holder.shiftAlert.findFirstOrThrow({ where: { workShiftId: shift.id, type: "ACTIVIDAD_EN_FRANCO" } });
      expect(await notices(alert.id)).toEqual({ recipients: ["eugenia", "joaquin", "rrhh"], count: 3, types: ["ALERTA_FICHADA"] });

      expect(await run()).toBe(false);
      expect((await notices(alert.id)).count).toBe(3);
    });

    it("FALTA_SALIDA (post-proceso del rollover, en su tx): RRHH + Joaquín + Eugenia", async () => {
      const shift = await clockShift("OFICINA", new Date("2026-11-14T11:00:00.000Z"));
      await m.prisma.$transaction((tx) => m.timeEntries.notifyMissingExit(employee.OFICINA!, shift.id, shift.startAt, { db: tx, rethrow: true }));
      expect(await notices(shift.id)).toEqual({ recipients: ["eugenia", "joaquin", "rrhh"], count: 3, types: ["FALTA_SALIDA"] });
    });

    it("FALTA_INGRESO y SIN_ACTIVIDAD_REGISTRADA: RRHH + Eugenia + Joaquín; Joaquín heredado de dos N2 en DOBLE una sola vez; reintento no duplica (notifiedAt)", async () => {
      const candidates = (keys: string[]) => keys.map((key) => ({ id: employee[key]!, legajo: key, firstName: "Prueba", lastName: key }));
      const persist = (dateKey: string, type: "FALTA_INGRESO" | "SIN_ACTIVIDAD_REGISTRADA", keys: string[]) =>
        m.inactivity.persistAndNotifyInactivityIncidents(m.datetime.argentinaCalendarDate(dateKey), dateKey, type, type, candidates(keys), () => "obs", () => "msg");

      const first = await persist("2026-11-13", "FALTA_INGRESO", ["OFICINA", "DOBLE"]);
      expect(first).toEqual({ detected: 2, notified: 8 });
      const incidents = await holder.attendanceInactivityIncident.findMany({ where: { operationalDate: m.datetime.argentinaCalendarDate("2026-11-13") } });
      const incidentOf = (key: string) => incidents.find((incident) => incident.employeeId === employee[key])!.id;
      expect(await notices(incidentOf("OFICINA"))).toEqual({ recipients: ["eugenia", "joaquin", "rrhh"], count: 3, types: ["FALTA_INGRESO"] });
      expect(await notices(incidentOf("DOBLE"))).toEqual({ recipients: ["eugenia", "joaquin", "maria", "n2Doble", "rrhh"], count: 5, types: ["FALTA_INGRESO"] });

      expect(await persist("2026-11-13", "SIN_ACTIVIDAD_REGISTRADA", ["OFICINA", "DOBLE"])).toEqual({ detected: 2, notified: 0 });
      expect((await notices(incidentOf("OFICINA"))).count).toBe(3);

      await persist("2026-11-12", "SIN_ACTIVIDAD_REGISTRADA", ["OFICINA"]);
      const sinActividad = await holder.attendanceInactivityIncident.findFirstOrThrow({ where: { employeeId: employee.OFICINA!, operationalDate: m.datetime.argentinaCalendarDate("2026-11-12") } });
      expect(await notices(sinActividad.id)).toEqual({ recipients: ["eugenia", "joaquin", "rrhh"], count: 3, types: ["SIN_ACTIVIDAD_REGISTRADA"] });
    });

    it("fecha de referencia = fecha del hecho: un evento del 31/10 llega a Eugenia y Joaquín aunque la asignación ya venció; uno del 01/11 no", async () => {
      const before = await clockShift("FECHA", new Date("2026-10-31T12:00:00.000Z"));
      const after = await clockShift("FECHA", new Date("2026-11-01T12:00:00.000Z"));
      await m.prisma.$transaction((tx) => m.timeEntries.notifyMissingExit(employee.FECHA!, before.id, before.startAt, { db: tx, rethrow: true }));
      await m.prisma.$transaction((tx) => m.timeEntries.notifyMissingExit(employee.FECHA!, after.id, after.startAt, { db: tx, rethrow: true }));
      expect((await notices(before.id)).recipients).toEqual(["eugenia", "joaquin", "rrhh"]);
      expect((await notices(after.id)).recipients).toEqual(["rrhh"]);
    });

    it("revocación: sin Eugenia → Joaquín el evento nuevo no le llega a Joaquín; sin la asignación de Eugenia → sólo RRHH; las notificaciones anteriores no cambian", async () => {
      const notify = async (startAt: Date) => {
        const shift = await clockShift("REVOCA", startAt);
        const alert = await m.prisma.$transaction((tx) => m.runner.createShiftAlert({ employeeId: employee.REVOCA!, workShiftId: shift.id, type: "INGRESO_TARDE", actualAt: startAt, db: tx }));
        return alert.id;
      };
      const original = await notify(new Date("2026-11-17T11:30:00.000Z"));
      expect((await notices(original)).recipients).toEqual(["eugenia", "joaquin", "rrhh"]);
      const joaquinRowsBefore = await holder.systemNotification.count({ where: { recipientUserId: user.joaquin! } });
      await holder.userSupervisionAssignment.delete({ where: { supervisorUserId_supervisedUserId: { supervisorUserId: user.eugenia!, supervisedUserId: user.joaquin! } } });
      const afterSupervision = await notify(new Date("2026-11-17T12:30:00.000Z"));
      expect((await notices(afterSupervision)).recipients).toEqual(["eugenia", "rrhh"]);
      await holder.employeeAssignment.updateMany({ where: { employeeId: employee.REVOCA!, userId: user.eugenia! }, data: { status: "INACTIVO" } });
      const afterAssignment = await notify(new Date("2026-11-17T13:30:00.000Z"));
      expect((await notices(afterAssignment)).recipients).toEqual(["rrhh"]);
      // Sin backfill ni borrado: lo ya notificado queda igual.
      expect((await notices(original)).recipients).toEqual(["eugenia", "joaquin", "rrhh"]);
      expect(await holder.systemNotification.count({ where: { recipientUserId: user.joaquin! } })).toBe(joaquinRowsBefore);
    });
  });

  describe("Nivel 3 restringido por grupos de turnos (caso Granja)", () => {
    // Planta (N2) es responsable de legajos de Granja, Oficina y Taller y tiene
    // los tres grupos. Granja (N3) está restringida al grupo Granja; libreN3
    // (N3 sin restricción) hereda todo, como siempre. Cada prueba arranca del
    // mismo estado de permisos (`resetPermissions`) y crea sus propios avisos.
    const group: Record<string, string> = {};
    const day = (dateKey: string) => new Date(`${dateKey}T00:00:00.000Z`);
    const authUser = async (key: string) => (await m.groupAccess.withShiftGroupRestriction({ id: user[key]!, role: N3 } as Express.AuthUser)) as Express.AuthUser;
    const page = (take = 100) => ({ page: 1, take }) as never;
    let entitySeq = 0;

    /** Aviso propio de la prueba, ligado a una jornada nueva del legajo (o general si no hay legajo). */
    async function notice(recipient: string, employeeKey: string | null, data: { eventAt?: Date; lastActivityAt?: Date; status?: "LEIDA" | "NO_LEIDA" } = {}) {
      if (!employeeKey) return holder.systemNotification.create({ data: { recipientUserId: user[recipient]!, type: "AVISO", title: "t", message: "m", ...data } });
      entitySeq += 1;
      const shift = await clockShift(employeeKey, new Date(Date.UTC(2026, 9, 1, 12, entitySeq)));
      return holder.systemNotification.create({ data: { recipientUserId: user[recipient]!, type: "FALTA_SALIDA", title: "t", message: "m", entityType: "WorkShift", entityId: shift.id, ...data } });
    }

    async function resetPermissions() {
      await holder.user.updateMany({ where: { id: { in: [user.planta!, user.plantaB!] } }, data: { role: N2 as never, status: "ACTIVO" } });
      await holder.user.updateMany({ where: { id: { in: [user.granja!, user.equiv!, user.granjaB!] } }, data: { role: N3 as never, status: "ACTIVO", shiftGroupScopeRestricted: true } });
      await holder.userShiftGroupScope.deleteMany({ where: { userId: { in: [user.planta!, user.plantaB!, user.granja!, user.equiv!, user.granjaB!] } } });
      await holder.userShiftGroupScope.createMany({
        data: [
          ...["GRANJA", "OFICINA", "TALLER"].map((key) => ({ userId: user.planta!, shiftGroupId: group[key]! })),
          { userId: user.plantaB!, shiftGroupId: group.TALLER! },
          { userId: user.granja!, shiftGroupId: group.GRANJA! },
          { userId: user.equiv!, shiftGroupId: group.GRANJA! },
          { userId: user.granjaB!, shiftGroupId: group.GRANJA! },
          { userId: user.granjaB!, shiftGroupId: group.TALLER! },
        ],
      });
      await holder.userSupervisionAssignment.deleteMany({ where: { supervisorUserId: { in: [user.planta!, user.plantaB!] } } });
      await holder.userSupervisionAssignment.createMany({
        data: [
          ...["granja", "libreN3", "equiv", "granjaB"].map((key) => ({ supervisorUserId: user.planta!, supervisedUserId: user[key]! })),
          { supervisorUserId: user.plantaB!, supervisedUserId: user.granjaB! },
        ],
      });
      await holder.employeeAssignment.updateMany({ where: { employeeId: { in: Object.values(groupEmployee) } }, data: { status: "ACTIVO", effectiveTo: null } });
      await holder.shiftAssignment.updateMany({ where: { employeeId: employee.G_DESHAB! }, data: { status: "DESHABILITADO" } });
    }
    const groupEmployee: Record<string, string> = {};

    beforeAll(async () => {
      await createUser("planta", N2);
      await createUser("plantaB", N2);
      for (const key of ["granja", "libreN3", "equiv", "granjaB"]) await createUser(key, N3);
      const template: Record<string, string> = {};
      for (const [index, key] of ["GRANJA", "OFICINA", "TALLER"].entries()) {
        group[key] = (await holder.shiftGroup.create({ data: { code: `G-${key}`, name: key, sortOrder: index } })).id;
        template[key] = (await holder.shiftTemplate.create({ data: { code: `T-${key}`, name: `Turno ${key}`, startTime: "08:00", endTime: "16:00", shiftGroupId: group[key] } })).id;
      }
      // G_MUDADO: Taller hasta el 31/10, Granja desde el 01/11. G_ROTA: Granja por rotación desde el 01/11.
      // G_DESHAB: turno fijo de Granja DESHABILITADO. G_B: Taller, a cargo de plantaB (también supervisa a granjaB).
      const responsibleOf: Record<string, string> = { G_GRANJA: "planta", G_OFICINA: "planta", G_TALLER: "planta", G_MUDADO: "planta", G_ROTA: "planta", G_DESHAB: "planta", G_B: "plantaB" };
      for (const [index, legajo] of Object.keys(responsibleOf).entries()) {
        employee[legajo] = (await holder.employee.create({ data: { legajo, cuil: `27-8${index}`, dni: `8${index}`, firstName: "Prueba", lastName: legajo } })).id;
        groupEmployee[legajo] = employee[legajo]!;
        await assign(legajo, responsibleOf[legajo]!);
      }
      const fixed = (key: string, templateKey: string, from: string, to?: string) =>
        holder.shiftAssignment.create({ data: { employeeId: employee[key]!, shiftTemplateId: template[templateKey]!, effectiveFrom: day(from), effectiveTo: to ? day(to) : null } });
      await fixed("G_GRANJA", "GRANJA", "2026-01-01");
      await fixed("G_OFICINA", "OFICINA", "2026-01-01");
      await fixed("G_TALLER", "TALLER", "2026-01-01");
      await fixed("G_MUDADO", "TALLER", "2026-01-01", "2026-10-31");
      await fixed("G_MUDADO", "GRANJA", "2026-11-01");
      await fixed("G_DESHAB", "GRANJA", "2026-01-01");
      await fixed("G_B", "TALLER", "2026-01-01");
      const rotation = await holder.shiftRotation.create({ data: { code: "ROT-GRANJA", name: "Rotación Granja", shiftGroupId: group.GRANJA! } });
      const crew = await holder.shiftRotationCrew.create({ data: { rotationId: rotation.id, code: "A", name: "Equipo A" } });
      await holder.shiftRotationCrewMember.create({ data: { crewId: crew.id, employeeId: employee.G_ROTA!, effectiveFrom: day("2026-11-01") } });
    });

    beforeEach(resetPermissions);

    describe("generación (destinatarios)", () => {
      it("Granja recibe sólo su grupo; Planta (N2), libreN3 y RRHH no cambian", async () => {
        expect(await resolve("G_GRANJA")).toEqual(expect.arrayContaining(["granja", "libreN3", "planta", "rrhh"]));
        expect(await resolve("G_OFICINA")).not.toContain("granja");
        expect(await resolve("G_TALLER")).not.toContain("granja");
        expect(await resolve("G_OFICINA")).toEqual(expect.arrayContaining(["libreN3", "planta", "rrhh"]));
        const map = await m.recipients.resolveEmployeeNotificationRecipientsBatch(["G_GRANJA", "G_OFICINA", "G_TALLER"].map((key) => employee[key]!), TODAY);
        expect(names(map.get(employee.G_OFICINA!)!)).not.toContain("granja");
        expect(names(map.get(employee.G_GRANJA!)!)).toContain("granja");
      });

      it("la pertenencia al grupo se evalúa en la fecha del hecho (turno fijo y rotación)", async () => {
        expect(await resolve("G_MUDADO", "2026-10-31")).not.toContain("granja");
        expect(await resolve("G_MUDADO", "2026-11-01")).toContain("granja");
        expect(await resolve("G_ROTA", "2026-10-31")).not.toContain("granja");
        expect(await resolve("G_ROTA", "2026-11-01")).toContain("granja");
        expect(await resolve("G_DESHAB")).not.toContain("granja");
      });

      it("un grupo autorizado a Granja pero no a su supervisor no abre el aviso", async () => {
        await holder.userShiftGroupScope.create({ data: { userId: user.granja!, shiftGroupId: group.TALLER! } });
        await holder.userShiftGroupScope.deleteMany({ where: { userId: user.planta!, shiftGroupId: group.TALLER! } });
        expect(await resolve("G_TALLER")).not.toContain("granja");
      });

      it("productores reales: ALERTA_FICHADA y FALTA_SALIDA de Oficina/Taller no le llegan a Granja; las de Granja sí", async () => {
        const oficina = await clockShift("G_OFICINA", new Date("2026-11-17T11:20:00.000Z"));
        const alert = await m.prisma.$transaction((tx) => m.runner.createShiftAlert({ employeeId: employee.G_OFICINA!, workShiftId: oficina.id, type: "INGRESO_TARDE", actualAt: oficina.startAt, differenceMinutes: 20, db: tx }));
        expect((await notices(alert.id)).recipients).not.toContain("granja");
        expect((await notices(alert.id)).recipients).toEqual(expect.arrayContaining(["libreN3", "planta", "rrhh"]));
        const taller = await clockShift("G_TALLER", new Date("2026-11-16T11:00:00.000Z"));
        await m.prisma.$transaction((tx) => m.timeEntries.notifyMissingExit(employee.G_TALLER!, taller.id, taller.startAt, { db: tx, rethrow: true }));
        expect((await notices(taller.id)).recipients).not.toContain("granja");
        const granja = await clockShift("G_GRANJA", new Date("2026-11-16T12:00:00.000Z"));
        await m.prisma.$transaction((tx) => m.timeEntries.notifyMissingExit(employee.G_GRANJA!, granja.id, granja.startAt, { db: tx, rethrow: true }));
        expect((await notices(granja.id)).recipients).toEqual(expect.arrayContaining(["granja", "libreN3", "planta", "rrhh"]));
      });

      it("FALTA_INGRESO en lote: Granja sólo en el incidente de su grupo", async () => {
        const candidates = ["G_GRANJA", "G_OFICINA"].map((key) => ({ id: employee[key]!, legajo: key, firstName: "Prueba", lastName: key }));
        await m.inactivity.persistAndNotifyInactivityIncidents(m.datetime.argentinaCalendarDate("2026-11-10"), "2026-11-10", "FALTA_INGRESO", "FALTA_INGRESO", candidates, () => "obs", () => "msg");
        const incidents = await holder.attendanceInactivityIncident.findMany({ where: { operationalDate: m.datetime.argentinaCalendarDate("2026-11-10"), employeeId: { in: candidates.map((c) => c.id) } } });
        const incidentOf = (key: string) => incidents.find((incident) => incident.employeeId === employee[key])!.id;
        expect((await notices(incidentOf("G_GRANJA"))).recipients).toContain("granja");
        expect((await notices(incidentOf("G_OFICINA"))).recipients).not.toContain("granja");
      });
    });

    describe("regla de alcance: gemela SQL ≡ employeeAccessWhere", () => {
      it("misma respuesta que la regla Prisma en una matriz de usuarios, fechas y cambios de permisos", async () => {
        const { restrictedCargaHorariaEmployeeIdsSql, employeeAccessWhereOnDate } = await import("../employees/employeeAccess");
        const dates = ["2026-10-31", "2026-11-01", m.datetime.todayArgentinaDateKey()];
        const compare = async (label: string) => {
          for (const key of ["granja", "granjaB", "equiv"]) {
            const auth = await authUser(key);
            for (const dateKey of dates) {
              const viaSql = (await m.prisma.$queryRaw<Array<{ id: string }>>`SELECT DISTINCT scope.id FROM (${restrictedCargaHorariaEmployeeIdsSql(user[key]!, dateKey)}) scope`).map((row) => row.id).sort();
              const viaPrisma = (await m.prisma.employee.findMany({ where: employeeAccessWhereOnDate(auth, dateKey), select: { id: true } })).map((row) => row.id).sort();
              expect({ label, key, dateKey, ids: viaSql }).toEqual({ label, key, dateKey, ids: viaPrisma });
            }
          }
        };
        const mutations: Array<[string, () => Promise<unknown>]> = [
          ["inicial", async () => undefined],
          ["N3 con grupo extra que su supervisor no tiene", () => holder.userShiftGroupScope.create({ data: { userId: user.granja!, shiftGroupId: group.OFICINA! } }).then(() => holder.userShiftGroupScope.deleteMany({ where: { userId: user.planta!, shiftGroupId: group.OFICINA! } }))],
          ["supervisor pierde Granja", () => holder.userShiftGroupScope.deleteMany({ where: { userId: user.planta!, shiftGroupId: group.GRANJA! } })],
          ["N3 pierde Granja", () => holder.userShiftGroupScope.deleteMany({ where: { userId: user.granja!, shiftGroupId: group.GRANJA! } })],
          ["supervisión revocada", () => holder.userSupervisionAssignment.deleteMany({ where: { supervisorUserId: user.planta!, supervisedUserId: user.granja! } })],
          ["supervisor inactivo", () => holder.user.update({ where: { id: user.planta! }, data: { status: "INACTIVO" } })],
          ["supervisor cambia de rol", () => holder.user.update({ where: { id: user.planta! }, data: { role: N3 as never } })],
          ["asignación inactiva", () => holder.employeeAssignment.updateMany({ where: { employeeId: employee.G_GRANJA! }, data: { status: "INACTIVO" } })],
          ["asignación vencida", () => holder.employeeAssignment.updateMany({ where: { employeeId: employee.G_ROTA! }, data: { effectiveTo: day("2026-10-31") } })],
          ["turno fijo habilitado", () => holder.shiftAssignment.updateMany({ where: { employeeId: employee.G_DESHAB! }, data: { status: "HABILITADO" } })],
        ];
        for (const [label, mutate] of mutations) {
          await resetPermissions();
          await mutate();
          await compare(label);
        }
      });

      it("más estricta sólo en el propio Nivel 3: inactivo o con otro rol, la gemela SQL no abre nada", async () => {
        const { restrictedCargaHorariaEmployeeIdsSql } = await import("../employees/employeeAccess");
        const ids = async () => m.prisma.$queryRaw<Array<{ id: string }>>`SELECT id FROM (${restrictedCargaHorariaEmployeeIdsSql(user.granja!, TODAY)}) scope`;
        expect((await ids()).length).toBeGreaterThan(0);
        await holder.user.update({ where: { id: user.granja! }, data: { status: "INACTIVO" } });
        expect(await ids()).toEqual([]);
        await holder.user.update({ where: { id: user.granja! }, data: { status: "ACTIVO", role: N2 as never } });
        expect(await ids()).toEqual([]);
      });
    });

    describe("lectura (listado, total, campana, marcado)", () => {
      it("equivalencia: con todo visible, el camino SQL devuelve lo mismo que el camino Prisma en filtros, páginas y cursores", async () => {
        // `equiv` (N3 restringido a Granja) sólo tiene avisos visibles: los compara contra el camino Prisma del mismo usuario.
        const created: string[] = [];
        for (const [index, dateKey] of ["2026-11-08", "2026-11-09", "2026-11-09", "2026-11-12", "2026-11-17"].entries()) {
          const eventAt = new Date(`${dateKey}T1${index}:00:00.000Z`);
          created.push((await notice("equiv", index % 2 ? null : "G_GRANJA", { eventAt, status: index === 1 ? "LEIDA" : "NO_LEIDA" })).id);
        }
        created.push((await notice("equiv", "G_ROTA", { eventAt: new Date("2026-11-09T13:00:00.000Z") })).id);
        const equiv = await authUser("equiv");
        const scope = await m.visibility.resolveNotificationScope(equiv);
        expect(scope.restricted).toBe(true);
        const both = async (query: Record<string, unknown>) => {
          const sqlPath = await m.workforce.notifications(query as never, equiv, scope);
          const prismaPath = await m.workforce.notifications(query as never, equiv, m.visibility.UNRESTRICTED_NOTIFICATION_SCOPE);
          expect(sqlPath).toEqual(prismaPath);
          return sqlPath;
        };
        const variants = [{ page: 1, take: 100 }, { page: 1, take: 2 }, { page: 2, take: 2 }, { page: 1, take: 100, status: "NO_LEIDA" }, { page: 1, take: 100, dateFrom: "2026-11-09", dateTo: "2026-11-12" }, { page: 1, take: 100, dateFrom: "2026-11-12" }];
        for (const variant of variants) await both(variant);
        expect((await both({ page: 1, take: 100 })).items.map((item) => item.id)).toEqual(expect.arrayContaining(created));
        const { parseNotificationCursor } = await import("./notificationListing");
        const cursor = parseNotificationCursor((await both({ page: 1, take: 2 })).meta.nextCursor!)!;
        await both({ page: 1, take: 2, after: cursor });
        await both({ page: 1, take: 2, through: cursor });
        expect(await m.workforce.unreadNotificationCount(equiv, scope)).toBe(await m.workforce.unreadNotificationCount(equiv, m.visibility.UNRESTRICTED_NOTIFICATION_SCOPE));
      });

      it("históricas: Granja deja de ver (listado, total y campana) las de Oficina/Taller sin borrarlas; libreN3 ve todo", async () => {
        const foreignAlertShift = await clockShift("G_TALLER", new Date("2026-11-05T11:00:00.000Z"));
        const foreignAlert = await holder.shiftAlert.create({ data: { employeeId: employee.G_TALLER!, workShiftId: foreignAlertShift.id, type: "INGRESO_TARDE", actualAt: foreignAlertShift.startAt } });
        const foreignShift = await clockShift("G_OFICINA", new Date("2026-11-05T12:00:00.000Z"));
        const ownShift = await clockShift("G_GRANJA", new Date("2026-11-05T13:00:00.000Z"));
        for (const key of ["granja", "libreN3"]) {
          await holder.systemNotification.createMany({
            data: [
              { recipientUserId: user[key]!, type: "ALERTA_FICHADA", title: "t", message: "m", entityType: "ShiftAlert", entityId: foreignAlert.id },
              { recipientUserId: user[key]!, type: "FALTA_SALIDA", title: "t", message: "m", entityType: "WorkShift", entityId: foreignShift.id },
              { recipientUserId: user[key]!, type: "FALTA_SALIDA", title: "t", message: "m", entityType: "WorkShift", entityId: ownShift.id },
              { recipientUserId: user[key]!, type: "AVISO", title: "t", message: "m" },
            ],
          });
        }
        const granjaRows = await holder.systemNotification.count({ where: { recipientUserId: user.granja! } });
        const granja = await authUser("granja");
        const listed = await m.workforce.notifications(page(), granja);
        const ids = listed.items.map((item) => item.entityId);
        expect(ids).not.toContain(foreignAlert.id);
        expect(ids).not.toContain(foreignShift.id);
        expect(ids).toContain(ownShift.id);
        expect(listed.items.every((item) => !("employee" in item) || !item.employee || item.employee.legajo === "G_GRANJA" || item.employee.legajo === "G_MUDADO" || item.employee.legajo === "G_ROTA")).toBe(true);
        expect(listed.meta.total).toBe(listed.items.length);
        expect(await m.workforce.unreadNotificationCount(granja)).toBe(listed.items.filter((item) => item.status === "NO_LEIDA").length);
        expect((await m.workforce.notifications(page(1), granja)).meta.total).toBe(listed.items.length);
        expect(await holder.systemNotification.count({ where: { recipientUserId: user.granja! } })).toBe(granjaRows);

        const libre = await authUser("libreN3");
        expect(libre.shiftGroupRestriction).toBeUndefined();
        const libreListed = await m.workforce.notifications(page(), libre);
        expect(libreListed.items.map((item) => item.entityId)).toEqual(expect.arrayContaining([foreignAlert.id, foreignShift.id, ownShift.id]));
        expect(libreListed.meta.total).toBe(await holder.systemNotification.count({ where: { recipientUserId: user.libreN3! } }));
      });

      it("referencias no verificables (P2): avisos de legajo sin entityId o con entidad inexistente se ocultan y no se marcan; los generales se ven", async () => {
        const rows = await Promise.all([
          holder.systemNotification.create({ data: { recipientUserId: user.granja!, type: "FALTA_SALIDA", title: "sin-id-ws", message: "m", entityType: "WorkShift" } }),
          holder.systemNotification.create({ data: { recipientUserId: user.granja!, type: "X", title: "sin-id-emp", message: "m", entityType: "Employee" } }),
          holder.systemNotification.create({ data: { recipientUserId: user.granja!, type: "X", title: "sin-id-alerta", message: "m", entityType: "ShiftAlert" } }),
          holder.systemNotification.create({ data: { recipientUserId: user.granja!, type: "X", title: "sin-id-incid", message: "m", entityType: "AttendanceInactivityIncident" } }),
          holder.systemNotification.create({ data: { recipientUserId: user.granja!, type: "X", title: "inexistente", message: "m", entityType: "ShiftAlert", entityId: "00000000-0000-4000-8000-000000000000" } }),
        ]);
        const generals = await Promise.all([
          holder.systemNotification.create({ data: { recipientUserId: user.granja!, type: "AVISO", title: "general-sin-tipo", message: "m" } }),
          holder.systemNotification.create({ data: { recipientUserId: user.granja!, type: "AVISO", title: "general-otro-tipo", message: "m", entityType: "MonthlyTimeClosure", entityId: "cierre-1" } }),
        ]);
        const granja = await authUser("granja");
        const listedIds = (await m.workforce.notifications(page(), granja)).items.map((item) => item.id);
        for (const row of rows) {
          expect(listedIds).not.toContain(row.id);
          expect(await m.workforce.markNotificationRead(row.id, granja)).toEqual({ count: 0 });
        }
        for (const row of generals) expect(listedIds).toContain(row.id);
        expect(await holder.systemNotification.count({ where: { id: { in: rows.map((row) => row.id) }, status: "NO_LEIDA" } })).toBe(rows.length);
      });

      it("concurrencia: un aviso fuera de alcance insertado mientras se atiende el listado nunca se devuelve ni se cuenta", async () => {
        const granja = await authUser("granja");
        const scope = await m.visibility.resolveNotificationScope(granja);
        const oficina = await clockShift("G_OFICINA", new Date("2026-11-03T11:00:00.000Z"));
        // Intercalado determinista: el aviso entra justo después de la primera sentencia de lectura.
        const original = m.prisma.$queryRaw.bind(m.prisma);
        let inserted = false;
        const spy = vi.spyOn(m.prisma, "$queryRaw").mockImplementation((async (...args: Parameters<typeof original>) => {
          const result = await original(...args);
          if (!inserted) {
            inserted = true;
            await holder.systemNotification.create({ data: { recipientUserId: user.granja!, type: "FALTA_SALIDA", title: "t", message: "m", entityType: "WorkShift", entityId: oficina.id, eventAt: new Date("2026-12-31T12:00:00.000Z") } });
          }
          return result;
        }) as never);
        try {
          const listed = await m.workforce.notifications(page(), granja, scope);
          expect(inserted).toBe(true);
          expect(listed.items.map((item) => item.entityId)).not.toContain(oficina.id);
          expect(listed.meta.total).toBe(listed.items.length);
        } finally {
          spy.mockRestore();
        }
        const again = await m.workforce.notifications(page(), granja);
        expect(again.items.map((item) => item.entityId)).not.toContain(oficina.id);
        expect(await m.workforce.unreadNotificationCount(granja)).toBe(again.items.filter((item) => item.status === "NO_LEIDA").length);
        expect(await holder.systemNotification.count({ where: { recipientUserId: user.granja!, entityId: oficina.id } })).toBe(1);
      });

      // Revocación concurrente (P1): alcance y usuario se resuelven ANTES de la
      // revocación (como al empezar un request) y las sentencias corren después.
      const revocations: Array<[string, () => Promise<unknown>]> = [
        ["grupo del Nivel 3", () => holder.userShiftGroupScope.deleteMany({ where: { userId: user.granja!, shiftGroupId: group.GRANJA! } })],
        ["grupo del supervisor", () => holder.userShiftGroupScope.deleteMany({ where: { userId: user.planta!, shiftGroupId: group.GRANJA! } })],
        ["supervisión", () => holder.userSupervisionAssignment.deleteMany({ where: { supervisorUserId: user.planta!, supervisedUserId: user.granja! } })],
        ["supervisor inactivo", () => holder.user.update({ where: { id: user.planta! }, data: { status: "INACTIVO" } })],
        ["responsable vencido", () => holder.employeeAssignment.updateMany({ where: { employeeId: employee.G_GRANJA! }, data: { effectiveTo: day("2026-01-01") } })],
        ["Nivel 3 desactivado", () => holder.user.update({ where: { id: user.granja! }, data: { status: "INACTIVO" } })],
      ];
      for (const [label, revoke] of revocations) {
        it(`revocación concurrente (${label}) entre resolver el alcance y leer/contar/marcar: no devuelve, no cuenta, no marca`, async () => {
          const own = await notice("granja", "G_GRANJA");
          const granja = await authUser("granja");
          const scope = await m.visibility.resolveNotificationScope(granja);
          expect((await m.workforce.notifications(page(), granja, scope)).items.map((item) => item.id)).toContain(own.id);
          await revoke();
          const listed = await m.workforce.notifications(page(), granja, scope);
          expect(listed.items.map((item) => item.id)).not.toContain(own.id);
          expect(listed.meta.total).toBe(listed.items.length);
          expect(await m.workforce.unreadNotificationCount(granja, scope)).toBe(listed.items.filter((item) => item.status === "NO_LEIDA").length);
          expect(await m.workforce.markNotificationRead(own.id, granja, scope)).toEqual({ count: 0 });
          expect((await holder.systemNotification.findUniqueOrThrow({ where: { id: own.id } })).status).toBe("NO_LEIDA");
        });
      }

      // Sexta y séptima revisión: página, contenido, total y "hay más" salen de UNA sentencia.
      /** Corre `action` una vez, justo antes o después de la sentencia que lee la página, con el alcance ya resuelto. */
      async function listInterleaving(key: string, action: () => Promise<unknown>, query: Record<string, unknown> = page(), moment: "antes" | "después" = "antes") {
        const reader = await authUser(key);
        const scope = m.visibility.resolveNotificationScope(reader);
        const original = m.prisma.$queryRaw.bind(m.prisma);
        let done = false;
        const spy = vi.spyOn(m.prisma, "$queryRaw").mockImplementation((async (...args: Parameters<typeof original>) => {
          const sql = (args[0] as { strings?: readonly string[] }).strings?.join("?") ?? String(args[0]);
          const isPage = !done && sql.includes("OFFSET");
          if (isPage) done = true;
          if (isPage && moment === "antes") await action();
          const rows = await original(...args);
          if (isPage && moment === "después") await action();
          return rows;
        }) as never);
        try {
          return await m.workforce.notifications(query as never, reader, scope);
        } finally {
          spy.mockRestore();
          expect(done).toBe(true);
        }
      }
      /** Aviso agrupado de G_GRANJA para `granja`, con su alerta y su nota de resolución. */
      async function groupedNotice(title: string, eventAt = new Date("2026-11-10T11:00:00.000Z")) {
        await holder.systemNotification.deleteMany({ where: { type: "ASISTENCIA_JORNADA", entityId: employee.G_GRANJA!, operationalDate: day("2026-11-10") } });
        const work = await clockShift("G_GRANJA", eventAt);
        const alert = await holder.shiftAlert.create({ data: { employeeId: employee.G_GRANJA!, workShiftId: work.id, type: "INGRESO_TARDE", actualAt: eventAt, status: "RESUELTA", resolutionNote: `nota ${title}` } });
        return holder.systemNotification.create({
          data: {
            recipientUserId: user.granja!, type: "ASISTENCIA_JORNADA", title: "Novedades de asistencia", message: "m", entityType: "Employee", entityId: employee.G_GRANJA!, eventAt,
            operationalDate: day("2026-11-10"),
            incidents: { create: [{ type: "ALERTA_FICHADA", title, message: `mensaje ${title}`, link: `/secreto/${title}`, entityType: "ShiftAlert", entityId: alert.id, eventAt }] },
          },
        });
      }

      for (const [label, revoke] of revocations) {
        it(`revocación (${label}) justo antes de leer: ni incidencias, ni nombre, ni legajo, ni identificadores`, async () => {
          const grouped = await groupedNotice("PRIVADA");
          const single = await notice("granja", "G_GRANJA");
          const general = await notice("granja", null);
          const before = JSON.stringify(await m.workforce.notifications(page(), await authUser("granja")));
          for (const text of ["PRIVADA", "nota PRIVADA", grouped.id, single.id, "G_GRANJA"]) expect(before).toContain(text);
          const listed = await listInterleaving("granja", revoke);
          const body = JSON.stringify(listed);
          for (const text of ["PRIVADA", "secreto", grouped.id, single.id, employee.G_GRANJA!, `"G_GRANJA"`]) expect(body).not.toContain(text);
          expect(listed.meta.total).toBe(listed.items.length);
          if (label !== "Nivel 3 desactivado") expect(listed.items.map((item) => item.id)).toContain(general.id);
        });
      }

      it("la página y todo su contenido se leen en una sola sentencia: no hay un segundo paso que autorizar", async () => {
        await groupedNotice("UNICA");
        const reader = await authUser("granja");
        const raw = vi.spyOn(m.prisma, "$queryRaw");
        const others = [m.prisma.systemNotification, m.prisma.systemNotificationIncident, m.prisma.shiftAlert, m.prisma.workShift, m.prisma.employee, m.prisma.attendanceInactivityIncident].map((delegate) => vi.spyOn(delegate as { findMany: () => unknown }, "findMany"));
        try {
          expect(JSON.stringify(await m.workforce.notifications(page(), reader))).toContain("nota UNICA");
          expect(raw).toHaveBeenCalledTimes(1);
          for (const spy of others) expect(spy).not.toHaveBeenCalled();
        } finally {
          for (const spy of [raw, ...others]) spy.mockRestore();
        }
      });

      it("revocación repetida mientras se lista: cada respuesta es de un solo instante (todo o nada), con total, cursor y 'hay más' coherentes", async () => {
        await holder.systemNotification.deleteMany({ where: { recipientUserId: user.granja! } });
        const at = (minute: number) => new Date(Date.UTC(2027, 1, 6, 12, minute));
        for (const minute of [9, 8]) await notice("granja", "G_GRANJA", { lastActivityAt: at(minute) });
        const grouped = await groupedNotice("CARRERA");
        for (const minute of [3, 2, 1]) await notice("granja", null, { lastActivityAt: at(minute) });
        const reader = await authUser("granja");
        const scope = m.visibility.resolveNotificationScope(reader);
        const seen = new Set<string>();
        let stop = false;
        const toggle = (async () => {
          while (!stop) {
            await holder.userShiftGroupScope.deleteMany({ where: { userId: user.granja!, shiftGroupId: group.GRANJA! } });
            await holder.userShiftGroupScope.create({ data: { userId: user.granja!, shiftGroupId: group.GRANJA! } });
          }
        })();
        try {
          for (let round = 0; round < 40; round += 1) {
            const listed = await m.workforce.notifications({ page: 1, take: round % 2 ? 2 : 100 } as never, reader, scope);
            const own = listed.items.filter((item) => item.entityType).length;
            seen.add(`${listed.meta.total}`);
            expect([3, 6]).toContain(listed.meta.total);
            if (round % 2) expect([listed.items.length, listed.meta.hasMore, own > 0]).toEqual([2, true, listed.meta.total === 6]);
            else {
              expect(listed.items).toHaveLength(listed.meta.total);
              expect(own).toBe(listed.meta.total - 3);
              expect(JSON.stringify(listed).includes("CARRERA")).toBe(listed.meta.total === 6);
            }
          }
        } finally {
          stop = true;
          await toggle;
        }
        expect(grouped.id).toBeTruthy();
        expect(seen.size).toBe(2);
      });

      it("página vacía con más avisos que ver: conserva el total y el cursor pedido", async () => {
        await holder.systemNotification.deleteMany({ where: { recipientUserId: user.granja! } });
        const at = (minute: number) => new Date(Date.UTC(2027, 1, 7, 12, minute));
        const hidden = await notice("granja", "G_GRANJA", { lastActivityAt: at(9) });
        const rest = await notice("granja", null, { lastActivityAt: at(1) });
        await revocations[0]![1]();
        const reader = await authUser("granja");
        const through = { lastActivityAt: hidden.lastActivityAt, createdAt: hidden.createdAt, id: hidden.id };
        const refreshed = await m.workforce.notifications({ page: 1, take: 10, through } as never, reader);
        expect(refreshed.items).toEqual([]);
        expect(refreshed.meta).toMatchObject({ total: 1, hasMore: true });
        const { parseNotificationCursor } = await import("./notificationListing");
        const next = await m.workforce.notifications({ page: 1, take: 10, after: parseNotificationCursor(refreshed.meta.nextCursor!)! } as never, reader);
        expect(next.items.map((item) => item.id)).toEqual([rest.id]);
        expect(next.meta).toMatchObject({ total: 1, hasMore: false });
        expect((await m.workforce.notifications({ page: 9, take: 10 } as never, reader)).meta).toMatchObject({ total: 1, hasMore: false, nextCursor: null });
      });

      it.each([["toda", 2], ["parte de", 3]] as const)("revocación mientras se lista que afecta a %s la primera página: todo lo que sigue autorizado se alcanza, sin repetidos", async (_label, take) => {
        const at = (minute: number) => new Date(Date.UTC(2027, 1, 5, 12, minute));
        await holder.systemNotification.deleteMany({ where: { recipientUserId: user.granja! } });
        await notice("granja", "G_GRANJA", { lastActivityAt: at(9) });
        await notice("granja", "G_GRANJA", { lastActivityAt: at(8) });
        for (const minute of [7, 6, 5]) await notice("granja", null, { lastActivityAt: at(minute) });
        const { parseNotificationCursor } = await import("./notificationListing");
        const seen: string[] = [];
        let listed = await listInterleaving("granja", revocations[0]![1], { page: 1, take }, "después");
        const reader = await authUser("granja");
        const allowed = (await m.workforce.notifications(page(), reader)).items.map((item) => item.id);
        for (let pages = 0; pages < 50; pages += 1) {
          seen.push(...listed.items.map((item) => item.id));
          if (!listed.meta.hasMore) break;
          expect(listed.meta.nextCursor).not.toBeNull();
          listed = await m.workforce.notifications({ page: 1, take, after: parseNotificationCursor(listed.meta.nextCursor!)! } as never, reader);
          for (const item of listed.items) expect(allowed).toContain(item.id);
        }
        expect(allowed.filter((id) => !seen.includes(id))).toEqual([]);
        expect(new Set(seen).size).toBe(seen.length);
      });

      it("incidencia nueva mientras se atiende el listado: se ve si el permiso sigue; si además se revocó, no", async () => {
        const grouped = await groupedNotice("PRIMERA");
        const add = (title: string) => holder.systemNotificationIncident.create({ data: { notificationId: grouped.id, type: "ALERTA_FICHADA", title, message: title, entityType: "ShiftAlert", entityId: title, eventAt: new Date("2026-11-10T12:00:00.000Z") } });
        const visible = await listInterleaving("granja", () => add("SEGUNDA"));
        expect((visible.items.find((item) => item.id === grouped.id) as unknown as { incidents: Array<{ title: string }> }).incidents.map((incident) => incident.title)).toEqual(["PRIMERA", "SEGUNDA"]);
        const revoked = await listInterleaving("granja", async () => { await add("TERCERA"); await revocations[0]![1](); });
        expect(JSON.stringify(revoked)).not.toMatch(/PRIMERA|SEGUNDA|TERCERA/);
      });

      it("destinatario: el contenido se relee sólo de los avisos propios, también sin restricción por grupos", async () => {
        for (const key of ["granja", "libreN3", "planta"]) {
          const grouped = await groupedNotice(`DE_${key}`);
          await holder.systemNotification.update({ where: { id: grouped.id }, data: { recipientUserId: user[key]! } });
          const giveAway = () => holder.systemNotification.update({ where: { id: grouped.id }, data: { recipientUserId: user.rrhh! } });
          if (key === "granja") expect(JSON.stringify(await listInterleaving(key, giveAway))).not.toContain(`DE_${key}`);
          else {
            const original = m.prisma.systemNotification.count;
            m.prisma.systemNotification.count = (async (...args: Parameters<typeof original>) => { const total = await original(...args); await giveAway(); return total; }) as never;
            try { expect(JSON.stringify(await m.workforce.notifications(page(), await authUser(key)))).not.toContain(`DE_${key}`); }
            finally { m.prisma.systemNotification.count = original; }
          }
          await holder.systemNotification.delete({ where: { id: grouped.id } });
        }
      });

      it("marcar como leído: fuera de alcance no; tras recuperar el grupo, sí; nunca la fila de otro destinatario; N3 sin restricción sin cambios", async () => {
        const own = await notice("granja", "G_GRANJA");
        const foreign = await notice("granja", "G_TALLER");
        const libreRow = await notice("libreN3", "G_TALLER");
        const status = async (id: string) => (await holder.systemNotification.findUniqueOrThrow({ where: { id } })).status;
        expect(await m.workforce.markNotificationRead(foreign.id, await authUser("granja"))).toEqual({ count: 0 });
        expect(await status(foreign.id)).toBe("NO_LEIDA");
        await holder.userShiftGroupScope.deleteMany({ where: { userId: user.granja!, shiftGroupId: group.GRANJA! } });
        expect(await m.workforce.markNotificationRead(own.id, await authUser("granja"))).toEqual({ count: 0 });
        await holder.userShiftGroupScope.create({ data: { userId: user.granja!, shiftGroupId: group.GRANJA! } });
        expect(await status(own.id)).toBe("NO_LEIDA");
        expect(await m.workforce.markNotificationRead(own.id, await authUser("libreN3"))).toEqual({ count: 0 });
        expect(await m.workforce.markNotificationRead(own.id, await authUser("granja"))).toEqual({ count: 1 });
        expect(await status(own.id)).toBe("LEIDA");
        expect(await m.workforce.markNotificationRead(libreRow.id, await authUser("libreN3"))).toEqual({ count: 1 });
      });

      /** GET /workforce/notifications por el controller real (con la caché real del módulo). */
      async function listViaController(key: string) {
        const req = { user: await authUser(key), query: { page: 1, take: 100 }, originalUrl: "/workforce/notifications?page=1&take=100" };
        const json = vi.fn();
        await m.controller.notifications(req as never, { json } as never);
        return (json.mock.calls[0]![0] as { data: Array<{ id: string }> }).data.map((item) => item.id);
      }

      it("caché del listado (controller real): tras una revocación las consultas siguientes la respetan", async () => {
        m.cache.clearNotificationsListCache();
        const own = await notice("granja", "G_GRANJA");
        expect(await listViaController("granja")).toContain(own.id);
        await holder.userShiftGroupScope.deleteMany({ where: { userId: user.granja!, shiftGroupId: group.GRANJA! } });
        expect(await listViaController("granja")).not.toContain(own.id);
        expect(await listViaController("granja")).not.toContain(own.id);
      });

      it("carrera A → B → A (3.ª revisión): un permiso otorgado y revocado mientras se atiende el listado no queda servido por la caché", async () => {
        m.cache.clearNotificationsListCache();
        // A = sólo Granja. B = Granja + Oficina, otorgado justo antes de la
        // primera sentencia del listado (después de cualquier cálculo previo de
        // alcance) y revocado al terminar el request.
        const oficina = await notice("granja", "G_OFICINA");
        const grantB = () => holder.userShiftGroupScope.create({ data: { userId: user.granja!, shiftGroupId: group.OFICINA! } });
        const revokeB = () => holder.userShiftGroupScope.deleteMany({ where: { userId: user.granja!, shiftGroupId: group.OFICINA! } });
        const original = m.prisma.$queryRaw.bind(m.prisma);
        let granted = false;
        const spy = vi.spyOn(m.prisma, "$queryRaw").mockImplementation((async (...args: Parameters<typeof original>) => {
          const sql = (args[0] as { strings?: readonly string[] }).strings?.join("?") ?? String(args[0]);
          if (!granted && sql.includes(`FROM "SystemNotification"`)) {
            granted = true;
            await grantB();
          }
          return original(...args);
        }) as never);
        const getSpy = vi.spyOn(m.cache.notificationsListCache, "get");
        const setSpy = vi.spyOn(m.cache.notificationsListCache, "set");
        try {
          // Request 1, alcance A al empezar: durante B el aviso de Oficina se ve (el permiso existía en ese instante).
          const first = await listViaController("granja");
          expect(granted).toBe(true);
          expect(first).toContain(oficina.id);
        } finally {
          spy.mockRestore();
          await revokeB(); // de vuelta en A
        }
        // Request 2, alcance A otra vez: no recibe el aviso de Oficina, ni desde la caché.
        expect(await holder.userShiftGroupScope.count({ where: { userId: user.granja!, shiftGroupId: group.OFICINA! } })).toBe(0);
        expect(await listViaController("granja")).not.toContain(oficina.id);
        expect(getSpy).not.toHaveBeenCalled();
        expect(setSpy).not.toHaveBeenCalled();
        getSpy.mockRestore();
        setSpy.mockRestore();
      });

      it("sin legajos en alcance (pierde su grupo): no ve avisos de legajos, sí los generales", async () => {
        const general = await notice("granja", null);
        const own = await notice("granja", "G_GRANJA");
        await holder.userShiftGroupScope.deleteMany({ where: { userId: user.granja!, shiftGroupId: group.GRANJA! } });
        const listed = await m.workforce.notifications(page(), await authUser("granja"));
        const ids = listed.items.map((item) => item.id);
        expect(ids).toContain(general.id);
        expect(ids).not.toContain(own.id);
        expect(listed.items.every((item) => !item.entityId || item.entityType === "MonthlyTimeClosure")).toBe(true);
        expect(await resolve("G_GRANJA")).not.toContain("granja");
      });
    });
  });
});
