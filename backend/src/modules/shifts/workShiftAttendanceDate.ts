/**
 * Fecha operativa de una jornada gobernada por la evaluación flexible
 * (docs/decisions/SMART_ATTENDANCE_NOTIFICATIONS.md §B.2). Es la ÚNICA fuente de
 * esa fecha para avisos, evaluación, reintentos y evidencia de ingreso.
 *
 * La determina `sessionDateKeys` y queda fija la primera vez que alguien la
 * necesita (normalmente, al evaluar el ingreso; si está demorado, el chequeo que
 * la necesite antes): un cambio posterior de
 * asignación, grupo o turno no la mueve, y la jornada conserva el grupo y el turno
 * programado con los que empezó. Sólo se vuelve a determinar si se corrige la hora
 * de entrada. Una jornada NORMAL, o de un grupo en sombra, no
 * tiene fila: sigue con `workShiftOperationalDateKey`. Horas, francos y
 * liquidaciones no la usan.
 */
import { calendarDateKey } from "../../shared/datetime/argentinaTime";
import type { PrismaTransactionClient } from "../../shared/prisma/client";
import { shiftSnapshot, type ShiftOccurrence } from "./flexibleShiftSelection";

/** Paso del post-proceso de una fichada que evalúa el ingreso y, si la jornada es flexible, fija su fecha. */
export const ENTRY_EVALUATION_STEP = "entry-evaluation";

type Entry = { id: string; startAt: Date };
/** Fecha y obligación flexible con las que empieza la jornada. */
type StartedDay = { dateKey: string; shiftGroupId: string; scheduled: ShiftOccurrence };

/** Fecha fijada de cada jornada, si la tiene y corresponde a su entrada actual. */
export async function pinnedAttendanceDates(shifts: readonly Entry[], db: Pick<PrismaTransactionClient, "workShiftAttendanceDate">): Promise<Map<string, string>> {
  if (!shifts.length) return new Map();
  const startOf = new Map(shifts.map((shift) => [shift.id, +shift.startAt]));
  const rows = await db.workShiftAttendanceDate.findMany({ where: { workShiftId: { in: [...startOf.keys()] } }, select: { workShiftId: true, operationalDate: true, entryAt: true } });
  return new Map(rows.filter((row) => startOf.get(row.workShiftId) === +row.entryAt).map((row) => [row.workShiftId, calendarDateKey(row.operationalDate)]));
}

/**
 * Fija la fecha y devuelve la vigente: si otro productor ya la fijó para la misma
 * entrada, gana la suya (en paralelo, el segundo espera al primero y la lee).
 */
export async function pinAttendanceDate(shift: Entry, { dateKey, shiftGroupId, scheduled }: StartedDay, db: Pick<PrismaTransactionClient, "workShiftAttendanceDate" | "$executeRaw">): Promise<string> {
  await db.$executeRaw`
    INSERT INTO "WorkShiftAttendanceDate" AS pinned ("workShiftId", "operationalDate", "shiftGroupId", "scheduledShift", "entryAt")
    SELECT s.id, ${dateKey}::date, ${shiftGroupId}, ${JSON.stringify(shiftSnapshot(scheduled))}::jsonb, s."startAt" FROM "WorkShift" s WHERE s.id = ${shift.id} AND s."startAt" = ${shift.startAt}
    ON CONFLICT ("workShiftId") DO UPDATE SET "operationalDate" = EXCLUDED."operationalDate", "shiftGroupId" = EXCLUDED."shiftGroupId", "scheduledShift" = EXCLUDED."scheduledShift", "entryAt" = EXCLUDED."entryAt"
    WHERE pinned."entryAt" <> EXCLUDED."entryAt"`;
  return (await pinnedAttendanceDates([shift], db)).get(shift.id) ?? dateKey;
}
