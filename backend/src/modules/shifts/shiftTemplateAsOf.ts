/**
 * Reglas de una plantilla vigentes en una fecha pasada
 * (docs/decisions/SMART_ATTENDANCE_NOTIFICATIONS.md §B.2). Un cambio de horario,
 * de estado o de grupo rige desde el día siguiente (`ShiftTemplateVersion`): la
 * jornada que ya había empezado se interpreta con lo que regía en su fecha.
 */
import { argentinaCalendarDate } from "../../shared/datetime/argentinaTime";
import { prisma, type PrismaTransactionClient } from "../../shared/prisma/client";

/** Superpone los campos versionados que `template` ya tiene; sin versión para la fecha, la devuelve igual. */
export type TemplateAsOf = <T extends { id: string }>(template: T) => T;

/** null = ninguna plantilla cambió después de `dateKey`: lo actual es lo que regía (el caso normal, una consulta vacía). */
export async function loadTemplatesAsOf(dateKey: string, db: Pick<PrismaTransactionClient, "shiftTemplateVersion"> = prisma): Promise<TemplateAsOf | null> {
  const date = argentinaCalendarDate(dateKey);
  const changed = await db.shiftTemplateVersion.findMany({ where: { validFrom: { gt: date } }, select: { templateId: true }, distinct: ["templateId"] });
  if (!changed.length) return null;
  const versions = await db.shiftTemplateVersion.findMany({
    where: { templateId: { in: changed.map((row) => row.templateId) }, validFrom: { lte: date } },
    orderBy: { validFrom: "asc" },
  });
  const current = new Map(versions.map(({ templateId, validFrom: _validFrom, ...rules }) => [templateId, rules]));
  if (!current.size) return null;
  return (template) => {
    const rules = current.get(template.id);
    if (!rules) return template;
    return { ...template, ...Object.fromEntries(Object.entries(rules).filter(([key]) => key in template)) };
  };
}
