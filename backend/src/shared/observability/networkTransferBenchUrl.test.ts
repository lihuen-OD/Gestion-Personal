import { describe, expect, it } from "vitest";
import { BENCH_DATABASES, BenchDatabaseUrlError, directBenchDatabaseUrl, parseLocalBenchDatabaseUrl, proxiedBenchDatabaseUrl } from "../../../scripts/network-transfer/benchDatabaseUrl";

// NT5 (docs/performance/NETWORK_TRANSFER_NT5.md): el benchmark de fotos sólo
// puede conectarse —siempre a través de su proxy— a la base local descartable.
describe("parseLocalBenchDatabaseUrl (NT5)", () => {
  it.each([
    ["vacía", ""],
    ["no es URL", "nt_bench_photo"],
    ["otro protocolo", "mysql://user@localhost:5432/nt_bench_photo"],
    ["host remoto", "postgresql://user@db.example.invalid:5432/nt_bench_photo"],
    ["host Neon", "postgresql://user@ep-x.neon.tech/nt_bench_photo"],
    ["socket Unix por host", "postgresql://user@localhost:5432/nt_bench_photo?host=/tmp"],
    ["socket Unix codificado", "postgresql://user@%2Ftmp/nt_bench_photo"],
    ["hostaddr", "postgresql://user@localhost/nt_bench_photo?hostaddr=10.0.0.5"],
    ["port por parámetro", "postgresql://user@localhost/nt_bench_photo?port=6543"],
    ["service", "postgresql://user@localhost/nt_bench_photo?service=prod"],
    ["options", "postgresql://user@localhost/nt_bench_photo?options=-csearch_path%3Dother"],
    ["sslmode", "postgresql://user@localhost/nt_bench_photo?sslmode=require"],
    ["schema distinto", "postgresql://user@localhost/nt_bench_photo?schema=otro"],
    ["schema duplicado", "postgresql://user@localhost/nt_bench_photo?schema=public&schema=public"],
    ["otra base nt_bench", "postgresql://user@localhost/nt_bench"],
    ["base con sufijo", "postgresql://user@localhost/nt_bench_photo2"],
    ["parámetro escondido en el nombre", "postgresql://user@localhost/nt_bench_photo%3Fhost%3D%2Ftmp"],
    ["ruta extra", "postgresql://user@localhost/nt_bench_photo/x"],
    ["fragmento", "postgresql://user@localhost/nt_bench_photo#x"],
  ])("rechaza %s", (_name, raw) => {
    expect(() => parseLocalBenchDatabaseUrl(raw)).toThrow(BenchDatabaseUrlError);
  });

  it.each([
    ["localhost sin puerto", "postgresql://me@localhost/nt_bench_photo", { host: "localhost", port: 5432 }],
    ["127.0.0.1 con puerto y schema=public", "postgres://me:pw@127.0.0.1:5433/nt_bench_photo?schema=public", { host: "127.0.0.1", port: 5433 }],
    ["IPv6 loopback", "postgresql://me@[::1]:5432/nt_bench_photo", { host: "::1", port: 5432 }],
  ])("acepta %s", (_name, raw, expected) => {
    expect(parseLocalBenchDatabaseUrl(raw)).toMatchObject({ ...expected, database: "nt_bench_photo" });
  });

  it("la URL de Prisma apunta sólo al proxy local y no hereda parámetros", () => {
    const target = parseLocalBenchDatabaseUrl("postgresql://me:p%40ss@localhost:5432/nt_bench_photo?schema=public");
    const proxied = new URL(proxiedBenchDatabaseUrl(target, 61234));

    expect(proxied.hostname).toBe("127.0.0.1");
    expect(proxied.port).toBe("61234");
    expect(proxied.pathname).toBe("/nt_bench_photo");
    expect([...proxied.searchParams.entries()]).toEqual([["schema", "public"]]);
    expect(decodeURIComponent(proxied.username)).toBe("me");
    expect(decodeURIComponent(proxied.password)).toBe("p@ss");
  });
});

// Validación final: la misma validación en los scripts de NT1–NT4, cada uno con sus bases autorizadas.
describe("bases autorizadas por script (NT1–NT5)", () => {
  const url = (database: string, query = "") => `postgresql://me@localhost:5432/${database}${query}`;
  const cases: Array<[keyof typeof BENCH_DATABASES, string[], string[]]> = [
    ["maintenance", ["nt_bench", "nt_bench_edge", "nt_bench_open", "nt_bench_open_r1"], ["nt_bench_open_tpl", "nt_bench_photo", "nt_benchx", "nt_bench_other", "ci_migrations", "postgres", "neondb"]],
    ["expire", ["nt_bench_open", "nt_bench_open_r2"], ["nt_bench", "nt_bench_edge", "nt_bench_open_tpl", "nt_bench_photo", "neondb"]],
    ["photo", ["nt_bench_photo"], ["nt_bench", "nt_bench_open", "nt_bench_photo_tpl", "neondb"]],
  ];

  it.each(cases)("%s: acepta sólo sus bases y nunca una plantilla", (kind, accepted, rejected) => {
    for (const database of accepted) expect(parseLocalBenchDatabaseUrl(url(database), BENCH_DATABASES[kind]).database).toBe(database);
    for (const database of rejected) expect(() => parseLocalBenchDatabaseUrl(url(database), BENCH_DATABASES[kind]), database).toThrow(BenchDatabaseUrlError);
  });

  it.each(cases.map(([kind, accepted]) => [kind, accepted[0]!] as const))("%s: rechaza parámetros que cambian el destino aun con una base autorizada", (kind, database) => {
    for (const query of ["?host=/tmp", "?hostaddr=10.0.0.5", "?port=6543", "?sslmode=require", "?schema=otro"]) {
      expect(() => parseLocalBenchDatabaseUrl(url(database, query), BENCH_DATABASES[kind]), query).toThrow(BenchDatabaseUrlError);
    }
    expect(() => parseLocalBenchDatabaseUrl(`postgresql://me@db.example.invalid/${database}`, BENCH_DATABASES[kind])).toThrow(BenchDatabaseUrlError);
  });

  it("la URL directa conserva host, puerto y base validados y no hereda parámetros", () => {
    const direct = new URL(directBenchDatabaseUrl(parseLocalBenchDatabaseUrl("postgresql://me:pw@127.0.0.1:5433/nt_bench?schema=public", BENCH_DATABASES.maintenance)));
    expect([direct.hostname, direct.port, direct.pathname]).toEqual(["127.0.0.1", "5433", "/nt_bench"]);
    expect([...direct.searchParams.entries()]).toEqual([["schema", "public"]]);
    expect(new URL(directBenchDatabaseUrl(parseLocalBenchDatabaseUrl("postgresql://me@[::1]/nt_bench_open", BENCH_DATABASES.expire))).hostname).toBe("[::1]");
  });
});
