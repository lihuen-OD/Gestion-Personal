import { describe, expect, it } from "vitest";
import { assertXlsCellLengths, assertXlsRowLimit, FINNEGANS_XLS_MAX_CELL_LENGTH, describeDuplicateWarnings, FINNEGANS_IMPORT_COLUMNS, FINNEGANS_XLS_MAX_DATA_ROWS, markDuplicateWarnings, resolveApplicationDate, toImportRow, type FinnegansDuplicateWarning, type FinnegansDuplicateWarningSummary, type FinnegansImportRow } from "./finnegansExport.import";
import type { DatasetRow } from "./finnegansExport.rows";

// FN3 (docs/plans/FINNEGANS_NOVELTIES_INTEGRATION_PLAN.md §13): D3, columnas
// oficiales, legajos con ceros y advertencias D11.

function entry(overrides: { legajo?: string; code?: string; value?: string; from?: string; to?: string; description?: string; validFrom?: string; validTo?: string; id?: string } = {}): DatasetRow {
  return {
    employeeId: "emp-1",
    ready: true,
    hasNonClosureBlocker: false,
    reasonCodes: [],
    reviewDays: 0,
    description: overrides.description ?? "",
    rangeFromKey: overrides.from ?? "2026-11-02",
    rangeToKey: overrides.to ?? overrides.from ?? "2026-11-02",
    row: {
      Legajo: overrides.legajo ?? "00123",
      Novedad: overrides.code ?? "ENF",
      "Centro de costo": "",
      "Valor 1": overrides.value ?? "0",
      "Fecha Aplicación": "02/11/2026",
      "Fecha desde": overrides.validFrom ?? "",
      "Fecha hasta": overrides.validTo ?? "",
      sourceId: overrides.id ?? "nov-1",
      employeeId: "emp-1",
      employeeName: "Gómez, Ana",
      detail: "Enfermedad",
      estado: "LISTO",
    },
  };
}

const importRows = (entries: DatasetRow[]) => {
  const rows = entries.map((item) => toImportRow(item, "30/11/2026"));
  return { rows, summary: markDuplicateWarnings(rows, entries) };
};

describe("resolveApplicationDate (D3)", () => {
  it.each([
    ["2026-11", "2026-11-30"],
    ["2026-12", "2026-12-31"],
    ["2028-02", "2028-02-29"],
    ["2026-02", "2026-02-28"],
  ])("por defecto, último día de %s → %s", (period, expected) => expect(resolveApplicationDate(period)).toBe(expected));

  it.each(["2026-11-01", "2026-11-15", "2026-12-01", "2026-12-31"])("acepta %s (período o mes siguiente)", (date) => {
    expect(resolveApplicationDate("2026-11", date)).toBe(date);
  });

  it("diciembre admite hasta el 31 de enero siguiente", () => expect(resolveApplicationDate("2026-12", "2027-01-31")).toBe("2027-01-31"));

  it.each(["2026-10-31", "2027-01-01", "2026-11-31", "2026-02-30", "no-es-fecha"])("rechaza %s con 400", (date) => {
    expect(() => resolveApplicationDate("2026-11", date)).toThrow(expect.objectContaining({ statusCode: 400, code: "FINNEGANS_EXPORT_APPLICATION_DATE_OUT_OF_RANGE" }));
  });
});

describe("toImportRow", () => {
  it("nueve columnas en el orden oficial, legajo con ceros como texto, centro de costo y dato adicional vacíos", () => {
    const row = toImportRow(entry({ description: "Reposo", validFrom: "02/11/2026", validTo: "05/11/2026" }), "30/11/2026");
    expect(FINNEGANS_IMPORT_COLUMNS.map((column) => row[column])).toEqual(["00123", "ENF", "", "0", "", "30/11/2026", "02/11/2026", "05/11/2026", "Reposo"]);
    expect(FINNEGANS_IMPORT_COLUMNS).toEqual(["LEGAJO", "NOVEDAD", "CENTROCOSTO", "VALOR1", "DATOADICIONAL", "FECHAAPLICACION", "FECHADESDE", "FECHAHASTA", "DESCRIPCION"]);
  });
});

