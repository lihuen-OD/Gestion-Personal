import type { RequestHandler } from "express";
import { employeeDayOffService } from "./employeeDayOff.service";
import type { ListEmployeeDayOffsQuery } from "./employeeDayOff.schemas";

export const employeeDayOffController = {
  list: (async (req, res) => {
    const result = await employeeDayOffService.list(req.query as unknown as ListEmployeeDayOffsQuery, req.user!);
    res.json({ data: result.items, meta: result.meta });
  }) satisfies RequestHandler,
};
