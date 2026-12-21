import { describe, expect, it, vi, beforeEach } from "vitest";
import type { Mock } from "vitest";
import { prisma } from "../../shared/prisma/client";
import { CLOCK_SEARCH_MIN_LENGTH } from "./timeEntries.schemas";
import { ClockPunchAttemptNotProcessing, clockDniSearchDigits, duplicateTimeEntryError, resolveDoubleHourMultipliersByDate, timeEntriesRepository } from "./timeEntries.repository";
import { createShiftAlert, flagOpenShiftOverflowForReview, resolveOpenShiftOverflowAlert } from "../shifts/workShiftEvaluationRunner";
import { ClockPunchCooldownConflict } from "./clockPunchCooldown";
import { loadRotationRestDayKeys } from "../shifts/rotationObligation.service";

import { calendarDateKey } from "../../shared/datetime/argentinaTime";
vi.mock("../shifts/workShiftEvaluationRunner", () => ({
  flagOpenShiftOverflowForReview: vi.fn().mockResolvedValue(undefined),
  resolveOpenShiftOverflowAlert: vi.fn().mockResolvedValue(undefined),
  createShiftAlert: vi.fn().mockResolvedValue({ id: "alert-manual-hours" }),
  notifyShiftAlert: vi.fn().mockResolvedValue(undefined),
}));

// Francos de rotación de la grilla de período: por defecto, ninguno.
vi.mock("../shifts/rotationObligation.service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../shifts/rotationObligation.service")>()),
  loadRotationRestDayKeys: vi.fn(async () => new Set<string>()),
}));

vi.mock("../../shared/prisma/client", () => {
  // D-5 (ORG_LOCATION_REORGANIZATION.md §19): el motor lee la HISTORIA del
  // legajo, no sus columnas vigentes. Para conservar el sentido de estos tests,
  // la historia simulada es una única vigencia abierta (cubre cualquier fecha)
  // con los valores que el test fija en `employee.findUnique` de ese cliente.
  const historyFrom = (employee: { findUnique: (...args: unknown[]) => unknown }) => {
    const current = async () => ((await employee.findUnique()) ?? {}) as { sectorId?: string | null; costCenterId?: string | null; positionId?: string | null; companies?: Array<{ companyId: string }> };
    const period = { id: "history-test", effectiveFrom: new Date("2000-01-01T00:00:00.000Z"), effectiveTo: null };
    return {
      employeePositionPeriod: { findMany: vi.fn(async () => [{ ...period, positionId: (await current()).positionId ?? null }]) },
      employeeCostCenterPeriod: { findMany: vi.fn(async () => [{ ...period, costCenterId: (await current()).costCenterId ?? null }]) },
      employeeLegacySectorPeriod: { findMany: vi.fn(async () => [{ ...period, sectorId: (await current()).sectorId ?? null }]) },
      employeeEmployerPeriod: { findMany: vi.fn(async () => [{ ...period, companies: (await current()).companies ?? [] }]) },
      positionOrgScopePeriod: { findMany: vi.fn(async () => []) },
    };
  };
  const txEmployee = { findMany: vi.fn(), count: vi.fn(), findUnique: vi.fn() };
  const prismaEmployee = { count: vi.fn(), findMany: vi.fn(), findUnique: vi.fn() };
  const tx = {
    ...historyFrom(txEmployee),
    workShift: { findFirst: vi.fn(), findMany: vi.fn(), updateMany: vi.fn(), updateManyAndReturn: vi.fn(), create: vi.fn(), update: vi.fn() },
    employeeHourConcept: { findFirst: vi.fn() },
    timeEntry: { create: vi.fn(), findFirst: vi.fn(), update: vi.fn(), updateMany: vi.fn(), findMany: vi.fn() },
    attendancePunch: { create: vi.fn(), findMany: vi.fn(), findFirst: vi.fn() },
    timeSegment: { create: vi.fn() },
    doubleHourRule: { findMany: vi.fn() },
    holidayWorkAssignment: { findMany: vi.fn() },
    hourConcept: { findMany: vi.fn() },
    specialHourRuleApplication: { create: vi.fn(), createMany: vi.fn() },
    employee: txEmployee,
    hourConceptBreakdown: { findMany: vi.fn() },
    novelty: { findMany: vi.fn() },
    // D-5: closurePeriodGuard (lock + estado del cierre dentro de la transacción).
    $executeRaw: vi.fn().mockResolvedValue(0),
    // F7: lock no bloqueante del cooldown por empleado (pg_try_advisory_xact_lock).
    $queryRaw: vi.fn(),
    monthlyTimeClosure: { findMany: vi.fn().mockResolvedValue([]) },
    // F12-PERF-3: vínculo StorageFile → AttendancePunch dentro de la transacción.
    storageFile: { update: vi.fn() },
    // MANUAL_BREAKDOWN_PRECEDENCE.md: punto de corte de las correcciones.
    manualHoursCorrection: { upsert: vi.fn().mockResolvedValue({ id: "correction-1" }), deleteMany: vi.fn() },
    manualHoursCorrectionShift: { createMany: vi.fn(), deleteMany: vi.fn(), findMany: vi.fn().mockResolvedValue([]) },
  };
  // NT4: el cierre automático lee régimen y concepto de respaldo EN LOTE
  // (findMany con employeeId IN). Los tests siguen fijando el resultado por
  // persona con findFirst: el lote lo pregunta una vez por cada legajo pedido.
  const byEmployee = (findFirst: Mock) =>
    vi.fn(async (args: { where: { employeeId: { in: string[] } } & Record<string, unknown> }) => {
      const rows = [];
      for (const employeeId of args.where.employeeId.in) {
        const row = await findFirst({ where: { ...args.where, employeeId } });
        if (row) rows.push({ employeeId, ...row });
      }
      return rows;
    });
  const employeeHourConceptFindFirst = vi.fn();
  const employeeWorkRegimeFindFirst = vi.fn();
  return {
    prisma: {
      ...historyFrom(prismaEmployee),
      // Fichador §32: búsqueda por DNI ignorando separadores (SQL parametrizado).
      $queryRaw: vi.fn(),
      workShift: { findMany: vi.fn(), count: vi.fn() },
      employeeHourConcept: { findFirst: employeeHourConceptFindFirst, findMany: byEmployee(employeeHourConceptFindFirst) },
      hourConcept: { findFirst: vi.fn(), findMany: vi.fn() },
      employeeWorkRegime: { findFirst: employeeWorkRegimeFindFirst, findMany: byEmployee(employeeWorkRegimeFindFirst) },
      shiftAlert: { findMany: vi.fn().mockResolvedValue([]) },
      attendancePunch: { findMany: vi.fn(), count: vi.fn(), findFirst: vi.fn() },
      // F7.1: persistencia del error público de un intento. F11.1: el paso a
      // FAILED es condicional (updateMany) y relee el intento.
      clockPunchAttempt: { update: vi.fn(), updateMany: vi.fn().mockResolvedValue({ count: 1 }), findUnique: vi.fn() },
      attendanceInactivityIncident: { findMany: vi.fn(), count: vi.fn() },
      // Etapa 11A: create()/update() manuales resuelven el multiplicador de
      // Horas Especiales vía `prisma` directo (no `tx`) — ver comentario de
      // resolveDoubleHourMultiplierForManualEntry en timeEntries.repository.ts.
      // Etapa 13F: closeOpenWorkShift también resuelve employee/doubleHourRule/
      // hourConcept vía `prisma` directo antes de abrir la transacción (ver
      // docs/decisions/CLOCK_PHOTO_PUNCH_EXIT_TRANSACTION_13F.md) — mismos
      // mocks reutilizados, no uno nuevo por función.
      employee: prismaEmployee,
      doubleHourRule: { findMany: vi.fn() },
      holidayWorkAssignment: { findMany: vi.fn() },
      // Etapa 14G.2: `count` se agrega acá porque `homeCounts` (antes,
      // $transaction([...])) ahora corre sobre el cliente `prisma` global —
      // mismo criterio que `findPeriodEmployees` en 14C.2.
      timeEntry: { aggregate: vi.fn(), groupBy: vi.fn(), findMany: vi.fn(), create: vi.fn(), update: vi.fn(), count: vi.fn() },
      hourConceptBreakdown: { findMany: vi.fn(), groupBy: vi.fn() },
      // Francos (EMPLOYEE_DAY_OFF.md §7): sin francos por default, la
      // contabilidad queda como hasta hoy.
      employeeDayOff: { findMany: vi.fn().mockResolvedValue([]) },
      noveltyDayCoverage: { findMany: vi.fn().mockResolvedValue([]) },
      manualHoursCorrectionShift: { findMany: vi.fn().mockResolvedValue([]) },
      // Etapa 15E.2: findClosuresForExport consulta MonthlyTimeClosure vía
      // el cliente `prisma` global (mismo criterio que el resto de este
      // repositorio para queries de sólo lectura sin necesidad de $transaction).
      monthlyTimeClosure: { findMany: vi.fn() },
      // Etapa 14C.2: findPeriodEmployees ya no corre dentro de un
      // $transaction(async (tx) => ...) — las mismas queries (incluida ésta)
      // ahora usan el cliente `prisma` global (ver
      // docs/decisions/TIME_ENTRIES_PERFORMANCE_14C2.md).
      // Etapa 14G.2: `count` se agrega para `pendingNoveltiesCount`.
      // Etapa 15G.1: `findFirst` se agrega para `findBlockingNovelty`.
      novelty: { findMany: vi.fn(), count: vi.fn(), findFirst: vi.fn() },
      // $transaction real acepta un callback (uso transaccional clásico) o un
      // array de promesas (uso de "varias queries en paralelo" tipo
      // attendanceObservations) — el mock soporta ambas formas.
      $transaction: vi.fn((arg: ((tx: unknown) => unknown) | Promise<unknown>[]) =>
        Array.isArray(arg) ? Promise.all(arg) : arg(tx),
      ),
      __tx: tx,
    },
  };
});

// Lo que devuelve create/update con su include: la fila de Horas base.
const baseConcept = { id: "concept-normal", systemRole: "NORMAL_BASE" };

type TxMocks = {
  $executeRaw: Mock;
  monthlyTimeClosure: { findMany: Mock };
  workShift: { findFirst: Mock; findMany: Mock; updateMany: Mock; updateManyAndReturn: Mock; create: Mock; update: Mock };
  employeeHourConcept: { findFirst: Mock };
  timeEntry: { create: Mock; findFirst: Mock; update: Mock; updateMany: Mock; findMany: Mock };
  attendancePunch: { create: Mock; findMany: Mock; findFirst: Mock };
  $queryRaw: Mock;
  timeSegment: { create: Mock };
  doubleHourRule: { findMany: Mock };
  holidayWorkAssignment: { findMany: Mock };
  hourConcept: { findMany: Mock };
  specialHourRuleApplication: { create: Mock; createMany: Mock };
  employee: { findMany: Mock; count: Mock; findUnique: Mock };
  hourConceptBreakdown: { findMany: Mock };
  novelty: { findMany: Mock };
  employeePositionPeriod: { findMany: Mock };
  storageFile: { update: Mock };
  manualHoursCorrection: { upsert: Mock; deleteMany: Mock };
  manualHoursCorrectionShift: { createMany: Mock; deleteMany: Mock };
};

const mockedPrisma = prisma as unknown as {
  workShift: { findMany: Mock; count: Mock };
  employeeHourConcept: { findFirst: Mock };
  hourConcept: { findFirst: Mock; findMany: Mock };
  employeeWorkRegime: { findFirst: Mock };
  attendancePunch: { findMany: Mock; count: Mock; findFirst: Mock };
  clockPunchAttempt: { update: Mock; updateMany: Mock; findUnique: Mock };
  attendanceInactivityIncident: { findMany: Mock; count: Mock };
  employee: { count: Mock; findMany: Mock; findUnique: Mock };
  $queryRaw: Mock;
  employeePositionPeriod: { findMany: Mock };
  doubleHourRule: { findMany: Mock };
  holidayWorkAssignment: { findMany: Mock };
  timeEntry: { aggregate: Mock; groupBy: Mock; findMany: Mock; create: Mock; update: Mock; count: Mock };
  hourConceptBreakdown: { findMany: Mock; groupBy: Mock };
  monthlyTimeClosure: { findMany: Mock };
  employeeDayOff: { findMany: Mock };
  noveltyDayCoverage: { findMany: Mock };
  novelty: { findMany: Mock; count: Mock; findFirst: Mock };
  $transaction: Mock;
  __tx: TxMocks;
};

// Desglose tal como lo trae accountingBreakdownSelect
// (docs/decisions/WORKED_TIME_ACCOUNTING_MODEL.md).
function accountingBreakdown(day: number, minutes: number, workTreatment: "WITHIN_BASE" | "ADDITIVE_TO_WORKED_TOTAL", appliedMultiplier = 1, hourConceptId = workTreatment === "WITHIN_BASE" ? "sereno" : "colectivo") {
  return { employeeId: "employee-1", day, hourConceptId, minutes, appliedMultiplier, startAt: null, endAt: null, hourConcept: { workTreatment } };
}

const mockedFlagOpenShiftOverflowForReview = flagOpenShiftOverflowForReview as unknown as Mock;
const mockedResolveOpenShiftOverflowAlert = resolveOpenShiftOverflowAlert as unknown as Mock;

beforeEach(() => {
  vi.clearAllMocks();
  mockedPrisma.employeeWorkRegime.findFirst.mockResolvedValue(null); // sin régimen vigente: comportamiento igual que hoy (ver Etapa 5)
  mockedPrisma.__tx.doubleHourRule.findMany.mockResolvedValue([]);
  // Etapa FERIADO+convocatoria (WORKED_TIME_ACCOUNTING_MODEL.md §16): sin
  // convocatorias por default — cada regla usa su alcance, como hasta hoy.
  mockedPrisma.__tx.holidayWorkAssignment.findMany.mockResolvedValue([]);
  mockedPrisma.holidayWorkAssignment.findMany.mockResolvedValue([]);
  mockedPrisma.__tx.hourConcept.findMany.mockResolvedValue([]);
  mockedPrisma.__tx.timeEntry.findFirst.mockResolvedValue(null);
  // Etapa 8B: empleado "general" por default — sin sector/centro de
  // costo/puesto/empresa — para que los tests que no configuran scope sigan
  // representando "una regla sin alcance restringido matchea a cualquiera".
  mockedPrisma.__tx.employee.findUnique.mockResolvedValue({ sectorId: null, costCenterId: null, positionId: null, companies: [] });
  // Etapa 11A: mismo default "empleado general sin regla" para el camino de
  // carga manual (create()/update()), que resuelve el multiplicador vía
  // `prisma` directo en vez de `tx` (ver resolveDoubleHourMultiplierForManualEntry).
  mockedPrisma.employee.findUnique.mockResolvedValue({ sectorId: null, costCenterId: null, positionId: null, companies: [] });
  mockedPrisma.doubleHourRule.findMany.mockResolvedValue([]);
  // Etapa 13F: defaults para las lecturas que closeOpenWorkShift ahora hace
  // vía `prisma` (fuera del tx) y para el findMany agrupado que reemplazó al
  // findFirst por segmento dentro del tx.
  mockedPrisma.hourConcept.findMany.mockResolvedValue([]);
  mockedPrisma.__tx.timeEntry.findMany.mockResolvedValue([]);
  // MANUAL_BREAKDOWN_PRECEDENCE.md: sin jornadas que contemplar por default
  // (las correcciones registran su punto de corte con estas lecturas).
  mockedPrisma.__tx.workShift.findMany.mockResolvedValue([]);
  mockedPrisma.hourConceptBreakdown.findMany.mockResolvedValue([]);
  let segmentCounter = 0;
  let specialApplicationCounter = 0;
  mockedPrisma.__tx.timeSegment.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({ id: `segment-${++segmentCounter}`, ...data }));
  mockedPrisma.__tx.timeEntry.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({ id: `entry-${segmentCounter}`, ...data }));
  mockedPrisma.__tx.specialHourRuleApplication.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({ id: `special-application-${++specialApplicationCounter}`, ...data }));
  mockedPrisma.__tx.specialHourRuleApplication.createMany.mockImplementation(async ({ data }: { data: Array<Record<string, unknown>> }) => ({ count: data.length }));
});

describe("findDefaultHourConcept — Hora normal es base universal, resuelta por systemRole (Etapa 6K)", () => {
  it("sin hourConceptId, resuelve HourConcept directo por systemRole = NORMAL_BASE, sin exigir un vínculo EmployeeHourConcept por empleado", async () => {
    mockedPrisma.hourConcept.findFirst.mockResolvedValue({ id: "concept-normal", systemRole: "NORMAL_BASE" });

    const result = await timeEntriesRepository.findDefaultHourConcept("employee-1");

    expect(mockedPrisma.hourConcept.findFirst).toHaveBeenCalledWith({
      where: { systemRole: "NORMAL_BASE", status: "ACTIVO" },
    });
    expect(mockedPrisma.employeeHourConcept.findFirst).not.toHaveBeenCalled();
    expect(result).toEqual({ hourConcept: { id: "concept-normal", systemRole: "NORMAL_BASE" } });
  });

  it("sin hourConceptId, si no existe ningún HourConcept con systemRole NORMAL_BASE activo, devuelve null (no lanza)", async () => {
    mockedPrisma.hourConcept.findFirst.mockResolvedValue(null);

    const result = await timeEntriesRepository.findDefaultHourConcept("employee-1");

    expect(result).toBeNull();
  });

  it("con hourConceptId, sigue resolviendo por la clave compuesta de EmployeeHourConcept (sin cambios)", async () => {
    const employeeHourConcept = mockedPrisma.employeeHourConcept as unknown as { findFirst: Mock; findUnique: Mock };
    employeeHourConcept.findUnique = vi.fn().mockResolvedValue({ hourConcept: { id: "concept-sereno", systemRole: null } });

    await timeEntriesRepository.findDefaultHourConcept("employee-1", "concept-sereno");

    expect(employeeHourConcept.findUnique).toHaveBeenCalledWith({
      where: { employeeId_hourConceptId: { employeeId: "employee-1", hourConceptId: "concept-sereno" } },
      include: { hourConcept: true },
    });
  });
});

describe("create/update TimeEntry — aplicación directa por rol (Etapa 6L.3)", () => {
  const date = new Date("2026-08-10T00:00:00Z");
  const input = { employeeId: "employee-1", hourConceptId: "concept-normal", date, hours: 8 } as never;

  it("create sin autoApprovedByUserId (Nivel 2/3) crea en BORRADOR sin approvedByUserId/approvedAt", async () => {
    mockedPrisma.__tx.timeEntry.create.mockResolvedValue({ id: "entry-1", hourConcept: baseConcept });

    await timeEntriesRepository.create(input, "user-nivel3");

    const call = mockedPrisma.__tx.timeEntry.create.mock.calls[0]![0] as { data: Record<string, unknown> };
    expect(call.data).toMatchObject({ status: "BORRADOR", createdByUserId: "user-nivel3" });
    expect(call.data).not.toHaveProperty("approvedByUserId");
    expect(call.data).not.toHaveProperty("approvedAt");
  });

  it("create con autoApprovedByUserId (RRHH) crea en APROBADO con approvedByUserId/approvedAt", async () => {
    mockedPrisma.__tx.timeEntry.create.mockResolvedValue({ id: "entry-1", hourConcept: baseConcept });

    await timeEntriesRepository.create(input, "user-rrhh", "user-rrhh");

    const call = mockedPrisma.__tx.timeEntry.create.mock.calls[0]![0] as { data: Record<string, unknown> };
    expect(call.data).toMatchObject({ status: "APROBADO", approvedByUserId: "user-rrhh" });
    expect(call.data.approvedAt).toBeInstanceOf(Date);
  });

  it("update sin autoApprovedByUserId (Nivel 2/3) no toca el status ni el aprobador", async () => {
    mockedPrisma.__tx.timeEntry.update.mockResolvedValue({ id: "entry-1", hourConcept: baseConcept });

    await timeEntriesRepository.update("entry-1", { employeeId: "employee-1", hourConceptId: "concept-normal", date }, { hours: 6 } as never);

    const call = mockedPrisma.__tx.timeEntry.update.mock.calls[0]![0] as { data: Record<string, unknown> };
    expect(call.data).not.toHaveProperty("status");
    expect(call.data).not.toHaveProperty("approvedByUserId");
  });

  it("update con autoApprovedByUserId (RRHH) fuerza APROBADO sin importar el status anterior", async () => {
    mockedPrisma.__tx.timeEntry.update.mockResolvedValue({ id: "entry-1", hourConcept: baseConcept });

    await timeEntriesRepository.update("entry-1", { employeeId: "employee-1", hourConceptId: "concept-normal", date }, { hours: 6 } as never, "user-rrhh");

    const call = mockedPrisma.__tx.timeEntry.update.mock.calls[0]![0] as { data: Record<string, unknown> };
    expect(call.data).toMatchObject({ status: "APROBADO", approvedByUserId: "user-rrhh", rejectedAt: null });
    expect(call.data.approvedAt).toBeInstanceOf(Date);
  });

  it("corregir las horas a mano (cualquier rol) fija source ADMIN: la fila pasa a ser horas reconocidas por una persona (EMPLOYEE_DAY_OFF.md §7.1)", async () => {
    mockedPrisma.__tx.timeEntry.update.mockResolvedValue({ id: "entry-1", hourConcept: baseConcept });

    await timeEntriesRepository.update("entry-1", { employeeId: "employee-1", hourConceptId: "concept-normal", date }, { hours: 8 } as never);

    const call = mockedPrisma.__tx.timeEntry.update.mock.calls[0]![0] as { data: Record<string, unknown> };
    expect(call.data).toMatchObject({ hours: 8, source: "ADMIN" });
    // El vínculo con la evidencia (jornada/tramo) no se toca.
    expect(call.data).not.toHaveProperty("workShiftId");
    expect(call.data).not.toHaveProperty("timeSegmentId");
  });

  // MANUAL_BREAKDOWN_PRECEDENCE.md (punto de corte): cargar o corregir Horas
  // base fija el total hasta ese momento y registra qué jornadas contempla.
  it("create registra la corrección con su punto de corte: valor cargado y jornadas del día (también la abierta)", async () => {
    mockedPrisma.__tx.timeEntry.create.mockResolvedValue({ id: "entry-1", totalMinutes: 480, hourConcept: baseConcept });
    mockedPrisma.__tx.workShift.findMany.mockResolvedValueOnce([{ id: "shift-closed" }, { id: "shift-open" }]);

    await timeEntriesRepository.create(input, "user-nivel3");

    const call = mockedPrisma.__tx.timeEntry.create.mock.calls[0]![0] as { data: Record<string, unknown> };
    expect(call.data.accumulationTrackedAt).toBeInstanceOf(Date);
    expect(mockedPrisma.__tx.manualHoursCorrection.upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { timeEntryId: "entry-1" },
      create: expect.objectContaining({ timeEntryId: "entry-1", baselineMinutes: 480 }),
    }));
    expect(mockedPrisma.__tx.manualHoursCorrectionShift.createMany).toHaveBeenCalledWith({
      data: [{ correctionId: expect.any(String), workShiftId: "shift-closed" }, { correctionId: expect.any(String), workShiftId: "shift-open" }],
      skipDuplicates: true,
    });
    expect(mockedPrisma.__tx.manualHoursCorrectionShift.deleteMany).not.toHaveBeenCalled();
  });

  it("corregir las horas registra una corrección sucesiva: nuevo valor y cobertura acumulada (no se borra la anterior)", async () => {
    mockedPrisma.__tx.timeEntry.update.mockResolvedValue({ id: "entry-1", totalMinutes: 540, hourConcept: baseConcept });
    mockedPrisma.__tx.workShift.findMany.mockResolvedValueOnce([{ id: "shift-later" }]);

    await timeEntriesRepository.update("entry-1", { employeeId: "employee-1", hourConceptId: "concept-normal", date }, { hours: 9 } as never);

    const call = mockedPrisma.__tx.timeEntry.update.mock.calls[0]![0] as { data: Record<string, unknown> };
    expect(call.data.accumulationTrackedAt).toBeInstanceOf(Date);
    expect(mockedPrisma.__tx.manualHoursCorrection.upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { timeEntryId: "entry-1" },
      update: expect.objectContaining({ baselineMinutes: 540 }),
    }));
    expect(mockedPrisma.__tx.manualHoursCorrectionShift.deleteMany).not.toHaveBeenCalled();
  });

  it("mover la fila a otra fecha reinicia su cobertura (las jornadas de la fecha vieja no cuentan para la nueva)", async () => {
    mockedPrisma.__tx.timeEntry.update.mockResolvedValue({ id: "entry-1", totalMinutes: 480, hourConcept: baseConcept });

    await timeEntriesRepository.update("entry-1", { employeeId: "employee-1", hourConceptId: "concept-normal", date }, { date: new Date("2026-08-11T00:00:00Z") } as never);

    expect(mockedPrisma.__tx.manualHoursCorrectionShift.deleteMany).toHaveBeenCalledWith({ where: { correctionId: expect.any(String) } });
  });

  it("editar sólo la observación no registra corrección ni toca el seguimiento", async () => {
    mockedPrisma.__tx.timeEntry.update.mockResolvedValue({ id: "entry-1", totalMinutes: 480, hourConcept: baseConcept });

    await timeEntriesRepository.update("entry-1", { employeeId: "employee-1", hourConceptId: "concept-normal", date }, { observation: "nota" } as never);

    const call = mockedPrisma.__tx.timeEntry.update.mock.calls[0]![0] as { data: Record<string, unknown> };
    expect(call.data).not.toHaveProperty("accumulationTrackedAt");
    expect(mockedPrisma.__tx.manualHoursCorrection.upsert).not.toHaveBeenCalled();
  });

  // Revisión Codex, hallazgo 2: sólo una corrección de Horas base reconoce
  // jornadas (y exime del franco a las que contempla). Cargar o corregir un
  // concepto adicional no registra corrección ni cobertura.
  it("hallazgo 2 — create de un concepto adicional no registra corrección ni jornadas contempladas", async () => {
    mockedPrisma.__tx.timeEntry.create.mockResolvedValue({ id: "entry-1", totalMinutes: 120, hourConcept: { id: "concept-extra", systemRole: null } });
    mockedPrisma.__tx.workShift.findMany.mockResolvedValue([{ id: "shift-franco" }]);

    await timeEntriesRepository.create({ ...(input as object), hourConceptId: "concept-extra", hours: 2 } as never, "user-nivel3");

    expect(mockedPrisma.__tx.manualHoursCorrection.upsert).not.toHaveBeenCalled();
    expect(mockedPrisma.__tx.manualHoursCorrectionShift.createMany).not.toHaveBeenCalled();
  });

  it("hallazgo 2 — corregir las horas de un concepto adicional no registra corrección y borra la que hubiera quedado de Horas base", async () => {
    mockedPrisma.__tx.timeEntry.update.mockResolvedValue({ id: "entry-1", totalMinutes: 180, hourConcept: { id: "concept-extra", systemRole: null } });

    await timeEntriesRepository.update("entry-1", { employeeId: "employee-1", hourConceptId: "concept-normal", date }, { hourConceptId: "concept-extra", hours: 3 } as never);

    expect(mockedPrisma.__tx.manualHoursCorrection.upsert).not.toHaveBeenCalled();
    expect(mockedPrisma.__tx.manualHoursCorrectionShift.createMany).not.toHaveBeenCalled();
    expect(mockedPrisma.__tx.manualHoursCorrection.deleteMany).toHaveBeenCalledWith({ where: { timeEntryId: "entry-1" } });
  });

  // Asistencia → «Cargar horas» (FALTA_SALIDA): si la grilla quedó vieja y se
  // intenta un ALTA sobre el día que ya tiene la fila automática de 0 h del
  // vencimiento, el chequeo serializado dentro de la transacción lo rechaza:
  // nunca quedan dos filas ni se suman horas a la de la jornada.
  it("create sobre un día con la fila automática de 0 h del fichador: TIME_ENTRY_CLOCK_HOURS_EXIST y no crea otra fila", async () => {
    mockedPrisma.__tx.timeEntry.findFirst.mockResolvedValueOnce({ id: "entry-auto", source: "KIOSK" });

    await expect(timeEntriesRepository.create(input, "user-nivel2", "user-nivel2")).rejects.toMatchObject({ statusCode: 409, code: "TIME_ENTRY_CLOCK_HOURS_EXIST" });
    expect(mockedPrisma.__tx.timeEntry.create).not.toHaveBeenCalled();
  });

  it("corrección con minutos exactos (08:17): totalMinutes y actualMinutes = 497, sin redondeo por horas decimales", async () => {
    mockedPrisma.__tx.timeEntry.update.mockResolvedValue({ id: "entry-1", hourConcept: baseConcept });

    await timeEntriesRepository.update("entry-1", { employeeId: "employee-1", hourConceptId: "concept-normal", date }, { hours: 497 / 60, minutes: 497 } as never);

    const call = mockedPrisma.__tx.timeEntry.update.mock.calls[0]![0] as { data: Record<string, unknown> };
    expect(call.data).toMatchObject({ totalMinutes: 497, actualMinutes: 497, source: "ADMIN" });
    // Lock persona+día (además del lock del cierre).
    expect(mockedPrisma.__tx.$executeRaw.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it("alta con minutos exactos: totalMinutes y actualMinutes = minutos pedidos", async () => {
    mockedPrisma.__tx.timeEntry.create.mockResolvedValue({ id: "entry-1", hourConcept: baseConcept });

    await timeEntriesRepository.create({ employeeId: "employee-1", hourConceptId: "concept-normal", date, hours: 497 / 60, minutes: 497 } as never, "user-rrhh", "user-rrhh");

    const call = mockedPrisma.__tx.timeEntry.create.mock.calls[0]![0] as { data: Record<string, unknown> };
    expect(call.data).toMatchObject({ totalMinutes: 497, actualMinutes: 497 });
  });

  it("editar sólo la observación no cambia el canal de las horas", async () => {
    mockedPrisma.__tx.timeEntry.update.mockResolvedValue({ id: "entry-1", hourConcept: baseConcept });

    await timeEntriesRepository.update("entry-1", { employeeId: "employee-1", hourConceptId: "concept-normal", date }, { observation: "nota" } as never);

    const call = mockedPrisma.__tx.timeEntry.update.mock.calls[0]![0] as { data: Record<string, unknown> };
    expect(call.data).not.toHaveProperty("source");
  });

  it("create/update piden el registro completo (empleado + concepto) para que el frontend pueda actualizar la celda sin otro request (Etapa 6L.4)", async () => {
    mockedPrisma.__tx.timeEntry.create.mockResolvedValue({ id: "entry-1", hourConcept: baseConcept });
    mockedPrisma.__tx.timeEntry.update.mockResolvedValue({ id: "entry-1", hourConcept: baseConcept });

    await timeEntriesRepository.create(input, "user-rrhh", "user-rrhh");
    await timeEntriesRepository.update("entry-1", { employeeId: "employee-1", hourConceptId: "concept-normal", date }, { hours: 6 } as never, "user-rrhh");

    const expectedInclude = { include: { employee: { select: expect.objectContaining({ legajo: true }) }, hourConcept: true } };
    expect(mockedPrisma.__tx.timeEntry.create.mock.calls[0]![0]).toMatchObject(expectedInclude);
    expect(mockedPrisma.__tx.timeEntry.update.mock.calls[0]![0]).toMatchObject(expectedInclude);
  });
});

describe("carga manual aplica Horas Especiales (Etapa 11A)", () => {
  // Bug reportado: una Hora Especial (feriado/domingo x2) configurada no
  // tenía ningún efecto si la hora se cargaba a mano en vez de por fichador
  // — create()/update() nunca consultaban DoubleHourRule. Estos tests
  // verifican que ahora sí lo hacen, reutilizando el mismo motor puro
  // (matchingDoubleHourRules/resolveWinningRules) que ya usa el fichador —
  // sin crear TimeSegment ni SpecialHourRuleApplication (una carga manual no
  // tiene jornada real que partir en tramos, ver comentario de
  // resolveDoubleHourMultiplierForManualEntry).
  const holiday = new Date("2026-08-27T00:00:00.000Z"); // feriado (día 27 del reporte)
  const sunday = new Date("2026-08-16T00:00:00.000Z"); // domingo (weekday 0)
  const monday = new Date("2026-08-17T00:00:00.000Z"); // lunes, sin regla

  function manualRule(overrides: Partial<{ id: string; recurrenceType: string; fromDate: Date; toDate: Date | null; weekdays: number[]; multiplier: number; priority: number; dates: Array<{ date: Date; isActive: boolean }>; companyId: string | null; sectorId: string | null; costCenterId: string | null; positionId: string | null; sector: { isLegacy: boolean } | null }>) {
    const recurrenceType = overrides.recurrenceType ?? "FECHA";
    const fromDate = overrides.fromDate ?? holiday;
    return {
      id: "rule-manual-1",
      recurrenceType,
      fromDate,
      toDate: null,
      weekdays: [0],
      multiplier: 2,
      priority: 0,
      companyId: null,
      sectorId: null,
      costCenterId: null,
      positionId: null,
      // Como el include real del motor: la relación viene con su clasificación.
      sector: null,
      dates: recurrenceType === "FECHA" ? [{ date: fromDate, isActive: true }] : [],
      ...overrides,
    };
  }

  it("create — sin ninguna regla activa: appliedMultiplier queda en 1, hours/totalMinutes nunca se inflan", async () => {
    mockedPrisma.doubleHourRule.findMany.mockResolvedValue([]);
    mockedPrisma.__tx.timeEntry.create.mockResolvedValue({ id: "entry-1", hourConcept: baseConcept });

    await timeEntriesRepository.create({ employeeId: "employee-1", hourConceptId: "concept-normal", date: monday, hours: 8 } as never, "user-1");

    const call = mockedPrisma.__tx.timeEntry.create.mock.calls[0]![0] as { data: Record<string, unknown> };
    expect(call.data).toMatchObject({ appliedMultiplier: 1, hours: 8, totalMinutes: 480 });
  });

  it("create — regla FECHA activa que matchea el día 27 (feriado x2): appliedMultiplier=2, horas reales siguen en 8", async () => {
    mockedPrisma.doubleHourRule.findMany.mockResolvedValue([manualRule({ id: "rule-feriado", recurrenceType: "FECHA", fromDate: holiday, multiplier: 2 })]);
    mockedPrisma.__tx.timeEntry.create.mockResolvedValue({ id: "entry-1", hourConcept: baseConcept });

    await timeEntriesRepository.create({ employeeId: "employee-1", hourConceptId: "concept-normal", date: holiday, hours: 8 } as never, "user-1");

    const call = mockedPrisma.__tx.timeEntry.create.mock.calls[0]![0] as { data: Record<string, unknown> };
    expect(call.data).toMatchObject({ appliedMultiplier: 2, hours: 8, totalMinutes: 480 });
  });

  it("create — regla SEMANAL domingo activa: appliedMultiplier=2 para una carga manual un domingo", async () => {
    mockedPrisma.doubleHourRule.findMany.mockResolvedValue([manualRule({ id: "rule-domingo", recurrenceType: "SEMANAL", fromDate: new Date("2026-01-01T00:00:00.000Z"), weekdays: [0], multiplier: 2 })]);
    mockedPrisma.__tx.timeEntry.create.mockResolvedValue({ id: "entry-1", hourConcept: baseConcept });

    await timeEntriesRepository.create({ employeeId: "employee-1", hourConceptId: "concept-normal", date: sunday, hours: 8 } as never, "user-1");

    const call = mockedPrisma.__tx.timeEntry.create.mock.calls[0]![0] as { data: Record<string, unknown> };
    expect(call.data).toMatchObject({ appliedMultiplier: 2 });
  });

  it("create — misma fecha de feriado pero regla con fecha inactiva: no aplica, appliedMultiplier=1", async () => {
    mockedPrisma.doubleHourRule.findMany.mockResolvedValue([manualRule({ id: "rule-feriado-inactivo", recurrenceType: "FECHA", fromDate: holiday, dates: [{ date: holiday, isActive: false }], multiplier: 2 })]);
    mockedPrisma.__tx.timeEntry.create.mockResolvedValue({ id: "entry-1", hourConcept: baseConcept });

    await timeEntriesRepository.create({ employeeId: "employee-1", hourConceptId: "concept-normal", date: holiday, hours: 8 } as never, "user-1");

    const call = mockedPrisma.__tx.timeEntry.create.mock.calls[0]![0] as { data: Record<string, unknown> };
    expect(call.data).toMatchObject({ appliedMultiplier: 1 });
  });

  it("create — dos reglas que matchean, gana la de mayor multiplicador (misma política que el fichador)", async () => {
    mockedPrisma.doubleHourRule.findMany.mockResolvedValue([
      manualRule({ id: "rule-feriado-x2", recurrenceType: "FECHA", fromDate: holiday, multiplier: 2 }),
      manualRule({ id: "rule-feriado-x3", recurrenceType: "FECHA", fromDate: holiday, multiplier: 3 }),
    ]);
    mockedPrisma.__tx.timeEntry.create.mockResolvedValue({ id: "entry-1", hourConcept: baseConcept });

    await timeEntriesRepository.create({ employeeId: "employee-1", hourConceptId: "concept-normal", date: holiday, hours: 8 } as never, "user-1");

    const call = mockedPrisma.__tx.timeEntry.create.mock.calls[0]![0] as { data: Record<string, unknown> };
    expect(call.data).toMatchObject({ appliedMultiplier: 3 });
  });

  it("create — evalúa el alcance de la regla con la historia del legajo en esa fecha, igual que el fichador (D-5)", async () => {
    mockedPrisma.employee.findUnique.mockResolvedValue({ sectorId: "panol", costCenterId: null, positionId: null, companies: [{ companyId: "odwyer" }] });
    mockedPrisma.doubleHourRule.findMany.mockResolvedValue([
      manualRule({ id: "feriado-odwyer-panol", companyId: "odwyer", sectorId: "panol", sector: { isLegacy: true }, multiplier: 2 }),
      manualRule({ id: "feriado-tropa", companyId: "tropa", multiplier: 3 }),
    ]);
    mockedPrisma.__tx.timeEntry.create.mockResolvedValue({ id: "entry-1", hourConcept: baseConcept });

    await timeEntriesRepository.create({ employeeId: "employee-1", hourConceptId: "concept-normal", date: holiday, hours: 8 } as never, "user-1");

    const call = mockedPrisma.__tx.timeEntry.create.mock.calls[0]![0] as { data: Record<string, unknown> };
    expect(call.data).toMatchObject({ appliedMultiplier: 2 });
    // El SQL sólo filtra vigencia y lista de legajos; nunca por los valores vigentes.
    expect(JSON.stringify(mockedPrisma.doubleHourRule.findMany.mock.calls[0]![0])).not.toContain("odwyer");
  });

  it("create — si la base ya excluyó la regla por scope (mock simula 'sin coincidencias'), appliedMultiplier queda en 1", async () => {
    mockedPrisma.employee.findUnique.mockResolvedValue({ sectorId: "panol", costCenterId: null, positionId: null, companies: [] });
    mockedPrisma.doubleHourRule.findMany.mockResolvedValue([]); // "Feriado Tropa" no matchea a un empleado de Pañol
    mockedPrisma.__tx.timeEntry.create.mockResolvedValue({ id: "entry-1", hourConcept: baseConcept });

    await timeEntriesRepository.create({ employeeId: "employee-1", hourConceptId: "concept-normal", date: holiday, hours: 8 } as never, "user-1");

    const call = mockedPrisma.__tx.timeEntry.create.mock.calls[0]![0] as { data: Record<string, unknown> };
    expect(call.data).toMatchObject({ appliedMultiplier: 1 });
  });

  it("create — no crea TimeSegment ni SpecialHourRuleApplication (no hay jornada real que partir en tramos)", async () => {
    mockedPrisma.doubleHourRule.findMany.mockResolvedValue([manualRule({ id: "rule-feriado", recurrenceType: "FECHA", fromDate: holiday, multiplier: 2 })]);
    mockedPrisma.__tx.timeEntry.create.mockResolvedValue({ id: "entry-1", hourConcept: baseConcept });

    await timeEntriesRepository.create({ employeeId: "employee-1", hourConceptId: "concept-normal", date: holiday, hours: 8 } as never, "user-1");

    expect(mockedPrisma.__tx.timeSegment.create).not.toHaveBeenCalled();
    expect(mockedPrisma.__tx.specialHourRuleApplication.create).not.toHaveBeenCalled();
  });

  it("update — re-resuelve el multiplicador contra la fecha nueva al editar una carga existente", async () => {
    mockedPrisma.doubleHourRule.findMany.mockResolvedValue([manualRule({ id: "rule-feriado", recurrenceType: "FECHA", fromDate: holiday, multiplier: 2 })]);
    mockedPrisma.__tx.timeEntry.update.mockResolvedValue({ id: "entry-1", hourConcept: baseConcept });

    await timeEntriesRepository.update("entry-1", { employeeId: "employee-1", hourConceptId: "concept-normal", date: monday }, { date: holiday, hours: 8 } as never);

    const call = mockedPrisma.__tx.timeEntry.update.mock.calls[0]![0] as { data: Record<string, unknown> };
    expect(call.data).toMatchObject({ appliedMultiplier: 2 });
  });
});

describe("expireOpenWorkShifts — regresión de atribución de día/período (Etapa 2)", () => {
  it("un turno abierto que arrancó a las 23:15 hora Argentina se atribuye a agosto/día 14, no a septiembre/día 1 en UTC", async () => {
    // 2026-08-14 23:15 ART = 2026-08-15 02:15 UTC.
    const startAt = new Date("2026-08-15T02:15:00.000Z");
    const now = new Date("2026-08-15T04:00:00.000Z"); // ~1h45 después: supera maxAllowedMinutes de 60.

    mockedPrisma.workShift.findMany.mockResolvedValue([
      {
        id: "shift-1",
        employeeId: "employee-1",
        startAt,
        maxAllowedMinutes: 60,
        source: "PORTAL_DNI",
        hourConcept: { id: "concept-1", name: "Normal" },
      },
    ]);
    mockedPrisma.__tx.workShift.updateMany.mockResolvedValue({ count: 1 });
    mockedPrisma.__tx.timeEntry.create.mockResolvedValue({});

    const result = await timeEntriesRepository.expireOpenWorkShifts(now);

    expect(result.count).toBe(1);
    expect(mockedPrisma.__tx.timeEntry.create).toHaveBeenCalledWith(
      expect.objectContaining({
        // I1: `date` es la fecha calendario del día de inicio, no el instante
        // (Prisma guardaría el día UTC: 15/08 con period/day del 14).
        data: expect.objectContaining({ date: new Date("2026-08-14T00:00:00.000Z"), period: "2026-08", day: 14 }),
      }),
    );
  });

  it("I1 cambio de mes: 31/08 23:15 ART queda el 31/08 en agosto (no el 01/09 en septiembre) y el período protegido se busca en agosto", async () => {
    const startAt = new Date("2026-09-01T02:15:00.000Z");
    mockedPrisma.workShift.findMany.mockResolvedValue([
      { id: "shift-edge", employeeId: "employee-1", startAt, maxAllowedMinutes: 60, source: "KIOSK", hourConcept: { id: "concept-1", name: "Normal" } },
    ]);
    mockedPrisma.__tx.workShift.updateMany.mockResolvedValue({ count: 1 });
    mockedPrisma.__tx.timeEntry.create.mockResolvedValue({});

    await timeEntriesRepository.expireOpenWorkShifts(new Date("2026-09-01T05:00:00.000Z"));

    const data = (mockedPrisma.__tx.timeEntry.create.mock.calls[0]![0] as { data: Record<string, unknown> }).data;
    expect(data).toMatchObject({ date: new Date("2026-08-31T00:00:00.000Z"), period: "2026-08", day: 31, hours: 0, totalMinutes: 0, workShiftId: "shift-edge", source: "KIOSK" });
    // El instante real del ingreso sigue intacto donde corresponde.
    expect(data.segmentStartAt).toEqual(startAt);
  });
});

describe("expireOpenWorkShifts — política de rollover por régimen (Etapa 5)", () => {
  const startAt = new Date("2026-08-14T04:00:00.000Z");
  const now = new Date("2026-08-15T05:00:00.000Z"); // 25h después: supera maxAllowedMinutes de 20h.

  function overLimitShift() {
    return {
      id: "shift-overflow",
      employeeId: "employee-1",
      startAt,
      maxAllowedMinutes: 20 * 60,
      source: "PORTAL_DNI",
      hourConcept: { id: "concept-1", name: "Normal" },
    };
  }

  it("Caso A — sin régimen vigente: conserva el cierre automático como FALTA_SALIDA (comportamiento actual)", async () => {
    mockedPrisma.workShift.findMany.mockResolvedValue([overLimitShift()]);
    mockedPrisma.employeeWorkRegime.findFirst.mockResolvedValue(null);
    mockedPrisma.__tx.workShift.updateMany.mockResolvedValue({ count: 1 });
    mockedPrisma.__tx.timeEntry.create.mockResolvedValue({});

    const result = await timeEntriesRepository.expireOpenWorkShifts(now);

    expect(result.count).toBe(1);
    expect(mockedPrisma.__tx.workShift.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "FALTA_SALIDA" }) }));
    expect(mockedFlagOpenShiftOverflowForReview).not.toHaveBeenCalled();
  });

  it("Caso B — régimen ROLLOVER: conserva el cierre automático como FALTA_SALIDA (comportamiento actual)", async () => {
    mockedPrisma.workShift.findMany.mockResolvedValue([overLimitShift()]);
    mockedPrisma.employeeWorkRegime.findFirst.mockResolvedValue({
      workRegime: { kind: "TURNO_OBLIGATORIO", alertOnOutOfShift: true, openShiftOverflowAction: "ROLLOVER" },
    });
    mockedPrisma.__tx.workShift.updateMany.mockResolvedValue({ count: 1 });
    mockedPrisma.__tx.timeEntry.create.mockResolvedValue({});

    const result = await timeEntriesRepository.expireOpenWorkShifts(now);

    expect(result.count).toBe(1);
    expect(mockedPrisma.__tx.workShift.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "FALTA_SALIDA" }) }));
    expect(mockedFlagOpenShiftOverflowForReview).not.toHaveBeenCalled();
  });

  it.each(["SIN_TURNO", "TURNO_FLEXIBLE"] as const)("régimen %s con política ROLLOVER conserva FALTA_SALIDA", async (kind) => {
    mockedPrisma.workShift.findMany.mockResolvedValue([overLimitShift()]);
    mockedPrisma.employeeWorkRegime.findFirst.mockResolvedValue({
      workRegime: { kind, alertOnOutOfShift: false, openShiftOverflowAction: "ROLLOVER" },
    });
    mockedPrisma.__tx.workShift.updateMany.mockResolvedValue({ count: 1 });
    mockedPrisma.__tx.timeEntry.create.mockResolvedValue({});

    const result = await timeEntriesRepository.expireOpenWorkShifts(now);

    expect(result.count).toBe(1);
    expect(mockedPrisma.__tx.workShift.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "FALTA_SALIDA" }) }));
  });

  it("Caso C — régimen ALERT_ONLY: NO cierra automáticamente, NO crea TimeEntry, marca para revisión con alerta crítica", async () => {
    mockedPrisma.workShift.findMany.mockResolvedValue([overLimitShift()]);
    mockedPrisma.employeeWorkRegime.findFirst.mockResolvedValue({
      workRegime: { kind: "TURNO_FLEXIBLE", alertOnOutOfShift: false, openShiftOverflowAction: "ALERT_ONLY" },
    });

    const result = await timeEntriesRepository.expireOpenWorkShifts(now);

    expect(result.count).toBe(0);
    expect(mockedPrisma.__tx.workShift.updateMany).not.toHaveBeenCalled();
    expect(mockedPrisma.__tx.timeEntry.create).not.toHaveBeenCalled();
    expect(mockedFlagOpenShiftOverflowForReview).toHaveBeenCalledTimes(1);
    expect(mockedFlagOpenShiftOverflowForReview).toHaveBeenCalledWith("employee-1", "shift-overflow", 25 * 60, now);
  });

  it("Caso G — idempotencia: evaluar la misma jornada ALERT_ONLY dos veces no la cierra ni cambia de comportamiento la segunda vez", async () => {
    mockedPrisma.workShift.findMany.mockResolvedValue([overLimitShift()]);
    mockedPrisma.employeeWorkRegime.findFirst.mockResolvedValue({
      workRegime: { kind: "TURNO_FLEXIBLE", alertOnOutOfShift: false, openShiftOverflowAction: "ALERT_ONLY" },
    });

    await timeEntriesRepository.expireOpenWorkShifts(now);
    await timeEntriesRepository.expireOpenWorkShifts(now);

    expect(mockedPrisma.__tx.workShift.updateMany).not.toHaveBeenCalled();
    expect(mockedFlagOpenShiftOverflowForReview).toHaveBeenCalledTimes(2);
    // Mismo workShiftId en ambas — createShiftAlert (mockeado acá) es quien
    // deduplica por [workShiftId, type] vía upsert; ver
    // workShiftEvaluationRunner.test.ts para esa garantía de fondo.
    expect(mockedFlagOpenShiftOverflowForReview.mock.calls[0]![1]).toBe("shift-overflow");
    expect(mockedFlagOpenShiftOverflowForReview.mock.calls[1]![1]).toBe("shift-overflow");
  });
});

