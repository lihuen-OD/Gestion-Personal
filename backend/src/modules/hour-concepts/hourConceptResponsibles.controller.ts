import type { RequestHandler } from "express";
import { requestAuditContext } from "../../shared/audit/requestAuditContext";
import { requireParam } from "../../shared/http/params";
import type { ListHourConceptResponsiblesQuery, ListResponsibleCandidatesQuery } from "./hourConceptResponsibles.schemas";
import { hourConceptResponsiblesService } from "./hourConceptResponsibles.service";

// Sin caché de lectura: son permisos, la pantalla ve siempre el estado vigente.
export const hourConceptResponsiblesController = {
  list: (async (req, res) => {
    res.json(await hourConceptResponsiblesService.list(requireParam(req, "id"), req.query as unknown as ListHourConceptResponsiblesQuery));
  }) satisfies RequestHandler,

  detail: (async (req, res) => {
    res.json({ data: await hourConceptResponsiblesService.detail(requireParam(req, "id"), requireParam(req, "userId")) });
  }) satisfies RequestHandler,

  candidates: (async (req, res) => {
    res.json(await hourConceptResponsiblesService.listCandidates(requireParam(req, "id"), req.query as unknown as ListResponsibleCandidatesQuery));
  }) satisfies RequestHandler,

  save: (async (req, res) => {
    res.json({ data: await hourConceptResponsiblesService.save(requireParam(req, "id"), requireParam(req, "userId"), req.body, requestAuditContext(req)) });
  }) satisfies RequestHandler,

  revoke: (async (req, res) => {
    res.json({ data: await hourConceptResponsiblesService.revoke(requireParam(req, "id"), requireParam(req, "userId"), requestAuditContext(req)) });
  }) satisfies RequestHandler,
};
