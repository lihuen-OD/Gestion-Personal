import { ARGENTINA_OFFSET_MINUTES, argentinaCalendarDate, argentinaDateKey, scheduledInstantForShiftTime } from "../../shared/datetime/argentinaTime";
import { effectiveUnscheduledTemplate, entryReferenceCandidates, isShiftAssignmentActiveOnDate, isShiftAssignmentApplicableOnDate, isShiftAssignmentApplicableOnWeekday, type ShiftAssignmentStatusValue } from "./expectedShiftResolver";
import { computeExpectedMinutes, hasFixedSchedule, type Scheduled } from "./shiftTemplateTime";

// Etapa R2: la vigencia y el día de semana de una asignación los define el
// resolver central (expectedShiftResolver.ts); se re-exportan para no
// cambiar a los importadores existentes.
export { isShiftAssignmentActiveOnDate, isShiftAssignmentApplicableOnWeekday };

export const DEFAULT_ABSOLUTE_OPEN_SHIFT_LIMIT_MINUTES = 1200;
export const DEFAULT_MAXIMUM_INFORMATIVE_MINUTES = 600;

export type ShiftAssignmentStatusRef = ShiftAssignmentStatusValue;

export interface ShiftTemplateRef {
  id: string;
  code: string;
  /** null = turno sin horario fijo: no hay puntualidad ni salida esperada. */
  startTime: string | null;
  endTime: string | null;
  crossesMidnight: boolean;
  entryToleranceBeforeMinutes: number;
  entryToleranceAfterMinutes: number;
  exitToleranceBeforeMinutes: number;
  exitToleranceAfterMinutes: number;
  minimumMinutesForCompliance: number | null;
  maximumInformativeMinutes: number | null;
  missingOutAlertAfterMinutes: number | null;
  absoluteOpenShiftLimitMinutes: number;
}

// effectiveFrom/effectiveTo/weekdays son opcionales a propósito (Etapa 8J):
// en la base ShiftAssignment.effectiveFrom siempre existe (obligatorio desde
// la Etapa 8I), pero a nivel de este helper puro los dejamos opcionales para
// no forzar a todos los fixtures/tests preexistentes (Etapa <8I) a cargar
// vigencia — ausente = sin restricción, igual que si fuera "siempre vigente,
// todos los días".
export interface EmployeeShiftAssignmentRef {
  shiftTemplateId: string;
  status: ShiftAssignmentStatusRef;
  effectiveFrom?: Date;
  effectiveTo?: Date | null;
  weekdays?: number[];
}

// Combina status + vigencia + weekday contra un INSTANTE real (ej. la
// fichada), resolviendo la fecha calendario Argentina internamente — para
// que ningún llamador tenga que reimplementar esa conversión.
export function isShiftAssignmentApplicableForInstant(assignment: EmployeeShiftAssignmentRef, instant: Date): boolean {
  if (assignment.status !== "HABILITADO") return false;
  const referenceDate = argentinaCalendarDate(argentinaDateKey(instant));
  return isShiftAssignmentApplicableOnDate(assignment, referenceDate);
}

export type ShiftMatchCase = "ENABLED" | "DISABLED_FOR_EMPLOYEE" | "GENERAL_UNASSIGNED" | "NO_MATCH";

export interface ShiftMatchResult {
  case: ShiftMatchCase;
  template: ShiftTemplateRef | null;
  differenceMinutes: number | null;
}

function differenceInMinutes(actual: Date, scheduled: Date) {
  return Math.round((actual.getTime() - scheduled.getTime()) / 60_000);
}

// Busca la ocurrencia (hoy, ayer o mañana) del horario de inicio más cercana
// a `actualAt`, para no fallar cerca de la medianoche. Exportada (Etapa
// 15M.19F) para que `attendanceInactivity.service.ts` pueda reutilizar
// exactamente este mismo criterio de "a qué ocurrencia del turno pertenece
// una fichada" al decidir si una obligación puntual de ingreso fue
// cumplida — nunca reimplementar esta cuenta en otro módulo.
export function closestOccurrence(actualAt: Date, startTime: string) {
  const today = scheduledInstantForShiftTime(actualAt, startTime);
  const candidates = [today, new Date(today.getTime() - 24 * 60 * 60_000), new Date(today.getTime() + 24 * 60 * 60_000)]
    .map((scheduledAt) => ({ scheduledAt, differenceMinutes: differenceInMinutes(actualAt, scheduledAt) }))
    .sort((a, b) => Math.abs(a.differenceMinutes) - Math.abs(b.differenceMinutes));
  return candidates[0]!;
}

