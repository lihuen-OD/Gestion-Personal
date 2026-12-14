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
 * descartable con el nombre EXACTO `clock_it_ci_missing_exit_date` (el mismo en CI y en local), en el
 * esquema `public`, con el schema de este commit. VACÍA las tablas de `public` de esa base al empezar.
 * Antes de cualquier TRUNCATE o escritura valida la URL (host, base y esquema) y el
 * `current_database()`/`current_schema()` real de cada cliente; si algo no coincide, aborta sin
 * tocar datos. Nunca usa el DATABASE_URL del .env.
 */
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const url = process.env.MISSING_EXIT_DATE_IT_DATABASE_URL;

/** Única base que esta suite puede vaciar. Cualquier otra, aunque empiece con `clock_it`, se rechaza. */
const DISPOSABLE_DATABASE = "clock_it_ci_missing_exit_date";
/** Único esquema que esta suite puede vaciar. */
const DISPOSABLE_SCHEMA = "public";

type SqlClient = Pick<PrismaClient, "$queryRawUnsafe" | "$executeRawUnsafe">;

/** Valida la URL sin conectarse: host local, nombre de base exacto y esquema `public` (o sin esquema). */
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
  // Prisma toma el esquema de `?schema=`; `options` podría cambiar el search_path por otro camino.
  const schemas = parsed.searchParams.getAll("schema");
  if (schemas.length > 1 || (schemas.length === 1 && schemas[0] !== DISPOSABLE_SCHEMA) || parsed.searchParams.has("options")) {
    throw new Error(`MISSING_EXIT_DATE_IT_DATABASE_URL debe usar el esquema ${DISPOSABLE_SCHEMA} (recibido: ${schemas.join(",") || "?"}${parsed.searchParams.has("options") ? " con options" : ""}): se aborta sin escribir.`);
  }
}

/** Valida la conexión REAL del cliente: `current_database()` y `current_schema()` deben ser los descartables. */
async function assertConnectedToDisposableDatabase(client: Pick<SqlClient, "$queryRawUnsafe">, label: string) {
  const [connected] = await client.$queryRawUnsafe<Array<{ db: string; schema: string | null }>>("SELECT current_database() AS db, current_schema() AS schema");
  if (connected?.db !== DISPOSABLE_DATABASE) {
    throw new Error(`${label} quedó conectado a ${connected?.db}, no a ${DISPOSABLE_DATABASE}: se aborta sin escribir.`);
  }
  if (connected.schema !== DISPOSABLE_SCHEMA) {
    throw new Error(`${label} quedó en el esquema ${connected.schema}, no en ${DISPOSABLE_SCHEMA}: se aborta sin escribir.`);
  }
}

