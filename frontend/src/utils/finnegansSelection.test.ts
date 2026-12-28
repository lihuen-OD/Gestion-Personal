import { describe, expect, it } from "vitest";
import { ApiError } from "../services/api/apiClient";
import type { FinnegansImportRow, FinnegansPreviewEntry, FinnegansSelectionReview } from "../services/api/finnegansExportApiService";
import {
  changedSincePreview,
  compositionSentence,
  defaultSelection,
  describeExportFailure,
  exportHistoryLabel,
  exportHistoryLines,
  filterCounts,
  matchesFilter,
  matchesSearch,
  pruneSelection,
  selectionAfterFix,
  blockedByTheSameFix,
} from "./finnegansSelection";

const row = (overrides: Partial<FinnegansImportRow> = {}): FinnegansImportRow => ({
  LEGAJO: "100", NOVEDAD: "VAC", CENTROCOSTO: "", VALOR1: "5", DATOADICIONAL: "", FECHAAPLICACION: "31/08/2026",
  FECHADESDE: "01/08/2026", FECHAHASTA: "05/08/2026", DESCRIPCION: "", employeeName: "Gomez, Ana", detail: "Vacaciones", aviso: null, ...overrides,
});

const entry = (noveltyId: string, status: "NEW" | "EXPORTED" | "MODIFIED", exportable = true, overrides: Partial<FinnegansImportRow> = {}): FinnegansPreviewEntry => ({
  noveltyId, row: row({ sourceId: noveltyId, ...overrides }), exportable, reasonCodes: exportable ? [] : ["MISSING_LINK"], fixes: exportable ? [] : ["NOVELTY_TYPE"], noveltyTypeId: "type-1", employeeId: "emp-1", rangeInProgress: false,
  exportState: { status, fileCount: status === "NEW" ? 0 : 1, lastBatchId: status === "NEW" ? null : "b-1" },
});

const entries = [entry("a", "NEW"), entry("b", "EXPORTED"), entry("c", "MODIFIED"), entry("d", "NEW", false)];

describe("finnegansSelection — selección y filtros", () => {
  it("la selección por defecto son las exportables que nunca salieron en un archivo", () => {
    expect([...defaultSelection(entries)]).toEqual(["a"]);
  });

  it("al actualizar la vista previa conserva sólo lo elegido que sigue siendo exportable", () => {
    expect([...pruneSelection(new Set(["a", "b", "d", "zz"]), entries)]).toEqual(["a", "b"]);
  });

  it("cuenta y filtra por estado de exportación", () => {
    expect(filterCounts(entries)).toEqual({ ALL: 4, NEW: 2, EXPORTED: 1, MODIFIED: 1 });
    expect(entries.filter((item) => matchesFilter(item, "MODIFIED")).map((item) => item.noveltyId)).toEqual(["c"]);
    expect(entries.filter((item) => matchesFilter(item, "ALL"))).toHaveLength(4);
  });

  it("busca por legajo, persona, código o detalle, sin distinguir mayúsculas", () => {
    const item = entry("a", "NEW", true, { LEGAJO: "4321", employeeName: "Perez, Luis", NOVEDAD: "LIC", detail: "Licencia médica" });
    for (const term of ["4321", "perez", "lic", "MÉDICA", "  "]) expect(matchesSearch(item, term)).toBe(true);
    expect(matchesSearch(item, "gomez")).toBe(false);
  });
});

describe("finnegansSelection — textos", () => {
  it("resume la composición de un archivo", () => {
    expect(compositionSentence({ new: 2, reexportedUnchanged: 0, reexportedModified: 1 })).toBe("3 novedades: 2 nuevas, 1 reexportada con cambios");
    expect(compositionSentence({ new: 1, reexportedUnchanged: 2, reexportedModified: 0 })).toBe("3 novedades: 1 nueva, 2 reexportadas sin cambios");
    expect(compositionSentence({ new: 0, reexportedUnchanged: 0, reexportedModified: 0 })).toBe("0 novedades");
  });

  it("describe en cuántos archivos salió una novedad y cuál fue el último", () => {
    const format = (iso: string) => `F(${iso})`;
    expect(exportHistoryLabel(0, undefined, format)).toBe("Todavía no se incluyó en ningún archivo.");
    expect(exportHistoryLabel(2, undefined, format)).toBe("Incluida en 2 archivos");
    expect(exportHistoryLabel(1, { id: "b-1", version: 3, createdAt: "x", createdByName: "Marta" }, format)).toBe("Incluida en 1 archivo · último: versión 3, F(x), Marta");
    expect(exportHistoryLines(0, undefined, format)).toEqual([]);
    expect(exportHistoryLines(2, { id: "b-1", version: 3, createdAt: "x", createdByName: "Marta" }, format)).toEqual(["2 archivos · versión 3", "F(x)", "Marta"]);
    expect(exportHistoryLines(1, { id: "b-1", version: 1, createdAt: "x", createdByName: null }, format)).toEqual(["1 archivo · versión 1", "F(x)"]);
  });
});

