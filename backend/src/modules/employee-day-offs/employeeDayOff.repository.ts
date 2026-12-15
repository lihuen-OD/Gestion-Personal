import type { Prisma } from "@prisma/client";
import { employeeReferenceSelect } from "../../shared/audit/employeeReference";
import { prisma } from "../../shared/prisma/client";
import type { ListEmployeeDayOffsQuery } from "./employeeDayOff.schemas";

const employeeSelect = { id: true, ...employeeReferenceSelect } as const;
const dayOffSelect = {
  id: true,
  employeeId: true,
  date: true,
  status: true,
  notes: true,
  createdAt: true,
  updatedAt: true,
  employee: { select: employeeSelect },
} as const satisfies Prisma.EmployeeDayOffSelect;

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

  countEmployeesInScope(employeeIds: string[], accessWhere: Prisma.EmployeeWhereInput) {
    return prisma.employee.count({ where: { AND: [{ id: { in: employeeIds } }, accessWhere] } });
  },
};

export type EmployeeDayOffRow = Awaited<ReturnType<typeof employeeDayOffRepository.findForPeriod>>[0][number];
