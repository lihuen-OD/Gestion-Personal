import { describe, expect, it, vi, beforeEach } from "vitest";
import { employeeAccessWhere } from "../employees/employeeAccess";
import type { Mock } from "vitest";
import { Prisma } from "@prisma/client";
import { AppError } from "../../shared/errors/AppError";
import { prisma } from "../../shared/prisma/client";
import { auditService } from "../audit/audit.service";
import { closureBlockersMessage, workforceService } from "./workforce.service";
import { closedEmployeesFingerprint } from "./closureHoursExport";
import { reinterpretSpecialHours } from "./specialHourReinterpretation";
import { roles } from "../../shared/security/roles";
import { NOTIFICATION_ORDER_BY, parseNotificationCursor } from "./notificationListing";
import type { ListNotificationsQuery } from "./workforce.schemas";

// Etapa 5: el recálculo de cobertura de novedades se prueba en
// noveltyCoverageRecalculation.test.ts y en la integración PostgreSQL.
import { recalculateNoveltyCoverage } from "../novelties/noveltyCoverageRecalculation";
import { lockNoveltyCoverageGlobally } from "../novelties/noveltyCoverage.service";
import { globalShiftActor } from "../shifts/shiftWriteAccess";
const RRHH_ACTOR = globalShiftActor({ id: "user-1", role: "NIVEL_1_RRHH" } as never);
vi.mock("../novelties/noveltyCoverage.service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../novelties/noveltyCoverage.service")>()),
  lockEmployeeCoverage: vi.fn(),
  lockNoveltyCoverageGlobally: vi.fn(),
}));
vi.mock("../novelties/noveltyCoverageRecalculation", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../novelties/noveltyCoverageRecalculation")>();
  return {
    ...actual,
    lockNoveltyCoverageForEmployees: vi.fn(),
    recalculateNoveltyCoverage: vi.fn(async (_db: unknown, _scope: unknown, reason: Parameters<typeof actual.emptyNoveltyCoverageRecalculation>[0]) => actual.emptyNoveltyCoverageRecalculation(reason)),
    rebuildNoveltyCoverageSnapshots: vi.fn().mockResolvedValue([]),
    auditNoveltyCoverageRecalculation: vi.fn(),
    auditNoveltyCoverageRecalculationWithin: vi.fn(),
  };
});


/**
 * Trazabilidad de autoria (2026-08-18): cierra el hueco de auditoria en el
 * flujo de cierres/correcciones (antes ninguna de estas 6 funciones llamaba
 * a auditService.register) y confirma que las nuevas FK sobre ShiftTemplate/
 * DoubleHourRule mapean un userId inexistente a un error prolijo.
 */
vi.mock("../../shared/prisma/client", () => ({
  prisma: {
    employee: { count: vi.fn(), findMany: vi.fn() },
    timeEntry: { groupBy: vi.fn(), findFirst: vi.fn(), findMany: vi.fn().mockResolvedValue([]), update: vi.fn() },
    hourConceptBreakdown: { findMany: vi.fn().mockResolvedValue([]) },
    // Catálogo de conceptos de la exportación para liquidación.
    hourConcept: { findMany: vi.fn().mockResolvedValue([]) },
    // Francos (EMPLOYEE_DAY_OFF.md §7): el snapshot del cierre los aplica; sin francos por default.
    employeeDayOff: { findMany: vi.fn().mockResolvedValue([]) },
    noveltyDayCoverage: { findMany: vi.fn().mockResolvedValue([]) },
    novelty: { findMany: vi.fn().mockResolvedValue([]) },
    employeeHourConcept: { findMany: vi.fn().mockResolvedValue([]) },
    monthlyTimeClosure: { findMany: vi.fn(), findFirst: vi.fn(), findUnique: vi.fn(), update: vi.fn(), updateMany: vi.fn(), upsert: vi.fn() },
    // Bloqueantes operativos del cierre y su historial de exportación.
    attendancePunch: { findMany: vi.fn() },
    finnegansExportBatch: { findMany: vi.fn() },
    shiftTemplate: { create: vi.fn(), findUnique: vi.fn(), update: vi.fn(), delete: vi.fn() },
    // Etapa 5: quién usa la plantilla (recálculo de cobertura al inactivarla).
    shiftAssignment: { findMany: vi.fn().mockResolvedValue([]), findFirst: vi.fn().mockResolvedValue(null) },
    holidayWorkAssignment: { findMany: vi.fn().mockResolvedValue([]), findFirst: vi.fn().mockResolvedValue(null) },
    // R4.3b: sin membresías de rotación (camino legacy).
    shiftRotationCrewMember: { findFirst: vi.fn().mockResolvedValue(null) },
    doubleHourRule: { create: vi.fn(), findUnique: vi.fn(), findMany: vi.fn(), update: vi.fn(), delete: vi.fn() },
    sector: { findUnique: vi.fn(), findMany: vi.fn().mockResolvedValue([]) },
    company: { findMany: vi.fn().mockResolvedValue([]) },
    position: { findMany: vi.fn().mockResolvedValue([]) },
    specialHourRuleApplication: { deleteMany: vi.fn() },
    systemNotification: { findMany: vi.fn(), count: vi.fn(), findFirst: vi.fn() },
    shiftAlert: { findMany: vi.fn() },
    workShift: { findMany: vi.fn(), findFirst: vi.fn().mockResolvedValue(null) },
    shiftRotationBlock: { findFirst: vi.fn().mockResolvedValue(null) },
    // Etapa 15G.2 (docs/decisions/ALERT_TO_NOVELTY_FLOW_15G2.md): enriquecimiento
    // de notificaciones "no asistió" (entityType AttendanceInactivityIncident)
    // con el mismo patrón ya usado para ShiftAlert/WorkShift/Employee.
    attendanceInactivityIncident: { findMany: vi.fn() },
    // PERF-5D: guarda del cierre contra post-proceso de fichadas sin terminar.
    clockPunchPostProcessJob: { count: vi.fn().mockResolvedValue(0) },
    user: { findMany: vi.fn().mockResolvedValue([]), findUnique: vi.fn().mockResolvedValue({ role: "NIVEL_1_RRHH", status: "ACTIVO" }) },
    // D-5: advisory locks del closurePeriodGuard dentro de las transacciones.
    $executeRaw: vi.fn().mockResolvedValue(0),
    $queryRaw: vi.fn().mockResolvedValue([]),
    // A8 §12.4: bloqueo FOR SHARE de destinos de reglas dentro de la transacción.
    $queryRawUnsafe: vi.fn().mockResolvedValue([]),
    $transaction: vi.fn(),
  },
}));

vi.mock("../audit/audit.service", () => ({
  auditService: { register: vi.fn().mockResolvedValue(null), registerWithin: vi.fn().mockResolvedValue(null) },
}));

// La reinterpretación de la historia tiene su propio test
// (specialHourReinterpretation.test.ts); acá sólo importa que el CRUD de
// reglas la invoque dentro de la misma transacción.
vi.mock("./specialHourReinterpretation", () => ({
  reinterpretSpecialHours: vi.fn().mockResolvedValue({ timeEntries: 0, breakdowns: 0, segments: 0, employees: 0, periods: [], rebuiltClosures: [], protectedPeriods: [], changes: { timeEntries: [], breakdowns: [], segments: [] } }),
}));

// Fila completa de DoubleHourRule (las columnas son NOT NULL en schema.prisma).
function ruleRow(overrides: Record<string, unknown>) {
  return {
    recurrenceType: "SEMANAL", fromDate: new Date("2026-01-01T00:00:00.000Z"), toDate: null, weekdays: [0], dates: [],
    multiplier: 2, kind: "OTRO", status: "ACTIVO", employees: [], excludedEmployees: [],
    ...overrides,
  };
}

const mockedPrisma = prisma as unknown as {
  employee: { count: Mock; findMany: Mock };
  timeEntry: { groupBy: Mock; findFirst: Mock; findMany: Mock; update: Mock };
  hourConceptBreakdown: { findMany: Mock };
  hourConcept: { findMany: Mock };
  monthlyTimeClosure: { findMany: Mock; findFirst: Mock; findUnique: Mock; update: Mock; updateMany: Mock; upsert: Mock };
  attendancePunch: { findMany: Mock };
  noveltyDayCoverage: { findMany: Mock };
  finnegansExportBatch: { findMany: Mock };
  shiftTemplate: { create: Mock; findUnique: Mock; update: Mock; delete: Mock };
  doubleHourRule: { create: Mock; findUnique: Mock; findMany: Mock; update: Mock; delete: Mock };
  sector: { findUnique: Mock; findMany: Mock };
  company: { findMany: Mock };
  position: { findMany: Mock };
  specialHourRuleApplication: { deleteMany: Mock };
  systemNotification: { findMany: Mock; count: Mock; findFirst: Mock };
  shiftAlert: { findMany: Mock };
  workShift: { findMany: Mock; findFirst: Mock };
  holidayWorkAssignment: { findMany: Mock; findFirst: Mock };
  attendanceInactivityIncident: { findMany: Mock };
  clockPunchPostProcessJob: { count: Mock };
  $executeRaw: Mock;
  $queryRaw: Mock;
  $queryRawUnsafe: Mock;
  $transaction: Mock;
};

function prismaKnownError(code: string) {
  return new Prisma.PrismaClientKnownRequestError("mock prisma error", { code, clientVersion: "0.0.0" });
}

const user = { id: "user-1", role: roles.rrhh } as unknown as Express.AuthUser;
const supervisor = { id: "user-2", role: roles.supervision } as unknown as Express.AuthUser;

beforeEach(() => {
  vi.clearAllMocks();
  mockedPrisma.employee.findMany.mockResolvedValue([]);
  mockedPrisma.clockPunchPostProcessJob.count.mockResolvedValue(0);
  // Sin bloqueantes operativos, cierres previos ni exportaciones por default.
  mockedPrisma.monthlyTimeClosure.findMany.mockResolvedValue([]);
  mockedPrisma.workShift.findMany.mockResolvedValue([]);
  mockedPrisma.attendancePunch.findMany.mockResolvedValue([]);
  mockedPrisma.attendanceInactivityIncident.findMany.mockResolvedValue([]);
  mockedPrisma.shiftAlert.findMany.mockResolvedValue([]);
  mockedPrisma.finnegansExportBatch.findMany.mockResolvedValue([]);
  // Forma interactiva (callback con tx) o array, como Prisma.
  mockedPrisma.$transaction.mockImplementation((arg: unknown) => (typeof arg === "function" ? (arg as (tx: unknown) => unknown)(mockedPrisma) : Promise.all(arg as unknown[])));
});