describe("expireOpenWorkShifts — resolución de alertas huérfanas (Etapa 10B, hallazgo 10A §11.2)", () => {
  const startAt = new Date("2026-08-14T04:00:00.000Z");
  const now = new Date("2026-08-15T05:00:00.000Z");

  function overLimitShift() {
    return {
      id: "shift-overflow",
      employeeId: "employee-1",
      startAt,
      maxAllowedMinutes: 20 * 60,
      source: "PORTAL_DNI",
      hourConcept: { id: "concept-1", name: "Normal" },
    };
  }

  it("al cerrar automáticamente la jornada (ROLLOVER/sin régimen), resuelve la alerta POSIBLE_OLVIDO_SALIDA de esa misma jornada", async () => {
    mockedPrisma.workShift.findMany.mockResolvedValue([overLimitShift()]);
    mockedPrisma.employeeWorkRegime.findFirst.mockResolvedValue(null);
    mockedPrisma.__tx.workShift.updateMany.mockResolvedValue({ count: 1 });
    mockedPrisma.__tx.timeEntry.create.mockResolvedValue({});

    await timeEntriesRepository.expireOpenWorkShifts(now);

    expect(mockedResolveOpenShiftOverflowAlert).toHaveBeenCalledTimes(1);
    expect(mockedResolveOpenShiftOverflowAlert).toHaveBeenCalledWith("shift-overflow", expect.any(String));
  });

  it("bajo régimen ALERT_ONLY (la jornada NO se cierra), no intenta resolver ninguna alerta — sigue pendiente a propósito", async () => {
    mockedPrisma.workShift.findMany.mockResolvedValue([overLimitShift()]);
    mockedPrisma.employeeWorkRegime.findFirst.mockResolvedValue({
      workRegime: { kind: "TURNO_FLEXIBLE", alertOnOutOfShift: false, openShiftOverflowAction: "ALERT_ONLY" },
    });

    await timeEntriesRepository.expireOpenWorkShifts(now);

    expect(mockedResolveOpenShiftOverflowAlert).not.toHaveBeenCalled();
  });

  it("no rompe el batch de cierre automático si la resolución de una alerta falla puntualmente", async () => {
    mockedPrisma.workShift.findMany.mockResolvedValue([overLimitShift()]);
    mockedPrisma.employeeWorkRegime.findFirst.mockResolvedValue(null);
    mockedPrisma.__tx.workShift.updateMany.mockResolvedValue({ count: 1 });
    mockedPrisma.__tx.timeEntry.create.mockResolvedValue({});
    mockedResolveOpenShiftOverflowAlert.mockRejectedValueOnce(new Error("db hiccup"));

    const result = await timeEntriesRepository.expireOpenWorkShifts(now);

    expect(result.count).toBe(1); // el cierre automático ya había sido reportado como exitoso
  });
});

describe("attendanceSummary / attendanceObservations — select unificado de TimeSegment/TimeEntry (Etapa 8F)", () => {
  const baseInput = { startAt: new Date("2026-08-18T00:00:00.000Z"), endAt: new Date("2026-08-19T00:00:00.000Z"), employeeAccessWhere: {} };

  it("attendanceSummary pide hourConceptId, hourConceptRuleId y conceptStatus en el select de timeSegments", async () => {
    mockedPrisma.workShift.findMany.mockResolvedValue([]);
    mockedPrisma.attendancePunch.findMany.mockResolvedValue([]);

    await timeEntriesRepository.attendanceSummary(baseInput);

    const call = mockedPrisma.workShift.findMany.mock.calls[0]![0] as { select: { timeSegments: { select: Record<string, unknown> } } };
    expect(call.select.timeSegments.select).toMatchObject({ hourConceptId: true, hourConceptRuleId: true, conceptStatus: true });
  });

  it("attendanceSummary pide appliedMultiplier y actualMinutes en el select de timeEntries", async () => {
    mockedPrisma.workShift.findMany.mockResolvedValue([]);
    mockedPrisma.attendancePunch.findMany.mockResolvedValue([]);

    await timeEntriesRepository.attendanceSummary(baseInput);

    const call = mockedPrisma.workShift.findMany.mock.calls[0]![0] as { select: { timeEntries: { select: Record<string, unknown> } } };
    expect(call.select.timeEntries.select).toMatchObject({ appliedMultiplier: true, actualMinutes: true });
  });

  it("attendanceSummary pide specialHourRuleApplications con doubleHourRule.name", async () => {
    mockedPrisma.workShift.findMany.mockResolvedValue([]);
    mockedPrisma.attendancePunch.findMany.mockResolvedValue([]);

    await timeEntriesRepository.attendanceSummary(baseInput);

    const call = mockedPrisma.workShift.findMany.mock.calls[0]![0] as {
      select: { timeSegments: { select: { specialHourRuleApplications: { select: { doubleHourRule: { select: Record<string, unknown> } } } } } };
    };
    expect(call.select.timeSegments.select.specialHourRuleApplications.select.doubleHourRule.select).toMatchObject({ name: true });
  });

  it("attendanceSummary devuelve conceptStatus/hourConceptRuleId/appliedMultiplier/actualMinutes tal como los trae la base, sin recortarlos en código", async () => {
    mockedPrisma.workShift.findMany.mockResolvedValue([
      {
        id: "shift-1",
        employeeId: "employee-1",
        timeSegments: [
          { id: "segment-1", conceptStatus: "SIN_CONCEPTO_COMPATIBLE", hourConceptId: "concept-1", hourConceptRuleId: null, specialHourRuleApplications: [] },
        ],
        timeEntries: [{ id: "entry-1", appliedMultiplier: 2, actualMinutes: 180, totalMinutes: 360 }],
      },
    ]);
    mockedPrisma.attendancePunch.findMany.mockResolvedValue([]);

    const result = await timeEntriesRepository.attendanceSummary(baseInput);

    expect(result.workShifts[0]!.timeSegments[0]).toMatchObject({ conceptStatus: "SIN_CONCEPTO_COMPATIBLE", hourConceptId: "concept-1" });
    expect(result.workShifts[0]!.timeEntries[0]).toMatchObject({ appliedMultiplier: 2, actualMinutes: 180 });
  });

  it("attendanceSummary no envuelve las 2 queries en $transaction — corren sobre el cliente prisma global (Promise.all real, Etapa 14I.4)", async () => {
    mockedPrisma.workShift.findMany.mockResolvedValue([]);
    mockedPrisma.attendancePunch.findMany.mockResolvedValue([]);

    await timeEntriesRepository.attendanceSummary(baseInput);

    expect(mockedPrisma.$transaction).not.toHaveBeenCalled();
    expect(mockedPrisma.workShift.findMany).toHaveBeenCalledTimes(1);
    expect(mockedPrisma.attendancePunch.findMany).toHaveBeenCalledTimes(1);
  });

  it("attendanceSummary preserva employeeAccessWhere en ambas queries", async () => {
    mockedPrisma.workShift.findMany.mockResolvedValue([]);
    mockedPrisma.attendancePunch.findMany.mockResolvedValue([]);
    const employeeAccessWhere = { costCenterId: { in: ["sector-1"] } };

    await timeEntriesRepository.attendanceSummary({ ...baseInput, employeeAccessWhere });

    const shiftCall = mockedPrisma.workShift.findMany.mock.calls[0]![0] as { where: { employee: unknown } };
    const punchCall = mockedPrisma.attendancePunch.findMany.mock.calls[0]![0] as { where: { employee: unknown } };
    expect(shiftCall.where.employee).toEqual(employeeAccessWhere);
    expect(punchCall.where.employee).toEqual(employeeAccessWhere);
  });

  it("attendanceSummary preserva el rango de fechas: workShift por startAt/endAt abiertos, attendancePunch por timestamp acotado", async () => {
    mockedPrisma.workShift.findMany.mockResolvedValue([]);
    mockedPrisma.attendancePunch.findMany.mockResolvedValue([]);

    await timeEntriesRepository.attendanceSummary(baseInput);

    const shiftCall = mockedPrisma.workShift.findMany.mock.calls[0]![0] as {
      where: { startAt: { lt: Date }; OR: Array<{ endAt: null | { gte: Date } }> };
    };
    expect(shiftCall.where.startAt).toEqual({ lt: baseInput.endAt });
    expect(shiftCall.where.OR).toEqual([{ endAt: null }, { endAt: { gte: baseInput.startAt } }]);

    const punchCall = mockedPrisma.attendancePunch.findMany.mock.calls[0]![0] as {
      where: { timestamp: { gte: Date; lt: Date }; status: string; reviewStatus: string };
    };
    expect(punchCall.where.timestamp).toEqual({ gte: baseInput.startAt, lt: baseInput.endAt });
    expect(punchCall.where.status).toBe("OBSERVADA");
    expect(punchCall.where.reviewStatus).toBe("PENDIENTE");
  });

  it("attendanceSummary preserva el select de employee/position en ambas queries (M2: sin sector del legajo)", async () => {
    mockedPrisma.workShift.findMany.mockResolvedValue([]);
    mockedPrisma.attendancePunch.findMany.mockResolvedValue([]);

    await timeEntriesRepository.attendanceSummary(baseInput);

    const employeeSelect = {
      id: true,
      legajo: true,
      dni: true,
      firstName: true,
      lastName: true,
      status: true,
      position: { select: { id: true, name: true, code: true } },
    };
    const shiftCall = mockedPrisma.workShift.findMany.mock.calls[0]![0] as { select: { employee: { select: unknown } } };
    const punchCall = mockedPrisma.attendancePunch.findMany.mock.calls[0]![0] as { select: { employee: { select: unknown } } };
    expect(shiftCall.select.employee.select).toEqual(employeeSelect);
    expect(punchCall.select.employee.select).toEqual(employeeSelect);
  });

  it("attendanceSummary sin datos devuelve { workShifts: [], observedPunches: [] }, mismo shape que antes", async () => {
    mockedPrisma.workShift.findMany.mockResolvedValue([]);
    mockedPrisma.attendancePunch.findMany.mockResolvedValue([]);

    const result = await timeEntriesRepository.attendanceSummary(baseInput);

    expect(result).toEqual({ workShifts: [], observedPunches: [] });
  });

  it("attendanceObservations sigue funcionando y ahora pide el mismo select unificado (antes traía todo por default de Prisma)", async () => {
    mockedPrisma.workShift.findMany.mockResolvedValue([]);
    mockedPrisma.attendancePunch.findMany.mockResolvedValue([]);
    mockedPrisma.attendanceInactivityIncident.findMany.mockResolvedValue([]);
    mockedPrisma.workShift.count.mockResolvedValue(0);
    mockedPrisma.attendancePunch.count.mockResolvedValue(0);
    mockedPrisma.attendanceInactivityIncident.count.mockResolvedValue(0);

    const result = await timeEntriesRepository.attendanceObservations({ type: "ALL", reviewStatus: "PENDIENTE", take: 10, employeeAccessWhere: {} });

    expect(result.items).toEqual([]);
    expect(result.total).toBe(0);
    const call = mockedPrisma.workShift.findMany.mock.calls[0]![0] as {
      include: { timeSegments: { select: Record<string, unknown> }; timeEntries: { select: Record<string, unknown> } };
    };
    expect(call.include.timeSegments.select).toMatchObject({ hourConceptId: true, hourConceptRuleId: true, conceptStatus: true });
    expect(call.include.timeEntries.select).toMatchObject({ appliedMultiplier: true, actualMinutes: true });
  });

  it("attendanceObservations devuelve el segmento SHIFT con conceptStatus/appliedMultiplier intactos (misma calidad de datos que attendanceSummary)", async () => {
    mockedPrisma.workShift.findMany.mockResolvedValue([
      {
        id: "shift-2",
        startAt: new Date("2026-08-18T10:00:00.000Z"),
        timeSegments: [{ id: "segment-2", conceptStatus: "CONCEPTO_NO_HABILITADO", hourConceptRuleId: "rule-1", specialHourRuleApplications: [] }],
        timeEntries: [{ id: "entry-2", appliedMultiplier: 1.5, actualMinutes: 60 }],
      },
    ]);
    mockedPrisma.attendancePunch.findMany.mockResolvedValue([]);
    mockedPrisma.attendanceInactivityIncident.findMany.mockResolvedValue([]);
    mockedPrisma.workShift.count.mockResolvedValue(1);
    mockedPrisma.attendancePunch.count.mockResolvedValue(0);
    mockedPrisma.attendanceInactivityIncident.count.mockResolvedValue(0);

    const result = await timeEntriesRepository.attendanceObservations({ type: "SHIFT", reviewStatus: "PENDIENTE", take: 10, employeeAccessWhere: {} });

    expect(result.items).toHaveLength(1);
    const item = result.items[0]! as unknown as { kind: "SHIFT"; shift: { timeSegments: Array<{ conceptStatus: string }>; timeEntries: Array<{ appliedMultiplier: number }> } };
    expect(item.shift.timeSegments[0]!.conceptStatus).toBe("CONCEPTO_NO_HABILITADO");
    expect(item.shift.timeEntries[0]!.appliedMultiplier).toBe(1.5);
  });
});

