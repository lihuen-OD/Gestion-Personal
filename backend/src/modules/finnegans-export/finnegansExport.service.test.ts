import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { finnegansExportRepository } from "./finnegansExport.repository";
import { finnegansExportBatchRepository } from "./finnegansExport.batch.repository";
import { finnegansExportService, toCsv } from "./finnegansExport.service";
import { auditService } from "../audit/audit.service";

// FN6: el límite de candidatas se puede bajar por prueba; por defecto no
// interfiere con las pruebas del límite de filas del XLS.
const limits = vi.hoisted(() => ({ candidates: 100_000 }));

vi.mock("./finnegansExport.repository", () => ({
  get FINNEGANS_EXPORT_CANDIDATE_LIMIT() {
    return limits.candidates;
  },
  finnegansExportRepository: {
    findExportableNovelties: vi.fn(),
    findClosuresForExport: vi.fn(),
    findCoverageDaysForExport: vi.fn(),
    findNoveltyStatuses: vi.fn(),
  },
}));

vi.mock("./finnegansExport.batch.repository", () => ({
  finnegansExportBatchRepository: {
    findByIdempotencyKey: vi.fn(),
    hasAnyBatch: vi.fn(),
    createBatchWithItems: vi.fn(),
    findByIdWithItems: vi.fn(),
    findLatestForPeriod: vi.fn(),
    findManyForPeriod: vi.fn(),
    findManyForPeriodWithItems: vi.fn(),
    findLatestExportsByNovelty: vi.fn(),
  },
}));

vi.mock("../audit/audit.service", () => {
  // FN3 §14: la exportación audita dentro de la transacción del lote
  // (registerWithin); se reenvía a `register` para mantener las aserciones.
  const register = vi.fn().mockResolvedValue(null);
  return {
    auditService: { register, registerWithin: vi.fn((_db: unknown, input: unknown) => register(input)) },
    clearAuditDerivedCaches: vi.fn(),
  };
});

const repo = vi.mocked(finnegansExportRepository, true);
const batchRepo = vi.mocked(finnegansExportBatchRepository, true);
const mockedRegister = vi.mocked(auditService.register);

const decimal = (value: string) => ({ toString: () => value }) as unknown as import("@prisma/client").Prisma.Decimal;

function novelty(overrides: {
  id?: string;
  employeeId?: string;
  fromDate?: Date;
  toDate?: Date | null;
  quantityHours?: ReturnType<typeof decimal> | null;
  quantityDays?: ReturnType<typeof decimal> | null;
  legajo?: string;
  legajoFinnegans?: string | null;
  finnegansValueUnit?: "HOURS" | "DAYS" | "UNIT" | null;
  finnegansRequiresValidity?: boolean;
  finnegansCode?: string | null;
  noveltyTypeName?: string;
  coverageMode?: "NONE" | "FIXED_MINUTES" | "MANUAL_MINUTES" | "EXPECTED_SCHEDULE";
} = {}) {
  return {
    id: overrides.id || "novelty-1",
    employeeId: overrides.employeeId || "employee-1",
    noveltyTypeId: "type-1",
    fromDate: overrides.fromDate || new Date("2026-09-05"),
    toDate: overrides.toDate === undefined ? new Date("2026-09-06") : overrides.toDate,
    quantityHours: overrides.quantityHours === undefined ? null : overrides.quantityHours,
    quantityDays: overrides.quantityDays === undefined ? null : overrides.quantityDays,
    employee: {
      id: overrides.employeeId || "employee-1",
      legajo: overrides.legajo || "100",
      legajoFinnegans: overrides.legajoFinnegans === undefined ? null : overrides.legajoFinnegans,
      firstName: "Ana",
      lastName: "Gomez",
      costCenter: null,
    },
    noveltyType: {
      id: "type-1",
      status: "ACTIVO",
      exportsToFinnegans: true,
      name: overrides.noveltyTypeName || "Vacaciones",
      finnegansValueUnit: overrides.finnegansValueUnit === undefined ? "UNIT" : overrides.finnegansValueUnit,
      finnegansRequiresValidity: overrides.finnegansRequiresValidity ?? false,
      finnegansCode: overrides.finnegansCode === undefined ? "VAC" : overrides.finnegansCode,
      coverageMode: overrides.coverageMode ?? "NONE",
    },
  } as unknown as Awaited<ReturnType<typeof finnegansExportRepository.findExportableNovelties>>[number];
}

function batchFixture(overrides: Partial<{
  id: string;
  period: string;
  version: number;
  format: "XLSX" | "CSV";
  hash: string;
  rowCount: number;
  reason: string | null;
  idempotencyKey: string;
  createdAt: Date;
  createdByUserId: string | null;
  createdBy: { name: string } | null;
  previousBatch: { hash: string } | null;
  previousBatchId: string | null;
  scopeEmployeeId: string | null;
}> = {}) {
  return {
    id: overrides.id || "batch-1",
    period: overrides.period || "2026-09",
    version: overrides.version ?? 1,
    format: overrides.format || "XLSX",
    hash: overrides.hash || "hash-1",
    rowCount: overrides.rowCount ?? 1,
    reason: overrides.reason === undefined ? null : overrides.reason,
    idempotencyKey: overrides.idempotencyKey || "idem-1",
    createdAt: overrides.createdAt || new Date("2026-09-16T12:00:00Z"),
    createdByUserId: overrides.createdByUserId === undefined ? "user-1" : overrides.createdByUserId,
    createdBy: overrides.createdBy === undefined ? { name: "RRHH" } : overrides.createdBy,
    previousBatch: overrides.previousBatch === undefined ? null : overrides.previousBatch,
    previousBatchId: overrides.previousBatchId === undefined ? null : overrides.previousBatchId,
    layout: "LEGACY_V1" as const,
    applicationDate: null,
    scopeEmployeeId: overrides.scopeEmployeeId === undefined ? null : overrides.scopeEmployeeId,
    // FN6-2 (D20): los lotes previos a FN6 no tienen selección.
    selectionHash: null,
  };
}

// FN3 §14: el mock del repositorio corre los ganchos transaccionales con una
// transacción falsa (usuario RRHH activo; los bloqueos de cierre no hacen nada).
const fakeTx = {
  $executeRaw: vi.fn(),
  $queryRaw: vi.fn(),
};
type BatchHooks = { revalidate?: (tx: never) => Promise<unknown>; afterCreate?: (tx: never, batch: never) => Promise<void> };
// Filas que el gancho `revalidate` entregó para persistir (FN3 §15).
let persistedItems: unknown;
function runHooks(batch: ReturnType<typeof batchFixture>) {
  return async (_input: unknown, hooks?: BatchHooks) => {
    persistedItems = await hooks?.revalidate?.(fakeTx as never);
    await hooks?.afterCreate?.(fakeTx as never, batch as never);
    return batch as never;
  };
}

function requestInput(overrides: Partial<{ period: string; format: "XLSX" | "CSV" | "XLS"; reexportReason?: string; idempotencyKey: string; employeeId?: string; applicationDate?: string; confirmationFingerprint?: string }> = {}) {
  return {
    period: overrides.period || "2026-09",
    format: overrides.format || ("XLSX" as const),
    applicationDate: overrides.applicationDate,
    confirmationFingerprint: overrides.confirmationFingerprint,
    reexportReason: overrides.reexportReason,
    idempotencyKey: overrides.idempotencyKey || "idem-1",
    employeeId: overrides.employeeId,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  repo.findExportableNovelties.mockResolvedValue([]);
  repo.findClosuresForExport.mockResolvedValue([]);
  repo.findCoverageDaysForExport.mockResolvedValue(new Map());
  repo.findNoveltyStatuses.mockResolvedValue([]);
  limits.candidates = 100_000;
  batchRepo.findLatestExportsByNovelty.mockResolvedValue([]);
  batchRepo.findByIdempotencyKey.mockResolvedValue(null);
  batchRepo.hasAnyBatch.mockResolvedValue(false);
  fakeTx.$queryRaw.mockResolvedValue([{ role: "NIVEL_1_RRHH", status: "ACTIVO" }]);
  batchRepo.createBatchWithItems.mockImplementation(runHooks(batchFixture()));
  batchRepo.findByIdWithItems.mockResolvedValue(null);
  batchRepo.findLatestForPeriod.mockResolvedValue(null);
  batchRepo.findManyForPeriod.mockResolvedValue([]);
  batchRepo.findManyForPeriodWithItems.mockResolvedValue([]);
});

