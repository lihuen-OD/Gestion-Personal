/**
 * Evaluación diferida de las jornadas flexibles
 * (docs/decisions/SMART_ATTENDANCE_NOTIFICATIONS.md §B). Corre en el tick de
 * mantenimiento existente; sin grupos configurados es una consulta vacía.
 *
 * Una jornada se evalúa después del último turno posible del grupo más su
 * tolerancia y un margen, y cuando no queda ninguna jornada en curso. El
 * registro (`FlexibleShiftEvaluation`, único por legajo y fecha), las alertas y
 * los avisos se confirman en la misma transacción, con lo leído bajo bloqueo: un
 * reintento o una segunda instancia no duplica nada. Es definitiva, salvo una
 * ausencia que quedó obsoleta (`correctStaleAbsences`). En sombra sólo se
 * escribe el registro.
 */
import { WorkShiftStatus, type FlexibleEvaluationRetry, type Prisma } from "@prisma/client";
import { argentinaCalendarDate, argentinaDateKey, calendarDateKey, formatArgentinaDate, formatArgentinaTime, nextCalendarDateKey, previousCalendarDateKey, todayArgentinaDateKey } from "../../shared/datetime/argentinaTime";
import { formatMinutes } from "../../shared/datetime/duration";
import { jobCheckpointRepository } from "../../shared/jobs/jobCheckpoint.repository";
import { prisma, type PrismaTransactionClient } from "../../shared/prisma/client";
import { ACTIVE_DAY_OFF } from "../employee-day-offs/dayOffFilters";
import { lockEmployeeDays } from "../employee-day-offs/employeeDayLock";
import { lockEmployeeCoverage } from "../novelties/noveltyCoverage.service";
import { findEmployeeIdsExcludedByNovelty, inFlightEntryAttempts } from "../time-entries/attendanceInactivity.service";
import { recordAttendanceIncident } from "../workforce-management/attendanceNotifications";
import { calendarDayEventAt } from "../workforce-management/notificationListing";
import { resolveEmployeeNotificationRecipientsBatch } from "../workforce-management/employeeNotificationRecipients";
import { flexibleEvaluationRetryRepository, WHOLE_DATE, type RetryItem } from "./flexibleEvaluationRetry.repository";
import { evaluateFlexibleDay, FLEXIBLE_THRESHOLDS, type FlexibleDayResult, type FlexibleFinding, type ShiftOccurrence, type WorkedSession } from "./flexibleShiftSelection";
import { dateKeysToAssign, DISCARDED_SHIFT_STATUSES, evaluatedGroupsOn, flexibleObligations, loadEmployeeDays, loadEvaluationModes, loadGroupTemplates, sessionDateKeys, type EmployeeDays, type FlexibleObligation, type ModeRow } from "./flexibleShiftPolicy";
import { EFFECTIVE_HOLIDAY_WORK_STATUSES, loadHolidayRuleExclusions } from "./holidayConvocationPolicy";
import { resolveWorkObligationCandidates } from "./workObligation.service";
import { createShiftAlert } from "./workShiftEvaluationRunner";

export const FLEXIBLE_EVALUATION_JOB_KEY = "flexible-shift-evaluation";
/** Fechas por tick: una caída larga se recupera en varios. */
const MAX_DATES_PER_RUN = 7;
const MINUTE = 60_000;
const DAY_MS = 24 * 60 * MINUTE;

export type FlexibleRunResult = { evaluated: number; postponed: number; failed: number };

/** Desde cuándo puede evaluarse una fecha: el fin más tardío de los turnos posibles, su tolerancia y el margen. */
export function evaluationDueAt(templates: readonly ShiftOccurrence[]): Date {
  return new Date(Math.max(...templates.map((template) => +template.endAt + template.exitToleranceAfterMinutes * MINUTE)) + FLEXIBLE_THRESHOLDS.evaluationMarginMinutes * MINUTE);
}

/**
 * Tres pasos independientes: recorrer las fechas nuevas, reintentar lo anotado y
 * corregir ausencias obsoletas. El recorrido nunca espera a una persona: lo que
 * falla o sigue en curso se anota (flexibleEvaluationRetry.repository.ts) antes
 * de avanzar, así ninguna evaluación frena a otra ni se pierde en un reinicio.
 */
