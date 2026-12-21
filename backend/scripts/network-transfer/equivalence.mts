/**
 * NT2 — equivalencia funcional de las entradas de falta de ingreso, antes y
 * después de optimizar la carga de rotaciones. SÓLO PostgreSQL local (bases autorizadas en benchDatabaseUrl.ts).
 *
 *   NT_BENCH_DATABASE_URL=postgresql://<user>@localhost:5432/nt_bench \
 *   npx tsx scripts/network-transfer/equivalence.mts --from=2026-11-20 --to=2026-12-31 --out=<archivo.json> [--compare=<archivo.json>]
 *
 * Para cada fecha guarda lo que `checkMissingExpectedEntries` evalúa: los
 * candidatos de hoy (`resolveWorkObligationCandidates`, resultado completo) y
 * los candidatos por bloque de ayer. Sólo lee; no escribe incidentes.
 * Con `--compare`, falla (exit 1) ante la primera diferencia.
 */
import { BENCH_DATABASES, directBenchDatabaseUrl, parseLocalBenchDatabaseUrl } from "./benchDatabaseUrl.ts";
import { canonical, snapshotDateKeys, writeSnapshotAndLoadReference } from "./equivalenceIo.ts";

const args = new Map(process.argv.slice(2).map((arg) => arg.replace(/^--/, "").split("=") as [string, string]));
// Antes de importar Prisma o conectarse (ver benchDatabaseUrl.ts).
const databaseUrl = directBenchDatabaseUrl(parseLocalBenchDatabaseUrl(process.env.NT_BENCH_DATABASE_URL ?? "", BENCH_DATABASES.maintenance));
Object.assign(process.env, {
  NODE_ENV: "development",
  DATABASE_URL: databaseUrl,
  JWT_ACCESS_SECRET: "nt-bench-access-secret-not-real-000000",
  JWT_REFRESH_SECRET: "nt-bench-refresh-secret-not-real-00000",
  AUTOMATIC_JOBS_ENABLED: "false",
  PERFORMANCE_LOGGING_ENABLED: "false",
});

const { prisma } = await import("../../src/shared/prisma/client.ts");
const missingEntry = await import("../../src/modules/time-entries/missingEntry.service.ts");
const workObligation = await import("../../src/modules/shifts/workObligation.service.ts");
const { previousCalendarDateKey } = await import("../../src/shared/datetime/argentinaTime.ts");

type Inputs = { candidates: unknown; yesterdayCandidates: unknown };

async function inputsFor(dateKey: string): Promise<Inputs> {
  // Después de NT2 el servicio expone la resolución compartida; antes, el
  // mismo cálculo se hacía con dos llamadas independientes.
  const shared = (missingEntry as Record<string, unknown>).resolveMissingEntryInputs as ((key: string) => Promise<{ today: unknown; yesterdayCandidates: unknown }>) | undefined;
  if (shared) {
    const { today, yesterdayCandidates } = await shared(dateKey);
    return { candidates: today, yesterdayCandidates };
  }
  const today = await workObligation.resolveWorkObligationCandidates(dateKey);
  const { candidates: yesterdayCandidates } = await workObligation.resolveRotationBlockCandidates(previousCalendarDateKey(dateKey));
  return { candidates: today, yesterdayCandidates };
}

function stable(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable((value as Record<string, unknown>)[key])]));
  return value;
}

const from = args.get("from") || "2026-11-20";
const to = args.get("to") || "2026-12-31";
const snapshot: Record<string, unknown> = {};
for (const dateKey of snapshotDateKeys(from, to)) snapshot[dateKey] = stable(await inputsFor(dateKey));
await prisma.$disconnect();

const compare = args.get("compare");
const before = writeSnapshotAndLoadReference(snapshot, { out: args.get("out"), compare });
const dates = Object.keys(snapshot);
const counts = dates.reduce((sum, key) => sum + ((snapshot[key] as { candidates: { candidates: unknown[] } }).candidates.candidates.length), 0);
console.info(`NT_EQ_SNAPSHOT fechas=${dates.length} candidatosHoy=${counts}`);
if (before) {
  const differences = [...new Set([...Object.keys(before), ...dates])].filter((key) => canonical(before[key]) !== canonical(snapshot[key]));
  if (differences.length) {
    console.error(`NT_EQ_DIFF ${differences.length} fechas distintas: ${differences.slice(0, 10).join(", ")}`);
    process.exitCode = 1;
  } else {
    console.info(`NT_EQ_OK ${dates.length} fechas idénticas`);
  }
}
