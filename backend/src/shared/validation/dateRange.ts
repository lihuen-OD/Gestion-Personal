import { z } from "zod";

// Filtro Desde/Hasta por días calendario Argentina ("AAAA-MM-DD", ambos
// extremos inclusive). Lo comparten los listados que filtran por la fecha del
// hecho (Notificaciones por `eventAt`, Alertas de turnos por `actualAt`); la
// traducción a instantes es `argentinaDateRangeBounds` (argentinaTime.ts).
export const calendarDateKeyQuerySchema = (label: string) => z.string().regex(/^\d{4}-\d{2}-\d{2}$/, `La fecha «${label}» debe tener el formato AAAA-MM-DD.`).refine((value) => {
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}, `La fecha «${label}» no es una fecha válida.`);

export const DATE_RANGE_ORDER_MESSAGE = "La fecha «Desde» no puede ser posterior a «Hasta».";

export function isOrderedDateRange(value: { dateFrom?: string; dateTo?: string }) {
  return !value.dateFrom || !value.dateTo || value.dateFrom <= value.dateTo;
}
