import { z } from "zod";
import { calendarDateKeyQuerySchema, DATE_RANGE_ORDER_MESSAGE, isOrderedDateRange } from "../../shared/validation/dateRange";
import { parseNotificationCursor } from "./notificationListing";

export const periodQuerySchema = z.object({ period: z.string().regex(/^\d{4}-\d{2}$/) });
// Correcciones de Cierre mensual: período y estado se resuelven en el where
// (antes: fetch de las últimas 500 de todos los períodos + filtro en el
// cliente, que perdía en silencio correcciones del período fuera de esas 500).
export const closureSubmitSchema = z.object({ period: z.string().regex(/^\d{4}-\d{2}$/), employeeIds: z.array(z.string().uuid()).min(1).max(500) });
// Exportación para liquidación (MONTHLY_CLOSURE_HOURS_EXPORT_CM1.md): legajos
// elegidos (mismo tope que el cierre) o todos los cerrados del período. En
// "todos" la pantalla informa cuántos legajos va a exportar; si al exportar el
// backend encuentra otra cantidad (alguien cerró o reabrió entretanto) rechaza
// en vez de entregar un archivo distinto del confirmado.
/** Tope de legajos de una exportación por selección (el frontend lo valida con el mismo valor); "todos los cerrados" no lo tiene. */
export const CLOSURE_HOURS_EXPORT_MAX_SELECTED = 500;
export const closureHoursExportSchema = z.discriminatedUnion("scope", [
  z.object({ period: z.string().regex(/^\d{4}-\d{2}$/), scope: z.literal("SELECTED"), employeeIds: z.array(z.string().uuid()).min(1).max(CLOSURE_HOURS_EXPORT_MAX_SELECTED) }),
  z.object({ period: z.string().regex(/^\d{4}-\d{2}$/), scope: z.literal("ALL_CLOSED"), expectedEmployeeCount: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER), closedEmployeesFingerprint: z.string().regex(/^[0-9a-f]{64}$/) }),
]);
export type ClosureHoursExportInput = z.infer<typeof closureHoursExportSchema>;
export const reopenClosureSchema = z.object({ reason: z.string().trim().min(5).max(600), acknowledgeExportedHistory: z.boolean().default(false) });
// Etapa 9I: page/take real (antes take:200 fijo, sin paginación) — mismo
// tope máximo de take que shiftAlerts/otras listas chicas de la app (no hace
// falta un take grande acá, la campanita sólo necesita las últimas 10-20).
// Etapa "orden por fecha efectiva" (docs/decisions/NOTIFICATIONS_EVENT_ORDER.md):
// dateFrom/dateTo filtran por SystemNotification.eventAt (días Argentina,
// inclusive); `after` pide la página siguiente por cursor estable y
// `through` refresca la ventana ya visible. `page` queda para compatibilidad
// (sólo sin cursor). `take` máximo = NOTIFICATIONS_MAX_TAKE, que también
// acota el refresco de ventana.
export const NOTIFICATIONS_MAX_TAKE = 100;
const notificationCursorSchema = z.string().transform((value, ctx) => {
  const cursor = parseNotificationCursor(value);
  if (!cursor) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "La posición de la lista no es válida. Recargá la página." });
    return z.NEVER;
  }
  return cursor;
});
export const listNotificationsQuerySchema = z.object({
  status: z.enum(["NO_LEIDA", "LEIDA"]).optional(),
  dateFrom: calendarDateKeyQuerySchema("Desde").optional(),
  dateTo: calendarDateKeyQuerySchema("Hasta").optional(),
  after: notificationCursorSchema.optional(),
  through: notificationCursorSchema.optional(),
  page: z.coerce.number().int().positive().max(10000).default(1),
  take: z.coerce.number().int().positive().max(NOTIFICATIONS_MAX_TAKE).default(20),
})
  .refine(isOrderedDateRange, { message: DATE_RANGE_ORDER_MESSAGE })
  .refine((value) => !(value.after && value.through), { message: "No se puede pedir la página siguiente y refrescar la lista a la vez." })
  .refine((value) => value.page === 1 || (!value.after && !value.through), { message: "La paginación por número de página no se combina con la posición de la lista." });
