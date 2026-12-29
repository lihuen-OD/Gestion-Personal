/**
 * Evaluación diferida de las jornadas flexibles
 * (docs/decisions/SMART_ATTENDANCE_NOTIFICATIONS.md §B). Corre en el tick de
 * mantenimiento existente; sin grupos configurados es una consulta vacía.
 *
 * Una jornada se evalúa una sola vez, después del último turno posible del grupo
 * más su tolerancia y un margen, y cuando no queda ninguna jornada en curso. El
 * registro (`FlexibleShiftEvaluation`, único por legajo y fecha), las alertas y
 * los avisos se confirman en la misma transacción: un reintento o una segunda
 * instancia no duplica nada. En sombra sólo se escribe el registro.
 */
import { WorkShiftStatus, type Prisma } from "@prisma/client";
import { argentinaCalendarDate, argentinaDateKey, calendarDateKey, formatArgentinaDate, formatArgentinaTime, nextCalendarDateKey, todayArgentinaDateKey } from "../../shared/datetime/argentinaTime";
import { formatMinutes } from "../../shared/datetime/duration";
import { jobCheckpointRepository } from "../../shared/jobs/jobCheckpoint.repository";
import { prisma, type PrismaTransactionClient } from "../../shared/prisma/client";
import { ACTIVE_DAY_OFF } from "../employee-day-offs/dayOffFilters";
import { lockEmployeeDays } from "../employee-day-offs/employeeDayLock";
import { findEmployeeIdsExcludedByNovelty } from "../time-entries/attendanceInactivity.service";
import { recordAttendanceIncident } from "../workforce-management/attendanceNotifications";
import { calendarDayEventAt } from "../workforce-management/notificationListing";
import { resolveEmployeeNotificationRecipientsBatch } from "../workforce-management/employeeNotificationRecipients";
import { evaluateFlexibleDay, FLEXIBLE_THRESHOLDS, nearestOccurrence, type FlexibleDayResult, type FlexibleFinding, type ShiftOccurrence, type WorkedSession } from "./flexibleShiftSelection";
import { evaluationsOn, flexibleObligations, loadEvaluationModes, loadGroupTemplates, surroundingDateKeys, type FlexibleObligation, type GroupTemplate } from "./flexibleShiftPolicy";
import { resolveWorkObligationCandidates } from "./workObligation.service";
import { createShiftAlert } from "./workShiftEvaluationRunner";

export const FLEXIBLE_EVALUATION_JOB_KEY = "flexible-shift-evaluation";
/** Fechas por tick: una caída larga se recupera en varios. */
const MAX_DATES_PER_RUN = 7;
const MINUTE = 60_000;

export type FlexibleRunResult = { evaluated: number; postponed: number; failed: number };

/** Desde cuándo puede evaluarse una fecha: el fin más tardío de los turnos posibles, su tolerancia y el margen. */
export function evaluationDueAt(templates: readonly ShiftOccurrence[]): Date {
  return new Date(Math.max(...templates.map((template) => +template.endAt + template.exitToleranceAfterMinutes * MINUTE)) + FLEXIBLE_THRESHOLDS.evaluationMarginMinutes * MINUTE);
}

export async function runFlexibleShiftEvaluations(now: Date = new Date()): Promise<FlexibleRunResult> {
  const total: FlexibleRunResult = { evaluated: 0, postponed: 0, failed: 0 };
  const modes = await loadEvaluationModes();
  const configured = modes.filter((row) => row.mode === "FLEXIBLE_DIFERIDO" || row.shadow);
  if (!configured.length) return total;

  const today = todayArgentinaDateKey(now);
  const firstDate = calendarDateKey(configured[0]!.effectiveFrom);
  const processed = await jobCheckpointRepository.findLastProcessedDateKey(FLEXIBLE_EVALUATION_JOB_KEY);
  let dateKey = processed && processed >= firstDate ? nextCalendarDateKey(processed) : firstDate;
  let canAdvance = true;
  for (let count = 0; dateKey <= today && count < MAX_DATES_PER_RUN; dateKey = nextCalendarDateKey(dateKey)) {
    const evaluations = evaluationsOn(modes, dateKey);
    const groups = new Set([...evaluations].filter(([, item]) => item.mode === "FLEXIBLE_DIFERIDO" || item.shadow).map(([id]) => id));
    let complete = true;
    if (groups.size) {
      count += 1;
      const result = await evaluateDate(dateKey, groups, (groupId) => evaluations.get(groupId)!.mode !== "FLEXIBLE_DIFERIDO", now);
      total.evaluated += result.evaluated;
      total.postponed += result.postponed;
      total.failed += result.failed;
      complete = result.complete;
    }
    // Una fecha con jornadas sin terminar no frena a las siguientes, pero se
    // vuelve a mirar: el punto de control sólo avanza sobre fechas completas.
    canAdvance &&= complete && dateKey < today;
    if (canAdvance) await jobCheckpointRepository.advance(FLEXIBLE_EVALUATION_JOB_KEY, dateKey);
  }
  return total;
}