export interface OutOfShiftWorkdayResult {
  evaluated: boolean;
  outsideShift: boolean;
  overlapMinutes: number | null;
  scheduledStartAt: Date | null;
  scheduledEndAt: Date | null;
}

// Etapa 15M.7D: compara intervalos reales semicerrados [inicio, fin). Sólo
// un turno propio HABILITADO constituye una referencia válida. Tocar el
// límite (por ejemplo, comenzar exactamente cuando termina el turno) da
// cero solapamiento.
export function evaluateOutOfShiftWorkday(input: {
  match: ShiftMatchResult;
  actualStartAt: Date;
  actualEndAt: Date;
  /** R4.4: inicio programado CONGELADO del bloque de rotación (si no, la ocurrencia más cercana, como siempre). */
  scheduledStartAt?: Date | null;
}): OutOfShiftWorkdayResult {
  if (input.match.case !== "ENABLED" || !input.match.template || !hasFixedSchedule(input.match.template)) {
    return { evaluated: false, outsideShift: false, overlapMinutes: null, scheduledStartAt: null, scheduledEndAt: null };
  }

  const scheduledStartAt = input.scheduledStartAt ?? closestOccurrence(input.actualStartAt, input.match.template.startTime).scheduledAt;
  const scheduledEndAt = scheduledInstantForShiftTime(scheduledStartAt, input.match.template.endTime, input.match.template.crossesMidnight);
  const overlapMilliseconds = Math.max(
    0,
    Math.min(input.actualEndAt.getTime(), scheduledEndAt.getTime()) - Math.max(input.actualStartAt.getTime(), scheduledStartAt.getTime()),
  );

  return {
    evaluated: true,
    outsideShift: overlapMilliseconds === 0,
    overlapMinutes: Math.floor(overlapMilliseconds / 60_000),
    scheduledStartAt,
    scheduledEndAt,
  };
}

// Etapa 13A: turnos propios del empleado (asignación aplicable ese día) SIEMPRE
// ganan como referencia — sin ventana de tolerancia que los excluya. Antes de
// esta etapa, esta función descartaba el turno propio si la diferencia caía
// fuera de [-entryToleranceBeforeMinutes, maximumInformativeMinutes +
// entryToleranceAfterMinutes]; eso hacía que un ingreso anticipado más allá
// de esos pocos minutos de tolerancia "antes" cayera al buscador de turnos
// generales/ajenos (Caso C/D), pudiendo matchear el turno de otro empleado
// (ej. turno propio 08:30, entrada 08:00, turno ajeno de 08:00 en el
// sistema) o quedar "sin identificar" aunque el empleado sí tuviera turno
// asignado ese día. Regla funcional aprobada (ver
// docs/decisions/SHIFT_ENTRY_CLASSIFICATION_13A.md): si el empleado tiene un
// turno propio aplicable ese día, ese turno es siempre la referencia — nunca
// se busca un turno alternativo no asignado para "hacer match", sin importar
// qué tan lejos esté la fichada de su horario. Con más de un turno propio
// aplicable, gana el más cercano en el tiempo (mismo criterio ya usado desde
// antes de esta etapa — ver "elige el turno más cercano..." en el test).
function closestOwnMatch(actualAt: Date, templates: Scheduled<ShiftTemplateRef>[]): { template: ShiftTemplateRef; differenceMinutes: number } | null {
  if (!templates.length) return null;
  const candidates = templates
    .map((template) => ({ template, ...closestOccurrence(actualAt, template.startTime) }))
    .sort((a, b) => Math.abs(a.differenceMinutes) - Math.abs(b.differenceMinutes));
  return candidates[0]!;
}

export function hasNoShiftAssignments(employeeAssignments: EmployeeShiftAssignmentRef[]) {
  return employeeAssignments.length === 0;
}

