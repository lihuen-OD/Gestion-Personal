/**
 * Modalidad de evaluación por grupo de turnos y turnos posibles de una fecha
 * (docs/decisions/SMART_ATTENDANCE_NOTIFICATIONS.md §B). Único lugar que decide
 * si la jornada de un legajo la gobierna la evaluación flexible.
 *
 * Una jornada es flexible si el legajo tiene ese día UNA sola obligación, con
 * horario, de un turno cuyo grupo está en FLEXIBLE_DIFERIDO en esa fecha. Quedan
 * en la evaluación de siempre: turnos sin horario fijo, días con varios bloques,
 * francos, feriados no convocados y todo grupo en NORMAL.
 */
import type { AttendanceEvaluationMode, ShiftTemplateVersion } from "@prisma/client";
import { argentinaCalendarDate, argentinaDateKey, calendarDateKey, nextCalendarDateKey, previousCalendarDateKey, scheduledInstantForShiftTime } from "../../shared/datetime/argentinaTime";
import { prisma } from "../../shared/prisma/client";
import { nearestOccurrence, type ShiftOccurrence } from "./flexibleShiftSelection";
import { hasFixedSchedule } from "./shiftTemplateTime";
import { resolveWorkObligationCandidates, type WorkObligationCandidate } from "./workObligation.service";

export type GroupEvaluation = { mode: AttendanceEvaluationMode; shadow: boolean };
type ModeRow = GroupEvaluation & { shiftGroupId: string; effectiveFrom: Date };

/** Historia de modalidades. Vacía mientras ningún grupo se haya configurado: el resto del módulo no consulta nada más. */
export function loadEvaluationModes(): Promise<ModeRow[]> {
  return prisma.shiftGroupEvaluationMode.findMany({ select: { shiftGroupId: true, effectiveFrom: true, mode: true, shadow: true }, orderBy: { effectiveFrom: "asc" } });
}

/** Modalidad de cada grupo en una fecha (la última fila vigente); los ausentes están en NORMAL. */
export function evaluationsOn(modes: readonly ModeRow[], dateKey: string): Map<string, GroupEvaluation> {
  const result = new Map<string, GroupEvaluation>();
  for (const { shiftGroupId, effectiveFrom, mode, shadow } of modes) if (calendarDateKey(effectiveFrom) <= dateKey) result.set(shiftGroupId, { mode, shadow });
  return result;
}

const flexibleGroupsOn = (modes: readonly ModeRow[], dateKey: string) => new Set([...evaluationsOn(modes, dateKey)].filter(([, item]) => item.mode === "FLEXIBLE_DIFERIDO").map(([id]) => id));

export type GroupTemplate = ShiftOccurrence & { shiftGroupId: string; entryToleranceBeforeMinutes: number; absoluteOpenShiftLimitMinutes: number };

function occurrenceOn(version: ShiftTemplateVersion & { startTime: string; endTime: string; shiftGroupId: string }, dateKey: string): GroupTemplate {
  const startAt = scheduledInstantForShiftTime(argentinaNoon(dateKey), version.startTime);
  return { ...version, startAt, endAt: scheduledInstantForShiftTime(startAt, version.endTime, version.crossesMidnight) };
}
const argentinaNoon = (dateKey: string) => new Date(argentinaCalendarDate(dateKey).getTime() + 15 * 60 * 60_000);

/**
 * Turnos con horario de cada grupo, según las reglas vigentes en cada fecha.
 * Un turno creado o cambiado después no aparece en las fechas anteriores.
 */
export async function loadGroupTemplates(groupIds: ReadonlySet<string>, dateKeys: readonly string[]): Promise<Map<string, GroupTemplate[]>> {
  const result = new Map<string, GroupTemplate[]>(dateKeys.map((dateKey) => [dateKey, []]));
  if (!groupIds.size) return result;
  // Toda la historia de las plantillas que alguna vez fueron del grupo: la
  // versión que rige puede haberla sacado de él.
  const templateIds = (await prisma.shiftTemplateVersion.findMany({ where: { shiftGroupId: { in: [...groupIds] } }, select: { templateId: true }, distinct: ["templateId"] })).map((row) => row.templateId);
  const versions = await prisma.shiftTemplateVersion.findMany({ where: { templateId: { in: templateIds } }, orderBy: { validFrom: "asc" } });
  for (const dateKey of dateKeys) {
    const current = new Map<string, ShiftTemplateVersion>();
    for (const version of versions) if (calendarDateKey(version.validFrom) <= dateKey) current.set(version.templateId, version);
    for (const version of current.values()) {
      const { shiftGroupId } = version;
      if (version.status !== "ACTIVO" || !shiftGroupId || !groupIds.has(shiftGroupId) || !hasFixedSchedule(version)) continue;
      result.get(dateKey)!.push(occurrenceOn({ ...version, shiftGroupId }, dateKey));
    }
  }
  return result;
}