describe("workforceService — cierre directo y reapertura auditados", () => {
  it("closeClosures deja CERRADO y registra un AuditLog por cada cierre", async () => {
    mockedPrisma.employee.count.mockResolvedValue(1);
    mockedPrisma.timeEntry.groupBy.mockResolvedValue([]);
    mockedPrisma.monthlyTimeClosure.upsert.mockResolvedValue({ id: "closure-1", employeeId: "emp-1" });

    await workforceService.closeClosures("2026-08", ["emp-1"], supervisor);

    expect(auditService.register).toHaveBeenCalledWith(expect.objectContaining({ action: "UPDATE", entity: "MonthlyTimeClosure", entityId: "closure-1" }));
  });

  // docs/decisions/WORKED_TIME_ACCOUNTING_MODEL.md: el snapshot congela la
  // composición real (base, Horas normales residuales, dentro de la
  // jornada, adicionales, total trabajado y equivalencia) con el mismo
  // modelo y criterio de estado que la grilla por legajo.
  it("closeClosures congela la contabilidad del período: base 8 + Sereno 3 + Colectivo 1 en domingo x2 → real 9, equivalencia 18", async () => {
    mockedPrisma.employee.count.mockResolvedValue(1);
    mockedPrisma.timeEntry.groupBy.mockResolvedValue([{ employeeId: "emp-1", status: "APROBADO", _sum: { hours: 8 }, _count: 1 }]);
    mockedPrisma.timeEntry.findMany.mockResolvedValue([{ employeeId: "emp-1", day: 2, hours: 8, appliedMultiplier: 2 }]);
    mockedPrisma.hourConceptBreakdown.findMany.mockResolvedValue([
      { employeeId: "emp-1", day: 2, hourConceptId: "sereno", minutes: 180, appliedMultiplier: 2, startAt: null, endAt: null, hourConcept: { workTreatment: "WITHIN_BASE", code: "HOR-001", name: "Sereno" } },
      { employeeId: "emp-1", day: 2, hourConceptId: "colectivo", minutes: 60, appliedMultiplier: 2, startAt: null, endAt: null, hourConcept: { workTreatment: "ADDITIVE_TO_WORKED_TOTAL", code: "HOR-002", name: "Colectivo" } },
    ]);
    mockedPrisma.monthlyTimeClosure.upsert.mockResolvedValue({ id: "closure-1", employeeId: "emp-1" });

    await workforceService.closeClosures("2026-08", ["emp-1"], supervisor);

    expect(mockedPrisma.timeEntry.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ status: { in: ["APROBADO", "EN_REVISION"] }, hourConcept: { systemRole: "NORMAL_BASE" } }),
    }));
    expect(mockedPrisma.hourConceptBreakdown.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ status: { not: "RECHAZADO" } }),
    }));
    const snapshot = mockedPrisma.monthlyTimeClosure.upsert.mock.calls[0]![0].create.snapshot;
    expect(snapshot.accounting).toMatchObject({
      model: "WORKED_TIME_ACCOUNTING_V2",
      baseMinutes: 480,
      normalResidualMinutes: 300,
      withinBaseMinutes: 180,
      additiveMinutes: 60,
      totalWorkedMinutes: 540,
      settlement: { normalMinutes: 600, withinBaseMinutes: 360, additiveMinutes: 120, totalMinutes: 1080 },
    });
    expect(snapshot.accounting.concepts).toEqual(expect.arrayContaining([
      expect.objectContaining({ hourConceptId: "sereno", name: "Sereno", treatment: "WITHIN_BASE", realMinutes: 180, settlementMinutes: 360 }),
      expect.objectContaining({ hourConceptId: "colectivo", name: "Colectivo", treatment: "ADDITIVE_TO_WORKED_TOTAL", realMinutes: 60, settlementMinutes: 120 }),
    ]));
  });

  it("closeClosures snapshotea las Horas base por estado (systemRole NORMAL_BASE) sin inflarlas", async () => {
    mockedPrisma.employee.count.mockResolvedValue(1);
    mockedPrisma.timeEntry.groupBy.mockResolvedValue([]);
    mockedPrisma.monthlyTimeClosure.upsert.mockResolvedValue({ id: "closure-1", employeeId: "emp-1" });

    await workforceService.closeClosures("2026-08", ["emp-1"], supervisor);

    expect(mockedPrisma.timeEntry.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ hourConcept: { systemRole: "NORMAL_BASE" } }),
      }),
    );
  });

  it("Etapa 8F — el snapshot del cierre guarda exactamente el _sum.hours devuelto por Prisma, sin multiplicarlo de nuevo (hours ya es real desde 8F)", async () => {
    mockedPrisma.employee.count.mockResolvedValue(1);
    mockedPrisma.timeEntry.groupBy.mockResolvedValue([{ employeeId: "emp-1", status: "APROBADO", _sum: { hours: 8 }, _count: 3 }]);
    mockedPrisma.monthlyTimeClosure.upsert.mockResolvedValue({ id: "closure-1", employeeId: "emp-1" });

    await workforceService.closeClosures("2026-08", ["emp-1"], supervisor);

    expect(mockedPrisma.monthlyTimeClosure.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          snapshot: expect.objectContaining({ entries: [{ status: "APROBADO", hours: 8, records: 3 }] }),
        }),
      }),
    );
  });

  // PERF-5D (docs/decisions/F12_PERF_5.md): Motor B de una salida corre en el
  // post-proceso durable de la fichada; el cierre nunca congela desgloses
  // incompletos.
  it("PERF-5D — closeClosures procesa antes el post-proceso pendiente de esos legajos (tras validar alcance)", async () => {
    mockedPrisma.employee.count.mockResolvedValue(1);
    mockedPrisma.timeEntry.groupBy.mockResolvedValue([]);
    mockedPrisma.monthlyTimeClosure.upsert.mockResolvedValue({ id: "closure-1", employeeId: "emp-1" });
    const settle = vi.fn().mockResolvedValue({ attempted: 1 });

    await workforceService.closeClosures("2026-08", ["emp-1"], supervisor, undefined, { settleClockPunchPostProcess: settle });

    expect(settle).toHaveBeenCalledWith({ employeeIds: ["emp-1"] });
    expect(settle.mock.invocationCallOrder[0]).toBeGreaterThan(mockedPrisma.employee.count.mock.invocationCallOrder[0]!);
    expect(settle.mock.invocationCallOrder[0]).toBeLessThan(mockedPrisma.$transaction.mock.invocationCallOrder[0]!);
    expect(mockedPrisma.clockPunchPostProcessJob.count).toHaveBeenCalledWith({ where: { employeeId: { in: ["emp-1"] }, status: { not: "COMPLETED" }, periods: { has: "2026-08" } } });
  });

  it("PERF-5D — closeClosures se bloquea con 409 CLOCK_POSTPROCESS_PENDING si queda post-proceso sin terminar del período, sin escribir el cierre", async () => {
    mockedPrisma.employee.count.mockResolvedValue(1);
    mockedPrisma.clockPunchPostProcessJob.count.mockResolvedValue(2);

    await expect(workforceService.closeClosures("2026-08", ["emp-1"], supervisor)).rejects.toMatchObject({ statusCode: 409, code: "CLOCK_POSTPROCESS_PENDING" });

    expect(mockedPrisma.monthlyTimeClosure.upsert).not.toHaveBeenCalled();
    expect(auditService.register).not.toHaveBeenCalled();
  });

  it("PERF-5D — un legajo fuera de alcance no dispara el procesamiento pendiente", async () => {
    mockedPrisma.employee.count.mockResolvedValue(0);
    const settle = vi.fn();

    await expect(workforceService.closeClosures("2026-08", ["emp-1"], supervisor, undefined, { settleClockPunchPostProcess: settle })).rejects.toMatchObject({ code: "EMPLOYEE_SCOPE_FORBIDDEN" });
    expect(settle).not.toHaveBeenCalled();
  });

  it("closeClosures cierra directo en CERRADO, sin aprobación posterior ni notificación a RRHH", async () => {
    mockedPrisma.employee.count.mockResolvedValue(1);
    mockedPrisma.timeEntry.groupBy.mockResolvedValue([]);
    mockedPrisma.monthlyTimeClosure.upsert.mockResolvedValue({ id: "closure-1", employeeId: "emp-1", status: "CERRADO" });

    await workforceService.closeClosures("2026-08", ["emp-1"], supervisor);

    expect(mockedPrisma.monthlyTimeClosure.upsert).toHaveBeenCalledWith(expect.objectContaining({
      create: expect.objectContaining({ status: "CERRADO", closedByUserId: "user-2" }),
      update: expect.objectContaining({ status: "CERRADO", closedByUserId: "user-2" }),
    }));
  });

  it("closeClosures rechaza con 409 un período ya CERRADO, sin reescribir su snapshot", async () => {
    mockedPrisma.employee.count.mockResolvedValue(1);
    mockedPrisma.monthlyTimeClosure.findMany.mockResolvedValue([{ employeeId: "emp-1" }]);

    await expect(workforceService.closeClosures("2026-08", ["emp-1"], supervisor)).rejects.toMatchObject({ statusCode: 409, code: "MONTHLY_CLOSURE_ALREADY_CLOSED" });
    expect(mockedPrisma.monthlyTimeClosure.upsert).not.toHaveBeenCalled();
  });

  it("closeClosures bloquea con 409 sólo lo que puede cambiar horas, con el detalle agrupado por legajo", async () => {
    mockedPrisma.employee.count.mockResolvedValue(1);
    const ana = { id: "emp-1", legajo: "29", firstName: "Ana", lastName: "Prueba" };
    mockedPrisma.workShift.findMany.mockResolvedValue([{ id: "shift-1", status: "FALTA_SALIDA", startAt: new Date("2026-08-07T10:55:00.000Z"), endAt: null, maxAllowedMinutes: 720, employee: ana }]);
    mockedPrisma.shiftAlert.findMany.mockResolvedValue([{ id: "alert-1", actualAt: new Date("2026-08-12T15:00:00.000Z"), employee: ana }]);

    const error = await workforceService.closeClosures("2026-08", ["emp-1"], supervisor).catch((caught: unknown) => caught) as { message: string; details: { employees: Array<{ employee: { id: string }; blockers: Array<Record<string, unknown>> }> } };

    expect(error).toMatchObject({ statusCode: 409, code: "CLOSURE_HAS_OPERATIONAL_BLOCKERS" });
    expect(error.details.employees).toHaveLength(1);
    expect(error.details.employees[0]!.employee).toEqual(ana);
    expect(error.details.employees[0]!.blockers).toEqual([
      expect.objectContaining({ type: "INCOMPLETE_SHIFT", date: "2026-08-07", title: "Jornada sin salida registrada", resolution: expect.objectContaining({ module: "ATTENDANCE", path: "/asistencia?observationDate=2026-08-07" }) }),
      expect.objectContaining({ type: "MANUAL_CLOCK_CONFLICT", date: "2026-08-12", resolution: expect.objectContaining({ module: "HOURS", path: "/horas?period=2026-08" }) }),
    ]);
    expect(error.message).toContain("Prueba, Ana · Legajo 29: Jornada sin salida registrada (07/08/2026)");
    expect(error.message).not.toContain("emp-1");
    expect(mockedPrisma.monthlyTimeClosure.upsert).not.toHaveBeenCalled();
  });

  it("closeClosures: las observaciones informativas (inactividad, fichadas observadas) no bloquean", async () => {
    mockedPrisma.employee.count.mockResolvedValue(1);
    mockedPrisma.timeEntry.groupBy.mockResolvedValue([]);
    mockedPrisma.monthlyTimeClosure.upsert.mockResolvedValue({ id: "closure-1", employeeId: "emp-1", status: "CERRADO" });
    mockedPrisma.attendanceInactivityIncident.findMany.mockResolvedValue([{ employeeId: "emp-1", id: "inactivity-1" }]);
    mockedPrisma.attendancePunch.findMany.mockResolvedValue([{ employeeId: "emp-1", id: "punch-1" }]);

    await workforceService.closeClosures("2026-10", ["emp-1"], supervisor);

    expect(mockedPrisma.attendanceInactivityIncident.findMany).not.toHaveBeenCalled();
    expect(mockedPrisma.attendancePunch.findMany).not.toHaveBeenCalled();
    expect(mockedPrisma.monthlyTimeClosure.upsert).toHaveBeenCalledWith(expect.objectContaining({ create: expect.objectContaining({ status: "CERRADO" }) }));
  });

  it("closureBlockersMessage resume los bloqueantes que exceden el listado", () => {
    const employee = { id: "e", legajo: "1", firstName: "Uno", lastName: "Persona" };
    const blockers = Array.from({ length: 12 }, (_, index) => ({ id: `b${index}`, type: "INCOMPLETE_SHIFT" as const, employee: { ...employee, lastName: `Persona ${index}` }, date: "2026-10-27", title: "Jornada sin salida registrada", reason: "", action: "", resolution: { module: "ATTENDANCE" as const, label: "", path: "" } }));
    const message = closureBlockersMessage(blockers);
    expect(message).toContain("hay 12 pendientes que pueden cambiar las horas del período");
    expect(message).toContain("Persona 9, Uno · Legajo 1: Jornada sin salida registrada (27/10/2026)");
    expect(message).not.toContain("Persona 10,");
    expect(message).toContain("; y 2 más.");
  });

  it("closureBlockers: vista previa acotada al alcance y a legajos no cerrados, con novedades en revisión desde el snapshot", async () => {
    const ana = { id: "emp-1", legajo: "29", firstName: "Ana", lastName: "Prueba" };
    const beto = { id: "emp-2", legajo: "30", firstName: "Beto", lastName: "Alvarez" };
    mockedPrisma.employee.findMany.mockResolvedValueOnce([ana, beto]);
    mockedPrisma.workShift.findMany.mockResolvedValue([{ id: "shift-1", status: "ABIERTO", startAt: new Date("2026-10-27T13:39:00.000Z"), endAt: null, maxAllowedMinutes: 720, employee: ana }]);
    mockedPrisma.noveltyDayCoverage.findMany.mockResolvedValueOnce([{ employeeId: "emp-2" }]);
    const snapshots = await import("./closureSnapshot");
    const snapshotSpy = vi.spyOn(snapshots, "buildClosureSnapshots").mockResolvedValueOnce(new Map([["emp-2", { accounting: { novelty: { reviewDays: 1, reviewDates: ["2026-10-08"] } } }]]) as never);

    const result = await workforceService.closureBlockers("2026-10", supervisor);

    const where = mockedPrisma.employee.findMany.mock.calls[0]![0].where;
    expect(where).toMatchObject({ monthlyClosures: { none: { period: "2026-10", status: "CERRADO" } } });
    expect(where).toHaveProperty("assignments");
    expect(snapshotSpy).toHaveBeenCalledWith(expect.anything(), ["emp-2"], "2026-10");
    expect(result.totals).toEqual({ employees: 2, blockers: 2 });
    expect(result.employees.map((group) => group.employee.legajo)).toEqual(["30", "29"]);
    expect(result.employees[0]!.blockers[0]).toMatchObject({ type: "NOVELTY_REVIEW", date: "2026-10-08", resolution: { module: "EMPLOYEE_HOURS", path: "/horas/emp-2?period=2026-10" } });
    expect(result.employees[1]!.blockers[0]).toMatchObject({ type: "OPEN_SHIFT", date: "2026-10-27", resolution: { module: "ATTENDANCE", path: "/asistencia?date=2026-10-27" } });
    snapshotSpy.mockRestore();
  });

  it("reopenClosure reabre a ABIERTO con motivo, actor y AuditLog", async () => {
    mockedPrisma.monthlyTimeClosure.findFirst.mockResolvedValue({ id: "closure-1", employeeId: "emp-1", period: "2026-08", status: "CERRADO" });
    mockedPrisma.monthlyTimeClosure.findUnique.mockResolvedValue({ status: "CERRADO" });
    mockedPrisma.monthlyTimeClosure.update.mockResolvedValue({ id: "closure-1", employeeId: "emp-1", period: "2026-08", status: "ABIERTO" });

    await workforceService.reopenClosure("closure-1", { reason: "falta revisar horas extra", acknowledgeExportedHistory: false }, supervisor);

    expect(mockedPrisma.monthlyTimeClosure.update).toHaveBeenCalledWith({ where: { id: "closure-1" }, data: expect.objectContaining({ status: "ABIERTO", reopenedByUserId: "user-2", reopenReason: "falta revisar horas extra" }) });
    expect(auditService.register).toHaveBeenCalledWith(expect.objectContaining({ entity: "MonthlyTimeClosure", entityId: "closure-1" }));
  });

  it("reopenClosure respeta el alcance del usuario: un cierre fuera de alcance → 404", async () => {
    mockedPrisma.monthlyTimeClosure.findFirst.mockResolvedValue(null);

    await expect(workforceService.reopenClosure("closure-1", { reason: "motivo válido", acknowledgeExportedHistory: false }, supervisor)).rejects.toMatchObject({ statusCode: 404, code: "MONTHLY_CLOSURE_NOT_FOUND" });
    expect(mockedPrisma.monthlyTimeClosure.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ id: "closure-1", employee: expect.anything() }) }));
    expect(mockedPrisma.monthlyTimeClosure.update).not.toHaveBeenCalled();
  });

  it("reopenClosure de un período ABIERTO → 409", async () => {
    mockedPrisma.monthlyTimeClosure.findFirst.mockResolvedValue({ id: "closure-1", employeeId: "emp-1", period: "2026-08", status: "ABIERTO" });

    await expect(workforceService.reopenClosure("closure-1", { reason: "motivo válido", acknowledgeExportedHistory: false }, user)).rejects.toMatchObject({ statusCode: 409, code: "MONTHLY_CLOSURE_ALREADY_OPEN" });
    expect(mockedPrisma.monthlyTimeClosure.update).not.toHaveBeenCalled();
  });

  it("reopenClosure de un período exportado exige confirmación explícita y nunca toca los lotes exportados", async () => {
    mockedPrisma.monthlyTimeClosure.findFirst.mockResolvedValue({ id: "closure-1", employeeId: "emp-1", period: "2026-08", status: "CERRADO" });
    mockedPrisma.monthlyTimeClosure.findUnique.mockResolvedValue({ status: "CERRADO" });
    mockedPrisma.finnegansExportBatch.findMany.mockResolvedValue([{ id: "batch-1", version: 2, createdAt: new Date("2026-09-02T12:00:00.000Z") }]);
    mockedPrisma.monthlyTimeClosure.update.mockResolvedValue({ id: "closure-1", employeeId: "emp-1", period: "2026-08", status: "ABIERTO" });

    await expect(workforceService.reopenClosure("closure-1", { reason: "corrección de novedad", acknowledgeExportedHistory: false }, user)).rejects.toMatchObject({ statusCode: 409, code: "CLOSURE_REOPEN_EXPORTED_CONFIRMATION_REQUIRED" });
    expect(mockedPrisma.monthlyTimeClosure.update).not.toHaveBeenCalled();

    await workforceService.reopenClosure("closure-1", { reason: "corrección de novedad", acknowledgeExportedHistory: true }, user);
    expect(mockedPrisma.monthlyTimeClosure.update).toHaveBeenCalledTimes(1);
    expect(mockedPrisma.finnegansExportBatch).not.toHaveProperty("update");
  });
});

// Lenguaje de negocio en auditoría: "(legajo <employeeId>)" mostraba el UUID
// interno en Dashboard/Auditoría. Ahora: "Apellido, Nombre · Legajo N".
describe("workforceService — cierres y reaperturas auditan identidad humana, nunca el employeeId", () => {
  const juanId = "016dc01c-655d-4474-8319-67f1b8108c93";
  const anaId = "5b0e6f0a-1c2d-4e3f-8a9b-0c1d2e3f4a5b";
  const juan = { legajo: "30", firstName: "Juan", lastName: "Pérez" };
  const ana = { legajo: "31", firstName: "Ana", lastName: "Gómez" };
  const auditDescriptions = () => (auditService.register as Mock).mock.calls.map(([input]) => input.description as string);
  const expectNoEmployeeUuid = () => {
    for (const description of auditDescriptions()) {
      expect(description).not.toContain(juanId);
      expect(description).not.toContain(anaId);
    }
  };

  it("closeClosures de varios legajos resuelve todas las identidades en UNA consulta (sin N+1)", async () => {
    mockedPrisma.employee.count.mockResolvedValue(2);
    mockedPrisma.timeEntry.groupBy.mockResolvedValue([]);
    mockedPrisma.employee.findMany.mockResolvedValue([{ id: juanId, ...juan }, { id: anaId, ...ana }]);
    mockedPrisma.$transaction.mockResolvedValue([
      { id: "closure-1", employeeId: juanId },
      { id: "closure-2", employeeId: anaId },
    ]);

    await workforceService.closeClosures("2026-09", [juanId, anaId], supervisor);

    expect(mockedPrisma.employee.findMany).toHaveBeenCalledTimes(1);
    expect(mockedPrisma.employee.findMany).toHaveBeenCalledWith({
      where: { id: { in: [juanId, anaId] } },
      select: { id: true, legajo: true, firstName: true, lastName: true },
    });
    expect(auditDescriptions()).toEqual([
      "Se cerró definitivamente septiembre de 2026 de Pérez, Juan · Legajo 30.",
      "Se cerró definitivamente septiembre de 2026 de Gómez, Ana · Legajo 31.",
    ]);
  });

  it("reopenClosure describe período, persona y motivo", async () => {
    mockedPrisma.monthlyTimeClosure.findFirst.mockResolvedValue({ id: "closure-1", employeeId: juanId, period: "2026-09", status: "CERRADO", employee: juan });
    mockedPrisma.monthlyTimeClosure.findUnique.mockResolvedValue({ status: "CERRADO" });
    mockedPrisma.monthlyTimeClosure.update.mockResolvedValue({ id: "closure-1", employeeId: juanId, period: "2026-09", status: "ABIERTO" });

    await workforceService.reopenClosure("closure-1", { reason: "faltan horas", acknowledgeExportedHistory: false }, user);

    expect(auditDescriptions()).toEqual(["Se reabrió septiembre de 2026 de Pérez, Juan · Legajo 30 — motivo: faltan horas."]);
    expectNoEmployeeUuid();
  });
});

// Etapa 14G.8: `closures` ya era una sola query cada una (sin
// `$transaction`, sin antipatrón que corregir) -- estos tests fijan el
// contrato (scope, filtros, orden) que la cache backend nueva (§ workforce.
// controller.test.ts) debe preservar exactamente.
describe("workforceService.closures — contrato preservado (Etapa 14G.8)", () => {
  it("closures filtra por período y por el scope del usuario (employeeAccessWhere)", async () => {
    mockedPrisma.monthlyTimeClosure.findMany.mockResolvedValue([]);

    await workforceService.closures("2026-08", supervisor);

    expect(mockedPrisma.monthlyTimeClosure.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ period: "2026-08" }) }),
    );
  });

  it("closures ordena por apellido del empleado ascendente", async () => {
    mockedPrisma.monthlyTimeClosure.findMany.mockResolvedValue([]);

    await workforceService.closures("2026-08", user);

    expect(mockedPrisma.monthlyTimeClosure.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ orderBy: { employee: { lastName: "asc" } } }),
    );
  });

  it("closures devuelve las filas de la query más su historial de exportaciones Finnegans", async () => {
    const rows = [{ id: "closure-1", employeeId: "emp-1", period: "2026-08", status: "CERRADO" }, { id: "closure-2", employeeId: "emp-2", period: "2026-08", status: "ABIERTO" }];
    mockedPrisma.monthlyTimeClosure.findMany.mockResolvedValue(rows);
    const exportedAt = new Date("2026-09-02T12:00:00.000Z");
    mockedPrisma.finnegansExportBatch.findMany.mockResolvedValue([{ version: 1, createdAt: exportedAt, items: [{ employeeId: "emp-1" }, { employeeId: "emp-1" }] }]);

    const result = await workforceService.closures("2026-08", user);

    expect(result).toEqual([
      { ...rows[0], exportHistory: { count: 1, latestVersion: 1, latestExportedAt: exportedAt } },
      { ...rows[1], exportHistory: null },
    ]);
  });
});

