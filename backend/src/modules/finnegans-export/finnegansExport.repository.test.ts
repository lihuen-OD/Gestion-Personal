import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Prisma } from "@prisma/client";
import { prisma } from "../../shared/prisma/client";
import { FINNEGANS_EXPORT_CANDIDATE_LIMIT, finnegansExportRepository } from "./finnegansExport.repository";

vi.mock("../../shared/prisma/client", () => ({
  prisma: {
    novelty: { findMany: vi.fn().mockResolvedValue([]) },
    $queryRaw: vi.fn().mockResolvedValue([]),
  },
}));

beforeEach(() => {
  vi.clearAllMocks();
});

async function whereFor(period: string): Promise<Prisma.NoveltyWhereInput> {
  await finnegansExportRepository.findExportableNovelties(period);
  return vi.mocked(prisma.novelty.findMany).mock.calls.at(-1)![0]!.where as Prisma.NoveltyWhereInput;
}

// Etapa 15L.3B.1 / etapa 9 de cobertura / §16.2: evalúa el `where` con Date
// nativo (misma comparación que Postgres). Desde §16.2 el repositorio sólo
// filtra por novedad; si el tipo exporta, está activo o tiene cobertura lo
// decide el servicio con la configuración congelada en el cierre (ver
// finnegansExport.service.test.ts, "configuración del período").
type Candidate = { fromDate: Date; toDate: Date | null };
type DateFilter = { gte?: Date; gt?: Date; lt?: Date; lte?: Date };
function matchesDate(value: Date | null, filter: DateFilter | undefined) {
  if (!filter) return true;
  if (value === null) return false;
  return (!filter.gte || value >= filter.gte) && (!filter.gt || value > filter.gt) && (!filter.lt || value < filter.lt) && (!filter.lte || value <= filter.lte);
}
function isCandidate(where: Prisma.NoveltyWhereInput, candidate: Candidate) {
  return (where.OR as Prisma.NoveltyWhereInput[]).some((branch) => matchesDate(candidate.fromDate, branch.fromDate as DateFilter | undefined) && matchesDate(candidate.toDate, branch.toDate as DateFilter | undefined));
}
const utc = (year: number, month: number, day: number) => new Date(Date.UTC(year, month - 1, day));

describe("finnegansExportRepository.findExportableNovelties", () => {
  it("filtra sólo por novedad: APROBADA, con fecha desde en el mes o un rango que llega al mes", async () => {
    const where = await whereFor("2026-09");
    expect(where).toEqual({
      status: "APROBADO",
      OR: [
        { fromDate: { gte: new Date(Date.UTC(2026, 8, 1, 0, 0, 0, 0)), lte: new Date(Date.UTC(2026, 8, 30, 23, 59, 59, 999)) } },
        { fromDate: { lt: new Date(Date.UTC(2026, 8, 1, 0, 0, 0, 0)) }, toDate: { gte: new Date(Date.UTC(2026, 8, 1, 0, 0, 0, 0)) } },
      ],
    });
    expect(where).not.toHaveProperty("noveltyType");
  });

  it("agrega employeeId al WHERE cuando se pasa", async () => {
    await finnegansExportRepository.findExportableNovelties("2026-09", { employeeId: "emp-1" });
    const call = vi.mocked(prisma.novelty.findMany).mock.calls[0]![0]!;
    expect(call.where).toMatchObject({ employeeId: "emp-1" });
  });

  it("trae el NoveltyType completo (finnegansCode/finnegansName son columnas propias, 1:1 físico desde la Etapa 15L.6)", async () => {
    await finnegansExportRepository.findExportableNovelties("2026-09");
    const call = vi.mocked(prisma.novelty.findMany).mock.calls[0]![0]! as { include: { noveltyType: boolean } };
    expect(call.include.noveltyType).toBe(true);
  });

  it("selección observable: empieza en el mes, o empezó antes y su rango llega al mes; toDate nulo es un día", async () => {
    expect(isCandidate(await whereFor("2026-08"), { fromDate: utc(2026, 8, 1), toDate: utc(2026, 8, 1) })).toBe(true);
    expect(isCandidate(await whereFor("2026-08"), { fromDate: utc(2026, 7, 30), toDate: utc(2026, 8, 2) })).toBe(true);
    expect(isCandidate(await whereFor("2026-09"), { fromDate: utc(2026, 7, 30), toDate: utc(2026, 8, 2) })).toBe(false);
    expect(isCandidate(await whereFor("2026-08"), { fromDate: utc(2026, 7, 15), toDate: null })).toBe(false);
    expect(isCandidate(await whereFor("2027-01"), { fromDate: utc(2026, 12, 31), toDate: utc(2027, 1, 2) })).toBe(true);
  });
});

