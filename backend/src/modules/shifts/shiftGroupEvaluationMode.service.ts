/**
 * Modalidad de evaluación de un grupo de turnos: consulta, cambio con fecha y
 * resultados (docs/decisions/SMART_ATTENDANCE_NOTIFICATIONS.md §B).
 *
 * Un cambio rige desde mañana o después; lo que ya rigió no se edita ni se
 * borra. Volver a NORMAL es otro cambio con fecha: las evaluaciones y alertas
 * anteriores quedan. Repetir una fecha futura reemplaza el cambio programado; lo
 * reemplazado queda en la auditoría.
 */
import type { AttendanceEvaluationMode, Prisma } from "@prisma/client";
import { argentinaCalendarDate, calendarDateKey, formatArgentinaDate, todayArgentinaDateKey } from "../../shared/datetime/argentinaTime";
import { AppError } from "../../shared/errors/AppError";
import { prisma } from "../../shared/prisma/client";
import { auditService, type AuditContext } from "../audit/audit.service";
import { evaluationsOn, loadEvaluationModes } from "./flexibleShiftPolicy";
import { describeShiftGroup } from "./shiftGroup.service";
import type { FlexibleEvaluationsQuery, PendingEvaluationsQuery, SetEvaluationModeInput } from "./shiftGroup.schemas";

const describeMode = (item: { mode: string; shadow: boolean }) => (item.mode === "FLEXIBLE_DIFERIDO" ? "flexible diferida" : item.shadow ? "normal, con prueba en sombra de la flexible" : "normal");

async function findGroup(id: string) {
  const group = await prisma.shiftGroup.findUnique({ where: { id }, select: { id: true, code: true, name: true } });
  if (!group) throw new AppError("No encontramos el grupo de turnos solicitado", 404, "SHIFT_GROUP_NOT_FOUND");
  return group;
}

export type ShiftGroupModeSummary = { mode: AttendanceEvaluationMode; next: { mode: AttendanceEvaluationMode; effectiveFrom: string } | null };

