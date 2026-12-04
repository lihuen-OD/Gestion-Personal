// Reglas de entorno del admin DEV en Cloudflare, compartidas por la
// validación previa al build (cloudflare-build.mjs) y por la del deploy
// (cloudflare-assets.mjs). Netlify y el desarrollo local no las usan.

export const DEMO_CREDENTIAL_VARS = [
  "VITE_DEMO_ADMIN_EMAIL",
  "VITE_DEMO_ADMIN_PASSWORD",
  "VITE_DEMO_SUPERVISOR_EMAIL",
  "VITE_DEMO_SUPERVISOR_PASSWORD",
  "VITE_DEMO_CARGA_EMAIL",
  "VITE_DEMO_CARGA_PASSWORD",
];

function isLoopbackHost(hostname) {
  const host = hostname.toLowerCase();
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "0.0.0.0" ||
    host === "[::1]" ||
    /^127(\.\d{1,3}){3}$/.test(host)
  );
}

/**
 * Problemas del entorno VITE_* para un bundle de Cloudflare.
 * `strict` (build): exige VITE_API_URL y VITE_DEMO_MODE="false" explícito;
 * sin VITE_DEMO_MODE el bundle conserva el código demo y la barrera del deploy
 * lo rechazaría. El deploy no es estricto: puede no recibir las build
 * variables, y ahí manda la revisión del bundle.
 */
export function findEnvProblems(env, { strict }) {
  const problems = [];
  const apiUrl = env.VITE_API_URL;

  if (apiUrl === undefined || apiUrl.trim() === "") {
    if (strict) problems.push("Falta VITE_API_URL (https://<api-staging>/api).");
  } else {
    let url;
    try {
      url = new URL(apiUrl);
    } catch {
      problems.push("VITE_API_URL no es una URL válida.");
    }
    if (url && url.protocol !== "https:") problems.push("VITE_API_URL debe usar https://.");
    if (url && isLoopbackHost(url.hostname)) problems.push("VITE_API_URL no puede apuntar a localhost.");
  }

  if ((strict || env.VITE_DEMO_MODE !== undefined) && env.VITE_DEMO_MODE !== "false") {
    problems.push("VITE_DEMO_MODE debe ser \"false\" en el entorno DEV de Cloudflare.");
  }
  // Un valor vacío no llega al bundle; cualquier otro sí, si se activa el modo demo.
  const definedCredentials = DEMO_CREDENTIAL_VARS.filter((name) => (env[name] ?? "") !== "");
  if (definedCredentials.length > 0) {
    problems.push(`No definir ${definedCredentials.join(", ")} en Cloudflare.`);
  }
  return problems;
}
