import { beforeEach, describe, expect, it, vi } from "vitest";
import { apiRequest } from "./apiClient";
import { finnegansExportApiService } from "./finnegansExportApiService";

vi.mock("./apiClient", () => ({ apiRequest: vi.fn() }));

const request = vi.mocked(apiRequest);

const legacy = (sourceId: string) => ({ Legajo: "100", Novedad: "VAC", "Centro de costo": "", "Valor 1": "5", "Fecha Aplicación": "31/08/2026", "Fecha desde": "01/08/2026", "Fecha hasta": "05/08/2026", sourceId });
const imported = (sourceId: string, VALOR1 = "5") => ({ LEGAJO: "100", NOVEDAD: "VAC", CENTROCOSTO: "", VALOR1, DATOADICIONAL: "", FECHAAPLICACION: "31/08/2026", FECHADESDE: "01/08/2026", FECHAHASTA: "05/08/2026", DESCRIPCION: "", sourceId, aviso: null });
const state = { status: "NEW", fileCount: 0, lastBatchId: null };
const warnings = { total: 0, overlappingRanges: 0, sameDates: 0, identicalRows: 0 };

beforeEach(() => request.mockReset());

describe("finnegansExportApiService (FN6-4)", () => {
  it("la vista previa siempre es XLS y une cada fila con su fila de importación", async () => {
    request.mockResolvedValue({
      data: {
        period: "2026-08",
        rows: [{ ...legacy("a"), exportable: true, reasonCodes: [], rangeInProgress: true, exportState: state }],
        import: { applicationDate: "2026-08-31", rows: [imported("a")], warnings },
        readiness: { ready: true, totalRows: 1, readyRows: 1, blockedRows: 0, reasons: [] },
        hash: "h", lastExport: null, exportBatches: [], retired: [],
      },
    });
    const preview = await finnegansExportApiService.getPreview("2026-08", { applicationDate: "2026-08-31" });
    expect(request).toHaveBeenCalledWith("/finnegans-export/novelties?period=2026-08&preview=true&format=XLS&applicationDate=2026-08-31");
    expect(preview.applicationDate).toBe("2026-08-31");
    expect(preview.entries).toEqual([{ noveltyId: "a", row: imported("a"), exportable: true, reasonCodes: [], fixes: [], noveltyTypeId: null, employeeId: null, rangeInProgress: true, exportState: state }]);
  });

  it("FN6-5: trae las correcciones posibles, el tipo y la persona de cada fila bloqueada, sin sumarlos a las columnas", async () => {
    request.mockResolvedValue({
      data: {
        period: "2026-08",
        rows: [{ ...legacy("a"), noveltyTypeId: "type-1", employeeId: "emp-1", exportable: false, reasonCodes: ["MISSING_LINK", "COVERAGE_REVIEW_PENDING"], fixes: ["NOVELTY_TYPE", "COVERAGE"], rangeInProgress: false, exportState: state }],
        import: { applicationDate: "2026-08-31", rows: [imported("a")], warnings },
        readiness: { ready: false, totalRows: 1, readyRows: 0, blockedRows: 1, reasons: [] },
        hash: "h", lastExport: null, exportBatches: [], retired: [],
      },
    });
    const [entry] = (await finnegansExportApiService.getPreview("2026-08")).entries;
    expect(entry).toMatchObject({ exportable: false, fixes: ["NOVELTY_TYPE", "COVERAGE"], noveltyTypeId: "type-1", employeeId: "emp-1", row: imported("a") });
  });

  it("rechaza una respuesta cuyas filas no coinciden con las de importación (nunca muestra una fila de otra novedad)", async () => {
    request.mockResolvedValue({
      data: {
        period: "2026-08",
        rows: [{ ...legacy("a"), exportable: true, reasonCodes: [], rangeInProgress: false, exportState: state }],
        import: { applicationDate: "2026-08-31", rows: [imported("b")], warnings },
        readiness: { ready: true, totalRows: 1, readyRows: 1, blockedRows: 0, reasons: [] },
        hash: "h", lastExport: null, exportBatches: [], retired: [],
      },
    });
    await expect(finnegansExportApiService.getPreview("2026-08")).rejects.toThrow(/vista previa/);
  });

  it("la revisión envía la selección y devuelve las filas exactas de /review, sin aviso global de error", async () => {
    request.mockResolvedValue({
      data: {
        period: "2026-08", applicationDate: "2026-08-31", selectionHash: "s", confirmationFingerprint: "fp", selectedCount: 1,
        composition: { new: 1, reexportedUnchanged: 0, reexportedModified: 0 }, rangeInProgressCount: 0, requiresReexportConfirmation: false,
        rows: [{ ...legacy("a"), exportState: state, rangeInProgress: false }],
        import: { applicationDate: "2026-08-31", rows: [imported("a", "8")], warnings },
      },
    });
    const review = await finnegansExportApiService.reviewSelection({ period: "2026-08", applicationDate: "2026-08-31", noveltyIds: ["a"] });
    expect(request).toHaveBeenCalledWith("/finnegans-export/novelties/export/review", {
      method: "POST",
      body: { period: "2026-08", format: "XLS", applicationDate: "2026-08-31", noveltyIds: ["a"] },
      silentErrors: true,
    });
    expect(review.confirmationFingerprint).toBe("fp");
    expect(review.entries).toEqual([{ noveltyId: "a", row: imported("a", "8"), exportState: state, rangeInProgress: false }]);
  });

  it("la exportación envía el pedido revisado en XLS, sin aviso global de error", async () => {
    request.mockResolvedValue({ data: { period: "2026-08", readiness: {}, batch: { version: 1 } } });
    const input = { period: "2026-08", noveltyIds: ["a"], applicationDate: "2026-08-31", confirmationFingerprint: "fp", idempotencyKey: "k-1" };
    await finnegansExportApiService.exportDefinitive(input);
    expect(request).toHaveBeenCalledWith("/finnegans-export/novelties/export", { method: "POST", body: { ...input, format: "XLS" }, silentErrors: true });
  });
});
