import type { RequestHandler } from "express";
import { requestAuditContext } from "../../shared/audit/requestAuditContext";
import { requireParam } from "../../shared/http/params";
import { clearEmployeeReadCaches } from "../employees/employees.controller";
import { clearWorkedTimeDerivedReadCaches } from "../time-entries/workedTimeReadCaches";
import type { AssignedHourConceptGridQuery } from "./assignedHourConcepts.schemas";
import { assignedHourConceptsService } from "./assignedHourConcepts.service";

const target = (req: Parameters<RequestHandler>[0]) => ({ hourConceptId: requireParam(req, "conceptId"), employeeId: requireParam(req, "employeeId") });

// Las lecturas no tienen caché: una revocación rige en la request siguiente.
// Las escrituras limpian las mismas cachés que la carga habitual.
export const assignedHourConceptsController = {
  list: (async (req, res) => {
    res.json({ data: await assignedHourConceptsService.list(req.user!) });
  }) satisfies RequestHandler,

  grid: (async (req, res) => {
    res.json(await assignedHourConceptsService.grid(requireParam(req, "conceptId"), req.query as unknown as AssignedHourConceptGridQuery, req.user!));
  }) satisfies RequestHandler,

  save: (async (req, res) => {
    const data = await assignedHourConceptsService.save(target(req), req.body, req.user!, requestAuditContext(req));
    clearEmployeeReadCaches();
    clearWorkedTimeDerivedReadCaches();
    res.json({ data });
  }) satisfies RequestHandler,

  revoke: (async (req, res) => {
    const data = await assignedHourConceptsService.revoke(target(req), req.body, req.user!, requestAuditContext(req));
    clearEmployeeReadCaches();
    clearWorkedTimeDerivedReadCaches();
    res.json({ data });
  }) satisfies RequestHandler,
};
