import { describe, expect, it } from "vitest";
import { durationInputMinutes, formatDurationInput, normalizeDurationInput, parseDurationInput } from "./duration";

describe("parseDurationInput — HH:MM a minutos enteros", () => {
  it.each([
    ["8:17", 497],
    ["08:17", 497],
    ["9:16", 556],
    ["8:30", 510],
    ["0:15", 15],
    ["8", 480],
    ["08", 480],
    ["12", 720],
    ["0:00", 0],
    ["0", 0],
    ["24:00", 1440],
    ["8h17", 497],
    ["8 h 17", 497],
    ["8h", 480],
    ["8 17", 497],
    ["  08:17  ", 497],
  ])("%s -> %i minutos", (text, minutes) => {
    expect(parseDurationInput(text, { maxMinutes: 1440 })).toEqual({ kind: "value", minutes });
  });

  it("vacío es distinto de cero", () => {
    expect(parseDurationInput("")).toEqual({ kind: "empty" });
    expect(parseDurationInput("   ")).toEqual({ kind: "empty" });
    expect(parseDurationInput(null)).toEqual({ kind: "empty" });
    expect(parseDurationInput("00:00")).toEqual({ kind: "value", minutes: 0 });
  });

  it("rechaza decimales con un mensaje que explica el formato (nunca convierte 8.17 a 8 h 10 min)", () => {
    for (const text of ["8.17", "8,17", "8.5", "8,5", "7."]) {
      const result = parseDurationInput(text);
      expect(result.kind).toBe("invalid");
      expect(result.kind === "invalid" && result.message).toMatch(/no decimales/);
    }
  });

  it.each(["-1", "-0:30", "8:60", "8:5", "8:", "abc", "8:17:00", "1:2:3", "8m"])("rechaza %s", (text) => {
    expect(parseDurationInput(text).kind).toBe("invalid");
  });

  it("aplica los límites del campo", () => {
    expect(parseDurationInput("24:01", { maxMinutes: 1440 })).toMatchObject({ kind: "invalid", message: "El máximo es 24:00." });
    expect(parseDurationInput("00:00", { minMinutes: 1 })).toMatchObject({ kind: "invalid", message: "La duración debe ser mayor a 00:00." });
    expect(parseDurationInput("00:30", { minMinutes: 60 })).toMatchObject({ kind: "invalid", message: "El mínimo es 01:00." });
    expect(parseDurationInput("48:00", { maxMinutes: 72 * 60 })).toEqual({ kind: "value", minutes: 2880 });
  });

  it("durationInputMinutes devuelve null para vacío o inválido", () => {
    expect(durationInputMinutes("")).toBeNull();
    expect(durationInputMinutes("8.5")).toBeNull();
    expect(durationInputMinutes("0:00")).toBe(0);
  });
});

describe("formatDurationInput / normalizeDurationInput", () => {
  it("minutos -> HH:MM", () => {
    expect(formatDurationInput(497)).toBe("08:17");
    expect(formatDurationInput(0)).toBe("00:00");
    expect(formatDurationInput(15)).toBe("00:15");
    expect(formatDurationInput(1440)).toBe("24:00");
    expect(formatDurationInput(6000)).toBe("100:00");
    expect(formatDurationInput(null)).toBe("");
    expect(formatDurationInput(-5)).toBe("");
  });

  it("ida y vuelta exacta: 08:17 -> 497 -> 08:17", () => {
    expect(formatDurationInput(durationInputMinutes("8:17"))).toBe("08:17");
  });

  it("normaliza lo válido y deja lo inválido tal cual para que la persona lo corrija", () => {
    expect(normalizeDurationInput("8")).toBe("08:00");
    expect(normalizeDurationInput("8h17")).toBe("08:17");
    expect(normalizeDurationInput("8.5")).toBe("8.5");
    expect(normalizeDurationInput("")).toBe("");
  });
});