/** `revision`: la que mostraba la pantalla (notificación agrupada de asistencia). */
export const readNotificationSchema = z.object({ revision: z.number().int().positive().optional() });
export type ListNotificationsQuery = z.infer<typeof listNotificationsQuerySchema>;
// Un turno sin horario fijo no tiene entrada, salida, tolerancias ni mínimo
// (docs/decisions/UNSCHEDULED_SHIFT_TEMPLATES.md): el alta no necesita enviarlos.
const TOLERANCE_FIELDS = ["entryToleranceBeforeMinutes", "entryToleranceAfterMinutes", "exitToleranceBeforeMinutes", "exitToleranceAfterMinutes"] as const;
const shiftTemplateBase = z.object({
  code: z.string().trim().min(2).max(30),
  name: z.string().trim().min(2).max(100),
  description: z.string().trim().max(500).optional().nullable(),
  categoryName: z.string().trim().max(60).optional().nullable(),
  // R3.1: grupo de turnos (lugar). null = sin grupo (válido); en PATCH, null desasigna.
  shiftGroupId: z.string().uuid().optional().nullable(),
  scheduleType: z.enum(["PROGRAMADO", "SIN_HORARIO_FIJO"]).default("PROGRAMADO"),
  controlsDailyAbsence: z.boolean().default(false),
  startTime: z.string().regex(/^\d{2}:\d{2}$/).optional().nullable(),
  endTime: z.string().regex(/^\d{2}:\d{2}$/).optional().nullable(),
  entryToleranceBeforeMinutes: z.coerce.number().int().min(0).max(180),
  entryToleranceAfterMinutes: z.coerce.number().int().min(0).max(180),
  exitToleranceBeforeMinutes: z.coerce.number().int().min(0).max(180),
  exitToleranceAfterMinutes: z.coerce.number().int().min(0).max(180),
  minimumMinutesForCompliance: z.coerce.number().int().min(0).max(1440).optional().nullable(),
  maximumInformativeMinutes: z.coerce.number().int().min(0).max(1440).optional().nullable(),
  missingOutAlertAfterMinutes: z.coerce.number().int().min(0).max(600).optional().nullable(),
  absoluteOpenShiftLimitMinutes: z.coerce.number().int().min(60).max(1440).default(1200),
  status: z.enum(["ACTIVO", "INACTIVO"]).default("ACTIVO"),
});
export const shiftTemplateSchema = z
  .preprocess(
    (value) => (value && typeof value === "object" && "scheduleType" in value && value.scheduleType === "SIN_HORARIO_FIJO"
      ? { ...Object.fromEntries(TOLERANCE_FIELDS.map((field) => [field, 0])), ...value }
      : value),
    shiftTemplateBase,
  )
  .superRefine((value, context) => {
    for (const field of ["startTime", "endTime"] as const) {
      if (value.scheduleType === "PROGRAMADO" && !value[field]) context.addIssue({ code: "custom", path: [field], message: "Indicá la entrada y la salida del turno" });
      if (value.scheduleType === "SIN_HORARIO_FIJO" && value[field]) context.addIssue({ code: "custom", path: [field], message: "Un turno sin horario fijo no lleva entrada ni salida" });
    }
  });
