import { describe, expect, it } from "vitest";
import * as XLSX from "xlsx";
import { buildFinnegansImportWorkbook, FINNEGANS_IMPORT_COLUMNS, FINNEGANS_IMPORT_SHEET, FINNEGANS_XLS_MAX_CELL_LENGTH, FINNEGANS_XLS_MAX_DATA_ROWS, FINNEGANS_XLS_WRITE_OPTIONS, FinnegansXlsCellTooLongError, FinnegansXlsRowLimitError } from "./finnegansExportFile";
import type { FinnegansImportRow } from "../services/api/finnegansExportApiService";

// FN4: el archivo es un Excel 97-2003 auténtico (BIFF8 dentro de un contenedor
// OLE2/CFB), no un XLSX (ZIP) con otra extensión.
const OLE2_SIGNATURE = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
const ZIP_SIGNATURE = [0x50, 0x4b, 0x03, 0x04];

function row(overrides: Partial<FinnegansImportRow>): FinnegansImportRow {
  return {
    LEGAJO: "00123", NOVEDAD: "ENF", CENTROCOSTO: "", VALOR1: "0", DATOADICIONAL: "",
    FECHAAPLICACION: "30/09/2026", FECHADESDE: "07/09/2026", FECHAHASTA: "09/09/2026", DESCRIPCION: "",
    employeeName: "no va al archivo", detail: "no va al archivo", aviso: null,
    ...overrides,
  };
}

function writeXls(rows: FinnegansImportRow[]) {
  return new Uint8Array(XLSX.write(buildFinnegansImportWorkbook(XLSX, rows), { ...FINNEGANS_XLS_WRITE_OPTIONS, type: "array" }) as ArrayBuffer);
}

describe("archivo XLS de importación Finnegans", () => {
  const rows = [
    row({}),
    row({ LEGAJO: "0042", NOVEDAD: "VAC", VALOR1: "1.23456789012345", FECHADESDE: "", FECHAHASTA: "", DESCRIPCION: "Reposo médico, con acentos" }),
    row({ LEGAJO: "7", VALOR1: "", FECHAAPLICACION: "" }),
  ];
  const bytes = writeXls(rows);

  it("tiene la firma binaria OLE2 de BIFF8, no la de un XLSX", () => {
    expect([...bytes.slice(0, 8)]).toEqual(OLE2_SIGNATURE);
    expect([...bytes.slice(0, 4)]).not.toEqual(ZIP_SIGNATURE);
  });

  it("al releerlo: una sola hoja Sheet0, encabezados oficiales en orden y sólo las nueve columnas", () => {
    const workbook = XLSX.read(bytes, { type: "array" });
    expect(workbook.SheetNames).toEqual([FINNEGANS_IMPORT_SHEET]);
    const sheet = workbook.Sheets[FINNEGANS_IMPORT_SHEET]!;
    const matrix = XLSX.utils.sheet_to_json<string[]>(sheet, { header: 1, raw: false, defval: "" });
    expect(matrix[0]).toEqual([...FINNEGANS_IMPORT_COLUMNS]);
    expect(sheet["!ref"]).toBe("A1:I4");
  });

  it("relee fechas y valores numéricos, legajos de texto y celdas vacías", () => {
    const sheet = XLSX.read(bytes, { type: "array", cellDates: false, cellNF: true }).Sheets[FINNEGANS_IMPORT_SHEET]!;
    expect(sheet.A2).toMatchObject({ t: "s", v: "00123" });
    expect(sheet.A3).toMatchObject({ t: "s", v: "0042" });
    expect(sheet.D2).toMatchObject({ t: "n", v: 0 });
    expect(sheet.D3).toMatchObject({ t: "n", v: 1.23456789012345 });
    expect(sheet.F2).toMatchObject({ t: "n", v: 46295, z: "dd/mm/yyyy", w: "30/09/2026" });
    expect(sheet.G2).toMatchObject({ t: "n", v: 46272, z: "dd/mm/yyyy", w: "07/09/2026" });
    expect(sheet.H2).toMatchObject({ t: "n", v: 46274, z: "dd/mm/yyyy", w: "09/09/2026" });
    expect(sheet.G3).toBeUndefined();
    expect(sheet.H3).toBeUndefined();
    expect(sheet.D4).toBeUndefined();
    expect(sheet.F4).toBeUndefined();
    expect(sheet.I3).toMatchObject({ t: "s", v: "Reposo médico, con acentos" });
  });
});

