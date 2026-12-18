import ExcelJS from "exceljs";
import { describe, expect, it } from "vitest";
import { buildClosureHoursExportTable, closedEmployeesFingerprint, compareLegajo, type ClosureHoursExportCatalogConcept } from "./closureHoursExport";
import { buildClosureHoursExportWorkbook, CLOSURE_HOURS_EXPORT_NOTES, missingAssignmentNote, writeClosureHoursExportWorkbook } from "./closureHoursExport.workbook";
import { settlementCompositionOf } from "./closureSnapshot";

type Concept = { hourConceptId: string; treatment: "WITHIN_BASE" | "ADDITIVE_TO_WORKED_TOTAL"; realMinutes: number; settlementMinutes: number; code?: string; name?: string };

/** Snapshot de cierre como lo guarda buildClosureSnapshots (sólo lo que lee la exportación). */
function snapshot(normalMinutes: number, concepts: Concept[], model = "WORKED_TIME_ACCOUNTING_V2") {
  const sum = (treatment: Concept["treatment"]) => concepts.filter((concept) => concept.treatment === treatment).reduce((total, concept) => total + concept.settlementMinutes, 0);
  return {
    entries: [],
    accounting: {
      model,
      concepts,
      settlement: { normalMinutes, withinBaseMinutes: sum("WITHIN_BASE"), additiveMinutes: sum("ADDITIVE_TO_WORKED_TOTAL"), noveltyMinutes: 480, totalMinutes: 0 },
    },
  };
}

const SERENO = { hourConceptId: "c-sereno", treatment: "WITHIN_BASE" as const, code: "HOR-002", name: "Sereno" };
const COLECTIVO = { hourConceptId: "c-colectivo", treatment: "ADDITIVE_TO_WORKED_TOTAL" as const, code: "HOR-003", name: "Colectivo" };

const catalog: ClosureHoursExportCatalogConcept[] = [
  { id: "c-sereno", code: "HOR-002", name: "Sereno", treatment: "WITHIN_BASE", active: true },
  { id: "c-colectivo", code: "HOR-003", name: "Colectivo", treatment: "ADDITIVE_TO_WORKED_TOTAL", active: true },
  { id: "c-adicionales", code: "HOR-004", name: "Adicionales", treatment: "ADDITIVE_TO_WORKED_TOTAL", active: true },
];

describe("settlementCompositionOf — lee la composición para liquidación congelada en el cierre", () => {
  it("toma Horas normales y los minutos para liquidación de cada concepto (V2), sin novedades", () => {
    const composition = settlementCompositionOf(snapshot(600, [{ ...SERENO, realMinutes: 180, settlementMinutes: 360 }]) as never);
    expect(composition).toEqual({ normalMinutes: 600, concepts: [{ hourConceptId: "c-sereno", treatment: "WITHIN_BASE", settlementMinutes: 360, code: "HOR-002", name: "Sereno" }] });
  });

  it("acepta el modelo V1 (cierres desde 2026-10-02) y conceptos sin nombre congelado", () => {
    const composition = settlementCompositionOf(snapshot(480, [{ hourConceptId: "c-x", treatment: "ADDITIVE_TO_WORKED_TOTAL", realMinutes: 60, settlementMinutes: 60 }], "WORKED_TIME_ACCOUNTING_V1") as never);
    expect(composition?.concepts[0]).toMatchObject({ hourConceptId: "c-x", code: null, name: null });
  });

  it.each([
    ["sin snapshot", null],
    ["cierre anterior al modelo único (sólo entries)", { entries: [{ status: "APROBADO", hours: 8, records: 1 }] }],
    ["modelo desconocido", snapshot(0, [], "OTRO")],
    ["minutos no enteros", snapshot(10.5, [])],
    ["tratamiento desconocido", { accounting: { model: "WORKED_TIME_ACCOUNTING_V2", concepts: [{ hourConceptId: "c", treatment: "OTRO", settlementMinutes: 1 }], settlement: { normalMinutes: 0, withinBaseMinutes: 0, additiveMinutes: 0 } } }],
    ["concepto duplicado", snapshot(0, [{ ...SERENO, realMinutes: 1, settlementMinutes: 1 }, { ...SERENO, realMinutes: 1, settlementMinutes: 1 }])],
  ])("devuelve null: %s", (_label, value) => {
    expect(settlementCompositionOf(value as never)).toBeNull();
  });

  it("devuelve null si la suma por tratamiento no coincide con el total que guardó el mismo cierre", () => {
    const value = snapshot(0, [{ ...COLECTIVO, realMinutes: 60, settlementMinutes: 60 }]);
    value.accounting.settlement.additiveMinutes = 120;
    expect(settlementCompositionOf(value as never)).toBeNull();
  });
});