export const shiftGroupEvaluationModeService = {
  /** Modalidad vigente de cada grupo configurado y su próximo cambio, para el listado. Los ausentes están en NORMAL, sin cambios programados. */
  async overview(): Promise<Map<string, ShiftGroupModeSummary>> {
    const today = todayArgentinaDateKey();
    const rows = await loadEvaluationModes();
    const current = evaluationsOn(rows, today);
    const result = new Map<string, ShiftGroupModeSummary>();
    for (const { shiftGroupId } of rows) result.set(shiftGroupId, { mode: current.get(shiftGroupId)?.mode ?? "NORMAL", next: null });
    for (const { shiftGroupId, mode, effectiveFrom } of rows) {
      const summary = result.get(shiftGroupId)!;
      // Vienen por fecha: el primero futuro que cambia algo (la sombra no se informa).
      if (calendarDateKey(effectiveFrom) > today && !summary.next && mode !== summary.mode) summary.next = { mode, effectiveFrom: calendarDateKey(effectiveFrom) };
    }
    return result;
  },

  async get(groupId: string) {
    await findGroup(groupId);
    const rows = await prisma.shiftGroupEvaluationMode.findMany({ where: { shiftGroupId: groupId }, orderBy: { effectiveFrom: "desc" }, select: { effectiveFrom: true, mode: true, shadow: true, createdAt: true, createdBy: { select: { name: true } } } });
    const history = rows.map(({ createdBy, ...row }) => ({ ...row, effectiveFrom: calendarDateKey(row.effectiveFrom), createdByName: createdBy?.name ?? null }));
    const today = todayArgentinaDateKey();
    return { current: history.find((row) => row.effectiveFrom <= today) ?? { mode: "NORMAL" as const, shadow: false, effectiveFrom: null }, history };
  },

  async set(groupId: string, input: SetEvaluationModeInput, audit?: AuditContext) {
    const group = await findGroup(groupId);
    if (input.effectiveFrom <= todayArgentinaDateKey()) {
      throw new AppError("La modalidad sólo puede cambiar desde mañana: las jornadas en curso y pasadas conservan la que tenían.", 400, "SHIFT_GROUP_MODE_NOT_FUTURE");
    }
    const effectiveFrom = argentinaCalendarDate(input.effectiveFrom);
    const data = { mode: input.mode, shadow: input.shadow, createdByUserId: audit?.userId ?? null };
    await prisma.$transaction(async (tx) => {
      // Dos cambios a la vez para la misma fecha: el segundo espera y audita lo que reemplazó.
      await tx.$executeRaw`SELECT 1 FROM "ShiftGroup" WHERE "id" = ${groupId} FOR NO KEY UPDATE`;
      const key = { shiftGroupId_effectiveFrom: { shiftGroupId: groupId, effectiveFrom } };
      const replaced = await tx.shiftGroupEvaluationMode.findUnique({ where: key, select: { mode: true, shadow: true } });
      await tx.shiftGroupEvaluationMode.upsert({ where: key, create: { shiftGroupId: groupId, effectiveFrom, ...data }, update: { ...data, createdAt: new Date() } });
      await auditService.registerWithin(tx, {
        ...audit, action: "UPDATE", entity: "ShiftGroup", entityId: groupId,
        description: `Se definió la evaluación ${describeMode(input)} para el grupo de turnos ${describeShiftGroup(group)} desde el ${formatArgentinaDate(input.effectiveFrom)}${replaced ? `, en reemplazo de la ${describeMode(replaced)} programada para esa fecha` : ""}.`,
        ...(replaced ? { before: { ...replaced, effectiveFrom: input.effectiveFrom } as Prisma.InputJsonValue } : {}),
        after: { mode: input.mode, shadow: input.shadow, effectiveFrom: input.effectiveFrom } as Prisma.InputJsonValue,
      });
    });
    return this.get(groupId);
  },

  /**
   * Resultados de un rango, paginados en la base. El resumen (con la comparación
   * contra la evaluación vigente en las de sombra) es de todo el rango, no de la
   * página. De los turnos sólo viaja lo que identifica; el registro completo
   * (umbrales, tolerancias) queda en la tabla.
   */
  async evaluations(groupId: string, query: FlexibleEvaluationsQuery) {
    await findGroup(groupId);
    const [from, to] = [argentinaCalendarDate(query.dateFrom), argentinaCalendarDate(query.dateTo)];
    const [rows, groups] = await Promise.all([
      prisma.flexibleShiftEvaluation.findMany({
        where: { shiftGroupId: groupId, operationalDate: { gte: from, lte: to } },
        // Legajo no alcanza como desempate: `id` hace el orden total.
        orderBy: [{ operationalDate: "desc" }, { employee: { legajo: "asc" } }, { id: "asc" }],
        skip: (query.page - 1) * query.take,
        take: query.take,
        select: { id: true, operationalDate: true, shadow: true, outcome: true, scheduledShift: true, detectedShift: true, findings: true, sessions: true, currentFindings: true, evaluatedAt: true, employee: { select: { id: true, legajo: true, firstName: true, lastName: true } } },
      }),
      prisma.$queryRaw<Array<{ outcome: string; shadow: boolean; current: boolean; flexible: boolean; count: number }>>`
        SELECT outcome, shadow, COALESCE("currentFindings", '[]'::jsonb) <> '[]'::jsonb AS current, findings <> '[]'::jsonb AS flexible, count(*)::int AS count
        FROM "FlexibleShiftEvaluation"
        WHERE "shiftGroupId" = ${groupId} AND "operationalDate" BETWEEN ${query.dateFrom}::date AND ${query.dateTo}::date
        GROUP BY 1, 2, 3, 4`,
    ]);
    const outcomes: Record<string, number> = {};
    const comparison = { bothNotify: 0, onlyCurrent: 0, onlyFlexible: 0, noneNotifies: 0 };
    let total = 0;
    for (const { outcome, shadow, current, flexible, count } of groups) {
      total += count;
      outcomes[outcome] = (outcomes[outcome] ?? 0) + count;
      if (shadow) comparison[current && flexible ? "bothNotify" : current ? "onlyCurrent" : flexible ? "onlyFlexible" : "noneNotifies"] += count;
    }
    return {
      summary: { total, outcomes, comparison },
      items: rows.map((row) => ({ ...row, operationalDate: calendarDateKey(row.operationalDate), scheduledShift: shiftSummary(row.scheduledShift), detectedShift: shiftSummary(row.detectedShift) })),
      meta: pageMeta(total, query),
    };
  },

  /** Evaluaciones sin terminar del grupo, más las fechas completas que fallaron (afectan a todos los grupos). */
  async pendingEvaluations(groupId: string, query: PendingEvaluationsQuery) {
    await findGroup(groupId);
    const where = pendingOf(groupId);
    const [rows, statuses] = await Promise.all([
      prisma.flexibleEvaluationRetry.findMany({
        where,
        orderBy: [{ operationalDate: "asc" }, { id: "asc" }],
        skip: (query.page - 1) * query.take,
        take: query.take,
        select: { id: true, operationalDate: true, shadow: true, status: true, reason: true, attemptCount: true, nextAttemptAt: true, lastErrorCode: true, createdAt: true, employee: { select: { id: true, legajo: true, firstName: true, lastName: true } } },
      }),
      prisma.flexibleEvaluationRetry.groupBy({ by: ["status"], where, _count: { _all: true } }),
    ]);
    const summary = Object.fromEntries(statuses.map((row) => [row.status, row._count._all])) as Record<string, number>;
    return {
      summary,
      items: rows.map((row) => ({ ...row, scope: row.employee ? ("EMPLEADO" as const) : ("FECHA" as const), operationalDate: calendarDateKey(row.operationalDate) })),
      meta: pageMeta(statuses.reduce((sum, row) => sum + row._count._all, 0), query),
    };
  },

  /** Vuelve a intentar ya lo que falló, agotado incluido (después de corregir la causa). */
  async retryPendingEvaluations(groupId: string, audit?: AuditContext): Promise<{ count: number }> {
    const group = await findGroup(groupId);
    return prisma.$transaction(async (tx) => {
      const { count } = await tx.flexibleEvaluationRetry.updateMany({ where: { ...pendingOf(groupId), reason: "ERROR" }, data: { status: "PENDIENTE", attemptCount: 0, nextAttemptAt: new Date() } });
      if (count) {
        await auditService.registerWithin(tx, {
          ...audit, action: "UPDATE", entity: "ShiftGroup", entityId: groupId,
          description: `Se pidió reintentar ${count} ${count === 1 ? "evaluación flexible pendiente" : "evaluaciones flexibles pendientes"} del grupo de turnos ${describeShiftGroup(group)}.`,
        });
      }
      return { count };
    });
  },
};

const pendingOf = (groupId: string) => ({ OR: [{ shiftGroupId: groupId }, { employeeId: null }] }) satisfies Prisma.FlexibleEvaluationRetryWhereInput;
const pageMeta = (total: number, { page, take }: { page: number; take: number }) => ({ total, page, pageSize: take, hasMore: page * take < total });

function shiftSummary(value: Prisma.JsonValue) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const { code, startTime, endTime } = value;
  return { code, startTime, endTime };
}
