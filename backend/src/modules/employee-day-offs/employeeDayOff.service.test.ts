import { beforeEach, describe, expect, it, vi } from "vitest";
import { roles } from "../../shared/security/roles";
import { employeeAccessWhere } from "../employees/employeeAccess";
import { employeeDayOffRepository } from "./employeeDayOff.repository";
import { employeeDayOffService } from "./employeeDayOff.service";

vi.mock("../../shared/prisma/client", () => ({ prisma: {} }));
vi.mock("../employees/employeeAccess", () => ({ employeeAccessWhere: vi.fn() }));
vi.mock("./employeeDayOff.repository", () => ({ employeeDayOffRepository: { findForPeriod: vi.fn(), countEmployeesInScope: vi.fn() } }));

const supervision = { id: "user-sup", role: roles.supervision } as Express.AuthUser;
const SCOPE = { assignments: { some: { userId: "user-sup" } } };

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(employeeAccessWhere).mockReturnValue(SCOPE as never);
});

describe("employeeDayOffService — gestión individual de francos (EMPLOYEE_DAY_OFF.md §20)", () => {
  it("expone lectura, guardado por fecha y traslado", () => {
    expect(Object.keys(employeeDayOffService)).toEqual(["list", "byDate", "save", "transfer"]);
  });

  it("rechaza con 403 un lote con alguna persona fuera del alcance, antes de escribir", async () => {
    vi.mocked(employeeDayOffRepository.countEmployeesInScope).mockResolvedValue(1 as never);
    await expect(
      employeeDayOffService.save({ date: "2026-11-05", employees: [{ employeeId: "emp-1", dayOff: true, blocks: [] }, { employeeId: "emp-2", dayOff: true, blocks: [] }] }, supervision),
    ).rejects.toMatchObject({ statusCode: 403, code: "EMPLOYEE_SCOPE_FORBIDDEN" });
    expect(employeeDayOffRepository.countEmployeesInScope).toHaveBeenCalledWith(["emp-1", "emp-2"], SCOPE);
  });

  it("rechaza una persona repetida en el mismo guardado", async () => {
    await expect(
      employeeDayOffService.save({ date: "2026-11-05", employees: [{ employeeId: "emp-1", dayOff: true, blocks: [] }, { employeeId: "emp-1", dayOff: false, blocks: [] }] }, supervision),
    ).rejects.toMatchObject({ statusCode: 400, code: "DAY_OFF_DUPLICATE_EMPLOYEE" });
    expect(employeeDayOffRepository.countEmployeesInScope).not.toHaveBeenCalled();
  });

  it("verifica el alcance antes de trasladar", async () => {
    vi.mocked(employeeDayOffRepository.countEmployeesInScope).mockResolvedValue(0 as never);
    await expect(employeeDayOffService.transfer({ employeeId: "emp-9", fromDate: "2026-11-05", toDate: "2026-11-06", blocks: [] }, supervision)).rejects.toMatchObject({ statusCode: 403 });
  });

  it("lista los francos del período dentro del alcance de la persona, con la fecha calendario", async () => {
    const row = { id: "dayoff-1", employeeId: "emp-1", date: new Date("2026-11-05T00:00:00.000Z"), status: "ACTIVO", kind: "DAY_OFF", excludesAutomaticHours: true, transferId: null, blocks: [], notes: null, createdAt: new Date(), updatedAt: new Date(), employee: { id: "emp-1", legajo: "10", firstName: "Ana", lastName: "Pérez" } };
    vi.mocked(employeeDayOffRepository.findForPeriod).mockResolvedValue([[row], 1] as never);

    const result = await employeeDayOffService.list({ period: "2026-11", page: 1, take: 200 }, supervision);

    expect(employeeDayOffRepository.findForPeriod).toHaveBeenCalledWith({ period: "2026-11", page: 1, take: 200 }, expect.objectContaining({ start: expect.any(Date), end: expect.any(Date) }), SCOPE);
    expect(result.items).toEqual([expect.objectContaining({ id: "dayoff-1", date: "2026-11-05", status: "ACTIVO" })]);
    expect(result.meta).toEqual({ total: 1, page: 1, pageSize: 200, hasMore: false });
  });
});
