import { describe, expect, it, vi } from "vitest";
import type { Mock } from "vitest";
import { prisma } from "../../shared/prisma/client";
import { normalHoursReconciliationRepository as repository } from "./normalHoursReconciliation.repository";

vi.mock("../../shared/prisma/client", () => ({ prisma: { timeEntry: { findMany: vi.fn().mockResolvedValue([]) } } }));
const findMany = (prisma as unknown as { timeEntry: { findMany: Mock } }).timeEntry.findMany;

// Revisión Codex, hallazgo 3: el análisis de conciliación carga las filas
// vinculadas a una jornada y también las que tienen una corrección con punto
// de corte aunque no tengan workShiftId. Las cargas manuales históricas (sin
// corrección ni jornada) siguen afuera.
describe("normalHoursReconciliationRepository.findNormalEntriesForEmployee", () => {
  it("hallazgo 3 — incluye filas con jornada o con corrección registrada (aunque workShiftId sea null)", async () => {
    const bounds = { start: new Date("2026-09-01T00:00:00.000Z"), end: new Date("2026-10-01T00:00:00.000Z") };

    await repository.findNormalEntriesForEmployee("employee-1", "concept-normal", bounds);

    const where = findMany.mock.calls[0]![0].where as Record<string, unknown>;
    expect(where).toMatchObject({
      employeeId: "employee-1",
      hourConceptId: "concept-normal",
      OR: [{ workShiftId: { not: null } }, { manualCorrection: { isNot: null } }],
      date: { gte: bounds.start, lt: bounds.end },
    });
    expect(where).not.toHaveProperty("workShiftId");
  });
});
