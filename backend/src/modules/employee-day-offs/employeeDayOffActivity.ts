import { argentinaCalendarDate } from "../../shared/datetime/argentinaTime";
import type { PrismaTransactionClient } from "../../shared/prisma/client";
import { workShiftOperationalDateKey } from "../shifts/workShiftEvaluation.service";
import { createShiftAlert } from "../shifts/workShiftEvaluationRunner";
import { lockEmployeeDays } from "./employeeDayLock";

/**
 * Actividad registrada en un franco manual histórico
 * (docs/decisions/EMPLOYEE_DAY_OFF.md §9 y §19). Nunca bloquea ni modifica la
 * fichada: sólo deja la alerta `ACTIVIDAD_EN_FRANCO` (y su notificación). El
 * franco de rotación alerta desde la evaluación de ingreso
 * (workShiftEvaluationRunner). Todo corre dentro de la transacción del llamador.
 */

export const DAY_OFF_ACTIVITY_ALERT_TYPE = "ACTIVIDAD_EN_FRANCO" as const;

type Db = PrismaTransactionClient;
type ShiftTemplateTimes = { startTime: string; endTime: string; crossesMidnight: boolean } | null;
export type DayOffActivityShift = { id: string; employeeId: string; startAt: Date; shiftTemplate: ShiftTemplateTimes };

const activityShiftSelect = { id: true, employeeId: true, startAt: true, scheduledStartAt: true, shiftTemplate: { select: { startTime: true, endTime: true, crossesMidnight: true } } } as const;

/**
 * Crea la alerta de la jornada (con notificación a los destinatarios de
 * asistencia, `createShiftAlert`). Si ya existe, no la toca: un reintento no
 * duplica la notificación y nunca se reabre una alerta que una persona
 * resolvió o descartó (mismo guard que flagOpenShiftOverflowForReview).
 */
export async function ensureDayOffActivityAlert(db: Db, shift: Pick<DayOffActivityShift, "id" | "employeeId" | "startAt">): Promise<boolean> {
  const existing = await db.shiftAlert.findUnique({ where: { workShiftId_type: { workShiftId: shift.id, type: DAY_OFF_ACTIVITY_ALERT_TYPE } }, select: { id: true } });
  if (existing) return false;
  await createShiftAlert({ employeeId: shift.employeeId, workShiftId: shift.id, type: DAY_OFF_ACTIVITY_ALERT_TYPE, actualAt: shift.startAt, db });
  return true;
}

/**
 * Paso `day-off-evaluation` del post-proceso durable de la fichada: corre
 * después de la evaluación de ingreso, que ya adoptó el turno que define la
 * fecha operativa. Fuera del request del fichador (cero latencia agregada).
 */
export async function evaluateWorkShiftDayOff(workShiftId: string, options: { db: Db }): Promise<boolean> {
  const shift = await options.db.workShift.findUnique({ where: { id: workShiftId }, select: { ...activityShiftSelect, source: true } });
  if (!shift || shift.source === "ADMIN") return false;
  const dateKey = workShiftOperationalDateKey(shift.startAt, shift.shiftTemplate, shift.scheduledStartAt);
  await lockEmployeeDays(options.db, [{ employeeId: shift.employeeId, dateKey }]);
  const dayOff = await options.db.employeeDayOff.findUnique({
    where: { employeeId_date: { employeeId: shift.employeeId, date: argentinaCalendarDate(dateKey) } },
    select: { status: true },
  });
  if (dayOff?.status !== "ACTIVO") return false;
  return ensureDayOffActivityAlert(options.db, shift);
}
