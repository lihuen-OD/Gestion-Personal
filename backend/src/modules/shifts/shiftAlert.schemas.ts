import { z } from "zod";
import { calendarDateKeyQuerySchema, DATE_RANGE_ORDER_MESSAGE, isOrderedDateRange } from "../../shared/validation/dateRange";

export const shiftAlertTypeSchema = z.enum([
  "INGRESO_TARDE",
  "SALIDA_ANTICIPADA",
  "SALIDA_TARDIA",
  "TURNO_NO_IDENTIFICADO",
  "SHIFT_NOT_ENABLED_FOR_EMPLOYEE",
  "POSSIBLE_SHIFT_CONFIGURATION_MISSING",
  "JORNADA_INSUFICIENTE",
  "JORNADA_EXTENDIDA",
  "DESCANSO_INSUFICIENTE",
  "POSIBLE_OLVIDO_SALIDA",
  // Etapa 10B: faltaban en este schema Zod aunque ya existían en el enum de
  // Prisma y se generaban en producción (workShiftEvaluationRunner.ts,
  // notifyClassificationAlerts) — bloqueaban el filtro ?type=... con 400
  // (hallazgo 10A §11.4).
  "CONCEPTO_NO_HABILITADO",
  "SEGMENTO_SIN_CLASIFICAR",
  // Etapa 13A: ingreso antes del horario/tolerancia del turno asignado.
  "INGRESO_ANTICIPADO",
  "JORNADA_FUERA_DE_TURNO",
  // docs/decisions/EMPLOYEE_DAY_OFF.md §9: jornada registrada en un día de franco.
  "ACTIVIDAD_EN_FRANCO",
  // docs/decisions/MANUAL_HOURS_VS_CLOCK_PUNCH.md: fichada sobre horas cargadas a mano.
  "ACTIVIDAD_SOBRE_CARGA_MANUAL",
  // R4.5 (SHIFT_ROTATION_AUDIT_PLAN.md §25.7): trabajo sin turno programado
  // (informativa, ya resuelta) e ingreso antes de la ventana de un bloque.
  "TRABAJO_NO_PROGRAMADO",
  "INGRESO_FUERA_DE_VENTANA",
  "POSIBLE_INGRESO_TARDE",
  "POSIBLE_SALIDA_ANTICIPADA",
  "HORARIO_NO_IDENTIFICADO",
]);

export const shiftAlertSeveritySchema = z.enum(["INFO", "ADVERTENCIA", "CRITICA"]);

export const listShiftAlertsQuerySchema = z.object({
  employeeId: z.string().uuid().optional(),
  workShiftId: z.string().uuid().optional(),
  type: shiftAlertTypeSchema.optional(),
  severity: shiftAlertSeveritySchema.optional(),
  status: z.enum(["PENDIENTE", "RESUELTA", "DESCARTADA", "ALL"]).default("PENDIENTE"),
  search: z.string().trim().max(100).optional(),
  // Desde/Hasta: días calendario Argentina, inclusive, sobre `actualAt` (el
  // instante del hecho que originó la alerta y el que muestra la pantalla;
  // también es el `eventAt` de su notificación). Nunca sobre `createdAt`, que
  // sólo ordena y pagina.
  dateFrom: calendarDateKeyQuerySchema("Desde").optional(),
  dateTo: calendarDateKeyQuerySchema("Hasta").optional(),
  before: z.coerce.date().optional(),
  take: z.coerce.number().int().min(1).max(50).default(20),
}).refine(isOrderedDateRange, { message: DATE_RANGE_ORDER_MESSAGE });

export const resolveShiftAlertSchema = z.object({
  resolution: z.enum(["RESUELTA", "DESCARTADA"]),
  reason: z.string().trim().min(2).max(800),
});

export type ListShiftAlertsQuery = z.infer<typeof listShiftAlertsQuerySchema>;
export type ResolveShiftAlertInput = z.infer<typeof resolveShiftAlertSchema>;
