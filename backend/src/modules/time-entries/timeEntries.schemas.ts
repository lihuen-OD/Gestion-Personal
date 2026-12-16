import { z } from "zod";
import { supportedPeriodSchema } from "../../shared/validation/period";
import { sortQueryShape } from "../../shared/validation/listSort";

export const approvalStatusSchema = z.enum(["BORRADOR", "PENDIENTE", "EN_REVISION", "APROBADO", "RECHAZADO", "DEVUELTO", "CERRADO"]);

// "Por registro" (view=flat) ordena por cualquiera de estas keys; "Por
// persona" (view=byEmployee) pagina empleados, así que sólo legajo/empleado
// aplican — el resto cae al orden default de esa vista.
export const timeEntryListSortKeys = ["legajo", "employee", "date", "hourConcept", "hours", "status"] as const;
export const employeeRowSortKeys = ["legajo", "employee"] as const;

export const listTimeEntriesQuerySchema = z.object({
  employeeId: z.string().uuid().optional(),
  hourConceptId: z.string().uuid().optional(),
  status: approvalStatusSchema.optional(),
  period: z.string().regex(/^\d{4}-\d{2}$/).optional(),
  search: z.string().trim().optional(),
  costCenterId: z.string().uuid().optional(),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
  view: z.enum(["flat", "byEmployee"]).default("flat"),
  page: z.coerce.number().int().positive().max(10000).default(1),
  take: z.coerce.number().int().positive().max(500).default(200),
  ...sortQueryShape(timeEntryListSortKeys),
});

export const timeEntriesSummaryQuerySchema = z.object({
  period: z.string().regex(/^\d{4}-\d{2}$/).optional(),
});

export const attendanceSummaryQuerySchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});

export const attendanceObservationsQuerySchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  search: z.string().trim().max(100).optional(),
  type: z.enum(["ALL", "SHIFT", "PUNCH", "INACTIVITY"]).default("ALL"),
  reviewStatus: z.enum(["PENDIENTE", "RESUELTA", "DESCARTADA", "ALL"]).default("PENDIENTE"),
  before: z.coerce.date().optional(),
  take: z.coerce.number().int().min(1).max(50).default(10),
});

export const resolveAttendanceObservationSchema = z.object({
  resolution: z.enum(["RESUELTA", "DESCARTADA"]),
  reason: z.string().trim().min(2).max(800),
});

export const timeEntriesPeriodEmployeesQuerySchema = z.object({
  period: supportedPeriodSchema,
  search: z.string().trim().optional(),
  costCenterId: z.string().uuid().optional(),
  page: z.coerce.number().int().positive().max(10000).default(1),
  take: z.coerce.number().int().positive().max(100).default(25),
  ...sortQueryShape(employeeRowSortKeys),
});

// Duración de Horas base: `minutes` (entero, unidad canónica; lo que envía el
// campo HH:MM) o `hours` decimal (compatibilidad). Nunca las dos. Se
// normalizan a ambos campos: `minutes` exacto y `hours = minutes / 60`, así
// 8:17 llega como 497 minutos sin pasar por un decimal redondeado
// (docs/decisions/MANUAL_BREAKDOWN_PRECEDENCE.md §Duraciones).
const timeEntryMinutesSchema = z.number().int().min(0).max(24 * 60);
const timeEntryHoursSchema = z.coerce.number().min(0).max(24);

function exactlyOneDuration(value: { hours?: number; minutes?: number }, ctx: z.RefinementCtx, required: boolean) {
  const sent = Number(value.hours !== undefined) + Number(value.minutes !== undefined);
  if (sent > 1 || (required && sent === 0)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["minutes"], message: "Send exactly one of hours or minutes" });
  }
}

function normalizedDuration(value: { hours?: number; minutes?: number }) {
  if (value.minutes !== undefined) return { hours: value.minutes / 60, minutes: value.minutes };
  if (value.hours !== undefined) return { hours: value.hours, minutes: Math.round(value.hours * 60) };
  return {};
}

