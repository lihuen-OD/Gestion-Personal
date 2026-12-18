import { describe, expect, it, vi, beforeEach } from "vitest";
import { employeeAccessWhere } from "../employees/employeeAccess";
import type { Mock } from "vitest";
import { Prisma } from "@prisma/client";
import { AppError } from "../../shared/errors/AppError";
import { prisma } from "../../shared/prisma/client";
import { auditService } from "../audit/audit.service";
import { shiftAssignmentRepository } from "./shiftAssignment.repository";
import { shiftAssignmentService } from "./shiftAssignment.service";
import { roles } from "../../shared/security/roles";
import { assertFixedAssignmentsCompatibleWithRotations } from "./shiftRotationTransitions";

// Etapa 5: el recálculo de cobertura de novedades se prueba en
// noveltyCoverageRecalculation.test.ts y en la integración PostgreSQL.
import { recalculateNoveltyCoverage } from "../novelties/noveltyCoverageRecalculation";
import { ALL_SHIFT_GROUPS } from "./shiftGroupAccess";
import { globalShiftActor } from "./shiftWriteAccess";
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
 * Trazabilidad de autoria (2026-08-18): ShiftAssignment.assignedByUserId /
 * disabledByUserId pasan a tener FK real a User. Estos tests confirman que
 * un userId invalido se rechaza con un error prolijo (no un 500), que un
 * userId real sigue funcionando igual que antes, y que la auditoria real
 * sigue registrandose.
 */
vi.mock("./shiftAssignment.repository", () => ({
  shiftAssignmentRepository: {
    countByTemplateAndStatus: vi.fn(),
    findExisting: vi.fn(),
    findExistingMany: vi.fn(),
    findUnscheduledOverlaps: vi.fn(),
    create: vi.fn(),
    reEnable: vi.fn(),
    findById: vi.fn(),
    update: vi.fn(),
    remove: vi.fn(),
  },
}));

vi.mock("./shiftRotationTransitions", () => ({ assertFixedAssignmentsCompatibleWithRotations: vi.fn() }));

vi.mock("../../shared/prisma/client", () => ({
  prisma: {
    shiftTemplate: { findUnique: vi.fn() },
    employee: { findMany: vi.fn() },
    // Etapa 5: asignación + recálculo de cobertura en una transacción.
    $transaction: vi.fn(async (callback: (tx: unknown) => unknown) => callback({ tx: true })),
  },
}));

vi.mock("../audit/audit.service", () => ({
  auditService: { register: vi.fn().mockResolvedValue(null) },
}));

const repo = shiftAssignmentRepository as unknown as { countByTemplateAndStatus: Mock; findExisting: Mock; findExistingMany: Mock; findUnscheduledOverlaps: Mock; create: Mock; reEnable: Mock; findById: Mock; update: Mock; remove: Mock };
const mockedPrisma = prisma as unknown as { shiftTemplate: { findUnique: Mock }; employee: { findMany: Mock } };
const mockedAudit = auditService.register as unknown as Mock;
const mockedRotationProtection = assertFixedAssignmentsCompatibleWithRotations as unknown as Mock;

function prismaKnownError(code: string) {
  return new Prisma.PrismaClientKnownRequestError("mock prisma error", { code, clientVersion: "0.0.0" });
}

const user = { id: "user-1", role: roles.rrhh } as unknown as Express.AuthUser;
const supervisor = { id: "supervisor-1", role: roles.supervision } as unknown as Express.AuthUser;
const template = { id: "template-1", code: "T-1", name: "Turno mañana", startTime: "08:00" };
const baseAssignInput = { shiftTemplateId: template.id, effectiveFrom: new Date("2026-01-01"), weekdays: [] as number[] };

beforeEach(() => {
  vi.clearAllMocks();
  mockedPrisma.shiftTemplate.findUnique.mockResolvedValue(template);
  mockedPrisma.employee.findMany.mockResolvedValue([{ id: "emp-1", legajo: "100", firstName: "Ana", lastName: "Pérez" }]);
  repo.findExistingMany.mockResolvedValue([]);
  repo.findUnscheduledOverlaps.mockResolvedValue([]);
});

