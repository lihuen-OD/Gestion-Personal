import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Mock } from "vitest";
import { Prisma } from "@prisma/client";
import { prisma } from "../../shared/prisma/client";
import { finnegansExportBatchRepository, type CreateBatchInput } from "./finnegansExport.batch.repository";

vi.mock("../../shared/prisma/client", () => {
  // FN3 §14: la versión se lee dentro de la transacción; el mismo mock sirve
  // para las lecturas fuera de ella.
  const findFirst = vi.fn();
  const tx = {
    finnegansExportBatch: { create: vi.fn(), findFirst },
    finnegansExportBatchItem: { createMany: vi.fn() },
  };
  return {
    prisma: {
      finnegansExportBatch: { findFirst, findMany: vi.fn(), findUnique: vi.fn() },
      $queryRaw: vi.fn().mockResolvedValue([]),
      $transaction: vi.fn((arg: unknown) => (arg as (tx: unknown) => unknown)(tx)),
      __tx: tx,
    },
  };
});

const mockedPrisma = prisma as unknown as {
  finnegansExportBatch: { findFirst: Mock; findMany: Mock; findUnique: Mock };
  $queryRaw: Mock;
  $transaction: Mock;
  __tx: { finnegansExportBatch: { create: Mock }; finnegansExportBatchItem: { createMany: Mock } };
};

function p2002(target: string[]) {
  return new Prisma.PrismaClientKnownRequestError("Unique constraint failed", { code: "P2002", clientVersion: "test", meta: { target } });
}

function batchInput(overrides: Partial<CreateBatchInput> = {}): CreateBatchInput {
  return {
    period: "2026-07",
    format: "XLSX",
    layout: "LEGACY_V1",
    applicationDate: null,
    hash: "hash-1",
    reason: null,
    idempotencyKey: "idem-1",
    scopeEmployeeId: null,
    selectionHash: null,
    createdByUserId: "user-1",
    items: [
      {
        noveltyId: "novelty-1",
        employeeId: "employee-1",
        legajo: "100",
        employeeName: "Gomez, Ana",
        noveltyCode: "VAC",
        detail: "Vacaciones",
        costCenter: "",
        value1: "5",
        applicationDate: "01/07/2026",
        validFrom: "",
        validTo: "",
      },
    ],
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockedPrisma.finnegansExportBatch.findFirst.mockResolvedValue(null);
  mockedPrisma.__tx.finnegansExportBatch.create.mockImplementation((args: { data: Record<string, unknown> }) =>
    Promise.resolve({ id: "batch-1", createdBy: null, previousBatch: null, ...args.data }),
  );
  mockedPrisma.__tx.finnegansExportBatchItem.createMany.mockResolvedValue({ count: 1 });
});

