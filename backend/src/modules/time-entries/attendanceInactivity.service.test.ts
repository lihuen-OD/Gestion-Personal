import { describe, expect, it, vi, beforeEach } from "vitest";
import type { Mock } from "vitest";
import { prisma } from "../../shared/prisma/client";
import { resolveWorkObligationCandidates } from "../shifts/workObligation.service";
import { HOLIDAY_RELEASED_NOTE, loadHolidayObligations, SCHEDULE_CHANGED_NOTE } from "../shifts/holidayObligation";
import { detectAttendanceInactivity, restoreIncidentsWithObligation } from "./attendanceInactivity.service";

// Cada hecho avisado queda como una fila por destinatario: agruparlas se prueba en attendanceNotifications.integration.test.ts.
vi.mock("../workforce-management/attendanceNotifications", () => ({
  recordAttendanceIncident: async (recipients: string[], _journey: unknown, incident: Record<string, unknown>, tx: { systemNotification: { createMany: (args: unknown) => unknown } }) => {
    if (recipients.length) await tx.systemNotification.createMany({ data: recipients.map((recipientUserId) => ({ recipientUserId, ...incident })) });
  },
}));
vi.mock("../../shared/prisma/client", () => ({
  prisma: {
    // Ningún grupo en evaluación flexible (SMART_ATTENDANCE_NOTIFICATIONS.md §B).
    shiftGroupEvaluationMode: { findMany: async () => [] },
    employee: { findMany: vi.fn() },
    attendancePunch: { findMany: vi.fn() },
    workShift: { findMany: vi.fn() },
    timeEntry: { findMany: vi.fn() },
    novelty: { findMany: vi.fn() },
    attendanceInactivityIncident: { createMany: vi.fn(), findMany: vi.fn() },
    user: { findMany: vi.fn() },
    employeeAssignment: { findMany: vi.fn().mockResolvedValue([]) },
    userSupervisionAssignment: { findMany: vi.fn().mockResolvedValue([]) },
    $transaction: vi.fn(),
  },
}));

// Etapa 15M.19B: el universo de candidatos ("¿obligación real de trabajar
// hoy?") ahora lo resuelve workObligation.service.ts, ya probado por su
// cuenta (workObligation.service.test.ts) — acá se mockea como una caja
// negra, igual que ya se mockeaba workforceService.holidayDatesInRange antes
// de esta etapa.
vi.mock("../shifts/workObligation.service", () => ({
  resolveWorkObligationCandidates: vi.fn(),
  resolveRotationBlockCandidates: vi.fn(async () => ({ rotation: new Map(), candidates: [] })),
}));

vi.mock("../shifts/holidayObligation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../shifts/holidayObligation")>()),
  loadHolidayObligations: vi.fn(),
}));

const mockedPrisma = prisma as unknown as {
  employee: { findMany: Mock };
  attendancePunch: { findMany: Mock };
  workShift: { findMany: Mock };
  timeEntry: { findMany: Mock };
  novelty: { findMany: Mock };
  attendanceInactivityIncident: { createMany: Mock; findMany: Mock };
  user: { findMany: Mock };
  employeeAssignment: { findMany: Mock };
  userSupervisionAssignment: { findMany: Mock };
  $transaction: Mock;
};
const mockedObligation = resolveWorkObligationCandidates as unknown as Mock;

const dateKey = "2026-08-27";
const operationalDate = new Date("2026-08-27T00:00:00.000Z");

function employeeRow(overrides: Partial<{ id: string; legajo: string; firstName: string; lastName: string }> = {}) {
  return { id: "employee-1", legajo: "100", firstName: "Juan", lastName: "Pérez", assignments: [], ...overrides };
}

