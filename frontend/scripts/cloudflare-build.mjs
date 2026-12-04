// Validación previa a `vite build` para el admin DEV en Cloudflare
// (`npm run build:cloudflare`). Resuelve VITE_* igual que el build de Vite
// (modo production: archivos .env del modo más process.env, que tiene
// prioridad) y corta antes de generar el bundle. `npm run build` (Netlify y
// local) no pasa por acá.
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { loadEnv } from "vite";
import { findEnvProblems } from "./cloudflare-env.mjs";

export function findBuildEnvProblems(frontendRoot, mode = "production") {
  return findEnvProblems(loadEnv(mode, frontendRoot, "VITE_"), { strict: true });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const problems = findBuildEnvProblems(resolve(dirname(fileURLToPath(import.meta.url)), ".."));
  if (problems.length > 0) {
    console.error(`Entorno no apto para el build de Cloudflare:\n- ${problems.join("\n- ")}`);
    process.exit(1);
  }
  console.log("cloudflare-build: entorno VITE_* validado.");
}