describe("workforceService — FK reales sobre ShiftTemplate/DoubleHourRule", () => {
  const shiftTemplateRow = {
    id: "template-1",
    code: "T-1",
    name: "Turno",
    startTime: "08:00",
    endTime: "16:00",
    crossesMidnight: false,
    expectedMinutes: 480,
    shiftGroupId: null,
    shiftGroup: null,
    status: "ACTIVO",
    entryToleranceBeforeMinutes: 10,
    entryToleranceAfterMinutes: 10,
    exitToleranceBeforeMinutes: 10,
    exitToleranceAfterMinutes: 10,
    minimumMinutesForCompliance: 420,
    maximumInformativeMinutes: 600,
    missingOutAlertAfterMinutes: 60,
    absoluteOpenShiftLimitMinutes: 1_200,
  };

  it("createShiftTemplate mapea un userId inexistente (P2003) a un 400 prolijo", async () => {
    mockedPrisma.shiftTemplate.create.mockRejectedValue(prismaKnownError("P2003"));

    await expect(workforceService.createShiftTemplate({ code: "T-1", name: "Turno", startTime: "08:00", endTime: "16:00" }, RRHH_ACTOR)).rejects.toMatchObject({
      statusCode: 400,
      code: "RELATION_CONSTRAINT",
    });
  });

  it("createShiftTemplate funciona igual que antes con un userId real", async () => {
    mockedPrisma.shiftTemplate.create.mockResolvedValue({ id: "template-1", code: "T-1", name: "Turno" });

    const item = await workforceService.createShiftTemplate({ code: "T-1", name: "Turno", startTime: "08:00", endTime: "16:00" }, RRHH_ACTOR, { userId: "user-1" });

    expect(item.id).toBe("template-1");
    expect(auditService.register).toHaveBeenCalledWith(expect.objectContaining({ action: "CREATE", entity: "ShiftTemplate" }));
  });

  describe("turno sin horario fijo", () => {
    const unscheduledRow = { ...shiftTemplateRow, scheduleType: "SIN_HORARIO_FIJO", controlsDailyAbsence: false, startTime: null, endTime: null, expectedMinutes: null, minimumMinutesForCompliance: null };

    it("alta: nunca guarda horas, minutos, tolerancias ni mínimo", async () => {
      mockedPrisma.shiftTemplate.create.mockResolvedValue({ id: "template-1", code: "L-1", name: "Libre" });
      await workforceService.createShiftTemplate({ code: "L-1", name: "Libre", scheduleType: "SIN_HORARIO_FIJO", controlsDailyAbsence: true, entryToleranceAfterMinutes: 15, minimumMinutesForCompliance: 60 }, RRHH_ACTOR);
      expect(mockedPrisma.shiftTemplate.create.mock.calls.at(-1)![0].data).toMatchObject({ startTime: null, endTime: null, expectedMinutes: null, crossesMidnight: false, entryToleranceAfterMinutes: 0, minimumMinutesForCompliance: null, controlsDailyAbsence: true });
    });

    it.each([
      [unscheduledRow, { scheduleType: "PROGRAMADO", startTime: "08:00", endTime: "16:00" }, 409, "SHIFT_TEMPLATE_TYPE_IMMUTABLE"],
      [{ ...shiftTemplateRow, scheduleType: "PROGRAMADO" }, { scheduleType: "SIN_HORARIO_FIJO" }, 409, "SHIFT_TEMPLATE_TYPE_IMMUTABLE"],
      [unscheduledRow, { startTime: "08:00" }, 400, "SHIFT_TEMPLATE_SCHEDULE_NOT_ALLOWED"],
    ])("edición inválida %#: se rechaza sin escribir", async (row, input, statusCode, code) => {
      mockedPrisma.shiftTemplate.findUnique.mockResolvedValue(row);
      await expect(workforceService.updateShiftTemplate("template-1", input, RRHH_ACTOR)).rejects.toMatchObject({ statusCode, code });
      expect(mockedPrisma.shiftTemplate.update).not.toHaveBeenCalled();
    });

    it("cambiar el código espera a las fichadas pendientes; el nombre no", async () => {
      mockedPrisma.shiftTemplate.findUnique.mockResolvedValue(unscheduledRow);
      mockedPrisma.clockPunchPostProcessJob.count.mockResolvedValueOnce(1);
      await expect(workforceService.updateShiftTemplate("template-1", { code: "A-0" }, RRHH_ACTOR)).rejects.toMatchObject({ statusCode: 409, code: "SHIFT_TEMPLATE_RULES_PENDING_PUNCHES" });
      expect(mockedPrisma.shiftTemplate.update).not.toHaveBeenCalled();

      mockedPrisma.clockPunchPostProcessJob.count.mockClear();
      mockedPrisma.shiftTemplate.update.mockResolvedValue(unscheduledRow);
      await workforceService.updateShiftTemplate("template-1", { code: "T-1", name: "Otro nombre" }, RRHH_ACTOR);
      expect(mockedPrisma.clockPunchPostProcessJob.count).not.toHaveBeenCalled();
    });

    it("activa el control de ausencia diaria sin inventar un horario", async () => {
      mockedPrisma.shiftTemplate.findUnique.mockResolvedValue(unscheduledRow);
      mockedPrisma.shiftTemplate.update.mockResolvedValue({ ...unscheduledRow, controlsDailyAbsence: true });
      await workforceService.updateShiftTemplate("template-1", { controlsDailyAbsence: true }, RRHH_ACTOR);
      expect(mockedPrisma.shiftTemplate.update.mock.calls.at(-1)![0].data).toMatchObject({ controlsDailyAbsence: true, startTime: null, endTime: null, expectedMinutes: null });
    });
  });

  it("no reescribe el horario de una plantilla que ya rigió", async () => {
    mockedPrisma.shiftTemplate.findUnique.mockResolvedValue(shiftTemplateRow);
    mockedPrisma.workShift.findFirst.mockResolvedValueOnce({ id: "shift-1" });

    await expect(workforceService.updateShiftTemplate("template-1", { startTime: "09:00" }, RRHH_ACTOR)).rejects.toMatchObject({
      statusCode: 409,
      code: "SHIFT_TEMPLATE_SCHEDULE_LOCKED",
      details: { workShift: true },
    });

    expect(lockNoveltyCoverageGlobally).toHaveBeenCalledWith(mockedPrisma);
    expect(mockedPrisma.shiftTemplate.update).not.toHaveBeenCalled();
  });

  it("no cambia tolerancias mientras haya una entrada fija sin snapshot", async () => {
    mockedPrisma.shiftTemplate.findUnique.mockResolvedValue(shiftTemplateRow);
    mockedPrisma.clockPunchPostProcessJob.count.mockResolvedValueOnce(2);

    await expect(workforceService.updateShiftTemplate("template-1", { entryToleranceAfterMinutes: 15 }, RRHH_ACTOR)).rejects.toMatchObject({
      statusCode: 409,
      code: "SHIFT_TEMPLATE_RULES_PENDING_PUNCHES",
      details: { pending: 2 },
    });

    expect(mockedPrisma.shiftTemplate.update).not.toHaveBeenCalled();
  });

  it("permite cambiar tolerancias cuando no quedan entradas pendientes y no recalcula la jornada", async () => {
    mockedPrisma.shiftTemplate.findUnique.mockResolvedValue(shiftTemplateRow);
    mockedPrisma.shiftTemplate.update.mockResolvedValue({ ...shiftTemplateRow, entryToleranceAfterMinutes: 15 });

    await expect(workforceService.updateShiftTemplate("template-1", { entryToleranceAfterMinutes: 15 }, RRHH_ACTOR)).resolves.toMatchObject({ entryToleranceAfterMinutes: 15 });

    expect(mockedPrisma.shiftTemplate.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ entryToleranceAfterMinutes: 15 }) }));
    expect(recalculateNoveltyCoverage).not.toHaveBeenCalled();
  });

  it("no permite borrar un turno con asignaciones aunque no tenga jornadas", async () => {
    mockedPrisma.shiftTemplate.findUnique.mockResolvedValue({
      id: "template-1",
      code: "T-1",
      name: "Turno",
      _count: { workShifts: 0, assignments: 1, holidayWorkAssignments: 0 },
    });

    await expect(workforceService.removeShiftTemplate("template-1", RRHH_ACTOR)).rejects.toMatchObject({
      statusCode: 409,
      code: "SHIFT_TEMPLATE_HAS_ASSIGNMENTS",
      message: "No se puede eliminar el turno porque tiene asignaciones de empleados asociadas",
    });
    expect(mockedPrisma.shiftTemplate.delete).not.toHaveBeenCalled();
  });

  it("protege un turno con jornadas históricas: no lo inactiva ni lo borra", async () => {
    mockedPrisma.shiftTemplate.findUnique.mockResolvedValue({
      id: "template-1",
      code: "T-1",
      name: "Turno",
      _count: { workShifts: 2, assignments: 0, holidayWorkAssignments: 0 },
    });
    mockedPrisma.workShift.findFirst.mockResolvedValueOnce({ id: "shift-1" });

    await expect(workforceService.removeShiftTemplate("template-1", RRHH_ACTOR)).rejects.toMatchObject({ statusCode: 409, code: "SHIFT_TEMPLATE_HISTORY_LOCKED" });
    expect(mockedPrisma.shiftTemplate.delete).not.toHaveBeenCalled();
    expect(lockNoveltyCoverageGlobally).not.toHaveBeenCalled();
  });

  it("una convocatoria de feriado histórica también protege el turno", async () => {
    mockedPrisma.shiftTemplate.findUnique.mockResolvedValue({ id: "template-1", code: "T-1", name: "Turno", _count: { workShifts: 0, assignments: 0, holidayWorkAssignments: 1 } });
    mockedPrisma.holidayWorkAssignment.findFirst.mockResolvedValueOnce({ id: "holiday-1" });

    await expect(workforceService.removeShiftTemplate("template-1", RRHH_ACTOR)).rejects.toMatchObject({ statusCode: 409, code: "SHIFT_TEMPLATE_HISTORY_LOCKED" });
    expect(mockedPrisma.shiftTemplate.delete).not.toHaveBeenCalled();
    expect(mockedPrisma.$transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: "Serializable" });
    expect(auditService.registerWithin).not.toHaveBeenCalled();
  });

  it("borra un turno sin asignaciones ni jornadas", async () => {
    mockedPrisma.shiftTemplate.findUnique.mockResolvedValue({
      id: "template-1",
      code: "T-1",
      name: "Turno",
      _count: { workShifts: 0, assignments: 0, holidayWorkAssignments: 0 },
    });
    mockedPrisma.shiftTemplate.delete.mockResolvedValue({ id: "template-1" });

    await expect(workforceService.removeShiftTemplate("template-1", RRHH_ACTOR)).resolves.toEqual({ mode: "DELETED", id: "template-1", relatedWorkShifts: 0 });
    expect(mockedPrisma.shiftTemplate.delete).toHaveBeenCalledWith({ where: { id: "template-1" } });
  });

  // Eliminar = borrado físico SIEMPRE, sin importar vigencia ni estado. La
  // política anterior (regla ya iniciada → se inactivaba) se quitó: Inactivar
  // es el botón Power (PATCH status), no el tacho. Dentro de la transacción la
  // regla activa pasa a INACTIVO sólo para que el motor reinterprete sin ella;
  // termina borrada en la misma transacción.
  it.each([
    ["A — futura", { fromDate: new Date("2026-12-01T00:00:00.000Z"), toDate: null, status: "ACTIVO" }],
    ["B — activa y ya iniciada", { fromDate: new Date("2026-01-01T00:00:00.000Z"), toDate: null, status: "ACTIVO" }],
    ["C — inactiva y ya iniciada", { fromDate: new Date("2026-01-01T00:00:00.000Z"), toDate: null, status: "INACTIVO" }],
    ["D — ya finalizada", { fromDate: new Date("2026-01-01T00:00:00.000Z"), toDate: new Date("2026-03-31T00:00:00.000Z"), status: "ACTIVO" }],
  ])("regla %s → se elimina físicamente (DELETED), nunca se inactiva", async (_label, vigency) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-15T12:00:00.000Z"));
    mockedPrisma.doubleHourRule.findUnique.mockResolvedValue(ruleRow({ id: "rule-1", name: "Domingo", recurrenceType: "RANGO", employees: [], ...vigency }));
    try {
      await expect(workforceService.removeDoubleRule("rule-1")).resolves.toEqual({ mode: "DELETED", id: "rule-1" });
    } finally {
      vi.useRealTimers();
    }

    expect(mockedPrisma.specialHourRuleApplication.deleteMany).toHaveBeenCalledWith({ where: { doubleHourRuleId: "rule-1" } });
    expect(mockedPrisma.doubleHourRule.delete).toHaveBeenCalledWith({ where: { id: "rule-1" } });
    if (vigency.status === "ACTIVO") expect(mockedPrisma.doubleHourRule.update).toHaveBeenCalledWith({ where: { id: "rule-1" }, data: { status: "INACTIVO" } });
    else expect(mockedPrisma.doubleHourRule.update).not.toHaveBeenCalled();
    expect(auditService.registerWithin).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: "DELETE", entity: "DoubleHourRule", entityId: "rule-1" }));
  });

  it("regla inexistente → 404, sin borrar ni auditar", async () => {
    mockedPrisma.doubleHourRule.findUnique.mockResolvedValue(null);

    await expect(workforceService.removeDoubleRule("rule-x")).rejects.toMatchObject({ statusCode: 404, code: "DOUBLE_HOUR_RULE_NOT_FOUND" });
    expect(mockedPrisma.doubleHourRule.delete).not.toHaveBeenCalled();
    expect(auditService.register).not.toHaveBeenCalled();
  });

  it("createDoubleRule mapea un userId inexistente (P2003) a un 400 prolijo", async () => {
    mockedPrisma.doubleHourRule.create.mockRejectedValue(prismaKnownError("P2003"));

    await expect(workforceService.createDoubleRule({ name: "Regla", employeeIds: [] }, user)).rejects.toMatchObject({
      statusCode: 400,
      code: "RELATION_CONSTRAINT",
    });
  });

  it("no transforma otros errores no relacionados a FK", async () => {
    mockedPrisma.doubleHourRule.create.mockRejectedValue(prismaKnownError("P2025"));

    let caught: unknown;
    try {
      await workforceService.createDoubleRule({ name: "Regla", employeeIds: [] }, user);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
    expect(caught).not.toBeInstanceOf(AppError);
  });

  it("Etapa 8B (test 1) — crea una Hora Especial general (sin empresa/sector/centro de costo/puesto/empleados)", async () => {
    mockedPrisma.doubleHourRule.create.mockResolvedValue(ruleRow({ id: "rule-1", name: "Domingo" }));

    await workforceService.createDoubleRule({ name: "Domingo", recurrenceType: "SEMANAL", weekdays: [0], employeeIds: [] }, user);

    expect(mockedPrisma.doubleHourRule.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ employees: { create: [] } }) }),
    );
    const createdData = mockedPrisma.doubleHourRule.create.mock.calls[0]![0].data;
    expect(createdData.companyId).toBeUndefined();
    expect(createdData.sectorId).toBeUndefined();
  });

  it("Etapa 8B (test 2) — crea una Hora Especial con empresa pero sin empleados", async () => {
    mockedPrisma.doubleHourRule.create.mockResolvedValue(ruleRow({ id: "rule-2", name: "Domingo Odwyer" }));

    await workforceService.createDoubleRule({ name: "Domingo Odwyer", recurrenceType: "SEMANAL", weekdays: [0], companyId: "company-odwyer", employeeIds: [] }, user);

    expect(mockedPrisma.doubleHourRule.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ companyId: "company-odwyer", employees: { create: [] } }) }),
    );
  });

  it("Etapa 8B (test 3) — crea una Hora Especial con empresa + sector pero sin empleados", async () => {
    mockedPrisma.doubleHourRule.create.mockResolvedValue(ruleRow({ id: "rule-3", name: "Domingo Pañol" }));
    mockedPrisma.sector.findUnique.mockResolvedValue({ name: "Pañol", businessUnitId: null });

    await workforceService.createDoubleRule({ name: "Domingo Pañol", recurrenceType: "SEMANAL", weekdays: [0], companyId: "company-odwyer", sectorId: "sector-panol", employeeIds: [] }, user);

    expect(mockedPrisma.doubleHourRule.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ companyId: "company-odwyer", sectorId: "sector-panol", employees: { create: [] } }) }),
    );
  });

  it("Etapa 8B (test 4) — crea una Hora Especial con empleados específicos (comportamiento preexistente, sigue igual)", async () => {
    mockedPrisma.doubleHourRule.create.mockResolvedValue(ruleRow({ id: "rule-4", name: "Domingo Pañol" }));

    await workforceService.createDoubleRule({ name: "Domingo Pañol", recurrenceType: "SEMANAL", weekdays: [0], employeeIds: ["juan", "pedro", "carlos"] }, user);

    expect(mockedPrisma.doubleHourRule.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ employees: { create: [{ employeeId: "juan" }, { employeeId: "pedro" }, { employeeId: "carlos" }] } }) }),
    );
  });

  it("Etapa 8B — crea una Hora Especial de fechas específicas (FECHA) con varias fechas cargadas (feriados)", async () => {
    mockedPrisma.doubleHourRule.create.mockResolvedValue(ruleRow({ id: "rule-5", name: "Feriados 2026" }));
    const navidad = new Date("2026-12-25");
    const anioNuevo = new Date("2027-01-01");

    await workforceService.createDoubleRule({ name: "Feriados 2026", recurrenceType: "FECHA", employeeIds: [], dates: [{ date: navidad, isActive: true }, { date: anioNuevo, isActive: true }] }, user);

    expect(mockedPrisma.doubleHourRule.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ dates: { create: [{ date: navidad, isActive: true }, { date: anioNuevo, isActive: true }] } }) }),
    );
    // fromDate/toDate se derivan server-side como min/max de las fechas cargadas,
    // nunca se confía en lo que mande el cliente para una regla FECHA.
    expect(mockedPrisma.doubleHourRule.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ fromDate: navidad, toDate: anioNuevo }) }),
    );
  });

  it("Etapa 12B — crea una regla con kind FERIADO", async () => {
    mockedPrisma.doubleHourRule.create.mockResolvedValue(ruleRow({ id: "rule-feriado", name: "Feriado", kind: "FERIADO" }));

    await workforceService.createDoubleRule({ name: "Feriado", recurrenceType: "SEMANAL", weekdays: [0], employeeIds: [], kind: "FERIADO" }, user);

    expect(mockedPrisma.doubleHourRule.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ kind: "FERIADO" }) }));
  });

  it("Etapa 12B — crea una regla con kind DOMINGO", async () => {
    mockedPrisma.doubleHourRule.create.mockResolvedValue(ruleRow({ id: "rule-domingo", name: "Domingo", kind: "DOMINGO" }));

    await workforceService.createDoubleRule({ name: "Domingo", recurrenceType: "SEMANAL", weekdays: [0], employeeIds: [], kind: "DOMINGO" }, user);

    expect(mockedPrisma.doubleHourRule.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ kind: "DOMINGO" }) }));
  });

  it("Etapa 12B — crea una regla con kind JORNADA_ESPECIAL", async () => {
    mockedPrisma.doubleHourRule.create.mockResolvedValue(ruleRow({ id: "rule-jornada", name: "Jornada especial", kind: "JORNADA_ESPECIAL" }));

    await workforceService.createDoubleRule({ name: "Jornada especial", recurrenceType: "RANGO", employeeIds: [], kind: "JORNADA_ESPECIAL" }, user);

    expect(mockedPrisma.doubleHourRule.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ kind: "JORNADA_ESPECIAL" }) }));
  });

  it("Etapa 12B — crea una regla con kind OTRO (explícito)", async () => {
    mockedPrisma.doubleHourRule.create.mockResolvedValue(ruleRow({ id: "rule-otro", name: "Pedro", kind: "OTRO" }));

    await workforceService.createDoubleRule({ name: "Pedro", recurrenceType: "SEMANAL", weekdays: [0], employeeIds: [], kind: "OTRO" }, user);

    expect(mockedPrisma.doubleHourRule.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ kind: "OTRO" }) }));
  });

  it("A8 §12.4 — createDoubleRule rechaza una empresa archivada con su propio código", async () => {
    mockedPrisma.company.findMany.mockResolvedValueOnce([{ name: "Odwyer Vieja" }]);

    await expect(
      workforceService.createDoubleRule({ name: "Domingo", recurrenceType: "SEMANAL", weekdays: [0], companyId: "c-arch", employeeIds: [] }, user),
    ).rejects.toMatchObject({
      statusCode: 400,
      code: "DOUBLE_HOUR_RULE_DESTINATION_ARCHIVED",
      message: expect.stringContaining("Odwyer Vieja"),
    });
    expect(mockedPrisma.doubleHourRule.create).not.toHaveBeenCalled();
  });

  it("A8 §12.4 — createDoubleRule rechaza un puesto archivado", async () => {
    mockedPrisma.position.findMany.mockResolvedValueOnce([{ name: "Encargado Archivado" }]);

    await expect(
      workforceService.createDoubleRule({ name: "Rango", recurrenceType: "RANGO", weekdays: [1], positionId: "p-arch", employeeIds: [] }, user),
    ).rejects.toMatchObject({ statusCode: 400, code: "DOUBLE_HOUR_RULE_DESTINATION_ARCHIVED", message: expect.stringContaining("Encargado Archivado") });
    expect(mockedPrisma.doubleHourRule.create).not.toHaveBeenCalled();
  });

  it("A8 §12.4 — updateDoubleRule CONSERVA sin cambio una FK ya apuntando a un archivado", async () => {
    mockedPrisma.doubleHourRule.findUnique.mockResolvedValue({ id: "rule-arch", name: "Domingo", multiplier: 2, companyId: "c-arch", employees: [], excludedEmployees: [], dates: [] });
    mockedPrisma.doubleHourRule.update.mockResolvedValue(ruleRow({ id: "rule-arch", name: "Domingo", multiplier: 3 }));

    await workforceService.updateDoubleRule("rule-arch", { multiplier: 3 });

    expect(mockedPrisma.company.findMany).not.toHaveBeenCalled();
    expect(mockedPrisma.doubleHourRule.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ multiplier: 3 }) }));
  });

  it("A8 §12.4 — updateDoubleRule RECHAZA asignar por primera vez una empresa archivada", async () => {
    mockedPrisma.doubleHourRule.findUnique.mockResolvedValue({ id: "rule-new", name: "Domingo", multiplier: 2, companyId: null, employees: [], excludedEmployees: [], dates: [] });
    mockedPrisma.company.findMany.mockResolvedValueOnce([{ name: "Odwyer Vieja" }]);

    await expect(workforceService.updateDoubleRule("rule-new", { companyId: "c-arch" })).rejects.toMatchObject({
      statusCode: 400,
      code: "DOUBLE_HOUR_RULE_DESTINATION_ARCHIVED",
    });
    expect(mockedPrisma.doubleHourRule.update).not.toHaveBeenCalled();
  });

  it("A8 §12.4 — createDoubleRule: empresa archivada entre el rechazo temprano y el guardado → 400 sin crear (bloqueo FOR SHARE antes de leer)", async () => {
    mockedPrisma.company.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([{ name: "Odwyer Vieja" }]);

    await expect(
      workforceService.createDoubleRule({ name: "Domingo", recurrenceType: "SEMANAL", weekdays: [0], companyId: "c-1", employeeIds: [] }, user),
    ).rejects.toMatchObject({ statusCode: 400, code: "DOUBLE_HOUR_RULE_DESTINATION_ARCHIVED" });
    expect(mockedPrisma.$queryRawUnsafe).toHaveBeenCalledWith(expect.stringContaining('FROM "Company" WHERE "id" = $1 FOR SHARE'), "c-1");
    expect(mockedPrisma.$queryRawUnsafe.mock.invocationCallOrder[0]).toBeLessThan(mockedPrisma.company.findMany.mock.invocationCallOrder[1]!);
    expect(mockedPrisma.doubleHourRule.create).not.toHaveBeenCalled();
  });

  it("A8 §12.4 — updateDoubleRule compara contra las FKs leídas DENTRO de la transacción: una asignación que allí resulta nueva hacia un archivado se rechaza", async () => {
    // Fuera: la regla ya apuntaba a c-arch (se conservaría). Dentro: otra edición la había quitado.
    mockedPrisma.doubleHourRule.findUnique
      .mockResolvedValueOnce({ id: "rule-1", name: "Domingo", multiplier: 2, companyId: "c-arch", employees: [], excludedEmployees: [], dates: [] })
      .mockResolvedValueOnce({ companyId: null, sectorId: null, positionId: null, employees: [], excludedEmployees: [], dates: [] });
    mockedPrisma.company.findMany.mockResolvedValueOnce([{ name: "Odwyer Vieja" }]);

    await expect(workforceService.updateDoubleRule("rule-1", { companyId: "c-arch" })).rejects.toMatchObject({ code: "DOUBLE_HOUR_RULE_DESTINATION_ARCHIVED" });
    expect(mockedPrisma.$queryRawUnsafe).toHaveBeenCalledWith(expect.stringContaining("FOR SHARE"), "c-arch");
    expect(mockedPrisma.doubleHourRule.update).not.toHaveBeenCalled();
  });

  it("A8 §12.4 — updateDoubleRule conserva sin cambio la FK preexistente leída en la transacción: no bloquea ni consulta archivo", async () => {
    mockedPrisma.doubleHourRule.findUnique
      .mockResolvedValueOnce({ id: "rule-arch", name: "Domingo", multiplier: 2, companyId: "c-arch", employees: [], excludedEmployees: [], dates: [] })
      .mockResolvedValueOnce({ companyId: "c-arch", sectorId: null, positionId: null, employees: [], excludedEmployees: [], dates: [] });
    mockedPrisma.doubleHourRule.update.mockResolvedValue(ruleRow({ id: "rule-arch", name: "Domingo", multiplier: 3 }));

    await workforceService.updateDoubleRule("rule-arch", { companyId: "c-arch", multiplier: 3 });

    expect(mockedPrisma.$queryRawUnsafe).not.toHaveBeenCalled();
    expect(mockedPrisma.company.findMany).not.toHaveBeenCalled();
    expect(mockedPrisma.doubleHourRule.update).toHaveBeenCalled();
  });

  it("Etapa 12B — updateDoubleRule reclasifica el kind de una regla existente sin tocar el resto", async () => {
    mockedPrisma.doubleHourRule.findUnique.mockResolvedValue({ id: "rule-domingo", name: "Domingo", kind: "OTRO", employees: [], excludedEmployees: [], dates: [] });
    mockedPrisma.doubleHourRule.update.mockResolvedValue(ruleRow({ id: "rule-domingo", name: "Domingo", kind: "DOMINGO" }));

    await workforceService.updateDoubleRule("rule-domingo", { kind: "DOMINGO" });

    expect(mockedPrisma.doubleHourRule.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ kind: "DOMINGO" }) }));
  });

  it("Etapa 12B — calendarPreview sin kind mantiene el comportamiento anterior (sin filtro adicional en el where)", async () => {
    mockedPrisma.doubleHourRule.findMany.mockResolvedValue([]);

    await workforceService.calendarPreview(new Date("2026-08-01"), new Date("2026-08-02"));

    const where = mockedPrisma.doubleHourRule.findMany.mock.calls[0]![0].where;
    expect(where.kind).toBeUndefined();
  });

  it("Etapa 12B — calendarPreview con kind pasa el filtro exacto al where de Prisma", async () => {
    mockedPrisma.doubleHourRule.findMany.mockResolvedValue([]);

    await workforceService.calendarPreview(new Date("2026-08-01"), new Date("2026-08-02"), "FERIADO");

    const where = mockedPrisma.doubleHourRule.findMany.mock.calls[0]![0].where;
    expect(where.kind).toBe("FERIADO");
  });

  it("Etapa 12B — calendarPreview con kind=FERIADO sólo devuelve reglas clasificadas como feriado: una regla 'Pedro' con kind FERIADO aparece, una 'Feriados' con kind OTRO no", async () => {
    const day = new Date("2026-08-16T00:00:00.000Z");
    const pedroFeriado = { id: "pedro", name: "Pedro", recurrenceType: "FECHA" as const, fromDate: day, toDate: day, weekdays: [], priority: 0, multiplier: 2, kind: "FERIADO" as const, companyId: null, sectorId: null, costCenterId: null, positionId: null, employees: [], excludedEmployees: [], dates: [{ date: day, isActive: true }] };
    const feriadosOtro = { id: "feriados-otro", name: "Feriados", recurrenceType: "FECHA" as const, fromDate: day, toDate: day, weekdays: [], priority: 0, multiplier: 2, kind: "OTRO" as const, companyId: null, sectorId: null, costCenterId: null, positionId: null, employees: [], excludedEmployees: [], dates: [{ date: day, isActive: true }] };
    // El mock simula lo que Postgres devolvería ya filtrado por `where.kind` —
    // el objetivo de este test es la construcción de la query + el pass-through
    // de `kind` en la respuesta, no la ejecución real del filtro SQL.
    mockedPrisma.doubleHourRule.findMany.mockImplementation((args: { where?: { kind?: string } }) =>
      Promise.resolve(args?.where?.kind ? [pedroFeriado, feriadosOtro].filter((r) => r.kind === args.where!.kind) : [pedroFeriado, feriadosOtro]),
    );

    const filtered = await workforceService.calendarPreview(day, day, "FERIADO");
    expect(filtered).toEqual([{ date: "2026-08-16", rules: [expect.objectContaining({ id: "pedro", name: "Pedro", kind: "FERIADO" })], hasOverlap: false, hasConflict: false }]);

    const unfiltered = await workforceService.calendarPreview(day, day);
    expect(unfiltered[0]!.rules.map((r) => r.id).sort()).toEqual(["feriados-otro", "pedro"]);
  });

  it("Etapa 12B — calendarPreview con kind=FERIADO no incluye reglas clasificadas como DOMINGO", async () => {
    const day = new Date("2026-08-16T00:00:00.000Z");
    const domingo = { id: "domingo", name: "Domingo", recurrenceType: "SEMANAL" as const, fromDate: new Date("2026-01-01"), toDate: null, weekdays: [0], priority: 0, multiplier: 2, kind: "DOMINGO" as const, companyId: null, sectorId: null, costCenterId: null, positionId: null, employees: [], excludedEmployees: [], dates: [] };
    mockedPrisma.doubleHourRule.findMany.mockImplementation((args: { where?: { kind?: string } }) =>
      Promise.resolve(args?.where?.kind ? [] : [domingo]),
    );

    const filtered = await workforceService.calendarPreview(day, day, "FERIADO");
    expect(filtered).toEqual([]);

    const unfiltered = await workforceService.calendarPreview(day, day);
    expect(unfiltered).toEqual([{ date: "2026-08-16", rules: [expect.objectContaining({ id: "domingo", kind: "DOMINGO" })], hasOverlap: false, hasConflict: false }]);
  });

  it("Etapa 12D — holidayDatesInRange reutiliza calendarPreview(kind=FERIADO), sin duplicar el cálculo de calendario", async () => {
    mockedPrisma.doubleHourRule.findMany.mockResolvedValue([]);

    await workforceService.holidayDatesInRange(new Date("2026-08-01"), new Date("2026-08-31"));

    const where = mockedPrisma.doubleHourRule.findMany.mock.calls[0]![0].where;
    expect(where.kind).toBe("FERIADO");
  });

  it("Etapa 12D — holidayDatesInRange devuelve una forma angosta: sólo date y rules[{id,name}], sin multiplier/priority/hasOverlap/hasConflict", async () => {
    const day = new Date("2026-08-16T00:00:00.000Z");
    const pedroFeriado = { id: "pedro", name: "Pedro", recurrenceType: "FECHA" as const, fromDate: day, toDate: day, weekdays: [], priority: 3, multiplier: 2, kind: "FERIADO" as const, companyId: null, sectorId: null, costCenterId: null, positionId: null, employees: [], excludedEmployees: [], dates: [{ date: day, isActive: true }] };
    mockedPrisma.doubleHourRule.findMany.mockResolvedValue([pedroFeriado]);

    const result = await workforceService.holidayDatesInRange(day, day);

    expect(result).toEqual([{ date: "2026-08-16", rules: [{ id: "pedro", name: "Pedro" }] }]);
  });

  it("Etapa 12D — una regla 'Pedro' clasificada FERIADO aparece en holidayDatesInRange; una 'Feriados' clasificada OTRO no", async () => {
    const day = new Date("2026-08-16T00:00:00.000Z");
    const pedroFeriado = { id: "pedro", name: "Pedro", recurrenceType: "FECHA" as const, fromDate: day, toDate: day, weekdays: [], priority: 0, multiplier: 2, kind: "FERIADO" as const, companyId: null, sectorId: null, costCenterId: null, positionId: null, employees: [], excludedEmployees: [], dates: [{ date: day, isActive: true }] };
    const feriadosOtro = { id: "feriados-otro", name: "Feriados", recurrenceType: "FECHA" as const, fromDate: day, toDate: day, weekdays: [], priority: 0, multiplier: 2, kind: "OTRO" as const, companyId: null, sectorId: null, costCenterId: null, positionId: null, employees: [], excludedEmployees: [], dates: [{ date: day, isActive: true }] };
    mockedPrisma.doubleHourRule.findMany.mockImplementation((args: { where?: { kind?: string } }) =>
      Promise.resolve([pedroFeriado, feriadosOtro].filter((r) => r.kind === args?.where?.kind)),
    );

    const result = await workforceService.holidayDatesInRange(day, day);

    expect(result).toEqual([{ date: "2026-08-16", rules: [{ id: "pedro", name: "Pedro" }] }]);
  });

  it("Etapa 12D — una regla clasificada DOMINGO no aparece en holidayDatesInRange", async () => {
    const day = new Date("2026-08-16T00:00:00.000Z");
    const domingo = { id: "domingo", name: "Domingo", recurrenceType: "SEMANAL" as const, fromDate: new Date("2026-01-01"), toDate: null, weekdays: [0], priority: 0, multiplier: 2, kind: "DOMINGO" as const, companyId: null, sectorId: null, costCenterId: null, positionId: null, employees: [], excludedEmployees: [], dates: [] };
    mockedPrisma.doubleHourRule.findMany.mockImplementation((args: { where?: { kind?: string } }) =>
      Promise.resolve(args?.where?.kind === "DOMINGO" ? [] : args?.where?.kind ? [] : [domingo]),
    );

    const result = await workforceService.holidayDatesInRange(day, day);

    expect(result).toEqual([]);
  });

  it("Etapa 8B — calendarPreview marca hasOverlap cuando dos reglas con alcances no excluyentes matchean el mismo día", async () => {
    const sunday = new Date("2026-08-16T00:00:00.000Z");
    mockedPrisma.doubleHourRule.findMany.mockResolvedValue([
      { id: "domingo", name: "Domingo", recurrenceType: "SEMANAL", fromDate: new Date("2026-01-01"), toDate: null, weekdays: [0], priority: 1, multiplier: 2, companyId: null, sectorId: null, costCenterId: null, positionId: null, employees: [], excludedEmployees: [], dates: [] },
      { id: "feriado", name: "Feriado", recurrenceType: "FECHA", fromDate: new Date("2026-08-16"), toDate: null, weekdays: [], priority: 1, multiplier: 2, companyId: null, sectorId: null, costCenterId: null, positionId: null, employees: [], excludedEmployees: [], dates: [{ date: sunday, isActive: true }] },
    ]);

    const days = await workforceService.calendarPreview(sunday, sunday);

    expect(days).toEqual([{ date: "2026-08-16", rules: expect.arrayContaining([expect.objectContaining({ id: "domingo" }), expect.objectContaining({ id: "feriado" })]), hasOverlap: true, hasConflict: true }]);
  });

  it("Etapa 8B — calendarPreview NO marca overlap cuando los alcances configurados son mutuamente excluyentes (empresas distintas)", async () => {
    const sunday = new Date("2026-08-16T00:00:00.000Z");
    mockedPrisma.doubleHourRule.findMany.mockResolvedValue([
      { id: "domingo-odwyer", name: "Domingo Odwyer", recurrenceType: "SEMANAL", fromDate: new Date("2026-01-01"), toDate: null, weekdays: [0], priority: 1, multiplier: 2, companyId: "odwyer", sectorId: null, costCenterId: null, positionId: null, employees: [], excludedEmployees: [], dates: [] },
      { id: "domingo-tropa", name: "Domingo Tropa", recurrenceType: "SEMANAL", fromDate: new Date("2026-01-01"), toDate: null, weekdays: [0], priority: 1, multiplier: 1, companyId: "tropa", sectorId: null, costCenterId: null, positionId: null, employees: [], excludedEmployees: [], dates: [] },
    ]);

    const days = await workforceService.calendarPreview(sunday, sunday);

    expect(days[0]).toMatchObject({ hasOverlap: false, hasConflict: false });
  });

  it("Etapa 8B — calendarPreview no incluye días sin ninguna regla matcheando (payload chico)", async () => {
    mockedPrisma.doubleHourRule.findMany.mockResolvedValue([
      { id: "domingo", name: "Domingo", recurrenceType: "SEMANAL", fromDate: new Date("2026-01-01"), toDate: null, weekdays: [0], priority: 1, multiplier: 2, companyId: null, sectorId: null, costCenterId: null, positionId: null, employees: [], excludedEmployees: [], dates: [] },
    ]);

    const days = await workforceService.calendarPreview(new Date("2026-08-17"), new Date("2026-08-18")); // lunes y martes, ninguno domingo

    expect(days).toEqual([]);
  });

  it("Etapa 8B (corrección) — calendarPreview muestra CADA fecha de una regla 'Feriado' con varias fechas, no sólo la primera", async () => {
    const anioNuevo = new Date("2026-01-01");
    const nueveDeJulio = new Date("2026-07-09");
    const navidad = new Date("2026-12-25");
    mockedPrisma.doubleHourRule.findMany.mockResolvedValue([
      { id: "feriado", name: "Feriado", recurrenceType: "FECHA", fromDate: anioNuevo, toDate: navidad, weekdays: [], priority: 1, multiplier: 2, companyId: null, sectorId: null, costCenterId: null, positionId: null, employees: [], excludedEmployees: [], dates: [{ date: anioNuevo, isActive: true }, { date: nueveDeJulio, isActive: true }, { date: navidad, isActive: true }] },
    ]);

    const days = await workforceService.calendarPreview(anioNuevo, navidad);

    expect(days.map((day) => day.date)).toEqual(["2026-01-01", "2026-07-09", "2026-12-25"]);
    expect(days.every((day) => day.rules[0]!.id === "feriado")).toBe(true);
  });

  it("Etapa 8B (corrección) — updateDoubleRule reemplaza el set completo de fechas de una regla FECHA existente (agregar + quitar en la misma operación)", async () => {
    mockedPrisma.doubleHourRule.findUnique.mockResolvedValue({
      id: "rule-feriado",
      name: "Feriado",
      recurrenceType: "FECHA",
      employees: [], excludedEmployees: [],
      dates: [{ id: "date-1", date: new Date("2026-12-25"), isActive: true }],
    });
    mockedPrisma.doubleHourRule.update.mockResolvedValue(ruleRow({ id: "rule-feriado", name: "Feriado" }));
    const anioNuevo = new Date("2027-01-01");
    const nueveDeJulio = new Date("2026-07-09");

    await workforceService.updateDoubleRule("rule-feriado", { dates: [{ date: anioNuevo, isActive: true }, { date: nueveDeJulio, isActive: false }] });

    expect(mockedPrisma.doubleHourRule.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          dates: { deleteMany: {}, create: [{ date: anioNuevo, isActive: true }, { date: nueveDeJulio, isActive: false }] },
        }),
      }),
    );
  });
});

