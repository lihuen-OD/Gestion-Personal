import { calendarDateKey } from "../../shared/datetime/argentinaTime";
import { employeePeriodKey, findProtectedClosurePeriods } from "../../shared/monthlyClosure/closurePeriodGuard";
import type { PrismaTransactionClient } from "../../shared/prisma/client";
import { employeeDayOffRepository } from "../employee-day-offs/employeeDayOff.repository";
import { restoreIncidentsWithObligation } from "../time-entries/attendanceInactivity.service";
import { loadDefaultConvocationDates } from "./holidayConvocationPolicy";
import { HOLIDAY_RELEASED_NOTE, loadHolidayObligations } from "./holidayObligation";

/**
 * Faltas de ingreso e inactividad PENDIENTES del feriado que dejaron de tener
 * sustento con el cambio: todas si la persona ya no debe trabajar; si sigue
 * obligada, sólo las de inicios programados que ya no rigen. A la inversa, las
 * que un cambio anterior resolvió vuelven a quedar pendientes si la ausencia
 * sigue siendo real. Misma obligación que las alertas; nunca se borran.
 */
export async function reconcileIncidentsWithObligation(tx: PrismaTransactionClient, date: Date, employeeIds: string[]) {
  const currentStarts = await loadHolidayObligations(tx, employeeIds, calendarDateKey(date));
  const released = employeeIds.filter((employeeId) => !currentStarts.has(employeeId));
  await employeeDayOffRepository.resolvePendingInactivity(tx, date, released, HOLIDAY_RELEASED_NOTE);
  await employeeDayOffRepository.resolveStaleScheduledInactivity(tx, date, currentStarts);
  await restoreIncidentsWithObligation(tx, calendarDateKey(date), currentStarts);
}

/**
 * Cambió la exclusión general de una regla de feriado (alta, edición o baja):
 * reconcilia los incidentes ya generados de las personas y fechas cuyo estado
 * cambió. Sólo fechas con convocatoria por defecto y períodos sin cerrar. El
 * llamador tiene el lock global de cobertura, que los generadores también toman.
 */
export async function reconcileIncidentsWithRuleExclusions(
  tx: PrismaTransactionClient,
  scope: { employeeIds: string[]; from: Date; to: Date | null; changed: (employeeId: string, date: Date) => boolean },
) {
  if (!scope.employeeIds.length) return;
  const incidents = await tx.attendanceInactivityIncident.findMany({
    where: { employeeId: { in: scope.employeeIds }, operationalDate: { gte: scope.from, ...(scope.to ? { lte: scope.to } : {}) }, status: { in: ["PENDIENTE", "RESUELTA"] }, reviewedByUserId: null },
    select: { employeeId: true, operationalDate: true },
    distinct: ["employeeId", "operationalDate"],
  });
  const changed = incidents
    .filter((row) => scope.changed(row.employeeId, row.operationalDate))
    .map((row) => ({ employeeId: row.employeeId, dateKey: calendarDateKey(row.operationalDate), date: row.operationalDate }));
  const defaultDates = await loadDefaultConvocationDates(tx, changed.map((row) => row.dateKey));
  const affected = changed.filter((row) => defaultDates.has(row.dateKey)).map((row) => ({ ...row, period: row.dateKey.slice(0, 7) }));
  const protectedPairs = await findProtectedClosurePeriods(tx, affected);
  const byDate = new Map<string, { date: Date; employeeIds: string[] }>();
  for (const row of affected) {
    if (protectedPairs.has(employeePeriodKey(row))) continue;
    const group = byDate.get(row.dateKey) ?? { date: row.date, employeeIds: [] };
    group.employeeIds.push(row.employeeId);
    byDate.set(row.dateKey, group);
  }
  for (const { date, employeeIds } of byDate.values()) await reconcileIncidentsWithObligation(tx, date, employeeIds);
}