export const createTimeEntrySchema = z.object({
  employeeId: z.string().uuid(),
  hourConceptId: z.string().uuid(),
  date: z.coerce.date(),
  hours: timeEntryHoursSchema.optional(),
  minutes: timeEntryMinutesSchema.optional(),
  observation: z.string().trim().max(800).optional().nullable(),
})
  .superRefine((value, ctx) => exactlyOneDuration(value, ctx, true))
  .transform(({ hours, minutes, ...rest }) => ({ ...rest, ...(normalizedDuration({ hours, minutes }) as { hours: number; minutes: number }) }));

export const updateTimeEntrySchema = z.object({
  hourConceptId: z.string().uuid().optional(),
  date: z.coerce.date().optional(),
  hours: timeEntryHoursSchema.optional(),
  minutes: timeEntryMinutesSchema.optional(),
  observation: z.string().trim().max(800).optional().nullable(),
})
  .superRefine((value, ctx) => exactlyOneDuration(value, ctx, false))
  .transform(({ hours, minutes, ...rest }) => ({ ...rest, ...normalizedDuration({ hours, minutes }) }));

export const timeEntriesExportQuerySchema = z.object({
  period: z.string().regex(/^\d{4}-\d{2}$/),
  employeeId: z.string().uuid().optional(),
  includeInReview: z.coerce.boolean().default(false),
});

export const workShiftSourceSchema = z.enum(["ADMIN", "PORTAL_DNI", "PUBLIC_CLOCK_PHOTO", "KIOSK", "BIOTIME", "FACIAL"]);

const workShiftBaseSchema = z.object({
  employeeId: z.string().uuid().optional(),
  dni: z.string().trim().min(6).max(20).optional(),
  hourConceptId: z.string().uuid().optional(),
  startAt: z.coerce.date(),
  endAt: z.coerce.date(),
  source: workShiftSourceSchema.default("ADMIN"),
  observation: z.string().trim().max(800).optional().nullable(),
});

export const previewWorkShiftSchema = workShiftBaseSchema.refine((value) => Boolean(value.employeeId || value.dni), {
  message: "employeeId or dni is required",
  path: ["employeeId"],
});

export const createWorkShiftSchema = workShiftBaseSchema.extend({
  confirm: z.literal(true).default(true),
}).refine((value) => Boolean(value.employeeId || value.dni), {
  message: "employeeId or dni is required",
  path: ["employeeId"],
});

/** Mínimo de caracteres de la búsqueda del fichador: único para nombre, apellido y DNI. */
export const CLOCK_SEARCH_MIN_LENGTH = 2;

export const clockEmployeeSearchQuerySchema = z.object({
  search: z.string().trim().min(CLOCK_SEARCH_MIN_LENGTH).max(80),
});

export const clockByEmployeeSchema = z.object({
  employeeId: z.string().uuid(),
});

export const clockFaceValidationStatusSchema = z.enum([
  "VALID",
  "NO_FACE",
  "MULTIPLE_FACES",
  "LOW_LIGHT",
  "FACE_TOO_SMALL",
  "CAMERA_ERROR",
]);

