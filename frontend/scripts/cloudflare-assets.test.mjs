import { describe, expect, it } from "vitest";
import { findBundleProblems } from "./cloudflare-assets.mjs";

const API = "https://api-staging.example.invalid/api";
const okBundle = [`const a="${API}".replace(/\\/$/,"");`];

describe("findBundleProblems", () => {
  it("acepta un bundle con la API del entorno y sin modo demo", () => {
    expect(findBundleProblems(okBundle, { VITE_API_URL: API, VITE_DEMO_MODE: "false" })).toEqual([]);
  });

  it("acepta el bundle cuando el paso de deploy no recibe las build variables", () => {
    expect(findBundleProblems(okBundle, {})).toEqual([]);
  });

  it("rechaza el fallback local de la API", () => {
    const problems = findBundleProblems(['const a="http://localhost:4002/api";'], {});
    expect(problems).toEqual([expect.stringContaining("falta VITE_API_URL")]);
  });

  it("rechaza credenciales demo inlineadas en el bundle", () => {
    const problems = findBundleProblems([...okBundle, 'x={VITE_DEMO_ADMIN_EMAIL:"a",VITE_DEMO_ADMIN_PASSWORD:"b"}'], {});
    expect(problems).toEqual([expect.stringContaining("credenciales")]);
  });

  it("rechaza modo demo, credenciales demo y API sin https en el entorno", () => {
    const problems = findBundleProblems(['const a="http://api.example.invalid/api";'], {
      VITE_API_URL: "http://api.example.invalid/api",
      VITE_DEMO_MODE: "true",
      VITE_DEMO_CARGA_PASSWORD: "x",
    });
    expect(problems).toEqual([
      expect.stringContaining("https://"),
      expect.stringContaining("VITE_DEMO_MODE"),
      expect.stringContaining("VITE_DEMO_CARGA_PASSWORD"),
    ]);
  });

  it("rechaza un bundle compilado con otra API", () => {
    const problems = findBundleProblems(okBundle, { VITE_API_URL: "https://otra.example.invalid/api" });
    expect(problems).toEqual([expect.stringContaining("no contiene el VITE_API_URL")]);
  });
});
