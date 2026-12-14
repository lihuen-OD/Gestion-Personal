import { describe, expect, it } from "vitest";
import {
  accountDay,
  accountEmployeePeriod,
  accountEmployeePeriods,
  applyDayOffExclusions,
  dayOffKey,
  isAutomaticTimeEntrySource,
  prismaBreakdownPrecedenceView,
  resolveEffectiveBreakdowns,
  toAccountingBaseEntry,
  toAccountingBreakdown,
  withinBaseCoverageMinutes,
  type AccountingBaseEntry,
  type AccountingBreakdown,
} from "./workedTimeAccounting";

const H = 60;
const EMPLOYEE = "emp-1";

function base(hours: number, multiplier = 1, day = 1): AccountingBaseEntry {
  return { employeeId: EMPLOYEE, day, minutes: hours * H, multiplier };
}

function sereno(hours: number, multiplier = 1, day = 1, interval?: [string, string]): AccountingBreakdown {
  return {
    employeeId: EMPLOYEE,
    day,
    hourConceptId: "sereno",
    treatment: "WITHIN_BASE",
    minutes: hours * H,
    multiplier,
    startAt: interval ? new Date(interval[0]) : null,
    endAt: interval ? new Date(interval[1]) : null,
  };
}

function colectivo(hours: number, multiplier = 1, day = 1): AccountingBreakdown {
  return { employeeId: EMPLOYEE, day, hourConceptId: "colectivo", treatment: "ADDITIVE_TO_WORKED_TOTAL", minutes: hours * H, multiplier };
}

function concept(day: ReturnType<typeof accountDay>, id: string) {
  return day.concepts.find((item) => item.hourConceptId === id);
}

