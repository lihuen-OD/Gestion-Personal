/**
 * Evaluación flexible de una jornada — reglas puras
 * (docs/decisions/SMART_ATTENDANCE_NOTIFICATIONS.md §B).
 *
 * Recibe el turno programado, los turnos del grupo vigentes en la fecha y las
 * jornadas fichadas; decide qué turno se trabajó y qué corresponde informar.
 * No escribe, no conoce grupos concretos y no toca horas.
 */

/** Iniciales, para experimentar en modo sombra: no son definitivos. Se guardan con cada evaluación. */
export const FLEXIBLE_THRESHOLDS = {
  /** Parte del turno que hay que haber trabajado para reconocerlo. */
  minimumCoverage: 0.5,
  /** Desvío máximo de entrada y de salida para un turno incompleto. */
  maximumDeviationMinutes: 120,
  /** Dos turnos con desvíos a esta distancia no se distinguen con confianza. */
  ambiguityMinutes: 30,
  /** Espera, después del último turno posible y su tolerancia, antes de evaluar. */
  evaluationMarginMinutes: 30,
} as const;
export type FlexibleThresholds = { [K in keyof typeof FLEXIBLE_THRESHOLDS]: number };

export type ShiftOccurrence = {
  templateId: string;
  code: string;
  startTime: string;
  endTime: string;
  startAt: Date;
  endAt: Date;
  entryToleranceAfterMinutes: number;
  exitToleranceBeforeMinutes: number;
  exitToleranceAfterMinutes: number;
};

/** Turno tal como queda registrado (JSON) en una evaluación o en una jornada. */
export const shiftSnapshot = ({ templateId, code, startTime, endTime, startAt, endAt, entryToleranceAfterMinutes, exitToleranceBeforeMinutes, exitToleranceAfterMinutes }: ShiftOccurrence) =>
  ({ templateId, code, startTime, endTime, startAt: startAt.toISOString(), endAt: endAt.toISOString(), entryToleranceAfterMinutes, exitToleranceBeforeMinutes, exitToleranceAfterMinutes });

/** `endAt` null = sin salida registrada (falta de salida, o abierta más allá de su límite). */
export type WorkedSession = { id: string; startAt: Date; endAt: Date | null };

export type FlexibleOutcome =
  | "TURNO_PROGRAMADO"
  | "TURNO_ALTERNATIVO"
  | "PROGRAMADO_INCOMPLETO"
  | "ALTERNATIVO_INCOMPLETO"
  | "HORARIO_NO_IDENTIFICADO"
  | "SALIDA_FALTANTE"
  | "SIN_FICHADAS";

export type FlexibleFinding = {
  type: "INGRESO_TARDE" | "SALIDA_ANTICIPADA" | "POSIBLE_INGRESO_TARDE" | "POSIBLE_SALIDA_ANTICIPADA" | "HORARIO_NO_IDENTIFICADO" | "POSIBLE_AUSENCIA";
  sessionId: string | null;
  scheduledAt: Date | null;
  actualAt: Date | null;
  minutes: number | null;
};

export type FlexibleDayResult = { outcome: FlexibleOutcome; detected: ShiftOccurrence | null; findings: FlexibleFinding[] };

const minutes = (later: Date, earlier: Date) => Math.round((later.getTime() - earlier.getTime()) / 60_000);

/**
 * Turno del que una entrada es más probablemente el inicio, para saber a qué
 * fecha pertenece. Llegar tarde es más verosímil que llegar igual de temprano:
 * el adelanto pesa el doble.
 */
export function nearestOccurrence<T extends Pick<ShiftOccurrence, "startAt" | "templateId">>(startAt: Date, occurrences: readonly T[]): T | null {
  const cost = (occurrence: T) => {
    const late = minutes(startAt, occurrence.startAt);
    return late >= 0 ? late : -2 * late;
  };
  let best: T | null = null;
  for (const occurrence of occurrences) {
    if (!best || cost(occurrence) < cost(best) || (cost(occurrence) === cost(best) && occurrence.startAt < best.startAt)) best = occurrence;
  }
  return best;
}

/**
 * Turno que la entrada empezó, si a la salida ya había terminado con su
 * tolerancia; null si la salida es compatible con él. No afirma una salida
 * tardía: sólo que, si la persona hizo ese turno, pudo olvidarse de fichar.
 */
