import type { EmployeeDayOffKind, EmployeeDayOffStatus, Prisma } from "@prisma/client";
import { employeeReferenceSelect } from "../../shared/audit/employeeReference";
import { prisma, type PrismaTransactionClient } from "../../shared/prisma/client";
import type { EmployeeDayOffsByDateQuery, ListEmployeeDayOffsQuery } from "./employeeDayOff.schemas";
import { SCHEDULE_CHANGED_NOTE } from "../shifts/holidayObligation";

const employeeSelect = { id: true, ...employeeReferenceSelect } as const;
export const dayOffTemplateSelect = { id: true, code: true, name: true, startTime: true, endTime: true, crossesMidnight: true } as const;
const dayOffSelect = {
  id: true,
  employeeId: true,
  date: true,
  status: true,
  kind: true,
  excludesAutomaticHours: true,
  transferId: true,
  notes: true,
  createdAt: true,
  updatedAt: true,
  employee: { select: employeeSelect },
  blocks: { orderBy: { blockIndex: "asc" }, select: { blockIndex: true, shiftTemplate: { select: dayOffTemplateSelect } } },
} as const satisfies Prisma.EmployeeDayOffSelect;

type Writer = Pick<PrismaTransactionClient, "employeeDayOff" | "employeeDayOffBlock">;
type WriteInput = { existingId: string | null; employeeId: string; date: Date; status: EmployeeDayOffStatus; kind: EmployeeDayOffKind; notes: string | null; transferId: string | null; templateIds: string[]; excludesAutomaticHours: boolean };

function searchWhere(search?: string): Prisma.EmployeeWhereInput {
  const value = search?.trim();
  if (!value) return {};
  return {
    OR: [
      { legajo: { contains: value, mode: "insensitive" } },
      { firstName: { contains: value, mode: "insensitive" } },
      { lastName: { contains: value, mode: "insensitive" } },
    ],
  };
}

