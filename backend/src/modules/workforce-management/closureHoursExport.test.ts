import ExcelJS from "exceljs";
import { describe, expect, it } from "vitest";
import { buildClosureHoursExportTable, closedEmployeesFingerprint, compareLegajo, type ClosureHoursExportCatalogConcept, type ClosureHoursExportEmployee } from "./closureHoursExport";
import { buildClosureHoursExportWorkbook, CLOSURE_HOURS_EXPORT_NOTES, missingAssignmentNote, missingNoveltyCoverageNote, writeClosureHoursExportWorkbook } from "./closureHoursExport.workbook";
import { settlementCompositionOf } from "./closureSnapshot";
import { accountEmployeePeriod, type AccountingBaseEntry, type AccountingBreakdown, type AccountingNoveltyCoverage } from "../time-entries/workedTimeAccounting";

type Concept = { hourConceptId: string; treatment: "WITHIN_BASE" | "ADDITIVE_TO_WORKED_TOTAL"; realMinutes: number; settlementMinutes: number; code?: string; name?: string };

/**
 * Snapshot de cierre como lo guarda buildClosureSnapshots (sólo lo que lee la
 * exportación). V1 no tiene `noveltyMinutes` (anterior al motor de cobertura);
 * desde V2, `totalMinutes` = normales + conceptos + cobertura.
 */
function snapshot(normalMinutes: number, concepts: Concept[], model = "WORKED_TIME_ACCOUNTING_V2", noveltyMinutes = 0) {
  const sum = (treatment: Concept["treatment"]) => concepts.filter((concept) => concept.treatment === treatment).reduce((total, concept) => total + concept.settlementMinutes, 0);
  const worked = { normalMinutes, withinBaseMinutes: sum("WITHIN_BASE"), additiveMinutes: sum("ADDITIVE_TO_WORKED_TOTAL") };
  const workedTotal = worked.normalMinutes + worked.withinBaseMinutes + worked.additiveMinutes;
  const settlement: Record<string, number> = model === "WORKED_TIME_ACCOUNTING_V1"
    ? { ...worked, totalMinutes: workedTotal }
    : { ...worked, noveltyMinutes, totalMinutes: workedTotal + noveltyMinutes };
  return { entries: [], accounting: { model, concepts, settlement } };
}

const SERENO = { hourConceptId: "c-sereno", treatment: "WITHIN_BASE" as const, code: "HOR-002", name: "Sereno" };
const COLECTIVO = { hourConceptId: "c-colectivo", treatment: "ADDITIVE_TO_WORKED_TOTAL" as const, code: "HOR-003", name: "Colectivo" };

const catalog: ClosureHoursExportCatalogConcept[] = [
  { id: "c-sereno", code: "HOR-002", name: "Sereno", treatment: "WITHIN_BASE", active: true },
  { id: "c-colectivo", code: "HOR-003", name: "Colectivo", treatment: "ADDITIVE_TO_WORKED_TOTAL", active: true },
  { id: "c-adicionales", code: "HOR-004", name: "Adicionales", treatment: "ADDITIVE_TO_WORKED_TOTAL", active: true },
];

