import { describe, expect, it, vi, beforeEach } from "vitest";
import type { Mock } from "vitest";
import { prisma } from "../../shared/prisma/client";
import { resolveWorkObligationCandidates } from "../shifts/workObligation.service";
import { HOLIDAY_RELEASED_NOTE, loadHolidayObligations } from "../shifts/holidayObligation";
import { checkMissingExpectedEntries } from "./missingEntry.service";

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
    clockPunchAttempt: { findMany: vi.fn(async () => []) },
    // R4.3b: sin membresías de rotación (camino legacy).
    shiftRotationCrewMember: { findMany: vi.fn(async () => []) },
    employee: { findMany: vi.fn() },
    attendancePunch: { findMany: vi.fn() },
    workShift: { findMany: vi.fn() },
    timeEntry: { findMany: vi.fn() },
    novelty: { findMany: vi.fn() },
    attendanceInactivityIncident: { createMany: vi.fn(), findMany: vi.fn(), updateMany: vi.fn() },
    user: { findMany: vi.fn() },
    employeeAssignment: { findMany: vi.fn().mockResolvedValue([]) },
    userSupervisionAssignment: { findMany: vi.fn().mockResolvedValue([]) },
    $transaction: vi.fn(),
  },
}));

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
  attendanceInactivityIncident: { createMany: Mock; findMany: Mock; updateMany: Mock };
  user: { findMany: Mock };
  employeeAssignment: { findMany: Mock };
  userSupervisionAssignment: { findMany: Mock };
  $transaction: Mock;
};
const mockedObligation = resolveWorkObligationCandidates as unknown as Mock;

// Turno 08:00, tolerancia 10 minutos — mismo fixture conceptual que "Demo
// Administrativo" (Carlos Demo, legajo 000001) del diagnóstico 15M.18.
function candidate(employeeId: string, overrides: Partial<{ startTime: string; entryToleranceAfterMinutes: number; scheduledStartAt: Date }> = {}) {
  return {
    employeeId,
    template: { id: "t1", code: "TURNO-MANANA", startTime: overrides.startTime ?? "08:00", entryToleranceAfterMinutes: overrides.entryToleranceAfterMinutes ?? 10 },
    scheduledStartAt: overrides.scheduledStartAt ?? new Date("2026-09-18T11:00:00.000Z"), // 08:00 ART
  };
}

function employeeRow(id: string) {
  return { id, legajo: "000001", firstName: "Carlos", lastName: "Demo", assignments: [] };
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
  mockedPrisma.attendanceInactivityIncident.updateMany.mockImplementation(async ({ where }: { where: { id: { in: string[] } } }) => ({ count: where.id.in.length }));
  mockedPrisma.user.findMany.mockResolvedValue([]);
  const tx = { systemNotification: { createMany: vi.fn() }, attendanceInactivityIncident: { update: vi.fn(), updateMany: vi.fn(async () => ({ count: 1 })) } };
  mockedPrisma.$transaction.mockImplementation(async (callback: (client: typeof tx) => unknown) => callback(tx));
});

