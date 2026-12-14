import type { Prisma } from "@prisma/client";
import { prisma, type PrismaTransactionClient } from "../../shared/prisma/client";
import { breakdownPrecedenceKey, breakdownPrecedenceSelect, countedBreakdownStatusWhere, prismaBreakdownPrecedenceView, resolveEffectiveBreakdowns } from "./workedTimeAccounting";

/**
 * Minutos ADDITIVE_TO_WORKED_TOTAL efectivos del período para los agregados
 * que no leen día por día (resumen de Carga de horas y KPI "Horas cargadas"
 * del dashboard). Mismo criterio de estado que antes (sin RECHAZADO) y la
 * misma precedencia manual que la contabilidad
 * (docs/decisions/MANUAL_BREAKDOWN_PRECEDENCE.md): agrupa por persona, fecha,
 * concepto, origen y jornada, y aplica la misma precedencia con punto de
 * corte. Dos consultas.
 */
export async function periodEffectiveAdditiveMinutes(
  period: string,
  employeeWhere: Prisma.EmployeeWhereInput,
  db: Pick<PrismaTransactionClient, "hourConceptBreakdown"> = prisma,
) {
  const where = {
    period,
    employee: employeeWhere,
    status: countedBreakdownStatusWhere,
    hourConcept: { workTreatment: "ADDITIVE_TO_WORKED_TOTAL" as const },
  };
  // Por jornada: el punto de corte de una corrección distingue jornadas
  // contempladas de jornadas posteriores. Los puntos de corte salen de las
  // filas MANUAL del mismo alcance (una consulta más; suelen ser pocas).
  const [groups, manualRows] = await Promise.all([
    db.hourConceptBreakdown.groupBy({
      by: ["employeeId", "date", "day", "hourConceptId", "source", "workShiftId"],
      where,
      _sum: { minutes: true },
    }),
    db.hourConceptBreakdown.findMany({ where: { ...where, source: "MANUAL" }, select: breakdownPrecedenceSelect }),
  ]);
  const coverageByKey = new Map(manualRows.map((row) => {
    const view = prismaBreakdownPrecedenceView(row);
    return [breakdownPrecedenceKey(view), view.coveredShiftIds ?? null] as const;
  }));
  return resolveEffectiveBreakdowns(groups, (group) => {
    const view = prismaBreakdownPrecedenceView({ ...group, manualCorrection: null });
    return group.source === "AUTOMATIC" ? view : { ...view, coveredShiftIds: coverageByKey.get(breakdownPrecedenceKey(view)) ?? null };
  }).effective.reduce((sum, group) => sum + (group._sum.minutes ?? 0), 0);
}
