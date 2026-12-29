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
import type { AttendanceEvaluationMode, ShiftTemplateVersion, WorkShiftStatus } from "@prisma/client";
import { argentinaCalendarDate, argentinaDateKey, calendarDateKey, nextCalendarDateKey, previousCalendarDateKey, scheduledInstantForShiftTime } from "../../shared/datetime/argentinaTime";
import { prisma } from "../../shared/prisma/client";
import { nearestOccurrence, type ShiftOccurrence } from "./flexibleShiftSelection";
import { loadTemplatesAsOf } from "./shiftTemplateAsOf";
import { hasFixedSchedule } from "./shiftTemplateTime";
import { resolveWorkObligationCandidates, type WorkObligationCandidate } from "./workObligation.service";

export type GroupEvaluation = { mode: AttendanceEvaluationMode; shadow: boolean };
export type ModeRow = GroupEvaluation & { shiftGroupId: string; effectiveFrom: Date };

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

/**
 * Legajos cuya ausencia de `dateKey` decide la evaluación flexible, no los
 * chequeos de falta de ingreso o inactividad. Si algún turno cambió después de
 * la fecha, decide con las reglas de entonces, igual que la evaluación.
 */
export async function employeesWithFlexibleDay(candidates: readonly WorkObligationCandidate[], dateKey: string): Promise<Set<string>> {
  if (!candidates.length) return new Set();
  const groups = flexibleGroupsOn(await loadEvaluationModes(), dateKey);
  if (!groups.size) return new Set();
  const [templates, changed] = await Promise.all([loadGroupTemplates(groups, [dateKey]), loadTemplatesAsOf(dateKey)]);
  const effective = changed ? (await resolveWorkObligationCandidates(dateKey, { employeeIds: [...new Set(candidates.map((item) => item.employeeId))], asOf: true })).candidates : candidates;
  return new Set(flexibleObligations(effective, templates.get(dateKey)!).map((item) => item.employeeId));
}

const surroundingDateKeys = (dateKey: string) => [previousCalendarDateKey(dateKey), dateKey, nextCalendarDateKey(dateKey)];

/** Sin valor como jornada trabajada. */
export const DISCARDED_SHIFT_STATUSES: WorkShiftStatus[] = ["ANULADO", "INVALIDO", "FALTA_INGRESO"];

export type FlexibleDay = FlexibleObligation & {
  dateKey: string;
  /** Turnos posibles: los del grupo en la fecha. */
  templates: GroupTemplate[];
  /** El grupo sólo se está comparando: la fecha la gobierna la evaluación de siempre. */
  shadow: boolean;
};
type EmployeeDay = { obligations: WorkObligationCandidate[]; flexible: FlexibleDay | null; groupTemplates: GroupTemplate[] };
/** Obligaciones de una persona en cada fecha cargada. */
export type EmployeeDays = Map<string, EmployeeDay>;

/** Grupos que se evalúan en la fecha: los flexibles y los que están en sombra. */
export const evaluatedGroupsOn = (modes: readonly ModeRow[], dateKey: string) => new Map([...evaluationsOn(modes, dateKey)].filter(([, item]) => item.mode === "FLEXIBLE_DIFERIDO" || item.shadow));

/** Obligaciones de cada persona en `dateKeys`, con las reglas vigentes en cada fecha. */
export async function loadEmployeeDays(employeeIds: readonly string[], dateKeys: readonly string[], modes: readonly ModeRow[]): Promise<Map<string, EmployeeDays>> {
  const result = new Map<string, EmployeeDays>(employeeIds.map((employeeId) => [employeeId, new Map()]));
  const groupIds = new Set(dateKeys.flatMap((dateKey) => [...evaluatedGroupsOn(modes, dateKey).keys()]));
  const templatesByDate = await loadGroupTemplates(groupIds, dateKeys);
  for (const dateKey of dateKeys) {
    const evaluated = evaluatedGroupsOn(modes, dateKey);
    const groupTemplates = templatesByDate.get(dateKey)!;
    const { candidates } = await resolveWorkObligationCandidates(dateKey, { employeeIds: [...employeeIds], asOf: true });
    const flexible = new Map(flexibleObligations(candidates, groupTemplates.filter((template) => evaluated.has(template.shiftGroupId))).map((item) => [item.employeeId, item]));
    for (const employeeId of employeeIds) {
      const own = flexible.get(employeeId);
      result.get(employeeId)!.set(dateKey, {
        obligations: candidates.filter((candidate) => candidate.employeeId === employeeId),
        flexible: own ? { ...own, dateKey, templates: groupTemplates.filter((template) => template.shiftGroupId === own.shiftGroupId), shadow: evaluated.get(own.shiftGroupId)!.mode !== "FLEXIBLE_DIFERIDO" } : null,
        groupTemplates,
      });
    }
  }
  return result;
}

type DatedOccurrence = Pick<ShiftOccurrence, "templateId" | "startAt" | "endAt"> & { dateKey: string };

