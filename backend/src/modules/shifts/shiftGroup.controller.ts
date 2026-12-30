import type { RequestHandler } from "express";
import { requestAuditContext } from "../../shared/audit/requestAuditContext";
import { requireParam } from "../../shared/http/params";
import { clearShiftTemplatesReadCache } from "../workforce-management/workforce.cache";
import type { FlexibleEvaluationsQuery, ListShiftGroupsQuery, PendingEvaluationsQuery } from "./shiftGroup.schemas";
import { shiftGroupEvaluationModeService } from "./shiftGroupEvaluationMode.service";
import { shiftGroupService } from "./shiftGroup.service";
import { roles } from "../../shared/security/roles";
import { requestShiftGroupScope } from "./shiftGroupAccess";

// Sin caché propia (catálogo chico, se lee al abrir la configuración). Toda
// escritura invalida el catálogo de plantillas (workforce.cache.ts), que
// incluye código, nombre, orden y estado del grupo de cada plantilla.
export const shiftGroupController = {
  list: (async (req, res) => {
    const data = await shiftGroupService.list(req.query as unknown as ListShiftGroupsQuery, await requestShiftGroupScope(req));
    // La modalidad de evaluación la administra sólo RRHH: a los demás roles no se les informa.
    const modes = req.user?.role === roles.rrhh ? await shiftGroupEvaluationModeService.overview() : null;
    res.json({ data: modes ? data.map((group) => ({ ...group, evaluation: modes.get(group.id) ?? { mode: "NORMAL", next: null } })) : data });
  }) satisfies RequestHandler,

  create: (async (req, res) => {
    const data = await shiftGroupService.create(req.body, requestAuditContext(req));
    clearShiftTemplatesReadCache();
    res.status(201).json({ data });
  }) satisfies RequestHandler,

  update: (async (req, res) => {
    const data = await shiftGroupService.update(requireParam(req, "id"), req.body, requestAuditContext(req));
    clearShiftTemplatesReadCache();
    res.json({ data });
  }) satisfies RequestHandler,

  evaluationMode: (async (req, res) => {
    res.json({ data: await shiftGroupEvaluationModeService.get(requireParam(req, "id")) });
  }) satisfies RequestHandler,

  setEvaluationMode: (async (req, res) => {
    res.json({ data: await shiftGroupEvaluationModeService.set(requireParam(req, "id"), req.body, requestAuditContext(req)) });
  }) satisfies RequestHandler,

  flexibleEvaluations: (async (req, res) => {
    res.json({ data: await shiftGroupEvaluationModeService.evaluations(requireParam(req, "id"), req.query as unknown as FlexibleEvaluationsQuery) });
  }) satisfies RequestHandler,

  pendingEvaluations: (async (req, res) => {
    res.json({ data: await shiftGroupEvaluationModeService.pendingEvaluations(requireParam(req, "id"), req.query as unknown as PendingEvaluationsQuery) });
  }) satisfies RequestHandler,

  retryPendingEvaluations: (async (req, res) => {
    res.json({ data: await shiftGroupEvaluationModeService.retryPendingEvaluations(requireParam(req, "id"), requestAuditContext(req)) });
  }) satisfies RequestHandler,

  remove: (async (req, res) => {
    const data = await shiftGroupService.remove(requireParam(req, "id"), requestAuditContext(req));
    clearShiftTemplatesReadCache();
    res.json({ data });
  }) satisfies RequestHandler,
};
