import type { WorkBook } from "xlsx";
import type { FinnegansExportRow, FinnegansImportRow } from "../services/api/finnegansExportApiService";

// FN4 (docs/plans/FINNEGANS_NOVELTIES_INTEGRATION_PLAN.md §4): encabezados y
// orden oficiales de la importación de novedades de Finnegans.
export const FINNEGANS_IMPORT_COLUMNS = [
  "LEGAJO",
  "NOVEDAD",
  "CENTROCOSTO",
  "VALOR1",
  "DATOADICIONAL",
  "FECHAAPLICACION",
  "FECHADESDE",
  "FECHAHASTA",
  "DESCRIPCION",
] as const;

/** Hoja que espera la importación (D2). */
export const FINNEGANS_IMPORT_SHEET = "Sheet0";

/**
 * FN4 §20 (Codex Review 1/3, P1): una hoja BIFF8 admite 65.536 filas con la
 * cabecera. Nunca se trunca, divide ni agrega otra hoja: se rechaza.
 */
export const FINNEGANS_XLS_MAX_DATA_ROWS = 65_535;

export class FinnegansXlsRowLimitError extends Error {
  constructor(rowCount: number) {
    super(xlsRowLimitMessage(rowCount));
    this.name = "FinnegansXlsRowLimitError";
  }
}

/**
 * FN4 §21 (Codex Review 2/3, P1): con `bookSST` los textos no se recortan a 255,
 * pero SheetJS 0.18.5 no puede partir un texto entre registros BIFF: más de
 * 4.110 unidades UTF-16 en una celda cuelga la escritura. Se rechaza antes
 * (mismo límite que el backend); nunca se trunca.
 */
export const FINNEGANS_XLS_MAX_CELL_LENGTH = 4_110;

export class FinnegansXlsCellTooLongError extends Error {
  constructor(row: number, column: string, length: number) {
    super(`La columna ${column} de la fila ${row} tiene ${length.toLocaleString("es-AR")} caracteres y el archivo XLS admite hasta ${FINNEGANS_XLS_MAX_CELL_LENGTH.toLocaleString("es-AR")}. Acortá la observación de la novedad y volvé a exportar.`);
    this.name = "FinnegansXlsCellTooLongError";
  }
}

/** Primera celda que no entra en el XLS, o null. */
export function findXlsCellTooLong(rows: FinnegansImportRow[]): FinnegansXlsCellTooLongError | null {
  for (const [index, row] of rows.entries()) {
    for (const column of FINNEGANS_IMPORT_COLUMNS) {
      const length = (row[column] ?? "").length;
      if (length > FINNEGANS_XLS_MAX_CELL_LENGTH) return new FinnegansXlsCellTooLongError(index + 1, column, length);
    }
  }
  return null;
}

export function xlsRowLimitMessage(rowCount: number) {
  return `El archivo XLS admite hasta ${FINNEGANS_XLS_MAX_DATA_ROWS.toLocaleString("es-AR")} novedades y este período tiene ${rowCount.toLocaleString("es-AR")}. No se puede generar el archivo completo.`;
}

const LEGACY_HEADERS = ["Legajo", "Novedad", "Centro de costo", "Valor 1", "Fecha Aplicacion", "Fecha desde", "Fecha hasta"];

type Xlsx = typeof import("xlsx");

/**
 * Libro del formato de importación. Todas las celdas son texto, como el
 * archivo anterior: así LEGAJO conserva sus ceros iniciales y las fechas
 * quedan dd/mm/aaaa. Tipos de celda, fechas y decimales definitivos: FN5,
 * con una importación real en Finnegans.
 */
export function buildFinnegansImportWorkbook(XLSX: Xlsx, rows: FinnegansImportRow[]): WorkBook {
  if (rows.length > FINNEGANS_XLS_MAX_DATA_ROWS) throw new FinnegansXlsRowLimitError(rows.length);
  const tooLong = findXlsCellTooLong(rows);
  if (tooLong) throw tooLong;
  const sheetRows = [[...FINNEGANS_IMPORT_COLUMNS], ...rows.map((row) => FINNEGANS_IMPORT_COLUMNS.map((column) => row[column] ?? ""))];
  const worksheet = XLSX.utils.aoa_to_sheet(sheetRows, { cellDates: false });
  worksheet["!cols"] = [{ wch: 10 }, { wch: 12 }, { wch: 12 }, { wch: 8 }, { wch: 14 }, { wch: 16 }, { wch: 12 }, { wch: 12 }, { wch: 40 }];
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, worksheet, FINNEGANS_IMPORT_SHEET);
  return workbook;
}

/** FN4 §21: BIFF8 con tabla de textos compartidos (conserva textos de más de 255 caracteres). */
export const FINNEGANS_XLS_WRITE_OPTIONS = { bookType: "biff8", bookSST: true } as const;

/** Excel 97-2003 auténtico (BIFF8, contenedor OLE2), no un XLSX renombrado. */
export async function downloadFinnegansImportXls(rows: FinnegansImportRow[], period: string) {
  const XLSX = await import("xlsx");
  XLSX.writeFile(buildFinnegansImportWorkbook(XLSX, rows), `finnegans_novedades_${period}.xls`, FINNEGANS_XLS_WRITE_OPTIONS);
}

/** Formato anterior (LEGACY_V1, siete columnas), para descargar versiones históricas XLSX/CSV. */
export async function downloadLegacyFinnegansFile(rows: FinnegansExportRow[], period: string, format: "XLSX" | "CSV") {
  const XLSX = await import("xlsx");
  const worksheet = XLSX.utils.aoa_to_sheet([
    LEGACY_HEADERS,
    ...rows.map((row) => [row.legajo, row.novedad, row.centroCosto, row.valor1, row.fechaAplicacion, row.fechaDesde, row.fechaHasta]),
  ]);
  rows.forEach((row, index) => {
    worksheet[`A${index + 2}`] = { t: "s", v: row.legajo, z: "@" };
  });
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, worksheet, "Novedades");
  if (format === "CSV") {
    XLSX.writeFile(workbook, `finnegans_novedades_${period}.csv`, { bookType: "csv" });
  } else {
    worksheet["!cols"] = [{ wch: 14 }, { wch: 18 }, { wch: 18 }, { wch: 12 }, { wch: 18 }, { wch: 14 }, { wch: 14 }];
    XLSX.writeFile(workbook, `finnegans_novedades_${period}.xlsx`, { compression: true });
  }
}
