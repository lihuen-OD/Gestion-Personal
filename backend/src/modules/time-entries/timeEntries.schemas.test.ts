import { describe, expect, it } from "vitest";
import { clockPhotoPunchSchema, createTimeEntrySchema, timeEntriesPeriodEmployeesQuerySchema, updateTimeEntrySchema } from "./timeEntries.schemas";

function basePunch(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    requestId: "11111111-1111-1111-1111-111111111111",
    employeeId: "22222222-2222-2222-2222-222222222222",
    punchType: "IN",
    photo: "data:image/jpeg;base64,".padEnd(200, "A"),
    faceValidationStatus: "VALID",
    ...overrides,
  };
}

describe("clockPhotoPunchSchema — Etapa 6K, fichador sin selector de concepto", () => {
  it("acepta un ingreso (IN) sin hourConceptId — el backend resuelve Normal canónico internamente", () => {
    const result = clockPhotoPunchSchema.safeParse(basePunch());
    expect(result.success).toBe(true);
  });

  it("acepta una salida (OUT) sin hourConceptId", () => {
    const result = clockPhotoPunchSchema.safeParse(basePunch({ punchType: "OUT" }));
    expect(result.success).toBe(true);
  });

  it("sigue aceptando hourConceptId si un cliente viejo todavía lo manda (validación de negocio la hace resolveShiftConcept, no el schema)", () => {
    const result = clockPhotoPunchSchema.safeParse(basePunch({ hourConceptId: "33333333-3333-3333-3333-333333333333" }));
    expect(result.success).toBe(true);
  });

  it("rechaza hourConceptId con formato inválido", () => {
    const result = clockPhotoPunchSchema.safeParse(basePunch({ hourConceptId: "no-es-un-uuid" }));
    expect(result.success).toBe(false);
  });

  it("sigue exigiendo photo y faceValidationStatus (sin relación con el concepto horario)", () => {
    const result = clockPhotoPunchSchema.safeParse(basePunch({ photo: undefined }));
    expect(result.success).toBe(false);
  });
});

describe("create/updateTimeEntrySchema — duración en minutos exactos (MANUAL_BREAKDOWN_PRECEDENCE.md §Duraciones)", () => {
  const base = { employeeId: "22222222-2222-2222-2222-222222222222", hourConceptId: "33333333-3333-3333-3333-333333333333", date: "2026-12-05" };

  it("minutes: 497 (08:17) se conserva exacto y deriva hours = 497/60", () => {
    const parsed = createTimeEntrySchema.parse({ ...base, minutes: 497 });
    expect(parsed.minutes).toBe(497);
    expect(parsed.hours).toBeCloseTo(497 / 60, 10);
  });

  it("hours (compatibilidad) deriva minutes redondeado al minuto", () => {
    expect(createTimeEntrySchema.parse({ ...base, hours: 8.5 })).toMatchObject({ hours: 8.5, minutes: 510 });
  });

  it("minutes: 0 es un valor explícito válido", () => {
    expect(createTimeEntrySchema.parse({ ...base, minutes: 0 })).toMatchObject({ hours: 0, minutes: 0 });
  });

  it("rechaza enviar hours y minutes a la vez, o ninguno en el alta", () => {
    expect(createTimeEntrySchema.safeParse({ ...base, hours: 8, minutes: 480 }).success).toBe(false);
    expect(createTimeEntrySchema.safeParse(base).success).toBe(false);
  });

  it("rechaza minutos no enteros, negativos o mayores a 24:00", () => {
    expect(createTimeEntrySchema.safeParse({ ...base, minutes: 497.5 }).success).toBe(false);
    expect(createTimeEntrySchema.safeParse({ ...base, minutes: -1 }).success).toBe(false);
    expect(createTimeEntrySchema.safeParse({ ...base, minutes: 1441 }).success).toBe(false);
  });

  it("update sin duración no fabrica hours/minutes (editar sólo la observación)", () => {
    const parsed = updateTimeEntrySchema.parse({ observation: "x" });
    expect(parsed).not.toHaveProperty("hours");
    expect(parsed).not.toHaveProperty("minutes");
    expect(updateTimeEntrySchema.parse({ minutes: 556 })).toMatchObject({ minutes: 556 });
    expect(updateTimeEntrySchema.safeParse({ hours: 9, minutes: 540 }).success).toBe(false);
  });
});

describe("timeEntriesPeriodEmployeesQuerySchema.period — regresión Codex P1", () => {
  it("acepta períodos válidos dentro del rango admitido", () => {
    for (const period of ["2026-11", "1900-01", "9998-12"]) expect(timeEntriesPeriodEmployeesQuerySchema.safeParse({ period }).success).toBe(true);
  });

  it("rechaza 9999-12 (fin de mes en el año 10000) y meses inválidos", () => {
    for (const period of ["9999-12", "2026-13", "2026-00", "1899-12", "10000-01"]) expect(timeEntriesPeriodEmployeesQuerySchema.safeParse({ period }).success).toBe(false);
  });
});
