import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Server } from "http";
import express from "express";
import type { Mock } from "vitest";

/**
 * FN3 (docs/plans/FINNEGANS_NOVELTIES_INTEGRATION_PLAN.md §13): router real de
 * la exportación Finnegans con el servicio mockeado. Permiso exclusivo de RRHH
 * (sin ampliar acceso) y validación de los campos nuevos antes del servicio.
 */
vi.mock("../../middlewares/auth", () => ({
  requireAuth: (req: express.Request, _res: express.Response, next: express.NextFunction) => {
    req.user = { id: "user-1", email: "user@example.com", name: "Usuario de prueba", role: (req.header("x-test-role") ?? "NIVEL_1_RRHH") as never };
    next();
  },
}));

vi.mock("./finnegansExport.service", () => ({
  finnegansExportService: { getPreview: vi.fn(), reviewSelection: vi.fn(), exportDefinitive: vi.fn(), getHistory: vi.fn(), getHistoryDetail: vi.fn() },
}));

const KEY = "4f9d4b7e-6c1a-4b8e-9d2f-0a1b2c3d4e5f";
const HASH = "b".repeat(64);
const NOVELTY = "0b8f6a3e-2c1d-4e5f-8a9b-1c2d3e4f5a6b";
// FN6: selección revisada (noveltyIds + huella de la revisión, todos los formatos).
const selected = { noveltyIds: [NOVELTY], confirmationFingerprint: HASH };
const uuidAt = (index: number) => `00000000-0000-4000-8000-${index.toString(16).padStart(12, "0")}`;

