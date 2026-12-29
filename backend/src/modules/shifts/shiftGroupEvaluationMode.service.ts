/**
 * Modalidad de evaluación de un grupo de turnos: consulta, cambio con fecha y
 * resultados (docs/decisions/SMART_ATTENDANCE_NOTIFICATIONS.md §B).
 *
 * Un cambio rige desde mañana o después; lo que ya rigió no se edita ni se
 * borra. Volver a NORMAL es otro cambio con fecha: las evaluaciones y alertas
 * anteriores quedan.
 */
import type { Prisma } from "@prisma/client";
import { argentinaCalendarDate, calendarDateKey, formatArgentinaDate, todayArgentinaDateKey } from "../../shared/datetime/argentinaTime";
import { AppError } from "../../shared/errors/AppError";
import { prisma } from "../../shared/prisma/client";
import { auditService, type AuditContext } from "../audit/audit.service";
import { describeShiftGroup } from "./shiftGroup.service";
import type { FlexibleEvaluationsQuery, SetEvaluationModeInput } from "./shiftGroup.schemas";

const describeMode = (item: { mode: string; shadow: boolean }) => (item.mode === "FLEXIBLE_DIFERIDO" ? "flexible diferida" : item.shadow ? "normal, con prueba en sombra de la flexible" : "normal");

async function findGroup(id: string) {
  const group = await prisma.shiftGroup.findUnique({ where: { id }, select: { id: true, code: true, name: true } });
  if (!group) throw new AppError("No encontramos el grupo de turnos solicitado", 404, "SHIFT_GROUP_NOT_FOUND");
  return group;
}

export const shiftGroupEvaluationModeService = {
  async get(groupId: string) {
    await findGroup(groupId);
    const rows = await prisma.shiftGroupEvaluationMode.findMany({ where: { shiftGroupId: groupId }, orderBy: { effectiveFrom: "desc" }, select: { effectiveFrom: true, mode: true, shadow: true, createdAt: true } });
    const history = rows.map((row) => ({ ...row, effectiveFrom: calendarDateKey(row.effectiveFrom) }));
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
      await tx.shiftGroupEvaluationMode.upsert({ where: { shiftGroupId_effectiveFrom: { shiftGroupId: groupId, effectiveFrom } }, create: { shiftGroupId: groupId, effectiveFrom, ...data }, update: data });
      await auditService.registerWithin(tx, {
        ...audit, action: "UPDATE", entity: "ShiftGroup", entityId: groupId,
        description: `Se definió la evaluación ${describeMode(input)} para el grupo de turnos ${describeShiftGroup(group)} desde el ${formatArgentinaDate(input.effectiveFrom)}.`,
        after: { mode: input.mode, shadow: input.shadow, effectiveFrom: input.effectiveFrom } as Prisma.InputJsonValue,
      });
    });
    return this.get(groupId);
  },

  /** Resultados de un rango, con la comparación contra la evaluación vigente en las de sombra. */
  async evaluations(groupId: string, query: FlexibleEvaluationsQuery) {
    await findGroup(groupId);
    const rows = await prisma.flexibleShiftEvaluation.findMany({
      where: { shiftGroupId: groupId, operationalDate: { gte: argentinaCalendarDate(query.dateFrom), lte: argentinaCalendarDate(query.dateTo) } },
      orderBy: [{ operationalDate: "desc" }, { employee: { legajo: "asc" } }],
      select: { id: true, operationalDate: true, shadow: true, outcome: true, scheduledShift: true, detectedShift: true, findings: true, sessions: true, currentFindings: true, thresholds: true, evaluatedAt: true, employee: { select: { id: true, legajo: true, firstName: true, lastName: true } } },
    });
    const outcomes: Record<string, number> = {};
    const comparison = { bothNotify: 0, onlyCurrent: 0, onlyFlexible: 0, noneNotifies: 0 };
    for (const row of rows) {
      outcomes[row.outcome] = (outcomes[row.outcome] ?? 0) + 1;
      if (!row.shadow) continue;
      const current = Array.isArray(row.currentFindings) && row.currentFindings.length > 0;
      const flexible = Array.isArray(row.findings) && row.findings.length > 0;
      comparison[current && flexible ? "bothNotify" : current ? "onlyCurrent" : flexible ? "onlyFlexible" : "noneNotifies"] += 1;
    }
    return { summary: { total: rows.length, outcomes, comparison }, items: rows.map((row) => ({ ...row, operationalDate: calendarDateKey(row.operationalDate) })) };
  },
};