describe("markDuplicateWarnings (D11)", () => {
  it("sin coincidencias: sin advertencias", () => {
    const { rows, summary } = importRows([entry({ id: "a" }), entry({ id: "b", code: "OTRO" }), entry({ id: "c", legajo: "00124" }), entry({ id: "d", from: "2026-11-10", value: "5" })]);
    expect(summary).toEqual({ total: 0, overlappingRanges: 0, sameDates: 0, identicalRows: 0 });
    expect(rows.every((row) => row.aviso === null)).toBe(true);
  });

  it("rango superpuesto: mismo legajo y código, rangos que se cruzan con fechas distintas", () => {
    const { rows, summary } = importRows([entry({ from: "2026-11-02", to: "2026-11-06", value: "1" }), entry({ from: "2026-11-05", to: "2026-11-09", value: "2" })]);
    expect(rows.map((row) => row.aviso)).toEqual(["RANGO_SUPERPUESTO", "RANGO_SUPERPUESTO"]);
    expect(summary).toMatchObject({ total: 2, overlappingRanges: 2 });
  });

  it("mismas fechas: mismo rango, con valor o descripción distintos", () => {
    const { rows } = importRows([entry({ description: "A" }), entry({ description: "B" })]);
    expect(rows.map((row) => row.aviso)).toEqual(["MISMAS_FECHAS", "MISMAS_FECHAS"]);
  });

  it("fila idéntica: las nueve columnas iguales, aunque los rangos internos difieran (vigencia no exportada)", () => {
    const { rows, summary } = importRows([entry({ from: "2026-11-02" }), entry({ from: "2026-11-20" })]);
    expect(rows.map((row) => row.aviso)).toEqual(["FILA_IDENTICA", "FILA_IDENTICA"]);
    expect(summary).toEqual({ total: 2, overlappingRanges: 0, sameDates: 0, identicalRows: 2 });
  });

  it("cada fila informa sólo la categoría más fuerte y nunca se elimina ni fusiona nada", () => {
    const entries = [entry({ id: "a" }), entry({ id: "b" }), entry({ id: "c", description: "otra" }), entry({ id: "d", from: "2026-11-01", to: "2026-11-03", value: "9" })];
    const { rows, summary } = importRows(entries);
    expect(rows).toHaveLength(4);
    expect(rows.map((row) => row.aviso)).toEqual(["FILA_IDENTICA", "FILA_IDENTICA", "MISMAS_FECHAS", "RANGO_SUPERPUESTO"]);
    expect(summary).toEqual({ total: 4, overlappingRanges: 1, sameDates: 1, identicalRows: 2 });
    expect(describeDuplicateWarnings(summary)).toBe("2 filas idénticas, 1 fila con las mismas fechas, 1 fila con rangos superpuestos");
  });
});

