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

describe("employeeDayOffService — francos manuales históricos (EMPLOYEE_DAY_OFF.md §19)", () => {
  it("sólo expone lectura: no hay guardado ni consulta para gestionar francos", () => {
    expect(Object.keys(employeeDayOffService)).toEqual(["list"]);
  });

  it("lista los francos del período dentro del alcance de la persona, con la fecha calendario", async () => {
    const row = { id: "dayoff-1", employeeId: "emp-1", date: new Date("2026-11-05T00:00:00.000Z"), status: "ACTIVO", notes: null, createdAt: new Date(), updatedAt: new Date(), employee: { id: "emp-1", legajo: "10", firstName: "Ana", lastName: "Pérez" } };
    vi.mocked(employeeDayOffRepository.findForPeriod).mockResolvedValue([[row], 1] as never);

    const result = await employeeDayOffService.list({ period: "2026-11", page: 1, take: 200 }, supervision);

    expect(employeeDayOffRepository.findForPeriod).toHaveBeenCalledWith({ period: "2026-11", page: 1, take: 200 }, expect.objectContaining({ start: expect.any(Date), end: expect.any(Date) }), SCOPE);
    expect(result.items).toEqual([expect.objectContaining({ id: "dayoff-1", date: "2026-11-05", status: "ACTIVO" })]);
    expect(result.meta).toEqual({ total: 1, page: 1, pageSize: 200, hasMore: false });
  });
});
