/**
 * Obligación vigente en un feriado con convocatoria por defecto
 * (docs/decisions/HOLIDAY_DEFAULT_CONVOCATION.md §5). La comparten el guardado
 * de excepciones (qué incidentes dejaron de tener sustento) y los generadores
 * de incidentes (revalidación con el lock de jornada tomado): así un guardado
 * simultáneo nunca deja un incidente de alguien que no debía trabajar.
 */
import { argentinaCalendarDate } from "../../shared/datetime/argentinaTime";
import { loadEmployeeWorkdayContext, resolveEmployeeExpectedShift, type WorkdayContextReader } from "./expectedWorkday";
import { controlsDailyAbsence, pickEarliestFixedCandidate } from "./expectedShiftResolver";

/** Notas de las resoluciones automáticas por perder la obligación: si vuelve a existir, el incidente se restituye. */
export const HOLIDAY_RELEASED_NOTE = "Resuelto automáticamente: la persona no debía trabajar ese feriado.";
export const SCHEDULE_CHANGED_NOTE = "Resuelto automáticamente: el horario programado de esa fecha cambió.";

/** Inicios programados que obligan a cada persona ese feriado. Vacío: obligación de día, sin horario. Ausente: no debe trabajar. */
export type HolidayObligations = Map<string, Date[]>;

export async function loadHolidayObligations(db: WorkdayContextReader, employeeIds: string[], dateKey: string): Promise<HolidayObligations> {
  const date = argentinaCalendarDate(dateKey);
  const result: HolidayObligations = new Map();
  for (const [employeeId, context] of await loadEmployeeWorkdayContext(employeeIds, date, date, db)) {
    const resolution = resolveEmployeeExpectedShift(context, dateKey, "WORK_OBLIGATION");
    if (resolution.obligation === "SHIFT") {
      // Los turnos fijos no traen bloques: mismo inicio que elige workObligation.service.ts.
      const starts = resolution.blocks.length ? resolution.blocks : [pickEarliestFixedCandidate(dateKey, resolution.fixedCandidates)];
      result.set(employeeId, starts.flatMap((item) => (item ? [item.scheduledStartAt] : [])));
    } else if (resolution.obligation === "DAY" && resolution.unscheduledTemplate && controlsDailyAbsence(resolution.unscheduledTemplate)) {
      result.set(employeeId, []);
    } else if (resolution.convocation !== null && !context.dayOffDates.has(dateKey) && resolution.dayPlan?.kind !== "CONTINUATION") {
      // Convocado expresamente sin turno ese día: obligación de día (§20.1).
      result.set(employeeId, []);
    }
  }
  return result;
}

/** ¿Sigue obligada? Con `scheduledStartAt`, además ese inicio tiene que seguir vigente. */
export function isStillObligated(obligations: HolidayObligations, employeeId: string, scheduledStartAt?: Date): boolean {
  const starts = obligations.get(employeeId);
  return Boolean(starts && (!scheduledStartAt || starts.some((start) => start.getTime() === scheduledStartAt.getTime())));
}