describe("workedTimeAccounting — fórmulas oficiales", () => {
  it("Caso 1: base 8 sin conceptos x1 → normal 8, real 8, liquidable 8", () => {
    const day = accountDay(1, [base(8)], []);
    expect(day.normalResidualMinutes).toBe(8 * H);
    expect(day.totalWorkedMinutes).toBe(8 * H);
    expect(day.settlement.totalMinutes).toBe(8 * H);
  });

  it("Caso 2: base 8 + Sereno 3 (dentro) x1 → normal 5, Sereno 3, real 8, liquidable 8", () => {
    const day = accountDay(1, [base(8)], [sereno(3)]);
    expect(day.normalResidualMinutes).toBe(5 * H);
    expect(concept(day, "sereno")?.realMinutes).toBe(3 * H);
    expect(day.totalWorkedMinutes).toBe(8 * H);
    expect(day.settlement.totalMinutes).toBe(8 * H);
  });

  it("Caso 3: base 8 + Colectivo 1 (adicional) x1 → normal 8, real 9, liquidable 9", () => {
    const day = accountDay(1, [base(8)], [colectivo(1)]);
    expect(day.normalResidualMinutes).toBe(8 * H);
    expect(concept(day, "colectivo")?.realMinutes).toBe(1 * H);
    expect(day.totalWorkedMinutes).toBe(9 * H);
    expect(day.settlement.totalMinutes).toBe(9 * H);
  });

  it("Caso 4 (principal): base 8 + Sereno 3 + Colectivo 1 x1 → 5 + 3 + 1 = 9", () => {
    const day = accountDay(1, [base(8)], [sereno(3), colectivo(1)]);
    expect(day.baseMinutes).toBe(8 * H);
    expect(day.normalResidualMinutes).toBe(5 * H);
    expect(concept(day, "sereno")?.realMinutes).toBe(3 * H);
    expect(concept(day, "colectivo")?.realMinutes).toBe(1 * H);
    expect(day.totalWorkedMinutes).toBe(9 * H);
    expect(day.settlement.totalMinutes).toBe(9 * H);
  });

  it("Caso 5 (domingo x2): base 8 + Sereno 3 + Colectivo 1 → liquidable 10 + 6 + 2 = 18, real 9 (nunca 22 ni 24)", () => {
    const day = accountDay(1, [base(8, 2)], [sereno(3, 2), colectivo(1, 2)]);
    expect(day.totalWorkedMinutes).toBe(9 * H);
    expect(day.settlement.normalMinutes).toBe(10 * H);
    expect(concept(day, "sereno")?.settlementMinutes).toBe(6 * H);
    expect(concept(day, "colectivo")?.settlementMinutes).toBe(2 * H);
    expect(day.settlement.withinBaseMinutes).toBe(6 * H);
    expect(day.settlement.additiveMinutes).toBe(2 * H);
    expect(day.settlement.totalMinutes).toBe(18 * H);
    expect(day.settlement.totalMinutes).toBe(day.totalWorkedMinutes * 2);
    expect(day.multiplier).toBe(2);
  });

  it("Caso 6: base 8 + Sereno 3 x2 → normal 10, Sereno 6, real 8, equivalencia 16", () => {
    const day = accountDay(1, [base(8, 2)], [sereno(3, 2)]);
    expect(day.settlement.normalMinutes).toBe(10 * H);
    expect(concept(day, "sereno")?.settlementMinutes).toBe(6 * H);
    expect(day.totalWorkedMinutes).toBe(8 * H);
    expect(day.settlement.totalMinutes).toBe(16 * H);
  });

  it("Caso 7: base 0 + Colectivo 2 en domingo x2 → real 2, equivalencia 4 (sin depender de un TimeEntry base)", () => {
    const day = accountDay(1, [], [colectivo(2, 2)]);
    expect(day.baseMinutes).toBe(0);
    expect(day.totalWorkedMinutes).toBe(2 * H);
    expect(day.settlement.totalMinutes).toBe(4 * H);
    expect(day.multiplier).toBe(2);
  });

  it("Caso 8: base 0 + Sereno 2 (dentro) → queda inválido (excedente), nunca se convierte en 2 h adicionales", () => {
    const day = accountDay(1, [], [sereno(2)]);
    expect(day.totalWorkedMinutes).toBe(0);
    expect(day.additiveMinutes).toBe(0);
    expect(day.normalResidualMinutes).toBe(0);
    expect(day.withinBaseExcessMinutes).toBe(2 * H);
    expect(day.withinBaseCoveredMinutes).toBe(0);
  });

  it("un concepto adicional nunca se resta de la base: base 8 + Sereno 3 + Colectivo 4 → normal 5 (no 1)", () => {
    const day = accountDay(1, [base(8)], [sereno(3), colectivo(4)]);
    expect(day.normalResidualMinutes).toBe(5 * H);
    expect(day.totalWorkedMinutes).toBe(12 * H);
  });

  it("solapamiento WITHIN_BASE: Sereno 23:00–02:00 + otro concepto dentro de la jornada 01:00–03:00 sobre base 8 → cobertura 4 (unión), normal 4, no 3", () => {
    // Fechas UTC equivalentes a la noche Argentina (UTC-3) — misma fecha
    // calendario para todos los tramos en este caso de prueba.
    const serenoInterval = sereno(3, 1, 1, ["2026-08-04T02:00:00.000Z", "2026-08-04T05:00:00.000Z"]);
    const nocturna: AccountingBreakdown = {
      employeeId: EMPLOYEE,
      day: 1,
      hourConceptId: "nocturna",
      treatment: "WITHIN_BASE",
      minutes: 2 * H,
      multiplier: 1,
      startAt: new Date("2026-08-04T04:00:00.000Z"),
      endAt: new Date("2026-08-04T06:00:00.000Z"),
    };
    const day = accountDay(1, [base(8)], [serenoInterval, nocturna]);
    expect(day.withinBaseMinutes).toBe(5 * H);
    expect(day.withinBaseCoveredMinutes).toBe(4 * H);
    expect(day.withinBaseOverlapMinutes).toBe(1 * H);
    expect(day.normalResidualMinutes).toBe(4 * H);
    // Cada concepto conserva su desglose individual.
    expect(concept(day, "sereno")?.realMinutes).toBe(3 * H);
    expect(concept(day, "nocturna")?.realMinutes).toBe(2 * H);
    // El total real nunca suma conceptos dentro de la jornada.
    expect(day.totalWorkedMinutes).toBe(8 * H);
  });

  it("desgloses manuales sin intervalo se toman como distribución declarada (sin posición)", () => {
    expect(withinBaseCoverageMinutes([sereno(2), { ...sereno(1), hourConceptId: "otro" }])).toBe(3 * H);
  });

  it("cruce de medianoche sábado 22:00 → domingo 03:00: sábado x1, domingo x2, nunca x2 a toda la jornada", () => {
    // TimeEntry/desgloses ya vienen partidos por fecha Argentina (fichador y
    // generador automático): sábado día 1 = 2 h, domingo día 2 = 3 h.
    const period = accountEmployeePeriod(
      [base(2, 1, 1), base(3, 2, 2)],
      [sereno(1, 1, 1), sereno(3, 2, 2)],
    );
    expect(period.days["1"]?.settlement.totalMinutes).toBe(2 * H);
    expect(period.days["1"]?.multiplier).toBe(1);
    expect(period.days["2"]?.settlement.totalMinutes).toBe(6 * H);
    expect(period.days["2"]?.multiplier).toBe(2);
    expect(period.totalWorkedMinutes).toBe(5 * H);
    expect(period.settlement.totalMinutes).toBe(8 * H);
    expect(period.hasSpecialMultiplier).toBe(true);
  });

  it("agrega el período por empleado sin mezclar empleados", () => {
    const result = accountEmployeePeriods(
      [base(8, 2), { ...base(4), employeeId: "emp-2" }],
      [sereno(3, 2), colectivo(1, 2)],
    );
    expect(result.get(EMPLOYEE)?.totalWorkedMinutes).toBe(9 * H);
    expect(result.get(EMPLOYEE)?.settlement.totalMinutes).toBe(18 * H);
    expect(result.get("emp-2")?.totalWorkedMinutes).toBe(4 * H);
    expect(result.get("emp-2")?.settlement.totalMinutes).toBe(4 * H);
  });

  it("período combinado: concepto agregado por id con real y liquidable", () => {
    const period = accountEmployeePeriod([base(8, 2, 1), base(8, 1, 2)], [sereno(3, 2, 1), sereno(3, 1, 2), colectivo(1, 2, 1)]);
    expect(period.concepts.find((item) => item.hourConceptId === "sereno")).toMatchObject({ realMinutes: 6 * H, settlementMinutes: 9 * H });
    expect(period.normalResidualMinutes).toBe(10 * H);
    expect(period.totalWorkedMinutes).toBe(17 * H);
    expect(period.settlement.totalMinutes).toBe(18 * H + 8 * H);
  });

  // §17: la grilla, el export y el cierre se leen por concepto. Cada fila
  // (Horas normales y cada concepto) tiene real y para liquidación por día y
  // por período; la equivalencia total queda sólo como control.
  it("período mixto por concepto: Prueba 6 + 1×2 → real 7 / liquidación 8; Colectivo 6 + 2×2 → real 8 / liquidación 10", () => {
    const prueba = (hours: number, multiplier: number, day: number): AccountingBreakdown => ({ ...sereno(hours, multiplier, day), hourConceptId: "prueba" });
    const period = accountEmployeePeriod(
      [base(8, 1, 1), base(8, 1, 2), base(8, 1, 3), base(2 + 26 / 60, 2, 5)],
      [prueba(2, 1, 1), prueba(2, 1, 2), prueba(2, 1, 3), prueba(1, 2, 5), colectivo(2, 1, 1), colectivo(2, 1, 2), colectivo(2, 1, 3), colectivo(2, 2, 5)],
    );

    expect(period.concepts.find((item) => item.hourConceptId === "prueba")).toMatchObject({ realMinutes: 7 * H, settlementMinutes: 8 * H });
    expect(period.concepts.find((item) => item.hourConceptId === "colectivo")).toMatchObject({ realMinutes: 8 * H, settlementMinutes: 10 * H });
    // Horas normales: 6+6+6 reales x1 + 1 h 26 min x2.
    expect(period.normalResidualMinutes).toBe(18 * H + 86);
    expect(period.settlement.normalMinutes).toBe(18 * H + 172);
    // El día especial expone cada componente por separado.
    expect(period.days["5"]!.settlement).toMatchObject({ normalMinutes: 172, withinBaseMinutes: 2 * H, additiveMinutes: 4 * H });
    expect(concept(period.days["5"]!, "prueba")).toMatchObject({ realMinutes: H, settlementMinutes: 2 * H });
    expect(concept(period.days["5"]!, "colectivo")).toMatchObject({ realMinutes: 2 * H, settlementMinutes: 4 * H });
    // Total trabajado nunca se multiplica: base + adicionales reales.
    expect(period.totalWorkedMinutes).toBe(24 * H + 146 + 8 * H);
  });

  it("multiplicador x1.5 por concepto: base 8 + Sereno 3 + Colectivo 2 → normal 7.5, Sereno 4.5, Colectivo 3; real 10", () => {
    const day = accountDay(1, [base(8, 1.5)], [sereno(3, 1.5), colectivo(2, 1.5)]);
    expect(day.settlement).toEqual({ normalMinutes: 7.5 * H, withinBaseMinutes: 4.5 * H, additiveMinutes: 3 * H, noveltyMinutes: 0, totalMinutes: 15 * H });
    expect(concept(day, "sereno")).toMatchObject({ realMinutes: 3 * H, settlementMinutes: 4.5 * H });
    expect(concept(day, "colectivo")).toMatchObject({ realMinutes: 2 * H, settlementMinutes: 3 * H });
    expect(day.totalWorkedMinutes).toBe(10 * H);
  });

  it("sin Hora Especial, real y para liquidación coinciden en cada concepto", () => {
    const day = accountDay(1, [base(8)], [sereno(3), colectivo(1)]);
    for (const item of day.concepts) expect(item.settlementMinutes).toBe(item.realMinutes);
    expect(day.settlement.normalMinutes).toBe(day.normalResidualMinutes);
  });

  it("adaptadores Prisma: horas decimales a minutos, multiplicador Decimal, tratamiento obligatorio", () => {
    expect(toAccountingBaseEntry({ employeeId: EMPLOYEE, day: 3, hours: "7.5", appliedMultiplier: "2.00", accumulationTrackedAt: null })).toEqual({ employeeId: EMPLOYEE, day: 3, minutes: 450, multiplier: 2, dayOffExcludable: false });
    expect(() => toAccountingBreakdown({ employeeId: EMPLOYEE, day: 1, hourConceptId: "x", minutes: 60, hourConcept: { workTreatment: null }, manualCorrection: null })).toThrow();
  });
});