/** Turnos de los que una entrada pudo ser el inicio, en su fecha y las dos vecinas. */
function possibleOccurrences(days: EmployeeDays, startAt: Date): DatedOccurrence[] {
  const around = surroundingDateKeys(argentinaDateKey(startAt)).flatMap((dateKey) => {
    const day = days.get(dateKey);
    return day ? [{ dateKey, day }] : [];
  });
  const groups = new Set(around.flatMap(({ day }) => (day.flexible ? [day.flexible.shiftGroupId] : [])));
  if (!groups.size) return [];
  return around.flatMap(({ dateKey, day }) => {
    // Fecha flexible: los turnos de SU grupo. Las demás (franco, varios bloques,
    // grupo NORMAL): lo programado y, por si trabajó igual, los turnos de los
    // grupos vecinos; así esa entrada no se atribuye a otra fecha.
    const templates = day.flexible ? day.flexible.templates : day.groupTemplates.filter((template) => groups.has(template.shiftGroupId));
    const scheduled = day.obligations.map(({ template, scheduledStartAt }) => ({ templateId: template.id, startAt: scheduledStartAt, endAt: scheduledInstantForShiftTime(scheduledStartAt, template.endTime, template.crossesMidnight) }));
    return [...scheduled, ...templates].map(({ templateId, startAt: start, endAt }) => ({ templateId, startAt: start, endAt, dateKey }));
  });
}

/** Entrada dentro de la tolerancia de algo programado en otra fecha que `dateKey`. */
function startsOnTimeElsewhere(days: EmployeeDays, startAt: Date, dateKey: string): boolean {
  return surroundingDateKeys(argentinaDateKey(startAt)).some((key) => key !== dateKey && days.get(key)?.obligations.some(({ template, scheduledStartAt }) => {
    const late = (+startAt - +scheduledStartAt) / 60_000;
    return late <= template.entryToleranceAfterMinutes && late >= -template.entryToleranceBeforeMinutes;
  }));
}

const DAY_MS = 24 * 60 * 60_000;

/**
 * Fecha a la que pertenece cada jornada: exactamente una (null = ninguna fecha
 * flexible cerca). Única regla para la entrada, la salida y la evaluación
 * diferida; sólo depende de las entradas, así que no cambia al cerrar la jornada.
 *
 * 1. La del turno más cercano entre TODOS los posibles de las fechas vecinas,
 *    sean del grupo que sean (`nearestOccurrence`).
 * 2. Salvo que siga a otra entrada cuyo turno no había terminado (salió y
 *    volvió): va con ella, si no está en horario para un turno de otra fecha.
 */
export function sessionDateKeys(days: EmployeeDays, sessions: ReadonlyArray<{ id: string; startAt: Date }>): Map<string, string | null> {
  const nearest = sessions.map((session) => ({ ...session, occurrence: nearestOccurrence(session.startAt, possibleOccurrences(days, session.startAt)) })).sort((a, b) => +a.startAt - +b.startAt);
  return new Map(nearest.map(({ id, startAt, occurrence }) => {
    if (!occurrence) return [id, null];
    const previous = nearest.find((item) => item.startAt < startAt && +startAt - +item.startAt <= DAY_MS && item.occurrence && item.occurrence.endAt > startAt)?.occurrence;
    return [id, previous && !startsOnTimeElsewhere(days, startAt, previous.dateKey) ? previous.dateKey : occurrence.dateKey];
  }));
}

/** Fechas necesarias para asignar las jornadas que empezaron entre `fromKey` y `toKey`: sus vecinas y las de la jornada anterior. */
export function dateKeysToAssign(fromKey: string, toKey: string): string[] {
  const keys: string[] = [];
  for (let key = previousCalendarDateKey(previousCalendarDateKey(fromKey)); key <= nextCalendarDateKey(toKey); key = nextCalendarDateKey(key)) keys.push(key);
  return keys;
}

/**
 * ¿La jornada iniciada en `startAt` la gobierna la evaluación flexible? null =
 * evaluación de siempre. Sin grupos flexibles es una sola consulta a una tabla vacía.
 */
export async function resolveFlexibleSession(employeeId: string, startAt: Date): Promise<FlexibleDay | null> {
  const today = argentinaDateKey(startAt);
  const modes = await loadEvaluationModes();
  if (!surroundingDateKeys(today).some((dateKey) => flexibleGroupsOn(modes, dateKey).size)) return null;
  const days = (await loadEmployeeDays([employeeId], dateKeysToAssign(today, today), modes)).get(employeeId)!;
  if (!surroundingDateKeys(today).some((dateKey) => days.get(dateKey)?.flexible)) return null;
  const previous = await prisma.workShift.findMany({ where: { employeeId, startAt: { gte: new Date(+startAt - DAY_MS), lt: startAt }, status: { notIn: DISCARDED_SHIFT_STATUSES } }, select: { id: true, startAt: true } });
  const dateKey = sessionDateKeys(days, [...previous, { id: "", startAt }]).get("");
  const flexible = dateKey ? days.get(dateKey)!.flexible : null;
  return flexible && !flexible.shadow ? flexible : null;
}