describe("finnegansExportService.getPreview — Etapa 15L.3A/15L.4", () => {
  it("sin filas: readiness lista, no consulta cierres", async () => {
    const result = await finnegansExportService.getPreview({ period: "2026-09" });
    expect(result.readiness).toEqual({ ready: true, totalRows: 0, readyRows: 0, blockedRows: 0, reasons: [] });
    expect(repo.findClosuresForExport).not.toHaveBeenCalled();
  });

  it.each([
    ["cierre ABIERTO", [{ employeeId: "employee-1", status: "ABIERTO", snapshot: null }]],
    ["sin cierre", []],
  ])("FN6, D15: con %s la fila está lista y es exportable", async (_label, closures) => {
    repo.findExportableNovelties.mockResolvedValue([novelty({ finnegansRequiresValidity: false })]);
    repo.findClosuresForExport.mockResolvedValue(closures as never);

    const result = await finnegansExportService.getPreview({ period: "2026-09" });

    expect(result.readiness).toMatchObject({ ready: true, blockedRows: 0, reasons: [] });
    expect(result.rows[0]).toMatchObject({ estado: "LISTO", exportable: true, reasonCodes: [] });
    expect(mockedRegister).not.toHaveBeenCalled();
  });

  it("nunca audita y nunca crea batch — el GET de preview no debe quedar registrado como exportación realizada (test N)", async () => {
    repo.findExportableNovelties.mockResolvedValue([novelty()]);
    repo.findClosuresForExport.mockResolvedValue([{ employeeId: "employee-1", status: "CERRADO", snapshot: null }]);

    await finnegansExportService.getPreview({ period: "2026-09" });

    expect(mockedRegister).not.toHaveBeenCalled();
    expect(batchRepo.createBatchWithItems).not.toHaveBeenCalled();
  });

  it("incluye hash y lastExport=null cuando el período nunca fue exportado", async () => {
    repo.findExportableNovelties.mockResolvedValue([novelty()]);
    repo.findClosuresForExport.mockResolvedValue([{ employeeId: "employee-1", status: "CERRADO", snapshot: null }]);
    batchRepo.findLatestForPeriod.mockResolvedValue(null);

    const result = await finnegansExportService.getPreview({ period: "2026-09" });

    expect(result.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(result.lastExport).toBeNull();
  });

  it("lastExport.sameAsCurrent=true cuando el hash actual coincide con el del último batch", async () => {
    repo.findExportableNovelties.mockResolvedValue([novelty()]);
    repo.findClosuresForExport.mockResolvedValue([{ employeeId: "employee-1", status: "CERRADO", snapshot: null }]);
    const preview = await finnegansExportService.getPreview({ period: "2026-09" });
    batchRepo.findLatestForPeriod.mockResolvedValue(batchFixture({ hash: preview.hash }));

    const result = await finnegansExportService.getPreview({ period: "2026-09" });

    expect(result.lastExport?.sameAsCurrent).toBe(true);
  });

  it("lastExport.sameAsCurrent=false cuando el hash actual difiere del último batch", async () => {
    repo.findExportableNovelties.mockResolvedValue([novelty()]);
    repo.findClosuresForExport.mockResolvedValue([{ employeeId: "employee-1", status: "CERRADO", snapshot: null }]);
    batchRepo.findLatestForPeriod.mockResolvedValue(batchFixture({ hash: "otro-hash-distinto" }));

    const result = await finnegansExportService.getPreview({ period: "2026-09" });

    expect(result.lastExport?.sameAsCurrent).toBe(false);
  });
});

describe("finnegansExportService.exportDefinitive — selección y readiness (sin regresión sobre 15L.3A)", () => {
  it("todo listo: exporta, crea batch y audita EXPORT/FinnegansExport", async () => {
    repo.findExportableNovelties.mockResolvedValue([novelty({ finnegansValueUnit: "UNIT" })]);
    repo.findClosuresForExport.mockResolvedValue([{ employeeId: "employee-1", status: "CERRADO", snapshot: null }]);

    const result = await finnegansExportService.exportDefinitive(requestInput(), { userId: "user-1" });

    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]!.Novedad).toBe("VAC");
    expect(batchRepo.createBatchWithItems).toHaveBeenCalledTimes(1);
    expect(mockedRegister).toHaveBeenCalledWith(expect.objectContaining({ action: "EXPORT", entity: "FinnegansExport", entityId: "batch-1", userId: "user-1" }));
  });

  it("sin código Finnegans configurado: bloquea con FINNEGANS_EXPORT_NOT_READY, sin crear batch (test M)", async () => {
    repo.findExportableNovelties.mockResolvedValue([novelty({ finnegansCode: null })]);
    repo.findClosuresForExport.mockResolvedValue([{ employeeId: "employee-1", status: "CERRADO", snapshot: null }]);

    await expect(finnegansExportService.exportDefinitive(requestInput())).rejects.toMatchObject({
      statusCode: 409,
      code: "FINNEGANS_EXPORT_NOT_READY",
    });
    expect(batchRepo.createBatchWithItems).not.toHaveBeenCalled();
    expect(mockedRegister).not.toHaveBeenCalled();
  });

  it("FN6, D15: cierre ABIERTO ya no bloquea la exportación definitiva (antes test L)", async () => {
    repo.findExportableNovelties.mockResolvedValue([novelty()]);
    repo.findClosuresForExport.mockResolvedValue([{ employeeId: "employee-1", status: "ABIERTO", snapshot: null }]);

    const result = await finnegansExportService.exportDefinitive(requestInput());

    expect(result.rows).toHaveLength(1);
    expect(batchRepo.createBatchWithItems).toHaveBeenCalledTimes(1);
  });
});

// Etapa 15L.5 (docs/decisions/NOVELTY_QUANTITY_SEMANTICS_15L5.md §13): el
// exportador NO cambia -- sigue leyendo `Novelty.quantityDays` tal cual
// (`resolveValue1`, sin tocar). Lo que cambió es que ese valor ahora es
// canónico (calculado por novelties.service.ts sobre el rango completo, sin
// recortar al mes de fromDate) en vez del valor recortado que calculaba el
// frontend antes de esta etapa. Este test fija que, dado un `quantityDays`
// ya canónico (4, para 30/07→02/08), el exportador lo usa tal cual como
// Valor 1 -- coherente con Fecha desde/Fecha hasta, que siguen siendo el
// rango real completo (15L.3B.1, sin recorte).
describe("finnegansExportService.exportDefinitive — Valor 1 DAYS usa la cantidad canónica (Etapa 15L.5)", () => {
  it("novedad cross-month 30/07→02/08 con quantityDays=4 (canónico): Valor 1=4, Fecha desde/hasta = rango completo", async () => {
    repo.findExportableNovelties.mockResolvedValue([
      novelty({
        finnegansValueUnit: "DAYS",
        finnegansRequiresValidity: true,
        quantityDays: decimal("4"),
        fromDate: new Date("2026-07-30"),
        toDate: new Date("2026-08-02"),
      }),
    ]);
    repo.findClosuresForExport.mockResolvedValue([{ employeeId: "employee-1", status: "CERRADO", snapshot: null }]);

    const result = await finnegansExportService.exportDefinitive(requestInput({ period: "2026-07" }));

    expect(result.rows[0]!["Valor 1"]).toBe("4");
    expect(result.rows[0]!["Fecha desde"]).toBe("30/07/2026");
    expect(result.rows[0]!["Fecha hasta"]).toBe("02/08/2026");
  });
});

describe("finnegansExportService.exportDefinitive — versionado (tests A/B/D)", () => {
  it("A. primera exportación de un período: crea v1", async () => {
    repo.findExportableNovelties.mockResolvedValue([novelty()]);
    repo.findClosuresForExport.mockResolvedValue([{ employeeId: "employee-1", status: "CERRADO", snapshot: null }]);
    batchRepo.hasAnyBatch.mockResolvedValue(false);
    batchRepo.createBatchWithItems.mockImplementation(runHooks(batchFixture({ version: 1, previousBatchId: null })));

    const result = await finnegansExportService.exportDefinitive(requestInput());

    expect(result.batch.version).toBe(1);
    expect(result.batch.isReexport).toBe(false);
  });

  it("B. segunda exportación voluntaria (con motivo): crea v2", async () => {
    repo.findExportableNovelties.mockResolvedValue([novelty()]);
    repo.findClosuresForExport.mockResolvedValue([{ employeeId: "employee-1", status: "CERRADO", snapshot: null }]);
    batchRepo.hasAnyBatch.mockResolvedValue(true);
    batchRepo.createBatchWithItems.mockImplementation(runHooks(batchFixture({ version: 2, previousBatchId: "batch-1", reason: "Se corrigió una licencia" })));

    const result = await finnegansExportService.exportDefinitive(requestInput({ reexportReason: "Se corrigió una licencia", idempotencyKey: "idem-2" }));

    expect(result.batch.version).toBe(2);
    expect(result.batch.isReexport).toBe(true);
    expect(result.batch.reason).toBe("Se corrigió una licencia");
  });

  it("D. previousBatchId apunta exactamente al batch anterior inmediato", async () => {
    repo.findExportableNovelties.mockResolvedValue([novelty()]);
    repo.findClosuresForExport.mockResolvedValue([{ employeeId: "employee-1", status: "CERRADO", snapshot: null }]);
    batchRepo.hasAnyBatch.mockResolvedValue(true);

    await finnegansExportService.exportDefinitive(requestInput({ reexportReason: "corrección", idempotencyKey: "idem-2" }));

    expect(batchRepo.createBatchWithItems.mock.calls[0]![0]).toMatchObject({ period: "2026-09" });
    // previousBatchId lo resuelve finnegansExportBatchRepository.createBatchWithItems
    // internamente (probado en finnegansExport.batch.repository.test.ts) — acá sólo se
    // confirma que el service no lo calcula por su cuenta ni lo pisa.
  });
});

describe("finnegansExportService.exportDefinitive — motivo de reexportación (test C)", () => {
  it("primera exportación: no exige motivo", async () => {
    repo.findExportableNovelties.mockResolvedValue([novelty()]);
    repo.findClosuresForExport.mockResolvedValue([{ employeeId: "employee-1", status: "CERRADO", snapshot: null }]);
    batchRepo.hasAnyBatch.mockResolvedValue(false);

    await expect(finnegansExportService.exportDefinitive(requestInput())).resolves.toBeDefined();
  });

  it("reexportación sin motivo: 400 FINNEGANS_EXPORT_REASON_REQUIRED, sin crear batch", async () => {
    repo.findExportableNovelties.mockResolvedValue([novelty()]);
    repo.findClosuresForExport.mockResolvedValue([{ employeeId: "employee-1", status: "CERRADO", snapshot: null }]);
    batchRepo.hasAnyBatch.mockResolvedValue(true);

    await expect(finnegansExportService.exportDefinitive(requestInput())).rejects.toMatchObject({
      statusCode: 400,
      code: "FINNEGANS_EXPORT_REASON_REQUIRED",
    });
    expect(batchRepo.createBatchWithItems).not.toHaveBeenCalled();
  });

  it("reexportación con motivo: permite exportar", async () => {
    repo.findExportableNovelties.mockResolvedValue([novelty()]);
    repo.findClosuresForExport.mockResolvedValue([{ employeeId: "employee-1", status: "CERRADO", snapshot: null }]);
    batchRepo.hasAnyBatch.mockResolvedValue(true);

    await expect(finnegansExportService.exportDefinitive(requestInput({ reexportReason: "Corrección de licencia" }))).resolves.toBeDefined();
    expect(batchRepo.createBatchWithItems.mock.calls[0]![0]).toMatchObject({ reason: "Corrección de licencia" });
  });

  it("el backend nunca confía sólo en el frontend: aunque no venga readiness bloqueada, exige el motivo antes de tocar el dataset", async () => {
    batchRepo.hasAnyBatch.mockResolvedValue(true);
    repo.findExportableNovelties.mockResolvedValue([]);

    await expect(finnegansExportService.exportDefinitive(requestInput())).rejects.toMatchObject({ code: "FINNEGANS_EXPORT_REASON_REQUIRED" });
    expect(repo.findExportableNovelties).not.toHaveBeenCalled();
  });
});

describe("finnegansExportService.exportDefinitive — snapshot (test E)", () => {
  it("el snapshot persistido usa exactamente los valores exportados, no ids técnicos como contenido", async () => {
    repo.findExportableNovelties.mockResolvedValue([
      novelty({ legajo: "100", legajoFinnegans: "00042", finnegansRequiresValidity: true, fromDate: new Date("2026-09-05"), toDate: new Date("2026-09-10") }),
    ]);
    repo.findClosuresForExport.mockResolvedValue([{ employeeId: "employee-1", status: "CERRADO", snapshot: null }]);

    await finnegansExportService.exportDefinitive(requestInput());

    expect(batchRepo.createBatchWithItems).toHaveBeenCalledWith(
      expect.objectContaining({
        items: [
          expect.objectContaining({
            noveltyId: "novelty-1",
            employeeId: "employee-1",
            legajo: "00042",
            noveltyCode: "VAC",
            validFrom: "05/09/2026",
            validTo: "10/09/2026",
          }),
        ],
      }),
      expect.anything(),
    );
  });
});

