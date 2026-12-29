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
import { prisma, type PrismaTransactionClient } from "../../shared/prisma/client";
import { nearestOccurrence, type ShiftOccurrence } from "./flexibleShiftSelection";
import { loadTemplatesAsOf } from "./shiftTemplateAsOf";
import { hasFixedSchedule } from "./shiftTemplateTime";
import { resolveWorkObligationCandidates, type WorkObligationCandidate } from "./workObligation.service";
import { pinAttendanceDate, pinnedAttendanceDates } from "./workShiftAttendanceDate";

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

const groupsWhere = (modes: readonly ModeRow[], dateKey: string, matches: (item: GroupEvaluation) => boolean) => new Set([...evaluationsOn(modes, dateKey)].filter(([, item]) => matches(item)).map(([id]) => id));
/** Grupos que la evaluación flexible gobierna en la fecha. */
export const flexibleGroupsOn = (modes: readonly ModeRow[], dateKey: string) => groupsWhere(modes, dateKey, (item) => item.mode === "FLEXIBLE_DIFERIDO");
/** Grupos que sólo se comparan en la fecha: los gobierna la evaluación de siempre. */
export const shadowGroupsOn = (modes: readonly ModeRow[], dateKey: string) => groupsWhere(modes, dateKey, (item) => item.mode !== "FLEXIBLE_DIFERIDO" && item.shadow);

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
 * Legajos cuya ausencia de `dateKey` decide la evaluación flexible: los chequeos
 * de falta de ingreso e inactividad no la crean NI la resuelven. Si algún turno
 * cambió después de la fecha, decide con las reglas de entonces, igual que la
 * evaluación. Una fecha ya evaluada sigue siendo suya aunque después cambie la
 * asignación. La sombra no cuenta. `withoutSchedule`: obligados que hoy no tienen
 * horario; pudieron tenerlo en la fecha, así que se deciden igual que el resto.
 */
export async function employeesWithFlexibleDay(candidates: readonly WorkObligationCandidate[], dateKey: string, withoutSchedule: readonly string[] = []): Promise<Set<string>> {
  const employeeIds = [...new Set([...candidates.map((item) => item.employeeId), ...withoutSchedule])];
  if (!employeeIds.length) return new Set();
  const groups = flexibleGroupsOn(await loadEvaluationModes(), dateKey);
  if (!groups.size) return new Set();
  const [templates, changed] = await Promise.all([loadGroupTemplates(groups, [dateKey]), loadTemplatesAsOf(dateKey)]);
  const effective = changed ? (await resolveWorkObligationCandidates(dateKey, { employeeIds, asOf: true })).candidates : candidates;
  const evaluated = await prisma.flexibleShiftEvaluation.findMany({ where: { operationalDate: argentinaCalendarDate(dateKey), shadow: false, employeeId: { in: employeeIds } }, select: { employeeId: true } });
  return new Set([...flexibleObligations(effective, templates.get(dateKey)!), ...evaluated].map((item) => item.employeeId));
}

/** Filas de cada persona, en su orden: un solo recorrido, en vez de filtrar todas por cada una. */
export function groupByEmployee<T extends { employeeId: string }>(rows: readonly T[]): Map<string, T[]> {
  const result = new Map<string, T[]>();
  for (const row of rows) {
    const { employeeId } = row;
    const own = result.get(employeeId);
    if (own) own.push(row);
    else result.set(employeeId, [row]);
  }
  return result;
}

const surroundingDateKeys = (dateKey: string) => [previousCalendarDateKey(dateKey), dateKey, nextCalendarDateKey(dateKey)];

/** Sin valor como jornada trabajada. */
export const DISCARDED_SHIFT_STATUSES: WorkShiftStatus[] = ["ANULADO", "INVALIDO", "FALTA_INGRESO"];

export type FlexibleDay = FlexibleObligation & {
  dateKey: string;
  /** Turnos posibles: los del grupo en la fecha. */
  templates: GroupTemplate[];
};
type EmployeeDay = { obligations: WorkObligationCandidate[]; flexible: FlexibleDay | null; groupTemplates: GroupTemplate[] };
/** Obligaciones de una persona en cada fecha cargada. */
export type EmployeeDays = Map<string, EmployeeDay>;