describe("shiftAssignmentService.summary", () => {
  it("agrupa total, habilitados, deshabilitados y estados futuros por turno", async () => {
    repo.countByTemplateAndStatus.mockResolvedValue([
      { shiftTemplateId: "template-1", status: "HABILITADO", _count: { _all: 3 } },
      { shiftTemplateId: "template-1", status: "DESHABILITADO", _count: { _all: 2 } },
      { shiftTemplateId: "template-2", status: "OTRO", _count: { _all: 4 } },
    ]);

    await expect(shiftAssignmentService.summary(user, ALL_SHIFT_GROUPS)).resolves.toEqual([
      { shiftTemplateId: "template-1", total: 5, enabled: 3, disabled: 2, other: 0 },
      { shiftTemplateId: "template-2", total: 4, enabled: 0, disabled: 0, other: 4 },
    ]);
  });

  it("aplica al resumen el alcance TIME_RESPONSIBLE del usuario de Supervisión", async () => {
    repo.countByTemplateAndStatus.mockResolvedValue([]);

    await shiftAssignmentService.summary(supervisor, ALL_SHIFT_GROUPS);

    expect(repo.countByTemplateAndStatus).toHaveBeenCalledWith(expect.objectContaining(employeeAccessWhere(supervisor)), {});
  });

  it("R8: con alcance parcial cuenta sólo plantillas de los grupos administrables", async () => {
    repo.countByTemplateAndStatus.mockResolvedValue([]);

    await shiftAssignmentService.summary(supervisor, { all: false, groupIds: new Set(["g-planta"]) });

    expect(repo.countByTemplateAndStatus).toHaveBeenCalledWith(expect.objectContaining(employeeAccessWhere(supervisor)), { shiftGroupId: { in: ["g-planta"] } });
  });
});