describe("finnegansExportService.exportDefinitive — hash (tests G/H/I, integración con el service)", () => {
  it("el hash pasado a createBatchWithItems es el mismo que devuelve computeExportHash sobre el dataset", async () => {
    repo.findExportableNovelties.mockResolvedValue([novelty()]);
    repo.findClosuresForExport.mockResolvedValue([{ employeeId: "employee-1", status: "CERRADO", snapshot: null }]);

    await finnegansExportService.exportDefinitive(requestInput());

    const call = batchRepo.createBatchWithItems.mock.calls[0]![0];
    expect(call.hash).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("finnegansExportService.exportDefinitive — idempotencia (tests J/K)", () => {
  it("J. mismo idempotencyKey ya usado: devuelve el batch existente reconstruido desde el snapshot, sin revalidar ni crear otra versión", async () => {
    batchRepo.findByIdempotencyKey.mockResolvedValue({
      ...batchFixture({ version: 1 }),
      previousBatchId: null,
      items: [
        {
          id: "item-1", batchId: "batch-1", noveltyId: "novelty-1", employeeId: "employee-1",
          legajo: "100", employeeName: "Gomez, Ana", noveltyCode: "VAC", detail: "Vacaciones",
          costCenter: "", value1: "1", applicationDate: "05/09/2026", validFrom: "", validTo: "", additionalData: "", description: "",
          createdAt: new Date("2026-09-16T12:00:00Z"),
        },
      ],
    });

    const result = await finnegansExportService.exportDefinitive(requestInput({ idempotencyKey: "idem-1" }));

    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]!.Legajo).toBe("100");
    expect(repo.findExportableNovelties).not.toHaveBeenCalled();
    expect(batchRepo.createBatchWithItems).not.toHaveBeenCalled();
    expect(mockedRegister).not.toHaveBeenCalled();
  });

  it("K. una nueva reexportación voluntaria (idempotencyKey distinta) sí crea una versión nueva", async () => {
    repo.findExportableNovelties.mockResolvedValue([novelty()]);
    repo.findClosuresForExport.mockResolvedValue([{ employeeId: "employee-1", status: "CERRADO", snapshot: null }]);
    batchRepo.hasAnyBatch.mockResolvedValue(true);
    batchRepo.findByIdempotencyKey.mockResolvedValue(null);

    await finnegansExportService.exportDefinitive(requestInput({ reexportReason: "motivo válido", idempotencyKey: "idem-nueva" }));

    expect(batchRepo.createBatchWithItems.mock.calls[0]![0]).toMatchObject({ idempotencyKey: "idem-nueva" });
  });
});

describe("finnegansExportService.exportDefinitive — formato (tests O/P)", () => {
  it("O. format=CSV se guarda en el batch", async () => {
    repo.findExportableNovelties.mockResolvedValue([novelty()]);
    repo.findClosuresForExport.mockResolvedValue([{ employeeId: "employee-1", status: "CERRADO", snapshot: null }]);

    await finnegansExportService.exportDefinitive(requestInput({ format: "CSV" }));

    expect(batchRepo.createBatchWithItems.mock.calls[0]![0]).toMatchObject({ format: "CSV" });
  });

  it("P. format=XLSX se guarda en el batch", async () => {
    repo.findExportableNovelties.mockResolvedValue([novelty()]);
    repo.findClosuresForExport.mockResolvedValue([{ employeeId: "employee-1", status: "CERRADO", snapshot: null }]);

    await finnegansExportService.exportDefinitive(requestInput({ format: "XLSX" }));

    expect(batchRepo.createBatchWithItems.mock.calls[0]![0]).toMatchObject({ format: "XLSX" });
  });
});

describe("finnegansExportService.getHistory — orden y diff por versión (test Q / §33)", () => {
  it("Q. devuelve los batches en el mismo orden que entrega el repositorio (version desc, ya ordenado ahí)", async () => {
    batchRepo.findManyForPeriodWithItems.mockResolvedValue([
      { ...batchFixture({ id: "batch-3", version: 3, previousBatchId: "batch-2" }), items: [] },
      { ...batchFixture({ id: "batch-2", version: 2, previousBatchId: "batch-1" }), items: [] },
      { ...batchFixture({ id: "batch-1", version: 1, previousBatchId: null }), items: [] },
    ]);

    const result = await finnegansExportService.getHistory({ period: "2026-09" });

    expect(result.batches.map((batch) => batch.version)).toEqual([3, 2, 1]);
  });

  it("cada versión trae el diff contra su anterior inmediata, resuelto sin consultas extra por versión", async () => {
    const itemV1 = { id: "item-1", batchId: "batch-1", noveltyId: "novelty-1", employeeId: "employee-1", legajo: "100", employeeName: "Gomez, Ana", noveltyCode: "VAC", detail: "Vacaciones", costCenter: "", value1: "1", applicationDate: "05/09/2026", validFrom: "", validTo: "", additionalData: "", description: "", createdAt: new Date() };
    const itemV2 = { ...itemV1, value1: "2" };
    batchRepo.findManyForPeriodWithItems.mockResolvedValue([
      { ...batchFixture({ id: "batch-2", version: 2, previousBatchId: "batch-1" }), items: [itemV2] },
      { ...batchFixture({ id: "batch-1", version: 1, previousBatchId: null }), items: [itemV1] },
    ]);

    const result = await finnegansExportService.getHistory({ period: "2026-09" });

    expect(result.batches[0]).toMatchObject({ version: 2, diff: { added: 0, removed: 0, modified: 1 } });
    expect(result.batches[1]).toMatchObject({ version: 1, diff: null });
    expect(batchRepo.findByIdWithItems).not.toHaveBeenCalled();
  });
});

describe("finnegansExportService.getHistoryDetail — detalle (test R)", () => {
  it("R. muestra el snapshot y el diff contra el anterior", async () => {
    batchRepo.findByIdWithItems
      .mockResolvedValueOnce({
        ...batchFixture({ id: "batch-2", version: 2, previousBatchId: "batch-1" }),
        items: [
          { id: "item-2", batchId: "batch-2", noveltyId: "novelty-1", employeeId: "employee-1", legajo: "100", employeeName: "Gomez, Ana", noveltyCode: "VAC", detail: "Vacaciones", costCenter: "", value1: "2", applicationDate: "05/09/2026", validFrom: "", validTo: "", additionalData: "", description: "", createdAt: new Date() },
        ],
      })
      .mockResolvedValueOnce({
        ...batchFixture({ id: "batch-1", version: 1, previousBatchId: null }),
        items: [
          { id: "item-1", batchId: "batch-1", noveltyId: "novelty-1", employeeId: "employee-1", legajo: "100", employeeName: "Gomez, Ana", noveltyCode: "VAC", detail: "Vacaciones", costCenter: "", value1: "1", applicationDate: "05/09/2026", validFrom: "", validTo: "", additionalData: "", description: "", createdAt: new Date() },
        ],
      });

    const result = await finnegansExportService.getHistoryDetail("batch-2");

    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]!["Valor 1"]).toBe("2");
    expect(result.diff).toEqual({ added: 0, removed: 0, modified: 1 });
  });

  it("batch inexistente: 404 FINNEGANS_EXPORT_BATCH_NOT_FOUND", async () => {
    batchRepo.findByIdWithItems.mockResolvedValue(null);
    await expect(finnegansExportService.getHistoryDetail("no-existe")).rejects.toMatchObject({ statusCode: 404, code: "FINNEGANS_EXPORT_BATCH_NOT_FOUND" });
  });
});

describe("finnegansExportService — sin UUIDs en mensajes visibles (test S)", () => {
  const uuidPattern = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

  it("el mensaje de motivo obligatorio no contiene ids", async () => {
    batchRepo.hasAnyBatch.mockResolvedValue(true);
    repo.findExportableNovelties.mockResolvedValue([novelty()]);
    repo.findClosuresForExport.mockResolvedValue([{ employeeId: "employee-1", status: "CERRADO", snapshot: null }]);

    try {
      await finnegansExportService.exportDefinitive(requestInput());
      expect.unreachable();
    } catch (error) {
      expect((error as Error).message).not.toMatch(uuidPattern);
    }
  });

  it("FN6: más candidatas que el límite → 422 explícito (nunca un recorte silencioso), sin ids en el mensaje", async () => {
    limits.candidates = 2;
    repo.findExportableNovelties.mockResolvedValue([novelty({ id: "n-1" }), novelty({ id: "n-2" }), novelty({ id: "n-3" })]);
    repo.findClosuresForExport.mockResolvedValue([]);
    const expected = { statusCode: 422, code: "FINNEGANS_EXPORT_TOO_MANY_CANDIDATES", details: { limit: 2 } };
    await expect(finnegansExportService.getPreview({ period: "2026-09" })).rejects.toMatchObject(expected);
    await expect(finnegansExportService.exportDefinitive(requestInput())).rejects.toMatchObject(expected);
    expect(batchRepo.createBatchWithItems).not.toHaveBeenCalled();

    repo.findExportableNovelties.mockResolvedValue([novelty({ id: "n-1" }), novelty({ id: "n-2" })]);
    expect((await finnegansExportService.getPreview({ period: "2026-09" })).rows).toHaveLength(2);
  });

  it("FN6: el mensaje del límite de candidatas no contiene ids", async () => {
    limits.candidates = 0;
    repo.findExportableNovelties.mockResolvedValue([novelty()]);

    try {
      await finnegansExportService.exportDefinitive(requestInput());
      expect.unreachable();
    } catch (error) {
      expect((error as Error).message).not.toMatch(uuidPattern);
    }
  });
});

describe("toCsv — Etapa 15L.3A §27", () => {
  it("nunca incluye la columna 'estado', sin importar qué traiga la fila", () => {
    const csv = toCsv([
      {
        Legajo: "100",
        Novedad: "VAC",
        "Centro de costo": "",
        "Valor 1": "1",
        "Fecha Aplicación": "05/09/2026",
        "Fecha desde": "",
        "Fecha hasta": "",
        estado: "LISTO",
      },
    ]);
    const [header] = csv.split("\r\n");
    expect(header).toBe("Legajo;Novedad;Centro de costo;Valor 1;Fecha Aplicación;Fecha desde;Fecha hasta");
  });
});