// Etapa 13E.1 (docs/decisions/SHIFT_CONFIGURATION_ALERT_POLICY_13E.md):
// los turnos sólo aplican a un empleado con ShiftAssignment propia. Antes de
// esta etapa, sin turno propio aplicable ese día, se buscaba un segundo
// candidato por coincidencia horaria contra CUALQUIER ShiftTemplate activo
// no asignado a este empleado (`closestWithinTolerance` sobre
// "turnos generales") — eso trataba una coincidencia de horario con el turno
// de otra persona como si fuera evidencia real para este empleado. Regla
// funcional aprobada: que una fichada coincida con el horario de un turno
// ajeno no significa que ese turno le aplique. Se eliminó por completo esa
// búsqueda (y la función `closestWithinTolerance` que la resolvía, sin otro
// llamador) — sin turno propio aplicable, el resultado es directamente
// NO_MATCH, sin ningún paso intermedio de "turno general".
export function matchShiftForEmployee(input: {
  actualAt: Date;
  employeeAssignments: EmployeeShiftAssignmentRef[];
  activeTemplates: ShiftTemplateRef[];
}): ShiftMatchResult {
  // Etapa R2: candidatos desde el resolver central — asignaciones propias
  // aplicables el día CALENDARIO de la fichada (P9), habilitadas primero y
  // deshabilitadas después, contra plantillas ACTIVO. La elección por cercanía
  // (y su desempate por orden) sigue siendo la de siempre.
  const referenceDate = argentinaCalendarDate(argentinaDateKey(input.actualAt));
  const candidates = entryReferenceCandidates({ referenceDate, assignments: input.employeeAssignments, activeTemplates: input.activeTemplates });
  const enabledIds = new Set(candidates.filter((candidate) => candidate.enabled).map((candidate) => candidate.template.id));

  // Sin horario fijo no hay cercanía posible: cede ante un turno programado
  // habilitado ese día y gana sobre uno programado que ya se deshabilitó.
  // Entre varios (datos inconsistentes) elige el selector único del resolver.
  const scheduled = candidates.flatMap(({ template, enabled }) => (hasFixedSchedule(template) ? [{ template, enabled }] : []));
  const unscheduled = candidates.filter((candidate) => !hasFixedSchedule(candidate.template));
  if (!scheduled.some((candidate) => candidate.enabled)) {
    const enabled = effectiveUnscheduledTemplate(unscheduled.flatMap((candidate) => (candidate.enabled ? [candidate.template] : [])));
    const own = enabled ?? (scheduled.length ? null : effectiveUnscheduledTemplate(unscheduled.map((candidate) => candidate.template)));
    if (own) return { case: enabled ? "ENABLED" : "DISABLED_FOR_EMPLOYEE", template: own, differenceMinutes: null };
  }

  const ownMatch = closestOwnMatch(input.actualAt, scheduled.map((candidate) => candidate.template));
  if (ownMatch) {
    return { case: enabledIds.has(ownMatch.template.id) ? "ENABLED" : "DISABLED_FOR_EMPLOYEE", template: ownMatch.template, differenceMinutes: ownMatch.differenceMinutes };
  }

  return { case: "NO_MATCH", template: null, differenceMinutes: null };
}

export interface EntryPunctualityResult {
  evaluated: boolean;
  lateArrival: boolean;
  earlyArrival: boolean;
  differenceMinutes: number | null;
}

/**
 * Solo se afirma puntualidad de ingreso cuando el turno coincidente está
 * HABILITADO para el empleado (Caso A) — un turno DESHABILITADO/general no
 * genera ni llegada tarde ni ingreso anticipado, sólo la alerta de
 * configuración correspondiente (ver alertTypeForMatch en el runner).
 *
 * Etapa 13A: agrega `earlyArrival` (ingreso antes de
 * -entryToleranceBeforeMinutes) como contraparte simétrica de `lateArrival`.
 * Con closestOwnMatch ya sin ventana de exclusión (ver más arriba), un turno
 * propio siempre matchea, así que un ingreso antes del horario del turno
 * asignado ahora se clasifica acá en vez de caer en NO_MATCH/GENERAL_UNASSIGNED.
 */
export function evaluateEntryPunctuality(match: ShiftMatchResult): EntryPunctualityResult {
  if (match.case !== "ENABLED" || !match.template || match.differenceMinutes === null) {
    return { evaluated: false, lateArrival: false, earlyArrival: false, differenceMinutes: null };
  }
  const { differenceMinutes, template } = match;
  return {
    evaluated: true,
    lateArrival: differenceMinutes > template.entryToleranceAfterMinutes,
    earlyArrival: differenceMinutes < -template.entryToleranceBeforeMinutes,
    differenceMinutes,
  };
}

/**
 * R4.9C.2 O2 (SHIFT_ROTATION_AUDIT_PLAN.md §25.19): primer instante, en ms
 * desde el inicio programado, en que un ingreso es TARDÍO con la puntualidad
 * vigente. `differenceInMinutes` redondea (Math.round, mitad hacia arriba),
 * así que `lateArrival` (redondeado > tolerancia) equivale a
 * Δ ≥ tolerancia + 0,5 min. La falta de ingreso vence en este mismo instante:
 * nunca antes de que la entrada deje de ser puntual.
 */
