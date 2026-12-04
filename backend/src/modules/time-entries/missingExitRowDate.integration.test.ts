/**
 * I1 — fecha de la fila automática de 0 h de una jornada sin salida, contra PostgreSQL REAL.
 *
 * El defecto sólo se ve con la conversión real de Prisma a `@db.Date`: el vencimiento y el
 * rollover escribían el instante de ingreso y PostgreSQL guardaba el día UTC (un ingreso
 * 21:00–23:59 ART quedaba en el día siguiente, con `period`/`day` del día de inicio). Acá se
 * verifica la fila persistida, la grilla real y la coexistencia con las cargas del día siguiente
 * (docs/decisions/MANUAL_HOURS_VS_CLOCK_PUNCH.md, "Fecha de las filas de 0 h").
 *
 * Criterio funcional: la fila de 0 h marca el incidente en la FECHA DE INICIO y no imputa horas.
 * Una jornada que cruza la medianoche se carga a mano en cada fecha trabajada, con las reglas
 * vigentes (una fila de Horas base por persona y fecha; la del fichador se corrige, no se duplica).
 *
 * Opt-in: sólo corre con `MISSING_EXIT_DATE_IT_DATABASE_URL` apuntando a `localhost` y a la base
 * descartable con el nombre EXACTO `clock_it_ci_missing_exit_date` (el mismo en CI y en local), con
 * el schema de este commit. VACÍA esa base al empezar. Antes de cualquier TRUNCATE o escritura
 * valida la URL y el `current_database()` real de cada cliente; si algo no coincide, aborta sin
 * tocar datos. Nunca usa el DATABASE_URL del .env.
 */
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const url = process.env.MISSING_EXIT_DATE_IT_DATABASE_URL;

/** Única base que esta suite puede vaciar. Cualquier otra, aunque empiece con `clock_it`, se rechaza. */
const DISPOSABLE_DATABASE = "clock_it_ci_missing_exit_date";

type SqlClient = Pick<PrismaClient, "$queryRawUnsafe" | "$executeRawUnsafe">;

/** Valida la URL sin conectarse: host local y nombre de base exacto. */
function assertDisposableDatabaseUrl(rawUrl: string) {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("MISSING_EXIT_DATE_IT_DATABASE_URL no es una URL válida: se aborta sin escribir.");
  }
  const database = decodeURIComponent(parsed.pathname.slice(1));
  if (!["localhost", "127.0.0.1"].includes(parsed.hostname) || database !== DISPOSABLE_DATABASE) {
    throw new Error(`MISSING_EXIT_DATE_IT_DATABASE_URL debe ser localhost/${DISPOSABLE_DATABASE} (recibido: ${parsed.hostname}/${database}): se aborta sin escribir.`);
  }
}

/** Valida la conexión REAL del cliente: `current_database()` debe ser la base descartable. */
async function assertConnectedToDisposableDatabase(client: Pick<SqlClient, "$queryRawUnsafe">, label: string) {
  const [connected] = await client.$queryRawUnsafe<Array<{ db: string }>>("SELECT current_database() AS db");
  if (connected?.db !== DISPOSABLE_DATABASE) {
    throw new Error(`${label} quedó conectado a ${connected?.db}, no a ${DISPOSABLE_DATABASE}: se aborta sin escribir.`);
  }
}

/** Vacía la base sólo después de validar la URL y la conexión real. */
async function resetDisposableDatabase(rawUrl: string, client: SqlClient) {
  assertDisposableDatabaseUrl(rawUrl);
  await assertConnectedToDisposableDatabase(client, "La app");
  const tables = await client.$queryRawUnsafe<Array<{ name: string }>>(`SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`);
  await client.$executeRawUnsafe(`TRUNCATE TABLE ${tables.map((table) => `"${table.name}"`).join(", ")}`);
}

