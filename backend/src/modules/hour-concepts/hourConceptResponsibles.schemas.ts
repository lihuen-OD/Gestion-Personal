import { z } from "zod";

export const MAX_RESPONSIBLE_EMPLOYEES = 500;

const pageShape = {
  page: z.coerce.number().int().positive().max(10_000).default(1),
  take: z.coerce.number().int().positive().max(50).default(20),
};
export const listHourConceptResponsiblesQuerySchema = z.object(pageShape);
export const listResponsibleCandidatesQuerySchema = z.object({ ...pageShape, search: z.string().trim().max(120).optional() });
export type ListHourConceptResponsiblesQuery = z.infer<typeof listHourConceptResponsiblesQuerySchema>;
export type ListResponsibleCandidatesQuery = z.infer<typeof listResponsibleCandidatesQuerySchema>;

// Alta o modificación del responsable de un concepto. El alcance es siempre
// explícito. `expectedUpdatedAt`: versión que vio quien edita (null = alta).
export const saveHourConceptResponsibleSchema = z.object({
  coversAllEmployees: z.boolean(),
  employeeIds: z.array(z.string().uuid()).max(MAX_RESPONSIBLE_EMPLOYEES).default([]),
  expectedUpdatedAt: z.string().datetime().nullable(),
}).strict().superRefine((value, ctx) => {
  if (value.coversAllEmployees && value.employeeIds.length) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["employeeIds"], message: "No se indican empleados cuando el alcance es todos los habilitados." });
  }
  if (!value.coversAllEmployees && !value.employeeIds.length) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["employeeIds"], message: "Elegí al menos un empleado." });
  }
});

export type SaveHourConceptResponsibleInput = z.infer<typeof saveHourConceptResponsibleSchema>;
