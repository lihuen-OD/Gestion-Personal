import { Prisma } from "@prisma/client";
import { prisma, type PrismaTransactionClient } from "../../shared/prisma/client";
import { resolveOrderBy } from "../../shared/validation/listSort";
import { associatedEmployeeSelect, buildEmployeeAssociationWhere } from "../../shared/prisma/employeeAssociationQuery";
import type { CreateWorkRegimeInput, ListWorkRegimeEmployeesQuery, ListWorkRegimesQuery, UpdateWorkRegimeInput, WorkRegimeEmployeesVigencyStatus } from "./workRegimes.schemas";

// Régimen vigente de un empleado en una fecha calendario dada: vigente si
// effectiveFrom <= fecha y (effectiveTo es null o effectiveTo >= fecha). Si
// hay mas de una fila vigente, gana la de effectiveFrom mas reciente.
/** `db`: quien ya está en una transacción lee por ella, sin pedir otra conexión. */
export type WorkRegimeReader = Pick<PrismaTransactionClient, "employeeWorkRegime">;

export function findActiveEmployeeWorkRegime(employeeId: string, referenceDate: Date, db: WorkRegimeReader = prisma) {
  return db.employeeWorkRegime.findFirst({
    where: {
      employeeId,
      effectiveFrom: { lte: referenceDate },
      OR: [{ effectiveTo: null }, { effectiveTo: { gte: referenceDate } }],
    },
    orderBy: { effectiveFrom: "desc" },
    include: { workRegime: true },
  });
}

// Etapa 15M.19B: versión batch de findActiveEmployeeWorkRegime — resuelve el
// régimen vigente de TODOS los empleados en una sola consulta, para que un
// job que recorre muchos candidatos (workObligation.service.ts) no haga una
// consulta por empleado. Mismo criterio de vigencia; el desempate
// (effectiveFrom más reciente gana) lo aplica el caller agrupando por
// employeeId sobre este mismo orderBy.
export function findActiveEmployeeWorkRegimesForDate(referenceDate: Date, employeeIds?: string[], db: WorkRegimeReader = prisma) {
  return db.employeeWorkRegime.findMany({
    where: {
      // NT4: filtro opcional por empleados (cierre automático de jornadas excedidas).
      ...(employeeIds ? { employeeId: { in: employeeIds } } : {}),
      effectiveFrom: { lte: referenceDate },
      OR: [{ effectiveTo: null }, { effectiveTo: { gte: referenceDate } }],
    },
    orderBy: { effectiveFrom: "desc" },
    include: { workRegime: true },
  });
}

function buildWorkRegimeWhere(query: ListWorkRegimesQuery): Prisma.WorkRegimeWhereInput {
  const search = query.search?.trim();
  return {
    ...(query.kind ? { kind: query.kind } : {}),
    ...(query.status ? { status: query.status } : {}),
    ...(search
      ? {
          OR: [
            { code: { contains: search, mode: "insensitive" } },
            { name: { contains: search, mode: "insensitive" } },
          ],
        }
      : {}),
  };
}

// Overlap de vigencias para un mismo empleado (V1: no se permiten dos
// EmployeeWorkRegime vigentes solapados). Dos rangos [aFrom, aTo] / [bFrom,
// bTo] (con null = sin límite) se solapan sii aFrom <= (bTo ?? +inf) Y
// (aTo ?? +inf) >= bFrom. excludeId sirve para re-chequear al editar una
// asignación existente sin que se choque contra sí misma.
function findOverlappingAssignment(employeeId: string, effectiveFrom: Date, effectiveTo: Date | null | undefined, excludeId?: string, db: PrismaTransactionClient = prisma) {
  return db.employeeWorkRegime.findFirst({
    where: {
      employeeId,
      ...(excludeId ? { id: { not: excludeId } } : {}),
      AND: [
        effectiveTo ? { effectiveFrom: { lte: effectiveTo } } : {},
        { OR: [{ effectiveTo: null }, { effectiveTo: { gte: effectiveFrom } }] },
      ],
    },
    include: { workRegime: { select: { code: true, name: true } } },
  });
}

// Partición mutuamente excluyente y exhaustiva de EmployeeWorkRegime contra
// una fecha de referencia: exactamente una de las tres ramas aplica a cada
// fila (dado effectiveFrom <= effectiveTo siempre que ambos existan). "all"
// no agrega condición — es la unión de las tres.
function vigencyWhere(status: WorkRegimeEmployeesVigencyStatus, referenceDate: Date): Prisma.EmployeeWorkRegimeWhereInput {
  if (status === "current") {
    return { effectiveFrom: { lte: referenceDate }, OR: [{ effectiveTo: null }, { effectiveTo: { gte: referenceDate } }] };
  }
  if (status === "future") {
    return { effectiveFrom: { gt: referenceDate } };
  }
  if (status === "historical") {
    return { effectiveTo: { lt: referenceDate } };
  }
  return {};
}

export function classifyWorkRegimeVigency(effectiveFrom: Date, effectiveTo: Date | null, referenceDate: Date): "current" | "historical" | "future" {
  if (effectiveFrom > referenceDate) return "future";
  if (effectiveTo && effectiveTo < referenceDate) return "historical";
  return "current";
}

