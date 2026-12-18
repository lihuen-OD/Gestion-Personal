import { Prisma } from "@prisma/client";
import { auditService, clearAuditDerivedCaches, type AuditContext } from "../audit/audit.service";
import { AppError } from "../../shared/errors/AppError";
import { formatEmployeeReference } from "../../shared/audit/employeeReference";
import type { PrismaTransactionClient } from "../../shared/prisma/client";
import { RESPONSIBLE_ROLES } from "./hourConceptResponsibility";
import { hourConceptResponsiblesRepository as repository, type ResponsibleRow } from "./hourConceptResponsibles.repository";
import type { ListHourConceptResponsiblesQuery, ListResponsibleCandidatesQuery, SaveHourConceptResponsibleInput } from "./hourConceptResponsibles.schemas";

const ENTITY = "HourConceptResponsible";
const MAX_LISTED_EMPLOYEES = 10;

const person = (user: { name: string; email: string }) => `${user.name} (${user.email})`;

const toSummary = (row: Pick<ResponsibleRow, "user" | "coversAllEmployees" | "updatedAt">, employeeCount: number) =>
  ({ user: row.user, coversAllEmployees: row.coversAllEmployees, employeeCount, updatedAt: row.updatedAt });

const toMeta = ({ page, take }: { page: number; take: number }, total: number) => ({ total, page, pageSize: take, hasMore: page * take < total });

async function assertConceptExists(hourConceptId: string) {
  if (!await repository.findConcept(hourConceptId)) throw new AppError("Hour concept not found", 404, "HOUR_CONCEPT_NOT_FOUND");
}

const responsibleNotFound = () => new AppError("El usuario no es responsable de este concepto.", 404, "HOUR_CONCEPT_RESPONSIBLE_NOT_FOUND");

function snapshot(row: ResponsibleRow) {
  return {
    hourConcept: row.hourConcept,
    user: { id: row.user.id, name: row.user.name, email: row.user.email },
    coversAllEmployees: row.coversAllEmployees,
    employees: row.employees.map(({ employeeId, employee }) => ({ id: employeeId, name: formatEmployeeReference(employee) })),
  } as Prisma.InputJsonValue;
}

function describeEmployees(rows: ResponsibleRow["employees"]) {
  const names = rows.slice(0, MAX_LISTED_EMPLOYEES).map((row) => formatEmployeeReference(row.employee)).join("; ");
  return rows.length > MAX_LISTED_EMPLOYEES ? `${names} y ${rows.length - MAX_LISTED_EMPLOYEES} más` : names;
}

const describeScope = (row: ResponsibleRow) => row.coversAllEmployees ? "todos los empleados habilitados" : describeEmployees(row.employees);

function describeUpdate(before: ResponsibleRow, after: ResponsibleRow) {
  if (before.coversAllEmployees || after.coversAllEmployees) return `el alcance pasó de ${describeScope(before)} a ${describeScope(after)}`;
  const had = new Set(before.employees.map((row) => row.employeeId));
  const has = new Set(after.employees.map((row) => row.employeeId));
  const added = after.employees.filter((row) => !had.has(row.employeeId));
  const removed = before.employees.filter((row) => !has.has(row.employeeId));
  return [added.length ? `se agregó a ${describeEmployees(added)}` : "", removed.length ? `se quitó a ${describeEmployees(removed)}` : ""].filter(Boolean).join("; ");
}

const stale = () => new AppError("Esta asignación fue modificada mientras la estabas editando. Volvé a abrirla para consultar los datos actualizados.", 409, "HOUR_CONCEPT_RESPONSIBLE_STALE");

async function revokeWithin(tx: PrismaTransactionClient, row: ResponsibleRow, audit: AuditContext | undefined, reason = "") {
  await repository.remove(tx, [row.id]);
  await auditService.registerWithin(tx, {
    ...audit,
    action: "DELETE",
    entity: ENTITY,
    entityId: row.id,
    description: `Se revocó a ${person(row.user)} como responsable de carga de ${row.hourConcept.name}.${reason ? ` ${reason}` : ""}`,
    before: snapshot(row),
  });
}

