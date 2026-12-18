import { Prisma } from "@prisma/client";
import { prisma, type PrismaTransactionClient } from "../../shared/prisma/client";
import { employeeReferenceSelect } from "../../shared/audit/employeeReference";
import { RESPONSIBLE_ROLES } from "./hourConceptResponsibility";
import type { ListHourConceptResponsiblesQuery, ListResponsibleCandidatesQuery } from "./hourConceptResponsibles.schemas";

const responsibleSelect = {
  id: true,
  hourConceptId: true,
  coversAllEmployees: true,
  createdAt: true,
  updatedAt: true,
  hourConcept: { select: { code: true, name: true } },
  user: { select: { id: true, name: true, email: true, role: true, status: true } },
  employees: {
    select: { employeeId: true, employee: { select: { ...employeeReferenceSelect, status: true } } },
    orderBy: [{ employee: { lastName: "asc" } }, { employee: { firstName: "asc" } }, { employeeId: "asc" }],
  },
} satisfies Prisma.HourConceptResponsibleSelect;

// Fila del listado: del alcance, sólo la cantidad. Los empleados se piden al editar.
const responsibleSummarySelect = {
  coversAllEmployees: true,
  updatedAt: true,
  user: { select: { id: true, name: true, email: true, role: true, status: true } },
  _count: { select: { employees: true } },
} satisfies Prisma.HourConceptResponsibleSelect;

const pageOf = ({ page, take }: { page: number; take: number }) => ({ skip: (page - 1) * take, take });

/** Usuarios que hoy podrían sumarse como responsables del concepto. */
function candidateWhere(hourConceptId: string, search: string | undefined): Prisma.UserWhereInput {
  const words = search?.split(/\s+/).filter(Boolean) ?? [];
  return {
    status: "ACTIVO",
    role: { in: [...RESPONSIBLE_ROLES] },
    hourConceptResponsibilities: { none: { hourConceptId } },
    AND: words.map((word) => ({ OR: [{ name: { contains: word, mode: "insensitive" } }, { email: { contains: word, mode: "insensitive" } }] })),
  };
}

export type ResponsibleRow = Prisma.HourConceptResponsibleGetPayload<{ select: typeof responsibleSelect }>;

/**
 * Orden de bloqueo único, siempre dentro de una transacción ReadCommitted:
 * usuario → concepto → habilitaciones → filas de responsables. Así una
 * asignación nunca se cruza con un cambio de rol, la edición o eliminación del
 * concepto ni la quita de una habilitación: el segundo espera y ve el resultado.
 */