export async function runFlexibleShiftEvaluations(now: Date = new Date()): Promise<FlexibleRunResult> {
  const total: FlexibleRunResult = { evaluated: 0, postponed: 0, failed: 0 };
  const add = (result: FlexibleRunResult) => {
    total.evaluated += result.evaluated;
    total.postponed += result.postponed;
    total.failed += result.failed;
  };
  const modes = await loadEvaluationModes();
  const configured = modes.filter((row) => row.mode === "FLEXIBLE_DIFERIDO" || row.shadow);
  if (!configured.length) return total;

  add(await walkDates(calendarDateKey(configured[0]!.effectiveFrom), modes, now));
  add(await retryPending(modes, now));
  add(await correctStaleAbsences(modes, now));
  return total;
}

async function walkDates(firstDate: string, modes: ModeRow[], now: Date): Promise<FlexibleRunResult> {
  const total: FlexibleRunResult = { evaluated: 0, postponed: 0, failed: 0 };
  const today = todayArgentinaDateKey(now);
  const processed = await jobCheckpointRepository.findLastProcessedDateKey(FLEXIBLE_EVALUATION_JOB_KEY);
  let dateKey = processed && processed >= firstDate ? nextCalendarDateKey(processed) : firstDate;
  let canAdvance = true;
  for (let count = 0; dateKey <= today && count < MAX_DATES_PER_RUN; dateKey = nextCalendarDateKey(dateKey)) {
    // Sólo frena el punto de control una fecha que todavía no terminó (hoy, o
    // ayer hasta el fin del último turno): a lo sumo unas horas.
    let allDue = true;
    if (evaluatedGroupsOn(modes, dateKey).size) {
      count += 1;
      const recorded = await flexibleEvaluationRetryRepository.targetsOn(dateKey);
      if (!recorded.has(WHOLE_DATE)) {
        try {
          const result = await evaluateDate(dateKey, recorded, modes, now);
          total.evaluated += result.evaluated;
          total.postponed += result.postponed;
          total.failed += result.failed;
          allDue = result.allDue;
        } catch (error) {
          total.failed += 1;
          logFailure(dateKey, null, error);
          await flexibleEvaluationRetryRepository.record(dateKey, [{ employeeId: null, shiftGroupId: null, reason: "ERROR", error }], now);
        }
      }
    }
    canAdvance &&= allDue && dateKey < today;
    if (canAdvance) await jobCheckpointRepository.advance(FLEXIBLE_EVALUATION_JOB_KEY, dateKey);
  }
  return total;
}

/** Tope por corrida: el resto sale en las siguientes, por orden de vencimiento. */
const MAX_RETRIES_PER_RUN = 100;

async function retryPending(modes: ModeRow[], now: Date): Promise<FlexibleRunResult> {
  const total: FlexibleRunResult = { evaluated: 0, postponed: 0, failed: 0 };
  const byDate = new Map<string, FlexibleEvaluationRetry[]>();
  for (const row of await flexibleEvaluationRetryRepository.claimDue(now, MAX_RETRIES_PER_RUN)) {
    const dateKey = calendarDateKey(row.operationalDate);
    byDate.set(dateKey, [...(byDate.get(dateKey) ?? []), row]);
  }
  const failed = async (row: FlexibleEvaluationRetry, error: unknown) => {
    total.failed += 1;
    const exhausted = await flexibleEvaluationRetryRepository.fail(row, error);
    if (exhausted) console.error("FLEXIBLE_SHIFT_EVALUATION_EXHAUSTED", { severity: "critical", dateKey: calendarDateKey(row.operationalDate), employeeId: row.employeeId, attemptCount: row.attemptCount });
  };
  for (const [dateKey, rows] of [...byDate].sort(([a], [b]) => (a < b ? -1 : 1))) {
    for (const row of rows.filter((item) => item.target === WHOLE_DATE)) {
      try {
        const result = await evaluateDate(dateKey, await flexibleEvaluationRetryRepository.targetsOn(dateKey), modes, now);
        total.evaluated += result.evaluated;
        total.postponed += result.postponed;
        total.failed += result.failed;
        await (result.allDue ? flexibleEvaluationRetryRepository.resolve([row.id]) : flexibleEvaluationRetryRepository.wait([row.id], now));
      } catch (error) {
        logFailure(dateKey, null, error);
        await failed(row, error);
      }
    }
    const people = new Map(rows.flatMap((row) => (row.employeeId ? [[row.employeeId, row] as const] : [])));
    const outcomes = await evaluateEmployees(dateKey, [...people.keys()], modes, now);
    const idsOf = (...kinds: string[]) => outcomes.filter((item) => kinds.includes(item.outcome)).map((item) => people.get(item.employeeId)!.id);
    const waiting = idsOf("postponed");
    total.evaluated += idsOf("saved").length;
    total.postponed += waiting.length;
    // "skipped": otra instancia ya la evaluó, o dejó de corresponder.
    await flexibleEvaluationRetryRepository.resolve(idsOf("saved", "skipped"));
    await flexibleEvaluationRetryRepository.wait(waiting, now);
    for (const item of outcomes) if (item.outcome === "failed") await failed(people.get(item.employeeId)!, item.error);
  }
  return total;
}