describe("finnegansSelection — lo revisado frente a la vista previa", () => {
  it("marca las filas revisadas que difieren de lo mostrado o que la vista previa no tenía", () => {
    const review = {
      entries: [
        { noveltyId: "a", row: row({ sourceId: "a" }), exportState: entries[0]!.exportState, rangeInProgress: false },
        { noveltyId: "b", row: row({ sourceId: "b", FECHAHASTA: "06/08/2026" }), exportState: entries[1]!.exportState, rangeInProgress: false },
        { noveltyId: "new", row: row({ sourceId: "new" }), exportState: entries[0]!.exportState, rangeInProgress: false },
      ],
    } as FinnegansSelectionReview;
    expect([...changedSincePreview(review, entries)]).toEqual(["b", "new"]);
  });
});

describe("finnegansSelection — Codex 2/3 P2: todo lo visible cuenta como cambio", () => {
  const base = entries[0]!;
  const reviewWith = (changes: { row?: Partial<FinnegansImportRow>; rangeInProgress?: boolean; exportState?: Partial<FinnegansPreviewEntry["exportState"]> }) => ({
    entries: [{ noveltyId: base.noveltyId, row: { ...base.row, ...changes.row }, rangeInProgress: changes.rangeInProgress ?? base.rangeInProgress, exportState: { ...base.exportState, ...changes.exportState } }],
  }) as FinnegansSelectionReview;

  it("sin diferencias no marca nada", () => {
    expect(changedSincePreview(reviewWith({}), entries).size).toBe(0);
  });

  it.each([
    ["nombre", { row: { employeeName: "Gomez, Ana María" } }],
    ["detalle", { row: { detail: "Vacaciones anuales" } }],
    ["aviso de repetida", { row: { aviso: "FILA_IDENTICA" as const } }],
    ["rango en curso", { rangeInProgress: true }],
    ["exportada por otra persona", { exportState: { status: "EXPORTED" as const, fileCount: 1, lastBatchId: "b-9" } }],
    ["otro archivo con la misma novedad", { exportState: { fileCount: 3 } }],
    ["último archivo distinto", { exportState: { lastBatchId: "b-2" } }],
  ])("marca el cambio de %s", (_label, changes) => {
    expect([...changedSincePreview(reviewWith(changes), entries)]).toEqual([base.noveltyId]);
  });
});