// Etapa 14G.6: `$transaction([...])` -> `Promise.all([...])` (listado + count
// sobre el cliente global, sin $transaction).
// Etapa "orden por fecha efectiva" (docs/decisions/NOTIFICATIONS_EVENT_ORDER.md):
// orden (eventAt, createdAt, id) DESC, filtro Desde/Hasta y cursor estable se
// resuelven en la DB. Para probar la SEMÁNTICA (no sólo la forma de la query),
// `useNotificationTable` evalúa en memoria el mismo subconjunto de where/orderBy
// de Prisma que usa el servicio sobre una tabla de filas fijas.
type NotificationTableRow = { id: string; recipientUserId: string; status: "NO_LEIDA" | "LEIDA"; eventAt: Date; lastActivityAt: Date; operationalDate: Date | null; revision: number; createdAt: Date; entityType: string | null; entityId: string | null };

function compareValues(left: unknown, right: unknown) {
  const a = left instanceof Date ? left.getTime() : (left as string | number);
  const b = right instanceof Date ? right.getTime() : (right as string | number);
  return a < b ? -1 : a > b ? 1 : 0;
}

function matchesWhere(row: Record<string, unknown>, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([key, condition]) => {
    if (key === "AND") return (condition as Record<string, unknown>[]).every((item) => matchesWhere(row, item));
    if (key === "OR") return (condition as Record<string, unknown>[]).some((item) => matchesWhere(row, item));
    if (key === "NOT") return !matchesWhere(row, condition as Record<string, unknown>);
    if (condition instanceof Date || typeof condition !== "object" || condition === null) return compareValues(row[key], condition) === 0;
    return Object.entries(condition).every(([operator, operand]) => {
      const order = compareValues(row[key], operand);
      if (operator === "lt") return order < 0;
      if (operator === "lte") return order <= 0;
      if (operator === "gt") return order > 0;
      if (operator === "gte") return order >= 0;
      throw new Error(`Operador no soportado por la tabla en memoria: ${operator}`);
    });
  });
}

