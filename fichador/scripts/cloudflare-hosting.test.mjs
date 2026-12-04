// @vitest-environment node
// (importa `vite` para loadEnv, que no corre bajo jsdom.)
// Fichador DEV en Cloudflare Workers Static Assets: validación previa al build,
// segunda barrera previa al deploy y wrangler.jsonc.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { findDistProblems, normalizeApiUrl, reachableChunks, REQUIRED_FILES } from "./cloudflare-assets.mjs";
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
  // Forma compilada real de apiClient.ts (minificada por Vite).
  const client = (url) => `const Gp=${JSON.stringify(url)}.replace(/\\/$/,"");class xt extends Error{}`;
  const valid = ({ url = API, headersApi = API, extraChunks = {} } = {}) => ({
    files: [...REQUIRED_FILES, "assets", "mediapipe"],
    headersText: hostingHeaders(headersApi),
    indexHtml: '<script type="module" crossorigin src="/assets/index-A1.js"></script>',
    chunks: new Map(Object.entries({
      "index-A1.js": `import{a}from"./vendor-B2.js";const m=()=>import("./FaceCaptureModal-C3.js");${client(url)}`,
      "vendor-B2.js": 'export const a="https://reactjs.org/docs/error-decoder.html?invariant=";',
      "FaceCaptureModal-C3.js": "export default 1;",
      ...extraChunks,
    })),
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

  it("normaliza mayúsculas del host y la barra final, en el bundle y en el entorno", () => {
    const upper = "https://API-Staging.Example.com/api/";
    expect(findDistProblems(valid({ url: upper }), {})).toEqual([]);
    expect(findDistProblems(valid({ url: upper }), { VITE_API_URL: "https://api-staging.EXAMPLE.com/api" })).toEqual([]);
  });

  it("rechaza un bundle compilado sin VITE_API_URL (fallback local del cliente)", () => {
    const local = "http://localhost:4002/api";
    expect(findDistProblems(valid({ url: local, headersApi: local }), {})).toEqual([
      expect.stringContaining("connect-src: VITE_API_URL"),
      expect.stringContaining("Bundle: VITE_API_URL"),
    ]);
  });

  it("rechaza un cliente con otro backend aunque su origin aparezca en otro literal", () => {
    const dist = valid({ url: "https://otro.example.com/api" });
    dist.chunks.set("vendor-B2.js", `export const a="${ORIGIN}/docs";`);
    expect(findDistProblems(dist, {})).toEqual([expect.stringContaining("otro backend que el connect-src")]);
  });

  it("con VITE_API_URL en el deploy, compara el prefijo completo del API (ruta distinta)", () => {
    expect(findDistProblems(valid({ url: `${ORIGIN}/api/v2` }), { VITE_API_URL: API })).toEqual([
      expect.stringContaining("otro VITE_API_URL"),
    ]);
  });

  it("ignora chunks obsoletos que index.html no carga", () => {
    const stale = { "index-OLD.js": client("https://viejo.example.com/api") };
    expect(findDistProblems(valid({ extraChunks: stale }), {})).toEqual([]);
  });

  it("rechaza un index.html que referencia un chunk inexistente", () => {
    const dist = valid();
    dist.chunks.delete("FaceCaptureModal-C3.js");
    expect(findDistProblems(dist, {})).toEqual([expect.stringContaining("FaceCaptureModal-C3.js")]);
  });

  it("falla cerrada si no encuentra el cliente o encuentra dos URLs", () => {
    const none = valid();
    none.chunks.set("index-A1.js", 'import"./vendor-B2.js";');
    expect(findDistProblems(none, {})).toEqual([expect.stringContaining("No se encontró la URL del API")]);
    const two = valid({ extraChunks: {} });
    two.chunks.set("FaceCaptureModal-C3.js", client("https://otro.example.com/api"));
    expect(findDistProblems(two, {})).toEqual([expect.stringContaining("más de una URL")]);
  });

  it("rechaza headers editados o sin las reglas de caché de la PWA", () => {
    const dist = valid();
    dist.headersText = hostingHeaders(API).replace("/sw.js\n  Cache-Control: no-cache\n", "");
    expect(findDistProblems(dist, {})).toEqual([expect.stringContaining("no coincide")]);
  });

  it("rechaza headers sin CSP", () => {
    const dist = valid();
    dist.headersText = "/*\n  X-Frame-Options: DENY\n";
    expect(findDistProblems(dist, {})).toEqual([expect.stringContaining("connect-src")]);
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

describe("reachableChunks / normalizeApiUrl", () => {
  it("sigue imports estáticos, dinámicos y la lista de preload de Vite", () => {
    const chunks = new Map([
      ["a.js", 'import"./b.js";const d=["assets/c.js"];'],
      ["b.js", 'import("./d.js")'],
      ["c.js", ""],
      ["d.js", ""],
      ["viejo.js", ""],
    ]);
    const { names, missing } = reachableChunks('<script src="/assets/a.js"></script>', chunks);
    expect(names.sort()).toEqual(["a.js", "b.js", "c.js", "d.js"]);
    expect(missing).toEqual([]);
  });

  it("normaliza host, puerto por defecto y barra final; conserva la ruta", () => {
    expect(normalizeApiUrl("https://API.Example.com:443/Api/")).toBe("https://api.example.com/Api");
    expect(normalizeApiUrl("no-es-url")).toBeUndefined();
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
