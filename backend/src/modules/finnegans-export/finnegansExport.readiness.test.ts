import { describe, expect, it } from "vitest";
import { blockFixes, buildReadinessSummary, evaluateNoveltyReadiness, type NoveltyReadinessInput } from "./finnegansExport.readiness";

function baseInput(overrides: Partial<NoveltyReadinessInput> = {}): NoveltyReadinessInput {
  return {
    quantityHours: null,
    quantityDays: null,
    toDate: null,
    finnegansValueUnit: "UNIT",
    finnegansRequiresValidity: false,
    hasFinnegansCode: true,
    ...overrides,
  };
}

const decimal = (value: string) => ({ toString: () => value });

describe("evaluateNoveltyReadiness — Etapa 15L.3A", () => {
  it("UNIT: siempre lista, sin exigir ninguna cantidad", () => {
    const result = evaluateNoveltyReadiness(baseInput({ finnegansValueUnit: "UNIT" }));
    expect(result).toEqual({ ready: true, estado: "LISTO", reasonCodes: [] });
  });

  it("HOURS con quantityHours: lista", () => {
    const result = evaluateNoveltyReadiness(baseInput({ finnegansValueUnit: "HOURS", quantityHours: decimal("5") }));
    expect(result.ready).toBe(true);
    expect(result.estado).toBe("LISTO");
  });

  it("HOURS sin quantityHours: blocker", () => {
    const result = evaluateNoveltyReadiness(baseInput({ finnegansValueUnit: "HOURS" }));
    expect(result.ready).toBe(false);
    expect(result.reasonCodes).toEqual(["MISSING_HOURS_QUANTITY"]);
    expect(result.estado).toBe("FALTA_CANTIDAD");
  });

  it("HOURS con quantityDays solamente: blocker (no usa la otra cantidad)", () => {
    const result = evaluateNoveltyReadiness(baseInput({ finnegansValueUnit: "HOURS", quantityDays: decimal("2") }));
    expect(result.ready).toBe(false);
    expect(result.reasonCodes).toEqual(["MISSING_HOURS_QUANTITY"]);
  });

  it("DAYS con quantityDays: lista", () => {
    const result = evaluateNoveltyReadiness(baseInput({ finnegansValueUnit: "DAYS", quantityDays: decimal("3") }));
    expect(result.ready).toBe(true);
  });

  it("DAYS sin quantityDays: blocker", () => {
    const result = evaluateNoveltyReadiness(baseInput({ finnegansValueUnit: "DAYS" }));
    expect(result.reasonCodes).toEqual(["MISSING_DAYS_QUANTITY"]);
  });

  it("DAYS con quantityHours solamente: blocker (no usa la otra cantidad)", () => {
    const result = evaluateNoveltyReadiness(baseInput({ finnegansValueUnit: "DAYS", quantityHours: decimal("4") }));
    expect(result.reasonCodes).toEqual(["MISSING_DAYS_QUANTITY"]);
  });

  it("finnegansValueUnit=null: blocker, sin inventar DAYS/UNIT", () => {
    const result = evaluateNoveltyReadiness(baseInput({ finnegansValueUnit: null }));
    expect(result.reasonCodes).toEqual(["MISSING_VALUE_UNIT"]);
    expect(result.estado).toBe("FALTA_CONFIGURACION");
  });

  it("requiresValidity=false: nunca exige toDate", () => {
    const result = evaluateNoveltyReadiness(baseInput({ finnegansRequiresValidity: false, toDate: null }));
    expect(result.ready).toBe(true);
  });

  it("requiresValidity=true con toDate: lista", () => {
    const result = evaluateNoveltyReadiness(baseInput({ finnegansRequiresValidity: true, toDate: new Date("2026-09-05") }));
    expect(result.ready).toBe(true);
  });

  it("requiresValidity=true sin toDate: blocker", () => {
    const result = evaluateNoveltyReadiness(baseInput({ finnegansRequiresValidity: true, toDate: null }));
    expect(result.reasonCodes).toEqual(["MISSING_VALIDITY_TO_DATE"]);
    expect(result.estado).toBe("FALTA_CONFIGURACION");
  });

  it("sin código Finnegans: blocker MISSING_LINK, estado Falta configuración", () => {
    const result = evaluateNoveltyReadiness(baseInput({ hasFinnegansCode: false }));
    expect(result.reasonCodes).toEqual(["MISSING_LINK"]);
    expect(result.estado).toBe("FALTA_CONFIGURACION");
  });

  it("FN6, D15: el cierre mensual no forma parte de la evaluación (no hay motivo ni estado de cierre)", () => {
    const input = baseInput() as NoveltyReadinessInput & { closureApproved?: boolean };
    input.closureApproved = false;
    const result = evaluateNoveltyReadiness(input);
    expect(result).toEqual({ ready: true, estado: "LISTO", reasonCodes: [] });
  });
});

