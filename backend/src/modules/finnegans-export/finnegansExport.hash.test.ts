import { describe, expect, it } from "vitest";
import { computeConfirmationFingerprint, computeExportHash, computeImportHash, computeSelectionHash, type FingerprintInput, type HashableExportRow } from "./finnegansExport.hash";

function row(overrides: Partial<HashableExportRow> = {}): HashableExportRow {
  return {
    legajo: "100",
    noveltyCode: "VAC",
    costCenter: "",
    value1: "5",
    applicationDate: "01/07/2026",
    validFrom: "01/07/2026",
    validTo: "05/07/2026",
    ...overrides,
  };
}

describe("computeExportHash — Etapa 15L.4 §13", () => {
  it("es determinista: mismo input, mismo hash", () => {
    const rows = [row()];
    expect(computeExportHash(rows)).toBe(computeExportHash(rows));
  });

  it("mismas filas en distinto orden dan el mismo hash", () => {
    const a = row({ legajo: "100" });
    const b = row({ legajo: "200" });
    expect(computeExportHash([a, b])).toBe(computeExportHash([b, a]));
  });

  it("un dataset con contenido distinto da un hash distinto", () => {
    const original = computeExportHash([row({ value1: "5" })]);
    const changed = computeExportHash([row({ value1: "6" })]);
    expect(changed).not.toBe(original);
  });

  it("no depende de ids — sólo usa las 7 columnas exportadas", () => {
    const rows = [row()];
    expect(computeExportHash(rows)).toBe(computeExportHash(rows.map((item) => ({ ...item }))));
  });

  it("dataset vacío tiene un hash estable", () => {
    expect(computeExportHash([])).toBe(computeExportHash([]));
  });

  it("produce un hex de 64 caracteres (SHA-256)", () => {
    expect(computeExportHash([row()])).toMatch(/^[0-9a-f]{64}$/);
  });
});

// FN3 (docs/plans/FINNEGANS_NOVELTIES_INTEGRATION_PLAN.md §13): hash del
// contenido de nueve columnas, el que RRHH confirma (D7).
describe("computeImportHash — FN3", () => {
  const importRow = (overrides: Partial<HashableExportRow & { additionalData: string; description: string }> = {}) => ({ ...row(), additionalData: "", description: "", ...overrides });

  it("es independiente del orden y distinto del hash histórico para las mismas filas", () => {
    const a = importRow({ legajo: "100" });
    const b = importRow({ legajo: "200" });
    expect(computeImportHash([a, b])).toBe(computeImportHash([b, a]));
    expect(computeImportHash([a])).not.toBe(computeExportHash([a]));
  });

  it("cambia con la descripción, el dato adicional, la fecha de aplicación o los ceros del legajo", () => {
    const base = computeImportHash([importRow()]);
    expect(computeImportHash([importRow({ description: "x" })])).not.toBe(base);
    expect(computeImportHash([importRow({ additionalData: "x" })])).not.toBe(base);
    expect(computeImportHash([importRow({ applicationDate: "31/07/2026" })])).not.toBe(base);
    expect(computeImportHash([importRow({ legajo: "0100" })])).not.toBe(base);
  });

  it("filas idénticas repetidas cuentan: dos filas iguales no equivalen a una", () => {
    expect(computeImportHash([importRow(), importRow()])).not.toBe(computeImportHash([importRow()]));
  });
});

// FN3 §15: los hashes de contenido no cambian (lotes históricos comparables) y
// la huella de confirmación es otra cosa.
describe("hashes de contenido — valores fijos", () => {
  const pinned = row({ legajo: "00100" });
  it("computeExportHash conserva el valor de 15L.4 (calculado con el código de b096029)", () => {
    expect(computeExportHash([pinned])).toBe("0f58632a16b77b1e8dda8ff72982a445b5d14cc9b71810148e3c10eada08e724");
  });
  it("computeImportHash conserva su valor", () => {
    expect(computeImportHash([{ ...pinned, additionalData: "", description: "Reposo" }])).toBe("7deddd0d82afb3b30fbd0833b7eac56b792793687a738c6076dc1f081f4d3d45");
  });
});