function logFailure(dateKey: string, employeeId: string | null, error: unknown) {
  console.error("FLEXIBLE_SHIFT_EVALUATION_FAILED", { severity: "critical", dateKey, employeeId, error: error instanceof Error ? error.message : String(error) });
}

/** Evalúa a los obligados de una fecha que nadie evaluó ni anotó (`recorded`: los lleva el reintento). `allDue`: ya terminaron todos los grupos. */
async function evaluateDate(dateKey: string, recorded: ReadonlySet<string>, modes: ModeRow[], now: Date): Promise<FlexibleRunResult & { allDue: boolean }> {
  const evaluated = evaluatedGroupsOn(modes, dateKey);
  const templates = (await loadGroupTemplates(new Set(evaluated.keys()), [dateKey])).get(dateKey)!;
  const due = new Set<string>();
  let allDue = true;
  for (const groupId of evaluated.keys()) {
    const own = templates.filter((template) => template.shiftGroupId === groupId);
    if (!own.length) continue;
    if (evaluationDueAt(own) <= now) due.add(groupId);
    else allDue = false;
  }
  if (!due.size) return { evaluated: 0, postponed: 0, failed: 0, allDue };

  const { candidates } = await resolveWorkObligationCandidates(dateKey, { asOf: true });
  const groupOf = new Map(flexibleObligations(candidates, templates).filter((item) => due.has(item.shiftGroupId)).map((item) => [item.employeeId, item.shiftGroupId]));
  const done = groupOf.size ? new Set((await prisma.flexibleShiftEvaluation.findMany({ where: { operationalDate: argentinaCalendarDate(dateKey), employeeId: { in: [...groupOf.keys()] } }, select: { employeeId: true } })).map((row) => row.employeeId)) : new Set<string>();
  const pending = [...groupOf.keys()].filter((employeeId) => !done.has(employeeId) && !recorded.has(employeeId));
  return { ...(await evaluateAndRecord(dateKey, new Map(pending.map((employeeId) => [employeeId, groupOf.get(employeeId)!])), modes, now)), allDue };
}

/** Evalúa y deja anotado lo que no terminó. `groupOf`: persona → grupo. */
async function evaluateAndRecord(dateKey: string, groupOf: ReadonlyMap<string, string>, modes: ModeRow[], now: Date): Promise<FlexibleRunResult> {
  const outcomes = await evaluateEmployees(dateKey, [...groupOf.keys()], modes, now);
  const unfinished = outcomes.flatMap((item): RetryItem[] => {
    const who = { employeeId: item.employeeId, shiftGroupId: groupOf.get(item.employeeId)! };
    return item.outcome === "failed" ? [{ ...who, reason: "ERROR", error: item.error }] : item.outcome === "postponed" ? [{ ...who, reason: "EN_CURSO" }] : [];
  });
  await flexibleEvaluationRetryRepository.record(dateKey, unfinished, now);
  const count = (outcome: string) => outcomes.filter((item) => item.outcome === outcome).length;
  return { evaluated: count("saved"), postponed: count("postponed"), failed: count("failed") };
}

type EmployeeOutcome = { employeeId: string; outcome: "saved" | "postponed" | "skipped" } | { employeeId: string; outcome: "failed"; error: unknown };

