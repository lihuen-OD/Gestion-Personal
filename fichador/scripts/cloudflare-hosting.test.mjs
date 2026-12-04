// @vitest-environment node
// (importa `vite` para loadEnv, que no corre bajo jsdom.)
// Fichador DEV en Cloudflare Workers Static Assets: validación previa al build,
// segunda barrera previa al deploy y wrangler.jsonc.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { findDistProblems, REQUIRED_FILES } from "./cloudflare-assets.mjs";
import { findBuildEnvProblems } from "./cloudflare-build.mjs";
import { assertDeployEnv, deployEnvProblems, hostingHeaders } from "./hosting-headers.mjs";

const API = "https://api-staging.example.com/api";
const ORIGIN = "https://api-staging.example.com";
const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");

describe("deployEnvProblems — mismas reglas para Netlify y Cloudflare", () => {
  it("acepta una API https", () => {
    expect(deployEnvProblems({ VITE_API_URL: API })).toEqual([]);
  });

  it.each([undefined, "", "http://api-staging.example.com/api", "https://localhost:4002/api", "https://127.0.0.1/api"])(
    "rechaza VITE_API_URL=%j",
    (value) => {
      expect(deployEnvProblems({ VITE_API_URL: value })).toEqual([expect.stringContaining("VITE_API_URL")]);
    },
  );

  it("assertDeployEnv sigue sin exigir nada fuera de Netlify y lanza dentro", () => {
    expect(() => assertDeployEnv({ VITE_API_URL: "http://localhost:4002/api" })).not.toThrow();
    expect(() => assertDeployEnv({ NETLIFY: "true", VITE_API_URL: "http://localhost:4002/api" })).toThrow(/VITE_API_URL/);
  });
});

describe("findBuildEnvProblems — resolución efectiva de Vite antes de compilar", () => {
  let root;
  afterEach(() => {
    vi.unstubAllEnvs();
    if (root) rmSync(root, { recursive: true, force: true });
  });
  const check = () => {
    root = mkdtempSync(join(tmpdir(), "fichador-cf-env-"));
    return findBuildEnvProblems(root);
  };

  it("acepta la API https de las build variables", () => {
    vi.stubEnv("VITE_API_URL", API);
    expect(check()).toEqual([]);
  });

  it.each([
    ["ausente", undefined],
    ["http", "http://api-staging.example.com/api"],
    ["localhost", "https://localhost:4002/api"],
  ])("rechaza una API %s", (_label, value) => {
    vi.stubEnv("VITE_API_URL", value);
    expect(check()).toEqual([expect.stringContaining("VITE_API_URL")]);
  });

  it("rechaza el token compartido retirado en F6", () => {
    vi.stubEnv("VITE_API_URL", API);
    vi.stubEnv("VITE_CLOCK_DEVICE_TOKEN", "x".repeat(32));
    expect(check()).toEqual([expect.stringContaining("VITE_CLOCK_DEVICE_TOKEN")]);
  });
});

describe("findDistProblems — segunda barrera antes del deploy", () => {
  const valid = () => ({
    files: [...REQUIRED_FILES, "assets", "mediapipe"],
    headersText: hostingHeaders(API),
    jsSources: [`const a="${API}".replace(/\\/$/,"");`],
  });

  it("acepta el artefacto sin build variables en el paso de deploy", () => {
    expect(findDistProblems(valid(), {})).toEqual([]);
  });

  it("acepta el artefacto cuando el entorno coincide", () => {
    expect(findDistProblems(valid(), { VITE_API_URL: API })).toEqual([]);
  });

  it.each(REQUIRED_FILES)("rechaza un dist/ sin %s", (file) => {
    const dist = valid();
    dist.files = dist.files.filter((name) => name !== file);
    expect(findDistProblems(dist, {})).toEqual([expect.stringContaining(file)]);
  });

  it("rechaza un bundle compilado sin VITE_API_URL", () => {
    const local = "http://localhost:4002/api";
    expect(findDistProblems({ ...valid(), headersText: hostingHeaders(local), jsSources: [`"${local}"`] }, {})).toEqual([
      expect.stringContaining("localhost:4002"),
      expect.stringContaining("connect-src"),
    ]);
  });

  it("rechaza headers editados o sin las reglas de caché de la PWA", () => {
    const headersText = hostingHeaders(API).replace("/sw.js\n  Cache-Control: no-cache\n", "");
    expect(findDistProblems({ ...valid(), headersText }, {})).toEqual([expect.stringContaining("no coincide")]);
  });

  it("rechaza headers sin CSP", () => {
    expect(findDistProblems({ ...valid(), headersText: "/*\n  X-Frame-Options: DENY\n" }, {})).toEqual([
      expect.stringContaining("connect-src"),
    ]);
  });

  it("rechaza un bundle que no usa el backend de la CSP", () => {
    expect(findDistProblems({ ...valid(), jsSources: ['"https://otro.example.com/api"'] }, {})).toEqual([
      expect.stringContaining("no usa el backend"),
    ]);
  });

  it("rechaza un entorno de deploy con otra API o el token retirado", () => {
    expect(findDistProblems(valid(), { VITE_API_URL: "https://otro.example.com/api" })).toEqual([
      expect.stringContaining("otro VITE_API_URL"),
    ]);
    expect(findDistProblems(valid(), { VITE_CLOCK_DEVICE_TOKEN: "x" })).toEqual([
      expect.stringContaining("VITE_CLOCK_DEVICE_TOKEN"),
    ]);
  });
});

describe("wrangler.jsonc y package.json del fichador", () => {
  const config = JSON.parse(read("../wrangler.jsonc").replace(/^\s*\/\/.*$/gm, ""));
  const pkg = JSON.parse(read("../package.json"));

  it("Worker de sólo assets: sin código Worker, dist/ con fallback SPA", () => {
    expect(config.name).toBe("fichador-dev");
    expect(config.main).toBeUndefined();
    expect(config.assets).toEqual({ directory: "./dist", not_found_handling: "single-page-application" });
  });

  it("sin URLs de preview y con la segunda barrera antes de subir los assets", () => {
    expect(config.preview_urls).toBe(false);
    expect(config.build.command).toBe("node scripts/cloudflare-assets.mjs");
  });

  it("build:cloudflare valida antes del build estándar, que no cambia", () => {
    expect(pkg.scripts["build:cloudflare"]).toBe("node scripts/cloudflare-build.mjs && npm run build");
    expect(pkg.scripts.build).toBe("tsc -b && vite build && node scripts/check-bundle-isolation.mjs");
  });

  it("wrangler fijado en una versión exacta", () => {
    expect(pkg.devDependencies.wrangler).toMatch(/^\d+\.\d+\.\d+$/);
  });
});
