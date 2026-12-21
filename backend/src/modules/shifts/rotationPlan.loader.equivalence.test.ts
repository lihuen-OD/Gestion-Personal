import { describe, expect, it } from "vitest";
import { calendarDateKeysBetween, calendarWeekdayOfKey, nextCalendarDateKey } from "../../shared/datetime/argentinaTime";
import { resolveRotationDayPlan, type RotationConfiguration } from "./rotationPlan";
import { loadRotationConfiguration, type LoadedRotationTemplate, type RotationDayCell, type RotationLoaderReader } from "./rotationPlan.loader";

/**
 * NT3 — equivalencia diferencial del cargador acotado: para configuraciones
 * aleatorias con casos límite (versiones superpuestas y que cambian dentro del
 * rango, ciclos por equipo, ciclos y anclas inválidos, rotaciones y equipos
 * INACTIVOS, días faltantes, descansos y continuaciones, bloques nocturnos,
 * superpuestos o con plantilla INACTIVA, membresías múltiples, rangos de 1 día a
 * 120 días que cruzan fin de año), el plan de CADA empleado y CADA fecha del rango
 * es idéntico al que da la configuración completa (todos los días de todas las
 * versiones del rango), que es lo que el cargador traía antes de NT3.
 */
const day = (key: string) => new Date(`${key}T00:00:00.000Z`);
const keyOf = (date: Date) => date.toISOString().slice(0, 10);
const inRange = (from: string, to: string | null, fromKey: string, toKey: string) => from <= toKey && (to === null || to >= fromKey);

function prng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

type DayRow = { id: string; versionId: string; crewId: string; cycleWeekIndex: number; weekday: number; kind: "SHIFT" | "REST" | "CONTINUATION"; blocks: { blockIndex: number; shiftTemplateId: string }[] };
type Dataset = {
  templates: LoadedRotationTemplate[];
  rotations: { id: string; code: string; status: "ACTIVO" | "INACTIVO"; crews: { id: string; code: string; status: "ACTIVO" | "INACTIVO" }[] }[];
  versions: { id: string; rotationId: string; cycleLengthWeeks: number; crewCycleWeeks: unknown; anchorWeekStart: string; effectiveFrom: string; effectiveTo: string | null }[];
  days: DayRow[];
  memberships: { employeeId: string; crewId: string; rotationId: string; effectiveFrom: string; effectiveTo: string | null }[];
};

const MONDAYS = ["2026-11-02", "2026-11-30", "2026-12-07", "2026-12-28", "2027-01-04"];
const BOUNDARIES = ["2026-11-01", "2026-11-20", "2026-12-01", "2026-12-15", "2026-12-24", "2026-12-31", "2027-01-01", "2027-01-10", "2027-02-01"];

function template(id: string, startTime: string, endTime: string, status: "ACTIVO" | "INACTIVO" = "ACTIVO"): LoadedRotationTemplate {
  return {
    id,
    code: id.toUpperCase(),
    startTime,
    endTime,
    crossesMidnight: endTime <= startTime,
    status,
    entryToleranceBeforeMinutes: 10,
    entryToleranceAfterMinutes: 10,
    exitToleranceBeforeMinutes: 20,
    exitToleranceAfterMinutes: 20,
    minimumMinutesForCompliance: null,
    maximumInformativeMinutes: null,
    missingOutAlertAfterMinutes: null,
    absoluteOpenShiftLimitMinutes: 1200,
  } as LoadedRotationTemplate;
}

