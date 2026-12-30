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
 * ausencia que quedó obsoleta (`correctStaleAbsences`).
 *
 * La sombra es otro proceso (`runFlexibleShadowEvaluations`), con su propio avance,
 * pendientes y registros: lee, compara y sólo escribe eso. No bloquea, no fija
 * fechas de jornadas y su fallo no llega a la evaluación real.
 */
import { WorkShiftStatus, type FlexibleEvaluationRetry, type Prisma } from "@prisma/client";
import { argentinaCalendarDate, argentinaDateKey, calendarDateKey, formatArgentinaDate, formatArgentinaTime, nextCalendarDateKey, previousCalendarDateKey, todayArgentinaDateKey } from "../../shared/datetime/argentinaTime";
import { formatMinutes } from "../../shared/datetime/duration";
import { AppError } from "../../shared/errors/AppError";
import { errorCode } from "../../shared/errors/errorCode";
import { jobCheckpointRepository } from "../../shared/jobs/jobCheckpoint.repository";
import { prisma, type PrismaTransactionClient } from "../../shared/prisma/client";
import { ACTIVE_DAY_OFF } from "../employee-day-offs/dayOffFilters";
import { lockEmployeeDays } from "../employee-day-offs/employeeDayLock";
import { lockEmployeeCoverage } from "../novelties/noveltyCoverage.service";
import { findEmployeeIdsExcludedByNovelty, inFlightEntryAttempts } from "../time-entries/attendanceInactivity.service";
import { ATTENDANCE_INACTIVITY_JOB_KEY } from "../time-entries/attendanceInactivityScheduler";
import { MISSING_ENTRY_JOB_KEY } from "../time-entries/missingEntryScheduler";
import { recordAttendanceIncident } from "../workforce-management/attendanceNotifications";
import { calendarDayEventAt } from "../workforce-management/notificationListing";
import { resolveEmployeeNotificationRecipientsBatch } from "../workforce-management/employeeNotificationRecipients";
import { notifyRrhh } from "../workforce-management/workforce.service";
import { flexibleEvaluationRetryRepository, isLastAttempt, WHOLE_DATE, type RetryItem } from "./flexibleEvaluationRetry.repository";
import { evaluateFlexibleDay, FLEXIBLE_THRESHOLDS, shiftSnapshot, type FlexibleDayResult, type FlexibleFinding, type ShiftOccurrence, type WorkedSession } from "./flexibleShiftSelection";
import { dateKeysToAssign, DISCARDED_SHIFT_STATUSES, flexibleGroupsOn, flexibleObligations, groupByEmployee, loadEmployeeDays, loadEvaluationModes, loadGroupTemplates, loadStartedShifts, sessionDateKeys, shadowGroupsOn, shiftsProcessedAsNormal, type EmployeeDays, type FlexibleObligation, type ModeRow } from "./flexibleShiftPolicy";
import { EFFECTIVE_HOLIDAY_WORK_STATUSES, loadHolidayRuleExclusions } from "./holidayConvocationPolicy";
import { hasNoEnforceableShift, loadEntryDayFacts } from "./unscheduledWork";
import { resolveWorkObligationCandidates } from "./workObligation.service";
import { pinAttendanceDate, pinnedAttendanceDates } from "./workShiftAttendanceDate";
import { createShiftAlert } from "./workShiftEvaluationRunner";

export const FLEXIBLE_EVALUATION_JOB_KEY = "flexible-shift-evaluation";
const SHADOW_EVALUATION_JOB_KEY = "flexible-shift-evaluation-shadow";
/** Fechas por tick: una caída larga se recupera en varios. */
const MAX_DATES_PER_RUN = 7;
const MINUTE = 60_000;
const DAY_MS = 24 * 60 * MINUTE;

export type FlexibleRunResult = { evaluated: number; postponed: number; failed: number };

/**
 * Una corrida es de las evaluaciones reales o de la sombra; nunca de ambas.
 * `now` es la referencia de TODA la corrida: decide qué fechas terminaron y qué
 * jornadas siguen en curso. Los reintentos no la usan: reclamos, esperas y
 * vencimientos se miden con la hora de cada escritura, porque recorrer fechas
 * atrasadas puede demorar más que un reclamo.
 */