describe("buildReadinessSummary — Etapa 15L.3A", () => {
  it("sin filas: ready=true, todo en cero, sin motivos", () => {
    const summary = buildReadinessSummary([]);
    expect(summary).toEqual({ ready: true, totalRows: 0, readyRows: 0, blockedRows: 0, reasons: [] });
  });

  it("todas listas: ready=true, sin motivos", () => {
    const ready = evaluateNoveltyReadiness(baseInput());
    const summary = buildReadinessSummary([
      { readiness: ready },
      { readiness: ready },
    ]);
    expect(summary).toEqual({ ready: true, totalRows: 2, readyRows: 2, blockedRows: 0, reasons: [] });
  });

  it("cuenta blockers de datos por fila (novedad), no por persona", () => {
    const missingDays = evaluateNoveltyReadiness(baseInput({ finnegansValueUnit: "DAYS" }));
    const summary = buildReadinessSummary([
      { readiness: missingDays },
      { readiness: missingDays },
    ]);
    expect(summary.reasons).toEqual(["2 novedades sin cantidad de días"]);
  });

  it("singular vs plural", () => {
    const missingDays = evaluateNoveltyReadiness(baseInput({ finnegansValueUnit: "DAYS" }));
    const summary = buildReadinessSummary([{ readiness: missingDays }]);
    expect(summary.reasons).toEqual(["1 novedad sin cantidad de días"]);
  });

  it("agrega múltiples tipos de motivo en orden estable", () => {
    const missingLink = evaluateNoveltyReadiness(baseInput({ hasFinnegansCode: false }));
    const missingValidity = evaluateNoveltyReadiness(baseInput({ finnegansRequiresValidity: true }));
    const summary = buildReadinessSummary([
      { readiness: missingValidity },
      { readiness: missingLink },
    ]);
    expect(summary.reasons).toEqual([
      "1 novedad sin código Finnegans configurado",
      "1 novedad sin fecha hasta (vigencia requerida)",
    ]);
  });
});

// FN6-5 (plan §24.10): qué corregir para desbloquear una fila.
describe("blockFixes — FN6-5", () => {
  const hoursType = { allowsHours: true, allowsDateRange: false };
  const daysType = { allowsHours: false, allowsDateRange: true };

  it("código o unidad faltantes: configuración del tipo", () => {
    expect(blockFixes(["MISSING_LINK"], daysType)).toEqual(["NOVELTY_TYPE"]);
    expect(blockFixes(["MISSING_VALUE_UNIT"], hoursType)).toEqual(["NOVELTY_TYPE"]);
  });

  it("cantidad: la novedad si el tipo la carga; si no, la unidad del tipo está mal configurada", () => {
    expect(blockFixes(["MISSING_HOURS_QUANTITY"], hoursType)).toEqual(["NOVELTY"]);
    expect(blockFixes(["MISSING_HOURS_QUANTITY"], daysType)).toEqual(["NOVELTY_TYPE"]);
    expect(blockFixes(["MISSING_DAYS_QUANTITY"], daysType)).toEqual(["NOVELTY"]);
    expect(blockFixes(["MISSING_DAYS_QUANTITY"], hoursType)).toEqual(["NOVELTY_TYPE"]);
  });

  it("fecha hasta: la novedad en un tipo con rango; un tipo sin rango no la carga", () => {
    expect(blockFixes(["MISSING_VALIDITY_TO_DATE"], daysType)).toEqual(["NOVELTY"]);
    expect(blockFixes(["MISSING_VALIDITY_TO_DATE"], hoursType)).toEqual(["NOVELTY_TYPE"]);
  });

  it("cobertura: Gestión horaria; varias correcciones, sin repetir y en orden fijo", () => {
    expect(blockFixes(["COVERAGE_REVIEW_PENDING"], daysType)).toEqual(["COVERAGE"]);
    expect(blockFixes(["COVERAGE_MISSING", "COVERAGE_REVIEW_PENDING"], hoursType)).toEqual(["COVERAGE"]);
    expect(blockFixes(["COVERAGE_REVIEW_PENDING", "MISSING_VALIDITY_TO_DATE", "MISSING_LINK", "MISSING_DAYS_QUANTITY"], daysType)).toEqual(["NOVELTY", "NOVELTY_TYPE", "COVERAGE"]);
    expect(blockFixes([], daysType)).toEqual([]);
  });

  it("§24.12: con la configuración congelada no se ofrece el tipo; sin saber si admitía rango, la fecha hasta no tiene corrección", () => {
    expect(blockFixes(["MISSING_LINK", "MISSING_HOURS_QUANTITY"], { ...hoursType, frozen: true })).toEqual(["NOVELTY"]);
    expect(blockFixes(["MISSING_DAYS_QUANTITY"], { ...hoursType, frozen: true })).toEqual([]);
    expect(blockFixes(["MISSING_VALIDITY_TO_DATE"], { ...daysType, frozen: true })).toEqual(["NOVELTY"]);
    expect(blockFixes(["MISSING_VALIDITY_TO_DATE", "COVERAGE_MISSING"], { allowsHours: false, allowsDateRange: null, frozen: true })).toEqual(["COVERAGE"]);
    expect(blockFixes(["MISSING_VALIDITY_TO_DATE"], { allowsHours: false, allowsDateRange: null })).toEqual([]);
  });
});
