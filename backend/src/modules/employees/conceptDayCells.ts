import type { DayOffAccounting } from "../employee-day-offs/employeeDayOffAccounting";
import { calendarDateKey, nextCalendarDateKey, periodCalendarBounds } from "../../shared/datetime/argentinaTime";
import { isDayOffExcludedBreakdown, prismaBreakdownPrecedenceView, resolveEffectiveBreakdowns, toAccountingBreakdown } from "../time-entries/workedTimeAccounting";
import { conceptEditRevision } from "./manualBreakdownRevision";

type ConceptBreakdown = Parameters<typeof toAccountingBreakdown>[0];

export type ConceptDayCells = {
  /** Valor efectivo: lo que computa y con lo que abre el editor. */
  minutesByDay: Record<string, number>;
  /** Corrección manual vigente, aunque sea 0. */
  manualMinutesByDay: Record<string, number>;
  /** Todo lo que calculó el sistema (evidencia), aunque la corrección lo contemple o un franco lo excluya. */
  automaticMinutesByDay: Record<string, number>;
  /** En días corregidos, lo que sumaron jornadas posteriores al punto de corte y computa. */
  accumulatedMinutesByDay: Record<string, number>;
};

/**
 * Celdas por concepto de UN legajo (MANUAL_BREAKDOWN_PRECEDENCE.md). La celda
 * muestra su valor efectivo: la corrección MANUAL (aunque sea 0) más lo
 * acumulado por jornadas posteriores a su punto de corte; sin corrección, la
 * suma de los AUTOMATIC. Misma regla que la contabilidad: precedencia
 * (resolveEffectiveBreakdowns) y después francos (isDayOffExcludedBreakdown).
 * Así el editor abre con lo que computa y guardarlo sin cambios nunca
 * convierte horas de franco en una corrección.
 */
export function conceptDayCells<T extends ConceptBreakdown>(breakdowns: T[], dayOffs: DayOffAccounting): Map<string, ConceptDayCells> {
  const byConcept = new Map<string, ConceptDayCells>();
  const cellsOf = (conceptId: string) => {
    const cells = byConcept.get(conceptId) ?? { minutesByDay: {}, manualMinutesByDay: {}, automaticMinutesByDay: {}, accumulatedMinutesByDay: {} };
    byConcept.set(conceptId, cells);
    return cells;
  };
  const add = (byDay: Record<string, number>, breakdown: T) => {
    const key = String(breakdown.day);
    byDay[key] = (byDay[key] ?? 0) + breakdown.minutes;
  };
  for (const breakdown of breakdowns) {
    const cells = cellsOf(breakdown.hourConceptId);
    if (breakdown.source === "AUTOMATIC") add(cells.automaticMinutesByDay, breakdown);
    else if (breakdown.source === "MANUAL") add(cells.manualMinutesByDay, breakdown);
  }
  const effective = resolveEffectiveBreakdowns(breakdowns, prismaBreakdownPrecedenceView).effective
    .filter((breakdown) => !isDayOffExcludedBreakdown(toAccountingBreakdown(breakdown), dayOffs));
  for (const breakdown of effective) {
    const cells = cellsOf(breakdown.hourConceptId);
    add(cells.minutesByDay, breakdown);
    if (breakdown.source === "AUTOMATIC" && cells.manualMinutesByDay[String(breakdown.day)] !== undefined) add(cells.accumulatedMinutesByDay, breakdown);
  }
  return byConcept;
}

/** Revisión de cada día del período para las filas de UN legajo y UN concepto. */
export function conceptEditRevisionsByDay(period: string, breakdowns: ConceptBreakdown[], dayOffs: DayOffAccounting, contemplatedByDate: ReadonlyMap<string, string[]>) {
  const revisions: Record<string, string> = {};
  const { start, end } = periodCalendarBounds(period);
  for (let key = calendarDateKey(start); key < calendarDateKey(end); key = nextCalendarDateKey(key)) {
    const day = Number(key.slice(8));
    revisions[String(day)] = conceptEditRevision(breakdowns.filter((breakdown) => breakdown.day === day), dayOffs, contemplatedByDate.get(key) ?? []);
  }
  return revisions;
}
