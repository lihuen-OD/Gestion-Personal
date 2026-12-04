import type { PrismaTransactionClient } from "../../shared/prisma/client";

export type EmployeeDay = { employeeId: string; dateKey: string };

/**
 * Advisory lock transaccional por empleado + fecha
 * (docs/decisions/EMPLOYEE_DAY_OFF.md §5 y §9). Lo toman, dentro de su
 * transacción, todos los que deciden algo sobre el franco de ese día: el
 * guardado de francos, el guardado de convocatorias a feriado y el paso del
 * post-proceso de fichada que crea la alerta. Así nunca quedan franco y
 * convocatoria activos a la vez, ni dos alertas/notificaciones por la misma
 * jornada. Orden estable (sin deadlocks); se libera al terminar la transacción.
 */
/** Clave del lock persona+día. El orden de toma es el orden de esta clave (sort por defecto). */
export function employeeDayLockKey(day: EmployeeDay) {
  return `employee-day:${day.employeeId}:${day.dateKey}`;
}

/**
 * Compara dos persona+día en el mismo orden en que lockEmployeeDays toma los
 * locks. Quien toma locks persona+día de a uno dentro de una misma
 * transacción (p. ej. un recorrido por varias jornadas) debe recorrerlas en
 * este orden para no cruzarse con otra transacción y provocar un deadlock.
 */
export function compareEmployeeDays(a: EmployeeDay, b: EmployeeDay) {
  const keyA = employeeDayLockKey(a);
  const keyB = employeeDayLockKey(b);
  return keyA < keyB ? -1 : keyA > keyB ? 1 : 0;
}

export async function lockEmployeeDays(db: Pick<PrismaTransactionClient, "$executeRaw">, days: EmployeeDay[]) {
  const keys = [...new Set(days.map(employeeDayLockKey))].sort();
  if (!keys.length) return;
  await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(k, 0)) FROM unnest(${keys}::text[]) AS k`;
}
