import type { Prisma } from "@prisma/client";
import { prisma, type PrismaTransactionClient } from "../../shared/prisma/client";
import { countedBreakdownStatusWhere, prismaBreakdownPrecedenceView, resolveEffectiveBreakdowns } from "./workedTimeAccounting";

/**
 * Minutos ADDITIVE_TO_WORKED_TOTAL efectivos del período para los agregados
 * que no leen día por día (resumen de Carga de horas y KPI "Horas cargadas"
 * del dashboard). Mismo criterio de estado que antes (sin RECHAZADO) y la
 * misma precedencia manual que la contabilidad
 * (docs/decisions/MANUAL_BREAKDOWN_PRECEDENCE.md): agrupa por persona, fecha,
 * concepto y origen, y una corrección MANUAL desplaza a los AUTOMATIC de su
 * clave. Una consulta; los grupos son a lo sumo persona × día × concepto × 2.
 */
export async function periodEffectiveAdditiveMinutes(
  period: string,
  employeeWhere: Prisma.EmployeeWhereInput,
  db: Pick<PrismaTransactionClient, "hourConceptBreakdown"> = prisma,
) {
  const groups = await db.hourConceptBreakdown.groupBy({
    by: ["employeeId", "date", "day", "hourConceptId", "source"],
    where: {
      period,
      employee: employeeWhere,
      status: countedBreakdownStatusWhere,
      hourConcept: { workTreatment: "ADDITIVE_TO_WORKED_TOTAL" },
    },
    _sum: { minutes: true },
  });
  return resolveEffectiveBreakdowns(groups, prismaBreakdownPrecedenceView).effective
    .reduce((sum, group) => sum + (group._sum.minutes ?? 0), 0);
}