function obligationCandidate(employeeId: string) {
  return { employeeId, template: { id: "t1", code: "T1", startTime: "08:00" }, scheduledStartAt: new Date("2026-08-27T11:00:00.000Z") };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockedObligation.mockResolvedValue({ isHoliday: false, candidates: [] });
  mockedPrisma.attendancePunch.findMany.mockResolvedValue([]);
  mockedPrisma.workShift.findMany.mockResolvedValue([]);
  mockedPrisma.timeEntry.findMany.mockResolvedValue([]);
  mockedPrisma.novelty.findMany.mockResolvedValue([]);
  mockedPrisma.employee.findMany.mockResolvedValue([]);
  mockedPrisma.attendanceInactivityIncident.createMany.mockResolvedValue({ count: 0 });
  mockedPrisma.attendanceInactivityIncident.findMany.mockResolvedValue([]);
  mockedPrisma.user.findMany.mockResolvedValue([]);
  const tx = { systemNotification: { createMany: vi.fn() }, attendanceInactivityIncident: { update: vi.fn(), updateMany: vi.fn(async () => ({ count: 1 })) } };
  mockedPrisma.$transaction.mockImplementation(async (callback: (client: typeof tx) => unknown) => callback(tx));
});

describe("detectAttendanceInactivity — Etapa 15M.19B (universo de candidatos por obligación real)", () => {
  it("sin candidatos con obligación real (workObligation devuelve vacío): no consulta nada más, no genera nada", async () => {
    mockedObligation.mockResolvedValue({ isHoliday: false, candidates: [] });

    const result = await detectAttendanceInactivity(dateKey);

    expect(result).toEqual({ date: dateKey, detected: 0, notified: 0 });
    expect(mockedPrisma.attendancePunch.findMany).not.toHaveBeenCalled();
    expect(mockedPrisma.novelty.findMany).not.toHaveBeenCalled();
    expect(mockedPrisma.employee.findMany).not.toHaveBeenCalled();
    expect(mockedPrisma.attendanceInactivityIncident.createMany).not.toHaveBeenCalled();
  });

  it("candidato con obligación real y sin ninguna evidencia de actividad: genera el incidente", async () => {
    mockedObligation.mockResolvedValue({ isHoliday: false, candidates: [obligationCandidate("employee-1")] });
    mockedPrisma.employee.findMany.mockResolvedValue([employeeRow()]);
    mockedPrisma.attendanceInactivityIncident.findMany.mockResolvedValue([{ id: "incident-1", employeeId: "employee-1", employee: employeeRow() }]);

    const result = await detectAttendanceInactivity(dateKey);

    expect(result.detected).toBe(1);
    expect(mockedPrisma.attendanceInactivityIncident.createMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: [expect.objectContaining({ employeeId: "employee-1", operationalDate })], skipDuplicates: true }),
    );
  });

  it("candidato con fichada ese día: NO genera incidente (evidencia vía attendancePunch)", async () => {
    mockedObligation.mockResolvedValue({ isHoliday: false, candidates: [obligationCandidate("employee-1")] });
    mockedPrisma.attendancePunch.findMany.mockResolvedValue([{ employeeId: "employee-1" }]);

    const result = await detectAttendanceInactivity(dateKey);

    expect(result).toEqual({ date: dateKey, detected: 0, notified: 0 });
    expect(mockedPrisma.employee.findMany).not.toHaveBeenCalled();
  });

  it("candidato con WorkShift ese día: NO genera incidente (evidencia vía workShift)", async () => {
    mockedObligation.mockResolvedValue({ isHoliday: false, candidates: [obligationCandidate("employee-1")] });
    mockedPrisma.workShift.findMany.mockResolvedValue([{ employeeId: "employee-1" }]);

    const result = await detectAttendanceInactivity(dateKey);

    expect(result).toEqual({ date: dateKey, detected: 0, notified: 0 });
  });

  it("candidato con TimeEntry cargado ese día: NO genera incidente (evidencia vía timeEntry)", async () => {
    mockedObligation.mockResolvedValue({ isHoliday: false, candidates: [obligationCandidate("employee-1")] });
    mockedPrisma.timeEntry.findMany.mockResolvedValue([{ employeeId: "employee-1" }]);

    const result = await detectAttendanceInactivity(dateKey);

    expect(result).toEqual({ date: dateKey, detected: 0, notified: 0 });
  });

  it("candidato con novedad vigente no rechazada: NO genera incidente", async () => {
    mockedObligation.mockResolvedValue({ isHoliday: false, candidates: [obligationCandidate("employee-1")] });
    mockedPrisma.novelty.findMany.mockResolvedValue([
      { employeeId: "employee-1", fromDate: operationalDate, toDate: null, noveltyType: { allowsDateRange: true } },
    ]);

    const result = await detectAttendanceInactivity(dateKey);

    expect(result).toEqual({ date: dateKey, detected: 0, notified: 0 });
  });

  // Etapa 4 de cobertura (NOVELTY_COVERAGE_ENGINE.md §6.3): toDate nulo es un
  // único día. Una novedad de un día anterior (aunque su tipo admita rango) ya
  // no exime los días siguientes.
  it("una novedad de un día anterior con toDate nulo no exime: el día sigue generando incidente", async () => {
    mockedObligation.mockResolvedValue({ isHoliday: false, candidates: [obligationCandidate("employee-1")] });
    const dayBefore = new Date(operationalDate.getTime() - 86_400_000);
    mockedPrisma.novelty.findMany.mockResolvedValue([{ employeeId: "employee-1", fromDate: dayBefore, toDate: null }]);
    mockedPrisma.employee.findMany.mockResolvedValue([employeeRow()]);
    mockedPrisma.attendanceInactivityIncident.findMany.mockResolvedValue([{ id: "incident-1", employeeId: "employee-1", employee: employeeRow() }]);

    await detectAttendanceInactivity(dateKey);

    expect(mockedPrisma.novelty.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ OR: [{ toDate: { gte: operationalDate } }, { toDate: null, fromDate: operationalDate }] }) }),
    );
    expect(mockedPrisma.employee.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ id: { in: ["employee-1"] } }) }));
  });

  // Etapa 15M.19D §17: "verificar comportamiento definido realmente por el
  // sistema, no inventar una política nueva" -- la política vigente (sin
  // cambios desde antes de 15M.18) es que sólo RECHAZADO no exime: se
  // confirma que la propia query nunca puede traer una novedad RECHAZADA
  // como excluyente (Postgres real jamás la devolvería con este where).
  it("una novedad RECHAZADA nunca exime -- el where de la consulta de exclusión la descarta explícitamente", async () => {
    mockedObligation.mockResolvedValue({ isHoliday: false, candidates: [obligationCandidate("employee-1")] });
    mockedPrisma.employee.findMany.mockResolvedValue([employeeRow()]);
    mockedPrisma.attendanceInactivityIncident.findMany.mockResolvedValue([{ id: "incident-1", employeeId: "employee-1", employee: employeeRow() }]);

    await detectAttendanceInactivity(dateKey);

    expect(mockedPrisma.novelty.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ status: { not: "RECHAZADO" } }) }),
    );
  });

  it("dos candidatos, sólo uno con evidencia: el otro sí genera incidente", async () => {
    mockedObligation.mockResolvedValue({ isHoliday: false, candidates: [obligationCandidate("employee-1"), obligationCandidate("employee-2")] });
    mockedPrisma.attendancePunch.findMany.mockResolvedValue([{ employeeId: "employee-1" }]);
    mockedPrisma.employee.findMany.mockResolvedValue([employeeRow({ id: "employee-2" })]);
    mockedPrisma.attendanceInactivityIncident.findMany.mockResolvedValue([{ id: "incident-2", employeeId: "employee-2", employee: employeeRow({ id: "employee-2" }) }]);

    await detectAttendanceInactivity(dateKey);

    expect(mockedPrisma.employee.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ id: { in: ["employee-2"] } }) }));
  });

  it("las 3 consultas de evidencia + la de novedades se llaman una sola vez para toda la corrida, nunca por candidato (sin N+1)", async () => {
    mockedObligation.mockResolvedValue({ isHoliday: false, candidates: [obligationCandidate("employee-1"), obligationCandidate("employee-2"), obligationCandidate("employee-3")] });
    mockedPrisma.employee.findMany.mockResolvedValue([employeeRow(), employeeRow({ id: "employee-2" }), employeeRow({ id: "employee-3" })]);

    await detectAttendanceInactivity(dateKey);

    expect(mockedObligation).toHaveBeenCalledTimes(1);
    expect(mockedPrisma.attendancePunch.findMany).toHaveBeenCalledTimes(1);
    expect(mockedPrisma.workShift.findMany).toHaveBeenCalledTimes(1);
    expect(mockedPrisma.timeEntry.findMany).toHaveBeenCalledTimes(1);
    expect(mockedPrisma.novelty.findMany).toHaveBeenCalledTimes(1);
    expect(mockedPrisma.employee.findMany).toHaveBeenCalledTimes(1);
  });

  it("control anti-duplicado: createMany usa skipDuplicates y sólo se notifican incidentes con notifiedAt=null, acotado a los candidatos de esta corrida", async () => {
    mockedObligation.mockResolvedValue({ isHoliday: false, candidates: [obligationCandidate("employee-1")] });
    mockedPrisma.employee.findMany.mockResolvedValue([employeeRow()]);
    mockedPrisma.attendanceInactivityIncident.findMany.mockResolvedValue([{ id: "incident-1", employeeId: "employee-1", employee: employeeRow() }]);

    await detectAttendanceInactivity(dateKey);

    expect(mockedPrisma.attendanceInactivityIncident.createMany).toHaveBeenCalledWith(expect.objectContaining({ skipDuplicates: true }));
    expect(mockedPrisma.attendanceInactivityIncident.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { operationalDate, notifiedAt: null, employeeId: { in: ["employee-1"] } } }),
    );
  });

  it("no toca ninguna tabla de liquidación (el mock de Prisma sólo expone los modelos de asistencia/inactividad)", () => {
    expect(Object.keys(mockedPrisma).sort()).toEqual(
      ["$transaction", "attendanceInactivityIncident", "attendancePunch", "employee", "employeeAssignment", "novelty", "shiftGroupEvaluationMode", "timeEntry", "user", "userSupervisionAssignment", "workShift"].sort(),
    );
  });

  describe("feriados — Etapa 12E preservada tal cual (isHoliday viene de workObligation, no se reimplementa acá)", () => {
    it("isHoliday=true: mensaje de feriado convocado", async () => {
      mockedObligation.mockResolvedValue({ isHoliday: true, candidates: [obligationCandidate("employee-1")] });
      mockedPrisma.employee.findMany.mockResolvedValue([employeeRow()]);
      mockedPrisma.attendanceInactivityIncident.findMany.mockResolvedValue([{ id: "incident-1", employeeId: "employee-1", employee: employeeRow() }]);
      mockedPrisma.user.findMany.mockResolvedValue([{ id: "user-rrhh" }]);

      let capturedNotification: { message: string; title: string } | undefined;
      const tx = {
        systemNotification: { createMany: vi.fn((args: { data: Array<{ message: string; title: string }> }) => { capturedNotification = args.data[0]; }) },
        attendanceInactivityIncident: { update: vi.fn(), updateMany: vi.fn(async () => ({ count: 1 })) },
      };
      mockedPrisma.$transaction.mockImplementation(async (callback: (client: typeof tx) => unknown) => callback(tx));

      await detectAttendanceInactivity(dateKey);

      expect(capturedNotification?.title).toBe("Sin actividad registrada");
      expect(capturedNotification?.message).toBe("Pérez, Juan · Legajo 100 estaba convocado a trabajar el feriado del 27/08/2026 y no registra actividad.");
      expect(capturedNotification?.message).not.toMatch(/HolidayWorkAssignment|DoubleHourRule|kind|enum|backend/i);
    });

    it("isHoliday=false: mensaje genérico de siempre (regresión)", async () => {
      mockedObligation.mockResolvedValue({ isHoliday: false, candidates: [obligationCandidate("employee-1")] });
      mockedPrisma.employee.findMany.mockResolvedValue([employeeRow()]);
      mockedPrisma.attendanceInactivityIncident.findMany.mockResolvedValue([{ id: "incident-1", employeeId: "employee-1", employee: employeeRow() }]);
      mockedPrisma.user.findMany.mockResolvedValue([{ id: "user-rrhh" }]);

      let capturedNotification: { message: string } | undefined;
      const tx = {
        systemNotification: { createMany: vi.fn((args: { data: Array<{ message: string }> }) => { capturedNotification = args.data[0]; }) },
        attendanceInactivityIncident: { update: vi.fn(), updateMany: vi.fn(async () => ({ count: 1 })) },
      };
      mockedPrisma.$transaction.mockImplementation(async (callback: (client: typeof tx) => unknown) => callback(tx));

      await detectAttendanceInactivity(dateKey);

      expect(capturedNotification?.message).toBe("Pérez, Juan · Legajo 100 no registra actividad para el 27/08/2026.");
    });
  });

  it("SIN_ACTIVIDAD_REGISTRADA: destinatarios en batch = RRHH + responsable Nivel 2 + Nivel 3 que hereda, vigencia evaluada en la fecha operativa", async () => {
    mockedObligation.mockResolvedValue({ isHoliday: false, candidates: [obligationCandidate("employee-1"), obligationCandidate("employee-2")] });
    mockedPrisma.employee.findMany.mockResolvedValue([employeeRow(), employeeRow({ id: "employee-2" })]);
    mockedPrisma.attendanceInactivityIncident.findMany.mockResolvedValue([
      { id: "incident-1", employeeId: "employee-1", employee: employeeRow() },
      { id: "incident-2", employeeId: "employee-2", employee: employeeRow({ id: "employee-2" }) },
    ]);
    mockedPrisma.user.findMany.mockResolvedValue([{ id: "user-rrhh" }]);
    mockedPrisma.employeeAssignment.findMany.mockResolvedValueOnce([{ employeeId: "employee-1", userId: "eugenia" }]);
    mockedPrisma.userSupervisionAssignment.findMany.mockResolvedValueOnce([{ supervisorUserId: "eugenia", supervisedUserId: "joaquin", supervised: { shiftGroupScopeRestricted: false } }]);
    const recipientsByIncident: Record<string, string[]> = {};
    const tx = {
      systemNotification: { createMany: vi.fn((args: { data: Array<{ recipientUserId: string; entityId: string; type: string }> }) => {
        for (const row of args.data) (recipientsByIncident[row.entityId] ??= []).push(row.recipientUserId);
        expect(args.data.every((row) => row.type === "SIN_ACTIVIDAD_REGISTRADA")).toBe(true);
      }) },
      attendanceInactivityIncident: { update: vi.fn(), updateMany: vi.fn(async () => ({ count: 1 })) },
    };
    mockedPrisma.$transaction.mockImplementation(async (callback: (client: typeof tx) => unknown) => callback(tx));

    const result = await detectAttendanceInactivity(dateKey);

    expect(recipientsByIncident).toEqual({ "incident-1": ["user-rrhh", "eugenia", "joaquin"], "incident-2": ["user-rrhh"] });
    expect(result.notified).toBe(4);
    // Una consulta de asignaciones para todos los incidentes (sin N+1), con la fecha operativa.
    expect(mockedPrisma.employeeAssignment.findMany).toHaveBeenCalledTimes(1);
    const where = mockedPrisma.employeeAssignment.findMany.mock.calls[0]![0].where;
    expect(where.AND[1]).toEqual({ employeeId: { in: ["employee-1", "employee-2"] } });
    expect(JSON.stringify(where.AND[0])).toContain(operationalDate.toISOString());
    expect(mockedPrisma.user.findMany).toHaveBeenCalledTimes(1);
  });

  // docs/decisions/NOTIFICATIONS_EVENT_ORDER.md: la notificación nace con la
  // fecha del día operativo, aunque se cree días después por catch-up.
  it("eventAt de la notificación = 00:00 Argentina del día operativo (03:00 UTC), nunca 00:00 UTC (día anterior en Argentina)", async () => {
    mockedObligation.mockResolvedValue({ isHoliday: false, candidates: [obligationCandidate("employee-1")] });
    mockedPrisma.employee.findMany.mockResolvedValue([employeeRow()]);
    mockedPrisma.attendanceInactivityIncident.findMany.mockResolvedValue([{ id: "incident-1", employeeId: "employee-1", employee: employeeRow() }]);
    mockedPrisma.user.findMany.mockResolvedValue([{ id: "user-rrhh" }]);
    let captured: { eventAt: Date; entityType: string } | undefined;
    const tx = {
      systemNotification: { createMany: vi.fn((args: { data: Array<{ eventAt: Date; entityType: string }> }) => { captured = args.data[0]; }) },
      attendanceInactivityIncident: { update: vi.fn(), updateMany: vi.fn(async () => ({ count: 1 })) },
    };
    mockedPrisma.$transaction.mockImplementation(async (callback: (client: typeof tx) => unknown) => callback(tx));

    await detectAttendanceInactivity(dateKey);

    expect(captured).toMatchObject({ entityType: "AttendanceInactivityIncident", eventAt: new Date("2026-08-27T03:00:00.000Z") });
  });
});

