import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { auditService } from "../audit/audit.service";
import { employeeAccessWhere } from "../employees/employeeAccess";
import { responsibleConceptWhere, responsibleEmployeeWhere } from "./hourConceptResponsibility";
import { hourConceptResponsiblesRepository } from "./hourConceptResponsibles.repository";
import { saveHourConceptResponsibleSchema } from "./hourConceptResponsibles.schemas";
import { hourConceptResponsiblesService as service } from "./hourConceptResponsibles.service";

vi.mock("./hourConceptResponsibles.repository", () => ({
  hourConceptResponsiblesRepository: Object.fromEntries(
    ["transaction", "findConcept", "list", "lockUser", "lockConcept", "lockEnabledEmployees", "find", "create", "update", "remove", "findByUser", "findSpecificByEmployee", "removeSpecific", "lockResponsibles"].map((name) => [name, vi.fn()]),
  ),
}));
vi.mock("../audit/audit.service", () => ({ auditService: { registerWithin: vi.fn() }, clearAuditDerivedCaches: vi.fn() }));

const repo = hourConceptResponsiblesRepository as unknown as Record<string, Mock>;
const registerWithin = auditService.registerWithin as Mock;
const TX = { tx: true };
const updatedAt = new Date("2026-12-16T12:00:00.000Z");
const user = { id: "u-1", name: "Ana", email: "ana@example.com", role: "NIVEL_2_SUPERVISION", status: "ACTIVO" };
const concept = { id: "c-1", name: "Colectivo", status: "ACTIVO", loadMode: "MANUAL", systemRole: null };
const emp = (id: string) => ({ employeeId: id, employee: { legajo: id, firstName: "P", lastName: "L", status: "ACTIVO" } });
const row = (coversAllEmployees: boolean, ids: string[] = []) => ({ id: "r-1", hourConceptId: "c-1", coversAllEmployees, createdAt: updatedAt, updatedAt, hourConcept: { code: "HC", name: "Colectivo" }, user, employees: ids.map(emp) });
const all = { coversAllEmployees: true, employeeIds: [], expectedUpdatedAt: null };
const only = (employeeIds: string[], expectedUpdatedAt: string | null = null) => ({ coversAllEmployees: false, employeeIds, expectedUpdatedAt });

beforeEach(() => {
  vi.resetAllMocks();
  repo.transaction!.mockImplementation((operation: (tx: unknown) => unknown) => operation(TX));
  repo.lockUser!.mockResolvedValue(user);
  repo.lockConcept!.mockResolvedValue(concept);
  repo.find!.mockResolvedValue(null);
  repo.lockEnabledEmployees!.mockImplementation((_tx, _concept, ids: string[]) => Promise.resolve(ids.map((id) => ({ id, status: "ACTIVO" }))));
  repo.create!.mockImplementation((_tx, input) => Promise.resolve(row(input.coversAllEmployees, input.employeeIds)));
  repo.update!.mockImplementation((_tx, _id, input) => Promise.resolve(row(input.coversAllEmployees, input.added)));
});

describe("permiso efectivo", () => {
  it("Nivel 1 o un rol desconocido no obtienen nada por esta vía", () => {
    for (const role of ["NIVEL_1_RRHH", "OTRO"]) {
      expect(responsibleConceptWhere({ id: "u", role: role as never })).toEqual({ id: "__NO_ACCESS__" });
      expect(responsibleEmployeeWhere({ id: "u", role: role as never }, "c-1")).toEqual({ id: "__NO_ACCESS__" });
    }
  });

  it("no participa del alcance general de legajos", () => {
    for (const role of ["NIVEL_2_SUPERVISION", "NIVEL_3_CARGA_HORARIA"] as const) {
      expect(JSON.stringify(employeeAccessWhere({ id: "u", role } as never))).not.toMatch(/hourConcept/i);
    }
  });
});