// Etapa 9 de cobertura (NOVELTY_COVERAGE_ENGINE.md §16): una cobertura en
// revisión nunca sale como definitiva, aunque el cierre esté aprobado.
describe("finnegansExportService — cobertura en revisión", () => {
  beforeEach(() => {
    repo.findExportableNovelties.mockResolvedValue([novelty({ coverageMode: "EXPECTED_SCHEDULE", finnegansValueUnit: "HOURS", noveltyTypeName: "Vacaciones" })]);
    repo.findClosuresForExport.mockResolvedValue([{ employeeId: "employee-1", status: "CERRADO", snapshot: null }] as never);
    repo.findCoverageDaysForExport.mockResolvedValue(new Map([["novelty-1", [
      { dateKey: "2026-09-05", state: "REVIEW_REQUIRED", baseMinutes: 480 },
      { dateKey: "2026-09-06", state: "REVIEW_REQUIRED", baseMinutes: 0 },
    ]]]) as never);
  });

  it("la exportación definitiva se rechaza con un mensaje de negocio y no crea lote", async () => {
    await expect(finnegansExportService.exportDefinitive(requestInput())).rejects.toMatchObject({
      statusCode: 409,
      code: "FINNEGANS_EXPORT_COVERAGE_REVIEW_PENDING",
      message: "No se puede generar la exportación porque hay 2 días de novedades pendientes de revisión.",
    });
    expect(batchRepo.createBatchWithItems).not.toHaveBeenCalled();
    expect(repo.findCoverageDaysForExport).toHaveBeenCalledWith("2026-09", ["employee-1"], undefined);
  });

  it("la vista previa lo informa sin bloquear la pantalla", async () => {
    const preview = await finnegansExportService.getPreview({ period: "2026-09" });
    expect(preview.readiness).toMatchObject({ ready: false, blockedRows: 1, reasons: ["2 días de novedades pendientes de revisión"] });
    expect(preview.rows[0]).toMatchObject({ "Valor 1": "", estado: "REVISION_PENDIENTE" });
  });

  it("una novedad sin cobertura (Falta sin aviso) con un día en revisión también bloquea", async () => {
    repo.findExportableNovelties.mockResolvedValue([novelty({ noveltyTypeName: "Falta sin aviso" })]);
    repo.findCoverageDaysForExport.mockResolvedValue(new Map([["novelty-1", [{ dateKey: "2026-09-05", state: "REVIEW_REQUIRED", baseMinutes: 0 }]]]) as never);
    await expect(finnegansExportService.exportDefinitive(requestInput())).rejects.toMatchObject({ code: "FINNEGANS_EXPORT_COVERAGE_REVIEW_PENDING", message: "No se puede generar la exportación porque hay 1 día de novedades pendientes de revisión." });
    expect(batchRepo.createBatchWithItems).not.toHaveBeenCalled();
  });

  it("sin candidatas no consulta la cobertura; con candidatas, una sola consulta en lote", async () => {
    repo.findExportableNovelties.mockResolvedValue([]);
    await finnegansExportService.getPreview({ period: "2026-09" });
    expect(repo.findCoverageDaysForExport).not.toHaveBeenCalled();
    repo.findExportableNovelties.mockResolvedValue([novelty(), novelty({ id: "novelty-2", employeeId: "employee-2" })]);
    await finnegansExportService.getPreview({ period: "2026-09" });
    expect(repo.findCoverageDaysForExport).toHaveBeenCalledTimes(1);
    expect(repo.findCoverageDaysForExport).toHaveBeenCalledWith("2026-09", ["employee-1", "employee-2"], undefined);
  });
});

// Reproducibilidad (NOVELTY_COVERAGE_ENGINE.md §16): una versión guarda sus
// filas finales; reintentarla o consultarla nunca vuelve a leer el Tipo.
describe("finnegansExportService — una versión generada no depende del Tipo vigente", () => {
  it("cambiar código, unidad y nombre del Tipo no altera la versión: el reintento y el historial devuelven las mismas filas", async () => {
    repo.findExportableNovelties.mockResolvedValue([novelty({ finnegansValueUnit: "HOURS", quantityHours: decimal("4"), finnegansCode: "TB", noveltyTypeName: "Trámite bancario" })]);
    repo.findClosuresForExport.mockResolvedValue([{ employeeId: "employee-1", status: "CERRADO", snapshot: null }]);
    const first = await finnegansExportService.exportDefinitive(requestInput({ idempotencyKey: "idem-v1" }));
    // FN3 §14: la exportación lee el dataset dos veces (validación y relectura bajo bloqueo).
    const readsByFirstExport = repo.findExportableNovelties.mock.calls.length;
    const storedItems = batchRepo.createBatchWithItems.mock.calls[0]![0].items;
    const stored = { ...batchFixture({ idempotencyKey: "idem-v1", rowCount: storedItems.length }), items: storedItems.map((item, index) => ({ id: `item-${index}`, batchId: "batch-1", createdAt: new Date(), ...item })) };

    // El Tipo cambia después: otro código, otra unidad, otro nombre.
    repo.findExportableNovelties.mockResolvedValue([novelty({ finnegansValueUnit: "DAYS", quantityDays: decimal("1"), finnegansCode: "NUEVO", noveltyTypeName: "Renombrado" })]);
    batchRepo.findByIdempotencyKey.mockResolvedValue(stored as never);
    batchRepo.findByIdWithItems.mockResolvedValue(stored as never);

    const retry = await finnegansExportService.exportDefinitive(requestInput({ idempotencyKey: "idem-v1" }));
    const detail = await finnegansExportService.getHistoryDetail("batch-1");
    const visible = (rows: typeof first.rows) => rows.map(({ Legajo, Novedad, "Centro de costo": costCenter, "Valor 1": value1, "Fecha Aplicación": applicationDate, "Fecha desde": from, "Fecha hasta": to, detail: name }) => ({ Legajo, Novedad, costCenter, value1, applicationDate, from, to, name }));

    expect(visible(retry.rows)).toEqual(visible(first.rows));
    expect(visible(detail.rows)).toEqual(visible(first.rows));
    expect(retry.rows[0]).toMatchObject({ Novedad: "TB", "Valor 1": "4", detail: "Trámite bancario" });
    expect(retry.batch.version).toBe(first.batch.version);
    expect(batchRepo.createBatchWithItems).toHaveBeenCalledTimes(1);
    expect(repo.findExportableNovelties).toHaveBeenCalledTimes(readsByFirstExport);
  });
});

// §16.2: la configuración de Finnegans de un período es la congelada en el
// snapshot del cierre; un cierre anterior a esa congelación usa el tipo vigente.
describe("finnegansExportService — configuración del período (snapshot del cierre)", () => {
  const frozenSnapshot = (types: Array<Record<string, unknown>>) => ({ finnegans: { model: "FINNEGANS_CONFIG_V1", types } });
  const frozenType = (overrides: Record<string, unknown> = {}) => ({
    noveltyTypeId: "type-1", name: "Trámite bancario", status: "ACTIVO", exportsToFinnegans: true,
    finnegansCode: "TB", finnegansValueUnit: "HOURS", finnegansRequiresValidity: false, coverageMode: "NONE", ...overrides,
  });

  it("usa el código, la unidad y el nombre congelados aunque el tipo vigente cambió", async () => {
    // Vigente: NUEVO en días; congelado al cerrar: TB en horas.
    repo.findExportableNovelties.mockResolvedValue([novelty({ finnegansCode: "NUEVO", finnegansValueUnit: "DAYS", quantityHours: decimal("4"), quantityDays: decimal("1"), noveltyTypeName: "Renombrado" })]);
    repo.findClosuresForExport.mockResolvedValue([{ employeeId: "employee-1", status: "CERRADO", snapshot: frozenSnapshot([frozenType()]) }] as never);

    const result = await finnegansExportService.exportDefinitive(requestInput());
    const preview = await finnegansExportService.getPreview({ period: "2026-09" });

    expect(result.rows[0]).toMatchObject({ Novedad: "TB", "Valor 1": "4", detail: "Trámite bancario" });
    // La vista previa usa la misma fuente: el mismo hash que la versión generada.
    expect(preview.rows[0]).toMatchObject({ Novedad: "TB", "Valor 1": "4" });
    expect(preview.hash).toBe(batchRepo.createBatchWithItems.mock.calls[0]![0].hash);
  });

  it("si el tipo cambia después de exportar, la vista previa no lo marca como cambio", async () => {
    repo.findClosuresForExport.mockResolvedValue([{ employeeId: "employee-1", status: "CERRADO", snapshot: frozenSnapshot([frozenType()]) }] as never);
    repo.findExportableNovelties.mockResolvedValue([novelty({ finnegansCode: "TB", finnegansValueUnit: "HOURS", quantityHours: decimal("4"), noveltyTypeName: "Trámite bancario" })]);
    const exported = await finnegansExportService.getPreview({ period: "2026-09" });
    batchRepo.findLatestForPeriod.mockResolvedValue({ ...batchFixture({ hash: exported.hash }) } as never);

    repo.findExportableNovelties.mockResolvedValue([novelty({ finnegansCode: "NUEVO", finnegansValueUnit: "DAYS", quantityHours: decimal("4"), quantityDays: decimal("1"), noveltyTypeName: "Renombrado" })]);
    const preview = await finnegansExportService.getPreview({ period: "2026-09" });

    expect(preview.lastExport).toMatchObject({ sameAsCurrent: true });
  });

  it("FN6, D16: cierre ABIERTO (reabierto) con configuración congelada → usa la configuración vigente", async () => {
    repo.findExportableNovelties.mockResolvedValue([novelty({ finnegansCode: "NUEVO", finnegansValueUnit: "DAYS", quantityDays: decimal("2") })]);
    repo.findClosuresForExport.mockResolvedValue([{ employeeId: "employee-1", status: "ABIERTO", snapshot: frozenSnapshot([frozenType()]) }] as never);
    const preview = await finnegansExportService.getPreview({ period: "2026-09" });
    expect(preview.rows[0]).toMatchObject({ Novedad: "NUEVO", "Valor 1": "2", estado: "LISTO" });
  });

  it("cierre histórico sin configuración congelada: usa el tipo vigente (comportamiento anterior)", async () => {
    repo.findExportableNovelties.mockResolvedValue([novelty({ finnegansCode: "NUEVO", finnegansValueUnit: "DAYS", quantityDays: decimal("2") })]);
    repo.findClosuresForExport.mockResolvedValue([{ employeeId: "employee-1", status: "CERRADO", snapshot: { accounting: { model: "WORKED_TIME_ACCOUNTING_V2" } } }] as never);
    const preview = await finnegansExportService.getPreview({ period: "2026-09" });
    expect(preview.rows[0]).toMatchObject({ Novedad: "NUEVO", "Valor 1": "2" });
  });

  it("un tipo que no figura en el snapshot (p. ej. una corrección posterior) usa el tipo vigente", async () => {
    repo.findExportableNovelties.mockResolvedValue([novelty({ finnegansCode: "VIGENTE", finnegansValueUnit: "UNIT" })]);
    repo.findClosuresForExport.mockResolvedValue([{ employeeId: "employee-1", status: "CERRADO", snapshot: frozenSnapshot([frozenType({ noveltyTypeId: "otro-tipo" })]) }] as never);
    expect((await finnegansExportService.getPreview({ period: "2026-09" })).rows[0]).toMatchObject({ Novedad: "VIGENTE" });
  });

  it("si al cerrar el tipo no exportaba (o estaba inactivo), no se exporta aunque hoy sí", async () => {
    repo.findExportableNovelties.mockResolvedValue([novelty()]);
    repo.findClosuresForExport.mockResolvedValue([{ employeeId: "employee-1", status: "CERRADO", snapshot: frozenSnapshot([frozenType({ exportsToFinnegans: false })]) }] as never);
    expect((await finnegansExportService.getPreview({ period: "2026-09" })).rows).toEqual([]);
    repo.findClosuresForExport.mockResolvedValue([{ employeeId: "employee-1", status: "CERRADO", snapshot: frozenSnapshot([frozenType({ status: "INACTIVO" })]) }] as never);
    expect((await finnegansExportService.getPreview({ period: "2026-09" })).rows).toEqual([]);
  });

  it("al revés: si hoy el tipo no exporta pero al cerrar sí, el período se exporta igual", async () => {
    const current = novelty({ finnegansValueUnit: "UNIT" });
    repo.findExportableNovelties.mockResolvedValue([{ ...current, noveltyType: { ...current.noveltyType, exportsToFinnegans: false, status: "INACTIVO" } }] as never);
    repo.findClosuresForExport.mockResolvedValue([{ employeeId: "employee-1", status: "CERRADO", snapshot: frozenSnapshot([frozenType({ finnegansValueUnit: "UNIT" })]) }] as never);
    expect((await finnegansExportService.getPreview({ period: "2026-09" })).rows).toEqual([expect.objectContaining({ Novedad: "TB", "Valor 1": "1" })]);
  });

  it("pertenencia mensual: un rango del mes anterior sólo entra si el tipo (efectivo) tiene cobertura", async () => {
    const crossMonth = { fromDate: new Date("2026-08-30"), toDate: new Date("2026-09-02") };
    repo.findExportableNovelties.mockResolvedValue([novelty({ ...crossMonth, finnegansValueUnit: "DAYS", quantityDays: decimal("4") })]);
    expect((await finnegansExportService.getPreview({ period: "2026-09" })).rows).toEqual([]);

    repo.findExportableNovelties.mockResolvedValue([novelty({ ...crossMonth, finnegansValueUnit: "DAYS", coverageMode: "EXPECTED_SCHEDULE" })]);
    repo.findCoverageDaysForExport.mockResolvedValue(new Map([["novelty-1", [{ dateKey: "2026-09-01", state: "COUNTED", baseMinutes: 480 }, { dateKey: "2026-09-02", state: "COUNTED", baseMinutes: 480 }]]]) as never);
    expect((await finnegansExportService.getPreview({ period: "2026-09" })).rows).toEqual([expect.objectContaining({ "Valor 1": "2", "Fecha Aplicación": "01/09/2026" })]);
  });
});

