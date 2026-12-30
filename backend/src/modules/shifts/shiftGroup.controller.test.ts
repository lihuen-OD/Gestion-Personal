/**
 * R3.1: toda escritura de un grupo invalida el catálogo de plantillas (caché
 * backend de workforce.cache.ts), que incluye código, nombre, orden y estado
 * del grupo de cada plantilla. La lectura de grupos no toca esa caché.
 */
import type { Request, Response } from "express";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { shiftTemplatesCache } from "../workforce-management/workforce.cache";
import { shiftGroupController } from "./shiftGroup.controller";
import { shiftGroupService } from "./shiftGroup.service";
import { shiftGroupEvaluationModeService } from "./shiftGroupEvaluationMode.service";

vi.mock("../../shared/prisma/client", () => ({ prisma: {} }));
vi.mock("./shiftGroupAccess", () => ({ requestShiftGroupScope: vi.fn().mockResolvedValue(null) }));
vi.mock("./shiftGroupEvaluationMode.service", () => ({ shiftGroupEvaluationModeService: { overview: vi.fn().mockResolvedValue(new Map()) } }));
vi.mock("./shiftGroup.service", () => ({
  shiftGroupService: {
    list: vi.fn().mockResolvedValue([]),
    create: vi.fn().mockResolvedValue({ id: "g1" }),
    update: vi.fn().mockResolvedValue({ id: "g1" }),
    remove: vi.fn().mockResolvedValue({ id: "g1" }),
  },
}));

const req = (overrides: Partial<Request> = {}) => ({ params: { id: "g1" }, body: {}, query: {}, user: { id: "u1", role: "NIVEL_1_RRHH" }, headers: {}, get: () => undefined, ip: "127.0.0.1", ...overrides }) as unknown as Request;
const res = () => {
  const response = { status: vi.fn(), json: vi.fn() };
  response.status.mockReturnValue(response);
  return response as unknown as Response;
};
const CACHED = [{ id: "template-1", shiftGroup: { id: "g1", name: "Nombre viejo" } }] as never;

beforeEach(() => {
  shiftTemplatesCache.clear();
  shiftTemplatesCache.set("catalog", CACHED);
});

describe("invalidación del catálogo de plantillas", () => {
  it.each(["create", "update", "remove"] as const)("%s vacía la caché", async (action) => {
    await shiftGroupController[action](req(), res());
    expect(shiftTemplatesCache.get("catalog")).toBeUndefined();
  });

  it("list no la toca", async () => {
    await shiftGroupController.list(req(), res());
    expect(shiftTemplatesCache.get("catalog")).toBe(CACHED);
  });
});

describe("modalidad de evaluación en el listado", () => {
  const next = { mode: "NORMAL", effectiveFrom: "2027-01-10" } as const;
  const list = async (role: string) => {
    vi.mocked(shiftGroupService.list).mockResolvedValueOnce([{ id: "g1" }, { id: "g2" }] as never);
    vi.mocked(shiftGroupEvaluationModeService.overview).mockReset().mockResolvedValue(new Map([["g1", { mode: "FLEXIBLE_DIFERIDO", next }]]));
    const response = res();
    await shiftGroupController.list(req({ user: { id: "u1", role } as never }), response);
    return vi.mocked(response.json).mock.calls[0]![0].data;
  };

  it("RRHH la recibe; un grupo sin configurar es NORMAL", async () => {
    expect(await list("NIVEL_1_RRHH")).toEqual([{ id: "g1", evaluation: { mode: "FLEXIBLE_DIFERIDO", next } }, { id: "g2", evaluation: { mode: "NORMAL", next: null } }]);
  });

  it.each(["NIVEL_2_SUPERVISION", "NIVEL_3_CARGA_HORARIA"])("%s no la recibe ni se consulta", async (role) => {
    expect(await list(role)).toEqual([{ id: "g1" }, { id: "g2" }]);
    expect(shiftGroupEvaluationModeService.overview).not.toHaveBeenCalled();
  });
});
