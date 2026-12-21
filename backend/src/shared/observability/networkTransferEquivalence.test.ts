import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { assertCompared, assertExpireCoverage, canonical, canonicalRows, prepareSnapshotIo, EmptyEquivalenceError, EquivalencePathError, snapshotDateKeys, writeSnapshotAndLoadReference } from "../../../scripts/network-transfer/equivalenceIo";

describe("verificador de equivalencia NT2 — recorrido de fechas", () => {
  it("usa el calendario compartido: inclusivo, cruza fin de mes y de año", () => {
    expect(snapshotDateKeys("2026-12-30", "2027-01-02")).toEqual(["2026-12-30", "2026-12-31", "2027-01-01", "2027-01-02"]);
    expect(snapshotDateKeys("2028-02-28", "2028-03-01")).toEqual(["2028-02-28", "2028-02-29", "2028-03-01"]);
    expect(snapshotDateKeys("2026-11-20", "2026-12-31")).toHaveLength(42);
    expect(snapshotDateKeys("2026-12-02", "2026-12-01")).toEqual([]);
  });
});

describe("verificador de equivalencia NT2 — la referencia nunca se pisa", () => {
  let dir: string;
  const reference = { "2026-12-16": { candidates: "antes" } };
  const snapshot = { "2026-12-16": { candidates: "después" } };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nt-eq-"));
    writeFileSync(join(dir, "ref.json"), JSON.stringify(reference));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const unchanged = () => expect(JSON.parse(readFileSync(join(dir, "ref.json"), "utf8"))).toEqual(reference);

  it("lee la referencia antes de escribir y la devuelve intacta", () => {
    expect(writeSnapshotAndLoadReference(snapshot, { out: join(dir, "out.json"), compare: join(dir, "ref.json") })).toEqual(reference);
    expect(JSON.parse(readFileSync(join(dir, "out.json"), "utf8"))).toEqual(snapshot);
    unchanged();
  });

  it.each([
    ["la misma ruta", (d: string) => join(d, "ref.json")],
    ["una ruta relativa equivalente", (d: string) => relative(process.cwd(), join(d, ".", "sub", "..", "ref.json"))],
    ["un enlace simbólico al archivo", (d: string) => (symlinkSync(join(d, "ref.json"), join(d, "link.json")), join(d, "link.json"))],
    ["un archivo dentro de una carpeta enlazada", (d: string) => (symlinkSync(d, join(d, "alias")), join(d, "alias", "ref.json"))],
  ])("rechaza --out igual a --compare por %s, sin escribir nada", (_case, outPath) => {
    expect(() => writeSnapshotAndLoadReference(snapshot, { out: outPath(dir), compare: join(dir, "ref.json") })).toThrow(EquivalencePathError);
    unchanged();
  });
});

describe("verificador de equivalencia NT3 — comparación canónica", () => {
  const entry = (today: unknown[], yesterday: unknown[], isHoliday = false) => ({ candidates: { isHoliday, candidates: today }, yesterdayCandidates: yesterday });

  it("ignora sólo el orden de los candidatos (no determinista sin ORDER BY)", () => {
    expect(canonical(entry([{ a: 1 }, { b: 2 }], [{ c: 3 }, { d: 4 }]))).toBe(canonical(entry([{ b: 2 }, { a: 1 }], [{ d: 4 }, { c: 3 }])));
  });

  it("detecta contenido distinto, candidatos de más o de menos, duplicados y otros campos", () => {
    const base = canonical(entry([{ a: 1 }, { b: 2 }], [{ c: 3 }]));
    expect(canonical(entry([{ a: 1 }, { b: 3 }], [{ c: 3 }]))).not.toBe(base);
    expect(canonical(entry([{ a: 1 }], [{ c: 3 }]))).not.toBe(base);
    expect(canonical(entry([{ a: 1 }, { b: 2 }, { b: 2 }], [{ c: 3 }]))).not.toBe(base);
    expect(canonical(entry([{ a: 1 }, { b: 2 }], []))).not.toBe(base);
    expect(canonical(entry([{ a: 1 }, { b: 2 }], [{ c: 3 }], true))).not.toBe(base);
  });
});