export const updateShiftTemplateSchema = shiftTemplateBase.partial().refine((value) => Object.keys(value).length > 0, { message: "Indicá al menos un dato para actualizar" });
const replacementDateKey = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Usá una fecha con formato AAAA-MM-DD").refine((value) => {
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}, "La fecha no existe");
const replaceShiftTemplateScheduleBase = z.object({
  effectiveFrom: replacementDateKey,
  startTime: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/),
  endTime: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/),
  code: z.string().trim().min(2).max(30),
  name: z.string().trim().min(2).max(100),
});
export const replaceShiftTemplateSchedulePreviewSchema = replaceShiftTemplateScheduleBase;
export const replaceShiftTemplateScheduleSchema = replaceShiftTemplateScheduleBase.extend({
  confirmationToken: z.string().regex(/^[0-9a-f]{64}$/, "Token de confirmación inválido"),
  acknowledgePendingDependencies: z.boolean().optional().default(false),
});
// Etapa 12B: clasificación estructurada, independiente del nombre libre
// (`name` sigue siendo sólo texto visible, nunca se usa para lógica). Sin
// `kind` en el body, queda en OTRO — mismo valor seguro que aplica la
// migración a las reglas existentes, nunca se infiere por nombre.
export const doubleHourRuleKindSchema = z.enum(["FERIADO", "DOMINGO", "JORNADA_ESPECIAL", "OTRO"]);
// Etapa 8B: employeeIds ya no es obligatorio — [] significa "sin restricción
// por persona" (alcanza a todos dentro del resto del alcance configurado).
// companyId/sectorId/costCenterId/positionId son todos opcionales y
// combinan con AND entre sí y con employeeIds (ver doubleHourRuleScopeWhere
// en timeEntries.repository.ts). `dates` sólo aplica cuando recurrenceType
// es FECHA — reemplaza el uso de fromDate como "la única fecha" de esas
// reglas (feriados, fechas manuales).
const doubleRuleBaseSchema = z.object({
  name: z.string().trim().min(2).max(120),
  recurrenceType: z.enum(["FECHA", "RANGO", "SEMANAL"]),
  fromDate: z.coerce.date(),
  toDate: z.coerce.date().optional().nullable(),
  weekdays: z.array(z.number().int().min(0).max(6)).max(7).default([]),
  multiplier: z.coerce.number().min(1).max(5).default(2),
  priority: z.coerce.number().int().min(0).max(1000).default(0),
  kind: doubleHourRuleKindSchema.default("OTRO"),
  companyId: z.string().uuid().optional().nullable(),
  sectorId: z.string().uuid().optional().nullable(),
  costCenterId: z.string().uuid().optional().nullable(),
  positionId: z.string().uuid().optional().nullable(),
  dates: z.array(z.object({ date: z.coerce.date(), isActive: z.boolean().default(true) })).max(500).optional(),
  employeeIds: z.array(z.string().uuid()).max(1000).default([]),
  // Sólo reglas FERIADO (lo valida el servicio contra la clasificación resultante).
  excludedEmployeeIds: z.array(z.string().uuid()).max(1000).default([]),
  reason: z.string().trim().min(2).max(600),
  status: z.enum(["ACTIVO", "INACTIVO"]).default("ACTIVO"),
});
export const doubleRuleSchema = doubleRuleBaseSchema.superRefine((value, ctx) => {
  if (value.recurrenceType === "FECHA" && !value.dates?.length) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Una regla de fechas específicas necesita al menos una fecha cargada.", path: ["dates"] });
  }
});
// Etapa 8C: la misma exigencia de doubleRuleSchema (FECHA necesita >=1 fecha)
// también aplica acá — sin esto, un PATCH que cambia recurrenceType a FECHA
// sin mandar `dates` dejaba la regla activa pero sin ninguna fecha que
// pudiera matchear jamás (ruleMatchesDate siempre false). El frontend ya
// manda `dates` junto con recurrenceType=FECHA en cada submit (nunca dispara
// esto en uso normal); esto sólo cierra el hueco para un caller directo.
export const updateDoubleRuleSchema = doubleRuleBaseSchema.partial().superRefine((value, ctx) => {
  if (Object.keys(value).length === 0) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Indicá al menos un dato para actualizar" });
  }
  if (value.recurrenceType === "FECHA" && !value.dates?.length) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Una regla de fechas específicas necesita al menos una fecha cargada.", path: ["dates"] });
  }
});
// Etapa 12B: `kind` opcional — sin mandarlo, calendarPreview se comporta
// exactamente igual que antes (sin filtro). Con `kind=FERIADO`, sólo
// devuelve reglas clasificadas como feriado — es el filtro que consumiría a
// futuro la pantalla de asignaciones de feriado de Turnos.
export const calendarRangeQuerySchema = z.object({ from: z.coerce.date(), to: z.coerce.date(), kind: doubleHourRuleKindSchema.optional() }).refine((value) => value.to >= value.from, { message: "'to' debe ser posterior o igual a 'from'" }).refine((value) => (value.to.getTime() - value.from.getTime()) / 86_400_000 <= 400, { message: "El rango de calendario no puede superar los 400 días" });