describe("finnegansExportRepository.findClosuresForExport — Etapa 15L.3A", () => {
  it("no consulta Prisma si la lista de empleados está vacía", async () => {
    const result = await finnegansExportRepository.findClosuresForExport([], "2026-09");
    expect(result).toEqual([]);
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
  });

  it("FN6: filtra por período y legajos y sólo trae `snapshot.finnegans` de los cierres CERRADO (D16, Network Transfer)", async () => {
    await finnegansExportRepository.findClosuresForExport(["emp-1", "emp-2"], "2026-09");
    const [strings, ...values] = vi.mocked(prisma.$queryRaw).mock.calls[0]! as unknown as [TemplateStringsArray, ...unknown[]];
    const sql = strings.join("?");
    expect(sql).toContain(`CASE WHEN status = 'CERRADO' AND snapshot ? 'finnegans' THEN jsonb_build_object('finnegans', snapshot -> 'finnegans') END AS snapshot`);
    expect(sql).not.toMatch(/SELECT \*|snapshot,/);
    expect(values).toEqual(["2026-09", ["emp-1", "emp-2"]]);
  });
});

describe("finnegansExportRepository.findExportableNovelties — FN6 sin recorte silencioso", () => {
  it("pide una candidata más que el límite para que el servicio pueda rechazar el exceso", async () => {
    await finnegansExportRepository.findExportableNovelties("2026-09");
    expect(vi.mocked(prisma.novelty.findMany).mock.calls[0]![0]).toMatchObject({ take: FINNEGANS_EXPORT_CANDIDATE_LIMIT + 1 });
  });
});

describe("finnegansExportRepository — FN6 selección", () => {
  it("findExportableNovelties limita a las novedades elegidas sin cambiar las reglas del período", async () => {
    await finnegansExportRepository.findExportableNovelties("2026-09", { noveltyIds: ["n-1", "n-2"] });
    const where = vi.mocked(prisma.novelty.findMany).mock.calls[0]![0]!.where as Prisma.NoveltyWhereInput;
    expect(where).toMatchObject({ id: { in: ["n-1", "n-2"] }, status: "APROBADO" });
    expect(where.OR).toHaveLength(2);
  });

  it("lockSelectedNovelties bloquea FOR SHARE las novedades en orden y después sus tipos", async () => {
    const tx = { $queryRaw: vi.fn().mockResolvedValueOnce([{ noveltyTypeId: "t-2" }, { noveltyTypeId: "t-1" }, { noveltyTypeId: "t-2" }]).mockResolvedValueOnce([]) };
    await finnegansExportRepository.lockSelectedNovelties(tx as never, ["n-2", "n-1", "n-2"]);
    const [novelties, types] = tx.$queryRaw.mock.calls as Array<[TemplateStringsArray, ...unknown[]]>;
    expect(novelties![0].join("?")).toMatch(/FROM "Novelty" WHERE id = ANY\(\?::text\[\]\) ORDER BY id FOR SHARE/);
    expect(novelties![1]).toEqual(["n-1", "n-2"]);
    expect(types![0].join("?")).toMatch(/FROM "NoveltyType" WHERE id = ANY\(\?::text\[\]\) ORDER BY id FOR SHARE/);
    expect(types![1]).toEqual(["t-1", "t-2"]);
  });

  it("lockSelectedNovelties no consulta tipos si no quedó ninguna novedad", async () => {
    const tx = { $queryRaw: vi.fn().mockResolvedValue([]) };
    await finnegansExportRepository.lockSelectedNovelties(tx as never, ["n-1"]);
    expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
  });

  it.each([
    [true, /FROM "User" WHERE id = \? FOR SHARE$/],
    [false, /FROM "User" WHERE id = \?$/],
  ])("FN6-3: findUserAccess con lock=%s lee rol y estado del usuario", async (lock, sql) => {
    const db = { $queryRaw: vi.fn().mockResolvedValueOnce([{ role: "NIVEL_1_RRHH", status: "ACTIVO" }]).mockResolvedValueOnce([]) };
    await expect(finnegansExportRepository.findUserAccess("u-1", { lock }, db as never)).resolves.toEqual({ role: "NIVEL_1_RRHH", status: "ACTIVO" });
    const [strings, userId] = db.$queryRaw.mock.calls[0] as [TemplateStringsArray, string];
    expect(strings.join("?")).toMatch(sql);
    expect(userId).toBe("u-1");
    // Usuario inexistente: null.
    await expect(finnegansExportRepository.findUserAccess("u-2", { lock }, db as never)).resolves.toBeNull();
  });
});