type Pass = { shadow: boolean; modes: ModeRow[]; now: Date; /** Sólo la sombra: última fecha con lo tradicional terminado. */ completeThrough?: string; /** Sólo un reintento: se llama antes de cada persona para conservar el reclamo. */ keepClaim?: () => Promise<void> };
const groupsOn = ({ shadow, modes }: Pass, dateKey: string) => (shadow ? shadowGroupsOn : flexibleGroupsOn)(modes, dateKey);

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
  return runPass({ shadow: false, modes: await loadEvaluationModes(), now });
}

/**
 * Los mismos pasos para los grupos en sombra. Compara con lo que generó la
 * evaluación de siempre, así que sólo mira fechas que los procesos tradicionales
 * ya terminaron: si alguno está atrasado o falla, la fecha queda sin comparar y
 * sin avanzar hasta que se recupere. Se llama después de ellos. Nunca lanza.
 */
export async function runFlexibleShadowEvaluations(now: Date = new Date()): Promise<void> {
  try {
    const modes = await loadEvaluationModes();
    if (!modes.some((row) => row.shadow)) return;
    const completeThrough = await traditionalChecksCompleteThrough();
    if (completeThrough) await runPass({ shadow: true, modes, now, completeThrough });
  } catch (error) {
    console.error("FLEXIBLE_SHIFT_SHADOW_RUN_FAILED", { severity: "warning", code: errorCode(error) });
  }
}

/** Última fecha que terminaron la falta de ingreso Y la inactividad diaria (sus puntos de control avanzan recién al confirmar cada fecha). */
async function traditionalChecksCompleteThrough(): Promise<string | null> {
  const [inactivity, missingEntry] = await Promise.all([ATTENDANCE_INACTIVITY_JOB_KEY, MISSING_ENTRY_JOB_KEY].map((key) => jobCheckpointRepository.findLastProcessedDateKey(key)));
  if (!inactivity || !missingEntry) return null;
  return inactivity < missingEntry ? inactivity : missingEntry;
}

async function runPass(pass: Pass): Promise<FlexibleRunResult> {
  const total: FlexibleRunResult = { evaluated: 0, postponed: 0, failed: 0 };
  const add = (result: FlexibleRunResult) => {
    total.evaluated += result.evaluated;
    total.postponed += result.postponed;
    total.failed += result.failed;
  };
  const first = pass.modes.find((row) => (pass.shadow ? row.shadow : row.mode === "FLEXIBLE_DIFERIDO"));
  if (!first) return total;

  add(await walkDates(calendarDateKey(first.effectiveFrom), pass));
  add(await retryPending(pass));
  // Una comparación en sombra ya hecha no se corrige: es la foto de lo que habría avisado cada evaluación.
  if (!pass.shadow) add(await correctStaleAbsences(pass));
  return total;
}

async function walkDates(firstDate: string, pass: Pass): Promise<FlexibleRunResult> {
  const total: FlexibleRunResult = { evaluated: 0, postponed: 0, failed: 0 };
  const today = todayArgentinaDateKey(pass.now);
  const jobKey = pass.shadow ? SHADOW_EVALUATION_JOB_KEY : FLEXIBLE_EVALUATION_JOB_KEY;
  const processed = await jobCheckpointRepository.findLastProcessedDateKey(jobKey);
  let dateKey = processed && processed >= firstDate ? nextCalendarDateKey(processed) : firstDate;
  let canAdvance = true;
  const last = pass.completeThrough && pass.completeThrough < today ? pass.completeThrough : today;
  for (let count = 0; dateKey <= last && count < MAX_DATES_PER_RUN; dateKey = nextCalendarDateKey(dateKey)) {
    // Sólo frena el punto de control una fecha que todavía no terminó (hoy, o
    // ayer hasta el fin del último turno): a lo sumo unas horas.
    let allDue = true;
    if (groupsOn(pass, dateKey).size) {
      count += 1;
      const recorded = await flexibleEvaluationRetryRepository.targetsOn(dateKey, pass.shadow);
      if (!recorded.has(WHOLE_DATE)) {
        try {
          const result = await evaluateDate(dateKey, recorded, pass);
          total.evaluated += result.evaluated;
          total.postponed += result.postponed;
          total.failed += result.failed;
          allDue = result.allDue;
        } catch (error) {
          total.failed += 1;
          logFailure(dateKey, null, error);
          await flexibleEvaluationRetryRepository.record(dateKey, [{ employeeId: null, shiftGroupId: null, reason: "ERROR", error }], new Date(), pass.shadow);
        }
      }
    }
    canAdvance &&= allDue && dateKey < today;
    if (canAdvance) await jobCheckpointRepository.advance(jobKey, dateKey);
  }
  return total;
}

