import { beforeEach, describe, expect, it, vi } from "vitest";
import { assignedCellRevision } from "./assignedCellRevision";
import { AppError } from "../../shared/errors/AppError";
import { employeesService } from "../employees/employees.service";
import { assignedHourConceptsService as service } from "./assignedHourConcepts.service";
import { responsibleEmployeeWhere } from "./hourConceptResponsibility";
import { hourConceptResponsiblesRepository } from "./hourConceptResponsibles.repository";

vi.mock("../employees/employees.service", () => ({ employeesService: { upsertManualHourConceptBreakdown: vi.fn(), revokeManualHourConceptBreakdown: vi.fn() } }));
vi.mock("./assignedHourConcepts.repository", () => ({ assignedHourConceptsRepository: {} }));
vi.mock("./hourConceptResponsibles.repository", () => ({ hourConceptResponsiblesRepository: { lockLoadPermission: vi.fn() } }));

const user = { id: "u1", role: "NIVEL_3_CARGA_HORARIA" } as Express.AuthUser;
const target = { hourConceptId: "c1", employeeId: "e1" };
const input = { date: "2026-12-03", minutes: 60, expectedRevision: "a".repeat(64) };
const upsert = vi.mocked(employeesService.upsertManualHourConceptBreakdown);

async function rejection(error: unknown) {
  upsert.mockRejectedValueOnce(error);
  return service.save(target, input, user).catch((caught: unknown) => caught as AppError);
}

describe("carga del responsable de un concepto", () => {
  beforeEach(() => vi.clearAllMocks());

  it.each(["WITHIN_BASE_REQUIRES_BASE_HOURS", "WITHIN_BASE_EXCEEDS_BASE_HOURS"])("%s se informa sin cifras, causa ni detalle", async (code) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const error = await rejection(new AppError("Las horas (9 h) superan las horas base (8 h).", 409, code, { base: 480 }));
    expect(error).toMatchObject({ statusCode: 409, code: "ASSIGNED_HOURS_NOT_ALLOWED", details: undefined });
    expect((error as AppError).message).not.toMatch(/\d|base/i);
    expect(String(warn.mock.calls[0]![0])).not.toMatch(/480|minutes|60/);
    warn.mockRestore();
  });

  it("todo rechazo que no está en la lista cerrada se informa como no asignado", async () => {
    for (const code of ["EMPLOYEE_NOT_FOUND", "HOUR_CONCEPT_INACTIVE", "HOUR_CONCEPT_NOT_ENABLED", "CUALQUIER_CODIGO_NUEVO"]) {
      expect(await rejection(new AppError("Dato interno 480", 409, code))).toMatchObject({ statusCode: 404, code: "ASSIGNED_HOURS_NOT_FOUND" });
    }
  });

  it("conserva el código de los rechazos públicos, sin su detalle, y deja pasar los errores internos", async () => {
    expect(await rejection(new AppError("Cerrado", 409, "PERIOD_CLOSED", { periods: ["e1"] }))).toMatchObject({ code: "PERIOD_CLOSED", details: undefined });
    const internal = new Error("falla");
    expect(await rejection(internal)).toBe(internal);
  });

  it("el permiso se vuelve a comprobar en la transacción: aporta su condición y retiene al usuario", async () => {
    upsert.mockResolvedValueOnce({} as never);
    await service.save(target, input, user);
    const authorization = upsert.mock.calls[0]![4]!;
    const tx = {} as never;
    await authorization.lockWithin(tx);
    expect(hourConceptResponsiblesRepository.lockLoadPermission).toHaveBeenCalledWith(tx, "u1");
    expect(authorization.employeeWhere).toEqual(responsibleEmployeeWhere(user, "c1"));
    // La revisión se compara contra la de esta celda, nunca contra la habitual.
    const habitual = "f".repeat(64);
    expect(authorization.matchesRevision!(habitual, assignedCellRevision({ employeeId: "e1", hourConceptId: "c1", date: "2026-12-03" }, habitual), "2026-12-03")).toBe(true);
    expect(authorization.matchesRevision!(habitual, habitual, "2026-12-03")).toBe(false);
    expect(authorization.matchesRevision!(habitual, assignedCellRevision({ employeeId: "e2", hourConceptId: "c1", date: "2026-12-03" }, habitual), "2026-12-03")).toBe(false);
  });
});