// §20: convocados al feriado SIN turno (sin plantilla, sin turno fijo, SIN_TURNO):
// obligación de día sin horario — sólo esta alerta, una vez, al terminar el día.
describe("detectAttendanceInactivity — convocados al feriado sin turno", () => {
  it("sin actividad ni novedad: UNA incidencia de día (sin horario) con el texto de convocatoria", async () => {
    mockedObligation.mockResolvedValue({ isHoliday: true, candidates: [], convokedWithoutSchedule: ["employee-1"] });
    mockedPrisma.employee.findMany.mockResolvedValue([employeeRow()]);
    mockedPrisma.attendanceInactivityIncident.findMany.mockResolvedValue([{ id: "incident-1", employeeId: "employee-1", employee: employeeRow() }]);

    const result = await detectAttendanceInactivity(dateKey);

    expect(result.detected).toBe(1);
    const data = mockedPrisma.attendanceInactivityIncident.createMany.mock.calls[0]![0].data;
    expect(data).toEqual([expect.objectContaining({ employeeId: "employee-1", operationalDate, observation: expect.stringContaining("convocada a trabajar el feriado") })]);
    expect(data[0]).not.toHaveProperty("scheduledStartAt");
    expect(mockedPrisma.attendanceInactivityIncident.createMany.mock.calls[0]![0].skipDuplicates).toBe(true);
  });

  it("con fichada o con novedad que lo justifica: no genera nada", async () => {
    mockedObligation.mockResolvedValue({ isHoliday: true, candidates: [], convokedWithoutSchedule: ["employee-1", "employee-2"] });
    mockedPrisma.attendancePunch.findMany.mockResolvedValue([{ employeeId: "employee-1" }]);
    mockedPrisma.novelty.findMany.mockResolvedValue([{ employeeId: "employee-2" }]);

    expect(await detectAttendanceInactivity(dateKey)).toEqual({ date: dateKey, detected: 0, notified: 0 });
    expect(mockedPrisma.attendanceInactivityIncident.createMany).not.toHaveBeenCalled();
  });

  it("turno sin horario fijo con control diario: una incidencia de día, sin inicio programado", async () => {
    mockedObligation.mockResolvedValue({ isHoliday: false, candidates: [], unscheduledWithDailyControl: ["employee-1"] });
    mockedPrisma.employee.findMany.mockResolvedValue([employeeRow()]);
    mockedPrisma.attendanceInactivityIncident.findMany.mockResolvedValue([{ id: "incident-1", employeeId: "employee-1", employee: employeeRow() }]);

    expect((await detectAttendanceInactivity(dateKey)).detected).toBe(1);
    const data = mockedPrisma.attendanceInactivityIncident.createMany.mock.calls[0]![0].data;
    expect(data).toEqual([expect.objectContaining({ employeeId: "employee-1", operationalDate })]);
    expect(data[0]).not.toHaveProperty("scheduledStartAt");
  });

  it("un mismo legajo como candidato y sin turno no se duplica", async () => {
    mockedObligation.mockResolvedValue({ isHoliday: true, candidates: [obligationCandidate("employee-1")], convokedWithoutSchedule: ["employee-1"] });
    mockedPrisma.employee.findMany.mockResolvedValue([employeeRow()]);

    await detectAttendanceInactivity(dateKey);

    expect(mockedPrisma.employee.findMany.mock.calls[0]![0].where.id.in).toEqual(["employee-1"]);
  });
});

