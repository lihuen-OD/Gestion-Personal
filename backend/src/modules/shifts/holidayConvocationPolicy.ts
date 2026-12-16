/**
 * Política de convocatoria a feriados por fecha (docs/decisions/
 * HOLIDAY_DEFAULT_CONVOCATION.md). Única fuente de "¿en este feriado todos
 * están convocados salvo exclusión, o sólo los convocados expresamente?".
 *
 *   - Sin fila vigente: convocatoria expresa (todo feriado histórico).
 *   - `convokedByDefault`: cada persona conserva su obligación de un día
 *     común (turno fijo, rotación, descanso, franco, continuación, régimen),
 *     salvo exclusión de la fecha (`EXCLUIDA`), exclusión general de la regla
 *     de feriado (§7) o convocatoria expresa (`ACTIVA`), que prevalece.
 */
import type { HolidayWorkAssignmentStatus } from "@prisma/client";
import { argentinaCalendarDate, calendarDateKey } from "../../shared/datetime/argentinaTime";
import type { PrismaTransactionClient } from "../../shared/prisma/client";
import { buildActiveDatesByRule, ruleMatchesDate, type DoubleHourRuleForMatching } from "../workforce-management/doubleHourRuleMatching";

export type HolidayConvocationPolicyReader = Pick<PrismaTransactionClient, "holidayConvocationPolicy">;

/** Excepciones de persona que rigen en un feriado (CANCELADA = sin excepción). */
export const EFFECTIVE_HOLIDAY_WORK_STATUSES: HolidayWorkAssignmentStatus[] = ["ACTIVA", "EXCLUIDA"];

/** Fechas (de las recibidas, que deben ser feriado) con convocatoria por defecto. Sin fechas no consulta. */
export async function loadDefaultConvocationDates(db: HolidayConvocationPolicyReader, holidayDateKeys: Iterable<string>): Promise<Set<string>> {
  const keys = [...new Set(holidayDateKeys)];
  if (!keys.length) return new Set();
  const policies = (await db.holidayConvocationPolicy.findMany({ select: { effectiveFrom: true, convokedByDefault: true } }))
    .map((row) => ({ from: calendarDateKey(row.effectiveFrom), convokedByDefault: row.convokedByDefault }))
    .sort((left, right) => right.from.localeCompare(left.from));
  return new Set(keys.filter((key) => policies.find((policy) => policy.from <= key)?.convokedByDefault ?? false));
}

export type HolidayRuleExclusionReader = Pick<PrismaTransactionClient, "doubleHourRule">;
type RuleWithExclusions = DoubleHourRuleForMatching & { dates: Array<{ date: Date; isActive: boolean }>; excludedEmployees: Array<{ employeeId: string }> };

export const holidayExclusionKey = (employeeId: string, dateKey: string) => `${employeeId}|${dateKey}`;

/**
 * Quiénes no participan de cada feriado según reglas FERIADO activas
 * (`DoubleHourRuleExcludedEmployee`). Si dos reglas caen en la misma fecha,
 * alcanza con que una excluya a la persona para liberarla de asistir.
 */
export function holidayRuleExclusions(rules: RuleWithExclusions[], dateKeys: Iterable<string>): Set<string> {
  const excluding = rules.filter((rule) => rule.excludedEmployees.length);
  const result = new Set<string>();
  if (!excluding.length) return result;
  const activeDates = buildActiveDatesByRule(excluding);
  for (const dateKey of dateKeys) {
    const date = argentinaCalendarDate(dateKey);
    for (const rule of excluding) {
      if (!ruleMatchesDate(rule, date, activeDates)) continue;
      for (const { employeeId } of rule.excludedEmployees) result.add(holidayExclusionKey(employeeId, dateKey));
    }
  }
  return result;
}

/** Lo mismo leyendo las reglas en una consulta. Sin fechas (ningún feriado por defecto) no consulta. */
export async function loadHolidayRuleExclusions(db: HolidayRuleExclusionReader, dateKeys: Iterable<string>, employeeIds?: string[]): Promise<Set<string>> {
  const keys = [...new Set(dateKeys)].sort();
  if (!keys.length) return new Set();
  const employees = employeeIds ? { employeeId: { in: employeeIds } } : {};
  const rules = await db.doubleHourRule.findMany({
    where: {
      kind: "FERIADO",
      status: "ACTIVO",
      fromDate: { lte: argentinaCalendarDate(keys[keys.length - 1]!) },
      OR: [{ toDate: null }, { toDate: { gte: argentinaCalendarDate(keys[0]!) } }],
      excludedEmployees: { some: employees },
    },
    select: { id: true, recurrenceType: true, fromDate: true, toDate: true, weekdays: true, dates: { select: { date: true, isActive: true } }, excludedEmployees: { where: employees, select: { employeeId: true } } },
  });
  return holidayRuleExclusions(rules, keys);
}