describe("createFromWorkShift — persistencia de segmentos clasificados (Turnos V1, etapa de clasificación)", () => {
  const employeeId = "employee-1";
  const day = new Date("2026-08-18T00:00:00.000Z");

  it("Etapa 6L — TimeSegment conserva el hourConceptId clasificado (evidencia técnica) pero todo TimeEntry usa la Hora normal canónica, nunca el concepto especial del segmento", async () => {
    mockedPrisma.__tx.attendancePunch.create.mockResolvedValueOnce({ id: "punch-in" }).mockResolvedValueOnce({ id: "punch-out" });
    mockedPrisma.__tx.workShift.create.mockResolvedValue({ id: "shift-1" });

    const startAt = new Date("2026-08-18T20:00:00.000Z"); // 17:00 ART
    const midpoint = new Date("2026-08-19T00:00:00.000Z"); // 21:00 ART
    const endAt = new Date("2026-08-19T07:00:00.000Z"); // 04:00 ART

    const result = await timeEntriesRepository.createFromWorkShift({
      employeeId,
      normalHourConceptId: "concept-normal",
      normalHourConceptName: "Hora normal",
      source: "ADMIN" as never,
      startAt,
      endAt,
      totalMinutes: 660,
      segments: [
        { date: day, startAt, endAt: midpoint, minutes: 240, hours: 4, hourConceptId: "concept-normal", hourConceptName: "Hora normal", conceptStatus: "SUGERIDO", hourConceptRuleId: "rule-normal" },
        { date: day, startAt: midpoint, endAt, minutes: 420, hours: 7, hourConceptId: "concept-guardia", hourConceptName: "Guardia", conceptStatus: "SUGERIDO", hourConceptRuleId: "rule-guardia" },
      ],
    });

    // TimeSegment sigue reflejando el clasificador legacy tal cual (evidencia técnica, sin cambios).
    expect(mockedPrisma.__tx.timeSegment.create).toHaveBeenCalledTimes(2);
    expect(mockedPrisma.__tx.timeSegment.create).toHaveBeenNthCalledWith(1, expect.objectContaining({
      data: expect.objectContaining({ hourConceptId: "concept-normal", hourConceptRuleId: "rule-normal", conceptStatus: "SUGERIDO", minutes: 240 }),
    }));
    expect(mockedPrisma.__tx.timeSegment.create).toHaveBeenNthCalledWith(2, expect.objectContaining({
      data: expect.objectContaining({ hourConceptId: "concept-guardia", hourConceptRuleId: "rule-guardia", conceptStatus: "SUGERIDO", minutes: 420 }),
    }));
    // TimeEntry, en cambio, siempre usa normalHourConceptId — nunca "concept-guardia" del segundo segmento.
    expect(mockedPrisma.__tx.timeEntry.create).toHaveBeenCalledTimes(2);
    expect(mockedPrisma.__tx.timeEntry.create).toHaveBeenNthCalledWith(1, expect.objectContaining({ data: expect.objectContaining({ hourConceptId: "concept-normal", totalMinutes: 240 }) }));
    expect(mockedPrisma.__tx.timeEntry.create).toHaveBeenNthCalledWith(2, expect.objectContaining({ data: expect.objectContaining({ hourConceptId: "concept-normal", totalMinutes: 420 }) }));

    const totalPersistedMinutes = result.entries.reduce((sum, entry) => sum + (entry as { totalMinutes: number }).totalMinutes, 0);
    expect(totalPersistedMinutes).toBe(660); // == minutos reales entre startAt y endAt (17:00 a 04:00), sólo repartidos ahora en filas todas de Normal
  });

  it("Etapa 6L — si dos segmentos clasificados del mismo día ya no compiten por concepto, el segundo se fusiona en el TimeEntry Normal recién creado por el primero (misma fecha + mismo hourConceptId)", async () => {
    mockedPrisma.__tx.attendancePunch.create.mockResolvedValueOnce({ id: "punch-in" }).mockResolvedValueOnce({ id: "punch-out" });
    mockedPrisma.__tx.workShift.create.mockResolvedValue({ id: "shift-1b" });

    const startAt = new Date("2026-08-18T13:00:00.000Z"); // 10:00 ART
    const midpoint = new Date("2026-08-18T18:00:00.000Z"); // 15:00 ART
    const endAt = new Date("2026-08-18T21:00:00.000Z"); // 18:00 ART

    const createdEntryOne = { id: "entry-1", totalMinutes: 300, actualMinutes: 300, status: "BORRADOR", observation: null };
    mockedPrisma.__tx.timeEntry.findFirst
      .mockResolvedValueOnce(null) // primer segmento: todavía no hay TimeEntry ese día para Normal
      .mockResolvedValueOnce(createdEntryOne); // segundo segmento: ya existe el de Normal creado por el primero
    mockedPrisma.__tx.timeEntry.create.mockResolvedValueOnce(createdEntryOne);
    mockedPrisma.__tx.timeEntry.update.mockResolvedValueOnce({ ...createdEntryOne, totalMinutes: 480 });

    await timeEntriesRepository.createFromWorkShift({
      employeeId,
      normalHourConceptId: "concept-normal",
      normalHourConceptName: "Hora normal",
      source: "ADMIN" as never,
      startAt,
      endAt,
      totalMinutes: 480,
      segments: [
        { date: day, startAt, endAt: midpoint, minutes: 300, hours: 5, hourConceptId: "concept-normal", hourConceptName: "Hora normal", conceptStatus: "SUGERIDO", hourConceptRuleId: "rule-normal" },
        { date: day, startAt: midpoint, endAt, minutes: 180, hours: 3, hourConceptId: "concept-guardia", hourConceptName: "Guardia", conceptStatus: "SUGERIDO", hourConceptRuleId: "rule-guardia" },
      ],
    });

    expect(mockedPrisma.__tx.timeEntry.create).toHaveBeenCalledTimes(1);
    expect(mockedPrisma.__tx.timeEntry.update).toHaveBeenCalledTimes(1);
    expect(mockedPrisma.__tx.timeEntry.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "entry-1" },
      data: expect.objectContaining({ totalMinutes: 480 }), // 300 (ya existente) + 180 (segundo segmento), ambos Normal
    }));
  });

  // Etapa audit-human-identity: la observación es texto de negocio; el vínculo
  // con la jornada vive en workShiftId/timeSegmentId, nunca en el texto.
  it("E/F — al sumar una jornada a una carga existente, la observación no incluye workShift.id ni ningún UUID", async () => {
    const workShiftId = "b48a2ab5-9681-4fb5-b1bb-ce9f7e9982a6";
    mockedPrisma.__tx.attendancePunch.create.mockResolvedValueOnce({ id: "punch-in" }).mockResolvedValueOnce({ id: "punch-out" });
    mockedPrisma.__tx.workShift.create.mockResolvedValue({ id: workShiftId });
    const existing = { id: "entry-1", totalMinutes: 300, actualMinutes: 300, status: "BORRADOR", observation: "Generado por marcación de entrada/salida." };
    mockedPrisma.__tx.timeEntry.findFirst.mockResolvedValueOnce(existing);
    mockedPrisma.__tx.timeEntry.update.mockResolvedValueOnce({ ...existing, totalMinutes: 480 });
    const startAt = new Date("2026-08-18T18:00:00.000Z");
    const endAt = new Date("2026-08-18T21:00:00.000Z");

    await timeEntriesRepository.createFromWorkShift({
      employeeId,
      normalHourConceptId: "concept-normal",
      normalHourConceptName: "Hora normal",
      source: "ADMIN" as never,
      startAt,
      endAt,
      totalMinutes: 180,
      segments: [{ date: day, startAt, endAt, minutes: 180, hours: 3, hourConceptId: "concept-normal", hourConceptName: "Hora normal", conceptStatus: "SUGERIDO", hourConceptRuleId: "rule-normal" }],
    });

    const { data } = mockedPrisma.__tx.timeEntry.update.mock.calls[0]![0] as { data: { observation: string; workShiftId: string } };
    expect(data.observation).toBe("Generado por marcación de entrada/salida.\nGenerado automáticamente a partir de la fichada.");
    expect(data.observation).not.toContain(workShiftId);
    expect(data.observation).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
    expect(data.observation).not.toMatch(/Marcación/);
    // El vínculo técnico se conserva donde corresponde.
    expect(data.workShiftId).toBe(workShiftId);
  });

  // MANUAL_BREAKDOWN_PRECEDENCE.md (punto de corte): sólo una fila manual
  // anterior a la regla (sin corrección registrada ni accumulationTrackedAt)
  // no se puede interpretar sola; la jornada queda en revisión como en el
  // fichador (MANUAL_HOURS_VS_CLOCK_PUNCH.md). Las filas nuevas acumulan.
  it("D7 — sobre un día con Horas base manuales anteriores a la regla (source ADMIN, sin punto de corte ni seguimiento): la jornada queda OBSERVADO con alerta, tramos como evidencia y ningún TimeEntry escrito", async () => {
    mockedPrisma.__tx.attendancePunch.create.mockResolvedValueOnce({ id: "punch-in" }).mockResolvedValueOnce({ id: "punch-out" });
    mockedPrisma.__tx.workShift.create.mockResolvedValue({ id: "shift-held", observation: null });
    mockedPrisma.__tx.workShift.update.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({ id: "shift-held", ...data }));
    mockedPrisma.__tx.timeEntry.findMany.mockResolvedValueOnce([{ date: day, source: "ADMIN" }]);
    const startAt = new Date("2026-08-18T12:00:00.000Z");
    const endAt = new Date("2026-08-18T15:00:00.000Z");

    const result = await timeEntriesRepository.createFromWorkShift({
      employeeId,
      normalHourConceptId: "concept-normal",
      normalHourConceptName: "Hora normal",
      source: "ADMIN" as never,
      startAt,
      endAt,
      totalMinutes: 180,
      segments: [{ date: day, startAt, endAt, minutes: 180, hours: 3, hourConceptId: "concept-normal", hourConceptName: "Hora normal", conceptStatus: "SUGERIDO", hourConceptRuleId: "rule-normal" }],
    });

    expect(mockedPrisma.__tx.timeSegment.create).toHaveBeenCalledTimes(1);
    expect(mockedPrisma.__tx.timeEntry.create).not.toHaveBeenCalled();
    expect(mockedPrisma.__tx.timeEntry.update).not.toHaveBeenCalled();
    expect(result.entries).toHaveLength(0);
    expect(mockedPrisma.__tx.workShift.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "shift-held" },
      data: expect.objectContaining({ status: "OBSERVADO" }),
    }));
    expect(createShiftAlert).toHaveBeenCalledWith(expect.objectContaining({ workShiftId: "shift-held", type: "ACTIVIDAD_SOBRE_CARGA_MANUAL", notify: false }));
    // Lock persona+día tomado antes de leer las Horas base.
    expect(mockedPrisma.__tx.$executeRaw).toHaveBeenCalled();
  });

  it("D7 — sobre un día con Horas base automáticas (otra jornada fichada), la jornada se acumula como siempre (sin alerta)", async () => {
    mockedPrisma.__tx.attendancePunch.create.mockResolvedValueOnce({ id: "punch-in" }).mockResolvedValueOnce({ id: "punch-out" });
    mockedPrisma.__tx.workShift.create.mockResolvedValue({ id: "shift-acc", observation: null });
    mockedPrisma.__tx.timeEntry.findMany.mockResolvedValueOnce([{ date: day, source: "KIOSK" }]);
    const existing = { id: "entry-1", totalMinutes: 240, actualMinutes: 240, status: "BORRADOR", observation: null };
    mockedPrisma.__tx.timeEntry.findFirst.mockResolvedValueOnce(existing);
    mockedPrisma.__tx.timeEntry.update.mockResolvedValueOnce({ ...existing, totalMinutes: 540 });
    const startAt = new Date("2026-08-18T18:00:00.000Z");
    const endAt = new Date("2026-08-18T23:00:00.000Z");

    await timeEntriesRepository.createFromWorkShift({
      employeeId,
      normalHourConceptId: "concept-normal",
      normalHourConceptName: "Hora normal",
      source: "ADMIN" as never,
      startAt,
      endAt,
      totalMinutes: 300,
      segments: [{ date: day, startAt, endAt, minutes: 300, hours: 5, hourConceptId: "concept-normal", hourConceptName: "Hora normal", conceptStatus: "SUGERIDO", hourConceptRuleId: "rule-normal" }],
    });

    expect(createShiftAlert).not.toHaveBeenCalled();
    expect(mockedPrisma.__tx.workShift.update).not.toHaveBeenCalled();
    expect(mockedPrisma.__tx.timeEntry.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "entry-1" },
      data: expect.objectContaining({ totalMinutes: 540 }), // 04:00 + 05:00 (caso D)
    }));
  });

  it("dos jornadas ADMIN el mismo día: la segunda acumula sobre la primera sin retención (04:00 + 05:00 = 09:00)", async () => {
    mockedPrisma.__tx.attendancePunch.create.mockResolvedValueOnce({ id: "punch-in" }).mockResolvedValueOnce({ id: "punch-out" });
    mockedPrisma.__tx.workShift.create.mockResolvedValue({ id: "shift-admin-2", observation: null });
    const tracking = { accumulationTrackedAt: new Date("2026-08-18T10:00:00.000Z"), manualCorrection: null };
    mockedPrisma.__tx.timeEntry.findMany.mockResolvedValueOnce([{ date: day, source: "ADMIN", ...tracking }]);
    const existing = { id: "entry-1", totalMinutes: 240, actualMinutes: 240, status: "APROBADO", observation: null, source: "ADMIN", ...tracking };
    mockedPrisma.__tx.timeEntry.findFirst.mockResolvedValueOnce(existing);
    mockedPrisma.__tx.timeEntry.update.mockResolvedValueOnce({ ...existing, totalMinutes: 540 });
    const startAt = new Date("2026-08-18T18:00:00.000Z");
    const endAt = new Date("2026-08-18T23:00:00.000Z");

    await timeEntriesRepository.createFromWorkShift({
      employeeId,
      normalHourConceptId: "concept-normal",
      normalHourConceptName: "Hora normal",
      source: "ADMIN" as never,
      startAt,
      endAt,
      totalMinutes: 300,
      segments: [{ date: day, startAt, endAt, minutes: 300, hours: 5, hourConceptId: "concept-normal", hourConceptName: "Hora normal", conceptStatus: "SUGERIDO", hourConceptRuleId: "rule-normal" }],
    });

    expect(createShiftAlert).not.toHaveBeenCalled();
    expect(mockedPrisma.__tx.workShift.update).not.toHaveBeenCalled();
    expect(mockedPrisma.__tx.timeEntry.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "entry-1" },
      data: expect.objectContaining({ totalMinutes: 540, accumulationTrackedAt: expect.any(Date) }),
    }));
  });

  it("jornada ADMIN después de una corrección (caso B): suma sobre el valor corregido, sin alerta", async () => {
    mockedPrisma.__tx.attendancePunch.create.mockResolvedValueOnce({ id: "punch-in" }).mockResolvedValueOnce({ id: "punch-out" });
    mockedPrisma.__tx.workShift.create.mockResolvedValue({ id: "shift-after", observation: null });
    const correction = { accumulationTrackedAt: new Date("2026-08-18T10:00:00.000Z"), manualCorrection: { baselineMinutes: 300, coveredShifts: [{ workShiftId: "shift-before" }] } };
    mockedPrisma.__tx.timeEntry.findMany.mockResolvedValueOnce([{ date: day, source: "ADMIN", ...correction }]);
    const existing = { id: "entry-1", totalMinutes: 300, actualMinutes: 300, status: "APROBADO", observation: null, source: "ADMIN", ...correction };
    mockedPrisma.__tx.timeEntry.findFirst.mockResolvedValueOnce(existing);
    mockedPrisma.__tx.timeEntry.update.mockResolvedValueOnce({ ...existing, totalMinutes: 480 });
    const startAt = new Date("2026-08-18T18:00:00.000Z");
    const endAt = new Date("2026-08-18T21:00:00.000Z");

    await timeEntriesRepository.createFromWorkShift({
      employeeId,
      normalHourConceptId: "concept-normal",
      normalHourConceptName: "Hora normal",
      source: "ADMIN" as never,
      startAt,
      endAt,
      totalMinutes: 180,
      segments: [{ date: day, startAt, endAt, minutes: 180, hours: 3, hourConceptId: "concept-normal", hourConceptName: "Hora normal", conceptStatus: "SUGERIDO", hourConceptRuleId: "rule-normal" }],
    });

    expect(createShiftAlert).not.toHaveBeenCalled();
    expect(mockedPrisma.__tx.timeEntry.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "entry-1" }, data: expect.objectContaining({ totalMinutes: 480 }) }));
  });

  it("marca conceptStatus SIN_CONCEPTO_COMPATIBLE / CONCEPTO_NO_HABILITADO cuando corresponde, sin bloquear la creación", async () => {
    mockedPrisma.__tx.attendancePunch.create.mockResolvedValueOnce({ id: "punch-in" }).mockResolvedValueOnce({ id: "punch-out" });
    mockedPrisma.__tx.workShift.create.mockResolvedValue({ id: "shift-2" });

    await timeEntriesRepository.createFromWorkShift({
      employeeId,
      normalHourConceptId: "concept-normal",
      normalHourConceptName: "Hora normal",
      source: "ADMIN" as never,
      startAt: day,
      endAt: new Date(day.getTime() + 4 * 60 * 60_000),
      totalMinutes: 240,
      segments: [
        { date: day, startAt: day, endAt: new Date(day.getTime() + 60 * 60_000), minutes: 60, hours: 1, hourConceptId: "concept-normal", hourConceptName: "Hora normal", conceptStatus: "SIN_CONCEPTO_COMPATIBLE", hourConceptRuleId: null },
        { date: day, startAt: new Date(day.getTime() + 60 * 60_000), endAt: new Date(day.getTime() + 4 * 60 * 60_000), minutes: 180, hours: 3, hourConceptId: "concept-guardia", hourConceptName: "Guardia", conceptStatus: "CONCEPTO_NO_HABILITADO", hourConceptRuleId: "rule-guardia" },
      ],
    });

    expect(mockedPrisma.__tx.timeSegment.create).toHaveBeenNthCalledWith(1, expect.objectContaining({ data: expect.objectContaining({ conceptStatus: "SIN_CONCEPTO_COMPATIBLE", hourConceptRuleId: null }) }));
    expect(mockedPrisma.__tx.timeSegment.create).toHaveBeenNthCalledWith(2, expect.objectContaining({ data: expect.objectContaining({ conceptStatus: "CONCEPTO_NO_HABILITADO", hourConceptRuleId: "rule-guardia" }) }));
  });

  it("crossesMidnight se calcula por fechas distintas entre los segmentos, no por la cantidad de segmentos (2 conceptos el mismo día no cruzan medianoche)", async () => {
    mockedPrisma.__tx.attendancePunch.create.mockResolvedValueOnce({ id: "punch-in" }).mockResolvedValueOnce({ id: "punch-out" });
    mockedPrisma.__tx.workShift.create.mockResolvedValue({ id: "shift-3" });

    await timeEntriesRepository.createFromWorkShift({
      employeeId,
      normalHourConceptId: "concept-normal",
      normalHourConceptName: "Hora normal",
      source: "ADMIN" as never,
      startAt: day,
      endAt: new Date(day.getTime() + 4 * 60 * 60_000),
      totalMinutes: 240,
      segments: [
        { date: day, startAt: day, endAt: new Date(day.getTime() + 60 * 60_000), minutes: 60, hours: 1, hourConceptId: "concept-normal", hourConceptName: "Hora normal", conceptStatus: "SUGERIDO", hourConceptRuleId: "rule-normal" },
        { date: day, startAt: new Date(day.getTime() + 60 * 60_000), endAt: new Date(day.getTime() + 4 * 60 * 60_000), minutes: 180, hours: 3, hourConceptId: "concept-guardia", hourConceptName: "Guardia", conceptStatus: "SUGERIDO", hourConceptRuleId: "rule-guardia" },
      ],
    });

    expect(mockedPrisma.__tx.workShift.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ crossesMidnight: false }) }));
  });
});