// docs/decisions/EMPLOYEE_DAY_OFF.md §7: en un franco no computan las horas
// automáticas de jornadas de esa fecha operativa; lo cargado o corregido por
// una persona sí. El índice simula lo que arma loadDayOffAccounting.
describe("workedTimeAccounting — francos", () => {
  const DATE = "2026-11-05";
  const DAY = 5;
  const autoBase = (hours: number, overrides: Partial<AccountingBaseEntry> = {}): AccountingBaseEntry => ({ ...base(hours, 1, DAY), dateKey: DATE, dayOffExcludable: true, ...overrides });
  const index = (excluded: Record<string, number>, shifts: string[] = ["shift-franco"]) => ({
    excludedBaseMinutes: new Map(Object.entries(excluded).map(([date, minutes]) => [dayOffKey(EMPLOYEE, date), minutes])),
    excludedWorkShiftIds: new Set(shifts),
    dayOffDates: new Set([dayOffKey(EMPLOYEE, DATE)]),
  });

  it("señal: sólo los canales del fichador son automáticos; null (carga manual) y ADMIN (registrado/corregido por una persona) no", () => {
    for (const source of ["KIOSK", "PUBLIC_CLOCK_PHOTO", "PORTAL_DNI", "BIOTIME", "FACIAL"] as const) expect(isAutomaticTimeEntrySource(source)).toBe(true);
    expect(isAutomaticTimeEntrySource("ADMIN")).toBe(false);
    expect(isAutomaticTimeEntrySource(null)).toBe(false);
    expect(toAccountingBaseEntry({ employeeId: EMPLOYEE, day: DAY, hours: 8, date: new Date(`${DATE}T00:00:00.000Z`), source: "KIOSK", accumulationTrackedAt: null })).toMatchObject({ dateKey: DATE, dayOffExcludable: true });
  });

  it("franco sin actividad → 0 h (no hay filas que contar)", () => {
    const period = accountEmployeePeriod([], [], index({}, []));
    expect(period.totalWorkedMinutes).toBe(0);
  });

  it("franco con fichada de 8 h (automática) → 0 h computadas, 8 h registradas sin computar", () => {
    const period = accountEmployeePeriod([autoBase(8)], [], index({ [DATE]: 8 * H }));

    expect(period.totalWorkedMinutes).toBe(0);
    expect(period.baseMinutes).toBe(0);
    expect(period.days[String(DAY)]).toMatchObject({ baseMinutes: 0, totalWorkedMinutes: 0, dayOffUncountedMinutes: 8 * H });
    expect(period.dayOffUncountedMinutes).toBe(8 * H);
  });

  it("franco con fichada corregida a mano por un responsable (source ADMIN) → computan las horas reconocidas", () => {
    const period = accountEmployeePeriod([autoBase(8, { dayOffExcludable: false })], [], index({ [DATE]: 8 * H }));

    expect(period.totalWorkedMinutes).toBe(8 * H);
    expect(period.dayOffUncountedMinutes).toBe(0);
  });

  it("franco + carga manual de 6 h sin fichada → 6 h computadas", () => {
    const period = accountEmployeePeriod([autoBase(6, { dayOffExcludable: false })], [], index({}, []));
    expect(period.totalWorkedMinutes).toBe(6 * H);
  });

  it("franco cancelado (índice sin franco) → las mismas 8 h automáticas vuelven a computar", () => {
    const period = accountEmployeePeriod([autoBase(8)], []);
    expect(period.totalWorkedMinutes).toBe(8 * H);
  });

  it("fila automática que mezcla una jornada en franco (2 h) y otra que no (3 h): sólo se descuenta la del franco", () => {
    const period = accountEmployeePeriod([autoBase(5)], [], index({ [DATE]: 2 * H }));
    expect(period.totalWorkedMinutes).toBe(3 * H);
    expect(period.dayOffUncountedMinutes).toBe(2 * H);
  });

  // Revisión Codex, hallazgo 1: corrección de Horas base 05:00 → fichada en
  // franco 04:00 → jornada cargada a mano 02:00. La última acumulación deja la
  // fila en ADMIN, pero es una fila acumulativa (accumulationTrackedAt): se le
  // siguen descontando las horas de la fichada en franco que la corrección no
  // contempló. El valor reconocido (05:00) y la jornada manual (02:00) computan.
  it("hallazgo 1 — fila acumulativa en ADMIN (corrección + fichada en franco + jornada manual): la fichada en franco sigue sin computar", () => {
    const row = toAccountingBaseEntry({ employeeId: EMPLOYEE, day: DAY, hours: 11, date: new Date(`${DATE}T00:00:00.000Z`), source: "ADMIN", accumulationTrackedAt: new Date("2026-11-05T12:00:00.000Z") });
    expect(row).toMatchObject({ minutes: 660, dayOffExcludable: true });

    const period = accountEmployeePeriod([row], [], index({ [DATE]: 4 * H }));
    expect(period.totalWorkedMinutes).toBe(7 * H);
    expect(period.dayOffUncountedMinutes).toBe(4 * H);
  });

  it("hallazgo 1 — una fila manual anterior a la regla (ADMIN sin seguimiento) sigue computando entera (horas reconocidas, sin reinterpretar)", () => {
    const row = toAccountingBaseEntry({ employeeId: EMPLOYEE, day: DAY, hours: 8, date: new Date(`${DATE}T00:00:00.000Z`), source: "ADMIN", accumulationTrackedAt: null });
    expect(row.dayOffExcludable).toBe(false);
    expect(accountEmployeePeriod([row], [], index({ [DATE]: 8 * H })).totalWorkedMinutes).toBe(8 * H);
  });

  it("el descuento nunca deja minutos negativos (tope: los minutos de la fila)", () => {
    const period = accountEmployeePeriod([autoBase(1)], [], index({ [DATE]: 8 * H }));
    expect(period.totalWorkedMinutes).toBe(0);
    expect(period.dayOffUncountedMinutes).toBe(H);
  });

  it("desgloses: AUTOMATIC de la jornada en franco no computa; MANUAL sí; AUTOMATIC sin jornada se atribuye por la fecha del franco", () => {
    const automaticSereno = { ...sereno(2, 1, DAY), dateKey: DATE, automatic: true, workShiftId: "shift-franco" };
    const otherShiftSereno = { ...sereno(1, 1, DAY), dateKey: DATE, automatic: true, workShiftId: "shift-otra" };
    const legacyColectivo = { ...colectivo(1, 1, DAY), dateKey: DATE, automatic: true, workShiftId: null };
    const manualColectivo = { ...colectivo(2, 1, DAY), dateKey: DATE, automatic: false };

    const result = applyDayOffExclusions([], [automaticSereno, otherShiftSereno, legacyColectivo, manualColectivo], index({}));

    expect(result.excludedBreakdowns).toEqual([automaticSereno, legacyColectivo]);
    expect(result.breakdowns).toEqual([otherShiftSereno, manualColectivo]);
  });

  it("sin francos devuelve exactamente las mismas filas (ningún costo ni cambio para el resto de los días)", () => {
    const entries = [autoBase(8)];
    const result = applyDayOffExclusions(entries, []);
    expect(result.baseEntries).toBe(entries);
    expect(result.uncountedBase).toEqual([]);
  });

  it("varios empleados: el franco de uno nunca descuenta horas del otro", () => {
    const other = { ...autoBase(8), employeeId: "emp-2" };
    const result = accountEmployeePeriods([autoBase(8), other], [], index({ [DATE]: 8 * H }));
    expect(result.get(EMPLOYEE)!.totalWorkedMinutes).toBe(0);
    expect(result.get("emp-2")!.totalWorkedMinutes).toBe(8 * H);
  });
});