describe("shiftAssignmentService.assign", () => {
  it("rechaza atómicamente un turno fijo superpuesto con una membresía de rotación", async () => {
    mockedRotationProtection.mockRejectedValueOnce(new AppError("conflicto", 409, "SHIFT_ASSIGNMENT_OVERLAPS_ROTATION"));
    await expect(shiftAssignmentService.assign({ employeeIds: ["emp-1"], ...baseAssignInput }, globalShiftActor(user))).rejects.toMatchObject({ statusCode: 409, code: "SHIFT_ASSIGNMENT_OVERLAPS_ROTATION" });
    expect(repo.create).not.toHaveBeenCalled();
  });

  it("crea la asignacion con un userId real (camino feliz, sin cambios de comportamiento)", async () => {
    repo.findExistingMany.mockResolvedValue([]);
    repo.create.mockResolvedValue({ id: "assign-1", employee: { legajo: "100" } });

    const result = await shiftAssignmentService.assign({ employeeIds: ["emp-1"], ...baseAssignInput }, globalShiftActor(user));

    expect(result).toHaveLength(1);
    expect(repo.create).toHaveBeenCalledWith(
      "emp-1",
      template.id,
      { observation: undefined, effectiveFrom: baseAssignInput.effectiveFrom, effectiveTo: undefined, weekdays: [] },
      "user-1",
      { tx: true },
    );
  });

  it("mapea un userId inexistente (P2003) a un 400 prolijo, no a un 500", async () => {
    repo.findExistingMany.mockResolvedValue([]);
    repo.create.mockRejectedValue(prismaKnownError("P2003"));

    await expect(shiftAssignmentService.assign({ employeeIds: ["emp-1"], ...baseAssignInput }, globalShiftActor(user))).rejects.toMatchObject({
      statusCode: 400,
      code: "RELATION_CONSTRAINT",
    });
  });

  it("no transforma otros errores no relacionados a FK", async () => {
    repo.findExistingMany.mockResolvedValue([]);
    repo.create.mockRejectedValue(prismaKnownError("P2025"));

    let caught: unknown;
    try {
      await shiftAssignmentService.assign({ employeeIds: ["emp-1"], ...baseAssignInput }, globalShiftActor(user));
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
    expect(caught).not.toBeInstanceOf(AppError);
  });

  // Etapa 10B (hallazgo 10A §7/§11): entityId debe ser el id del EMPLEADO,
  // no el id de la fila de asignación — mismo criterio que workRegimes.
  it("audita la asignación con entityId=employeeId (no el id de la asignación) para que aparezca en el historial del legajo", async () => {
    repo.findExistingMany.mockResolvedValue([]);
    repo.create.mockResolvedValue({ id: "assign-1", employeeId: "emp-1", employee: { legajo: "100" } });

    await shiftAssignmentService.assign({ employeeIds: ["emp-1"], ...baseAssignInput }, globalShiftActor(user));

    expect(mockedAudit).toHaveBeenCalledWith(expect.objectContaining({ action: "CREATE", entity: "ShiftAssignment", entityId: "emp-1" }));
  });
});

describe("shiftAssignmentService.update", () => {
  it("deshabilita la asignacion y escribe disabledByUserId con el userId real", async () => {
    const vigency = { effectiveFrom: new Date("2026-01-01"), effectiveTo: null };
    repo.findById.mockResolvedValue({ id: "assign-1", employeeId: "emp-1", status: "HABILITADO", ...vigency, employee: { legajo: "100" }, shiftTemplate: template });
    repo.update.mockResolvedValue({ id: "assign-1", employeeId: "emp-1", ...vigency, employee: { legajo: "100" }, shiftTemplate: template });

    await shiftAssignmentService.update("assign-1", { status: "DESHABILITADO" }, globalShiftActor(user));

    expect(repo.update).toHaveBeenCalledWith("assign-1", expect.objectContaining({ status: "DESHABILITADO", disabledByUserId: "user-1" }), { tx: true });
    // Etapa 5: deshabilitar cambia la jornada esperada → cobertura de su vigencia, en la misma transacción.
    expect(recalculateNoveltyCoverage).toHaveBeenCalledWith({ tx: true }, { employeeIds: ["emp-1"], from: vigency.effectiveFrom, to: null }, expect.objectContaining({ source: "SHIFT_ASSIGNMENT_CHANGED" }));
  });

  it("mapea un userId inexistente (P2003) a un 400 prolijo al deshabilitar", async () => {
    repo.findById.mockResolvedValue({ id: "assign-1", status: "HABILITADO", employee: { legajo: "100" }, shiftTemplate: template });
    repo.update.mockRejectedValue(prismaKnownError("P2003"));

    await expect(shiftAssignmentService.update("assign-1", { status: "DESHABILITADO" }, globalShiftActor(user))).rejects.toMatchObject({
      statusCode: 400,
      code: "RELATION_CONSTRAINT",
    });
  });

  // Etapa 10B (hallazgo 10A §7/§11): entityId=employeeId, no el id de la
  // asignación que se está actualizando.
  it("audita la actualización con entityId=employeeId (antes usaba el id de la asignación)", async () => {
    repo.findById.mockResolvedValue({ id: "assign-1", employeeId: "emp-1", status: "HABILITADO", employee: { legajo: "100" }, shiftTemplate: template });
    repo.update.mockResolvedValue({ id: "assign-1", employeeId: "emp-1", employee: { legajo: "100" }, shiftTemplate: template });

    await shiftAssignmentService.update("assign-1", { observation: "nota" }, globalShiftActor(user));

    expect(mockedAudit).toHaveBeenCalledWith(expect.objectContaining({ entity: "ShiftAssignment", entityId: "emp-1" }));
    // Sólo la observación no cambia la jornada esperada: no se recalcula cobertura.
    expect(recalculateNoveltyCoverage).not.toHaveBeenCalled();
  });
});

describe("shiftAssignmentService.remove", () => {
  it("audita la eliminación con entityId=employeeId (no el id de la asignación eliminada)", async () => {
    repo.findById.mockResolvedValue({ id: "assign-1", employeeId: "emp-1", employee: { legajo: "100" }, shiftTemplate: template });
    repo.remove.mockResolvedValue(undefined);

    await shiftAssignmentService.remove("assign-1", RRHH_ACTOR);

    expect(repo.remove).toHaveBeenCalledWith("assign-1", { tx: true });
    expect(mockedAudit).toHaveBeenCalledWith(expect.objectContaining({ action: "DELETE", entity: "ShiftAssignment", entityId: "emp-1" }));
  });

  it("rechaza eliminar una asignación inexistente (404), sin auditar nada", async () => {
    repo.findById.mockResolvedValue(null);

    await expect(shiftAssignmentService.remove("assign-inexistente", RRHH_ACTOR)).rejects.toMatchObject({
      statusCode: 404,
      code: "SHIFT_ASSIGNMENT_NOT_FOUND",
    });
    expect(mockedAudit).not.toHaveBeenCalled();
  });
});

describe("shiftAssignmentService.assign — reactivación (reEnable) con vigencia nueva (Etapa 8I)", () => {
  it("si la asignación existente está DESHABILITADO, la reactiva con la vigencia/weekdays del payload nuevo, no con los viejos", async () => {
    repo.findExistingMany.mockResolvedValue([{ employeeId: "emp-1", id: "assign-1", status: "DESHABILITADO", effectiveFrom: new Date("2025-01-01"), effectiveTo: new Date("2025-06-30"), weekdays: [1] }]);
    repo.reEnable.mockResolvedValue({ id: "assign-1", employee: { legajo: "100" } });

    await shiftAssignmentService.assign(
      { employeeIds: ["emp-1"], shiftTemplateId: template.id, effectiveFrom: new Date("2026-07-01"), effectiveTo: null, weekdays: [0, 6] },
      globalShiftActor(user),
    );

    expect(repo.reEnable).toHaveBeenCalledWith(
      "assign-1",
      { observation: undefined, effectiveFrom: new Date("2026-07-01"), effectiveTo: null, weekdays: [0, 6] },
      "user-1",
      { tx: true },
    );
    // Etapa 5: la ventana cubre la vigencia vieja y la nueva.
    expect(recalculateNoveltyCoverage).toHaveBeenCalledWith({ tx: true }, { employeeIds: ["emp-1"], from: new Date("2025-01-01"), to: null }, expect.objectContaining({ source: "SHIFT_ASSIGNMENT_CHANGED" }));
  });

  it("audita la reactivación con entityId=employeeId (no el id de la asignación) — Etapa 10B", async () => {
    repo.findExistingMany.mockResolvedValue([{ employeeId: "emp-1", id: "assign-1", status: "DESHABILITADO", effectiveFrom: new Date("2025-01-01"), effectiveTo: new Date("2025-06-30"), weekdays: [1] }]);
    repo.reEnable.mockResolvedValue({ id: "assign-1", employeeId: "emp-1", employee: { legajo: "100" } });

    await shiftAssignmentService.assign(
      { employeeIds: ["emp-1"], shiftTemplateId: template.id, effectiveFrom: new Date("2026-07-01"), effectiveTo: null, weekdays: [0, 6] },
      globalShiftActor(user),
    );

    expect(mockedAudit).toHaveBeenCalledWith(expect.objectContaining({ action: "ACTIVATE", entity: "ShiftAssignment", entityId: "emp-1" }));
  });

  it("si la asignación existente ya está HABILITADO, no la toca (no reEnable, no create) — comportamiento de no-op preservado", async () => {
    repo.findExistingMany.mockResolvedValue([{ employeeId: "emp-1", id: "assign-1", status: "HABILITADO" }]);
    repo.findById.mockResolvedValue({ id: "assign-1", employee: { legajo: "100" } });

    await shiftAssignmentService.assign({ employeeIds: ["emp-1"], ...baseAssignInput }, globalShiftActor(user));

    expect(repo.reEnable).not.toHaveBeenCalled();
    expect(repo.create).not.toHaveBeenCalled();
  });
});

describe("shiftAssignmentService.update — vigencia (Etapa 8I)", () => {
  const baseBefore = { id: "assign-1", status: "HABILITADO", effectiveFrom: new Date("2026-01-01"), effectiveTo: null, weekdays: [], employee: { legajo: "100" }, shiftTemplate: template };

  it("actualiza weekdays sin tocar status", async () => {
    repo.findById.mockResolvedValue(baseBefore);
    repo.update.mockResolvedValue({ ...baseBefore, weekdays: [1, 2, 3] });

    await shiftAssignmentService.update("assign-1", { weekdays: [1, 2, 3] }, globalShiftActor(user));

    expect(repo.update).toHaveBeenCalledWith("assign-1", expect.objectContaining({ weekdays: [1, 2, 3] }), { tx: true });
  });

  it("actualiza solo effectiveTo (cerrar vigencia) validando contra el effectiveFrom ya guardado", async () => {
    repo.findById.mockResolvedValue(baseBefore); // effectiveFrom: 2026-01-01
    repo.update.mockResolvedValue({ ...baseBefore, effectiveTo: new Date("2026-12-31") });

    await shiftAssignmentService.update("assign-1", { effectiveTo: new Date("2026-12-31") }, globalShiftActor(user));

    expect(repo.update).toHaveBeenCalledWith("assign-1", expect.objectContaining({ effectiveTo: new Date("2026-12-31") }), { tx: true });
  });

  it("rechaza effectiveTo anterior al effectiveFrom ya guardado, aunque el payload solo mande effectiveTo", async () => {
    repo.findById.mockResolvedValue(baseBefore); // effectiveFrom: 2026-01-01

    await expect(shiftAssignmentService.update("assign-1", { effectiveTo: new Date("2025-12-31") }, globalShiftActor(user))).rejects.toMatchObject({
      statusCode: 400,
      code: "SHIFT_ASSIGNMENT_INVALID_RANGE",
    });
    expect(repo.update).not.toHaveBeenCalled();
  });

  it("rechaza effectiveFrom posterior al effectiveTo ya guardado", async () => {
    repo.findById.mockResolvedValue({ ...baseBefore, effectiveTo: new Date("2026-06-30") });

    await expect(shiftAssignmentService.update("assign-1", { effectiveFrom: new Date("2026-07-01") }, globalShiftActor(user))).rejects.toMatchObject({
      statusCode: 400,
      code: "SHIFT_ASSIGNMENT_INVALID_RANGE",
    });
    expect(repo.update).not.toHaveBeenCalled();
  });
});

describe("shiftAssignmentService — un solo turno sin horario fijo a la vez", () => {
  const unscheduled = { ...template, startTime: null };
  const overlap = (id: string) => ({ employee: { id, legajo: id, firstName: "Ana", lastName: "Pérez" }, shiftTemplate: { code: "GR-L", name: "Libre", shiftGroupId: "g-otro" } });
  const before = { id: "assign-1", employeeId: "emp-1", status: "HABILITADO", effectiveFrom: new Date("2026-01-01"), effectiveTo: new Date("2026-06-30"), weekdays: [], employee: { legajo: "100" }, shiftTemplate: unscheduled };

  it("alta superpuesta: 409 que nombra a la persona y el turno, sin escribir", async () => {
    mockedPrisma.shiftTemplate.findUnique.mockResolvedValue(unscheduled);
    repo.findUnscheduledOverlaps.mockResolvedValue([overlap("100"), overlap("101")]);
    await expect(shiftAssignmentService.assign({ employeeIds: ["emp-1"], ...baseAssignInput }, globalShiftActor(user))).rejects.toMatchObject({
      statusCode: 409,
      code: "SHIFT_ASSIGNMENT_UNSCHEDULED_OVERLAP",
      message: expect.stringMatching(/^Pérez, Ana · Legajo 100 ya tiene el turno sin horario fijo GR-L - Libre en esas fechas \(y 1 persona más/),
    });
    expect(repo.create).not.toHaveBeenCalled();
  });

  it("un turno programado no consulta superposiciones", async () => {
    repo.create.mockResolvedValue({ id: "assign-1", employee: { legajo: "100" } });
    await shiftAssignmentService.assign({ employeeIds: ["emp-1"], ...baseAssignInput }, globalShiftActor(user));
    expect(repo.findUnscheduledOverlaps).not.toHaveBeenCalled();
  });

  it("edición: valida con el estado y la vigencia releídos bajo el lock", async () => {
    repo.findById.mockResolvedValueOnce({ ...before, status: "DESHABILITADO" }).mockResolvedValueOnce({ ...before, effectiveTo: null });
    repo.findUnscheduledOverlaps.mockResolvedValue([overlap("100")]);
    await expect(shiftAssignmentService.update("assign-1", { effectiveFrom: new Date("2026-02-01") }, globalShiftActor(user))).rejects.toMatchObject({ code: "SHIFT_ASSIGNMENT_UNSCHEDULED_OVERLAP" });
    expect(repo.findUnscheduledOverlaps).toHaveBeenCalledWith(["emp-1"], "template-1", new Date("2026-02-01"), null, { tx: true });
    expect(repo.update).not.toHaveBeenCalled();
  });

  it("deshabilitar nunca se bloquea", async () => {
    repo.findById.mockResolvedValue(before);
    repo.update.mockResolvedValue({ ...before, status: "DESHABILITADO" });
    await shiftAssignmentService.update("assign-1", { status: "DESHABILITADO" }, globalShiftActor(user));
    expect(repo.findUnscheduledOverlaps).not.toHaveBeenCalled();
  });
});
