import { periodCalendarBounds } from "../../shared/datetime/argentinaTime";
import { employeeAccessWhere } from "../employees/employeeAccess";
import { employeeDayOffRepository, type EmployeeDayOffRow } from "./employeeDayOff.repository";
import type { ListEmployeeDayOffsQuery } from "./employeeDayOff.schemas";

/**
 * Francos manuales históricos (docs/decisions/EMPLOYEE_DAY_OFF.md §19): sólo
 * lectura. Un franco nuevo se define como Descanso de la rotación; los ya
 * cargados conservan su contabilidad y nunca se borran.
 */
function toItem(row: EmployeeDayOffRow) {
  return {
    id: row.id,
    employeeId: row.employeeId,
    date: row.date.toISOString().slice(0, 10),
    status: row.status,
    notes: row.notes,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    employee: row.employee,
  };
}

export const employeeDayOffService = {
  async list(query: ListEmployeeDayOffsQuery, user: Express.AuthUser) {
    const [rows, total] = await employeeDayOffRepository.findForPeriod(query, periodCalendarBounds(query.period), employeeAccessWhere(user));
    return { items: rows.map(toItem), meta: { total, page: query.page, pageSize: query.take, hasMore: query.page * query.take < total } };
  },
};
