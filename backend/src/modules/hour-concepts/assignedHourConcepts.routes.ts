import { Router } from "express";
import { requireAuth } from "../../middlewares/auth";
import { requireAnyRole } from "../../middlewares/authorization";
import { createRateLimiter } from "../../middlewares/rateLimiter";
import { asyncHandler } from "../../shared/http/asyncHandler";
import { validateQuery } from "../../shared/validation/validateQuery";
import { validateBody } from "../../shared/validation/validateRequest";
import { assignedHourConceptsController } from "./assignedHourConcepts.controller";
import { assignedHourConceptGridQuerySchema, revokeAssignedHoursSchema, saveAssignedHoursSchema } from "./assignedHourConcepts.schemas";
import { RESPONSIBLE_ROLES } from "./hourConceptResponsibility";

/**
 * Carga de horas de los responsables de un concepto
 * (docs/decisions/HOUR_CONCEPT_RESPONSIBLES.md). Separada de /employees: acá
 * nunca se lee ni se amplía el alcance habitual.
 */
export const assignedHourConceptsRouter = Router();

export const ASSIGNED_HOURS_WRITE_WINDOW_MS = 5 * 60_000;
export const ASSIGNED_HOURS_WRITE_MAX = 150;

// Por usuario ya autenticado: una persona cargando rápido (una celda cada 2 s)
// no lo alcanza; un sondeo automático, sí. En memoria del proceso, como los demás.
const writeLimiter = createRateLimiter({
  windowMs: ASSIGNED_HOURS_WRITE_WINDOW_MS,
  max: ASSIGNED_HOURS_WRITE_MAX,
  keyGenerator: (req) => `assigned-hours:${req.user!.id}`,
  rejection: { code: "ASSIGNED_HOURS_RATE_LIMITED", message: "Hiciste muchas cargas seguidas. Esperá unos minutos y volvé a intentar." },
});

assignedHourConceptsRouter.use(requireAuth, requireAnyRole([...RESPONSIBLE_ROLES]));

assignedHourConceptsRouter.get("/", asyncHandler(assignedHourConceptsController.list));
assignedHourConceptsRouter.get("/:conceptId/grid", validateQuery(assignedHourConceptGridQuerySchema), asyncHandler(assignedHourConceptsController.grid));
assignedHourConceptsRouter.put("/:conceptId/employees/:employeeId/hours", writeLimiter, validateBody(saveAssignedHoursSchema), asyncHandler(assignedHourConceptsController.save));
assignedHourConceptsRouter.post("/:conceptId/employees/:employeeId/hours/revoke", writeLimiter, validateBody(revokeAssignedHoursSchema), asyncHandler(assignedHourConceptsController.revoke));
