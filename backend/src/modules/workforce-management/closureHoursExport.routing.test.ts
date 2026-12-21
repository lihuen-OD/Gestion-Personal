import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Server } from "http";
import express from "express";
import type { Mock } from "vitest";

/**
 * Exportación para liquidación (MONTHLY_CLOSURE_HOURS_EXPORT_CM1.md) por el
 * router real de workforce: permiso para Niveles 1, 2 y 3, validación del cuerpo
 * y respuesta como archivo .xlsx. El servicio está mockeado (tiene sus propios
 * tests en workforce.service.test.ts).
 */
vi.mock("../../middlewares/auth", () => ({
  requireAuth: (req: express.Request, _res: express.Response, next: express.NextFunction) => {
    req.user = { id: "user-1", email: "user@example.com", name: "Usuario de prueba", role: (req.header("x-test-role") ?? "NIVEL_1_RRHH") as never };
    next();
  },
}));

vi.mock("./workforce.service", () => ({
  workforceService: { closureHoursExport: vi.fn() },
}));

const EMP = "11111111-1111-4111-8111-111111111111";

const FINGERPRINT = "a".repeat(64);

describe("POST /workforce/closures/hours-export", () => {
  let server: Server;
  let baseUrl: string;
  let exportMock: Mock;

  beforeAll(async () => {
    const { workforceRouter } = await import("./workforce.routes");
    const { errorHandler } = await import("../../shared/errors/errorHandler");
    exportMock = (await import("./workforce.service")).workforceService.closureHoursExport as unknown as Mock;
    const app = express();
    app.use(express.json());
    app.use("/api/workforce", workforceRouter);
    app.use(errorHandler);
    await new Promise<void>((resolve) => { server = app.listen(0, () => resolve()); });
    const address = server.address();
    baseUrl = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}/api/workforce`;
  });

  afterAll(async () => { await new Promise<void>((resolve) => server.close(() => resolve())); });

  beforeEach(() => {
    exportMock.mockReset();
    exportMock.mockResolvedValue({ file: Buffer.from("PK-test"), employeeCount: 1 });
  });

  const post = (body: unknown, role?: string) => fetch(`${baseUrl}/closures/hours-export`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(role ? { "x-test-role": role } : {}) },
    body: JSON.stringify(body),
  });

  it("RRHH recibe el archivo .xlsx con nombre del período y sin cache", async () => {
    const response = await post({ period: "2026-11", scope: "SELECTED", employeeIds: [EMP] });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    expect(response.headers.get("content-disposition")).toBe('attachment; filename="horas_liquidacion_2026-11.xlsx"');
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(Buffer.from(await response.arrayBuffer()).toString()).toBe("PK-test");
    expect(exportMock).toHaveBeenCalledWith({ period: "2026-11", scope: "SELECTED", employeeIds: [EMP] }, expect.objectContaining({ role: "NIVEL_1_RRHH" }), expect.anything());
  });

  // Niveles 1, 2 y 3 llegan al servicio, que acota los legajos al alcance de cada uno.
  it.each(["NIVEL_1_RRHH", "NIVEL_2_SUPERVISION", "NIVEL_3_CARGA_HORARIA"])("%s puede exportar: el servicio recibe su usuario para validar el alcance", async (role) => {
    const allClosed = { period: "2026-11", scope: "ALL_CLOSED", expectedEmployeeCount: 3, closedEmployeesFingerprint: FINGERPRINT };
    expect((await post(allClosed, role)).status).toBe(200);
    expect((await post({ period: "2026-11", scope: "SELECTED", employeeIds: [EMP] }, role)).status).toBe(200);
    expect(exportMock).toHaveBeenNthCalledWith(1, allClosed, expect.objectContaining({ role }), expect.anything());
    expect(exportMock).toHaveBeenNthCalledWith(2, { period: "2026-11", scope: "SELECTED", employeeIds: [EMP] }, expect.objectContaining({ role }), expect.anything());
  });

  it.each(["NIVEL_2_SUPERVISION", "NIVEL_3_CARGA_HORARIA"])("%s con legajos fuera de su alcance recibe 403 del servicio y ningún archivo", async (role) => {
    const { AppError } = await import("../../shared/errors/AppError");
    exportMock.mockRejectedValueOnce(new AppError("Uno o más legajos están fuera de tu alcance", 403, "EMPLOYEE_SCOPE_FORBIDDEN"));
    const response = await post({ period: "2026-11", scope: "SELECTED", employeeIds: [EMP] }, role);
    expect(response.status).toBe(403);
    expect(response.headers.get("content-type")).not.toContain("spreadsheetml");
    expect(await response.json()).toMatchObject({ error: { code: "EMPLOYEE_SCOPE_FORBIDDEN" } });
  });

  it("un rol sin acceso a cierres no puede exportar (403) y el servicio no se invoca", async () => {
    const response = await post({ period: "2026-11", scope: "ALL_CLOSED", expectedEmployeeCount: 3, closedEmployeesFingerprint: FINGERPRINT }, "EMPLEADO");
    expect(response.status).toBe(403);
    expect(exportMock).not.toHaveBeenCalled();
  });

  const employeeIds = (count: number) => Array.from({ length: count }, (_, index) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`);

  it("seleccionados: acepta hasta 500 legajos", async () => {
    const response = await post({ period: "2026-11", scope: "SELECTED", employeeIds: employeeIds(500) });
    expect(response.status).toBe(200);
    expect(exportMock).toHaveBeenCalledTimes(1);
  });

  it("seleccionados: 501 legajos se rechazan con 400 sin invocar el servicio", async () => {
    const response = await post({ period: "2026-11", scope: "SELECTED", employeeIds: employeeIds(501) });
    expect(response.status).toBe(400);
    expect(((await response.json()) as { error: { code: string } }).error.code).toBe("VALIDATION_ERROR");
    expect(exportMock).not.toHaveBeenCalled();
  });

  // Regresión (2.ª revisión Codex, P3): sin máximo arbitrario; sólo entero positivo seguro.
  it.each([100_001, 1_000_000, Number.MAX_SAFE_INTEGER])("todos los cerrados acepta %d como cantidad confirmada", async (expectedEmployeeCount) => {
    const response = await post({ period: "2026-11", scope: "ALL_CLOSED", expectedEmployeeCount, closedEmployeesFingerprint: FINGERPRINT });
    expect(response.status).toBe(200);
    expect(exportMock).toHaveBeenCalledWith({ period: "2026-11", scope: "ALL_CLOSED", expectedEmployeeCount, closedEmployeesFingerprint: FINGERPRINT }, expect.anything(), expect.anything());
  });

  it.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])("todos los cerrados rechaza la cantidad %d (no es un entero positivo seguro) con 400", async (expectedEmployeeCount) => {
    const response = await post({ period: "2026-11", scope: "ALL_CLOSED", expectedEmployeeCount, closedEmployeesFingerprint: FINGERPRINT });
    expect(response.status).toBe(400);
    expect(exportMock).not.toHaveBeenCalled();
  });

  it("todos los cerrados no tiene el tope de la selección", async () => {
    const response = await post({ period: "2026-11", scope: "ALL_CLOSED", expectedEmployeeCount: 5000, closedEmployeesFingerprint: FINGERPRINT }, "NIVEL_1_RRHH");
    expect(response.status).toBe(200);
    expect(exportMock).toHaveBeenCalledWith({ period: "2026-11", scope: "ALL_CLOSED", expectedEmployeeCount: 5000, closedEmployeesFingerprint: FINGERPRINT }, expect.anything(), expect.anything());
  });

  it.each([
    ["alcance desconocido", { period: "2026-11", scope: "TODOS" }],
    ["selección vacía", { period: "2026-11", scope: "SELECTED", employeeIds: [] }],
    ["todos los cerrados sin la cantidad confirmada", { period: "2026-11", scope: "ALL_CLOSED", closedEmployeesFingerprint: FINGERPRINT }],
    ["todos los cerrados sin la huella del listado", { period: "2026-11", scope: "ALL_CLOSED", expectedEmployeeCount: 1 }],
    ["todos los cerrados con una huella mal formada", { period: "2026-11", scope: "ALL_CLOSED", expectedEmployeeCount: 1, closedEmployeesFingerprint: "ABC" }],
    ["período inválido", { period: "11-2026", scope: "ALL_CLOSED", expectedEmployeeCount: 1, closedEmployeesFingerprint: FINGERPRINT }],
    ["id inválido", { period: "2026-11", scope: "SELECTED", employeeIds: ["no-es-un-id"] }],
  ])("rechaza el cuerpo inválido (%s) con 400", async (_label, body) => {
    const response = await post(body);
    expect(response.status).toBe(400);
    expect(exportMock).not.toHaveBeenCalled();
  });
});
