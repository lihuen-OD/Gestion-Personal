import { describe, expect, it } from "vitest";
import { calendarDateKeysBetween, isCalendarDateKey, isSupportedPeriod } from "./argentinaTime";

// Regresión Codex P1: `9999-12` producía un fin de mes exclusivo en el año
// 10000, `toKey` quedaba "NaN-NaN-NaN" y la iteración de fechas no terminaba.
describe("isSupportedPeriod", () => {
  it("acepta períodos AAAA-MM dentro del rango admitido", () => {
    for (const period of ["2026-11", "2026-01", "2026-12", "1900-01", "9998-12"]) expect(isSupportedPeriod(period)).toBe(true);
  });

  it("rechaza años fuera de rango, meses inválidos y formatos mal formados", () => {
    for (const period of ["9999-12", "9999-01", "1899-12", "0000-01", "2026-13", "2026-00", "10000-01", "2026-1", "2026/11", "", "abcd-ef"]) {
      expect(isSupportedPeriod(period)).toBe(false);
    }
  });
});

describe("isCalendarDateKey", () => {
  it("acepta fechas reales", () => {
    expect(isCalendarDateKey("2026-02-28")).toBe(true);
    expect(isCalendarDateKey("2028-02-29")).toBe(true);
  });

  it("rechaza claves inválidas o no normalizadas", () => {
    for (const key of ["NaN-NaN-NaN", "10000-01-01", "2026-02-30", "2026-13-01", "2026-1-01", ""]) expect(isCalendarDateKey(key)).toBe(false);
  });
});

describe("calendarDateKeysBetween", () => {
  it("devuelve las fechas inclusive de un mes válido", () => {
    const keys = calendarDateKeysBetween("2026-02-01", "2026-02-28", 62);
    expect(keys).toHaveLength(28);
    expect(keys[0]).toBe("2026-02-01");
    expect(keys.at(-1)).toBe("2026-02-28");
  });

  it("cruza fin de año y admite el último día del rango soportado", () => {
    expect(calendarDateKeysBetween("2026-12-31", "2027-01-01", 62)).toEqual(["2026-12-31", "2027-01-01"]);
    expect(calendarDateKeysBetween("9998-12-01", "9998-12-31", 62)).toHaveLength(31);
    expect(calendarDateKeysBetween("9999-12-31", "9999-12-31", 62)).toEqual(["9999-12-31"]);
  });

  it("devuelve vacío si el rango está invertido", () => {
    expect(calendarDateKeysBetween("2026-03-02", "2026-03-01", 62)).toEqual([]);
  });

  it("rechaza sin iterar límites inválidos (caso 9999-12 → año 10000)", () => {
    expect(() => calendarDateKeysBetween("9999-12-01", "NaN-NaN-NaN", 62)).toThrow(RangeError);
    expect(() => calendarDateKeysBetween("9999-12-01", "10000-01-01", 62)).toThrow(RangeError);
    expect(() => calendarDateKeysBetween("NaN-NaN-NaN", "2026-01-31", 62)).toThrow(RangeError);
  });

  it("rechaza rangos más largos que el tope", () => {
    expect(() => calendarDateKeysBetween("2026-01-01", "2026-03-04", 62)).toThrow(RangeError);
    expect(calendarDateKeysBetween("2026-01-01", "2026-03-03", 62)).toHaveLength(62);
  });
});