/** Cada persona por separado: el fallo de una no afecta a las demás. Nunca lanza. */
async function evaluateEmployees(dateKey: string, employeeIds: string[], modes: ModeRow[], now: Date): Promise<EmployeeOutcome[]> {
  if (!employeeIds.length) return [];
  const dateKeys = dateKeysToAssign(previousCalendarDateKey(dateKey), nextCalendarDateKey(dateKey));
  // La carga es en lote; si falla, se repite por persona para aislar a la que la rompe.
  const batch = await loadEmployeeDays(employeeIds, dateKeys, modes).catch(() => null);
  const outcomes: EmployeeOutcome[] = [];
  for (const employeeId of employeeIds) {
    try {
      const days = (batch ?? (await loadEmployeeDays([employeeId], dateKeys, modes))).get(employeeId)!;
      outcomes.push({ employeeId, outcome: await evaluateEmployeeDay(employeeId, dateKey, days, now) });
    } catch (error) {
      logFailure(dateKey, employeeId, error);
      outcomes.push({ employeeId, outcome: "failed", error });
    }
  }
  return outcomes;
}

/** Días hacia atrás en los que una ausencia registrada se corrige si aparece actividad. */
const CORRECTION_DAYS = 7;
/** Lo escrito poco antes de evaluar pudo confirmarse después: se vuelve a mirar (mayor que cualquier transacción). */
const COMMIT_MARGIN_MS = 5 * MINUTE;

/**
 * Una ausencia queda obsoleta si después aparece una jornada u horas cargadas de
 * esa fecha (la apertura de una jornada no toma el lock del día, y una carga
 * puede llegar más tarde). Sólo se recalculan las personas con algo escrito
 * desde su última evaluación. Franco y novedad ya resuelven solos el incidente.
 */
async function correctStaleAbsences(modes: ModeRow[], now: Date): Promise<FlexibleRunResult> {
  const total: FlexibleRunResult = { evaluated: 0, postponed: 0, failed: 0 };
  const from = argentinaCalendarDate(todayArgentinaDateKey(new Date(+now - CORRECTION_DAYS * DAY_MS)));
  const rows = await prisma.flexibleShiftEvaluation.findMany({
    where: { shiftGroupId: { in: [...new Set(modes.map((row) => row.shiftGroupId))] }, operationalDate: { gte: from }, outcome: "SIN_FICHADAS" },
    select: { employeeId: true, shiftGroupId: true, operationalDate: true, evaluatedAt: true },
    orderBy: [{ operationalDate: "asc" }, { employeeId: "asc" }],
  });
  if (!rows.length) return total;
  const employeeIds = [...new Set(rows.map((row) => row.employeeId))];
  const since = new Date(Math.min(...rows.map((row) => +row.evaluatedAt)) - COMMIT_MARGIN_MS);
  const [shifts, manual] = await Promise.all([
    prisma.workShift.findMany({
      where: { employeeId: { in: employeeIds }, startAt: { gte: new Date(+from - DAY_MS) }, status: { notIn: DISCARDED_SHIFT_STATUSES }, updatedAt: { gte: since } },
      select: { employeeId: true, startAt: true, updatedAt: true },
    }),
    prisma.timeEntry.findMany({ where: { employeeId: { in: employeeIds }, date: { gte: from }, workShiftId: null, updatedAt: { gte: since } }, select: { employeeId: true, date: true, updatedAt: true } }),
  ]);
  const byDate = new Map<string, Map<string, string>>();
  for (const { employeeId, shiftGroupId, operationalDate, evaluatedAt } of rows) {
    const dateKey = calendarDateKey(operationalDate);
    const recent = (item: { employeeId: string; updatedAt: Date }) => item.employeeId === employeeId && +item.updatedAt >= +evaluatedAt - COMMIT_MARGIN_MS;
    const changed = manual.some((item) => recent(item) && calendarDateKey(item.date) === dateKey)
      || shifts.some((item) => recent(item) && [previousCalendarDateKey(dateKey), dateKey, nextCalendarDateKey(dateKey)].includes(argentinaDateKey(item.startAt)));
    if (changed) byDate.set(dateKey, new Map([...(byDate.get(dateKey) ?? []), [employeeId, shiftGroupId]]));
  }
  for (const [dateKey, groupOf] of byDate) {
    // Lo ya anotado lo lleva el reintento, con su espera.
    for (const target of await flexibleEvaluationRetryRepository.targetsOn(dateKey)) groupOf.delete(target);
    const result = await evaluateAndRecord(dateKey, groupOf, modes, now);
    total.evaluated += result.evaluated;
    total.postponed += result.postponed;
    total.failed += result.failed;
  }
  return total;
}

