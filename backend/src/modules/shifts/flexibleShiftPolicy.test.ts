import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ resolve: vi.fn(), versions: vi.fn(), evaluations: vi.fn() }));
vi.mock("../../shared/prisma/client", () => ({ prisma: { shiftTemplateVersion: { findMany: mocks.versions }, flexibleShiftEvaluation: { findMany: mocks.evaluations }, workShift: { findMany: async () => [] } } }));
vi.mock("./workObligation.service", () => ({ resolveWorkObligationCandidates: mocks.resolve }));

import { staleAbsences } from "./flexibleShiftEvaluation.service";
import { loadEmployeeDays, sessionDateKeys, type EmployeeDays, type ModeRow } from "./flexibleShiftPolicy";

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

describe("sessionDateKeys: a qué fecha pertenece cada entrada", () => {
  const next = (key: string) => new Date(+date(key) + 86_400_000).toISOString().slice(0, 10);
  const instant = (value: string) => new Date(`2026-11-${value.replace(" ", "T")}:00-03:00`);
  type Shift = [code: string, startTime: string, endTime: string];
  const occurrence = ([code, startTime, endTime]: Shift, key: string, shiftGroupId: string) => ({ ...rules, shiftGroupId, templateId: code, code, startTime, endTime, startAt: new Date(`${key}T${startTime}:00-03:00`), endAt: new Date(`${endTime <= startTime ? next(key) : key}T${endTime}:00-03:00`) });
  /** Días de una persona: [fecha, grupo, turno programado, demás turnos del grupo]; grupo null = NORMAL. */
  function daysOf(...items: Array<[day: string, group: string | null, scheduled: Shift | null, others?: Shift[]]>): EmployeeDays {
    return new Map(items.map(([d, group, scheduled, others = []]) => {
      const key = `2026-11-${d}`;
      const templates = group ? [...(scheduled ? [scheduled] : []), ...others].map((shift) => occurrence(shift, key, group)) : [];
      const own = scheduled && occurrence(scheduled, key, group ?? "normal");
      const candidate = own && { employeeId: "e", scheduledStartAt: own.startAt, template: { ...own, id: own.templateId, crossesMidnight: own.endTime <= own.startTime } };
      return [key, { obligations: candidate ? [candidate] : [], flexible: group && own ? { employeeId: "e", shiftGroupId: group, candidate, scheduled: own, dateKey: key, templates } : null, groupTemplates: templates }];
    })) as unknown as EmployeeDays;
  }
  const resolve = (days: EmployeeDays, entries: string[], pinned: Record<string, string> = {}) => {
    const sessions = entries.map((value) => ({ id: value, startAt: instant(value) }));
    const keys = (items: typeof sessions) => Object.fromEntries([...sessionDateKeys(days, items, new Map(Object.entries(pinned)))].map(([id, key]) => [id, key?.slice(-2) ?? null]));
    const result = keys(sessions);
    // El orden en que se leen no cambia el resultado.
    expect(keys([...sessions].reverse())).toEqual(result);
    return entries.map((value) => result[value]);
  };
  const [M, T, N]: Shift[] = [["M", "07:00", "15:00"], ["T", "15:00", "23:00"], ["N", "23:00", "07:00"]];
  const EARLY: Shift = ["B1", "01:00", "09:00"];
  // Lunes 9, martes 10, miércoles 11.
  const mondayNightTuesdayEarly = (tuesday: string | null = "b") => daysOf(["08", "a", null], ["09", "a", N!], ["10", tuesday, EARLY], ["11", tuesday, EARLY]);

  it("lunes 23–07 y martes 01–09: el reingreso de las 03:00 sigue a la entrada de la 01:00, no a la del lunes", () => {
    expect(resolve(mondayNightTuesdayEarly(), ["09 23:00", "10 01:00", "10 03:00"])).toEqual(["09", "10", "10"]);
    expect(resolve(mondayNightTuesdayEarly(null), ["09 23:00", "10 01:00", "10 03:00"])).toEqual(["09", "10", "10"]);
  });

  it("cuatro tramos: una vez que empezó la jornada siguiente no se vuelve a la anterior", () => {
    expect(resolve(mondayNightTuesdayEarly(), ["09 23:00", "10 00:55", "10 03:00", "10 05:00", "10 06:30"])).toEqual(["09", "10", "10", "10", "10"]);
  });

  it("sin entrada para el turno nuevo, los reingresos siguen siendo de la noche del lunes hasta que termina", () => {
    expect(resolve(mondayNightTuesdayEarly(), ["09 23:00", "10 02:30", "10 04:00", "10 06:50"])).toEqual(["09", "09", "09", "09"]);
    expect(resolve(mondayNightTuesdayEarly(), ["09 23:00", "10 02:30", "10 07:30"])).toEqual(["09", "09", "10"]);
  });

  const nights = daysOf(["08", "a", N!, [M!, T!]], ["09", "a", N!, [M!, T!]], ["10", "a", N!, [M!, T!]], ["11", "a", N!, [M!, T!]]);
  it("dos noches consecutivas con varios tramos: cada una en su fecha", () => {
    expect(resolve(nights, ["09 23:00", "10 03:00", "10 05:30", "10 22:55", "11 00:10", "11 04:00"])).toEqual(["09", "09", "09", "10", "10", "10"]);
  });

  it("la jornada heredada termina con el turno de SU fecha, no con el más cercano a su propia entrada", () => {
    // 05:30 es de la noche del lunes aunque su turno más cercano sea el 07–15 del martes: a las 07:30 esa noche ya terminó.
    const entries = ["09 23:00", "10 05:30", "10 07:30"];
    expect(resolve(nights, entries)).toEqual(["09", "09", "10"]);
    // Fijarlas en el camino no cambia el resultado: al ingresar y al evaluar se decide lo mismo.
    expect(resolve(nights, entries, { "09 23:00": "2026-11-09", "10 05:30": "2026-11-09" })).toEqual(["09", "09", "10"]);
  });

  it("una fecha ya fijada prevalece y arrastra a los tramos que la siguen", () => {
    expect(resolve(nights, ["10 05:30", "10 06:30"], { "10 05:30": "2026-11-09" })).toEqual(["09", "09"]);
    expect(resolve(mondayNightTuesdayEarly(), ["09 23:00", "10 03:00", "10 04:00"], { "10 03:00": "2026-11-10" })).toEqual(["09", "10", "10"]);
  });

  it("turnos superpuestos (12 h) y entradas junto a la medianoche", () => {
    const long: Shift[] = [["L", "19:00", "07:00"], ["P", "00:00", "08:00"]];
    const days = daysOf(["08", null, null], ["09", "a", long[0]!], ["10", "b", long[1]!], ["11", "b", long[1]!]);
    expect(resolve(days, ["09 19:00", "09 23:40"])).toEqual(["09", "09"]);
    expect(resolve(days, ["09 19:00", "09 23:55", "10 02:00"])).toEqual(["09", "10", "10"]);
    expect(resolve(days, ["09 19:00", "10 00:05", "10 06:00"])).toEqual(["09", "10", "10"]);
  });

  it("empates: resultado estable sin importar el orden de lectura ni el de los turnos", () => {
    const tied: Shift[] = [["X", "06:00", "10:00"], ["Y", "06:00", "20:00"]];
    for (const others of [tied, [...tied].reverse()]) {
      const days = daysOf(["09", "a", N!, others], ["10", "a", N!, others], ["11", "a", N!, others]);
      expect(resolve(days, ["10 06:00", "10 12:00"])).toEqual(["10", "10"]);
    }
    const sessions = ["b", "a"].map((id) => ({ id, startAt: instant("10 03:00") }));
    for (const items of [sessions, [...sessions].reverse()]) expect([...new Set(sessionDateKeys(mondayNightTuesdayEarly(), [...items, { id: "p", startAt: instant("10 01:00") }]).values())]).toEqual(["2026-11-10"]);
  });

  it("resolver cada entrada al fichar, sólo con las de las 24 h previas, da lo mismo que resolverlas todas al evaluar", () => {
    let seed = 7;
    const random = (limit: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * limit); };
    const shifts: Shift[] = [M!, T!, N!, EARLY, ["L", "19:00", "07:00"], ["P", "00:00", "08:00"], ["C", "22:00", "02:00"]];
    let returns = 0;
    for (let round = 0; round < 3000; round += 1) {
      const pick = () => shifts[random(shifts.length)]!;
      const days = daysOf(...["07", "08", "09", "10", "11", "12", "13"].map((d): [string, string | null, Shift | null, Shift[]] => [d, [null, "a", "b"][random(3)]!, random(6) ? pick() : null, [pick(), pick()]]));
      const starts = Array.from({ length: 2 + random(6) }, () => +instant("08 12:00") + random(4 * 24 * 12) * 5 * 60_000);
      const sessions = [...new Set(starts)].sort((a, b) => a - b).map((value) => ({ id: String(value), startAt: new Date(value) }));
      const pinned = new Map<string, string>();
      const atEntry = sessions.map(({ id, startAt }) => {
        const known = sessions.filter((item) => item.startAt <= startAt && +startAt - +item.startAt <= 86_400_000);
        const key = sessionDateKeys(days, known, pinned).get(id)!;
        if (days.get(key)?.flexible) pinned.set(id, key);
        return key;
      });
      const all = sessionDateKeys(days, sessions);
      expect(sessions.map(({ id }) => all.get(id))).toEqual(atEntry);
      expect([...sessionDateKeys(days, sessions, pinned).values()]).toEqual(atEntry);
      // Nunca se vuelve a una fecha anterior a la de la entrada previa.
      atEntry.forEach((key, index) => { const before = atEntry[index - 1]; if (key && before) { expect(key >= before).toBe(true); returns += Number(key === before); } });
    }
    expect(returns).toBeGreaterThan(1000);
  });
});
