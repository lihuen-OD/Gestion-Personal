import { Prisma, type SystemNotification, type SystemNotificationIncident } from "@prisma/client";
import type { Express } from "express";
import { argentinaCalendarDate, calendarDateKey } from "../../shared/datetime/argentinaTime";
import { prisma, type PrismaTransactionClient } from "../../shared/prisma/client";
import { employeeAccessWhere } from "../employees/employeeAccess";
import { flexibleAttendanceDateKey } from "../shifts/flexibleShiftPolicy";
import { shiftTemplateLikeSelect } from "../shifts/shiftTemplateRef.types";
import { effectiveShiftTemplate } from "../shifts/templateRulesSnapshot";
import { workShiftOperationalDateKey } from "../shifts/workShiftEvaluation.service";
import { calendarDayEventAt } from "./notificationListing";

/**
 * Notificación agrupada de asistencia (docs/decisions/SMART_ATTENDANCE_NOTIFICATIONS.md):
 * a lo sumo UNA fila de SystemNotification por destinatario, legajo y jornada
 * operativa, con sus hechos en SystemNotificationIncident. Agrupar no decide
 * qué se avisa ni cuándo: eso sigue siendo de cada productor.
 */
export const ATTENDANCE_GROUP_TYPE = "ASISTENCIA_JORNADA";
/** El legajo va en entityType/entityId: visibilidad y enriquecimiento no necesitan un caso nuevo. */
const GROUP_ENTITY_TYPE = "Employee";
const GROUP_TITLE = "Novedades de asistencia";
const GROUP_MESSAGE = "Revisá las incidencias registradas en esta jornada.";

/** A qué jornada pertenece el hecho: una fecha ya resuelta por el productor o la jornada del fichador. */
export type AttendanceJourney = { employeeId: string; operationalDateKey: string } | { employeeId: string; workShiftId: string };

export type AttendanceIncidentInput = {
  type: string;
  title: string;
  message: string;
  entityType: string;
  entityId: string;
  eventAt: Date;
  link?: string;
  priority?: string;
  /** El hecho había quedado resuelto y volvió a abrirse: cuenta como actividad nueva. */
  reactivated?: boolean;
};

export type AttendanceNotificationDb = Pick<PrismaTransactionClient, "systemNotification" | "systemNotificationIncident" | "workShift" | "workShiftAttendanceDate" | "$queryRaw" | "$executeRaw">;

/**
 * Fecha operativa de la jornada: la noche 23:00–07:00 del 29 es del 29 aunque el
 * hecho ocurra el 30. Si la gobierna la evaluación flexible, la fecha fijada
 * (workShiftAttendanceDate.ts), la misma que usa la evaluación diferida. Si no,
 * la regla de francos y horas manuales (`workShiftOperationalDateKey`) con el
 * turno congelado al ingresar.
 */
async function resolveOperationalDateKey(journey: AttendanceJourney, db: AttendanceNotificationDb): Promise<string> {
  if ("operationalDateKey" in journey) return journey.operationalDateKey;
  const shift = await db.workShift.findUniqueOrThrow({
    where: { id: journey.workShiftId },
    select: { startAt: true, scheduledStartAt: true, shiftTemplateId: true, templateRulesSnapshot: true, shiftTemplate: { select: shiftTemplateLikeSelect } },
  });
  const flexible = await flexibleAttendanceDateKey(journey.employeeId, { id: journey.workShiftId, startAt: shift.startAt }, db);
  if (flexible) return flexible;
  return workShiftOperationalDateKey(shift.startAt, effectiveShiftTemplate(shift, shift.shiftTemplate), shift.scheduledStartAt);
}

/**
 * Registra un hecho en la notificación de la jornada de cada destinatario.
 * Idempotente y seguro en paralelo: las restricciones únicas evitan duplicados
 * y las filas se bloquean en orden de id antes de tocarlas (sin deadlocks entre
 * hechos simultáneos de la misma jornada). Sólo un hecho nuevo (o reabierto)
 * la vuelve no leída, la sube en el orden y aumenta `revision`.
 */