describe("verificador diferencial NT3 — sin cobertura no hay éxito", () => {
  it("rechaza cero comparaciones (base vacía o período sin membresías)", () => {
    expect(() => assertCompared(0, "rangos=392")).toThrow(EmptyEquivalenceError);
    expect(() => assertCompared(0, "rangos=392")).toThrow(/NT3_EQ_EMPTY/);
    expect(() => assertCompared(Number.NaN, "x")).toThrow(EmptyEquivalenceError);
  });

  it("acepta una verificación que comparó al menos un plan", () => {
    expect(() => assertCompared(1, "x")).not.toThrow();
    expect(() => assertCompared(150_200, "x")).not.toThrow();
  });
});

describe("verificador NT4 — filas canónicas", () => {
  it("ordena por contenido completo sin perder ni fusionar filas", () => {
    const rows = [{ a: 2 }, { a: 1 }, { a: 2 }];
    expect(canonicalRows(rows)).toEqual([{ a: 1 }, { a: 2 }, { a: 2 }]);
    expect(canonicalRows([{ a: 1 }, { a: 2 }])).toEqual(canonicalRows([{ a: 2 }, { a: 1 }]));
    expect(rows).toEqual([{ a: 2 }, { a: 1 }, { a: 2 }]);
  });
});

describe("verificador NT4 — E/S validada antes de escribir en el clon", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nt4-io-"));
    writeFileSync(join(dir, "ref.json"), JSON.stringify({ ticks: [] }));
    writeFileSync(join(dir, "bad.json"), "{no es json");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const files = () => readdirSync(dir).sort();

  it.each([
    ["sin --out", { compare: "ref.json" }, /--out es obligatorio/],
    ["referencia inexistente", { out: "out.json", compare: "nope.json" }, /no existe/],
    ["referencia con JSON inválido", { out: "out.json", compare: "bad.json" }, /no es JSON válido/],
    ["carpeta de destino inexistente", { out: "falta/out.json", compare: "ref.json" }, /carpeta de --out no existe/],
    ["--out igual a --compare", { out: "ref.json", compare: "ref.json" }, /mismo archivo/],
  ])("rechaza %s sin escribir nada", (_case, paths, message) => {
    const resolved = Object.fromEntries(Object.entries(paths).map(([key, value]) => [key, join(dir, value)]));
    expect(() => prepareSnapshotIo(resolved, { requireOut: true })).toThrow(message);
    expect(files()).toEqual(["bad.json", "ref.json"]);
  });

  it("válida: lee la referencia ya y escribe el snapshot sólo al llamar a write", () => {
    const io = prepareSnapshotIo({ out: join(dir, "out.json"), compare: join(dir, "ref.json") }, { requireOut: true });
    expect(io.reference).toEqual({ ticks: [] });
    expect(existsSync(join(dir, "out.json"))).toBe(false);
    io.write({ ticks: [1] });
    expect(JSON.parse(readFileSync(join(dir, "out.json"), "utf8"))).toEqual({ ticks: [1] });
  });
});

describe("verificador NT4 — cobertura efectiva de los caminos optimizados", () => {
  const full = { overLimitAtStart: 20, autoClosed: 10, alertOnlyFlagged: 10, fallbackConceptClosed: 10, secondTickAlertsCreated: 0, secondTickClosed: 0 };

  it("acepta una corrida que ejercitó todos los caminos", () => {
    expect(() => assertExpireCoverage(full)).not.toThrow();
  });

  it.each([
    ["sin jornadas excedidas", { overLimitAtStart: 0, autoClosed: 0, alertOnlyFlagged: 0, fallbackConceptClosed: 0 }, /jornadas excedidas al inicio/],
    ["sin cierre automático", { autoClosed: 0 }, /cierre automático/],
    ["sin régimen de solo alerta", { alertOnlyFlagged: 0 }, /régimen de solo alerta/],
    ["sin concepto de respaldo", { fallbackConceptClosed: 0 }, /concepto de respaldo/],
    ["con alertas duplicadas en el segundo tick", { secondTickAlertsCreated: 3 }, /prevención de duplicados/],
    ["con cierres repetidos en el segundo tick", { secondTickClosed: 1 }, /prevención de duplicados/],
  ])("rechaza %s", (_case, override, message) => {
    expect(() => assertExpireCoverage({ ...full, ...override })).toThrow(EmptyEquivalenceError);
    expect(() => assertExpireCoverage({ ...full, ...override })).toThrow(message);
  });
});