/**
 * Obligaciones de cada persona en `dateKeys`, con las reglas vigentes en cada
 * fecha. Dos vistas que nunca se mezclan:
 * - productiva: sólo los grupos en FLEXIBLE_DIFERIDO. Un grupo en sombra es uno
 *   NORMAL más. Es la única que usan fichadas, avisos y evaluaciones reales.
 * - `simulated`: además, los grupos en sombra. Sólo para el registro de la sombra.
 */
export async function loadEmployeeDays(employeeIds: readonly string[], dateKeys: readonly string[], modes: readonly ModeRow[], { simulated = false } = {}): Promise<Map<string, EmployeeDays>> {
  const result = new Map<string, EmployeeDays>(employeeIds.map((employeeId) => [employeeId, new Map()]));
  const groupsOn = (dateKey: string) => new Set([...flexibleGroupsOn(modes, dateKey), ...(simulated ? shadowGroupsOn(modes, dateKey) : [])]);
  const templatesByDate = await loadGroupTemplates(new Set(dateKeys.flatMap((dateKey) => [...groupsOn(dateKey)])), dateKeys);
  const evaluated = await loadEvaluatedShifts(employeeIds, dateKeys);
  for (const dateKey of dateKeys) {
    const groups = groupsOn(dateKey);
    const groupTemplates = templatesByDate.get(dateKey)!;
    const { candidates } = await resolveWorkObligationCandidates(dateKey, { employeeIds: [...employeeIds], asOf: true });
    const obligationsOf = groupByEmployee(candidates);
    const flexible = new Map(flexibleObligations(candidates, groupTemplates.filter((template) => groups.has(template.shiftGroupId))).map((item) => [item.employeeId, item]));
    for (const employeeId of employeeIds) {
      const current = flexible.get(employeeId);
      const past = evaluatedObligation(employeeId, evaluated.get(`${employeeId}|${dateKey}`), groupTemplates);
      const own = past && !(current?.scheduled.templateId === past.scheduled.templateId && +current.scheduled.startAt === +past.scheduled.startAt) ? past : current;
      result.get(employeeId)!.set(dateKey, {
        obligations: own && own === past ? [past.candidate] : obligationsOf.get(employeeId) ?? [],
        flexible: own ? { ...own, dateKey, templates: groupTemplates.filter((template) => template.shiftGroupId === own.shiftGroupId) } : null,
        groupTemplates,
      });
    }
  }
  return result;
}

type EvaluatedShift = { shiftGroupId: string; templateId: string; startTime: string; endTime: string; startAt: Date; endAt: Date };

/** Turno programado con el que ya se evaluó cada persona y fecha ("legajo|fecha"). */
async function loadEvaluatedShifts(employeeIds: readonly string[], dateKeys: readonly string[]): Promise<Map<string, EvaluatedShift>> {
  const rows = await prisma.flexibleShiftEvaluation.findMany({
    where: { employeeId: { in: [...employeeIds] }, operationalDate: { in: dateKeys.map(argentinaCalendarDate) }, shadow: false },
    select: { employeeId: true, operationalDate: true, shiftGroupId: true, scheduledShift: true },
  });
  return new Map(rows.map(({ employeeId, operationalDate, shiftGroupId, scheduledShift }) => {
    const { templateId, startTime, endTime, startAt, endAt } = scheduledShift as Record<"templateId" | "startTime" | "endTime" | "startAt" | "endAt", string>;
    return [`${employeeId}|${calendarDateKey(operationalDate)}`, { shiftGroupId, templateId, startTime, endTime, startAt: new Date(startAt), endAt: new Date(endAt) }];
  }));
}

