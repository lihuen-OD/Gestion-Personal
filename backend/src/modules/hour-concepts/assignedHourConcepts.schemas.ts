import { z } from "zod";
import { supportedPeriodSchema } from "../../shared/validation/period";
import { revokeManualHourConceptBreakdownSchema, upsertManualHourConceptBreakdownSchema } from "../employees/employees.schemas";

export const assignedHourConceptGridQuerySchema = z.object({
  period: supportedPeriodSchema,
  search: z.string().trim().max(120).optional(),
  page: z.coerce.number().int().positive().max(10_000).default(1),
  take: z.coerce.number().int().positive().max(50).default(25),
  sortBy: z.enum(["legajo", "employee"]).optional(),
  sortOrder: z.enum(["asc", "desc"]).default("asc"),
});

// Mismos campos que la carga habitual, con el concepto y el empleado en la
// ruta. La revisión es obligatoria: un responsable nunca pisa un valor que no vio.
const requiredRevision = { expectedRevision: upsertManualHourConceptBreakdownSchema.shape.expectedRevision.unwrap() };
export const saveAssignedHoursSchema = upsertManualHourConceptBreakdownSchema
  .pick({ date: true, minutes: true, observation: true })
  .extend(requiredRevision)
  .strict();
export const revokeAssignedHoursSchema = revokeManualHourConceptBreakdownSchema
  .pick({ date: true, observation: true })
  .extend(requiredRevision)
  .strict();

export type AssignedHourConceptGridQuery = z.infer<typeof assignedHourConceptGridQuerySchema>;
export type SaveAssignedHoursInput = z.infer<typeof saveAssignedHoursSchema>;
export type RevokeAssignedHoursInput = z.infer<typeof revokeAssignedHoursSchema>;