/** Vacía las tablas de `public` sólo después de validar la URL y la conexión real; nombres calificados. */
async function resetDisposableDatabase(rawUrl: string, client: SqlClient) {
  assertDisposableDatabaseUrl(rawUrl);
  await assertConnectedToDisposableDatabase(client, "La app");
  const tables = await client.$queryRawUnsafe<Array<{ name: string }>>(`SELECT tablename AS name FROM pg_tables WHERE schemaname = '${DISPOSABLE_SCHEMA}' AND tablename <> '_prisma_migrations'`);
  if (!tables.length) throw new Error(`El esquema ${DISPOSABLE_SCHEMA} de ${DISPOSABLE_DATABASE} no tiene tablas (¿base sin migrar?): se aborta sin escribir.`);
  await client.$executeRawUnsafe(`TRUNCATE TABLE ${tables.map((table) => `"${DISPOSABLE_SCHEMA}"."${table.name.replaceAll('"', '""')}"`).join(", ")}`);
}

// Siempre corre (sin base): la guarda rechaza cualquier otra base local `clock_it*` antes de escribir.
describe("guarda de la base descartable de la suite I1", () => {
  const fakeClient = (database: string, schema: string | null = DISPOSABLE_SCHEMA) => ({
    $queryRawUnsafe: vi.fn(async (sql: string) => (sql.includes("current_database") ? [{ db: database, schema }] : [{ name: "TimeEntry" }])),
    $executeRawUnsafe: vi.fn(async () => 0),
  });

  it.each([
    ["otra base local con prefijo clock_it", "postgresql://ci:ci@localhost:5432/clock_it_ci_manual"],
    ["un nombre que sólo empieza igual", "postgresql://ci:ci@localhost:5432/clock_it_ci_missing_exit_date_old"],
    ["la base exacta en un host remoto", "postgresql://ci:ci@db.example.com:5432/clock_it_ci_missing_exit_date"],
    ["una URL inválida", "no-es-una-url"],
    ["la base exacta en otro esquema", "postgresql://ci:ci@localhost:5432/clock_it_ci_missing_exit_date?schema=otro"],
    ["dos esquemas en la URL", "postgresql://ci:ci@localhost:5432/clock_it_ci_missing_exit_date?schema=public&schema=otro"],
    ["un search_path cambiado por options", "postgresql://ci:ci@localhost:5432/clock_it_ci_missing_exit_date?schema=public&options=-c%20search_path%3Dotro"],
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

  it.each([["otro"], [null]])("con la URL correcta pero con current_schema() = %s, aborta antes del TRUNCATE", async (schema) => {
    const client = fakeClient(DISPOSABLE_DATABASE, schema);
    await expect(resetDisposableDatabase(`postgresql://ci:ci@localhost:5432/${DISPOSABLE_DATABASE}?schema=public`, client as never)).rejects.toThrow(`quedó en el esquema ${schema}`);
    expect(client.$executeRawUnsafe).not.toHaveBeenCalled();
  });

  it("con la URL y la conexión correctas, vacía sólo las tablas de public con nombres calificados", async () => {
    const client = fakeClient(DISPOSABLE_DATABASE);
    await resetDisposableDatabase(`postgresql://ci:ci@127.0.0.1:5432/${DISPOSABLE_DATABASE}?schema=public`, client as never);
    expect(client.$queryRawUnsafe).toHaveBeenCalledWith(expect.stringContaining("schemaname = 'public'"));
    expect(client.$executeRawUnsafe).toHaveBeenCalledWith('TRUNCATE TABLE "public"."TimeEntry"');
  });
});

const RACE_EMPLOYEES = ["race1", "race2", "race3", "race4", "race5", "race6"] as const;
const EMPLOYEES = ["expire", "rollover", "monthEdge", "sereno", "nights", "nightsManualFirst", "nightsLegacyManual", "sameDayExpire", "sameDayRollover", "sameDayManual", "heldExpire", "heldRollover", "sumExpire", "sumRollover", "sumManual", "sumZeroRow", "sumCrossMonth", "lockA", "lockB", ...RACE_EMPLOYEES] as const;
type EmployeeKey = (typeof EMPLOYEES)[number];

type Modules = {
  prisma: typeof import("../../shared/prisma/client").prisma;
  employees: typeof import("../employees/employees.service").employeesService;
  timeEntries: typeof import("./timeEntries.service").timeEntriesService;
  repository: typeof import("./timeEntries.repository").timeEntriesRepository;
  datetime: typeof import("../../shared/datetime/argentinaTime");
  lock: typeof import("../employee-day-offs/employeeDayLock");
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
    const [{ prisma }, { employeesService }, { timeEntriesService }, { timeEntriesRepository }, datetime, lock] = await Promise.all([
      import("../../shared/prisma/client"),
      import("../employees/employees.service"),
      import("./timeEntries.service"),
      import("./timeEntries.repository"),
      import("../../shared/datetime/argentinaTime"),
      import("../employee-day-offs/employeeDayLock"),
    ]);
    m = { prisma, employees: employeesService, timeEntries: timeEntriesService, repository: timeEntriesRepository, datetime, lock };
    // Valida URL + current_database() de la app y recién entonces vacía la base.
    await resetDisposableDatabase(url!, prisma);
    holder = new PrismaClient({ datasourceUrl: url });
    await assertConnectedToDisposableDatabase(holder, "El cliente de prueba");

    normalConceptId = (await holder.hourConcept.create({ data: { code: "HC-NORMAL", name: "Hora normal", kind: "NORMAL", systemRole: "NORMAL_BASE" } })).id;
    const rrhhUser = await holder.user.create({ data: { name: "RRHH I1", email: "rrhh-i1@example.com", passwordHash: "x", role: "NIVEL_1_RRHH" } });
    rrhh = { id: rrhhUser.id, role: "NIVEL_1_RRHH" } as unknown as Express.AuthUser;
    audit = { userId: rrhhUser.id };
    for (const [index, key] of EMPLOYEES.entries()) {
      const employee = await holder.employee.create({ data: { legajo: `I1-${String(index + 1).padStart(2, "0")}`, cuil: `20-6${index + 1}`, dni: `6${index + 1}`, firstName: "Prueba", lastName: `I1 ${key}` } });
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

  // MANUAL_BREAKDOWN_PRECEDENCE.md (punto de corte): la carga del 01/09 fija
  // el total con las jornadas que ya existían; la segunda noche se registra
  // después y acumula su tramo en cada fecha, sin revisión.
  it("noches consecutivas con la carga del día siguiente ANTES de la segunda salida: la salida se acepta y la segunda noche acumula su tramo sobre la carga (regla vigente)", async () => {
    await openShift("nightsManualFirst", art("2026-08-31 19:00"), 720);
    await m.repository.expireOpenWorkShifts(art("2026-09-01 08:00"));
    expect(await errorCode(manualCreate("nightsManualFirst", "2026-09-01", 7))).toBe("OK");

    const second = await workedShift("nightsManualFirst", art("2026-09-01 19:00"), art("2026-09-02 07:00"));
    expect(second.status).toBe("PROCESADO");
    expect((await rows("nightsManualFirst")).map(({ date, minutes, byUser }) => ({ date, minutes, byUser }))).toEqual([
      { date: "2026-08-31", minutes: 0, byUser: false },
      { date: "2026-09-01", minutes: 420 + 300, byUser: true },
      { date: "2026-09-02", minutes: 420, byUser: false },
    ]);
    expect(await holder.shiftAlert.count({ where: { workShiftId: second.id, type: "ACTIVIDAD_SOBRE_CARGA_MANUAL" } })).toBe(0);
  });

  it("noches consecutivas con una carga HISTÓRICA del día siguiente (sin punto de corte): la salida se acepta, queda en revisión y no escribe horas en ninguna fecha", async () => {
    await openShift("nightsLegacyManual", art("2026-08-31 19:00"), 720);
    await m.repository.expireOpenWorkShifts(art("2026-09-01 08:00"));
    expect(await errorCode(manualCreate("nightsLegacyManual", "2026-09-01", 7))).toBe("OK");
    const legacy = await holder.timeEntry.findFirstOrThrow({ where: { employeeId: employeeId("nightsLegacyManual"), createdByUserId: { not: null } } });
    await holder.manualHoursCorrection.deleteMany({ where: { timeEntryId: legacy.id } });
    await holder.timeEntry.update({ where: { id: legacy.id }, data: { accumulationTrackedAt: null } });

    const second = await workedShift("nightsLegacyManual", art("2026-09-01 19:00"), art("2026-09-02 07:00"));
    expect(second.status).toBe("OBSERVADO");
    expect((await rows("nightsLegacyManual")).map(({ date, minutes, byUser }) => ({ date, minutes, byUser }))).toEqual([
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

  /** Incidencias del resumen del período (grilla de Carga de horas por período), sólo para esa persona. */
  async function periodIncidents(key: EmployeeKey, period: string) {
    const legajo = (await holder.employee.findUniqueOrThrow({ where: { id: employeeId(key) }, select: { legajo: true } })).legajo;
    const result = await m.timeEntries.periodEmployees({ period, search: legajo, page: 1, take: 25 } as never, rrhh) as unknown as { items: Array<{ employee: { id: string }; summary: { incidents: number; accounting: { totalWorkedMinutes: number } } }> };
    const item = result.items.find((row) => row.employee.id === employeeId(key));
    if (!item) throw new Error(`${key} no aparece en el resumen de ${period}`);
    return { incidents: item.summary.incidents, totalWorkedMinutes: item.summary.accounting.totalWorkedMinutes };
  }

  // Independiente del resto de la suite: personas y período (2026-10) propios, armado completo acá.
  it("resumen del período: dos jornadas del mismo día, una cerrada y otra sin salida (sin fila de 0 h), cuenta 1 incidencia y conserva las horas", async () => {
    await workedShift("sumExpire", art("2026-10-14 08:00"), art("2026-10-14 12:00"));
    await openShift("sumExpire", art("2026-10-14 23:15"));
    await m.repository.expireOpenWorkShifts(art("2026-10-15 02:00"));

    await workedShift("sumRollover", art("2026-10-14 08:00"), art("2026-10-14 12:00"));
    const late = await openShift("sumRollover", art("2026-10-14 23:15"));
    await m.repository.rolloverExpiredOpenWorkShift({
      openWorkShiftId: late.id,
      employeeId: employeeId("sumRollover"),
      hourConceptId: normalConceptId,
      hourConceptName: "Hora normal",
      source: "KIOSK",
      startAt: art("2026-10-15 10:00"),
      missingOutObservation: "Falta registrar la salida (prueba del resumen).",
    });
    const next = await holder.workShift.findFirstOrThrow({ where: { employeeId: employeeId("sumRollover"), status: "ABIERTO" } });
    await m.timeEntries.closeWorkShiftManually(next.id, { endAt: art("2026-10-15 18:00"), reason: "Prueba del resumen" } as never, rrhh, audit as never);

    expect(await errorCode(manualCreate("sumManual", "2026-10-14", 6))).toBe("OK");
    await openShift("sumManual", art("2026-10-14 23:15"));
    await openShift("sumZeroRow", art("2026-10-14 23:15"));
    await m.repository.expireOpenWorkShifts(art("2026-10-15 02:00"));

    // Las tres primeras no tienen fila de 0 h (la fecha ya tenía Horas base): la incidencia se cuenta igual.
    expect(await rows("sumExpire")).toHaveLength(1);
    expect(await periodIncidents("sumExpire", "2026-10")).toEqual({ incidents: 1, totalWorkedMinutes: 240 });
    expect(await periodIncidents("sumRollover", "2026-10")).toEqual({ incidents: 1, totalWorkedMinutes: 720 });
    expect(await periodIncidents("sumManual", "2026-10")).toEqual({ incidents: 1, totalWorkedMinutes: 360 });
    // Con su fila de 0 h la incidencia se cuenta una sola vez.
    expect(await rows("sumZeroRow")).toHaveLength(1);
    expect(await periodIncidents("sumZeroRow", "2026-10")).toEqual({ incidents: 1, totalWorkedMinutes: 0 });
  });

  it("resumen del período: una jornada sin salida del 31/10 con su fila vinculada en noviembre (histórico caso B) se cuenta sólo en noviembre", async () => {
    // Dato histórico armado a mano: la fila quedó fechada en el mes siguiente y vinculada a la jornada.
    const shift = await holder.workShift.create({ data: { employeeId: employeeId("sumCrossMonth"), hourConceptId: normalConceptId, hourConceptName: "Hora normal", source: "KIOSK", status: "FALTA_SALIDA", startAt: art("2026-10-31 23:15"), maxAllowedMinutes: 60, totalMinutes: 0 } });
    await holder.timeEntry.create({ data: { employeeId: employeeId("sumCrossMonth"), hourConceptId: normalConceptId, workShiftId: shift.id, date: m.datetime.argentinaCalendarDate("2026-11-01"), period: "2026-11", day: 1, hours: 8, totalMinutes: 480, status: "APROBADO", source: "KIOSK" } });

    expect((await periodIncidents("sumCrossMonth", "2026-10")).incidents).toBe(0);
    expect(await periodIncidents("sumCrossMonth", "2026-11")).toEqual({ incidents: 1, totalWorkedMinutes: 480 });
  });

  /** Espera a que otra conexión quede bloqueada esperando un advisory lock. */
  async function waitForBlockedAdvisoryLock() {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const [row] = await holder.$queryRawUnsafe<Array<{ waiting: number }>>(`SELECT count(*)::int AS waiting FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`);
      if ((row?.waiting ?? 0) > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error("El vencimiento/rollover no esperó el lock persona+día.");
  }

  /**
   * Carga manual concurrente: otra transacción toma el MISMO lock persona+día (la carga manual real lo
   * toma en repository.create), queda abierta mientras corre el proceso automático y recién entonces
   * escribe su fila y confirma. Sin el lock en el vencimiento/rollover, éste no ve la fila sin confirmar
   * y agrega la de 0 h: dos filas de Horas base.
   */
  async function withConcurrentManualLoad(key: EmployeeKey, dateKey: string, run: () => Promise<unknown>) {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let markLocked!: () => void;
    const locked = new Promise<void>((resolve) => { markLocked = resolve; });
    const manualLoad = holder.$transaction(async (tx) => {
      await m.lock.lockEmployeeDays(tx, [{ employeeId: employeeId(key), dateKey }]);
      markLocked();
      await gate;
      await tx.timeEntry.create({ data: { employeeId: employeeId(key), hourConceptId: normalConceptId, date: m.datetime.argentinaCalendarDate(dateKey), period: dateKey.slice(0, 7), day: Number(dateKey.slice(8, 10)), hours: 6, totalMinutes: 360, status: "APROBADO", createdByUserId: audit.userId } });
    }, { timeout: 20_000 });
    await locked;
    const automatic = run();
    try {
      await waitForBlockedAdvisoryLock();
    } finally {
      // Siempre se libera: sin el lock, la prueba falla por no esperar y no deja la transacción abierta.
      release();
      await manualLoad;
      await automatic;
    }
  }

  it("concurrencia real: carga manual en curso + vencimiento de la misma fecha → el vencimiento espera el lock y no agrega la fila de 0 h", async () => {
    const shift = await openShift("heldExpire", art("2026-08-20 23:15"));
    await withConcurrentManualLoad("heldExpire", "2026-08-20", () => m.repository.expireOpenWorkShifts(art("2026-08-21 02:00")));

    expect((await rows("heldExpire")).map(({ date, minutes, byUser }) => ({ date, minutes, byUser }))).toEqual([{ date: "2026-08-20", minutes: 360, byUser: true }]);
    expect((await holder.workShift.findUniqueOrThrow({ where: { id: shift.id } })).status).toBe("FALTA_SALIDA");
    expect(await pendingShiftIncidents("2026-08-20")).toContainEqual({ id: shift.id, status: "FALTA_SALIDA" });
  });

  it("concurrencia real: carga manual en curso + rollover de la misma fecha → el rollover espera el lock y no agrega la fila de 0 h", async () => {
    const previous = await openShift("heldRollover", art("2026-08-20 23:15"));
    await withConcurrentManualLoad("heldRollover", "2026-08-20", () => m.repository.rolloverExpiredOpenWorkShift({
      openWorkShiftId: previous.id,
      employeeId: employeeId("heldRollover"),
      hourConceptId: normalConceptId,
      hourConceptName: "Hora normal",
      source: "KIOSK",
      startAt: art("2026-08-21 10:00"),
      missingOutObservation: "Falta registrar la salida (prueba de concurrencia).",
    }));

    expect((await rows("heldRollover")).map(({ date, minutes, byUser }) => ({ date, minutes, byUser }))).toEqual([{ date: "2026-08-20", minutes: 360, byUser: true }]);
    expect((await holder.workShift.findUniqueOrThrow({ where: { id: previous.id } })).status).toBe("FALTA_SALIDA");
    // El nuevo ingreso quedó abierto: se cierra para no dejar jornadas abiertas a los demás casos.
    const next = await holder.workShift.findFirstOrThrow({ where: { employeeId: employeeId("heldRollover"), status: "ABIERTO" } });
    await m.timeEntries.closeWorkShiftManually(next.id, { endAt: art("2026-08-21 12:00"), reason: "Prueba de concurrencia" } as never, rrhh, audit as never);
  });

  it("concurrencia real: cargas manuales por el camino productivo en paralelo con el vencimiento → nunca dos filas; o gana la carga o gana la fila de 0 h y la carga se rechaza", async () => {
    const shifts = await Promise.all(RACE_EMPLOYEES.map((key) => openShift(key, art("2026-08-25 23:15"))));
    const outcomes = await Promise.all([
      m.repository.expireOpenWorkShifts(art("2026-08-26 02:00")),
      ...RACE_EMPLOYEES.map((key) => errorCode(manualCreate(key, "2026-08-25", 6))),
    ]);
    const manualOutcomes = outcomes.slice(1) as string[];

    for (const [index, key] of RACE_EMPLOYEES.entries()) {
      const persisted = await rows(key);
      expect(persisted).toHaveLength(1);
      if (manualOutcomes[index] === "OK") expect(persisted[0]).toMatchObject({ date: "2026-08-25", minutes: 360, byUser: true });
      else {
        expect(manualOutcomes[index]).toBe("TIME_ENTRY_CLOCK_HOURS_EXIST");
        expect(persisted[0]).toMatchObject({ date: "2026-08-25", minutes: 0, byUser: false, workShiftId: shifts[index]!.id });
      }
      expect((await holder.workShift.findUniqueOrThrow({ where: { id: shifts[index]!.id } })).status).toBe("FALTA_SALIDA");
    }
  });

  it("orden de locks del vencimiento: recorre las jornadas en el orden de lockEmployeeDays (no por hora de inicio) y no se cruza con quien toma varios locks", async () => {
    const day = (key: EmployeeKey) => ({ employeeId: employeeId(key), dateKey: "2026-11-10" });
    const [low, high] = (["lockA", "lockB"] as const).slice().sort((a, b) => m.lock.compareEmployeeDays(day(a), day(b)));
    // La jornada con la clave MAYOR empezó antes: recorriendo por startAt, el vencimiento tomaría primero su lock.
    const highShift = await openShift(high!, art("2026-11-10 22:00"));
    const lowShift = await openShift(low!, art("2026-11-10 23:15"));

    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let markLocked!: () => void;
    const locked = new Promise<void>((resolve) => { markLocked = resolve; });
    // Otra transacción toma los dos locks en orden de clave, de a uno (como lockEmployeeDays con varios días).
    const other = holder.$transaction(async (tx) => {
      await m.lock.lockEmployeeDays(tx, [day(low!)]);
      markLocked();
      await gate;
      await m.lock.lockEmployeeDays(tx, [day(high!)]);
    }, { timeout: 20_000 });
    await locked;
    const expire = m.repository.expireOpenWorkShifts(art("2026-11-11 02:00"));
    try {
      await waitForBlockedAdvisoryLock();
    } finally {
      release();
    }
    // Con el orden por startAt, el vencimiento retenía el lock de `high` esperando el de `low`: deadlock.
    const outcomes = await Promise.allSettled([other, expire]);
    expect(outcomes.map((outcome) => outcome.status)).toEqual(["fulfilled", "fulfilled"]);
    for (const [key, shift] of [[low!, lowShift], [high!, highShift]] as const) {
      expect((await rows(key)).map(({ date, minutes, workShiftId }) => ({ date, minutes, workShiftId }))).toEqual([{ date: "2026-11-10", minutes: 0, workShiftId: shift.id }]);
    }
  });
});
