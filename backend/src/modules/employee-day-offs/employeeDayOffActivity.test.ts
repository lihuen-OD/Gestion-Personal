import { beforeEach, describe, expect, it, vi } from "vitest";
import { recordAttendanceIncident } from "../workforce-management/attendanceNotifications";
import { attendanceRecipients } from "../workforce-management/workforce.service";
import { evaluateWorkShiftDayOff } from "./employeeDayOffActivity";

// createShiftAlert corre REAL (mismo camino de alerta + aviso que el resto de
// las alertas de fichada); sólo se reemplazan los destinatarios y el insert.
vi.mock("../workforce-management/workforce.service", () => ({ attendanceRecipients: vi.fn() }));
vi.mock("../workforce-management/attendanceNotifications", () => ({ recordAttendanceIncident: vi.fn() }));
vi.mock("../work-regimes/workRegimes.service", () => ({ resolveActiveWorkRegime: vi.fn(), shouldSuppressMissingShiftAlert: vi.fn() }));
vi.mock("../../shared/prisma/client", () => ({ prisma: {} }));

const START = new Date("2026-11-10T11:05:00.000Z"); // 08:05 ART
const DAY_SHIFT = { startTime: "08:00", endTime: "16:00", crossesMidnight: false };

function tx(overrides: { shift?: unknown; dayOff?: unknown; alert?: unknown; shifts?: unknown[] } = {}) {
  return {
    $executeRaw: vi.fn().mockResolvedValue(0),
    workShift: {
      findUnique: vi.fn().mockResolvedValue("shift" in overrides ? overrides.shift : { id: "shift-1", employeeId: "emp-1", startAt: START, source: "KIOSK", shiftTemplate: DAY_SHIFT }),
      findMany: vi.fn().mockResolvedValue(overrides.shifts ?? []),
    },
    employeeDayOff: { findUnique: vi.fn().mockResolvedValue("dayOff" in overrides ? overrides.dayOff : { status: "ACTIVO", kind: "DAY_OFF", excludesAutomaticHours: true }) },
    shiftAlert: {
      findUnique: vi.fn().mockResolvedValue(overrides.alert ?? null),
      upsert: vi.fn().mockResolvedValue({ id: "alert-1" }),
      update: vi.fn().mockResolvedValue({}),
      updateMany: vi.fn().mockResolvedValue({ count: 2 }),
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(attendanceRecipients).mockResolvedValue(["user-rrhh", "user-responsable"]);
  vi.mocked(recordAttendanceIncident).mockResolvedValue(undefined);
});

describe("evaluateWorkShiftDayOff — paso del post-proceso de fichada (EMPLOYEE_DAY_OFF.md §9)", () => {
  it("jornada del fichador en un día con franco ACTIVO → alerta ACTIVIDAD_EN_FRANCO + notificación a los destinatarios de asistencia, con el texto de revisión", async () => {
    const client = tx();

    await expect(evaluateWorkShiftDayOff("shift-1", { db: client as never })).resolves.toBe(true);

    expect(client.employeeDayOff.findUnique).toHaveBeenCalledWith({ where: { employeeId_date: { employeeId: "emp-1", date: new Date("2026-11-10T00:00:00.000Z") } }, select: { status: true, kind: true, excludesAutomaticHours: true } });
    expect(client.shiftAlert.upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { workShiftId_type: { workShiftId: "shift-1", type: "ACTIVIDAD_EN_FRANCO" } },
      create: expect.objectContaining({ employeeId: "emp-1", type: "ACTIVIDAD_EN_FRANCO", severity: "ADVERTENCIA", actualAt: START }),
    }));
    expect(attendanceRecipients).toHaveBeenCalledWith("emp-1", START, client);
    expect(recordAttendanceIncident).toHaveBeenCalledWith(["user-rrhh", "user-responsable"], { employeeId: "emp-1", workShiftId: "shift-1" }, expect.objectContaining({
      type: "ALERTA_FICHADA",
      title: "Actividad registrada en día de franco",
      message: "La persona tenía franco asignado para esta fecha y registró actividad. Revisá si corresponde reconocer horas trabajadas.",
      entityType: "ShiftAlert",
      entityId: "alert-1",
      eventAt: START,
    }), client);
    // Lock por empleado + fecha: serializa con el guardado del franco.
    expect(client.$executeRaw).toHaveBeenCalledTimes(1);
  });

  it("franco individual nuevo (§20) o excepción WORKDAY: la alerta es informativa (sus horas computan) y un WORKDAY no alerta", async () => {
    const client = tx({ dayOff: { status: "ACTIVO", kind: "DAY_OFF", excludesAutomaticHours: false } });
    await expect(evaluateWorkShiftDayOff("shift-1", { db: client as never })).resolves.toBe(true);
    expect(client.shiftAlert.upsert).toHaveBeenCalledWith(expect.objectContaining({ create: expect.objectContaining({ type: "ACTIVIDAD_EN_FRANCO", severity: "INFO" }) }));
    const workday = tx({ dayOff: { status: "ACTIVO", kind: "WORKDAY", excludesAutomaticHours: false } });
    await expect(evaluateWorkShiftDayOff("shift-1", { db: workday as never })).resolves.toBe(false);
    expect(workday.shiftAlert.upsert).not.toHaveBeenCalled();
  });

  it("el texto nunca habla de incumplimiento, falta ni error del empleado", async () => {
    await evaluateWorkShiftDayOff("shift-1", { db: tx() as never });
    const [, , notice] = vi.mocked(recordAttendanceIncident).mock.calls[0]!;
    expect(`${notice.title} ${notice.message}`.toLowerCase()).not.toMatch(/incumpl|falta|error/);
  });

  it("sin franco, o franco CANCELADO: no crea nada", async () => {
    for (const dayOff of [null, { status: "CANCELADO" }]) {
      const client = tx({ dayOff });
      await expect(evaluateWorkShiftDayOff("shift-1", { db: client as never })).resolves.toBe(false);
      expect(client.shiftAlert.upsert).not.toHaveBeenCalled();
    }
    expect(recordAttendanceIncident).not.toHaveBeenCalled();
  });

  it("jornada registrada a mano por un responsable (ADMIN): no es actividad automática, no alerta", async () => {
    const client = tx({ shift: { id: "shift-1", employeeId: "emp-1", startAt: START, source: "ADMIN", shiftTemplate: null } });
    await expect(evaluateWorkShiftDayOff("shift-1", { db: client as never })).resolves.toBe(false);
    expect(client.employeeDayOff.findUnique).not.toHaveBeenCalled();
  });

  it("reintento con la alerta ya creada (PENDIENTE) o resuelta por una persona: no la toca ni vuelve a notificar", async () => {
    for (const alert of [{ id: "alert-1", status: "PENDIENTE", resolutionNote: null }, { id: "alert-1", status: "RESUELTA", resolutionNote: "Se reconocieron 4 h" }, { id: "alert-1", status: "DESCARTADA", resolutionNote: null }]) {
      const client = tx({ alert });
      await expect(evaluateWorkShiftDayOff("shift-1", { db: client as never })).resolves.toBe(false);
      expect(client.shiftAlert.upsert).not.toHaveBeenCalled();
      expect(client.shiftAlert.update).not.toHaveBeenCalled();
    }
    expect(recordAttendanceIncident).not.toHaveBeenCalled();
  });

  it("turno nocturno con ingreso tarde (00:15 del 11): busca el franco de la fecha operativa 10, no la del ingreso", async () => {
    const client = tx({ shift: { id: "shift-1", employeeId: "emp-1", startAt: new Date("2026-11-11T03:15:00.000Z"), source: "KIOSK", shiftTemplate: { startTime: "23:00", endTime: "07:00", crossesMidnight: true } } });

    await evaluateWorkShiftDayOff("shift-1", { db: client as never });

    expect(client.employeeDayOff.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { employeeId_date: { employeeId: "emp-1", date: new Date("2026-11-10T00:00:00.000Z") } } }));
  });
});
