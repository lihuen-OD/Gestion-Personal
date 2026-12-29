/**
 * Evaluaciones flexibles que no se pudieron terminar
 * (docs/decisions/SMART_ATTENDANCE_NOTIFICATIONS.md §B.4). Separa los reintentos
 * del recorrido por fechas: quien falla o sigue en curso queda anotado acá y el
 * punto de control avanza. Una fila por fecha y persona ("*" = la fecha
 * completa); se borra al resolverse. Los de la sombra van aparte (`shadow`): no
 * ocupan el lugar ni el cupo de los reales.
 *
 * Estados y transiciones: §B.4. Quien toma una fila recibe un RECLAMO (intento +
 * vencimiento): sólo mientras sea el vigente puede cerrarla, posponerla o darla por
 * fallida. Un proceso que muere no libera nada: el reclamo vence solo.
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
/** Mínimo que dura un reclamo: más que un intento lento, para que nadie lo repita mientras trabaja. */
const CLAIM_LEASE_MINUTES = 10;
/** Con menos que esto por delante, quien sigue trabajando lo renueva. Sobra para una persona: su transacción se corta a los 30 s. */
const CLAIM_RENEW_BELOW_MS = (CLAIM_LEASE_MINUTES / 2) * MINUTE;
/** El proceso murió con el último intento tomado, sin llegar a registrar un error. */
const INTERRUPTED = "INTENTO_INTERRUMPIDO";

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
   * Toma los vencidos a los que les quedan intentos, de UNA fecha: la del que más
   * espera. `now` es la hora real de este reclamo, no la de la corrida. El intento se
   * cuenta al tomarlo y `nextAttemptAt` pasa a ser el vencimiento del reclamo: si el
   * proceso muere en el medio, el siguiente sale igual y el límite se respeta.
   */
  claimDue(now: Date, limit: number, shadow: boolean): Promise<FlexibleEvaluationRetry[]> {
    return prisma.$queryRaw<FlexibleEvaluationRetry[]>`
      UPDATE "FlexibleEvaluationRetry" r
      SET "attemptCount" = r."attemptCount" + 1,
          "nextAttemptAt" = ${now} + GREATEST(${CLAIM_LEASE_MINUTES}::int, LEAST(power(2, LEAST(r."attemptCount", 20)), ${MAX_BACKOFF_MINUTES}::int)) * interval '1 minute',
          "updatedAt" = ${now}
      WHERE r.id IN (
        SELECT c.id FROM "FlexibleEvaluationRetry" c
        WHERE c.shadow = ${shadow} AND c.status = 'PENDIENTE' AND c."nextAttemptAt" <= ${now} AND c."attemptCount" < ${MAX_RETRY_ATTEMPTS}
          AND c."operationalDate" = (
            SELECT d."operationalDate" FROM "FlexibleEvaluationRetry" d
            WHERE d.shadow = ${shadow} AND d.status = 'PENDIENTE' AND d."nextAttemptAt" <= ${now} AND d."attemptCount" < ${MAX_RETRY_ATTEMPTS}
            ORDER BY d."nextAttemptAt", d.id
            LIMIT 1
          )
        ORDER BY c."nextAttemptAt", c.id
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED
      )
      RETURNING r.*`;
  },

  /**
   * El proceso sigue trabajando estas filas: si a alguna le queda poco reclamo, lo
   * extiende (y lo anota en `rows`, para poder cerrarla). No revive uno perdido:
   * lo que otro tomó o RRHH reinició no cambia. Si el proceso muere, vence igual.
   */
  async renew(rows: ClaimedRetry[], now: Date): Promise<void> {
    const expiring = rows.filter((row) => +row.nextAttemptAt - +now < CLAIM_RENEW_BELOW_MS);
    if (!expiring.length) return;
    const nextAttemptAt = new Date(+now + CLAIM_LEASE_MINUTES * MINUTE);
    const kept = new Set((await prisma.flexibleEvaluationRetry.updateManyAndReturn({ where: { OR: expiring.map(stillClaimed) }, data: { nextAttemptAt }, select: { id: true } })).map((row) => row.id));
    for (const row of expiring) if (kept.has(row.id)) row.nextAttemptAt = nextAttemptAt;
  },

  /**
   * Agota las que gastaron el último intento y cuyo reclamo venció sin resultado:
   * el proceso murió antes de registrarlo. Varias instancias a la vez se reparten
   * las filas. Se confirma junto con el aviso (`db`).
   */
  exhaustInterrupted(now: Date, limit: number, shadow: boolean, db: Pick<PrismaTransactionClient, "$queryRaw">): Promise<FlexibleEvaluationRetry[]> {
    return db.$queryRaw<FlexibleEvaluationRetry[]>`
      UPDATE "FlexibleEvaluationRetry" r
      SET status = 'AGOTADA', reason = 'ERROR', "lastErrorCode" = COALESCE(r."lastErrorCode", ${INTERRUPTED}), "updatedAt" = ${now}
      WHERE r.id IN (
        SELECT c.id FROM "FlexibleEvaluationRetry" c
        WHERE c.shadow = ${shadow} AND c.status = 'PENDIENTE' AND c."nextAttemptAt" <= ${now} AND c."attemptCount" >= ${MAX_RETRY_ATTEMPTS}
        ORDER BY c."nextAttemptAt", c.id
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED
      )
      RETURNING r.*`;
  },

  /**
   * Terminó: no queda nada pendiente. Vale aunque el reclamo haya vencido y se
   * haya dado por agotada, mientras nadie la haya vuelto a tomar ni reiniciado.
   */
  async resolve(rows: readonly ClaimedRetry[]): Promise<void> {
    if (rows.length) await prisma.flexibleEvaluationRetry.deleteMany({ where: { OR: rows.map(sameClaim) } });
  },

  /** Sigue en curso: esperar no gasta intentos (lo acota el límite de la jornada). */
  async wait(rows: readonly ClaimedRetry[], now: Date): Promise<void> {
    if (rows.length) await prisma.flexibleEvaluationRetry.updateMany({ where: { OR: rows.map(stillClaimed) }, data: { reason: "EN_CURSO", lastErrorCode: null, attemptCount: { decrement: 1 }, nextAttemptAt: new Date(+now + WAIT_MS) } });
  },

  /** Volvió a fallar: espera su turno, o queda agotada si era el último. Devuelve cuántas pasaron a agotadas. */
  async fail(row: ClaimedRetry, error: unknown, now: Date, db: Pick<PrismaTransactionClient, "flexibleEvaluationRetry"> = prisma): Promise<number> {
    const exhausted = isLastAttempt(row);
    const { count } = await db.flexibleEvaluationRetry.updateMany({ where: stillClaimed(row), data: { reason: "ERROR", lastErrorCode: errorCode(error), ...(exhausted ? { status: "AGOTADA" } : { nextAttemptAt: new Date(+now + retryDelayMs(row.attemptCount)) }) } });
    return exhausted ? count : 0;
  },
};

export type ClaimedRetry = Pick<FlexibleEvaluationRetry, "id" | "attemptCount" | "nextAttemptAt">;
export const isLastAttempt = ({ attemptCount }: ClaimedRetry) => attemptCount >= MAX_RETRY_ATTEMPTS;
/**
 * El reclamo de este proceso. Si mientras tanto RRHH pidió reintentar o lo tomó
 * otra instancia, el resultado viejo no pisa lo nuevo. El número de intento solo no
 * alcanza: vuelve a empezar con un reinicio y baja al esperar; el vencimiento es
 * del instante de cada reclamo.
 */
const sameClaim = ({ id, attemptCount, nextAttemptAt }: ClaimedRetry) => ({ id, attemptCount, nextAttemptAt });
const stillClaimed = (row: ClaimedRetry) => ({ ...sameClaim(row), status: "PENDIENTE" as const });