// Etapa 6K: el fichador ya no pide tipo de jornada — sólo registra Horas
// normales (HC-NORMAL / systemRole NORMAL_BASE), resuelto internamente por el
// backend. `hourConceptId` queda opcional únicamente por compatibilidad con
// clientes viejos; si llega, el servicio exige que resuelva al concepto
// canónico (ver `resolveShiftConcept` en timeEntries.service.ts) y rechaza
// explícitamente cualquier otro concepto adicional.
export const clockPhotoPunchSchema = z.object({
  requestId: z.string().uuid(),
  employeeId: z.string().uuid(),
  punchType: z.enum(["IN", "OUT"]),
  hourConceptId: z.string().uuid().optional(),
  photo: z.string().min(200).max(4_500_000),
  thumbnail: z.string().min(100).max(600_000).optional(),
  faceValidationStatus: clockFaceValidationStatusSchema,
  faceDetectionScore: z.coerce.number().min(0).max(1).optional(),
  device: z.object({
    userAgent: z.string().trim().max(600).optional(),
    platform: z.string().trim().max(120).optional(),
    language: z.string().trim().max(40).optional(),
    cameraLabel: z.string().trim().max(180).optional(),
  }).optional(),
  // R4.4 (SHIFT_ROTATION_AUDIT_PLAN.md §25.6): sólo para SALIDA. Confirma la
  // salida de una jornada abierta cuando el fichador la había señalado como
  // posible olvido de salida; ligada a esa jornada y a ese bloque siguiente
  // (el servidor revalida todo con el contexto actual). Sin el campo, el
  // contrato es idéntico al anterior.
  exitConfirmation: z.object({
    openShiftId: z.string().uuid(),
    nextBlockKey: z.string().min(1).max(120),
  }).optional(),
}).refine((value) => !value.exitConfirmation || value.punchType === "OUT", { message: "La confirmación de salida sólo aplica a una salida.", path: ["exitConfirmation"] });

export const clockPunchAttemptParamsSchema = z.object({
  requestId: z.string().uuid(),
});

export const adminCloseWorkShiftSchema = z.object({
  endAt: z.coerce.date(),
  reason: z.string().trim().min(2).max(800),
});

export const adminWorkShiftReasonSchema = z.object({
  reason: z.string().trim().min(2).max(800),
});

export type ListTimeEntriesQuery = z.infer<typeof listTimeEntriesQuerySchema>;
export type TimeEntriesSummaryQuery = z.infer<typeof timeEntriesSummaryQuerySchema>;
export type AttendanceSummaryQuery = z.infer<typeof attendanceSummaryQuerySchema>;
export type AttendanceObservationsQuery = z.infer<typeof attendanceObservationsQuerySchema>;
export type ResolveAttendanceObservationInput = z.infer<typeof resolveAttendanceObservationSchema>;
export type TimeEntriesPeriodEmployeesQuery = z.infer<typeof timeEntriesPeriodEmployeesQuerySchema>;
// `minutes` es opcional para los llamadores internos que siguen pasando horas
// decimales; el repositorio lo deriva con el mismo redondeo que el schema.
export type CreateTimeEntryInput = Omit<z.infer<typeof createTimeEntrySchema>, "minutes"> & { minutes?: number };
export type UpdateTimeEntryInput = Omit<z.infer<typeof updateTimeEntrySchema>, "minutes" | "hours"> & { hours?: number; minutes?: number };
export type TimeEntriesExportQuery = z.infer<typeof timeEntriesExportQuerySchema>;
export type PreviewWorkShiftInput = z.infer<typeof previewWorkShiftSchema>;
export type CreateWorkShiftInput = z.infer<typeof createWorkShiftSchema>;
export type ClockEmployeeSearchQuery = z.infer<typeof clockEmployeeSearchQuerySchema>;
export type ClockByEmployeeInput = z.infer<typeof clockByEmployeeSchema>;
export type ClockPhotoPunchInput = z.infer<typeof clockPhotoPunchSchema>;
export type AdminCloseWorkShiftInput = z.infer<typeof adminCloseWorkShiftSchema>;
export type AdminWorkShiftReasonInput = z.infer<typeof adminWorkShiftReasonSchema>;

// Fichada sobre horas cargadas a mano (docs/decisions/MANUAL_HOURS_VS_CLOCK_PUNCH.md).
export const manualHoursConflictsQuerySchema = z.object({
  period: z.string().regex(/^\d{4}-\d{2}$/),
  employeeId: z.string().uuid().optional(),
});

export const resolveManualHoursConflictSchema = z.object({
  decision: z.enum(["KEEP_MANUAL", "USE_CLOCK"]),
});

export type ManualHoursConflictsQuery = z.infer<typeof manualHoursConflictsQuerySchema>;
export type ResolveManualHoursConflictInput = z.infer<typeof resolveManualHoursConflictSchema>;
