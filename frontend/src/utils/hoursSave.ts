import { ApiError } from "../services/api/apiClient";
import type { TimeEntry, TimeStatus } from "../types";

// Guardado de la carga horaria manual, compartido por la grilla de Carga de
// horas (EmployeeHoursPage) y la corrección desde Asistencia
// (MissingExitHoursModal): mismo payload, misma validación y mismos mensajes,
// sobre los mismos servicios (timeEntryApiService.save y
// employeeApiService.saveManualHourConceptBreakdown). Un único mecanismo.

export function timeEntrySaveErrorMessage(error: unknown) {
  if (error instanceof ApiError) {
    if (error.code === "TIME_ENTRY_DAY_BLOCKED_BY_NOVELTY") {
      return "Ese dia esta bloqueado por una novedad. Solo se permiten 0 hs salvo que se modifique la novedad.";
    }
    if (error.code === "TIME_ENTRY_DUPLICATED") {
      return "Ya existe una carga para esa persona, dia y tipo de hora.";
    }
    if (error.code === "TIME_ENTRY_CLOCK_HOURS_EXIST") {
      // La grilla quedó desactualizada: ese día ya tiene la fila del fichador
      // (p. ej. el 0 h de un vencimiento). Se corrige esa fila, no se crea otra.
      return "Ese día ya tiene horas registradas por el fichador. Actualizá la página y corregí esa carga.";
    }
    if (error.code === "TIME_ENTRY_LOCKED") {
      return "La carga ya esta aprobada o cerrada y no puede editarse.";
    }
    if (error.code === "HOUR_CONCEPT_NOT_ENABLED") {
      return "Ese tipo de hora no esta habilitado para este legajo.";
    }
    if (error.code === "MONTHLY_CLOSURE_LOCKED" || error.code === "PERIOD_CLOSED") {
      // Un período CERRADO bloquea horas nuevas para cualquier rol.
      return "El período está cerrado. Reabrilo desde Cierres mensuales para modificarlo.";
    }
    if (error.code === "RELATION_CONSTRAINT") {
      return "El legajo o el tipo de hora seleccionado ya no está disponible. Actualizá la página e intentá nuevamente.";
    }
  }
  return "No se pudo guardar la carga horaria. Revisa los datos e intenta nuevamente.";
}

export function manualBreakdownSaveErrorMessage(error: unknown) {
  if (error instanceof ApiError) {
    if (error.code === "PERIOD_CLOSED") {
      return "El período está cerrado. Reabrilo desde Cierres mensuales para modificarlo.";
    }
    if (error.code === "MANUAL_BREAKDOWN_CONCURRENT_CONFLICT") {
      return "Alguien más modificó esta carga al mismo tiempo. Volvé a intentar.";
    }
    // docs/decisions/WORKED_TIME_ACCOUNTING_MODEL.md: el backend ya redacta
    // estos dos rechazos de negocio en lenguaje de usuario (concepto y fecha).
    if (error.code === "WITHIN_BASE_REQUIRES_BASE_HOURS" || error.code === "WITHIN_BASE_EXCEEDS_BASE_HOURS") {
      return error.message;
    }
    return "No pudimos guardar la carga del concepto. Revisá los datos e intentá nuevamente.";
  }
  return "No pudimos guardar la carga del concepto. Intentá nuevamente.";
}

// Horas ingresadas a mano: no vacías y dentro de un día (mismo rango que el
// modal de conceptos adicionales). Sólo se exige en el contexto «problema de
// fichada», donde el campo arranca vacío en vez de con una sugerencia.
export function isExplicitHours(value: string) {
  if (!value.trim()) return false;
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric >= 0 && numeric <= 24;
}

/** Payload de Horas base (carga manual) tal como lo arma la grilla. */
export function baseHoursPayload(input: { employeeId: string; period: string; day: number; conceptId?: string; conceptName: string; hours: number; notes: string; status: TimeStatus }) {
  return {
    employeeId: input.employeeId,
    period: input.period,
    day: input.day,
    type: input.conceptName,
    hours: input.hours,
    notes: input.notes,
    status: input.status,
    conceptId: input.conceptId,
    isSpecial: false,
    origin: "MANUAL",
  } satisfies Omit<TimeEntry, "id">;
}
