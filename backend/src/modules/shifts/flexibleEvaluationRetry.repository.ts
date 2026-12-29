/**
 * Evaluaciones flexibles que no se pudieron terminar
 * (docs/decisions/SMART_ATTENDANCE_NOTIFICATIONS.md §B.4). Separa los reintentos
 * del recorrido por fechas: quien falla o sigue en curso queda anotado acá y el
 * punto de control avanza. Una fila por fecha y persona ("*" = la fecha
 * completa); se borra al resolverse. Los de la sombra van aparte (`shadow`): no
 * ocupan el lugar ni el cupo de los reales.
 *
 * Sólo decide CUÁNDO reintentar. Que un reintento no duplique lo garantiza la
 * evaluación misma (bloqueo + registro único), no este registro.
 */
import { randomUUID } from "node:crypto";
import type { FlexibleEvaluationRetry } from "@prisma/client";
import { argentinaCalendarDate } from "../../shared/datetime/argentinaTime";
import { errorCode } from "../../shared/errors/errorCode";
import { prisma, type PrismaTransactionClient } from "../../shared/prisma/client";

export const WHOLE_DATE = "*";
const MINUTE = 60_000;
/** Con la espera creciente (1 min, 2, 4 … 12 h) son más de 10 días antes de pedir intervención. */
export const MAX_RETRY_ATTEMPTS = 30;
const MAX_BACKOFF_MINUTES = 12 * 60;
/** Una jornada en curso se vuelve a mirar en el tick siguiente. */
const WAIT_MS = MINUTE;

export const retryDelayMs = (attempt: number) => Math.min(2 ** Math.min(attempt - 1, 20), MAX_BACKOFF_MINUTES) * MINUTE;

export type RetryItem = { employeeId: string | null; shiftGroupId: string | null } & ({ reason: "EN_CURSO" } | { reason: "ERROR"; error: unknown });

export const flexibleEvaluationRetryRepository = {
  /** Anota lo que no terminó. Si otra instancia ya lo anotó, queda lo suyo. */
  async record(dateKey: string, items: RetryItem[], now: Date, shadow: boolean): Promise<void> {
    if (!items.length) return;
    await prisma.flexibleEvaluationRetry.createMany({
      data: items.map((item) => ({
        id: randomUUID(),
        operationalDate: argentinaCalendarDate(dateKey),
        target: item.employeeId ?? WHOLE_DATE,
        employeeId: item.employeeId,
        shiftGroupId: item.shiftGroupId,
        shadow,
        reason: item.reason,
        attemptCount: item.reason === "ERROR" ? 1 : 0,
        nextAttemptAt: new Date(+now + (item.reason === "ERROR" ? retryDelayMs(1) : WAIT_MS)),
        lastErrorCode: item.reason === "ERROR" ? errorCode(item.error) : null,
      })),
      skipDuplicates: true,
    });
  },

  /** Quiénes de esa fecha ya están anotados (WHOLE_DATE incluido), en cualquier estado. */
  async targetsOn(dateKey: string, shadow: boolean): Promise<Set<string>> {
    return new Set((await prisma.flexibleEvaluationRetry.findMany({ where: { operationalDate: argentinaCalendarDate(dateKey), shadow }, select: { target: true } })).map((row) => row.target));
  },

  /**
   * Toma los vencidos. El intento se cuenta y se reprograma al tomarlo: si el
   * proceso muere en el medio, el siguiente sale igual y el límite se respeta.
   */
  claimDue(now: Date, limit: number, shadow: boolean): Promise<FlexibleEvaluationRetry[]> {
    return prisma.$queryRaw<FlexibleEvaluationRetry[]>`
      UPDATE "FlexibleEvaluationRetry" r
      SET "attemptCount" = r."attemptCount" + 1,
          "nextAttemptAt" = ${now} + LEAST(power(2, LEAST(r."attemptCount", 20)), ${MAX_BACKOFF_MINUTES}::int) * interval '1 minute',
          "updatedAt" = ${now}
      WHERE r.id IN (
        SELECT c.id FROM "FlexibleEvaluationRetry" c
        WHERE c.shadow = ${shadow} AND c.status = 'PENDIENTE' AND c."nextAttemptAt" <= ${now}
        ORDER BY c."nextAttemptAt", c.id
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED
      )
      RETURNING r.*`;
  },

  async resolve(ids: string[]): Promise<void> {
    if (ids.length) await prisma.flexibleEvaluationRetry.deleteMany({ where: { id: { in: ids } } });
  },

  /** Sigue en curso: esperar no gasta intentos (lo acota el límite de la jornada). */
  async wait(rows: readonly ClaimedRetry[], now: Date): Promise<void> {
    if (rows.length) await prisma.flexibleEvaluationRetry.updateMany({ where: { OR: rows.map(stillClaimed) }, data: { reason: "EN_CURSO", lastErrorCode: null, attemptCount: { decrement: 1 }, nextAttemptAt: new Date(+now + WAIT_MS) } });
  },

  /** Volvió a fallar. Devuelve cuántas pasaron a agotadas: las que tenían ese intento como último. */
  async fail(row: ClaimedRetry, error: unknown, db: Pick<PrismaTransactionClient, "flexibleEvaluationRetry"> = prisma): Promise<number> {
    const exhausted = isLastAttempt(row);
    const { count } = await db.flexibleEvaluationRetry.updateMany({ where: stillClaimed(row), data: { reason: "ERROR", lastErrorCode: errorCode(error), ...(exhausted ? { status: "AGOTADA" } : {}) } });
    return exhausted ? count : 0;
  },
};

export type ClaimedRetry = Pick<FlexibleEvaluationRetry, "id" | "attemptCount">;
export const isLastAttempt = ({ attemptCount }: ClaimedRetry) => attemptCount >= MAX_RETRY_ATTEMPTS;
/**
 * El intento que tomó este proceso. Si mientras tanto RRHH pidió reintentar o lo
 * tomó otra instancia, el resultado viejo no pisa lo nuevo.
 */
const stillClaimed = ({ id, attemptCount }: ClaimedRetry) => ({ id, attemptCount, status: "PENDIENTE" as const });
