import { z } from "zod";

export const employeeDayOffStatusSchema = z.enum(["ACTIVO", "CANCELADO"]);

// Francos manuales históricos (sólo lectura, EMPLOYEE_DAY_OFF.md §19).
export const listEmployeeDayOffsQuerySchema = z.object({
  period: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
  status: employeeDayOffStatusSchema.optional(),
  page: z.coerce.number().int().positive().max(10000).default(1),
  take: z.coerce.number().int().positive().max(500).default(200),
});

export type ListEmployeeDayOffsQuery = z.infer<typeof listEmployeeDayOffsQuerySchema>;
