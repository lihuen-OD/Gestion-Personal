import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ resolve: vi.fn(), versions: vi.fn(), evaluations: vi.fn() }));
vi.mock("../../shared/prisma/client", () => ({ prisma: { shiftTemplateVersion: { findMany: mocks.versions }, flexibleShiftEvaluation: { findMany: mocks.evaluations } } }));
vi.mock("./workObligation.service", () => ({ resolveWorkObligationCandidates: mocks.resolve }));

import { staleAbsences } from "./flexibleShiftEvaluation.service";
import { loadEmployeeDays, type ModeRow } from "./flexibleShiftPolicy";

const date = (key: string) => new Date(`${key}T00:00:00.000Z`);
const MODES: ModeRow[] = [{ shiftGroupId: "g", effectiveFrom: date("2026-01-01"), mode: "FLEXIBLE_DIFERIDO", shadow: false }];
const KEYS = ["2026-11-09", "2026-11-10", "2026-11-11"];
const rules = { shiftGroupId: "g", status: "ACTIVO", scheduleType: "HORARIO_FIJO", crossesMidnight: false, entryToleranceBeforeMinutes: 10, entryToleranceAfterMinutes: 10, exitToleranceBeforeMinutes: 20, exitToleranceAfterMinutes: 20, absoluteOpenShiftLimitMinutes: 900 };
const VERSIONS = [["m", "07:00", "15:00"], ["t", "15:00", "23:00"]].map(([templateId, startTime, endTime]) => ({ ...rules, templateId, code: templateId, startTime, endTime, validFrom: date("2026-01-01") }));

/** Lecturas de `employeeId`: mide el trabajo, no el tiempo de la máquina. */
let reads = 0;
function candidate(employeeId: string, id: string, startTime: string, dateKey: string) {
  const item = { template: { ...rules, id, code: id, startTime, endTime: startTime === "07:00" ? "15:00" : "23:00" }, scheduledStartAt: new Date(`${dateKey}T${startTime}:00-03:00`) };
  return Object.defineProperty(item, "employeeId", { enumerable: true, get: () => { reads += 1; return employeeId; } }) as typeof item & { employeeId: string };
}
/** Intercalados: 0, 1, 2 (dos bloques) o un turno ajeno por persona. */
const candidatesOn = (ids: string[], dateKey: string) => [
  ...ids.filter((_, index) => index % 4 === 1 || index % 4 === 2).map((id) => candidate(id, "m", "07:00", dateKey)),
  ...ids.filter((_, index) => index % 4 >= 2).map((id, index) => candidate(id, index % 3 ? "t" : "ajeno", "15:00", dateKey)),
];
const people = (count: number) => Array.from({ length: count }, (_, index) => `e${index}`);

beforeEach(() => {
  reads = 0;
  mocks.versions.mockImplementation(async ({ select }: { select?: unknown }) => (select ? VERSIONS.map(({ templateId }) => ({ templateId })) : VERSIONS));
  mocks.evaluations.mockResolvedValue([]);
});

describe("loadEmployeeDays: obligaciones por persona", () => {
  it("cada persona recibe las suyas, en el orden en que se resolvieron", async () => {
    const ids = people(40);
    const byDate = new Map(KEYS.map((key) => [key, candidatesOn(ids, key)]));
    mocks.resolve.mockImplementation(async (key: string) => ({ candidates: byDate.get(key) }));
    const days = await loadEmployeeDays(ids, KEYS, MODES);
    expect([...days.keys()]).toEqual(ids);
    for (const id of ids) for (const key of KEYS) {
      const own = byDate.get(key)!.filter((item) => item.employeeId === id);
      const day = days.get(id)!.get(key)!;
      expect(day.obligations).toEqual(own);
      // Sólo quien tiene una única obligación de un turno del grupo es flexible.
      const flexible = own.length === 1 && own[0]!.template.id !== "ajeno";
      expect(day.flexible?.candidate ?? null).toBe(flexible ? own[0] : null);
    }
  });

  it("el trabajo crece en proporción a las personas, no a su cuadrado", async () => {
    const readsFor = async (count: number) => {
      const ids = people(count);
      mocks.resolve.mockImplementation(async (key: string) => ({ candidates: candidatesOn(ids, key) }));
      reads = 0;
      await loadEmployeeDays(ids, KEYS, MODES);
      return reads;
    };
    const small = await readsFor(200);
    const large = await readsFor(4000);
    expect(large).toBeLessThanOrEqual(small * 20 * 1.1);
    expect(large).toBeLessThan(4000 * KEYS.length * 10);
  });
});

describe("staleAbsences: ausencias con algo escrito después", () => {
  const evaluatedAt = new Date("2026-11-11T11:00:00.000Z");
  const later = new Date("2026-11-11T12:00:00.000Z");
  const before = new Date("2026-11-11T10:00:00.000Z");
  /** Cada persona, según su índice: jornada de la fecha, de la vecina, lejana, vieja, horas de la fecha, de otra o nada. */
  const input = (count: number) => {
    const counted = <T extends object>(employeeId: string, row: T) => Object.defineProperty(row, "employeeId", { enumerable: true, get: () => { reads += 1; return employeeId; } }) as T & { employeeId: string };
    const ids = people(count);
    const shift = (id: string, day: string, updatedAt = later) => counted(id, { startAt: new Date(`${day}T10:00:00-03:00`), updatedAt });
    return {
      rows: KEYS.flatMap((key) => ids.map((id) => counted(id, { shiftGroupId: "g", operationalDate: date(key), evaluatedAt }))),
      shifts: ids.flatMap((id, index) => [[shift(id, "2026-11-10")], [shift(id, "2026-11-12")], [shift(id, "2026-11-20")], [shift(id, "2026-11-10", before)]][index % 7] ?? []),
      manual: ids.flatMap((id, index) => (index % 7 === 4 || index % 7 === 5 ? [counted(id, { date: date(index % 7 === 4 ? "2026-11-10" : "2026-11-20"), updatedAt: later })] : [])),
    };
  };

  it("mismas personas, fechas y orden que recorriendo todo por cada una", () => {
    const { rows, shifts, manual } = input(35);
    const near = (key: string, value: Date) => Math.abs(+date(key) - +date(value.toISOString().slice(0, 10))) <= 86_400_000;
    const expected = KEYS.flatMap((key) => {
      const own = rows.filter((row) => row.operationalDate.toISOString().startsWith(key)
        && (manual.some((item) => item.employeeId === row.employeeId && item.updatedAt === later && item.date.toISOString().startsWith(key))
          || shifts.some((item) => item.employeeId === row.employeeId && item.updatedAt === later && near(key, item.startAt)))).map((row) => [row.employeeId, "g"]);
      return own.length ? [[key, own]] : [];
    });
    expect([...staleAbsences(rows, shifts, manual)].map(([key, own]) => [key, [...own]])).toEqual(expected);
  });

  it("el trabajo crece en proporción a las personas", () => {
    const readsFor = (count: number) => { const { rows, shifts, manual } = input(count); reads = 0; staleAbsences(rows, shifts, manual); return reads; };
    expect(readsFor(7000)).toBe(readsFor(700) * 10);
  });
});
