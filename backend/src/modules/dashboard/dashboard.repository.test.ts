import { describe, expect, it, vi, beforeEach } from "vitest";
import type { Mock } from "vitest";
import { prisma } from "../../shared/prisma/client";
import { dashboardRepository } from "./dashboard.repository";

vi.mock("../../shared/prisma/client", () => ({
  prisma: {
    timeEntry: { aggregate: vi.fn() },
    // MANUAL_BREAKDOWN_PRECEDENCE.md: findMany lee los puntos de corte de las MANUAL.
    hourConceptBreakdown: { groupBy: vi.fn(), findMany: vi.fn().mockResolvedValue([]) },
    employee: { groupBy: vi.fn() },
    // Francos (EMPLOYEE_DAY_OFF.md §7): sin francos en el período no se resta nada.
    employeeDayOff: { findMany: vi.fn().mockResolvedValue([]) },
    novelty: { findMany: vi.fn().mockResolvedValue([]) },
  },
}));

const mockedPrisma = prisma as unknown as { timeEntry: { aggregate: Mock }; hourConceptBreakdown: { groupBy: Mock }; employee: { groupBy: Mock } };

beforeEach(() => {
  vi.clearAllMocks();
});

// docs/decisions/WORKED_TIME_ACCOUNTING_MODEL.md: "Horas cargadas" es el total
// trabajado real del período = Horas base + conceptos ADDITIVE_TO_WORKED_TOTAL.
// Nunca suma conceptos WITHIN_BASE (ya están dentro de la base).
describe("sumLoadedHours — KPI 'horas cargadas' = base + horas adicionales", () => {
  it("base: TimeEntry NORMAL_BASE APROBADO/EN_REVISION, con período y scope del usuario", async () => {
    mockedPrisma.timeEntry.aggregate.mockResolvedValue({ _sum: { hours: { toString: () => "40" } } });
    mockedPrisma.hourConceptBreakdown.groupBy.mockResolvedValue([]);

    await dashboardRepository.sumLoadedHours("2026-08", { costCenterId: { in: ["cc-1"] } });

    expect(mockedPrisma.timeEntry.aggregate).toHaveBeenCalledWith({
      where: {
        period: "2026-08",
        employee: { costCenterId: { in: ["cc-1"] } },
        status: { in: ["APROBADO", "EN_REVISION"] },
        hourConcept: { systemRole: "NORMAL_BASE" },
      },
      _sum: { hours: true },
    });
  });

  it("adicionales: sólo conceptos ADDITIVE_TO_WORKED_TOTAL sin RECHAZADO (nunca WITHIN_BASE)", async () => {
    mockedPrisma.timeEntry.aggregate.mockResolvedValue({ _sum: { hours: null } });
    mockedPrisma.hourConceptBreakdown.groupBy.mockResolvedValue([]);

    await dashboardRepository.sumLoadedHours("2026-08", { costCenterId: { in: ["cc-1"] } });

    expect(mockedPrisma.hourConceptBreakdown.groupBy).toHaveBeenCalledWith({
      by: ["employeeId", "date", "day", "hourConceptId", "source", "workShiftId"],
      where: {
        period: "2026-08",
        employee: { costCenterId: { in: ["cc-1"] } },
        status: { not: "RECHAZADO" },
        hourConcept: { workTreatment: "ADDITIVE_TO_WORKED_TOTAL" },
      },
      _sum: { minutes: true },
    });
  });

  it("devuelve los insumos reales (nunca inflados por Hora Especial)", async () => {
    mockedPrisma.timeEntry.aggregate.mockResolvedValue({ _sum: { hours: { toString: () => "8" } } });
    mockedPrisma.hourConceptBreakdown.groupBy.mockResolvedValue([additiveGroup("AUTOMATIC", 60)]);

    await expect(dashboardRepository.sumLoadedHours("2026-08", {})).resolves.toEqual({ baseHours: 8, additiveMinutes: 60 });
  });

  // docs/decisions/MANUAL_BREAKDOWN_PRECEDENCE.md: una corrección MANUAL
  // reemplaza a los AUTOMATIC del mismo concepto, persona y fecha.
  it("precedencia manual: la corrección reemplaza al automático de su fecha y concepto, sin tocar otras claves", async () => {
    mockedPrisma.timeEntry.aggregate.mockResolvedValue({ _sum: { hours: { toString: () => "8" } } });
    mockedPrisma.hourConceptBreakdown.groupBy.mockResolvedValue([
      additiveGroup("AUTOMATIC", 180),
      additiveGroup("MANUAL", 0),
      additiveGroup("AUTOMATIC", 45, "2026-08-11"),
    ]);

    await expect(dashboardRepository.sumLoadedHours("2026-08", {})).resolves.toEqual({ baseHours: 8, additiveMinutes: 45 });
  });
});

function additiveGroup(source: "MANUAL" | "AUTOMATIC", minutes: number, dateKey = "2026-08-10") {
  return { employeeId: "emp-1", date: new Date(`${dateKey}T00:00:00.000Z`), day: Number(dateKey.slice(8)), hourConceptId: "colectivo", source, _sum: { minutes } };
}

// Etapa 14E.1: `countTotal`+`countActive` (2 `Employee.count` separados)
// colapsados en `countTotalAndActive` (1 `groupBy`) — parte de la reducción
// de 15 a 14 queries en `calculateMetrics`. Ver docs/decisions/
// DASHBOARD_METRICS_PERFORMANCE_14E1.md.
describe("countTotalAndActive — colapsa countTotal+countActive en 1 groupBy (Etapa 14E.1)", () => {
  it("agrupa por status con _count._all, respetando el accessWhere recibido", async () => {
    mockedPrisma.employee.groupBy.mockResolvedValue([]);

    await dashboardRepository.countTotalAndActive({ costCenterId: { in: ["sec-1"] } });

    expect(mockedPrisma.employee.groupBy).toHaveBeenCalledWith({
      by: ["status"],
      where: { costCenterId: { in: ["sec-1"] } },
      _count: { _all: true },
    });
  });

  it("con accessWhere vacío (RRHH), no agrega ningún filtro extra", async () => {
    mockedPrisma.employee.groupBy.mockResolvedValue([]);

    await dashboardRepository.countTotalAndActive({});

    expect(mockedPrisma.employee.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({ where: {} }),
    );
  });
});

// Etapa 4 de cobertura (NOVELTY_COVERAGE_ENGINE.md §6.3): toDate nulo es un
// único día — una ausencia de un día de un mes anterior ya no se cuenta en
// todos los meses siguientes.
describe("findPeriodAbsenceDateRanges — toDate nulo es un único día", () => {
  it("sólo trae novedades sin fecha hasta cuya fecha cae en el período", async () => {
    await dashboardRepository.findPeriodAbsenceDateRanges("2026-11", {});
    const where = (prisma as unknown as { novelty: { findMany: Mock } }).novelty.findMany.mock.calls[0]![0].where;
    const start = new Date("2026-11-01T00:00:00.000Z");
    expect(where.fromDate).toEqual({ lt: new Date("2026-12-01T00:00:00.000Z") });
    expect(where.OR).toEqual([{ toDate: { gte: start } }, { toDate: null, fromDate: { gte: start } }]);
  });
});
