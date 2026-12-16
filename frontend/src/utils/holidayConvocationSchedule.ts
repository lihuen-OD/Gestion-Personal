import type { HolidayWorkExpectedSchedule } from "../services/api/holidayWorkAssignmentApiService";
import { previewLabels } from "./shiftRotationPreview";

/**
 * Turno REAL de un candidato el día del feriado (WORKED_TIME_ACCOUNTING_MODEL.md
 * §20): misma tabla que valida el backend al guardar. Sin plantilla en la
 * convocatoria, rige este turno. Sólo una rotación con conflicto exige
 * plantilla; sin turno ese día (sin turno, SIN_TURNO, descanso o día sin
 * configurar de la rotación) se convoca sin plantilla y sólo se controla la
 * ausencia del día completo. Con convocatoria por defecto
 * (HOLIDAY_DEFAULT_CONVOCATION.md), convocar a quien termina una jornada
 * nocturna también exige plantilla: la continuación no es un ingreso nuevo.
 */
export function scheduleRequiresTemplate(schedule: HolidayWorkExpectedSchedule | null | undefined, convokedByDefault = false): boolean {
  return !schedule || schedule.kind === "ROTATION_CONFLICT" || (convokedByDefault && schedule.kind === "ROTATION_CONTINUATION");
}

const blocksLabel = (schedule: HolidayWorkExpectedSchedule) => schedule.blocks.map((block) => `${block.code} ${block.startTime}–${block.endTime}`).join(" + ");

// Con convocatoria por defecto estas filas no están convocadas: la aclaración de qué se controla sólo vale en el modelo expreso.
export function expectedScheduleLabel(schedule: HolidayWorkExpectedSchedule | null | undefined, convokedByDefault = false): string {
  if (!schedule) return "Sin datos";
  switch (schedule.kind) {
    case "FIXED":
      return `Turno fijo: ${blocksLabel(schedule)}`;
    case "ROTATION_SHIFTS":
      return `Rotación: ${blocksLabel(schedule)}`;
    case "ROTATION_REST":
      return `Descanso de su rotación${convokedByDefault ? "" : " (sin plantilla, se controla sólo la ausencia del día)"}`;
    case "ROTATION_CONTINUATION":
      return `Continuación de jornada de su rotación${convokedByDefault ? "" : " (sin plantilla, se controla sólo la ausencia del día)"}`;
    case "ROTATION_MISSING":
      return `Rotación sin turno ese día${schedule.planReason ? ` (${previewLabels.planIssue(schedule.planReason)?.replace(/\.$/, "")})` : ""}${convokedByDefault ? "" : "; sin plantilla, se controla sólo la ausencia del día"}`;
    case "ROTATION_CONFLICT":
      return `Conflicto en su rotación${schedule.planReason ? `: ${previewLabels.planIssue(schedule.planReason)?.replace(/\.$/, "")}` : ""}`;
    case "INDIVIDUAL_WORKDAY":
      return schedule.blocks.length ? `Franco quitado: ${blocksLabel(schedule)}` : "Franco quitado (sin horario cargado)";
    case "UNSCHEDULED":
      return `Turno sin horario fijo${convokedByDefault ? "" : " (se controla sólo la ausencia del día)"}`;
    case "NONE":
      return convokedByDefault ? "Sin turno ese día" : "Sin turno (se controla sólo la ausencia del día)";
  }
}
