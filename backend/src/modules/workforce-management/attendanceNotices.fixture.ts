import type { Prisma, PrismaClient } from "@prisma/client";

/** Pruebas de integración: cada hecho avisado con su destinatario (una fila por persona e incidencia), sin importar cómo se agrupó. */
export async function attendanceNotices(db: Pick<PrismaClient, "systemNotificationIncident">, where: Prisma.SystemNotificationIncidentWhereInput = {}, recipientUserId?: string) {
  const rows = await db.systemNotificationIncident.findMany({
    where: { ...where, ...(recipientUserId ? { notification: { recipientUserId } } : {}) },
    include: { notification: { select: { recipientUserId: true, operationalDate: true } } },
    orderBy: { createdAt: "asc" },
  });
  return rows.map(({ notification, ...row }) => ({ ...row, ...notification }));
}