type ShiftRow = Prisma.WorkShiftGetPayload<{ select: typeof SHIFT_SELECT }>;
const SHIFT_SELECT = { id: true, employeeId: true, startAt: true, endAt: true, status: true, maxAllowedMinutes: true } as const;
// Sin valor como jornada trabajada.
const DISCARDED = new Set<WorkShiftStatus>([WorkShiftStatus.ANULADO, WorkShiftStatus.INVALIDO, WorkShiftStatus.FALTA_INGRESO]);

async function evaluateDate(dateKey: string, groups: Set<string>, isShadow: (groupId: string) => boolean, now: Date): Promise<FlexibleRunResult & { complete: boolean }> {
  const result = { evaluated: 0, postponed: 0, failed: 0, complete: true };
  const dateKeys = surroundingDateKeys(dateKey);
  const templatesByDate = await loadGroupTemplates(groups, dateKeys);
  const templates = templatesByDate.get(dateKey)!;
  const due = new Map<string, GroupTemplate[]>();
  for (const groupId of groups) {
    const own = templates.filter((template) => template.shiftGroupId === groupId);
    if (!own.length) continue;
    if (evaluationDueAt(own) <= now) due.set(groupId, own);
    else result.complete = false;
  }
  if (!due.size) return result;

  const date = argentinaCalendarDate(dateKey);
  const { candidates } = await resolveWorkObligationCandidates(dateKey);
  const obligations = flexibleObligations(candidates, templates).filter((item) => due.has(item.shiftGroupId));
  if (!obligations.length) return result;
  const done = new Set((await prisma.flexibleShiftEvaluation.findMany({ where: { operationalDate: date, employeeId: { in: obligations.map((item) => item.employeeId) } }, select: { employeeId: true } })).map((row) => row.employeeId));
  const pending = obligations.filter((item) => !done.has(item.employeeId));
  if (!pending.length) return result;

  const employeeIds = pending.map((item) => item.employeeId);
  const around = dateKeys.flatMap((key) => templatesByDate.get(key)!);
  const [shifts, manual] = await Promise.all([
    prisma.workShift.findMany({
      where: { employeeId: { in: employeeIds }, startAt: { gte: argentinaDayStart(dateKeys[0]!), lt: new Date(+argentinaDayStart(dateKeys[2]!) + 24 * 60 * MINUTE) } },
      select: SHIFT_SELECT,
    }),
    // Horas cargadas a mano, sin fichada: la persona trabajó, no es una ausencia.
    prisma.timeEntry.findMany({ where: { employeeId: { in: employeeIds }, date, workShiftId: null }, select: { employeeId: true }, distinct: ["employeeId"] }),
  ]);
  const withManualHours = new Set(manual.map((row) => row.employeeId));

  for (const obligation of pending) {
    const own = around.filter((template) => template.shiftGroupId === obligation.shiftGroupId);
    const ofDate = shifts.filter((shift) => shift.employeeId === obligation.employeeId && !DISCARDED.has(shift.status) && argentinaDateKey(nearestOccurrence(shift.startAt, own)!.startAt) === dateKey);
    // En curso y dentro de su límite: se espera. Pasado el límite (vencida, o
    // un régimen que sólo alerta) se evalúa sin salida: nunca indefinidamente.
    if (ofDate.some((shift) => isInProgress(shift, now))) {
      result.postponed += 1;
      result.complete = false;
      continue;
    }
    try {
      const sessions = ofDate.map((shift) => ({ id: shift.id, startAt: shift.startAt, endAt: shift.endAt }));
      const saved = await saveEvaluation({ dateKey, obligation, candidates: due.get(obligation.shiftGroupId)!, sessions, shadow: isShadow(obligation.shiftGroupId), manualHours: withManualHours.has(obligation.employeeId) });
      if (saved) result.evaluated += 1;
    } catch (error) {
      result.failed += 1;
      result.complete = false;
      console.error("FLEXIBLE_SHIFT_EVALUATION_FAILED", { severity: "critical", dateKey, employeeId: obligation.employeeId, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return result;
}

const argentinaDayStart = (dateKey: string) => calendarDayEventAt(dateKey);

function isInProgress(shift: ShiftRow, now: Date) {
  return shift.status === WorkShiftStatus.ABIERTO && !shift.endAt && +now <= +shift.startAt + (shift.maxAllowedMinutes + FLEXIBLE_THRESHOLDS.evaluationMarginMinutes) * MINUTE;
}

type EvaluationInput = { dateKey: string; obligation: FlexibleObligation; candidates: ShiftOccurrence[]; sessions: WorkedSession[]; shadow: boolean; manualHours: boolean };

async function saveEvaluation({ dateKey, obligation, candidates, sessions, shadow, manualHours }: EvaluationInput): Promise<boolean> {
  const { employeeId, shiftGroupId, scheduled } = obligation;
  const operationalDate = argentinaCalendarDate(dateKey);
  const result = evaluateFlexibleDay({ scheduled, candidates, sessions });
  return prisma.$transaction(async (tx) => {
    // Mismo lock que francos y horas manuales: un franco guardado a la vez o se
    // ve acá, o su guardado ve el incidente y lo resuelve.
    await lockEmployeeDays(tx, [{ employeeId, dateKey }]);
    let { outcome, findings }: { outcome: string; findings: FlexibleFinding[] } = result;
    if (result.outcome === "SIN_FICHADAS") {
      const reason = await absenceExemption(tx, employeeId, operationalDate, manualHours);
      if (reason) [outcome, findings] = [reason, []];
    }
    const { count } = await tx.flexibleShiftEvaluation.createMany({
      data: [{
        employeeId, shiftGroupId, operationalDate, shadow, outcome,
        scheduledShift: shiftSnapshot(scheduled),
        ...(result.detected ? { detectedShift: shiftSnapshot(result.detected) } : {}),
        findings: json(findings),
        sessions: json(sessions),
        ...(shadow ? { currentFindings: json(await currentFindings(tx, employeeId, operationalDate, sessions)) } : {}),
        thresholds: json(FLEXIBLE_THRESHOLDS),
      }],
      skipDuplicates: true,
    });
    if (count === 0) return false;
    if (!shadow) for (const finding of findings) await publish(tx, { dateKey, operationalDate, obligation, result, finding, sessions });
    return true;
  }, { timeout: 30_000 });
}

const json = (value: unknown) => JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
const shiftSnapshot = ({ templateId, code, startTime, endTime, startAt, endAt, entryToleranceAfterMinutes, exitToleranceBeforeMinutes, exitToleranceAfterMinutes }: ShiftOccurrence) =>
  json({ templateId, code, startTime, endTime, startAt, endAt, entryToleranceAfterMinutes, exitToleranceBeforeMinutes, exitToleranceAfterMinutes });

/** Por qué no es una ausencia aunque no haya fichadas; null si lo es. */
async function absenceExemption(tx: PrismaTransactionClient, employeeId: string, date: Date, manualHours: boolean): Promise<string | null> {
  if (manualHours) return "HORAS_MANUALES";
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
    case "HORARIO_NO_IDENTIFICADO": return `Trabajó ${sessions.map((session) => `de ${formatArgentinaTime(session.startAt)} a ${session.endAt ? formatArgentinaTime(session.endAt) : "sin salida"}`).join(" y ")}, sin coincidir con ningún turno del grupo. Tenía programado ${range(scheduled)}. Las horas registradas no se modificaron.`;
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
