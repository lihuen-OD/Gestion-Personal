import { describe, expect, it } from "vitest";
import { createNoveltyTypeSchema, updateNoveltyTypeSchema } from "./noveltyTypes.schemas";

const base = { name: "Vacaciones", kind: "VACACIONES" };

// Motor de cobertura — Etapa 1 (docs/decisions/NOVELTY_COVERAGE_ENGINE.md).
describe("createNoveltyTypeSchema — cobertura horaria", () => {
  it("sin campos de cobertura aplica defaults neutros: no registra tiempo ni suma", () => {
    const parsed = createNoveltyTypeSchema.parse(base);

    expect(parsed).toMatchObject({
      coverageMode: "NONE",
      coverageDayRule: "EVERY_DAY",
      coverageWeekdays: [],
      coverageAppliesSpecialHours: false,
      coverageCountsTowardTotal: false,
      realWorkCompatibility: "COMPATIBLE",
      requiresObservation: false,
    });
    expect(parsed.coverageOnDayOff).toBeUndefined();
    expect(parsed.coverageOnHoliday).toBeUndefined();
    expect(parsed.coverageFixedMinutes).toBeUndefined();
  });

  it("normaliza los días de la semana sin repetidos y ordenados", () => {
    expect(createNoveltyTypeSchema.parse({ ...base, coverageWeekdays: [5, 1, 3, 1] }).coverageWeekdays).toEqual([1, 3, 5]);
  });

  it.each([
    ["día fuera de 0..6", { coverageWeekdays: [7] }],
    ["minutos fijos 0", { coverageFixedMinutes: 0 }],
    ["minutos fijos mayores a 24 h", { coverageFixedMinutes: 1441 }],
    ["minutos fijos decimales", { coverageFixedMinutes: 30.5 }],
    ["modo desconocido", { coverageMode: "ALWAYS" }],
    ["política de feriado desconocida", { coverageOnHoliday: "SOMETIMES" }],
    ["política de franco con convocatoria (sólo existe para feriados)", { coverageOnDayOff: "ONLY_IF_CONVOKED" }],
  ])("rechaza %s", (_label, overrides) => {
    expect(createNoveltyTypeSchema.safeParse({ ...base, ...overrides }).success).toBe(false);
  });

  it("acepta la política de feriado \"sólo si estaba convocada\"", () => {
    expect(createNoveltyTypeSchema.parse({ ...base, coverageOnHoliday: "ONLY_IF_CONVOKED" }).coverageOnHoliday).toBe("ONLY_IF_CONVOKED");
  });

  it("un PATCH parcial no inyecta defaults de cobertura (no pisa la configuración actual)", () => {
    const parsed = updateNoveltyTypeSchema.parse({ name: "Otro" });

    expect(parsed).toEqual({ name: "Otro" });
  });
});

// Regresión: el alta de un tipo no exige código (lo genera el repositorio,
// generateNextCode con reintento ante colisión) y una edición sin código no lo toca.
describe("código interno del tipo", () => {
  it("el alta sin código es válida y no inventa uno vacío", () => {
    const parsed = createNoveltyTypeSchema.parse(base);
    expect(parsed.code).toBeUndefined();
  });
  it("una edición sin código no lo modifica", () => {
    expect(updateNoveltyTypeSchema.parse({ name: "Otro nombre" })).not.toHaveProperty("code");
  });
});

// FN2 (docs/plans/FINNEGANS_NOVELTIES_INTEGRATION_PLAN.md §11): el modelo ya
// tiene FIXED_ZERO, estrategia de período y descripción, pero la API no los
// acepta hasta FN3/FN4. Ninguna configuración cambia por esta etapa.
describe("tipos de novedad — configuración Finnegans de FN2 todavía no editable", () => {
  it("rechaza FIXED_ZERO como unidad de Valor 1", () => {
    expect(createNoveltyTypeSchema.safeParse({ ...base, finnegansValueUnit: "FIXED_ZERO" }).success).toBe(false);
    expect(updateNoveltyTypeSchema.safeParse({ finnegansValueUnit: "FIXED_ZERO" }).success).toBe(false);
  });

  it("descarta la estrategia de período y la descripción", () => {
    const extras = { finnegansPeriodStrategy: "START_MONTH", finnegansIncludeDescription: true };
    expect(createNoveltyTypeSchema.parse({ ...base, ...extras })).not.toHaveProperty("finnegansPeriodStrategy");
    expect(updateNoveltyTypeSchema.parse(extras)).not.toHaveProperty("finnegansIncludeDescription");
  });
});
