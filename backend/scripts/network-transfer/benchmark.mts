/**
 * NT1 — prueba reproducible de Network Transfer (docs/performance/NETWORK_TRANSFER_NT1.md).
 * SÓLO PostgreSQL local; nunca Neon.
 *
 *   NT_BENCH_DATABASE_URL=postgresql://<user>@localhost:5432/nt_bench \
 *   NT_BENCH_WORKDIR=<directorio fuera del repo> \
 *   npx tsx scripts/network-transfer/benchmark.mts [--seed] [--ticks=20] [--loads=20] [--at=2026-12-16T16:00:00.000Z] [--label=antes-nt2]
 *
 * - La base debe ser local, llamarse nt_bench* y tener las migraciones
 *   aplicadas (scripts/ci/migrate-clean-database.ts). `--seed` siembra datos
 *   sintéticos (legajos NTB-*) con la misma FORMA que producción al
 *   2026-12-21: 142 empleados, 29 plantillas, 30 asignaciones fijas y 7
 *   rotaciones (8 versiones, 560 días, 100 miembros). Nada real.
 * - El backend corre en este proceso detrás de un proxy TCP que cuenta los
 *   bytes reales del protocolo (sin TLS; ver la nota del documento).
 * - Reloj fijo (`--at`, por defecto miércoles 13:00 ART) + tiempo transcurrido
 *   real: mismas fechas y mismo volumen en cada corrida, antes y después.
 * - Fases, con 2 ticks de calentamiento: medición apagada (línea de base y
 *   sobrecarga), medición con muestreo 1 y 0,2, y apagada otra vez (deriva).
 * - Resultado: JSON en NT_BENCH_WORKDIR/results/<label>-<fecha>.json. Si un
 *   paso del mantenimiento falla (aunque el tick lo capture y sólo lo loguee),
 *   la corrida se aborta, escribe INVALID-<label>-<fecha>.json y sale con 1.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { assertNoMaintenanceFailures, InvalidBenchmarkRunError, runCapturingMaintenanceFailures } from "./maintenanceFailures.ts";

const args = new Map(process.argv.slice(2).map((arg) => arg.replace(/^--/, "").split("=") as [string, string]));
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);
const rawUrl = process.env.NT_BENCH_DATABASE_URL ?? "";
if (!rawUrl) throw new Error("NT_BENCH_DATABASE_URL es obligatoria (PostgreSQL local, base nt_bench*).");
const targetUrl = new URL(rawUrl);
if (!LOCAL_HOSTS.has(targetUrl.hostname)) throw new Error(`Abortado: la base debe ser local (host ${targetUrl.hostname}).`);
if (!/^nt_bench[a-z0-9_]*$/.test(targetUrl.pathname.slice(1))) throw new Error(`Abortado: la base debe llamarse nt_bench* (recibido "${targetUrl.pathname.slice(1)}").`);
const workDir = process.env.NT_BENCH_WORKDIR ?? "";
if (!workDir) throw new Error("NT_BENCH_WORKDIR es obligatoria (directorio fuera del repo).");
const ticks = Number(args.get("ticks") || 20);
const loads = Number(args.get("loads") || 20);
const label = (args.get("label") || "run").replace(/[^a-z0-9_-]/gi, "_");
const simulatedStart = new Date(args.get("at") || "2026-12-16T16:00:00.000Z").getTime();

// ------------------------------------------------------------ proxy de bytes
const wire = { toClient: 0, toServer: 0 };
const proxy = net.createServer((client) => {
  const server = net.connect(Number(targetUrl.port || 5432), targetUrl.hostname);
  client.on("data", (chunk) => { wire.toServer += chunk.length; server.write(chunk); });
  server.on("data", (chunk) => { wire.toClient += chunk.length; client.write(chunk); });
  const close = () => { client.destroy(); server.destroy(); };
  client.on("error", close); server.on("error", close); client.on("close", close); server.on("close", close);
});
await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
const proxiedUrl = new URL(rawUrl);
proxiedUrl.hostname = "127.0.0.1";
proxiedUrl.port = String((proxy.address() as net.AddressInfo).port);

// ------------------------------------------------- entorno aislado y reloj fijo
Object.assign(process.env, {
  NODE_ENV: "development",
  DATABASE_URL: proxiedUrl.toString(),
  JWT_ACCESS_SECRET: "nt-bench-access-secret-not-real-000000",
  JWT_REFRESH_SECRET: "nt-bench-refresh-secret-not-real-00000",
  AUTOMATIC_JOBS_ENABLED: "false",
  CLOCK_POSTPROCESS_WORKER_ENABLED: "false",
  GOOGLE_DRIVE_ENABLED: "false",
  STORAGE_PROVIDER: "local",
  PERFORMANCE_LOGGING_ENABLED: "false",
  NETWORK_TRANSFER_METRICS_ENABLED: "false",
  NETWORK_TRANSFER_METRICS_REPORT_INTERVAL_MS: "0",
});
const RealDate = Date;
const realStart = RealDate.now();
class SimulatedDate extends RealDate {
  constructor(...input: unknown[]) {
    if (input.length === 0) super(simulatedStart + (RealDate.now() - realStart));
    else super(...(input as [string]));
  }
  static now() { return simulatedStart + (RealDate.now() - realStart); }
}
globalThis.Date = SimulatedDate as DateConstructor;

const { env } = await import("../../src/config/env.ts");
const { prisma } = await import("../../src/shared/prisma/client.ts");
const { maintainClockPunchAttempts } = await import("../../src/modules/time-entries/clockPunchMaintenance.ts");
const { loadRotationConfiguration } = await import("../../src/modules/shifts/rotationPlan.loader.ts");
const metrics = await import("../../src/shared/observability/networkTransferMetrics.ts");
const { todayArgentinaDateKey } = await import("../../src/shared/datetime/argentinaTime.ts");

// ------------------------------------------------------------------- siembra
async function seed() {
  const existing = await prisma.employee.count({ where: { legajo: { startsWith: "NTB-" } } });
  if (existing) throw new Error("La base ya tiene datos NTB-*: usar una base nueva para sembrar.");
  const group = await prisma.shiftGroup.create({ data: { code: "NTB-G1", name: "NTB Grupo" } });
  const templates = [];
  for (let index = 0; index < 29; index += 1) {
    const start = 5 + (index % 16);
    const end = (start + 8) % 24;
    templates.push(await prisma.shiftTemplate.create({
      data: {
        code: `NTB-T${String(index + 1).padStart(2, "0")}`,
        name: `Turno sintético ${index + 1}`,
        shiftGroupId: group.id,
        startTime: `${String(start).padStart(2, "0")}:00`,
        endTime: `${String(end).padStart(2, "0")}:00`,
        crossesMidnight: end < start,
        expectedMinutes: 480,
        minimumMinutesForCompliance: 420,
      },
    }));
  }
  const employees = [];
  for (let index = 0; index < 142; index += 1) {
    const number = 80_000_000 + index * 41;
    employees.push(await prisma.employee.create({
      data: { legajo: `NTB-${String(index + 1).padStart(4, "0")}`, cuil: `20-${number}-${index % 10}`, dni: String(number), firstName: `Nombre${index + 1}`, lastName: `Apellido${index + 1}`, status: "ACTIVO" },
    }));
  }
  // 30 asignaciones fijas (legajos 101–130), lunes a viernes.
  for (let index = 0; index < 30; index += 1) {
    await prisma.shiftAssignment.create({
      data: { employeeId: employees[100 + index]!.id, shiftTemplateId: templates[index % 5]!.id, weekdays: [1, 2, 3, 4, 5], effectiveFrom: new RealDate("2026-11-01T00:00:00.000Z") },
    });
  }
  // Forma de producción (2026-12-21): semanas por equipo, miembros, plantillas usadas.
  const shapes = [
    { status: "INACTIVO", versions: [{ legacyWeeks: null, crewWeeks: [2, 1, 1] }], members: 3, templates: 2 },
    { status: "INACTIVO", versions: [{ legacyWeeks: null, crewWeeks: [2, 2] }], members: 8, templates: 1 },
    { status: "ACTIVO", versions: [{ legacyWeeks: 2, crewWeeks: [2, 2, 2, 2, 2], to: "2026-12-14" }, { legacyWeeks: null, crewWeeks: [2, 2, 2, 2, 2], from: "2026-12-15" }], members: 7, templates: 7 },
    { status: "INACTIVO", versions: [{ legacyWeeks: 2, crewWeeks: [2, 2] }], members: 14, templates: 1 },
    { status: "INACTIVO", versions: [{ legacyWeeks: null, crewWeeks: [2] }], members: 2, templates: 1 },
    { status: "INACTIVO", versions: [{ legacyWeeks: 2, crewWeeks: [2, 2, 2] }], members: 7, templates: 1 },
    { status: "INACTIVO", versions: [{ legacyWeeks: null, crewWeeks: [...Array(14).fill(3), ...Array(4).fill(2)] }], members: 59, templates: 3 },
  ] as const;
  let memberCursor = 0;
  let templateCursor = 5;
  for (const [rotationIndex, shape] of shapes.entries()) {
    const rotation = await prisma.shiftRotation.create({ data: { code: `NTB-R${rotationIndex + 1}`, name: `Rotación sintética ${rotationIndex + 1}`, shiftGroupId: group.id, status: shape.status } });
    const crewCount = shape.versions[0]!.crewWeeks.length;
    const crews = [];
    for (let crewIndex = 0; crewIndex < crewCount; crewIndex += 1) {
      crews.push(await prisma.shiftRotationCrew.create({ data: { rotationId: rotation.id, code: `E${crewIndex + 1}`, name: `Equipo ${crewIndex + 1}`, sortOrder: crewIndex } }));
    }
    const rotationTemplates = Array.from({ length: shape.templates }, (_, index) => templates[(templateCursor + index) % templates.length]!);
    templateCursor += shape.templates;
    for (const version of shape.versions) {
      const created = await prisma.shiftRotationVersion.create({
        data: {
          rotationId: rotation.id,
          cycleLengthWeeks: version.legacyWeeks ?? 1,
          crewCycleWeeks: version.legacyWeeks ? undefined : Object.fromEntries(crews.map((crew, index) => [crew.id, version.crewWeeks[index]!])),
          anchorWeekStart: new RealDate("2026-11-23T00:00:00.000Z"),
          effectiveFrom: new RealDate(`${"from" in version ? version.from : "2026-11-27"}T00:00:00.000Z`),
          effectiveTo: "to" in version ? new RealDate(`${version.to}T00:00:00.000Z`) : null,
        },
      });
      let cell = 0;
      for (const [crewIndex, crew] of crews.entries()) {
        for (let week = 0; week < version.crewWeeks[crewIndex]!; week += 1) {
          for (let weekday = 0; weekday < 7; weekday += 1) {
            const kind = (weekday + crewIndex + week) % 6 === 0 ? "REST" : "SHIFT";
            const day = await prisma.shiftRotationDay.create({ data: { versionId: created.id, crewId: crew.id, cycleWeekIndex: week, weekday, kind } });
            if (kind === "SHIFT") await prisma.shiftRotationBlock.create({ data: { dayId: day.id, dayKind: "SHIFT", blockIndex: 0, shiftTemplateId: rotationTemplates[cell % rotationTemplates.length]!.id } });
            cell += 1;
          }
        }
      }
    }
    for (let member = 0; member < shape.members; member += 1) {
      await prisma.shiftRotationCrewMember.create({ data: { crewId: crews[member % crews.length]!.id, employeeId: employees[memberCursor]!.id, effectiveFrom: new RealDate("2026-11-27T00:00:00.000Z") } });
      memberCursor += 1;
    }
  }
}

// -------------------------------------------------------------------- fases
const tickLogs = { info: console.info, warn: console.warn };
// Silencia info/warn y captura cualquier console.error del tick: un paso que
// falla adentro no rechaza la promesa (hallazgo Codex P2).
async function quiet(operation: () => Promise<unknown>, failures: string[]) {
  console.info = () => undefined;
  console.warn = () => undefined;
  try {
    const captured = await runCapturingMaintenanceFailures(operation);
    failures.push(...captured.failures);
  } finally {
    console.info = tickLogs.info;
    console.warn = tickLogs.warn;
  }
}

async function phase(name: string, runs: number, operation: () => Promise<unknown>, options: { metrics: boolean; sampleRate?: number }) {
  env.NETWORK_TRANSFER_METRICS_ENABLED = options.metrics;
  env.NETWORK_TRANSFER_METRICS_SAMPLE_RATE = options.sampleRate ?? 1;
  metrics.resetNetworkTransferMetrics();
  wire.toClient = 0;
  wire.toServer = 0;
  global.gc?.();
  const heapBefore = process.memoryUsage().heapUsed;
  const cpuBefore = process.cpuUsage();
  const durations: number[] = [];
  const failures: string[] = [];
  for (let run = 0; run < runs; run += 1) {
    const startedAt = performance.now();
    await quiet(operation, failures);
    durations.push(performance.now() - startedAt);
  }
  assertNoMaintenanceFailures(name, failures);
  const cpu = process.cpuUsage(cpuBefore);
  durations.sort((a, b) => a - b);
  const snapshot = options.metrics ? metrics.getNetworkTransferSnapshot({ topScopes: 20, topOperations: 8 }) : null;
  return {
    name,
    runs,
    metrics: options.metrics,
    sampleRate: options.metrics ? options.sampleRate ?? 1 : null,
    wireBytesToClientPerRun: Math.round(wire.toClient / runs),
    wireBytesToServerPerRun: Math.round(wire.toServer / runs),
    estimatedBytesPerRun: snapshot ? Math.round(snapshot.totals.estimatedBytes / runs) : null,
    queriesPerRun: snapshot ? Number((snapshot.totals.queries / runs).toFixed(1)) : null,
    durationMs: { p50: Number(durations[Math.floor(runs / 2)]!.toFixed(1)), p95: Number(durations[Math.min(runs - 1, Math.floor(runs * 0.95))]!.toFixed(1)), mean: Number((durations.reduce((a, b) => a + b, 0) / runs).toFixed(1)) },
    cpuMsPerRun: Number(((cpu.user + cpu.system) / 1000 / runs).toFixed(2)),
    heapDeltaMb: Number(((process.memoryUsage().heapUsed - heapBefore) / 1_048_576).toFixed(2)),
    snapshot,
  };
}

try {
  if (args.has("seed")) {
    console.info("NT_BENCH_SEED_START");
    await seed();
  }
  const today = todayArgentinaDateKey();
  const tick = () => maintainClockPunchAttempts();
  const rotationLoad = () => loadRotationConfiguration(prisma, { fromKey: today, toKey: today, activeEmployeesOnly: true });
  const warmupFailures: string[] = [];
  for (let warmup = 0; warmup < 2; warmup += 1) await quiet(tick, warmupFailures);
  assertNoMaintenanceFailures("calentamiento", warmupFailures);

  const results = [
    await phase("tick:off", ticks, tick, { metrics: false }),
    await phase("tick:on@1", ticks, tick, { metrics: true, sampleRate: 1 }),
    await phase("tick:on@0.2", ticks, tick, { metrics: true, sampleRate: 0.2 }),
    await phase("tick:off(deriva)", ticks, tick, { metrics: false }),
    await phase("rotation.loadConfiguration:off", loads, rotationLoad, { metrics: false }),
    await phase("rotation.loadConfiguration:on@1", loads, rotationLoad, { metrics: true, sampleRate: 1 }),
  ];
  const volume = {
    employees: await prisma.employee.count(),
    shiftTemplates: await prisma.shiftTemplate.count(),
    shiftAssignments: await prisma.shiftAssignment.count(),
    rotationVersions: await prisma.shiftRotationVersion.count(),
    rotationDays: await prisma.shiftRotationDay.count(),
    rotationBlocks: await prisma.shiftRotationBlock.count(),
    crewMembers: await prisma.shiftRotationCrewMember.count(),
  };
  const report = { label, valid: true, generatedAt: new RealDate().toISOString(), simulatedStart: new RealDate(simulatedStart).toISOString(), simulatedDateKey: today, volume, results };
  const resultsDir = join(workDir, "results");
  mkdirSync(resultsDir, { recursive: true });
  const file = join(resultsDir, `${label}-${new RealDate().toISOString().replace(/[:.]/g, "-")}.json`);
  writeFileSync(file, JSON.stringify(report, null, 2));
  console.table(results.map(({ snapshot: _snapshot, durationMs, ...row }) => ({ ...row, p50: durationMs.p50, p95: durationMs.p95 })));
  console.info(`NT_BENCH_RESULT ${file}`);
} catch (error) {
  if (!(error instanceof InvalidBenchmarkRunError)) throw error;
  // Informe explícitamente inválido: nunca un resultado parcial que parezca válido.
  const resultsDir = join(workDir, "results");
  mkdirSync(resultsDir, { recursive: true });
  const file = join(resultsDir, `INVALID-${label}-${new RealDate().toISOString().replace(/[:.]/g, "-")}.json`);
  writeFileSync(file, JSON.stringify({ label, valid: false, phase: error.phase, failures: [...new Set(error.failures)], generatedAt: new RealDate().toISOString() }, null, 2));
  console.error(`NT_BENCH_INVALID ${error.message} → ${file}`);
  process.exitCode = 1;
} finally {
  await prisma.$disconnect();
  proxy.close();
}