// FN3 (docs/plans/FINNEGANS_NOVELTIES_INTEGRATION_PLAN.md §13): formato de
// importación de nueve columnas (sólo con format XLS), fecha de aplicación,
// descripción, advertencias D11 con confirmación atada al contenido.
describe("finnegansExportService — FN3, formato de importación XLS", () => {
  const closed = (snapshot: unknown = null) => [{ employeeId: "employee-1", status: "CERRADO", snapshot }] as never;
  const fn3Novelty = (overrides: Parameters<typeof novelty>[0] & { observation?: string | null; includeDescription?: boolean; periodStrategy?: "START_MONTH" | "MONTHLY_SPLIT" | null; unit?: "HOURS" | "DAYS" | "UNIT" | "FIXED_ZERO" } = {}) => {
    const base = novelty({ legajo: "00123", ...overrides });
    return {
      ...base,
      observation: overrides.observation ?? null,
      noveltyType: {
        ...base.noveltyType,
        ...(overrides.unit ? { finnegansValueUnit: overrides.unit } : {}),
        finnegansIncludeDescription: overrides.includeDescription ?? false,
        finnegansPeriodStrategy: overrides.periodStrategy ?? null,
      },
    } as never;
  };
  const twin = (id: string) => fn3Novelty({ id });
  const storedImportBatch = () => ({
    ...batchFixture({ format: "XLSX" }),
    format: "XLS" as const,
    layout: "FINNEGANS_IMPORT_V1" as const,
    applicationDate: new Date("2026-09-30T00:00:00Z"),
    items: [{
      id: "item-1", batchId: "batch-1", noveltyId: "novelty-1", employeeId: "employee-1",
      legajo: "00123", employeeName: "Gomez, Ana", noveltyCode: "VAC", detail: "Vacaciones",
      costCenter: "", value1: "1", applicationDate: "30/09/2026", validFrom: "", validTo: "", additionalData: "", description: "Reposo",
      createdAt: new Date("2026-09-16T12:00:00Z"),
    }],
  });

  beforeEach(() => {
    repo.findClosuresForExport.mockResolvedValue(closed());
  });

  it("vista previa XLS: nueve columnas en orden, legajo con ceros, fecha de aplicación al último día y hash propio del layout", async () => {
    repo.findExportableNovelties.mockResolvedValue([fn3Novelty()]);
    const preview = await finnegansExportService.getPreview({ period: "2026-09", format: "XLS" });
    const legacy = await finnegansExportService.getPreview({ period: "2026-09" });

    expect(preview.import).toMatchObject({ applicationDate: "2026-09-30", warnings: { total: 0 } });
    expect(Object.keys(preview.import!.rows[0]!).slice(0, 9)).toEqual(["LEGAJO", "NOVEDAD", "CENTROCOSTO", "VALOR1", "DATOADICIONAL", "FECHAAPLICACION", "FECHADESDE", "FECHAHASTA", "DESCRIPCION"]);
    expect(preview.import!.rows[0]).toMatchObject({ LEGAJO: "00123", NOVEDAD: "VAC", CENTROCOSTO: "", VALOR1: "1", DATOADICIONAL: "", FECHAAPLICACION: "30/09/2026", DESCRIPCION: "", aviso: null });
    expect(legacy.import).toBeUndefined();
    expect(preview.hash).not.toBe(legacy.hash);
  });

  it("la fecha de aplicación es editable dentro del período o el mes siguiente; fuera de rango, 400 sin consultar nada", async () => {
    repo.findExportableNovelties.mockResolvedValue([fn3Novelty()]);
    const preview = await finnegansExportService.getPreview({ period: "2026-09", format: "XLS", applicationDate: "2026-10-15" });
    expect(preview.import!.rows[0]!.FECHAAPLICACION).toBe("15/10/2026");

    vi.clearAllMocks();
    batchRepo.findByIdempotencyKey.mockResolvedValue(null);
    await expect(finnegansExportService.exportDefinitive(requestInput({ format: "XLS", applicationDate: "2026-11-01" }))).rejects.toMatchObject({ statusCode: 400, code: "FINNEGANS_EXPORT_APPLICATION_DATE_OUT_OF_RANGE" });
    expect(batchRepo.hasAnyBatch).not.toHaveBeenCalled();
    expect(repo.findExportableNovelties).not.toHaveBeenCalled();
    expect(batchRepo.createBatchWithItems).not.toHaveBeenCalled();
  });

  it("definitiva XLS: persiste layout, fecha de aplicación, descripción y dato adicional, con el mismo hash que la vista previa", async () => {
    repo.findExportableNovelties.mockResolvedValue([fn3Novelty({ includeDescription: true, observation: "  Reposo\n  médico " })]);
    const preview = await finnegansExportService.getPreview({ period: "2026-09", format: "XLS" });
    const result = await finnegansExportService.exportDefinitive(requestInput({ format: "XLS" }), { userId: "user-1" });

    const created = batchRepo.createBatchWithItems.mock.calls[0]![0];
    expect(created).toMatchObject({ format: "XLS", layout: "FINNEGANS_IMPORT_V1", hash: preview.hash });
    expect(created.applicationDate!.toISOString().slice(0, 10)).toBe("2026-09-30");
    expect(created.items[0]).toMatchObject({ legajo: "00123", applicationDate: "30/09/2026", additionalData: "", description: "Reposo médico" });
    expect(result.import!.rows[0]).toMatchObject({ DESCRIPCION: "Reposo médico" });
    expect(mockedRegister).toHaveBeenCalledWith(expect.objectContaining({ description: expect.stringContaining("Fecha de aplicación: 30/09/2026") }));
  });

  it("sin descripción configurada, DESCRIPCION queda vacía aunque haya observación", async () => {
    repo.findExportableNovelties.mockResolvedValue([fn3Novelty({ observation: "Privado" })]);
    const preview = await finnegansExportService.getPreview({ period: "2026-09", format: "XLS" });
    expect(preview.import!.rows[0]!.DESCRIPCION).toBe("");
  });

  it("FIXED_ZERO exporta Valor 1 = 0", async () => {
    repo.findExportableNovelties.mockResolvedValue([fn3Novelty({ unit: "FIXED_ZERO" })]);
    const preview = await finnegansExportService.getPreview({ period: "2026-09", format: "XLS" });
    expect(preview.import!.rows[0]!.VALOR1).toBe("0");
    expect(preview.readiness.ready).toBe(true);
  });

  describe("advertencias (D7/D10/D11)", () => {
    beforeEach(() => {
      repo.findExportableNovelties.mockResolvedValue([twin("novelty-1"), twin("novelty-2")]);
    });

    it("la vista previa marca las filas idénticas sin eliminar ni fusionar ninguna", async () => {
      const preview = await finnegansExportService.getPreview({ period: "2026-09", format: "XLS" });
      expect(preview.import!.rows.map((row) => row.aviso)).toEqual(["FILA_IDENTICA", "FILA_IDENTICA"]);
      expect(preview.import!.warnings).toEqual({ total: 2, overlappingRanges: 0, sameDates: 0, identicalRows: 2 });
    });

    it("sin confirmación: 409 con el resumen, sin crear lote ni auditar", async () => {
      await expect(finnegansExportService.exportDefinitive(requestInput({ format: "XLS" }))).rejects.toMatchObject({
        statusCode: 409, code: "FINNEGANS_EXPORT_WARNINGS_CONFIRMATION_REQUIRED", details: { warnings: { total: 2, identicalRows: 2 } },
      });
      expect(batchRepo.createBatchWithItems).not.toHaveBeenCalled();
      expect(mockedRegister).not.toHaveBeenCalled();
    });

    it("confirmación de otro contenido (cambió entre la vista previa y la exportación): 409", async () => {
      const confirmed = (await finnegansExportService.getPreview({ period: "2026-09", format: "XLS" })).import!.confirmationFingerprint;
      repo.findExportableNovelties.mockResolvedValue([twin("novelty-1"), twin("novelty-2"), fn3Novelty({ id: "novelty-3", finnegansCode: "OTRA" })]);
      await expect(finnegansExportService.exportDefinitive(requestInput({ format: "XLS", confirmationFingerprint: confirmed }))).rejects.toMatchObject({ statusCode: 409, code: "FINNEGANS_EXPORT_CONTENT_CHANGED" });
      expect(batchRepo.createBatchWithItems).not.toHaveBeenCalled();
    });

    it("la confirmación de una fecha de aplicación distinta no sirve: el hash incluye la fecha", async () => {
      const confirmed = (await finnegansExportService.getPreview({ period: "2026-09", format: "XLS", applicationDate: "2026-09-15" })).import!.confirmationFingerprint;
      await expect(finnegansExportService.exportDefinitive(requestInput({ format: "XLS", confirmationFingerprint: confirmed }))).rejects.toMatchObject({ code: "FINNEGANS_EXPORT_CONTENT_CHANGED" });
    });

    it("con la confirmación del contenido vigente: exporta todas las filas y audita las advertencias confirmadas", async () => {
      const confirmed = (await finnegansExportService.getPreview({ period: "2026-09", format: "XLS" })).import!.confirmationFingerprint;
      const result = await finnegansExportService.exportDefinitive(requestInput({ format: "XLS", confirmationFingerprint: confirmed }), { userId: "user-1" });

      expect(batchRepo.createBatchWithItems.mock.calls[0]![0].items).toHaveLength(2);
      expect(result.import!.rows).toHaveLength(2);
      expect(mockedRegister).toHaveBeenCalledWith(expect.objectContaining({
        description: expect.stringContaining("Advertencias confirmadas: 2 filas idénticas"),
        after: expect.objectContaining({ layout: "FINNEGANS_IMPORT_V1", applicationDate: "2026-09-30", confirmedWarnings: { total: 2, overlappingRanges: 0, sameDates: 0, identicalRows: 2 } }),
      }));
    });
  });

  it("idempotencia: el reintento devuelve las filas de nueve columnas guardadas, sin recalcular", async () => {
    batchRepo.findByIdempotencyKey.mockResolvedValue(storedImportBatch() as never);
    const result = await finnegansExportService.exportDefinitive(requestInput({ format: "XLS", idempotencyKey: "idem-1" }));
    expect(result.import).toMatchObject({ applicationDate: "2026-09-30", rows: [expect.objectContaining({ LEGAJO: "00123", DESCRIPCION: "Reposo", aviso: null })] });
    expect(result.batch).toMatchObject({ layout: "FINNEGANS_IMPORT_V1", applicationDate: "2026-09-30" });
    expect(repo.findExportableNovelties).not.toHaveBeenCalled();
    expect(batchRepo.createBatchWithItems).not.toHaveBeenCalled();
  });

  it("historial: el detalle de un lote V1 trae el bloque de importación; uno histórico (LEGACY_V1), no", async () => {
    batchRepo.findByIdWithItems.mockResolvedValue(storedImportBatch() as never);
    expect((await finnegansExportService.getHistoryDetail("batch-1")).import).toMatchObject({ applicationDate: "2026-09-30" });
    batchRepo.findByIdWithItems.mockResolvedValue({ ...storedImportBatch(), layout: "LEGACY_V1", applicationDate: null, format: "XLSX" } as never);
    const legacy = await finnegansExportService.getHistoryDetail("batch-1");
    expect(legacy.import).toBeUndefined();
    expect(legacy.batch).toMatchObject({ layout: "LEGACY_V1", applicationDate: null });
  });

  it("un lote de otro layout nunca es 'igual' a la vista previa actual", async () => {
    repo.findExportableNovelties.mockResolvedValue([fn3Novelty()]);
    const xls = await finnegansExportService.getPreview({ period: "2026-09", format: "XLS" });
    batchRepo.findLatestForPeriod.mockResolvedValue(batchFixture({ hash: xls.hash }) as never);
    expect((await finnegansExportService.getPreview({ period: "2026-09", format: "XLS" })).lastExport).toMatchObject({ sameAsCurrent: false, layout: "LEGACY_V1" });
  });

  it("XLSX sigue con el layout histórico: sin bloque de importación, sin fecha de aplicación, sin descripción", async () => {
    repo.findExportableNovelties.mockResolvedValue([fn3Novelty({ includeDescription: true, observation: "Reposo" })]);
    const result = await finnegansExportService.exportDefinitive(requestInput({ format: "XLSX" }));
    const created = batchRepo.createBatchWithItems.mock.calls[0]![0];
    expect(created).toMatchObject({ layout: "LEGACY_V1", applicationDate: null });
    expect(result.import).toBeUndefined();
    expect(result.rows[0]).toMatchObject({ Legajo: "00123", "Valor 1": "1", "Fecha Aplicación": "05/09/2026" });
  });

  describe("cierres con configuración congelada", () => {
    const frozenType = (overrides: Record<string, unknown> = {}) => ({
      noveltyTypeId: "type-1", name: "Vacaciones", status: "ACTIVO", exportsToFinnegans: true,
      finnegansCode: "VAC", finnegansValueUnit: "UNIT", finnegansRequiresValidity: false, coverageMode: "NONE", ...overrides,
    });
    const snapshotWith = (type: Record<string, unknown>) => ({ finnegans: { model: "FINNEGANS_CONFIG_V1", types: [type] } });

    it("snapshot anterior a FN2: ignora la descripción y la estrategia vigentes (comportamiento histórico)", async () => {
      repo.findExportableNovelties.mockResolvedValue([fn3Novelty({ includeDescription: true, observation: "Reposo", unit: "FIXED_ZERO", periodStrategy: "MONTHLY_SPLIT" })]);
      repo.findClosuresForExport.mockResolvedValue(closed(snapshotWith(frozenType())));
      const preview = await finnegansExportService.getPreview({ period: "2026-09", format: "XLS" });
      expect(preview.import!.rows[0]).toMatchObject({ VALOR1: "1", DESCRIPCION: "" });
    });

    it("snapshot con la configuración FN3 congelada: la usa aunque el tipo vigente la haya quitado", async () => {
      repo.findExportableNovelties.mockResolvedValue([fn3Novelty({ observation: "Reposo" })]);
      repo.findClosuresForExport.mockResolvedValue(closed(snapshotWith(frozenType({ finnegansValueUnit: "FIXED_ZERO", finnegansIncludeDescription: true, finnegansPeriodStrategy: "START_MONTH" }))));
      const preview = await finnegansExportService.getPreview({ period: "2026-09", format: "XLS" });
      expect(preview.import!.rows[0]).toMatchObject({ VALOR1: "0", DESCRIPCION: "Reposo" });
    });
  });
});