const SHIFT_SELECT = { id: true, startAt: true, endAt: true, status: true, maxAllowedMinutes: true } as const;
type ShiftRow = Prisma.WorkShiftGetPayload<{ select: typeof SHIFT_SELECT }>;

function isInProgress(shift: ShiftRow, now: Date) {
  return shift.status === WorkShiftStatus.ABIERTO && !shift.endAt && +now <= +shift.startAt + (shift.maxAllowedMinutes + FLEXIBLE_THRESHOLDS.evaluationMarginMinutes) * MINUTE;
}

/**
 * Evalúa una persona y fecha. Todo lo que decide se lee DESPUÉS de tomar los
 * bloqueos y en la misma transacción que escribe. "skipped": ya estaba evaluada
 * (o dejó de estar obligada); sólo una ausencia se vuelve a evaluar.
 */
async function evaluateEmployeeDay(employeeId: string, dateKey: string, days: EmployeeDays, now: Date): Promise<"saved" | "postponed" | "skipped"> {
  const day = days.get(dateKey)!.flexible;
  if (!day) return "skipped";
  const { shiftGroupId, scheduled, templates, shadow } = day;
  const operationalDate = argentinaCalendarDate(dateKey);
  return prisma.$transaction(async (tx) => {
    // Mismos locks y orden (día → cobertura) que francos, horas manuales, salida
    // y faltas: lo guardado a la vez o se ve acá, o ve lo que se escriba acá. La
    // fichada no se bloquea: su ingreso se ve como intento en curso, leído antes
    // que las jornadas, o lo recoge `correctStaleAbsences`.
    await lockEmployeeDays(tx, [{ employeeId, dateKey }, { employeeId, dateKey: nextCalendarDateKey(dateKey) }]);
    await lockEmployeeCoverage(tx, [employeeId]);
    const key = { employeeId_operationalDate: { employeeId, operationalDate } };
    const existing = await tx.flexibleShiftEvaluation.findUnique({ where: key, select: { outcome: true } });
    if (existing && existing.outcome !== "SIN_FICHADAS") return "skipped";

    const entryInFlight = (await inFlightEntryAttempts([employeeId], now, tx)).length > 0;
    const shifts = await tx.workShift.findMany({
      where: { employeeId, status: { notIn: DISCARDED_SHIFT_STATUSES }, startAt: { gte: new Date(+calendarDayEventAt(dateKey) - 2 * DAY_MS), lt: new Date(+calendarDayEventAt(dateKey) + 2 * DAY_MS) } },
      select: SHIFT_SELECT,
      orderBy: [{ startAt: "asc" }, { id: "asc" }],
    });
    const dateOf = sessionDateKeys(days, shifts);
    const ofDate = shifts.filter((shift) => dateOf.get(shift.id) === dateKey);
    // En curso y dentro de su límite: se espera. Pasado el límite (vencida, o
    // un régimen que sólo alerta) se evalúa sin salida: nunca indefinidamente.
    if (ofDate.some((shift) => isInProgress(shift, now))) return "postponed";

    const sessions = ofDate.map(({ id, startAt, endAt }) => ({ id, startAt, endAt }));
    const result = evaluateFlexibleDay({ scheduled, candidates: templates, sessions });
    let { outcome, findings }: { outcome: string; findings: FlexibleFinding[] } = result;
    if (result.outcome === "SIN_FICHADAS") {
      if (entryInFlight) return "postponed";
      if (day.candidate.defaultConvocation && (await isExcludedFromHoliday(tx, employeeId, dateKey))) return "skipped";
      const reason = await absenceExemption(tx, employeeId, operationalDate);
      if (reason) [outcome, findings] = [reason, []];
      if (existing && !reason) {
        await tx.flexibleShiftEvaluation.update({ where: key, data: { evaluatedAt: new Date() } });
        return "skipped";
      }
    }
    const data = {
      shiftGroupId, shadow, outcome,
      scheduledShift: shiftSnapshot(scheduled),
      ...(result.detected ? { detectedShift: shiftSnapshot(result.detected) } : {}),
      findings: json(findings),
      sessions: json(sessions),
      ...(shadow ? { currentFindings: json(await currentFindings(tx, employeeId, operationalDate, sessions)) } : {}),
      thresholds: json(FLEXIBLE_THRESHOLDS),
    };
    if (existing) {
      await tx.flexibleShiftEvaluation.update({ where: key, data: { ...data, evaluatedAt: new Date() } });
      // La ausencia ya no corresponde: se resuelve (nunca se borra) si nadie la revisó.
      if (!shadow) await tx.attendanceInactivityIncident.updateMany({ where: { employeeId, operationalDate, status: "PENDIENTE", reviewedByUserId: null }, data: { status: "RESUELTA", reviewedAt: new Date(), reviewNote: ABSENCE_CORRECTED_NOTE } });
    } else {
      await tx.flexibleShiftEvaluation.create({ data: { employeeId, operationalDate, ...data } });
    }
    if (!shadow) for (const finding of findings) await publish(tx, { dateKey, operationalDate, obligation: day, result, finding, sessions });
    return "saved";
  }, { timeout: 30_000 });
}