// docs/decisions/MANUAL_BREAKDOWN_PRECEDENCE.md: una corrección MANUAL es el
// valor definitivo del concepto para esa persona y fecha; los AUTOMATIC de la
// misma clave se conservan como evidencia y no computan.
describe("workedTimeAccounting — precedencia manual de conceptos", () => {
  const DATE = "2026-12-05";
  const baseOn = (minutes: number, dateKey = DATE): AccountingBaseEntry => ({ employeeId: EMPLOYEE, day: Number(dateKey.slice(8)), minutes, multiplier: 1, dateKey, dayOffExcludable: false });
  const row = (hourConceptId: string, treatment: AccountingBreakdown["treatment"], minutes: number, automatic: boolean, dateKey = DATE, interval?: [string, string]): AccountingBreakdown => ({
    employeeId: EMPLOYEE,
    day: Number(dateKey.slice(8)),
    hourConceptId,
    treatment,
    minutes,
    multiplier: 1,
    dateKey,
    automatic,
    startAt: interval ? new Date(interval[0]) : null,
    endAt: interval ? new Date(interval[1]) : null,
  });
  const dayOf = (period: ReturnType<typeof accountEmployeePeriod>, dateKey = DATE) => period.days[String(Number(dateKey.slice(8)))]!;

  it("Caso A: base 12:00, Sereno automático 0:16 y manual 9:00 → Sereno 9:00, normales 3:00, total 12:00", () => {
    const day = dayOf(accountEmployeePeriod([baseOn(720)], [
      row("sereno", "WITHIN_BASE", 16, true, DATE, ["2026-12-05T03:00:00.000Z", "2026-12-05T03:16:00.000Z"]),
      row("sereno", "WITHIN_BASE", 540, false),
    ]));
    expect(concept(day, "sereno")?.realMinutes).toBe(540);
    expect(day.normalResidualMinutes).toBe(180);
    expect(day.totalWorkedMinutes).toBe(720);
  });

  it("Caso B: base 12:00, Sereno automático 3:00 y manual 9:16 → Sereno 9:16, normales 2:44, total 12:00", () => {
    const day = dayOf(accountEmployeePeriod([baseOn(720)], [
      row("sereno", "WITHIN_BASE", 180, true, DATE, ["2026-12-05T01:00:00.000Z", "2026-12-05T04:00:00.000Z"]),
      row("sereno", "WITHIN_BASE", 556, false),
    ]));
    expect(concept(day, "sereno")?.realMinutes).toBe(556);
    expect(day.normalResidualMinutes).toBe(164);
    expect(day.totalWorkedMinutes).toBe(720);
  });

  it("Caso C: automático 3:00 y corrección manual 0:00 → efectivo 0:00 (cero explícito)", () => {
    const day = dayOf(accountEmployeePeriod([baseOn(480)], [row("sereno", "WITHIN_BASE", 180, true), row("sereno", "WITHIN_BASE", 0, false)]));
    expect(concept(day, "sereno")?.realMinutes).toBe(0);
    expect(day.normalResidualMinutes).toBe(480);
  });

  it("Caso D: dos jornadas automáticas sin corrección → se acumulan (4:00 + 5:00 = 9:00)", () => {
    const day = dayOf(accountEmployeePeriod([baseOn(720)], [row("sereno", "WITHIN_BASE", 240, true), row("sereno", "WITHIN_BASE", 300, true)]));
    expect(concept(day, "sereno")?.realMinutes).toBe(540);
  });

  it("ADDITIVE: base 8:00, automático 1:00 y manual 2:00 → concepto 2:00, total 10:00", () => {
    const day = dayOf(accountEmployeePeriod([baseOn(480)], [row("colectivo", "ADDITIVE_TO_WORKED_TOTAL", 60, true), row("colectivo", "ADDITIVE_TO_WORKED_TOTAL", 120, false)]));
    expect(concept(day, "colectivo")?.realMinutes).toBe(120);
    expect(day.additiveMinutes).toBe(120);
    expect(day.totalWorkedMinutes).toBe(600);
  });

  it("la corrección sólo afecta su concepto y su fecha", () => {
    const period = accountEmployeePeriod([baseOn(480), baseOn(480, "2026-12-06")], [
      row("sereno", "WITHIN_BASE", 120, true),
      row("sereno", "WITHIN_BASE", 60, false),
      row("colectivo", "ADDITIVE_TO_WORKED_TOTAL", 30, true),
      row("sereno", "WITHIN_BASE", 90, true, "2026-12-06"),
    ]);
    expect(concept(dayOf(period), "sereno")?.realMinutes).toBe(60);
    expect(concept(dayOf(period), "colectivo")?.realMinutes).toBe(30);
    expect(concept(dayOf(period, "2026-12-06"), "sereno")?.realMinutes).toBe(90);
  });

  it("sin la corrección (p. ej. RECHAZADA, filtrada por el consumidor) vuelve a computar el automático", () => {
    const day = dayOf(accountEmployeePeriod([baseOn(480)], [row("sereno", "WITHIN_BASE", 180, true)]));
    expect(concept(day, "sereno")?.realMinutes).toBe(180);
  });

  it("la corrección manual no se descuenta por franco y el automático desplazado no se cuenta dos veces", () => {
    const index = { excludedBaseMinutes: new Map(), excludedWorkShiftIds: new Set<string>(), dayOffDates: new Set([dayOffKey(EMPLOYEE, DATE)]) };
    const day = dayOf(accountEmployeePeriod([baseOn(480)], [row("colectivo", "ADDITIVE_TO_WORKED_TOTAL", 60, true), row("colectivo", "ADDITIVE_TO_WORKED_TOTAL", 90, false)], index));
    expect(day.additiveMinutes).toBe(90);
  });
});

