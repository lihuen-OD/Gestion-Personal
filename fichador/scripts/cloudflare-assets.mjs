// Segunda barrera del fichador DEV en Cloudflare Workers Static Assets. Lo
// ejecuta wrangler (`build.command` en wrangler.jsonc) antes de subir dist/.
// No compila ni escribe: valida el artefacto que dejó `npm run build:cloudflare`,
// aunque el paso de deploy no reciba las build variables. Netlify no lo usa.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { apiOrigin, deployEnvProblems, hostingHeaders } from "./hosting-headers.mjs";

// Sin estos archivos la PWA no se instala ni se actualiza.
export const REQUIRED_FILES = ["index.html", "_headers", "sw.js", "manifest.webmanifest"];

// Default de src/services/api/apiClient.ts cuando falta VITE_API_URL.
const LOCAL_API_FALLBACK = "localhost:4002";

function connectOrigins(headersText) {
  const csp = headersText.match(/^[ \t]+Content-Security-Policy:[ \t]*(.+)$/m)?.[1] ?? "";
  const connect = csp.split(";").map((part) => part.trim()).find((part) => part.startsWith("connect-src ")) ?? "";
  return connect.split(/\s+/).slice(1).filter((source) => source !== "'self'");
}

/**
 * Problemas del artefacto. `files`: nombres presentes en la raíz de dist/;
 * `headersText`: dist/_headers; `jsSources`: contenido de dist/assets/*.js;
 * `env`: entorno del paso de deploy (puede no traer las build variables).
 */
export function findDistProblems({ files, headersText, jsSources }, env) {
  const missing = REQUIRED_FILES.filter((file) => !files.includes(file));
  if (missing.length > 0) return [`Faltan en dist/: ${missing.join(", ")}. Ejecutá npm run build:cloudflare.`];

  const problems = [];
  const bundle = jsSources.join("\n");
  if (bundle.includes(LOCAL_API_FALLBACK)) {
    problems.push("El bundle apunta a http://localhost:4002/api: falta VITE_API_URL en las build variables.");
  }

  const origins = connectOrigins(headersText);
  if (origins.length !== 1) {
    problems.push("dist/_headers debe tener una CSP con exactamente un backend en connect-src.");
    return problems;
  }
  const [origin] = origins;
  const originProblems = deployEnvProblems({ VITE_API_URL: origin });
  problems.push(...originProblems.map((problem) => `connect-src: ${problem}`));
  if (originProblems.length === 0) {
    // Generado por la versión actual de hosting-headers.mjs, con las reglas de
    // caché de la PWA (sw.js, manifest, MediaPipe) intactas.
    if (headersText !== hostingHeaders(origin)) {
      problems.push("dist/_headers no coincide con scripts/hosting-headers.mjs: recompilar con npm run build:cloudflare.");
    }
    if (!bundle.includes(origin)) problems.push("El bundle no usa el backend de la CSP: recompilar con npm run build:cloudflare.");
  }

  if (env.VITE_API_URL !== undefined) {
    const envProblems = deployEnvProblems(env);
    problems.push(...envProblems);
    if (envProblems.length === 0 && apiOrigin(env.VITE_API_URL) !== origin) {
      problems.push("El build se hizo con otro VITE_API_URL que el del entorno: recompilar con npm run build:cloudflare.");
    }
  } else if (env.VITE_CLOCK_DEVICE_TOKEN) {
    problems.push(...deployEnvProblems(env).filter((problem) => problem.startsWith("VITE_CLOCK_DEVICE_TOKEN")));
  }
  return problems;
}

function main(fichadorRoot) {
  const dist = join(fichadorRoot, "dist");
  const files = existsSync(dist) ? readdirSync(dist) : [];
  const assetsDir = join(dist, "assets");
  const jsSources = existsSync(assetsDir)
    ? readdirSync(assetsDir).filter((file) => file.endsWith(".js")).map((file) => readFileSync(join(assetsDir, file), "utf8"))
    : [];
  const headersText = files.includes("_headers") ? readFileSync(join(dist, "_headers"), "utf8") : "";

  const problems = findDistProblems({ files, headersText, jsSources }, process.env);
  if (problems.length > 0) throw new Error(`dist/ no apto para Cloudflare:\n- ${problems.join("\n- ")}`);
  console.log("cloudflare-assets: dist/ validado (bundle, CSP y headers de la PWA).");
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    main(resolve(dirname(fileURLToPath(import.meta.url)), ".."));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