function dataset(seed: number): Dataset {
  const random = prng(seed);
  const pick = <T,>(items: T[]) => items[Math.floor(random() * items.length)]!;
  const templates = [template("m", "07:00", "15:00"), template("t", "15:00", "23:00"), template("n", "23:00", "07:00"), template("p", "19:00", "07:00"), template("x", "08:00", "12:00", "INACTIVO"), template("o", "10:00", "18:00")];
  const data: Dataset = { templates, rotations: [], versions: [], days: [], memberships: [] };
  const rotationCount = 1 + Math.floor(random() * 3);
  for (let r = 0; r < rotationCount; r += 1) {
    const rotationId = `r${r}`;
    const crews = Array.from({ length: 1 + Math.floor(random() * 3) }, (_, c) => ({ id: `${rotationId}c${c}`, code: `C${c}`, status: (random() < 0.12 ? "INACTIVO" : "ACTIVO") as "ACTIVO" | "INACTIVO" }));
    data.rotations.push({ id: rotationId, code: rotationId.toUpperCase(), status: random() < 0.1 ? "INACTIVO" : "ACTIVO", crews });
    const versionCount = 1 + Math.floor(random() * 3);
    for (let v = 0; v < versionCount; v += 1) {
      const from = pick(BOUNDARIES);
      const to = random() < 0.4 ? null : pick(BOUNDARIES.filter((key) => key >= from));
      const cycle = random() < 0.08 ? pick([0, 13]) : 1 + Math.floor(random() * 4);
      const crewCycleWeeks = random() < 0.35 ? Object.fromEntries(crews.filter(() => random() < 0.6).map((crew) => [crew.id, random() < 0.1 ? pick(["2", 0, 15]) : 1 + Math.floor(random() * 5)])) : null;
      const anchor = random() < 0.08 ? "2026-11-03" : pick(MONDAYS);
      const versionId = `${rotationId}v${v}`;
      data.versions.push({ id: versionId, rotationId, cycleLengthWeeks: cycle, crewCycleWeeks, anchorWeekStart: anchor, effectiveFrom: from, effectiveTo: to });
      for (const crew of crews) {
        for (let week = 0; week < 5; week += 1) {
          for (let weekday = 0; weekday < 7; weekday += 1) {
            if (random() < 0.12) continue;
            const roll = random();
            const kind = roll < 0.55 ? "SHIFT" : roll < 0.85 ? "REST" : "CONTINUATION";
            const blockCount = kind === "SHIFT" ? (random() < 0.05 ? 0 : 1 + Math.floor(random() * 2)) : random() < 0.03 ? 1 : 0;
            const blocks = Array.from({ length: blockCount }, (_, index) => ({ blockIndex: random() < 0.04 ? 0 : index, shiftTemplateId: pick(templates).id }));
            data.days.push({ id: `${versionId}:${crew.id}:${week}:${weekday}`, versionId, crewId: crew.id, cycleWeekIndex: week, weekday, kind, blocks });
          }
        }
      }
    }
  }
  const allCrews = data.rotations.flatMap((rotation) => rotation.crews.map((crew) => ({ crewId: crew.id, rotationId: rotation.id })));
  for (let e = 0; e < 6; e += 1) {
    const count = random() < 0.25 ? 2 : 1;
    for (let m = 0; m < count; m += 1) {
      const from = pick(BOUNDARIES);
      data.memberships.push({ employeeId: `e${e}`, ...pick(allCrews), effectiveFrom: from, effectiveTo: random() < 0.5 ? null : pick(BOUNDARIES.filter((key) => key >= from)) });
    }
  }
  return data;
}

/** Lector en memoria que aplica los mismos filtros que las consultas reales. */
function memoryReader(data: Dataset, fromKey: string, toKey: string) {
  const calls = { days: 0, templates: 0, fetchedDays: 0 };
  const templatesById = new Map(data.templates.map((item) => [item.id, item]));
  const matches = (row: DayRow, cell: RotationDayCell) =>
    row.versionId === cell.versionId && row.crewId === cell.crewId && (cell.cycleWeekIndex === undefined || row.cycleWeekIndex === cell.cycleWeekIndex) && (cell.weekday === undefined || cell.weekday.in.includes(row.weekday));
  const reader = {
    shiftRotationCrewMember: {
      findMany: async () =>
        data.memberships
          .filter((row) => inRange(row.effectiveFrom, row.effectiveTo, fromKey, toKey))
          .map((row) => ({ employeeId: row.employeeId, crewId: row.crewId, effectiveFrom: day(row.effectiveFrom), effectiveTo: row.effectiveTo ? day(row.effectiveTo) : null })),
    },
    shiftRotation: {
      findMany: async (args: { where: { crews: { some: { id: { in: string[] } } } } }) =>
        data.rotations
          .filter((rotation) => rotation.crews.some((crew) => args.where.crews.some.id.in.includes(crew.id)))
          .map((rotation) => ({
            ...rotation,
            versions: data.versions
              .filter((version) => version.rotationId === rotation.id && inRange(version.effectiveFrom, version.effectiveTo, fromKey, toKey))
              .map((version) => ({ ...version, anchorWeekStart: day(version.anchorWeekStart), effectiveFrom: day(version.effectiveFrom), effectiveTo: version.effectiveTo ? day(version.effectiveTo) : null })),
          })),
    },
    shiftRotationDay: {
      findMany: async (args: { where: { OR: RotationDayCell[] } }) => {
        calls.days += 1;
        const rows = data.days.filter((row) => args.where.OR.some((cell) => matches(row, cell)));
        calls.fetchedDays += rows.length;
        return rows;
      },
    },
    shiftTemplate: {
      findMany: async (args: { where: { id: { in: string[] } } }) => {
        calls.templates += 1;
        expect(new Set(args.where.id.in).size).toBe(args.where.id.in.length);
        return args.where.id.in.map((id) => templatesById.get(id)!);
      },
    },
  };
  return { reader: reader as unknown as RotationLoaderReader, calls };
}

