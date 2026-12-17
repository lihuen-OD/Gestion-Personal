import type { EmployeeTimeGridRow } from "../services/api/employeeApiService";
import type { TimeEntry } from "../types";
import { timeEntryApiService } from "../services/api/timeEntryApiService";

/** Lo que el editor de un concepto necesita de una fila: igual para la grilla por legajo y la de conceptos asignados. */
export type ConceptHoursRow = Pick<EmployeeTimeGridRow, "minutesByDay" | "manualMinutesByDay" | "automaticMinutesByDay" | "accumulatedMinutesByDay" | "editRevisionByDay">;

export const hourConceptLoadModeLabel = (mode: EmployeeTimeGridRow["concept"]["loadMode"]) =>
  mode === "MANUAL" ? "Manual" : mode === "AUTOMATIC" ? "Automático" : mode === "BOTH" ? "Manual y automático" : "Base del sistema";

// docs/decisions/WORKED_TIME_ACCOUNTING_MODEL.md: la grilla agrupa filas por
// tratamiento (lo decide el backend vía concept.workTreatment). Agrupar es
// presentación; ningún total se deriva de sumar filas en el frontend.
export function groupTimeGridRows(rows: EmployeeTimeGridRow[]) {
  return {
    base: rows.find((row) => row.role === "NORMAL_BASE"),
    withinBase: rows.filter((row) => row.role === "ADDITIONAL" && row.concept.workTreatment === "WITHIN_BASE"),
    additive: rows.filter((row) => row.role === "ADDITIONAL" && row.concept.workTreatment !== "WITHIN_BASE"),
  };
}

export const timeGridRowLabel = (row: EmployeeTimeGridRow) => (row.role === "NORMAL_BASE" ? "Horas base" : row.concept.name);

export function timeGridRowSubtitle(row: EmployeeTimeGridRow) {
  if (row.role === "NORMAL_BASE") return "Registradas · fichada o carga";
  const effect = row.concept.workTreatment === "WITHIN_BASE" ? "No suma al total" : "Suma al total";
  return [effect, hourConceptLoadModeLabel(row.concept.loadMode), row.enabled ? null : "No habilitado"].filter(Boolean).join(" · ");
}

export const normalWorkedDays = (rows: EmployeeTimeGridRow[]) =>
  Object.values(rows.find((row) => row.role === "NORMAL_BASE")?.minutesByDay ?? {}).filter((minutes) => minutes > 0).length;

export const isManualBreakdownEditable = (row: EmployeeTimeGridRow) =>
  row.role === "ADDITIONAL" && row.enabled && (row.concept.loadMode === "MANUAL" || row.concept.loadMode === "BOTH");

// Etapa 6L.4: actualización local de la CELDA editada tras guardar, sin
// esperar el refetch. Sólo toca la fila cargada (mismo criterio de estados que
// buildEmployeeTimeGrid en backend, vía timeEntryApiService.isCountableStatus);
// Horas normales, total trabajado y equivalencia NO se recalculan acá — se
// muestran como "actualizando" hasta que llega la contabilidad del backend.
export function upsertTimeEntry(entries: TimeEntry[], entry: TimeEntry): TimeEntry[] {
  const index = entries.findIndex((item) => item.id === entry.id);
  if (index === -1) return [...entries, entry];
  const next = [...entries];
  next[index] = entry;
  return next;
}

export function applyNormalEntryToRows(rows: EmployeeTimeGridRow[], entry: TimeEntry): EmployeeTimeGridRow[] {
  return rows.map((row) => {
    if (row.role !== "NORMAL_BASE") return row;
    const minutesByDay = { ...row.minutesByDay };
    const key = String(entry.day);
    if (timeEntryApiService.isCountableStatus(entry.status)) {
      minutesByDay[key] = Math.round(entry.hours * 60);
    } else {
      delete minutesByDay[key];
    }
    const totalMinutes = Object.values(minutesByDay).reduce((sum, minutes) => sum + minutes, 0);
    return { ...row, minutesByDay, totalMinutes };
  });
}

export function applyBreakdownToRows(rows: EmployeeTimeGridRow[], hourConceptId: string, day: number, minutes: number): EmployeeTimeGridRow[] {
  // MANUAL_BREAKDOWN_PRECEDENCE.md: la corrección fija el total del día hasta
  // ahora, incluido el 0 explícito; contempla también lo que se había sumado
  // después de la anterior (deja de figurar como acumulado).
  return updateBreakdownRow(rows, hourConceptId, (row) => {
    const key = String(day);
    const accumulatedMinutesByDay = { ...row.accumulatedMinutesByDay };
    delete accumulatedMinutesByDay[key];
    return { minutesByDay: { ...row.minutesByDay, [key]: minutes }, manualMinutesByDay: { ...row.manualMinutesByDay, [key]: minutes }, accumulatedMinutesByDay };
  });
}

/**
 * Volver al cálculo automático: la celda queda vacía hasta que la grilla se
 * vuelve a pedir (la página refresca después de revocar). Lo que computa sin
 * corrección lo decide el backend: lo calculado puede no computar (franco).
 */
export function revokeBreakdownInRows(rows: EmployeeTimeGridRow[], hourConceptId: string, day: number): EmployeeTimeGridRow[] {
  return updateBreakdownRow(rows, hourConceptId, (row) => {
    const key = String(day);
    const minutesByDay = { ...row.minutesByDay };
    const manualMinutesByDay = { ...row.manualMinutesByDay };
    delete manualMinutesByDay[key];
    const accumulatedMinutesByDay = { ...row.accumulatedMinutesByDay };
    delete accumulatedMinutesByDay[key];
    delete minutesByDay[key];
    return { minutesByDay, manualMinutesByDay, accumulatedMinutesByDay };
  });
}

function updateBreakdownRow(
  rows: EmployeeTimeGridRow[],
  hourConceptId: string,
  patch: (row: EmployeeTimeGridRow) => Pick<EmployeeTimeGridRow, "minutesByDay" | "manualMinutesByDay" | "accumulatedMinutesByDay">,
): EmployeeTimeGridRow[] {
  return rows.map((row) => {
    if (row.role !== "ADDITIONAL" || row.concept.id !== hourConceptId) return row;
    const next = patch(row);
    const totalMinutes = Object.values(next.minutesByDay).reduce((sum, value) => sum + value, 0);
    return { ...row, ...next, totalMinutes };
  });
}

/**
 * Valor con que abre el editor de un concepto: el total real que computa hoy
 * (corrección vigente, aunque sea 0, más lo de jornadas posteriores), si no lo
 * calculado que computa, y vacío si no computa nada. Nunca lo calculado bruto:
 * en un franco no computa, y guardarlo sin cambios lo volvería una corrección.
 * Guardar fija ese total.
 */
export function breakdownEditorMinutes(row: ConceptHoursRow, day: number): number | null {
  const key = String(day);
  if (key in row.manualMinutesByDay) return row.manualMinutesByDay[key]! + (row.accumulatedMinutesByDay[key] ?? 0);
  const counted = row.minutesByDay[key];
  return counted ? counted : null;
}