/** Tope por corrida: el resto sale en las siguientes, por orden de vencimiento. */
const MAX_RETRIES_PER_RUN = 100;

async function retryPending(pass: Pass): Promise<FlexibleRunResult> {
  const total: FlexibleRunResult = { evaluated: 0, postponed: 0, failed: 0 };
  // Un último intento interrumpido no se repite ni queda tomado para siempre.
  await exhaust(pass, (tx) => flexibleEvaluationRetryRepository.exhaustInterrupted(new Date(), MAX_RETRIES_PER_RUN, pass.shadow, tx));
  // Se reclama de a una fecha y recién al trabajarla: un reclamo tomado antes
  // correría mientras se evalúan las otras, y otra instancia lo tomaría de nuevo.
  let rows: FlexibleEvaluationRetry[];
  for (let left = MAX_RETRIES_PER_RUN; left > 0 && (rows = await flexibleEvaluationRetryRepository.claimDue(new Date(), left, pass.shadow)).length; left -= rows.length) {
    const claimed = rows;
    const dateKey = calendarDateKey(claimed[0]!.operationalDate);
    const working: Pass = { ...pass, keepClaim: () => flexibleEvaluationRetryRepository.renew(claimed, new Date()) };
    const last: FailedRetry[] = [];
    const failed = async (row: FlexibleEvaluationRetry, error: unknown) => {
      total.failed += 1;
      if (isLastAttempt(row)) last.push({ row, error });
      else await flexibleEvaluationRetryRepository.fail(row, error, new Date());
    };
    for (const row of rows.filter((item) => item.target === WHOLE_DATE)) {
      try {
        const result = await evaluateDate(dateKey, await flexibleEvaluationRetryRepository.targetsOn(dateKey, pass.shadow), working);
        total.evaluated += result.evaluated;
        total.postponed += result.postponed;
        total.failed += result.failed;
        await (result.allDue ? flexibleEvaluationRetryRepository.resolve([row]) : flexibleEvaluationRetryRepository.wait([row], new Date()));
      } catch (error) {
        logFailure(dateKey, null, error);
        await failed(row, error);
      }
    }
    const people = new Map(rows.flatMap((row) => (row.employeeId ? [[row.employeeId, row] as const] : [])));
    const outcomes = await evaluateEmployees(dateKey, [...people.keys()], working);
    const rowsOf = (...kinds: string[]) => outcomes.filter((item) => kinds.includes(item.outcome)).map((item) => people.get(item.employeeId)!);
    const waiting = rowsOf("postponed");
    total.evaluated += rowsOf("saved").length;
    total.postponed += waiting.length;
    // "skipped": otra instancia ya la evaluó, o dejó de corresponder.
    await flexibleEvaluationRetryRepository.resolve(rowsOf("saved", "skipped"));
    await flexibleEvaluationRetryRepository.wait(waiting, new Date());
    for (const item of outcomes) if (item.outcome === "failed") await failed(people.get(item.employeeId)!, item.error);
    if (last.length) {
      await exhaust(pass, async (tx) => {
        const exhausted: FlexibleEvaluationRetry[] = [];
        for (const { row, error } of last) if (await flexibleEvaluationRetryRepository.fail(row, error, new Date(), tx)) exhausted.push(row);
        return exhausted;
      });
    }
  }
  return total;
}

