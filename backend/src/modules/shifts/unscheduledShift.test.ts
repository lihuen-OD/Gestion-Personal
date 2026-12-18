/**
 * Turnos sin horario fijo (docs/decisions/UNSCHEDULED_SHIFT_TEMPLATES.md §5):
 * precedencia del día, novedades, entrada, salida y jornada abierta.
 */
import { describe, expect, it } from "vitest";
import { resolveExpectedShift, type ExpectedShiftInput, type FixedAssignment } from "./expectedShiftResolver";
import { expectedMinutesForTemplates, projectExpectedWorkday, shiftTemplateExpectedMinutes, type WorkdayConvocation, type WorkdayShiftTemplate } from "./expectedWorkday";
import { buildExpectedBlock, isTemplateUsable, templateSchedule } from "./rotationPlan";
import { buildTemplateRulesSnapshot, parseTemplateRulesSnapshot } from "./templateRulesSnapshot";
import {
  evaluateEntryPunctuality,
  evaluateExitPunctuality,
  evaluateOpenShiftRisk,
  evaluateOutOfShiftWorkday,
  evaluateWorkedDuration,
  matchShiftForEmployee,
  workShiftOperationalDateKey,
  type ShiftTemplateRef,
} from "./workShiftEvaluation.service";

const MONDAY = "2026-11-16";
const SATURDAY = "2026-11-21";
const art = (dateKey: string, hhmm: string) => new Date(`${dateKey}T${hhmm}:00.000-03:00`);

type Template = WorkdayShiftTemplate & ShiftTemplateRef;
const base: Template = {
  id: "", code: "", startTime: "08:00", endTime: "16:00", crossesMidnight: false, expectedMinutes: 480, status: "ACTIVO", controlsDailyAbsence: false,
  entryToleranceBeforeMinutes: 10, entryToleranceAfterMinutes: 10, exitToleranceBeforeMinutes: 10, exitToleranceAfterMinutes: 10,
  minimumMinutesForCompliance: null, maximumInformativeMinutes: null, missingOutAlertAfterMinutes: null, absoluteOpenShiftLimitMinutes: 1200,
};
const OFICINA: Template = { ...base, id: "oficina", code: "OFICINA" };
const LIBRE: Template = { ...base, id: "libre", code: "LIBRE", startTime: null, endTime: null, expectedMinutes: null, entryToleranceBeforeMinutes: 0, entryToleranceAfterMinutes: 0, exitToleranceBeforeMinutes: 0, exitToleranceAfterMinutes: 0 };

const fixed = (template: Template, weekdays = [1, 2, 3, 4, 5]): FixedAssignment<Template> => ({ status: "HABILITADO", effectiveFrom: new Date("2026-01-01T00:00:00.000Z"), effectiveTo: null, weekdays, template });
type Input = ExpectedShiftInput<Template, WorkdayConvocation>;
const resolve = (policy: "WORK_OBLIGATION" | "EXPECTED_WORKDAY", overrides: Partial<Input> = {}) =>
  resolveExpectedShift<Template, WorkdayConvocation>({ dateKey: MONDAY, assignments: [fixed(LIBRE)], dayOff: false, holiday: null, convocation: null, regimeKind: null, ...overrides }, policy);
const CONVOCATION: WorkdayConvocation = { template: null, expectedStartTime: null, expectedEndTime: null };

describe("obligación del día", () => {
  it("día laboral: obligación de día, sin bloques ni candidatos con horario", () => {
    expect(resolve("WORK_OBLIGATION")).toMatchObject({ obligation: "DAY", reason: "UNSCHEDULED_SHIFT", blocks: [], fixedCandidates: [], unscheduledTemplate: { id: "libre" } });
  });

  it.each([
    ["día no laboral", { dateKey: SATURDAY }],
    ["franco", { dayOff: true }],
    ["régimen SIN_TURNO", { regimeKind: "SIN_TURNO" }],
    ["feriado sin convocatoria", { holiday: "IN_SCOPE" }],
  ] as Array<[string, Partial<Input>]>)("%s: sin obligación", (_name, overrides) => {
    expect(resolve("WORK_OBLIGATION", overrides).obligation).toBe("NO_OBLIGATION");
  });

  it.each(["TURNO_FLEXIBLE", "TURNO_OBLIGATORIO"] as const)("régimen %s: no cambia el resultado", (regimeKind) => {
    expect(resolve("WORK_OBLIGATION", { regimeKind }).obligation).toBe("DAY");
  });

  it("feriado: convocado expresamente o por defecto, obligación de día; nunca un horario", () => {
    expect(resolve("WORK_OBLIGATION", { holiday: "IN_SCOPE", convocation: CONVOCATION })).toMatchObject({ obligation: "DAY", convoked: true, blocks: [] });
    expect(resolve("WORK_OBLIGATION", { holiday: "IN_SCOPE", convokedByDefault: true })).toMatchObject({ obligation: "DAY", convoked: true, isHoliday: true });
    expect(resolve("WORK_OBLIGATION", { holiday: "IN_SCOPE", convokedByDefault: true, dateKey: SATURDAY })).toMatchObject({ obligation: "NO_OBLIGATION", convoked: false });
  });

  it("un turno programado aplicable ese día manda; si no aplica, rige el que no tiene horario", () => {
    const assignments = [fixed(LIBRE, []), fixed(OFICINA)];
    expect(resolve("WORK_OBLIGATION", { assignments })).toMatchObject({ obligation: "SHIFT", fixedCandidates: [{ id: "oficina" }], unscheduledTemplate: null });
    expect(resolve("WORK_OBLIGATION", { assignments, dateKey: SATURDAY })).toMatchObject({ obligation: "DAY", unscheduledTemplate: { id: "libre" } });
  });
});