export const workRegimesRepository = {
  // Etapa 14H.2: findMany + count son lecturas independientes (ninguna
  // depende del resultado de la otra) — $transaction([...]) las pinaba a una
  // única conexión de Neon en serie, sin ganar concurrencia real pese a
  // pedirlas "juntas". Promise.all sobre el cliente global (pool de
  // conexiones) sí las corre en paralelo. Mismo patrón ya aplicado 6+ veces
  // en la serie 14G (docs/decisions/WORKFORCE_MANAGEMENT_FINAL_DUPLICATES_AND_STABILITY_14G9.md
  // y anteriores) — where/orderBy/skip/take sin cambios, cero impacto de contrato.
  async findMany(query: ListWorkRegimesQuery) {
    const where = buildWorkRegimeWhere(query);
    const skip = (query.page - 1) * query.take;
    const [items, total] = await Promise.all([
      prisma.workRegime.findMany({
        where,
        orderBy: [{ status: "asc" }, { name: "asc" }],
        skip,
        take: query.take,
      }),
      prisma.workRegime.count({ where }),
    ]);
    return [items, total] as const;
  },

  findById(id: string, db: PrismaTransactionClient = prisma) {
    return db.workRegime.findUniqueOrThrow({ where: { id } });
  },

  create(data: CreateWorkRegimeInput, createdByUserId?: string | null) {
    return prisma.workRegime.create({
      data: { ...data, createdByUserId: createdByUserId || null, updatedByUserId: createdByUserId || null },
    });
  },

  update(id: string, data: UpdateWorkRegimeInput, updatedByUserId?: string | null, db: PrismaTransactionClient = prisma) {
    return db.workRegime.update({
      where: { id },
      data: { ...data, updatedByUserId: updatedByUserId || null },
    });
  },

  employeeExists(employeeId: string) {
    return prisma.employee.findUnique({ where: { id: employeeId }, select: { id: true } });
  },

  findHistoryByEmployee(employeeId: string) {
    return prisma.employeeWorkRegime.findMany({
      where: { employeeId },
      include: { workRegime: true },
      orderBy: { effectiveFrom: "desc" },
    });
  },

  findAssignmentById(employeeId: string, assignmentId: string) {
    return prisma.employeeWorkRegime.findFirst({
      where: { id: assignmentId, employeeId },
      include: { workRegime: true },
    });
  },

  findOverlappingAssignment,

  createAssignment(data: { employeeId: string; workRegimeId: string; effectiveFrom: Date; effectiveTo?: Date | null; assignedByUserId?: string | null }, db: PrismaTransactionClient = prisma) {
    return db.employeeWorkRegime.create({
      data: {
        employeeId: data.employeeId,
        workRegimeId: data.workRegimeId,
        effectiveFrom: data.effectiveFrom,
        effectiveTo: data.effectiveTo ?? null,
        assignedByUserId: data.assignedByUserId || null,
      },
      include: { workRegime: true },
    });
  },

  updateAssignment(id: string, data: { workRegimeId?: string; effectiveFrom?: Date; effectiveTo?: Date | null }, db: PrismaTransactionClient = prisma) {
    return db.employeeWorkRegime.update({
      where: { id },
      data,
      include: { workRegime: true },
    });
  },

  // Empleados asociados a un régimen (Etapa 8G) — WHERE real en base (vigencia
  // + filtros de empleado), nunca trae todo para filtrar en memoria. No hay
  // índice sobre workRegimeId en EmployeeWorkRegime hoy (solo
  // [employeeId, effectiveFrom]); documentado como riesgo pendiente, no se
  // agrega una migración en esta etapa.
  async findEmployees(workRegimeId: string, query: ListWorkRegimeEmployeesQuery, referenceDate: Date, accessWhere: Prisma.EmployeeWhereInput) {
    const where: Prisma.EmployeeWorkRegimeWhereInput = {
      workRegimeId,
      ...vigencyWhere(query.status, referenceDate),
      employee: { AND: [buildEmployeeAssociationWhere(query), accessWhere] },
    };
    const skip = (query.page - 1) * query.take;
    // Etapa 14H.2: mismo antipatrón que findMany arriba, acá con mayor
    // impacto medido — el journey 14H.1 detectó "Filtrar vigencia de
    // empleados asociados" en 2878ms con 4 requests duplicadas (StrictMode)
    // a este endpoint, cada una entre 1.6-2.8s: $transaction([findMany,
    // count]) serializaba 2 queries por request sobre una única conexión, y
    // las 4 requests concurrentes competían por el pool — Promise.all sobre
    // el cliente global elimina la serialización interna (el dedupe de las 4
    // requests se resuelve del lado del frontend, ver workRegimeApiService.ts).
    const [items, total] = await Promise.all([
      prisma.employeeWorkRegime.findMany({
        where,
        select: {
          id: true,
          effectiveFrom: true,
          effectiveTo: true,
          employee: { select: associatedEmployeeSelect },
        },
        orderBy: resolveOrderBy<"legajo" | "employee", Prisma.EmployeeWorkRegimeOrderByWithRelationInput>(
          query,
          { legajo: (order) => [{ employee: { legajo: order } }, { effectiveFrom: "desc" }], employee: (order) => [{ employee: { lastName: order } }, { employee: { firstName: order } }, { effectiveFrom: "desc" }] },
          [{ employee: { lastName: "asc" } }, { employee: { firstName: "asc" } }, { effectiveFrom: "desc" }],
          { id: "asc" },
        ),
        skip,
        take: query.take,
      }),
      prisma.employeeWorkRegime.count({ where }),
    ]);
    return [items, total] as const;
  },
};