// FN3 §14: correcciones de concurrencia previas a la revisión R2.
describe("finnegansExportService.exportDefinitive — FN3 §14 (concurrencia)", () => {
  const closed = (status = "CERRADO") => [{ employeeId: "employee-1", status, snapshot: null }] as never;

  beforeEach(() => {
    repo.findExportableNovelties.mockResolvedValue([novelty()]);
    repo.findClosuresForExport.mockResolvedValue(closed());
  });

  it("revalida dentro de la transacción: usuario con FOR SHARE, cierres con lock compartido y relectura del dataset con la transacción", async () => {
    await finnegansExportService.exportDefinitive(requestInput(), { userId: "user-1" });
    expect(fakeTx.$queryRaw).toHaveBeenCalledTimes(1);
    expect(String(fakeTx.$queryRaw.mock.calls[0]![0])).toContain("FOR SHARE");
    expect(fakeTx.$executeRaw).toHaveBeenCalledWith(expect.arrayContaining([expect.stringContaining("pg_advisory_xact_lock_shared")]), ["closure:employee-1:2026-09"]);
    expect(repo.findExportableNovelties).toHaveBeenLastCalledWith("2026-09", undefined, fakeTx);
    expect(repo.findClosuresForExport).toHaveBeenLastCalledWith(["employee-1"], "2026-09", fakeTx);
  });

  it("1. misma key ganada por un pedido simultáneo: devuelve ese lote sin auditar de nuevo", async () => {
    const winner = { ...batchFixture({ id: "batch-winner", idempotencyKey: "idem-1" }), items: [] };
    batchRepo.createBatchWithItems.mockResolvedValue(winner as never);
    const result = await finnegansExportService.exportDefinitive(requestInput({ idempotencyKey: "idem-1" }), { userId: "user-1" });
    expect(result.batch.id).toBe("batch-winner");
    expect(mockedRegister).not.toHaveBeenCalled();
  });

  it("2. un pedido que obtiene la versión 2 sin motivo (ambos empezaron como primera exportación) se rechaza sin auditar", async () => {
    batchRepo.hasAnyBatch.mockResolvedValue(false);
    batchRepo.createBatchWithItems.mockImplementation(runHooks(batchFixture({ version: 2, previousBatchId: "batch-1" })));
    await expect(finnegansExportService.exportDefinitive(requestInput())).rejects.toMatchObject({ statusCode: 400, code: "FINNEGANS_EXPORT_REASON_REQUIRED" });
    expect(mockedRegister).not.toHaveBeenCalled();
  });

  it("3a. el contenido cambió entre la validación y el bloqueo: 409 sin lote ni auditoría", async () => {
    repo.findExportableNovelties.mockResolvedValueOnce([novelty()]).mockResolvedValueOnce([novelty({ finnegansCode: "OTRO" })]);
    await expect(finnegansExportService.exportDefinitive(requestInput(), { userId: "user-1" })).rejects.toMatchObject({ statusCode: 409, code: "FINNEGANS_EXPORT_CONTENT_CHANGED" });
    expect(mockedRegister).not.toHaveBeenCalled();
  });

  it("3b. el contenido XLS confirmado cambió bajo el bloqueo (descripción): 409 aunque el hash confirmado coincidiera con la validación", async () => {
    const withObservation = (observation: string) => ({ ...novelty(), observation, noveltyType: { ...novelty().noveltyType, finnegansIncludeDescription: true, finnegansPeriodStrategy: null } }) as never;
    repo.findExportableNovelties.mockResolvedValue([withObservation("A")]);
    const confirmed = (await finnegansExportService.getPreview({ period: "2026-09", format: "XLS" })).import!.confirmationFingerprint;
    repo.findExportableNovelties.mockResolvedValueOnce([withObservation("A")]).mockResolvedValueOnce([withObservation("B")]);
    await expect(finnegansExportService.exportDefinitive(requestInput({ format: "XLS", confirmationFingerprint: confirmed }))).rejects.toMatchObject({ code: "FINNEGANS_EXPORT_CONTENT_CHANGED" });
  });

  it("3c. FN6, D16: el cierre se reabrió entre la validación y el bloqueo → vuelve la configuración vigente; con otro contenido, 409", async () => {
    // Congelado al cerrar: TB; vigente: VAC. Al reabrirse, la relectura usa la vigente.
    const frozen = { finnegans: { model: "FINNEGANS_CONFIG_V1", types: [{ noveltyTypeId: "type-1", name: "Vacaciones", status: "ACTIVO", exportsToFinnegans: true, finnegansCode: "TB", finnegansValueUnit: "UNIT", finnegansRequiresValidity: false, coverageMode: "NONE" }] } };
    repo.findClosuresForExport
      .mockResolvedValueOnce([{ employeeId: "employee-1", status: "CERRADO", snapshot: frozen }] as never)
      .mockResolvedValueOnce([{ employeeId: "employee-1", status: "ABIERTO", snapshot: frozen }] as never);
    await expect(finnegansExportService.exportDefinitive(requestInput())).rejects.toMatchObject({ statusCode: 409, code: "FINNEGANS_EXPORT_CONTENT_CHANGED" });
    expect(mockedRegister).not.toHaveBeenCalled();
  });

  it("3c. FN6, D15: reapertura sin cambio de configuración → exporta igual", async () => {
    repo.findClosuresForExport.mockResolvedValueOnce(closed()).mockResolvedValueOnce(closed("ABIERTO"));
    await expect(finnegansExportService.exportDefinitive(requestInput())).resolves.toMatchObject({ rows: [expect.objectContaining({ Novedad: "VAC" })] });
  });

  it.each([
    ["perdió el rol de RRHH", [{ role: "NIVEL_2_SUPERVISION", status: "ACTIVO" }]],
    ["quedó inactivo", [{ role: "NIVEL_1_RRHH", status: "INACTIVO" }]],
    ["ya no existe", []],
  ])("3d. el usuario %s antes del commit: 403", async (_label, rows) => {
    fakeTx.$queryRaw.mockResolvedValue(rows);
    await expect(finnegansExportService.exportDefinitive(requestInput(), { userId: "user-1" })).rejects.toMatchObject({ statusCode: 403, code: "FORBIDDEN" });
    expect(mockedRegister).not.toHaveBeenCalled();
  });
});