describe("SpecialHourRuleApplication y multiplicador efectivo (Etapa 3)", () => {
  const employeeId = "employee-1";
  const sunday = new Date("2026-08-16T00:00:00.000Z"); // domingo (weekday 0)
  const monday = new Date("2026-08-17T00:00:00.000Z"); // lunes (weekday 1)

  function rule(overrides: Partial<{ id: string; name: string; recurrenceType: string; fromDate: Date; toDate: Date | null; weekdays: number[]; multiplier: number; priority: number; dates: Array<{ date: Date; isActive: boolean }>; companyId: string | null; sectorId: string | null; costCenterId: string | null; positionId: string | null; sector: { isLegacy: boolean } | null }>) {
    const recurrenceType = overrides.recurrenceType ?? "SEMANAL";
    const fromDate = overrides.fromDate ?? new Date("2026-01-01T00:00:00.000Z");
    return {
      id: "rule-1",
      name: "Regla",
      recurrenceType,
      fromDate,
      toDate: null,
      weekdays: [0],
      multiplier: 2,
      priority: 0,
      companyId: null,
      sectorId: null,
      costCenterId: null,
      positionId: null,
      status: "ACTIVO",
      reason: "Domingo",
      // Como el include real del motor: la relación viene con su clasificación.
      sector: null,
      // Etapa 8B: FECHA ya no matchea por fromDate — si no se pasa `dates`
      // explícito, se asume que la única fecha alcanzada es fromDate (mismo
      // comportamiento observable que antes de 8B para estos tests).
      dates: recurrenceType === "FECHA" ? [{ date: fromDate, isActive: true }] : [],
      ...overrides,
    };
  }

  function oneSegmentInput(date: Date, overrides: Partial<{ hourConceptId: string }> = {}) {
    const startAt = date;
    const endAt = new Date(date.getTime() + 4 * 60 * 60_000);
    return {
      employeeId,
      normalHourConceptId: "concept-normal",
      normalHourConceptName: "Hora normal",
      source: "ADMIN" as never,
      startAt,
      endAt,
      totalMinutes: 240,
      segments: [{ date, startAt, endAt, minutes: 240, hours: 4, hourConceptId: overrides.hourConceptId ?? "concept-normal", hourConceptName: "Hora normal", conceptStatus: "SUGERIDO" as const, hourConceptRuleId: null }],
    };
  }

  it("Caso A — sin regla especial: no crea SpecialHourRuleApplication, appliedMultiplier queda en 1, isSpecial false", async () => {
    mockedPrisma.__tx.attendancePunch.create.mockResolvedValueOnce({ id: "punch-in" }).mockResolvedValueOnce({ id: "punch-out" });
    mockedPrisma.__tx.workShift.create.mockResolvedValue({ id: "shift-a" });
    mockedPrisma.__tx.doubleHourRule.findMany.mockResolvedValue([]);

    await timeEntriesRepository.createFromWorkShift(oneSegmentInput(monday));

    expect(mockedPrisma.__tx.specialHourRuleApplication.create).not.toHaveBeenCalled();
    expect(mockedPrisma.__tx.timeSegment.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ isSpecial: false }) }));
    expect(mockedPrisma.__tx.timeEntry.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ appliedMultiplier: 1 }) }));
  });

  it("Caso B — una regla especial: crea 1 SpecialHourRuleApplication, appliedMultiplier = multiplier de la regla, isSpecial true", async () => {
    mockedPrisma.__tx.attendancePunch.create.mockResolvedValueOnce({ id: "punch-in" }).mockResolvedValueOnce({ id: "punch-out" });
    mockedPrisma.__tx.workShift.create.mockResolvedValue({ id: "shift-b" });
    mockedPrisma.__tx.doubleHourRule.findMany.mockResolvedValue([rule({ id: "rule-domingo", multiplier: 2 })]);

    await timeEntriesRepository.createFromWorkShift(oneSegmentInput(sunday));

    expect(mockedPrisma.__tx.specialHourRuleApplication.create).toHaveBeenCalledTimes(1);
    expect(mockedPrisma.__tx.specialHourRuleApplication.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ doubleHourRuleId: "rule-domingo", multiplierApplied: 2 }) }),
    );
    expect(mockedPrisma.__tx.timeSegment.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ isSpecial: true }) }));
    expect(mockedPrisma.__tx.timeEntry.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ appliedMultiplier: 2 }) }));
  });

  it("Caso C — dos reglas aplicables al mismo segmento: registra ambas, usa el mayor multiplicador, no multiplica ni suma", async () => {
    mockedPrisma.__tx.attendancePunch.create.mockResolvedValueOnce({ id: "punch-in" }).mockResolvedValueOnce({ id: "punch-out" });
    mockedPrisma.__tx.workShift.create.mockResolvedValue({ id: "shift-c" });
    mockedPrisma.__tx.doubleHourRule.findMany.mockResolvedValue([
      rule({ id: "rule-domingo", multiplier: 2 }),
      rule({ id: "rule-especial", multiplier: 1.5, recurrenceType: "RANGO", fromDate: new Date("2026-08-01T00:00:00.000Z"), toDate: new Date("2026-08-31T00:00:00.000Z") }),
    ]);

    await timeEntriesRepository.createFromWorkShift(oneSegmentInput(sunday));

    expect(mockedPrisma.__tx.specialHourRuleApplication.create).toHaveBeenCalledTimes(2);
    const ruleIds = mockedPrisma.__tx.specialHourRuleApplication.create.mock.calls.map((call) => call[0]?.data?.doubleHourRuleId);
    expect(new Set(ruleIds)).toEqual(new Set(["rule-domingo", "rule-especial"]));
    // Mayor multiplicador (2), nunca 2*1.5=3 ni 2+1.5=3.5.
    expect(mockedPrisma.__tx.timeEntry.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ appliedMultiplier: 2 }) }));
  });

  it("Caso D — dos segmentos (HourConceptRule) el mismo día: la regla semanal se registra en cada uno por separado, sin perder minutos", async () => {
    mockedPrisma.__tx.attendancePunch.create.mockResolvedValueOnce({ id: "punch-in" }).mockResolvedValueOnce({ id: "punch-out" });
    mockedPrisma.__tx.workShift.create.mockResolvedValue({ id: "shift-d" });
    mockedPrisma.__tx.doubleHourRule.findMany.mockResolvedValue([rule({ id: "rule-domingo", multiplier: 2 })]);

    const startAt = sunday;
    const mid = new Date(sunday.getTime() + 3 * 60 * 60_000);
    const endAt = new Date(sunday.getTime() + 8 * 60 * 60_000);

    await timeEntriesRepository.createFromWorkShift({
      employeeId,
      normalHourConceptId: "concept-normal",
      normalHourConceptName: "Hora normal",
      source: "ADMIN" as never,
      startAt,
      endAt,
      totalMinutes: 480,
      segments: [
        { date: sunday, startAt, endAt: mid, minutes: 180, hours: 3, hourConceptId: "concept-normal", hourConceptName: "Hora normal", conceptStatus: "SUGERIDO", hourConceptRuleId: "rule-normal" },
        { date: sunday, startAt: mid, endAt, minutes: 300, hours: 5, hourConceptId: "concept-guardia", hourConceptName: "Guardia", conceptStatus: "SUGERIDO", hourConceptRuleId: "rule-guardia" },
      ],
    });

    expect(mockedPrisma.__tx.specialHourRuleApplication.create).toHaveBeenCalledTimes(2); // una por segmento
    const timeSegmentIds = mockedPrisma.__tx.specialHourRuleApplication.create.mock.calls.map((call) => call[0]?.data?.timeSegmentId);
    expect(new Set(timeSegmentIds).size).toBe(2); // cada aplicación referencia un TimeSegment distinto

    const totalActualMinutes = mockedPrisma.__tx.timeEntry.create.mock.calls.reduce((sum, call) => sum + (call[0]?.data?.actualMinutes ?? 0), 0);
    expect(totalActualMinutes).toBe(480); // minutos reales (no multiplicados) == 08:00 reales entre startAt y endAt
  });

  it("Caso E — regla por fecha exacta: aplica solo ese día, no en otro", async () => {
    mockedPrisma.__tx.attendancePunch.create.mockResolvedValue({ id: "punch" });
    mockedPrisma.__tx.workShift.create.mockResolvedValue({ id: "shift-e" });
    const feriado = rule({ id: "rule-feriado", recurrenceType: "FECHA", fromDate: sunday, toDate: null, multiplier: 2 });
    mockedPrisma.__tx.doubleHourRule.findMany.mockResolvedValue([feriado]);

    await timeEntriesRepository.createFromWorkShift(oneSegmentInput(sunday));
    expect(mockedPrisma.__tx.specialHourRuleApplication.create).toHaveBeenCalledTimes(1);

    vi.clearAllMocks();
    mockedPrisma.__tx.doubleHourRule.findMany.mockResolvedValue([feriado]);
    mockedPrisma.__tx.hourConcept.findMany.mockResolvedValue([]);
    mockedPrisma.__tx.timeEntry.findFirst.mockResolvedValue(null);
    mockedPrisma.__tx.timeSegment.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({ id: "segment-x", ...data }));
    mockedPrisma.__tx.timeEntry.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({ id: "entry-x", ...data }));
    mockedPrisma.__tx.attendancePunch.create.mockResolvedValue({ id: "punch" });
    mockedPrisma.__tx.workShift.create.mockResolvedValue({ id: "shift-e2" });

    await timeEntriesRepository.createFromWorkShift(oneSegmentInput(monday)); // un día distinto al de la regla FECHA
    expect(mockedPrisma.__tx.specialHourRuleApplication.create).not.toHaveBeenCalled();
  });

  it("Caso F — regla por rango: aplica dentro del rango, no fuera de él", async () => {
    mockedPrisma.__tx.attendancePunch.create.mockResolvedValue({ id: "punch" });
    mockedPrisma.__tx.workShift.create.mockResolvedValue({ id: "shift-f" });
    const rango = rule({ id: "rule-rango", recurrenceType: "RANGO", fromDate: new Date("2026-08-01T00:00:00.000Z"), toDate: new Date("2026-08-10T00:00:00.000Z"), multiplier: 1.5 });
    mockedPrisma.__tx.doubleHourRule.findMany.mockResolvedValue([rango]);

    const fueraDeRango = new Date("2026-08-18T00:00:00.000Z"); // posterior al toDate
    await timeEntriesRepository.createFromWorkShift(oneSegmentInput(fueraDeRango));
    expect(mockedPrisma.__tx.specialHourRuleApplication.create).not.toHaveBeenCalled();

    vi.clearAllMocks();
    mockedPrisma.__tx.doubleHourRule.findMany.mockResolvedValue([rango]);
    mockedPrisma.__tx.hourConcept.findMany.mockResolvedValue([]);
    mockedPrisma.__tx.timeEntry.findFirst.mockResolvedValue(null);
    mockedPrisma.__tx.timeSegment.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({ id: "segment-y", ...data }));
    mockedPrisma.__tx.timeEntry.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({ id: "entry-y", ...data }));
    mockedPrisma.__tx.attendancePunch.create.mockResolvedValue({ id: "punch" });
    mockedPrisma.__tx.workShift.create.mockResolvedValue({ id: "shift-f2" });

    const dentroDeRango = new Date("2026-08-05T00:00:00.000Z");
    await timeEntriesRepository.createFromWorkShift(oneSegmentInput(dentroDeRango));
    expect(mockedPrisma.__tx.specialHourRuleApplication.create).toHaveBeenCalledTimes(1);
  });

  it("Caso G — regla semanal: aplica en el weekday configurado, no en otro", async () => {
    mockedPrisma.__tx.attendancePunch.create.mockResolvedValue({ id: "punch" });
    mockedPrisma.__tx.workShift.create.mockResolvedValue({ id: "shift-g" });
    const semanal = rule({ id: "rule-semanal", recurrenceType: "SEMANAL", weekdays: [0], multiplier: 2 }); // solo domingo

    mockedPrisma.__tx.doubleHourRule.findMany.mockResolvedValue([semanal]);
    await timeEntriesRepository.createFromWorkShift(oneSegmentInput(monday)); // lunes: no matchea
    expect(mockedPrisma.__tx.specialHourRuleApplication.create).not.toHaveBeenCalled();

    vi.clearAllMocks();
    mockedPrisma.__tx.doubleHourRule.findMany.mockResolvedValue([semanal]);
    mockedPrisma.__tx.hourConcept.findMany.mockResolvedValue([]);
    mockedPrisma.__tx.timeEntry.findFirst.mockResolvedValue(null);
    mockedPrisma.__tx.timeSegment.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({ id: "segment-z", ...data }));
    mockedPrisma.__tx.timeEntry.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({ id: "entry-z", ...data }));
    mockedPrisma.__tx.attendancePunch.create.mockResolvedValue({ id: "punch" });
    mockedPrisma.__tx.workShift.create.mockResolvedValue({ id: "shift-g2" });

    await timeEntriesRepository.createFromWorkShift(oneSegmentInput(sunday)); // domingo: matchea
    expect(mockedPrisma.__tx.specialHourRuleApplication.create).toHaveBeenCalledTimes(1);
  });

  it("Caso H — un único cierre no duplica SpecialHourRuleApplication (no hay recálculo implementado todavía)", async () => {
    // PERF-5C: el claim devuelve la jornada cerrada en la misma sentencia.
    mockedPrisma.__tx.workShift.updateManyAndReturn.mockResolvedValue([{ id: "shift-h" }]);
    mockedPrisma.__tx.attendancePunch.create.mockResolvedValue({ id: "punch-out" });
    // Etapa 13F: closeOpenWorkShift resuelve Horas Especiales vía `prisma`
    // (no `tx`) antes de abrir la transacción -- ver
    // docs/decisions/CLOCK_PHOTO_PUNCH_EXIT_TRANSACTION_13F.md.
    mockedPrisma.doubleHourRule.findMany.mockResolvedValue([rule({ id: "rule-domingo", multiplier: 2 })]);

    await timeEntriesRepository.closeOpenWorkShift({
      workShiftId: "shift-h",
      employeeId,
      normalHourConceptId: "concept-normal",
      normalHourConceptName: "Hora normal",
      source: "PORTAL_DNI" as never,
      endAt: new Date(sunday.getTime() + 4 * 60 * 60_000),
      totalMinutes: 240,
      segments: [{ date: sunday, startAt: sunday, endAt: new Date(sunday.getTime() + 4 * 60 * 60_000), minutes: 240, hours: 4, hourConceptId: "concept-normal", hourConceptName: "Hora normal", conceptStatus: "SUGERIDO", hourConceptRuleId: null }],
    });

    // Etapa 13F: las filas de SpecialHourRuleApplication de un mismo cierre
    // ahora se escriben en un único createMany (no un create por regla) --
    // una regla, un segmento -> un solo llamado, con un array de 1 fila.
    expect(mockedPrisma.__tx.specialHourRuleApplication.create).not.toHaveBeenCalled();
    expect(mockedPrisma.__tx.specialHourRuleApplication.createMany).toHaveBeenCalledTimes(1);
    expect(mockedPrisma.__tx.specialHourRuleApplication.createMany.mock.calls[0]![0].data).toHaveLength(1);
  });

  it("el cierre del fichador suma al total vigente de la fila corregida, incluido lo ya acumulado", async () => {
    mockedPrisma.__tx.workShift.updateManyAndReturn.mockResolvedValue([{ id: "shift-new" }]);
    mockedPrisma.__tx.attendancePunch.create.mockResolvedValue({ id: "punch-out" });
    mockedPrisma.__tx.timeEntry.findMany.mockResolvedValue([{
      id: "entry-corrected", date: sunday, source: "KIOSK", status: "APROBADO",
      totalMinutes: 450, actualMinutes: 480, observation: null, accumulationTrackedAt: sunday,
      manualCorrection: { baselineMinutes: 420, coveredShifts: [{ workShiftId: "shift-covered" }] },
    }]);
    const endAt = new Date(sunday.getTime() + 60 * 60_000);
    await timeEntriesRepository.closeOpenWorkShift({
      workShiftId: "shift-new", employeeId, source: "KIOSK", endAt, totalMinutes: 60,
      normalHourConceptId: "concept-normal", normalHourConceptName: "Hora normal",
      segments: [{ date: sunday, startAt: sunday, endAt, minutes: 60, hours: 1, hourConceptId: "concept-normal", hourConceptName: "Hora normal" }],
    });

    expect(mockedPrisma.__tx.timeEntry.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "entry-corrected" },
      data: expect.objectContaining({ totalMinutes: 510, actualMinutes: 510, hours: 8.5 }),
    }));
  });

  it("Caso I (Etapa 8F) — invariante: totalMinutes/hours/actualMinutes son siempre minutos reales, nunca inflados por appliedMultiplier", async () => {
    mockedPrisma.__tx.attendancePunch.create.mockResolvedValueOnce({ id: "punch-in" }).mockResolvedValueOnce({ id: "punch-out" });
    mockedPrisma.__tx.workShift.create.mockResolvedValue({ id: "shift-i" });
    mockedPrisma.__tx.doubleHourRule.findMany.mockResolvedValue([rule({ id: "rule-domingo", multiplier: 2 })]);

    const result = await timeEntriesRepository.createFromWorkShift(oneSegmentInput(sunday));

    // Etapa 8F: un domingo real de 4hs (240 min) con regla x2 nunca debe
    // aparecer como "8hs trabajadas" — totalMinutes/hours/actualMinutes
    // quedan los tres en el valor real; appliedMultiplier (2) es lo único
    // que cambia, y es de ahí de donde se deriva después el valor liquidable
    // (real × appliedMultiplier), nunca al revés.
    const entry = result.entries[0] as unknown as { totalMinutes: number; actualMinutes: number; hours: unknown; appliedMultiplier: unknown };
    expect(entry.totalMinutes).toBe(240);
    expect(entry.actualMinutes).toBe(240);
    expect(Number(entry.hours)).toBe(4);
    expect(Number(entry.appliedMultiplier)).toBe(2);

    const totalActualMinutes = result.entries.reduce((sum, e) => sum + (e as { actualMinutes: number }).actualMinutes, 0);
    const totalRealMinutes = result.entries.reduce((sum, e) => sum + (e as { totalMinutes: number }).totalMinutes, 0);
    expect(totalActualMinutes).toBe(240);
    expect(totalRealMinutes).toBe(240); // ya no 480: el equivalente liquidable se calcula aparte, no se persiste acá
  });

  it("Caso J (Etapa 8F) — un TimeEntry Normal ya existente e inflado por una etapa previa se autocorrige al recibir un nuevo tramo", async () => {
    mockedPrisma.__tx.attendancePunch.create.mockResolvedValueOnce({ id: "punch-in" }).mockResolvedValueOnce({ id: "punch-out" });
    mockedPrisma.__tx.workShift.create.mockResolvedValue({ id: "shift-j" });
    mockedPrisma.__tx.doubleHourRule.findMany.mockResolvedValue([rule({ id: "rule-domingo", multiplier: 2 })]);
    // Fila legada (pre-8F): totalMinutes=480 (240 reales x2 ya persistidos inflados),
    // pero actualMinutes=240 sí guardaba el valor real correctamente.
    mockedPrisma.__tx.timeEntry.findFirst.mockResolvedValueOnce({
      id: "entry-legacy", totalMinutes: 480, actualMinutes: 240, status: "BORRADOR", observation: null,
    });
    mockedPrisma.__tx.timeEntry.update.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({ id: "entry-legacy", ...data }));

    const result = await timeEntriesRepository.createFromWorkShift(oneSegmentInput(sunday));

    // Se recalcula desde actualMinutes (240 + 240 nuevos = 480 reales), no desde
    // el totalMinutes legado (480 + 240 hubiera dado 720, arrastrando el error).
    const entry = result.entries[0] as { totalMinutes: number; actualMinutes: number };
    expect(entry.totalMinutes).toBe(480);
    expect(entry.actualMinutes).toBe(480);
  });

  it("Caso K (Etapa 8F) — cruce de medianoche sábado 22:00 → domingo 02:00: sólo el tramo domingo recibe la regla, los dos TimeEntry quedan en minutos reales (nunca 120+240)", async () => {
    mockedPrisma.__tx.attendancePunch.create.mockResolvedValueOnce({ id: "punch-in" }).mockResolvedValueOnce({ id: "punch-out" });
    mockedPrisma.__tx.workShift.create.mockResolvedValue({ id: "shift-k" });
    mockedPrisma.__tx.doubleHourRule.findMany.mockResolvedValue([rule({ id: "rule-domingo", multiplier: 2 })]);

    const saturday = new Date("2026-08-15T00:00:00.000Z");
    const startAt = new Date("2026-08-15T22:00:00.000Z"); // sábado 22:00
    const midnight = new Date("2026-08-16T00:00:00.000Z");
    const endAt = new Date("2026-08-16T02:00:00.000Z"); // domingo 02:00

    const result = await timeEntriesRepository.createFromWorkShift({
      employeeId,
      normalHourConceptId: "concept-normal",
      normalHourConceptName: "Hora normal",
      source: "ADMIN" as never,
      startAt,
      endAt,
      totalMinutes: 240,
      segments: [
        { date: saturday, startAt, endAt: midnight, minutes: 120, hours: 2, hourConceptId: "concept-normal", hourConceptName: "Hora normal", conceptStatus: "SUGERIDO", hourConceptRuleId: null },
        { date: sunday, startAt: midnight, endAt, minutes: 120, hours: 2, hourConceptId: "concept-normal", hourConceptName: "Hora normal", conceptStatus: "SUGERIDO", hourConceptRuleId: null },
      ],
    });

    expect(mockedPrisma.__tx.timeSegment.create).toHaveBeenNthCalledWith(1, expect.objectContaining({ data: expect.objectContaining({ isSpecial: false }) }));
    expect(mockedPrisma.__tx.timeSegment.create).toHaveBeenNthCalledWith(2, expect.objectContaining({ data: expect.objectContaining({ isSpecial: true }) }));
    expect(mockedPrisma.__tx.specialHourRuleApplication.create).toHaveBeenCalledTimes(1); // sólo el tramo domingo matchea

    expect(result.entries).toHaveLength(2); // fechas distintas -> dos TimeEntry, uno por día
    const totalRealMinutes = result.entries.reduce((sum, e) => sum + (e as { totalMinutes: number }).totalMinutes, 0);
    expect(totalRealMinutes).toBe(240); // 120 + 120 reales, nunca 120 + 240
    expect(Number((result.entries[0] as unknown as { appliedMultiplier: unknown }).appliedMultiplier)).toBe(1); // tramo sábado: sin regla
    expect(Number((result.entries[1] as unknown as { appliedMultiplier: unknown }).appliedMultiplier)).toBe(2); // tramo domingo: regla aplicada
  });

  it("Caso L (Etapa 8B, D-5) — la consulta de candidatas sólo filtra vigencia y lista de legajos: empresa/sector/centro de costo/puesto se evalúan con la historia, nunca en SQL con los valores vigentes", async () => {
    mockedPrisma.__tx.attendancePunch.create.mockResolvedValueOnce({ id: "punch-in" }).mockResolvedValueOnce({ id: "punch-out" });
    mockedPrisma.__tx.workShift.create.mockResolvedValue({ id: "shift-l" });
    mockedPrisma.__tx.employee.findUnique.mockResolvedValue({ sectorId: null, costCenterId: null, positionId: null, companies: [] });

    await timeEntriesRepository.createFromWorkShift(oneSegmentInput(sunday));

    const where = (mockedPrisma.__tx.doubleHourRule.findMany.mock.calls[0]![0] as { where: { AND: unknown[] } }).where;
    expect(where.AND).toEqual([{ OR: [{ employees: { none: {} } }, { employees: { some: { employeeId } } }], excludedEmployees: { none: { employeeId } } }]);
    expect(JSON.stringify(where)).not.toMatch(/companyId|sectorId|costCenterId|positionId/);
  });

  it("Caso L.2 (Etapa 8B) — el AND de scope siempre exige 'sin empleados cargados O este empleado está en la lista' — una regla de empleados específicos nunca matchea a alguien fuera de esa lista", async () => {
    mockedPrisma.__tx.attendancePunch.create.mockResolvedValueOnce({ id: "punch-in" }).mockResolvedValueOnce({ id: "punch-out" });
    mockedPrisma.__tx.workShift.create.mockResolvedValue({ id: "shift-l2" });

    await timeEntriesRepository.createFromWorkShift(oneSegmentInput(sunday));

    expect(mockedPrisma.__tx.doubleHourRule.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          AND: expect.arrayContaining([{ OR: [{ employees: { none: {} } }, { employees: { some: { employeeId } } }], excludedEmployees: { none: { employeeId } } }]),
        }),
      }),
    );
  });

  it("Caso M (Etapa 8B, D-5) — empleado con empresa: aplica la regla de esa empresa y nunca la de otra", async () => {
    mockedPrisma.__tx.attendancePunch.create.mockResolvedValueOnce({ id: "punch-in" }).mockResolvedValueOnce({ id: "punch-out" });
    mockedPrisma.__tx.workShift.create.mockResolvedValue({ id: "shift-m" });
    mockedPrisma.__tx.employee.findUnique.mockResolvedValue({ sectorId: null, costCenterId: null, positionId: null, companies: [{ companyId: "odwyer" }] });
    mockedPrisma.__tx.doubleHourRule.findMany.mockResolvedValue([rule({ id: "domingo-odwyer", companyId: "odwyer" }), rule({ id: "domingo-tropa", companyId: "tropa", priority: 9 })]);

    await timeEntriesRepository.createFromWorkShift(oneSegmentInput(sunday));

    expect(mockedPrisma.__tx.specialHourRuleApplication.create).toHaveBeenCalledTimes(1);
    expect(mockedPrisma.__tx.specialHourRuleApplication.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ doubleHourRuleId: "domingo-odwyer" }) }));
  });

  it("Caso N (Etapa 8B, D-5) — empleado con empresa + sector anterior: la regla exige ambas dimensiones (AND)", async () => {
    mockedPrisma.__tx.attendancePunch.create.mockResolvedValueOnce({ id: "punch-in" }).mockResolvedValueOnce({ id: "punch-out" });
    mockedPrisma.__tx.workShift.create.mockResolvedValue({ id: "shift-n" });
    mockedPrisma.__tx.employee.findUnique.mockResolvedValue({ sectorId: "panol", costCenterId: null, positionId: null, companies: [{ companyId: "odwyer" }] });
    mockedPrisma.__tx.doubleHourRule.findMany.mockResolvedValue([rule({ id: "odwyer-panol", companyId: "odwyer", sectorId: "panol", sector: { isLegacy: true } }), rule({ id: "odwyer-cocina", companyId: "odwyer", sectorId: "cocina", sector: { isLegacy: true }, priority: 9 })]);

    await timeEntriesRepository.createFromWorkShift(oneSegmentInput(sunday));

    expect(mockedPrisma.__tx.specialHourRuleApplication.create).toHaveBeenCalledTimes(1);
    expect(mockedPrisma.__tx.specialHourRuleApplication.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ doubleHourRuleId: "odwyer-panol" }) }));
  });

  it("Caso O (Etapa 8B) — Domingo general (scope no aplicado por la base, simulado por el mock) aplica igual a un empleado sin scope", async () => {
    mockedPrisma.__tx.attendancePunch.create.mockResolvedValueOnce({ id: "punch-in" }).mockResolvedValueOnce({ id: "punch-out" });
    mockedPrisma.__tx.workShift.create.mockResolvedValue({ id: "shift-o" });
    mockedPrisma.__tx.employee.findUnique.mockResolvedValue({ sectorId: null, costCenterId: null, positionId: null, companies: [] });
    // Sin employeeIds ni empresa/sector/centro de costo/puesto — regla 100% general.
    mockedPrisma.__tx.doubleHourRule.findMany.mockResolvedValue([rule({ id: "rule-domingo-general" })]);

    await timeEntriesRepository.createFromWorkShift(oneSegmentInput(sunday));

    expect(mockedPrisma.__tx.specialHourRuleApplication.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ doubleHourRuleId: "rule-domingo-general" }) }),
    );
  });

  it("Caso P (Etapa 8B) — si la base ya excluyó la regla por scope (empresa distinta), el motor no la aplica (mock devuelve [])", async () => {
    mockedPrisma.__tx.attendancePunch.create.mockResolvedValueOnce({ id: "punch-in" }).mockResolvedValueOnce({ id: "punch-out" });
    mockedPrisma.__tx.workShift.create.mockResolvedValue({ id: "shift-p" });
    mockedPrisma.__tx.employee.findUnique.mockResolvedValue({ sectorId: null, costCenterId: null, positionId: null, companies: [{ companyId: "tropa" }] });
    mockedPrisma.__tx.doubleHourRule.findMany.mockResolvedValue([]); // "Domingo Odwyer" no matchea a un empleado de Tropa

    await timeEntriesRepository.createFromWorkShift(oneSegmentInput(sunday));

    expect(mockedPrisma.__tx.specialHourRuleApplication.create).not.toHaveBeenCalled();
    expect(mockedPrisma.__tx.timeEntry.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ appliedMultiplier: 1 }) }));
  });

  it("Caso Q (Etapa 8B) — prioridad distinta: gana Domingo Pañol (mayor prioridad) sobre Domingo Odwyer, sin conflicto", async () => {
    mockedPrisma.__tx.attendancePunch.create.mockResolvedValueOnce({ id: "punch-in" }).mockResolvedValueOnce({ id: "punch-out" });
    mockedPrisma.__tx.workShift.create.mockResolvedValue({ id: "shift-q" });
    mockedPrisma.__tx.doubleHourRule.findMany.mockResolvedValue([
      rule({ id: "domingo-odwyer", priority: 1, multiplier: 2 }),
      rule({ id: "domingo-panol", priority: 5, multiplier: 2.5 }),
    ]);

    await timeEntriesRepository.createFromWorkShift(oneSegmentInput(sunday));

    expect(mockedPrisma.__tx.specialHourRuleApplication.create).toHaveBeenCalledTimes(2);
    expect(mockedPrisma.__tx.specialHourRuleApplication.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ doubleHourRuleId: "domingo-odwyer", isWinner: false, wasConflicting: false }) }));
    expect(mockedPrisma.__tx.specialHourRuleApplication.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ doubleHourRuleId: "domingo-panol", isWinner: true, wasConflicting: false }) }));
    expect(mockedPrisma.__tx.timeEntry.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ appliedMultiplier: 2.5 }) }));
  });

  it("Caso R (Etapa 8B) — empate de prioridad: ambas quedan marcadas wasConflicting=true, y se sigue aplicando (no rompe el pipeline)", async () => {
    mockedPrisma.__tx.attendancePunch.create.mockResolvedValueOnce({ id: "punch-in" }).mockResolvedValueOnce({ id: "punch-out" });
    mockedPrisma.__tx.workShift.create.mockResolvedValue({ id: "shift-r" });
    mockedPrisma.__tx.doubleHourRule.findMany.mockResolvedValue([
      rule({ id: "domingo", priority: 3, multiplier: 2 }),
      rule({ id: "feriado", priority: 3, multiplier: 2 }),
    ]);

    const result = await timeEntriesRepository.createFromWorkShift(oneSegmentInput(sunday));

    expect(mockedPrisma.__tx.specialHourRuleApplication.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ doubleHourRuleId: "domingo", isWinner: true, wasConflicting: true }) }));
    expect(mockedPrisma.__tx.specialHourRuleApplication.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ doubleHourRuleId: "feriado", isWinner: true, wasConflicting: true }) }));
    // No rompe el pipeline: sigue generando el TimeEntry, con horas reales intactas.
    const entry = result.entries[0] as unknown as { totalMinutes: number; appliedMultiplier: unknown };
    expect(entry.totalMinutes).toBe(240);
    expect(Number(entry.appliedMultiplier)).toBe(2);
  });

  it("Caso S (Etapa 8B — corrección) — una sola regla 'Feriado' con muchas fechas (01/01, 24/03, 02/04, 01/05, 25/05, 09/07, 25/12) aplica a fichadas reales en cualquiera de esas fechas, sin crear una regla por feriado", async () => {
    const feriados = [
      new Date("2026-01-01"), new Date("2026-03-24"), new Date("2026-04-02"),
      new Date("2026-05-01"), new Date("2026-05-25"), new Date("2026-07-09"), new Date("2026-12-25"),
    ];
    const feriado = rule({ id: "rule-feriado", recurrenceType: "FECHA", multiplier: 2, dates: feriados.map((date) => ({ date, isActive: true })) });
    mockedPrisma.__tx.doubleHourRule.findMany.mockResolvedValue([feriado]);
    mockedPrisma.__tx.attendancePunch.create.mockResolvedValue({ id: "punch-in" });
    mockedPrisma.__tx.workShift.create.mockResolvedValueOnce({ id: "shift-navidad" }).mockResolvedValueOnce({ id: "shift-anio-nuevo" });

    const navidadResult = await timeEntriesRepository.createFromWorkShift(oneSegmentInput(new Date("2026-12-25T00:00:00.000Z")));
    expect(mockedPrisma.__tx.specialHourRuleApplication.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ doubleHourRuleId: "rule-feriado" }) }));
    expect(Number((navidadResult.entries[0] as unknown as { appliedMultiplier: unknown }).appliedMultiplier)).toBe(2);

    vi.clearAllMocks();
    mockedPrisma.__tx.doubleHourRule.findMany.mockResolvedValue([feriado]);
    mockedPrisma.__tx.hourConcept.findMany.mockResolvedValue([]);
    mockedPrisma.__tx.timeEntry.findFirst.mockResolvedValue(null);
    mockedPrisma.__tx.employee.findUnique.mockResolvedValue({ sectorId: null, costCenterId: null, positionId: null, companies: [] });
    mockedPrisma.__tx.timeSegment.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({ id: "segment-9-julio", ...data }));
    mockedPrisma.__tx.timeEntry.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({ id: "entry-9-julio", ...data }));
    mockedPrisma.__tx.specialHourRuleApplication.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({ id: "app-9-julio", ...data }));
    mockedPrisma.__tx.attendancePunch.create.mockResolvedValue({ id: "punch-in" });

    // Misma regla ("rule-feriado"), otra fecha distinta del mismo array de `dates` (09/07): también aplica.
    const nueveDeJulioResult = await timeEntriesRepository.createFromWorkShift(oneSegmentInput(new Date("2026-07-09T00:00:00.000Z")));
    expect(mockedPrisma.__tx.specialHourRuleApplication.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ doubleHourRuleId: "rule-feriado" }) }));
    expect(Number((nueveDeJulioResult.entries[0] as unknown as { appliedMultiplier: unknown }).appliedMultiplier)).toBe(2);

    vi.clearAllMocks();
    mockedPrisma.__tx.doubleHourRule.findMany.mockResolvedValue([feriado]);
    mockedPrisma.__tx.hourConcept.findMany.mockResolvedValue([]);
    mockedPrisma.__tx.timeEntry.findFirst.mockResolvedValue(null);
    mockedPrisma.__tx.employee.findUnique.mockResolvedValue({ sectorId: null, costCenterId: null, positionId: null, companies: [] });
    mockedPrisma.__tx.timeSegment.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({ id: "segment-junio", ...data }));
    mockedPrisma.__tx.timeEntry.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({ id: "entry-junio", ...data }));
    mockedPrisma.__tx.attendancePunch.create.mockResolvedValue({ id: "punch-in" });

    // Un día que NO está en la lista de fechas de la regla: no aplica.
    await timeEntriesRepository.createFromWorkShift(oneSegmentInput(new Date("2026-06-15T00:00:00.000Z")));
    expect(mockedPrisma.__tx.specialHourRuleApplication.create).not.toHaveBeenCalled();
  });

  it("Caso T (Etapa 8B — corrección) — dentro de una misma regla FECHA con varias fechas, una fecha desactivada (isActive=false) no matchea aunque otra fecha de la misma regla sí", async () => {
    const navidad = new Date("2026-12-25");
    const anioNuevoDesactivado = new Date("2027-01-01");
    const feriado = rule({ id: "rule-feriado", recurrenceType: "FECHA", multiplier: 2, dates: [{ date: navidad, isActive: true }, { date: anioNuevoDesactivado, isActive: false }] });
    mockedPrisma.__tx.doubleHourRule.findMany.mockResolvedValue([feriado]);
    mockedPrisma.__tx.attendancePunch.create.mockResolvedValue({ id: "punch-in" });
    mockedPrisma.__tx.workShift.create.mockResolvedValue({ id: "shift-navidad" });

    await timeEntriesRepository.createFromWorkShift(oneSegmentInput(new Date("2026-12-25T00:00:00.000Z")));
    expect(mockedPrisma.__tx.specialHourRuleApplication.create).toHaveBeenCalledTimes(1);

    vi.clearAllMocks();
    mockedPrisma.__tx.doubleHourRule.findMany.mockResolvedValue([feriado]);
    mockedPrisma.__tx.hourConcept.findMany.mockResolvedValue([]);
    mockedPrisma.__tx.timeEntry.findFirst.mockResolvedValue(null);
    mockedPrisma.__tx.employee.findUnique.mockResolvedValue({ sectorId: null, costCenterId: null, positionId: null, companies: [] });
    mockedPrisma.__tx.timeSegment.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({ id: "segment-x", ...data }));
    mockedPrisma.__tx.timeEntry.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({ id: "entry-x", ...data }));
    mockedPrisma.__tx.attendancePunch.create.mockResolvedValue({ id: "punch-in" });

    await timeEntriesRepository.createFromWorkShift(oneSegmentInput(new Date("2027-01-01T00:00:00.000Z")));
    expect(mockedPrisma.__tx.specialHourRuleApplication.create).not.toHaveBeenCalled();
  });

  it("Caso U (Etapa 8C, D-5) — empleado con centro de costo: aplica la regla de ese centro y nunca la de otro", async () => {
    mockedPrisma.__tx.attendancePunch.create.mockResolvedValueOnce({ id: "punch-in" }).mockResolvedValueOnce({ id: "punch-out" });
    mockedPrisma.__tx.workShift.create.mockResolvedValue({ id: "shift-u" });
    mockedPrisma.__tx.employee.findUnique.mockResolvedValue({ sectorId: null, costCenterId: "cc-tropa", positionId: null, companies: [] });
    mockedPrisma.__tx.doubleHourRule.findMany.mockResolvedValue([rule({ id: "cc-tropa", costCenterId: "cc-tropa" }), rule({ id: "cc-otro", costCenterId: "cc-otro", priority: 9 })]);

    await timeEntriesRepository.createFromWorkShift(oneSegmentInput(sunday));

    expect(mockedPrisma.__tx.specialHourRuleApplication.create).toHaveBeenCalledTimes(1);
    expect(mockedPrisma.__tx.specialHourRuleApplication.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ doubleHourRuleId: "cc-tropa" }) }));
  });

  it("Caso V (Etapa 8C, D-5) — empleado con puesto: aplica la regla de ese puesto y nunca la de otro", async () => {
    mockedPrisma.__tx.attendancePunch.create.mockResolvedValueOnce({ id: "punch-in" }).mockResolvedValueOnce({ id: "punch-out" });
    mockedPrisma.__tx.workShift.create.mockResolvedValue({ id: "shift-v" });
    mockedPrisma.__tx.employee.findUnique.mockResolvedValue({ sectorId: null, costCenterId: null, positionId: "pos-sereno", companies: [] });
    mockedPrisma.__tx.doubleHourRule.findMany.mockResolvedValue([rule({ id: "pos-sereno", positionId: "pos-sereno" }), rule({ id: "pos-otro", positionId: "pos-otro", priority: 9 })]);

    await timeEntriesRepository.createFromWorkShift(oneSegmentInput(sunday));

    expect(mockedPrisma.__tx.specialHourRuleApplication.create).toHaveBeenCalledTimes(1);
    expect(mockedPrisma.__tx.specialHourRuleApplication.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ doubleHourRuleId: "pos-sereno" }) }));
  });

  it("Caso W (Etapa 8C, D-5) — empleados específicos + empresa + sector conviven: la lista se filtra en SQL y las dimensiones con la historia, combinadas con AND", async () => {
    mockedPrisma.__tx.attendancePunch.create.mockResolvedValueOnce({ id: "punch-in" }).mockResolvedValueOnce({ id: "punch-out" });
    mockedPrisma.__tx.workShift.create.mockResolvedValue({ id: "shift-w" });
    mockedPrisma.__tx.employee.findUnique.mockResolvedValue({ sectorId: "panol", costCenterId: null, positionId: null, companies: [{ companyId: "odwyer" }] });
    mockedPrisma.__tx.doubleHourRule.findMany.mockResolvedValue([rule({ id: "lista-odwyer-panol", companyId: "odwyer", sectorId: "panol", sector: { isLegacy: true } }), rule({ id: "lista-tropa-panol", companyId: "tropa", sectorId: "panol", sector: { isLegacy: true }, priority: 9 })]);

    await timeEntriesRepository.createFromWorkShift(oneSegmentInput(sunday));

    const where = (mockedPrisma.__tx.doubleHourRule.findMany.mock.calls[0]![0] as { where: { AND: unknown[] } }).where;
    expect(where.AND).toEqual([{ OR: [{ employees: { none: {} } }, { employees: { some: { employeeId } } }], excludedEmployees: { none: { employeeId } } }]);
    expect(mockedPrisma.__tx.specialHourRuleApplication.create).toHaveBeenCalledTimes(1);
    expect(mockedPrisma.__tx.specialHourRuleApplication.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ doubleHourRuleId: "lista-odwyer-panol" }) }));
  });

  it("Caso X (Etapa 8C) — el motor sólo trae reglas con status ACTIVO: una regla inactiva nunca llega a matchear (filtro estructural, no de aplicación)", async () => {
    mockedPrisma.__tx.attendancePunch.create.mockResolvedValueOnce({ id: "punch-in" }).mockResolvedValueOnce({ id: "punch-out" });
    mockedPrisma.__tx.workShift.create.mockResolvedValue({ id: "shift-x" });

    await timeEntriesRepository.createFromWorkShift(oneSegmentInput(sunday));

    expect(mockedPrisma.__tx.doubleHourRule.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ status: "ACTIVO" }) }),
    );
  });

  it("Caso Y (Etapa 8C) — regla FECHA (feriado) que cruza medianoche hacia un día normal: sólo el tramo del feriado recibe la regla", async () => {
    mockedPrisma.__tx.attendancePunch.create.mockResolvedValueOnce({ id: "punch-in" }).mockResolvedValueOnce({ id: "punch-out" });
    mockedPrisma.__tx.workShift.create.mockResolvedValue({ id: "shift-y" });
    const navidad = new Date("2026-12-25T00:00:00.000Z");
    const diaNormal = new Date("2026-12-26T00:00:00.000Z");
    const feriado = rule({ id: "rule-navidad", recurrenceType: "FECHA", multiplier: 2, dates: [{ date: navidad, isActive: true }] });
    mockedPrisma.__tx.doubleHourRule.findMany.mockResolvedValue([feriado]);

    const startAt = new Date("2026-12-25T22:00:00.000Z");
    const midnight = new Date("2026-12-26T00:00:00.000Z");
    const endAt = new Date("2026-12-26T02:00:00.000Z");

    const result = await timeEntriesRepository.createFromWorkShift({
      employeeId,
      normalHourConceptId: "concept-normal",
      normalHourConceptName: "Hora normal",
      source: "ADMIN" as never,
      startAt,
      endAt,
      totalMinutes: 240,
      segments: [
        { date: navidad, startAt, endAt: midnight, minutes: 120, hours: 2, hourConceptId: "concept-normal", hourConceptName: "Hora normal", conceptStatus: "SUGERIDO", hourConceptRuleId: null },
        { date: diaNormal, startAt: midnight, endAt, minutes: 120, hours: 2, hourConceptId: "concept-normal", hourConceptName: "Hora normal", conceptStatus: "SUGERIDO", hourConceptRuleId: null },
      ],
    });

    expect(mockedPrisma.__tx.timeSegment.create).toHaveBeenNthCalledWith(1, expect.objectContaining({ data: expect.objectContaining({ isSpecial: true }) }));
    expect(mockedPrisma.__tx.timeSegment.create).toHaveBeenNthCalledWith(2, expect.objectContaining({ data: expect.objectContaining({ isSpecial: false }) }));
    expect(mockedPrisma.__tx.specialHourRuleApplication.create).toHaveBeenCalledTimes(1); // sólo el tramo 25/12 matchea
    expect(result.entries).toHaveLength(2);
    expect(Number((result.entries[0] as unknown as { appliedMultiplier: unknown }).appliedMultiplier)).toBe(2); // tramo feriado
    expect(Number((result.entries[1] as unknown as { appliedMultiplier: unknown }).appliedMultiplier)).toBe(1); // tramo día normal
    const totalRealMinutes = result.entries.reduce((sum, e) => sum + (e as { totalMinutes: number }).totalMinutes, 0);
    expect(totalRealMinutes).toBe(240); // nunca 120 + 240
  });

  it("isNight se deriva del HourConceptKind (NOCTURNA/GUARDIA/SERENO) del concepto del segmento, sin comparar nombres", async () => {
    mockedPrisma.__tx.attendancePunch.create.mockResolvedValueOnce({ id: "punch-in" }).mockResolvedValueOnce({ id: "punch-out" });
    mockedPrisma.__tx.workShift.create.mockResolvedValue({ id: "shift-night" });
    mockedPrisma.__tx.doubleHourRule.findMany.mockResolvedValue([]);
    mockedPrisma.__tx.hourConcept.findMany.mockResolvedValue([
      { id: "concept-guardia", kind: "GUARDIA" },
      { id: "concept-normal", kind: "NORMAL" },
    ]);

    const startAt = sunday;
    const mid = new Date(sunday.getTime() + 2 * 60 * 60_000);
    const endAt = new Date(sunday.getTime() + 4 * 60 * 60_000);

    await timeEntriesRepository.createFromWorkShift({
      employeeId,
      normalHourConceptId: "concept-normal",
      normalHourConceptName: "Hora normal",
      source: "ADMIN" as never,
      startAt,
      endAt,
      totalMinutes: 240,
      segments: [
        { date: sunday, startAt, endAt: mid, minutes: 120, hours: 2, hourConceptId: "concept-normal", hourConceptName: "Hora normal", conceptStatus: "SUGERIDO", hourConceptRuleId: null },
        { date: sunday, startAt: mid, endAt, minutes: 120, hours: 2, hourConceptId: "concept-guardia", hourConceptName: "Guardia", conceptStatus: "SUGERIDO", hourConceptRuleId: null },
      ],
    });

    expect(mockedPrisma.__tx.timeSegment.create).toHaveBeenNthCalledWith(1, expect.objectContaining({ data: expect.objectContaining({ hourConceptId: "concept-normal", isNight: false }) }));
    expect(mockedPrisma.__tx.timeSegment.create).toHaveBeenNthCalledWith(2, expect.objectContaining({ data: expect.objectContaining({ hourConceptId: "concept-guardia", isNight: true }) }));
  });
});

// Etapa 13F (docs/decisions/CLOCK_PHOTO_PUNCH_EXIT_TRANSACTION_13F.md):
// causa raíz del 503 "Transaction already closed" en la salida del fichador
// con foto -- closeOpenWorkShift hacía toda la resolución de Horas
// Especiales (scope del empleado, reglas activas, conceptos nocturnos) más
// un findFirst de TimeEntry por segmento, todo dentro del presupuesto de
// 5000ms del timeout por defecto de Prisma. Estos tests verifican
// puntualmente el fix: las lecturas de sólo configuración corren vía
// `prisma` antes de abrir la transacción (nunca vía `tx`), el chequeo de
// TimeEntry existente queda agrupado en una sola consulta dentro del tx, y
// la transacción sigue siendo atómica (ninguna escritura sin la otra).
describe("closeOpenWorkShift — Etapa 13F (menos trabajo dentro del tx crítico)", () => {
  const employeeId = "employee-13f";
  const sunday = new Date("2026-08-16T00:00:00.000Z"); // domingo (weekday 0)

  function rule(overrides: Partial<{ id: string; multiplier: number }> = {}) {
    return {
      id: overrides.id ?? "rule-domingo",
      name: "Domingo",
      recurrenceType: "SEMANAL",
      fromDate: new Date("2026-01-01T00:00:00.000Z"),
      toDate: null,
      weekdays: [0],
      multiplier: overrides.multiplier ?? 2,
      priority: 0,
      companyId: null,
      sectorId: null,
      costCenterId: null,
      positionId: null,
      status: "ACTIVO",
      reason: "Domingo",
      dates: [],
    };
  }

  function closeInput(overrides: Partial<{ workShiftId: string; segments: Array<{ date: Date; startAt: Date; endAt: Date; minutes: number; hours: number; hourConceptId: string; hourConceptName: string; conceptStatus: "SUGERIDO"; hourConceptRuleId: null }> }> = {}) {
    const startAt = sunday;
    const endAt = new Date(sunday.getTime() + 4 * 60 * 60_000);
    return {
      workShiftId: overrides.workShiftId ?? "shift-13f",
      employeeId,
      normalHourConceptId: "concept-normal",
      normalHourConceptName: "Hora normal",
      source: "PORTAL_DNI" as never,
      endAt,
      totalMinutes: 240,
      segments: overrides.segments ?? [{ date: sunday, startAt, endAt, minutes: 240, hours: 4, hourConceptId: "concept-normal", hourConceptName: "Hora normal", conceptStatus: "SUGERIDO" as const, hourConceptRuleId: null }],
    };
  }

  beforeEach(() => {
    mockedPrisma.__tx.workShift.updateManyAndReturn.mockResolvedValue([{ id: "shift-13f" }]);
    mockedPrisma.__tx.attendancePunch.create.mockResolvedValue({ id: "punch-out-13f" });
  });

  it("Parte 1 / Tests obligatorios #7: las lecturas de Horas Especiales (scope, reglas, conceptos nocturnos) corren vía `prisma`, nunca vía `tx` -- no compiten por el presupuesto de la transacción", async () => {
    mockedPrisma.doubleHourRule.findMany.mockResolvedValue([rule()]);

    await timeEntriesRepository.closeOpenWorkShift(closeInput());

    expect(mockedPrisma.employeePositionPeriod.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ employeeId }) }));
    // Motor único (§20): sólo reglas en alcance; la convocatoria no interviene.
    expect(mockedPrisma.doubleHourRule.findMany).toHaveBeenCalledTimes(1);
    expect(mockedPrisma.holidayWorkAssignment.findMany).not.toHaveBeenCalled();
    expect(mockedPrisma.hourConcept.findMany).toHaveBeenCalledTimes(1);
    // Ninguna corrió contra el `tx` mockeado -- confirma que no compiten por
    // el timeout de la transacción.
    expect(mockedPrisma.__tx.employeePositionPeriod.findMany).not.toHaveBeenCalled();
    expect(mockedPrisma.__tx.doubleHourRule.findMany).not.toHaveBeenCalled();
    expect(mockedPrisma.__tx.holidayWorkAssignment.findMany).not.toHaveBeenCalled();
    expect(mockedPrisma.__tx.hourConcept.findMany).not.toHaveBeenCalled();
  });

  it("Parte 6: la transacción se abre con timeout de 10000ms (defensa en profundidad, no la solución principal)", async () => {
    await timeEntriesRepository.closeOpenWorkShift(closeInput());

    const transactionCall = mockedPrisma.$transaction.mock.calls.find((call) => typeof call[0] === "function");
    expect(transactionCall![1]).toEqual({ timeout: 10_000 });
  });

  it("Parte 3: una jornada que cruza medianoche (2 segmentos, 2 fechas) consulta TimeEntry existente una sola vez, agrupado -- no un findFirst por segmento", async () => {
    const mid = new Date(sunday.getTime() + 2 * 60 * 60_000);
    const nextDay = new Date(sunday.getTime() + 20 * 60 * 60_000);
    await timeEntriesRepository.closeOpenWorkShift(closeInput({
      segments: [
        { date: sunday, startAt: sunday, endAt: mid, minutes: 120, hours: 2, hourConceptId: "concept-normal", hourConceptName: "Hora normal", conceptStatus: "SUGERIDO", hourConceptRuleId: null },
        { date: nextDay, startAt: mid, endAt: nextDay, minutes: 120, hours: 2, hourConceptId: "concept-normal", hourConceptName: "Hora normal", conceptStatus: "SUGERIDO", hourConceptRuleId: null },
      ],
    }));

    expect(mockedPrisma.__tx.timeEntry.findMany).toHaveBeenCalledTimes(1);
    // Una sola consulta con las fechas de los tramos (más los días vecinos
    // del ingreso, por la fecha operativa — MANUAL_HOURS_VS_CLOCK_PUNCH.md).
    const { where } = mockedPrisma.__tx.timeEntry.findMany.mock.calls[0]![0];
    expect(where).toMatchObject({ employeeId, hourConceptId: "concept-normal" });
    expect(where.date.in.map(calendarDateKey)).toEqual(expect.arrayContaining([calendarDateKey(sunday), calendarDateKey(nextDay)]));
    expect(mockedPrisma.__tx.timeEntry.findFirst).not.toHaveBeenCalled();
    expect(mockedPrisma.__tx.timeSegment.create).toHaveBeenCalledTimes(2);
  });

  // PERF-5C: la salida se inserta antes del claim; si el claim no encuentra la
  // jornada ABIERTA la transacción se revierte entera, salida incluida (probado
  // contra PostgreSQL en clockPunchPerf.integration.test.ts).
  it("Tests obligatorios #4/#5/#11: si el WorkShift ya no está ABIERTO (otro intento lo cerró primero), lanza WORK_SHIFT_ALREADY_CLOSED dentro de la transacción y no escribe horas ni tramos -- nada se duplica", async () => {
    mockedPrisma.__tx.workShift.updateManyAndReturn.mockResolvedValue([]);

    await expect(timeEntriesRepository.closeOpenWorkShift(closeInput())).rejects.toThrow("WORK_SHIFT_ALREADY_CLOSED");

    expect(mockedPrisma.__tx.attendancePunch.create.mock.invocationCallOrder[0]!).toBeLessThan(mockedPrisma.__tx.workShift.updateManyAndReturn.mock.invocationCallOrder[0]!);
    expect(mockedPrisma.__tx.timeEntry.create).not.toHaveBeenCalled();
    expect(mockedPrisma.__tx.timeEntry.update).not.toHaveBeenCalled();
    expect(mockedPrisma.__tx.timeSegment.create).not.toHaveBeenCalled();
  });

  it("una sola fila de TimeEntry existente se reutiliza correctamente vía el mapa por fecha (sin duplicar, mismo resultado que antes del batching)", async () => {
    // Fila de otra jornada fichada del mismo día (automática): se acumula.
    const existing = { id: "entry-existing", employeeId, hourConceptId: "concept-normal", date: sunday, actualMinutes: 60, totalMinutes: 60, observation: null, status: "APROBADO", source: "KIOSK" };
    mockedPrisma.__tx.timeEntry.findMany.mockResolvedValue([existing]);
    mockedPrisma.__tx.timeEntry.update.mockResolvedValue({ id: "entry-existing" });

    await timeEntriesRepository.closeOpenWorkShift(closeInput());

    expect(mockedPrisma.__tx.timeEntry.create).not.toHaveBeenCalled();
    expect(mockedPrisma.__tx.timeEntry.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "entry-existing" },
      data: expect.objectContaining({ totalMinutes: 300, actualMinutes: 300 }), // 60 existentes + 240 del nuevo tramo
    }));
  });

  // Etapa 15M.3 (docs/decisions/ATTENDANCE_TIME_GRID_REAL_DATA_FIX_15M3.md):
  // regresión real confirmada contra datos de producción (legajo 30,
  // 2026-09-16) — un turno 07:50-11:59 (249 min) con el concepto adicional
  // AUTOMATIC "Prueba" habilitado (regla 09:00-11:00) hace que Motor A
  // (`classifyWorkShiftSegments`) parta el turno en 3 TimeSegment de la
  // MISMA fecha calendario: Normal 69min, Prueba 120min, Normal 60min. Antes
  // de esta etapa, cada tramo leía `existingByDate` (fijado una sola vez
  // antes del loop, Etapa 13F) y lo sobreescribía sin refrescarlo entre
  // tramos — la fila terminaba en 61 min (1 min de otro turno cerrado antes
  // ese mismo día + sólo el ÚLTIMO tramo de 60 min), perdiendo los 69+120
  // minutos intermedios en silencio. `hours: 1.02` en la grilla real venía
  // exactamente de ahí.
  describe("Etapa 15M.3 — múltiples TimeSegment de la MISMA fecha no se pisan entre sí", () => {
    const day = new Date("2026-09-16T00:00:00.000Z");
    const shiftStart = new Date("2026-09-16T10:50:46.469Z");
    const t1 = new Date("2026-09-16T12:00:00.000Z");
    const t2 = new Date("2026-09-16T14:00:00.000Z");
    const shiftEnd = new Date("2026-09-16T14:59:36.724Z");

    function splitShiftSegments() {
      return [
        { date: day, startAt: shiftStart, endAt: t1, minutes: 69, hours: 1.15, hourConceptId: "concept-normal", hourConceptName: "Hora normal", conceptStatus: "SUGERIDO" as const, hourConceptRuleId: null },
        { date: day, startAt: t1, endAt: t2, minutes: 120, hours: 2, hourConceptId: "concept-prueba", hourConceptName: "Prueba", conceptStatus: "SUGERIDO" as const, hourConceptRuleId: null },
        { date: day, startAt: t2, endAt: shiftEnd, minutes: 60, hours: 1, hourConceptId: "concept-normal", hourConceptName: "Hora normal", conceptStatus: "SUGERIDO" as const, hourConceptRuleId: null },
      ];
    }

    it("sin TimeEntry previo: persiste los 3 TimeSegment pero un único TimeEntry Normal con los 249 min reales (nunca sólo el último tramo)", async () => {
      await timeEntriesRepository.closeOpenWorkShift(closeInput({ segments: splitShiftSegments() }));

      expect(mockedPrisma.__tx.timeSegment.create).toHaveBeenCalledTimes(3);
      expect(mockedPrisma.__tx.timeEntry.create).toHaveBeenCalledTimes(1);
      expect(mockedPrisma.__tx.timeEntry.update).not.toHaveBeenCalled();
      expect(mockedPrisma.__tx.timeEntry.create).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({ totalMinutes: 249, actualMinutes: 249, hours: 249 / 60 }),
      }));
    });

    it("con un TimeEntry ya existente ese día (otra jornada cerrada antes): acumula sobre él exactamente una vez -- 1 + 69 + 120 + 60 = 250, nunca 61 (regresión legajo 30)", async () => {
      const existing = { id: "entry-existing", employeeId, hourConceptId: "concept-normal", date: day, actualMinutes: 1, totalMinutes: 1, observation: "Generado por fichada de ingreso/salida.", status: "APROBADO", source: "KIOSK" };
      mockedPrisma.__tx.timeEntry.findMany.mockResolvedValue([existing]);
      mockedPrisma.__tx.timeEntry.update.mockResolvedValue({ id: "entry-existing" });

      await timeEntriesRepository.closeOpenWorkShift(closeInput({ segments: splitShiftSegments() }));

      expect(mockedPrisma.__tx.timeEntry.update).toHaveBeenCalledTimes(1);
      expect(mockedPrisma.__tx.timeEntry.create).not.toHaveBeenCalled();
      expect(mockedPrisma.__tx.timeEntry.update).toHaveBeenCalledWith(expect.objectContaining({
        where: { id: "entry-existing" },
        data: expect.objectContaining({ totalMinutes: 250, actualMinutes: 250 }),
      }));
    });

    it("el TimeEntry queda vinculado al último TimeSegment de la fecha (trazabilidad), pero eso nunca reduce los minutos acumulados", async () => {
      await timeEntriesRepository.closeOpenWorkShift(closeInput({ segments: splitShiftSegments() }));

      const lastSegmentCreateCall = mockedPrisma.__tx.timeSegment.create.mock.calls.at(-1)![0] as { data: { hourConceptName: string } };
      expect(lastSegmentCreateCall.data.hourConceptName).toBe("Hora normal");
      const entryCreateCall = mockedPrisma.__tx.timeEntry.create.mock.calls[0]![0] as { data: { totalMinutes: number } };
      expect(entryCreateCall.data.totalMinutes).toBe(249);
    });
  });
});

