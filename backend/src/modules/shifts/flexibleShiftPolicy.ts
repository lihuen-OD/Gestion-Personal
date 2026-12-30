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
import { resolveWorkObligationCandidates, type WorkObligationCandidate, type WorkObligationReader } from "./workObligation.service";
import { ENTRY_EVALUATION_STEP, pinAttendanceDate, pinnedAttendanceDates } from "./workShiftAttendanceDate";

/** Lo que se lee para decidir la modalidad. Dentro de una transacción se pasa la propia: pedir otra conexión desde ahí agota el pool. */
export type FlexiblePolicyReader = WorkObligationReader & Pick<PrismaTransactionClient, "shiftGroupEvaluationMode" | "flexibleShiftEvaluation" | "workShift">;

export type GroupEvaluation = { mode: AttendanceEvaluationMode; shadow: boolean };
export type ModeRow = GroupEvaluation & { shiftGroupId: string; effectiveFrom: Date };

/** Historia de modalidades. Vacía mientras ningún grupo se haya configurado: el resto del módulo no consulta nada más. */
export function loadEvaluationModes(db: Pick<PrismaTransactionClient, "shiftGroupEvaluationMode"> = prisma): Promise<ModeRow[]> {
  return db.shiftGroupEvaluationMode.findMany({ select: { shiftGroupId: true, effectiveFrom: true, mode: true, shadow: true }, orderBy: { effectiveFrom: "asc" } });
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
export async function loadGroupTemplates(groupIds: ReadonlySet<string>, dateKeys: readonly string[], db: Pick<PrismaTransactionClient, "shiftTemplateVersion"> = prisma): Promise<Map<string, GroupTemplate[]>> {
  const result = new Map<string, GroupTemplate[]>(dateKeys.map((dateKey) => [dateKey, []]));
  if (!groupIds.size) return result;
  // Toda la historia de las plantillas que alguna vez fueron del grupo: la
  // versión que rige puede haberla sacado de él.
  const templateIds = (await db.shiftTemplateVersion.findMany({ where: { shiftGroupId: { in: [...groupIds] } }, select: { templateId: true }, distinct: ["templateId"] })).map((row) => row.templateId);
  const versions = await db.shiftTemplateVersion.findMany({ where: { templateId: { in: templateIds } }, orderBy: [{ validFrom: "asc" }, { templateId: "asc" }] });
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
 * evaluación. Una fecha ya evaluada, o con una jornada que empezó flexible, sigue
 * siendo suya aunque después cambie la asignación. La sombra no cuenta. `withoutSchedule`: obligados que hoy no tienen
 * horario; pudieron tenerlo en la fecha, así que se deciden igual que el resto.
 */
export async function employeesWithFlexibleDay(candidates: readonly WorkObligationCandidate[], dateKey: string, withoutSchedule: readonly string[] = []): Promise<Set<string>> {
  const employeeIds = [...new Set([...candidates.map((item) => item.employeeId), ...withoutSchedule])];
  if (!employeeIds.length) return new Set();
  const modes = await loadEvaluationModes();
  const groups = flexibleGroupsOn(modes, dateKey);
  if (!groups.size) return new Set();
  const [templates, changed] = await Promise.all([loadGroupTemplates(groups, [dateKey]), loadTemplatesAsOf(dateKey)]);
  const effective = changed ? (await resolveWorkObligationCandidates(dateKey, { employeeIds, asOf: true })).candidates : candidates;
  const evaluated = await prisma.flexibleShiftEvaluation.findMany({ where: { operationalDate: argentinaCalendarDate(dateKey), shadow: false, employeeId: { in: employeeIds } }, select: { employeeId: true } });
  const flexible = new Set(flexibleObligations(effective, templates.get(dateKey)!).map((item) => item.employeeId));
  for (const employeeId of await employeesKeptNormal([...flexible], dateKey, modes)) flexible.delete(employeeId);
  const started = await loadStartedShifts(employeeIds, [dateKey], prisma);
  return new Set([...flexible, ...evaluated.map((item) => item.employeeId), ...[...started.values()].map((item) => item.employeeId)]);
}

/** De unas personas cuya fecha hoy sería flexible, las que ya tienen en ella una jornada procesada en NORMAL: la siguen controlando los chequeos de siempre. */
async function employeesKeptNormal(employeeIds: string[], dateKey: string, modes: readonly ModeRow[]): Promise<Set<string>> {
  if (!employeeIds.length) return new Set();
  const noon = argentinaNoon(dateKey);
  const shifts = await prisma.workShift.findMany({ where: { employeeId: { in: employeeIds }, startAt: { gte: new Date(+noon - 2 * DAY_MS), lte: new Date(+noon + 2 * DAY_MS) }, status: { notIn: DISCARDED_SHIFT_STATUSES } }, select: { id: true, employeeId: true, startAt: true } });
  const pinned = await pinnedAttendanceDates(shifts, prisma);
  const normal = await shiftsProcessedAsNormal(shifts.filter((shift) => !pinned.has(shift.id)), prisma);
  const people = [...new Set(shifts.filter((shift) => normal.has(shift.id)).map((shift) => shift.employeeId))];
  if (!people.length) return new Set();
  const daysOf = await loadEmployeeDays(people, dateKeysToAssign(dateKey, dateKey), modes);
  const shiftsOf = groupByEmployee(shifts);
  return new Set(people.filter((employeeId) => {
    const own = shiftsOf.get(employeeId)!;
    const dateOf = sessionDateKeys(daysOf.get(employeeId)!, own, pinned);
    const ofDate = own.filter((shift) => dateOf.get(shift.id) === dateKey);
    return ofDate.some((shift) => normal.has(shift.id)) && !ofDate.some((shift) => pinned.has(shift.id));
  }));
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
  /** Hoy ya no sería flexible: lo es porque una jornada de la fecha empezó así (`loadStartedShifts`). */
  startedFlexible?: boolean;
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
export async function loadEmployeeDays(employeeIds: readonly string[], dateKeys: readonly string[], modes: readonly ModeRow[], { simulated = false } = {}, db: FlexiblePolicyReader = prisma): Promise<Map<string, EmployeeDays>> {
  const result = new Map<string, EmployeeDays>(employeeIds.map((employeeId) => [employeeId, new Map()]));
  const groupsOn = (dateKey: string) => new Set([...flexibleGroupsOn(modes, dateKey), ...(simulated ? shadowGroupsOn(modes, dateKey) : [])]);
  const templatesByDate = await loadGroupTemplates(new Set(dateKeys.flatMap((dateKey) => [...groupsOn(dateKey)])), dateKeys, db);
  const evaluated = await loadEvaluatedShifts(employeeIds, dateKeys, db);
  const started = await loadStartedShifts(employeeIds, dateKeys, db);
  for (const dateKey of dateKeys) {
    const groups = groupsOn(dateKey);
    const groupTemplates = templatesByDate.get(dateKey)!;
    const { candidates } = await resolveWorkObligationCandidates(dateKey, { employeeIds: [...employeeIds], asOf: true }, db);
    const obligationsOf = groupByEmployee(candidates);
    const flexible = new Map(flexibleObligations(candidates, groupTemplates.filter((template) => groups.has(template.shiftGroupId))).map((item) => [item.employeeId, item]));
    for (const employeeId of employeeIds) {
      const current = flexible.get(employeeId);
      const past = recordedObligation(employeeId, evaluated.get(`${employeeId}|${dateKey}`), groupTemplates);
      const kept = past || current ? null : recordedObligation(employeeId, started.get(`${employeeId}|${dateKey}`), groupTemplates);
      const own = kept ?? (past && !(current?.scheduled.templateId === past.scheduled.templateId && +current.scheduled.startAt === +past.scheduled.startAt) ? past : current);
      result.get(employeeId)!.set(dateKey, {
        obligations: own && own !== current ? [own.candidate] : obligationsOf.get(employeeId) ?? [],
        flexible: own ? { ...own, dateKey, ...(kept ? { startedFlexible: true } : {}), templates: groupTemplates.filter((template) => template.shiftGroupId === own.shiftGroupId) } : null,
        groupTemplates,
      });
    }
  }
  return result;
}

type RecordedShift = { shiftGroupId: string; templateId: string; startTime: string; endTime: string; startAt: Date; endAt: Date };

/** Turno programado con el que ya se evaluó cada persona y fecha ("legajo|fecha"). */
async function loadEvaluatedShifts(employeeIds: readonly string[], dateKeys: readonly string[], db: FlexiblePolicyReader): Promise<Map<string, RecordedShift>> {
  const rows = await db.flexibleShiftEvaluation.findMany({
    where: { employeeId: { in: [...employeeIds] }, operationalDate: { in: dateKeys.map(argentinaCalendarDate) }, shadow: false },
    select: { employeeId: true, operationalDate: true, shiftGroupId: true, scheduledShift: true },
  });
  return new Map(rows.map((row) => [`${row.employeeId}|${calendarDateKey(row.operationalDate)}`, recordedShift(row)]));
}

function recordedShift({ shiftGroupId, scheduledShift }: { shiftGroupId: string; scheduledShift: unknown }): RecordedShift {
  const { templateId, startTime, endTime, startAt, endAt } = scheduledShift as Record<"templateId" | "startTime" | "endTime" | "startAt" | "endAt", string>;
  return { shiftGroupId, templateId, startTime, endTime, startAt: new Date(startAt), endAt: new Date(endAt) };
}

/**
 * Grupo y turno programado con los que empezó la primera jornada flexible de cada
 * persona y fecha ("legajo|fecha"). Es la regla simétrica de
 * `shiftsProcessedAsNormal`: lo que empezó flexible difirió sus avisos, así que
 * pasar después a un grupo NORMAL, o quedar sin turno, no puede dejarlos sin
 * evaluar. No cuentan una jornada anulada ni una entrada corregida (se vuelve a
 * decidir).
 */
export async function loadStartedShifts(employeeIds: readonly string[] | null, dateKeys: readonly string[], db: Pick<PrismaTransactionClient, "workShift">): Promise<Map<string, RecordedShift & { employeeId: string }>> {
  const result = new Map<string, RecordedShift & { employeeId: string }>();
  if (!dateKeys.length || employeeIds?.length === 0) return result;
  const days = [...dateKeys].sort();
  const rows = await db.workShift.findMany({
    where: {
      ...(employeeIds ? { employeeId: { in: [...employeeIds] } } : {}),
      // Una jornada empieza el día de su fecha operativa o en uno vecino.
      startAt: { gte: new Date(+argentinaNoon(days[0]!) - 2 * DAY_MS), lte: new Date(+argentinaNoon(days.at(-1)!) + 2 * DAY_MS) },
      status: { notIn: DISCARDED_SHIFT_STATUSES },
      attendanceDate: { operationalDate: { in: days.map(argentinaCalendarDate) } },
    },
    select: { employeeId: true, startAt: true, attendanceDate: { select: { operationalDate: true, entryAt: true, shiftGroupId: true, scheduledShift: true } } },
    orderBy: [{ startAt: "asc" }, { id: "asc" }],
  });
  for (const { employeeId, startAt, attendanceDate } of rows) {
    if (!attendanceDate || +attendanceDate.entryAt !== +startAt) continue;
    const key = `${employeeId}|${calendarDateKey(attendanceDate.operationalDate)}`;
    if (!result.has(key)) result.set(key, { employeeId, ...recordedShift(attendanceDate) });
  }
  return result;
}

/** Obligación registrada de una fecha ya evaluada, o con una jornada que empezó flexible: rigen las reglas de entonces, no la asignación actual. */
function recordedObligation(employeeId: string, recorded: RecordedShift | undefined, templates: readonly GroupTemplate[]): FlexibleObligation | null {
  const template = recorded && templates.find((item) => item.templateId === recorded.templateId && item.shiftGroupId === recorded.shiftGroupId);
  if (!recorded || !template) return null;
  const scheduled = { ...template, ...recorded };
  // Para atribuir fichadas bastan el horario y las tolerancias; los mínimos y avisos del turno no participan.
  const rules = { ...scheduled, id: scheduled.templateId, crossesMidnight: argentinaDateKey(scheduled.endAt) !== argentinaDateKey(scheduled.startAt), minimumMinutesForCompliance: null, maximumInformativeMinutes: null, missingOutAlertAfterMinutes: null };
  return { employeeId, shiftGroupId: recorded.shiftGroupId, scheduled, candidate: { employeeId, template: rules, scheduledStartAt: scheduled.startAt } };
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
/** Una entrada ya atribuida y hasta cuándo la siguiente puede ser un regreso a ella. */
type AssignedEntry = { startAt: Date; dateKey: string; endAt: Date };

/**
 * Fecha a la que pertenece cada jornada: exactamente una (null = ninguna fecha
 * flexible cerca). Única regla para la entrada, la salida, la evidencia de los
 * chequeos de siempre y la evaluación diferida; sólo depende de las entradas, así
 * que no cambia al cerrar la jornada. `pinned`: fechas ya fijadas
 * (workShiftAttendanceDate.ts), que prevalecen.
 *
 * Se recorren en orden de entrada; cada una depende de la inmediata anterior ya
 * resuelta, nunca de una más vieja:
 * 1. La del turno más cercano entre TODOS los posibles de las fechas vecinas,
 *    sean del grupo que sean (`nearestOccurrence`).
 * 2. Salvo que el turno de la entrada anterior, en SU fecha, no haya terminado
 *    (salió y volvió): va con ella, si no está en horario para un turno de otra fecha.
 */
export function sessionDateKeys(days: EmployeeDays, sessions: ReadonlyArray<{ id: string; startAt: Date }>, pinned: ReadonlyMap<string, string> = new Map()): Map<string, string | null> {
  const result = new Map<string, string | null>();
  let previous = null as AssignedEntry | null;
  for (const { id, startAt } of [...sessions].sort((a, b) => +a.startAt - +b.startAt || (a.id < b.id ? -1 : 1))) {
    const occurrences = possibleOccurrences(days, startAt);
    const nearest = nearestOccurrence(startAt, occurrences);
    const current: AssignedEntry | null = previous && previous.endAt > startAt && +startAt - +previous.startAt <= DAY_MS ? previous : null;
    const returnedTo: string | null = nearest && current && !startsOnTimeElsewhere(days, startAt, current.dateKey) ? current.dateKey : null;
    const dateKey: string | null = pinned.get(id) ?? returnedTo ?? nearest?.dateKey ?? null;
    result.set(id, dateKey);
    // Termina con el turno de la fecha asignada, no con el más cercano a secas.
    const ownEnd = nearestOccurrence(startAt, occurrences.filter((item) => item.dateKey === dateKey))?.endAt;
    const endAt = Math.max(+(ownEnd ?? 0), current?.dateKey === dateKey ? +current.endAt : 0);
    previous = dateKey && endAt ? { startAt, dateKey, endAt: new Date(endAt) } : null;
  }
  return result;
}

/** Fechas necesarias para asignar las jornadas que empezaron entre `fromKey` y `toKey`: sus vecinas y las de la jornada anterior. */
export function dateKeysToAssign(fromKey: string, toKey: string): string[] {
  const keys: string[] = [];
  for (let key = previousCalendarDateKey(previousCalendarDateKey(fromKey)); key <= nextCalendarDateKey(toKey); key = nextCalendarDateKey(key)) keys.push(key);
  return keys;
}

/** Todo lo que hace falta para atribuir una jornada y fijar su fecha, por una sola conexión. */
export type AttendanceDateDb = FlexiblePolicyReader & Pick<PrismaTransactionClient, "workShiftAttendanceDate" | "clockPunchPostProcessJob" | "$executeRaw">;
type EmployeeShift = { id: string; employeeId: string; startAt: Date };

/**
 * Día flexible de cada jornada, que queda fijado. Las ausentes son de la
 * evaluación de siempre. Turnos, obligaciones y jornadas se cargan en lote; sólo
 * fijar es por jornada. Sin grupos flexibles cerca no consulta nada. Nunca
 * considera la sombra.
 *
 * Una fecha con una jornada ya procesada en NORMAL sigue entera en NORMAL: ni esa
 * jornada ni un reingreso posterior pasan a flexible por un cambio de asignación.
 */
async function attributeShifts(all: readonly EmployeeShift[], modes: readonly ModeRow[], db: AttendanceDateDb): Promise<Map<string, FlexibleDay>> {
  const result = new Map<string, FlexibleDay>();
  const shifts = all.filter(({ startAt }) => hasFlexibleGroupsAround(modes, argentinaDateKey(startAt)));
  if (!shifts.length) return result;
  const employeeIds = [...new Set(shifts.map((shift) => shift.employeeId))];
  const starts = shifts.map((shift) => +shift.startAt);
  const [first, last] = [new Date(Math.min(...starts)), new Date(Math.max(...starts))];
  const daysOf = await loadEmployeeDays(employeeIds, dateKeysToAssign(argentinaDateKey(first), argentinaDateKey(last)), modes, {}, db);
  // Las que se atribuyen y las que las rodean, desde un día antes: de ellas puede ser un regreso.
  const stored = await db.workShift.findMany({ where: { employeeId: { in: employeeIds }, startAt: { gte: new Date(+first - DAY_MS), lte: last }, status: { notIn: DISCARDED_SHIFT_STATUSES } }, select: { id: true, employeeId: true, startAt: true } });
  const sessions = [...new Map([...stored, ...shifts].map((shift) => [shift.id, shift])).values()];
  const pinned = await pinnedAttendanceDates(sessions, db);
  const dateOf = new Map([...groupByEmployee(sessions)].flatMap(([employeeId, own]) => [...sessionDateKeys(daysOf.get(employeeId)!, own, pinned)]));
  const normalIds = await shiftsProcessedAsNormal(sessions.filter((shift) => !pinned.has(shift.id)), db);
  const datesOf = (ids: { has(id: string): boolean }) => new Set(sessions.filter((shift) => ids.has(shift.id)).map((shift) => `${shift.employeeId}|${dateOf.get(shift.id)}`));
  const [normalDates, flexibleDates] = [datesOf(normalIds), datesOf(pinned)];
  const staysNormal = (shift: EmployeeShift, date: string) => normalIds.has(shift.id) || (normalDates.has(date) && !flexibleDates.has(date));
  for (const shift of shifts) {
    const days = daysOf.get(shift.employeeId)!;
    const flexible = days.get(dateOf.get(shift.id) ?? "")?.flexible;
    if (!flexible || (!pinned.has(shift.id) && staysNormal(shift, `${shift.employeeId}|${flexible.dateKey}`))) continue;
    const agreed = pinned.has(shift.id) ? flexible : days.get(await pinAttendanceDate(shift, flexible, db))?.flexible;
    if (agreed) result.set(shift.id, agreed);
  }
  return result;
}

/**
 * De unas jornadas SIN fecha fijada, las que la evaluación de siempre ya procesó
 * al ingresar: el paso de ingreso terminó y no fijó la fecha, así que la jornada
 * no era flexible y no se vuelve a decidir, aunque después cambien la asignación,
 * el grupo o el turno. Si se corrigió la hora de entrada, ya no es la que se
 * procesó y sí se vuelve a decidir. Si alguna vez tuvo fecha fijada (aunque sea de
 * otra hora de entrada), fue flexible.
 */
export async function shiftsProcessedAsNormal(unpinned: ReadonlyArray<{ id: string; startAt: Date }>, db: Pick<PrismaTransactionClient, "clockPunchPostProcessJob">): Promise<Set<string>> {
  if (!unpinned.length) return new Set();
  const startOf = new Map(unpinned.map((shift) => [shift.id, +shift.startAt]));
  const jobs = await db.clockPunchPostProcessJob.findMany({
    where: { workShiftId: { in: [...startOf.keys()] }, kind: { in: ["ENTRY", "ROLLOVER_ENTRY"] }, stepsCompleted: { has: ENTRY_EVALUATION_STEP }, workShift: { attendanceDate: null } },
    select: { workShiftId: true, attendancePunch: { select: { timestamp: true } } },
  });
  return new Set(jobs.filter((job) => +job.attendancePunch.timestamp === startOf.get(job.workShiftId)).map((job) => job.workShiftId));
}

const hasFlexibleGroupsAround = (modes: readonly ModeRow[], dateKey: string) => surroundingDateKeys(dateKey).some((key) => flexibleGroupsOn(modes, key).size > 0);

/** ¿Alguna jornada que toque `dateKey` pudo ser de la evaluación flexible? */
export const hasFlexibleDatesAround = async (dateKey: string, db?: Pick<PrismaTransactionClient, "shiftGroupEvaluationMode">) => hasFlexibleGroupsAround(await loadEvaluationModes(db), dateKey);

/** ¿La jornada la gobierna la evaluación flexible? null = evaluación de siempre. Si la gobierna, deja fijada su fecha. */
export async function resolveFlexibleSession(employeeId: string, { id, startAt }: { id: string; startAt: Date }, db: AttendanceDateDb = prisma): Promise<FlexibleDay | null> {
  return (await attributeShifts([{ id, employeeId, startAt }], await loadEvaluationModes(db), db)).get(id) ?? null;
}

/**
 * Fecha operativa de las jornadas que son de la evaluación flexible: la fijada o,
 * si nadie la necesitó todavía, la que corresponde (y queda fijada). Las ausentes
 * son de la de siempre.
 *
 * No espera al post-proceso de la fichada: si está demorado, falló o el proceso se
 * reinició, la resuelve acá con la misma regla, y él encontrará la fecha ya fijada.
 * Si ya evaluó el ingreso y no la fijó, la jornada es NORMAL: no se resuelve otra vez.
 */
export async function flexibleAttendanceDates(shifts: readonly EmployeeShift[], db: AttendanceDateDb): Promise<Map<string, string>> {
  const pinned = await pinnedAttendanceDates(shifts, db);
  const unpinned = shifts.filter((shift) => !pinned.has(shift.id));
  if (!unpinned.length) return pinned;
  const modes = await loadEvaluationModes(db);
  const near = unpinned.filter(({ startAt }) => hasFlexibleGroupsAround(modes, argentinaDateKey(startAt)));
  if (!near.length) return pinned;
  const normal = await shiftsProcessedAsNormal(near, db);
  const pending = near.filter((shift) => !normal.has(shift.id));
  return new Map([...pinned, ...[...(await attributeShifts(pending, modes, db))].map(([id, day]) => [id, day.dateKey] as const)]);
}

/** La de una sola jornada, para sus avisos; null = la de siempre. */
export async function flexibleAttendanceDateKey(employeeId: string, shift: { id: string; startAt: Date }, db: AttendanceDateDb): Promise<string | null> {
  return (await pinnedAttendanceDates([shift], db)).get(shift.id) ?? (await resolveFlexibleSession(employeeId, shift, db))?.dateKey ?? null;
}
