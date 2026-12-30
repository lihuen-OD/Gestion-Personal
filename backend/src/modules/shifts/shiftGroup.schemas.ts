import { z } from "zod";
import { calendarDaysBetweenKeys, isCalendarDateKey } from "../../shared/datetime/argentinaTime";

/**
 * Grupos de turnos (R3.1, docs/decisions/SHIFT_ROTATION_AUDIT_PLAN.md §23).
 * Código y nombre se normalizan antes de validar y de guardar: sin espacios
 * en los extremos y con espacios internos colapsados (la base lo exige con un
 * CHECK de forma). El código, además, se guarda en MAYÚSCULAS: es un
 * identificador, no un texto visible. La unicidad sin distinguir mayúsculas
 * la valida el servicio (shiftGroup.service.ts) y la garantizan en la base
 * los índices únicos sobre lower(code) y lower(name).
 */
export function normalizeShiftGroupText(value: string): string {
  return value.trim().replace(/\s+/g, " ");
}

const code = z.string().transform((value) => normalizeShiftGroupText(value).toUpperCase()).pipe(z.string().min(2, "El código debe tener al menos 2 caracteres").max(30));
const name = z.string().transform(normalizeShiftGroupText).pipe(z.string().min(2, "El nombre debe tener al menos 2 caracteres").max(60));
const sortOrder = z.coerce.number().int().min(0).max(9999);
export const shiftGroupStatusSchema = z.enum(["ACTIVO", "INACTIVO"]);

export const createShiftGroupSchema = z.object({
  code,
  name,
  sortOrder: sortOrder.default(0),
});

export const updateShiftGroupSchema = z
  .object({ code, name, sortOrder, status: shiftGroupStatusSchema })
  .partial()
  .refine((value) => Object.keys(value).length > 0, { message: "Indicá al menos un dato para actualizar" });

export const listShiftGroupsQuerySchema = z.object({
  status: shiftGroupStatusSchema.optional(),
});

const dateKey = z.string().refine(isCalendarDateKey, "Indicá una fecha válida (AAAA-MM-DD)");

/** Modalidad de evaluación (SMART_ATTENDANCE_NOTIFICATIONS.md §B). `shadow` sólo tiene sentido en NORMAL. */
export const setEvaluationModeSchema = z
  .object({ mode: z.enum(["NORMAL", "FLEXIBLE_DIFERIDO"]), shadow: z.boolean().default(false), effectiveFrom: dateKey })
  .refine((value) => value.mode === "NORMAL" || !value.shadow, { message: "La prueba en sombra sólo corresponde a la modalidad normal", path: ["shadow"] });

/** Una fila por persona y día: `take` acotado. */
const pagination = { page: z.coerce.number().int().min(1).max(100_000).default(1), take: z.coerce.number().int().min(1).max(100).default(50) };

export const pendingEvaluationsQuerySchema = z.object(pagination);

export const flexibleEvaluationsQuerySchema = z
  .object({ dateFrom: dateKey, dateTo: dateKey, ...pagination })
  .refine((value) => value.dateFrom <= value.dateTo, { message: "La fecha «Desde» no puede ser posterior a «Hasta»", path: ["dateFrom"] })
  .refine((value) => value.dateFrom > value.dateTo || calendarDaysBetweenKeys(value.dateFrom, value.dateTo) <= 31, { message: "Elegí un rango de hasta 31 días", path: ["dateTo"] });

export type SetEvaluationModeInput = z.infer<typeof setEvaluationModeSchema>;
export type FlexibleEvaluationsQuery = z.infer<typeof flexibleEvaluationsQuerySchema>;
export type PendingEvaluationsQuery = z.infer<typeof pendingEvaluationsQuerySchema>;
export type CreateShiftGroupInput = z.infer<typeof createShiftGroupSchema>;
export type UpdateShiftGroupInput = z.infer<typeof updateShiftGroupSchema>;
export type ListShiftGroupsQuery = z.infer<typeof listShiftGroupsQuerySchema>;