export function shiftOverBeforeExit(startAt: Date, exitAt: Date, scheduled: ShiftOccurrence, candidates: readonly ShiftOccurrence[]): (ShiftOccurrence & { minutesAfterEnd: number }) | null {
  const started = nearestOccurrence(startAt, [scheduled, ...candidates.filter((candidate) => candidate.templateId !== scheduled.templateId)])!;
  const minutesAfterEnd = minutes(exitAt, started.endAt);
  return minutesAfterEnd > started.exitToleranceAfterMinutes ? { ...started, minutesAfterEnd } : null;
}

type ClosedSession = WorkedSession & { endAt: Date };
type Fit = { occurrence: ShiftOccurrence; first: ClosedSession; last: ClosedSession; late: number; early: number; coverage: number; span: number; deviation: number; entryOk: boolean; exitOk: boolean; complete: boolean };

/** Tiempo trabajado, dentro de `within` si se indica. `sessions` por inicio; lo superpuesto cuenta una vez. */
function workedMs(sessions: readonly ClosedSession[], within?: ShiftOccurrence): number {
  let total = 0;
  let counted = within ? +within.startAt : -Infinity;
  for (const { startAt, endAt } of sessions) {
    const end = Math.min(+endAt, within ? +within.endAt : Infinity);
    total += Math.max(0, end - Math.max(+startAt, counted));
    counted = Math.max(counted, end);
  }
  return total;
}

/**
 * Cómo calza lo trabajado (uno o más tramos) en un turno; null si no lo toca.
 * `coverage`: parte del turno trabajada; `span`: parte entre la primera entrada
 * y la última salida, huecos incluidos.
 */
function fit(occurrence: ShiftOccurrence, sessions: readonly ClosedSession[], thresholds: FlexibleThresholds): Fit | null {
  const overlapping = sessions.filter((session) => session.startAt < occurrence.endAt && session.endAt > occurrence.startAt);
  if (!overlapping.length) return null;
  const first = overlapping[0]!;
  const last = overlapping.reduce((latest, session) => (session.endAt > latest.endAt ? session : latest));
  const length = +occurrence.endAt - +occurrence.startAt;
  const coverage = workedMs(overlapping, occurrence) / length;
  const span = (Math.min(+last.endAt, +occurrence.endAt) - Math.max(+first.startAt, +occurrence.startAt)) / length;
  const late = minutes(first.startAt, occurrence.startAt);
  const early = minutes(occurrence.endAt, last.endAt);
  const entryOk = late <= occurrence.entryToleranceAfterMinutes;
  const exitOk = early <= occurrence.exitToleranceBeforeMinutes;
  return { occurrence, first, last, late, early, coverage, span, deviation: Math.abs(late) + Math.abs(early), entryOk, exitOk, complete: entryOk && exitOk && coverage >= thresholds.minimumCoverage };
}

function deviations(match: Fit, inferred: boolean): FlexibleFinding[] {
  const { occurrence, first, last } = match;
  const findings: FlexibleFinding[] = [];
  if (!match.entryOk) findings.push({ type: inferred ? "POSIBLE_INGRESO_TARDE" : "INGRESO_TARDE", sessionId: first.id, scheduledAt: occurrence.startAt, actualAt: first.startAt, minutes: match.late });
  if (!match.exitOk) findings.push({ type: inferred ? "POSIBLE_SALIDA_ANTICIPADA" : "SALIDA_ANTICIPADA", sessionId: last.id, scheduledAt: occurrence.endAt, actualAt: last.endAt, minutes: match.early });
  return findings;
}

/**
 * Orden de decisión:
 * 1. el programado completo; 2. un alternativo completo (aunque parezca una
 *    tardanza del programado: riesgo aceptado);
 * 3. el incompleto más cercano; ante diferencias chicas, el programado. Sólo
 *    respecto del programado se afirma una tardanza o salida anticipada;
 * 4. si nada calza, falta cobertura por un hueco o dos alternativos son indistinguibles, horario no identificado.
 */