export async function recordAttendanceIncident(userIds: string[], journey: AttendanceJourney, incident: AttendanceIncidentInput, db?: AttendanceNotificationDb): Promise<void> {
  const recipients = [...new Set(userIds.filter(Boolean))].sort();
  if (!recipients.length) return;
  if (!db) return prisma.$transaction((tx) => recordAttendanceIncident(recipients, journey, incident, tx));

  const { reactivated = false, ...fact } = incident;
  const operationalDateKey = await resolveOperationalDateKey(journey, db);
  const operationalDate = argentinaCalendarDate(operationalDateKey);
  await db.systemNotification.createMany({
    data: recipients.map((recipientUserId) => ({
      recipientUserId,
      type: ATTENDANCE_GROUP_TYPE,
      title: GROUP_TITLE,
      message: GROUP_MESSAGE,
      priority: fact.priority,
      entityType: GROUP_ENTITY_TYPE,
      entityId: journey.employeeId,
      operationalDate,
      eventAt: calendarDayEventAt(operationalDateKey),
      // 0 hasta agregar su primer hecho, unas líneas más abajo.
      revision: 0,
    })),
    skipDuplicates: true,
  });
  const groups = await db.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM "SystemNotification"
    WHERE "recipientUserId" IN (${Prisma.join(recipients)}) AND "entityType" = ${GROUP_ENTITY_TYPE} AND "entityId" = ${journey.employeeId}
      AND "operationalDate" = ${operationalDateKey}::date
    ORDER BY id FOR UPDATE`;
  const groupIds = groups.map((group) => group.id);

  const added = await db.systemNotificationIncident.createManyAndReturn({
    data: groupIds.map((notificationId) => ({ notificationId, ...fact })),
    skipDuplicates: true,
    select: { notificationId: true },
  });
  if (added.length < groupIds.length) {
    // El hecho ya estaba avisado: sólo se corrige su texto. `eventAt` queda como nació.
    const { title, message, link, priority } = fact;
    await db.systemNotificationIncident.updateMany({
      where: {
        notificationId: { in: groupIds },
        entityType: fact.entityType,
        entityId: fact.entityId,
        OR: [{ title: { not: title } }, { message: { not: message } }],
      },
      data: { title, message, link, priority },
    });
  }
  const active = reactivated ? groupIds : added.map((row) => row.notificationId);
  if (!active.length) return;
  await db.systemNotification.updateMany({
    where: { id: { in: active } },
    data: { status: "NO_LEIDA", readAt: null, lastActivityAt: new Date(), revision: { increment: 1 } },
  });
}

/** Estado actual de un hecho, leído de su entidad de origen (nunca copiado). */
export type AttendanceIncidentState = {
  kind: string;
  status: "PENDIENTE" | "RESUELTA" | "DESCARTADA";
  severity: string | null;
  differenceMinutes: number | null;
  resolvedAt: Date | null;
  resolutionNote: string | null;
};

export type AttendanceIncidentView = Pick<SystemNotificationIncident, "id" | "type" | "priority" | "title" | "message" | "entityType" | "link" | "eventAt"> & { state: AttendanceIncidentState | null };

type StateSource = Omit<AttendanceIncidentState, "kind">;
type AlertStateRow = { type: string } & StateSource;
type ReviewRow = { status: string; reviewStatus: AttendanceIncidentState["status"]; reviewedAt: Date | null; reviewNote: string | null };

const alertState = ({ type, status, severity, differenceMinutes, resolvedAt, resolutionNote }: AlertStateRow): AttendanceIncidentState => ({ kind: type, status, severity, differenceMinutes, resolvedAt, resolutionNote });
const reviewState = (kind: string, status: AttendanceIncidentState["status"], row: Pick<ReviewRow, "reviewedAt" | "reviewNote">): AttendanceIncidentState => ({ kind, status, severity: null, differenceMinutes: null, resolvedAt: row.reviewedAt, resolutionNote: row.reviewNote });
/** Falta de salida: deja de estar pendiente al revisarla o al completar la jornada. */
const missingExitStatus = (shift: Pick<ReviewRow, "status" | "reviewStatus">) => (shift.reviewStatus === "PENDIENTE" && shift.status !== "FALTA_SALIDA" ? "RESUELTA" : shift.reviewStatus);

/**
 * Hechos de las notificaciones agrupadas de la página, en orden de ocurrencia,
 * con su estado vigente. Para quien no tiene restricción por grupos
 * (el Nivel 3 restringido usa `visibleContentJoinsSql`): sólo de
 * avisos propios, y el estado sólo si el legajo sigue en su alcance; el aviso
 * que ya recibió no cambia. Se lee DESPUÉS de las filas: puede traer un hecho
 * más nuevo que `revision`, nunca uno menos.
 */
export async function loadAttendanceIncidents(notifications: ReadonlyArray<Pick<SystemNotification, "id" | "operationalDate">>, user: Express.AuthUser): Promise<Map<string, AttendanceIncidentView[]>> {
  const groupIds = notifications.filter((item) => item.operationalDate).map((item) => item.id);
  const result = new Map<string, AttendanceIncidentView[]>(groupIds.map((id) => [id, []]));
  if (!groupIds.length) return result;
  const rows = await prisma.systemNotificationIncident.findMany({ where: { notificationId: { in: groupIds }, notification: { recipientUserId: user.id } }, orderBy: [{ eventAt: "asc" }, { createdAt: "asc" }, { id: "asc" }] });
  const idsOf = (entityType: string) => [...new Set(rows.filter((row) => row.entityType === entityType).map((row) => row.entityId))];
  const employee = employeeAccessWhere(user);
  const [alertIds, shiftIds, inactivityIds] = [idsOf("ShiftAlert"), idsOf("WorkShift"), idsOf("AttendanceInactivityIncident")];
  const [alerts, shifts, inactivity] = await Promise.all([
    alertIds.length ? prisma.shiftAlert.findMany({ where: { id: { in: alertIds }, employee }, select: { id: true, type: true, status: true, severity: true, differenceMinutes: true, resolvedAt: true, resolutionNote: true } }) : [],
    shiftIds.length ? prisma.workShift.findMany({ where: { id: { in: shiftIds }, employee }, select: { id: true, status: true, reviewStatus: true, reviewedAt: true, reviewNote: true } }) : [],
    inactivityIds.length ? prisma.attendanceInactivityIncident.findMany({ where: { id: { in: inactivityIds }, employee }, select: { id: true, status: true, reviewedAt: true, reviewNote: true } }) : [],
  ]);
  const states = new Map<string, (kind: string) => AttendanceIncidentState>();
  for (const alert of alerts) states.set(`ShiftAlert|${alert.id}`, () => alertState(alert));
  for (const shift of shifts) states.set(`WorkShift|${shift.id}`, (kind) => reviewState(kind, missingExitStatus(shift), shift));
  for (const incident of inactivity) states.set(`AttendanceInactivityIncident|${incident.id}`, (kind) => reviewState(kind, incident.status, incident));
  for (const { id, notificationId, type, priority, title, message, entityType, entityId, link, eventAt } of rows) {
    result.get(notificationId)!.push({ id, type, priority, title, message, entityType, link, eventAt, state: states.get(`${entityType}|${entityId}`)?.(type) ?? null });
  }
  return result;
}

export type NotificationEmployee = { id: string; legajo: string; firstName: string; lastName: string };
export type NotificationContent = { employee: NotificationEmployee | undefined; incidents: AttendanceIncidentView[] };

/** Columnas de `visibleContentColumnsSql`: el legajo del aviso y, por fila, una de sus incidencias con su estado. */
export type NotificationContentRow = {
  employeeId: string | null; legajo: string; firstName: string; lastName: string;
  incidentId: string | null; incidentType: string; incidentPriority: string; incidentTitle: string; incidentMessage: string; incidentEntityType: string; incidentLink: string | null; incidentEventAt: Date;
  alertType: string | null; alertStatus: AttendanceIncidentState["status"]; severity: string | null; differenceMinutes: number | null; resolvedAt: Date | null; resolutionNote: string | null;
  shiftStatus: string | null; shiftReviewStatus: AttendanceIncidentState["status"]; shiftReviewedAt: Date | null; shiftReviewNote: string | null;
  inactivityStatus: AttendanceIncidentState["status"] | null; inactivityReviewedAt: Date | null; inactivityReviewNote: string | null;
};

/*
 * Todo lo que el listado agrega a las filas de un Nivel 3 restringido (legajo,
 * incidencias y su estado), para unir DENTRO de la sentencia que autoriza la
 * página: `p` es una fila ya autorizada por `notificationVisibleSql` y
 * `notification_scope`, el alcance de esa misma sentencia. Nunca en una consulta
 * aparte sólo con los ids.
 */
export const visibleContentColumnsSql = Prisma.sql`
  emp.id AS "employeeId", emp.legajo, emp."firstName", emp."lastName",
  i.id AS "incidentId", i.type AS "incidentType", i.priority AS "incidentPriority", i.title AS "incidentTitle", i.message AS "incidentMessage", i."entityType" AS "incidentEntityType", i.link AS "incidentLink", i."eventAt" AS "incidentEventAt",
  a.type::text AS "alertType", a.status::text AS "alertStatus", a.severity::text AS severity, a."differenceMinutes", a."resolvedAt", a."resolutionNote",
  w.status::text AS "shiftStatus", w."reviewStatus"::text AS "shiftReviewStatus", w."reviewedAt" AS "shiftReviewedAt", w."reviewNote" AS "shiftReviewNote",
  x.status::text AS "inactivityStatus", x."reviewedAt" AS "inactivityReviewedAt", x."reviewNote" AS "inactivityReviewNote"`;
export const visibleContentJoinsSql = Prisma.sql`
  LEFT JOIN "Employee" emp ON emp.id = CASE p."entityType"
    WHEN 'Employee' THEN p."entityId"
    WHEN 'ShiftAlert' THEN (SELECT e."employeeId" FROM "ShiftAlert" e WHERE e.id = p."entityId")
    WHEN 'WorkShift' THEN (SELECT e."employeeId" FROM "WorkShift" e WHERE e.id = p."entityId")
    WHEN 'AttendanceInactivityIncident' THEN (SELECT e."employeeId" FROM "AttendanceInactivityIncident" e WHERE e.id = p."entityId")
  END
  LEFT JOIN "SystemNotificationIncident" i ON i."notificationId" = p.id
  LEFT JOIN "ShiftAlert" a ON i."entityType" = 'ShiftAlert' AND a.id = i."entityId" AND a."employeeId" IN (SELECT id FROM notification_scope)
  LEFT JOIN "WorkShift" w ON i."entityType" = 'WorkShift' AND w.id = i."entityId" AND w."employeeId" IN (SELECT id FROM notification_scope)
  LEFT JOIN "AttendanceInactivityIncident" x ON i."entityType" = 'AttendanceInactivityIncident' AND x.id = i."entityId" AND x."employeeId" IN (SELECT id FROM notification_scope)`;
export const VISIBLE_CONTENT_ORDER_SQL = Prisma.sql`i."eventAt", i."createdAt", i.id`;

/** Contenido de cada aviso, por id. `rows`: en orden de ocurrencia dentro de cada uno. */
export function collectNotificationContent(rows: ReadonlyArray<NotificationContentRow & { id: string }>): Map<string, NotificationContent> {
  const result = new Map<string, NotificationContent>();
  for (const row of rows) {
    const { employeeId, legajo, firstName, lastName } = row;
    const content = result.get(row.id) ?? { employee: employeeId ? { id: employeeId, legajo, firstName, lastName } : undefined, incidents: [] };
    result.set(row.id, content);
    if (!row.incidentId) continue;
    const type = row.incidentType;
    const state = row.alertType !== null ? alertState({ ...row, type: row.alertType, status: row.alertStatus })
      : row.shiftStatus !== null ? reviewState(type, missingExitStatus({ status: row.shiftStatus, reviewStatus: row.shiftReviewStatus }), { reviewedAt: row.shiftReviewedAt, reviewNote: row.shiftReviewNote })
      : row.inactivityStatus !== null ? reviewState(type, row.inactivityStatus, { reviewedAt: row.inactivityReviewedAt, reviewNote: row.inactivityReviewNote })
      : null;
    content.incidents.push({ id: row.incidentId, type, priority: row.incidentPriority, title: row.incidentTitle, message: row.incidentMessage, entityType: row.incidentEntityType, link: row.incidentLink, eventAt: row.incidentEventAt, state });
  }
  return result;
}

/** Jornada "AAAA-MM-DD" de una notificación agrupada; null en los avisos individuales. */
export const notificationJourneyDateKey = (item: Pick<SystemNotification, "operationalDate">) => (item.operationalDate ? calendarDateKey(item.operationalDate) : null);