type FailedRetry = { row: FlexibleEvaluationRetry; error: unknown };

/** Por fecha, de la más vieja a la más nueva. */
function byOperationalDate(rows: readonly FlexibleEvaluationRetry[]): Array<[string, FlexibleEvaluationRetry[]]> {
  const result = new Map<string, FlexibleEvaluationRetry[]>();
  for (const row of rows) {
    const dateKey = calendarDateKey(row.operationalDate);
    result.set(dateKey, [...(result.get(dateKey) ?? []), row]);
  }
  return [...result].sort(([a], [b]) => (a < b ? -1 : 1));
}

/**
 * Se agotaron los intentos: ningún proceso vuelve sobre esas jornadas hasta que
 * alguien lo pida, así que RRHH recibe un aviso por fecha. Se confirma junto con
 * el cambio de estado (`mark`, que devuelve las que cambió): ni se pierde ni se
 * repite. La sombra sólo queda en el log.
 */
async function exhaust(pass: Pass, mark: (tx: PrismaTransactionClient) => Promise<FlexibleEvaluationRetry[]>): Promise<void> {
  const exhausted = await prisma.$transaction(async (tx) => {
    const rows = await mark(tx);
    if (!pass.shadow) for (const [dateKey, own] of byOperationalDate(rows)) await notifyRrhh(exhaustedNotice(dateKey, own), tx);
    return rows;
  });
  for (const row of exhausted) console.error("FLEXIBLE_SHIFT_EVALUATION_EXHAUSTED", { severity: "critical", dateKey: calendarDateKey(row.operationalDate), employeeId: row.employeeId, attemptCount: row.attemptCount, shadow: pass.shadow });
}

function exhaustedNotice(dateKey: string, rows: readonly FlexibleEvaluationRetry[]) {
  const date = formatArgentinaDate(dateKey);
  const people = rows.filter((row) => row.employeeId).length;
  const what = people === rows.length
    ? `${people} ${people === 1 ? "jornada" : "jornadas"} del ${date} no se ${people === 1 ? "pudo" : "pudieron"} evaluar`
    : `La asistencia de los grupos con evaluación diferida del ${date} no se pudo evaluar`;
  return {
    type: "EVALUACION_NO_COMPLETADA",
    title: "Evaluación de asistencia sin completar",
    message: `${what} después de varios intentos: puede haber tardanzas o ausencias sin avisar. Revisá la asistencia de esa fecha y pedí a sistemas que reintente la evaluación.`,
    priority: "ALTA",
    link: `/asistencia?observationDate=${dateKey}`,
  };
}

function logFailure(dateKey: string, employeeId: string | null, error: unknown) {
  console.error("FLEXIBLE_SHIFT_EVALUATION_FAILED", { severity: "critical", dateKey, employeeId, code: errorCode(error) });
}

/** Evalúa a los obligados de una fecha que nadie evaluó ni anotó (`recorded`: los lleva el reintento). `allDue`: ya terminaron todos los grupos. */
async function evaluateDate(dateKey: string, recorded: ReadonlySet<string>, pass: Pass): Promise<FlexibleRunResult & { allDue: boolean }> {
  const groups = groupsOn(pass, dateKey);
  const templates = (await loadGroupTemplates(groups, [dateKey])).get(dateKey)!;
  const due = new Set<string>();
  let allDue = true;
  for (const groupId of groups) {
    const own = templates.filter((template) => template.shiftGroupId === groupId);
    if (!own.length) continue;
    if (evaluationDueAt(own) <= pass.now) due.add(groupId);
    else allDue = false;
  }
  if (!due.size) return { evaluated: 0, postponed: 0, failed: 0, allDue };

  const { candidates } = await resolveWorkObligationCandidates(dateKey, { asOf: true });
  const groupOfAll = new Map(flexibleObligations(candidates, templates).map((item) => [item.employeeId, item.shiftGroupId]));
  // Las que empezaron flexibles y hoy ya no lo serían (pasaron a otro grupo o quedaron sin turno).
  if (!pass.shadow) for (const { employeeId, shiftGroupId } of (await loadStartedShifts(null, [dateKey], prisma)).values()) if (!groupOfAll.has(employeeId)) groupOfAll.set(employeeId, shiftGroupId);
  const groupOf = new Map([...groupOfAll].filter(([, groupId]) => due.has(groupId)));
  const done = groupOf.size ? new Set((await prisma.flexibleShiftEvaluation.findMany({ where: { operationalDate: argentinaCalendarDate(dateKey), employeeId: { in: [...groupOf.keys()] }, shadow: pass.shadow }, select: { employeeId: true } })).map((row) => row.employeeId)) : new Set<string>();
  const pending = [...groupOf.keys()].filter((employeeId) => !done.has(employeeId) && !recorded.has(employeeId));
  return { ...(await evaluateAndRecord(dateKey, new Map(pending.map((employeeId) => [employeeId, groupOf.get(employeeId)!])), pass)), allDue };
}