export function evaluateFlexibleDay(input: { scheduled: ShiftOccurrence; candidates: readonly ShiftOccurrence[]; sessions: readonly WorkedSession[]; thresholds?: FlexibleThresholds }): FlexibleDayResult {
  const thresholds = input.thresholds ?? FLEXIBLE_THRESHOLDS;
  const { scheduled } = input;
  const alternatives = input.candidates.filter((candidate) => candidate.templateId !== scheduled.templateId);
  const sessions = [...input.sessions].sort((a, b) => +a.startAt - +b.startAt);
  if (!sessions.length) {
    return { outcome: "SIN_FICHADAS", detected: null, findings: [{ type: "POSIBLE_AUSENCIA", sessionId: null, scheduledAt: scheduled.startAt, actualAt: null, minutes: null }] };
  }

  const closed = sessions.filter((session): session is ClosedSession => session.endAt !== null);
  const own = fit(scheduled, closed, thresholds);
  if (own?.complete) return { outcome: "TURNO_PROGRAMADO", detected: scheduled, findings: [] };
  const byDeviation = (a: Fit, b: Fit) => a.deviation - b.deviation || a.occurrence.code.localeCompare(b.occurrence.code);
  const fits = alternatives.map((candidate) => fit(candidate, closed, thresholds)).filter((item): item is Fit => item !== null);
  const complete = fits.filter((item) => item.complete).sort(byDeviation)[0];
  if (complete) return { outcome: "TURNO_ALTERNATIVO", detected: complete.occurrence, findings: [] };

  const open = sessions.find((session) => session.endAt === null);
  if (open) return evaluateWithoutExit(scheduled, alternatives, sessions[0]!, thresholds);

  const within = (item: Fit) => item.coverage >= thresholds.minimumCoverage && Math.abs(item.late) <= thresholds.maximumDeviationMinutes && Math.abs(item.early) <= thresholds.maximumDeviationMinutes;
  // El programado tiene evidencia propia (la asignación): alcanza con un
  // extremo en horario, aunque el otro se aleje más que el máximo. Con menos
  // cobertura que el mínimo, sólo si lo que falta es el final (llegó y se fue
  // temprano). Si falta por un hueco entre tramos, los extremos no alcanzan para
  // reconocer el turno: una tardanza o salida anticipada no lo explicaría.
  const leftEarly = own && own.span < thresholds.minimumCoverage && !own.exitOk;
  const onTime = own && own.entryOk && own.late >= -thresholds.maximumDeviationMinutes && (own.coverage >= thresholds.minimumCoverage || leftEarly);
  const leftOnTime = own && own.exitOk && own.early >= -thresholds.maximumDeviationMinutes && own.coverage >= thresholds.minimumCoverage;
  const ownPlausible = own && (within(own) || onTime || leftOnTime) ? own : null;
  const [best, second] = fits.filter(within).sort(byDeviation);

  if (ownPlausible && (!best || ownPlausible.deviation <= best.deviation + thresholds.ambiguityMinutes)) {
    return { outcome: "PROGRAMADO_INCOMPLETO", detected: scheduled, findings: deviations(ownPlausible, false) };
  }
  if (best && (!second || second.deviation - best.deviation > thresholds.ambiguityMinutes)) {
    return { outcome: "ALTERNATIVO_INCOMPLETO", detected: best.occurrence, findings: deviations(best, true) };
  }
  return { outcome: "HORARIO_NO_IDENTIFICADO", detected: null, findings: [{ type: "HORARIO_NO_IDENTIFICADO", sessionId: closed[0]!.id, scheduledAt: scheduled.startAt, actualAt: closed[0]!.startAt, minutes: Math.round(workedMs(closed) / 60_000) }] };
}

/**
 * Sin salida no se sabe qué turno se hizo: la falta de salida ya tiene su
 * propio aviso. Sólo se agrega una tardanza (posible) si la entrada no coincide
 * con el inicio de ningún turno y sí queda cerca de uno.
 */
function evaluateWithoutExit(scheduled: ShiftOccurrence, alternatives: readonly ShiftOccurrence[], session: WorkedSession, thresholds: FlexibleThresholds): FlexibleDayResult {
  const all = [scheduled, ...alternatives].map((occurrence) => ({ occurrence, late: minutes(session.startAt, occurrence.startAt) }));
  const started = all.find((item) => item.late <= item.occurrence.entryToleranceAfterMinutes && item.late >= -thresholds.maximumDeviationMinutes);
  if (started) return { outcome: "SALIDA_FALTANTE", detected: started.occurrence, findings: [] };
  const near = all.filter((item) => item.late > 0 && item.late <= thresholds.maximumDeviationMinutes).sort((a, b) => a.late - b.late)[0];
  if (!near) return { outcome: "SALIDA_FALTANTE", detected: null, findings: [] };
  return { outcome: "SALIDA_FALTANTE", detected: near.occurrence, findings: [{ type: "POSIBLE_INGRESO_TARDE", sessionId: session.id, scheduledAt: near.occurrence.startAt, actualAt: session.startAt, minutes: near.late }] };
}