describe("finnegansExportBatchRepository.createBatchWithItems — Etapa 15L.4 §8/§18", () => {
  it("primera exportación de un período: version=1, previousBatchId=null", async () => {
    mockedPrisma.finnegansExportBatch.findFirst.mockResolvedValue(null);

    const batch = await finnegansExportBatchRepository.createBatchWithItems(batchInput());

    expect(mockedPrisma.__tx.finnegansExportBatch.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ version: 1, previousBatchId: null }) }),
    );
    expect(batch).toMatchObject({ version: 1, previousBatchId: null });
  });

  it("segunda exportación: version = anterior+1, previousBatchId = id del anterior", async () => {
    mockedPrisma.finnegansExportBatch.findFirst.mockResolvedValue({ id: "batch-prev", version: 1 });

    await finnegansExportBatchRepository.createBatchWithItems(batchInput());

    expect(mockedPrisma.__tx.finnegansExportBatch.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ version: 2, previousBatchId: "batch-prev" }) }),
    );
  });

  it("FN3 D14: guarda el alcance del pedido (legajo filtrado o null)", async () => {
    mockedPrisma.finnegansExportBatch.findFirst.mockResolvedValue(null);
    await finnegansExportBatchRepository.createBatchWithItems(batchInput({ scopeEmployeeId: "employee-9" }));
    await finnegansExportBatchRepository.createBatchWithItems(batchInput({ idempotencyKey: "idem-2" }));
    expect(mockedPrisma.__tx.finnegansExportBatch.create.mock.calls.map(([args]) => args.data.scopeEmployeeId)).toEqual(["employee-9", null]);
  });

  it("crea los items dentro de la misma transacción, con el batchId correcto", async () => {
    mockedPrisma.__tx.finnegansExportBatch.create.mockResolvedValue({ id: "batch-xyz", version: 1, previousBatchId: null, createdBy: null, previousBatch: null });

    await finnegansExportBatchRepository.createBatchWithItems(batchInput());

    expect(mockedPrisma.__tx.finnegansExportBatchItem.createMany).toHaveBeenCalledWith({
      data: [expect.objectContaining({ batchId: "batch-xyz", legajo: "100" })],
    });
  });

  it("colisión de versión (P2002 en period+version): reintenta con la siguiente versión", async () => {
    mockedPrisma.finnegansExportBatch.findFirst
      .mockResolvedValueOnce({ id: "batch-prev", version: 1 }) // primer intento: cree que la próxima es v2
      .mockResolvedValueOnce({ id: "batch-prev-2", version: 2 }); // reintento: alguien ya creó v2, ahora la próxima es v3

    mockedPrisma.__tx.finnegansExportBatch.create
      .mockRejectedValueOnce(p2002(["period", "version"]))
      .mockResolvedValueOnce({ id: "batch-3", version: 3, previousBatchId: "batch-prev-2", createdBy: null, previousBatch: null });

    const batch = await finnegansExportBatchRepository.createBatchWithItems(batchInput());

    expect(batch).toMatchObject({ version: 3 });
    expect(mockedPrisma.__tx.finnegansExportBatch.create).toHaveBeenCalledTimes(2);
  });

  it("mismo idempotencyKey en dos requests concurrentes (P2002 en idempotencyKey): devuelve el batch que ya se creó, no crea uno nuevo", async () => {
    mockedPrisma.__tx.finnegansExportBatch.create.mockRejectedValue(p2002(["idempotencyKey"]));
    mockedPrisma.finnegansExportBatch.findUnique.mockResolvedValue({ id: "batch-winner", version: 1, idempotencyKey: "idem-1" });

    const batch = await finnegansExportBatchRepository.createBatchWithItems(batchInput({ idempotencyKey: "idem-1" }));

    expect(batch).toMatchObject({ id: "batch-winner" });
    expect(mockedPrisma.__tx.finnegansExportBatch.create).toHaveBeenCalledTimes(1);
  });

  it("un error no relacionado con P2002 se propaga sin reintentar", async () => {
    mockedPrisma.__tx.finnegansExportBatch.create.mockRejectedValue(new Error("boom"));

    await expect(finnegansExportBatchRepository.createBatchWithItems(batchInput())).rejects.toThrow("boom");
    expect(mockedPrisma.__tx.finnegansExportBatch.create).toHaveBeenCalledTimes(1);
  });
});

describe("finnegansExportBatchRepository.createBatchWithItems — FN3 §14 (ganchos transaccionales)", () => {
  it("revalidate corre antes de leer la versión y afterCreate recibe el lote, todo en la misma transacción", async () => {
    const order: string[] = [];
    mockedPrisma.finnegansExportBatch.findFirst.mockImplementation(async () => { order.push("version"); return { id: "batch-prev", version: 1 }; });
    const tx = mockedPrisma.__tx;
    await finnegansExportBatchRepository.createBatchWithItems(batchInput(), {
      revalidate: async (db) => { expect(db).toBe(tx); order.push("revalidate"); },
      afterCreate: async (db, batch) => { expect(db).toBe(tx); order.push(`after:v${batch.version}`); },
    });
    expect(order).toEqual(["revalidate", "version", "after:v2"]);
    expect(mockedPrisma.$transaction).toHaveBeenCalledTimes(1);
  });

  it("si revalidate o afterCreate lanzan, el error se propaga sin reintentar (la transacción se revierte)", async () => {
    await expect(finnegansExportBatchRepository.createBatchWithItems(batchInput(), { revalidate: async () => { throw new Error("cambió"); } })).rejects.toThrow("cambió");
    expect(mockedPrisma.__tx.finnegansExportBatch.create).not.toHaveBeenCalled();
    await expect(finnegansExportBatchRepository.createBatchWithItems(batchInput(), { afterCreate: async () => { throw new Error("sin motivo"); } })).rejects.toThrow("sin motivo");
    expect(mockedPrisma.$transaction).toHaveBeenCalledTimes(2);
  });

  it("colisión de versión: cada reintento vuelve a revalidar; colisión de key: devuelve el ganador sin afterCreate", async () => {
    const revalidate = vi.fn(async () => undefined);
    const afterCreate = vi.fn(async () => undefined);
    mockedPrisma.__tx.finnegansExportBatch.create.mockRejectedValueOnce(p2002(["period", "version"]));
    await finnegansExportBatchRepository.createBatchWithItems(batchInput(), { revalidate, afterCreate });
    expect(revalidate).toHaveBeenCalledTimes(2);
    expect(afterCreate).toHaveBeenCalledTimes(1);

    revalidate.mockClear(); afterCreate.mockClear();
    mockedPrisma.__tx.finnegansExportBatch.create.mockRejectedValueOnce(p2002(["idempotencyKey"]));
    mockedPrisma.finnegansExportBatch.findUnique.mockResolvedValue({ id: "batch-winner" });
    expect(await finnegansExportBatchRepository.createBatchWithItems(batchInput(), { revalidate, afterCreate })).toMatchObject({ id: "batch-winner" });
    expect(afterCreate).not.toHaveBeenCalled();
  });
});