describe("buildClosureHoursExportTable", () => {
  // Por defecto, todos los conceptos del catálogo asignados al cerrar (sin horas → 00:00).
  const allAssigned = new Set(catalog.map((concept) => concept.id));
  const employee = (legajo: string, normalMinutes: number, concepts: Concept[], assignedConceptIds: ReadonlySet<string> | null = allAssigned) => ({
    legajo, lastName: `Apellido ${legajo}`, firstName: "Nombre", composition: settlementCompositionOf(snapshot(normalMinutes, concepts) as never)!, assignedConceptIds,
  });

  it("— si el concepto no estaba asignado al cerrar, 00:00 si estaba asignado sin horas y siempre las horas existentes (aunque ya no esté asignado)", () => {
    const table = buildClosureHoursExportTable(catalog, [employee("1", 600, [{ ...COLECTIVO, realMinutes: 60, settlementMinutes: 120 }], new Set(["c-sereno"]))]);
    expect(table.columns.map((column) => column.label)).toEqual(["Sereno", "Adicionales", "Colectivo"]);
    expect(table.rows[0]).toMatchObject({ conceptMinutes: [0, null, 120], totalMinutes: 720 });
    expect(table.totals).toEqual({ normalMinutes: 600, conceptMinutes: [0, 0, 120], totalMinutes: 720 });
    expect(table.legajosWithoutAssignment).toEqual([]);
  });

  it("cierre anterior sin conceptos asignados: — donde no hay horas, las horas existentes igual, y se informa el legajo", () => {
    const table = buildClosureHoursExportTable(catalog, [employee("0010", 60, [{ ...SERENO, realMinutes: 30, settlementMinutes: 30 }], null), employee("0002", 60, [])]);
    expect(table.rows.map((row) => row.conceptMinutes)).toEqual([[0, 0, 0], [30, null, null]]);
    expect(table.legajosWithoutAssignment).toEqual(["0010"]);
  });

  it("Horas totales = suma literal de Horas normales y de cada concepto (multiplicadores incluidos), con 0 donde no hay horas", () => {
    // Domingo ×2 (WORKED_TIME_ACCOUNTING_MODEL.md §4 caso D): Normal 10, Sereno 6, Colectivo 2 = 18 h.
    const table = buildClosureHoursExportTable(catalog, [employee("0007", 600, [{ ...SERENO, realMinutes: 180, settlementMinutes: 360 }, { ...COLECTIVO, realMinutes: 60, settlementMinutes: 120 }])]);
    expect(table.columns.map((column) => column.label)).toEqual(["Sereno", "Adicionales", "Colectivo"]);
    expect(table.rows[0]).toEqual({ legajo: "0007", fullName: "Apellido 0007, Nombre", normalMinutes: 600, conceptMinutes: [360, 0, 120], totalMinutes: 1080 });
  });

  it("ordena por legajo con criterio numérico y conserva los ceros iniciales", () => {
    const table = buildClosureHoursExportTable(catalog, [employee("10", 60, []), employee("0002", 60, []), employee("1", 60, [])]);
    expect(table.rows.map((row) => row.legajo)).toEqual(["1", "0002", "10"]);
    expect(["0012", "12"].sort(compareLegajo)).toEqual(["0012", "12"]);
  });

  it("totales generales por columna", () => {
    const table = buildClosureHoursExportTable(catalog, [
      employee("1", 600, [{ ...SERENO, realMinutes: 30, settlementMinutes: 30 }]),
      employee("2", 1500, [{ ...COLECTIVO, realMinutes: 45, settlementMinutes: 45 }]),
    ]);
    expect(table.totals).toEqual({ normalMinutes: 2100, conceptMinutes: [30, 0, 45], totalMinutes: 2175 });
  });

  it("conserva un concepto deshabilitado que tuvo horas y omite uno deshabilitado sin horas en los cierres exportados", () => {
    const withInactive = [...catalog, { id: "c-viejo", code: "HOR-009", name: "Guardia vieja", treatment: "ADDITIVE_TO_WORKED_TOTAL" as const, active: false }, { id: "c-nunca", code: "HOR-010", name: "Nunca usado", treatment: "WITHIN_BASE" as const, active: false }];
    const table = buildClosureHoursExportTable(withInactive, [employee("1", 0, [{ hourConceptId: "c-viejo", treatment: "ADDITIVE_TO_WORKED_TOTAL", realMinutes: 90, settlementMinutes: 90, code: "HOR-009", name: "Guardia vieja" }])]);
    expect(table.columns.map((column) => column.label)).toEqual(["Sereno", "Adicionales", "Colectivo", "Guardia vieja"]);
    expect(table.rows[0]!.conceptMinutes).toEqual([0, 0, 0, 90]);
  });

  it("un concepto que ya no está en el catálogo usa el nombre congelado en el cierre", () => {
    const table = buildClosureHoursExportTable(catalog, [employee("1", 0, [{ hourConceptId: "c-borrado", treatment: "WITHIN_BASE", realMinutes: 10, settlementMinutes: 10, code: "HOR-020", name: "Turno noche" }])]);
    expect(table.columns.find((column) => column.hourConceptId === "c-borrado")).toEqual({ hourConceptId: "c-borrado", label: "Turno noche" });
  });

  it("dos conceptos con el mismo nombre llevan su código", () => {
    const duplicated = [...catalog, { id: "c-sereno-2", code: "HOR-030", name: "Sereno", treatment: "WITHIN_BASE" as const, active: true }];
    const table = buildClosureHoursExportTable(duplicated, [employee("1", 0, [])]);
    expect(table.columns.slice(0, 2).map((column) => column.label)).toEqual(["Sereno (HOR-002)", "Sereno (HOR-030)"]);
  });
});