const ABSENCE_CORRECTED_NOTE = "Resuelto automáticamente: después de evaluar la fecha se registró actividad u horas de esa jornada.";

/** Una exclusión del feriado guardada mientras se evaluaba (la convocatoria expresa prevalece sobre la regla). */
async function isExcludedFromHoliday(tx: PrismaTransactionClient, employeeId: string, dateKey: string): Promise<boolean> {
  const rows = await tx.holidayWorkAssignment.findMany({ where: { employeeId, date: argentinaCalendarDate(dateKey), status: { in: EFFECTIVE_HOLIDAY_WORK_STATUSES } }, select: { status: true } });
  if (rows.length) return rows.some((row) => row.status === "EXCLUIDA");
  return (await loadHolidayRuleExclusions(tx, [dateKey], [employeeId])).size > 0;
}

const json = (value: unknown) => JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
const shiftSnapshot = ({ templateId, code, startTime, endTime, startAt, endAt, entryToleranceAfterMinutes, exitToleranceBeforeMinutes, exitToleranceAfterMinutes }: ShiftOccurrence) =>
  json({ templateId, code, startTime, endTime, startAt, endAt, entryToleranceAfterMinutes, exitToleranceBeforeMinutes, exitToleranceAfterMinutes });

/** Por qué no es una ausencia aunque no haya fichadas; null si lo es. */
async function absenceExemption(tx: PrismaTransactionClient, employeeId: string, date: Date): Promise<string | null> {
  // Horas cargadas a mano, sin fichada: la persona trabajó.
  if (await tx.timeEntry.count({ where: { employeeId, date, workShiftId: null } })) return "HORAS_MANUALES";
  if (await tx.employeeDayOff.count({ where: { employeeId, date, ...ACTIVE_DAY_OFF } })) return "FRANCO";
  if ((await findEmployeeIdsExcludedByNovelty([employeeId], date, tx)).size) return "NOVEDAD";
  return null;
}

const SCHEDULE_ALERTS = ["INGRESO_TARDE", "INGRESO_ANTICIPADO", "SALIDA_ANTICIPADA", "SALIDA_TARDIA", "TURNO_NO_IDENTIFICADO", "INGRESO_FUERA_DE_VENTANA", "JORNADA_FUERA_DE_TURNO", "JORNADA_INSUFICIENTE"] as const;

/** Sombra: lo que la evaluación vigente generó para la misma jornada, para comparar. */
async function currentFindings(tx: PrismaTransactionClient, employeeId: string, operationalDate: Date, sessions: readonly WorkedSession[]): Promise<string[]> {
  const [alerts, absences] = await Promise.all([
    tx.shiftAlert.findMany({ where: { workShiftId: { in: sessions.map((session) => session.id) }, type: { in: [...SCHEDULE_ALERTS] } }, select: { type: true } }),
    tx.attendanceInactivityIncident.count({ where: { employeeId, operationalDate } }),
  ]);
  return [...new Set([...alerts.map((alert) => alert.type as string), ...(absences ? ["FALTA_REGISTRADA"] : [])])].sort();
}

const range = (shift: ShiftOccurrence) => `${shift.code} (${shift.startTime} a ${shift.endTime})`;

