/**
 * NT4 — equivalencia del cierre automático de jornadas excedidas (SÓLO local; bases autorizadas en benchDatabaseUrl.ts).
 *
 *   NT_BENCH_DATABASE_URL=postgresql://<user>@localhost:5432/nt_bench_open \
 *   npx tsx scripts/network-transfer/expireEquivalence.mts --out=<archivo.json> [--compare=<archivo.json>]
 *
 * ESCRIBE en la base (es lo que se verifica): usar un clon descartable por corrida.
 * Antes de escribir valida argumentos, rutas y referencia (`prepareSnapshotIo`) y
 * que el clon tenga jornadas excedidas; al final exige cobertura de los caminos
 * optimizados (`assertExpireCoverage`). Sin eso, exit 1 sin escribir el snapshot.
 * Ejecuta dos ticks de `expireOpenWorkShifts` + `checkMissingOutRisk` con el reloj
 * fijo del benchmark (el segundo verifica la idempotencia) y guarda el estado
 * resultante sin ids generados ni marcas de tiempo de escritura: jornadas,
 * filas de horas de 0 h y alertas. Con `--compare`, exit 1 ante cualquier diferencia.
 */
import { BENCH_DATABASES, directBenchDatabaseUrl, parseLocalBenchDatabaseUrl } from "./benchDatabaseUrl.ts";
import { assertExpireCoverage, canonicalRows, prepareSnapshotIo, type ExpireCoverage } from "./equivalenceIo.ts";

const argument = (name: string) => process.argv.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
// 1. E/S validada ANTES de tocar la base (ni siquiera se conecta si falla).
const io = prepareSnapshotIo({ out: argument("out"), compare: argument("compare") }, { requireOut: true });

// Antes de importar Prisma o conectarse (ver benchDatabaseUrl.ts).
const databaseUrl = directBenchDatabaseUrl(parseLocalBenchDatabaseUrl(process.env.NT_BENCH_DATABASE_URL ?? "", BENCH_DATABASES.expire));
Object.assign(process.env, {
  NODE_ENV: "development",
  DATABASE_URL: databaseUrl,
  JWT_ACCESS_SECRET: "nt-bench-access-secret-not-real-000000",
  JWT_REFRESH_SECRET: "nt-bench-refresh-secret-not-real-00000",
  AUTOMATIC_JOBS_ENABLED: "false",
  PERFORMANCE_LOGGING_ENABLED: "false",
});

const { prisma } = await import("../../src/shared/prisma/client.ts");
const { timeEntriesRepository } = await import("../../src/modules/time-entries/timeEntries.repository.ts");
const { checkMissingOutRisk } = await import("../../src/modules/shifts/openShiftMonitor.service.ts");

const now = new Date("2026-12-16T16:00:00.000Z");
// 2. Escenario (sólo lectura): debe haber jornadas excedidas, o la corrida no prueba nada.
const openAtStart = await prisma.workShift.findMany({ where: { status: "ABIERTO", endAt: null, startAt: { lt: now } }, select: { id: true, startAt: true, maxAllowedMinutes: true, hourConceptId: true } });
const overLimitAtStart = openAtStart.filter((shift) => now.getTime() - shift.startAt.getTime() > shift.maxAllowedMinutes * 60_000);
if (!overLimitAtStart.length) {
  await prisma.$disconnect();
  console.error("NT4_EXPIRE_EMPTY el clon no tiene jornadas excedidas: no se ejecuta nada.");
  process.exit(1);
}
const withoutConceptAtStart = new Set(overLimitAtStart.filter((shift) => !shift.hourConceptId).map((shift) => shift.id));

// 3. Dos ticks (el segundo, idempotencia).
const alertCount = () => prisma.shiftAlert.count({ where: { type: "POSIBLE_OLVIDO_SALIDA" } });
const ticks = [];
const alertsAfterTick: number[] = [];
for (const offset of [0, 60_000]) {
  const at = new Date(now.getTime() + offset);
  const expired = await timeEntriesRepository.expireOpenWorkShifts(at);
  const risk = await checkMissingOutRisk(at);
  ticks.push({ count: expired.count, items: expired.items.map((item) => item.workShiftId).sort(), risk });
  alertsAfterTick.push(await alertCount());
}
const finalShifts = await prisma.workShift.findMany({ select: { id: true, employeeId: true, status: true, hourConceptId: true, hourConceptName: true, totalMinutes: true, observation: true, closedAt: true, endAt: true } });
const flagged = await prisma.shiftAlert.findMany({ where: { type: "POSIBLE_OLVIDO_SALIDA", workShift: { status: "ABIERTO" } }, select: { workShiftId: true } });
const coverage: ExpireCoverage = {
  overLimitAtStart: overLimitAtStart.length,
  autoClosed: ticks[0]!.count,
  alertOnlyFlagged: flagged.filter((alert) => overLimitAtStart.some((shift) => shift.id === alert.workShiftId)).length,
  fallbackConceptClosed: finalShifts.filter((shift) => withoutConceptAtStart.has(shift.id) && shift.status === "FALTA_SALIDA").length,
  secondTickAlertsCreated: alertsAfterTick[1]! - alertsAfterTick[0]!,
  secondTickClosed: ticks[1]!.count,
};
const snapshot = {
  ticks,
  workShifts: canonicalRows(finalShifts),
  timeEntries: canonicalRows(await prisma.timeEntry.findMany({ select: { employeeId: true, workShiftId: true, hourConceptId: true, date: true, hours: true, totalMinutes: true, status: true, source: true, segmentStartAt: true, observation: true } })),
  shiftAlerts: canonicalRows(await prisma.shiftAlert.findMany({ select: { employeeId: true, workShiftId: true, type: true, severity: true, differenceMinutes: true, actualAt: true, status: true } })),
};
await prisma.$disconnect();

// 4. Cobertura efectiva antes de aceptar o guardar nada.
console.info(`NT4_EXPIRE_COVERAGE ${JSON.stringify(coverage)}`);
try {
  assertExpireCoverage(coverage);
} catch (error) {
  console.error((error as Error).message);
  process.exit(1);
}
io.write(snapshot);
console.info(`NT4_EXPIRE_SNAPSHOT jornadas=${snapshot.workShifts.length} horas=${snapshot.timeEntries.length} alertas=${snapshot.shiftAlerts.length}`);
if (io.reference) {
  const current = JSON.parse(JSON.stringify(snapshot)) as Record<string, unknown>;
  const differences = Object.keys(current).filter((key) => JSON.stringify(io.reference![key]) !== JSON.stringify(current[key]));
  if (differences.length) {
    console.error(`NT4_EXPIRE_EQ_DIFF ${differences.join(", ")}`);
    process.exitCode = 1;
  } else console.info("NT4_EXPIRE_EQ_OK");
}