// F0 del fichador standalone (docs/decisions/FICHADOR_STANDALONE_PWA_PLAN.md
// §F0 / trust proxy): la IP de la fichada viaja en la evidencia y se persiste
// tal cual en AttendancePunch.ipAddress — nunca se lee de un header acá.
describe("createOpenWorkShift — AttendancePunch.ipAddress", () => {
  it("persiste en AttendancePunch la ipAddress de la evidencia (la IP efectiva que resolvió Express)", async () => {
    mockedPrisma.__tx.attendancePunch.create.mockResolvedValue({ id: "punch-1" });
    mockedPrisma.__tx.workShift.create.mockResolvedValue({ id: "shift-new" });

    await timeEntriesRepository.createOpenWorkShift({
      employeeId: "employee-1",
      source: "PUBLIC_CLOCK_PHOTO" as never,
      startAt: new Date("2026-10-06T11:00:00.000Z"),
      punchEvidence: { faceDetected: true, faceValidationStatus: "VALID", ipAddress: "203.0.113.7", userAgent: "kiosk-agent", rawPayload: {} },
    });

    expect(mockedPrisma.__tx.attendancePunch.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ type: "INGRESO", ipAddress: "203.0.113.7", userAgent: "kiosk-agent" }),
    });
  });
});

// F7 (docs/decisions/FICHADOR_STANDALONE_PWA_PLAN.md §26): el cooldown con
// autoridad corre DENTRO de la transacción de escritura, como primera
// sentencia: lock no bloqueante por empleado y última fichada ya confirmada.
// La carrera real contra PostgreSQL está en clock/clock.integration.test.ts.
describe("F7 — guard del cooldown en las escrituras de fichada", () => {
  const windowStart = new Date("2026-10-13T16:00:00.000Z");
  const lockKeyOf = (call: unknown[]) => (call.slice(1) as unknown[]).join("|");

  beforeEach(() => {
    mockedPrisma.__tx.$queryRaw.mockResolvedValue([{ locked: true }]);
    mockedPrisma.__tx.attendancePunch.findFirst.mockResolvedValue(null);
    mockedPrisma.__tx.attendancePunch.create.mockResolvedValue({ id: "punch-1" });
    mockedPrisma.__tx.workShift.create.mockResolvedValue({ id: "shift-new" });
  });

  const openInput = (employeeId = "employee-1") => ({ employeeId, source: "KIOSK" as never, startAt: new Date("2026-10-13T16:01:00.000Z"), cooldown: { windowStart } });

  it("toma un lock por empleado y busca la última fichada no rechazada dentro de la ventana, antes de insertar", async () => {
    await timeEntriesRepository.createOpenWorkShift(openInput());

    expect(lockKeyOf(mockedPrisma.__tx.$queryRaw.mock.calls[0]!)).toBe("clock-punch:employee-1");
    expect(String((mockedPrisma.__tx.$queryRaw.mock.calls[0]![0] as string[]).join("?"))).toContain("pg_try_advisory_xact_lock");
    expect(mockedPrisma.__tx.attendancePunch.findFirst).toHaveBeenCalledWith({
      where: { employeeId: "employee-1", status: { not: "RECHAZADA" }, timestamp: { gt: windowStart } },
      orderBy: { timestamp: "desc" },
      select: { timestamp: true },
    });
    expect(mockedPrisma.__tx.$queryRaw.mock.invocationCallOrder[0]!).toBeLessThan(mockedPrisma.__tx.attendancePunch.create.mock.invocationCallOrder[0]!);
  });

  it("empleados distintos usan claves de lock distintas", async () => {
    await timeEntriesRepository.createOpenWorkShift(openInput("employee-1"));
    await timeEntriesRepository.createOpenWorkShift(openInput("employee-2"));
    expect(mockedPrisma.__tx.$queryRaw.mock.calls.map(lockKeyOf)).toEqual(["clock-punch:employee-1", "clock-punch:employee-2"]);
  });

  it("si otra fichada del empleado tiene el lock, falla sin esperar ni escribir", async () => {
    mockedPrisma.__tx.$queryRaw.mockResolvedValueOnce([{ locked: false }]);

    const error = await timeEntriesRepository.createOpenWorkShift(openInput()).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ClockPunchCooldownConflict);
    expect((error as ClockPunchCooldownConflict).lastPunchAt).toBeNull();
    expect(mockedPrisma.__tx.attendancePunch.findFirst).not.toHaveBeenCalled();
    expect(mockedPrisma.__tx.attendancePunch.create).not.toHaveBeenCalled();
  });

  it("si hay una fichada confirmada dentro de la ventana, falla con su hora y no escribe", async () => {
    const lastPunchAt = new Date("2026-10-13T16:00:50.000Z");
    mockedPrisma.__tx.attendancePunch.findFirst.mockResolvedValueOnce({ timestamp: lastPunchAt });

    const error = await timeEntriesRepository.createOpenWorkShift(openInput()).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ClockPunchCooldownConflict);
    expect((error as ClockPunchCooldownConflict).lastPunchAt).toEqual(lastPunchAt);
    expect(mockedPrisma.__tx.attendancePunch.create).not.toHaveBeenCalled();
    expect(mockedPrisma.__tx.workShift.create).not.toHaveBeenCalled();
  });

  it("rollover: el guard corre antes de leer o reclamar la jornada anterior", async () => {
    mockedPrisma.__tx.attendancePunch.findFirst.mockResolvedValueOnce({ timestamp: new Date() });

    await expect(timeEntriesRepository.rolloverExpiredOpenWorkShift({ openWorkShiftId: "shift-prev", employeeId: "employee-1", source: "KIOSK" as never, startAt: new Date(), missingOutObservation: "x", cooldown: { windowStart } }))
      .rejects.toBeInstanceOf(ClockPunchCooldownConflict);
    expect(mockedPrisma.__tx.workShift.findFirst).not.toHaveBeenCalled();
    expect(mockedPrisma.__tx.workShift.updateMany).not.toHaveBeenCalled();
  });

  it("salida: el lock del cooldown se toma antes que los locks de cierre (orden único, sin deadlock)", async () => {
    const day = new Date("2026-10-13T00:00:00.000Z");
    mockedPrisma.__tx.workShift.updateManyAndReturn.mockResolvedValue([{ id: "shift-open" }]);

    await timeEntriesRepository.closeOpenWorkShift({
      workShiftId: "shift-open", employeeId: "employee-1", normalHourConceptId: "concept-normal", normalHourConceptName: "Hora normal",
      source: "KIOSK" as never, endAt: new Date("2026-10-13T17:00:00.000Z"), totalMinutes: 60,
      segments: [{ date: day, startAt: new Date("2026-10-13T16:00:00.000Z"), endAt: new Date("2026-10-13T17:00:00.000Z"), minutes: 60, hours: 1, hourConceptId: "concept-normal", hourConceptName: "Hora normal" }],
      cooldown: { windowStart },
    });

    expect(mockedPrisma.__tx.$queryRaw.mock.invocationCallOrder[0]!).toBeLessThan(mockedPrisma.__tx.$executeRaw.mock.invocationCallOrder[0]!);
  });

  it("sin cooldown (cierre manual de RRHH, cargas administrativas) no toma el lock ni consulta", async () => {
    await timeEntriesRepository.createOpenWorkShift({ employeeId: "employee-1", source: "ADMIN" as never, startAt: new Date() });
    expect(mockedPrisma.__tx.$queryRaw).not.toHaveBeenCalled();
    expect(mockedPrisma.__tx.attendancePunch.findFirst).not.toHaveBeenCalled();
  });

  it("findLatestClockPunchSince (chequeo previo, fuera de la transacción) usa el mismo criterio", async () => {
    mockedPrisma.attendancePunch.findFirst.mockResolvedValueOnce(null);
    await timeEntriesRepository.findLatestClockPunchSince("employee-1", windowStart);
    expect(mockedPrisma.attendancePunch.findFirst).toHaveBeenCalledWith({
      where: { employeeId: "employee-1", status: { not: "RECHAZADA" }, timestamp: { gt: windowStart } },
      orderBy: { timestamp: "desc" },
      select: { timestamp: true },
    });
  });
});

// F7.1 (docs/decisions/FICHADOR_STANDALONE_PWA_PLAN.md §26.12): AttendancePunch.source
// = canal de cada fichada; WorkShift.source = canal que originó la jornada (no se
// reescribe); TimeEntry.source = source de la jornada que produjo esas horas.
describe("F7.1 — source de la jornada en el cierre y el rollover", () => {
  const day = new Date("2026-10-13T00:00:00.000Z");
  const segment = { date: day, startAt: new Date("2026-10-13T11:00:00.000Z"), endAt: new Date("2026-10-13T13:00:00.000Z"), minutes: 120, hours: 2, hourConceptId: "concept-normal", hourConceptName: "Hora normal" };
  const close = (source: string) => timeEntriesRepository.closeOpenWorkShift({
    workShiftId: "shift-open", employeeId: "employee-1", normalHourConceptId: "concept-normal", normalHourConceptName: "Hora normal",
    source: source as never, endAt: segment.endAt, totalMinutes: 120, segments: [segment],
  });

  beforeEach(() => {
    mockedPrisma.__tx.attendancePunch.create.mockResolvedValue({ id: "punch-out" });
  });

  it.each([
    ["legacy IN → KIOSK OUT", "PUBLIC_CLOCK_PHOTO", "KIOSK"],
    ["KIOSK IN → KIOSK OUT", "KIOSK", "KIOSK"],
    ["legacy IN → legacy OUT", "PUBLIC_CLOCK_PHOTO", "PUBLIC_CLOCK_PHOTO"],
    ["cierre manual de RRHH sobre una jornada de kiosco", "KIOSK", "ADMIN"],
  ])("%s: la salida guarda el canal de la request y el TimeEntry nuevo el source de la jornada", async (_label, shiftSource, requestSource) => {
    mockedPrisma.__tx.workShift.updateManyAndReturn.mockResolvedValue([{ id: "shift-open", source: shiftSource }]);

    await close(requestSource);

    expect(mockedPrisma.__tx.attendancePunch.create).toHaveBeenCalledWith({ data: expect.objectContaining({ type: "SALIDA", source: requestSource }) });
    expect(mockedPrisma.__tx.timeEntry.create.mock.calls[0]![0].data.source).toBe(shiftSource);
    // La jornada conserva su source: el cierre no lo reescribe.
    expect(mockedPrisma.__tx.workShift.updateManyAndReturn.mock.calls[0]![0].data).not.toHaveProperty("source");
    expect(mockedPrisma.__tx.workShift.update).not.toHaveBeenCalled();
  });

  it("legacy IN → KIOSK OUT sobre un TimeEntry existente del día: lo actualiza con el source de la jornada", async () => {
    mockedPrisma.__tx.workShift.updateManyAndReturn.mockResolvedValue([{ id: "shift-open", source: "PUBLIC_CLOCK_PHOTO" }]);
    mockedPrisma.__tx.timeEntry.findMany.mockResolvedValue([{ id: "entry-existing", date: day, status: "APROBADO", source: "KIOSK", actualMinutes: 60, totalMinutes: 60, observation: null }]);
    mockedPrisma.__tx.timeEntry.update.mockResolvedValue({ id: "entry-existing" });

    await close("KIOSK");

    expect(mockedPrisma.__tx.timeEntry.create).not.toHaveBeenCalled();
    expect(mockedPrisma.__tx.timeEntry.update.mock.calls[0]![0].data.source).toBe("PUBLIC_CLOCK_PHOTO");
  });

  it("rollover legacy vencido → KIOSK IN: jornada vieja y su TimeEntry 0 h conservan PUBLIC_CLOCK_PHOTO; fichada y jornada nuevas son KIOSK", async () => {
    mockedPrisma.__tx.workShift.findFirst.mockResolvedValue({ id: "shift-prev", startAt: new Date("2026-10-12T10:00:00.000Z"), source: "PUBLIC_CLOCK_PHOTO", hourConcept: { id: "concept-normal", name: "Hora normal" } });
    mockedPrisma.__tx.timeEntry.create.mockResolvedValue({});
    mockedPrisma.__tx.attendancePunch.create.mockResolvedValue({ id: "punch-in" });
    mockedPrisma.__tx.workShift.create.mockResolvedValue({ id: "shift-new" });

    await timeEntriesRepository.rolloverExpiredOpenWorkShift({ openWorkShiftId: "shift-prev", employeeId: "employee-1", source: "KIOSK" as never, startAt: new Date("2026-10-13T11:00:00.000Z"), missingOutObservation: "Olvido de salida." });

    expect(mockedPrisma.__tx.workShift.updateMany.mock.calls[0]![0].data).toMatchObject({ status: "FALTA_SALIDA" });
    expect(mockedPrisma.__tx.workShift.updateMany.mock.calls[0]![0].data).not.toHaveProperty("source");
    expect(mockedPrisma.__tx.timeEntry.create).toHaveBeenCalledWith({ data: expect.objectContaining({ workShiftId: "shift-prev", hours: 0, source: "PUBLIC_CLOCK_PHOTO" }) });
    expect(mockedPrisma.__tx.attendancePunch.create).toHaveBeenCalledWith({ data: expect.objectContaining({ type: "INGRESO", source: "KIOSK" }) });
    expect(mockedPrisma.__tx.workShift.create).toHaveBeenCalledWith({ data: expect.objectContaining({ source: "KIOSK", status: "ABIERTO" }) });
  });
});

// docs/decisions/MANUAL_HOURS_VS_CLOCK_PUNCH.md: la salida nunca se rechaza ni
// toca horas fijadas por una persona; la jornada queda observada con su alerta.
describe("closeOpenWorkShift — horas cargadas a mano en la fecha", () => {
  const day = new Date("2026-10-13T00:00:00.000Z");
  const segment = { date: day, startAt: new Date("2026-10-13T11:00:00.000Z"), endAt: new Date("2026-10-13T17:42:00.000Z"), minutes: 402, hours: 6.7, hourConceptId: "concept-normal", hourConceptName: "Hora normal" };
  const close = () => timeEntriesRepository.closeOpenWorkShift({
    workShiftId: "shift-open", employeeId: "employee-1", normalHourConceptId: "concept-normal", normalHourConceptName: "Hora normal",
    source: "KIOSK", endAt: segment.endAt, totalMinutes: 402, segments: [segment], returnEntries: false,
  });

  beforeEach(() => {
    mockedPrisma.__tx.attendancePunch.create.mockResolvedValue({ id: "punch-out" });
    mockedPrisma.__tx.workShift.updateManyAndReturn.mockResolvedValue([{ id: "shift-open", source: "KIOSK", observation: null }]);
    mockedPrisma.__tx.workShift.update.mockResolvedValue({ id: "shift-open", source: "KIOSK", status: "OBSERVADO" });
    mockedPrisma.__tx.timeSegment.create.mockResolvedValue({ id: "segment-1" });
  });

  it.each([
    ["carga manual en revisión (el caso reportado)", null, "EN_REVISION"],
    ["carga manual en borrador", null, "BORRADOR"],
    ["carga manual aprobada", null, "APROBADO"],
    ["carga manual rechazada", null, "RECHAZADO"],
    ["corrección manual (ADMIN)", "ADMIN", "APROBADO"],
  ])("%s: la salida se registra, la fila manual no se toca y la jornada queda observada con su alerta", async (_label, source, status) => {
    mockedPrisma.__tx.timeEntry.findMany.mockResolvedValue([{ id: "entry-manual", date: day, status, source, actualMinutes: 480, totalMinutes: 480, observation: null }]);

    await expect(close()).resolves.toBeDefined();

    expect(mockedPrisma.__tx.attendancePunch.create).toHaveBeenCalledWith({ data: expect.objectContaining({ type: "SALIDA" }) });
    expect(mockedPrisma.__tx.timeSegment.create).toHaveBeenCalledTimes(1);
    expect(mockedPrisma.__tx.timeEntry.update).not.toHaveBeenCalled();
    expect(mockedPrisma.__tx.timeEntry.create).not.toHaveBeenCalled();
    expect(mockedPrisma.__tx.workShift.update).toHaveBeenCalledWith({ where: { id: "shift-open" }, data: { status: "OBSERVADO", observation: expect.stringContaining("ya tenía horas cargadas manualmente") } });
    expect(vi.mocked(createShiftAlert)).toHaveBeenCalledWith(expect.objectContaining({ employeeId: "employee-1", workShiftId: "shift-open", type: "ACTIVIDAD_SOBRE_CARGA_MANUAL", notify: false, db: mockedPrisma.__tx }));
  });

  // MANUAL_BREAKDOWN_PRECEDENCE.md (punto de corte): la retención queda sólo
  // para filas manuales anteriores a la regla; una fila escrita después
  // (accumulationTrackedAt) o corregida con punto de corte acumula, y lo que
  // la corrección ya contemplaba nunca se vuelve a sumar.
  const tracked = { accumulationTrackedAt: new Date("2026-10-13T09:00:00.000Z"), manualCorrection: null };
  const corrected = (coveredIds: string[]) => ({ accumulationTrackedAt: new Date("2026-10-13T09:00:00.000Z"), manualCorrection: { baselineMinutes: 300, coveredShifts: coveredIds.map((workShiftId) => ({ workShiftId })) } });

  it("carga manual escrita con la regla vigente (ADMIN): la salida acumula sobre ella sin alerta (caso A)", async () => {
    mockedPrisma.__tx.timeEntry.findMany.mockResolvedValue([{ id: "entry-manual", date: day, status: "APROBADO", source: "ADMIN", actualMinutes: 240, totalMinutes: 240, observation: null, ...tracked }]);

    await close();

    expect(vi.mocked(createShiftAlert)).not.toHaveBeenCalled();
    expect(mockedPrisma.__tx.workShift.update).not.toHaveBeenCalled();
    expect(mockedPrisma.__tx.timeEntry.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "entry-manual" }, data: expect.objectContaining({ totalMinutes: 642, actualMinutes: 642 }) }));
  });

  it("corrección que no contempla esta jornada (posterior): se suma sobre el valor corregido (caso B)", async () => {
    mockedPrisma.__tx.timeEntry.findMany.mockResolvedValue([{ id: "entry-manual", date: day, status: "APROBADO", source: "ADMIN", actualMinutes: 300, totalMinutes: 300, observation: null, ...corrected(["shift-earlier"]) }]);

    await close();

    expect(vi.mocked(createShiftAlert)).not.toHaveBeenCalled();
    expect(mockedPrisma.__tx.timeEntry.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "entry-manual" }, data: expect.objectContaining({ totalMinutes: 702 }) }));
  });

  it("corrección que ya contemplaba esta jornada (estaba abierta al corregir): tramos como evidencia, la fila no cambia y no hay alerta", async () => {
    mockedPrisma.__tx.timeEntry.findMany.mockResolvedValue([{ id: "entry-manual", date: day, status: "APROBADO", source: "ADMIN", actualMinutes: 300, totalMinutes: 300, observation: null, ...corrected(["shift-open"]) }]);

    await close();

    expect(mockedPrisma.__tx.timeSegment.create).toHaveBeenCalledTimes(1);
    expect(mockedPrisma.__tx.timeEntry.update).not.toHaveBeenCalled();
    expect(mockedPrisma.__tx.timeEntry.create).not.toHaveBeenCalled();
    expect(mockedPrisma.__tx.workShift.update).not.toHaveBeenCalled();
    expect(vi.mocked(createShiftAlert)).not.toHaveBeenCalled();
  });

  it("toma el lock persona+día de las fechas candidatas antes de leer las filas del día", async () => {
    mockedPrisma.__tx.timeEntry.findMany.mockResolvedValue([]);

    await close();

    const lockCall = mockedPrisma.__tx.$executeRaw.mock.calls.find((call) => String(call[0]).includes("pg_advisory_xact_lock(hashtextextended"));
    expect(lockCall).toBeDefined();
    expect(lockCall![1]).toEqual(["employee-day:employee-1:2026-10-12", "employee-day:employee-1:2026-10-13", "employee-day:employee-1:2026-10-14"]);
    const lockOrder = mockedPrisma.__tx.$executeRaw.mock.invocationCallOrder[mockedPrisma.__tx.$executeRaw.mock.calls.indexOf(lockCall!)]!;
    expect(lockOrder).toBeLessThan(mockedPrisma.__tx.timeEntry.findMany.mock.invocationCallOrder[0]!);
    // Sin horas manuales: la fichada carga sus horas como siempre, sin alerta.
    expect(mockedPrisma.__tx.timeEntry.create).toHaveBeenCalledTimes(1);
    expect(vi.mocked(createShiftAlert)).not.toHaveBeenCalled();
  });

  it("una fila automática del mismo día (otra jornada fichada) se sigue acumulando, sin revisión", async () => {
    mockedPrisma.__tx.timeEntry.findMany.mockResolvedValue([{ id: "entry-kiosk", date: day, status: "APROBADO", source: "KIOSK", actualMinutes: 60, totalMinutes: 60, observation: null }]);

    await close();

    expect(mockedPrisma.__tx.timeEntry.update).toHaveBeenCalledWith({ where: { id: "entry-kiosk" }, data: expect.objectContaining({ totalMinutes: 462 }), select: { id: true } });
    expect(mockedPrisma.__tx.workShift.update).not.toHaveBeenCalled();
    expect(vi.mocked(createShiftAlert)).not.toHaveBeenCalled();
  });
});

describe("duplicateTimeEntryError", () => {
  it("si la fila existente la fijó el fichador, explica que hay que corregir esa carga; si no, el duplicado de siempre", () => {
    expect(duplicateTimeEntryError("KIOSK")).toMatchObject({ statusCode: 409, code: "TIME_ENTRY_CLOCK_HOURS_EXIST" });
    expect(duplicateTimeEntryError(null)).toMatchObject({ statusCode: 409, code: "TIME_ENTRY_DUPLICATED" });
    expect(duplicateTimeEntryError("ADMIN")).toMatchObject({ statusCode: 409, code: "TIME_ENTRY_DUPLICATED" });
  });
});

describe("F7.1 — failClockPunchAttempt persiste sólo metadata pública", () => {
  it("con retryAfterSeconds lo guarda en response bajo `error`", async () => {
    await timeEntriesRepository.failClockPunchAttempt("req-1", { code: "CLOCK_PUNCH_COOLDOWN", message: "m", httpStatus: 409, retryAfterSeconds: 42 });
    expect(mockedPrisma.clockPunchAttempt.updateMany).toHaveBeenCalledWith({
      where: { requestId: "req-1", status: "PROCESSING" },
      data: { status: "FAILED", errorCode: "CLOCK_PUNCH_COOLDOWN", errorMessage: "m", httpStatus: 409, completedAt: expect.any(Date), response: { error: { retryAfterSeconds: 42 } } },
    });
  });

  it("sin retryAfterSeconds (o inválido) no toca response", async () => {
    await timeEntriesRepository.failClockPunchAttempt("req-2", { code: "CLOCK_ALREADY_OPEN", message: "m", httpStatus: 409 });
    await timeEntriesRepository.failClockPunchAttempt("req-3", { code: "X", message: "m", httpStatus: 409, retryAfterSeconds: Number.NaN });
    for (const [call] of mockedPrisma.clockPunchAttempt.updateMany.mock.calls) expect(call.data).not.toHaveProperty("response");
  });
});

// F11.1 (docs/decisions/FICHADOR_STANDALONE_PWA_PLAN.md §30.15). La atomicidad
// real (rollback de fichada, auditoría e intento) está probada contra
// PostgreSQL en clock/clock.integration.test.ts.
describe("F11.1 — estados del intento de fichada", () => {
  const key = { requestId: "req-1", deviceId: "device-1", employeeId: "employee-1", punchType: "INGRESO" as const };

  it("failClockPunchAttempt sólo pasa a FAILED un PROCESSING (nunca pisa un COMPLETED) y devuelve el intento como quedó", async () => {
    mockedPrisma.clockPunchAttempt.updateMany.mockResolvedValueOnce({ count: 0 });
    mockedPrisma.clockPunchAttempt.findUnique.mockResolvedValueOnce({ requestId: "req-1", status: "COMPLETED" });

    const current = await timeEntriesRepository.failClockPunchAttempt("req-1", { code: "CLOCK_TEMPORARY_FAILURE", message: "m", httpStatus: 503 });

    expect(mockedPrisma.clockPunchAttempt.updateMany.mock.calls[0]![0].where).toEqual({ requestId: "req-1", status: "PROCESSING" });
    expect(mockedPrisma.clockPunchAttempt.update).not.toHaveBeenCalled();
    expect(current).toEqual({ requestId: "req-1", status: "COMPLETED" });
  });

  it("completeClockPunchAttempt escribe en la transacción recibida, sólo desde PROCESSING y con la clave completa", async () => {
    const db = { clockPunchAttempt: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) } };

    await timeEntriesRepository.completeClockPunchAttempt(key, { workShift: { id: "shift-1" } }, db as never);

    expect(db.clockPunchAttempt.updateMany).toHaveBeenCalledWith({
      where: { ...key, status: "PROCESSING" },
      data: { status: "COMPLETED", response: { workShift: { id: "shift-1" } }, completedAt: expect.any(Date), errorCode: null, errorMessage: null, httpStatus: 200 },
    });
    expect(mockedPrisma.clockPunchAttempt.updateMany).not.toHaveBeenCalled();
  });

  it("completeClockPunchAttempt lanza si el intento ya no está PROCESSING (vencido, de otro dispositivo, otro tipo): la fichada se revierte", async () => {
    const db = { clockPunchAttempt: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) } };
    await expect(timeEntriesRepository.completeClockPunchAttempt(key, {}, db as never)).rejects.toBeInstanceOf(ClockPunchAttemptNotProcessing);
  });

  it("createOpenWorkShift corre la auditoría y después la confirmación del intento, en su transacción y con la jornada creada", async () => {
    const created = { id: "shift-new", startAt: new Date("2026-10-15T11:00:00.000Z") };
    mockedPrisma.__tx.attendancePunch.create.mockResolvedValue({ id: "punch-1" });
    mockedPrisma.__tx.workShift.create.mockResolvedValue(created);
    const audit = vi.fn().mockResolvedValue(undefined);
    const completeAttempt = vi.fn().mockResolvedValue(undefined);

    await expect(timeEntriesRepository.createOpenWorkShift({ employeeId: "employee-1", source: "KIOSK" as never, startAt: created.startAt, audit, completeAttempt })).resolves.toBe(created);

    expect(audit).toHaveBeenCalledWith(mockedPrisma.__tx, created);
    expect(completeAttempt).toHaveBeenCalledWith(mockedPrisma.__tx, created);
    expect(audit.mock.invocationCallOrder[0]!).toBeLessThan(completeAttempt.mock.invocationCallOrder[0]!);
  });

  it("si la confirmación del intento falla, createOpenWorkShift propaga el error (la transacción no se confirma)", async () => {
    mockedPrisma.__tx.attendancePunch.create.mockResolvedValue({ id: "punch-1" });
    mockedPrisma.__tx.workShift.create.mockResolvedValue({ id: "shift-new" });

    await expect(timeEntriesRepository.createOpenWorkShift({ employeeId: "employee-1", source: "KIOSK" as never, startAt: new Date(), completeAttempt: () => Promise.reject(new ClockPunchAttemptNotProcessing("req-1")) })).rejects.toBeInstanceOf(ClockPunchAttemptNotProcessing);
  });
});

// F12-PERF-3 (docs/decisions/F12_PERF_3_4.md): la evidencia (StorageFile +
// archive job) se escribe con la MISMA tx que la fichada, después del guard del
// cooldown y antes del AttendancePunch, que la referencia. PERF-5A: el writer
// recibe el id que va a tener el punch, así el StorageFile nace vinculado y no
// hace falta un UPDATE posterior.
// El rollback real contra PostgreSQL está en clock/clock.integration.test.ts.
describe("F12-PERF-3 — evidencia preparada dentro de la transacción de la fichada", () => {
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  const windowStart = new Date("2026-10-15T16:00:00.000Z");
  const day = new Date("2026-10-15T00:00:00.000Z");
  const evidence = { photoFileId: "file-1", photoStoragePath: "attendance/2026/10/device-1/req-1.jpg", faceDetected: true, faceValidationStatus: "VALID" as const, deviceId: "device-1", rawPayload: {} };

  beforeEach(() => {
    mockedPrisma.__tx.$queryRaw.mockResolvedValue([{ locked: true }]);
    mockedPrisma.__tx.attendancePunch.findFirst.mockResolvedValue(null);
    mockedPrisma.__tx.storageFile.update.mockResolvedValue({});
  });

  it("ingreso: corre el writer con la tx después del cooldown y antes del punch, que lleva el photoFileId y queda vinculado", async () => {
    mockedPrisma.__tx.attendancePunch.create.mockResolvedValue({ id: "punch-1" });
    mockedPrisma.__tx.workShift.create.mockResolvedValue({ id: "shift-new" });
    const prepareEvidence = vi.fn().mockResolvedValue(evidence);

    await timeEntriesRepository.createOpenWorkShift({ employeeId: "employee-1", source: "KIOSK" as never, startAt: new Date("2026-10-15T16:01:00.000Z"), prepareEvidence, cooldown: { windowStart } });

    expect(prepareEvidence).toHaveBeenCalledWith(mockedPrisma.__tx, expect.stringMatching(UUID));
    const punchId = prepareEvidence.mock.calls[0]![1];
    expect(mockedPrisma.__tx.$queryRaw.mock.invocationCallOrder[0]!).toBeLessThan(prepareEvidence.mock.invocationCallOrder[0]!);
    expect(prepareEvidence.mock.invocationCallOrder[0]!).toBeLessThan(mockedPrisma.__tx.attendancePunch.create.mock.invocationCallOrder[0]!);
    expect(mockedPrisma.__tx.attendancePunch.create).toHaveBeenCalledWith({ data: expect.objectContaining({ id: punchId, type: "INGRESO", photoFileId: "file-1", photoStoragePath: evidence.photoStoragePath, deviceId: "device-1" }) });
    expect(mockedPrisma.__tx.storageFile.update).not.toHaveBeenCalled();
  });

  it("salida: el punch de SALIDA lleva la evidencia de la tx y queda vinculado", async () => {
    mockedPrisma.__tx.workShift.updateManyAndReturn.mockResolvedValue([{ id: "shift-open" }]);
    mockedPrisma.__tx.attendancePunch.create.mockResolvedValue({ id: "punch-out" });
    const prepareEvidence = vi.fn().mockResolvedValue(evidence);

    await timeEntriesRepository.closeOpenWorkShift({
      workShiftId: "shift-open", employeeId: "employee-1", normalHourConceptId: "concept-normal", normalHourConceptName: "Hora normal",
      source: "KIOSK" as never, endAt: new Date("2026-10-15T17:00:00.000Z"), totalMinutes: 60,
      segments: [{ date: day, startAt: new Date("2026-10-15T16:00:00.000Z"), endAt: new Date("2026-10-15T17:00:00.000Z"), minutes: 60, hours: 1, hourConceptId: "concept-normal", hourConceptName: "Hora normal" }],
      prepareEvidence, cooldown: { windowStart },
    });

    expect(prepareEvidence).toHaveBeenCalledWith(mockedPrisma.__tx, expect.stringMatching(UUID));
    expect(mockedPrisma.__tx.attendancePunch.create).toHaveBeenCalledWith({ data: expect.objectContaining({ id: prepareEvidence.mock.calls[0]![1], type: "SALIDA", photoFileId: "file-1" }) });
    expect(mockedPrisma.__tx.storageFile.update).not.toHaveBeenCalled();
  });

  it("rollover: el writer corre antes de leer o reclamar la jornada anterior y el ingreso nuevo queda vinculado", async () => {
    mockedPrisma.__tx.workShift.findFirst.mockResolvedValue({ id: "shift-prev", startAt: new Date("2026-10-14T10:00:00.000Z"), source: "KIOSK", hourConcept: { id: "concept-normal", name: "Hora normal" } });
    mockedPrisma.__tx.workShift.updateMany.mockResolvedValue({ count: 1 });
    mockedPrisma.__tx.timeEntry.create.mockResolvedValue({});
    mockedPrisma.__tx.attendancePunch.create.mockResolvedValue({ id: "punch-in" });
    mockedPrisma.__tx.workShift.create.mockResolvedValue({ id: "shift-new" });
    const prepareEvidence = vi.fn().mockResolvedValue(evidence);

    await timeEntriesRepository.rolloverExpiredOpenWorkShift({ openWorkShiftId: "shift-prev", employeeId: "employee-1", source: "KIOSK" as never, startAt: new Date("2026-10-15T16:01:00.000Z"), missingOutObservation: "x", prepareEvidence });

    expect(prepareEvidence.mock.invocationCallOrder[0]!).toBeLessThan(mockedPrisma.__tx.workShift.findFirst.mock.invocationCallOrder[0]!);
    expect(mockedPrisma.__tx.attendancePunch.create).toHaveBeenCalledWith({ data: expect.objectContaining({ id: prepareEvidence.mock.calls[0]![1], type: "INGRESO", photoFileId: "file-1" }) });
    expect(mockedPrisma.__tx.storageFile.update).not.toHaveBeenCalled();
  });

  it("si el writer falla, la fichada no se escribe y el error se propaga (la transacción se revierte)", async () => {
    const prepareEvidence = vi.fn().mockRejectedValue(new Error("storage file insert failed"));

    await expect(timeEntriesRepository.createOpenWorkShift({ employeeId: "employee-1", source: "KIOSK" as never, startAt: new Date(), prepareEvidence })).rejects.toThrow("storage file insert failed");

    expect(mockedPrisma.__tx.attendancePunch.create).not.toHaveBeenCalled();
    expect(mockedPrisma.__tx.workShift.create).not.toHaveBeenCalled();
  });

  it("evidencia preexistente pasada como punchEvidence (sin writer) se sigue vinculando con un UPDATE", async () => {
    mockedPrisma.__tx.attendancePunch.create.mockResolvedValue({ id: "punch-legacy" });
    mockedPrisma.__tx.workShift.create.mockResolvedValue({ id: "shift-new" });

    await timeEntriesRepository.createOpenWorkShift({ employeeId: "employee-1", source: "ADMIN" as never, startAt: new Date(), punchEvidence: evidence });

    expect(mockedPrisma.__tx.storageFile.update).toHaveBeenCalledWith({ where: { id: "file-1" }, data: { attendancePunchId: "punch-legacy" } });
  });

  it("una fichada sin StorageFile (carga administrativa) no toca StorageFile", async () => {
    mockedPrisma.__tx.attendancePunch.create.mockResolvedValue({ id: "punch-1" });
    mockedPrisma.__tx.workShift.create.mockResolvedValue({ id: "shift-new" });

    await timeEntriesRepository.createOpenWorkShift({ employeeId: "employee-1", source: "ADMIN" as never, startAt: new Date(), punchEvidence: { deviceId: null } });

    expect(mockedPrisma.__tx.storageFile.update).not.toHaveBeenCalled();
  });
});