function useNotificationTable(rows: NotificationTableRow[]) {
  const select = (where: Record<string, unknown>, orderBy: ReadonlyArray<Partial<Record<string, "asc" | "desc">>>) =>
    rows.filter((row) => matchesWhere(row, where)).sort((left, right) => {
      for (const clause of orderBy) {
        const [field, direction] = Object.entries(clause)[0]!;
        const order = compareValues(left[field as keyof NotificationTableRow], right[field as keyof NotificationTableRow]);
        if (order) return direction === "desc" ? -order : order;
      }
      return 0;
    });
  mockedPrisma.systemNotification.findMany.mockImplementation(async ({ where, orderBy, skip = 0, take }) => select(where, orderBy).slice(skip, skip + take));
  mockedPrisma.systemNotification.count.mockImplementation(async ({ where }) => select(where, []).length);
  mockedPrisma.systemNotification.findFirst.mockImplementation(async ({ where }) => select(where, NOTIFICATION_ORDER_BY)[0] ?? null);
}

// UUID determinístico: el orden de los `n` coincide con el orden de los ids.
function notificationId(n: number) {
  return `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
}

function notificationRow(n: number, overrides: Partial<NotificationTableRow> & { eventAt: Date; createdAt?: Date }): NotificationTableRow {
  return { id: notificationId(n), recipientUserId: "user-1", status: "NO_LEIDA", entityType: null, entityId: null, createdAt: overrides.eventAt, lastActivityAt: overrides.eventAt, operationalDate: null, revision: 1, ...overrides };
}

// 00:00 Argentina de un día — mismo valor que persiste un incidente (fecha calendario).
const arDay = (dateKey: string) => new Date(`${dateKey}T00:00:00.000-03:00`);
const arInstant = (dateKey: string, time: string) => new Date(`${dateKey}T${time}:00.000-03:00`);
const ids = (result: { items: Array<{ id: string }> }) => result.items.map((item) => item.id);
const query = (overrides: Partial<ListNotificationsQuery> = {}): ListNotificationsQuery => ({ page: 1, take: 20, ...overrides });

describe("workforceService.notifications — Etapa 9I + 14G.6 (paginación server-side, sin $transaction)", () => {
  beforeEach(() => useNotificationTable([]));

  it("no envuelve las queries en $transaction — corren sobre el cliente prisma global", async () => {
    await workforceService.notifications(query(), user);

    expect(mockedPrisma.$transaction).not.toHaveBeenCalled();
    expect(mockedPrisma.systemNotification.findMany).toHaveBeenCalledTimes(1);
    expect(mockedPrisma.systemNotification.count).toHaveBeenCalledTimes(1);
  });

  it("filtra siempre por el usuario autenticado — nunca mezcla notificaciones de otro usuario", async () => {
    useNotificationTable([notificationRow(1, { eventAt: arDay("2026-10-05") }), notificationRow(2, { eventAt: arDay("2026-10-05"), recipientUserId: "user-2" })]);

    expect(ids(await workforceService.notifications(query(), user))).toEqual([notificationId(1)]);
    expect(ids(await workforceService.notifications(query(), supervisor))).toEqual([notificationId(2)]);
    expect(mockedPrisma.systemNotification.count).toHaveBeenCalledWith({ where: { recipientUserId: "user-1" } });
  });

  it("ordena en la DB por lastActivityAt DESC, createdAt DESC, id DESC", async () => {
    await workforceService.notifications(query(), user);

    expect(mockedPrisma.systemNotification.findMany).toHaveBeenCalledWith(expect.objectContaining({ orderBy: [{ lastActivityAt: "desc" }, { createdAt: "desc" }, { id: "desc" }] }));
  });

  it("page/take (compatibilidad, sin cursor) — page 3 con take 10 pide skip:20 take:10", async () => {
    await workforceService.notifications(query({ page: 3, take: 10 }), user);

    expect(mockedPrisma.systemNotification.findMany).toHaveBeenCalledWith(expect.objectContaining({ skip: 20, take: 10 }));
  });

  it("sin resultados: items vacío y meta válida", async () => {
    const result = await workforceService.notifications(query(), user);

    expect(result).toEqual({ items: [], meta: { total: 0, page: 1, pageSize: 20, hasMore: false, nextCursor: null } });
  });

  it("enriquece con el empleado sólo las notificaciones de la página — la entidad de origen ya no aporta la fecha", async () => {
    useNotificationTable([notificationRow(1, { eventAt: arDay("2026-10-05"), entityType: "ShiftAlert", entityId: "alert-1" })]);
    mockedPrisma.shiftAlert.findMany.mockResolvedValue([{ id: "alert-1", actualAt: new Date("2026-10-07T12:00:00.000Z"), employee: { id: "emp-1", legajo: "100", firstName: "Ana", lastName: "Gomez" } }]);

    const result = await workforceService.notifications(query(), user);

    expect(mockedPrisma.shiftAlert.findMany).toHaveBeenCalledWith({ where: { id: { in: ["alert-1"] } }, select: { id: true, employee: { select: { id: true, legajo: true, firstName: true, lastName: true } } } });
    expect(result.items[0]).toMatchObject({ id: notificationId(1), eventAt: arDay("2026-10-05"), employee: { id: "emp-1", legajo: "100" } });
    expect(result.items[0]).not.toHaveProperty("eventDate");
  });

  it("no dispara ninguna query de enriquecimiento cuando ninguna notificación de la página tiene entityId", async () => {
    useNotificationTable([notificationRow(1, { eventAt: arDay("2026-10-05") })]);

    await workforceService.notifications(query(), user);

    expect(mockedPrisma.shiftAlert.findMany).not.toHaveBeenCalled();
    expect(mockedPrisma.workShift.findMany).not.toHaveBeenCalled();
    expect(mockedPrisma.employee.findMany).not.toHaveBeenCalled();
    expect(mockedPrisma.attendanceInactivityIncident.findMany).not.toHaveBeenCalled();
  });

  // Etapa 15G.2 (docs/decisions/ALERT_TO_NOVELTY_FLOW_15G2.md): los 4
  // entityType con empleado conviven en la misma página.
  it("enriquece ShiftAlert/AttendanceInactivityIncident/WorkShift/Employee en la misma página con employee mínimo", async () => {
    useNotificationTable([
      notificationRow(4, { eventAt: arDay("2026-10-05"), entityType: "ShiftAlert", entityId: "alert-1" }),
      notificationRow(3, { eventAt: arDay("2026-10-05"), entityType: "AttendanceInactivityIncident", entityId: "incident-1" }),
      notificationRow(2, { eventAt: arDay("2026-10-05"), entityType: "WorkShift", entityId: "shift-1" }),
      notificationRow(1, { eventAt: arDay("2026-10-05"), entityType: "Employee", entityId: "emp-4" }),
    ]);
    mockedPrisma.shiftAlert.findMany.mockResolvedValue([{ id: "alert-1", employee: { id: "emp-1", legajo: "100", firstName: "Ana", lastName: "Gomez" } }]);
    mockedPrisma.attendanceInactivityIncident.findMany.mockResolvedValue([{ id: "incident-1", employee: { id: "emp-2", legajo: "200", firstName: "Beto", lastName: "Diaz" } }]);
    mockedPrisma.workShift.findMany.mockResolvedValue([{ id: "shift-1", employee: { id: "emp-3", legajo: "300", firstName: "Cora", lastName: "Ruiz" } }]);
    mockedPrisma.employee.findMany.mockResolvedValue([{ id: "emp-4", legajo: "400", firstName: "Dino", lastName: "Paz" }]);

    const result = await workforceService.notifications(query(), user);

    expect(mockedPrisma.attendanceInactivityIncident.findMany).toHaveBeenCalledWith({ where: { id: { in: ["incident-1"] } }, select: { id: true, employee: { select: { id: true, legajo: true, firstName: true, lastName: true } } } });
    expect(result.items.map((item) => (item as { employee?: { legajo: string } }).employee?.legajo)).toEqual(["100", "200", "300", "400"]);
  });
});

describe("workforceService.notifications — avisos previos a la agrupación: conservan su orden por fecha efectiva (lastActivityAt = eventAt)", () => {
  it("caso fundamental: A(05/10) creada primero y B(02/10)/C(04/10)/D(03/10) recuperadas después por catch-up → 05, 04, 03, 02", async () => {
    useNotificationTable([
      notificationRow(1, { eventAt: arDay("2026-10-05"), createdAt: arInstant("2026-10-05", "08:00") }), // A
      notificationRow(2, { eventAt: arDay("2026-10-02"), createdAt: arInstant("2026-10-05", "10:00") }), // B
      notificationRow(3, { eventAt: arDay("2026-10-04"), createdAt: arInstant("2026-10-05", "10:01") }), // C
      notificationRow(4, { eventAt: arDay("2026-10-03"), createdAt: arInstant("2026-10-05", "10:02") }), // D
    ]);

    expect(ids(await workforceService.notifications(query(), user))).toEqual([notificationId(1), notificationId(3), notificationId(4), notificationId(2)]);
  });

  it("catch-up (§17): evento 02/10 creado 05/10 10:00 queda DEBAJO del evento 05/10 creado 05/10 09:00", async () => {
    useNotificationTable([
      notificationRow(1, { eventAt: arDay("2026-10-02"), createdAt: arInstant("2026-10-05", "10:00") }),
      notificationRow(2, { eventAt: arInstant("2026-10-05", "09:00"), createdAt: arInstant("2026-10-05", "09:00") }),
    ]);

    expect(ids(await workforceService.notifications(query(), user))).toEqual([notificationId(2), notificationId(1)]);
  });

  it("sin hecho propio (eventAt = createdAt) se intercala por su instante de creación — nunca se pierde", async () => {
    useNotificationTable([
      notificationRow(1, { eventAt: arDay("2026-10-04") }),
      notificationRow(2, { eventAt: arInstant("2026-10-04", "15:30") }), // cierre mensual, sin entidad
      notificationRow(3, { eventAt: arDay("2026-10-05") }),
    ]);

    expect(ids(await workforceService.notifications(query(), user))).toEqual([notificationId(3), notificationId(2), notificationId(1)]);
  });

  it("mismo eventAt → createdAt DESC", async () => {
    useNotificationTable([
      notificationRow(1, { eventAt: arDay("2026-10-03"), createdAt: arInstant("2026-10-05", "10:00") }),
      notificationRow(2, { eventAt: arDay("2026-10-03"), createdAt: arInstant("2026-10-05", "11:00") }),
    ]);

    expect(ids(await workforceService.notifications(query(), user))).toEqual([notificationId(2), notificationId(1)]);
  });

  it("mismo eventAt y createdAt → id DESC", async () => {
    const same = { eventAt: arDay("2026-10-03"), createdAt: arInstant("2026-10-05", "10:00") };
    useNotificationTable([notificationRow(1, same), notificationRow(3, same), notificationRow(2, same)]);

    expect(ids(await workforceService.notifications(query(), user))).toEqual([notificationId(3), notificationId(2), notificationId(1)]);
  });
});

describe("workforceService.notifications — filtros Desde/Hasta sobre la misma fecha visible (eventAt, días Argentina)", () => {
  const catchUpWeek = [
    notificationRow(1, { eventAt: arDay("2026-10-05"), createdAt: arInstant("2026-10-05", "08:00") }),
    notificationRow(2, { eventAt: arDay("2026-10-02"), createdAt: arInstant("2026-10-05", "10:00") }),
    notificationRow(3, { eventAt: arDay("2026-10-04"), createdAt: arInstant("2026-10-05", "10:01"), status: "LEIDA" }),
    notificationRow(4, { eventAt: arDay("2026-10-03"), createdAt: arInstant("2026-10-05", "10:02") }),
  ];

  it("dateFrom=03/10 + dateTo=05/10 → 05, 04, 03 (no 02, aunque se creó el 05/10)", async () => {
    useNotificationTable(catchUpWeek);

    expect(ids(await workforceService.notifications(query({ dateFrom: "2026-10-03", dateTo: "2026-10-05" }), user))).toEqual([notificationId(1), notificationId(3), notificationId(4)]);
  });

  it("dateFrom solo: desde las 00:00 Argentina — 02/10 23:59 AR (03/10 02:59 UTC) queda afuera", async () => {
    useNotificationTable([
      notificationRow(1, { eventAt: arInstant("2026-10-02", "23:59") }),
      notificationRow(2, { eventAt: arDay("2026-10-03") }),
    ]);

    expect(ids(await workforceService.notifications(query({ dateFrom: "2026-10-03" }), user))).toEqual([notificationId(2)]);
  });

  it("dateTo solo: hasta el final del día Argentina — 05/10 23:59 AR (06/10 02:59 UTC) entra, 06/10 00:00 AR no", async () => {
    useNotificationTable([
      notificationRow(1, { eventAt: arInstant("2026-10-05", "23:59") }),
      notificationRow(2, { eventAt: arDay("2026-10-06") }),
    ]);

    expect(ids(await workforceService.notifications(query({ dateTo: "2026-10-05" }), user))).toEqual([notificationId(1)]);
  });

  it("status + rango se combinan: No leídas entre 01/10 y 05/10", async () => {
    useNotificationTable(catchUpWeek);

    const result = await workforceService.notifications(query({ status: "NO_LEIDA", dateFrom: "2026-10-01", dateTo: "2026-10-05" }), user);

    expect(ids(result)).toEqual([notificationId(1), notificationId(4), notificationId(2)]);
    expect(result.meta.total).toBe(3);
  });

  it("el filtro se aplica ANTES de paginar: total y count usan el mismo where que el listado", async () => {
    useNotificationTable(catchUpWeek);

    await workforceService.notifications(query({ dateFrom: "2026-10-03", dateTo: "2026-10-05" }), user);

    expect(mockedPrisma.systemNotification.count).toHaveBeenCalledWith({
      where: { recipientUserId: "user-1", eventAt: { gte: new Date("2026-10-03T03:00:00.000Z"), lt: new Date("2026-10-06T03:00:00.000Z") } },
    });
  });
});

describe("workforceService.notifications — cursor estable (eventAt, createdAt, id) y refresco de ventana", () => {
  // 25 filas con EXACTAMENTE el mismo eventAt y createdAt: sólo el id desempata.
  const sameInstant = { eventAt: arDay("2026-10-03"), createdAt: arInstant("2026-10-05", "10:00") };
  const tied = Array.from({ length: 25 }, (_, index) => notificationRow(index + 1, sameInstant));

  async function walk(take: number, extra: Partial<ListNotificationsQuery> = {}) {
    const seen: string[] = [];
    let page = await workforceService.notifications(query({ take, ...extra }), user);
    seen.push(...ids(page));
    // Tope: un cursor que no avanza (ej. `lte` en vez de `lt`) repetiría la última fila para siempre.
    for (let guard = 0; page.meta.hasMore; guard += 1) {
      if (guard > 50) throw new Error("El cursor no avanza: la paginación no termina");
      page = await workforceService.notifications(query({ take, after: parseNotificationCursor(page.meta.nextCursor!)!, ...extra }), user);
      seen.push(...ids(page));
    }
    return seen;
  }

  it("recorre 25 filas empatadas en eventAt+createdAt de a 10: sin duplicados, sin pérdidas, en orden id DESC", async () => {
    useNotificationTable(tied);

    const seen = await walk(10);

    expect(seen).toHaveLength(25);
    expect(new Set(seen).size).toBe(25);
    expect(seen).toEqual(tied.map((row) => row.id).reverse());
  });

  it("nextCursor codifica las tres claves de la última fila y la página siguiente arranca justo después", async () => {
    useNotificationTable(tied);

    const first = await workforceService.notifications(query({ take: 10 }), user);
    const second = await workforceService.notifications(query({ take: 10, after: parseNotificationCursor(first.meta.nextCursor!)! }), user);

    expect(first.meta).toMatchObject({ hasMore: true, nextCursor: `2026-10-03T03:00:00.000Z_2026-10-05T13:00:00.000Z_${notificationId(16)}` });
    expect(second.meta.hasMore).toBe(true);
    expect(ids(second)).toEqual(tied.slice(5, 15).map((row) => row.id).reverse());
  });

  it("una notificación atrasada que entra por encima del cursor entre páginas no duplica ni corre la página siguiente (con offset, la 2da página repetiría la fila 9)", async () => {
    const rows = [
      notificationRow(10, { eventAt: arDay("2026-10-05") }),
      notificationRow(9, { eventAt: arDay("2026-10-04") }),
      notificationRow(8, { eventAt: arDay("2026-10-03") }),
      notificationRow(7, { eventAt: arDay("2026-10-01") }),
    ];
    useNotificationTable(rows);
    const first = await workforceService.notifications(query({ take: 2 }), user);
    rows.push(notificationRow(11, { eventAt: arDay("2026-10-04"), createdAt: arInstant("2026-10-05", "12:00") })); // queda entre 10 y 9

    const next = await workforceService.notifications(query({ take: 2, after: parseNotificationCursor(first.meta.nextCursor!)! }), user);

    expect(ids(first)).toEqual([notificationId(10), notificationId(9)]);
    expect(ids(next)).toEqual([notificationId(8), notificationId(7)]);
  });

  it("refresco de ventana (through): devuelve la ventana visible con la atrasada nueva en su posición cronológica", async () => {
    const rows = [
      notificationRow(1, { eventAt: arDay("2026-10-05"), createdAt: arInstant("2026-10-05", "08:00") }),
      notificationRow(3, { eventAt: arDay("2026-10-04"), createdAt: arInstant("2026-10-05", "10:01") }),
      notificationRow(4, { eventAt: arDay("2026-10-03"), createdAt: arInstant("2026-10-05", "10:02") }),
      notificationRow(5, { eventAt: arDay("2026-10-01") }),
    ];
    useNotificationTable(rows);
    const visible = await workforceService.notifications(query({ take: 3 }), user);
    rows.push(notificationRow(2, { eventAt: arDay("2026-10-04"), createdAt: arInstant("2026-10-05", "10:00") })); // B tardía, mismo día que C

    const refreshed = await workforceService.notifications(query({ take: 100, through: parseNotificationCursor(visible.meta.nextCursor!)! }), user);

    expect(ids(refreshed)).toEqual([notificationId(1), notificationId(3), notificationId(2), notificationId(4)]);
    expect(refreshed.meta).toMatchObject({ hasMore: true, nextCursor: visible.meta.nextCursor });
    const after = await workforceService.notifications(query({ take: 3, after: parseNotificationCursor(refreshed.meta.nextCursor!)! }), user);
    expect(ids(after)).toEqual([notificationId(5)]);
  });

  it("refresco de ventana acotado por take: si entraron más filas que el máximo, corta ahí y 'Cargar más' sigue desde la última", async () => {
    const rows = Array.from({ length: 5 }, (_, index) => notificationRow(index + 1, { eventAt: arDay(`2026-10-0${index + 1}`) }));
    useNotificationTable(rows);
    const visible = await workforceService.notifications(query({ take: 2 }), user); // 05, 04
    rows.push(...Array.from({ length: 3 }, (_, index) => notificationRow(10 + index, { eventAt: arDay("2026-10-06") })));

    const refreshed = await workforceService.notifications(query({ take: 3, through: parseNotificationCursor(visible.meta.nextCursor!)! }), user);

    expect(ids(refreshed)).toEqual([notificationId(12), notificationId(11), notificationId(10)]);
    expect(refreshed.meta.hasMore).toBe(true);
    const next = await workforceService.notifications(query({ take: 10, after: parseNotificationCursor(refreshed.meta.nextCursor!)! }), user);
    expect(ids(next)).toEqual([notificationId(5), notificationId(4), notificationId(3), notificationId(2), notificationId(1)]);
  });

  it("refresco bajo No leídas: las que se leyeron en otro lado salen; si la ventana queda vacía, el cursor sigue siendo el borde y hasMore ve lo de abajo", async () => {
    const rows = [
      notificationRow(3, { eventAt: arDay("2026-10-05") }),
      notificationRow(2, { eventAt: arDay("2026-10-04") }),
      notificationRow(1, { eventAt: arDay("2026-10-03") }),
    ];
    useNotificationTable(rows);
    const visible = await workforceService.notifications(query({ take: 2, status: "NO_LEIDA" }), user);
    rows[0]!.status = "LEIDA";
    rows[1]!.status = "LEIDA";

    const refreshed = await workforceService.notifications(query({ take: 100, status: "NO_LEIDA", through: parseNotificationCursor(visible.meta.nextCursor!)! }), user);

    expect(ids(refreshed)).toEqual([]);
    expect(refreshed.meta).toMatchObject({ total: 1, hasMore: true, nextCursor: visible.meta.nextCursor });
  });

  it("cursor + filtros: 'Cargar más' conserva status y rango", async () => {
    useNotificationTable([
      notificationRow(4, { eventAt: arDay("2026-10-05") }),
      notificationRow(3, { eventAt: arDay("2026-10-04"), status: "LEIDA" }),
      notificationRow(2, { eventAt: arDay("2026-10-03") }),
      notificationRow(1, { eventAt: arDay("2026-10-01") }),
    ]);

    expect(await walk(1, { status: "NO_LEIDA", dateFrom: "2026-10-02" })).toEqual([notificationId(4), notificationId(2)]);
  });
});

// docs/decisions/WORKED_TIME_ACCOUNTING_MODEL.md §15: crear/editar/quitar una
// regla de Hora Especial reinterpreta las horas ya cargadas en la MISMA
// transacción y lo audita en lenguaje de negocio.
describe("workforceService — reglas de Hora Especial reinterpretan la historia", () => {
  const reinterpretation = (overrides: Record<string, unknown> = {}) => ({
    timeEntries: 23, breakdowns: 0, segments: 23, employees: 18, periods: ["2026-10"],
    rebuiltClosures: [{ id: "closure-1", employeeId: "016dc01c-655d-4474-8319-67f1b8108c93", period: "2026-10", before: {}, after: {} }],
    protectedPeriods: [],
    changes: { timeEntries: [], breakdowns: [], segments: [] },
    ...overrides,
  });
  const feriadoRow = (overrides: Record<string, unknown> = {}) => ruleRow({
    id: "rule-feriado", name: "Día de la Raza", kind: "FERIADO", recurrenceType: "FECHA",
    fromDate: new Date("2026-10-03T00:00:00.000Z"), toDate: new Date("2026-10-03T00:00:00.000Z"),
    dates: [{ date: new Date("2026-10-03T00:00:00.000Z"), isActive: true }], multiplier: 1, ...overrides,
  });
  const auditDescriptions = () => (auditService.register as Mock).mock.calls.map(([input]) => input.description as string);

  it("crear un feriado reinterpreta dentro de la transacción (before: null → after: la regla nueva) y lo audita en lenguaje humano", async () => {
    vi.mocked(reinterpretSpecialHours).mockResolvedValueOnce(reinterpretation() as never);
    mockedPrisma.doubleHourRule.create.mockResolvedValue(feriadoRow({ multiplier: 2 }));
    mockedPrisma.employee.findMany.mockResolvedValue([{ id: "016dc01c-655d-4474-8319-67f1b8108c93", legajo: "30", firstName: "Juan", lastName: "Pérez" }]);

    await workforceService.createDoubleRule({ name: "Día de la Raza", kind: "FERIADO", recurrenceType: "FECHA", dates: [{ date: new Date("2026-10-03T00:00:00.000Z") }], employeeIds: [] }, user);

    expect(mockedPrisma.$transaction).toHaveBeenCalledWith(expect.any(Function), { timeout: 30_000 });
    expect(reinterpretSpecialHours).toHaveBeenCalledWith(mockedPrisma, { before: null, after: expect.objectContaining({ id: "rule-feriado", recurrenceType: "FECHA" }) }, { doubleHourRuleId: "rule-feriado", doubleHourRuleName: "Día de la Raza" });
    expect(auditDescriptions()).toEqual([
      "Se creó el feriado Día de la Raza (03/10/2026, x2). Se recalcularon 23 carga(s) de 18 legajo(s) y 1 cierre(s) mensual(es).",
      "Se recalculó el snapshot del cierre de octubre de 2026 de Pérez, Juan · Legajo 30 por cambio del feriado Día de la Raza. El estado del cierre no cambia.",
    ]);
    const ruleAudit = (auditService.register as Mock).mock.calls[0]![0];
    expect(ruleAudit.after.reinterpretation).toEqual({ timeEntries: 23, breakdowns: 0, segments: 23, employees: 18, periods: ["2026-10"], protectedPeriods: [], recalculatedClosureIds: ["closure-1"] });
    for (const description of auditDescriptions()) expect(description).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/);
  });

  it("cambiar el multiplicador de x1 a x2 pasa before y after al recálculo y describe el cambio", async () => {
    vi.mocked(reinterpretSpecialHours).mockResolvedValueOnce(reinterpretation({ rebuiltClosures: [] }) as never);
    mockedPrisma.doubleHourRule.findUnique.mockResolvedValue(feriadoRow({ multiplier: 1 }));
    mockedPrisma.doubleHourRule.update.mockResolvedValue(feriadoRow({ multiplier: 2 }));

    await workforceService.updateDoubleRule("rule-feriado", { multiplier: 2 });

    expect(reinterpretSpecialHours).toHaveBeenCalledWith(
      mockedPrisma,
      { before: expect.objectContaining({ id: "rule-feriado" }), after: expect.objectContaining({ id: "rule-feriado" }) },
      { doubleHourRuleId: "rule-feriado", doubleHourRuleName: "Día de la Raza" },
    );
    expect(auditDescriptions()).toEqual(["Se actualizó el feriado Día de la Raza (03/10/2026) de x1 a x2. Se recalcularon 23 carga(s) de 18 legajo(s)."]);
  });

  it("sin horas alcanzadas lo dice explícitamente", async () => {
    mockedPrisma.doubleHourRule.findUnique.mockResolvedValue(feriadoRow({ multiplier: 2 }));
    mockedPrisma.doubleHourRule.update.mockResolvedValue(feriadoRow({ multiplier: 1.5 }));

    await workforceService.updateDoubleRule("rule-feriado", { multiplier: 1.5 });

    expect(auditDescriptions()).toEqual(["Se actualizó el feriado Día de la Raza (03/10/2026) de x2 a x1.5. No había horas cargadas alcanzadas por el cambio."]);
  });

  it("eliminar un feriado ya vigente, con horas y cierre: retira su traza, lo borra y reinterpreta (after: null) en la misma transacción; audita en lenguaje humano", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-05T12:00:00.000Z"));
    mockedPrisma.doubleHourRule.findUnique.mockResolvedValue(feriadoRow({ multiplier: 2, employees: [] }));
    mockedPrisma.employee.findMany.mockResolvedValue([{ id: "016dc01c-655d-4474-8319-67f1b8108c93", legajo: "30", firstName: "Juan", lastName: "Pérez" }]);
    const order: string[] = [];
    mockedPrisma.doubleHourRule.update.mockImplementationOnce(async () => { order.push("inactivación"); return {}; });
    mockedPrisma.specialHourRuleApplication.deleteMany.mockImplementationOnce(async () => { order.push("traza"); return { count: 23 }; });
    mockedPrisma.doubleHourRule.delete.mockImplementationOnce(async () => { order.push("regla"); return { id: "rule-feriado" }; });
    vi.mocked(reinterpretSpecialHours).mockImplementationOnce(async () => { order.push("reinterpretación"); return reinterpretation() as never; });
    try {
      await expect(workforceService.removeDoubleRule("rule-feriado")).resolves.toEqual({ mode: "DELETED", id: "rule-feriado" });
    } finally {
      vi.useRealTimers();
    }

    expect(mockedPrisma.$transaction).toHaveBeenCalledWith(expect.any(Function), { timeout: 30_000 });
    // Bug corregido: la regla se inactiva ANTES de reinterpretar (el motor sólo
    // lee reglas ACTIVO); antes la reinterpretación la seguía viendo vigente.
    expect(order).toEqual(["inactivación", "reinterpretación", "traza", "regla"]);
    expect(reinterpretSpecialHours).toHaveBeenCalledWith(mockedPrisma, { before: expect.objectContaining({ id: "rule-feriado" }), after: null }, { doubleHourRuleId: "rule-feriado", doubleHourRuleName: "Día de la Raza" });
    // Auditoría dentro de la transacción (registerWithin), no después del commit.
    const withinDescriptions = (auditService.registerWithin as Mock).mock.calls.map(([, input]) => input.description as string);
    expect(withinDescriptions).toEqual([
      "Se eliminó definitivamente el feriado Día de la Raza (03/10/2026, x2). Se recalcularon 23 carga(s) de 18 legajo(s) y 1 cierre(s) mensual(es).",
      "Se recalculó el snapshot del cierre de octubre de 2026 de Pérez, Juan · Legajo 30 por eliminación del feriado Día de la Raza. El estado del cierre no cambia.",
    ]);
    expect(auditService.register).not.toHaveBeenCalled();
    const ruleAudit = (auditService.registerWithin as Mock).mock.calls[0]![1];
    expect(ruleAudit).toMatchObject({ action: "DELETE", entity: "DoubleHourRule", entityId: "rule-feriado" });
    expect(ruleAudit.before).toMatchObject({ id: "rule-feriado", name: "Día de la Raza", kind: "FERIADO", multiplier: 2 });
    expect(ruleAudit.after).toEqual({ reinterpretation: { timeEntries: 23, breakdowns: 0, segments: 23, employees: 18, periods: ["2026-10"], protectedPeriods: [], recalculatedClosureIds: ["closure-1"] } });
    for (const description of withinDescriptions) expect(description).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/);
  });

  it("J — si la reinterpretación falla al eliminar, el error sale de la transacción (la regla y su traza se revierten) y no se audita", async () => {
    mockedPrisma.doubleHourRule.findUnique.mockResolvedValue(feriadoRow({ multiplier: 2, employees: [] }));
    vi.mocked(reinterpretSpecialHours).mockRejectedValueOnce(new Error("boom"));

    await expect(workforceService.removeDoubleRule("rule-feriado")).rejects.toThrow("boom");
    // El borrado ocurrió dentro del callback de $transaction: al rechazar, Prisma lo revierte.
    expect(mockedPrisma.$transaction).toHaveBeenCalledTimes(1);
    expect(auditService.register).not.toHaveBeenCalled();
  });

  it("D-5 — no elimina una regla si perdería la traza de un período protegido", async () => {
    mockedPrisma.doubleHourRule.findUnique.mockResolvedValue(feriadoRow({ multiplier: 2, employees: [] }));
    vi.mocked(reinterpretSpecialHours).mockResolvedValueOnce(reinterpretation({
      rebuiltClosures: [],
      protectedPeriods: [{ employeeId: "emp-1", period: "2026-10", status: "APROBADO", timeEntries: 0, breakdowns: 0, segments: 1, missingHistory: 0 }],
    }) as never);

    await expect(workforceService.removeDoubleRule("rule-feriado")).rejects.toMatchObject({
      statusCode: 409,
      code: "DOUBLE_HOUR_RULE_PROTECTED_HISTORY",
    });
    expect(mockedPrisma.specialHourRuleApplication.deleteMany).not.toHaveBeenCalled();
    expect(mockedPrisma.doubleHourRule.delete).not.toHaveBeenCalled();
    expect(auditService.register).not.toHaveBeenCalled();
    expect(auditService.registerWithin).not.toHaveBeenCalled();
  });

  it("D-5 — tampoco elimina la regla si un período protegido no se puede evaluar por falta de historia laboral", async () => {
    mockedPrisma.doubleHourRule.findUnique.mockResolvedValue(feriadoRow({ multiplier: 2, employees: [] }));
    vi.mocked(reinterpretSpecialHours).mockResolvedValueOnce(reinterpretation({
      rebuiltClosures: [],
      protectedPeriods: [{ employeeId: "emp-1", period: "2026-10", status: "ENVIADO", timeEntries: 0, breakdowns: 0, segments: 0, missingHistory: 2 }],
    }) as never);

    await expect(workforceService.removeDoubleRule("rule-feriado")).rejects.toMatchObject({ statusCode: 409, code: "DOUBLE_HOUR_RULE_PROTECTED_HISTORY" });
    expect(mockedPrisma.doubleHourRule.delete).not.toHaveBeenCalled();
  });

  it("si la reinterpretación falla, el error sale de la transacción (la regla no queda cambiada) y no se audita", async () => {
    vi.mocked(reinterpretSpecialHours).mockRejectedValueOnce(new Error("boom"));
    mockedPrisma.doubleHourRule.create.mockResolvedValue(feriadoRow({ multiplier: 2 }));

    await expect(workforceService.createDoubleRule({ name: "Día de la Raza", employeeIds: [] }, user)).rejects.toThrow("boom");
    expect(auditService.register).not.toHaveBeenCalled();
  });
});

// D-4: los sectores nuevos se resuelven con “Ubicado dentro de” sobre el
// alcance del puesto; por eso ya son configurables.
describe("workforceService — reglas de horas especiales y sectores del modelo nuevo (A7)", () => {
  const newSector = { name: "Agricultura", businessUnitId: "bu-1" };
  const legacySector = { name: "Pañol", businessUnitId: null };

  it("permite crear una regla limitada a un sector nuevo y la reinterpreta", async () => {
    mockedPrisma.sector.findUnique.mockResolvedValue(newSector);
    mockedPrisma.doubleHourRule.create.mockResolvedValue(ruleRow({ id: "rule-new-sector", name: "Cosecha", sectorId: "sector-agro" }));

    await workforceService.createDoubleRule({ name: "Cosecha", recurrenceType: "SEMANAL", weekdays: [6], sectorId: "sector-agro", employeeIds: [] }, user);
    expect(mockedPrisma.doubleHourRule.create).toHaveBeenCalled();
    expect(reinterpretSpecialHours).toHaveBeenCalled();
  });

  it("permite cambiar una regla existente hacia un sector nuevo", async () => {
    mockedPrisma.doubleHourRule.findUnique.mockResolvedValue(ruleRow({ id: "rule-1", name: "Domingos", sectorId: null, companyId: "losod" }));
    mockedPrisma.sector.findUnique.mockResolvedValue(newSector);
    mockedPrisma.doubleHourRule.update.mockResolvedValue(ruleRow({ id: "rule-1", name: "Domingos", sectorId: "sector-agro", companyId: "losod" }));

    await workforceService.updateDoubleRule("rule-1", { sectorId: "sector-agro" });
    expect(mockedPrisma.doubleHourRule.update).toHaveBeenCalled();
    expect(reinterpretSpecialHours).toHaveBeenCalled();
  });

  it("una regla por empresa (como “Domingos”) se edita sin consultar sectores: su alcance no cambia", async () => {
    mockedPrisma.doubleHourRule.findUnique.mockResolvedValue(ruleRow({ id: "rule-domingos", name: "Domingos", sectorId: null, companyId: "losod" }));
    mockedPrisma.doubleHourRule.update.mockResolvedValue(ruleRow({ id: "rule-domingos", name: "Domingos", sectorId: null, companyId: "losod", multiplier: 2 }));

    await workforceService.updateDoubleRule("rule-domingos", { multiplier: 2 });

    expect(mockedPrisma.sector.findUnique).not.toHaveBeenCalled();
    expect(mockedPrisma.doubleHourRule.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.not.objectContaining({ sectorId: expect.anything(), companyId: expect.anything() }) }));
  });

  it("conservar el sector actual de una regla existente no se valida (no se amplía ni se reduce)", async () => {
    mockedPrisma.doubleHourRule.findUnique.mockResolvedValue(ruleRow({ id: "rule-2", name: "Regla sector", sectorId: "sector-x" }));
    mockedPrisma.doubleHourRule.update.mockResolvedValue(ruleRow({ id: "rule-2", name: "Regla sector", sectorId: "sector-x" }));

    await workforceService.updateDoubleRule("rule-2", { sectorId: "sector-x", priority: 3 });

    expect(mockedPrisma.sector.findUnique).not.toHaveBeenCalled();
    expect(mockedPrisma.doubleHourRule.update).toHaveBeenCalled();
  });

  it("un sector del modelo anterior sigue permitido; un sector inexistente es 400", async () => {
    mockedPrisma.sector.findUnique.mockResolvedValueOnce(legacySector);
    mockedPrisma.doubleHourRule.create.mockResolvedValue(ruleRow({ id: "rule-5", name: "Domingo Pañol" }));
    await workforceService.createDoubleRule({ name: "Domingo Pañol", recurrenceType: "SEMANAL", weekdays: [0], sectorId: "sector-panol", employeeIds: [] }, user);
    expect(mockedPrisma.doubleHourRule.create).toHaveBeenCalled();

    mockedPrisma.sector.findUnique.mockResolvedValueOnce(null);
    await expect(workforceService.createDoubleRule({ name: "X", recurrenceType: "SEMANAL", weekdays: [0], sectorId: "missing", employeeIds: [] }, user))
      .rejects.toMatchObject({ statusCode: 400, code: "DOUBLE_HOUR_RULE_SECTOR_INVALID" });
  });
});

describe("eliminación controlada de reglas (vista previa y confirmación)", () => {
  const rule = () => ruleRow({ id: "rule-x3", name: "Prueba x3", recurrenceType: "RANGO", fromDate: new Date("2026-10-01T00:00:00.000Z"), toDate: new Date("2026-10-31T00:00:00.000Z"), multiplier: 3, status: "ACTIVO", employees: [], dates: [] });
  const changed = { timeEntries: 2, breakdowns: 0, segments: 2, employees: 1, periods: ["2026-10"], rebuiltClosures: [], protectedPeriods: [], changes: { timeEntries: [{ id: "te-1", employeeId: "emp-1", date: "2026-10-05", from: 3, to: 1 }], breakdowns: [], segments: [{ id: "seg-1", fromIsSpecial: true, toIsSpecial: false, fromTrace: "", toTrace: "" }] } };

  beforeEach(() => {
    mockedPrisma.doubleHourRule.findUnique.mockResolvedValue(rule());
    mockedPrisma.employee.findMany.mockResolvedValue([{ id: "emp-1", legajo: "31", firstName: "Juan", lastName: "Pérez" }]);
  });

  it("la vista previa reinterpreta sin la regla en una transacción que se revierte y no borra nada", async () => {
    vi.mocked(reinterpretSpecialHours).mockResolvedValueOnce(changed as never);
    const preview = await workforceService.previewDoubleRuleDeletion("rule-x3");

    expect(mockedPrisma.doubleHourRule.update).toHaveBeenCalledWith({ where: { id: "rule-x3" }, data: { status: "INACTIVO" } });
    expect(mockedPrisma.doubleHourRule.delete).not.toHaveBeenCalled();
    expect(preview.groups.map((group) => [group.key, group.count])).toEqual([["doubleHourRule.delete", 1], ["hours.recalculate", 1], ["hours.rows", 2]]);
    expect(preview.requiresTypedConfirmation).toBe(true);
  });

  it("un período protegido alcanzado bloquea la confirmación (409 DELETION_BLOCKED) sin borrar", async () => {
    vi.mocked(reinterpretSpecialHours).mockResolvedValue({ ...changed, protectedPeriods: [{ employeeId: "emp-1", period: "2026-09", status: "APROBADO", timeEntries: 1, breakdowns: 0, segments: 0, missingHistory: 0 }] } as never);
    const preview = await workforceService.previewDoubleRuleDeletion("rule-x3");
    expect(preview.blockers.map((blocker) => blocker.code)).toEqual(["DOUBLE_HOUR_RULE_PROTECTED_HISTORY"]);

    await expect(workforceService.executeDoubleRuleDeletion("rule-x3", { token: preview.token, confirmationText: "Prueba x3" }, { userId: "u1" })).rejects.toMatchObject({ statusCode: 409, code: "DELETION_BLOCKED" });
    expect(mockedPrisma.doubleHourRule.delete).not.toHaveBeenCalled();
    vi.mocked(reinterpretSpecialHours).mockReset();
  });

  it("confirmar con la huella vigente borra la regla y audita dentro de la transacción; con otra huella, 409 sin borrar", async () => {
    vi.mocked(reinterpretSpecialHours).mockResolvedValue(changed as never);
    const preview = await workforceService.previewDoubleRuleDeletion("rule-x3");

    await expect(workforceService.executeDoubleRuleDeletion("rule-x3", { token: "0".repeat(64), confirmationText: "Prueba x3" }, { userId: "u1" })).rejects.toMatchObject({ statusCode: 409, code: "DELETION_PREVIEW_CHANGED" });
    expect(mockedPrisma.doubleHourRule.delete).not.toHaveBeenCalled();

    await workforceService.executeDoubleRuleDeletion("rule-x3", { token: preview.token, confirmationText: "Prueba x3" }, { userId: "u1" });
    expect(mockedPrisma.doubleHourRule.delete).toHaveBeenCalledWith({ where: { id: "rule-x3" } });
    expect(auditService.registerWithin).toHaveBeenCalledWith(mockedPrisma, expect.objectContaining({ action: "DELETE", entity: "DoubleHourRule", entityId: "rule-x3" }));
    vi.mocked(reinterpretSpecialHours).mockReset();
  });

  it("rechaza la confirmación si los mismos registros producirían otros multiplicadores", async () => {
    vi.mocked(reinterpretSpecialHours)
      .mockResolvedValueOnce(changed as never)
      .mockResolvedValueOnce({ ...changed, changes: { ...changed.changes, timeEntries: [{ ...changed.changes.timeEntries[0]!, to: 2 }] } } as never);
    const preview = await workforceService.previewDoubleRuleDeletion("rule-x3");

    await expect(workforceService.executeDoubleRuleDeletion("rule-x3", { token: preview.token, confirmationText: "Prueba x3" }, { userId: "u1" }))
      .rejects.toMatchObject({ statusCode: 409, code: "DELETION_PREVIEW_CHANGED" });
    expect(mockedPrisma.doubleHourRule.delete).not.toHaveBeenCalled();
  });

  it("ignora sólo el instante generado al reconstruir el mismo cierre", async () => {
    const rebuilt = (at: string) => ({
      id: "closure-1", employeeId: "emp-1", period: "2026-10",
      before: { accounting: { totalWorkedMinutes: 480 } },
      after: { accounting: { totalWorkedMinutes: 480, settlement: { totalMinutes: 480 } }, recalculation: { reason: "SPECIAL_HOUR_RULE_CHANGED", doubleHourRuleId: "rule-x3", doubleHourRuleName: "Prueba x3", at } },
    });
    vi.mocked(reinterpretSpecialHours)
      .mockResolvedValueOnce({ ...changed, rebuiltClosures: [rebuilt("2026-10-13T10:00:00.000Z")] } as never)
      .mockResolvedValueOnce({ ...changed, rebuiltClosures: [rebuilt("2026-10-13T10:00:01.000Z")] } as never);

    const preview = await workforceService.previewDoubleRuleDeletion("rule-x3");
    await workforceService.executeDoubleRuleDeletion("rule-x3", { token: preview.token, confirmationText: "Prueba x3" }, { userId: "u1" });

    expect(mockedPrisma.doubleHourRule.delete).toHaveBeenCalledWith({ where: { id: "rule-x3" } });
    expect(auditService.registerWithin).toHaveBeenCalledWith(mockedPrisma, expect.objectContaining({ entity: "MonthlyTimeClosure", entityId: "closure-1" }));
  });

  it("conserva en la huella el snapshot anterior y el resultado contable reconstruido", async () => {
    const rebuilt = (beforeMinutes: number, afterMinutes: number, at: string) => ({
      id: "closure-1", employeeId: "emp-1", period: "2026-10",
      before: { accounting: { totalWorkedMinutes: beforeMinutes } },
      after: { accounting: { totalWorkedMinutes: afterMinutes }, recalculation: { reason: "SPECIAL_HOUR_RULE_CHANGED", doubleHourRuleId: "rule-x3", doubleHourRuleName: "Prueba x3", at } },
    });
    vi.mocked(reinterpretSpecialHours)
      .mockResolvedValueOnce({ ...changed, rebuiltClosures: [rebuilt(480, 480, "2026-10-13T10:00:00.000Z")] } as never)
      .mockResolvedValueOnce({ ...changed, rebuiltClosures: [rebuilt(420, 450, "2026-10-13T10:00:01.000Z")] } as never);

    const preview = await workforceService.previewDoubleRuleDeletion("rule-x3");
    await expect(workforceService.executeDoubleRuleDeletion("rule-x3", { token: preview.token, confirmationText: "Prueba x3" }, { userId: "u1" }))
      .rejects.toMatchObject({ code: "DELETION_PREVIEW_CHANGED" });

    expect(mockedPrisma.doubleHourRule.delete).not.toHaveBeenCalled();
    expect(auditService.registerWithin).not.toHaveBeenCalled();
  });

  it("sin horas, un cambio de multiplicador, prioridad o alcance invalida la configuración confirmada", async () => {
    const original = ruleRow({ id: "rule-x3", name: "Prueba x3", multiplier: 2, priority: 1, companyId: "company-1", sectorId: null, costCenterId: null, positionId: null });
    const changedConfig = { ...original, multiplier: 3, priority: 2, companyId: null, sectorId: "sector-1" };
    mockedPrisma.doubleHourRule.findUnique
      .mockResolvedValueOnce(original)
      .mockResolvedValueOnce(changedConfig)
      .mockResolvedValue(changedConfig);
    vi.mocked(reinterpretSpecialHours).mockResolvedValue({ timeEntries: 0, breakdowns: 0, segments: 0, employees: 0, periods: [], rebuiltClosures: [], protectedPeriods: [], changes: { timeEntries: [], breakdowns: [], segments: [] } } as never);

    const first = await workforceService.previewDoubleRuleDeletion("rule-x3");
    await expect(workforceService.executeDoubleRuleDeletion("rule-x3", { token: first.token, confirmationText: "Prueba x3" }, { userId: "u1" }))
      .rejects.toMatchObject({ code: "DELETION_PREVIEW_CHANGED" });
    expect(mockedPrisma.doubleHourRule.delete).not.toHaveBeenCalled();
    expect(auditService.registerWithin).not.toHaveBeenCalled();

    const second = await workforceService.previewDoubleRuleDeletion("rule-x3");
    await workforceService.executeDoubleRuleDeletion("rule-x3", { token: second.token, confirmationText: "Prueba x3" }, { userId: "u1" });
    expect(mockedPrisma.doubleHourRule.delete).toHaveBeenCalledWith({ where: { id: "rule-x3" } });
  });

  it("reordenar empleados y fechas equivalentes no cambia la huella", async () => {
    const employeeA = { ruleId: "rule-x3", employeeId: "emp-a" };
    const employeeB = { ruleId: "rule-x3", employeeId: "emp-b" };
    const dateA = { id: "date-a", ruleId: "rule-x3", date: new Date("2026-10-01"), isActive: true, createdAt: new Date("2026-09-01") };
    const dateB = { id: "date-b", ruleId: "rule-x3", date: new Date("2026-10-02"), isActive: true, createdAt: new Date("2026-09-01") };
    mockedPrisma.doubleHourRule.findUnique
      .mockResolvedValueOnce(ruleRow({ id: "rule-x3", name: "Prueba x3", employees: [employeeA, employeeB], dates: [dateA, dateB] }))
      .mockResolvedValueOnce(ruleRow({ id: "rule-x3", name: "Prueba x3", employees: [employeeB, employeeA], dates: [dateB, dateA] }));

    const first = await workforceService.previewDoubleRuleDeletion("rule-x3");
    const second = await workforceService.previewDoubleRuleDeletion("rule-x3");
    expect(second.token).toBe(first.token);
  });
});

// docs/decisions/HOLIDAY_DEFAULT_CONVOCATION.md §7: empleados que no participan del feriado.
describe("workforceService — empleados que no participan del feriado", () => {
  const excluded = (...ids: string[]) => ids.map((employeeId) => ({ ruleId: "feriados", employeeId }));
  const holidayRule = (overrides: Record<string, unknown> = {}) => ruleRow({ id: "feriados", name: "Feriados", kind: "FERIADO", ...overrides });
  const lastAudit = () => (auditService.register as Mock).mock.calls.at(-1)![0] as { description: string; before?: { excludedEmployees: unknown[] }; after: { excludedEmployees: unknown[] } };

  it("crear: guarda cada persona una vez, la pasa al recálculo y lo audita sin identificadores", async () => {
    mockedPrisma.doubleHourRule.create.mockResolvedValue(holidayRule({ excludedEmployees: excluded("e-1", "e-2") }));
    await workforceService.createDoubleRule({ name: "Feriados", kind: "FERIADO", recurrenceType: "SEMANAL", weekdays: [0], employeeIds: [], excludedEmployeeIds: ["e-1", "e-2", "e-1"] }, user);
    expect(mockedPrisma.doubleHourRule.create.mock.calls.at(-1)![0].data.excludedEmployees).toEqual({ create: [{ employeeId: "e-1" }, { employeeId: "e-2" }] });
    expect(vi.mocked(reinterpretSpecialHours).mock.calls.at(-1)![1]).toMatchObject({ before: null, after: { kind: "FERIADO", status: "ACTIVO", excludedEmployeeIds: ["e-1", "e-2"] } });
    expect(lastAudit().description).toContain("Dejan de participar del feriado 2 empleados.");
    expect(lastAudit().description).not.toContain("e-1");
    expect(lastAudit().after.excludedEmployees).toHaveLength(2);
  });

  it("editar: reemplaza la lista, compara contra la regla leída en la transacción y describe altas y bajas", async () => {
    mockedPrisma.doubleHourRule.findUnique.mockResolvedValue(holidayRule({ excludedEmployees: excluded("e-1") }));
    mockedPrisma.doubleHourRule.update.mockResolvedValue(holidayRule({ excludedEmployees: excluded("e-2", "e-3") }));
    await workforceService.updateDoubleRule("feriados", { excludedEmployeeIds: ["e-2", "e-3"] });
    expect(mockedPrisma.doubleHourRule.update.mock.calls.at(-1)![0].data).toEqual({ excludedEmployees: { deleteMany: {}, create: [{ employeeId: "e-2" }, { employeeId: "e-3" }] } });
    expect(vi.mocked(reinterpretSpecialHours).mock.calls.at(-1)![1]).toMatchObject({ before: { excludedEmployeeIds: ["e-1"] }, after: { excludedEmployeeIds: ["e-2", "e-3"] } });
    expect(lastAudit().description).toContain("Dejan de participar del feriado 2 empleados. Vuelve a participar 1 empleado.");
    expect(lastAudit().before!.excludedEmployees).toHaveLength(1);
  });

  it("editar sin mandar la lista la conserva y no la menciona", async () => {
    mockedPrisma.doubleHourRule.findUnique.mockResolvedValue(holidayRule({ excludedEmployees: excluded("e-1") }));
    mockedPrisma.doubleHourRule.update.mockResolvedValue(holidayRule({ status: "INACTIVO", excludedEmployees: excluded("e-1") }));
    await workforceService.updateDoubleRule("feriados", { status: "INACTIVO" });
    expect(mockedPrisma.doubleHourRule.update.mock.calls.at(-1)![0].data).toEqual({ status: "INACTIVO" });
    expect(lastAudit().description).not.toContain("participa");
  });

  it("sólo una regla FERIADO admite exclusiones: alta, edición y cambio de clasificación se rechazan sin escribir", async () => {
    const rejection = { statusCode: 400, code: "DOUBLE_HOUR_RULE_EXCLUSION_REQUIRES_HOLIDAY" };
    mockedPrisma.doubleHourRule.create.mockClear();
    mockedPrisma.doubleHourRule.update.mockClear();
    await expect(workforceService.createDoubleRule({ name: "Domingo", kind: "DOMINGO", recurrenceType: "SEMANAL", weekdays: [0], employeeIds: [], excludedEmployeeIds: ["e-1"] }, user)).rejects.toMatchObject(rejection);
    mockedPrisma.doubleHourRule.findUnique.mockResolvedValue(holidayRule({ kind: "DOMINGO" }));
    await expect(workforceService.updateDoubleRule("feriados", { excludedEmployeeIds: ["e-1"] })).rejects.toMatchObject(rejection);
    mockedPrisma.doubleHourRule.findUnique.mockResolvedValue(holidayRule({ excludedEmployees: excluded("e-1") }));
    await expect(workforceService.updateDoubleRule("feriados", { kind: "OTRO" })).rejects.toMatchObject(rejection);
    expect(mockedPrisma.doubleHourRule.create).not.toHaveBeenCalled();
    expect(mockedPrisma.doubleHourRule.update).not.toHaveBeenCalled();
    mockedPrisma.doubleHourRule.update.mockResolvedValue(holidayRule({ kind: "OTRO" }));
    await expect(workforceService.updateDoubleRule("feriados", { kind: "OTRO", excludedEmployeeIds: [] })).resolves.toMatchObject({ kind: "OTRO" });
  });

  it("el listado devuelve los excluidos según el alcance de legajos de quien consulta", async () => {
    mockedPrisma.doubleHourRule.findMany.mockResolvedValue([]);
    const n2 = { ...user, role: "NIVEL_2_SUPERVISION" } as Express.AuthUser;
    await workforceService.doubleRules(n2);
    expect(mockedPrisma.doubleHourRule.findMany.mock.calls.at(-1)![0].include.excludedEmployees.where).toEqual({ employee: employeeAccessWhere(n2) });
  });

  it("el calendario no marca superposición entre una regla limitada a excluidos y el feriado que los excluye", async () => {
    const all = holidayRule({ excludedEmployees: excluded("e-1"), priority: 1 });
    const own = holidayRule({ id: "propia", name: "Propia", employees: [{ employeeId: "e-1" }], priority: 1 });
    mockedPrisma.doubleHourRule.findMany.mockResolvedValue([all, own]);
    const sunday = new Date("2026-08-16T00:00:00.000Z");
    expect(await workforceService.calendarPreview(sunday, sunday)).toEqual([expect.objectContaining({ hasOverlap: false, hasConflict: false })]);
    mockedPrisma.doubleHourRule.findMany.mockResolvedValue([all, { ...own, employees: [{ employeeId: "e-1" }, { employeeId: "e-2" }] }]);
    expect(await workforceService.calendarPreview(sunday, sunday)).toEqual([expect.objectContaining({ hasOverlap: true, hasConflict: true })]);
  });
});

// Exportación mensual de horas para liquidación (MONTHLY_CLOSURE_HOURS_EXPORT_CM1.md).
describe("workforceService.closureHoursExport", () => {
  const EMP_A = "11111111-1111-4111-8111-111111111111";
  const EMP_B = "22222222-2222-4222-8222-222222222222";
  const rrhh = { id: "user-1", name: "Laura RRHH", role: roles.rrhh } as unknown as Express.AuthUser;
  const settlementSnapshot = (normalMinutes: number, concepts: Array<{ hourConceptId: string; treatment: "WITHIN_BASE" | "ADDITIVE_TO_WORKED_TOTAL"; settlementMinutes: number; name: string; code: string }>, noveltyMinutes = 0) => {
    const withinBaseMinutes = concepts.filter((concept) => concept.treatment === "WITHIN_BASE").reduce((sum, concept) => sum + concept.settlementMinutes, 0);
    const additiveMinutes = concepts.filter((concept) => concept.treatment === "ADDITIVE_TO_WORKED_TOTAL").reduce((sum, concept) => sum + concept.settlementMinutes, 0);
    return {
      accounting: {
        model: "WORKED_TIME_ACCOUNTING_V2",
        concepts: concepts.map((concept) => ({ ...concept, realMinutes: concept.settlementMinutes })),
        settlement: { normalMinutes, withinBaseMinutes, additiveMinutes, noveltyMinutes, totalMinutes: normalMinutes + withinBaseMinutes + additiveMinutes + noveltyMinutes },
      },
    };
  };
  const employees = [
    { id: EMP_A, legajo: "0010", firstName: "Ana", lastName: "Pérez" },
    { id: EMP_B, legajo: "0002", firstName: "Luis", lastName: "Gómez" },
  ];
  const fp = (...employeeIds: string[]) => closedEmployeesFingerprint(employeeIds);
  const closedRow = (employeeId: string, snapshot: unknown) => ({ id: `closure-${employeeId.slice(0, 4)}`, employeeId, status: "CERRADO", snapshot, closedAt: new Date("2026-12-01T12:00:00Z") });

  beforeEach(() => {
    mockedPrisma.employee.findMany.mockResolvedValue(employees);
    mockedPrisma.hourConcept.findMany.mockResolvedValue([{ id: "c-col", code: "HOR-003", name: "Colectivo", status: "ACTIVO", workTreatment: "ADDITIVE_TO_WORKED_TOTAL" }]);
  });

  it("exporta los seleccionados desde el snapshot: lock compartido antes de leer, sin recalcular y con AuditLog en la misma transacción", async () => {
    mockedPrisma.monthlyTimeClosure.findMany.mockResolvedValue([
      closedRow(EMP_A, settlementSnapshot(600, [{ hourConceptId: "c-col", treatment: "ADDITIVE_TO_WORKED_TOTAL", settlementMinutes: 120, name: "Colectivo", code: "HOR-003" }])),
      // Con cobertura efectiva de novedades (vacaciones 8 h ×2): va a Horas normales.
      closedRow(EMP_B, settlementSnapshot(480, [], 960)),
    ]);

    const result = await workforceService.closureHoursExport({ period: "2026-11", scope: "SELECTED", employeeIds: [EMP_A, EMP_B] }, rrhh, { userId: "user-1" });

    expect(result.employeeCount).toBe(2);
    expect(result.file.subarray(0, 2).toString()).toBe("PK");
    // Lock compartido de cierre ANTES de leer estado y snapshot.
    expect(mockedPrisma.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(mockedPrisma.monthlyTimeClosure.findMany.mock.invocationCallOrder[0]!);
    expect(String(mockedPrisma.$executeRaw.mock.calls[0]![0])).toContain("pg_advisory_xact_lock_shared");
    // Nunca recalcula: ni horas, ni desgloses, ni snapshots; ni escribe cierres.
    expect(mockedPrisma.timeEntry.findMany).not.toHaveBeenCalled();
    expect(mockedPrisma.hourConceptBreakdown.findMany).not.toHaveBeenCalled();
    expect(mockedPrisma.monthlyTimeClosure.update).not.toHaveBeenCalled();
    expect(mockedPrisma.monthlyTimeClosure.upsert).not.toHaveBeenCalled();
    expect(auditService.register).not.toHaveBeenCalled();
    expect(auditService.registerWithin).toHaveBeenCalledWith(mockedPrisma, expect.objectContaining({
      action: "EXPORT",
      entity: "MonthlyClosureHoursExport",
      description: "Se exportaron las horas para liquidación de noviembre de 2026: 2 legajos (legajos seleccionados). El archivo no queda guardado en el sistema.",
      after: expect.objectContaining({
        period: "2026-11",
        scope: "SELECTED",
        employeeCount: 2,
        fileSha256: expect.stringMatching(/^[0-9a-f]{64}$/),
        columns: ["Horas totales", "Horas normales", "Colectivo"],
        totals: { totalMinutes: 2160, normalMinutes: 2040, noveltyMinutes: 960, conceptMinutes: [120] },
        closures: expect.arrayContaining([
          expect.objectContaining({ employeeId: EMP_A, legajo: "0010", workedNormalMinutes: 600, noveltyMinutes: 0, closureId: expect.any(String), snapshotSha256: expect.stringMatching(/^[0-9a-f]{64}$/) }),
          expect.objectContaining({ employeeId: EMP_B, legajo: "0002", workedNormalMinutes: 480, noveltyMinutes: 960 }),
        ]),
      }),
    }));
    const [, auditInput] = (auditService.registerWithin as Mock).mock.calls[0]!;
    expect(auditInput.description).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/);
  });

  it("no exporta parcialmente una selección con un legajo abierto o sin cierre: 409 que nombra los legajos", async () => {
    mockedPrisma.monthlyTimeClosure.findMany.mockResolvedValue([{ ...closedRow(EMP_A, settlementSnapshot(60, [])), status: "ABIERTO" }]);

    const attempt = workforceService.closureHoursExport({ period: "2026-11", scope: "SELECTED", employeeIds: [EMP_A, EMP_B] }, rrhh);
    await expect(attempt).rejects.toMatchObject({ statusCode: 409, code: "CLOSURE_EXPORT_HAS_OPEN_EMPLOYEES", details: { employees: [{ legajo: "0002", name: "Gómez, Luis" }, { legajo: "0010", name: "Pérez, Ana" }] } });
    await expect(attempt).rejects.toThrow("2 legajos seleccionados no tienen noviembre de 2026 cerrado (0002 Gómez, Luis; 0010 Pérez, Ana)");
    expect(auditService.registerWithin).not.toHaveBeenCalled();
  });

  it("rechaza un cierre sin detalle para liquidación (versión anterior) sin reconstruirlo", async () => {
    mockedPrisma.monthlyTimeClosure.findMany.mockResolvedValue([
      closedRow(EMP_A, { entries: [{ status: "APROBADO", hours: 8, records: 1 }] }),
      closedRow(EMP_B, settlementSnapshot(480, [])),
    ]);

    await expect(workforceService.closureHoursExport({ period: "2026-11", scope: "ALL_CLOSED", expectedEmployeeCount: 2, closedEmployeesFingerprint: fp(EMP_A, EMP_B) }, rrhh)).rejects.toMatchObject({ statusCode: 409, code: "CLOSURE_EXPORT_UNSUPPORTED_CLOSURE", details: { employees: [{ legajo: "0010", name: "Pérez, Ana" }] } });
    expect(mockedPrisma.monthlyTimeClosure.update).not.toHaveBeenCalled();
    expect(auditService.registerWithin).not.toHaveBeenCalled();
  });

  it("todos los cerrados: toma los cerrados del período en el alcance del usuario (incluye bajas) y rechaza si la cantidad cambió", async () => {
    // 1.ª lectura (candidatos) y 2.ª lectura (universo después del lock): B se reabrió entretanto.
    mockedPrisma.monthlyTimeClosure.findMany
      .mockResolvedValueOnce([{ employeeId: EMP_A }, { employeeId: EMP_B }])
      .mockResolvedValueOnce([closedRow(EMP_A, settlementSnapshot(60, []))]);

    await expect(workforceService.closureHoursExport({ period: "2026-11", scope: "ALL_CLOSED", expectedEmployeeCount: 2, closedEmployeesFingerprint: fp(EMP_A, EMP_B) }, rrhh)).rejects.toMatchObject({ statusCode: 409, code: "CLOSURE_EXPORT_SCOPE_CHANGED", details: { employeeCount: 1 } });
    expect(mockedPrisma.monthlyTimeClosure.findMany.mock.calls[0]![0]).toEqual({ where: { period: "2026-11", status: "CERRADO", employee: employeeAccessWhere(rrhh) }, select: { employeeId: true } });
    expect(employeeAccessWhere(rrhh)).toEqual({}); // RRHH: sin filtro de estado del legajo, entran los dados de baja.
  });

  // Regresión (revisión Codex): pasar de 1+ cerrados a 0 es un cambio de alcance, no "vacío":
  // la pantalla sólo recarga listado, contador y cache ante CLOSURE_EXPORT_SCOPE_CHANGED.
  it("todos los cerrados: si ya no queda ninguno cerrado (antes de leer) → CLOSURE_EXPORT_SCOPE_CHANGED con 0", async () => {
    mockedPrisma.monthlyTimeClosure.findMany.mockResolvedValue([]);
    await expect(workforceService.closureHoursExport({ period: "2026-11", scope: "ALL_CLOSED", expectedEmployeeCount: 1, closedEmployeesFingerprint: fp(EMP_A) }, rrhh)).rejects.toMatchObject({
      statusCode: 409,
      code: "CLOSURE_EXPORT_SCOPE_CHANGED",
      details: { employeeCount: 0 },
      message: "Ya no quedan legajos con noviembre de 2026 cerrado: el mes se reabrió mientras preparabas la exportación. Revisá el listado.",
    });
    expect(auditService.registerWithin).not.toHaveBeenCalled();
  });

  it("todos los cerrados: si el único cierre se reabre mientras se espera el lock → CLOSURE_EXPORT_SCOPE_CHANGED con 0", async () => {
    mockedPrisma.employee.findMany.mockResolvedValue([employees[0]]);
    mockedPrisma.monthlyTimeClosure.findMany
      .mockResolvedValueOnce([{ employeeId: EMP_A }])
      .mockResolvedValueOnce([]);
    await expect(workforceService.closureHoursExport({ period: "2026-11", scope: "ALL_CLOSED", expectedEmployeeCount: 1, closedEmployeesFingerprint: fp(EMP_A) }, rrhh)).rejects.toMatchObject({ statusCode: 409, code: "CLOSURE_EXPORT_SCOPE_CHANGED", details: { employeeCount: 0 } });
    expect(auditService.registerWithin).not.toHaveBeenCalled();
  });

  // Regresión (2.ª revisión Codex, P1): después del lock se relee el universo COMPLETO y se compara como conjunto.
  it("todos los cerrados: después del lock relee el universo completo del período en el alcance y exporta si no cambió", async () => {
    const rows = [closedRow(EMP_A, settlementSnapshot(600, [])), closedRow(EMP_B, settlementSnapshot(480, []))];
    mockedPrisma.monthlyTimeClosure.findMany.mockResolvedValueOnce([{ employeeId: EMP_A }, { employeeId: EMP_B }]).mockResolvedValueOnce(rows);

    const result = await workforceService.closureHoursExport({ period: "2026-11", scope: "ALL_CLOSED", expectedEmployeeCount: 2, closedEmployeesFingerprint: fp(EMP_A, EMP_B) }, rrhh);

    expect(result.employeeCount).toBe(2);
    expect(mockedPrisma.monthlyTimeClosure.findMany.mock.calls[1]![0]).toEqual({
      where: { period: "2026-11", status: "CERRADO", employee: employeeAccessWhere(rrhh) },
      select: { id: true, employeeId: true, status: true, snapshot: true, closedAt: true },
    });
    // La relectura es posterior al lock compartido; no se toman locks extra.
    expect(mockedPrisma.$executeRaw).toHaveBeenCalledTimes(1);
    expect(mockedPrisma.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(mockedPrisma.monthlyTimeClosure.findMany.mock.invocationCallOrder[1]!);
  });

  it("todos los cerrados: un legajo adicional cerrado entre la primera lectura y el lock → CLOSURE_EXPORT_SCOPE_CHANGED (no un Excel incompleto)", async () => {
    mockedPrisma.employee.findMany.mockResolvedValue([employees[0]]);
    mockedPrisma.monthlyTimeClosure.findMany
      .mockResolvedValueOnce([{ employeeId: EMP_A }])
      .mockResolvedValueOnce([closedRow(EMP_A, settlementSnapshot(60, [])), closedRow(EMP_B, settlementSnapshot(60, []))]);
    await expect(workforceService.closureHoursExport({ period: "2026-11", scope: "ALL_CLOSED", expectedEmployeeCount: 1, closedEmployeesFingerprint: fp(EMP_A) }, rrhh)).rejects.toMatchObject({
      statusCode: 409,
      code: "CLOSURE_EXPORT_SCOPE_CHANGED",
      details: { employeeCount: 2 },
      message: "Los legajos cerrados de noviembre de 2026 cambiaron mientras preparabas la exportación (ahora son 2). Revisá el listado y volvé a exportar.",
    });
    expect(auditService.registerWithin).not.toHaveBeenCalled();
  });

  it("todos los cerrados: otros legajos cerrados con la misma cantidad (uno se reabrió y otro se cerró) → CLOSURE_EXPORT_SCOPE_CHANGED", async () => {
    mockedPrisma.employee.findMany.mockResolvedValue([employees[0]]);
    mockedPrisma.monthlyTimeClosure.findMany
      .mockResolvedValueOnce([{ employeeId: EMP_A }])
      .mockResolvedValueOnce([closedRow(EMP_B, settlementSnapshot(60, []))]);
    await expect(workforceService.closureHoursExport({ period: "2026-11", scope: "ALL_CLOSED", expectedEmployeeCount: 1, closedEmployeesFingerprint: fp(EMP_A) }, rrhh)).rejects.toMatchObject({ statusCode: 409, code: "CLOSURE_EXPORT_SCOPE_CHANGED", details: { employeeCount: 1 } });
    expect(auditService.registerWithin).not.toHaveBeenCalled();
  });

  // Riesgo residual de la 2.ª revisión: el cambio ocurrió ANTES del pedido (la pantalla mostraba A; ahora el cerrado es B).
  it("todos los cerrados: misma cantidad pero otros legajos que los que mostró la pantalla (huella distinta) → CLOSURE_EXPORT_SCOPE_CHANGED", async () => {
    mockedPrisma.employee.findMany.mockResolvedValue([employees[1]]);
    mockedPrisma.monthlyTimeClosure.findMany
      .mockResolvedValueOnce([{ employeeId: EMP_B }])
      .mockResolvedValueOnce([closedRow(EMP_B, settlementSnapshot(60, []))]);
    await expect(workforceService.closureHoursExport({ period: "2026-11", scope: "ALL_CLOSED", expectedEmployeeCount: 1, closedEmployeesFingerprint: fp(EMP_A) }, rrhh)).rejects.toMatchObject({
      statusCode: 409,
      code: "CLOSURE_EXPORT_SCOPE_CHANGED",
      details: { employeeCount: 1 },
    });
    expect(auditService.registerWithin).not.toHaveBeenCalled();
  });

  it("todos los cerrados: con la huella del conjunto mostrado exporta ese mismo conjunto", async () => {
    mockedPrisma.employee.findMany.mockResolvedValue([employees[1]]);
    mockedPrisma.monthlyTimeClosure.findMany
      .mockResolvedValueOnce([{ employeeId: EMP_B }])
      .mockResolvedValueOnce([closedRow(EMP_B, settlementSnapshot(60, []))]);
    const result = await workforceService.closureHoursExport({ period: "2026-11", scope: "ALL_CLOSED", expectedEmployeeCount: 1, closedEmployeesFingerprint: fp(EMP_B) }, rrhh);
    expect(result.employeeCount).toBe(1);
  });

  it("un legajo seleccionado fuera del alcance → 403", async () => {
    mockedPrisma.employee.findMany.mockResolvedValue([employees[0]]);
    mockedPrisma.monthlyTimeClosure.findMany.mockResolvedValue([]);
    await expect(workforceService.closureHoursExport({ period: "2026-11", scope: "SELECTED", employeeIds: [EMP_A, EMP_B] }, rrhh)).rejects.toMatchObject({ statusCode: 403, code: "EMPLOYEE_SCOPE_FORBIDDEN" });
  });

  // Niveles 1, 2 y 3 exportan, cada uno dentro de su alcance (employeeAccessWhere):
  // N1 todo, N2 sus legajos a cargo, N3 los de su N2 y, si está restringido, sólo sus grupos de turnos.
  describe("alcance por nivel", () => {
    const n2 = { id: "user-n2", name: "Sofía Supervisión", role: roles.supervision } as unknown as Express.AuthUser;
    const n3 = { id: "user-n3", name: "Carlos Carga", role: roles.cargaHoraria } as unknown as Express.AuthUser;
    const n3Groups = { ...n3, shiftGroupRestriction: { supervisorUserIds: ["user-n2"] } } as unknown as Express.AuthUser;

    it("Nivel 1: alcance completo (sin filtro de legajos)", async () => {
      mockedPrisma.monthlyTimeClosure.findMany
        .mockResolvedValueOnce([{ employeeId: EMP_A }, { employeeId: EMP_B }])
        .mockResolvedValueOnce([closedRow(EMP_A, settlementSnapshot(60, [])), closedRow(EMP_B, settlementSnapshot(60, []))]);
      const result = await workforceService.closureHoursExport({ period: "2026-11", scope: "ALL_CLOSED", expectedEmployeeCount: 2, closedEmployeesFingerprint: fp(EMP_A, EMP_B) }, rrhh);
      expect(result.employeeCount).toBe(2);
      expect(employeeAccessWhere(rrhh)).toEqual({});
      expect(mockedPrisma.monthlyTimeClosure.findMany.mock.calls[0]![0]).toMatchObject({ where: { period: "2026-11", status: "CERRADO", employee: {} } });
    });

    it.each([["Nivel 2", n2], ["Nivel 3", n3], ["Nivel 3 restringido por grupos de turnos", n3Groups]])("%s — todos los cerrados: candidatos y relectura filtrados por su alcance", async (_label, actor) => {
      mockedPrisma.employee.findMany.mockResolvedValue([employees[0]]);
      mockedPrisma.monthlyTimeClosure.findMany
        .mockResolvedValueOnce([{ employeeId: EMP_A }])
        .mockResolvedValueOnce([closedRow(EMP_A, settlementSnapshot(60, []))]);
      const result = await workforceService.closureHoursExport({ period: "2026-11", scope: "ALL_CLOSED", expectedEmployeeCount: 1, closedEmployeesFingerprint: fp(EMP_A) }, actor, { userId: actor.id });

      expect(result.employeeCount).toBe(1);
      const scope = employeeAccessWhere(actor);
      expect(scope).not.toEqual({});
      for (const [args] of mockedPrisma.monthlyTimeClosure.findMany.mock.calls) expect(args).toMatchObject({ where: { period: "2026-11", status: "CERRADO", employee: scope } });
      expect(mockedPrisma.employee.findMany.mock.calls[0]![0]).toMatchObject({ where: { AND: [{ id: { in: [EMP_A] } }, scope] } });
      expect(auditService.registerWithin).toHaveBeenCalledWith(mockedPrisma, expect.objectContaining({ action: "EXPORT", entity: "MonthlyClosureHoursExport", after: expect.objectContaining({ scope: "ALL_CLOSED", employeeCount: 1 }) }));
    });

    it.each([["Nivel 2", n2], ["Nivel 3", n3], ["Nivel 3 restringido por grupos de turnos", n3Groups]])("%s — seleccionados con un legajo fuera de su alcance → 403 sin archivo ni auditoría", async (_label, actor) => {
      // EMP_B cerrado pero fuera del alcance: la consulta filtrada sólo devuelve EMP_A.
      mockedPrisma.employee.findMany.mockResolvedValue([employees[0]]);
      mockedPrisma.monthlyTimeClosure.findMany.mockResolvedValue([closedRow(EMP_A, settlementSnapshot(60, [])), closedRow(EMP_B, settlementSnapshot(60, []))]);
      await expect(workforceService.closureHoursExport({ period: "2026-11", scope: "SELECTED", employeeIds: [EMP_A, EMP_B] }, actor)).rejects.toMatchObject({ statusCode: 403, code: "EMPLOYEE_SCOPE_FORBIDDEN" });
      expect(mockedPrisma.employee.findMany.mock.calls[0]![0]).toMatchObject({ where: { AND: [{ id: { in: [EMP_A, EMP_B] } }, employeeAccessWhere(actor)] } });
      expect(mockedPrisma.hourConcept.findMany).not.toHaveBeenCalled();
      expect(auditService.registerWithin).not.toHaveBeenCalled();
    });

    it("Nivel 3 restringido: el filtro es el de sus grupos de turnos, distinto del Nivel 3 sin restricción", () => {
      expect(employeeAccessWhere(n3Groups)).not.toEqual(employeeAccessWhere(n3));
    });

    it("Nivel 2 — seleccionados dentro de su alcance: exporta", async () => {
      mockedPrisma.employee.findMany.mockResolvedValue([employees[0]]);
      mockedPrisma.monthlyTimeClosure.findMany.mockResolvedValue([closedRow(EMP_A, settlementSnapshot(60, []))]);
      const result = await workforceService.closureHoursExport({ period: "2026-11", scope: "SELECTED", employeeIds: [EMP_A] }, n2);
      expect(result.employeeCount).toBe(1);
      expect(mockedPrisma.employee.findMany.mock.calls[0]![0]).toMatchObject({ where: { AND: [{ id: { in: [EMP_A] } }, employeeAccessWhere(n2)] } });
    });
  });
});