describe("finnegansExportBatchRepository — lecturas (Etapa 15L.4)", () => {
  it("findManyForPeriod: ordena por version desc", async () => {
    await finnegansExportBatchRepository.findManyForPeriod("2026-07");
    expect(mockedPrisma.finnegansExportBatch.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { period: "2026-07" }, orderBy: { version: "desc" } }),
    );
  });
});

describe("finnegansExportBatchRepository — FN6", () => {
  const sqlOf = (call: unknown[]) => (call[0] as TemplateStringsArray).join("?");
  const lastQuery = () => mockedPrisma.$queryRaw.mock.calls.at(-1)!;

  it("createBatchWithItems guarda selectionHash", async () => {
    await finnegansExportBatchRepository.createBatchWithItems(batchInput({ selectionHash: "f".repeat(64) }));
    expect(mockedPrisma.__tx.finnegansExportBatch.create.mock.calls[0]![0].data).toMatchObject({ selectionHash: "f".repeat(64), scopeEmployeeId: null });
  });

  it("findLatestExportsByNovelty: sin filtros, sólo el período", async () => {
    await finnegansExportBatchRepository.findLatestExportsByNovelty("2026-07");
    const [strings, ...values] = lastQuery() as [TemplateStringsArray, ...unknown[]];
    expect(strings.join("?")).toContain("DISTINCT ON");
    expect(JSON.stringify(values)).toContain("2026-07");
    expect(JSON.stringify(values)).not.toContain("noveltyId");
  });

  it("findLatestExportsByNovelty: filtra por novedades, eliminadas y versión anterior", async () => {
    await finnegansExportBatchRepository.findLatestExportsByNovelty("2026-07", { noveltyIds: ["n-1", "n-2"], includeUnlinked: true, beforeVersion: 3 });
    const serialized = JSON.stringify(lastQuery().slice(1));
    expect(serialized).toContain("n-1");
    expect(serialized).toContain("IS NULL");
    expect(serialized).toContain("b.version <");
    expect(serialized).toContain("3");
    await finnegansExportBatchRepository.findLatestExportsByNovelty("2026-07", { noveltyIds: ["n-1"] });
    expect(JSON.stringify(lastQuery().slice(1))).not.toContain("IS NULL");
    expect(sqlOf(lastQuery())).toContain("ORDER BY e.\"exportKey\", e.version DESC");
  });

  it("lockPeriodExports toma el advisory lock exclusivo del período", async () => {
    const tx = { $executeRaw: vi.fn().mockResolvedValue(1) };
    await finnegansExportBatchRepository.lockPeriodExports(tx as never, "2026-07");
    const [strings, ...values] = tx.$executeRaw.mock.calls[0] as [TemplateStringsArray, ...unknown[]];
    expect(strings.join("?")).toContain("pg_advisory_xact_lock(");
    expect(values).toEqual(["finnegans-export:2026-07"]);
  });
});
