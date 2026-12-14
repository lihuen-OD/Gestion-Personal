import { describe, expect, it } from "vitest";
import { listEmployeeDayOffsQuerySchema } from "./employeeDayOff.schemas";

describe("employeeDayOff.schemas", () => {
  it("listado histórico por período con paginación acotada", () => {
    expect(listEmployeeDayOffsQuerySchema.parse({ period: "2026-11" })).toEqual({ period: "2026-11", page: 1, take: 200 });
    expect(listEmployeeDayOffsQuerySchema.safeParse({ period: "2026-13" }).success).toBe(false);
    expect(listEmployeeDayOffsQuerySchema.safeParse({ period: "2026-11", take: "501" }).success).toBe(false);
  });
});