describe("libro Excel de la exportación", () => {
  const table = buildClosureHoursExportTable(catalog, [
    { legajo: "0042", lastName: "Pérez", firstName: "Ana", composition: { normalMinutes: 9_630, concepts: [{ hourConceptId: "c-sereno", treatment: "WITHIN_BASE", settlementMinutes: 125, code: null, name: null }] }, assignedConceptIds: new Set(catalog.map((concept) => concept.id)) },
    { legajo: "0007", lastName: "Gómez", firstName: "Luis", composition: { normalMinutes: 480, concepts: [] }, assignedConceptIds: new Set(catalog.map((concept) => concept.id)) },
  ]);
  const info = { periodLabel: "Noviembre de 2026", scopeLabel: "Todos los legajos cerrados", employeeCount: 2, generatedAtLabel: "17/12/2026 10:00 (hora Argentina)", generatedBy: "RRHH Prueba" };
  const createdAt = new Date("2026-12-17T13:00:00Z");

  it("concepto no asignado: — como texto (SUM lo ignora) sin cambiar fórmulas ni totales; aclaración de cierres sin el dato sólo si los hay", () => {
    const mixed = buildClosureHoursExportTable(catalog, [
      { legajo: "0001", lastName: "Ruiz", firstName: "Eva", composition: { normalMinutes: 480, concepts: [{ hourConceptId: "c-colectivo", treatment: "ADDITIVE_TO_WORKED_TOTAL", settlementMinutes: 60, code: null, name: null }] }, assignedConceptIds: new Set(["c-sereno"]) },
      { legajo: "0002", lastName: "Paz", firstName: "Bruno", composition: { normalMinutes: 60, concepts: [] }, assignedConceptIds: null },
    ]);
    const workbook = buildClosureHoursExportWorkbook(mixed, info, createdAt);
    const sheet = workbook.getWorksheet("Horas")!;
    expect([sheet.getCell("E5").value, sheet.getCell("F5").value, sheet.getCell("G5").value]).toEqual([0, "—", 60 / 1440]);
    expect(sheet.getCell("F5").alignment).toMatchObject({ horizontal: "center" });
    expect(sheet.getCell("C5").value).toEqual({ formula: "SUM(D5:G5)", result: 540 / 1440 });
    expect([sheet.getCell("E6").value, sheet.getCell("F6").value, sheet.getCell("G6").value]).toEqual(["—", "—", "—"]);
    expect(sheet.getCell("F7").value).toMatchObject({ formula: "SUM(F5:F6)" });
    const infoTexts = workbook.getWorksheet("Información")!.getColumn(2).values.map(String);
    expect(infoTexts).toContain(missingAssignmentNote(["0002"]));
    expect(missingAssignmentNote(["0002"])).toContain("no se dispone de ese dato histórico");

    const withoutLegacy = buildClosureHoursExportWorkbook(table, info, createdAt).getWorksheet("Información")!.getColumn(2).values.map(String);
    expect(withoutLegacy.some((text) => text.includes("no se dispone de ese dato histórico"))).toBe(false);
  });

  it("duraciones numéricas [hh]:mm (minutos / 1440), legajo como texto, fórmulas SUM con resultado y filtro sólo sobre legajos", () => {
    const sheet = buildClosureHoursExportWorkbook(table, info, createdAt).getWorksheet("Horas")!;
    expect(sheet.getRow(4).values).toEqual([undefined, "Legajo", "Apellido y nombre", "Horas totales", "Horas normales", "Sereno", "Adicionales", "Colectivo"]);
    // Fila 5 = legajo 0007 (orden por legajo); fila 6 = 0042.
    expect(sheet.getCell("A5").value).toBe("0007");
    expect(sheet.getCell("A5").numFmt).toBe("@");
    expect(sheet.getCell("A6").value).toBe("0042");
    expect(sheet.getCell("B6").value).toBe("Pérez, Ana");
    expect(sheet.getCell("D6").value).toBe(9_630 / 1440); // 160:30, más de 24 h
    expect(sheet.getCell("D6").numFmt).toBe("[hh]:mm");
    expect(sheet.getCell("E6").value).toBe(125 / 1440);
    expect(sheet.getCell("F6").value).toBe(0); // 00:00, nunca vacío
    expect(sheet.getCell("C6").value).toEqual({ formula: "SUM(D6:G6)", result: (9_630 + 125) / 1440 });
    expect(sheet.getCell("C6").numFmt).toBe("[hh]:mm");
    expect(sheet.getCell("A7").value).toBe("Totales generales");
    expect(sheet.getCell("C7").value).toEqual({ formula: "SUM(C5:C6)", result: (9_630 + 125 + 480) / 1440 });
    expect(sheet.getCell("D7").value).toEqual({ formula: "SUM(D5:D6)", result: (9_630 + 480) / 1440 });
    expect(sheet.getCell("D7").font?.bold).toBe(true);
    expect(sheet.autoFilter).toMatchObject({ from: { row: 4, column: 1 }, to: { row: 6, column: 7 } });
    expect(sheet.views[0]).toMatchObject({ state: "frozen", xSplit: 2, ySplit: 4 });
    expect(sheet.getCell("A4").font?.bold).toBe(true);
  });

  it("el archivo generado se vuelve a abrir con las mismas fórmulas, formatos y la hoja Información", async () => {
    const buffer = await writeClosureHoursExportWorkbook(table, info, createdAt);
    expect(buffer.subarray(0, 2).toString()).toBe("PK");
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(buffer as never);
    const sheet = workbook.getWorksheet("Horas")!;
    expect(sheet.getCell("A6").value).toBe("0042");
    expect(sheet.getCell("D6").numFmt).toBe("[hh]:mm");
    expect(sheet.getCell("C7").formula).toBe("SUM(C5:C6)");
    const info2 = workbook.getWorksheet("Información")!;
    const text = info2.getSheetValues().flat().filter((value) => typeof value === "string").join("\n");
    for (const expected of ["Noviembre de 2026", "Todos los legajos cerrados", "17/12/2026 10:00 (hora Argentina)", "RRHH Prueba", ...CLOSURE_HOURS_EXPORT_NOTES]) expect(text).toContain(expected);
  });
});

describe("closedEmployeesFingerprint — huella del conjunto de legajos cerrados", () => {
  const A = "11111111-1111-4111-8111-111111111111";
  const B = "22222222-2222-4222-8222-222222222222";
  const C = "33333333-3333-4333-8333-333333333333";

  it("es determinista y no depende del orden ni de repetidos", () => {
    expect(closedEmployeesFingerprint([A, B])).toMatch(/^[0-9a-f]{64}$/);
    expect(closedEmployeesFingerprint([B, A])).toBe(closedEmployeesFingerprint([A, B]));
    expect(closedEmployeesFingerprint(new Set([A, B, A]))).toBe(closedEmployeesFingerprint([A, B]));
  });

  it("cambia si cambian los legajos aunque la cantidad sea la misma", () => {
    expect(closedEmployeesFingerprint([A, B])).not.toBe(closedEmployeesFingerprint([A, C]));
    expect(closedEmployeesFingerprint([A])).not.toBe(closedEmployeesFingerprint([]));
  });
});
