import type { Prisma } from "@prisma/client";
import { prisma, type PrismaTransactionClient } from "../../shared/prisma/client";

type Db = PrismaTransactionClient;
import type { ListShiftAssignmentsQuery } from "./shiftAssignment.schemas";

const employeeSelect = { id: true, legajo: true, firstName: true, lastName: true, status: true } as const;
const shiftTemplateSelect = { id: true, code: true, name: true, categoryName: true, startTime: true, endTime: true, crossesMidnight: true, status: true } as const;

export type ShiftAssignmentVigencyData = {
  observation?: string | null;
  effectiveFrom: Date;
  effectiveTo?: Date | null;
  weekdays: number[];
};

export const shiftAssignmentRepository = {
  countByTemplateAndStatus(employeeScope: Prisma.EmployeeWhereInput, templateScope: Prisma.ShiftTemplateWhereInput = {}) {
    return prisma.shiftAssignment.groupBy({
      by: ["shiftTemplateId", "status"],
      where: { employee: employeeScope, ...(Object.keys(templateScope).length ? { shiftTemplate: templateScope } : {}) },
      _count: { _all: true },
    });
  },

  findMany(query: ListShiftAssignmentsQuery, employeeScope: Prisma.EmployeeWhereInput, templateScope: Prisma.ShiftTemplateWhereInput = {}) {
    return prisma.shiftAssignment.findMany({
      where: {
        ...(Object.keys(templateScope).length ? { shiftTemplate: templateScope } : {}),
        ...(query.employeeId ? { employeeId: query.employeeId } : {}),
        ...(query.shiftTemplateId ? { shiftTemplateId: query.shiftTemplateId } : {}),
        ...(query.status ? { status: query.status } : {}),
        employee: employeeScope,
      },
      include: { employee: { select: employeeSelect }, shiftTemplate: { select: shiftTemplateSelect } },
      orderBy: [{ status: "asc" }, { assignedAt: "desc" }],
    });
  },

  findById(id: string, db: Db = prisma) {
    return db.shiftAssignment.findUnique({
      where: { id },
      include: { employee: { select: employeeSelect }, shiftTemplate: { select: shiftTemplateSelect } },
    });
  },

  findByIds(ids: string[]) {
    return prisma.shiftAssignment.findMany({
      where: { id: { in: ids } },
      include: { employee: { select: employeeSelect }, shiftTemplate: { select: shiftTemplateSelect } },
      orderBy: [{ status: "asc" }, { assignedAt: "desc" }],
    });
  },

  findExisting(employeeId: string, shiftTemplateId: string, db: Db = prisma) {
    return db.shiftAssignment.findUnique({ where: { employeeId_shiftTemplateId: { employeeId, shiftTemplateId } } });
  },

  findExistingMany(employeeIds: string[], shiftTemplateId: string, db: Db = prisma) {
    return db.shiftAssignment.findMany({ where: { employeeId: { in: employeeIds }, shiftTemplateId } });
  },

  /** Asignaciones HABILITADAS sin horario fijo, de otra plantilla, con vigencia que se cruza con [from, to]. */
  findUnscheduledOverlaps(employeeIds: string[], shiftTemplateId: string, from: Date, to: Date | null, db: Db = prisma) {
    return db.shiftAssignment.findMany({
      where: {
        employeeId: { in: employeeIds },
        shiftTemplateId: { not: shiftTemplateId },
        status: "HABILITADO",
        shiftTemplate: { scheduleType: "SIN_HORARIO_FIJO" },
        ...(to ? { effectiveFrom: { lte: to } } : {}),
        OR: [{ effectiveTo: null }, { effectiveTo: { gte: from } }],
      },
      select: { employee: { select: employeeSelect }, shiftTemplate: { select: { code: true, name: true, shiftGroupId: true } } },
      orderBy: [{ employee: { lastName: "asc" } }, { employeeId: "asc" }, { effectiveFrom: "asc" }],
    });
  },

  create(employeeId: string, shiftTemplateId: string, data: ShiftAssignmentVigencyData, userId: string | null, db: Db = prisma) {
    return db.shiftAssignment.create({
      data: {
        employeeId,
        shiftTemplateId,
        status: "HABILITADO",
        assignedByUserId: userId,
        observation: data.observation ?? null,
        effectiveFrom: data.effectiveFrom,
        effectiveTo: data.effectiveTo ?? null,
        weekdays: data.weekdays,
      },
      include: { employee: { select: employeeSelect }, shiftTemplate: { select: shiftTemplateSelect } },
    });
  },

  // Reactivar una asignación DESHABILITADO es, en los hechos, una reasignación:
  // RRHH está diciendo "desde ahora, con esta vigencia/días" — por eso
  // reEnable pisa effectiveFrom/effectiveTo/weekdays con los valores nuevos
  // en vez de conservar los de la vigencia anterior (ya vencida/cerrada).
  reEnable(id: string, data: ShiftAssignmentVigencyData, userId: string | null, db: Db = prisma) {
    return db.shiftAssignment.update({
      where: { id },
      data: {
        status: "HABILITADO",
        assignedAt: new Date(),
        assignedByUserId: userId,
        disabledAt: null,
        disabledByUserId: null,
        effectiveFrom: data.effectiveFrom,
        effectiveTo: data.effectiveTo ?? null,
        weekdays: data.weekdays,
        ...(data.observation !== undefined ? { observation: data.observation } : {}),
      },
      include: { employee: { select: employeeSelect }, shiftTemplate: { select: shiftTemplateSelect } },
    });
  },

  updateObservation(id: string, observation: string | null) {
    return prisma.shiftAssignment.update({
      where: { id },
      data: { observation },
      include: { employee: { select: employeeSelect }, shiftTemplate: { select: shiftTemplateSelect } },
    });
  },

  update(id: string, data: Prisma.ShiftAssignmentUpdateInput, db: Db = prisma) {
    return db.shiftAssignment.update({
      where: { id },
      data,
      include: { employee: { select: employeeSelect }, shiftTemplate: { select: shiftTemplateSelect } },
    });
  },

  remove(id: string, db: Db = prisma) {
    return db.shiftAssignment.delete({ where: { id } });
  },
};