// FN3 §16: la versión O(n log n) tiene que dar exactamente lo mismo que la
// comparación de a pares original (copiada acá como referencia).
const RANK: Record<FinnegansDuplicateWarning, number> = { RANGO_SUPERPUESTO: 1, MISMAS_FECHAS: 2, FILA_IDENTICA: 3 };
function referenceMarkDuplicateWarnings(rows: FinnegansImportRow[], entries: readonly DatasetRow[]): FinnegansDuplicateWarningSummary {
  const exportedKey = (row: FinnegansImportRow) => FINNEGANS_IMPORT_COLUMNS.map((column) => row[column]).join("\u0000");
  const keys = rows.map(exportedKey);
  const groups = new Map<string, number[]>();
  rows.forEach((row, index) => {
    const key = `${row.LEGAJO}\u0000${row.NOVEDAD}`;
    groups.set(key, [...(groups.get(key) ?? []), index]);
  });
  const raise = (index: number, warning: FinnegansDuplicateWarning) => {
    const current = rows[index]!.aviso;
    if (!current || RANK[warning] > RANK[current]) rows[index]!.aviso = warning;
  };
  for (const indexes of groups.values()) {
    for (let i = 0; i < indexes.length; i += 1) {
      for (let j = i + 1; j < indexes.length; j += 1) {
        const [a, b] = [indexes[i]!, indexes[j]!];
        const [left, right] = [entries[a]!, entries[b]!];
        let warning: FinnegansDuplicateWarning | null = null;
        if (keys[a] === keys[b]) warning = "FILA_IDENTICA";
        else if (left.rangeFromKey === right.rangeFromKey && left.rangeToKey === right.rangeToKey) warning = "MISMAS_FECHAS";
        else if (left.rangeFromKey <= right.rangeToKey && right.rangeFromKey <= left.rangeToKey) warning = "RANGO_SUPERPUESTO";
        if (warning) { raise(a, warning); raise(b, warning); }
      }
    }
  }
  const count = (warning: FinnegansDuplicateWarning) => rows.filter((row) => row.aviso === warning).length;
  const summary = { overlappingRanges: count("RANGO_SUPERPUESTO"), sameDates: count("MISMAS_FECHAS"), identicalRows: count("FILA_IDENTICA") };
  return { total: summary.overlappingRanges + summary.sameDates + summary.identicalRows, ...summary };
}

// Generador determinista (sin Math.random: reproducible en CI).
function seeded(seed: number) {
  let state = seed >>> 0;
  return (max: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state % max;
  };
}
const dayKey = (offset: number) => {
  const date = new Date(Date.UTC(2026, 0, 1) + offset * 86_400_000);
  return date.toISOString().slice(0, 10);
};
function randomEntries(count: number, seed: number, options: { span: number; maxLength: number; legajos: number; codes: number; values: number }) {
  const next = seeded(seed);
  return Array.from({ length: count }, (_, index) => {
    const start = next(options.span);
    return entry({
      id: `n-${index}`,
      legajo: `00${next(options.legajos)}`,
      code: `C${next(options.codes)}`,
      value: String(next(options.values)),
      from: dayKey(start),
      to: dayKey(start + next(options.maxLength)),
      description: next(4) === 0 ? "nota" : "",
    });
  });
}
function compareWithReference(entries: DatasetRow[]) {
  const current = entries.map((item) => toImportRow(item, "30/11/2026"));
  const reference = entries.map((item) => toImportRow(item, "30/11/2026"));
  const summary = markDuplicateWarnings(current, entries);
  expect(summary).toEqual(referenceMarkDuplicateWarnings(reference, entries));
  expect(current).toEqual(reference);
  return summary;
}