// FN3 §15: hallazgos de Codex Review 1/3.
describe("finnegansExportService.exportDefinitive — FN3 §15 (huella de confirmación, identidad, idempotencia)", () => {
  // Tipo DAYS sin vigencia: FECHADESDE/FECHAHASTA vacías, Valor 1 = quantityDays.
  const days = (id: string, from: string, to: string, quantity: string) =>
    ({ ...novelty({ id, fromDate: new Date(from), toDate: new Date(to), finnegansValueUnit: "DAYS", quantityDays: decimal(quantity) }), observation: null }) as never;
  const preview = () => finnegansExportService.getPreview({ period: "2026-09", format: "XLS" });

  beforeEach(() => {
    repo.findClosuresForExport.mockResolvedValue([{ employeeId: "employee-1", status: "CERRADO", snapshot: null }] as never);
  });

  it("rangos que pasan de separados a superpuestos sin cambiar las nueve columnas: la confirmación anterior no sirve", async () => {
    repo.findExportableNovelties.mockResolvedValue([days("a", "2026-09-05", "2026-09-06", "2"), days("b", "2026-09-10", "2026-09-12", "3")]);
    const before = await preview();
    expect(before.import!.warnings.total).toBe(0);

    repo.findExportableNovelties.mockResolvedValue([days("a", "2026-09-05", "2026-09-06", "2"), days("b", "2026-09-06", "2026-09-08", "3")]);
    const after = await preview();
    expect(after.import!.rows.map(({ aviso: _aviso, ...columns }) => columns)).toEqual(before.import!.rows.map(({ aviso: _aviso, ...columns }) => columns));
    expect(after.hash).toBe(before.hash);
    expect(after.import!.confirmationFingerprint).not.toBe(before.import!.confirmationFingerprint);

    await expect(finnegansExportService.exportDefinitive(requestInput({ format: "XLS", confirmationFingerprint: before.import!.confirmationFingerprint }))).rejects.toMatchObject({ statusCode: 409, code: "FINNEGANS_EXPORT_CONTENT_CHANGED" });
    expect(batchRepo.createBatchWithItems).not.toHaveBeenCalled();
  });

  it("cambio de categoría de advertencia con idéntico contenido exportable (mismas fechas → rango superpuesto)", async () => {
    repo.findExportableNovelties.mockResolvedValue([days("a", "2026-09-05", "2026-09-07", "2"), days("b", "2026-09-05", "2026-09-07", "3")]);
    const before = await preview();
    expect(before.import!.warnings).toMatchObject({ sameDates: 2 });

    repo.findExportableNovelties.mockResolvedValue([days("a", "2026-09-05", "2026-09-07", "2"), days("b", "2026-09-06", "2026-09-08", "3")]);
    const after = await preview();
    expect(after.import!.warnings).toMatchObject({ overlappingRanges: 2, sameDates: 0 });
    expect(after.hash).toBe(before.hash);
    await expect(finnegansExportService.exportDefinitive(requestInput({ format: "XLS", confirmationFingerprint: before.import!.confirmationFingerprint }))).rejects.toMatchObject({ code: "FINNEGANS_EXPORT_CONTENT_CHANGED" });
  });

  it.each(["XLS", "XLSX"] as const)("%s: una novedad reemplazada por otra con las mismas columnas bajo el bloqueo → 409, sin lote", async (format) => {
    repo.findExportableNovelties.mockResolvedValueOnce([novelty({ id: "original" })]).mockResolvedValueOnce([novelty({ id: "reemplazo" })]);
    await expect(finnegansExportService.exportDefinitive(requestInput({ format }))).rejects.toMatchObject({ statusCode: 409, code: "FINNEGANS_EXPORT_CONTENT_CHANGED" });
    expect(mockedRegister).not.toHaveBeenCalled();
  });

  it("se persisten y responden las filas releídas bajo el bloqueo, no las anteriores", async () => {
    const renamed = novelty();
    repo.findExportableNovelties
      .mockResolvedValueOnce([novelty()])
      .mockResolvedValueOnce([{ ...renamed, employee: { ...renamed.employee, firstName: "Ana María" } }] as never);
    const result = await finnegansExportService.exportDefinitive(requestInput({ format: "XLS" }));
    expect(persistedItems).toEqual([expect.objectContaining({ noveltyId: "novelty-1", employeeName: "Gomez, Ana María" })]);
    expect(result.rows[0]).toMatchObject({ employeeName: "Gomez, Ana María" });
  });

  it("misma key sin motivo: si el lote ya existe cuando se evalúa el motivo, devuelve ese lote en vez de 400", async () => {
    const winner = { ...batchFixture({ id: "batch-winner", idempotencyKey: "idem-1" }), items: [] };
    batchRepo.findByIdempotencyKey.mockResolvedValueOnce(null).mockResolvedValueOnce(winner as never);
    batchRepo.hasAnyBatch.mockResolvedValue(true);
    const result = await finnegansExportService.exportDefinitive(requestInput({ idempotencyKey: "idem-1" }));
    expect(result.batch.id).toBe("batch-winner");
    expect(repo.findExportableNovelties).not.toHaveBeenCalled();
    expect(mockedRegister).not.toHaveBeenCalled();
  });

  it("key distinta sin motivo con un lote ya existente: 400", async () => {
    batchRepo.hasAnyBatch.mockResolvedValue(true);
    await expect(finnegansExportService.exportDefinitive(requestInput({ idempotencyKey: "otra" }))).rejects.toMatchObject({ statusCode: 400, code: "FINNEGANS_EXPORT_REASON_REQUIRED" });
  });

  it.each([
    ["otro período", { period: "2026-10" }],
    ["otro formato", { format: "CSV" as const }],
    ["otra fecha de aplicación", { format: "XLS" as const, applicationDate: "2026-09-15" }],
    ["otro motivo", { reexportReason: "Motivo distinto" }],
  ])("una key reutilizada con %s es incompatible: 409, sin devolver el lote", async (_label, overrides) => {
    const stored = { ...batchFixture({ period: "2026-09", format: "XLSX", reason: null }), items: [] };
    batchRepo.findByIdempotencyKey.mockResolvedValue(stored as never);
    await expect(finnegansExportService.exportDefinitive(requestInput(overrides))).rejects.toMatchObject({ statusCode: 409, code: "FINNEGANS_EXPORT_IDEMPOTENCY_KEY_CONFLICT" });
  });

  it("la key del lote ganador en la carrera transaccional también se compara con el pedido", async () => {
    repo.findExportableNovelties.mockResolvedValue([novelty()]);
    batchRepo.createBatchWithItems.mockResolvedValue({ ...batchFixture({ format: "CSV" }), items: [] } as never);
    await expect(finnegansExportService.exportDefinitive(requestInput({ format: "XLSX" }))).rejects.toMatchObject({ code: "FINNEGANS_EXPORT_IDEMPOTENCY_KEY_CONFLICT" });
  });
});

// FN4 §20 (Codex Review 1/3 de FN4, P1): un lote XLS que no entra en una hoja
// BIFF8 se rechaza antes de crear el lote y de auditar; XLSX no tiene ese límite.
describe("finnegansExportService.exportDefinitive — límite de filas XLS", () => {
  const many = (count: number) => Array.from({ length: count }, (_value, index) => novelty({ id: `novelty-${index}` }));
  beforeEach(() => {
    repo.findClosuresForExport.mockResolvedValue([{ employeeId: "employee-1", status: "CERRADO", snapshot: null }]);
  });

  it.each([65_534, 65_535])("%i filas: pasa el límite (sigue a la confirmación de advertencias)", async (count) => {
    repo.findExportableNovelties.mockResolvedValue(many(count));
    await expect(finnegansExportService.exportDefinitive(requestInput({ format: "XLS" }))).rejects.toMatchObject({ code: "FINNEGANS_EXPORT_WARNINGS_CONFIRMATION_REQUIRED" });
  }, 60_000);

  it("65.536 filas: 422 FINNEGANS_EXPORT_XLS_ROW_LIMIT_EXCEEDED sin crear lote ni auditar", async () => {
    repo.findExportableNovelties.mockResolvedValue(many(65_536));
    await expect(finnegansExportService.exportDefinitive(requestInput({ format: "XLS" }))).rejects.toMatchObject({ statusCode: 422, code: "FINNEGANS_EXPORT_XLS_ROW_LIMIT_EXCEEDED" });
    expect(batchRepo.createBatchWithItems).not.toHaveBeenCalled();
    expect(mockedRegister).not.toHaveBeenCalled();
  }, 60_000);

  it("FN4 §21: una descripción más larga que una celda XLS da 422 sin crear lote ni auditar; XLSX no se ve afectado", async () => {
    const long = novelty({ id: "novelty-long" });
    long.observation = "x".repeat(4_111);
    long.noveltyType.finnegansIncludeDescription = true;
    repo.findExportableNovelties.mockResolvedValue([long]);
    await expect(finnegansExportService.exportDefinitive(requestInput({ format: "XLS" }))).rejects.toMatchObject({ statusCode: 422, code: "FINNEGANS_EXPORT_XLS_CELL_TOO_LONG" });
    expect(batchRepo.createBatchWithItems).not.toHaveBeenCalled();
    expect(mockedRegister).not.toHaveBeenCalled();
    await finnegansExportService.exportDefinitive(requestInput({ format: "XLSX", idempotencyKey: "idem-xlsx" }));
    expect(batchRepo.createBatchWithItems).toHaveBeenCalled();
  });

  it("XLSX histórico con 65.536 filas no se ve afectado", async () => {
    repo.findExportableNovelties.mockResolvedValue(many(65_536));
    await finnegansExportService.exportDefinitive(requestInput({ format: "XLSX" }));
    expect(batchRepo.createBatchWithItems).toHaveBeenCalled();
  }, 60_000);
});

