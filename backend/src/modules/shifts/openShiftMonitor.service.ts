import { shiftTemplateLikeSelect } from "./shiftTemplateRef.types";
import { WorkShiftStatus } from "@prisma/client";
import { prisma } from "../../shared/prisma/client";
import { evaluateOpenShiftRisk, type OpenShiftRiskResult } from "./workShiftEvaluation.service";
import { createShiftAlertIfAbsent, toTemplateRef } from "./workShiftEvaluationRunner";
import type { ShiftTemplateLike } from "./shiftTemplateRef.types";
import { effectiveShiftTemplate } from "./templateRulesSnapshot";

/**
 * `scheduledStartAt`: R4.4, inicio programado congelado del bloque de rotación (null en jornadas legacy).
 * `frozen`: R4.6 (§25.9), la jornada con su snapshot de reglas — si lo tiene, gobierna en vez de la plantilla en vivo.
 */
export function computeOpenShiftRisk(startAt: Date, shiftTemplate: ShiftTemplateLike | null, now: Date, scheduledStartAt?: Date | null, frozen?: { shiftTemplateId: string | null; templateRulesSnapshot?: unknown }): OpenShiftRiskResult {
  const template = frozen ? effectiveShiftTemplate(frozen, shiftTemplate) : shiftTemplate;
  return evaluateOpenShiftRisk({ startAt, now, template: template ? toTemplateRef(template) : null, scheduledStartAt });
}

const RISK_RANK: Record<OpenShiftRiskResult["level"], number> = {
  EXPIRED: 2,
  MISSING_OUT: 1,
  NORMAL: 0,
};

export function compareOpenShiftRisk(a: OpenShiftRiskResult, b: OpenShiftRiskResult) {
  const rankDiff = RISK_RANK[b.level] - RISK_RANK[a.level];
  if (rankDiff !== 0) return rankDiff;
  return b.minutesOpen - a.minutesOpen;
}

export async function checkMissingOutRisk(now: Date) {
  // NT2: sólo los campos que leen el riesgo y la alerta (antes, la jornada y
  // la plantilla completas).
  const openShifts = await prisma.workShift.findMany({
    where: { status: WorkShiftStatus.ABIERTO, endAt: null },
    select: { id: true, employeeId: true, startAt: true, scheduledStartAt: true, shiftTemplateId: true, templateRulesSnapshot: true, shiftTemplate: { select: shiftTemplateLikeSelect } },
  });

  // Etapa 15M.7C: controla una jornada abierta, no la obligación de turno;
  // por eso el riesgo se evalúa para todos los regímenes.
  const missingOut = openShifts
    .map((shift) => ({ shift, risk: computeOpenShiftRisk(shift.startAt, shift.shiftTemplate, now, shift.scheduledStartAt, shift) }))
    .filter((item) => item.risk.level === "MISSING_OUT");
  // NT2: una consulta para todas las alertas ya existentes (antes, una por
  // jornada en riesgo). La creación sigue siendo atómica por jornada.
  const alerted = missingOut.length
    ? new Set((await prisma.shiftAlert.findMany({
        where: { type: "POSIBLE_OLVIDO_SALIDA", workShiftId: { in: missingOut.map((item) => item.shift.id) } },
        select: { workShiftId: true },
      })).map((alert) => alert.workShiftId))
    : new Set<string | null>();

  let created = 0;
  for (const { shift, risk } of missingOut) {
    if (alerted.has(shift.id)) continue;

    // R4.9C.2: inserción atómica; si otro tick paralelo ya la creó, no se avisa de nuevo.
    const alert = await createShiftAlertIfAbsent({
      employeeId: shift.employeeId,
      workShiftId: shift.id,
      type: "POSIBLE_OLVIDO_SALIDA",
      actualAt: now,
      differenceMinutes: risk.minutesOpen,
    });
    if (alert) created += 1;
  }

  return { checked: openShifts.length, created };
}