describe("datos inconsistentes: dos turnos sin horario fijo a la vez", () => {
  const [low, high] = [{ ...LIBRE, id: "a", code: "A" }, { ...LIBRE, id: "b", code: "B" }];
  it("rige el de menor código, sin depender del orden, también para el control de ausencia", () => {
    for (const controlled of ["a", "b"]) {
      const templates = [low, high].map((template) => ({ ...template, controlsDailyAbsence: template.id === controlled }));
      for (const ordered of [templates, [...templates].reverse()]) {
        const { unscheduledTemplate } = resolve("WORK_OBLIGATION", { assignments: ordered.map((template) => fixed(template)) });
        expect(unscheduledTemplate).toMatchObject({ id: "a", controlsDailyAbsence: controlled === "a" });
        const match = matchShiftForEmployee({ actualAt: art(MONDAY, "09:00"), activeTemplates: ordered, employeeAssignments: ordered.map((template) => ({ shiftTemplateId: template.id, status: "HABILITADO" as const })) });
        expect(match.template?.id).toBe("a");
      }
    }
  });
});

describe("novedades: no se inventan minutos", () => {
  it("día laboral sin resolver; día no laboral en 0", () => {
    expect(projectExpectedWorkday(resolve("EXPECTED_WORKDAY"))).toMatchObject({ expectedMinutes: null, unresolvedReason: "EXPECTED_MINUTES_UNKNOWN" });
    expect(projectExpectedWorkday(resolve("EXPECTED_WORKDAY", { dateKey: SATURDAY }))).toMatchObject({ expectedMinutes: 0, unresolvedReason: null });
  });

  describe("régimen flexible, día no incluido", () => {
    const saturday = (assignments: Input["assignments"]) => projectExpectedWorkday(resolve("EXPECTED_WORKDAY", { regimeKind: "TURNO_FLEXIBLE", dateKey: SATURDAY, assignments }));
    const unresolved = { expectedMinutes: null, unresolvedReason: "FLEXIBLE_REGIME_NO_ASSIGNMENT" };

    it("sólo turnos sin horario fijo vigentes: día no laboral en 0; el laboral sigue sin resolver", () => {
      expect(saturday([fixed(LIBRE)])).toMatchObject({ obligation: "NO_WORK_OBLIGATION", expectedMinutes: 0, unresolvedReason: null });
      expect(projectExpectedWorkday(resolve("EXPECTED_WORKDAY", { regimeKind: "TURNO_FLEXIBLE" }))).toMatchObject({ expectedMinutes: null, unresolvedReason: "EXPECTED_MINUTES_UNKNOWN" });
    });

    it("con un turno programado, sin planificación o con el turno vencido o deshabilitado: sin resolver, como antes", () => {
      expect(saturday([fixed(OFICINA)])).toMatchObject(unresolved);
      expect(saturday([fixed(LIBRE), fixed(OFICINA)])).toMatchObject(unresolved);
      expect(saturday([])).toMatchObject(unresolved);
      expect(saturday([{ ...fixed(LIBRE), effectiveTo: new Date("2026-11-20T00:00:00.000Z") }])).toMatchObject(unresolved);
      expect(saturday([{ ...fixed(LIBRE), status: "DESHABILITADO" }])).toMatchObject(unresolved);
    });
  });

  it("ningún cálculo le asigna una duración", () => {
    expect(shiftTemplateExpectedMinutes(LIBRE)).toBeNull();
    expect(expectedMinutesForTemplates([LIBRE])).not.toHaveProperty("minutes");
  });
});

describe("no es un bloque de rotación", () => {
  it("no tiene horario utilizable ni arma un bloque", () => {
    expect(templateSchedule(LIBRE)).toBeNull();
    expect(isTemplateUsable(LIBRE)).toBe(false);
    expect(buildExpectedBlock({ employeeId: "e", dateKey: MONDAY, blockIndex: 0, template: LIBRE, source: "ROTATION", origin: null })).toBeNull();
  });
});

