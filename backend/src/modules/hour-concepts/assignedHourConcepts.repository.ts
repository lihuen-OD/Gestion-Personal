import type { Prisma } from "@prisma/client";
import { calendarDateKey, periodCalendarBounds } from "../../shared/datetime/argentinaTime";
import { isMonthlyClosureLocked } from "../../shared/monthlyClosure/closureLock";
import { prisma } from "../../shared/prisma/client";
import { emptyDayOffAccounting, loadDayOffAccounting } from "../employee-day-offs/employeeDayOffAccounting";
import { conceptEditSelect } from "../employees/manualBreakdownRevision";
import { contemplatedShiftIdsByEmployee } from "../time-entries/manualHoursCorrections";
import { countedBreakdownStatusWhere } from "../time-entries/workedTimeAccounting";
import { responsibleConceptWhere, responsibleEmployeeWhere } from "./hourConceptResponsibility";
import type { AssignedHourConceptGridQuery } from "./assignedHourConcepts.schemas";

const conceptSelect = { id: true, name: true, loadMode: true, workTreatment: true } satisfies Prisma.HourConceptSelect;

// Sólo lo que la grilla muestra: buscar por DNI o CUIL permitiría comprobar un
// dato que la respuesta no trae.
function searchWhere(search: string | undefined): Prisma.EmployeeWhereInput {
  const words = search?.split(/[\s,]+/).filter(Boolean) ?? [];
  return {
    AND: words.map((word) => ({
      OR: [
        { legajo: { contains: word, mode: "insensitive" } },
        { firstName: { contains: word, mode: "insensitive" } },
        { lastName: { contains: word, mode: "insensitive" } },
      ],
    })),
  };
}

export const assignedHourConceptsRepository = {
  listConcepts(user: Express.AuthUser) {
    return prisma.hourConcept.findMany({ where: responsibleConceptWhere(user), select: conceptSelect, orderBy: [{ name: "asc" }, { id: "asc" }] });
  },

  findConcept(user: Express.AuthUser, hourConceptId: string) {
    return prisma.hourConcept.findFirst({ where: { AND: [{ id: hourConceptId }, responsibleConceptWhere(user)] }, select: conceptSelect });
  },

  // Consultas fijas, sin importar cuántos empleados trae la página.
  async findGrid(user: Express.AuthUser, hourConceptId: string, query: AssignedHourConceptGridQuery) {
    const where = { AND: [responsibleEmployeeWhere(user, hourConceptId), searchWhere(query.search)] };
    const byName: Prisma.EmployeeOrderByWithRelationInput[] = [{ lastName: query.sortOrder }, { firstName: query.sortOrder }, { id: "asc" }];
    const [employees, total] = await Promise.all([
      prisma.employee.findMany({
        where,
        select: { id: true, legajo: true, firstName: true, lastName: true },
        orderBy: query.sortBy === "legajo" ? [{ legajo: query.sortOrder }, { id: "asc" }] : byName,
        skip: (query.page - 1) * query.take,
        take: query.take,
      }),
      prisma.employee.count({ where }),
    ]);
    const employeeIds = employees.map((employee) => employee.id);
    const { start, end } = periodCalendarBounds(query.period);
    const [breakdowns, dayOffs, contemplated, closures] = employeeIds.length
      ? await Promise.all([
          prisma.hourConceptBreakdown.findMany({
            where: { hourConceptId, employeeId: { in: employeeIds }, period: query.period, status: countedBreakdownStatusWhere },
            select: conceptEditSelect,
            orderBy: [{ date: "asc" }, { createdAt: "asc" }],
          }),
          loadDayOffAccounting({ employeeIds, from: start, to: end }),
          contemplatedShiftIdsByEmployee(prisma, employeeIds, calendarDateKey(start), calendarDateKey(end)),
          prisma.monthlyTimeClosure.findMany({ where: { employeeId: { in: employeeIds }, period: query.period }, select: { employeeId: true, status: true } }),
        ])
      : [[], emptyDayOffAccounting(), new Map<string, Map<string, string[]>>(), []];
    return { employees, total, breakdowns, dayOffs, contemplated, closedEmployeeIds: new Set(closures.filter(isMonthlyClosureLocked).map((row) => row.employeeId)) };
  },
};