export function lateEntryThresholdMs(entryToleranceAfterMinutes: number): number {
  return (entryToleranceAfterMinutes * 60 + 30) * 1000;
}

// Etapa 13A, caso H del pedido ("entrada muy anticipada", ej. turno 08:30
// con entrada 04:00): un ingreso anticipado sigue siendo INGRESO_ANTICIPADO
// sin importar la magnitud (nunca se reclasifica como turno ajeno ni como
// "no identificado" — el turno asignado sigue siendo la referencia), pero a
// partir de este umbral se sube la severidad de INFO a ADVERTENCIA para que
// RRHH pueda distinguir/filtrar un caso que amerita revisión manual (posible
// error de fichada, doble turno, etc.) de un adelanto normal de unos
// minutos. Umbral propuesto y documentado acá (no configurable por turno:
// no hay hoy ningún campo de "tolerancia de ingreso muy anticipado" en
// ShiftTemplate, y agregar uno sería una migración nueva sin necesidad
// confirmada) — ver docs/decisions/SHIFT_ENTRY_CLASSIFICATION_13A.md.
export const EARLY_ARRIVAL_REVIEW_THRESHOLD_MINUTES = 240;

export function isEarlyArrivalReviewRequired(differenceMinutes: number): boolean {
  return Math.abs(differenceMinutes) >= EARLY_ARRIVAL_REVIEW_THRESHOLD_MINUTES;
}

/**
 * Fecha operativa ("YYYY-MM-DD") de una jornada: a qué día pertenece su
 * obligación, que no siempre es el día calendario del ingreso
 * (docs/decisions/EMPLOYEE_DAY_OFF.md §4). Única definición para francos.
 *
 * Con el turno que adoptó la jornada se toma su ocurrencia más cercana
 * (`closestOccurrence`, mismo criterio que `evaluateOutOfShiftWorkday`). Si el
 * ingreso cae dentro de [inicio − EARLY_ARRIVAL_REVIEW_THRESHOLD_MINUTES, fin)
 * de esa ocurrencia, la fecha es la del inicio programado: la noche 23:00-07:00
 * del día 10 sigue siendo del 10 aunque se fiche a las 00:15. Fuera de esa
 * ventana (p. ej. trabajo extra a las 21:00 de alguien con turno 08:00) o sin
 * turno, es la fecha argentina del ingreso.
 */
export function workShiftOperationalDateKey(startAt: Date, template: Pick<ShiftTemplateRef, "startTime" | "endTime" | "crossesMidnight"> | null, scheduledStartAt?: Date | null): string {
  // R4.4: el bloque de rotación congelado define la fecha operativa (la del
  // inicio programado), sin depender de la ocurrencia más cercana.
  if (scheduledStartAt) return argentinaDateKey(scheduledStartAt);
  if (template && hasFixedSchedule(template)) {
    const { scheduledAt } = closestOccurrence(startAt, template.startTime);
    const scheduledEndAt = scheduledInstantForShiftTime(scheduledAt, template.endTime, template.crossesMidnight);
    const windowStart = scheduledAt.getTime() - EARLY_ARRIVAL_REVIEW_THRESHOLD_MINUTES * 60_000;
    if (startAt.getTime() >= windowStart && startAt.getTime() < scheduledEndAt.getTime()) return argentinaDateKey(scheduledAt);
  }
  return argentinaDateKey(startAt);
}

export interface ExitPunctualityResult {
  evaluated: boolean;
  earlyLeave: boolean;
  lateLeave: boolean;
  differenceMinutes: number | null;
  scheduledExitAt: Date | null;
}

/** Solo se afirma puntualidad de salida cuando el turno coincidente está HABILITADO para el empleado (Caso A). */
export function evaluateExitPunctuality(input: { match: ShiftMatchResult; startAt: Date; actualExitAt: Date; scheduledStartAt?: Date | null }): ExitPunctualityResult {
  if (input.match.case !== "ENABLED" || !input.match.template || !hasFixedSchedule(input.match.template)) {
    return { evaluated: false, earlyLeave: false, lateLeave: false, differenceMinutes: null, scheduledExitAt: null };
  }
  const template = input.match.template;
  // R4.4: con bloque congelado, la salida programada es la del bloque (su
  // inicio programado + la plantilla): un ingreso tardío pasada la medianoche
  // no corre la salida un día.
  const scheduledExitAt = scheduledInstantForShiftTime(input.scheduledStartAt ?? input.startAt, template.endTime, template.crossesMidnight);
  const differenceMinutes = differenceInMinutes(input.actualExitAt, scheduledExitAt);
  return {
    evaluated: true,
    earlyLeave: differenceMinutes < -template.exitToleranceBeforeMinutes,
    lateLeave: differenceMinutes > template.exitToleranceAfterMinutes,
    differenceMinutes,
    scheduledExitAt,
  };
}