/** Lo que el cargador traía antes de NT3: todos los días de todas las versiones del rango. */
function fullConfiguration(data: Dataset, fromKey: string, toKey: string): RotationConfiguration<LoadedRotationTemplate> {
  const templatesById = new Map(data.templates.map((item) => [item.id, item]));
  const memberships = data.memberships.filter((row) => inRange(row.effectiveFrom, row.effectiveTo, fromKey, toKey));
  const rotationIds = new Set(memberships.map((row) => row.rotationId));
  return {
    memberships,
    rotations: data.rotations
      .filter((rotation) => rotationIds.has(rotation.id))
      .map((rotation) => ({
        ...rotation,
        versions: data.versions
          .filter((version) => version.rotationId === rotation.id && inRange(version.effectiveFrom, version.effectiveTo, fromKey, toKey))
          .map((version) => ({
            ...version,
            days: data.days
              .filter((row) => row.versionId === version.id)
              .map((row) => ({ id: row.id, crewId: row.crewId, cycleWeekIndex: row.cycleWeekIndex, weekday: row.weekday, kind: row.kind, blocks: row.blocks.map((block) => ({ blockIndex: block.blockIndex, template: templatesById.get(block.shiftTemplateId)! })) })),
          })),
      })),
  };
}

/** Como `simulatedContext` de la vista previa (y más amplio: también los equipos). */
function simulateActive(config: RotationConfiguration<LoadedRotationTemplate>): RotationConfiguration<LoadedRotationTemplate> {
  return { ...config, rotations: config.rotations.map((rotation) => ({ ...rotation, status: "ACTIVO", crews: rotation.crews.map((crew) => ({ ...crew, status: "ACTIVO" })) })) };
}

function addDays(key: string, count: number) {
  let result = key;
  for (let index = 0; index < count; index += 1) result = nextCalendarDateKey(result);
  return result;
}