// FN4 §20 (Codex Review 1/3, P1): límite de BIFF8, sin truncar ni dividir.
describe("límite de filas del XLS", () => {
  const many = (count: number) => Array.from({ length: count }, (_value, index) => row({ LEGAJO: String(index).padStart(6, "0") }));

  it("65.534 filas: se arma completo", () => {
    expect(buildFinnegansImportWorkbook(XLSX, many(65_534)).Sheets[FINNEGANS_IMPORT_SHEET]!["!ref"]).toBe("A1:I65535");
  });

  it("65.535 filas (el máximo): el BIFF8 escrito y releído conserva todas, la última incluida", () => {
    expect(FINNEGANS_XLS_MAX_DATA_ROWS).toBe(65_535);
    const sheet = XLSX.read(writeXls(many(65_535)), { type: "array" }).Sheets[FINNEGANS_IMPORT_SHEET]!;
    expect(sheet["!ref"]).toBe("A1:I65536");
    expect(sheet.A65536).toMatchObject({ t: "s", v: "065534" });
  }, 60_000);

  it("65.536 filas: error explícito, sin generar ningún libro", () => {
    expect(() => buildFinnegansImportWorkbook(XLSX, many(65_536))).toThrow(FinnegansXlsRowLimitError);
    expect(() => buildFinnegansImportWorkbook(XLSX, many(65_536))).toThrow(/admite hasta 65\.535 novedades y este período tiene 65\.536/);
  });
});

// FN4 §21 (Codex Review 2/3, P1): descripciones largas sin truncar.
describe("descripciones largas en el XLS", () => {
  const text = (length: number) => "Reposo médico «ñ€» <&> \"comillas\" 'apóstrofo' ".repeat(Math.ceil(length / 40)).slice(0, length);

  it.each([255, 256, 800, FINNEGANS_XLS_MAX_CELL_LENGTH])("%i caracteres con tildes y especiales: se escriben y releen completos", (length) => {
    const description = text(length);
    const bytes = writeXls([row({ DESCRIPCION: description }), row({ LEGAJO: "0042", DESCRIPCION: text(300) })]);
    expect([...bytes.slice(0, 8)]).toEqual(OLE2_SIGNATURE);
    const workbook = XLSX.read(bytes, { type: "array" });
    expect(workbook.SheetNames).toEqual([FINNEGANS_IMPORT_SHEET]);
    const sheet = workbook.Sheets[FINNEGANS_IMPORT_SHEET]!;
    expect(XLSX.utils.sheet_to_json<string[]>(sheet, { header: 1, raw: true, defval: "" })[0]).toEqual([...FINNEGANS_IMPORT_COLUMNS]);
    expect(sheet.I2).toMatchObject({ t: "s", v: description });
    expect((sheet.I2!.v as string).length).toBe(length);
    expect(sheet.A2).toMatchObject({ t: "s", v: "00123" });
    expect(sheet.A3).toMatchObject({ t: "s", v: "0042" });
  });

  it("4.111 caracteres: error explícito antes de escribir (nunca se trunca ni se cuelga)", () => {
    expect(FINNEGANS_XLS_MAX_CELL_LENGTH).toBe(4_110);
    expect(() => buildFinnegansImportWorkbook(XLSX, [row({}), row({ DESCRIPCION: text(4_111) })])).toThrow(FinnegansXlsCellTooLongError);
    expect(() => buildFinnegansImportWorkbook(XLSX, [row({}), row({ DESCRIPCION: text(4_111) })])).toThrow(/columna DESCRIPCION de la fila 2 tiene 4\.111 caracteres/);
  });
});