type Incident = { id: string; employeeId: string; scheduledStartAt: Date | null; status: string; reviewedByUserId: string | null; reviewNote: string | null; notifiedAt: Date | null };

/** Transacción con las filas dadas; `reopened` y `created` informan qué escribió el generador. */
function holidayTx(rows: Array<Partial<Incident>>, claimCount = 1) {
  const incidents = rows.map((row, index): Incident => ({ id: `incident-${index + 1}`, employeeId: "employee-1", scheduledStartAt: null, status: "PENDIENTE", reviewedByUserId: null, reviewNote: null, notifiedAt: null, ...row }));
  const createMany = vi.fn();
  const updateMany = vi.fn(async (_args: { where: Record<string, unknown>; data: Record<string, unknown> }) => ({ count: claimCount }));
  const notify = vi.fn();
  const findMany = vi.fn(async (args: { where: { status?: string } }) => incidents.filter((row) => !args.where.status || (row.status === args.where.status && row.scheduledStartAt)));
  const reader = () => ({ findMany: vi.fn(async (): Promise<unknown[]> => []) });
  const evidence = { attendancePunch: reader(), workShift: reader(), timeEntry: reader(), novelty: reader(), shiftRotationCrewMember: reader(), flexibleShiftEvaluation: reader() };
  const tx = { ...evidence, shiftGroupEvaluationMode: { findMany: async () => [] }, $executeRaw: vi.fn(), systemNotification: { createMany: notify }, attendanceInactivityIncident: { findMany, createMany, updateMany } };
  mockedPrisma.$transaction.mockImplementation(async (callback: (client: typeof tx) => unknown) => callback(tx));
  const written = (status: string) => updateMany.mock.calls.filter(([args]) => args.data.status === status).map(([args]) => args.where.id);
  return { tx, createMany, notify, reopened: () => written("PENDIENTE"), resolved: () => written("RESUELTA") };
}