describe("loadRotationConfiguration — equivalencia diferencial NT3", () => {
  it("cada empleado y cada fecha del rango resuelve igual que con la configuración completa (300 configuraciones × 8 rangos)", async () => {
    let compared = 0;
    let fetchedDays = 0;
    let fullDays = 0;
    const kinds = new Set<string>();
    for (let seed = 1; seed <= 300; seed += 1) {
      const data = dataset(seed);
      const random = prng(seed * 7919);
      for (const length of [1, 2, 3, 7, 13, 30, 61, 120]) {
        const fromKey = addDays("2026-11-15", Math.floor(random() * 70));
        const toKey = addDays(fromKey, length - 1);
        const { reader, calls } = memoryReader(data, fromKey, toKey);
        const loaded = await loadRotationConfiguration(reader, { fromKey, toKey });
        const full = fullConfiguration(data, fromKey, toKey);
        expect(calls.days).toBeLessThanOrEqual(1);
        expect(calls.templates).toBeLessThanOrEqual(1);
        fetchedDays += calls.fetchedDays;
        fullDays += full.rotations.reduce((sum, rotation) => sum + rotation.versions.reduce((inner, version) => inner + version.days.length, 0), 0);
        const employees = [...new Set(full.memberships.map((row) => row.employeeId))];
        for (const dateKey of calendarDateKeysBetween(fromKey, toKey, 400)) {
          for (const employeeId of employees) {
            const expected = resolveRotationDayPlan(employeeId, dateKey, full);
            expect(resolveRotationDayPlan(employeeId, dateKey, loaded), `${seed} ${fromKey}..${toKey} ${employeeId} ${dateKey}`).toEqual(expected);
            // Consumidores que simulan estados sobre la configuración cargada (vista previa de INACTIVA).
            expect(resolveRotationDayPlan(employeeId, dateKey, simulateActive(loaded)), `activa ${seed} ${employeeId} ${dateKey}`).toEqual(resolveRotationDayPlan(employeeId, dateKey, simulateActive(full)));
            kinds.add(expected ? (expected.kind === "MISSING" || expected.kind === "CONFLICT" ? `${expected.kind}:${expected.reason}` : expected.kind) : "null");
            compared += 1;
          }
        }
      }
    }
    // La muestra ejercita los casos límite del resolver, no sólo el camino feliz.
    for (const kind of ["SHIFTS", "REST", "CONTINUATION", "null", "MISSING:NO_DAY_ROW", "MISSING:CREW_INACTIVE", "MISSING:INVALID_VERSION", "MISSING:NO_VERSION_IN_EFFECT", "MISSING:TEMPLATE_UNAVAILABLE", "CONFLICT:MULTIPLE_VERSIONS", "CONFLICT:MULTIPLE_MEMBERSHIPS", "CONFLICT:OVERLAPPING_BLOCKS"]) {
      expect(kinds, kind).toContain(kind);
    }
    expect(compared).toBeGreaterThan(100_000);
    expect(fetchedDays).toBeLessThan(fullDays);
  }, 60_000);

  it("rango de 1 o 2 días: trae sólo las celdas de esas fechas por equipo con miembros", async () => {
    const data = dataset(42);
    data.rotations = [{ id: "r0", code: "R0", status: "ACTIVO", crews: [{ id: "r0c0", code: "A", status: "ACTIVO" }, { id: "r0c1", code: "B", status: "ACTIVO" }] }];
    data.versions = [{ id: "r0v0", rotationId: "r0", cycleLengthWeeks: 4, crewCycleWeeks: null, anchorWeekStart: "2026-11-02", effectiveFrom: "2026-11-01", effectiveTo: null }];
    data.days = data.days.filter(() => false);
    for (const crewId of ["r0c0", "r0c1"]) for (let week = 0; week < 4; week += 1) for (let weekday = 0; weekday < 7; weekday += 1) data.days.push({ id: `${crewId}:${week}:${weekday}`, versionId: "r0v0", crewId, cycleWeekIndex: week, weekday, kind: "REST", blocks: [] });
    data.memberships = [{ employeeId: "e0", crewId: "r0c0", rotationId: "r0", effectiveFrom: "2026-11-01", effectiveTo: null }];
    // Domingo 2026-12-27 (semana 3) y lunes 2026-12-28 (semana 0 del ciclo siguiente).
    const { reader, calls } = memoryReader(data, "2026-12-27", "2026-12-28");
    const loaded = await loadRotationConfiguration(reader, { fromKey: "2026-12-27", toKey: "2026-12-28" });
    expect(calls.fetchedDays).toBe(2);
    expect(loaded.rotations[0]!.versions[0]!.days.map((row) => [row.crewId, row.cycleWeekIndex, row.weekday])).toEqual(
      expect.arrayContaining([
        ["r0c0", 3, calendarWeekdayOfKey("2026-12-27")],
        ["r0c0", 0, calendarWeekdayOfKey("2026-12-28")],
      ]),
    );
    // Un ciclo completo o más: todas las celdas del equipo, sin enumerarlas.
    const wide = memoryReader(data, "2026-12-01", "2027-01-31");
    await loadRotationConfiguration(wide.reader, { fromKey: "2026-12-01", toKey: "2027-01-31" });
    expect(wide.calls.fetchedDays).toBe(28);
    expect(keyOf(day("2026-12-27"))).toBe("2026-12-27");
  });
});