describe("settlementCompositionOf — lee la composición para liquidación congelada en el cierre", () => {
  it("toma Horas normales y los minutos para liquidación de cada concepto (V2 sin cobertura)", () => {
    const composition = settlementCompositionOf(snapshot(600, [{ ...SERENO, realMinutes: 180, settlementMinutes: 360 }]) as never);
    expect(composition).toEqual({ normalMinutes: 600, noveltyMinutes: 0, concepts: [{ hourConceptId: "c-sereno", treatment: "WITHIN_BASE", settlementMinutes: 360, code: "HOR-002", name: "Sereno" }] });
  });

  it("V2: lee la cobertura efectiva de novedades que el cierre congeló, ya multiplicada, sin tocar los conceptos", () => {
    const composition = settlementCompositionOf(snapshot(600, [{ ...SERENO, realMinutes: 180, settlementMinutes: 360 }], "WORKED_TIME_ACCOUNTING_V2", 960) as never);
    expect(composition).toMatchObject({ normalMinutes: 600, noveltyMinutes: 960, concepts: [{ hourConceptId: "c-sereno", settlementMinutes: 360 }] });
  });

  it("acepta el modelo V1 (cierres desde 2026-10-02), sin dato de cobertura, y conceptos sin nombre congelado", () => {
    const composition = settlementCompositionOf(snapshot(480, [{ hourConceptId: "c-x", treatment: "ADDITIVE_TO_WORKED_TOTAL", realMinutes: 60, settlementMinutes: 60 }], "WORKED_TIME_ACCOUNTING_V1") as never);
    expect(composition).toMatchObject({ normalMinutes: 480, noveltyMinutes: null });
    expect(composition?.concepts[0]).toMatchObject({ hourConceptId: "c-x", code: null, name: null });
  });

  it.each([
    ["sin snapshot", null],
    ["cierre anterior al modelo único (sólo entries)", { entries: [{ status: "APROBADO", hours: 8, records: 1 }] }],
    ["modelo desconocido", snapshot(0, [], "OTRO")],
    ["minutos no enteros", snapshot(10.5, [])],
    ["tratamiento desconocido", { accounting: { model: "WORKED_TIME_ACCOUNTING_V2", concepts: [{ hourConceptId: "c", treatment: "OTRO", settlementMinutes: 1 }], settlement: { normalMinutes: 0, withinBaseMinutes: 0, additiveMinutes: 0 } } }],
    ["concepto duplicado", snapshot(0, [{ ...SERENO, realMinutes: 1, settlementMinutes: 1 }, { ...SERENO, realMinutes: 1, settlementMinutes: 1 }])],
    ["V2 sin cobertura guardada", { accounting: { model: "WORKED_TIME_ACCOUNTING_V2", concepts: [], settlement: { normalMinutes: 480, withinBaseMinutes: 0, additiveMinutes: 0, totalMinutes: 480 } } }],
    ["V2 con cobertura no entera", { accounting: { model: "WORKED_TIME_ACCOUNTING_V2", concepts: [], settlement: { normalMinutes: 0, withinBaseMinutes: 0, additiveMinutes: 0, noveltyMinutes: 10.5, totalMinutes: 10.5 } } }],
    ["V2 cuyo total no incluye la cobertura", { accounting: { model: "WORKED_TIME_ACCOUNTING_V2", concepts: [], settlement: { normalMinutes: 480, withinBaseMinutes: 0, additiveMinutes: 0, noveltyMinutes: 480, totalMinutes: 480 } } }],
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
  const employee = (legajo: string, normalMinutes: number, concepts: Concept[], assignedConceptIds: ReadonlySet<string> | null = allAssigned, noveltyMinutes = 0, model = "WORKED_TIME_ACCOUNTING_V2") => ({
    legajo, lastName: `Apellido ${legajo}`, firstName: "Nombre", composition: settlementCompositionOf(snapshot(normalMinutes, concepts, model, noveltyMinutes) as never)!, assignedConceptIds,
  });

  it("— si el concepto no estaba asignado al cerrar, 00:00 si estaba asignado sin horas y siempre las horas existentes (aunque ya no esté asignado)", () => {
    const table = buildClosureHoursExportTable(catalog, [employee("1", 600, [{ ...COLECTIVO, realMinutes: 60, settlementMinutes: 120 }], new Set(["c-sereno"]))]);
    expect(table.columns.map((column) => column.label)).toEqual(["Sereno", "Adicionales", "Colectivo"]);
    expect(table.rows[0]).toMatchObject({ conceptMinutes: [0, null, 120], totalMinutes: 720 });
    expect(table.totals).toEqual({ normalMinutes: 600, noveltyMinutes: 0, conceptMinutes: [0, 0, 120], totalMinutes: 720 });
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
    expect(table.rows[0]).toEqual({ legajo: "0007", fullName: "Apellido 0007, Nombre", normalMinutes: 600, noveltyMinutes: 0, conceptMinutes: [360, 0, 120], totalMinutes: 1080 });
  });

  it("la cobertura efectiva de novedades va entera a Horas normales; los conceptos no cambian y Horas totales sigue siendo la suma de columnas", () => {
    // 12 días de 8 h (96 h), Sereno 2 h × 4 días dentro de la jornada (Horas normales trabajadas 88 h),
    // Colectivo 1 h × 12, vacaciones 4 × 8 h + 1 domingo ×2 (16 h) = 48 h para liquidación.
    const sereno = { ...SERENO, realMinutes: 480, settlementMinutes: 480 };
    const colectivo = { ...COLECTIVO, realMinutes: 720, settlementMinutes: 720 };
    const withoutCoverage = buildClosureHoursExportTable(catalog, [employee("1", 88 * 60, [sereno, colectivo])]);
    const withCoverage = buildClosureHoursExportTable(catalog, [employee("1", 88 * 60, [sereno, colectivo], allAssigned, 48 * 60)]);
    expect(withoutCoverage.rows[0]).toMatchObject({ normalMinutes: 88 * 60, noveltyMinutes: 0, conceptMinutes: [480, 0, 720], totalMinutes: 108 * 60 });
    expect(withCoverage.rows[0]).toMatchObject({ normalMinutes: 136 * 60, noveltyMinutes: 48 * 60, conceptMinutes: [480, 0, 720], totalMinutes: 156 * 60 });
    expect(withCoverage.totals).toEqual({ normalMinutes: 136 * 60, noveltyMinutes: 48 * 60, conceptMinutes: [480, 0, 720], totalMinutes: 156 * 60 });
    expect(withCoverage.legajosWithoutNoveltyCoverage).toEqual([]);
  });

  it("cierre V1 (anterior al motor de cobertura): Horas normales sin novedades, conceptos iguales, y se informa el legajo", () => {
    const table = buildClosureHoursExportTable(catalog, [
      employee("0003", 480, [{ ...COLECTIVO, realMinutes: 60, settlementMinutes: 60 }], allAssigned, 0, "WORKED_TIME_ACCOUNTING_V1"),
      employee("0001", 480, [], allAssigned, 480),
    ]);
    expect(table.rows.map((row) => [row.legajo, row.normalMinutes, row.noveltyMinutes, row.totalMinutes])).toEqual([["0001", 960, 480, 960], ["0003", 480, 0, 540]]);
    expect(table.rows[1]!.conceptMinutes).toEqual([0, 0, 60]);
    expect(table.legajosWithoutNoveltyCoverage).toEqual(["0003"]);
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
    expect(table.totals).toEqual({ normalMinutes: 2100, noveltyMinutes: 0, conceptMinutes: [30, 0, 45], totalMinutes: 2175 });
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

describe("de punta a punta con el motor real: sólo la cobertura efectiva llega a Horas normales", () => {
  const base = (day: number, hours: number, multiplier = 1): AccountingBaseEntry => ({ employeeId: "emp-1", day, minutes: hours * 60, multiplier });
  const breakdown = (day: number, hourConceptId: string, treatment: AccountingBreakdown["treatment"], minutes: number, multiplier = 1): AccountingBreakdown => ({ employeeId: "emp-1", day, hourConceptId, treatment, minutes, multiplier });
  const coverage = (day: number, overrides: Partial<AccountingNoveltyCoverage> = {}): AccountingNoveltyCoverage => ({
    employeeId: "emp-1", day, noveltyId: `nov-${day}`, noveltyTypeId: "vacaciones", status: "APROBADO", outcome: "COVERED", scheduleReviewReason: null,
    baseMinutes: 480, resolvedBaseMinutes: null, multiplier: 1, countsTowardTotal: true, realWorkCompatibility: "INCOMPATIBLE", expectedMinutes: 480,
    reviewStatus: "NOT_REQUIRED", resolution: null, resolvedAgainstWorkedMinutes: null, ...overrides,
  });

  it("multiplicadores ya aplicados, novedades excluidas fuera y Sereno/Colectivo intactos; Horas totales = total del cierre", () => {
    const accounting = accountEmployeePeriod(
      // Día 4 con base ×2: Horas normales 6 h × 2 = 12 h y Sereno 2 h × 2 = 4 h.
      [base(2, 8), base(3, 8), base(4, 8, 2)],
      [breakdown(2, "c-sereno", "WITHIN_BASE", 120), breakdown(4, "c-sereno", "WITHIN_BASE", 120, 2), breakdown(3, "c-colectivo", "ADDITIVE_TO_WORKED_TOTAL", 60)],
      undefined,
      [
        coverage(9), // vacaciones en día hábil: cuenta 8 h
        coverage(8, { multiplier: 2 }), // vacaciones en domingo ×2: cuenta 16 h para liquidación
        coverage(3, { noveltyTypeId: "llegada-tarde", baseMinutes: 30, countsTowardTotal: false, realWorkCompatibility: "COMPATIBLE" }), // informativa
        coverage(10, { status: "PENDIENTE" }), // pendiente de aprobación
        coverage(2, { noveltyTypeId: "tramite", baseMinutes: 240 }), // incompatible con el trabajo real del día: en revisión
        coverage(15, { outcome: "DAY_OFF", baseMinutes: 0 }), // franco: no cubre
      ],
    );
    expect(accounting.novelty).toMatchObject({ settlementMinutes: 1_440, informativeMinutes: 30, pendingApprovalMinutes: 480, heldMinutes: 240 });

    // Lo que guarda el cierre (JSON), leído como lo lee la exportación.
    const closed = JSON.parse(JSON.stringify({ accounting: { model: "WORKED_TIME_ACCOUNTING_V2", ...accounting } }));
    const composition = settlementCompositionOf(closed)!;
    expect(composition).toMatchObject({ normalMinutes: 1_560, noveltyMinutes: 1_440 });

    const table = buildClosureHoursExportTable(catalog, [{ legajo: "1", lastName: "Ruiz", firstName: "Eva", composition, assignedConceptIds: null }]);
    expect(table.columns.map((column) => column.label)).toEqual(["Sereno", "Adicionales", "Colectivo"]);
    // 26 h trabajadas + 24 h de cobertura (8 + 16); Sereno 6 h y Colectivo 1 h sin cambios.
    expect(table.rows[0]).toMatchObject({ normalMinutes: 3_000, noveltyMinutes: 1_440, conceptMinutes: [360, null, 60], totalMinutes: 3_420 });
    expect(table.rows[0]!.totalMinutes).toBe(accounting.settlement.totalMinutes);
  });
});

describe("libro Excel de la exportación", () => {
  const table = buildClosureHoursExportTable(catalog, [
    { legajo: "0042", lastName: "Pérez", firstName: "Ana", composition: { normalMinutes: 9_630, noveltyMinutes: 0, concepts: [{ hourConceptId: "c-sereno", treatment: "WITHIN_BASE", settlementMinutes: 125, code: null, name: null }] }, assignedConceptIds: new Set(catalog.map((concept) => concept.id)) },
    { legajo: "0007", lastName: "Gómez", firstName: "Luis", composition: { normalMinutes: 480, noveltyMinutes: 0, concepts: [] }, assignedConceptIds: new Set(catalog.map((concept) => concept.id)) },
  ]);
  const info = { periodLabel: "Noviembre de 2026", scopeLabel: "Todos los legajos cerrados", employeeCount: 2, generatedAtLabel: "17/12/2026 10:00 (hora Argentina)", generatedBy: "RRHH Prueba" };
  const createdAt = new Date("2026-12-17T13:00:00Z");

  it("concepto no asignado: — como texto (SUM lo ignora) sin cambiar fórmulas ni totales; aclaración de cierres sin el dato sólo si los hay", () => {
    const mixed = buildClosureHoursExportTable(catalog, [
      { legajo: "0001", lastName: "Ruiz", firstName: "Eva", composition: { normalMinutes: 480, noveltyMinutes: 0, concepts: [{ hourConceptId: "c-colectivo", treatment: "ADDITIVE_TO_WORKED_TOTAL", settlementMinutes: 60, code: null, name: null }] }, assignedConceptIds: new Set(["c-sereno"]) },
      { legajo: "0002", lastName: "Paz", firstName: "Bruno", composition: { normalMinutes: 60, noveltyMinutes: 0, concepts: [] }, assignedConceptIds: null },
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
    expect(expectFormulasMatchCachedResults(sheet)).toBe(2 + 5);
  });

  it("cobertura en Horas normales: al abrir el archivo, Horas totales y los totales la incluyen, los conceptos no cambian y la hoja Información lo aclara", async () => {
    const all = new Set(catalog.map((concept) => concept.id));
    const withCoverage = buildClosureHoursExportTable(catalog, [
      // 88 h trabajadas + 48 h de vacaciones (ya multiplicadas en el cierre); Sereno 8 h, Colectivo 12 h.
      { legajo: "0001", lastName: "Ruiz", firstName: "Eva", composition: { normalMinutes: 5_280, noveltyMinutes: 2_880, concepts: [{ hourConceptId: "c-sereno", treatment: "WITHIN_BASE", settlementMinutes: 480, code: null, name: null }, { hourConceptId: "c-colectivo", treatment: "ADDITIVE_TO_WORKED_TOTAL", settlementMinutes: 720, code: null, name: null }] }, assignedConceptIds: all },
      // Cierre V1: sin dato de cobertura.
      { legajo: "0002", lastName: "Paz", firstName: "Bruno", composition: { normalMinutes: 480, noveltyMinutes: null, concepts: [] }, assignedConceptIds: all },
    ]);
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(await writeClosureHoursExportWorkbook(withCoverage, info, createdAt) as never);
    const sheet = workbook.getWorksheet("Horas")!;
    expect(sheet.getRow(4).values).toEqual([undefined, "Legajo", "Apellido y nombre", "Horas totales", "Horas normales", "Sereno", "Adicionales", "Colectivo"]);
    const minutesAt = (address: string) => Math.round(numericValue(sheet.getCell(address).value) * 1440);
    expect(minutesAt("D5")).toBe(8_160); // 136:00 = 88 h trabajadas + 48 h de cobertura
    expect(sheet.getCell("D5").numFmt).toBe("[hh]:mm");
    expect(["E5", "F5", "G5"].map(minutesAt)).toEqual([480, 0, 720]); // Sereno, Adicionales, Colectivo intactos
    expect(sheet.getCell("C5").formula).toBe("SUM(D5:G5)");
    expect(minutesAt("C5")).toBe(9_360); // 156:00
    expect(minutesAt("D6")).toBe(480);
    expect(sheet.getCell("C7").formula).toBe("SUM(C5:C6)");
    expect(minutesAt("C7")).toBe(9_360 + 480);
    expect(sheet.getCell("D7").formula).toBe("SUM(D5:D6)");
    expect(minutesAt("D7")).toBe(8_160 + 480);
    expect(expectFormulasMatchCachedResults(sheet)).toBe(2 + 5);

    const infoTexts = workbook.getWorksheet("Información")!.getColumn(2).values.map(String);
    expect(infoTexts).toContain(missingNoveltyCoverageNote(["0002"]).text);
    expect(infoTexts).toContain("0002");
    expect(infoTexts.some((text) => text.includes("Horas normales incluye la cobertura de novedades aprobadas"))).toBe(true);
    expect(infoTexts.some((text) => text.includes("No incluye novedades (vacaciones"))).toBe(false); // la nota anterior a esta regla
    expect(infoTexts.some((text) => text.includes("no se dispone de ese dato histórico"))).toBe(false);
  });
});

/**
 * Número de serie de Excel de un valor releído. Al cargar, ExcelJS entrega
 * como Date las celdas con formato de hora ([hh]:mm): se vuelve al número que
 * guarda el archivo (días desde 1899-12-30). null si no es numérico.
 */
function excelSerial(value: unknown): number | null {
  if (typeof value === "number") return value;
  if (value instanceof Date) return (value.getTime() - Date.UTC(1899, 11, 30)) / 86_400_000;
  return null;
}

describe("hoja Información con muchos cierres V1 (hallazgo Codex P2)", () => {
  it("nombra todos los legajos sin cobertura, sin «y N más», en filas de hasta 15, y la hoja Horas queda igual", async () => {
    const legajos = Array.from({ length: 32 }, (_, index) => String(index + 1).padStart(4, "0"));
    const all = new Set(catalog.map((concept) => concept.id));
    const v1 = (legajo: string): ClosureHoursExportEmployee => ({ legajo, lastName: "Histórico", firstName: legajo, composition: { normalMinutes: 480, noveltyMinutes: null, concepts: [{ hourConceptId: "c-colectivo", treatment: "ADDITIVE_TO_WORKED_TOTAL" as const, settlementMinutes: 60, code: null, name: null }] }, assignedConceptIds: all });
    const asV2 = (legajo: string) => ({ ...v1(legajo), composition: { ...v1(legajo).composition, noveltyMinutes: 0 } });
    const info = { periodLabel: "Septiembre de 2026", scopeLabel: "Todos los legajos cerrados", employeeCount: legajos.length, generatedAtLabel: "28/12/2026 10:00 (hora Argentina)", generatedBy: "RRHH Prueba" };
    const createdAt = new Date("2026-12-28T13:00:00Z");
    const reopen = async (employees: ClosureHoursExportEmployee[]) => {
      const workbook = new ExcelJS.Workbook();
      await workbook.xlsx.load(await writeClosureHoursExportWorkbook(buildClosureHoursExportTable(catalog, employees), info, createdAt) as never);
      return workbook;
    };

    const workbook = await reopen(legajos.map(v1));
    const infoSheet = workbook.getWorksheet("Información")!;
    const texts = infoSheet.getColumn(2).values.filter((value): value is string => typeof value === "string");
    const note = missingNoveltyCoverageNote(legajos);
    expect(note.text).toContain("32 legajos tienen");
    expect(note.details).toEqual([legajos.slice(0, 15).join(", "), legajos.slice(15, 30).join(", "), legajos.slice(30).join(", ")]);
    const start = texts.indexOf(note.text);
    expect(start).toBeGreaterThan(-1);
    expect(texts.slice(start + 1, start + 4)).toEqual(note.details);
    const listed = note.details.join(", ").split(", ");
    expect(listed).toEqual(legajos);
    expect(texts.some((text) => / y \d+ más/.test(text) && text.includes("cobertura"))).toBe(false);
    // Las filas de la lista continúan la aclaración: sin número propio y con ajuste de línea.
    infoSheet.eachRow((row) => {
      if (!note.details.includes(row.getCell(2).value as string)) return;
      expect(row.getCell(1).value ?? null).toBeNull();
      expect(row.getCell(2).alignment).toMatchObject({ wrapText: true });
    });

    // La hoja Horas es la misma que con esos cierres en V2 sin cobertura: sólo cambia Información.
    const horas = workbook.getWorksheet("Horas")!;
    const control = (await reopen(legajos.map(asV2))).getWorksheet("Horas")!;
    expect(horas.rowCount).toBe(control.rowCount);
    for (let rowNumber = 1; rowNumber <= control.rowCount; rowNumber += 1) {
      expect(horas.getRow(rowNumber).values).toEqual(control.getRow(rowNumber).values);
    }
    expect(horas.getRow(4).values).toEqual([undefined, "Legajo", "Apellido y nombre", "Horas totales", "Horas normales", "Sereno", "Adicionales", "Colectivo"]);
    expect(horas.getCell("C5").formula).toBe("SUM(D5:G5)");
    expect(horas.getCell(`C${5 + legajos.length}`).formula).toBe(`SUM(C5:C${4 + legajos.length})`);
    expect(expectFormulasMatchCachedResults(horas)).toBe(legajos.length + 5);
  });
});

/** Valor de una celda como lo usa Excel en un SUM: número, resultado de otra fórmula, o 0 (el texto "—" no suma). */
function numericValue(value: ExcelJS.CellValue) {
  if (value && typeof value === "object" && "formula" in value) return excelSerial((value as { result?: unknown }).result) ?? 0;
  return excelSerial(value) ?? 0;
}

/**
 * Lo que calcula Excel al abrir el libro: cada SUM recalculado con las celdas
 * del archivo debe dar el resultado que el archivo guardó (el que muestran los
 * visores que no recalculan). Devuelve cuántas fórmulas verificó.
 */
function expectFormulasMatchCachedResults(sheet: ExcelJS.Worksheet) {
  let checked = 0;
  sheet.eachRow((row) => row.eachCell((cell) => {
    const value = cell.value as { formula?: string; result?: unknown } | null;
    if (!value || typeof value !== "object" || !value.formula) return;
    const match = /^SUM\(([A-Z]+)(\d+):([A-Z]+)(\d+)\)$/.exec(value.formula);
    expect(match, value.formula).not.toBeNull();
    const [, fromColumn, fromRow, toColumn, toRow] = match!;
    let sum = 0;
    for (let rowNumber = Number(fromRow); rowNumber <= Number(toRow); rowNumber += 1) {
      for (let column = sheet.getColumn(fromColumn!).number; column <= sheet.getColumn(toColumn!).number; column += 1) sum += numericValue(sheet.getRow(rowNumber).getCell(column).value);
    }
    expect(excelSerial(value.result), `${cell.address} ${value.formula}`).toBeCloseTo(sum, 9);
    checked += 1;
  }));
  return checked;
}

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
