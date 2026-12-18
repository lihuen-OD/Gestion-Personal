import { calendarDateKey, isCalendarDateKey, periodCalendarBounds, previousCalendarDateKey } from "../../shared/datetime/argentinaTime";
import { AppError } from "../../shared/errors/AppError";
import type { FinnegansRowStatus } from "./finnegansExport.readiness";
import type { DatasetRow } from "./finnegansExport.rows";

/**
 * FN3 — formato de importación masiva de Finnegans (layout FINNEGANS_IMPORT_V1,
 * docs/plans/FINNEGANS_NOVELTIES_INTEGRATION_PLAN.md §3, §4 y §13). Sólo
 * transforma las filas ya calculadas (las mismas de preview y definitivo):
 * no selecciona novedades ni calcula valores.
 */

/** Nueve columnas oficiales, en el orden exacto de la plantilla `archivo.xls` (hoja `Sheet0`). */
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

export type FinnegansImportColumn = (typeof FINNEGANS_IMPORT_COLUMNS)[number];

/** D11: de la más leve a la más fuerte; cada fila informa sólo la más fuerte. */
export type FinnegansDuplicateWarning = "RANGO_SUPERPUESTO" | "MISMAS_FECHAS" | "FILA_IDENTICA";

export type FinnegansImportRow = Record<FinnegansImportColumn, string> & {
  // Sólo para la tabla de preview y el historial: nunca se escriben en el archivo.
  sourceId?: string;
  employeeId?: string;
  employeeName?: string;
  detail?: string;
  estado?: FinnegansRowStatus;
  aviso: FinnegansDuplicateWarning | null;
};

export interface FinnegansDuplicateWarningSummary {
  /** Filas con alguna advertencia (cada una contada una vez, en su categoría más fuerte). */
  total: number;
  overlappingRanges: number;
  sameDates: number;
  identicalRows: number;
}


function formatDateKey(dateKey: string) {
  return `${dateKey.slice(8, 10)}/${dateKey.slice(5, 7)}/${dateKey.slice(0, 4)}`;
}

/** Último día de un período "YYYY-MM" como "YYYY-MM-DD". */
function lastDayOfPeriod(period: string) {
  return previousCalendarDateKey(calendarDateKey(periodCalendarBounds(period).end));
}

/**
 * FN4 §20 (Codex Review 1/3 de FN4, P1): una hoja BIFF8 admite 65.536 filas,
 * cabecera incluida. Un lote XLS con más filas de datos no podría descargarse
 * íntegro: se rechaza antes de persistirlo y auditarlo. Nunca se trunca ni se
 * divide. No aplica a XLSX/CSV.
 */
export const FINNEGANS_XLS_MAX_DATA_ROWS = 65_535;
/**
 * FN4 §21 (Codex Review 2/3 de FN4, P1): el XLS se escribe con tabla de textos
 * compartidos (SheetJS `bookSST`), que conserva textos de más de 255
 * caracteres. SheetJS 0.18.5 no puede partir un texto entre registros BIFF: el
 * máximo medido es 4.110 unidades UTF-16 por celda (`String#length`). Una celda
 * más larga se rechaza antes de persistir y auditar; nunca se trunca. El límite
 * propio de Finnegans para DESCRIPCION queda para FN5.
 */
export const FINNEGANS_XLS_MAX_CELL_LENGTH = 4_110;

export function assertXlsCellLengths(rows: FinnegansImportRow[]) {
  for (const [index, row] of rows.entries()) {
    for (const column of FINNEGANS_IMPORT_COLUMNS) {
      const length = row[column].length;
      if (length > FINNEGANS_XLS_MAX_CELL_LENGTH) {
        throw new AppError(
          `La columna ${column} de la fila ${index + 1} (legajo ${row.LEGAJO}) tiene ${length.toLocaleString("es-AR")} caracteres y el archivo XLS admite hasta ${FINNEGANS_XLS_MAX_CELL_LENGTH.toLocaleString("es-AR")}. Acortá la observación de la novedad y volvé a exportar.`,
          422,
          "FINNEGANS_EXPORT_XLS_CELL_TOO_LONG",
          { row: index + 1, column, length, maxLength: FINNEGANS_XLS_MAX_CELL_LENGTH },
        );
      }
    }
  }
}