// PERF-5A (docs/decisions/F12_PERF_5.md): menos sentencias en el cierre del fichador, mismas escrituras.
describe("PERF-5A — closeOpenWorkShift sin lecturas redundantes", () => {
  const day = new Date("2026-10-13T00:00:00.000Z");
  const baseSegment = { date: day, startAt: new Date("2026-10-13T11:00:00.000Z"), endAt: new Date("2026-10-13T13:00:00.000Z"), minutes: 120, hours: 2, hourConceptId: "concept-night", hourConceptName: "Nocturna" };
  const close = (overrides: Record<string, unknown> = {}) => timeEntriesRepository.closeOpenWorkShift({
    workShiftId: "shift-open", employeeId: "employee-1", normalHourConceptId: "concept-normal", normalHourConceptName: "Hora normal",
    source: "KIOSK" as never, endAt: baseSegment.endAt, totalMinutes: 120, segments: [{ ...baseSegment, hourConceptKind: "NOCTURNA" as never }], ...overrides,
  });

  beforeEach(() => {
    mockedPrisma.__tx.workShift.updateManyAndReturn.mockResolvedValue([{ id: "shift-open", source: "KIOSK" }]);
    mockedPrisma.__tx.attendancePunch.create.mockResolvedValue({ id: "punch-out" });
  });

  it("con el kind de cada tramo ya resuelto no lee HourConcept y marca isNight igual", async () => {
    await close();

    expect(mockedPrisma.hourConcept.findMany).not.toHaveBeenCalled();
    expect(mockedPrisma.__tx.timeSegment.create.mock.calls[0]![0].data).toMatchObject({ hourConceptId: "concept-night", isNight: true });
  });

  it("si algún tramo no trae el kind, lo sigue leyendo de HourConcept (cierre manual y otros llamadores)", async () => {
    mockedPrisma.hourConcept.findMany.mockResolvedValueOnce([{ id: "concept-night", kind: "NOCTURNA" }]);

    await close({ segments: [baseSegment] });

    expect(mockedPrisma.hourConcept.findMany).toHaveBeenCalledWith({ where: { id: { in: ["concept-night"] } }, select: { id: true, kind: true } });
    expect(mockedPrisma.__tx.timeSegment.create.mock.calls[0]![0].data).toMatchObject({ isNight: true });
  });

  it("returnEntries=false escribe el mismo TimeEntry sin releerlo con su include ni devolverlo", async () => {
    const result = await close({ returnEntries: false });

    const call = mockedPrisma.__tx.timeEntry.create.mock.calls[0]![0];
    expect(call).toMatchObject({ select: { id: true }, data: { employeeId: "employee-1", hourConceptId: "concept-normal", totalMinutes: 120, actualMinutes: 120, status: "APROBADO", source: "KIOSK" } });
    expect(call).not.toHaveProperty("include");
    expect(result.entries).toEqual([]);
  });

  it("por defecto (cierre manual) sigue devolviendo cada TimeEntry con su include", async () => {
    const result = await close();

    expect(mockedPrisma.__tx.timeEntry.create.mock.calls[0]![0]).toHaveProperty("include");
    expect(result.entries).toHaveLength(1);
  });

  it("PERF-5C: un único claim condicionado a ABIERTA asigna el endPunchId de la salida recién insertada y devuelve la jornada", async () => {
    await close();

    const [claim] = mockedPrisma.__tx.workShift.updateManyAndReturn.mock.calls[0]!;
    expect(claim.where).toEqual({ id: "shift-open", employeeId: "employee-1", status: "ABIERTO", endAt: null });
    // endPunchId es el id que devolvió el insert de la salida (el mock responde "punch-out").
    expect(claim.data).toMatchObject({ status: "PROCESADO", endAt: baseSegment.endAt, totalMinutes: 120, endPunchId: "punch-out" });
    expect(mockedPrisma.__tx.attendancePunch.create.mock.invocationCallOrder[0]!).toBeLessThan(mockedPrisma.__tx.workShift.updateManyAndReturn.mock.invocationCallOrder[0]!);
    expect(mockedPrisma.__tx.workShift.updateMany).not.toHaveBeenCalled();
    expect(mockedPrisma.__tx.workShift.update).not.toHaveBeenCalled();
  });

  it("los TimeEntry existentes del día se leen sólo con los campos del acumulado", async () => {
    await close();

    const [findManyArgs] = mockedPrisma.__tx.timeEntry.findMany.mock.calls[0]!;
    expect(findManyArgs).toMatchObject({ select: { id: true, date: true, status: true, actualMinutes: true, totalMinutes: true, observation: true } });
    expect(findManyArgs).not.toHaveProperty("include");
  });
});

describe("rolloverExpiredOpenWorkShift — regresión de atribución de día/período (Etapa 2)", () => {
  it("la jornada anterior que arrancó a las 23:30 hora Argentina se atribuye a agosto/día 14, no a septiembre/día 1 en UTC", async () => {
    // 2026-08-14 23:30 ART = 2026-08-15 02:30 UTC.
    const previousStartAt = new Date("2026-08-15T02:30:00.000Z");

    mockedPrisma.__tx.workShift.findFirst.mockResolvedValue({
      id: "shift-prev",
      startAt: previousStartAt,
      source: "PORTAL_DNI",
      hourConcept: { id: "concept-1", name: "Normal" },
    });
    mockedPrisma.__tx.workShift.updateMany.mockResolvedValue({ count: 1 });
    mockedPrisma.__tx.timeEntry.create.mockResolvedValue({});
    mockedPrisma.__tx.attendancePunch.create.mockResolvedValue({ id: "punch-1" });
    mockedPrisma.__tx.workShift.create.mockResolvedValue({ id: "shift-new" });

    await timeEntriesRepository.rolloverExpiredOpenWorkShift({
      openWorkShiftId: "shift-prev",
      employeeId: "employee-1",
      source: "PORTAL_DNI" as never,
      startAt: new Date("2026-08-15T10:00:00.000Z"),
      missingOutObservation: "Olvido de salida.",
    });

    expect(mockedPrisma.__tx.timeEntry.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ date: new Date("2026-08-14T00:00:00.000Z"), period: "2026-08", day: 14 }),
      }),
    );
  });

  it("I1 cambio de mes: la jornada anterior del 31/08 23:30 ART queda el 31/08 en agosto aunque el nuevo ingreso sea en septiembre", async () => {
    mockedPrisma.__tx.workShift.findFirst.mockResolvedValue({
      id: "shift-prev",
      startAt: new Date("2026-09-01T02:30:00.000Z"),
      source: "KIOSK",
      hourConcept: { id: "concept-1", name: "Normal" },
    });
    mockedPrisma.__tx.workShift.updateMany.mockResolvedValue({ count: 1 });
    mockedPrisma.__tx.timeEntry.create.mockResolvedValue({});
    mockedPrisma.__tx.attendancePunch.create.mockResolvedValue({ id: "punch-1" });
    mockedPrisma.__tx.workShift.create.mockResolvedValue({ id: "shift-new" });

    await timeEntriesRepository.rolloverExpiredOpenWorkShift({
      openWorkShiftId: "shift-prev",
      employeeId: "employee-1",
      source: "KIOSK" as never,
      startAt: new Date("2026-09-02T10:00:00.000Z"),
      missingOutObservation: "Olvido de salida.",
    });

    expect(mockedPrisma.__tx.timeEntry.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ date: new Date("2026-08-31T00:00:00.000Z"), period: "2026-08", day: 31, workShiftId: "shift-prev" }),
      }),
    );
  });

  it("resuelve la alerta POSIBLE_OLVIDO_SALIDA de la jornada vieja que quedó marcada FALTA_SALIDA (Etapa 10B, hallazgo 10A §11.2)", async () => {
    mockedPrisma.__tx.workShift.findFirst.mockResolvedValue({
      id: "shift-prev",
      startAt: new Date("2026-08-15T02:30:00.000Z"),
      source: "PORTAL_DNI",
      hourConcept: { id: "concept-1", name: "Normal" },
    });
    mockedPrisma.__tx.workShift.updateMany.mockResolvedValue({ count: 1 });
    mockedPrisma.__tx.timeEntry.create.mockResolvedValue({});
    mockedPrisma.__tx.attendancePunch.create.mockResolvedValue({ id: "punch-1" });
    mockedPrisma.__tx.workShift.create.mockResolvedValue({ id: "shift-new" });

    await timeEntriesRepository.rolloverExpiredOpenWorkShift({
      openWorkShiftId: "shift-prev",
      employeeId: "employee-1",
      source: "PORTAL_DNI" as never,
      startAt: new Date("2026-08-15T10:00:00.000Z"),
      missingOutObservation: "Olvido de salida.",
    });

    expect(mockedResolveOpenShiftOverflowAlert).toHaveBeenCalledWith("shift-prev", expect.any(String));
  });
});

// R1.1 (docs/decisions/SHIFT_ROTATION_AUDIT_PLAN.md §25.1): qué guarda HOY el
// cierre técnico de una jornada sin salida (Juanjo ficha un sábado y no
// registra la salida; José olvida la salida de un bloque). Requisito vigente
// que estos tests congelan: nunca se inventa una salida real (sin endAt ni
// endPunchId); la jornada queda en FALTA_SALIDA con 0 h para revisión.
describe("R1.1-C — cierre técnico sin salida: qué se guarda", () => {
  const SATURDAY_0700 = new Date("2026-11-07T07:00:00.000-03:00");
  const after = (minutes: number) => new Date(SATURDAY_0700.getTime() + minutes * 60_000);
  const openShift = (extra: Record<string, unknown> = {}) => ({
    id: "shift-sat",
    employeeId: "employee-juanjo",
    startAt: SATURDAY_0700,
    maxAllowedMinutes: 1200,
    source: "KIOSK",
    hourConcept: { id: "concept-normal", name: "Hora normal" },
    ...extra,
  });

  beforeEach(() => {
    mockedPrisma.employeeWorkRegime.findFirst.mockResolvedValue(null);
    mockedPrisma.__tx.workShift.updateMany.mockResolvedValue({ count: 1 });
    mockedPrisma.__tx.timeEntry.create.mockResolvedValue({});
  });

  it("expireOpenWorkShifts: FALTA_SALIDA con 0 h y closedAt = momento del cierre; NO escribe endAt, endPunchId ni reviewStatus", async () => {
    mockedPrisma.workShift.findMany.mockResolvedValue([openShift()]);
    const now = after(1201);

    const result = await timeEntriesRepository.expireOpenWorkShifts(now);

    expect(result.count).toBe(1);
    const update = mockedPrisma.__tx.workShift.updateMany.mock.calls[0]![0] as { where: Record<string, unknown>; data: Record<string, unknown> };
    expect(update.where).toEqual({ id: "shift-sat", status: "ABIERTO", endAt: null });
    expect(update.data).toEqual({
      status: "FALTA_SALIDA",
      totalMinutes: 0,
      hourConceptId: "concept-normal",
      hourConceptName: "Hora normal",
      observation: "0 h — Falta registrar la salida. La jornada venció y requiere revisión del encargado.",
      closedAt: now,
    });
    expect(Object.keys(update.data)).not.toEqual(expect.arrayContaining(["endAt"]));
    expect(Object.keys(update.data)).not.toEqual(expect.arrayContaining(["endPunchId"]));
    expect(Object.keys(update.data)).not.toEqual(expect.arrayContaining(["reviewStatus"]));
  });

  it("expireOpenWorkShifts: un único TimeEntry de 0 h APROBADO con el source de la jornada; sin tramos (TimeSegment)", async () => {
    mockedPrisma.workShift.findMany.mockResolvedValue([openShift()]);

    await timeEntriesRepository.expireOpenWorkShifts(after(1201));

    expect(mockedPrisma.__tx.timeEntry.create).toHaveBeenCalledTimes(1);
    expect(mockedPrisma.__tx.timeEntry.create.mock.calls[0]![0]).toMatchObject({
      data: { employeeId: "employee-juanjo", workShiftId: "shift-sat", hours: 0, totalMinutes: 0, status: "APROBADO", source: "KIOSK", segmentStartAt: SATURDAY_0700, period: "2026-11", day: 7 },
    });
    expect(mockedPrisma.__tx.timeSegment.create).not.toHaveBeenCalled();
  });

  it("expireOpenWorkShifts respeta `maxAllowedMinutes` de la jornada: 720 → no vence a los 720 min, vence a los 721", async () => {
    mockedPrisma.workShift.findMany.mockResolvedValue([openShift({ maxAllowedMinutes: 720 })]);

    expect((await timeEntriesRepository.expireOpenWorkShifts(after(720))).count).toBe(0);
    expect(mockedPrisma.__tx.workShift.updateMany).not.toHaveBeenCalled();
    expect((await timeEntriesRepository.expireOpenWorkShifts(after(721))).count).toBe(1);
  });

  it("COMPORTAMIENTO ACTUAL: sin concepto de hora resoluble (ni en la jornada ni NORMAL del legajo), la jornada vencida no se cierra y queda ABIERTA", async () => {
    mockedPrisma.workShift.findMany.mockResolvedValue([openShift({ hourConcept: null })]);
    mockedPrisma.employeeHourConcept.findFirst.mockResolvedValue(null);

    const result = await timeEntriesRepository.expireOpenWorkShifts(after(1201));

    expect(result.count).toBe(0);
    expect(mockedPrisma.__tx.workShift.updateMany).not.toHaveBeenCalled();
    expect(mockedPrisma.__tx.timeEntry.create).not.toHaveBeenCalled();
  });

  it("COMPORTAMIENTO ACTUAL: el rollover deja la jornada vieja en FALTA_SALIDA sólo con estado + observación (sin endAt, closedAt ni totalMinutes) y le crea su TimeEntry de 0 h", async () => {
    mockedPrisma.__tx.workShift.findFirst.mockResolvedValue({ id: "shift-0700", startAt: new Date("2026-11-06T07:00:00.000-03:00"), source: "KIOSK", hourConcept: { id: "concept-normal", name: "Hora normal" } });
    mockedPrisma.__tx.attendancePunch.create.mockResolvedValue({ id: "punch-new" });
    mockedPrisma.__tx.workShift.create.mockResolvedValue({ id: "shift-new" });

    await timeEntriesRepository.rolloverExpiredOpenWorkShift({
      openWorkShiftId: "shift-0700",
      employeeId: "employee-jose",
      source: "KIOSK" as never,
      startAt: new Date("2026-11-07T04:01:00.000-03:00"),
      missingOutObservation: "Olvido de salida.",
    });

    const claim = mockedPrisma.__tx.workShift.updateMany.mock.calls.map((call) => call[0] as { where: { id: string }; data: Record<string, unknown> }).find((call) => call.where.id === "shift-0700")!;
    expect(claim.data).toEqual({ status: "FALTA_SALIDA", observation: "Olvido de salida." });
    expect(mockedPrisma.__tx.timeEntry.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ workShiftId: "shift-0700", hours: 0, totalMinutes: 0 }) }));
  });
});

// docs/decisions/WORKED_TIME_ACCOUNTING_MODEL.md: "Horas contables" = total
// trabajado = Horas base + conceptos ADDITIVE_TO_WORKED_TOTAL (nunca WITHIN_BASE).
describe("summary — horas contables = total trabajado (base + horas adicionales)", () => {
  const employeeAccessWhere = { costCenterId: { in: ["cc-1"] } };

  beforeEach(() => {
    mockedPrisma.employee.count.mockResolvedValueOnce(10).mockResolvedValueOnce(7).mockResolvedValueOnce(3);
    mockedPrisma.timeEntry.groupBy.mockResolvedValue([]);
    mockedPrisma.timeEntry.aggregate.mockResolvedValue({ _sum: { hours: { toString: () => "56" } } });
    mockedPrisma.hourConceptBreakdown.groupBy.mockResolvedValue([
      { employeeId: "emp-1", date: new Date("2026-08-10T00:00:00.000Z"), day: 10, hourConceptId: "colectivo", source: "AUTOMATIC", _sum: { minutes: 90 } },
    ]);
  });

  it("base: aggregate de TimeEntry filtrado por hourConcept.systemRole = NORMAL_BASE", async () => {
    await timeEntriesRepository.summary("2026-08", employeeAccessWhere);

    expect(mockedPrisma.timeEntry.aggregate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ hourConcept: { systemRole: "NORMAL_BASE" } }),
      }),
    );
  });

  it("adicionales: sólo conceptos ADDITIVE_TO_WORKED_TOTAL, sin RECHAZADO, con el scope del usuario", async () => {
    await timeEntriesRepository.summary("2026-08", employeeAccessWhere);

    expect(mockedPrisma.hourConceptBreakdown.groupBy).toHaveBeenCalledWith({
      by: ["employeeId", "date", "day", "hourConceptId", "source", "workShiftId"],
      where: { period: "2026-08", employee: employeeAccessWhere, status: { not: "RECHAZADO" }, hourConcept: { workTreatment: "ADDITIVE_TO_WORKED_TOTAL" } },
      _sum: { minutes: true },
    });
  });

  // MANUAL_BREAKDOWN_PRECEDENCE.md: punto de corte.
  it("corrección con punto de corte: la jornada contemplada no suma; una jornada posterior se acumula encima", async () => {
    const date = new Date("2026-08-10T00:00:00.000Z");
    mockedPrisma.hourConceptBreakdown.groupBy.mockResolvedValue([
      { employeeId: "emp-1", date, day: 10, hourConceptId: "colectivo", source: "AUTOMATIC", workShiftId: "shift-1", _sum: { minutes: 60 } },
      { employeeId: "emp-1", date, day: 10, hourConceptId: "colectivo", source: "AUTOMATIC", workShiftId: "shift-2", _sum: { minutes: 30 } },
      { employeeId: "emp-1", date, day: 10, hourConceptId: "colectivo", source: "MANUAL", workShiftId: null, _sum: { minutes: 90 } },
    ]);
    mockedPrisma.hourConceptBreakdown.findMany.mockResolvedValue([
      { employeeId: "emp-1", date, day: 10, hourConceptId: "colectivo", source: "MANUAL", workShiftId: null, manualCorrection: { coveredShifts: [{ workShiftId: "shift-1" }] } },
    ]);
    const result = await timeEntriesRepository.summary("2026-08", employeeAccessWhere);
    // 56 h base + corrección 90 min + jornada posterior 30 min (la de 60 min
    // ya está contemplada en la corrección) = 58 h.
    expect(result.countableHours).toBe(58);
    expect(mockedPrisma.hourConceptBreakdown.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ source: "MANUAL", period: "2026-08" }) }));
  });

  // docs/decisions/MANUAL_BREAKDOWN_PRECEDENCE.md
  it("precedencia manual: una corrección reemplaza al automático de su clave (no se suman)", async () => {
    mockedPrisma.hourConceptBreakdown.groupBy.mockResolvedValue([
      { employeeId: "emp-1", date: new Date("2026-08-10T00:00:00.000Z"), day: 10, hourConceptId: "colectivo", source: "AUTOMATIC", _sum: { minutes: 60 } },
      { employeeId: "emp-1", date: new Date("2026-08-10T00:00:00.000Z"), day: 10, hourConceptId: "colectivo", source: "MANUAL", _sum: { minutes: 90 } },
    ]);
    const result = await timeEntriesRepository.summary("2026-08", employeeAccessWhere);

    expect(result.countableHours).toBe(57.5);
  });

  it("countableHours = base + adicionales (56 h + 90 min = 57.5 h)", async () => {
    const result = await timeEntriesRepository.summary("2026-08", employeeAccessWhere);

    expect(result.countableHours).toBe(57.5);
  });

  // Etapa 14C.2: ver docs/decisions/TIME_ENTRIES_PERFORMANCE_14C2.md — las
  // queries pasaron de `prisma.$transaction([...])` a `Promise.all([...])`.
  it("usa Promise.all (no $transaction) — las consultas son independientes entre sí", async () => {
    await timeEntriesRepository.summary("2026-08", employeeAccessWhere);

    expect(mockedPrisma.$transaction).not.toHaveBeenCalled();
    expect(mockedPrisma.employee.count).toHaveBeenCalledTimes(3);
    // Sin conteo de cargas EN_REVISION: el circuito de aprobación fue retirado.
    expect(mockedPrisma.timeEntry.groupBy).not.toHaveBeenCalled();
    expect(mockedPrisma.timeEntry.aggregate).toHaveBeenCalledTimes(1);
    expect(mockedPrisma.hourConceptBreakdown.groupBy).toHaveBeenCalledTimes(1);
  });

  it("mantiene el mismo cálculo de activeEmployees/coverage/pendingEmployees y ya no informa reviewEmployees", async () => {
    mockedPrisma.employee.count.mockReset();
    mockedPrisma.employee.count.mockResolvedValueOnce(10).mockResolvedValueOnce(4).mockResolvedValueOnce(6);
    const result = await timeEntriesRepository.summary("2026-08", employeeAccessWhere);

    expect(result).toMatchObject({
      activeEmployees: 10,
      employeesWithEntries: 4,
      pendingEmployees: 6,
      coverage: 40,
    });
    expect(result).not.toHaveProperty("reviewEmployees");
  });
});

// Etapa 14G.7: `findMany` (vista "flat"/"Por registro", default de
// GET /time-entries -- usada por la Bandeja de revisión cuando no está
// agrupada por persona) envolvía `findMany`+`count` en
// `prisma.$transaction([...])` (forma array), encontrado durante el mismo
// diagnóstico que `findManyByEmployeeGrouped` (mismo repositorio, mismo
// endpoint). Ahora corre sobre el cliente `prisma` global (Promise.all real).
describe("findMany(view=flat/default) — Etapa 14G.7 (sin $transaction, contrato preservado)", () => {
  const employeeAccessWhere = {};

  beforeEach(() => {
    mockedPrisma.timeEntry.findMany.mockResolvedValue([]);
    mockedPrisma.timeEntry.count.mockResolvedValue(0);
  });

  it("no envuelve las 2 queries en $transaction — corren sobre el cliente prisma global (Promise.all real)", async () => {
    await timeEntriesRepository.findMany({ page: 1, take: 25 } as never, employeeAccessWhere);

    expect(mockedPrisma.$transaction).not.toHaveBeenCalled();
    expect(mockedPrisma.timeEntry.findMany).toHaveBeenCalledTimes(1);
    expect(mockedPrisma.timeEntry.count).toHaveBeenCalledTimes(1);
  });

  it("devuelve [items, total] combinando findMany y count", async () => {
    const items = [{ id: "entry-1" }];
    mockedPrisma.timeEntry.findMany.mockResolvedValue(items);
    mockedPrisma.timeEntry.count.mockResolvedValue(7);

    const result = await timeEntriesRepository.findMany({ page: 1, take: 25 } as never, employeeAccessWhere);

    expect(result).toEqual([items, 7]);
  });

  it("pagina con skip/take derivados de page/take", async () => {
    await timeEntriesRepository.findMany({ page: 3, take: 10 } as never, employeeAccessWhere);

    expect(mockedPrisma.timeEntry.findMany).toHaveBeenCalledWith(expect.objectContaining({ skip: 20, take: 10 }));
  });

  it("ordena por fecha desc, luego por apellido del empleado asc", async () => {
    await timeEntriesRepository.findMany({ page: 1, take: 25 } as never, employeeAccessWhere);

    expect(mockedPrisma.timeEntry.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ orderBy: [{ date: "desc" }, { employee: { lastName: "asc" } }, { id: "asc" }] }),
    );
  });

  it("status/period/search/costCenterId/employeeId/hourConceptId preservados en el where de findMany y de count", async () => {
    const query = { page: 1, take: 25, status: "EN_REVISION", period: "2026-08", search: "ana", costCenterId: "cc-1", employeeId: "employee-1", hourConceptId: "concept-1" } as never;

    await timeEntriesRepository.findMany(query, employeeAccessWhere);

    const findManyWhere = mockedPrisma.timeEntry.findMany.mock.calls[0]![0].where;
    const countWhere = mockedPrisma.timeEntry.count.mock.calls[0]![0].where;
    expect(findManyWhere).toMatchObject({ status: "EN_REVISION", period: "2026-08", employeeId: "employee-1", hourConceptId: "concept-1" });
    expect(countWhere).toEqual(findManyWhere);
  });
});

// Etapa 14G.7: `findManyByEmployeeGrouped` ya no corre dentro de
// `prisma.$transaction(async (tx) => ...)` -- las mismas queries ahora usan
// el cliente `prisma` global (mismo criterio que `findPeriodEmployees` desde
// 14C.2). Estos tests mockean `mockedPrisma.employee`/`timeEntry`/
// `hourConceptBreakdown` directamente (antes, `mockedPrisma.__tx.*`).
describe("findMany(view=byEmployee) — resumen por empleado suma sólo Horas normales (Etapa 6M) + Etapa 14G.7 (sin $transaction)", () => {
  const employeeAccessWhere = {};
  const baseQuery = { view: "byEmployee" as const, page: 1, take: 200 };

  beforeEach(() => {
    mockedPrisma.employee.findMany.mockResolvedValue([
      { id: "employee-1", legajo: "0001", legajoFinnegans: null, cuil: "20-1-1", dni: "1", firstName: "Juan", lastName: "Perez", status: "ACTIVO", sector: null, costCenter: null, position: null, companies: [] },
    ]);
    mockedPrisma.employee.count.mockResolvedValue(1);
  });

  it("no envuelve las queries en $transaction — corren sobre el cliente prisma global (Promise.all real)", async () => {
    mockedPrisma.timeEntry.findMany.mockResolvedValue([]);

    await timeEntriesRepository.findMany(baseQuery, employeeAccessWhere);

    expect(mockedPrisma.$transaction).not.toHaveBeenCalled();
    expect(mockedPrisma.employee.findMany).toHaveBeenCalledTimes(1);
    expect(mockedPrisma.employee.count).toHaveBeenCalledTimes(1);
  });

  it("filtra timeEntry.findMany por hourConcept.systemRole = NORMAL_BASE, excluyendo conceptos adicionales del total", async () => {
    mockedPrisma.timeEntry.findMany.mockResolvedValue([{ employeeId: "employee-1", hours: { toString: () => "8" } }]);

    await timeEntriesRepository.findMany(baseQuery, employeeAccessWhere);

    expect(mockedPrisma.timeEntry.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ hourConcept: { systemRole: "NORMAL_BASE" } }),
      }),
    );
  });

  it("Horas base del resumen = suma de las horas ya filtradas por empleado", async () => {
    mockedPrisma.timeEntry.findMany.mockResolvedValue([
      { employeeId: "employee-1", day: 1, hours: { toString: () => "8" } },
      { employeeId: "employee-1", day: 2, hours: { toString: () => "4" } },
    ]);

    const [items] = (await timeEntriesRepository.findMany(baseQuery, employeeAccessWhere)) as unknown as [Array<{ summary: { accounting: { baseMinutes: number; totalWorkedMinutes: number } } }>, number];

    expect(items[0]!.summary.accounting).toMatchObject({ baseMinutes: 720, totalWorkedMinutes: 720 });
  });

  // docs/decisions/WORKED_TIME_ACCOUNTING_MODEL.md — reemplaza el modelo 11C
  // (8 + 4 Sereno x2 = 24): "Por persona" usa la misma contabilidad que la
  // grilla, el cierre y el export.
  describe("contabilidad por persona (total trabajado y equivalencia para liquidación)", () => {
    const queryWithPeriod = { view: "byEmployee" as const, page: 1, take: 200, period: "2026-08", status: "EN_REVISION" as const };

    it("caso obligatorio — base 8 + Sereno 3 + Colectivo 1 en domingo x2: total trabajado 9, equivalencia 18 (nunca 22 ni 24)", async () => {
      mockedPrisma.timeEntry.findMany.mockResolvedValue([{
        employeeId: "employee-1", day: 27, hours: { toString: () => "8" }, appliedMultiplier: 2,
        timeSegment: { specialHourRuleApplications: [{ wasConflicting: false, doubleHourRule: { name: "Domingo" } }] },
      }]);
      mockedPrisma.hourConceptBreakdown.findMany.mockResolvedValue([
        accountingBreakdown(27, 180, "WITHIN_BASE", 2),
        accountingBreakdown(27, 60, "ADDITIVE_TO_WORKED_TOTAL", 2),
      ]);

      const [items] = (await timeEntriesRepository.findMany(queryWithPeriod, employeeAccessWhere)) as unknown as [
        Array<{ summary: { accounting: Record<string, unknown>; specialHourRuleNames: string[]; specialHourConflict: boolean } }>,
        number,
      ];

      expect(items[0]!.summary.accounting).toMatchObject({
        baseMinutes: 480,
        normalResidualMinutes: 300,
        additiveMinutes: 60,
        totalWorkedMinutes: 540,
        settlement: { normalMinutes: 600, withinBaseMinutes: 360, additiveMinutes: 120, noveltyMinutes: 0, totalMinutes: 1080 },
      });
      expect(items[0]!.summary.accounting).not.toHaveProperty("days");
      expect(items[0]!.summary).toMatchObject({ specialHourRuleNames: ["Domingo"], specialHourConflict: false });
    });

    it("sin ninguna Hora Especial: equivalencia = total trabajado", async () => {
      mockedPrisma.timeEntry.findMany.mockResolvedValue([
        { employeeId: "employee-1", day: 10, hours: { toString: () => "8" }, appliedMultiplier: 1, timeSegment: null },
      ]);
      mockedPrisma.hourConceptBreakdown.findMany.mockResolvedValue([accountingBreakdown(10, 60, "ADDITIVE_TO_WORKED_TOTAL")]);

      const [items] = (await timeEntriesRepository.findMany(queryWithPeriod, employeeAccessWhere)) as unknown as [
        Array<{ summary: { accounting: { totalWorkedMinutes: number; settlement: { totalMinutes: number } } } }>,
        number,
      ];

      expect(items[0]!.summary.accounting.totalWorkedMinutes).toBe(540);
      expect(items[0]!.summary.accounting.settlement.totalMinutes).toBe(540);
    });

    it("desgloses sin RECHAZADO (criterio vigente) con el select de contabilidad", async () => {
      mockedPrisma.timeEntry.findMany.mockResolvedValue([]);
      mockedPrisma.hourConceptBreakdown.findMany.mockResolvedValue([]);

      await timeEntriesRepository.findMany(queryWithPeriod, employeeAccessWhere);

      expect(mockedPrisma.hourConceptBreakdown.findMany).toHaveBeenCalledWith(expect.objectContaining({
        where: expect.objectContaining({ status: { not: "RECHAZADO" } }),
        select: expect.objectContaining({ appliedMultiplier: true, hourConcept: { select: { workTreatment: true } } }),
      }));
    });

    it("conflicto de prioridad (empate): specialHourConflict=true por empleado", async () => {
      mockedPrisma.timeEntry.findMany.mockResolvedValue([{
        employeeId: "employee-1", day: 16, hours: { toString: () => "8" }, appliedMultiplier: 2.5,
        timeSegment: {
          specialHourRuleApplications: [
            { wasConflicting: true, doubleHourRule: { name: "Domingo Odwyer" } },
            { wasConflicting: true, doubleHourRule: { name: "Domingo Pañol" } },
          ],
        },
      }]);
      mockedPrisma.hourConceptBreakdown.findMany.mockResolvedValue([]);

      const [items] = (await timeEntriesRepository.findMany(queryWithPeriod, employeeAccessWhere)) as unknown as [
        Array<{ summary: { specialHourConflict: boolean } }>,
        number,
      ];

      expect(items[0]!.summary.specialHourConflict).toBe(true);
    });

    it("no consulta HourConceptBreakdown si la query no trae period (evita una consulta innecesaria)", async () => {
      mockedPrisma.timeEntry.findMany.mockResolvedValue([]);

      await timeEntriesRepository.findMany({ view: "byEmployee", page: 1, take: 200 }, employeeAccessWhere);

      expect(mockedPrisma.hourConceptBreakdown.findMany).not.toHaveBeenCalled();
    });
  });
});

