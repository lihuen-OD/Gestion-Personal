/**
 * NT3 — equivalencia del cargador de rotaciones contra PostgreSQL real (SÓLO local; bases autorizadas en benchDatabaseUrl.ts).
 *
 *   NT_BENCH_DATABASE_URL=postgresql://<user>@localhost:5432/nt_bench \
 *   npx tsx scripts/network-transfer/rotationLoaderEquivalence.mts [--from=2026-11-01] [--to=2027-02-28]
 *
 * Para muchos rangos (1, 2, 3, 7, 30 y 90 días, deslizados día a día o por semana),
 * compara el plan de CADA miembro y CADA fecha del rango resuelto con:
 *   - la carga COMPLETA (consulta anterior a NT3: todos los días y plantillas anidadas), y
 *   - `loadRotationConfiguration` (NT3: celdas alcanzables + plantillas por id).
 * También con rotaciones y equipos simulados ACTIVOS (como la vista previa de una
 * rotación INACTIVA). Exit 1 ante la primera diferencia. Sólo lee.
 */
import { BENCH_DATABASES, directBenchDatabaseUrl, parseLocalBenchDatabaseUrl } from "./benchDatabaseUrl.ts";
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

const { assertCompared } = await import("./equivalenceIo.ts");
const { prisma } = await import("../../src/shared/prisma/client.ts");
const { loadRotationConfiguration } = await import("../../src/modules/shifts/rotationPlan.loader.ts");
const { resolveRotationDayPlan } = await import("../../src/modules/shifts/rotationPlan.ts");
const { argentinaCalendarDate, calendarDateKey, calendarDateKeysBetween, nextCalendarDateKey } = await import("../../src/shared/datetime/argentinaTime.ts");

const templateSelect = {
  id: true, code: true, startTime: true, endTime: true, crossesMidnight: true, status: true,
  entryToleranceBeforeMinutes: true, entryToleranceAfterMinutes: true, exitToleranceBeforeMinutes: true, exitToleranceAfterMinutes: true,
  minimumMinutesForCompliance: true, maximumInformativeMinutes: true, missingOutAlertAfterMinutes: true, absoluteOpenShiftLimitMinutes: true,
} as const;
const keyOrNull = (date: Date | null) => (date ? calendarDateKey(date) : null);

/** Consulta del cargador tal como estaba en NT2 (`281ea08`). */
async function fullLoad(fromKey: string, toKey: string) {
  const from = argentinaCalendarDate(fromKey);
  const to = argentinaCalendarDate(toKey);
  const inRange = { effectiveFrom: { lte: to }, OR: [{ effectiveTo: null }, { effectiveTo: { gte: from } }] };
  const memberships = await prisma.shiftRotationCrewMember.findMany({ where: inRange, select: { employeeId: true, crewId: true, effectiveFrom: true, effectiveTo: true, crew: { select: { rotationId: true } } } });
  const rotations = memberships.length
    ? await prisma.shiftRotation.findMany({
        relationLoadStrategy: "join",
        where: { id: { in: [...new Set(memberships.map((row) => row.crew.rotationId))] } },
        select: {
          id: true, code: true, status: true,
          crews: { select: { id: true, code: true, status: true } },
          versions: {
            where: inRange,
            select: {
              id: true, rotationId: true, cycleLengthWeeks: true, crewCycleWeeks: true, anchorWeekStart: true, effectiveFrom: true, effectiveTo: true,
              days: { select: { id: true, crewId: true, cycleWeekIndex: true, weekday: true, kind: true, blocks: { select: { blockIndex: true, shiftTemplate: { select: templateSelect } } } } },
            },
          },
        },
      })
    : [];
  return {
    memberships: memberships.map((row) => ({ employeeId: row.employeeId, rotationId: row.crew.rotationId, crewId: row.crewId, effectiveFrom: calendarDateKey(row.effectiveFrom), effectiveTo: keyOrNull(row.effectiveTo) })),
    rotations: rotations.map((rotation) => ({
      ...rotation,
      versions: rotation.versions.map((version) => ({
        ...version,
        anchorWeekStart: calendarDateKey(version.anchorWeekStart),
        effectiveFrom: calendarDateKey(version.effectiveFrom),
        effectiveTo: keyOrNull(version.effectiveTo),
        days: version.days.map((day) => ({ ...day, blocks: day.blocks.map((block) => ({ blockIndex: block.blockIndex, template: block.shiftTemplate })) })),
      })),
    })),
  };
}

function simulateActive<T extends { rotations: { status: string; crews: { status: string }[] }[] }>(config: T): T {
  return { ...config, rotations: config.rotations.map((rotation) => ({ ...rotation, status: "ACTIVO", crews: rotation.crews.map((crew) => ({ ...crew, status: "ACTIVO" })) })) };
}

const args = new Map(process.argv.slice(2).map((arg) => arg.replace(/^--/, "").split("=") as [string, string]));
const from = args.get("from") || "2026-11-01";
const to = args.get("to") || "2027-02-28";
const allDates = calendarDateKeysBetween(from, to, 1000);
let ranges = 0;
let comparisons = 0;
const kinds = new Map<string, number>();
for (const length of [1, 2, 3, 7, 30, 90]) {
  const step = length <= 3 ? 1 : 7;
  for (let index = 0; index + length <= allDates.length; index += step) {
    const fromKey = allDates[index]!;
    let toKey = fromKey;
    for (let count = 1; count < length; count += 1) toKey = nextCalendarDateKey(toKey);
    const [full, loaded] = await Promise.all([fullLoad(fromKey, toKey), loadRotationConfiguration(prisma, { fromKey, toKey })]);
    const employees = [...new Set(full.memberships.map((row) => row.employeeId))];
    for (const dateKey of calendarDateKeysBetween(fromKey, toKey, 400)) {
      for (const employeeId of employees) {
        const expected = JSON.stringify(resolveRotationDayPlan(employeeId, dateKey, full));
        const actual = JSON.stringify(resolveRotationDayPlan(employeeId, dateKey, loaded));
        // Vista previa de una rotación INACTIVA: simula estados sobre la configuración cargada.
        const simulatedExpected = JSON.stringify(resolveRotationDayPlan(employeeId, dateKey, simulateActive(full)));
        const simulatedActual = JSON.stringify(resolveRotationDayPlan(employeeId, dateKey, simulateActive(loaded)));
        if (expected !== actual || simulatedExpected !== simulatedActual) {
          console.error(`NT3_EQ_DIFF rango=${fromKey}..${toKey} fecha=${dateKey} empleado=${employeeId.slice(0, 8)}`);
          await prisma.$disconnect();
          process.exit(1);
        }
        const plan = JSON.parse(expected) as { kind: string; reason?: string } | null;
        const label = plan ? (plan.reason ? `${plan.kind}:${plan.reason}` : plan.kind) : "null";
        kinds.set(label, (kinds.get(label) ?? 0) + 1);
        comparisons += 1;
      }
    }
    ranges += 1;
  }
}
await prisma.$disconnect();
try {
  assertCompared(comparisons, `rangos=${ranges} ${from}..${to}`);
} catch (error) {
  console.error((error as Error).message);
  process.exit(1);
}
console.info(`NT3_EQ_OK rangos=${ranges} comparaciones=${comparisons} planes=${JSON.stringify(Object.fromEntries(kinds))}`);
