import { describe, expect, it } from "vitest";
import { resolveExpectedShift, type ExpectedShiftInput } from "./expectedShiftResolver";
import { PLANTA_CREWS, PLANTA_EMPLOYEES, PLANTA_TEMPLATES, plantaConfiguration, plantaDaysWithContinuations, plantaRotation, plantaVersion } from "./plantaRotation.fixture";
import { classifyRotationEntry, isRotationRestDay } from "./rotationEntry";
import type { RotationObligation } from "./rotationObligation.service";
import { resolveRotationDayPlan, type ExpectedDayPlan, type RotationConfiguration, type RotationDaySnapshot, type RotationTemplateRef } from "./rotationPlan";
import { validateRotationGrid } from "./rotationValidation";

// Continuación de jornada: el día en que termina el nocturno del día anterior.
// Sin bloques, sin obligación y sin franco; la cola nocturna sigue en su bloque.
const TEMPLATES = new Map<string, RotationTemplateRef>(Object.values(PLANTA_TEMPLATES).map((template) => [template.id, template]));
const versionWith = (days: RotationDaySnapshot[]) => plantaVersion({ days });
const validate = (days: RotationDaySnapshot[]) => validateRotationGrid({ rotation: plantaRotation(), version: versionWith(days), templates: TEMPLATES });
const configuration: RotationConfiguration = { ...plantaConfiguration(), rotations: [plantaRotation({ versions: [versionWith(plantaDaysWithContinuations())] })] };
const planOf = (employeeId: string, dateKey: string) => resolveRotationDayPlan(employeeId, dateKey, configuration)!;
const setCell = (days: RotationDaySnapshot[], crewId: string, week: number, weekday: number, change: Partial<RotationDaySnapshot>) =>
  days.map((day) => (day.crewId === crewId && day.cycleWeekIndex === week && day.weekday === weekday ? { ...day, ...change } : day));
const at = (dateKey: string, time: string) => new Date(`${dateKey}T${time}:00-03:00`);

describe("Continuación de jornada — grilla", () => {
  it("Planta con continuaciones es válida: misma semana, cambio de semana y reinicio del ciclo", () => {
    expect(validate(plantaDaysWithContinuations())).toEqual([]);
  });

  it("sin nocturno que termine ese día → CONTINUATION_WITHOUT_PREVIOUS_NIGHT (también a través del reinicio del ciclo)", () => {
    const afterDayShift = setCell(plantaDaysWithContinuations(), PLANTA_CREWS.JOHANNA, 0, 6, { kind: "CONTINUATION", blocks: [] });
    expect(validate(afterDayShift)).toEqual([expect.objectContaining({ code: "CONTINUATION_WITHOUT_PREVIOUS_NIGHT", crewId: PLANTA_CREWS.JOHANNA, cycleWeekIndex: 0, weekday: 6 })]);
    // Juanchi: domingo B pasa a 07–15 ⇒ el lunes A (primer día del ciclo) ya no continúa nada.
    const brokenWrap = setCell(plantaDaysWithContinuations(), PLANTA_CREWS.JUANCHI, 1, 0, { blocks: [{ blockIndex: 0, template: PLANTA_TEMPLATES.T0715 }] });
    expect(validate(brokenWrap)).toEqual([expect.objectContaining({ code: "CONTINUATION_WITHOUT_PREVIOUS_NIGHT", crewId: PLANTA_CREWS.JUANCHI, cycleWeekIndex: 0, weekday: 1 })]);
  });

  it("con bloques → REST_DAY_WITH_BLOCKS en la validación y CONFLICT en el plan", () => {
    const days = setCell(plantaDaysWithContinuations(), PLANTA_CREWS.CARLOS_WALTER, 0, 5, { blocks: [{ blockIndex: 0, template: PLANTA_TEMPLATES.T0715 }] });
    expect(validate(days).map((issue) => issue.code)).toContain("REST_DAY_WITH_BLOCKS");
    const conflict = resolveRotationDayPlan(PLANTA_EMPLOYEES.CARLOS, "2026-11-06", { ...configuration, rotations: [plantaRotation({ versions: [versionWith(days)] })] });
    expect(conflict).toMatchObject({ kind: "CONFLICT", reason: "REST_DAY_WITH_BLOCKS" });
  });
});