describe("router de exportación Finnegans — FN3", () => {
  let server: Server;
  let baseUrl: string;
  let service: Record<"getPreview" | "reviewSelection" | "exportDefinitive", Mock>;

  beforeAll(async () => {
    const { finnegansExportRouter } = await import("./finnegansExport.routes");
    const { errorHandler } = await import("../../shared/errors/errorHandler");
    service = (await import("./finnegansExport.service")).finnegansExportService as unknown as typeof service;
    const { DEFAULT_JSON_BODY_LIMIT_BYTES } = await import("../../shared/http/bodyLimits");
    const app = express();
    // Mismo límite que el parser global de la app (1 MiB).
    app.use(express.json({ limit: DEFAULT_JSON_BODY_LIMIT_BYTES }));
    app.use("/api/finnegans-export", finnegansExportRouter);
    app.use(errorHandler);
    await new Promise<void>((resolve) => { server = app.listen(0, () => resolve()); });
    const address = server.address();
    baseUrl = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}/api/finnegans-export`;
  });

  afterAll(async () => { await new Promise<void>((resolve) => server.close(() => resolve())); });

  beforeEach(() => {
    service.getPreview.mockReset().mockResolvedValue({ rows: [] });
    service.reviewSelection.mockReset().mockResolvedValue({ selectedCount: 1 });
    service.exportDefinitive.mockReset().mockResolvedValue({ rows: [] });
  });

  const review = (body: unknown, role?: string) => fetch(`${baseUrl}/novelties/export/review`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(role ? { "x-test-role": role } : {}) },
    body: JSON.stringify(body),
  });
  const post = (body: unknown, role?: string) => fetch(`${baseUrl}/novelties/export`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(role ? { "x-test-role": role } : {}) },
    body: JSON.stringify(body),
  });
  const preview = (query: string, role?: string) => fetch(`${baseUrl}/novelties?${query}`, { headers: role ? { "x-test-role": role } : {} });

  it("RRHH exporta en XLS con fecha de aplicación y confirmación; el servicio recibe el cuerpo validado", async () => {
    const body = { period: "2026-09", format: "XLS", idempotencyKey: KEY, applicationDate: "2026-09-30", ...selected, acknowledgePreviouslyExported: true, reexportReason: "Corrección de valores" };
    const response = await post(body);
    expect(response.status).toBe(200);
    expect(service.exportDefinitive).toHaveBeenCalledWith(expect.objectContaining(body), expect.anything());
  });

  it("RRHH pide la vista previa XLS con fecha de aplicación", async () => {
    expect((await preview("period=2026-09&format=XLS&applicationDate=2026-10-01")).status).toBe(200);
    expect(service.getPreview).toHaveBeenCalledWith(expect.objectContaining({ period: "2026-09", format: "XLS", applicationDate: "2026-10-01" }));
  });

  it.each(["NIVEL_2_SUPERVISION", "NIVEL_3_CARGA_HORARIA"])("%s no puede exportar, revisar ni ver la vista previa (403)", async (role) => {
    expect((await post({ period: "2026-09", format: "XLS", idempotencyKey: KEY, ...selected }, role)).status).toBe(403);
    expect((await review({ period: "2026-09", format: "XLS", noveltyIds: [NOVELTY] }, role)).status).toBe(403);
    expect((await preview("period=2026-09&format=XLS", role)).status).toBe(403);
    expect(service.exportDefinitive).not.toHaveBeenCalled();
    expect(service.reviewSelection).not.toHaveBeenCalled();
    expect(service.getPreview).not.toHaveBeenCalled();
  });

  it("los formatos históricos también exportan una selección revisada (la huella es obligatoria en todos)", async () => {
    expect((await post({ period: "2026-09", format: "CSV", idempotencyKey: KEY, ...selected })).status).toBe(200);
    expect((await post({ period: "2026-09", format: "XLSX", idempotencyKey: KEY, ...selected })).status).toBe(200);
  });

  it("employeeId pasa la validación: el servicio lo rechaza con un error explícito (FN6, D20)", async () => {
    expect((await post({ period: "2026-09", format: "XLS", idempotencyKey: KEY, ...selected, employeeId: NOVELTY })).status).toBe(200);
    expect(service.exportDefinitive).toHaveBeenCalledWith(expect.objectContaining({ employeeId: NOVELTY }), expect.anything());
  });

  it.each([
    ["fecha de aplicación con formato XLSX", { format: "XLSX", applicationDate: "2026-09-30" }],
    ["fecha mal formada", { format: "XLS", applicationDate: "30/09/2026" }],
    ["huella mal formada", { format: "XLS", confirmationFingerprint: "abc" }],
    ["sin huella", { format: "XLS", confirmationFingerprint: undefined }],
    ["formato desconocido", { format: "PDF" }],
    ["sin noveltyIds", { format: "XLS", noveltyIds: undefined }],
    ["noveltyIds vacío", { format: "XLS", noveltyIds: [] }],
    ["noveltyIds repetidos", { format: "XLS", noveltyIds: [NOVELTY, NOVELTY] }],
    ["un id que no es UUID", { format: "XLS", noveltyIds: ["no-es-uuid"] }],
    ["confirmación de reexportación no booleana", { format: "XLS", acknowledgePreviouslyExported: "true" }],
    ["motivo corto", { format: "XLS", reexportReason: "abc" }],
  ])("400 ante %s, sin llamar al servicio", async (_label, overrides) => {
    const response = await post({ period: "2026-09", idempotencyKey: KEY, ...selected, ...overrides });
    expect(response.status).toBe(400);
    expect(service.exportDefinitive).not.toHaveBeenCalled();
  });

  describe("FN6 — revisión de la selección", () => {
    it("RRHH revisa una selección; el servicio recibe el cuerpo validado", async () => {
      const body = { period: "2026-09", format: "XLS", applicationDate: "2026-10-01", noveltyIds: [NOVELTY] };
      expect((await review(body)).status).toBe(200);
      expect(service.reviewSelection).toHaveBeenCalledWith(expect.objectContaining(body));
      expect(service.exportDefinitive).not.toHaveBeenCalled();
    });

    it.each([
      ["sin noveltyIds", { format: "XLS" }],
      ["noveltyIds vacío", { format: "XLS", noveltyIds: [] }],
      ["noveltyIds repetidos", { format: "XLS", noveltyIds: [NOVELTY, NOVELTY] }],
      ["fecha de aplicación con formato CSV", { format: "CSV", applicationDate: "2026-09-30", noveltyIds: [NOVELTY] }],
      ["período inválido", { period: "2026-13", format: "XLS", noveltyIds: [NOVELTY] }],
    ])("400 ante %s, sin llamar al servicio", async (_label, overrides) => {
      expect((await review({ period: "2026-09", ...overrides })).status).toBe(400);
      expect(service.reviewSelection).not.toHaveBeenCalled();
    });

    it("acepta hasta 10.000 novedades dentro del límite de body de la app; 10.001 es 400", async () => {
      const ids = Array.from({ length: 10_001 }, (_, index) => uuidAt(index));
      expect((await review({ period: "2026-09", format: "XLS", noveltyIds: ids.slice(0, 10_000) })).status).toBe(200);
      expect((await post({ period: "2026-09", format: "XLS", idempotencyKey: KEY, noveltyIds: ids.slice(0, 10_000), confirmationFingerprint: HASH })).status).toBe(200);
      expect((await review({ period: "2026-09", format: "XLS", noveltyIds: ids })).status).toBe(400);
      expect(service.reviewSelection).toHaveBeenCalledTimes(1);
    });
  });

  it("400 si la vista previa pide fecha de aplicación sin XLS", async () => {
    expect((await preview("period=2026-09&applicationDate=2026-09-30")).status).toBe(400);
    expect(service.getPreview).not.toHaveBeenCalled();
  });

  describe("FN3 §17 — período con mes válido (01–12)", () => {
    it.each(["2026-01", "2026-12"])("%s: preview y exportación llegan al servicio", async (period) => {
      expect((await preview(`period=${period}&format=XLS`)).status).toBe(200);
      expect((await post({ period, format: "XLS", idempotencyKey: KEY, ...selected })).status).toBe(200);
      expect(service.getPreview).toHaveBeenCalledWith(expect.objectContaining({ period }));
      expect(service.exportDefinitive).toHaveBeenCalledWith(expect.objectContaining({ period }), expect.anything());
    });

    it.each(["2026-00", "2026-13"])("%s: 400 en preview y exportación, sin consultar nada", async (period) => {
      expect((await preview(`period=${period}&format=XLS`)).status).toBe(400);
      expect((await preview(`period=${period}`)).status).toBe(400);
      expect((await post({ period, format: "XLS", idempotencyKey: KEY, ...selected })).status).toBe(400);
      expect((await post({ period, format: "XLSX", idempotencyKey: KEY, ...selected })).status).toBe(400);
      expect(service.getPreview).not.toHaveBeenCalled();
      expect(service.exportDefinitive).not.toHaveBeenCalled();
    });
  });
});