export interface DurationEvaluationResult {
  insufficientHours: boolean;
  extendedShift: boolean;
  maximumThresholdUsed: number | null;
  minimumThresholdUsed: number | null;
}

/**
 * Las horas reales siempre se computan aparte; esto solo decide si
 * corresponde marcar informativamente jornada corta/extendida.
 *
 * Etapa 10D: prioridad del umbral de jornada extendida = Régimen → Turno →
 * Default. `regimeMaximumMinutes` (WorkRegime.extendedShiftAlertMinutes)
 * gana incondicionalmente cuando está seteado — nunca se combina con el del
 * turno, mismo criterio ya usado por alertOnOutOfShift/openShiftOverflowAction.
 * Si es null/undefined (el caso hoy para todo régimen existente), cae
 * exactamente al comportamiento anterior (turno o default), sin excepción.
 * No afecta minimumMinutesForCompliance/insufficientHours — el pedido de
 * esta etapa es específicamente sobre jornada extendida.
 */
export function evaluateWorkedDuration(input: { totalMinutes: number; template: ShiftTemplateRef | null; regimeMaximumMinutes?: number | null }): DurationEvaluationResult {
  const minimum = input.template?.minimumMinutesForCompliance ?? null;
  const maximum = input.regimeMaximumMinutes ?? (input.template ? input.template.maximumInformativeMinutes : DEFAULT_MAXIMUM_INFORMATIVE_MINUTES);
  return {
    insufficientHours: minimum !== null && input.totalMinutes < minimum,
    extendedShift: maximum !== null && input.totalMinutes > maximum,
    maximumThresholdUsed: maximum,
    minimumThresholdUsed: minimum,
  };
}

export type OpenShiftRiskLevel = "NORMAL" | "MISSING_OUT" | "EXPIRED";

export interface OpenShiftRiskResult {
  level: OpenShiftRiskLevel;
  minutesOpen: number;
  missingOutThresholdMinutes: number | null;
  absoluteLimitMinutes: number;
  expectedExitAt: Date | null;
}

/**
 * El olvido de salida se marca en base a la salida esperada del turno, sin
 * esperar al límite absoluto de seguridad.
 *
 * Etapa 10E: sin turno (o con turno pero sin `missingOutAlertAfterMinutes`
 * configurado), antes de esta etapa `missingOutThresholdMinutes` quedaba
 * `null` para siempre — el nivel nunca llegaba a MISSING_OUT, sólo saltaba
 * directo a EXPIRED al límite absoluto (20h default). Como
 * `checkMissingOutRisk` sólo actúa en MISSING_OUT (EXPIRED lo maneja
 * `expireOpenWorkShifts`, que con régimen ROLLOVER cierra en 0h sin generar
 * ninguna alerta), esto significaba que un olvido de salida sin turno nunca
 * generaba `ShiftAlert` en ningún momento — aunque sí aparecía correctamente
 * en Asistencia (que no depende de ShiftAlert). Hallazgo confirmado en la
 * auditoría 10E.
 *
 * Fix: usar el mismo default ya establecido para "jornada larga"
 * (`DEFAULT_MAXIMUM_INFORMATIVE_MINUTES`, el que ya usa JORNADA_EXTENDIDA
 * cuando no hay turno) como umbral de aviso temprano por defecto.
 * Etapa 15M.7C: este control es universal. La obligación de cumplir un turno
 * no altera el riesgo de que una jornada haya quedado abierta.
 */