describe("findPeriodEmployees — total=Normal, adicionales desde HourConceptBreakdown (Etapa 6M)", () => {
  const employeeAccessWhere = {};
  const baseQuery = { period: "2026-08", page: 1, take: 25 };

  beforeEach(() => {
    // Etapa 14C.2: `periodEmployeeSelect` ya no trae sector/position/dni/cuil
    // (recortado — ver docs/decisions/TIME_ENTRIES_PERFORMANCE_14C2.md
    // §1.6-1.7); el objeto mockeado refleja el shape real actual.
    mockedPrisma.employee.findMany.mockResolvedValue([
      { id: "employee-1", legajo: "0001", legajoFinnegans: null, firstName: "Juan", lastName: "Perez", status: "ACTIVO", costCenter: null, companies: [] },
    ]);
    mockedPrisma.employee.count.mockResolvedValue(1);
    mockedPrisma.novelty.findMany.mockResolvedValue([]);
  });

  // Etapa 14C.2 — Parte 7 del pedido, ítems 1-3 y 9.
  describe("Etapa 14C.2 — select liviano, permisos, paginación, sin $transaction", () => {
    beforeEach(() => {
      mockedPrisma.timeEntry.findMany.mockResolvedValue([]);
      mockedPrisma.hourConceptBreakdown.findMany.mockResolvedValue([]);
    });

    it("el select de empleados trae exactamente lo que la grilla necesita, sin sector/position/dni/cuil", async () => {
      await timeEntriesRepository.findPeriodEmployees(baseQuery, employeeAccessWhere);

      const call = mockedPrisma.employee.findMany.mock.calls.at(0)?.[0];
      expect(call.select).toEqual({
        id: true,
        legajo: true,
        legajoFinnegans: true,
        firstName: true,
        lastName: true,
        status: true,
        costCenter: { select: { id: true, name: true, code: true } },
        companies: { select: { isPrimary: true, company: { select: { id: true, name: true, code: true } } } },
      });
    });

    it("mantiene el filtro de permisos por rol (accessWhere) en el where de la DB, no en memoria", async () => {
      const scopedAccessWhere = { costCenterId: { in: ["sec-1"] } };

      await timeEntriesRepository.findPeriodEmployees(baseQuery, scopedAccessWhere);

      const employeeCall = mockedPrisma.employee.findMany.mock.calls.at(0)?.[0];
      const countCall = mockedPrisma.employee.count.mock.calls.at(0)?.[0];
      expect(employeeCall.where.AND[0]).toEqual(scopedAccessWhere);
      expect(countCall.where).toEqual(employeeCall.where);
    });

    it("respeta paginación (skip/take) y acota TimeEntry/HourConceptBreakdown/Novelty exactamente al período pedido", async () => {
      await timeEntriesRepository.findPeriodEmployees({ period: "2026-08", page: 3, take: 10 }, employeeAccessWhere);

      const employeeCall = mockedPrisma.employee.findMany.mock.calls.at(0)?.[0];
      expect(employeeCall.skip).toBe(20);
      expect(employeeCall.take).toBe(10);

      const timeEntryCall = mockedPrisma.timeEntry.findMany.mock.calls.at(0)?.[0];
      expect(timeEntryCall.where.period).toBe("2026-08");
      const breakdownCall = mockedPrisma.hourConceptBreakdown.findMany.mock.calls.at(0)?.[0];
      expect(breakdownCall.where.period).toBe("2026-08");
    });

    it("ya no envuelve las 5 queries en $transaction — corren sobre el cliente prisma global (Promise.all real)", async () => {
      await timeEntriesRepository.findPeriodEmployees(baseQuery, employeeAccessWhere);

      expect(mockedPrisma.$transaction).not.toHaveBeenCalled();
      expect(mockedPrisma.employee.findMany).toHaveBeenCalledTimes(1);
      expect(mockedPrisma.employee.count).toHaveBeenCalledTimes(1);
      expect(mockedPrisma.timeEntry.findMany).toHaveBeenCalledTimes(1);
      expect(mockedPrisma.hourConceptBreakdown.findMany).toHaveBeenCalledTimes(1);
      expect(mockedPrisma.novelty.findMany).toHaveBeenCalledTimes(1);
    });

    it("no dispara las 3 consultas de detalle (TimeEntry/HourConceptBreakdown/Novelty) si la página de empleados vino vacía", async () => {
      mockedPrisma.employee.findMany.mockResolvedValueOnce([]);
      mockedPrisma.employee.count.mockResolvedValueOnce(0);

      await timeEntriesRepository.findPeriodEmployees(baseQuery, employeeAccessWhere);

      expect(mockedPrisma.timeEntry.findMany).not.toHaveBeenCalled();
      expect(mockedPrisma.hourConceptBreakdown.findMany).not.toHaveBeenCalled();
      expect(mockedPrisma.novelty.findMany).not.toHaveBeenCalled();
    });
  });

  function normalEntry(day: number, hours: string, appliedMultiplier = 1, ruleNames: string[] = [], wasConflicting = false, overrides: Record<string, unknown> = {}) {
    return {
      employeeId: "employee-1", day, hours: { toString: () => hours }, status: "APROBADO",
      appliedMultiplier, hourConcept: { systemRole: "NORMAL_BASE" }, workShift: null,
      timeSegment: ruleNames.length ? { specialHourRuleApplications: ruleNames.map((name) => ({ wasConflicting, doubleHourRule: { name } })) } : null,
      ...overrides,
    };
  }

  it("un TimeEntry legacy no-Normal (systemRole distinto de NORMAL_BASE) ni uno BORRADOR inflan las Horas base", async () => {
    mockedPrisma.timeEntry.findMany.mockResolvedValue([
      normalEntry(1, "8"),
      normalEntry(1, "2", 1, [], false, { hourConcept: { systemRole: null } }),
      normalEntry(2, "8", 1, [], false, { status: "BORRADOR" }),
    ]);
    mockedPrisma.hourConceptBreakdown.findMany.mockResolvedValue([]);

    const result = await timeEntriesRepository.findPeriodEmployees(baseQuery, employeeAccessWhere);

    expect(result.items[0]!.summary.accounting).toMatchObject({ baseMinutes: 480, totalWorkedMinutes: 480 });
    expect(result.items[0]!.summary.status).toBe("BORRADOR");
  });

  it("excluye breakdowns RECHAZADO vía el where de hourConceptBreakdown.findMany", async () => {
    mockedPrisma.timeEntry.findMany.mockResolvedValue([]);
    mockedPrisma.hourConceptBreakdown.findMany.mockResolvedValue([]);

    await timeEntriesRepository.findPeriodEmployees(baseQuery, employeeAccessWhere);

    expect(mockedPrisma.hourConceptBreakdown.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ status: { not: "RECHAZADO" } }),
      }),
    );
  });

  it("consulta timeSegment.specialHourRuleApplications filtrado a isWinner=true (nunca las reglas perdedoras)", async () => {
    mockedPrisma.timeEntry.findMany.mockResolvedValue([]);
    mockedPrisma.hourConceptBreakdown.findMany.mockResolvedValue([]);

    await timeEntriesRepository.findPeriodEmployees(baseQuery, employeeAccessWhere);

    expect(mockedPrisma.timeEntry.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.objectContaining({
          appliedMultiplier: true,
          timeSegment: expect.objectContaining({
            select: expect.objectContaining({
              specialHourRuleApplications: expect.objectContaining({ where: { isWinner: true } }),
            }),
          }),
        }),
      }),
    );
  });

  // docs/decisions/WORKED_TIME_ACCOUNTING_MODEL.md — reemplaza los casos
  // 11A.1 (8 + 4 Sereno x2 = 24): la grilla principal lee la misma
  // contabilidad que el detalle, el cierre y el export.
  describe("contabilidad por día y período (modelo de tiempo trabajado)", () => {
    it("día común — base 8 + Sereno 3 + Colectivo 1: Horas normales 5, total trabajado 9", async () => {
      mockedPrisma.timeEntry.findMany.mockResolvedValue([normalEntry(5, "8")]);
      mockedPrisma.hourConceptBreakdown.findMany.mockResolvedValue([accountingBreakdown(5, 180, "WITHIN_BASE"), accountingBreakdown(5, 60, "ADDITIVE_TO_WORKED_TOTAL")]);

      const result = await timeEntriesRepository.findPeriodEmployees(baseQuery, employeeAccessWhere);

      expect(result.items[0]!.summary.accounting.days["5"]).toMatchObject({
        baseMinutes: 480, normalResidualMinutes: 300, withinBaseMinutes: 180, additiveMinutes: 60, totalWorkedMinutes: 540, multiplier: 1,
        settlement: { totalMinutes: 540 },
      });
    });

    it("feriado x2 — base 8 + Sereno 3 + Colectivo 1: real 9, para liquidación 10 + 6 + 2 = 18, regla visible en el día", async () => {
      mockedPrisma.timeEntry.findMany.mockResolvedValue([normalEntry(27, "8", 2, ["Feriado"])]);
      mockedPrisma.hourConceptBreakdown.findMany.mockResolvedValue([accountingBreakdown(27, 180, "WITHIN_BASE", 2), accountingBreakdown(27, 60, "ADDITIVE_TO_WORKED_TOTAL", 2)]);

      const result = await timeEntriesRepository.findPeriodEmployees(baseQuery, employeeAccessWhere);
      const summary = result.items[0]!.summary;

      expect(summary.accounting.totalWorkedMinutes).toBe(540);
      expect(summary.accounting.settlement).toEqual({ normalMinutes: 600, withinBaseMinutes: 360, additiveMinutes: 120, noveltyMinutes: 0, totalMinutes: 1080 });
      expect(summary.accounting.hasSpecialMultiplier).toBe(true);
      expect(summary.dailyBreakdown.find((day) => day.day === 27)).toEqual({
        day: 27,
        novelty: null,
        dayOff: null,
        specialHourRuleNames: ["Feriado"],
        specialHourConflict: false,
        // Etapa 4 de cobertura (aditivo): sin novedades el computable es el trabajo real.
        totalWorkedMinutes: 540,
        noveltyCoveredMinutes: 0,
        computableMinutes: 540,
        novelties: [],
      });
    });

    it("Colectivo de domingo sin Horas base ese día usa su propio multiplicador (ya no queda en x1 por falta de TimeEntry)", async () => {
      mockedPrisma.timeEntry.findMany.mockResolvedValue([]);
      mockedPrisma.hourConceptBreakdown.findMany.mockResolvedValue([accountingBreakdown(20, 120, "ADDITIVE_TO_WORKED_TOTAL", 2)]);

      const result = await timeEntriesRepository.findPeriodEmployees(baseQuery, employeeAccessWhere);

      expect(result.items[0]!.summary.accounting.days["20"]).toMatchObject({ baseMinutes: 0, totalWorkedMinutes: 120, multiplier: 2, settlement: expect.objectContaining({ totalMinutes: 240 }) });
      expect(result.items[0]!.summary.dailyBreakdown.map((day) => day.day)).toEqual([20]);
    });

    it("multiplicador x1.5: base 8 + concepto adicional 2 → equivalencia 15", async () => {
      mockedPrisma.timeEntry.findMany.mockResolvedValue([normalEntry(3, "8", 1.5, ["Feriado 1.5x"])]);
      mockedPrisma.hourConceptBreakdown.findMany.mockResolvedValue([accountingBreakdown(3, 120, "ADDITIVE_TO_WORKED_TOTAL", 1.5)]);

      const result = await timeEntriesRepository.findPeriodEmployees(baseQuery, employeeAccessWhere);

      expect(result.items[0]!.summary.accounting.days["3"]!.settlement.totalMinutes).toBe(900);
    });

    it("conflicto de prioridad (empate): usa el multiplicador ya resuelto por el motor y marca el conflicto", async () => {
      mockedPrisma.timeEntry.findMany.mockResolvedValue([normalEntry(16, "8", 2.5, ["Domingo Odwyer", "Domingo Pañol"], true)]);
      mockedPrisma.hourConceptBreakdown.findMany.mockResolvedValue([accountingBreakdown(16, 240, "WITHIN_BASE", 2.5)]);

      const result = await timeEntriesRepository.findPeriodEmployees(baseQuery, employeeAccessWhere);

      const day = result.items[0]!.summary.dailyBreakdown.find((entry) => entry.day === 16)!;
      expect(day).toMatchObject({ specialHourConflict: true, specialHourRuleNames: ["Domingo Odwyer", "Domingo Pañol"] });
      // normal residual 4 h ×2.5 = 10 h + Sereno 4 h ×2.5 = 10 h → 20 h; real 8 h.
      expect(result.items[0]!.summary.accounting.days["16"]).toMatchObject({ multiplier: 2.5, totalWorkedMinutes: 480, settlement: expect.objectContaining({ totalMinutes: 1200 }) });
    });
  });

  // Marca de novedad de la grilla: un chip por día aunque lo cubran varias;
  // color y tipo sólo si son compartidos, nunca el de la primera por orden.
  describe("novedad del día (color del chip)", () => {
    const august = (day: number) => new Date(Date.UTC(2026, 7, day));
    function coveringNovelty(day: number, noveltyType: { id: string; name: string; uiColor: string }) {
      return { employeeId: "employee-1", fromDate: august(day), toDate: null, noveltyType: { ...noveltyType, allowsDateRange: false } };
    }
    const dayOf = (result: Awaited<ReturnType<typeof timeEntriesRepository.findPeriodEmployees>>, day: number) =>
      result.items[0]!.summary.dailyBreakdown.find((entry) => entry.day === day);

    beforeEach(() => {
      mockedPrisma.timeEntry.findMany.mockResolvedValue([]);
      mockedPrisma.hourConceptBreakdown.findMany.mockResolvedValue([]);
    });

    it("una sola novedad devuelve su uiColor y su tipo", async () => {
      mockedPrisma.novelty.findMany.mockResolvedValueOnce([coveringNovelty(10, { id: "nt-vacaciones", name: "Vacaciones", uiColor: "teal" })]);

      const result = await timeEntriesRepository.findPeriodEmployees(baseQuery, employeeAccessWhere);

      // Etapa 4 de cobertura: toDate nulo es siempre un día, ya no hace falta allowsDateRange.
      expect(mockedPrisma.novelty.findMany.mock.calls.at(0)?.[0].select.noveltyType).toEqual({ select: { id: true, name: true, uiColor: true } });
      expect(dayOf(result, 10)?.novelty).toEqual({ label: "Vacaciones", uiColor: "teal", noveltyTypeId: "nt-vacaciones" });
    });

    it("varias novedades con el mismo color devuelven ese uiColor (sin tipo único)", async () => {
      mockedPrisma.novelty.findMany.mockResolvedValueOnce([
        coveringNovelty(11, { id: "nt-licencia", name: "Licencia", uiColor: "amber" }),
        coveringNovelty(11, { id: "nt-tramite", name: "Trámite", uiColor: "amber" }),
      ]);

      const result = await timeEntriesRepository.findPeriodEmployees(baseQuery, employeeAccessWhere);

      expect(dayOf(result, 11)?.novelty).toEqual({ label: "Licencia, Trámite", uiColor: "amber", noveltyTypeId: null });
    });

    it("varias novedades con colores diferentes devuelven uiColor null, sin importar el orden", async () => {
      const licencia = coveringNovelty(12, { id: "nt-licencia", name: "Licencia", uiColor: "amber" });
      const enfermedad = coveringNovelty(12, { id: "nt-enfermedad", name: "Enfermedad", uiColor: "red" });

      mockedPrisma.novelty.findMany.mockResolvedValueOnce([licencia, enfermedad]);
      const first = await timeEntriesRepository.findPeriodEmployees(baseQuery, employeeAccessWhere);
      mockedPrisma.novelty.findMany.mockResolvedValueOnce([enfermedad, licencia]);
      const reversed = await timeEntriesRepository.findPeriodEmployees(baseQuery, employeeAccessWhere);

      expect(dayOf(first, 12)?.novelty).toEqual({ label: "Licencia, Enfermedad", uiColor: null, noveltyTypeId: null });
      expect(dayOf(reversed, 12)?.novelty).toMatchObject({ uiColor: null, noveltyTypeId: null });
    });

    it("franco + novedad el mismo día: el día trae ambos, el franco no oculta la novedad", async () => {
      mockedPrisma.novelty.findMany.mockResolvedValueOnce([coveringNovelty(14, { id: "nt-vacaciones", name: "Vacaciones", uiColor: "teal" })]);
      mockedPrisma.employeeDayOff.findMany.mockResolvedValueOnce([{ id: "dayoff-14", excludesAutomaticHours: true, employeeId: "employee-1", date: august(14), notes: null }]);
      mockedPrisma.workShift.findMany.mockResolvedValueOnce([]);

      const result = await timeEntriesRepository.findPeriodEmployees(baseQuery, employeeAccessWhere);

      expect(dayOf(result, 14)).toEqual({
        day: 14,
        novelty: { label: "Vacaciones", uiColor: "teal", noveltyTypeId: "nt-vacaciones" },
        dayOff: { source: "MANUAL", notes: null, activityShifts: 0, activityMinutes: 0 },
        specialHourRuleNames: [],
        specialHourConflict: false,
        totalWorkedMinutes: 0,
        noveltyCoveredMinutes: 0,
        computableMinutes: 0,
        novelties: [],
      });
    });
  });

  describe("franco de rotación (descanso de la grilla)", () => {
    const dayOf = (result: Awaited<ReturnType<typeof timeEntriesRepository.findPeriodEmployees>>, day: number) =>
      result.items[0]!.summary.dailyBreakdown.find((entry) => entry.day === day);
    beforeEach(() => {
      mockedPrisma.hourConceptBreakdown.findMany.mockResolvedValue([]);
      mockedPrisma.novelty.findMany.mockResolvedValue([]);
    });

    it("el día de descanso trae Franco (source ROTATION) aunque no haya horas; el rango pedido es el del período", async () => {
      vi.mocked(loadRotationRestDayKeys).mockResolvedValueOnce(new Set(["employee-1|2026-08-16", "employee-1|2026-09-01"]));

      const result = await timeEntriesRepository.findPeriodEmployees(baseQuery, employeeAccessWhere);

      expect(loadRotationRestDayKeys).toHaveBeenCalledWith({ employeeIds: ["employee-1"], fromKey: "2026-08-01", toKey: "2026-08-31" });
      expect(dayOf(result, 16)).toMatchObject({ day: 16, dayOff: { source: "ROTATION", notes: null, activityShifts: 0, activityMinutes: 0 }, totalWorkedMinutes: 0 });
    });
  });

  // Revisión del fix I1 (P2-1 de la segunda revisión): una jornada FALTA_SALIDA
  // sin fila de 0 h (la fecha ya tenía Horas base) sigue contando como
  // incidencia del período, sin cambiar horas ni contar dos veces.
  describe("incidencias de jornadas sin fila propia (revisión I1)", () => {
    beforeEach(() => {
      mockedPrisma.hourConceptBreakdown.findMany.mockResolvedValue([]);
      mockedPrisma.workShift.findMany.mockResolvedValue([]);
    });

    it("dos jornadas del mismo día: una cerrada con su fila y otra FALTA_SALIDA sin fila → 1 incidencia y las horas de la cerrada intactas", async () => {
      mockedPrisma.timeEntry.findMany.mockResolvedValue([
        normalEntry(14, "4", 1, [], false, { workShift: { id: "shift-ok", status: "PROCESADO" } }),
      ]);
      mockedPrisma.workShift.findMany.mockResolvedValue([{ id: "shift-late", employeeId: "employee-1" }]);

      const result = await timeEntriesRepository.findPeriodEmployees(baseQuery, employeeAccessWhere);

      expect(result.items[0]!.summary.incidents).toBe(1);
      expect(result.items[0]!.summary.accounting).toMatchObject({ baseMinutes: 240, totalWorkedMinutes: 240 });
      expect(result.items[0]!.summary.status).toBe("APROBADO");
    });

    it("una FALTA_SALIDA con su fila de 0 h se cuenta una sola vez", async () => {
      mockedPrisma.timeEntry.findMany.mockResolvedValue([
        normalEntry(14, "4", 1, [], false, { workShift: { id: "shift-ok", status: "PROCESADO" } }),
        normalEntry(15, "0", 1, [], false, { workShift: { id: "shift-late", status: "FALTA_SALIDA" } }),
      ]);
      // La consulta de jornadas excluye las que tienen alguna fila (en cualquier período): no la devuelve.
      mockedPrisma.workShift.findMany.mockResolvedValue([]);

      const result = await timeEntriesRepository.findPeriodEmployees(baseQuery, employeeAccessWhere);

      expect(result.items[0]!.summary.incidents).toBe(1);
      expect(result.items[0]!.summary.accounting).toMatchObject({ baseMinutes: 240 });
    });

    it("busca las jornadas con incidencia de la página por inicio dentro del período Argentina (1 consulta)", async () => {
      mockedPrisma.timeEntry.findMany.mockResolvedValue([]);

      await timeEntriesRepository.findPeriodEmployees(baseQuery, employeeAccessWhere);

      expect(mockedPrisma.workShift.findMany).toHaveBeenCalledTimes(1);
      expect(mockedPrisma.workShift.findMany).toHaveBeenCalledWith({
        where: {
          employeeId: { in: ["employee-1"] },
          status: { in: ["FALTA_SALIDA", "FALTA_INGRESO", "OBSERVADO", "INVALIDO"] },
          // Una jornada con filas vinculadas, aunque estén en otro mes, se cuenta por esas filas (no en dos meses).
          timeEntries: { none: {} },
          startAt: { gte: new Date("2026-08-01T03:00:00.000Z"), lt: new Date("2026-09-01T03:00:00.000Z") },
        },
        select: { id: true, employeeId: true },
      });
    });

    it("sin empleados en la página no consulta jornadas", async () => {
      mockedPrisma.employee.findMany.mockResolvedValueOnce([]);
      mockedPrisma.employee.count.mockResolvedValueOnce(0);

      await timeEntriesRepository.findPeriodEmployees(baseQuery, employeeAccessWhere);

      expect(mockedPrisma.workShift.findMany).not.toHaveBeenCalled();
    });
  });
});

describe("findForExport — filtra specialHourRuleApplications a isWinner=true (Etapa 11B)", () => {
  it("consulta timeSegment.specialHourRuleApplications con where: { isWinner: true } y trae wasConflicting", async () => {
    mockedPrisma.timeEntry.findMany.mockResolvedValue([]);

    await timeEntriesRepository.findForExport({ period: "2026-08", includeInReview: false }, {});

    expect(mockedPrisma.timeEntry.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        include: expect.objectContaining({
          timeSegment: expect.objectContaining({
            select: expect.objectContaining({
              specialHourRuleApplications: expect.objectContaining({
                where: { isWinner: true },
                select: expect.objectContaining({ wasConflicting: true }),
              }),
            }),
          }),
        }),
      }),
    );
  });
});

describe("findClosuresForExport — cierres mensuales para el gate de exportación (Etapa 15E.2)", () => {
  it("no consulta Prisma si employeeIds está vacío", async () => {
    const result = await timeEntriesRepository.findClosuresForExport([], "2026-08");

    expect(result).toEqual([]);
    expect(mockedPrisma.monthlyTimeClosure.findMany).not.toHaveBeenCalled();
  });

  it("filtra por employeeIds y period, trae sólo employeeId/status", async () => {
    mockedPrisma.monthlyTimeClosure.findMany.mockResolvedValue([{ employeeId: "employee-1", status: "APROBADO" }]);

    const result = await timeEntriesRepository.findClosuresForExport(["employee-1", "employee-2"], "2026-08");

    expect(mockedPrisma.monthlyTimeClosure.findMany).toHaveBeenCalledWith({
      where: { employeeId: { in: ["employee-1", "employee-2"] }, period: "2026-08" },
      select: { employeeId: true, status: true },
    });
    expect(result).toEqual([{ employeeId: "employee-1", status: "APROBADO" }]);
  });
});

describe("findBreakdownsForExport / findEmployeesForExport — conceptos del export", () => {
  it("scopea por employeeAccessWhere (no por los empleados con TimeEntry), período, legajo opcional y excluye RECHAZADO", async () => {
    mockedPrisma.hourConceptBreakdown.findMany.mockResolvedValue([]);

    await timeEntriesRepository.findBreakdownsForExport({ period: "2026-08", employeeId: "employee-1", includeInReview: false }, { costCenterId: { in: ["sec-1"] } });

    expect(mockedPrisma.hourConceptBreakdown.findMany).toHaveBeenCalledWith({
      where: { employee: { costCenterId: { in: ["sec-1"] } }, period: "2026-08", employeeId: "employee-1", status: { not: "RECHAZADO" } },
      select: expect.objectContaining({
        appliedMultiplier: true,
        startAt: true,
        endAt: true,
        status: true,
        hourConcept: { select: { workTreatment: true, name: true, code: true } },
      }),
    });
  });

  it("findEmployeesForExport no consulta Prisma si no hay legajos sólo-con-conceptos", async () => {
    await expect(timeEntriesRepository.findEmployeesForExport([])).resolves.toEqual([]);
    expect(mockedPrisma.employee.findMany).not.toHaveBeenCalled();
  });
});

describe("homeCounts — Etapa 14G.2, sin $transaction (home-summary)", () => {
  const employeeAccessWhere = {};

  it("no envuelve las 3 queries en $transaction — corren sobre el cliente prisma global", async () => {
    mockedPrisma.employee.count.mockResolvedValue(2);
    mockedPrisma.timeEntry.count.mockResolvedValueOnce(1).mockResolvedValueOnce(3);

    const result = await timeEntriesRepository.homeCounts("2026-09", employeeAccessWhere);

    expect(mockedPrisma.$transaction).not.toHaveBeenCalled();
    expect(mockedPrisma.employee.count).toHaveBeenCalledTimes(1);
    expect(mockedPrisma.timeEntry.count).toHaveBeenCalledTimes(2);
    expect(result).toEqual({ sinCargar: 2, devueltos: 1, enRevision: 3 });
  });

  it("mantiene el filtro de permisos (accessWhere) en las 3 queries", async () => {
    const scopedAccessWhere = { costCenterId: { in: ["sec-1"] } };
    mockedPrisma.employee.count.mockResolvedValue(0);
    mockedPrisma.timeEntry.count.mockResolvedValue(0);

    await timeEntriesRepository.homeCounts("2026-09", scopedAccessWhere);

    const employeeCountCall = mockedPrisma.employee.count.mock.calls.at(0)?.[0];
    expect(employeeCountCall.where).toEqual(expect.objectContaining(scopedAccessWhere));
    for (const call of mockedPrisma.timeEntry.count.mock.calls) {
      expect(call[0].where.employee).toEqual(scopedAccessWhere);
    }
  });

  it("acota las 3 queries exactamente al período pedido, sin traer otros períodos", async () => {
    mockedPrisma.employee.count.mockResolvedValue(0);
    mockedPrisma.timeEntry.count.mockResolvedValue(0);

    await timeEntriesRepository.homeCounts("2026-09", employeeAccessWhere);

    for (const call of mockedPrisma.timeEntry.count.mock.calls) {
      expect(call[0].where.period).toBe("2026-09");
    }
    expect(mockedPrisma.employee.count.mock.calls[0]![0].where.timeEntries).toEqual({ none: { period: "2026-09" } });
  });

  it("sólo cuenta empleados ACTIVOS para 'sin cargar' (no da de baja la regla existente)", async () => {
    mockedPrisma.employee.count.mockResolvedValue(0);
    mockedPrisma.timeEntry.count.mockResolvedValue(0);

    await timeEntriesRepository.homeCounts("2026-09", employeeAccessWhere);

    expect(mockedPrisma.employee.count.mock.calls[0]![0].where.status).toBe("ACTIVO");
  });
});

describe("attendanceObservedCount — Etapa 14G.2, sin $transaction (home-summary)", () => {
  const employeeAccessWhere = {};
  const startAt = new Date("2026-09-07T03:00:00.000Z");
  const endAt = new Date("2026-09-08T03:00:00.000Z");

  it("no envuelve las 3 queries en $transaction — corren sobre el cliente prisma global, y suma los 3 counts", async () => {
    mockedPrisma.workShift.count.mockResolvedValue(2);
    mockedPrisma.attendancePunch.count.mockResolvedValue(1);
    mockedPrisma.attendanceInactivityIncident.count.mockResolvedValue(4);

    const result = await timeEntriesRepository.attendanceObservedCount({ startAt, endAt, employeeAccessWhere });

    expect(mockedPrisma.$transaction).not.toHaveBeenCalled();
    expect(mockedPrisma.workShift.count).toHaveBeenCalledTimes(1);
    expect(mockedPrisma.attendancePunch.count).toHaveBeenCalledTimes(1);
    expect(mockedPrisma.attendanceInactivityIncident.count).toHaveBeenCalledTimes(1);
    expect(result).toBe(7);
  });

  it("mantiene el filtro de permisos (accessWhere) en las 3 queries", async () => {
    const scopedAccessWhere = { costCenterId: { in: ["sec-1"] } };
    mockedPrisma.workShift.count.mockResolvedValue(0);
    mockedPrisma.attendancePunch.count.mockResolvedValue(0);
    mockedPrisma.attendanceInactivityIncident.count.mockResolvedValue(0);

    await timeEntriesRepository.attendanceObservedCount({ startAt, endAt, employeeAccessWhere: scopedAccessWhere });

    expect(mockedPrisma.workShift.count.mock.calls[0]![0].where.employee).toEqual(scopedAccessWhere);
    expect(mockedPrisma.attendancePunch.count.mock.calls[0]![0].where.employee).toEqual(scopedAccessWhere);
    expect(mockedPrisma.attendanceInactivityIncident.count.mock.calls[0]![0].where.employee).toEqual(scopedAccessWhere);
  });

  it("sólo cuenta jornadas/fichadas con reviewStatus PENDIENTE (no recuenta lo ya resuelto)", async () => {
    mockedPrisma.workShift.count.mockResolvedValue(0);
    mockedPrisma.attendancePunch.count.mockResolvedValue(0);
    mockedPrisma.attendanceInactivityIncident.count.mockResolvedValue(0);

    await timeEntriesRepository.attendanceObservedCount({ startAt, endAt, employeeAccessWhere });

    expect(mockedPrisma.workShift.count.mock.calls[0]![0].where.reviewStatus).toBe("PENDIENTE");
    expect(mockedPrisma.attendancePunch.count.mock.calls[0]![0].where.reviewStatus).toBe("PENDIENTE");
    expect(mockedPrisma.attendanceInactivityIncident.count.mock.calls[0]![0].where.status).toBe("PENDIENTE");
  });
});

