import { Router } from "express";
import { requireAuth } from "../../middlewares/auth";
import { requireAnyRole } from "../../middlewares/authorization";
import { asyncHandler } from "../../shared/http/asyncHandler";
import { roles } from "../../shared/security/roles";
import { validateQuery } from "../../shared/validation/validateQuery";
import { employeeDayOffController as c } from "./employeeDayOff.controller";
import { listEmployeeDayOffsQuerySchema } from "./employeeDayOff.schemas";

// docs/decisions/EMPLOYEE_DAY_OFF.md §19: los francos manuales son históricos y
// de sólo lectura (un franco nuevo es un Descanso de la rotación). Los tres
// niveles operativos los leen, siempre dentro de employeeAccessWhere.
export const employeeDayOffsRouter = Router();
employeeDayOffsRouter.use(requireAuth);

const operational = [roles.rrhh, roles.supervision, roles.cargaHoraria];

employeeDayOffsRouter.get("/", requireAnyRole(operational), validateQuery(listEmployeeDayOffsQuerySchema), asyncHandler(c.list));
