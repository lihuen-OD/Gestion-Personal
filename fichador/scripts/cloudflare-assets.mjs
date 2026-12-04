// Segunda barrera del fichador DEV en Cloudflare Workers Static Assets. Lo
// ejecuta wrangler (`build.command` en wrangler.jsonc) antes de subir dist/.
// No compila ni escribe: valida el artefacto que dejó `npm run build:cloudflare`,
// aunque el paso de deploy no reciba las build variables. Netlify no lo usa.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { deployEnvProblems, hostingHeaders } from "./hosting-headers.mjs";

// Sin estos archivos la PWA no se instala ni se actualiza.
export const REQUIRED_FILES = ["index.html", "_headers", "sw.js", "manifest.webmanifest"];

// Referencias entre chunks de Vite: "./x.js" (import estático o dinámico),
// "assets/x.js" (lista de preload) y "/assets/x.js" (index.html).
const CHUNK_REFERENCE = /["'`](?:\.\/|\/?assets\/)([^"'`/\s]+\.js)["'`]/g;

// Forma compilada de src/services/api/apiClient.ts:
//   (import.meta.env.VITE_API_URL || "http://localhost:4002/api").replace(/\/$/, "")
// Vite inlinea el literal y el minificador deja `"<url>".replace(/\/$/,"")`.
// Si la forma cambia, la validación falla cerrada (no encuentra el cliente).
const API_CLIENT_LITERAL = /(["'`])([^"'`\s]+)\1\.replace\(\/\\\/\$\/,\s*(["'`])\3\)/g;

function connectOrigins(headersText) {
  const csp = headersText.match(/^[ \t]+Content-Security-Policy:[ \t]*(.+)$/m)?.[1] ?? "";
  const connect = csp.split(";").map((part) => part.trim()).find((part) => part.startsWith("connect-src ")) ?? "";
  return connect.split(/\s+/).slice(1).filter((source) => source !== "'self'");
}

/**
 * URL de API normalizada como la usa el cliente: sin barra final, host en
 * minúsculas y sin puerto por defecto (WHATWG URL). El path conserva su caso.
 * undefined si no es una URL absoluta.
 */
export function normalizeApiUrl(value) {
  try {
    const url = new URL(value.replace(/\/$/, ""));
    return `${url.origin}${url.pathname.replace(/\/$/, "")}${url.search}`;
  } catch {
    return undefined;
  }
}

/**
 * Chunks que carga realmente la app: los scripts de index.html y todo lo que
 * importan, transitivamente. Un chunk viejo que quedó en dist/assets y nadie
 * referencia no cuenta. `chunks`: nombre → contenido de dist/assets/*.js.
 */
export function reachableChunks(indexHtml, chunks) {
  const pending = [...indexHtml.matchAll(CHUNK_REFERENCE)].map((match) => match[1]);
  const seen = new Set();
  const missing = new Set();
  while (pending.length > 0) {
    const name = pending.pop();
    if (seen.has(name) || missing.has(name)) continue;
    if (!chunks.has(name)) {
      missing.add(name);
      continue;
    }
    seen.add(name);
    for (const match of chunks.get(name).matchAll(CHUNK_REFERENCE)) pending.push(match[1]);
  }
  return { names: [...seen], missing: [...missing] };
}

/** Literales de API del cliente en los chunks alcanzables (sin repetir). */
export function apiClientUrls(sources) {
  const urls = new Set();
  for (const source of sources) for (const match of source.matchAll(API_CLIENT_LITERAL)) urls.add(match[2]);
  return [...urls];
}

/**
 * Problemas del artefacto. `files`: nombres de la raíz de dist/; `headersText`:
 * dist/_headers; `indexHtml`: dist/index.html; `chunks`: Map nombre → contenido
 * de dist/assets/*.js; `env`: entorno del paso de deploy (puede no traer las
 * build variables).
 */
export function findDistProblems({ files, headersText, indexHtml, chunks }, env) {
  const missingFiles = REQUIRED_FILES.filter((file) => !files.includes(file));
  if (missingFiles.length > 0) return [`Faltan en dist/: ${missingFiles.join(", ")}. Ejecutá npm run build:cloudflare.`];

  const problems = [];

  // 1) Backend de la CSP: uno solo, https, y _headers idéntico al que genera
  //    la versión actual de hosting-headers.mjs (caché de la PWA intacta).
  const origins = connectOrigins(headersText);
  const cspOrigin = origins.length === 1 ? normalizeApiUrl(origins[0]) : undefined;
  if (!cspOrigin) {
    problems.push("dist/_headers debe tener una CSP con exactamente un backend en connect-src.");
  } else {
    const originProblems = deployEnvProblems({ VITE_API_URL: cspOrigin });
    problems.push(...originProblems.map((problem) => `connect-src: ${problem}`));
    if (originProblems.length === 0 && headersText !== hostingHeaders(cspOrigin)) {
      problems.push("dist/_headers no coincide con scripts/hosting-headers.mjs: recompilar con npm run build:cloudflare.");
    }
  }

  // 2) URL efectiva del cliente, sólo en los chunks que carga index.html.
  const { names, missing } = reachableChunks(indexHtml, chunks);
  if (missing.length > 0) problems.push(`index.html referencia chunks que no están en dist/assets: ${missing.join(", ")}.`);
  const clientUrls = apiClientUrls(names.map((name) => chunks.get(name)));
  if (clientUrls.length !== 1) {
    problems.push(
      clientUrls.length === 0
        ? "No se encontró la URL del API del cliente en el bundle: revisar src/services/api/apiClient.ts."
        : "El bundle tiene más de una URL del API del cliente: recompilar con npm run build:cloudflare.",
    );
    return problems;
  }
  const clientUrl = normalizeApiUrl(clientUrls[0]);
  const clientProblems = deployEnvProblems({ VITE_API_URL: clientUrl ?? clientUrls[0] });
  problems.push(...clientProblems.map((problem) => `Bundle: ${problem}`));
  if (clientProblems.length === 0 && cspOrigin && new URL(clientUrl).origin !== new URL(cspOrigin).origin) {
    problems.push("El bundle usa otro backend que el connect-src de la CSP: recompilar con npm run build:cloudflare.");
  }

  // 3) Con las build variables disponibles, el prefijo completo del API.
  if (env.VITE_API_URL !== undefined) {
    const envProblems = deployEnvProblems(env);
    problems.push(...envProblems);
    if (envProblems.length === 0 && clientUrl && normalizeApiUrl(env.VITE_API_URL) !== clientUrl) {
      problems.push("El bundle se compiló con otro VITE_API_URL que el del entorno: recompilar con npm run build:cloudflare.");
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
  const chunks = new Map(
    existsSync(assetsDir)
      ? readdirSync(assetsDir).filter((file) => file.endsWith(".js")).map((file) => [file, readFileSync(join(assetsDir, file), "utf8")])
      : [],
  );
  const readDist = (file) => (files.includes(file) ? readFileSync(join(dist, file), "utf8") : "");

  const problems = findDistProblems({ files, headersText: readDist("_headers"), indexHtml: readDist("index.html"), chunks }, process.env);
  if (problems.length > 0) throw new Error(`dist/ no apto para Cloudflare:\n- ${problems.join("\n- ")}`);
  console.log("cloudflare-assets: dist/ validado (URL efectiva del API, CSP y headers de la PWA).");
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    main(resolve(dirname(fileURLToPath(import.meta.url)), ".."));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