describe("Continuación de jornada — plan, obligación y fichada", () => {
  it.each([
    [PLANTA_EMPLOYEES.CARLOS, "2026-11-06", "2026-11-05"],
    [PLANTA_EMPLOYEES.ROBERTO, "2026-11-13", "2026-11-12"],
    [PLANTA_EMPLOYEES.JOSE, "2026-11-09", "2026-11-08"],
    [PLANTA_EMPLOYEES.JUANCHI, "2026-11-16", "2026-11-15"],
  ])("%s %s es continuación y el nocturno del %s conserva su bloque", (employeeId, dateKey, previousKey) => {
    expect(planOf(employeeId, dateKey)).toMatchObject({ kind: "CONTINUATION", origin: expect.objectContaining({ dayId: expect.any(String) }) });
    const previous = planOf(employeeId, previousKey);
    expect(previous.kind).toBe("SHIFTS");
    const night = previous.kind === "SHIFTS" ? previous.blocks.at(-1)! : null;
    expect(night?.operationalDate).toBe(previousKey);
    expect(night!.scheduledEndAt.getTime()).toBeGreaterThan(at(dateKey, "00:00").getTime());
  });

  it("sin obligación en ambas políticas, motivo propio y nunca franco; una convocatoria con plantilla sigue prevaleciendo", () => {
    const plan = planOf(PLANTA_EMPLOYEES.CARLOS, "2026-11-06");
    const input = (overrides: Partial<ExpectedShiftInput<object, { template: typeof PLANTA_TEMPLATES.T0715 | null }>> = {}) =>
      ({ dateKey: "2026-11-06", employeeId: PLANTA_EMPLOYEES.CARLOS, assignments: [], dayOff: false, holiday: null, convocation: null, regimeKind: null, rotationPlan: plan, ...overrides });
    for (const policy of ["WORK_OBLIGATION", "EXPECTED_WORKDAY"] as const) {
      const resolution = resolveExpectedShift(input(), policy);
      expect(resolution).toMatchObject({ obligation: "NO_OBLIGATION", source: "ROTATION", reason: "ROTATION_CONTINUATION_DAY", blocks: [] });
      expect(isRotationRestDay({ resolution } as unknown as Pick<RotationObligation, "resolution">)).toBe(false);
    }
    expect(resolveExpectedShift(input({ holiday: "IN_SCOPE", convocation: { template: null } }), "WORK_OBLIGATION").reason).toBe("HOLIDAY_CONVOCATION_WITHOUT_SCHEDULE");
  });

  it("fichada: la cola nocturna queda en el bloque del día anterior; un ingreso fuera de él es trabajo no programado, no franco", () => {
    const previous = planOf(PLANTA_EMPLOYEES.CARLOS, "2026-11-05");
    // Sólo importan horarios y fecha operativa: las tolerancias no deciden la asignación.
    const blocks = (previous.kind === "SHIFTS" ? previous.blocks : []) as unknown as Parameters<typeof classifyRotationEntry>[2];
    const continuation = planOf(PLANTA_EMPLOYEES.CARLOS, "2026-11-06") as ExpectedDayPlan;
    const obligations = new Map([["2026-11-06", { employeeId: PLANTA_EMPLOYEES.CARLOS, dateKey: "2026-11-06", plan: continuation, resolution: { reason: "ROTATION_CONTINUATION_DAY" }, blocks: [], dayOff: false } as unknown as RotationObligation]]);
    expect(classifyRotationEntry(at("2026-11-06", "00:30"), obligations, blocks)).toMatchObject({ kind: "ASSIGNED", block: { operationalDate: "2026-11-05" } });
    expect(classifyRotationEntry(at("2026-11-06", "10:00"), obligations, blocks)).toEqual({ kind: "UNSCHEDULED", reason: "NO_BLOCKS" });
  });
});