describe("resolveEffectiveBreakdowns", () => {
  it("separa los automáticos desplazados (evidencia) de los efectivos y no muta la entrada", () => {
    const rows = [
      { employeeId: "e", hourConceptId: "c", day: 5, dateKey: "2026-12-05", automatic: true, id: "auto" },
      { employeeId: "e", hourConceptId: "c", day: 5, dateKey: "2026-12-05", automatic: false, id: "manual" },
      { employeeId: "e", hourConceptId: "c", day: 5, dateKey: "2026-11-05", automatic: true, id: "otro-mes" },
    ];
    const result = resolveEffectiveBreakdowns(rows);
    expect(result.effective.map((item) => item.id)).toEqual(["manual", "otro-mes"]);
    expect(result.superseded.map((item) => item.id)).toEqual(["auto"]);
    expect(rows).toHaveLength(3);
  });

  // MANUAL_BREAKDOWN_PRECEDENCE.md: punto de corte.
  describe("corrección con punto de corte", () => {
    const key = { employeeId: "e", hourConceptId: "sereno", day: 5, dateKey: "2026-12-05" };
    const auto = (id: string, workShiftId: string | null, minutes: number) => ({ ...key, id, automatic: true, workShiftId, minutes });
    const manual = (minutes: number, covered: string[] | null) => ({ ...key, id: "manual", automatic: false, minutes, coveredShiftIds: covered ? new Set(covered) : null });
    const total = (rows: Array<{ minutes: number }>) => resolveEffectiveBreakdowns(rows).effective.reduce((sum, row) => sum + row.minutes, 0);

    it("caso D: Sereno automático 03:00, corrección 09:16 y nueva jornada con 00:30 → 09:46", () => {
      expect(total([auto("a1", "s1", 180), manual(556, ["s1"]), auto("a2", "s2", 30)])).toBe(586);
    });

    it("caso E: cero explícito; el recálculo de la jornada contemplada sigue en 0 y una jornada nueva suma 02:00", () => {
      // El recálculo (Motor B) regenera la fila con otro id pero la misma jornada.
      expect(total([auto("a1-recalculada", "s1", 180), manual(0, ["s1"])])).toBe(0);
      expect(total([auto("a1-recalculada", "s1", 180), manual(0, ["s1"]), auto("a2", "s2", 120)])).toBe(120);
    });

    it("caso C: correcciones sucesivas; la segunda contempla también la jornada intermedia", () => {
      expect(total([auto("a1", "s1", 240), manual(300, ["s1"]), auto("a2", "s2", 180)])).toBe(480);
      expect(total([auto("a1", "s1", 240), manual(540, ["s1", "s2"]), auto("a2", "s2", 180), auto("a3", "s3", 120)])).toBe(660);
    });

    it("una AUTOMATIC sin jornada no se ubica respecto del corte: no se cuenta dos veces", () => {
      expect(total([auto("huérfana", null, 60), manual(300, ["s1"])])).toBe(300);
    });

    it("corrección anterior a la regla (sin punto de corte): desplaza todo el automático de su clave", () => {
      expect(total([auto("a1", "s1", 240), manual(300, null), auto("a2", "s2", 180)])).toBe(300);
    });

    it("sin corrección, varias jornadas se acumulan (caso A de conceptos)", () => {
      expect(total([auto("a1", "s1", 240), auto("a2", "s2", 300)])).toBe(540);
    });

    it("el punto de corte es por clave: no afecta a otro concepto ni a otra fecha", () => {
      const rows = [manual(300, ["s1"]), { ...auto("otro-concepto", "s1", 60), hourConceptId: "colectivo" }, { ...auto("otra-fecha", "s1", 45), dateKey: "2026-12-06", day: 6 }];
      expect(total(rows)).toBe(405);
    });
  });

  it("sin filas manuales devuelve la misma lista", () => {
    const rows = [{ employeeId: "e", hourConceptId: "c", day: 1, automatic: true }];
    expect(resolveEffectiveBreakdowns(rows).effective).toBe(rows);
  });

  it("prismaBreakdownPrecedenceView usa la fecha calendario y el origen", () => {
    expect(prismaBreakdownPrecedenceView({ employeeId: "e", hourConceptId: "c", day: 5, date: new Date("2026-12-05T00:00:00.000Z"), source: "AUTOMATIC", workShiftId: "s1", manualCorrection: null }))
      .toEqual({ employeeId: "e", hourConceptId: "c", day: 5, dateKey: "2026-12-05", automatic: true, workShiftId: "s1", coveredShiftIds: null });
    expect(prismaBreakdownPrecedenceView({ employeeId: "e", hourConceptId: "c", day: 5, source: "MANUAL", manualCorrection: { coveredShifts: [{ workShiftId: "s1" }] } }).coveredShiftIds)
      .toEqual(new Set(["s1"]));
  });
});
