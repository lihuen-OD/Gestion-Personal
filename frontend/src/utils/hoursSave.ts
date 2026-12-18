import { ApiError } from "../services/api/apiClient";
import type { TimeEntry, TimeStatus } from "../types";
import { DAY_DURATION_MAX_MINUTES, parseDurationInput } from "./duration";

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
    // TRANSACTION_TIMEOUT: el mensaje por código (apiClient) aclara que no se guardó nada.
    if (error.code === "WITHIN_BASE_REQUIRES_BASE_HOURS" || error.code === "WITHIN_BASE_EXCEEDS_BASE_HOURS" || error.code === "MANUAL_BREAKDOWN_STALE" || error.code === "MANUAL_BREAKDOWN_AUTOMATIC_PENDING" || error.code === "TRANSACTION_TIMEOUT") {
      return error.message;
    }
    // Carga de conceptos asignados: el backend también los redacta, sin dar la causa.
    if (error.code.startsWith("ASSIGNED_HOURS_")) return error.message;
    return "No pudimos guardar la carga del concepto. Revisá los datos e intentá nuevamente.";
  }
  return "No pudimos guardar la carga del concepto. Intentá nuevamente.";
}

// Horas base escritas como duración HH:MM (DurationInput): minutos exactos
// entre 00:00 y 24:00. Vacío no es cero: para registrar cero se escribe 00:00.
export const BASE_HOURS_LIMITS = { minMinutes: 0, maxMinutes: DAY_DURATION_MAX_MINUTES } as const;

/** Minutos de Horas base escritos, o un mensaje para mostrar si falta o es inválido. */
export function baseHoursMinutes(text: string): { minutes: number } | { error: string } {
  const result = parseDurationInput(text, BASE_HOURS_LIMITS);
  if (result.kind === "value") return { minutes: result.minutes };
  if (result.kind === "empty") return { error: "Ingresá las horas trabajadas (HH:MM). Para registrar cero, escribí 00:00." };
  return { error: result.message };
}

/** Payload de Horas base (carga manual) tal como lo arma la grilla: minutos exactos. */
export function baseHoursPayload(input: { employeeId: string; period: string; day: number; conceptId?: string; conceptName: string; minutes: number; notes: string; status: TimeStatus }) {
  return {
    employeeId: input.employeeId,
    period: input.period,
    day: input.day,
    type: input.conceptName,
    hours: input.minutes / 60,
    totalMinutes: input.minutes,
    notes: input.notes,
    status: input.status,
    conceptId: input.conceptId,
    isSpecial: false,
    origin: "MANUAL",
  } satisfies Omit<TimeEntry, "id">;
}
