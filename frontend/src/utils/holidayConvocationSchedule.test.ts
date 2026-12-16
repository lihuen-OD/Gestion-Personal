import { describe, expect, it } from "vitest";
import { expectedScheduleLabel, scheduleRequiresTemplate } from "./holidayConvocationSchedule";

const block = { templateId: "t", code: "PLANTA-07-17", name: null, startTime: "07:00", endTime: "17:00" };

describe("turno real del feriado (§20)", () => {
  it.each([
    [{ kind: "FIXED", blocks: [block], planReason: null }, "Turno fijo: PLANTA-07-17 07:00–17:00", false],
    [{ kind: "ROTATION_SHIFTS", blocks: [block, { ...block, code: "PLANTA-19-07", startTime: "19:00", endTime: "07:00" }], planReason: null }, "Rotación: PLANTA-07-17 07:00–17:00 + PLANTA-19-07 19:00–07:00", false],
    [{ kind: "ROTATION_REST", blocks: [], planReason: null }, "Descanso de su rotación (sin plantilla, se controla sólo la ausencia del día)", false],
    [{ kind: "ROTATION_MISSING", blocks: [], planReason: "NO_DAY_ROW" }, "Rotación sin turno ese día (El día no está configurado en la grilla); sin plantilla, se controla sólo la ausencia del día", false],
    [{ kind: "ROTATION_CONFLICT", blocks: [], planReason: "MULTIPLE_VERSIONS" }, "Conflicto en su rotación: Más de una versión de la grilla rige ese día", true],
    [{ kind: "UNSCHEDULED", blocks: [], planReason: null }, "Turno sin horario fijo (se controla sólo la ausencia del día)", false],
    [{ kind: "NONE", blocks: [], planReason: null }, "Sin turno (se controla sólo la ausencia del día)", false],
  ] as const)("%o → %s", (schedule, label, requires) => {
    expect(expectedScheduleLabel(schedule as never)).toBe(label);
    expect(scheduleRequiresTemplate(schedule as never)).toBe(requires);
  });

  it.each([
    [{ kind: "INDIVIDUAL_WORKDAY", blocks: [block], planReason: null }, "Franco quitado: PLANTA-07-17 07:00–17:00", false],
    [{ kind: "INDIVIDUAL_WORKDAY", blocks: [], planReason: null }, "Franco quitado (sin horario cargado)", false],
    [{ kind: "ROTATION_REST", blocks: [], planReason: null }, "Descanso de su rotación", false],
    [{ kind: "ROTATION_CONTINUATION", blocks: [], planReason: null }, "Continuación de jornada de su rotación", true],
    [{ kind: "ROTATION_MISSING", blocks: [], planReason: "NO_DAY_ROW" }, "Rotación sin turno ese día (El día no está configurado en la grilla)", false],
    [{ kind: "UNSCHEDULED", blocks: [], planReason: null }, "Turno sin horario fijo", false],
    [{ kind: "NONE", blocks: [], planReason: null }, "Sin turno ese día", false],
  ] as const)("convocatoria por defecto: %o → %s", (schedule, label, requires) => {
    expect(expectedScheduleLabel(schedule as never, true)).toBe(label);
    expect(scheduleRequiresTemplate(schedule as never, true)).toBe(requires);
  });

  it("sin datos: exige plantilla (nunca supone un turno)", () => {
    expect(expectedScheduleLabel(null)).toBe("Sin datos");
    expect(scheduleRequiresTemplate(undefined)).toBe(true);
  });
});