// FN3 D14 (§18): el alcance (legajo filtrado o todo el período) es parte de la identidad del pedido.
describe("finnegansExportService.exportDefinitive — D14 (alcance en la idempotencia)", () => {
  const EMPLOYEE_A = "11111111-1111-4111-8111-111111111111";
  const EMPLOYEE_B = "22222222-2222-4222-8222-222222222222";
  const stored = (scopeEmployeeId: string | null) => ({ ...batchFixture({ id: "batch-stored", scopeEmployeeId }), items: [] }) as never;

  it("persiste el legajo filtrado; sin filtro guarda null", async () => {
    repo.findExportableNovelties.mockResolvedValue([novelty()]);
    repo.findClosuresForExport.mockResolvedValue([{ employeeId: "employee-1", status: "CERRADO", snapshot: null }]);
    await finnegansExportService.exportDefinitive(requestInput({ employeeId: EMPLOYEE_A, idempotencyKey: "idem-a" }));
    await finnegansExportService.exportDefinitive(requestInput({ idempotencyKey: "idem-all" }));
    expect(batchRepo.createBatchWithItems.mock.calls.map(([input]) => input.scopeEmployeeId)).toEqual([EMPLOYEE_A, null]);
  });

  it("misma key y mismo legajo: devuelve el lote guardado sin revalidar ni auditar", async () => {
    batchRepo.findByIdempotencyKey.mockResolvedValue(stored(EMPLOYEE_A));
    const result = await finnegansExportService.exportDefinitive(requestInput({ employeeId: EMPLOYEE_A }));
    expect(result.batch.id).toBe("batch-stored");
    expect(repo.findExportableNovelties).not.toHaveBeenCalled();
    expect(batchRepo.createBatchWithItems).not.toHaveBeenCalled();
    expect(mockedRegister).not.toHaveBeenCalled();
  });

  it.each([
    ["otro legajo", EMPLOYEE_A, EMPLOYEE_B],
    ["de un legajo a todo el período", EMPLOYEE_A, undefined],
    ["de todo el período a un legajo", null, EMPLOYEE_A],
  ])("misma key con %s: 409, sin devolver el lote ni crear otro", async (_label, storedScope, requested) => {
    batchRepo.findByIdempotencyKey.mockResolvedValue(stored(storedScope));
    await expect(finnegansExportService.exportDefinitive(requestInput({ employeeId: requested }))).rejects.toMatchObject({ statusCode: 409, code: "FINNEGANS_EXPORT_IDEMPOTENCY_KEY_CONFLICT" });
    expect(batchRepo.createBatchWithItems).not.toHaveBeenCalled();
  });

  it("lote histórico (alcance null, previo a D14): el reintento sin filtro lo sigue devolviendo", async () => {
    batchRepo.findByIdempotencyKey.mockResolvedValue({ ...batchFixture({ id: "batch-legacy" }), scopeEmployeeId: null, items: [] } as never);
    const result = await finnegansExportService.exportDefinitive(requestInput());
    expect(result.batch.id).toBe("batch-legacy");
  });

  it("la carrera transaccional por la misma key con otro alcance también responde 409", async () => {
    repo.findExportableNovelties.mockResolvedValue([novelty()]);
    repo.findClosuresForExport.mockResolvedValue([{ employeeId: "employee-1", status: "CERRADO", snapshot: null }]);
    batchRepo.createBatchWithItems.mockResolvedValue({ ...batchFixture({ scopeEmployeeId: EMPLOYEE_A }), items: [] } as never);
    await expect(finnegansExportService.exportDefinitive(requestInput({ employeeId: EMPLOYEE_B }))).rejects.toMatchObject({ code: "FINNEGANS_EXPORT_IDEMPOTENCY_KEY_CONFLICT" });
    expect(mockedRegister).not.toHaveBeenCalled();
  });
});

// FN3 §16 (Codex Review 2/3): creación, reintento e historial salen de las mismas filas persistidas.
describe("finnegansExportService — FN3 §16 (respuesta desde las filas persistidas)", () => {
  beforeEach(() => {
    repo.findClosuresForExport.mockResolvedValue([{ employeeId: "employee-1", status: "CERRADO", snapshot: null }] as never);
    repo.findExportableNovelties.mockResolvedValue([novelty({ fromDate: new Date("2026-09-05") })]);
  });

  const storedFrom = (format: "XLS" | "XLSX", applicationDate: Date | null) => {
    const items = batchRepo.createBatchWithItems.mock.calls[0]![0].items.map((item, index) => ({ id: `item-${index}`, batchId: "batch-1", createdAt: new Date(), additionalData: "", description: "", ...item }));
    return { ...batchFixture({ idempotencyKey: "idem-1" }), format, layout: format === "XLS" ? "FINNEGANS_IMPORT_V1" : "LEGACY_V1", applicationDate, items } as never;
  };

  it("XLS con fecha de aplicación distinta del inicio: la creación, el reintento y el historial devuelven las mismas filas", async () => {
    const first = await finnegansExportService.exportDefinitive(requestInput({ format: "XLS", applicationDate: "2026-09-20", idempotencyKey: "idem-1" }));
    expect(first.rows[0]).toMatchObject({ "Fecha Aplicación": "20/09/2026" });
    expect(first.import!.rows[0]).toMatchObject({ FECHAAPLICACION: "20/09/2026" });

    const stored = storedFrom("XLS", new Date("2026-09-20T00:00:00Z"));
    batchRepo.findByIdempotencyKey.mockResolvedValue(stored);
    batchRepo.findByIdWithItems.mockResolvedValue(stored);
    const retry = await finnegansExportService.exportDefinitive(requestInput({ format: "XLS", applicationDate: "2026-09-20", idempotencyKey: "idem-1" }));
    const detail = await finnegansExportService.getHistoryDetail("batch-1");

    expect(retry.rows).toEqual(first.rows);
    expect(detail.rows).toEqual(first.rows);
    const columns = (rows: Array<Record<string, unknown>>) => rows.map(({ aviso: _aviso, ...rest }) => rest);
    expect(columns(retry.import!.rows)).toEqual(columns(first.import!.rows));
    expect(columns(detail.import!.rows)).toEqual(columns(first.import!.rows));
  });

  it("XLSX conserva la fecha de inicio y también coincide entre creación, reintento e historial", async () => {
    const first = await finnegansExportService.exportDefinitive(requestInput({ format: "XLSX", idempotencyKey: "idem-1" }));
    expect(first.rows[0]).toMatchObject({ "Fecha Aplicación": "05/09/2026", sourceId: "novelty-1", employeeId: "employee-1", estado: "LISTO" });
    expect(first.import).toBeUndefined();
    const stored = storedFrom("XLSX", null);
    batchRepo.findByIdempotencyKey.mockResolvedValue(stored);
    batchRepo.findByIdWithItems.mockResolvedValue(stored);
    expect((await finnegansExportService.exportDefinitive(requestInput({ format: "XLSX", idempotencyKey: "idem-1" }))).rows).toEqual(first.rows);
    expect((await finnegansExportService.getHistoryDetail("batch-1")).rows).toEqual(first.rows);
  });
});

// FN6 (FINNEGANS_NOVELTIES_INTEGRATION_PLAN.md §24): la vista previa informa,
// por fila, si es exportable, si su rango sigue en curso y su situación frente a
// los archivos generados del período; además, lo exportado que ya no es candidato.
describe("finnegansExportService.getPreview — FN6 estado por novedad", () => {
  const exportedItem = (overrides: Record<string, unknown> = {}) => ({
    exportKey: "novelty-1", noveltyId: "novelty-1", employeeId: "employee-1", legajo: "100", employeeName: "Gomez, Ana", noveltyCode: "VAC", detail: "Vacaciones",
    costCenter: "", value1: "1", validFrom: "", validTo: "", additionalData: "", description: "",
    batchId: "batch-2", version: 2, layout: "LEGACY_V1", createdAt: new Date("2026-09-20T15:00:00.000Z"), createdByName: "RRHH Uno", fileCount: 2, ...overrides,
  });

  beforeEach(() => {
    repo.findClosuresForExport.mockResolvedValue([]);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("consulta el historial por novedad una sola vez, con el período y el legajo filtrado", async () => {
    repo.findExportableNovelties.mockResolvedValue([novelty()]);
    await finnegansExportService.getPreview({ period: "2026-09", employeeId: "employee-1" });
    expect(batchRepo.findLatestExportsByNovelty).toHaveBeenCalledTimes(1);
    expect(batchRepo.findLatestExportsByNovelty).toHaveBeenCalledWith("2026-09", "employee-1");
    expect(repo.findNoveltyStatuses).not.toHaveBeenCalled();
  });

  it("nueva, exportada y modificada; los lotes referenciados viajan una vez, con fecha y usuario", async () => {
    repo.findExportableNovelties.mockResolvedValue([novelty({ id: "novelty-1" }), novelty({ id: "novelty-2" }), novelty({ id: "novelty-3" })]);
    batchRepo.findLatestExportsByNovelty.mockResolvedValue([
      exportedItem(),
      exportedItem({ exportKey: "novelty-2", noveltyId: "novelty-2", value1: "2", fileCount: 1 }),
    ] as never);

    const preview = await finnegansExportService.getPreview({ period: "2026-09" });

    expect(preview.rows.map((row) => row.exportState)).toEqual([
      { status: "EXPORTED", fileCount: 2, lastBatchId: "batch-2" },
      { status: "MODIFIED", fileCount: 1, lastBatchId: "batch-2" },
      { status: "NEW", fileCount: 0, lastBatchId: null },
    ]);
    expect(preview.exportBatches).toEqual([{ id: "batch-2", version: 2, createdAt: "2026-09-20T15:00:00.000Z", createdByName: "RRHH Uno" }]);
    expect(preview.retired).toEqual([]);
  });

  it("fila bloqueada: no exportable y con sus motivos; las demás siguen exportables", async () => {
    repo.findExportableNovelties.mockResolvedValue([novelty({ id: "novelty-1", finnegansCode: null }), novelty({ id: "novelty-2" })]);
    const preview = await finnegansExportService.getPreview({ period: "2026-09" });
    expect(preview.rows.map(({ exportable, reasonCodes }) => ({ exportable, reasonCodes }))).toEqual([
      { exportable: false, reasonCodes: ["MISSING_LINK"] },
      { exportable: true, reasonCodes: [] },
    ]);
  });

  it("D17: el rango que termina hoy o después se marca en curso, sin bloquear", async () => {
    repo.findExportableNovelties.mockResolvedValue([novelty({ fromDate: new Date("2026-09-05"), toDate: new Date("2026-09-06") })]);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-09-06T12:00:00-03:00"));
    expect((await finnegansExportService.getPreview({ period: "2026-09" })).rows[0]).toMatchObject({ rangeInProgress: true, exportable: true });
    vi.setSystemTime(new Date("2026-09-07T00:30:00-03:00"));
    expect((await finnegansExportService.getPreview({ period: "2026-09" })).rows[0]).toMatchObject({ rangeInProgress: false });
  });

  it("conserva el historial de lo exportado que ya no es candidato: rechazada, eliminada, no aprobada o fuera de la exportación", async () => {
    repo.findExportableNovelties.mockResolvedValue([novelty({ id: "novelty-1" })]);
    batchRepo.findLatestExportsByNovelty.mockResolvedValue([
      exportedItem({ exportKey: "rej", noveltyId: "rej" }),
      exportedItem({ exportKey: "sin-novedad|x", noveltyId: null, batchId: "batch-1", version: 1, fileCount: 1 }),
      exportedItem({ exportKey: "pend", noveltyId: "pend" }),
      exportedItem({ exportKey: "moved", noveltyId: "moved" }),
    ] as never);
    repo.findNoveltyStatuses.mockResolvedValue([{ id: "rej", status: "RECHAZADO" }, { id: "pend", status: "PENDIENTE" }, { id: "moved", status: "APROBADO" }] as never);

    const preview = await finnegansExportService.getPreview({ period: "2026-09" });

    expect(repo.findNoveltyStatuses).toHaveBeenCalledTimes(1);
    expect(repo.findNoveltyStatuses).toHaveBeenCalledWith(["rej", "pend", "moved"]);
    expect(preview.retired.map(({ reason, sourceId, lastBatchId }) => ({ reason, sourceId, lastBatchId }))).toEqual([
      { reason: "REJECTED", sourceId: "rej", lastBatchId: "batch-2" },
      { reason: "DELETED", sourceId: undefined, lastBatchId: "batch-1" },
      { reason: "NOT_APPROVED", sourceId: "pend", lastBatchId: "batch-2" },
      { reason: "NO_LONGER_EXPORTED", sourceId: "moved", lastBatchId: "batch-2" },
    ]);
    expect(preview.rows[0]!.exportState.status).toBe("NEW");
    expect(preview.exportBatches.map((batch) => batch.id)).toEqual(["batch-2", "batch-1"]);
  });
});