describe("checkMissingExpectedEntries — Etapa 15M.19B", () => {
  it("sin candidatos con obligación real: no hace nada", async () => {
    const result = await checkMissingExpectedEntries(new Date("2026-09-18T12:00:00.000Z"));

    expect(result).toEqual({ candidates: 0, due: 0, created: 0, resolved: 0 });
    expect(mockedPrisma.attendancePunch.findMany).not.toHaveBeenCalled();
  });

  it("antes de que venza la tolerancia (08:05, turno 08:00 + 10 min): NO genera falta de ingreso", async () => {
    mockedObligation.mockResolvedValue({ isHoliday: false, candidates: [candidate("employee-1")] });

    // 08:05 ART = 11:05 UTC — todavía dentro de tolerancia (deadline 08:10 ART).
    const result = await checkMissingExpectedEntries(new Date("2026-09-18T11:05:00.000Z"));

    expect(result.due).toBe(0);
    expect(mockedPrisma.attendanceInactivityIncident.createMany).not.toHaveBeenCalled();
  });

  it("tolerancia vencida (08:11) y sin fichada: genera UNA falta de ingreso", async () => {
    mockedObligation.mockResolvedValue({ isHoliday: false, candidates: [candidate("employee-1")] });
    mockedPrisma.employee.findMany.mockResolvedValue([employeeRow("employee-1")]);
    mockedPrisma.attendanceInactivityIncident.findMany.mockResolvedValue([{ id: "incident-1", employeeId: "employee-1", employee: employeeRow("employee-1") }]);

    // 08:11 ART = 11:11 UTC.
    const result = await checkMissingExpectedEntries(new Date("2026-09-18T11:11:00.000Z"));

    expect(result.due).toBe(1);
    expect(result.created).toBe(1);
    expect(mockedPrisma.attendanceInactivityIncident.createMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: [expect.objectContaining({ employeeId: "employee-1" })], skipDuplicates: true }),
    );
  });

  it("FALTA_INGRESO: notifica a RRHH + responsable Nivel 2 + Nivel 3 que hereda, una fila por destinatario", async () => {
    mockedObligation.mockResolvedValue({ isHoliday: false, candidates: [candidate("employee-1")] });
    mockedPrisma.employee.findMany.mockResolvedValue([employeeRow("employee-1")]);
    mockedPrisma.attendanceInactivityIncident.findMany.mockResolvedValue([{ id: "incident-1", employeeId: "employee-1", employee: employeeRow("employee-1") }]);
    mockedPrisma.user.findMany.mockResolvedValue([{ id: "user-rrhh" }]);
    mockedPrisma.employeeAssignment.findMany.mockResolvedValueOnce([{ employeeId: "employee-1", userId: "eugenia" }]);
    mockedPrisma.userSupervisionAssignment.findMany.mockResolvedValueOnce([{ supervisorUserId: "eugenia", supervisedUserId: "joaquin", supervised: { shiftGroupScopeRestricted: false } }]);
    const createMany = vi.fn();
    const tx = { systemNotification: { createMany }, attendanceInactivityIncident: { update: vi.fn(), updateMany: vi.fn(async () => ({ count: 1 })) } };
    mockedPrisma.$transaction.mockImplementation(async (callback: (client: typeof tx) => unknown) => callback(tx));

    await checkMissingExpectedEntries(new Date("2026-09-18T11:11:00.000Z"));

    const rows = createMany.mock.calls[0]![0].data as Array<{ recipientUserId: string; type: string }>;
    expect(rows.map((row) => row.recipientUserId)).toEqual(["user-rrhh", "eugenia", "joaquin"]);
    expect(rows.every((row) => row.type === "FALTA_INGRESO")).toBe(true);
  });

  it("fichada dentro de tolerancia (antes del deadline): no genera falta de ingreso, sin importar en qué tick se evalúe", async () => {
    mockedObligation.mockResolvedValue({ isHoliday: false, candidates: [candidate("employee-1")] });
    // Ingreso real a las 08:03 ART (11:03 UTC) -- misma ocurrencia de turno que la obligación (08:00 ART).
    mockedPrisma.attendancePunch.findMany.mockResolvedValue([{ employeeId: "employee-1", timestamp: new Date("2026-09-18T11:03:00.000Z") }]);

    const result = await checkMissingExpectedEntries(new Date("2026-09-18T11:11:00.000Z"));

    expect(result.created).toBe(0);
  });

  describe("R4.9C.2 O2 — frontera de puntualidad e ingreso en curso (legacy)", () => {
    const attempts = () => (prisma as unknown as { clockPunchAttempt: { findMany: Mock } }).clockPunchAttempt.findMany;

    it("vence recién a +10:30 (Math.round de la puntualidad): +10:29.999 no está vencido", async () => {
      mockedObligation.mockResolvedValue({ isHoliday: false, candidates: [candidate("employee-1")] });
      mockedPrisma.employee.findMany.mockResolvedValue([employeeRow("employee-1")]);
      expect(await checkMissingExpectedEntries(new Date("2026-09-18T11:10:29.999Z"))).toMatchObject({ due: 0, created: 0 });
      expect(await checkMissingExpectedEntries(new Date("2026-09-18T11:10:30.000Z"))).toMatchObject({ due: 1, created: 1 });
    });

    it("intento PROCESSING de ESTA ocurrencia: se pospone (sin incidente) y los intentos se leen ANTES que las fichadas", async () => {
      mockedObligation.mockResolvedValue({ isHoliday: false, candidates: [candidate("employee-1")] });
      attempts().mockResolvedValueOnce([{ employeeId: "employee-1", startedAt: new Date("2026-09-18T11:10:20.000Z") }]);
      const result = await checkMissingExpectedEntries(new Date("2026-09-18T11:10:31.000Z"));
      expect(result.created).toBe(0);
      expect(mockedPrisma.attendanceInactivityIncident.createMany).not.toHaveBeenCalled();
      expect(attempts().mock.invocationCallOrder[0]).toBeLessThan(mockedPrisma.attendancePunch.findMany.mock.invocationCallOrder[0]!);
      expect(attempts()).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ punchType: "INGRESO", status: "PROCESSING" }) }));
    });

    it("intento PROCESSING de OTRA ocurrencia (el día anterior): no pospone la falta de hoy", async () => {
      mockedObligation.mockResolvedValue({ isHoliday: false, candidates: [candidate("employee-1")] });
      mockedPrisma.employee.findMany.mockResolvedValue([employeeRow("employee-1")]);
      attempts().mockResolvedValueOnce([{ employeeId: "employee-1", startedAt: new Date("2026-09-17T11:05:00.000Z") }]);
      expect((await checkMissingExpectedEntries(new Date("2026-09-18T11:10:31.000Z"))).created).toBe(1);
    });
  });

  it("tolerancia vencida pero YA fichó (evidencia via attendancePunch): NO genera falta de ingreso", async () => {
    mockedObligation.mockResolvedValue({ isHoliday: false, candidates: [candidate("employee-1")] });
    mockedPrisma.attendancePunch.findMany.mockResolvedValue([{ employeeId: "employee-1", timestamp: new Date("2026-09-18T11:03:00.000Z") }]);

    const result = await checkMissingExpectedEntries(new Date("2026-09-18T11:30:00.000Z"));

    expect(result.created).toBe(0);
    expect(mockedPrisma.employee.findMany).not.toHaveBeenCalled();
  });

  it("novedad vigente exime: NO genera falta de ingreso", async () => {
    mockedObligation.mockResolvedValue({ isHoliday: false, candidates: [candidate("employee-1")] });
    mockedPrisma.novelty.findMany.mockResolvedValue([
      { employeeId: "employee-1", fromDate: new Date("2026-09-18T00:00:00.000Z"), toDate: null, noveltyType: { allowsDateRange: true } },
    ]);

    const result = await checkMissingExpectedEntries(new Date("2026-09-18T11:30:00.000Z"));

    expect(result.created).toBe(0);
  });

  it("SIN_TURNO / TURNO_FLEXIBLE sin obligación / weekday-excluido: nunca llegan acá (workObligation ya los filtró) — candidates=0 se respeta tal cual", async () => {
    mockedObligation.mockResolvedValue({ isHoliday: false, candidates: [] });

    const result = await checkMissingExpectedEntries(new Date("2026-09-18T11:30:00.000Z"));

    expect(result).toEqual({ candidates: 0, due: 0, created: 0, resolved: 0 });
  });

  describe("idempotencia — segundo tick sin duplicar", () => {
    it("segundo tick tras ya haber creado el incidente: createMany vuelve a intentarse (protegido por skipDuplicates, no-op real en DB) pero notifiedAt ya no está null, así que cero notificaciones nuevas", async () => {
      mockedObligation.mockResolvedValue({ isHoliday: false, candidates: [candidate("employee-1")] });
      mockedPrisma.employee.findMany.mockResolvedValue([employeeRow("employee-1")]);
      // Segundo tick: el incidente ya fue notificado en el tick anterior -> no aparece en la query notifiedAt:null.
      mockedPrisma.attendanceInactivityIncident.findMany.mockResolvedValue([]);

      await checkMissingExpectedEntries(new Date("2026-09-18T11:12:00.000Z"));

      expect(mockedPrisma.attendanceInactivityIncident.createMany).toHaveBeenCalledWith(expect.objectContaining({ skipDuplicates: true }));
      expect(mockedPrisma.$transaction).not.toHaveBeenCalled(); // cero notificaciones nuevas: pendingNotification vino vacío
    });
  });

  describe("lifecycle — Etapa 15M.19B §16 (falta de ingreso vs. INGRESO_TARDE)", () => {
    it("empleado ficha después de haber sido detectado: el incidente PENDIENTE de hoy se resuelve automáticamente", async () => {
      mockedObligation.mockResolvedValue({ isHoliday: false, candidates: [candidate("employee-1")] });
      // Ya no está "due" en el sentido de generar uno nuevo, pero puede seguir habiendo un PENDIENTE de un tick anterior.
      mockedPrisma.attendancePunch.findMany.mockResolvedValue([{ employeeId: "employee-1", timestamp: new Date("2026-09-18T11:03:00.000Z") }]);
      mockedPrisma.attendanceInactivityIncident.findMany.mockResolvedValue([{ id: "incident-1", employeeId: "employee-1" }]);

      const result = await checkMissingExpectedEntries(new Date("2026-09-18T11:20:00.000Z"));

      expect(mockedPrisma.attendanceInactivityIncident.updateMany).toHaveBeenCalledWith({
        where: { id: { in: ["incident-1"] }, status: "PENDIENTE" },
        data: expect.objectContaining({ status: "RESUELTA", reviewNote: expect.stringContaining("automáticamente") }),
      });
      expect(result.resolved).toBe(1);
    });

    it("sin incidente PENDIENTE para hoy: no llama updateMany (nada que resolver)", async () => {
      mockedObligation.mockResolvedValue({ isHoliday: false, candidates: [candidate("employee-1")] });
      mockedPrisma.attendancePunch.findMany.mockResolvedValue([{ employeeId: "employee-1", timestamp: new Date("2026-09-18T11:03:00.000Z") }]);
      mockedPrisma.attendanceInactivityIncident.findMany.mockResolvedValue([]);

      const result = await checkMissingExpectedEntries(new Date("2026-09-18T11:20:00.000Z"));

      expect(mockedPrisma.attendanceInactivityIncident.updateMany).not.toHaveBeenCalled();
      expect(result.resolved).toBe(0);
    });

    it("incidente PENDIENTE pero el empleado TODAVÍA no fichó: no se resuelve", async () => {
      mockedObligation.mockResolvedValue({ isHoliday: false, candidates: [candidate("employee-1")] });
      mockedPrisma.attendanceInactivityIncident.findMany.mockResolvedValue([{ id: "incident-1", employeeId: "employee-1" }]);
      // Sin evidencia: attendancePunch/workShift/timeEntry vacíos (default del beforeEach).

      const result = await checkMissingExpectedEntries(new Date("2026-09-18T11:20:00.000Z"));

      expect(mockedPrisma.attendanceInactivityIncident.updateMany).not.toHaveBeenCalled();
      expect(result.resolved).toBe(0);
    });
  });

  describe("reinicio del proceso — Etapa 15M.18 §19 / criterio de éxito", () => {
    it("backend caído 08:00-08:30 (sin ticks en el medio) y vuelve a las 08:31: detecta la falta de ingreso en el primer tick posterior, sin depender de haber estado vivo a las 08:11", async () => {
      mockedObligation.mockResolvedValue({ isHoliday: false, candidates: [candidate("employee-1")] });
      mockedPrisma.employee.findMany.mockResolvedValue([employeeRow("employee-1")]);
      mockedPrisma.attendanceInactivityIncident.findMany.mockResolvedValue([{ id: "incident-1", employeeId: "employee-1", employee: employeeRow("employee-1") }]);

      const result = await checkMissingExpectedEntries(new Date("2026-09-18T11:31:00.000Z")); // 08:31 ART

      expect(result.created).toBe(1);
    });
  });

  describe("cross-midnight — Etapa 15M.18 §34", () => {
    it("turno 22:00 con tolerancia 10 min: evaluado a las 22:11 del mismo día operativo, sin fichada, genera una sola falta de ingreso", async () => {
      // 2026-09-18 22:00 ART = 2026-09-19 01:00 UTC.
      mockedObligation.mockResolvedValue({
        isHoliday: false,
        candidates: [candidate("employee-1", { startTime: "22:00", scheduledStartAt: new Date("2026-09-19T01:00:00.000Z") })],
      });
      mockedPrisma.employee.findMany.mockResolvedValue([employeeRow("employee-1")]);
      mockedPrisma.attendanceInactivityIncident.findMany.mockResolvedValue([{ id: "incident-1", employeeId: "employee-1", employee: employeeRow("employee-1") }]);

      // 22:11 ART = 01:11 UTC del día siguiente, todavía calendario-Argentina 18/09 (medianoche ART = 03:00 UTC).
      const result = await checkMissingExpectedEntries(new Date("2026-09-19T01:11:00.000Z"));

      expect(result.created).toBe(1);
      expect(mockedPrisma.attendanceInactivityIncident.createMany).toHaveBeenCalledTimes(1);
    });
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

describe("checkMissingExpectedEntries — turno fijo en feriado con convocatoria por defecto", () => {
  const now = new Date("2026-09-18T11:11:00.000Z");
  const eight = new Date("2026-09-18T11:00:00.000Z");
  const two = new Date("2026-09-18T17:00:00.000Z");
  const obligations = loadHolidayObligations as unknown as Mock;

  beforeEach(() => {
    mockedObligation.mockResolvedValue({ isHoliday: true, defaultConvocation: true, candidates: [{ ...candidate("employee-1"), defaultConvocation: true }] });
    mockedPrisma.employee.findMany.mockResolvedValue([employeeRow("employee-1")]);
    mockedPrisma.user.findMany.mockResolvedValue([{ id: "user-rrhh" }]);
    obligations.mockResolvedValue(new Map([["employee-1", [eight]]]));
  });

  it("guarda el inicio programado que originó la falta; en un día común conserva la identidad por día", async () => {
    const { createMany } = holidayTx([]);
    await checkMissingExpectedEntries(now);
    expect(createMany.mock.calls[0]![0]).toMatchObject({ data: [{ employeeId: "employee-1", scheduledStartAt: eight }], skipDuplicates: true });

    mockedObligation.mockResolvedValue({ isHoliday: false, candidates: [candidate("employee-1")] });
    await checkMissingExpectedEntries(now);
    expect(mockedPrisma.attendanceInactivityIncident.createMany.mock.calls[0]![0].data[0]).not.toHaveProperty("scheduledStartAt");
  });

  it.each([
    ["exclusión", new Map<string, Date[]>()],
    ["cambio de horario", new Map([["employee-1", [two]]])],
  ])("%s guardada mientras detectaba: relee con el lock tomado; no crea ni avisa", async (_name, current) => {
    obligations.mockResolvedValue(current);
    const { tx, createMany, notify } = holidayTx([]);
    expect(await checkMissingExpectedEntries(now)).toMatchObject({ due: 1, created: 0 });
    expect(tx.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(obligations.mock.invocationCallOrder[0]!);
    expect(createMany).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it("falta pendiente de otro inicio: se resuelve y se registra la vigente", async () => {
    const { createMany, resolved } = holidayTx([{ scheduledStartAt: two }]);
    await checkMissingExpectedEntries(now);
    expect(resolved()).toEqual([{ in: ["incident-1"] }]);
    expect(createMany).toHaveBeenCalledTimes(1);
  });

  it("inactividad diaria (o registro histórico sin inicio) ya vigente: no agrega otra falta ni la modifica", async () => {
    const { createMany, resolved, reopened } = holidayTx([{ scheduledStartAt: null }]);
    await checkMissingExpectedEntries(now);
    expect(createMany).not.toHaveBeenCalled();
    expect([...resolved(), ...reopened()]).toEqual([]);
  });

  it("resuelta por una exclusión ya quitada: restituye la misma fila; no crea otra", async () => {
    const { createMany, reopened } = holidayTx([{ scheduledStartAt: eight, status: "RESUELTA", reviewNote: HOLIDAY_RELEASED_NOTE, notifiedAt: now }]);
    await checkMissingExpectedEntries(now);
    expect(reopened()).toEqual([{ in: ["incident-1"] }]);
    expect(createMany).not.toHaveBeenCalled();
  });

  describe("inactividad diaria resuelta por una exclusión ya quitada", () => {
    const daily: Partial<Incident> = { scheduledStartAt: null, status: "RESUELTA", reviewNote: HOLIDAY_RELEASED_NOTE };

    it("sin actividad: se restituye esa fila; no agrega una falta", async () => {
      const { createMany, reopened } = holidayTx([daily]);
      await checkMissingExpectedEntries(now);
      expect(reopened()).toEqual([{ in: ["incident-1"] }]);
      expect(createMany).not.toHaveBeenCalled();
    });

    it("con horas cargadas pero sin ingreso: no se reabre; registra la falta de ingreso con su inicio", async () => {
      const { tx, createMany, reopened } = holidayTx([daily]);
      tx.timeEntry.findMany.mockResolvedValue([{ employeeId: "employee-1" }]);
      await checkMissingExpectedEntries(now);
      expect(reopened()).toEqual([]);
      expect(createMany.mock.calls[0]![0].data).toEqual([expect.objectContaining({ employeeId: "employee-1", scheduledStartAt: eight })]);
    });

    it("con una novedad cargada mientras detectaba: ni se reabre ni registra otra falta", async () => {
      const { tx, createMany, reopened } = holidayTx([daily]);
      tx.novelty.findMany.mockResolvedValue([{ employeeId: "employee-1", fromDate: new Date("2026-09-18T00:00:00.000Z"), toDate: null }]);
      await checkMissingExpectedEntries(now);
      expect(reopened()).toEqual([]);
      expect(createMany).not.toHaveBeenCalled();
    });

    it("revisada por una persona: no se toca ni se duplica", async () => {
      const { createMany, reopened } = holidayTx([{ ...daily, reviewedByUserId: "rrhh" }]);
      await checkMissingExpectedEntries(now);
      expect(reopened()).toEqual([]);
      expect(createMany).not.toHaveBeenCalled();
    });
  });

  it("resuelta antes del aviso: no se notifica", async () => {
    const { notify } = holidayTx([], 0);
    mockedPrisma.attendanceInactivityIncident.findMany.mockResolvedValueOnce([{ id: "incident-1", employeeId: "employee-1", employee: employeeRow("employee-1") }]);
    await checkMissingExpectedEntries(now);
    expect(notify).not.toHaveBeenCalled();
  });
});
