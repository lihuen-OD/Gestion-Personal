/**
 * Identidad y restitución de incidentes en feriados con convocatoria por
 * defecto (docs/decisions/HOLIDAY_DEFAULT_CONVOCATION.md §5). Una falta de
 * ingreso guarda el inicio programado que la originó; la inactividad diaria no
 * tiene inicio. Son filas distintas, pero una misma ausencia tiene una sola
 * vigente. Siempre con el lock de jornada tomado.
 */
import type { AttendanceInactivityIncident } from "@prisma/client";
import type { PrismaTransactionClient } from "../../shared/prisma/client";
import { HOLIDAY_RELEASED_NOTE, SCHEDULE_CHANGED_NOTE, type HolidayObligations } from "../shifts/holidayObligation";

type IncidentDb = Pick<PrismaTransactionClient, "attendanceInactivityIncident">;
export type HolidayIncident = Pick<AttendanceInactivityIncident, "id" | "employeeId" | "scheduledStartAt" | "status" | "reviewedByUserId" | "reviewNote">;

/** Resueltos por el sistema al perder la obligación. Nunca una revisión humana, un ingreso registrado ni un franco. */
const RESTORABLE = { status: "RESUELTA" as const, reviewedByUserId: null };
const RESTORABLE_NOTES = [HOLIDAY_RELEASED_NOTE, SCHEDULE_CHANGED_NOTE];

export const isRestorable = (row: HolidayIncident) => row.status === RESTORABLE.status && row.reviewedByUserId === null && RESTORABLE_NOTES.includes(row.reviewNote ?? "");
const isStanding = (row: HolidayIncident) => row.status === "PENDIENTE" || row.status === "DESCARTADA" || row.reviewedByUserId !== null;

/** Incidentes de cada persona que corresponden a su obligación vigente: el del día y los de sus inicios actuales. */
export async function loadCurrentHolidayIncidents(db: IncidentDb, operationalDate: Date, obligations: HolidayObligations): Promise<Map<string, HolidayIncident[]>> {
  const result = new Map<string, HolidayIncident[]>();
  if (!obligations.size) return result;
  const rows = await db.attendanceInactivityIncident.findMany({
    where: { operationalDate, employeeId: { in: [...obligations.keys()] } },
    select: { id: true, employeeId: true, scheduledStartAt: true, status: true, reviewedByUserId: true, reviewNote: true },
  });
  for (const row of rows) {
    if (row.scheduledStartAt && !obligations.get(row.employeeId)!.some((start) => start.getTime() === row.scheduledStartAt!.getTime())) continue;
    result.set(row.employeeId, [...(result.get(row.employeeId) ?? []), row]);
  }
  return result;
}

/** Cuáles volver a dejar pendientes sin duplicar la ausencia: los de inicio programado antes que el del día. */
export function restorableIncidents(rows: HolidayIncident[]): HolidayIncident[] {
  if (rows.some((row) => !row.scheduledStartAt && isStanding(row))) return [];
  const scheduled = rows.filter((row) => row.scheduledStartAt);
  const restorable = scheduled.filter(isRestorable);
  if (restorable.length || scheduled.some(isStanding)) return restorable;
  return rows.filter((row) => !row.scheduledStartAt && isRestorable(row));
}

/** `notifiedAt` se conserva: un incidente ya avisado no vuelve a avisar. */
export async function reopenIncidents(db: IncidentDb, ids: string[]) {
  await db.attendanceInactivityIncident.updateMany({
    where: { id: { in: ids }, ...RESTORABLE, reviewNote: { in: RESTORABLE_NOTES } },
    data: { status: "PENDIENTE", reviewedAt: null, reviewNote: null },
  });
}
