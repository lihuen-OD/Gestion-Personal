import { describe, expect, it } from "vitest";
import { listEmployeeDayOffsQuerySchema, saveEmployeeDayOffsSchema, transferEmployeeDayOffSchema } from "./employeeDayOff.schemas";

const EMP = "11111111-1111-4111-8111-111111111111";
const TPL = "22222222-2222-4222-8222-222222222222";

describe("employeeDayOff.schemas", () => {
  it("listado histórico por período con paginación acotada", () => {
    expect(listEmployeeDayOffsQuerySchema.parse({ period: "2026-11" })).toEqual({ period: "2026-11", page: 1, take: 200 });
    expect(listEmployeeDayOffsQuerySchema.safeParse({ period: "2026-13" }).success).toBe(false);
    expect(listEmployeeDayOffsQuerySchema.safeParse({ period: "2026-11", take: "501" }).success).toBe(false);
  });

  it("guardado por fecha: estado deseado por persona, horario opcional de 0..10 turnos", () => {
    expect(saveEmployeeDayOffsSchema.parse({ date: "2026-11-05", employees: [{ employeeId: EMP, dayOff: true }] }).employees[0]).toEqual({ employeeId: EMP, dayOff: true, blocks: [] });
    expect(saveEmployeeDayOffsSchema.safeParse({ date: "2026-11-05", employees: [{ employeeId: EMP, dayOff: false, blocks: [{ shiftTemplateId: TPL }, { shiftTemplateId: TPL }] }] }).success).toBe(true);
    expect(saveEmployeeDayOffsSchema.safeParse({ date: "2026-11-05", employees: [] }).success).toBe(false);
    expect(saveEmployeeDayOffsSchema.safeParse({ date: "2026-11-05", employees: [{ employeeId: EMP, dayOff: false, blocks: Array(11).fill({ shiftTemplateId: TPL }) }] }).success).toBe(false);
    expect(saveEmployeeDayOffsSchema.safeParse({ date: "05/11/2026", employees: [{ employeeId: EMP, dayOff: true }] }).success).toBe(false);
  });

  it("traslado: fechas distintas", () => {
    expect(transferEmployeeDayOffSchema.safeParse({ employeeId: EMP, fromDate: "2026-11-05", toDate: "2026-11-06" }).success).toBe(true);
    expect(transferEmployeeDayOffSchema.safeParse({ employeeId: EMP, fromDate: "2026-11-05", toDate: "2026-11-05" }).success).toBe(false);
  });
});
