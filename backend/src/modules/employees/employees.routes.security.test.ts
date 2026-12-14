import type { Request, RequestHandler, Response, Router } from "express";
import { describe, expect, it, vi } from "vitest";
import { AppError } from "../../shared/errors/AppError";
import { roles } from "../../shared/security/roles";
import { employeesRouter } from "./employees.routes";

function authorizationFor(router: Router, path: string): RequestHandler {
  const layer = router.stack.find((item) => item.route?.path === path);
  if (!layer?.route?.stack[0]) throw new Error(`Route not found: ${path}`);
  return layer.route.stack[0].handle;
}

function invoke(handler: RequestHandler, role: string) {
  const next = vi.fn();
  handler({ user: { id: "user-1", role } } as unknown as Request, {} as Response, next);
  return next.mock.calls[0]?.[0] as AppError | undefined;
}

describe("employee detail route security", () => {
  for (const path of ["/:id", "/:id/overview", "/:id/overview-details", "/:id/field-history", "/:id/block-history"]) {
    it(`Nivel 3 recibe 403 en ${path}`, () => {
      expect(invoke(authorizationFor(employeesRouter, path), roles.cargaHoraria)).toMatchObject({ statusCode: 403, code: "FORBIDDEN" });
      expect(invoke(authorizationFor(employeesRouter, path), roles.rrhh)).toBeUndefined();
    });
  }

  it("A6: ubicaciones de trabajo — lectura RRHH/Supervisión, escritura sólo RRHH", () => {
    const read = authorizationFor(employeesRouter, "/:id/work-locations");
    expect(invoke(read, roles.rrhh)).toBeUndefined();
    expect(invoke(read, roles.supervision)).toBeUndefined();
    expect(invoke(read, roles.cargaHoraria)).toMatchObject({ statusCode: 403 });
    for (const [method, path] of [["post", "/:id/work-locations"], ["post", "/:id/work-locations/:locationId/change"], ["post", "/:id/work-locations/:locationId/end"], ["patch", "/:id/work-locations/:locationId"]] as const) {
      const layer = employeesRouter.stack.find((item) => item.route?.path === path && (item.route as unknown as { methods: Record<string, boolean> }).methods[method]);
      const handler = layer!.route!.stack[0]!.handle;
      expect(invoke(handler, roles.rrhh)).toBeUndefined();
      expect(invoke(handler, roles.supervision)).toMatchObject({ statusCode: 403 });
      expect(invoke(handler, roles.cargaHoraria)).toMatchObject({ statusCode: 403 });
    }
  });

  it("Nivel 3 conserva acceso a options y time-grid", () => {
    expect(invoke(authorizationFor(employeesRouter, "/options"), roles.cargaHoraria)).toBeUndefined();
    expect(invoke(authorizationFor(employeesRouter, "/:id/time-grid"), roles.cargaHoraria)).toBeUndefined();
  });

  it("Nivel 3 puede operar breakdowns manuales sujeto al scope del servicio", () => {
    expect(invoke(authorizationFor(employeesRouter, "/:id/hour-concept-breakdowns/manual"), roles.cargaHoraria)).toBeUndefined();
  });

  // Restaurar el cálculo automático: mismos roles que corregir (no se amplían
  // permisos; MANUAL_BREAKDOWN_PRECEDENCE.md).
  it("restaurar el cálculo automático usa los mismos roles que la corrección manual", () => {
    const handler = authorizationFor(employeesRouter, "/:id/hour-concept-breakdowns/manual/revoke");
    for (const role of [roles.rrhh, roles.supervision, roles.cargaHoraria]) expect(invoke(handler, role)).toBeUndefined();
  });

  it("Nivel 3 puede recalcular breakdowns automáticos sujeto al scope del servicio", () => {
    expect(invoke(authorizationFor(employeesRouter, "/:id/hour-concept-breakdowns/recalculate-automatic"), roles.cargaHoraria)).toBeUndefined();
  });
});

// 2026-11-17: Organigramas pasó a ser sólo de Nivel 1. GET /org-chart es su
// único consumidor, así que Nivel 2 tampoco puede leerlo por API directa.
describe("GET /org-chart — sólo Nivel 1", () => {
  it("Nivel 1 accede; Nivel 2 y Nivel 3 reciben 403", () => {
    const handler = authorizationFor(employeesRouter, "/org-chart");
    expect(invoke(handler, roles.rrhh)).toBeUndefined();
    expect(invoke(handler, roles.supervision)).toMatchObject({ statusCode: 403, code: "FORBIDDEN" });
    expect(invoke(handler, roles.cargaHoraria)).toMatchObject({ statusCode: 403, code: "FORBIDDEN" });
  });

  it("Nivel 2 conserva los endpoints de Legajos de su área", () => {
    for (const path of ["/:id", "/:id/overview", "/summary", "/options"]) {
      expect(invoke(authorizationFor(employeesRouter, path), roles.supervision)).toBeUndefined();
    }
  });
});