export type FlexibleObligation = { employeeId: string; shiftGroupId: string; candidate: WorkObligationCandidate; scheduled: ShiftOccurrence };

/** De las obligaciones de una fecha, las que corresponden a la evaluación flexible de alguno de `templates`. */
export function flexibleObligations(candidates: readonly WorkObligationCandidate[], templates: readonly GroupTemplate[]): FlexibleObligation[] {
  const count = new Map<string, number>();
  for (const { employeeId } of candidates) count.set(employeeId, (count.get(employeeId) ?? 0) + 1);
  const byId = new Map(templates.map((template) => [template.templateId, template]));
  return candidates.flatMap((candidate) => {
    const template = byId.get(candidate.template.id);
    if (!template || count.get(candidate.employeeId) !== 1) return [];
    // El horario de la obligación manda: una convocatoria puede traer el suyo.
    const { startTime, endTime, crossesMidnight } = candidate.template;
    const scheduled = { ...template, startTime, endTime, startAt: candidate.scheduledStartAt, endAt: scheduledInstantForShiftTime(candidate.scheduledStartAt, endTime, crossesMidnight) };
    return [{ employeeId: candidate.employeeId, shiftGroupId: template.shiftGroupId, candidate, scheduled }];
  });
}

/** Legajos cuya ausencia de `dateKey` decide la evaluación flexible, no los chequeos de falta de ingreso o inactividad. */
export async function employeesWithFlexibleDay(candidates: readonly WorkObligationCandidate[], dateKey: string): Promise<Set<string>> {
  if (!candidates.length) return new Set();
  const groups = flexibleGroupsOn(await loadEvaluationModes(), dateKey);
  if (!groups.size) return new Set();
  const templates = (await loadGroupTemplates(groups, [dateKey])).get(dateKey)!;
  return new Set(flexibleObligations(candidates, templates).map((item) => item.employeeId));
}

export const surroundingDateKeys = (dateKey: string) => [previousCalendarDateKey(dateKey), dateKey, nextCalendarDateKey(dateKey)];

export type FlexibleSession = FlexibleObligation & { dateKey: string; templates: GroupTemplate[] };

/**
 * ¿La jornada iniciada en `startAt` la gobierna la evaluación flexible? null =
 * evaluación de siempre. Sin grupos flexibles es una sola consulta a una tabla vacía.
 */
export async function resolveFlexibleSession(employeeId: string, startAt: Date): Promise<FlexibleSession | null> {
  const dateKeys = surroundingDateKeys(argentinaDateKey(startAt));
  const modes = await loadEvaluationModes();
  const groups = new Set(dateKeys.flatMap((dateKey) => [...flexibleGroupsOn(modes, dateKey)]));
  if (!groups.size) return null;
  const templatesByDate = await loadGroupTemplates(groups, dateKeys);
  const obligationsByDate = new Map<string, WorkObligationCandidate[]>();
  for (const shiftGroupId of groups) {
    const occurrences = dateKeys.flatMap((dateKey) => templatesByDate.get(dateKey)!.filter((template) => template.shiftGroupId === shiftGroupId));
    const nearest = nearestOccurrence(startAt, occurrences);
    if (!nearest) continue;
    const dateKey = argentinaDateKey(nearest.startAt);
    if (!flexibleGroupsOn(modes, dateKey).has(shiftGroupId)) continue;
    if (!obligationsByDate.has(dateKey)) obligationsByDate.set(dateKey, (await resolveWorkObligationCandidates(dateKey, { employeeIds: [employeeId] })).candidates);
    const templates = templatesByDate.get(dateKey)!.filter((template) => template.shiftGroupId === shiftGroupId);
    const obligation = flexibleObligations(obligationsByDate.get(dateKey)!, templates)[0];
    if (obligation) return { ...obligation, dateKey, templates };
  }
  return null;
}
