import { describe, expect, it } from "vitest";
import type { PeriodExportedItem } from "./finnegansExport.batch.repository";
import { batchComposition, exportKeyOf, periodCompositions, priorExportsByKey, resolvePeriodExportState, retiredNoveltyIds, rowExportState, rowExportStates, sameExportedContent, type ComposableItem } from "./finnegansExport.exportState";
import type { DatasetRow } from "./finnegansExport.rows";

// FN6 (docs/plans/FINNEGANS_NOVELTIES_INTEGRATION_PLAN.md §24): nueva, exportada
// o modificada frente a la última inclusión en un archivo generado del período.

function entry(overrides: { id?: string | null; value?: string; description?: string; validFrom?: string; validTo?: string; applicationDate?: string } = {}): DatasetRow {
  return {
    employeeId: "emp-1",
    ready: true,
    reasonCodes: [],
    reviewDays: 0,
    description: overrides.description ?? "",
    rangeFromKey: "2026-09-05",
    rangeToKey: "2026-09-06",
    row: {
      ...(overrides.id === null ? {} : { sourceId: overrides.id ?? "nov-1" }),
      employeeId: "emp-1",
      Legajo: "00123",
      Novedad: "VAC",
      "Centro de costo": "",
      "Valor 1": overrides.value ?? "1",
      "Fecha Aplicación": overrides.applicationDate ?? "05/09/2026",
      "Fecha desde": overrides.validFrom ?? "",
      "Fecha hasta": overrides.validTo ?? "",
      employeeName: "Gómez, Ana",
      detail: "Vacaciones",
      estado: "LISTO",
    },
  };
}

function exported(overrides: Partial<PeriodExportedItem> = {}): PeriodExportedItem {
  return {
    exportKey: "nov-1", noveltyId: "nov-1", employeeId: "emp-1", legajo: "00123", employeeName: "Gómez, Ana", noveltyCode: "VAC", detail: "Vacaciones",
    costCenter: "", value1: "1", validFrom: "", validTo: "", additionalData: "", description: "",
    batchId: "b-1", version: 1, layout: "FINNEGANS_IMPORT_V1", createdAt: new Date("2026-09-10T12:00:00.000Z"), createdByName: "RRHH", fileCount: 1,
    ...overrides,
  };
}

describe("rowExportState — FN6", () => {
  it("sin inclusión previa: nueva", () => {
    expect(rowExportState(entry(), undefined)).toEqual({ status: "NEW", fileCount: 0, lastBatchId: null });
  });

  it("mismas columnas: exportada, aunque cambie la fecha de aplicación (se elige por archivo)", () => {
    expect(rowExportState(entry({ applicationDate: "30/09/2026" }), exported({ fileCount: 3, batchId: "b-3" }))).toEqual({ status: "EXPORTED", fileCount: 3, lastBatchId: "b-3" });
  });

  it.each([
    ["Valor 1", { value: "2" }],
    ["fecha desde", { validFrom: "05/09/2026" }],
    ["fecha hasta", { validTo: "06/09/2026" }],
    ["descripción (lote FINNEGANS_IMPORT_V1)", { description: "Reposo" }],
  ])("cambió %s: modificada", (_label, overrides) => {
    expect(rowExportState(entry(overrides), exported()).status).toBe("MODIFIED");
  });

  it("contra un lote LEGACY_V1 sólo se comparan las columnas en común (sin DESCRIPCION ni DATOADICIONAL)", () => {
    expect(rowExportState(entry({ description: "Reposo" }), exported({ layout: "LEGACY_V1" })).status).toBe("EXPORTED");
    expect(rowExportState(entry({ value: "2" }), exported({ layout: "LEGACY_V1" })).status).toBe("MODIFIED");
  });
});

