import type { ShiftTemplate } from "../services/api/workforceApiService";

type TemplateTimes = { startTime: string | null; endTime: string | null };
export type ScheduledShiftTemplate = ShiftTemplate & { startTime: string; endTime: string };

/** false = turno sin horario fijo: no sirve como bloque de rotación ni como horario de un día puntual. */
export function hasFixedSchedule<T extends TemplateTimes>(template: T): template is T & { startTime: string; endTime: string } {
  return template.startTime !== null && template.endTime !== null;
}

/** Horario visible de un turno. */
export function shiftScheduleLabel(template: TemplateTimes): string {
  return hasFixedSchedule(template) ? `${template.startTime}–${template.endTime}` : "Sin horario fijo";
}
