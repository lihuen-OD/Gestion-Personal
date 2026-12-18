import { AppError } from "../../shared/errors/AppError";
import type { AuditContext } from "../audit/audit.service";
import { conceptDayCells, conceptEditRevisionsByDay } from "../employees/conceptDayCells";
import { employeesService, type ManualBreakdownAuthorization } from "../employees/employees.service";
import { isDayOffExcludedBreakdown, toAccountingBreakdown } from "../time-entries/workedTimeAccounting";
import { assignedCellRevision, matchesAssignedCellRevision } from "./assignedCellRevision";
import { assignedHourConceptsRepository as repository } from "./assignedHourConcepts.repository";
import type { AssignedHourConceptGridQuery, RevokeAssignedHoursInput, SaveAssignedHoursInput } from "./assignedHourConcepts.schemas";
import { responsibleEmployeeWhere } from "./hourConceptResponsibility";
import { hourConceptResponsiblesRepository } from "./hourConceptResponsibles.repository";

type Target = { hourConceptId: string; employeeId: string };

// Un concepto o un empleado ajeno, inexistente o que dejó de estar asignado
// responden lo mismo: no se puede averiguar cuál de las dos cosas falla.
const notFound = () => new AppError("No tenés asignada la carga de este concepto para ese empleado.", 404, "ASSIGNED_HOURS_NOT_FOUND");

/** Permiso de ESTE usuario para ESTE concepto y empleado; nunca usa `employeeAccessWhere`. */
function authorizationFor(user: Express.AuthUser, { hourConceptId, employeeId }: Target): ManualBreakdownAuthorization {
  return {
    matchesRevision: (revision, expected, date) => matchesAssignedCellRevision({ employeeId, hourConceptId, date }, revision, expected),
    employeeWhere: responsibleEmployeeWhere(user, hourConceptId),
    lockWithin: (tx) => hourConceptResponsiblesRepository.lockLoadPermission(tx, user.id),
    auditNote: "Lo hizo como responsable de carga del concepto.",
  };
}

// Únicos rechazos del guardado que un responsable recibe tal cual: hablan de la
// celda o del período, sin horas base ni otros conceptos.
const PERIOD_CLOSED_MESSAGE = "El período está cerrado. Para modificarlo, consultá con RRHH.";
const PUBLIC_CODES = new Set(["PERIOD_CLOSED", "MANUAL_BREAKDOWN_STALE", "MANUAL_BREAKDOWN_AUTOMATIC_PENDING", "MANUAL_BREAKDOWN_CONCURRENT_CONFLICT"]);
const ACCOUNTING_CODES = new Set(["WITHIN_BASE_REQUIRES_BASE_HOURS", "WITHIN_BASE_EXCEEDS_BASE_HOURS"]);

/** HOUR_CONCEPT_RESPONSIBLES.md §4: lista cerrada de errores, sin cifras ni causa contable. */
async function withPublicErrors<T>(user: Express.AuthUser, target: Target, accountingMessage: string, operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (!(error instanceof AppError) || error.statusCode >= 500) throw error;
    if (PUBLIC_CODES.has(error.code)) throw new AppError(error.code === "PERIOD_CLOSED" ? PERIOD_CLOSED_MESSAGE : error.message, error.statusCode, error.code);
    if (ACCOUNTING_CODES.has(error.code)) {
      // Registro técnico para detectar sondeos: quién y sobre qué, nunca cuánto.
      console.warn(JSON.stringify({ level: "warn", event: "ASSIGNED_HOURS_REJECTED", userId: user.id, ...target }));
      throw new AppError(accountingMessage, 409, "ASSIGNED_HOURS_NOT_ALLOWED");
    }
    throw notFound();
  }
}

/** Carga de horas de los responsables de un concepto (docs/decisions/HOUR_CONCEPT_RESPONSIBLES.md). */
export const assignedHourConceptsService = {
  list(user: Express.AuthUser) {
    return repository.listConcepts(user);
  },

  async grid(hourConceptId: string, query: AssignedHourConceptGridQuery, user: Express.AuthUser) {
    const concept = await repository.findConcept(user, hourConceptId);
    if (!concept) throw notFound();
    const { employees, total, breakdowns, dayOffs, contemplated, closedEmployeeIds } = await repository.findGrid(user, hourConceptId, query);
    const items = employees.map((employee) => {
      const rows = breakdowns.filter((row) => row.employeeId === employee.id);
      // Lo que un franco excluye no se informa como «calculado»: revelaría el
      // franco. Se muestra lo que volvería a computar al restaurar.
      const cells = conceptDayCells(rows.filter((row) => !isDayOffExcludedBreakdown(toAccountingBreakdown(row), dayOffs)), dayOffs).get(hourConceptId);
      const minutesByDay = cells?.minutesByDay ?? {};
      return {
        employee,
        periodClosed: closedEmployeeIds.has(employee.id),
        minutesByDay,
        totalMinutes: Object.values(minutesByDay).reduce((sum, minutes) => sum + minutes, 0),
        manualMinutesByDay: cells?.manualMinutesByDay ?? {},
        automaticMinutesByDay: cells?.automaticMinutesByDay ?? {},
        accumulatedMinutesByDay: cells?.accumulatedMinutesByDay ?? {},
        // Con las filas completas, como la que compara el guardado, pero propia de cada celda.
        editRevisionByDay: Object.fromEntries(Object.entries(conceptEditRevisionsByDay(query.period, rows, dayOffs, contemplated.get(employee.id) ?? new Map()))
          .map(([day, revision]) => [day, assignedCellRevision({ employeeId: employee.id, hourConceptId, date: `${query.period}-${day.padStart(2, "0")}` }, revision)])),
      };
    });
    return {
      data: { concept, period: query.period, items },
      meta: { total, page: query.page, pageSize: query.take, hasMore: query.page * query.take < total },
    };
  },

  // Mismo guardado que la carga habitual (cierres, locks, revisión,
  // contabilidad, precedencia y auditoría); sólo cambian el permiso y los errores.
  async save(target: Target, input: SaveAssignedHoursInput, user: Express.AuthUser, audit?: AuditContext) {
    await withPublicErrors(user, target, "No se puede guardar esa cantidad de horas para este día. Verificala o consultá con RRHH.", () =>
      employeesService.upsertManualHourConceptBreakdown(target.employeeId, { ...input, hourConceptId: target.hourConceptId }, user, audit, authorizationFor(user, target)));
    return { saved: true };
  },

  revoke(target: Target, input: RevokeAssignedHoursInput, user: Express.AuthUser, audit?: AuditContext) {
    return withPublicErrors(user, target, "No se puede quitar la corrección de este día. Consultá con RRHH.", () =>
      employeesService.revokeManualHourConceptBreakdown(target.employeeId, { ...input, hourConceptId: target.hourConceptId }, user, audit, authorizationFor(user, target)));
  },
};
