import ExcelJS from "exceljs";
import type { ClosureHoursExportTable } from "./closureHoursExport";

/**
 * Libro Excel de la exportación para liquidación (MONTHLY_CLOSURE_HOURS_EXPORT_CM1.md).
 * Sólo escribe la tabla ya calculada en minutos: cada duración es un número de
 * Excel (minutos / 1440) con formato [hh]:mm, así se puede operar y supera las
 * 24 h. Horas totales y la fila de totales son fórmulas SUM con su resultado
 * ya calculado (se ve igual en visores que no recalculan).
 *
 * ExcelJS se usa sólo para ESCRIBIR en memoria (`writeBuffer`, vía jszip): el
 * lector y el escritor en streaming, únicos que usan unzipper/archiver, no se
 * cargan desde acá.
 */

export type ClosureHoursExportInfo = {
  periodLabel: string;
  scopeLabel: string;
  employeeCount: number;
  generatedAtLabel: string;
  generatedBy: string;
};

const MINUTES_PER_DAY = 1440;
const DURATION_FORMAT = "[hh]:mm";
const HEADER_ROW = 4;
const FIRST_DATA_ROW = HEADER_ROW + 1;
const FIXED_COLUMNS = 4; // Legajo, Apellido y nombre, Horas totales, Horas normales

const COLORS = {
  headerFill: "FF2563EB",
  headerText: "FFFFFFFF",
  title: "FF0F172A",
  muted: "FF475569",
  border: "FFCBD5E1",
  totalsFill: "FFE2E8F0",
  totalsBorder: "FF334155",
  accentFill: "FFF1F5F9",
};

const thinBorder: Partial<ExcelJS.Borders> = {
  top: { style: "thin", color: { argb: COLORS.border } },
  bottom: { style: "thin", color: { argb: COLORS.border } },
  left: { style: "thin", color: { argb: COLORS.border } },
  right: { style: "thin", color: { argb: COLORS.border } },
};

/** Celda de un concepto que no corresponde al legajo. */
export const NOT_APPLICABLE = "—";

/** Aclaración para cierres anteriores sin los conceptos asignados (sólo si hay alguno en el archivo). */
export function missingAssignmentNote(legajos: string[]) {
  const listed = `${legajos.slice(0, 10).join(", ")}${legajos.length > 10 ? ` y ${legajos.length - 10} más` : ""}`;
  return `${legajos.length === 1 ? "El legajo" : "Los legajos"} ${listed} ${legajos.length === 1 ? "tiene" : "tienen"} el mes cerrado antes de que el sistema guardara los conceptos asignados: no se dispone de ese dato histórico, así que un concepto sin horas se muestra con — aunque pudiera haber estado asignado.`;
}

/** Legajos por fila en las listas completas de la hoja Información (legibles con el ancho de la columna). */
export const INFO_LEGAJOS_PER_ROW = 15;

type InfoNote = string | { text: string; details: string[] };

/**
 * Cierres V1 (anteriores al motor de cobertura): la hoja Horas no los distingue
 * de un V2 con cobertura 0, así que se nombran todos, sin recortar, en filas de
 * hasta INFO_LEGAJOS_PER_ROW legajos debajo de la aclaración.
 */
export function missingNoveltyCoverageNote(legajos: string[]): { text: string; details: string[] } {
  const details: string[] = [];
  for (let index = 0; index < legajos.length; index += INFO_LEGAJOS_PER_ROW) details.push(legajos.slice(index, index + INFO_LEGAJOS_PER_ROW).join(", "));
  const count = legajos.length === 1 ? "1 legajo tiene" : `${legajos.length} legajos tienen`;
  return { text: `${count} el mes cerrado antes de que el sistema calculara la cobertura de novedades: el cierre no guardó ese dato, así que sus Horas normales no incluyen novedades. ${legajos.length === 1 ? "Legajo" : "Legajos"}:`, details };
}