describe("markDuplicateWarnings — FN3 §16 (equivalencia con la comparación de a pares)", () => {
  it.each([
    ["contenidos", [["2026-11-01", "2026-11-30"], ["2026-11-10", "2026-11-12"]]],
    ["consecutivos (no se superponen)", [["2026-11-01", "2026-11-05"], ["2026-11-06", "2026-11-09"]]],
    ["que se tocan en un día", [["2026-11-01", "2026-11-05"], ["2026-11-05", "2026-11-09"]]],
    ["superpuestos en cadena", [["2026-11-01", "2026-11-05"], ["2026-11-04", "2026-11-08"], ["2026-11-07", "2026-11-12"], ["2026-11-20", "2026-11-21"]]],
    ["idénticos", [["2026-11-01", "2026-11-05"], ["2026-11-01", "2026-11-05"]]],
    ["de un día", [["2026-11-03", "2026-11-03"], ["2026-11-03", "2026-11-03"], ["2026-11-02", "2026-11-04"]]],
  ])("rangos %s", (_label, ranges) => {
    compareWithReference(ranges.map(([from, to], index) => entry({ id: `n-${index}`, from, to, value: String(index) })));
  });

  it("coincidencias múltiples con las tres categorías en un mismo grupo, más grupos de otro legajo y otro código", () => {
    const entries = [
      entry({ id: "a" }), entry({ id: "b" }), entry({ id: "c" }),
      entry({ id: "d", value: "7" }), entry({ id: "e", value: "8" }),
      entry({ id: "f", from: "2026-11-01", to: "2026-11-02", value: "9" }),
      entry({ id: "g", from: "2026-11-20", to: "2026-11-25", value: "1" }), entry({ id: "h", from: "2026-11-24", to: "2026-11-28", value: "2" }),
      entry({ id: "i", from: "2026-11-29", to: "2026-11-30", value: "3" }),
      entry({ id: "j", legajo: "00999" }), entry({ id: "k", code: "OTRA" }), entry({ id: "l", code: "OTRA", value: "5" }),
    ];
    const summary = compareWithReference(entries);
    expect(summary).toEqual({ total: 10, identicalRows: 3, sameDates: 4, overlappingRanges: 3 });
  });

  it.each([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20])("aleatorio, semilla %i", (seed) => {
    const options = seed % 2
      ? { span: 20, maxLength: 4, legajos: 3, codes: 2, values: 3 }
      : { span: 200, maxLength: 30, legajos: 2, codes: 1, values: 6 };
    compareWithReference(randomEntries(300, seed, options));
  });

  it.each([1_000, 10_000])("volumen: %i filas en un mismo grupo (legajo y código), con las tres categorías", (count) => {
    // Sin umbrales de tiempo (tiempos medidos fuera de CI, plan §16).
    const entries = randomEntries(count, count, { span: count * 4, maxLength: 4, legajos: 1, codes: 1, values: count * 4 });
    const summary = compareWithReference(entries);
    expect(summary.identicalRows && summary.sameDates && summary.overlappingRanges).toBeGreaterThan(0);
  }, 60_000);
});

// FN4 §20 (Codex Review 1/3 de FN4, P1): límite de filas de una hoja BIFF8.
describe("assertXlsRowLimit", () => {
  it("admite hasta 65.535 filas de datos (65.536 con la cabecera)", () => {
    expect(FINNEGANS_XLS_MAX_DATA_ROWS).toBe(65_535);
    expect(() => assertXlsRowLimit(65_534)).not.toThrow();
    expect(() => assertXlsRowLimit(65_535)).not.toThrow();
  });

  it("65.536 filas: 422 explícito con la cantidad y el máximo", () => {
    expect(() => assertXlsRowLimit(65_536)).toThrow(expect.objectContaining({ statusCode: 422, code: "FINNEGANS_EXPORT_XLS_ROW_LIMIT_EXCEEDED", details: { rowCount: 65_536, maxRows: 65_535 } }));
  });
});

// FN4 §21 (Codex Review 2/3 de FN4, P1): largo máximo por celda del XLS.
describe("assertXlsCellLengths", () => {
  const row = (DESCRIPCION: string): FinnegansImportRow => ({
    LEGAJO: "00123", NOVEDAD: "ENF", CENTROCOSTO: "", VALOR1: "0", DATOADICIONAL: "", FECHAAPLICACION: "31/12/2026", FECHADESDE: "", FECHAHASTA: "", DESCRIPCION, aviso: null,
  });
  const text = (length: number) => "Reposo médico «ñ€» ".repeat(Math.ceil(length / 19)).slice(0, length);

  it.each([255, 256, 800, 4_110])("%i caracteres: se admite", (length) => {
    expect(FINNEGANS_XLS_MAX_CELL_LENGTH).toBe(4_110);
    expect(() => assertXlsCellLengths([row(text(length))])).not.toThrow();
  });

  it("4.111 caracteres: 422 explícito con fila, columna y largo, sin el texto", () => {
    expect(() => assertXlsCellLengths([row("ok"), row(text(4_111))])).toThrow(expect.objectContaining({
      statusCode: 422, code: "FINNEGANS_EXPORT_XLS_CELL_TOO_LONG", details: { row: 2, column: "DESCRIPCION", length: 4_111, maxLength: 4_110 },
    }));
  });
});
