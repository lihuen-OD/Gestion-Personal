import type { RequestHandler } from "express";
import { requestAuditContext } from "../../shared/audit/requestAuditContext";
import { clearShiftAlertReadCaches } from "../shifts/shiftAlert.cache";
import { clearNoveltyCoverageReadCaches } from "../novelties/noveltyCoverageReadCaches";
import { clearNotificationsListCache } from "../workforce-management/workforce.cache";
import { employeeDayOffService } from "./employeeDayOff.service";
import type { EmployeeDayOffsByDateQuery, ListEmployeeDayOffsQuery } from "./employeeDayOff.schemas";

// Un franco reinterpreta obligaciones y horas (grilla, resumen, cierres) y
// puede crear/resolver alertas con su notificación (EMPLOYEE_DAY_OFF.md §14, §20).
function clearDerivedCaches() {
  clearNoveltyCoverageReadCaches();
  clearShiftAlertReadCaches();
  clearNotificationsListCache();
}

export const employeeDayOffController = {
  list: (async (req, res) => {
    const result = await employeeDayOffService.list(req.query as unknown as ListEmployeeDayOffsQuery, req.user!);
    res.json({ data: result.items, meta: result.meta });
  }) satisfies RequestHandler,

  byDate: (async (req, res) => {
    const result = await employeeDayOffService.byDate(req.query as unknown as EmployeeDayOffsByDateQuery, req.user!);
    res.json({ data: { date: result.date, items: result.items }, meta: result.meta });
  }) satisfies RequestHandler,

  save: (async (req, res) => {
    const data = await employeeDayOffService.save(req.body, req.user!, requestAuditContext(req));
    clearDerivedCaches();
    res.json({ data });
  }) satisfies RequestHandler,

  transfer: (async (req, res) => {
    const data = await employeeDayOffService.transfer(req.body, req.user!, requestAuditContext(req));
    clearDerivedCaches();
    res.json({ data });
  }) satisfies RequestHandler,
};