export const CLOSURE_HOURS_EXPORT_NOTES = [
  "Los valores salen del cierre mensual de cada legajo, tal como quedó al cerrarse. La exportación no recalcula horas.",
  "Todas las horas están expresadas para liquidación: incluyen los multiplicadores de horas especiales (por ejemplo, feriados o domingos) de cada concepto.",
  "Horas totales es la suma de Horas normales y de todas las columnas de conceptos. Es un total exclusivo de esta exportación y no reemplaza el total trabajado que muestra el sistema.",
  "Horas normales no incluye los minutos informados en conceptos dentro de la jornada (por ejemplo, Sereno), así ningún minuto se informa dos veces entre Horas normales y esos conceptos.",
  "Si dos conceptos dentro de la jornada coinciden en el mismo horario, cada uno conserva sus minutos en su propia columna.",
  "Los conceptos adicionales (por ejemplo, Colectivo) suman sus horas por separado.",
  "Se incluyen todos los conceptos activos y los que tuvieron horas en algún cierre exportado aunque hoy estén deshabilitados. En cada legajo, un guion (—) indica que el concepto no le correspondía (no estaba asignado al cerrar el mes); 00:00, que estaba asignado y no tuvo horas. Las horas registradas se informan siempre, aunque el concepto ya no esté asignado.",
  "Horas normales incluye la cobertura de novedades aprobadas que computan en la liquidación (por ejemplo, vacaciones o licencias), tal como quedó en el cierre y con los multiplicadores que correspondan. No incluye novedades pendientes de aprobación, en revisión ni informativas (por ejemplo, llegadas tarde), ni los días que la novedad no cubre. La cobertura nunca se suma a las columnas de conceptos.",
  "Esas mismas novedades también se informan en la exportación a Finnegans.",
  "No incluye valores monetarios ni cálculos de sueldos.",
  "Si un mes se reabre después de exportarlo, este archivo deja de reflejar el cierre vigente: volvé a exportarlo después de cerrarlo otra vez.",
];

function columnLetter(index: number) {
  let value = index;
  let letter = "";
  while (value > 0) {
    const remainder = (value - 1) % 26;
    letter = String.fromCharCode(65 + remainder) + letter;
    value = Math.floor((value - 1) / 26);
  }
  return letter;
}

const duration = (minutes: number) => minutes / MINUTES_PER_DAY;

function writeHoursSheet(workbook: ExcelJS.Workbook, table: ClosureHoursExportTable, info: ClosureHoursExportInfo) {
  const sheet = workbook.addWorksheet("Horas", {
    views: [{ state: "frozen", xSplit: 2, ySplit: HEADER_ROW, showGridLines: false }],
    pageSetup: { orientation: "landscape", paperSize: 9, fitToPage: true, fitToWidth: 1, fitToHeight: 0, printTitlesRow: `${HEADER_ROW}:${HEADER_ROW}` },
  });
  const headers = ["Legajo", "Apellido y nombre", "Horas totales", "Horas normales", ...table.columns.map((column) => column.label)];
  const lastColumn = columnLetter(headers.length);
  const lastDataRow = FIRST_DATA_ROW + table.rows.length - 1;
  const totalsRow = lastDataRow + 1;

  sheet.mergeCells(`A1:${lastColumn}1`);
  sheet.getCell("A1").value = `Horas para liquidación · ${info.periodLabel}`;
  sheet.getCell("A1").font = { bold: true, size: 14, color: { argb: COLORS.title } };
  sheet.mergeCells(`A2:${lastColumn}2`);
  sheet.getCell("A2").value = `${info.scopeLabel} · ${info.employeeCount} ${info.employeeCount === 1 ? "legajo" : "legajos"} · Horas:minutos con multiplicadores de horas especiales aplicados. Aclaraciones en la hoja Información.`;
  sheet.getCell("A2").font = { size: 10, color: { argb: COLORS.muted } };
  sheet.getRow(1).height = 22;

  const header = sheet.getRow(HEADER_ROW);
  header.values = headers;
  header.height = 32;
  header.eachCell((cell, column) => {
    cell.font = { bold: true, color: { argb: COLORS.headerText } };
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: COLORS.headerFill } };
    cell.alignment = { vertical: "middle", horizontal: column <= 2 ? "left" : "center", wrapText: true };
    cell.border = thinBorder;
  });

  table.rows.forEach((row, index) => {
    const rowNumber = FIRST_DATA_ROW + index;
    const excelRow = sheet.getRow(rowNumber);
    excelRow.getCell(1).value = row.legajo;
    excelRow.getCell(1).numFmt = "@";
    excelRow.getCell(2).value = row.fullName;
    excelRow.getCell(3).value = { formula: `SUM(D${rowNumber}:${lastColumn}${rowNumber})`, result: duration(row.totalMinutes) };
    excelRow.getCell(4).value = duration(row.normalMinutes);
    row.conceptMinutes.forEach((minutes, conceptIndex) => {
      const cell = excelRow.getCell(FIXED_COLUMNS + 1 + conceptIndex);
      // "—" es texto: SUM lo ignora, así que fórmulas y totales no cambian.
      if (minutes === null) { cell.value = NOT_APPLICABLE; cell.alignment = { horizontal: "center" }; } else cell.value = duration(minutes);
    });
    excelRow.eachCell({ includeEmpty: true }, (cell, column) => {
      cell.border = thinBorder;
      if (column >= 3) cell.numFmt = DURATION_FORMAT;
      if (column === 3) {
        cell.font = { bold: true };
        cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: COLORS.accentFill } };
      }
    });
  });

  const totals = sheet.getRow(totalsRow);
  totals.getCell(1).value = "Totales generales";
  sheet.mergeCells(`A${totalsRow}:B${totalsRow}`);
  const totalValues = [table.totals.totalMinutes, table.totals.normalMinutes, ...table.totals.conceptMinutes];
  totalValues.forEach((minutes, index) => {
    const letter = columnLetter(3 + index);
    totals.getCell(3 + index).value = { formula: `SUM(${letter}${FIRST_DATA_ROW}:${letter}${lastDataRow})`, result: duration(minutes) };
  });
  totals.height = 20;
  for (let column = 1; column <= headers.length; column += 1) {
    const cell = totals.getCell(column);
    cell.font = { bold: true };
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: COLORS.totalsFill } };
    cell.border = { ...thinBorder, top: { style: "medium", color: { argb: COLORS.totalsBorder } } };
    if (column >= 3) cell.numFmt = DURATION_FORMAT;
  }

  // El filtro cubre sólo los legajos: ordenar o filtrar nunca mueve la fila de totales.
  sheet.autoFilter = { from: { row: HEADER_ROW, column: 1 }, to: { row: lastDataRow, column: headers.length } };

  const nameWidth = Math.min(Math.max(18, ...table.rows.map((row) => row.fullName.length + 2)), 42);
  const legajoWidth = Math.min(Math.max(10, ...table.rows.map((row) => row.legajo.length + 4)), 20);
  sheet.columns = headers.map((label, index) => ({
    width: index === 0 ? legajoWidth : index === 1 ? Math.max(nameWidth, 20) : Math.min(Math.max(12, Math.ceil(label.length * 0.75) + 4), 24),
  }));
}

