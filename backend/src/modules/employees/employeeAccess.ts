import type { Prisma } from "@prisma/client";
import type { Express } from "express";
import { roles } from "../../shared/security/roles";
import { argentinaCalendarDate, todayArgentinaDateKey } from "../../shared/datetime/argentinaTime";

/**
 * Única fuente del alcance de legajos por rol. Todos los módulos (Legajos,
 * Horas, Novedades, Pendientes, Documentos, Francos, Alertas, Cierres, …) la
 * combinan en su query; ninguno reimplementa el alcance.
 *
 * - Nivel 1 (RRHH): sin restricción.
 * - Nivel 2: legajos con un EmployeeAssignment TIME_RESPONSIBLE vigente
 *   asignado directamente a él.
 * - Nivel 3: hereda dinámicamente los legajos de cada Nivel 2 ACTIVO que lo
 *   supervisa (UserSupervisionAssignment); con varios Nivel 2 recibe la unión.
 *   Sus propias asignaciones directas no abren alcance: el Nivel 3 nunca es
 *   responsable directo. Mismo sentido de herencia que los grupos de turnos
 *   (shifts/shiftGroupAccess.ts). No copia asignaciones: un legajo agregado o
 *   quitado al Nivel 2 aparece o desaparece del alcance del Nivel 3.
 *
 * Se resuelve en una sola query (EXISTS anidados vía `some`), sin N+1 y sin
 * duplicados: el filtro es sobre Employee, así que un legajo asignado a dos
 * responsables aparece una vez.
 */
export function employeeAccessWhere(user: Express.AuthUser, reference: Date = new Date()): Prisma.EmployeeWhereInput {
  if (user.role === roles.rrhh) return {};

  if (user.role !== roles.supervision && user.role !== roles.cargaHoraria) return { id: "__NO_ACCESS__" };

  const dateKey = todayArgentinaDateKey(reference);
  if (user.role === roles.cargaHoraria && user.shiftGroupRestriction) {
    return restrictedCargaHorariaWhere(user.id, user.shiftGroupRestriction.supervisorUserIds, dateKey);
  }

  const responsible: Prisma.EmployeeAssignmentWhereInput = user.role === roles.supervision
    ? { userId: user.id }
    : {
        // El supervisor tiene que seguir siendo Nivel 2 y estar ACTIVO: una
        // relación desfasada nunca abre el alcance, y un Nivel 2 inactivo deja
        // de transmitir sus legajos (la relación se conserva y vuelve a valer
        // si se lo reactiva). Mismo criterio que los destinatarios de
        // notificaciones (employeeNotificationRecipients.ts).
        user: activeSupervisorOf(user.id),
      };

  return {
    assignments: {
      some: {
        type: "TIME_RESPONSIBLE",
        AND: [...timeResponsibleValidityConditions(dateKey), responsible],
      },
    },
  };
}

/**
 * Alcance de legajos para ADMINISTRAR una rotación del grupo `shiftGroupId`
 * (miembros vigentes y futuros, altas de personas todavía sin grupo).
 * Nivel 3 restringido: el legajo entra si su responsable de carga vigente es
 * un Nivel 2 ACTIVO que lo supervisa y que tiene ese mismo grupo, autorizado
 * también al Nivel 3 (el mismo supervisor ata legajo y grupo: nunca se cruzan
 * permisos). No exige pertenencia vigente al grupo: eso es lo que se administra.
 * Cualquier otro rol (y Nivel 3 sin restricción): `employeeAccessWhere`, sin cambios.
 * Carga de horas, legajos y novedades siguen usando sólo `employeeAccessWhere`.
 */
export function employeeRotationAccessWhere(user: Express.AuthUser, shiftGroupId: string, reference: Date = new Date()): Prisma.EmployeeWhereInput {
  if (user.role !== roles.cargaHoraria || !user.shiftGroupRestriction) return employeeAccessWhere(user, reference);
  return {
    assignments: {
      some: {
        type: "TIME_RESPONSIBLE",
        AND: [
          ...timeResponsibleValidityConditions(todayArgentinaDateKey(reference)),
          {
            user: {
              ...activeSupervisorOf(user.id),
              shiftGroupScopes: { some: { shiftGroupId, shiftGroup: { userScopes: { some: { userId: user.id } } } } },
            },
          },
        ],
      },
    },
  };
}

/** Nivel 2 ACTIVO que hoy supervisa a `supervisedUserId`: única definición (legajos y grupos). */
export function activeSupervisorOf(supervisedUserId: string): Prisma.UserWhereInput {
  return { role: roles.supervision, status: "ACTIVO", supervisionsAsSupervisor: { some: { supervisedUserId } } };
}