function messageFor(finding: FlexibleFinding, scheduled: ShiftOccurrence, detected: ShiftOccurrence | null, sessions: readonly WorkedSession[]): string {
  const time = finding.actualAt ? formatArgentinaTime(finding.actualAt) : "";
  const inferred = detected ? `Por el horario trabajado corresponde al turno ${range(detected)}; tenía programado ${range(scheduled)}.` : "";
  const duration = formatMinutes(finding.minutes ?? 0);
  switch (finding.type) {
    case "INGRESO_TARDE": return `Ingresó a las ${time}, ${duration} después del inicio de su turno ${range(scheduled)}.`;
    case "SALIDA_ANTICIPADA": return `Salió a las ${time}, ${duration} antes del fin de su turno ${range(scheduled)}.`;
    case "POSIBLE_INGRESO_TARDE": return detected?.templateId === scheduled.templateId
      ? `Ingresó a las ${time}, ${duration} después del inicio de su turno ${range(scheduled)}. Falta la salida: el turno trabajado no se pudo confirmar.`
      : `Ingresó a las ${time}. ${inferred} Serían ${duration} de tardanza.`;
    case "POSIBLE_SALIDA_ANTICIPADA": return `Salió a las ${time}. ${inferred} Serían ${duration} de salida anticipada.`;
    case "HORARIO_NO_IDENTIFICADO": return `Trabajó ${sessions.map((session) => `de ${formatArgentinaTime(session.startAt)} a ${session.endAt ? formatArgentinaTime(session.endAt) : "sin salida"}`).join(" y ")}, sin que se reconozca ningún turno del grupo. Tenía programado ${range(scheduled)}. Las horas registradas no se modificaron.`;
    case "POSIBLE_AUSENCIA": return "";
  }
}

async function publish(tx: PrismaTransactionClient, input: { dateKey: string; operationalDate: Date; obligation: FlexibleObligation; result: FlexibleDayResult; finding: FlexibleFinding; sessions: readonly WorkedSession[] }) {
  const { dateKey, operationalDate, obligation: { employeeId, scheduled, candidate }, result, finding, sessions } = input;
  if (finding.type !== "POSIBLE_AUSENCIA") {
    await createShiftAlert({
      employeeId,
      workShiftId: finding.sessionId!,
      type: finding.type,
      actualAt: finding.actualAt!,
      scheduledAt: finding.scheduledAt ?? undefined,
      differenceMinutes: finding.minutes,
      message: messageFor(finding, scheduled, result.detected, sessions),
      operationalDateKey: dateKey,
      db: tx,
    });
    return;
  }
  // Mismo incidente que la falta de ingreso (por bloque en una rotación): se
  // revisa y se resuelve igual. Se da por avisado en esta transacción.
  const scheduledStartAt = candidate.block ? scheduled.startAt : null;
  const { count } = await tx.attendanceInactivityIncident.createMany({
    data: [{ employeeId, operationalDate, scheduledStartAt, notifiedAt: new Date(), observation: `Posible ausencia: sin fichadas en ningún turno del grupo el ${formatArgentinaDate(dateKey)}. Tenía programado ${range(scheduled)}. Requiere revisión.` }],
    skipDuplicates: true,
  });
  if (count === 0) return;
  const incident = await tx.attendanceInactivityIncident.findFirstOrThrow({ where: { employeeId, operationalDate, scheduledStartAt }, select: { id: true, employee: { select: { legajo: true, firstName: true, lastName: true } } } });
  const recipients = (await resolveEmployeeNotificationRecipientsBatch([employeeId], dateKey, tx)).get(employeeId) ?? [];
  await recordAttendanceIncident(recipients, { employeeId, operationalDateKey: dateKey }, {
    type: "POSIBLE_AUSENCIA",
    priority: "ALTA",
    title: "Posible ausencia",
    message: `${incident.employee.lastName}, ${incident.employee.firstName} · Legajo ${incident.employee.legajo} no registra fichadas en ningún turno del grupo. Tenía programado ${range(scheduled)}.`,
    entityType: "AttendanceInactivityIncident",
    entityId: incident.id,
    eventAt: calendarDayEventAt(dateKey),
    link: `/asistencia?observationDate=${dateKey}`,
  }, tx);
}