/** Evalúa y deja anotado lo que no terminó. `groupOf`: persona → grupo. */
async function evaluateAndRecord(dateKey: string, groupOf: ReadonlyMap<string, string>, pass: Pass): Promise<FlexibleRunResult> {
  const outcomes = await evaluateEmployees(dateKey, [...groupOf.keys()], pass);
  const unfinished = outcomes.flatMap((item): RetryItem[] => {
    const who = { employeeId: item.employeeId, shiftGroupId: groupOf.get(item.employeeId)! };
    return item.outcome === "failed" ? [{ ...who, reason: "ERROR", error: item.error }] : item.outcome === "postponed" ? [{ ...who, reason: "EN_CURSO" }] : [];
  });
  await flexibleEvaluationRetryRepository.record(dateKey, unfinished, new Date(), pass.shadow);
  const count = (outcome: string) => outcomes.filter((item) => item.outcome === outcome).length;
  return { evaluated: count("saved"), postponed: count("postponed"), failed: count("failed") };
}

type EmployeeOutcome = { employeeId: string; outcome: "saved" | "postponed" | "skipped" } | { employeeId: string; outcome: "failed"; error: unknown };

/** Cada persona por separado: el fallo de una no afecta a las demás. Nunca lanza. */
async function evaluateEmployees(dateKey: string, employeeIds: string[], pass: Pass): Promise<EmployeeOutcome[]> {
  if (!employeeIds.length) return [];
  const dateKeys = dateKeysToAssign(previousCalendarDateKey(dateKey), nextCalendarDateKey(dateKey));
  // La carga es en lote; si falla, se repite por persona para aislar a la que la rompe.
  const load = (ids: string[]) => loadEmployeeDays(ids, dateKeys, pass.modes, { simulated: pass.shadow });
  const batch = await load(employeeIds).catch(() => null);
  const outcomes: EmployeeOutcome[] = [];
  for (const employeeId of employeeIds) {
    try {
      await pass.keepClaim?.();
      const days = (batch ?? (await load([employeeId]))).get(employeeId)!;
      outcomes.push({ employeeId, outcome: await evaluateEmployeeDay(employeeId, dateKey, days, pass) });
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
async function correctStaleAbsences(pass: Pass): Promise<FlexibleRunResult> {
  const total: FlexibleRunResult = { evaluated: 0, postponed: 0, failed: 0 };
  const from = argentinaCalendarDate(todayArgentinaDateKey(new Date(+pass.now - CORRECTION_DAYS * DAY_MS)));
  const rows = await prisma.flexibleShiftEvaluation.findMany({
    where: { shadow: pass.shadow, shiftGroupId: { in: [...new Set(pass.modes.map((row) => row.shiftGroupId))] }, operationalDate: { gte: from }, outcome: "SIN_FICHADAS" },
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
  for (const [dateKey, groupOf] of staleAbsences(rows, shifts, manual)) {
    // Lo ya anotado lo lleva el reintento, con su espera.
    for (const target of await flexibleEvaluationRetryRepository.targetsOn(dateKey, pass.shadow)) groupOf.delete(target);
    const result = await evaluateAndRecord(dateKey, groupOf, pass);
    total.evaluated += result.evaluated;
    total.postponed += result.postponed;
    total.failed += result.failed;
  }
  return total;
}

type AbsenceRow = { employeeId: string; shiftGroupId: string; operationalDate: Date; evaluatedAt: Date };

/** De las ausencias evaluadas, las que tienen algo escrito después cerca de su fecha: fecha → persona → grupo. */
export function staleAbsences(rows: readonly AbsenceRow[], shifts: ReadonlyArray<{ employeeId: string; startAt: Date; updatedAt: Date }>, manual: ReadonlyArray<{ employeeId: string; date: Date; updatedAt: Date }>): Map<string, Map<string, string>> {
  const [shiftsOf, manualOf] = [groupByEmployee(shifts), groupByEmployee(manual)];
  const byDate = new Map<string, Map<string, string>>();
  for (const { employeeId, shiftGroupId, operationalDate, evaluatedAt } of rows) {
    const dateKey = calendarDateKey(operationalDate);
    const recent = (item: { updatedAt: Date }) => +item.updatedAt >= +evaluatedAt - COMMIT_MARGIN_MS;
    const changed = manualOf.get(employeeId)?.some((item) => recent(item) && calendarDateKey(item.date) === dateKey)
      || shiftsOf.get(employeeId)?.some((item) => recent(item) && [previousCalendarDateKey(dateKey), dateKey, nextCalendarDateKey(dateKey)].includes(argentinaDateKey(item.startAt)));
    if (!changed) continue;
    const people = byDate.get(dateKey) ?? new Map<string, string>();
    byDate.set(dateKey, people.set(employeeId, shiftGroupId));
  }
  return byDate;
}

const SHIFT_SELECT = { id: true, startAt: true, endAt: true, status: true, maxAllowedMinutes: true } as const;
type ShiftRow = Prisma.WorkShiftGetPayload<{ select: typeof SHIFT_SELECT }>;

function isInProgress(shift: ShiftRow, now: Date) {
  return shift.status === WorkShiftStatus.ABIERTO && !shift.endAt && +now <= +shift.startAt + (shift.maxAllowedMinutes + FLEXIBLE_THRESHOLDS.evaluationMarginMinutes) * MINUTE;
}

/**
 * Evalúa una persona y fecha. Todo lo que decide se lee DESPUÉS de tomar los
 * bloqueos y en la misma transacción que escribe. "skipped": ya estaba evaluada
 * (o dejó de estar obligada); sólo una ausencia real se vuelve a evaluar. Una
 * fila en sombra nunca se reescribe, sea cual sea su resultado.
 */
async function evaluateEmployeeDay(employeeId: string, dateKey: string, days: EmployeeDays, pass: Pass): Promise<"saved" | "postponed" | "skipped"> {
  const day = days.get(dateKey)!.flexible;
  const { shadow, now } = pass;
  if (!day || !groupsOn(pass, dateKey).has(day.shiftGroupId)) return "skipped";
  const { shiftGroupId, scheduled, templates } = day;
  const operationalDate = argentinaCalendarDate(dateKey);
  return prisma.$transaction(async (tx) => {
    // Mismos locks y orden (día → cobertura) que francos, horas manuales, salida
    // y faltas: lo guardado a la vez o se ve acá, o ve lo que se escriba acá. La
    // fichada no se bloquea: su ingreso se ve como intento en curso, leído antes
    // que las jornadas, o lo recoge `correctStaleAbsences`. La sombra no bloquea.
    if (!shadow) {
      await lockEmployeeDays(tx, [{ employeeId, dateKey }, { employeeId, dateKey: nextCalendarDateKey(dateKey) }]);
      await lockEmployeeCoverage(tx, [employeeId]);
    }
    const key = { employeeId_operationalDate_shadow: { employeeId, operationalDate, shadow } };
    const existing = await tx.flexibleShiftEvaluation.findUnique({ where: key, select: { outcome: true } });
    if (existing && (shadow || existing.outcome !== "SIN_FICHADAS")) return "skipped";

    const attempts = await inFlightEntryAttempts([employeeId], now, tx);
    const shifts = await tx.workShift.findMany({
      where: { employeeId, status: { notIn: DISCARDED_SHIFT_STATUSES }, startAt: { gte: new Date(+calendarDayEventAt(dateKey) - 2 * DAY_MS), lt: new Date(+calendarDayEventAt(dateKey) + 2 * DAY_MS) } },
      select: SHIFT_SELECT,
      orderBy: [{ startAt: "asc" }, { id: "asc" }],
    });
    // La fecha ya fijada prevalece; la que falte se fija acá, igual que haría un
    // aviso inmediato: la de esta jornada y la de las vecinas que quedaron afuera,
    // porque este resultado depende de ambas. Si otro productor la fijó recién en
    // otra fecha, se relee.
    const pinned = shadow ? new Map<string, string>() : await pinnedAttendanceDates(shifts, tx);
    const dateOf = sessionDateKeys(days, shifts, pinned);
    const ofDate = shifts.filter((shift) => dateOf.get(shift.id) === dateKey);
    // Procesada en NORMAL al ingresar: ya la gobernó la evaluación de siempre y no
    // se vuelve flexible por un cambio posterior (`shiftsProcessedAsNormal`).
    const normal = shadow ? new Set<string>() : await shiftsProcessedAsNormal(shifts.filter((shift) => !pinned.has(shift.id)), tx);
    if (!existing && ofDate.some((shift) => normal.has(shift.id)) && !ofDate.some((shift) => pinned.has(shift.id))) return "skipped";
    const around = [previousCalendarDateKey(dateKey), dateKey, nextCalendarDateKey(dateKey)];
    for (const shift of shadow ? [] : shifts) {
      const key = dateOf.get(shift.id);
      if (!key || pinned.has(shift.id) || normal.has(shift.id) || !around.includes(key) || !days.get(key)?.flexible) continue;
      if ((await pinAttendanceDate(shift, days.get(key)!.flexible!, tx)) !== key) return "postponed";
    }
    // En curso y dentro de su límite: se espera. Pasado el límite (vencida, o
    // un régimen que sólo alerta) se evalúa sin salida: nunca indefinidamente.
    if (ofDate.some((shift) => isInProgress(shift, now))) return "postponed";
    // Un reingreso que todavía se está guardando: si va a ser de esta fecha, cambia
    // el resultado. Al confirmarse será una jornada abierta; si no se confirma, deja
    // de contar al vencer su plazo. El de otra fecha no frena ésta.
    const entry = "reingreso en curso";
    if (attempts.some(({ startedAt }) => sessionDateKeys(days, [...shifts, { id: entry, startAt: startedAt }], pinned).get(entry) === dateKey)) return "postponed";
    // La sombra compara con las alertas de estas fichadas: antes tienen que existir.
    if (shadow && (await hasUnprocessedPunches(tx, ofDate.map((shift) => shift.id)))) return "postponed";

    // Sólo era flexible por una jornada: si se anuló, o si después se cargó un
    // franco o el feriado no la convoca, no queda nada exigible con ese turno.
    if (day.startedFlexible && (!ofDate.length || hasNoEnforceableShift(await loadEntryDayFacts(employeeId, dateKey, tx)))) return "skipped";

    const sessions = ofDate.map(({ id, startAt, endAt }) => ({ id, startAt, endAt }));
    const result = evaluateFlexibleDay({ scheduled, candidates: templates, sessions });
    let { outcome, findings }: { outcome: string; findings: FlexibleFinding[] } = result;
    if (result.outcome === "SIN_FICHADAS") {
      // Sin nada registrado, cualquier ingreso en curso alcanza para no afirmar una ausencia.
      if (attempts.length) return "postponed";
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
      await tx.attendanceInactivityIncident.updateMany({ where: { employeeId, operationalDate, status: "PENDIENTE", reviewedByUserId: null }, data: { status: "RESUELTA", reviewedAt: new Date(), reviewNote: ABSENCE_CORRECTED_NOTE } });
    } else {
      await tx.flexibleShiftEvaluation.createMany({ data: [{ employeeId, operationalDate, ...data }], skipDuplicates: shadow });
    }
    if (!shadow) for (const finding of findings) await publish(tx, { dateKey, operationalDate, obligation: day, result, finding, sessions });
    return "saved";
  }, { timeout: 30_000 });
}

/**
 * ¿Falta generar alertas de estas jornadas? Un post-proceso agotado no se espera
 * para siempre: cuenta como fallo, con sus reintentos y su límite.
 */
async function hasUnprocessedPunches(tx: PrismaTransactionClient, workShiftIds: string[]): Promise<boolean> {
  if (!workShiftIds.length) return false;
  const jobs = await tx.clockPunchPostProcessJob.findMany({ where: { workShiftId: { in: workShiftIds }, status: { not: "COMPLETED" } }, select: { status: true } });
  if (jobs.some((job) => job.status === "FAILED")) throw new AppError("El post-proceso de una fichada de la jornada falló.", 409, "CLOCK_POSTPROCESS_FAILED");
  return jobs.length > 0;
}

const ABSENCE_CORRECTED_NOTE = "Resuelto automáticamente: después de evaluar la fecha se registró actividad u horas de esa jornada.";

/** Una exclusión del feriado guardada mientras se evaluaba (la convocatoria expresa prevalece sobre la regla). */
async function isExcludedFromHoliday(tx: PrismaTransactionClient, employeeId: string, dateKey: string): Promise<boolean> {
  const rows = await tx.holidayWorkAssignment.findMany({ where: { employeeId, date: argentinaCalendarDate(dateKey), status: { in: EFFECTIVE_HOLIDAY_WORK_STATUSES } }, select: { status: true } });
  if (rows.length) return rows.some((row) => row.status === "EXCLUIDA");
  return (await loadHolidayRuleExclusions(tx, [dateKey], [employeeId])).size > 0;
}

const json = (value: unknown) => JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;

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

/**
 * Lo que se afirma depende de la evidencia (§B.3): el turno programado con entrada
 * y salida, sí; un alternativo incompleto es sólo el más probable; sin salida no
 * se confirma ninguno, ni siquiera el programado.
 */
function messageFor(finding: FlexibleFinding, scheduled: ShiftOccurrence, detected: ShiftOccurrence | null, sessions: readonly WorkedSession[]): string {
  const time = finding.actualAt ? formatArgentinaTime(finding.actualAt) : "";
  const probable = detected ? `Por el horario trabajado, el turno más probable es ${range(detected)}; tenía programado ${range(scheduled)}. Si fuera ese turno,` : "";
  const duration = formatMinutes(finding.minutes ?? 0);
  switch (finding.type) {
    case "INGRESO_TARDE": return `Ingresó a las ${time}, ${duration} después del inicio de su turno ${range(scheduled)}.`;
    case "SALIDA_ANTICIPADA": return `Salió a las ${time}, ${duration} antes del fin de su turno ${range(scheduled)}.`;
    case "POSIBLE_INGRESO_TARDE": {
      if (sessions.every((session) => session.endAt)) return `Ingresó a las ${time}. ${probable} la tardanza sería de ${duration}.`;
      const entry = `Ingresó a las ${time} y falta registrar ${sessions.length > 1 ? "una salida de la jornada" : "la salida"}.`;
      return !detected || detected.templateId === scheduled.templateId
        ? `${entry} Su turno programado es ${range(scheduled)}, pero no se puede confirmar que lo haya trabajado. Si fue ese turno, la tardanza sería de ${duration}.`
        : `${entry} Por la entrada podría ser el turno ${range(detected)}, pero no se puede confirmar que lo haya trabajado; tenía programado ${range(scheduled)}. Si fuera ese turno, la tardanza sería de ${duration}.`;
    }
    case "POSIBLE_SALIDA_ANTICIPADA": return `Salió a las ${time}. ${probable} se habría ido ${duration} antes del fin.`;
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
