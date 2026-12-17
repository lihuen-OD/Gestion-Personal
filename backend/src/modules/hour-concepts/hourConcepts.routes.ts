import { Router } from "express";
import { requireAuth } from "../../middlewares/auth";
import { requireAnyRole } from "../../middlewares/authorization";
import { asyncHandler } from "../../shared/http/asyncHandler";
import { adminRoles, roles } from "../../shared/security/roles";
import { deletionConfirmationSchema } from "../../shared/deletion/deletionPlan";
import { validateBody } from "../../shared/validation/validateRequest";
import { validateQuery } from "../../shared/validation/validateQuery";
import { hourConceptsController } from "./hourConcepts.controller";
import { hourConceptResponsiblesController } from "./hourConceptResponsibles.controller";
import { listHourConceptResponsiblesQuerySchema, listResponsibleCandidatesQuerySchema, saveHourConceptResponsibleSchema } from "./hourConceptResponsibles.schemas";
import {
  createHourConceptSchema,
  enableHourConceptEmployeesSchema,
  listHourConceptEmployeesQuerySchema,
  listHourConceptsQuerySchema,
  updateHourConceptSchema,
} from "./hourConcepts.schemas";

export const hourConceptsRouter = Router();

hourConceptsRouter.use(requireAuth);

hourConceptsRouter.get("/", validateQuery(listHourConceptsQuerySchema), asyncHandler(hourConceptsController.list));
// Debe declararse antes de cualquier GET /:id futuro: "next-code" es una
// operación de catálogo, no un identificador de concepto.
hourConceptsRouter.get("/next-code", requireAnyRole(adminRoles), asyncHandler(hourConceptsController.nextCode));
hourConceptsRouter.post("/", requireAnyRole(adminRoles), validateBody(createHourConceptSchema), asyncHandler(hourConceptsController.create));
hourConceptsRouter.patch("/:id", requireAnyRole(adminRoles), validateBody(updateHourConceptSchema), asyncHandler(hourConceptsController.update));
// Eliminación definitiva: borra el concepto y su historial específico en una
// transacción (hourConcepts.service.ts::remove). Para conservar la historia
// se deshabilita (PATCH status INACTIVO), no se elimina.
hourConceptsRouter.delete("/:id", requireAnyRole(adminRoles), asyncHandler(hourConceptsController.remove));
// Eliminación controlada: vista previa y confirmación con la huella del plan.
hourConceptsRouter.get("/:id/deletion-preview", requireAnyRole(adminRoles), asyncHandler(hourConceptsController.deletionPreview));
hourConceptsRouter.post("/:id/deletion", requireAnyRole(adminRoles), validateBody(deletionConfirmationSchema), asyncHandler(hourConceptsController.executeDeletion));
// Empleados habilitados para el concepto (Etapa 8G) — mismo criterio de
// lectura cruzada que /employees: RRHH/supervisión/carga horaria.
hourConceptsRouter.get(
  "/:id/employees",
  requireAnyRole([roles.rrhh, roles.supervision, roles.cargaHoraria]),
  validateQuery(listHourConceptEmployeesQuerySchema),
  asyncHandler(hourConceptsController.listEmployees),
);
// Habilitar/quitar empleados desde el propio concepto (Etapa 8N) — mutación,
// mismo criterio de rol que crear/editar el concepto (solo RRHH).
hourConceptsRouter.post(
  "/:id/employees",
  requireAnyRole(adminRoles),
  validateBody(enableHourConceptEmployeesSchema),
  asyncHandler(hourConceptsController.enableEmployees),
);
hourConceptsRouter.delete(
  "/:id/employees/:employeeId",
  requireAnyRole(adminRoles),
  asyncHandler(hourConceptsController.disableEmployee),
);
// Responsables de carga del concepto (docs/decisions/HOUR_CONCEPT_RESPONSIBLES.md):
// lectura y escritura sólo de RRHH.
hourConceptsRouter.get("/:id/responsibles", requireAnyRole(adminRoles), validateQuery(listHourConceptResponsiblesQuerySchema), asyncHandler(hourConceptResponsiblesController.list));
hourConceptsRouter.get("/:id/responsible-candidates", requireAnyRole(adminRoles), validateQuery(listResponsibleCandidatesQuerySchema), asyncHandler(hourConceptResponsiblesController.candidates));
hourConceptsRouter.get("/:id/responsibles/:userId", requireAnyRole(adminRoles), asyncHandler(hourConceptResponsiblesController.detail));
hourConceptsRouter.put(
  "/:id/responsibles/:userId",
  requireAnyRole(adminRoles),
  validateBody(saveHourConceptResponsibleSchema),
  asyncHandler(hourConceptResponsiblesController.save),
);
hourConceptsRouter.delete("/:id/responsibles/:userId", requireAnyRole(adminRoles), asyncHandler(hourConceptResponsiblesController.revoke));
