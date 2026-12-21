import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { assertCompared, canonical, EmptyEquivalenceError, EquivalencePathError, snapshotDateKeys, writeSnapshotAndLoadReference } from "../../../scripts/network-transfer/equivalenceIo";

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