describe("save", () => {
  it.each([
    ["usuario inexistente", "lockUser", null, 404, "USER_NOT_FOUND"],
    ["Nivel 1", "lockUser", { ...user, role: "NIVEL_1_RRHH" }, 409, "HOUR_CONCEPT_RESPONSIBLE_ROLE_NOT_ALLOWED"],
    ["usuario inactivo", "lockUser", { ...user, status: "INACTIVO" }, 409, "HOUR_CONCEPT_RESPONSIBLE_USER_INACTIVE"],
    ["concepto inexistente", "lockConcept", null, 404, "HOUR_CONCEPT_NOT_FOUND"],
    ["Horas base", "lockConcept", { ...concept, systemRole: "NORMAL_BASE" }, 409, "HOUR_CONCEPT_RESPONSIBLE_NOT_ALLOWED"],
    ["concepto inactivo", "lockConcept", { ...concept, status: "INACTIVO" }, 409, "HOUR_CONCEPT_RESPONSIBLE_NOT_ALLOWED"],
    ["concepto automático", "lockConcept", { ...concept, loadMode: "AUTOMATIC" }, 409, "HOUR_CONCEPT_RESPONSIBLE_NOT_ALLOWED"],
    ["concepto sin modo de carga", "lockConcept", { ...concept, loadMode: null }, 409, "HOUR_CONCEPT_RESPONSIBLE_NOT_ALLOWED"],
  ])("rechaza %s sin escribir ni auditar", async (_name, method, value, statusCode, code) => {
    repo[method]!.mockResolvedValue(value);
    await expect(service.save("c-1", "u-1", all)).rejects.toMatchObject({ statusCode, code });
    expect(repo.create).not.toHaveBeenCalled();
    expect(registerWithin).not.toHaveBeenCalled();
  });

  it("rechaza empleados sin el concepto habilitado o inactivos", async () => {
    repo.lockEnabledEmployees!.mockResolvedValue([{ id: "e-1", status: "ACTIVO" }]);
    await expect(service.save("c-1", "u-1", only(["e-1", "e-2"]))).rejects.toMatchObject({ code: "HOUR_CONCEPT_NOT_ENABLED" });
    repo.lockEnabledEmployees!.mockResolvedValue([{ id: "e-1", status: "INACTIVO" }]);
    await expect(service.save("c-1", "u-1", only(["e-1"]))).rejects.toMatchObject({ code: "EMPLOYEE_INACTIVE" });
    expect(repo.create).not.toHaveBeenCalled();
  });

  it("asigna conceptos MANUAL y BOTH, y audita en la misma transacción", async () => {
    await service.save("c-1", "u-1", all, { userId: "admin" });
    repo.lockConcept!.mockResolvedValue({ ...concept, loadMode: "BOTH" });
    await service.save("c-1", "u-1", only(["e-1", "e-1"]), { userId: "admin" });
    expect(repo.create).toHaveBeenLastCalledWith(TX, expect.objectContaining({ employeeIds: ["e-1"], actorUserId: "admin" }));
    expect(registerWithin).toHaveBeenCalledTimes(2);
    expect(registerWithin).toHaveBeenCalledWith(TX, expect.objectContaining({ action: "CREATE", entity: "HourConceptResponsible", userId: "admin" }));
  });

  it("modifica sólo la diferencia; guardar lo mismo no escribe ni audita", async () => {
    repo.find!.mockResolvedValue(row(false, ["e-1", "e-2"]));
    await service.save("c-1", "u-1", only(["e-2", "e-1"], updatedAt.toISOString()));
    expect(repo.update).not.toHaveBeenCalled();
    expect(registerWithin).not.toHaveBeenCalled();
    await service.save("c-1", "u-1", only(["e-2", "e-3"], updatedAt.toISOString()));
    expect(repo.update).toHaveBeenCalledWith(TX, "r-1", expect.objectContaining({ added: ["e-3"], removed: ["e-1"] }));
    expect(registerWithin).toHaveBeenCalledWith(TX, expect.objectContaining({ action: "UPDATE" }));
  });

  it.each([
    ["alta sobre una asignación existente", row(true), null],
    ["edición de una versión vieja", row(true), "2026-12-16T11:00:00.000Z"],
    ["edición de una asignación ya revocada", null, updatedAt.toISOString()],
  ])("409 ante %s", async (_name, current, expectedUpdatedAt) => {
    repo.find!.mockResolvedValue(current);
    await expect(service.save("c-1", "u-1", { ...all, expectedUpdatedAt })).rejects.toMatchObject({ statusCode: 409, code: "HOUR_CONCEPT_RESPONSIBLE_STALE" });
  });
});

describe("contrato de escritura", () => {
  const id = "016dc01c-655d-4474-8319-67f1b8108c93";
  it.each([
    [{ coversAllEmployees: true, expectedUpdatedAt: null }, true],
    [{ coversAllEmployees: false, employeeIds: [id], expectedUpdatedAt: updatedAt.toISOString() }, true],
    [{ coversAllEmployees: false, employeeIds: [], expectedUpdatedAt: null }, false],
    [{ coversAllEmployees: true, employeeIds: [id], expectedUpdatedAt: null }, false],
    [{ employeeIds: [id], expectedUpdatedAt: null }, false],
    [{ coversAllEmployees: true }, false],
    [{ coversAllEmployees: true, expectedUpdatedAt: null, userId: "otro" }, false],
  ])("%j → %s", (input, ok) => expect(saveHourConceptResponsibleSchema.safeParse(input).success).toBe(ok));
});