export const employeeDayOffRepository = {
  findForPeriod(query: ListEmployeeDayOffsQuery, range: { start: Date; end: Date }, accessWhere: Prisma.EmployeeWhereInput) {
    const where: Prisma.EmployeeDayOffWhereInput = {
      date: { gte: range.start, lt: range.end },
      ...(query.status ? { status: query.status } : {}),
      employee: accessWhere,
    };
    return Promise.all([
      prisma.employeeDayOff.findMany({
        where,
        select: dayOffSelect,
        orderBy: [{ date: "asc" }, { employee: { lastName: "asc" } }, { employee: { firstName: "asc" } }, { id: "asc" }],
        skip: (query.page - 1) * query.take,
        take: query.take,
      }),
      prisma.employeeDayOff.count({ where }),
    ]);
  },

  // Personas activas del alcance, con su excepción, convocatoria a feriado y
  // estado de cierre de esa fecha, en una consulta paginada.
  findCandidatesByDate(query: EmployeeDayOffsByDateQuery, date: Date, period: string, accessWhere: Prisma.EmployeeWhereInput) {
    const where: Prisma.EmployeeWhereInput = { AND: [accessWhere, { status: "ACTIVO" }, searchWhere(query.search), query.employeeId ? { id: query.employeeId } : {}] };
    return Promise.all([
      prisma.employee.findMany({
        where,
        select: {
          ...employeeSelect,
          dayOffs: { where: { date }, select: dayOffSelect },
          holidayWorkAssignments: { where: { date, status: "ACTIVA" }, select: { id: true } },
          monthlyClosures: { where: { period }, select: { status: true } },
        },
        orderBy: [{ lastName: "asc" }, { firstName: "asc" }, { id: "asc" }],
        skip: (query.page - 1) * query.take,
        take: query.take,
      }),
      prisma.employee.count({ where }),
    ]);
  },

  countEmployeesInScope(employeeIds: string[], accessWhere: Prisma.EmployeeWhereInput) {
    return prisma.employee.count({ where: { AND: [{ id: { in: employeeIds } }, accessWhere] } });
  },

  findOnDates(db: Writer, pairs: Array<{ employeeId: string; date: Date }>) {
    if (!pairs.length) return Promise.resolve([]);
    return db.employeeDayOff.findMany({ where: { OR: pairs.map((pair) => ({ employeeId: pair.employeeId, date: pair.date })) }, select: dayOffSelect });
  },

  /** Un día con horario exige turnos con entrada y salida: los turnos sin horario fijo no sirven. */
  findActiveTemplates(db: Pick<PrismaTransactionClient, "shiftTemplate">, ids: string[]) {
    if (!ids.length) return Promise.resolve([]);
    return db.shiftTemplate.findMany({ where: { id: { in: ids }, status: "ACTIVO", scheduleType: "PROGRAMADO" }, select: { id: true } });
  },

  /**
   * Escribe en lote el estado completo de cada fila (crea o actualiza la misma
   * fila de persona + fecha: nunca se borra), con un número acotado de
   * consultas sin importar el tamaño del lote. Los bloques se reemplazan; se
   * borran antes de cambiar `kind` (la FK compuesta lo exige). Devuelve las
   * filas en el orden de `inputs`.
   */
  async writeMany(db: Writer, inputs: WriteInput[], userId: string) {
    if (!inputs.length) return [];
    const existingIds = inputs.flatMap((input) => (input.existingId ? [input.existingId] : []));
    if (existingIds.length) await db.employeeDayOffBlock.deleteMany({ where: { dayOffId: { in: existingIds } } });
    const dataOf = (input: WriteInput) => ({ status: input.status, kind: input.kind, notes: input.notes, excludesAutomaticHours: input.excludesAutomaticHours, transferId: input.transferId, updatedByUserId: userId });
    // Actualizaciones agrupadas por datos idénticos (en un lote suelen ser uno o pocos grupos).
    const groups = new Map<string, { data: ReturnType<typeof dataOf>; ids: string[] }>();
    for (const input of inputs) {
      if (!input.existingId) continue;
      const data = dataOf(input);
      const key = JSON.stringify(data);
      groups.set(key, { data, ids: [...(groups.get(key)?.ids ?? []), input.existingId] });
    }
    for (const group of groups.values()) await db.employeeDayOff.updateMany({ where: { id: { in: group.ids } }, data: group.data });
    const toCreate = inputs.filter((input) => !input.existingId);
    const created = toCreate.length
      ? await db.employeeDayOff.createManyAndReturn({ data: toCreate.map((input) => ({ ...dataOf(input), employeeId: input.employeeId, date: input.date, createdByUserId: userId })), select: { id: true, employeeId: true, date: true } })
      : [];
    const createdIds = new Map(created.map((row) => [`${row.employeeId}|${row.date.toISOString()}`, row.id]));
    const ids = inputs.map((input) => input.existingId ?? createdIds.get(`${input.employeeId}|${input.date.toISOString()}`)!);
    const blocks = inputs.flatMap((input, index) => input.templateIds.map((shiftTemplateId, blockIndex) => ({ dayOffId: ids[index]!, dayOffKind: "WORKDAY" as const, blockIndex, shiftTemplateId })));
    if (blocks.length) await db.employeeDayOffBlock.createMany({ data: blocks });
    const rows = new Map((await db.employeeDayOff.findMany({ where: { id: { in: ids } }, select: dayOffSelect })).map((row) => [row.id, row]));
    return ids.map((id) => rows.get(id)!);
  },

  /** Contrapartes de traslados que dejan de valer: filas con esos `transferId` fuera de `excludeIds`. */
  findTransferCounterparts(db: Writer, transferIds: string[], excludeIds: string[]) {
    if (!transferIds.length) return Promise.resolve([]);
    return db.employeeDayOff.findMany({ where: { transferId: { in: transferIds }, id: { notIn: excludeIds } }, select: dayOffSelect });
  },

  async unlinkTransfers(db: Writer, ids: string[], userId: string) {
    if (!ids.length) return [];
    await db.employeeDayOff.updateMany({ where: { id: { in: ids } }, data: { transferId: null, updatedByUserId: userId } });
    return db.employeeDayOff.findMany({ where: { id: { in: ids } }, select: dayOffSelect });
  },

  findActiveHolidayWork(db: Pick<PrismaTransactionClient, "holidayWorkAssignment">, pairs: Array<{ employeeId: string; date: Date }>) {
    if (!pairs.length) return Promise.resolve([]);
    return db.holidayWorkAssignment.findMany({
      where: { status: "ACTIVA", OR: pairs.map((pair) => ({ employeeId: pair.employeeId, date: pair.date })) },
      select: { date: true, employee: { select: employeeSelect } },
    });
  },

  // "Franco → no considerar ausencia": los incidentes de falta de ingreso /
  // sin actividad de esa fecha que sigan pendientes se resuelven (nunca se borran).
  resolvePendingInactivity(db: Pick<PrismaTransactionClient, "attendanceInactivityIncident">, date: Date, employeeIds: string[], reviewNote = "Resuelto automáticamente: se asignó franco para esa fecha.") {
    if (!employeeIds.length) return Promise.resolve({ count: 0 });
    return db.attendanceInactivityIncident.updateMany({
      where: { employeeId: { in: employeeIds }, operationalDate: date, status: "PENDIENTE" },
      data: { status: "RESUELTA", reviewedAt: new Date(), reviewNote },
    });
  },

  // Horario de la persona cambiado o quitado: los incidentes pendientes de
  // inicios que ya no son obligación se resuelven; los vigentes se conservan.
  async resolveStaleScheduledInactivity(db: Pick<PrismaTransactionClient, "attendanceInactivityIncident">, date: Date, currentStarts: Map<string, Date[]>) {
    if (!currentStarts.size) return { count: 0 };
    const pending = await db.attendanceInactivityIncident.findMany({
      where: { employeeId: { in: [...currentStarts.keys()] }, operationalDate: date, status: "PENDIENTE", scheduledStartAt: { not: null } },
      select: { id: true, employeeId: true, scheduledStartAt: true },
    });
    const stale = pending.filter((item) => !(currentStarts.get(item.employeeId) ?? []).some((start) => start.getTime() === item.scheduledStartAt!.getTime())).map((item) => item.id);
    if (!stale.length) return { count: 0 };
    return db.attendanceInactivityIncident.updateMany({
      where: { id: { in: stale } },
      data: { status: "RESUELTA", reviewedAt: new Date(), reviewNote: SCHEDULE_CHANGED_NOTE },
    });
  },
};

export type EmployeeDayOffRow = Awaited<ReturnType<typeof employeeDayOffRepository.findForPeriod>>[0][number];