function writeInfoSheet(workbook: ExcelJS.Workbook, info: ClosureHoursExportInfo, table: ClosureHoursExportTable) {
  const sheet = workbook.addWorksheet("Información", { views: [{ showGridLines: false }] });
  sheet.columns = [{ width: 24 }, { width: 100 }];
  sheet.getCell("A1").value = "Exportación de horas para liquidación";
  sheet.getCell("A1").font = { bold: true, size: 14, color: { argb: COLORS.title } };
  const facts: Array<[string, string]> = [
    ["Período", info.periodLabel],
    ["Alcance", info.scopeLabel],
    ["Legajos incluidos", String(info.employeeCount)],
    ["Generado", info.generatedAtLabel],
    ["Generado por", info.generatedBy],
  ];
  facts.forEach(([label, value], index) => {
    const row = sheet.getRow(3 + index);
    row.getCell(1).value = label;
    row.getCell(1).font = { bold: true, color: { argb: COLORS.muted } };
    row.getCell(2).value = value;
  });
  const notesStart = 3 + facts.length + 1;
  sheet.getCell(`A${notesStart}`).value = "Aclaraciones";
  sheet.getCell(`A${notesStart}`).font = { bold: true, size: 12, color: { argb: COLORS.title } };
  const notes: InfoNote[] = [
    ...CLOSURE_HOURS_EXPORT_NOTES,
    ...(table.legajosWithoutAssignment.length ? [missingAssignmentNote(table.legajosWithoutAssignment)] : []),
    ...(table.legajosWithoutNoveltyCoverage.length ? [missingNoveltyCoverageNote(table.legajosWithoutNoveltyCoverage)] : []),
  ];
  let rowNumber = notesStart + 1;
  notes.forEach((note, index) => {
    const { text, details } = typeof note === "string" ? { text: note, details: [] } : note;
    const row = sheet.getRow(rowNumber++);
    row.getCell(1).value = `${index + 1}.`;
    row.getCell(1).alignment = { vertical: "top", horizontal: "right" };
    row.getCell(2).value = text;
    row.getCell(2).alignment = { vertical: "top", wrapText: true };
    // Continuación de la misma aclaración, sin número: una fila por tramo de la lista.
    for (const detail of details) {
      const detailCell = sheet.getRow(rowNumber++).getCell(2);
      detailCell.value = detail;
      detailCell.alignment = { vertical: "top", wrapText: true, indent: 1 };
    }
  });
}

export function buildClosureHoursExportWorkbook(table: ClosureHoursExportTable, info: ClosureHoursExportInfo, createdAt: Date): ExcelJS.Workbook {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = "Gestión Personal";
  workbook.created = createdAt;
  workbook.modified = createdAt;
  workbook.calcProperties = { fullCalcOnLoad: true };
  writeHoursSheet(workbook, table, info);
  writeInfoSheet(workbook, info, table);
  return workbook;
}

export async function writeClosureHoursExportWorkbook(table: ClosureHoursExportTable, info: ClosureHoursExportInfo, createdAt: Date): Promise<Buffer> {
  return Buffer.from(await buildClosureHoursExportWorkbook(table, info, createdAt).xlsx.writeBuffer());
}