export function assertXlsRowLimit(rowCount: number) {
  if (rowCount > FINNEGANS_XLS_MAX_DATA_ROWS) {
    throw new AppError(
      `El archivo XLS admite hasta ${FINNEGANS_XLS_MAX_DATA_ROWS.toLocaleString("es-AR")} novedades y este período tiene ${rowCount.toLocaleString("es-AR")}. No se generó la exportación.`,
      422,
      "FINNEGANS_EXPORT_XLS_ROW_LIMIT_EXCEEDED",
      { rowCount, maxRows: FINNEGANS_XLS_MAX_DATA_ROWS },
    );
  }
}

/**
 * D3: fecha de aplicación del archivo. Por defecto, el último día del período;
 * RRHH puede elegir cualquier día del período o del mes siguiente. Devuelve la
 * clave "YYYY-MM-DD".
 */
export function resolveApplicationDate(period: string, requested?: string | null): string {
  if (!requested) return lastDayOfPeriod(period);
  const first = `${period}-01`;
  const last = lastDayOfPeriod(calendarDateKey(periodCalendarBounds(period).end).slice(0, 7));
  if (!isCalendarDateKey(requested) || requested < first || requested > last) {
    throw new AppError(
      `La fecha de aplicación debe estar entre el ${formatDateKey(first)} y el ${formatDateKey(last)}.`,
      400,
      "FINNEGANS_EXPORT_APPLICATION_DATE_OUT_OF_RANGE",
    );
  }
  return requested;
}

/** Fecha de aplicación como la escribe el archivo ("dd/mm/aaaa", igual que las demás fechas). */
export function formatApplicationDate(dateKey: string) {
  return formatDateKey(dateKey);
}

export function toImportRow(entry: DatasetRow, applicationDateLabel: string): FinnegansImportRow {
  return {
    LEGAJO: entry.row.Legajo,
    NOVEDAD: entry.row.Novedad,
    // Vacío: Finnegans toma el del legajo (15L.3A §14).
    CENTROCOSTO: entry.row["Centro de costo"],
    VALOR1: entry.row["Valor 1"],
    DATOADICIONAL: "",
    FECHAAPLICACION: applicationDateLabel,
    FECHADESDE: entry.row["Fecha desde"],
    FECHAHASTA: entry.row["Fecha hasta"],
    DESCRIPCION: entry.description,
    sourceId: entry.row.sourceId,
    employeeId: entry.row.employeeId,
    employeeName: entry.row.employeeName,
    detail: entry.row.detail,
    estado: entry.row.estado,
    aviso: null,
  };
}

const exportedKey = (row: FinnegansImportRow) => FINNEGANS_IMPORT_COLUMNS.map((column) => row[column]).join("\u0000");

/**
 * D7/D11: advertencias entre filas del mismo legajo y código Finnegans.
 *   - FILA_IDENTICA: las nueve columnas exportadas son iguales (incluidos valor y descripción).
 *   - MISMAS_FECHAS: mismo rango (desde y hasta) pero alguna columna distinta.
 *   - RANGO_SUPERPUESTO: rangos que se intersecan con fechas distintas.
 * El rango es el de la fila (porción del mes o completo), aunque el tipo no
 * exporte vigencia. Nunca elimina ni fusiona: sólo marca `aviso`.
 */