/**
 * Nivel 3 restringido por grupos de turnos (`User.shiftGroupScopeRestricted`):
 * un legajo entra sólo si, para un MISMO Nivel 2 ACTIVO que lo supervisa, ese
 * Nivel 2 es su responsable de carga vigente y el legajo pertenece hoy a un
 * grupo que tienen a la vez ese Nivel 2 y el Nivel 3. Nunca combina el legajo
 * de un supervisor con el grupo de otro. Sin grupo vigente (sin turno, o turno
 * sin grupo) = fuera. Misma clave raíz (`assignments`) que el caso general,
 * para que los módulos sigan combinándolo igual.
 */
function restrictedCargaHorariaWhere(userId: string, supervisorUserIds: readonly string[], dateKey: string): Prisma.EmployeeWhereInput {
  if (!supervisorUserIds.length) return { id: "__NO_ACCESS__" };
  return {
    assignments: {
      some: {
        type: "TIME_RESPONSIBLE",
        AND: [
          ...timeResponsibleValidityConditions(dateKey),
          { user: activeSupervisorOf(userId) },
          {
            OR: [...new Set(supervisorUserIds)].map((supervisorUserId) => ({
              userId: supervisorUserId,
              employee: employeeInShiftGroupOnDateWhere(
                { AND: [{ userScopes: { some: { userId: supervisorUserId } } }, { userScopes: { some: { userId } } }] },
                dateKey,
              ),
            })),
          },
        ],
      },
    },
  };
}

/**
 * Legajo que en `dateKey` pertenece a un grupo que cumple `group`: por un
 * turno fijo HABILITADO vigente o por una membresía de rotación vigente (mismas
 * vigencias inclusivas que usan los resolvers de turnos).
 */
function employeeInShiftGroupOnDateWhere(group: Prisma.ShiftGroupWhereInput, dateKey: string): Prisma.EmployeeWhereInput {
  const day = argentinaCalendarDate(dateKey);
  const current = { effectiveFrom: { lte: day }, OR: [{ effectiveTo: null }, { effectiveTo: { gte: day } }] };
  return {
    OR: [
      { shiftAssignments: { some: { ...current, status: "HABILITADO", shiftTemplate: { shiftGroup: group } } } },
      { shiftRotationMemberships: { some: { ...current, crew: { rotation: { shiftGroup: group } } } } },
    ],
  };
}

/**
 * Única definición de "EmployeeAssignment TIME_RESPONSIBLE vigente" en una
 * fecha calendario Argentina (`dateKey`, "YYYY-MM-DD"): estado nulo/ACTIVO/
 * Activo, `effectiveFrom` nulo o <= fecha y `effectiveTo` nulo o >= fecha
 * (ambos extremos inclusivos, columnas @db.Date). La usan el alcance de
 * legajos (arriba) y los destinatarios de notificaciones operativas
 * (workforce-management/employeeNotificationRecipients.ts); no copiarla.
 */
export function activeTimeResponsibleWhere(dateKey: string): Prisma.EmployeeAssignmentWhereInput {
  return { type: "TIME_RESPONSIBLE", AND: timeResponsibleValidityConditions(dateKey) };
}

/**
 * Legajos sin un responsable de carga efectivo: ningún TIME_RESPONSIBLE
 * vigente hoy asignado a un usuario Nivel 2 ACTIVO (filas sólo con nombre,
 * vencidas o de otro rol no cuentan). Se COMBINA con `AND` junto al alcance:
 * nunca con spread, porque la clave `assignments` pisaría la del alcance de
 * Nivel 2/3 y el conteo se volvería global.
 */
export function withoutEffectiveTimeResponsibleWhere(reference: Date = new Date()): Prisma.EmployeeWhereInput {
  return {
    assignments: {
      none: { ...activeTimeResponsibleWhere(todayArgentinaDateKey(reference)), user: { role: roles.supervision, status: "ACTIVO" } },
    },
  };
}

function timeResponsibleValidityConditions(dateKey: string): Prisma.EmployeeAssignmentWhereInput[] {
  const day = argentinaCalendarDate(dateKey);
  return [
    { OR: [{ status: null }, { status: "ACTIVO" }, { status: "Activo" }] },
    { OR: [{ effectiveFrom: null }, { effectiveFrom: { lte: day } }] },
    { OR: [{ effectiveTo: null }, { effectiveTo: { gte: day } }] },
  ];
}
