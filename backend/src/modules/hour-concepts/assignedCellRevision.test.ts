import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { assignedCellRevision, matchesAssignedCellRevision } from "./assignedCellRevision";

const cell = { employeeId: "e1", hourConceptId: "c1", date: "2026-12-03" };
const inner = createHash("sha256").update("[[],[]]").digest("hex");

describe("revisión de celda del canal asignado", () => {
  it("es estable, propia de cada celda y no es la revisión habitual", () => {
    const own = assignedCellRevision(cell, inner);
    expect(assignedCellRevision({ ...cell }, inner)).toBe(own);
    const others = [{ ...cell, employeeId: "e2" }, { ...cell, hourConceptId: "c2" }, { ...cell, date: "2026-12-04" }].map((other) => assignedCellRevision(other, inner));
    expect(new Set([own, ...others, inner]).size).toBe(5);
    expect(own).toMatch(/^[a-f0-9]{64}$/);
    // Sin el secreto del servidor no se reconstruye a partir de datos supuestos.
    expect(own).not.toBe(createHash("sha256").update(JSON.stringify([cell.employeeId, cell.hourConceptId, cell.date, inner])).digest("hex"));
  });

  it("sólo acepta la revisión de esa celda y de ese estado", () => {
    const own = assignedCellRevision(cell, inner);
    expect(matchesAssignedCellRevision(cell, inner, own)).toBe(true);
    expect(matchesAssignedCellRevision({ ...cell, date: "2026-12-04" }, inner, own)).toBe(false);
    expect(matchesAssignedCellRevision({ ...cell, employeeId: "e2" }, inner, own)).toBe(false);
    expect(matchesAssignedCellRevision(cell, "b".repeat(64), own)).toBe(false);
    expect(matchesAssignedCellRevision(cell, inner, inner)).toBe(false);
    expect(matchesAssignedCellRevision(cell, inner, "ab")).toBe(false);
  });
});