export function markDuplicateWarnings(rows: FinnegansImportRow[], entries: readonly DatasetRow[]): FinnegansDuplicateWarningSummary {
  // FN3 §16: sin comparar pares — O(n log n) por grupo. Cada fila toma la
  // categoría más fuerte entre todas sus parejas, igual que la comparación
  // de a pares (equivalencia probada contra ella en los tests):
  //   1. otra fila con las nueve columnas iguales → FILA_IDENTICA;
  //   2. si no, otra fila con el mismo rango (y por 1, otras columnas) → MISMAS_FECHAS;
  //   3. si no, todas las demás tienen otras columnas y otro rango, así que
  //      cualquier intersección es RANGO_SUPERPUESTO.
  const groups = new Map<string, number[]>();
  rows.forEach((row, index) => {
    const key = `${row.LEGAJO}\u0000${row.NOVEDAD}`;
    const group = groups.get(key);
    if (group) group.push(index);
    else groups.set(key, [index]);
  });
  for (const indexes of groups.values()) {
    if (indexes.length < 2) continue;
    const columnKeys = new Map<number, string>();
    const rangeKeys = new Map<number, string>();
    const columnCount = new Map<string, number>();
    const rangeCount = new Map<string, number>();
    for (const index of indexes) {
      const columns = exportedKey(rows[index]!);
      const range = `${entries[index]!.rangeFromKey}\u0000${entries[index]!.rangeToKey}`;
      columnKeys.set(index, columns);
      rangeKeys.set(index, range);
      columnCount.set(columns, (columnCount.get(columns) ?? 0) + 1);
      rangeCount.set(range, (rangeCount.get(range) ?? 0) + 1);
    }
    const pending: number[] = [];
    for (const index of indexes) {
      if (columnCount.get(columnKeys.get(index)!)! > 1) rows[index]!.aviso = "FILA_IDENTICA";
      else if (rangeCount.get(rangeKeys.get(index)!)! > 1) rows[index]!.aviso = "MISMAS_FECHAS";
      else pending.push(index);
    }
    if (!pending.length) continue;
    // ¿Alguna otra fila del grupo empieza antes del fin de ésta y termina
    // después de su inicio? Filas ordenadas por inicio; para el prefijo que
    // empieza a tiempo, los dos fines más tardíos (para poder excluir la propia fila).
    const byStart = [...indexes].sort((a, b) => (entries[a]!.rangeFromKey < entries[b]!.rangeFromKey ? -1 : entries[a]!.rangeFromKey > entries[b]!.rangeFromKey ? 1 : 0));
    const starts = byStart.map((index) => entries[index]!.rangeFromKey);
    const best: Array<{ end: string; index: number }> = [];
    const second: Array<{ end: string; index: number } | null> = [];
    byStart.forEach((index, position) => {
      const current = { end: entries[index]!.rangeToKey, index };
      const previous = position ? best[position - 1]! : null;
      const previousSecond = position ? second[position - 1]! : null;
      if (!previous || current.end > previous.end) {
        best.push(current);
        second.push(previous);
      } else {
        best.push(previous);
        second.push(!previousSecond || current.end > previousSecond.end ? current : previousSecond);
      }
    });
    for (const index of pending) {
      const { rangeFromKey: from, rangeToKey: to } = entries[index]!;
      // Cantidad de filas que empiezan el día `to` o antes (búsqueda binaria).
      let low = 0;
      let high = starts.length;
      while (low < high) {
        const middle = (low + high) >> 1;
        if (starts[middle]! <= to) low = middle + 1;
        else high = middle;
      }
      if (!low) continue;
      const candidate = best[low - 1]!.index === index ? second[low - 1] : best[low - 1];
      if (candidate && candidate.end >= from) rows[index]!.aviso = "RANGO_SUPERPUESTO";
    }
  }
  const count = (warning: FinnegansDuplicateWarning) => rows.filter((row) => row.aviso === warning).length;
  const summary = { overlappingRanges: count("RANGO_SUPERPUESTO"), sameDates: count("MISMAS_FECHAS"), identicalRows: count("FILA_IDENTICA") };
  return { total: summary.overlappingRanges + summary.sameDates + summary.identicalRows, ...summary };
}

/** Texto legible para RRHH (sin ids), usado en el error de confirmación y en la auditoría. */
export function describeDuplicateWarnings(summary: FinnegansDuplicateWarningSummary): string {
  const parts = [
    summary.identicalRows ? `${summary.identicalRows} ${summary.identicalRows === 1 ? "fila idéntica" : "filas idénticas"}` : "",
    summary.sameDates ? `${summary.sameDates} ${summary.sameDates === 1 ? "fila" : "filas"} con las mismas fechas` : "",
    summary.overlappingRanges ? `${summary.overlappingRanges} ${summary.overlappingRanges === 1 ? "fila" : "filas"} con rangos superpuestos` : "",
  ].filter(Boolean);
  return parts.join(", ");
}