describe("attendanceObservations — Etapa 14G.3, sin $transaction y sin queries dummy cuando type filtra", () => {
  const baseInput = { type: "ALL" as const, reviewStatus: "PENDIENTE" as const, take: 10, employeeAccessWhere: {} };

  beforeEach(() => {
    mockedPrisma.workShift.findMany.mockResolvedValue([]);
    mockedPrisma.attendancePunch.findMany.mockResolvedValue([]);
    mockedPrisma.attendanceInactivityIncident.findMany.mockResolvedValue([]);
    mockedPrisma.workShift.count.mockResolvedValue(0);
    mockedPrisma.attendancePunch.count.mockResolvedValue(0);
    mockedPrisma.attendanceInactivityIncident.count.mockResolvedValue(0);
  });

  it("no envuelve las 6 queries en $transaction — corren sobre el cliente prisma global", async () => {
    await timeEntriesRepository.attendanceObservations(baseInput);
    expect(mockedPrisma.$transaction).not.toHaveBeenCalled();
  });

  it("type=ALL: ejecuta las 6 queries (3 findMany + 3 count)", async () => {
    await timeEntriesRepository.attendanceObservations(baseInput);
    expect(mockedPrisma.workShift.findMany).toHaveBeenCalledTimes(1);
    expect(mockedPrisma.attendancePunch.findMany).toHaveBeenCalledTimes(1);
    expect(mockedPrisma.attendanceInactivityIncident.findMany).toHaveBeenCalledTimes(1);
    expect(mockedPrisma.workShift.count).toHaveBeenCalledTimes(1);
    expect(mockedPrisma.attendancePunch.count).toHaveBeenCalledTimes(1);
    expect(mockedPrisma.attendanceInactivityIncident.count).toHaveBeenCalledTimes(1);
  });

  it("type=SHIFT: no dispara ninguna query (ni findMany ni count) de punches/inactivity — antes se disparaban como 'dummy' con where __none__", async () => {
    await timeEntriesRepository.attendanceObservations({ ...baseInput, type: "SHIFT" });
    expect(mockedPrisma.workShift.findMany).toHaveBeenCalledTimes(1);
    expect(mockedPrisma.workShift.count).toHaveBeenCalledTimes(1);
    expect(mockedPrisma.attendancePunch.findMany).not.toHaveBeenCalled();
    expect(mockedPrisma.attendancePunch.count).not.toHaveBeenCalled();
    expect(mockedPrisma.attendanceInactivityIncident.findMany).not.toHaveBeenCalled();
    expect(mockedPrisma.attendanceInactivityIncident.count).not.toHaveBeenCalled();
  });

  it("type=PUNCH: sólo dispara las queries de punches", async () => {
    await timeEntriesRepository.attendanceObservations({ ...baseInput, type: "PUNCH" });
    expect(mockedPrisma.attendancePunch.findMany).toHaveBeenCalledTimes(1);
    expect(mockedPrisma.attendancePunch.count).toHaveBeenCalledTimes(1);
    expect(mockedPrisma.workShift.findMany).not.toHaveBeenCalled();
    expect(mockedPrisma.attendanceInactivityIncident.findMany).not.toHaveBeenCalled();
  });

  it("type=INACTIVITY: sólo dispara las queries de inactividad", async () => {
    await timeEntriesRepository.attendanceObservations({ ...baseInput, type: "INACTIVITY" });
    expect(mockedPrisma.attendanceInactivityIncident.findMany).toHaveBeenCalledTimes(1);
    expect(mockedPrisma.attendanceInactivityIncident.count).toHaveBeenCalledTimes(1);
    expect(mockedPrisma.workShift.findMany).not.toHaveBeenCalled();
    expect(mockedPrisma.attendancePunch.findMany).not.toHaveBeenCalled();
  });

  it("total sigue siendo la suma correcta de los counts aunque una categoría se saltee (queda en 0 local, no rompe la suma)", async () => {
    mockedPrisma.workShift.count.mockResolvedValue(5);
    const result = await timeEntriesRepository.attendanceObservations({ ...baseInput, type: "SHIFT" });
    expect(result.total).toBe(5);
  });

  it("respeta el filtro de fecha: startAt/endAt en shift y punch, operationalDate en inactivity", async () => {
    const startAt = new Date("2026-09-07T03:00:00.000Z");
    const endAt = new Date("2026-09-08T03:00:00.000Z");
    const operationalDate = new Date("2026-09-07T00:00:00.000Z");

    await timeEntriesRepository.attendanceObservations({ ...baseInput, startAt, endAt, operationalDate });

    const shiftCall = mockedPrisma.workShift.findMany.mock.calls[0]![0] as { where: { startAt: { gte: Date; lt: Date } } };
    expect(shiftCall.where.startAt).toEqual({ gte: startAt, lt: endAt });
    const punchCall = mockedPrisma.attendancePunch.findMany.mock.calls[0]![0] as { where: { timestamp: { gte: Date; lt: Date } } };
    expect(punchCall.where.timestamp).toEqual({ gte: startAt, lt: endAt });
    const inactivityCall = mockedPrisma.attendanceInactivityIncident.findMany.mock.calls[0]![0] as { where: { operationalDate: Date } };
    expect(inactivityCall.where.operationalDate).toEqual(operationalDate);
  });

  it("respeta el filtro de búsqueda (search) por nombre/apellido/legajo/dni/sector", async () => {
    await timeEntriesRepository.attendanceObservations({ ...baseInput, search: "Perez" });

    const shiftCall = mockedPrisma.workShift.findMany.mock.calls[0]![0] as { where: { employee: { AND: Array<{ OR?: Array<Record<string, unknown>> }> } } };
    const searchClause = shiftCall.where.employee.AND[1];
    expect(searchClause?.OR).toEqual(
      expect.arrayContaining([
        { firstName: { contains: "Perez", mode: "insensitive" } },
        { lastName: { contains: "Perez", mode: "insensitive" } },
        { legajo: { contains: "Perez", mode: "insensitive" } },
        { dni: { contains: "Perez", mode: "insensitive" } },
      ]),
    );
  });

  it("respeta el filtro de reviewStatus (no aplica ninguno cuando es ALL)", async () => {
    await timeEntriesRepository.attendanceObservations({ ...baseInput, reviewStatus: "RESUELTA" });
    const shiftCall = mockedPrisma.workShift.findMany.mock.calls[0]![0] as { where: { reviewStatus?: string } };
    expect(shiftCall.where.reviewStatus).toBe("RESUELTA");

    await timeEntriesRepository.attendanceObservations({ ...baseInput, reviewStatus: "ALL" });
    const shiftCallAll = mockedPrisma.workShift.findMany.mock.calls[1]![0] as { where: { reviewStatus?: string } };
    expect(shiftCallAll.where.reviewStatus).toBeUndefined();
  });

  it("mantiene el filtro de permisos (accessWhere) en el where de empleado de las 3 categorías", async () => {
    const scopedAccessWhere = { costCenterId: { in: ["sec-1"] } };

    await timeEntriesRepository.attendanceObservations({ ...baseInput, employeeAccessWhere: scopedAccessWhere });

    const shiftCall = mockedPrisma.workShift.findMany.mock.calls[0]![0] as { where: { employee: { AND: unknown[] } } };
    const punchCall = mockedPrisma.attendancePunch.findMany.mock.calls[0]![0] as { where: { employee: { AND: unknown[] } } };
    const inactivityCall = mockedPrisma.attendanceInactivityIncident.findMany.mock.calls[0]![0] as { where: { employee: { AND: unknown[] } } };
    expect(shiftCall.where.employee.AND[0]).toEqual(scopedAccessWhere);
    expect(punchCall.where.employee.AND[0]).toEqual(scopedAccessWhere);
    expect(inactivityCall.where.employee.AND[0]).toEqual(scopedAccessWhere);
  });

  it("sigue trayendo startPunch/endPunch/timeSegments/timeEntries en el shift (contrato de respuesta sin recortar campos)", async () => {
    await timeEntriesRepository.attendanceObservations(baseInput);
    const shiftCall = mockedPrisma.workShift.findMany.mock.calls[0]![0] as { include: { startPunch: unknown; endPunch: unknown } };
    // F9: `include` (no `select`): siguen todos los campos de la fichada, más
    // sólo el nombre del dispositivo para "Kiosco · <nombre>".
    expect(shiftCall.include.startPunch).toEqual({ include: { device: { select: { name: true } } } });
    expect(shiftCall.include.endPunch).toEqual({ include: { device: { select: { name: true } } } });
  });

  it("F9: la fichada observada trae el nombre del dispositivo en la misma consulta", async () => {
    await timeEntriesRepository.attendanceObservations(baseInput);
    const punchCall = mockedPrisma.attendancePunch.findMany.mock.calls[0]![0] as { include: Record<string, unknown> };
    expect(punchCall.include.device).toEqual({ select: { name: true } });
  });
});

// Etapa 15G.1 (docs/decisions/NOVELTIES_AS_ADMINISTRATIVE_JUSTIFICATION_15G1.md):
// antes bloqueaba con cualquier novedad `status != RECHAZADO`, incluida una
// todavía PENDIENTE de aprobación. Este test fija que el filtro de
// `findBlockingNovelty` es ahora exactamente `status: "APROBADO"` — una
// novedad pendiente ya no debe poder bloquear la carga horaria operativa.
describe("findBlockingNovelty — sólo novedades APROBADAS bloquean (Etapa 15G.1)", () => {
  it("consulta con status: 'APROBADO' (no 'not: RECHAZADO')", async () => {
    mockedPrisma.novelty.findFirst.mockResolvedValue(null);

    await timeEntriesRepository.findBlockingNovelty("employee-1", new Date("2026-08-10"));

    const call = mockedPrisma.novelty.findFirst.mock.calls[0]![0] as { where: { status: unknown } };
    expect(call.where.status).toBe("APROBADO");
  });

  // Etapa 3 de cobertura: toDate nulo es siempre un único día (fromDate),
  // para cualquier tipo — nunca un rango abierto.
  it("toDate nulo bloquea sólo su fecha, aunque el tipo admita rango", async () => {
    mockedPrisma.novelty.findFirst.mockResolvedValue(null);
    const date = new Date("2026-08-10");

    await timeEntriesRepository.findBlockingNovelty("employee-1", date);

    const call = mockedPrisma.novelty.findFirst.mock.calls.at(-1)![0] as { where: { fromDate: unknown; OR: unknown[] } };
    expect(call.where.fromDate).toEqual({ lte: date });
    expect(call.where.OR).toEqual([{ toDate: { gte: date } }, { toDate: null, fromDate: date }]);
    expect(call.where.OR).not.toContainEqual({ toDate: null });
  });
});

// Etapa 15L.2C (docs/decisions/NOVELTY_TYPE_CONSUMER_MIGRATION_15L2C.md):
// findBlockingNovelty pasó de un OR entre 3 campos legacy
// (blocksTimeEntry/setsWorkedHoursToZero/timeImpact=BLOQUEA_CARGA_DIA) a
// una única condición sobre timeEntryBehavior. Este describe fija la
// forma exacta del `where` que llega a Prisma -- status: "APROBADO" ya
// filtra PENDIENTE/RECHAZADO fuera de la consulta (confirmado arriba); acá
// se confirma que la condición de tipo de novedad ya no depende de ningún
// campo legacy.
describe("findBlockingNovelty — timeEntryBehavior como única fuente productiva (Etapa 15L.2C)", () => {
  it("el where de noveltyType es exactamente { timeEntryBehavior: 'BLOQUEA_NUEVA_CARGA' }, sin OR ni campos legacy", async () => {
    mockedPrisma.novelty.findFirst.mockResolvedValue(null);

    await timeEntriesRepository.findBlockingNovelty("employee-1", new Date("2026-08-10"));

    const call = mockedPrisma.novelty.findFirst.mock.calls[0]![0] as { where: { noveltyType: unknown } };
    expect(call.where.noveltyType).toEqual({ timeEntryBehavior: "BLOQUEA_NUEVA_CARGA" });
  });
});

// docs/decisions/WORKED_TIME_ACCOUNTING_MODEL.md: snapshot de multiplicador de
// HourConceptBreakdown — mismo motor que la carga manual de TimeEntry, en
// batch (nunca una consulta por desglose).
describe("resolveDoubleHourMultipliersByDate — batch por empleado", () => {
  const sundayRule = {
    id: "rule-sunday", recurrenceType: "SEMANAL", fromDate: new Date("2026-01-01T00:00:00.000Z"), toDate: null, weekdays: [0], multiplier: 2, priority: 0,
    companyId: null, sectorId: null, costCenterId: null, positionId: null, dates: [],
  };

  it("resuelve N fechas con un número fijo de consultas: domingo x2, sábado x1 (cruce de medianoche por fecha calendario)", async () => {
    mockedPrisma.doubleHourRule.findMany.mockResolvedValue([sundayRule]);
    const saturday = new Date("2026-08-15T00:00:00.000Z");
    const sunday = new Date("2026-08-16T00:00:00.000Z");

    const result = await resolveDoubleHourMultipliersByDate("employee-1", [saturday, sunday, sunday]);

    expect(Number(result.get("2026-08-15"))).toBe(1);
    expect(Number(result.get("2026-08-16"))).toBe(2);
    // Consultas fijas sin importar cuántas fechas: historia del rango (una por
    // dimensión) y reglas candidatas (§20, §19). Nunca convocatorias.
    expect(mockedPrisma.employeePositionPeriod.findMany).toHaveBeenCalledTimes(1);
    expect(mockedPrisma.doubleHourRule.findMany).toHaveBeenCalledTimes(1);
    expect(mockedPrisma.holidayWorkAssignment.findMany).not.toHaveBeenCalled();
    expect(mockedPrisma.doubleHourRule.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ status: "ACTIVO", fromDate: { lte: sunday }, OR: [{ toDate: null }, { toDate: { gte: saturday } }] }),
    }));
  });

  // docs/decisions/WORKED_TIME_ACCOUNTING_MODEL.md §20 (reemplaza §16): el
  // FERIADO aplica según SU alcance a quien trabaje; la convocatoria sólo
  // define la obligación y el motor ni siquiera la consulta.
  describe("FERIADO §20: alcance de la regla, nunca la convocatoria", () => {
    const holiday = new Date("2026-10-05T00:00:00.000Z");
    const feriado = { ...sundayRule, id: "rule-feriado", kind: "FERIADO", recurrenceType: "FECHA", weekdays: [], fromDate: holiday, toDate: holiday, dates: [{ date: holiday, isActive: true }] };
    const domingo = { ...sundayRule, kind: "DOMINGO", fromDate: new Date("2026-01-01T00:00:00.000Z") };
    const convoked = (...employeeIds: string[]) => mockedPrisma.holidayWorkAssignment.findMany.mockResolvedValue(employeeIds.map((employeeId) => ({ date: holiday, employeeId })));
    const multiplier = async (employeeId: string, date = holiday) => Number((await resolveDoubleHourMultipliersByDate(employeeId, [date])).get(date.toISOString().slice(0, 10)));

    it("convocado fuera del alcance de la regla → x1 (la convocatoria no lo alcanza)", async () => {
      mockedPrisma.doubleHourRule.findMany.mockResolvedValue([]);
      convoked("employee-31");
      expect(await multiplier("employee-31")).toBe(1);
    });

    it("no convocado alcanzado por la regla → x2 aunque la fecha tenga otros convocados", async () => {
      mockedPrisma.doubleHourRule.findMany.mockResolvedValue([feriado]);
      convoked("employee-31");
      expect(await multiplier("employee-31")).toBe(2);
      expect(await multiplier("employee-30")).toBe(2);
    });

    it("sin ninguna convocatoria en la fecha, igual: la regla usa su alcance", async () => {
      mockedPrisma.doubleHourRule.findMany.mockResolvedValue([feriado]);
      convoked();
      expect(await multiplier("employee-30")).toBe(2);
    });

    it("DOMINGO tampoco depende de la convocatoria", async () => {
      const sunday = new Date("2026-10-04T00:00:00.000Z");
      mockedPrisma.doubleHourRule.findMany.mockResolvedValue([domingo]);
      mockedPrisma.holidayWorkAssignment.findMany.mockResolvedValue([{ date: sunday, employeeId: "otro" }]);
      expect(await multiplier("employee-30", sunday)).toBe(2);
    });

    it("el motor no consulta convocatorias ni reglas FERIADO fuera del alcance", async () => {
      mockedPrisma.doubleHourRule.findMany.mockResolvedValue([feriado]);
      await multiplier("employee-30");
      expect(mockedPrisma.holidayWorkAssignment.findMany).not.toHaveBeenCalled();
      expect(mockedPrisma.doubleHourRule.findMany).toHaveBeenCalledTimes(1);
      expect(mockedPrisma.doubleHourRule.findMany.mock.calls[0]![0]).not.toHaveProperty("where.kind");
    });
  });

  it("sin fechas no consulta nada", async () => {
    await expect(resolveDoubleHourMultipliersByDate("employee-1", [])).resolves.toEqual(new Map());
    expect(mockedPrisma.doubleHourRule.findMany).not.toHaveBeenCalled();
  });
});

// D-5 (ORG_LOCATION_REORGANIZATION.md §18.1): las escrituras verifican el
// cierre DENTRO de su transacción, después de tomar el lock compartido.
describe("timeEntriesRepository — períodos protegidos (D-5)", () => {
  const protectedClosure = (period: string) => [{ employeeId: "employee-1", period, status: "CERRADO" }];

  it("create toma el lock compartido y rechaza un período CERRADO sin escribir", async () => {
    mockedPrisma.__tx.monthlyTimeClosure.findMany.mockResolvedValueOnce(protectedClosure("2026-09"));

    await expect(timeEntriesRepository.create({ employeeId: "employee-1", hourConceptId: "concept-1", date: new Date("2026-09-10T00:00:00.000Z"), hours: 8 } as never, "user-1"))
      .rejects.toMatchObject({ statusCode: 409, code: "PERIOD_CLOSED" });
    expect(mockedPrisma.__tx.$executeRaw).toHaveBeenCalled();
    expect(mockedPrisma.__tx.timeEntry.create).not.toHaveBeenCalled();
  });

  it("update en período CERRADO se rechaza para todos, también RRHH", async () => {
    const before = { employeeId: "employee-1", hourConceptId: "concept-1", date: new Date("2026-09-10T00:00:00.000Z") };
    mockedPrisma.__tx.monthlyTimeClosure.findMany.mockResolvedValue(protectedClosure("2026-09"));
    mockedPrisma.__tx.timeEntry.update.mockResolvedValue({ id: "entry-1", hourConcept: baseConcept });

    await expect(timeEntriesRepository.update("entry-1", before, { hours: 7 } as never, null)).rejects.toMatchObject({ code: "PERIOD_CLOSED" });
    await expect(timeEntriesRepository.update("entry-1", before, { hours: 7 } as never, "user-rrhh")).rejects.toMatchObject({ code: "PERIOD_CLOSED" });
    expect(mockedPrisma.__tx.timeEntry.update).not.toHaveBeenCalled();
    mockedPrisma.__tx.monthlyTimeClosure.findMany.mockResolvedValue([]);
  });
});

// Fichador §32: búsqueda por nombre, apellido o DNI (nunca legajo). Nombre y
// apellido: el `where` de Prisma se evalúa sobre filas en memoria con su
// semántica (`contains` = substring; `insensitive` = ILIKE). DNI: el SQL
// parametrizado se emula con el mismo criterio (dígitos del DNI guardado,
// LIKE '%dígitos%', ACTIVO, orden y LIMIT); clock.integration.test.ts lo
// verifica contra PostgreSQL real.
describe("searchEmployeesForClock — nombre, apellido o DNI (fichador §32)", () => {
  type Row = { id: string; legajo: string; dni: string; firstName: string; lastName: string; status: "ACTIVO" | "INACTIVO" };
  const rows: Row[] = [
    { id: "e-juan", legajo: "9901", dni: "32456789", firstName: "Juan", lastName: "Perez", status: "ACTIVO" },
    { id: "e-ana", legajo: "9902", dni: "27111222", firstName: "Ana", lastName: "Gomez", status: "ACTIVO" },
    { id: "e-dots", legajo: "9903", dni: "32.401.118", firstName: "Lucia", lastName: "Alvarez", status: "ACTIVO" },
    { id: "e-baja", legajo: "9904", dni: "32456000", firstName: "Juana", lastName: "Perez", status: "INACTIVO" },
  ];
  type Where = Record<string, unknown>;
  const matches = (row: Row, where: Where): boolean => Object.entries(where).every(([key, condition]) => {
    if (key === "OR") return (condition as Where[]).some((inner) => matches(row, inner));
    if (key === "AND") return (condition as Where[]).every((inner) => matches(row, inner));
    if (key === "status") return row.status === condition;
    const { contains, mode } = condition as { contains: string; mode?: string };
    const value = row[key as keyof Row];
    return mode === "insensitive" ? value.toLowerCase().includes(contains.toLowerCase()) : value.includes(contains);
  });
  const byName = (a: Row, b: Row) => a.lastName.localeCompare(b.lastName) || a.firstName.localeCompare(b.firstName);
  type Sql = { sql: string; values: unknown[] };
  const search = async (term: string) => {
    const findMany = mockedPrisma.employee.findMany as Mock;
    findMany.mockReset();
    findMany.mockResolvedValueOnce([]);
    mockedPrisma.$queryRaw.mockReset();
    mockedPrisma.$queryRaw.mockResolvedValueOnce([]);
    await timeEntriesRepository.searchEmployeesForClock(term);
    if (mockedPrisma.$queryRaw.mock.calls.length) {
      expect(findMany).not.toHaveBeenCalled();
      const query = mockedPrisma.$queryRaw.mock.calls[0]![0] as Sql;
      const [pattern, limit] = query.values as [string, number];
      const digits = pattern.slice(1, -1);
      const ids = rows.filter((row) => row.status === "ACTIVO" && row.dni.replace(/[^0-9]/g, "").includes(digits)).sort(byName).slice(0, limit).map((row) => row.id);
      return { ids, sql: query, args: undefined };
    }
    const args = findMany.mock.calls[0]![0] as { where: Where; take: number; select: Record<string, boolean> };
    return { ids: rows.filter((row) => matches(row, args.where)).map((row) => row.id), args, sql: undefined };
  };

  it("por nombre, apellido y nombre + apellido en cualquier orden (sin SQL de DNI)", async () => {
    expect((await search("Juan")).ids).toEqual(["e-juan"]);
    expect((await search("perez")).ids).toEqual(["e-juan"]);
    expect((await search("Juan Perez")).ids).toEqual(["e-juan"]);
    expect((await search("Perez Juan")).ids).toEqual(["e-juan"]);
    expect((await search("Juan")).sql).toBeUndefined();
  });

  it("DNI guardado con puntos: se encuentra progresivamente ignorando separadores", async () => {
    for (const term of ["32", "324", "3240", "32401", "32401118", "32.401.118", "32.401", "32 401 118", "401118"]) {
      expect((await search(term)).ids, term).toContain("e-dots");
    }
    expect((await search("3240")).ids).toEqual(["e-dots"]);
    expect((await search("32.401.118")).ids).toEqual(["e-dots"]);
  });

  it("DNI guardado sin puntos: se encuentra escribiéndolo con o sin puntos", async () => {
    expect((await search("32456789")).ids).toEqual(["e-juan"]);
    expect((await search("32.456.789")).ids).toEqual(["e-juan"]);
    expect((await search("3245")).ids).toEqual(["e-juan"]);
    expect((await search("32")).ids).toEqual(["e-dots", "e-juan"]); // por apellido; 32456000 está INACTIVO
  });

  it("un DNI no devuelve a otro empleado y el INACTIVO nunca aparece", async () => {
    expect((await search("27111222")).ids).toEqual(["e-ana"]);
    expect((await search("32456000")).ids).toEqual([]);
    expect((await search("Juana")).ids).toEqual([]);
    expect((await search("99999999")).ids).toEqual([]);
  });

  it("el SQL de DNI es parametrizado: ACTIVO, sin separadores, LIMIT 12, sin legajo", async () => {
    const { sql } = await search("32.401");
    expect(sql!.values).toEqual(["%32401%", 12]);
    expect(sql!.sql).toContain(`"status" = 'ACTIVO'`);
    expect(sql!.sql).toContain("regexp_replace(\"dni\", '[^0-9]', '', 'g') LIKE");
    expect(sql!.sql).toContain(`ORDER BY "lastName" ASC, "firstName" ASC`);
    expect(sql!.sql).not.toMatch(/legajo/i);
    expect(sql!.sql).not.toContain("32401"); // el término nunca se interpola
  });

  it("nunca se busca por legajo", async () => {
    // Legajos que no aparecen en ningún DNI: escribirlos no encuentra a nadie.
    expect((await search("9901")).ids).toEqual([]);
    expect((await search("9903")).ids).toEqual([]);
    expect(JSON.stringify((await search("Juan")).args!.where)).not.toContain("legajo");
  });

  it("nombre: mantiene ACTIVO, máximo 12 resultados y no selecciona el legajo", async () => {
    const { args } = await search("Perez");
    expect(args!.where.status).toBe("ACTIVO");
    expect(args!.take).toBe(12);
    expect(args!.select).toEqual({ id: true, dni: true, firstName: true, lastName: true, status: true });
  });
});

describe("clockDniSearchDigits", () => {
  it("sólo términos numéricos de 2+ dígitos (CLOCK_SEARCH_MIN_LENGTH) son DNI; los separadores se ignoran", () => {
    expect(CLOCK_SEARCH_MIN_LENGTH).toBe(2);
    expect(clockDniSearchDigits("Juan")).toBeNull();
    expect(clockDniSearchDigits("Juan 3245")).toBeNull();
    expect(clockDniSearchDigits("1")).toBeNull();
    expect(clockDniSearchDigits("1.")).toBeNull();
    expect(clockDniSearchDigits("12")).toBe("12");
    expect(clockDniSearchDigits(" 32.401.118 ")).toBe("32401118");
    expect(clockDniSearchDigits("32 401-118")).toBe("32401118");
  });
});

// P2-1 (revisión del fix I1): con la fila fechada en el día Argentina de inicio,
// una segunda jornada sin salida del mismo día podía sumar una segunda fila de
// Horas base al lado de la de otra jornada fichada. La regla es una fila por
// persona + fecha + concepto: la existente no se toca y la jornada queda
// FALTA_SALIDA para revisión en Asistencia.
describe("P2-1 — vencimiento y rollover con Horas base existentes en la fecha de inicio", () => {
  const existingSources = [
    ["fila del fichador de otra jornada del mismo día", "KIOSK"],
    ["carga manual", null],
    ["corrección manual (ADMIN)", "ADMIN"],
  ] as const;

  it.each(existingSources)("vencimiento (%s): no crea la fila de 0 h, no toca la existente y la jornada queda FALTA_SALIDA", async (_label, source) => {
    // 14/08 23:15 ART; la fila existente es del 14/08 (día Argentina), no del 15/08 UTC.
    mockedPrisma.workShift.findMany.mockResolvedValue([
      { id: "shift-late", employeeId: "employee-1", startAt: new Date("2026-08-15T02:15:00.000Z"), maxAllowedMinutes: 60, source: "KIOSK", hourConcept: { id: "concept-1", name: "Normal" } },
    ]);
    mockedPrisma.__tx.workShift.updateMany.mockResolvedValue({ count: 1 });
    mockedPrisma.__tx.timeEntry.findFirst.mockResolvedValue({ id: "entry-existing", source });

    const result = await timeEntriesRepository.expireOpenWorkShifts(new Date("2026-08-15T04:00:00.000Z"));

    expect(mockedPrisma.__tx.timeEntry.findFirst).toHaveBeenCalledWith({
      where: { employeeId: "employee-1", hourConceptId: "concept-1", date: new Date("2026-08-14T00:00:00.000Z") },
      select: { id: true },
    });
    expect(mockedPrisma.__tx.timeEntry.create).not.toHaveBeenCalled();
    expect(mockedPrisma.__tx.timeEntry.update).not.toHaveBeenCalled();
    expect(mockedPrisma.__tx.workShift.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: "shift-late" }),
      data: expect.objectContaining({ status: "FALTA_SALIDA", totalMinutes: 0, observation: expect.stringContaining("Falta registrar la salida") }),
    }));
    // La jornada cuenta como vencida (alertas y avisos posteriores igual que siempre).
    expect(result.count).toBe(1);
  });

  it.each(existingSources)("rollover (%s): no crea la fila de 0 h, no toca la existente, la jornada vieja queda FALTA_SALIDA y el nuevo ingreso se registra", async (_label, source) => {
    mockedPrisma.__tx.workShift.findFirst.mockResolvedValue({ id: "shift-prev", startAt: new Date("2026-08-15T02:30:00.000Z"), source: "KIOSK", hourConcept: { id: "concept-1", name: "Normal" } });
    mockedPrisma.__tx.workShift.updateMany.mockResolvedValue({ count: 1 });
    mockedPrisma.__tx.timeEntry.findFirst.mockResolvedValue({ id: "entry-existing", source });
    mockedPrisma.__tx.attendancePunch.create.mockResolvedValue({ id: "punch-1" });
    mockedPrisma.__tx.workShift.create.mockResolvedValue({ id: "shift-new" });

    await timeEntriesRepository.rolloverExpiredOpenWorkShift({ openWorkShiftId: "shift-prev", employeeId: "employee-1", source: "KIOSK" as never, startAt: new Date("2026-08-15T10:00:00.000Z"), missingOutObservation: "Olvido de salida." });

    expect(mockedPrisma.__tx.timeEntry.findFirst).toHaveBeenCalledWith({
      where: { employeeId: "employee-1", hourConceptId: "concept-1", date: new Date("2026-08-14T00:00:00.000Z") },
      select: { id: true },
    });
    expect(mockedPrisma.__tx.timeEntry.create).not.toHaveBeenCalled();
    expect(mockedPrisma.__tx.timeEntry.update).not.toHaveBeenCalled();
    expect(mockedPrisma.__tx.workShift.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "FALTA_SALIDA", observation: "Olvido de salida." }) }));
    expect(mockedPrisma.__tx.workShift.create).toHaveBeenCalled();
  });

  it("vencimiento y rollover toman el lock persona+día de la fecha de inicio ANTES de leer las filas", async () => {
    const lockCallOrder = () => {
      const index = mockedPrisma.__tx.$executeRaw.mock.calls.findIndex((call) => String(call[0]).includes("pg_advisory_xact_lock(hashtextextended"));
      expect(index).toBeGreaterThanOrEqual(0);
      expect(mockedPrisma.__tx.$executeRaw.mock.calls[index]![1]).toEqual(["employee-day:employee-1:2026-08-14"]);
      return mockedPrisma.__tx.$executeRaw.mock.invocationCallOrder[index]!;
    };
    mockedPrisma.workShift.findMany.mockResolvedValue([
      { id: "shift-late", employeeId: "employee-1", startAt: new Date("2026-08-15T02:15:00.000Z"), maxAllowedMinutes: 60, source: "KIOSK", hourConcept: { id: "concept-1", name: "Normal" } },
    ]);
    mockedPrisma.__tx.workShift.updateMany.mockResolvedValue({ count: 1 });
    mockedPrisma.__tx.timeEntry.create.mockResolvedValue({});

    await timeEntriesRepository.expireOpenWorkShifts(new Date("2026-08-15T04:00:00.000Z"));
    expect(lockCallOrder()).toBeLessThan(mockedPrisma.__tx.timeEntry.findFirst.mock.invocationCallOrder[0]!);

    vi.clearAllMocks();
    mockedPrisma.__tx.timeEntry.findFirst.mockResolvedValue(null);
    mockedPrisma.__tx.workShift.findFirst.mockResolvedValue({ id: "shift-prev", startAt: new Date("2026-08-15T02:30:00.000Z"), source: "KIOSK", hourConcept: { id: "concept-1", name: "Normal" } });
    mockedPrisma.__tx.workShift.updateMany.mockResolvedValue({ count: 1 });
    mockedPrisma.__tx.attendancePunch.create.mockResolvedValue({ id: "punch-1" });
    mockedPrisma.__tx.workShift.create.mockResolvedValue({ id: "shift-new" });

    await timeEntriesRepository.rolloverExpiredOpenWorkShift({ openWorkShiftId: "shift-prev", employeeId: "employee-1", source: "KIOSK" as never, startAt: new Date("2026-08-15T10:00:00.000Z"), missingOutObservation: "Olvido de salida." });
    expect(lockCallOrder()).toBeLessThan(mockedPrisma.__tx.timeEntry.findFirst.mock.invocationCallOrder[0]!);
  });

  it("sin Horas base en la fecha de inicio la fila de 0 h se sigue creando (control)", async () => {
    mockedPrisma.workShift.findMany.mockResolvedValue([
      { id: "shift-late", employeeId: "employee-1", startAt: new Date("2026-08-15T02:15:00.000Z"), maxAllowedMinutes: 60, source: "KIOSK", hourConcept: { id: "concept-1", name: "Normal" } },
    ]);
    mockedPrisma.__tx.workShift.updateMany.mockResolvedValue({ count: 1 });
    mockedPrisma.__tx.timeEntry.findFirst.mockResolvedValue(null);
    mockedPrisma.__tx.timeEntry.create.mockResolvedValue({});

    await timeEntriesRepository.expireOpenWorkShifts(new Date("2026-08-15T04:00:00.000Z"));

    expect(mockedPrisma.__tx.timeEntry.create).toHaveBeenCalledTimes(1);
  });
});

describe("expireOpenWorkShifts — consultas en lote (NT4)", () => {
  const startAt = new Date("2026-08-14T04:00:00.000Z");
  const now = new Date("2026-08-15T05:00:00.000Z");
  const db = () => mockedPrisma as unknown as { employeeWorkRegime: { findMany: Mock }; employeeHourConcept: { findMany: Mock }; shiftAlert: { findMany: Mock } };
  const shift = (id: string, employeeId: string, overrides: Record<string, unknown> = {}) => ({ id, employeeId, startAt, maxAllowedMinutes: 20 * 60, source: "PORTAL_DNI", hourConcept: { id: "concept-1", name: "Normal" }, ...overrides });
  const alertOnly = { workRegime: { kind: "TURNO_FLEXIBLE", alertOnOutOfShift: false, openShiftOverflowAction: "ALERT_ONLY" } };

  it("candidatas: sólo las columnas que usa el cierre, mismo filtro, orden y tope", async () => {
    mockedPrisma.workShift.findMany.mockResolvedValue([]);
    await timeEntriesRepository.expireOpenWorkShifts(now);
    expect(mockedPrisma.workShift.findMany).toHaveBeenCalledWith({
      where: { status: "ABIERTO", endAt: null, startAt: { lt: now } },
      orderBy: { startAt: "asc" },
      take: 100,
      select: { id: true, employeeId: true, startAt: true, maxAllowedMinutes: true, source: true, hourConcept: { select: { id: true, name: true } } },
    });
  });

  it("sin jornadas excedidas no consulta régimen, alertas ni conceptos", async () => {
    mockedPrisma.workShift.findMany.mockResolvedValue([shift("s1", "e1", { startAt: new Date(now.getTime() - 60 * 60_000) })]);
    await timeEntriesRepository.expireOpenWorkShifts(now);
    expect(db().employeeWorkRegime.findMany).not.toHaveBeenCalled();
    expect(db().shiftAlert.findMany).not.toHaveBeenCalled();
    expect(db().employeeHourConcept.findMany).not.toHaveBeenCalled();
  });

  it("un régimen y un concepto de respaldo por lote (legajos sin repetir), no uno por jornada", async () => {
    mockedPrisma.workShift.findMany.mockResolvedValue([shift("s1", "e1", { hourConcept: null }), shift("s2", "e2", { hourConcept: null }), shift("s3", "e1", { hourConcept: null })]);
    mockedPrisma.employeeHourConcept.findFirst.mockResolvedValue({ hourConcept: { id: "concept-normal", name: "Hora normal" } });
    mockedPrisma.__tx.workShift.updateMany.mockResolvedValue({ count: 1 });
    mockedPrisma.__tx.timeEntry.create.mockResolvedValue({});

    const result = await timeEntriesRepository.expireOpenWorkShifts(now);

    expect(db().employeeWorkRegime.findMany).toHaveBeenCalledTimes(1);
    expect(db().employeeWorkRegime.findMany.mock.calls[0]![0].where.employeeId).toEqual({ in: ["e1", "e2"] });
    expect(db().employeeHourConcept.findMany).toHaveBeenCalledTimes(1);
    expect(db().employeeHourConcept.findMany.mock.calls[0]![0]).toEqual({
      where: { employeeId: { in: ["e1", "e2"] }, hourConcept: { kind: "NORMAL", status: "ACTIVO" } },
      select: { employeeId: true, hourConcept: { select: { id: true, name: true } } },
    });
    expect(result.count).toBe(3);
    for (const call of mockedPrisma.__tx.workShift.updateMany.mock.calls) expect(call[0].data).toMatchObject({ status: "FALTA_SALIDA", hourConceptId: "concept-normal", hourConceptName: "Hora normal" });
  });

  it("ALERT_ONLY: una lectura de alertas existentes; las ya marcadas no se vuelven a procesar", async () => {
    mockedPrisma.workShift.findMany.mockResolvedValue([shift("s1", "e1"), shift("s2", "e2"), shift("s3", "e3")]);
    mockedPrisma.employeeWorkRegime.findFirst.mockResolvedValue(alertOnly);
    db().shiftAlert.findMany.mockResolvedValueOnce([{ workShiftId: "s2" }]);

    const result = await timeEntriesRepository.expireOpenWorkShifts(now);

    expect(db().shiftAlert.findMany).toHaveBeenCalledTimes(1);
    expect(db().shiftAlert.findMany).toHaveBeenCalledWith({ where: { type: "POSIBLE_OLVIDO_SALIDA", workShiftId: { in: ["s1", "s2", "s3"] } }, select: { workShiftId: true } });
    expect(mockedFlagOpenShiftOverflowForReview.mock.calls.map((call) => call[1])).toEqual(["s1", "s3"]);
    expect(mockedPrisma.__tx.workShift.updateMany).not.toHaveBeenCalled();
    expect(result.count).toBe(0);
  });
});
