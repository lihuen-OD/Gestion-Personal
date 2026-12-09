// @vitest-environment node
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { findBuildEnvProblems } from "./cloudflare-build.mjs";
import { findEnvProblems } from "./cloudflare-env.mjs";

const API = "https://api-staging.example.invalid/api";
const build = (env) => findEnvProblems({ VITE_DEMO_MODE: "false", ...env }, { strict: true });

describe("findEnvProblems (build)", () => {
  it("acepta una API HTTPS con el modo demo apagado", () => {
    expect(build({ VITE_API_URL: API, VITE_DEMO_MODE: "false" })).toEqual([]);
  });

  it.each([undefined, "", "  "])("rechaza VITE_API_URL ausente (%j)", (value) => {
    expect(build({ VITE_API_URL: value })).toEqual([expect.stringContaining("Falta VITE_API_URL")]);
  });

  it("rechaza una API HTTP", () => {
    expect(build({ VITE_API_URL: "http://api.example.invalid/api" })).toEqual([expect.stringContaining("https://")]);
  });

  it("rechaza una URL inválida", () => {
    expect(build({ VITE_API_URL: "api-staging/api" })).toEqual([expect.stringContaining("no es una URL válida")]);
  });

  it.each([
    "https://localhost:4002/api",
    "https://app.localhost/api",
    "https://127.0.0.1/api",
    "https://0.0.0.0/api",
    "https://[::1]/api",
  ])("rechaza loopback: %s", (value) => {
    expect(build({ VITE_API_URL: value })).toEqual([expect.stringContaining("localhost")]);
  });

  it.each(["true", "TRUE", "1", ""])("rechaza VITE_DEMO_MODE=%j", (value) => {
    expect(build({ VITE_API_URL: API, VITE_DEMO_MODE: value })).toEqual([expect.stringContaining("VITE_DEMO_MODE")]);
  });

  it("rechaza VITE_DEMO_MODE ausente en el build", () => {
    expect(findEnvProblems({ VITE_API_URL: API }, { strict: true })).toEqual([expect.stringContaining("VITE_DEMO_MODE")]);
  });

  it("rechaza credenciales demo definidas e ignora las vacías", () => {
    expect(build({ VITE_API_URL: API, VITE_DEMO_ADMIN_EMAIL: "", VITE_DEMO_ADMIN_PASSWORD: "x" })).toEqual([
      expect.stringContaining("VITE_DEMO_ADMIN_PASSWORD"),
    ]);
  });

  it("en el deploy no exige VITE_API_URL", () => {
    expect(findEnvProblems({}, { strict: false })).toEqual([]);
  });
});

describe("findBuildEnvProblems (resolución de Vite)", () => {
  let root;
  afterEach(() => {
    vi.unstubAllEnvs();
    if (root) rmSync(root, { recursive: true, force: true });
  });

  it("toma VITE_* de process.env como el build de Vite", () => {
    root = mkdtempSync(join(tmpdir(), "cf-build-env-"));
    vi.stubEnv("VITE_API_URL", API);
    vi.stubEnv("VITE_DEMO_MODE", "false");
    expect(findBuildEnvProblems(root)).toEqual([]);

    vi.stubEnv("VITE_DEMO_MODE", "true");
    expect(findBuildEnvProblems(root)).toEqual([expect.stringContaining("VITE_DEMO_MODE")]);

    vi.stubEnv("VITE_DEMO_MODE", undefined);
    expect(findBuildEnvProblems(root)).toEqual([expect.stringContaining("VITE_DEMO_MODE")]);
  });
});
