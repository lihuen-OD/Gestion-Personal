import type { Prisma, RoleName } from "@prisma/client";
import type { Express } from "express";
import { roles } from "../../shared/security/roles";

/**
 * Permiso efectivo de los responsables de carga por concepto
 * (docs/decisions/HOUR_CONCEPT_RESPONSIBLES.md §3). Única definición.
 *
 * Es un eje independiente de `employeeAccessWhere`: no lo lee, no lo amplía y
 * NUNCA debe combinarse con OR en consultas de legajos, horas base, fichadas,
 * novedades o turnos. Sólo autoriza el concepto asignado.
 *
 * Sin caché: se evalúa en la consulta misma, así que una revocación, un cambio
 * de rol, estado, modo de carga o habilitación rige en la request siguiente.
 * Rol y estado se leen de la base y no sólo de `user`, que puede venir de la
 * caché breve de autenticación.
 */
export const RESPONSIBLE_ROLES: readonly RoleName[] = [roles.supervision, roles.cargaHoraria];

/** Conceptos que admiten responsables: adicionales, activos y con carga manual, sumen o no al total. */
export const responsibleConceptEligibility = {
  status: "ACTIVO",
  systemRole: null,
  loadMode: { in: ["MANUAL", "BOTH"] },
} satisfies Prisma.HourConceptWhereInput;

const NO_ACCESS = { id: "__NO_ACCESS__" };

type ResponsibleUser = Pick<Express.AuthUser, "id" | "role">;

/** Asignación propia (nunca heredada por supervisión) de un usuario que hoy sigue siendo Nivel 2 o 3 activo. */
function ownResponsibility(user: ResponsibleUser): Prisma.HourConceptResponsibleWhereInput {
  return { userId: user.id, user: { status: "ACTIVO", role: { in: [...RESPONSIBLE_ROLES] } } };
}

/** Conceptos de los que `user` es responsable hoy. */
export function responsibleConceptWhere(user: ResponsibleUser): Prisma.HourConceptWhereInput {
  if (!RESPONSIBLE_ROLES.includes(user.role)) return NO_ACCESS;
  return { ...responsibleConceptEligibility, responsibles: { some: ownResponsibility(user) } };
}

/** Empleados a los que `user` puede consultar y cargar SÓLO el concepto `hourConceptId`. */
export function responsibleEmployeeWhere(user: ResponsibleUser, hourConceptId: string): Prisma.EmployeeWhereInput {
  if (!RESPONSIBLE_ROLES.includes(user.role)) return NO_ACCESS;
  const own = { ...ownResponsibility(user), hourConceptId };
  return {
    status: "ACTIVO",
    hourConcepts: { some: { hourConceptId, hourConcept: responsibleConceptEligibility } },
    OR: [
      { hourConcepts: { some: { hourConceptId, hourConcept: { responsibles: { some: { ...own, coversAllEmployees: true } } } } } },
      { hourConceptResponsibles: { some: { responsible: { ...own, coversAllEmployees: false } } } },
    ],
  };
}
