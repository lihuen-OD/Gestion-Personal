import { afterEach, describe, expect, it } from "vitest";
import { clearFinnegansExportReturn, readFinnegansExportReturn, saveFinnegansExportReturn, type FinnegansExportReturnState } from "./finnegansExportReturn";

// FN6-5 (plan §24.11): la vista de la exportación al ir a resolver un bloqueo.
const KEY = "finnegans-export:return";
const state: FinnegansExportReturnState = { userId: "u-1", period: "2026-09", applicationDate: "2026-09-30", filter: "ALL", selected: ["a"], fixing: ["b"] };

describe("finnegansExportReturn (FN6-5)", () => {
  afterEach(() => window.sessionStorage.clear());

  it("guarda y lee el mismo estado para el mismo usuario; limpiar lo descarta", () => {
    saveFinnegansExportReturn(state);
    expect(readFinnegansExportReturn("u-1")).toEqual(state);
    clearFinnegansExportReturn();
    expect(readFinnegansExportReturn("u-1")).toBeNull();
  });

  it("otro usuario o sin sesión: nada", () => {
    saveFinnegansExportReturn(state);
    expect(readFinnegansExportReturn("u-2")).toBeNull();
    expect(readFinnegansExportReturn(undefined)).toBeNull();
  });

  it("descarta lo inválido en vez de aplicarlo a medias", () => {
    for (const value of [
      "{no-json",
      JSON.stringify({ ...state, period: "2026-13" }),
      JSON.stringify({ ...state, applicationDate: "30/09/2026" }),
      JSON.stringify({ ...state, filter: "OTHER" }),
      JSON.stringify({ ...state, selected: [1] }),
      JSON.stringify({ ...state, fixing: undefined }),
    ]) {
      window.sessionStorage.setItem(KEY, value);
      expect(readFinnegansExportReturn("u-1")).toBeNull();
    }
  });

  it("sin fecha de aplicación elegida (la del backend) es válido", () => {
    saveFinnegansExportReturn({ ...state, applicationDate: "" });
    expect(readFinnegansExportReturn("u-1")).toMatchObject({ applicationDate: "" });
  });
});