// Siempre corre (sin base): la guarda rechaza cualquier otra base local `clock_it*` antes de escribir.
describe("guarda de la base descartable de la suite I1", () => {
  const fakeClient = (database: string) => ({
    $queryRawUnsafe: vi.fn(async (sql: string) => (sql.includes("current_database") ? [{ db: database }] : [{ name: "TimeEntry" }])),
    $executeRawUnsafe: vi.fn(async () => 0),
  });

  it.each([
    ["otra base local con prefijo clock_it", "postgresql://ci:ci@localhost:5432/clock_it_ci_manual"],
    ["un nombre que sólo empieza igual", "postgresql://ci:ci@localhost:5432/clock_it_ci_missing_exit_date_old"],
    ["la base exacta en un host remoto", "postgresql://ci:ci@db.example.com:5432/clock_it_ci_missing_exit_date"],
    ["una URL inválida", "no-es-una-url"],
  ])("rechaza %s sin consultar ni escribir", async (_label, rawUrl) => {
    const client = fakeClient(DISPOSABLE_DATABASE);
    await expect(resetDisposableDatabase(rawUrl, client as never)).rejects.toThrow("se aborta sin escribir");
    expect(client.$queryRawUnsafe).not.toHaveBeenCalled();
    expect(client.$executeRawUnsafe).not.toHaveBeenCalled();
  });

  it("con la URL correcta pero conectado a otra base local clock_it, aborta antes del TRUNCATE", async () => {
    const client = fakeClient("clock_it_ci_manual");
    await expect(resetDisposableDatabase(`postgresql://ci:ci@localhost:5432/${DISPOSABLE_DATABASE}`, client as never)).rejects.toThrow("quedó conectado a clock_it_ci_manual");
    expect(client.$queryRawUnsafe).toHaveBeenCalledTimes(1);
    expect(client.$executeRawUnsafe).not.toHaveBeenCalled();
  });

  it("con la URL y la conexión correctas, vacía la base", async () => {
    const client = fakeClient(DISPOSABLE_DATABASE);
    await resetDisposableDatabase(`postgresql://ci:ci@127.0.0.1:5432/${DISPOSABLE_DATABASE}?schema=public`, client as never);
    expect(client.$executeRawUnsafe).toHaveBeenCalledWith('TRUNCATE TABLE "TimeEntry"');
  });
});

const EMPLOYEES = ["expire", "rollover", "monthEdge", "sereno", "nights", "nightsManualFirst", "sameDayExpire", "sameDayRollover", "sameDayManual"] as const;
type EmployeeKey = (typeof EMPLOYEES)[number];

type Modules = {
  prisma: typeof import("../../shared/prisma/client").prisma;
  employees: typeof import("../employees/employees.service").employeesService;
  timeEntries: typeof import("./timeEntries.service").timeEntriesService;
  repository: typeof import("./timeEntries.repository").timeEntriesRepository;
  datetime: typeof import("../../shared/datetime/argentinaTime");
};

/** Instante real a partir de una hora de pared Argentina ("2026-08-14 23:15"). */
const art = (wallClock: string) => new Date(`${wallClock.replace(" ", "T")}:00.000-03:00`);