describe("detectAttendanceInactivity — feriado con convocatoria por defecto", () => {
  const eight = new Date("2026-08-27T11:00:00.000Z");
  const two = new Date("2026-08-27T17:00:00.000Z");
  const obligations = loadHolidayObligations as unknown as Mock;

  beforeEach(() => {
    mockedObligation.mockResolvedValue({ isHoliday: true, defaultConvocation: true, candidates: [{ ...obligationCandidate("employee-1"), defaultConvocation: true }] });
    mockedPrisma.employee.findMany.mockResolvedValue([employeeRow()]);
    mockedPrisma.user.findMany.mockResolvedValue([{ id: "user-rrhh" }]);
    obligations.mockResolvedValue(new Map([["employee-1", [eight]]]));
  });

  it("exclusión guardada mientras detectaba: con el lock tomado relee la obligación; no crea ni avisa", async () => {
    const { tx, createMany, notify } = holidayTx([]);
    obligations.mockResolvedValue(new Map());

    expect(await detectAttendanceInactivity(dateKey)).toEqual({ date: dateKey, detected: 0, notified: 0 });
    expect(tx.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(obligations.mock.invocationCallOrder[0]!);
    expect(createMany).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it("sin incidente previo: crea el del día, sin inicio programado", async () => {
    const { createMany } = holidayTx([]);
    await detectAttendanceInactivity(dateKey);
    expect(createMany.mock.calls[0]![0].data).toEqual([{ employeeId: "employee-1", operationalDate, observation: expect.any(String) }]);
  });

  it.each<[string, Partial<Incident>, boolean]>([
    ["falta de ingreso vigente", { scheduledStartAt: eight }, false],
    ["falta revisada por una persona", { scheduledStartAt: eight, status: "RESUELTA", reviewedByUserId: "rrhh" }, false],
    ["falta descartada", { scheduledStartAt: eight, status: "DESCARTADA", reviewedByUserId: "rrhh" }, false],
    ["falta resuelta por una exclusión ya quitada", { scheduledStartAt: eight, status: "RESUELTA", reviewNote: HOLIDAY_RELEASED_NOTE }, true],
  ])("%s: no agrega la inactividad del día a la misma ausencia", async (_name, row, reopens) => {
    const { createMany, reopened } = holidayTx([row]);
    await detectAttendanceInactivity(dateKey);
    expect(createMany).not.toHaveBeenCalled();
    expect(reopened()).toEqual(reopens ? [{ in: ["incident-1"] }] : []);
  });

  it("falta de ingreso resuelta por una exclusión: si ese turno tiene su ingreso (la víspera), el chequeo diario no la reabre", async () => {
    const { tx, createMany, reopened } = holidayTx([{ scheduledStartAt: eight, status: "RESUELTA", reviewNote: HOLIDAY_RELEASED_NOTE }]);
    tx.attendancePunch.findMany.mockResolvedValue([{ employeeId: "employee-1", timestamp: new Date("2026-08-27T02:50:00.000Z") }]);
    await detectAttendanceInactivity(dateKey);
    expect(reopened()).toEqual([]);
    expect(createMany).not.toHaveBeenCalled();
  });

  it("la falta de un horario anterior no cubre la obligación vigente", async () => {
    obligations.mockResolvedValue(new Map([["employee-1", [two]]]));
    const { createMany, reopened } = holidayTx([{ scheduledStartAt: eight, status: "RESUELTA", reviewNote: SCHEDULE_CHANGED_NOTE }]);
    await detectAttendanceInactivity(dateKey);
    expect(createMany).toHaveBeenCalledTimes(1);
    expect(reopened()).toEqual([]);
  });

  it("incidente resuelto antes del aviso: el reclamo exige PENDIENTE y no se notifica", async () => {
    const { tx, notify } = holidayTx([], 0);
    mockedPrisma.attendanceInactivityIncident.findMany.mockResolvedValue([{ id: "incident-1", employeeId: "employee-1", employee: employeeRow() }]);

    expect(await detectAttendanceInactivity(dateKey)).toMatchObject({ notified: 0 });
    expect(tx.attendanceInactivityIncident.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "incident-1", notifiedAt: null, status: "PENDIENTE" } }));
    expect(notify).not.toHaveBeenCalled();
  });

  describe("restitución al volver a existir la obligación", () => {
    const released: Partial<Incident> = { scheduledStartAt: eight, status: "RESUELTA", reviewNote: HOLIDAY_RELEASED_NOTE };
    const restore = async (rows: Array<Partial<Incident>>, evidence: Partial<Record<"attendancePunch" | "workShift" | "timeEntry" | "novelty", unknown[]>> = {}) => {
      const context = holidayTx(rows);
      for (const [model, items] of Object.entries(evidence)) context.tx[model as keyof typeof evidence].findMany.mockResolvedValue(items);
      await restoreIncidentsWithObligation(context.tx as unknown as Parameters<typeof restoreIncidentsWithObligation>[0], dateKey, new Map([["employee-1", [eight]]]));
      return context.reopened();
    };

    it("sin evidencia ni novedad: vuelve a quedar pendiente, con y sin inicio programado", async () => {
      expect(await restore([released])).toEqual([{ in: ["incident-1"] }]);
      expect(await restore([{ ...released, scheduledStartAt: null }])).toEqual([{ in: ["incident-1"] }]);
    });

    it.each<[string, Partial<Incident>]>([
      ["revisión humana", { ...released, reviewedByUserId: "rrhh" }],
      ["ingreso registrado", { ...released, reviewNote: "Resuelto automáticamente: se registró el ingreso correspondiente a la obligación." }],
      ["franco", { ...released, reviewNote: "Resuelto automáticamente: se asignó franco para esa fecha." }],
      ["inicio que ya no rige", { ...released, scheduledStartAt: two }],
    ])("no restituye: %s", async (_name, row) => expect(await restore([row])).toEqual([]));

    it("no restituye con novedad vigente, ingreso de ese turno o actividad del día", async () => {
      expect(await restore([released], { novelty: [{ employeeId: "employee-1", fromDate: operationalDate, toDate: null }] })).toEqual([]);
      expect(await restore([released], { attendancePunch: [{ employeeId: "employee-1", timestamp: new Date("2026-08-27T11:05:00.000Z") }] })).toEqual([]);
      expect(await restore([{ ...released, scheduledStartAt: null }], { timeEntry: [{ employeeId: "employee-1" }] })).toEqual([]);
    });

    it("una ausencia con dos filas restituye sólo una", async () => {
      expect(await restore([{ ...released, scheduledStartAt: null }, released])).toEqual([{ in: ["incident-2"] }]);
      expect(await restore([{ scheduledStartAt: null }, released])).toEqual([]);
    });
  });
});