export function evaluateOpenShiftRisk(input: { startAt: Date; now: Date; template: ShiftTemplateRef | null; scheduledStartAt?: Date | null }): OpenShiftRiskResult {
  const minutesOpen = differenceInMinutes(input.now, input.startAt);
  const absoluteLimitMinutes = input.template?.absoluteOpenShiftLimitMinutes ?? DEFAULT_ABSOLUTE_OPEN_SHIFT_LIMIT_MINUTES;

  const scheduled = input.template && hasFixedSchedule(input.template) ? input.template : null;
  const expectedExitAt = scheduled ? scheduledInstantForShiftTime(input.scheduledStartAt ?? input.startAt, scheduled.endTime, scheduled.crossesMidnight) : null;

  let missingOutThresholdMinutes: number | null = null;
  if (input.template && !scheduled) {
    // Sin horario fijo no hay salida esperada: se cuenta desde el ingreso, con
    // el máximo informativo del turno (o el default) más el aviso adicional.
    missingOutThresholdMinutes = (input.template.maximumInformativeMinutes ?? DEFAULT_MAXIMUM_INFORMATIVE_MINUTES) + (input.template.missingOutAlertAfterMinutes ?? 0);
  } else if (scheduled && scheduled.missingOutAlertAfterMinutes !== null && expectedExitAt) {
    const expectedMinutesToExit = differenceInMinutes(expectedExitAt, input.startAt);
    missingOutThresholdMinutes = expectedMinutesToExit + scheduled.exitToleranceAfterMinutes + scheduled.missingOutAlertAfterMinutes;
  } else {
    // R4.9C.2 (SHIFT_ROTATION_AUDIT_PLAN.md §25.18): con turno pero sin aviso
    // de olvido configurado, el default nunca vence antes de que termine una
    // jornada CUMPLIDA (duración programada + anticipación permitida +
    // tolerancia de salida). Sin esto, los turnos de 12 h (o de 10 h con
    // ingreso anticipado permitido) avisaban "posible olvido" antes de su
    // salida programada. Se usa la duración de la plantilla, no la salida
    // esperada: ésta depende del ingreso y, en jornadas legacy nocturnas
    // ingresadas pasada la medianoche, cae un día después.
    const compliantMaximum = scheduled
      ? computeExpectedMinutes(scheduled.startTime, scheduled.endTime, scheduled.crossesMidnight) + scheduled.entryToleranceBeforeMinutes + scheduled.exitToleranceAfterMinutes
      : 0;
    missingOutThresholdMinutes = Math.max(DEFAULT_MAXIMUM_INFORMATIVE_MINUTES, compliantMaximum);
  }

  const level: OpenShiftRiskLevel =
    minutesOpen >= absoluteLimitMinutes ? "EXPIRED" : missingOutThresholdMinutes !== null && minutesOpen >= missingOutThresholdMinutes ? "MISSING_OUT" : "NORMAL";

  return { level, minutesOpen, missingOutThresholdMinutes, absoluteLimitMinutes, expectedExitAt };
}

export type NewEntryDecision = "BLOCK_SAME_DAY_OPEN" | "ALLOW_OBSERVED";

// Genérica (no hardcodea Argentina): solo se usa para permitir, en tests, evaluar
// con un offset distinto al default. El uso real siempre pasa por el default
// (ARGENTINA_OFFSET_MINUTES, importado del helper único), nunca reimplementa el
// offset de Argentina.
function offsetDateKey(date: Date, offsetMinutes: number) {
  const shifted = new Date(date.getTime() + offsetMinutes * 60_000);
  return `${shifted.getUTCFullYear()}-${shifted.getUTCMonth()}-${shifted.getUTCDate()}`;
}

// Solo se bloquea el nuevo ingreso si la jornada previa es del mismo día y todavía está en rango normal; si no, se permite observado (nunca se inventa una salida).
export function evaluateNewEntryWithOpenShift(input: { previousOpenShiftStartAt: Date; now: Date; previousShiftRisk: OpenShiftRiskLevel; timezoneOffsetMinutes?: number }): NewEntryDecision {
  const offset = input.timezoneOffsetMinutes ?? ARGENTINA_OFFSET_MINUTES;
  const sameDay = offsetDateKey(input.previousOpenShiftStartAt, offset) === offsetDateKey(input.now, offset);
  if (sameDay && input.previousShiftRisk === "NORMAL") return "BLOCK_SAME_DAY_OPEN";
  return "ALLOW_OBSERVED";
}

export interface RestPeriodResult {
  evaluated: boolean;
  restMinutes: number | null;
  insufficientRest: boolean;
}

export function evaluateRestPeriod(input: { previousShiftEndAt: Date | null; currentShiftStartAt: Date; minimumRestMinutes: number }): RestPeriodResult {
  if (!input.previousShiftEndAt) return { evaluated: false, restMinutes: null, insufficientRest: false };
  const restMinutes = differenceInMinutes(input.currentShiftStartAt, input.previousShiftEndAt);
  return { evaluated: true, restMinutes, insufficientRest: restMinutes < input.minimumRestMinutes };
}