describe("computeConfirmationFingerprint — FN3 §15 / FN6", () => {
  const fpRow = (overrides: Partial<FingerprintInput["rows"][number]> = {}) => ({ noveltyId: "n-1", employeeId: "e-1", rangeFrom: "2026-09-05", rangeTo: "2026-09-06", columns: ["00100", "VAC", "", "1", "", "30/09/2026", "", "", ""], employeeName: "Gomez, Ana", detail: "Vacaciones", warning: null, fileCount: 0, lastBatchId: null, ...overrides });
  const input = (overrides: Partial<FingerprintInput> = {}): FingerprintInput => ({ layout: "FINNEGANS_IMPORT_V1", applicationDate: "2026-09-30", warnings: { total: 0, overlappingRanges: 0, sameDates: 0, identicalRows: 0 }, selectionHash: computeSelectionHash(["n-1", "n-2"]), rows: [fpRow(), fpRow({ noveltyId: "n-2" })], ...overrides });
  const base = computeConfirmationFingerprint(input());

  it("es determinista e independiente del orden de filas y de claves del resumen", () => {
    expect(computeConfirmationFingerprint(input({ rows: [...input().rows].reverse() }))).toBe(base);
    expect(computeConfirmationFingerprint(input({ warnings: { identicalRows: 0, sameDates: 0, overlappingRanges: 0, total: 0 } }))).toBe(base);
  });

  it.each([
    ["la identidad de una novedad", { rows: [fpRow(), fpRow({ noveltyId: "n-3" })] }],
    ["el rango real (aunque no se exporte)", { rows: [fpRow(), fpRow({ noveltyId: "n-2", rangeTo: "2026-09-07" })] }],
    ["el aviso de una fila", { rows: [fpRow(), fpRow({ noveltyId: "n-2", warning: "RANGO_SUPERPUESTO" })] }],
    ["el resumen de advertencias", { warnings: { total: 2, overlappingRanges: 2, sameDates: 0, identicalRows: 0 } }],
    ["la fecha de aplicación", { applicationDate: "2026-09-15" }],
    ["el layout", { layout: "LEGACY_V1" }],
    ["una columna exportada", { rows: [fpRow(), fpRow({ noveltyId: "n-2", columns: ["00100", "VAC", "", "2", "", "30/09/2026", "", "", ""] })] }],
    ["la selección", { selectionHash: computeSelectionHash(["n-1", "n-2", "n-3"]) }],
    ["otra inclusión de una novedad en un archivo del período", { rows: [fpRow(), fpRow({ noveltyId: "n-2", fileCount: 1, lastBatchId: "b-1" })] }],
    ["el último archivo que la incluyó", { rows: [fpRow({ fileCount: 1, lastBatchId: "b-2" }), fpRow({ noveltyId: "n-2" })] }],
  ] as const)("cambia con %s", (_label, overrides) => {
    expect(computeConfirmationFingerprint(input(overrides as Partial<FingerprintInput>))).not.toBe(base);
  });

  // FN6-3: cada campo de la fila (lo que la revisión muestra y el lote guarda) está cubierto.
  it.each([
    ["noveltyId", "n-9"], ["employeeId", "e-9"], ["rangeFrom", "2026-09-01"], ["rangeTo", "2026-09-30"],
    ["columns", ["00100", "VAC", "", "1", "", "30/09/2026", "", "", "otra descripción"]],
    ["employeeName", "Gomez, Ana María"], ["detail", "Vacaciones anuales"],
    ["warning", "MISMAS_FECHAS"], ["fileCount", 3], ["lastBatchId", "b-9"],
  ] as const)("FN6-3: cambia con el campo %s de una fila", (field, value) => {
    expect(Object.keys(fpRow()).sort()).toEqual(["columns", "detail", "employeeId", "employeeName", "fileCount", "lastBatchId", "noveltyId", "rangeFrom", "rangeTo", "warning"]);
    expect(computeConfirmationFingerprint(input({ rows: [fpRow(), fpRow({ noveltyId: "n-2", [field]: value })] }))).not.toBe(base);
  });

  it("no coincide con el hash del contenido exportable", () => {
    expect(base).not.toBe(computeImportHash([]));
  });
});

describe("computeSelectionHash — FN6 (D20)", () => {
  it("es independiente del orden y de repetidos, y SHA-256 hex en minúsculas", () => {
    const hash = computeSelectionHash(["b", "a", "c"]);
    expect(computeSelectionHash(["c", "a", "b", "a"])).toBe(hash);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("cambia si cambia el conjunto", () => {
    expect(computeSelectionHash(["a", "b"])).not.toBe(computeSelectionHash(["a", "b", "c"]));
    expect(computeSelectionHash(["a"])).not.toBe(computeSelectionHash(["b"]));
  });
});