describe.skipIf(!url)("I1: fila de 0 h de una jornada sin salida, contra PostgreSQL local", () => {
  let m: Modules;
  let holder: PrismaClient;
  let normalConceptId: string;
  let rrhh: Express.AuthUser;
  let audit: { userId: string };
  const ids: Record<string, string> = {};
  const employeeId = (key: EmployeeKey) => ids[key]!;

  /** Filas de Horas base tal como quedaron en la base (fecha calendario como texto, sin TZ). */
  const rows = (key: EmployeeKey) => holder.$queryRawUnsafe<Array<{ id: string; date: string; period: string; day: number; minutes: number; source: string | null; workShiftId: string | null; byUser: boolean }>>(
    `SELECT id, to_char(date, 'YYYY-MM-DD') AS date, period, day, "totalMinutes" AS minutes, source::text AS source, "workShiftId", ("createdByUserId" IS NOT NULL) AS "byUser"
     FROM "TimeEntry" WHERE "employeeId" = $1 AND "hourConceptId" = $2 ORDER BY date, "createdAt"`,
    employeeId(key), normalConceptId,
  );

  async function openShift(key: EmployeeKey, startAt: Date, maxAllowedMinutes = 60) {
    return holder.workShift.create({ data: { employeeId: employeeId(key), hourConceptId: normalConceptId, hourConceptName: "Hora normal", source: "KIOSK", status: "ABIERTO", startAt, maxAllowedMinutes } });
  }

  /** Jornada real cerrada por el camino productivo (cierre de RRHH → closeOpenWorkShift). */
  async function workedShift(key: EmployeeKey, startAt: Date, endAt: Date) {
    const shift = await openShift(key, startAt, 1200);
    await m.timeEntries.closeWorkShiftManually(shift.id, { endAt, reason: "Prueba I1" } as never, rrhh, audit as never);
    return holder.workShift.findUniqueOrThrow({ where: { id: shift.id } });
  }

  const manualCreate = (key: EmployeeKey, dateKey: string, hours: number) =>
    m.timeEntries.create({ employeeId: employeeId(key), hourConceptId: normalConceptId, date: m.datetime.argentinaCalendarDate(dateKey), hours }, rrhh, audit as never);

  async function errorCode(promise: Promise<unknown>) {
    try {
      await promise;
      return "OK";
    } catch (error) {
      return (error as { code?: string }).code ?? (error as Error).message;
    }
  }

  /** Lo que muestra la grilla real de Carga de horas: minutos de Horas base por día y total trabajado del período. */
  async function grid(key: EmployeeKey, period: string) {
    const result = await m.employees.getTimeGrid(employeeId(key), { period, includeDetails: false } as never, rrhh) as unknown as {
      rows: Array<{ role?: string; minutesByDay?: Record<string, number> }>;
      accounting: { totalWorkedMinutes: number };
    };
    const base = result.rows.find((row) => row.role === "NORMAL_BASE");
    return { byDay: Object.fromEntries(Object.entries(base?.minutesByDay ?? {}).filter(([, minutes]) => minutes)), total: result.accounting.totalWorkedMinutes };
  }

  beforeAll(async () => {
    // Antes de apuntar la app a la URL: nombre exacto y host local.
    assertDisposableDatabaseUrl(url!);
    process.env.DATABASE_URL = url;
    delete (globalThis as { prisma?: unknown }).prisma;
    const [{ prisma }, { employeesService }, { timeEntriesService }, { timeEntriesRepository }, datetime] = await Promise.all([
      import("../../shared/prisma/client"),
      import("../employees/employees.service"),
      import("./timeEntries.service"),
      import("./timeEntries.repository"),
      import("../../shared/datetime/argentinaTime"),
    ]);
    m = { prisma, employees: employeesService, timeEntries: timeEntriesService, repository: timeEntriesRepository, datetime };
    // Valida URL + current_database() de la app y recién entonces vacía la base.
    await resetDisposableDatabase(url!, prisma);
    holder = new PrismaClient({ datasourceUrl: url });
    await assertConnectedToDisposableDatabase(holder, "El cliente de prueba");

    normalConceptId = (await holder.hourConcept.create({ data: { code: "HC-NORMAL", name: "Hora normal", kind: "NORMAL", systemRole: "NORMAL_BASE" } })).id;
    const rrhhUser = await holder.user.create({ data: { name: "RRHH I1", email: "rrhh-i1@example.com", passwordHash: "x", role: "NIVEL_1_RRHH" } });
    rrhh = { id: rrhhUser.id, role: "NIVEL_1_RRHH" } as unknown as Express.AuthUser;
    audit = { userId: rrhhUser.id };
    for (const [index, key] of EMPLOYEES.entries()) {
      const employee = await holder.employee.create({ data: { legajo: `I1-${index + 1}`, cuil: `20-6${index + 1}`, dni: `6${index + 1}`, firstName: "Prueba", lastName: `I1 ${key}` } });
      ids[key] = employee.id;
      await holder.employeeHourConcept.create({ data: { employeeId: employee.id, hourConceptId: normalConceptId } });
    }
  }, 60_000);

  afterAll(async () => {
    await m?.prisma.$disconnect();
    await holder?.$disconnect();
    delete (globalThis as { prisma?: unknown }).prisma;
  });

  it("vencimiento 14/08 23:15 ART: la fila de 0 h queda el 14/08 con fecha, período y día coherentes; el 15/08 admite su propia carga manual", async () => {
    const shift = await openShift("expire", art("2026-08-14 23:15"));
    await m.repository.expireOpenWorkShifts(art("2026-08-15 02:00"));

    expect(await rows("expire")).toEqual([
      expect.objectContaining({ date: "2026-08-14", period: "2026-08", day: 14, minutes: 0, source: "KIOSK", workShiftId: shift.id, byUser: false }),
    ]);
    // El día de inicio ya tiene la fila del fichador: se corrige esa fila, no se agrega otra.
    expect(await errorCode(manualCreate("expire", "2026-08-14", 5))).toBe("TIME_ENTRY_CLOCK_HOURS_EXIST");
    // El día siguiente es otra fecha: la carga manual se acepta (antes quedaba bloqueada por la fila mal fechada).
    expect(await errorCode(manualCreate("expire", "2026-08-15", 3))).toBe("OK");
    expect((await rows("expire")).map(({ date, day, minutes }) => ({ date, day, minutes }))).toEqual([
      { date: "2026-08-14", day: 14, minutes: 0 },
      { date: "2026-08-15", day: 15, minutes: 180 },
    ]);
  });

  it("rollover + trabajo al día siguiente: la fila de 0 h queda el 14/08 y la jornada del 15/08 se imputa en su propia fila", async () => {
    const previous = await openShift("rollover", art("2026-08-14 23:15"));
    await m.repository.rolloverExpiredOpenWorkShift({
      openWorkShiftId: previous.id,
      employeeId: employeeId("rollover"),
      hourConceptId: normalConceptId,
      hourConceptName: "Hora normal",
      source: "KIOSK",
      startAt: art("2026-08-15 10:00"),
      missingOutObservation: "Falta registrar la salida (prueba I1).",
    });
    const next = await holder.workShift.findFirstOrThrow({ where: { employeeId: employeeId("rollover"), status: "ABIERTO" } });
    await m.timeEntries.closeWorkShiftManually(next.id, { endAt: art("2026-08-15 18:00"), reason: "Prueba I1" } as never, rrhh, audit as never);

    const persisted = await rows("rollover");
    expect(persisted).toEqual([
      expect.objectContaining({ date: "2026-08-14", period: "2026-08", day: 14, minutes: 0, workShiftId: previous.id }),
      expect.objectContaining({ date: "2026-08-15", period: "2026-08", day: 15, minutes: 480, workShiftId: next.id }),
    ]);
    // Antes, las 8 h del 15 se fusionaban en la fila mal fechada y la grilla las mostraba el 14.
    expect(await grid("rollover", "2026-08")).toEqual({ byDay: { "15": 480 }, total: 480 });
  });

  it("cambio de mes: vencimiento 31/08 23:15 ART queda en agosto y el trabajo del 01/09 se imputa en septiembre", async () => {
    await openShift("monthEdge", art("2026-08-31 23:15"));
    await m.repository.expireOpenWorkShifts(art("2026-09-01 02:00"));
    await workedShift("monthEdge", art("2026-09-01 10:00"), art("2026-09-01 18:00"));

    expect((await rows("monthEdge")).map(({ date, period, day, minutes }) => ({ date, period, day, minutes }))).toEqual([
      { date: "2026-08-31", period: "2026-08", day: 31, minutes: 0 },
      { date: "2026-09-01", period: "2026-09", day: 1, minutes: 480 },
    ]);
    expect(await grid("monthEdge", "2026-08")).toEqual({ byDay: {}, total: 0 });
    expect(await grid("monthEdge", "2026-09")).toEqual({ byDay: { "1": 480 }, total: 480 });
  });

  it("sereno 31/08 19:00 sin salida: se carga a mano en las dos fechas (corrige la fila de 0 h y agrega el 01/09), cada mes con lo suyo", async () => {
    const shift = await openShift("sereno", art("2026-08-31 19:00"), 720);
    await m.repository.expireOpenWorkShifts(art("2026-09-01 08:00"));
    const [marker] = await rows("sereno");
    expect(marker).toEqual(expect.objectContaining({ date: "2026-08-31", day: 31, minutes: 0, workShiftId: shift.id }));

    // Día de inicio: se corrige la MISMA fila (pasa a corrección administrativa, conserva el vínculo a la jornada).
    await m.timeEntries.update(marker!.id, { hours: 5 }, rrhh, audit as never);
    // Día siguiente: fila propia, sin asumir nada sobre las horas.
    expect(await errorCode(manualCreate("sereno", "2026-09-01", 7))).toBe("OK");

    expect((await rows("sereno")).map(({ id, date, period, day, minutes, source, workShiftId }) => ({ same: id === marker!.id, date, period, day, minutes, source, workShiftId }))).toEqual([
      { same: true, date: "2026-08-31", period: "2026-08", day: 31, minutes: 300, source: "ADMIN", workShiftId: shift.id },
      { same: false, date: "2026-09-01", period: "2026-09", day: 1, minutes: 420, source: null, workShiftId: null },
    ]);
    expect(await grid("sereno", "2026-08")).toEqual({ byDay: { "31": 300 }, total: 300 });
    expect(await grid("sereno", "2026-09")).toEqual({ byDay: { "1": 420 }, total: 420 });
  });

  it("noches consecutivas: 31/08 19:00 sin salida y 01/09 19:00 → 02/09 07:00 completa; la fichada reparte 5 h + 7 h en filas propias y el 01/09 se corrige editando esa fila", async () => {
    const first = await openShift("nights", art("2026-08-31 19:00"), 720);
    await m.repository.expireOpenWorkShifts(art("2026-09-01 08:00"));
    const second = await workedShift("nights", art("2026-09-01 19:00"), art("2026-09-02 07:00"));
    expect(second.status).toBe("PROCESADO");

    const persisted = await rows("nights");
    expect(persisted.map(({ date, period, day, minutes, workShiftId }) => ({ date, period, day, minutes, workShiftId }))).toEqual([
      { date: "2026-08-31", period: "2026-08", day: 31, minutes: 0, workShiftId: first.id },
      { date: "2026-09-01", period: "2026-09", day: 1, minutes: 300, workShiftId: second.id },
      { date: "2026-09-02", period: "2026-09", day: 2, minutes: 420, workShiftId: second.id },
    ]);

    // Las horas de 00:00–07:00 del 01/09 de la primera noche van a la fila que ya tiene esa fecha:
    // una fila de Horas base por persona y fecha. El alta se rechaza; se corrige la fila existente.
    expect(await errorCode(manualCreate("nights", "2026-09-01", 7))).toBe("TIME_ENTRY_CLOCK_HOURS_EXIST");
    const day1 = persisted.find((row) => row.date === "2026-09-01")!;
    await m.timeEntries.update(day1.id, { hours: 12 }, rrhh, audit as never);

    expect(await grid("nights", "2026-09")).toEqual({ byDay: { "1": 720, "2": 420 }, total: 1140 });
    expect(await holder.timeEntry.count({ where: { employeeId: employeeId("nights"), date: new Date("2026-09-01T00:00:00.000Z") } })).toBe(1);
  });

  it("noches consecutivas con la carga del día siguiente ANTES de la segunda salida: la salida se acepta, queda en revisión y no escribe horas en ninguna fecha (regla vigente)", async () => {
    await openShift("nightsManualFirst", art("2026-08-31 19:00"), 720);
    await m.repository.expireOpenWorkShifts(art("2026-09-01 08:00"));
    expect(await errorCode(manualCreate("nightsManualFirst", "2026-09-01", 7))).toBe("OK");

    const second = await workedShift("nightsManualFirst", art("2026-09-01 19:00"), art("2026-09-02 07:00"));
    expect(second.status).toBe("OBSERVADO");
    expect((await rows("nightsManualFirst")).map(({ date, minutes, byUser }) => ({ date, minutes, byUser }))).toEqual([
      { date: "2026-08-31", minutes: 0, byUser: false },
      { date: "2026-09-01", minutes: 420, byUser: true },
    ]);
    expect(await holder.shiftAlert.count({ where: { workShiftId: second.id, type: "ACTIVIDAD_SOBRE_CARGA_MANUAL" } })).toBe(1);
  });

  /** Fila completa tal como está en la base, para comprobar que no cambió nada. */
  const fullRows = (key: EmployeeKey) => holder.timeEntry.findMany({ where: { employeeId: employeeId(key) }, orderBy: [{ date: "asc" }, { createdAt: "asc" }] });

  /** Lo que lista Asistencia (pestaña Problemas) para esa fecha, y su resolución con motivo. */
  async function pendingShiftIncidents(dateKey: string) {
    const result = await m.timeEntries.attendanceObservations({ date: dateKey, type: "SHIFT", reviewStatus: "PENDIENTE", take: 50 } as never, rrhh) as unknown as { items: Array<{ kind: string; shift?: { id: string; status: string } }> };
    return result.items.filter((item) => item.kind === "SHIFT").map((item) => ({ id: item.shift!.id, status: item.shift!.status }));
  }
  const resolveIncident = (shiftId: string) => m.timeEntries.resolveAttendanceObservation("SHIFT", shiftId, { resolution: "RESUELTA", reason: "Revisado: la persona no siguió trabajando." }, rrhh, audit as never);

  async function expectIncidentVisibleAndResolvable(shiftId: string, dateKey: string) {
    expect(await pendingShiftIncidents(dateKey)).toContainEqual({ id: shiftId, status: "FALTA_SALIDA" });
    await resolveIncident(shiftId);
    expect(await holder.workShift.findUniqueOrThrow({ where: { id: shiftId }, select: { status: true, reviewStatus: true } })).toEqual({ status: "FALTA_SALIDA", reviewStatus: "RESUELTA" });
    expect(await pendingShiftIncidents(dateKey)).not.toContainEqual(expect.objectContaining({ id: shiftId }));
  }

  it("P2-1 vencimiento: jornada fichada 08–12 y segunda jornada 23:15 sin salida el mismo día → una sola fila de Horas base, intacta, e incidente visible y resoluble en Asistencia", async () => {
    await workedShift("sameDayExpire", art("2026-08-14 08:00"), art("2026-08-14 12:00"));
    const before = await fullRows("sameDayExpire");
    expect(before).toHaveLength(1);
    expect(before[0]).toMatchObject({ totalMinutes: 240, source: "KIOSK" });

    const late = await openShift("sameDayExpire", art("2026-08-14 23:15"));
    await m.repository.expireOpenWorkShifts(art("2026-08-15 02:00"));

    // Sin segunda fila y sin ningún cambio en la existente (ni horas, ni origen, ni vínculo, ni updatedAt).
    expect(await fullRows("sameDayExpire")).toEqual(before);
    expect(await holder.workShift.findUniqueOrThrow({ where: { id: late.id }, select: { status: true, totalMinutes: true, endAt: true } })).toEqual({ status: "FALTA_SALIDA", totalMinutes: 0, endAt: null });
    expect(await grid("sameDayExpire", "2026-08")).toEqual({ byDay: { "14": 240 }, total: 240 });

    await expectIncidentVisibleAndResolvable(late.id, "2026-08-14");
    expect(await fullRows("sameDayExpire")).toEqual(before);
  });

  it("P2-1 rollover: misma situación resuelta por un nuevo ingreso al día siguiente → la fila del 14/08 queda intacta y la jornada del 15/08 va a su propia fila", async () => {
    await workedShift("sameDayRollover", art("2026-08-14 08:00"), art("2026-08-14 12:00"));
    const before = await fullRows("sameDayRollover");

    const late = await openShift("sameDayRollover", art("2026-08-14 23:15"));
    await m.repository.rolloverExpiredOpenWorkShift({
      openWorkShiftId: late.id,
      employeeId: employeeId("sameDayRollover"),
      hourConceptId: normalConceptId,
      hourConceptName: "Hora normal",
      source: "KIOSK",
      startAt: art("2026-08-15 10:00"),
      missingOutObservation: "Falta registrar la salida (prueba P2-1).",
    });
    expect(await fullRows("sameDayRollover")).toEqual(before);

    const next = await holder.workShift.findFirstOrThrow({ where: { employeeId: employeeId("sameDayRollover"), status: "ABIERTO" } });
    await m.timeEntries.closeWorkShiftManually(next.id, { endAt: art("2026-08-15 18:00"), reason: "Prueba P2-1" } as never, rrhh, audit as never);

    const after = await fullRows("sameDayRollover");
    expect(after).toHaveLength(2);
    expect(after[0]).toEqual(before[0]);
    expect(after[1]).toMatchObject({ totalMinutes: 480, workShiftId: next.id, date: new Date("2026-08-15T00:00:00.000Z"), period: "2026-08", day: 15 });
    expect(await grid("sameDayRollover", "2026-08")).toEqual({ byDay: { "14": 240, "15": 480 }, total: 720 });

    await expectIncidentVisibleAndResolvable(late.id, "2026-08-14");
    expect((await fullRows("sameDayRollover"))[0]).toEqual(before[0]);
  });

  it("P2-1 carga manual del día y jornada 23:15 sin salida: la carga manual sigue siendo la única fila, sin cambios", async () => {
    expect(await errorCode(manualCreate("sameDayManual", "2026-08-14", 6))).toBe("OK");
    const before = await fullRows("sameDayManual");

    const late = await openShift("sameDayManual", art("2026-08-14 23:15"));
    await m.repository.expireOpenWorkShifts(art("2026-08-15 02:00"));

    expect(await fullRows("sameDayManual")).toEqual(before);
    expect(before[0]).toMatchObject({ totalMinutes: 360, source: null });
    await expectIncidentVisibleAndResolvable(late.id, "2026-08-14");
  });
});
