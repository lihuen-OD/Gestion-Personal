import { describe, expect, it, vi } from "vitest";
import { holidayRuleExclusions, loadDefaultConvocationDates, loadHolidayRuleExclusions, type HolidayConvocationPolicyReader, type HolidayRuleExclusionReader } from "./holidayConvocationPolicy";

const reader = (rows: Array<[string, boolean]>) => {
  const findMany = vi.fn().mockResolvedValue(rows.map(([from, convokedByDefault]) => ({ effectiveFrom: new Date(`${from}T00:00:00.000Z`), convokedByDefault })));
  return { db: { holidayConvocationPolicy: { findMany } } as unknown as HolidayConvocationPolicyReader, findMany };
};

describe("loadDefaultConvocationDates", () => {
  it("sin política, todo feriado es por convocatoria expresa", async () => {
    expect((await loadDefaultConvocationDates(reader([]).db, ["2020-01-01", "2030-01-01"])).size).toBe(0);
  });

  it("rige la política vigente en cada fecha: nada antes del corte y los feriados ya preparados conservan su modelo", async () => {
    const { db } = reader([["2026-12-26", true], ["2026-12-17", true], ["2026-12-25", false]]);
    expect([...(await loadDefaultConvocationDates(db, ["2026-12-16", "2026-12-17", "2026-12-24", "2026-12-25", "2026-12-26", "2027-01-01"]))]).toEqual(["2026-12-17", "2026-12-24", "2026-12-26", "2027-01-01"]);
  });

  it("sin feriados no consulta", async () => {
    const { db, findMany } = reader([]);
    await loadDefaultConvocationDates(db, []);
    expect(findMany).not.toHaveBeenCalled();
  });
});

describe("exclusión general de las reglas de feriado", () => {
  const day = (key: string) => new Date(`${key}T00:00:00.000Z`);
  const rule = (overrides: Record<string, unknown> = {}) => ({ id: "r1", recurrenceType: "FECHA" as const, fromDate: day("2027-01-01"), toDate: day("2027-12-25"), weekdays: [], dates: [{ date: day("2027-01-01"), isActive: true }, { date: day("2027-03-24"), isActive: false }, { date: day("2027-12-25"), isActive: true }], excludedEmployees: [{ employeeId: "e1" }], ...overrides });

  it("alcanza a todas las fechas activas de la regla y sólo a ellas", () => {
    expect([...holidayRuleExclusions([rule()], ["2027-01-01", "2027-03-24", "2027-12-25", "2027-12-26"])]).toEqual(["e1|2027-01-01", "e1|2027-12-25"]);
  });

  it("dos reglas el mismo día: alcanza con que una excluya", () => {
    const other = rule({ id: "r2", recurrenceType: "SEMANAL", toDate: null, weekdays: [5], excludedEmployees: [{ employeeId: "e2" }] });
    expect([...holidayRuleExclusions([rule(), other, rule({ id: "r3", excludedEmployees: [] })], ["2027-01-01"])].sort()).toEqual(["e1|2027-01-01", "e2|2027-01-01"]);
  });

  it("sin fechas por defecto no consulta; con ellas, una consulta limitada a FERIADO activos y a las personas pedidas", async () => {
    const findMany = vi.fn().mockResolvedValue([rule()]);
    const db = { doubleHourRule: { findMany } } as unknown as HolidayRuleExclusionReader;
    expect((await loadHolidayRuleExclusions(db, [], ["e1"])).size).toBe(0);
    expect(findMany).not.toHaveBeenCalled();
    expect([...(await loadHolidayRuleExclusions(db, ["2027-12-25", "2027-01-01"], ["e1"]))]).toEqual(["e1|2027-01-01", "e1|2027-12-25"]);
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findMany.mock.calls[0]![0].where).toMatchObject({ kind: "FERIADO", status: "ACTIVO", fromDate: { lte: day("2027-12-25") }, excludedEmployees: { some: { employeeId: { in: ["e1"] } } } });
  });
});