describe("resolvePeriodExportState — FN6", () => {
  it("una fila sin novedad nunca se empareja; las inclusiones de novedades eliminadas quedan como historial", () => {
    const deleted = exported({ exportKey: "sin-novedad|emp-1|VAC", noveltyId: null, batchId: "b-1" });
    const result = resolvePeriodExportState([entry({ id: null })], [deleted], new Map());
    expect(result.states).toEqual([{ status: "NEW", fileCount: 0, lastBatchId: null }]);
    expect(result.retired).toEqual([expect.objectContaining({ reason: "DELETED", legajo: "00123", lastBatchId: "b-1", fileCount: 1 })]);
    expect(result.retired[0]).not.toHaveProperty("sourceId");
  });

  it("lotes referenciados: uno por id, del más nuevo al más viejo, sólo los que usan filas o historial", () => {
    const rows = [entry({ id: "nov-1" }), entry({ id: "nov-2" })];
    const items = [exported({ noveltyId: "nov-1", batchId: "b-1", version: 1 }), exported({ exportKey: "nov-2", noveltyId: "nov-2", batchId: "b-3", version: 3, createdByName: null })];
    const result = resolvePeriodExportState(rows, items, new Map());
    expect(result.exportBatches).toEqual([
      { id: "b-3", version: 3, createdAt: "2026-09-10T12:00:00.000Z", createdByName: null },
      { id: "b-1", version: 1, createdAt: "2026-09-10T12:00:00.000Z", createdByName: "RRHH" },
    ]);
  });

  it("retiredNoveltyIds: sólo ids existentes que ya no son candidatos, sin repetir", () => {
    const items = [exported({ noveltyId: "nov-1" }), exported({ exportKey: "x", noveltyId: "x" }), exported({ exportKey: "x2", noveltyId: "x" }), exported({ exportKey: "d", noveltyId: null })];
    expect(retiredNoveltyIds([entry({ id: "nov-1" })], items)).toEqual(["x"]);
  });
});

describe("composición de un archivo — FN6, D19", () => {
  const item = (overrides: Partial<ComposableItem> = {}): ComposableItem => ({
    noveltyId: "nov-1", employeeId: "emp-1", detail: "Vacaciones", legajo: "00123", noveltyCode: "VAC", costCenter: "", value1: "1", validFrom: "", validTo: "", additionalData: "", description: "",
    ...overrides,
  });

  it("sameExportedContent compara DATOADICIONAL y DESCRIPCION sólo si los dos lados son del formato de importación", () => {
    const withDescription = item({ description: "Nota" });
    expect(sameExportedContent(withDescription, "FINNEGANS_IMPORT_V1", item(), "FINNEGANS_IMPORT_V1")).toBe(false);
    expect(sameExportedContent(withDescription, "LEGACY_V1", item(), "FINNEGANS_IMPORT_V1")).toBe(true);
    expect(sameExportedContent(withDescription, "FINNEGANS_IMPORT_V1", item(), "LEGACY_V1")).toBe(true);
    expect(sameExportedContent(item({ value1: "2" }), "LEGACY_V1", item(), "LEGACY_V1")).toBe(false);
  });

  it("exportKeyOf usa la novedad o, si se eliminó, la misma clave que la consulta agregada", () => {
    expect(exportKeyOf(item())).toBe("nov-1");
    expect(exportKeyOf(item({ noveltyId: null }))).toBe("sin-novedad|emp-1|VAC|Vacaciones|||1");
  });

  it("batchComposition: nueva, reexportada sin cambios o con cambios frente a la última inclusión", () => {
    const prior = priorExportsByKey([exported(), exported({ exportKey: "nov-2", noveltyId: "nov-2", value1: "1" })]);
    const composition = batchComposition([item(), item({ noveltyId: "nov-2", value1: "3" }), item({ noveltyId: "nov-3" })], "FINNEGANS_IMPORT_V1", prior);
    expect(composition).toEqual({ new: 1, reexportedUnchanged: 1, reexportedModified: 1 });
  });

  it("periodCompositions: cada lote frente a los anteriores, en orden de versión y sin importar el orden recibido", () => {
    const compositions = periodCompositions([
      { id: "b-3", version: 3, layout: "FINNEGANS_IMPORT_V1", items: [item({ value1: "2" }), item({ noveltyId: null, noveltyCode: "LIC" })] },
      { id: "b-1", version: 1, layout: "LEGACY_V1", items: [item(), item({ noveltyId: null, noveltyCode: "LIC" })] },
      { id: "b-2", version: 2, layout: "FINNEGANS_IMPORT_V1", items: [item({ noveltyId: "nov-2" })] },
    ]);
    expect(compositions.get("b-1")).toEqual({ new: 2, reexportedUnchanged: 0, reexportedModified: 0 });
    // Un lote de novedades nuevas no es reexportación aunque haya lotes anteriores.
    expect(compositions.get("b-2")).toEqual({ new: 1, reexportedUnchanged: 0, reexportedModified: 0 });
    // nov-1 cambió de valor; la eliminada coincide por su clave de respaldo.
    expect(compositions.get("b-3")).toEqual({ new: 0, reexportedUnchanged: 1, reexportedModified: 1 });
  });

  it("rowExportStates: misma semántica que rowExportState, por novedad", () => {
    const rows = [entry(), entry({ id: "nov-2" })];
    expect(rowExportStates(rows, [exported()])).toEqual([rowExportState(rows[0]!, exported()), { status: "NEW", fileCount: 0, lastBatchId: null }]);
  });
});