/** Una fecha ya evaluada conserva su obligación: corregirla usa las reglas con las que se evaluó, no la asignación actual. */
function evaluatedObligation(employeeId: string, evaluated: EvaluatedShift | undefined, templates: readonly GroupTemplate[]): FlexibleObligation | null {
  const template = evaluated && templates.find((item) => item.templateId === evaluated.templateId && item.shiftGroupId === evaluated.shiftGroupId);
  if (!evaluated || !template) return null;
  const scheduled = { ...template, ...evaluated };
  // Para atribuir fichadas bastan el horario y las tolerancias; los mínimos y avisos del turno no participan.
  const rules = { ...scheduled, id: scheduled.templateId, crossesMidnight: argentinaDateKey(scheduled.endAt) !== argentinaDateKey(scheduled.startAt), minimumMinutesForCompliance: null, maximumInformativeMinutes: null, missingOutAlertAfterMinutes: null };
  return { employeeId, shiftGroupId: evaluated.shiftGroupId, scheduled, candidate: { employeeId, template: rules, scheduledStartAt: scheduled.startAt } };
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
 * `pinned`: fechas ya fijadas (workShiftAttendanceDate.ts), que prevalecen.
 *
 * 1. La del turno más cercano entre TODOS los posibles de las fechas vecinas,
 *    sean del grupo que sean (`nearestOccurrence`).
 * 2. Salvo que siga a otra entrada cuyo turno no había terminado (salió y
 *    volvió): va con ella, si no está en horario para un turno de otra fecha.
 */
export function sessionDateKeys(days: EmployeeDays, sessions: ReadonlyArray<{ id: string; startAt: Date }>, pinned: ReadonlyMap<string, string> = new Map()): Map<string, string | null> {
  const nearest = sessions.map((session) => ({ ...session, occurrence: nearestOccurrence(session.startAt, possibleOccurrences(days, session.startAt)) })).sort((a, b) => +a.startAt - +b.startAt);
  return new Map(nearest.map(({ id, startAt, occurrence }) => {
    if (pinned.has(id)) return [id, pinned.get(id)!];
    if (!occurrence) return [id, null];
    const previous = nearest.find((item) => item.startAt < startAt && +startAt - +item.startAt <= DAY_MS && item.occurrence && item.occurrence.endAt > startAt);
    const previousKey = previous && (pinned.get(previous.id) ?? previous.occurrence!.dateKey);
    return [id, previousKey && !startsOnTimeElsewhere(days, startAt, previousKey) ? previousKey : occurrence.dateKey];
  }));
}

/** Fechas necesarias para asignar las jornadas que empezaron entre `fromKey` y `toKey`: sus vecinas y las de la jornada anterior. */
export function dateKeysToAssign(fromKey: string, toKey: string): string[] {
  const keys: string[] = [];
  for (let key = previousCalendarDateKey(previousCalendarDateKey(fromKey)); key <= nextCalendarDateKey(toKey); key = nextCalendarDateKey(key)) keys.push(key);
  return keys;
}

type AttendanceDateDb = Pick<PrismaTransactionClient, "workShiftAttendanceDate" | "$executeRaw">;

/**
 * ¿La jornada la gobierna la evaluación flexible? null = evaluación de siempre.
 * Si la gobierna, deja fijada su fecha. Sin grupos flexibles es una sola consulta
 * a una tabla vacía. Nunca considera la sombra.
 */
export async function resolveFlexibleSession(employeeId: string, shift: { id: string; startAt: Date }, db: AttendanceDateDb = prisma): Promise<FlexibleDay | null> {
  const { startAt } = shift;
  const today = argentinaDateKey(startAt);
  const modes = await loadEvaluationModes();
  if (!surroundingDateKeys(today).some((dateKey) => flexibleGroupsOn(modes, dateKey).size)) return null;
  const days = (await loadEmployeeDays([employeeId], dateKeysToAssign(today, today), modes)).get(employeeId)!;
  const previous = await prisma.workShift.findMany({ where: { employeeId, id: { not: shift.id }, startAt: { gte: new Date(+startAt - DAY_MS), lt: startAt }, status: { notIn: DISCARDED_SHIFT_STATUSES } }, select: { id: true, startAt: true } });
  const sessions = [...previous, { id: shift.id, startAt }];
  const pinned = await pinnedAttendanceDates(sessions, db);
  const dateKey = sessionDateKeys(days, sessions, pinned).get(shift.id);
  const flexible = (dateKey && days.get(dateKey)?.flexible) || null;
  if (!flexible || pinned.has(shift.id)) return flexible;
  const agreed = await pinAttendanceDate(shift, flexible.dateKey, db);
  return days.get(agreed)?.flexible ?? null;
}

/**
 * Fecha operativa de la jornada si es de la evaluación flexible: la fijada o, si
 * nadie la necesitó todavía, la que corresponde (y queda fijada). null = la de siempre.
 */
export async function flexibleAttendanceDateKey(employeeId: string, shift: { id: string; startAt: Date }, db: AttendanceDateDb): Promise<string | null> {
  return (await pinnedAttendanceDates([shift], db)).get(shift.id) ?? (await resolveFlexibleSession(employeeId, shift, db))?.dateKey ?? null;
}
