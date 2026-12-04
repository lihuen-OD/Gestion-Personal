// Preparación de dist/ para Cloudflare Workers Static Assets (admin DEV).
// Lo ejecuta wrangler (`build.command` en wrangler.jsonc) antes de subir los
// assets. No compila: valida el bundle que dejó `npm run build:cloudflare` y copia los
// headers versionados. Netlify (producción) no lo usa.
import { copyFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { findEnvProblems } from "./cloudflare-env.mjs";

// Default de src/services/api/apiClient.ts cuando falta VITE_API_URL.
const LOCAL_API_FALLBACK = "localhost:4002";

/**
 * Errores que impiden publicar el bundle. `jsSources` es el contenido de los
 * .js de dist/assets; `env` el entorno del paso de deploy. Es la segunda
 * barrera (la primera es `npm run build:cloudflare`): el deploy puede no
 * recibir las build variables, por eso el bundle se revisa siempre.
 */
export function findBundleProblems(jsSources, env) {
  const problems = [];
  const bundle = jsSources.join("\n");

  if (bundle.includes(LOCAL_API_FALLBACK)) {
    problems.push("El bundle apunta a http://localhost:4002/api: falta VITE_API_URL en las build variables.");
  }
  // Con VITE_DEMO_MODE=true Vite inlinea el objeto de entorno con las
  // credenciales demo; con el modo demo apagado no queda ninguna clave.
  if (bundle.includes("VITE_DEMO_")) {
    problems.push("El bundle contiene variables VITE_DEMO_*: el modo demo publicaría credenciales.");
  }

  const envProblems = findEnvProblems(env, { strict: false });
  problems.push(...envProblems);
  const apiUrl = env.VITE_API_URL?.trim();
  if (apiUrl && envProblems.length === 0 && !bundle.includes(apiUrl.replace(/\/$/, ""))) {
    problems.push("El bundle no contiene el VITE_API_URL del entorno: recompilar con npm run build:cloudflare.");
  }
  return problems;
}

function main(frontendRoot) {
  const dist = join(frontendRoot, "dist");
  if (!existsSync(join(dist, "index.html"))) {
    throw new Error("Falta dist/index.html: ejecutá npm run build antes de wrangler.");
  }
  const assetsDir = join(dist, "assets");
  const jsSources = readdirSync(assetsDir)
    .filter((file) => file.endsWith(".js"))
    .map((file) => readFileSync(join(assetsDir, file), "utf8"));

  const problems = findBundleProblems(jsSources, process.env);
  if (problems.length > 0) {
    throw new Error(`Bundle no apto para Cloudflare:\n- ${problems.join("\n- ")}`);
  }

  copyFileSync(join(frontendRoot, "cloudflare", "_headers"), join(dist, "_headers"));
  console.log("cloudflare-assets: bundle validado y dist/_headers copiado.");
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    main(resolve(dirname(fileURLToPath(import.meta.url)), ".."));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
