// Preparación de dist/ para Cloudflare Workers Static Assets (admin DEV).
// Lo ejecuta wrangler (`build.command` en wrangler.jsonc) antes de subir los
// assets. No compila: valida el bundle que dejó `npm run build` y copia los
// headers versionados. Netlify (producción) no lo usa.
import { copyFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const DEMO_CREDENTIAL_VARS = [
  "VITE_DEMO_ADMIN_EMAIL",
  "VITE_DEMO_ADMIN_PASSWORD",
  "VITE_DEMO_SUPERVISOR_EMAIL",
  "VITE_DEMO_SUPERVISOR_PASSWORD",
  "VITE_DEMO_CARGA_EMAIL",
  "VITE_DEMO_CARGA_PASSWORD",
];

// Default de src/services/api/apiClient.ts cuando falta VITE_API_URL.
const LOCAL_API_FALLBACK = "localhost:4002";

/**
 * Errores que impiden publicar el bundle. `jsSources` es el contenido de los
 * .js de dist/assets; `env` el entorno del paso de deploy (puede no traer las
 * build variables, por eso el bundle se revisa siempre).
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

  if (env.VITE_DEMO_MODE !== undefined && env.VITE_DEMO_MODE !== "false") {
    problems.push("VITE_DEMO_MODE debe ser \"false\" en el entorno DEV de Cloudflare.");
  }
  const definedCredentials = DEMO_CREDENTIAL_VARS.filter((name) => env[name] !== undefined);
  if (definedCredentials.length > 0) {
    problems.push(`No definir ${definedCredentials.join(", ")} en Cloudflare.`);
  }
  if (env.VITE_API_URL !== undefined) {
    let url;
    try {
      url = new URL(env.VITE_API_URL);
    } catch {
      problems.push("VITE_API_URL no es una URL válida.");
    }
    if (url && url.protocol !== "https:") problems.push("VITE_API_URL debe usar https://.");
    const expected = env.VITE_API_URL.replace(/\/$/, "");
    if (url && !bundle.includes(expected)) {
      problems.push("El bundle no contiene el VITE_API_URL del entorno: recompilar con npm run build.");
    }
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
