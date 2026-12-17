import { Prisma } from "@prisma/client";
import type { Express } from "express";
import { roles } from "../../shared/security/roles";
import { todayArgentinaDateKey } from "../../shared/datetime/argentinaTime";
import { restrictedCargaHorariaEmployeeIdsSql } from "../employees/employeeAccess";

/**
 * Único criterio de autorización de las notificaciones YA GUARDADAS: listado,
 * total, "hay más", contador de la campana y marcado como leído.
 *
 * Sólo restringe al Nivel 3 restringido por grupos de turnos (R8): antes de
 * corregir los destinatarios (employeeNotificationRecipients.ts) heredaba los
 * avisos de TODOS los legajos de su Nivel 2, y esas filas siguen en la base
 * (no se borran).
 *
 * - Aviso general (sin `entityType`, o de un tipo que no es de legajo): visible.
 * - Aviso de legajo (`EMPLOYEE_NOTIFICATION_ENTITY_TYPES`): visible sólo con
 *   una referencia válida (`entityId` presente y entidad existente) cuyo
 *   legajo está HOY en su alcance. Si la autorización no se puede comprobar
 *   (sin `entityId`, entidad inexistente), no es visible.
 *
 * Cualquier otro usuario (Nivel 1, Nivel 2, Nivel 3 sin restricción):
 * `{ restricted: false }`, sin consultas extra; su listado no cambia.
 *
 * Sin ids precalculados: cada sentencia (página, total, "hay más", campana,
 * UPDATE de leído) abre con `notificationScopeCte`, que evalúa el alcance
 * VIGENTE en su propio instante (grupos, supervisiones, responsables, roles,
 * estados y pertenencia a grupos) con `restrictedCargaHorariaEmployeeIdsSql`,
 * la gemela SQL de la regla de `employeeAccessWhere`. Una revocación o una
 * fila insertada en cualquier momento se juzgan en la misma sentencia que
 * devuelve, cuenta o actualiza. El CTE se materializa una vez por sentencia y
 * lo acotan los legajos, no el historial.
 */

/** Tipos de entidad de un aviso que pertenecen a un legajo (los que llenan `employee` en el listado). */
export const EMPLOYEE_NOTIFICATION_ENTITY_TYPES = ["ShiftAlert", "WorkShift", "AttendanceInactivityIncident", "Employee"] as const;

export type RestrictedNotificationScope = { readonly restricted: true; readonly userId: string; readonly dateKey: string };
export type NotificationScope = { readonly restricted: false } | RestrictedNotificationScope;

export const UNRESTRICTED_NOTIFICATION_SCOPE: NotificationScope = Object.freeze({ restricted: false as const });

type ScopeUser = Pick<Express.AuthUser, "id" | "role" | "shiftGroupRestriction">;

/**
 * Decide el camino, sin consultas: restringido sólo para el Nivel 3 con
 * restricción por grupos (resuelta por la autenticación de este request).
 * No autoriza nada por sí solo: cada sentencia evalúa el alcance vigente.
 */
export function resolveNotificationScope(user: ScopeUser): NotificationScope {
  if (user.role !== roles.cargaHoraria || !user.shiftGroupRestriction) return UNRESTRICTED_NOTIFICATION_SCOPE;
  return { restricted: true, userId: user.id, dateKey: todayArgentinaDateKey() };
}

/** Prefijo de cada sentencia: el alcance vigente, materializado una vez por sentencia. */
export function notificationScopeCte(scope: RestrictedNotificationScope): Prisma.Sql {
  return Prisma.sql`WITH notification_scope AS MATERIALIZED (${restrictedCargaHorariaEmployeeIdsSql(scope.userId, scope.dateKey)})`;
}

/** Predicado de visibilidad sobre la fila `n` de "SystemNotification" (requiere `notificationScopeCte`). */
export function notificationVisibleSql(): Prisma.Sql {
  const inScope = (employeeId: Prisma.Sql) => Prisma.sql`${employeeId} IN (SELECT id FROM notification_scope)`;
  return Prisma.sql`(
    n."entityType" IS NULL
    OR n."entityType" NOT IN (${Prisma.join(EMPLOYEE_NOTIFICATION_ENTITY_TYPES)})
    OR (n."entityId" IS NOT NULL AND (
      (n."entityType" = 'Employee' AND ${inScope(Prisma.sql`n."entityId"`)})
      OR (n."entityType" = 'ShiftAlert' AND EXISTS (SELECT 1 FROM "ShiftAlert" e WHERE e.id = n."entityId" AND ${inScope(Prisma.sql`e."employeeId"`)}))
      OR (n."entityType" = 'WorkShift' AND EXISTS (SELECT 1 FROM "WorkShift" e WHERE e.id = n."entityId" AND ${inScope(Prisma.sql`e."employeeId"`)}))
      OR (n."entityType" = 'AttendanceInactivityIncident' AND EXISTS (SELECT 1 FROM "AttendanceInactivityIncident" e WHERE e.id = n."entityId" AND ${inScope(Prisma.sql`e."employeeId"`)}))
    ))
  )`;
}