describe("finnegansSelection — errores para RRHH", () => {
  const api = (status: number, code: string, message = "Detalle técnico") => new ApiError(message, code, status);

  it("sin respuesta o con un error del servidor, el resultado de exportar es incierto y se reintenta con la misma key", () => {
    for (const error of [new TypeError("Failed to fetch"), api(500, "INTERNAL"), api(502, "BAD_GATEWAY")]) {
      expect(describeExportFailure(error, "export")).toMatchObject({ action: "unknown-outcome", message: expect.stringMatching(/sin crear otra versión/) });
    }
    expect(describeExportFailure(new TypeError("Failed to fetch"), "review").action).toBe("unknown-outcome");
  });

  it("decide la acción según el rechazo y nunca muestra códigos técnicos", () => {
    const cases: Array<[string, number, string]> = [
      ["FINNEGANS_EXPORT_CONTENT_CHANGED", 409, "review-again"],
      ["FINNEGANS_EXPORT_IDEMPOTENCY_KEY_CONFLICT", 409, "review-again"],
      ["FINNEGANS_EXPORT_SELECTION_NOT_EXPORTABLE", 409, "refresh-selection"],
      ["FINNEGANS_EXPORT_NOT_READY", 409, "refresh-selection"],
      ["FINNEGANS_EXPORT_REEXPORT_CONFIRMATION_REQUIRED", 409, "confirm"],
      ["FINNEGANS_EXPORT_REASON_REQUIRED", 400, "confirm"],
      ["FORBIDDEN", 403, "blocked"],
      ["VALIDATION_ERROR", 400, "blocked"],
    ];
    for (const [code, status, action] of cases) {
      const failure = describeExportFailure(api(status, code), "export");
      expect(failure.action, code).toBe(action);
      expect(failure.message).not.toMatch(/FINNEGANS_|FORBIDDEN|VALIDATION|Detalle técnico/);
    }
  });

  it("Codex 2/3 P2: días de cobertura en revisión actualizan la selección y conservan el mensaje del servidor", () => {
    for (const stage of ["review", "export"] as const) {
      expect(describeExportFailure(api(409, "FINNEGANS_EXPORT_COVERAGE_REVIEW_PENDING", "Perez, Luis tiene días en revisión."), stage))
        .toEqual({ action: "refresh-selection", message: "Perez, Luis tiene días en revisión." });
    }
  });

  it("los mensajes que el backend ya escribe para RRHH se muestran tal cual", () => {
    for (const code of ["FINNEGANS_EXPORT_APPLICATION_DATE_OUT_OF_RANGE", "FINNEGANS_EXPORT_XLS_ROW_LIMIT_EXCEEDED", "FINNEGANS_EXPORT_XLS_CELL_TOO_LONG", "FINNEGANS_EXPORT_TOO_MANY_CANDIDATES"]) {
      expect(describeExportFailure(api(422, code, "Mensaje para RRHH"), "review")).toEqual({ action: "blocked", message: "Mensaje para RRHH" });
    }
  });
});

// FN6-5 (plan §24.10): la selección después de corregir una novedad bloqueada.
describe("finnegansSelection — selección después de una corrección (FN6-5)", () => {
  it("conserva la selección manual y suma la corregida si quedó exportable y nunca se exportó", () => {
    const entries = [entry("a", "NEW"), entry("b", "NEW"), entry("fixed", "NEW")];
    expect([...selectionAfterFix(new Set(["b"]), entries, ["fixed"])].sort()).toEqual(["b", "fixed"]);
  });

  it("una corregida ya exportada (modificada o no) no se elige sola", () => {
    for (const status of ["EXPORTED", "MODIFIED"] as const) {
      const entries = [entry("b", "NEW"), entry("fixed", status)];
      expect([...selectionAfterFix(new Set(["b"]), entries, ["fixed"])]).toEqual(["b"]);
    }
  });

  it("si sigue bloqueada o ya no está en el período, no se agrega; la manual se poda como siempre", () => {
    expect([...selectionAfterFix(new Set(["b", "gone"]), [entry("b", "NEW"), entry("fixed", "NEW", false)], ["fixed"])]).toEqual(["b"]);
    expect([...selectionAfterFix(new Set(["b"]), [entry("b", "NEW")], ["fixed"])]).toEqual(["b"]);
  });

  it("al volver de configurar un tipo, suma todas las que se fueron a corregir y quedaron listas sin exportar", () => {
    const entries = [entry("b", "NEW"), entry("t1", "NEW"), entry("t2", "MODIFIED"), entry("t3", "NEW", false)];
    expect([...selectionAfterFix(new Set(["b"]), entries, ["t1", "t2", "t3"])].sort()).toEqual(["b", "t1"]);
  });

  it("blockedByTheSameFix: las bloqueadas del mismo tipo o de la misma persona, según la corrección", () => {
    const blocked = (id: string, fixes: FinnegansPreviewEntry["fixes"], noveltyTypeId: string, employeeId: string): FinnegansPreviewEntry => ({ ...entry(id, "NEW", false), fixes, noveltyTypeId, employeeId });
    const list = [blocked("x", ["NOVELTY_TYPE"], "t-1", "e-1"), blocked("y", ["NOVELTY_TYPE", "COVERAGE"], "t-1", "e-2"), blocked("z", ["COVERAGE"], "t-2", "e-1"), blocked("w", ["NOVELTY"], "t-1", "e-1"), entry("ok", "NEW")];
    expect(blockedByTheSameFix(list, list[0]!, "NOVELTY_TYPE")).toEqual(["x", "y"]);
    expect(blockedByTheSameFix(list, list[2]!, "COVERAGE")).toEqual(["z"]);
    expect(blockedByTheSameFix(list, list[1]!, "COVERAGE")).toEqual(["y"]);
  });
});
