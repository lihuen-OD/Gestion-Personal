import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaTransactionClient } from "../../shared/prisma/client";
import { loadEmployeeWorkdayContext, type EmployeeWorkdayContext, type WorkdayShiftTemplate } from "../shifts/expectedWorkday";
import { resolveRotationDayPlan } from "../shifts/rotationPlan";
import type { LoadedRotationTemplate } from "../shifts/rotationPlan.loader";
import { computeNoveltyCoverage, type NoveltyCoverageSpec } from "./noveltyCoverage.service";

// Sólo se simula la lectura del contexto: la resolución de la jornada, la
// convocatoria y el motor de cobertura son los reales.
vi.mock("../shifts/expectedWorkday", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../shifts/expectedWorkday")>()),
  loadEmployeeWorkdayContext: vi.fn(),
}));

const HOLIDAY = "2027-03-24";
const day = (key: string) => new Date(`${key}T00:00:00.000Z`);
const template: WorkdayShiftTemplate = { id: "tpl", code: "MANANA", startTime: "08:00", endTime: "16:00", crossesMidnight: false, expectedMinutes: 480, status: "ACTIVO" };
const fixed = (weekdays: number[] = []) => ({ status: "HABILITADO" as const, effectiveFrom: day("2027-01-01"), effectiveTo: null, weekdays, template });
const db = { laborMovement: { findMany: vi.fn(async () => [{ employeeId: "e", type: "ALTA", effectiveFrom: day("2027-01-01") }]) } } as unknown as PrismaTransactionClient;

/** Rotación de una semana cuyo miércoles (el feriado) es `kind`. */
function rotation(kind: "REST" | "CONTINUATION" | "SHIFT"): NonNullable<EmployeeWorkdayContext["rotation"]> {
  const blocks = kind === "SHIFT" ? [{ blockIndex: 0, template: { ...template, code: "MANANA" } as unknown as LoadedRotationTemplate }] : [];
  return {
    memberships: [{ employeeId: "e", rotationId: "r", crewId: "c", effectiveFrom: "2027-01-04", effectiveTo: null }],
    rotations: [{
      id: "r", code: "R", status: "ACTIVO", crews: [{ id: "c", code: "A", status: "ACTIVO" }],
      versions: [{ id: "v", rotationId: "r", cycleLengthWeeks: 1, anchorWeekStart: "2027-01-04", effectiveFrom: "2027-01-04", effectiveTo: null, days: [{ id: "d", crewId: "c", cycleWeekIndex: 0, weekday: 3, kind, blocks }] }],
    }],
  };
}

function context(overrides: Partial<EmployeeWorkdayContext> = {}): EmployeeWorkdayContext {
  return { employeeId: "e", assignments: [fixed()], dayOffDates: new Set(), convocations: new Map(), defaultConvokedDates: new Set([HOLIDAY]), regimes: [], holidays: new Map([[HOLIDAY, "IN_SCOPE"]]), ...overrides };
}

const spec: NoveltyCoverageSpec = {
  key: "n",
  employeeId: "e",
  fromDate: day(HOLIDAY),
  toDate: day(HOLIDAY),
  quantityMinutes: null,
  type: { coverageMode: "FIXED_MINUTES", coverageFixedMinutes: 360, coverageDayRule: "EVERY_DAY", coverageWeekdays: [], coverageOnDayOff: "NO_COVERAGE", coverageOnHoliday: "ONLY_IF_CONVOKED", coverageAppliesSpecialHours: false, coverageCountsTowardTotal: true, realWorkCompatibility: "COMPATIBLE" },
};
const coverageWith = async (overrides: Partial<EmployeeWorkdayContext>) => {
  vi.mocked(loadEmployeeWorkdayContext).mockResolvedValue(new Map([["e", context(overrides)]]));
  return (await computeNoveltyCoverage(db, [spec])).get("n")![0]!;
};

const convocation = new Map([[HOLIDAY, { template: null, expectedStartTime: null, expectedEndTime: null }]]);
const regime = (kind: "SIN_TURNO" | "TURNO_FLEXIBLE") => [{ kind, effectiveFrom: day("2027-01-01"), effectiveTo: null }];

beforeEach(() => vi.clearAllMocks());

describe("cobertura ONLY_IF_CONVOKED en un feriado con convocatoria por defecto (HOLIDAY_DEFAULT_CONVOCATION.md)", () => {
  it.each<[string, Partial<EmployeeWorkdayContext>]>([
    ["turno fijo ordinario", {}],
    ["turno de rotación", { assignments: [], rotation: rotation("SHIFT") }],
    ["convocatoria expresa de quien descansa", { assignments: [], rotation: rotation("REST"), convocations: convocation }],
    ["convocatoria expresa de SIN_TURNO", { regimes: regime("SIN_TURNO"), convocations: convocation }],
    ["convocatoria expresa en un feriado anterior al corte", { defaultConvokedDates: new Set(), convocations: convocation }],
  ])("%s: cubre", async (_name, overrides) => {
    expect(await coverageWith(overrides)).toMatchObject({ outcome: "COVERED", baseMinutes: 360 });
  });

  it.each<[string, Partial<EmployeeWorkdayContext>]>([
    ["excluido", { defaultConvokedDates: new Set() }],
    ["descanso de rotación", { assignments: [], rotation: rotation("REST") }],
    ["continuación nocturna", { assignments: [], rotation: rotation("CONTINUATION") }],
    ["turno fijo que no incluye el día", { assignments: [fixed([0, 6])] }],
    ["régimen SIN_TURNO", { regimes: regime("SIN_TURNO") }],
    ["régimen flexible sin turno ese día", { assignments: [], regimes: regime("TURNO_FLEXIBLE") }],
    ["sin turno asignado", { assignments: [] }],
  ])("%s: 0 h, feriado sin convocatoria", async (_name, overrides) => {
    expect(await coverageWith(overrides)).toMatchObject({ outcome: "HOLIDAY_NOT_CONVOKED", baseMinutes: 0 });
  });

  it("los planes de rotación del caso son los que se declaran (no MISSING)", () => {
    for (const [kind, plan] of [["REST", "REST"], ["CONTINUATION", "CONTINUATION"], ["SHIFT", "SHIFTS"]] as const) expect(resolveRotationDayPlan("e", HOLIDAY, rotation(kind))?.kind).toBe(plan);
  });

  it("franco individual: 0 h por franco", async () => {
    expect(await coverageWith({ dayOffDates: new Set([HOLIDAY]) })).toMatchObject({ outcome: "DAY_OFF", baseMinutes: 0 });
  });
});