export const hourConceptResponsiblesRepository = {
  transaction<T>(operation: (tx: PrismaTransactionClient) => Promise<T>) {
    return prisma.$transaction(operation, { timeout: 15_000, isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
  },

  findConcept(id: string) {
    return prisma.hourConcept.findUnique({ where: { id }, select: { id: true } });
  },

  list(hourConceptId: string, query: ListHourConceptResponsiblesQuery) {
    return Promise.all([
      prisma.hourConceptResponsible.findMany({ where: { hourConceptId }, select: responsibleSummarySelect, orderBy: [{ user: { name: "asc" } }, { id: "asc" }], ...pageOf(query) }),
      prisma.hourConceptResponsible.count({ where: { hourConceptId } }),
    ]);
  },

  findDetail(hourConceptId: string, userId: string) {
    return prisma.hourConceptResponsible.findUnique({ where: { hourConceptId_userId: { hourConceptId, userId } }, select: responsibleSelect });
  },

  listCandidates(hourConceptId: string, query: ListResponsibleCandidatesQuery) {
    const where = candidateWhere(hourConceptId, query.search);
    return Promise.all([
      prisma.user.findMany({ where, select: { id: true, name: true, email: true, role: true }, orderBy: [{ name: "asc" }, { id: "asc" }], ...pageOf(query) }),
      prisma.user.count({ where }),
    ]);
  },

  // Serializa altas, cambios y revocaciones del mismo usuario, y excluye el
  // FOR UPDATE con que el módulo Usuarios cambia rol y estado.
  async lockUser(tx: PrismaTransactionClient, userId: string) {
    await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId} FOR NO KEY UPDATE`;
    return tx.user.findUnique({ where: { id: userId }, select: { id: true, name: true, email: true, role: true, status: true } });
  },

  async lockConcept(tx: PrismaTransactionClient, hourConceptId: string) {
    await tx.$queryRaw`SELECT id FROM "HourConcept" WHERE id = ${hourConceptId} FOR SHARE`;
    return tx.hourConcept.findUnique({ where: { id: hourConceptId }, select: { id: true, name: true, status: true, loadMode: true, systemRole: true } });
  },

  /** De `employeeIds`, los que tienen el concepto habilitado; la habilitación queda bloqueada hasta el commit. */
  async lockEnabledEmployees(tx: PrismaTransactionClient, hourConceptId: string, employeeIds: string[]) {
    const locked = await tx.$queryRaw<Array<{ employeeId: string }>>`
      SELECT "employeeId" FROM "EmployeeHourConcept"
      WHERE "hourConceptId" = ${hourConceptId} AND "employeeId" = ANY(${employeeIds}::text[])
      ORDER BY "employeeId" FOR SHARE`;
    return tx.employee.findMany({ where: { id: { in: locked.map((row) => row.employeeId) } }, select: { id: true, status: true } });
  },

  /** La asignación, retenida hasta el commit: su versión no puede cambiar después de compararla. */
  async find(tx: PrismaTransactionClient, hourConceptId: string, userId: string) {
    await tx.$queryRaw`SELECT id FROM "HourConceptResponsible" WHERE "hourConceptId" = ${hourConceptId} AND "userId" = ${userId} FOR UPDATE`;
    return tx.hourConceptResponsible.findUnique({ where: { hourConceptId_userId: { hourConceptId, userId } }, select: responsibleSelect });
  },

  create(tx: PrismaTransactionClient, input: { hourConceptId: string; userId: string; coversAllEmployees: boolean; employeeIds: string[]; actorUserId: string | null }) {
    return tx.hourConceptResponsible.create({
      data: {
        hourConceptId: input.hourConceptId,
        userId: input.userId,
        coversAllEmployees: input.coversAllEmployees,
        createdByUserId: input.actorUserId,
        updatedByUserId: input.actorUserId,
        employees: { createMany: { data: input.employeeIds.map((employeeId) => ({ employeeId, createdByUserId: input.actorUserId })) } },
      },
      select: responsibleSelect,
    });
  },

  /** Sólo escribe la diferencia: las filas que siguen conservan su autoría y fecha. */
  async update(tx: PrismaTransactionClient, id: string, input: { coversAllEmployees: boolean; added: string[]; removed: string[]; actorUserId: string | null }) {
    if (input.removed.length) await tx.hourConceptResponsibleEmployee.deleteMany({ where: { responsibleId: id, employeeId: { in: input.removed } } });
    if (input.added.length) {
      await tx.hourConceptResponsibleEmployee.createMany({ data: input.added.map((employeeId) => ({ responsibleId: id, employeeId, createdByUserId: input.actorUserId })) });
    }
    return tx.hourConceptResponsible.update({ where: { id }, data: { coversAllEmployees: input.coversAllEmployees, updatedByUserId: input.actorUserId }, select: responsibleSelect });
  },

  remove(tx: PrismaTransactionClient, ids: string[]) {
    return tx.hourConceptResponsible.deleteMany({ where: { id: { in: ids } } });
  },

  /**
   * Retiene el permiso de carga de un responsable hasta el commit: su fila de
   * usuario excluye altas, cambios y revocaciones de sus asignaciones (todas
   * la toman). Concepto y habilitación los retiene después el guardado mismo.
   */
  async lockLoadPermission(tx: PrismaTransactionClient, userId: string) {
    await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId} FOR SHARE`;
  },

  /** Último del orden de bloqueo; por id, para que dos limpiezas simultáneas no se crucen. */
  async lockResponsibles(tx: PrismaTransactionClient, ids: string[]) {
    await tx.$queryRaw`SELECT id FROM "HourConceptResponsible" WHERE id = ANY(${ids}::text[]) ORDER BY id FOR UPDATE`;
  },

  findByUser(tx: PrismaTransactionClient, userId: string) {
    return tx.hourConceptResponsible.findMany({ where: { userId }, select: responsibleSelect, orderBy: { id: "asc" } });
  },

  /** Asignaciones específicas de un legajo a los conceptos que cumplen `hourConceptId`. */
  findSpecificByEmployee(tx: PrismaTransactionClient, employeeId: string, hourConceptId: Prisma.StringFilter | string) {
    return tx.hourConceptResponsibleEmployee.findMany({
      where: { employeeId, responsible: { hourConceptId } },
      select: {
        responsibleId: true,
        employee: { select: employeeReferenceSelect },
        responsible: { select: { hourConcept: { select: { name: true } }, user: { select: { name: true, email: true } } } },
      },
      orderBy: { responsibleId: "asc" },
    });
  },

  /** Cambia también la versión del responsable: una edición abierta antes queda obsoleta y no puede devolver el permiso. */
  async removeSpecific(tx: PrismaTransactionClient, employeeId: string, responsibleIds: string[], actorUserId: string | null) {
    await tx.hourConceptResponsibleEmployee.deleteMany({ where: { employeeId, responsibleId: { in: responsibleIds } } });
    await tx.hourConceptResponsible.updateMany({ where: { id: { in: responsibleIds } }, data: { updatedAt: new Date(), updatedByUserId: actorUserId } });
  },
};