describe("fichadas", () => {
  const assignment = (template: Template, status: "HABILITADO" | "DESHABILITADO" = "HABILITADO") => ({ shiftTemplateId: template.id, status });
  const match = (time: string, employeeAssignments: ReturnType<typeof assignment>[]) => matchShiftForEmployee({ actualAt: art(MONDAY, time), employeeAssignments, activeTemplates: [OFICINA, LIBRE] });

  it.each(["00:10", "05:00", "13:37", "23:50"])("entrada a las %s: adopta el turno y no evalúa puntualidad", (time) => {
    const result = match(time, [assignment(LIBRE)]);
    expect(result).toMatchObject({ case: "ENABLED", template: { id: "libre" }, differenceMinutes: null });
    const { evaluated, ...flags } = evaluateEntryPunctuality(result);
    expect(evaluated).toBe(false);
    expect(Object.values(flags)).not.toContain(true);
  });

  it("con un turno programado habilitado gana el programado; si está deshabilitado, el que no tiene horario", () => {
    expect(match("08:05", [assignment(LIBRE), assignment(OFICINA)]).template?.id).toBe("oficina");
    expect(match("08:05", [assignment(OFICINA, "DESHABILITADO"), assignment(LIBRE)])).toMatchObject({ case: "ENABLED", template: { id: "libre" } });
  });

  it.each(["HABILITADO", "DESHABILITADO"] as const)("varios sin horario fijo (%s): rige el de menor código, en cualquier orden de lectura", (status) => {
    const first: Template = { ...LIBRE, id: "z", code: "GR-A", maximumInformativeMinutes: 480, absoluteOpenShiftLimitMinutes: 900 };
    const second: Template = { ...LIBRE, id: "a", code: "GR-B" };
    for (const order of [[first, second], [second, first]]) {
      for (const activeTemplates of [[first, second], [second, first]]) {
        const { template } = matchShiftForEmployee({ actualAt: art(MONDAY, "09:00"), employeeAssignments: order.map((item) => assignment(item, status)), activeTemplates });
        expect(template).toMatchObject({ id: "z", maximumInformativeMinutes: 480, absoluteOpenShiftLimitMinutes: 900 });
      }
    }
  });

  it("uno habilitado gana sobre otro deshabilitado de menor código", () => {
    const disabled: Template = { ...LIBRE, id: "z", code: "AAA" };
    const result = matchShiftForEmployee({ actualAt: art(MONDAY, "09:00"), employeeAssignments: [assignment(disabled, "DESHABILITADO"), assignment(LIBRE)], activeTemplates: [disabled, LIBRE] });
    expect(result).toMatchObject({ case: "ENABLED", template: { id: "libre" } });
  });

  it("deshabilitado sigue avisando; sin asignación nunca se sugiere", () => {
    expect(match("08:05", [assignment(LIBRE, "DESHABILITADO")]).case).toBe("DISABLED_FOR_EMPLOYEE");
    expect(match("08:05", []).template).toBeNull();
  });

  it("salida: sin anticipada, tardía, fuera de turno ni jornada insuficiente", () => {
    const result = match("09:00", [assignment(LIBRE)]);
    const startAt = art(MONDAY, "09:00");
    const endAt = art(MONDAY, "09:20");
    expect(evaluateExitPunctuality({ match: result, startAt, actualExitAt: endAt })).toMatchObject({ evaluated: false, earlyLeave: false, lateLeave: false, scheduledExitAt: null });
    expect(evaluateOutOfShiftWorkday({ match: result, actualStartAt: startAt, actualEndAt: endAt })).toMatchObject({ evaluated: false, outsideShift: false });
    expect(evaluateWorkedDuration({ totalMinutes: 20, template: LIBRE })).toMatchObject({ insufficientHours: false, extendedShift: false });
    expect(evaluateWorkedDuration({ totalMinutes: 700, template: { ...LIBRE, maximumInformativeMinutes: 600 } }).extendedShift).toBe(true);
  });

  it("fecha operativa: la fecha argentina del ingreso, también de noche", () => {
    expect(workShiftOperationalDateKey(art(MONDAY, "23:50"), LIBRE)).toBe(MONDAY);
    expect(workShiftOperationalDateKey(art(MONDAY, "00:10"), LIBRE)).toBe(MONDAY);
  });
});

describe("jornada abierta", () => {
  const startAt = art(MONDAY, "22:00");
  const risk = (minutes: number, overrides: Partial<Template> = {}) => evaluateOpenShiftRisk({ startAt, now: new Date(startAt.getTime() + minutes * 60_000), template: { ...LIBRE, ...overrides } });

  it("olvido de salida desde el ingreso: 10 h por defecto, o máximo más aviso; vence en el límite absoluto", () => {
    expect(risk(599)).toMatchObject({ level: "NORMAL", missingOutThresholdMinutes: 600, expectedExitAt: null });
    expect(risk(601).level).toBe("MISSING_OUT");
    expect(risk(1201).level).toBe("EXPIRED");
    expect(risk(601, { missingOutAlertAfterMinutes: 60 })).toMatchObject({ level: "NORMAL", missingOutThresholdMinutes: 660 });
    expect(risk(1, { maximumInformativeMinutes: 480, missingOutAlertAfterMinutes: 30 }).missingOutThresholdMinutes).toBe(510);
  });

  it("las reglas congeladas admiten un turno sin horario", () => {
    expect(parseTemplateRulesSnapshot(JSON.parse(JSON.stringify(buildTemplateRulesSnapshot(LIBRE, startAt))))).toMatchObject({ id: "libre", startTime: null, endTime: null });
  });
});