/** Administración (sólo Nivel 1) de docs/decisions/HOUR_CONCEPT_RESPONSIBLES.md. */
export const hourConceptResponsiblesService = {
  async list(hourConceptId: string, query: ListHourConceptResponsiblesQuery) {
    await assertConceptExists(hourConceptId);
    const [rows, total] = await repository.list(hourConceptId, query);
    return { data: rows.map((row) => toSummary(row, row._count.employees)), meta: toMeta(query, total) };
  },

  /** Con los empleados específicos y la versión que corresponde a ellos: lo que necesita el editor. */
  async detail(hourConceptId: string, userId: string) {
    const row = await repository.findDetail(hourConceptId, userId);
    if (!row) throw responsibleNotFound();
    return { ...toSummary(row, row.employees.length), employees: row.employees.map(({ employeeId, employee }) => ({ id: employeeId, ...employee })) };
  },

  async listCandidates(hourConceptId: string, query: ListResponsibleCandidatesQuery) {
    await assertConceptExists(hourConceptId);
    const [users, total] = await repository.listCandidates(hourConceptId, query);
    return { data: users, meta: toMeta(query, total) };
  },

  async save(hourConceptId: string, userId: string, input: SaveHourConceptResponsibleInput, audit?: AuditContext) {
    const employeeIds = [...new Set(input.employeeIds)];
    const result = await repository.transaction(async (tx) => {
      const user = await repository.lockUser(tx, userId);
      if (!user) throw new AppError("User not found", 404, "USER_NOT_FOUND");
      const concept = await repository.lockConcept(tx, hourConceptId);
      if (!concept) throw new AppError("Hour concept not found", 404, "HOUR_CONCEPT_NOT_FOUND");
      if (!RESPONSIBLE_ROLES.includes(user.role)) {
        throw new AppError("Sólo un usuario de Nivel 2 o Nivel 3 puede ser responsable de un concepto.", 409, "HOUR_CONCEPT_RESPONSIBLE_ROLE_NOT_ALLOWED");
      }
      if (user.status !== "ACTIVO") throw new AppError("El usuario está inactivo.", 409, "HOUR_CONCEPT_RESPONSIBLE_USER_INACTIVE");
      if (concept.systemRole !== null || concept.status !== "ACTIVO" || (concept.loadMode !== "MANUAL" && concept.loadMode !== "BOTH")) {
        throw new AppError("Sólo se asignan responsables a conceptos adicionales activos que admiten carga manual.", 409, "HOUR_CONCEPT_RESPONSIBLE_NOT_ALLOWED");
      }

      // Las habilitaciones se bloquean antes que la asignación, igual que la
      // limpieza: si una estaba en curso, acá ya se ve la versión que dejó.
      const enabled = new Map((employeeIds.length ? await repository.lockEnabledEmployees(tx, hourConceptId, employeeIds) : []).map((row) => [row.id, row.status]));
      const current = await repository.find(tx, hourConceptId, userId);
      if ((current?.updatedAt.getTime() ?? null) !== (input.expectedUpdatedAt === null ? null : Date.parse(input.expectedUpdatedAt))) throw stale();

      const held = new Set(current?.employees.map((row) => row.employeeId));
      const added = employeeIds.filter((id) => !held.has(id));
      const removed = [...held].filter((id) => !employeeIds.includes(id));
      if (employeeIds.length) {
        if (employeeIds.some((id) => !enabled.has(id))) {
          throw new AppError("Alguno de los empleados elegidos no tiene este concepto habilitado. Actualizá la pantalla y revisá la selección.", 409, "HOUR_CONCEPT_NOT_ENABLED");
        }
        // Un legajo ya asignado que pasó a inactivo se conserva (sin efecto); no se suman inactivos nuevos.
        if (added.some((id) => enabled.get(id) !== "ACTIVO")) throw new AppError("No se pueden asignar empleados inactivos.", 409, "EMPLOYEE_INACTIVE");
      }
      if (current && current.coversAllEmployees === input.coversAllEmployees && !added.length && !removed.length) return current;

      const actorUserId = audit?.userId ?? null;
      const saved = current
        ? await repository.update(tx, current.id, { coversAllEmployees: input.coversAllEmployees, added, removed, actorUserId })
        : await repository.create(tx, { hourConceptId, userId, coversAllEmployees: input.coversAllEmployees, employeeIds, actorUserId });
      await auditService.registerWithin(tx, {
        ...audit,
        action: current ? "UPDATE" : "CREATE",
        entity: ENTITY,
        entityId: saved.id,
        description: current
          ? `Responsable de carga de ${concept.name}, ${person(user)}: ${describeUpdate(current, saved)}.`
          : `Se asignó a ${person(user)} como responsable de carga de ${concept.name} para ${describeScope(saved)}.`,
        ...(current ? { before: snapshot(current) } : {}),
        after: snapshot(saved),
      });
      return saved;
    });
    clearAuditDerivedCaches();
    return toSummary(result, result.employees.length);
  },

  // Revocar nunca se bloquea: vale con el concepto o el usuario inactivos y
  // gana sobre una edición en curso (que después recibe 409).
  async revoke(hourConceptId: string, userId: string, audit?: AuditContext) {
    await repository.transaction(async (tx) => {
      await repository.lockUser(tx, userId);
      const current = await repository.find(tx, hourConceptId, userId);
      if (!current) throw responsibleNotFound();
      await revokeWithin(tx, current, audit);
    });
    clearAuditDerivedCaches();
    return { revoked: true };
  },

  /**
   * Limpieza al quitar la habilitación de un legajo, en la misma transacción y
   * DESPUÉS de borrar la habilitación: borra sus asignaciones específicas para
   * que no revivan si se lo rehabilita. El modo «todos» no se toca.
   */
  async removeEmployeeWithin(tx: PrismaTransactionClient, employeeId: string, hourConceptId: Prisma.StringFilter | string, audit?: AuditContext) {
    const candidates = await repository.findSpecificByEmployee(tx, employeeId, hourConceptId);
    if (!candidates.length) return;
    // Se relee con las asignaciones retenidas: alguna pudo revocarse en la espera.
    await repository.lockResponsibles(tx, candidates.map((row) => row.responsibleId));
    const rows = await repository.findSpecificByEmployee(tx, employeeId, hourConceptId);
    await repository.removeSpecific(tx, employeeId, rows.map((row) => row.responsibleId), audit?.userId ?? null);
    for (const row of rows) {
      const name = formatEmployeeReference(row.employee);
      await auditService.registerWithin(tx, {
        ...audit,
        action: "UPDATE",
        entity: ENTITY,
        entityId: row.responsibleId,
        description: `Responsable de carga de ${row.responsible.hourConcept.name}, ${person(row.responsible.user)}: se quitó a ${name} porque ya no tiene el concepto habilitado.`,
        before: { employee: { id: employeeId, name } },
      });
    }
  },

  /** Limpieza al pasar un usuario a un rol que no admite responsabilidades (con su fila ya bloqueada). */
  async removeUserWithin(tx: PrismaTransactionClient, userId: string, audit?: AuditContext) {
    for (const row of await repository.findByUser(tx, userId)) {
      await revokeWithin(tx, row, audit, "El usuario dejó de ser Nivel 2 o Nivel 3.");
    }
  },
};
