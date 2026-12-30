import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { finnegansExportRepository } from "./finnegansExport.repository";
import { finnegansExportBatchRepository } from "./finnegansExport.batch.repository";
import { finnegansExportService, toCsv } from "./finnegansExport.service";
import { auditService } from "../audit/audit.service";
import { computeSelectionHash } from "./finnegansExport.hash";
import type { PeriodExportedItem } from "./finnegansExport.batch.repository";
import type { FinnegansExportRequest } from "./finnegansExport.schemas";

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
    lockSelectedNovelties: vi.fn(),
    findUserAccess: vi.fn(),
  },
}));

vi.mock("./finnegansExport.batch.repository", () => ({
  finnegansExportBatchRepository: {
    findByIdempotencyKey: vi.fn(),
    createBatchWithItems: vi.fn(),
    lockPeriodExports: vi.fn(),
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
  selectionHash: string | null;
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
    selectionHash: overrides.selectionHash === undefined ? null : overrides.selectionHash,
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

// FN6 (§24, D18): la exportación es de una selección revisada. Por defecto se
// elige la novedad de ejemplo; la huella por defecto no es la de ninguna
// revisión (sirve para los rechazos previos a compararla).
const SELECTION = computeSelectionHash(["novelty-1"]);
const UNREVIEWED = "0".repeat(64);
type ExportOverrides = Partial<FinnegansExportRequest>;

function requestInput(overrides: ExportOverrides = {}): FinnegansExportRequest {
  return {
    period: overrides.period || "2026-09",
    format: overrides.format || ("XLSX" as const),
    noveltyIds: overrides.noveltyIds ?? ["novelty-1"],
    confirmationFingerprint: overrides.confirmationFingerprint ?? UNREVIEWED,
    applicationDate: overrides.applicationDate,
    reexportReason: overrides.reexportReason,
    acknowledgePreviouslyExported: overrides.acknowledgePreviouslyExported,
    idempotencyKey: overrides.idempotencyKey || "idem-1",
    employeeId: overrides.employeeId,
  };
}

function reviewOf(overrides: ExportOverrides = {}) {
  const input = requestInput(overrides);
  return finnegansExportService.reviewSelection({ period: input.period, format: input.format, ...(input.applicationDate ? { applicationDate: input.applicationDate } : {}), noveltyIds: input.noveltyIds });
}

/**
 * FN6: como el frontend — revisa la selección y exporta con su huella. Las
 * llamadas de la revisión no cuentan en las aserciones (se limpia el registro
 * de llamadas; los valores de los mocks se conservan).
 */
async function exportReviewed(overrides: ExportOverrides = {}, audit?: { userId: string }) {
  const review = await reviewOf(overrides);
  vi.clearAllMocks();
  return finnegansExportService.exportDefinitive(requestInput({ confirmationFingerprint: review.confirmationFingerprint, ...overrides }), audit);
}

/** FN6: lo que ve la transacción de la exportación (bajo bloqueo) frente a lo que ven la revisión y la validación previa. */
function underLock<T>(outside: T, inside: T) {
  // `never`: sirve de implementación para cualquier lectura mockeada del repositorio.
  return ((...args: unknown[]) => Promise.resolve(args.at(-1) === fakeTx ? inside : outside)) as never;
}

/** FN6: última inclusión de una novedad en un archivo del período. */
function exportedItem(overrides: Partial<PeriodExportedItem> = {}): PeriodExportedItem {
  return {
    exportKey: "novelty-1", noveltyId: "novelty-1", employeeId: "employee-1", legajo: "100", employeeName: "Gomez, Ana", noveltyCode: "VAC", detail: "Vacaciones",
    costCenter: "", value1: "1", validFrom: "", validTo: "", additionalData: "", description: "",
    batchId: "batch-1", version: 1, layout: "LEGACY_V1", createdAt: new Date("2026-09-16T12:00:00Z"), createdByName: "RRHH", fileCount: 1,
    ...overrides,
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
  repo.lockSelectedNovelties.mockResolvedValue(undefined);
  batchRepo.lockPeriodExports.mockResolvedValue(undefined);
  repo.findUserAccess.mockResolvedValue({ role: "NIVEL_1_RRHH", status: "ACTIVO" });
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

    const result = await exportReviewed({}, { userId: "user-1" });

    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]!.Novedad).toBe("VAC");
    expect(batchRepo.createBatchWithItems).toHaveBeenCalledTimes(1);
    expect(mockedRegister).toHaveBeenCalledWith(expect.objectContaining({ action: "EXPORT", entity: "FinnegansExport", entityId: "batch-1", userId: "user-1" }));
  });

  it("sin código Finnegans configurado: bloquea con FINNEGANS_EXPORT_NOT_READY e informa la novedad, sin crear batch (test M)", async () => {
    repo.findExportableNovelties.mockResolvedValue([novelty({ finnegansCode: null })]);
    repo.findClosuresForExport.mockResolvedValue([{ employeeId: "employee-1", status: "CERRADO", snapshot: null }]);

    await expect(finnegansExportService.exportDefinitive(requestInput())).rejects.toMatchObject({
      statusCode: 409,
      code: "FINNEGANS_EXPORT_NOT_READY",
      details: { noveltyIds: ["novelty-1"] },
    });
    expect(batchRepo.createBatchWithItems).not.toHaveBeenCalled();
    expect(mockedRegister).not.toHaveBeenCalled();
  });

  it("FN6, D15: una fila bloqueada fuera de la selección no impide exportar las demás", async () => {
    repo.findExportableNovelties.mockResolvedValue([novelty(), novelty({ id: "novelty-2", finnegansCode: null })]);

    const result = await exportReviewed({ noveltyIds: ["novelty-1"] });

    expect(result.rows).toEqual([expect.objectContaining({ sourceId: "novelty-1" })]);
    expect(batchRepo.createBatchWithItems.mock.calls[0]![0].items).toHaveLength(1);
  });

  it("FN6, D15: cierre ABIERTO ya no bloquea la exportación definitiva (antes test L)", async () => {
    repo.findExportableNovelties.mockResolvedValue([novelty()]);
    repo.findClosuresForExport.mockResolvedValue([{ employeeId: "employee-1", status: "ABIERTO", snapshot: null }]);

    const result = await exportReviewed();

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

    const result = await exportReviewed({ period: "2026-07" });

    expect(result.rows[0]!["Valor 1"]).toBe("4");
    expect(result.rows[0]!["Fecha desde"]).toBe("30/07/2026");
    expect(result.rows[0]!["Fecha hasta"]).toBe("02/08/2026");
  });
});

describe("finnegansExportService.exportDefinitive — versionado (tests A/B/D)", () => {
  beforeEach(() => {
    repo.findExportableNovelties.mockResolvedValue([novelty()]);
    repo.findClosuresForExport.mockResolvedValue([{ employeeId: "employee-1", status: "CERRADO", snapshot: null }]);
  });

  it("A. primera exportación de un período: crea v1, todas nuevas", async () => {
    batchRepo.createBatchWithItems.mockImplementation(runHooks(batchFixture({ version: 1, previousBatchId: null })));

    const result = await exportReviewed();

    expect(result.batch.version).toBe(1);
    expect(result.batch.isReexport).toBe(false);
    expect(result.batch.composition).toEqual({ new: 1, reexportedUnchanged: 0, reexportedModified: 0 });
  });

  it("B. la misma novedad en un segundo archivo (con confirmación y motivo): v2, reexportada sin cambios", async () => {
    batchRepo.findLatestExportsByNovelty.mockResolvedValue([exportedItem()]);
    batchRepo.createBatchWithItems.mockImplementation(runHooks(batchFixture({ version: 2, previousBatchId: "batch-1", reason: "Se corrigió una licencia" })));

    const result = await exportReviewed({ reexportReason: "Se corrigió una licencia", acknowledgePreviouslyExported: true, idempotencyKey: "idem-2" });

    expect(result.batch.version).toBe(2);
    expect(result.batch.isReexport).toBe(true);
    expect(result.batch.reason).toBe("Se corrigió una licencia");
    expect(result.batch.composition).toEqual({ new: 0, reexportedUnchanged: 1, reexportedModified: 0 });
  });

  it("D. previousBatchId lo resuelve el repositorio: el service no lo calcula", async () => {
    await exportReviewed();

    expect(batchRepo.createBatchWithItems.mock.calls[0]![0]).toMatchObject({ period: "2026-09" });
    expect(batchRepo.createBatchWithItems.mock.calls[0]![0]).not.toHaveProperty("previousBatchId");
  });
});

// FN6 (§24): confirmación y motivo sólo cuando la selección repite novedades ya
// incluidas en archivos del período (reemplaza la regla por lote de 15L.4 §10).
describe("finnegansExportService.exportDefinitive — FN6 reexportación por novedad", () => {
  beforeEach(() => {
    repo.findExportableNovelties.mockResolvedValue([novelty(), novelty({ id: "novelty-2" })]);
    repo.findClosuresForExport.mockResolvedValue([{ employeeId: "employee-1", status: "CERRADO", snapshot: null }]);
  });

  it("novedades nuevas en un período con archivos anteriores: no exige motivo ni confirmación", async () => {
    batchRepo.findLatestForPeriod.mockResolvedValue(batchFixture({ version: 3 }) as never);
    batchRepo.createBatchWithItems.mockImplementation(runHooks(batchFixture({ version: 4, previousBatchId: "batch-3" })));

    const result = await exportReviewed({ noveltyIds: ["novelty-1", "novelty-2"] });

    expect(batchRepo.createBatchWithItems.mock.calls[0]![0]).toMatchObject({ reason: null });
    expect(result.batch.composition).toEqual({ new: 2, reexportedUnchanged: 0, reexportedModified: 0 });
  });

  it("con una novedad ya exportada y sin confirmar: 409 REEXPORT_CONFIRMATION_REQUIRED con el desglose, sin crear lote", async () => {
    batchRepo.findLatestExportsByNovelty.mockResolvedValue([exportedItem()]);

    await expect(exportReviewed({ noveltyIds: ["novelty-1", "novelty-2"], reexportReason: "Corrección de licencia" })).rejects.toMatchObject({
      statusCode: 409,
      code: "FINNEGANS_EXPORT_REEXPORT_CONFIRMATION_REQUIRED",
      details: { composition: { new: 1, reexportedUnchanged: 1, reexportedModified: 0 } },
    });
    expect(batchRepo.createBatchWithItems).not.toHaveBeenCalled();
  });

  it("confirmada pero sin motivo: 400 FINNEGANS_EXPORT_REASON_REQUIRED, sin crear lote", async () => {
    batchRepo.findLatestExportsByNovelty.mockResolvedValue([exportedItem({ value1: "9" })]);

    await expect(exportReviewed({ acknowledgePreviouslyExported: true })).rejects.toMatchObject({ statusCode: 400, code: "FINNEGANS_EXPORT_REASON_REQUIRED" });
    expect(batchRepo.createBatchWithItems).not.toHaveBeenCalled();
  });

  it("confirmada y con motivo: exporta y guarda el motivo; la composición distingue la reexportada con cambios", async () => {
    batchRepo.findLatestExportsByNovelty.mockResolvedValue([exportedItem({ value1: "9" })]);

    const result = await exportReviewed({ noveltyIds: ["novelty-1", "novelty-2"], acknowledgePreviouslyExported: true, reexportReason: "Corrección de licencia" }, { userId: "user-1" });

    expect(batchRepo.createBatchWithItems.mock.calls[0]![0]).toMatchObject({ reason: "Corrección de licencia" });
    expect(result.batch.composition).toEqual({ new: 1, reexportedUnchanged: 0, reexportedModified: 1 });
    expect(mockedRegister).toHaveBeenCalledWith(expect.objectContaining({
      description: expect.stringContaining("con 2 novedades (1 nueva, 1 reexportada con cambios)"),
      after: expect.objectContaining({ selectionHash: computeSelectionHash(["novelty-1", "novelty-2"]), composition: { new: 1, reexportedUnchanged: 0, reexportedModified: 1 } }),
    }));
    expect(mockedRegister.mock.calls[0]![0].description).toContain("Motivo: Corrección de licencia");
  });

  it("la regla sale del estado de exportación, no del pedido: un motivo voluntario en una selección nueva se guarda", async () => {
    await exportReviewed({ reexportReason: "Envío parcial" });
    expect(batchRepo.createBatchWithItems.mock.calls[0]![0]).toMatchObject({ reason: "Envío parcial" });
  });
});

describe("finnegansExportService.exportDefinitive — snapshot (test E)", () => {
  it("el snapshot persistido usa exactamente los valores exportados, no ids técnicos como contenido", async () => {
    repo.findExportableNovelties.mockResolvedValue([
      novelty({ legajo: "100", legajoFinnegans: "00042", finnegansRequiresValidity: true, fromDate: new Date("2026-09-05"), toDate: new Date("2026-09-10") }),
    ]);
    repo.findClosuresForExport.mockResolvedValue([{ employeeId: "employee-1", status: "CERRADO", snapshot: null }]);

    await exportReviewed();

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

    await exportReviewed();

    const call = batchRepo.createBatchWithItems.mock.calls[0]![0];
    expect(call.hash).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("finnegansExportService.exportDefinitive — idempotencia (tests J/K)", () => {
  it("J. mismo idempotencyKey y misma selección: devuelve el batch existente reconstruido desde el snapshot, sin revalidar ni crear otra versión", async () => {
    batchRepo.findByIdempotencyKey.mockResolvedValue({
      ...batchFixture({ version: 1, selectionHash: SELECTION }),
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
    expect(result.batch.composition).toEqual({ new: 1, reexportedUnchanged: 0, reexportedModified: 0 });
    expect(repo.findExportableNovelties).not.toHaveBeenCalled();
    expect(batchRepo.findLatestExportsByNovelty).not.toHaveBeenCalled();
    expect(batchRepo.createBatchWithItems).not.toHaveBeenCalled();
    expect(mockedRegister).not.toHaveBeenCalled();
  });

  it("K. una nueva exportación (idempotencyKey distinta) sí crea una versión nueva", async () => {
    repo.findExportableNovelties.mockResolvedValue([novelty()]);
    repo.findClosuresForExport.mockResolvedValue([{ employeeId: "employee-1", status: "CERRADO", snapshot: null }]);

    await exportReviewed({ idempotencyKey: "idem-nueva" });

    expect(batchRepo.createBatchWithItems.mock.calls[0]![0]).toMatchObject({ idempotencyKey: "idem-nueva", selectionHash: SELECTION });
  });
});

describe("finnegansExportService.exportDefinitive — formato (tests O/P)", () => {
  it.each(["CSV", "XLSX"] as const)("%s se guarda en el batch", async (format) => {
    repo.findExportableNovelties.mockResolvedValue([novelty()]);
    repo.findClosuresForExport.mockResolvedValue([{ employeeId: "employee-1", status: "CERRADO", snapshot: null }]);

    await exportReviewed({ format });

    expect(batchRepo.createBatchWithItems.mock.calls[0]![0]).toMatchObject({ format });
  });
});

describe("finnegansExportService.getHistory — orden, diff y composición por versión (test Q / §33 / D19)", () => {
  it("Q. devuelve los batches en el mismo orden que entrega el repositorio (version desc, ya ordenado ahí)", async () => {
    batchRepo.findManyForPeriodWithItems.mockResolvedValue([
      { ...batchFixture({ id: "batch-3", version: 3, previousBatchId: "batch-2" }), items: [] },
      { ...batchFixture({ id: "batch-2", version: 2, previousBatchId: "batch-1" }), items: [] },
      { ...batchFixture({ id: "batch-1", version: 1, previousBatchId: null }), items: [] },
    ]);

    const result = await finnegansExportService.getHistory({ period: "2026-09" });

    expect(result.batches.map((batch) => batch.version)).toEqual([3, 2, 1]);
    expect(result.batches[0]!.composition).toEqual({ new: 0, reexportedUnchanged: 0, reexportedModified: 0 });
  });

  it("cada versión trae el diff contra su anterior y su composición, resueltos sin consultas extra por versión", async () => {
    const itemV1 = { id: "item-1", batchId: "batch-1", noveltyId: "novelty-1", employeeId: "employee-1", legajo: "100", employeeName: "Gomez, Ana", noveltyCode: "VAC", detail: "Vacaciones", costCenter: "", value1: "1", applicationDate: "05/09/2026", validFrom: "", validTo: "", additionalData: "", description: "", createdAt: new Date() };
    const itemV2 = { ...itemV1, value1: "2" };
    // Otro código: el diff histórico empareja por legajo, código y fecha si falta la novedad.
    const otherV2 = { ...itemV1, id: "item-3", noveltyId: "novelty-2", noveltyCode: "LIC" };
    batchRepo.findManyForPeriodWithItems.mockResolvedValue([
      { ...batchFixture({ id: "batch-2", version: 2, previousBatchId: "batch-1" }), items: [itemV2, otherV2] },
      { ...batchFixture({ id: "batch-1", version: 1, previousBatchId: null }), items: [itemV1] },
    ]);

    const result = await finnegansExportService.getHistory({ period: "2026-09" });

    expect(result.batches[0]).toMatchObject({ version: 2, diff: { added: 1, removed: 0, modified: 1 }, composition: { new: 1, reexportedUnchanged: 0, reexportedModified: 1 } });
    expect(result.batches[1]).toMatchObject({ version: 1, diff: null, composition: { new: 1, reexportedUnchanged: 0, reexportedModified: 0 } });
    expect(batchRepo.findByIdWithItems).not.toHaveBeenCalled();
    expect(batchRepo.findLatestExportsByNovelty).not.toHaveBeenCalled();
  });
});

describe("finnegansExportService.getHistoryDetail — detalle (test R)", () => {
  it("R. muestra el snapshot, el diff contra el anterior y la composición frente a los lotes anteriores (una consulta acotada)", async () => {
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
    batchRepo.findLatestExportsByNovelty.mockResolvedValue([exportedItem({ value1: "1" })]);

    const result = await finnegansExportService.getHistoryDetail("batch-2");

    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]!["Valor 1"]).toBe("2");
    expect(result.diff).toEqual({ added: 0, removed: 0, modified: 1 });
    expect(result.composition).toEqual({ new: 0, reexportedUnchanged: 0, reexportedModified: 1 });
    expect(batchRepo.findLatestExportsByNovelty).toHaveBeenCalledWith("2026-09", { noveltyIds: ["novelty-1"], includeUnlinked: false, beforeVersion: 2 });
  });

  it("batch inexistente: 404 FINNEGANS_EXPORT_BATCH_NOT_FOUND", async () => {
    batchRepo.findByIdWithItems.mockResolvedValue(null);
    await expect(finnegansExportService.getHistoryDetail("no-existe")).rejects.toMatchObject({ statusCode: 404, code: "FINNEGANS_EXPORT_BATCH_NOT_FOUND" });
  });
});

describe("finnegansExportService — sin UUIDs en mensajes visibles (test S)", () => {
  const uuidPattern = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
  const NOVELTY_UUID = "0b8f6a3e-2c1d-4e5f-8a9b-1c2d3e4f5a6b";

  it("los mensajes de confirmación, motivo y selección no exportable no contienen ids", async () => {
    repo.findExportableNovelties.mockResolvedValue([novelty({ id: NOVELTY_UUID })]);
    repo.findClosuresForExport.mockResolvedValue([{ employeeId: "employee-1", status: "CERRADO", snapshot: null }]);
    batchRepo.findLatestExportsByNovelty.mockResolvedValue([exportedItem({ exportKey: NOVELTY_UUID, noveltyId: NOVELTY_UUID })]);
    const messages: string[] = [];
    for (const attempt of [
      () => exportReviewed({ noveltyIds: [NOVELTY_UUID] }),
      () => exportReviewed({ noveltyIds: [NOVELTY_UUID], acknowledgePreviouslyExported: true }),
      () => finnegansExportService.exportDefinitive(requestInput({ noveltyIds: [NOVELTY_UUID, "7c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f"] })),
    ]) {
      await attempt().then(() => expect.unreachable(), (error: Error) => messages.push(error.message));
    }
    expect(messages).toHaveLength(3);
    for (const message of messages) expect(message).not.toMatch(uuidPattern);
  });

  it("FN6: más candidatas que el límite → 422 explícito (nunca un recorte silencioso), sin ids en el mensaje", async () => {
    limits.candidates = 2;
    repo.findExportableNovelties.mockResolvedValue([novelty({ id: "n-1" }), novelty({ id: "n-2" }), novelty({ id: "n-3" })]);
    repo.findClosuresForExport.mockResolvedValue([]);
    const expected = { statusCode: 422, code: "FINNEGANS_EXPORT_TOO_MANY_CANDIDATES", details: { limit: 2 } };
    await expect(finnegansExportService.getPreview({ period: "2026-09" })).rejects.toMatchObject(expected);
    await expect(finnegansExportService.exportDefinitive(requestInput({ noveltyIds: ["n-1", "n-2", "n-3"] }))).rejects.toMatchObject(expected);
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
    const first = await exportReviewed({ idempotencyKey: "idem-v1" });
    // FN3 §14: la exportación lee el dataset dos veces (validación y relectura bajo bloqueo).
    const readsByFirstExport = repo.findExportableNovelties.mock.calls.length;
    const storedItems = batchRepo.createBatchWithItems.mock.calls[0]![0].items;
    const stored = { ...batchFixture({ idempotencyKey: "idem-v1", rowCount: storedItems.length, selectionHash: SELECTION }), items: storedItems.map((item, index) => ({ id: `item-${index}`, batchId: "batch-1", createdAt: new Date(), ...item })) };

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

    const result = await exportReviewed();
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
    ...batchFixture({ format: "XLSX", selectionHash: SELECTION }),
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
    await expect(finnegansExportService.reviewSelection({ period: "2026-09", format: "XLS", applicationDate: "2026-11-01", noveltyIds: ["novelty-1"] })).rejects.toMatchObject({ statusCode: 400, code: "FINNEGANS_EXPORT_APPLICATION_DATE_OUT_OF_RANGE" });
    expect(batchRepo.findByIdempotencyKey).not.toHaveBeenCalled();
    expect(repo.findExportableNovelties).not.toHaveBeenCalled();
    expect(batchRepo.createBatchWithItems).not.toHaveBeenCalled();
  });

  it("definitiva XLS: persiste layout, fecha de aplicación, descripción y dato adicional, con el mismo hash que la vista previa", async () => {
    repo.findExportableNovelties.mockResolvedValue([fn3Novelty({ includeDescription: true, observation: "  Reposo\n  médico " })]);
    const preview = await finnegansExportService.getPreview({ period: "2026-09", format: "XLS" });
    expect(preview.import).not.toHaveProperty("confirmationFingerprint");
    const result = await exportReviewed({ format: "XLS" }, { userId: "user-1" });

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

    const both = { format: "XLS" as const, noveltyIds: ["novelty-1", "novelty-2"] };

    it("FN6: la revisión informa las advertencias del archivo y el aviso de cada fila que se exportará", async () => {
      const review = await reviewOf(both);
      expect(review.import!.warnings).toEqual({ total: 2, overlappingRanges: 0, sameDates: 0, identicalRows: 2 });
      expect(review.import!.rows.map((row) => [row.sourceId, row.aviso])).toEqual([["novelty-1", "FILA_IDENTICA"], ["novelty-2", "FILA_IDENTICA"]]);
      // Las advertencias son del archivo: una sola fila elegida no tiene gemela.
      expect((await reviewOf({ format: "XLS" })).import!.warnings).toMatchObject({ total: 0 });
    });

    it("sin la huella de la revisión: 409, sin crear lote ni auditar", async () => {
      await expect(finnegansExportService.exportDefinitive(requestInput(both))).rejects.toMatchObject({ statusCode: 409, code: "FINNEGANS_EXPORT_CONTENT_CHANGED" });
      expect(batchRepo.createBatchWithItems).not.toHaveBeenCalled();
      expect(mockedRegister).not.toHaveBeenCalled();
    });

    it("confirmación de otro contenido (cambió entre la revisión y la exportación): 409", async () => {
      const confirmed = (await reviewOf(both)).confirmationFingerprint;
      repo.findExportableNovelties.mockResolvedValue([twin("novelty-1"), fn3Novelty({ id: "novelty-2", finnegansCode: "OTRA" })]);
      await expect(finnegansExportService.exportDefinitive(requestInput({ ...both, confirmationFingerprint: confirmed }))).rejects.toMatchObject({ statusCode: 409, code: "FINNEGANS_EXPORT_CONTENT_CHANGED" });
      expect(batchRepo.createBatchWithItems).not.toHaveBeenCalled();
    });

    it("la confirmación de una fecha de aplicación distinta no sirve: la huella incluye la fecha", async () => {
      const confirmed = (await reviewOf({ ...both, applicationDate: "2026-09-15" })).confirmationFingerprint;
      await expect(finnegansExportService.exportDefinitive(requestInput({ ...both, confirmationFingerprint: confirmed }))).rejects.toMatchObject({ code: "FINNEGANS_EXPORT_CONTENT_CHANGED" });
    });

    it("con la huella de la revisión vigente: exporta todas las filas y audita las advertencias confirmadas", async () => {
      const result = await exportReviewed(both, { userId: "user-1" });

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
    const result = await exportReviewed({ format: "XLSX" });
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

// FN3 §14 + FN6: revalidación bajo bloqueo de la selección.
describe("finnegansExportService.exportDefinitive — FN3 §14 / FN6 (concurrencia)", () => {
  const closed = (status = "CERRADO") => [{ employeeId: "employee-1", status, snapshot: null }] as never;

  beforeEach(() => {
    repo.findExportableNovelties.mockResolvedValue([novelty()]);
    repo.findClosuresForExport.mockResolvedValue(closed());
  });

  it("revalida dentro de la transacción, en orden: usuario FOR SHARE → lock del período → cierres → novedades y tipos → relectura de la selección", async () => {
    await exportReviewed({}, { userId: "user-1" });
    expect(repo.findUserAccess).toHaveBeenCalledTimes(1);
    expect(repo.findUserAccess).toHaveBeenCalledWith("user-1", { lock: true }, fakeTx);
    expect(batchRepo.lockPeriodExports).toHaveBeenCalledWith(fakeTx, "2026-09");
    expect(fakeTx.$executeRaw).toHaveBeenCalledWith(expect.arrayContaining([expect.stringContaining("pg_advisory_xact_lock_shared")]), ["closure:employee-1:2026-09"]);
    expect(repo.lockSelectedNovelties).toHaveBeenCalledWith(fakeTx, ["novelty-1"]);
    expect(repo.findExportableNovelties).toHaveBeenLastCalledWith("2026-09", { noveltyIds: ["novelty-1"] }, fakeTx);
    expect(batchRepo.findLatestExportsByNovelty).toHaveBeenLastCalledWith("2026-09", { noveltyIds: ["novelty-1"] }, fakeTx);
    expect(repo.findClosuresForExport).toHaveBeenLastCalledWith(["employee-1"], "2026-09", fakeTx);
    const order = [
      repo.findUserAccess.mock.invocationCallOrder[0]!,
      batchRepo.lockPeriodExports.mock.invocationCallOrder[0]!,
      fakeTx.$executeRaw.mock.invocationCallOrder[0]!,
      repo.lockSelectedNovelties.mock.invocationCallOrder[0]!,
      repo.findExportableNovelties.mock.invocationCallOrder.at(-1)!,
    ];
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it("1. misma key ganada por un pedido simultáneo: devuelve ese lote sin auditar de nuevo", async () => {
    const winner = { ...batchFixture({ id: "batch-winner", idempotencyKey: "idem-1", selectionHash: SELECTION }), items: [] };
    batchRepo.createBatchWithItems.mockResolvedValue(winner as never);
    const result = await exportReviewed({ idempotencyKey: "idem-1" }, { userId: "user-1" });
    expect(result.batch.id).toBe("batch-winner");
    expect(mockedRegister).not.toHaveBeenCalled();
  });

  it("2. una selección de novedades nuevas que obtiene la versión 2 no exige motivo (otros archivos no cuentan)", async () => {
    batchRepo.createBatchWithItems.mockImplementation(runHooks(batchFixture({ version: 2, previousBatchId: "batch-1" })));
    await expect(exportReviewed({}, { userId: "user-1" })).resolves.toMatchObject({ batch: { version: 2, composition: { new: 1 } } });
    expect(mockedRegister).toHaveBeenCalledWith(expect.objectContaining({ description: expect.stringContaining("versión 2, con 1 novedad (1 nueva)") }));
  });

  it("3a. el contenido cambió entre la validación y el bloqueo: 409 sin lote ni auditoría", async () => {
    repo.findExportableNovelties.mockImplementation(underLock([novelty()], [novelty({ finnegansCode: "OTRO" })]));
    await expect(exportReviewed({}, { userId: "user-1" })).rejects.toMatchObject({ statusCode: 409, code: "FINNEGANS_EXPORT_CONTENT_CHANGED" });
    expect(mockedRegister).not.toHaveBeenCalled();
  });

  it("3b. el contenido XLS cambió bajo el bloqueo (descripción): 409 aunque la huella coincidiera con la validación", async () => {
    const withObservation = (observation: string) => ({ ...novelty(), observation, noveltyType: { ...novelty().noveltyType, finnegansIncludeDescription: true, finnegansPeriodStrategy: null } }) as never;
    repo.findExportableNovelties.mockImplementation(underLock([withObservation("A")], [withObservation("B")]));
    await expect(exportReviewed({ format: "XLS" })).rejects.toMatchObject({ code: "FINNEGANS_EXPORT_CONTENT_CHANGED" });
  });

  it("3c. FN6, D16: el cierre se reabrió entre la validación y el bloqueo → vuelve la configuración vigente; con otro contenido, 409", async () => {
    // Congelado al cerrar: TB; vigente: VAC. Al reabrirse, la relectura usa la vigente.
    const frozen = { finnegans: { model: "FINNEGANS_CONFIG_V1", types: [{ noveltyTypeId: "type-1", name: "Vacaciones", status: "ACTIVO", exportsToFinnegans: true, finnegansCode: "TB", finnegansValueUnit: "UNIT", finnegansRequiresValidity: false, coverageMode: "NONE" }] } };
    repo.findClosuresForExport.mockImplementation(underLock([{ employeeId: "employee-1", status: "CERRADO", snapshot: frozen }], [{ employeeId: "employee-1", status: "ABIERTO", snapshot: frozen }]));
    await expect(exportReviewed()).rejects.toMatchObject({ statusCode: 409, code: "FINNEGANS_EXPORT_CONTENT_CHANGED" });
    expect(mockedRegister).not.toHaveBeenCalled();
  });

  it("3c. FN6, D15: reapertura sin cambio de configuración → exporta igual", async () => {
    repo.findClosuresForExport.mockImplementation(underLock(closed(), closed("ABIERTO")));
    await expect(exportReviewed()).resolves.toMatchObject({ rows: [expect.objectContaining({ Novedad: "VAC" })] });
  });

  it.each([
    ["perdió el rol de RRHH", { role: "NIVEL_2_SUPERVISION", status: "ACTIVO" }],
    ["quedó inactivo", { role: "NIVEL_1_RRHH", status: "INACTIVO" }],
    ["ya no existe", null],
  ])("3d. el usuario %s antes del commit: 403", async (_label, user) => {
    repo.findUserAccess.mockResolvedValue(user);
    await expect(exportReviewed({}, { userId: "user-1" })).rejects.toMatchObject({ statusCode: 403, code: "FORBIDDEN" });
    expect(mockedRegister).not.toHaveBeenCalled();
  });

  it("4. otra exportación incluyó la novedad después de la revisión: 409, sin lote (se vuelve a revisar y aparece como reexportación)", async () => {
    batchRepo.findLatestExportsByNovelty.mockImplementation(underLock([], [exportedItem({ batchId: "batch-otro" })]));
    await expect(exportReviewed({}, { userId: "user-1" })).rejects.toMatchObject({ statusCode: 409, code: "FINNEGANS_EXPORT_CONTENT_CHANGED" });
    expect(mockedRegister).not.toHaveBeenCalled();

    batchRepo.findLatestExportsByNovelty.mockResolvedValue([exportedItem({ batchId: "batch-otro" })]);
    expect(await reviewOf()).toMatchObject({ requiresReexportConfirmation: true, composition: { reexportedUnchanged: 1 } });
  });

  it.each([
    ["se rechazó o eliminó", []],
    ["pasó a otro tipo que no exporta", [{ ...novelty(), noveltyType: { ...novelty().noveltyType, exportsToFinnegans: false } }]],
  ])("5. la novedad %s antes del bloqueo: 409 CONTENT_CHANGED, sin lote", async (_label, inside) => {
    repo.findExportableNovelties.mockImplementation(underLock([novelty()], inside));
    await expect(exportReviewed()).rejects.toMatchObject({ statusCode: 409, code: "FINNEGANS_EXPORT_CONTENT_CHANGED" });
    expect(mockedRegister).not.toHaveBeenCalled();
  });

  it("6. misma key: si el lote ya existe cuando la revalidación falla, devuelve ese lote en vez de 409", async () => {
    const review = await reviewOf();
    const winner = { ...batchFixture({ id: "batch-winner", idempotencyKey: "idem-1", selectionHash: SELECTION }), items: [] };
    batchRepo.findLatestExportsByNovelty.mockImplementation(underLock([], [exportedItem({ batchId: "batch-winner" })]));
    batchRepo.findByIdempotencyKey.mockResolvedValueOnce(null).mockResolvedValueOnce(winner as never);
    const result = await finnegansExportService.exportDefinitive(requestInput({ confirmationFingerprint: review.confirmationFingerprint }), { userId: "user-1" });
    expect(result.batch.id).toBe("batch-winner");
    expect(mockedRegister).not.toHaveBeenCalled();
  });
});

// FN3 §15 + FN6: la huella de la revisión fija identidad, rangos, avisos y estado de exportación.
describe("finnegansExportService.exportDefinitive — FN3 §15 / FN6 (huella de la revisión, identidad, idempotencia)", () => {
  // Tipo DAYS sin vigencia: FECHADESDE/FECHAHASTA vacías, Valor 1 = quantityDays.
  const days = (id: string, from: string, to: string, quantity: string) =>
    ({ ...novelty({ id, fromDate: new Date(from), toDate: new Date(to), finnegansValueUnit: "DAYS", quantityDays: decimal(quantity) }), observation: null }) as never;
  const preview = () => finnegansExportService.getPreview({ period: "2026-09", format: "XLS" });
  const pair = { format: "XLS" as const, noveltyIds: ["a", "b"] };

  beforeEach(() => {
    repo.findClosuresForExport.mockResolvedValue([{ employeeId: "employee-1", status: "CERRADO", snapshot: null }] as never);
  });

  it("rangos que pasan de separados a superpuestos sin cambiar las nueve columnas: la revisión anterior no sirve", async () => {
    repo.findExportableNovelties.mockResolvedValue([days("a", "2026-09-05", "2026-09-06", "2"), days("b", "2026-09-10", "2026-09-12", "3")]);
    const before = await preview();
    const reviewedBefore = await reviewOf(pair);
    expect(reviewedBefore.import!.warnings.total).toBe(0);

    repo.findExportableNovelties.mockResolvedValue([days("a", "2026-09-05", "2026-09-06", "2"), days("b", "2026-09-06", "2026-09-08", "3")]);
    const after = await preview();
    expect(after.import!.rows.map(({ aviso: _aviso, ...columns }) => columns)).toEqual(before.import!.rows.map(({ aviso: _aviso, ...columns }) => columns));
    expect(after.hash).toBe(before.hash);
    expect((await reviewOf(pair)).confirmationFingerprint).not.toBe(reviewedBefore.confirmationFingerprint);

    await expect(finnegansExportService.exportDefinitive(requestInput({ ...pair, confirmationFingerprint: reviewedBefore.confirmationFingerprint }))).rejects.toMatchObject({ statusCode: 409, code: "FINNEGANS_EXPORT_CONTENT_CHANGED" });
    expect(batchRepo.createBatchWithItems).not.toHaveBeenCalled();
  });

  it("cambio de categoría de advertencia con idéntico contenido exportable (mismas fechas → rango superpuesto)", async () => {
    repo.findExportableNovelties.mockResolvedValue([days("a", "2026-09-05", "2026-09-07", "2"), days("b", "2026-09-05", "2026-09-07", "3")]);
    const before = await reviewOf(pair);
    expect(before.import!.warnings).toMatchObject({ sameDates: 2 });

    repo.findExportableNovelties.mockResolvedValue([days("a", "2026-09-05", "2026-09-07", "2"), days("b", "2026-09-06", "2026-09-08", "3")]);
    expect((await reviewOf(pair)).import!.warnings).toMatchObject({ overlappingRanges: 2, sameDates: 0 });
    await expect(finnegansExportService.exportDefinitive(requestInput({ ...pair, confirmationFingerprint: before.confirmationFingerprint }))).rejects.toMatchObject({ code: "FINNEGANS_EXPORT_CONTENT_CHANGED" });
  });

  it("la huella es independiente del orden de la selección y cambia con la selección", async () => {
    repo.findExportableNovelties.mockResolvedValue([days("a", "2026-09-05", "2026-09-06", "2"), days("b", "2026-09-10", "2026-09-12", "3")]);
    const ab = await reviewOf(pair);
    const ba = await reviewOf({ ...pair, noveltyIds: ["b", "a"] });
    expect(ba.confirmationFingerprint).toBe(ab.confirmationFingerprint);
    expect(ba.selectionHash).toBe(ab.selectionHash);
    expect((await reviewOf({ ...pair, noveltyIds: ["a"] })).confirmationFingerprint).not.toBe(ab.confirmationFingerprint);
  });

  it.each(["XLS", "XLSX"] as const)("%s: una novedad reemplazada por otra con las mismas columnas bajo el bloqueo → 409, sin lote", async (format) => {
    repo.findExportableNovelties.mockImplementation(underLock([novelty({ id: "original" })], [novelty({ id: "reemplazo" })]));
    await expect(exportReviewed({ format, noveltyIds: ["original"] })).rejects.toMatchObject({ statusCode: 409, code: "FINNEGANS_EXPORT_CONTENT_CHANGED" });
    expect(mockedRegister).not.toHaveBeenCalled();
  });

  it("FN6-3: un dato visible que se guarda (nombre) cambia bajo el bloqueo: 409, nunca se guarda lo que RRHH no vio", async () => {
    const renamed = novelty();
    repo.findExportableNovelties.mockImplementation(underLock([novelty()], [{ ...renamed, employee: { ...renamed.employee, firstName: "Ana María" } }]));
    await expect(exportReviewed({ format: "XLS" })).rejects.toMatchObject({ statusCode: 409, code: "FINNEGANS_EXPORT_CONTENT_CHANGED" });
    expect(mockedRegister).not.toHaveBeenCalled();
  });

  it("FN6-3: misma key sin motivo: el 400 es del propio pedido y se propaga aunque exista un lote con esa key (no se recupera)", async () => {
    repo.findExportableNovelties.mockResolvedValue([novelty()]);
    batchRepo.findLatestExportsByNovelty.mockResolvedValue([exportedItem()]);
    const review = await reviewOf();
    const winner = { ...batchFixture({ id: "batch-winner", idempotencyKey: "idem-1", selectionHash: SELECTION }), items: [] };
    batchRepo.findByIdempotencyKey.mockResolvedValueOnce(null).mockResolvedValue(winner as never);
    await expect(finnegansExportService.exportDefinitive(requestInput({ idempotencyKey: "idem-1", acknowledgePreviouslyExported: true, confirmationFingerprint: review.confirmationFingerprint })))
      .rejects.toMatchObject({ statusCode: 400, code: "FINNEGANS_EXPORT_REASON_REQUIRED" });
    expect(batchRepo.findByIdempotencyKey).toHaveBeenCalledTimes(1);
    expect(batchRepo.createBatchWithItems).not.toHaveBeenCalled();
    expect(mockedRegister).not.toHaveBeenCalled();
  });

  it("key distinta sin motivo con la novedad ya exportada: 400", async () => {
    repo.findExportableNovelties.mockResolvedValue([novelty()]);
    batchRepo.findLatestExportsByNovelty.mockResolvedValue([exportedItem()]);
    await expect(exportReviewed({ idempotencyKey: "otra", acknowledgePreviouslyExported: true })).rejects.toMatchObject({ statusCode: 400, code: "FINNEGANS_EXPORT_REASON_REQUIRED" });
  });

  it.each([
    ["otro período", { period: "2026-10" }],
    ["otro formato", { format: "CSV" as const }],
    ["otra fecha de aplicación", { format: "XLS" as const, applicationDate: "2026-09-15" }],
    ["otro motivo", { reexportReason: "Motivo distinto" }],
    ["otra selección", { noveltyIds: ["novelty-1", "novelty-2"] }],
  ])("una key reutilizada con %s es incompatible: 409, sin devolver el lote", async (_label, overrides) => {
    const stored = { ...batchFixture({ period: "2026-09", format: "XLSX", reason: null, selectionHash: SELECTION }), items: [] };
    batchRepo.findByIdempotencyKey.mockResolvedValue(stored as never);
    await expect(finnegansExportService.exportDefinitive(requestInput(overrides))).rejects.toMatchObject({ statusCode: 409, code: "FINNEGANS_EXPORT_IDEMPOTENCY_KEY_CONFLICT" });
  });

  it("la key del lote ganador en la carrera transaccional también se compara con el pedido", async () => {
    repo.findExportableNovelties.mockResolvedValue([novelty()]);
    batchRepo.createBatchWithItems.mockResolvedValue({ ...batchFixture({ format: "CSV", selectionHash: SELECTION }), items: [] } as never);
    await expect(exportReviewed({ format: "XLSX" })).rejects.toMatchObject({ code: "FINNEGANS_EXPORT_IDEMPOTENCY_KEY_CONFLICT" });
  });
});

// FN4 §20 (Codex Review 1/3 de FN4, P1): un lote XLS que no entra en una hoja
// BIFF8 se rechaza antes de crear el lote y de auditar; XLSX no tiene ese límite.
describe("finnegansExportService.exportDefinitive — límite de filas XLS", () => {
  const many = (count: number) => Array.from({ length: count }, (_value, index) => novelty({ id: `novelty-${index}` }));
  const idsOf = (count: number) => Array.from({ length: count }, (_value, index) => `novelty-${index}`);
  beforeEach(() => {
    repo.findClosuresForExport.mockResolvedValue([{ employeeId: "employee-1", status: "CERRADO", snapshot: null }]);
  });

  it.each([65_534, 65_535])("%i filas: pasa el límite (sigue a la comparación de la huella)", async (count) => {
    repo.findExportableNovelties.mockResolvedValue(many(count));
    await expect(finnegansExportService.exportDefinitive(requestInput({ format: "XLS", noveltyIds: idsOf(count) }))).rejects.toMatchObject({ code: "FINNEGANS_EXPORT_CONTENT_CHANGED" });
  }, 60_000);

  it("65.536 filas: 422 FINNEGANS_EXPORT_XLS_ROW_LIMIT_EXCEEDED en la revisión y en la exportación, sin crear lote ni auditar", async () => {
    repo.findExportableNovelties.mockResolvedValue(many(65_536));
    const expected = { statusCode: 422, code: "FINNEGANS_EXPORT_XLS_ROW_LIMIT_EXCEEDED" };
    await expect(finnegansExportService.exportDefinitive(requestInput({ format: "XLS", noveltyIds: idsOf(65_536) }))).rejects.toMatchObject(expected);
    await expect(reviewOf({ format: "XLS", noveltyIds: idsOf(65_536) })).rejects.toMatchObject(expected);
    expect(batchRepo.createBatchWithItems).not.toHaveBeenCalled();
    expect(mockedRegister).not.toHaveBeenCalled();
  }, 60_000);

  it("FN4 §21: una descripción más larga que una celda XLS da 422 sin crear lote ni auditar; XLSX no se ve afectado", async () => {
    const long = novelty({ id: "novelty-long" });
    long.observation = "x".repeat(4_111);
    long.noveltyType.finnegansIncludeDescription = true;
    repo.findExportableNovelties.mockResolvedValue([long]);
    await expect(finnegansExportService.exportDefinitive(requestInput({ format: "XLS", noveltyIds: ["novelty-long"] }))).rejects.toMatchObject({ statusCode: 422, code: "FINNEGANS_EXPORT_XLS_CELL_TOO_LONG" });
    expect(batchRepo.createBatchWithItems).not.toHaveBeenCalled();
    expect(mockedRegister).not.toHaveBeenCalled();
    await exportReviewed({ format: "XLSX", idempotencyKey: "idem-xlsx", noveltyIds: ["novelty-long"] });
    expect(batchRepo.createBatchWithItems).toHaveBeenCalled();
  });

  it("XLSX histórico con 65.536 filas no se ve afectado", async () => {
    repo.findExportableNovelties.mockResolvedValue(many(65_536));
    await exportReviewed({ format: "XLSX", noveltyIds: idsOf(65_536) });
    expect(batchRepo.createBatchWithItems).toHaveBeenCalled();
  }, 60_000);
});

// FN6 (D20, §24.6): un lote guarda una selección o un alcance por legajo (D14), nunca ambos; lo valida el servicio.
describe("finnegansExportService.exportDefinitive — FN6 selección y alcance (D20)", () => {
  const EMPLOYEE_A = "11111111-1111-4111-8111-111111111111";
  const stored = (overrides: { scopeEmployeeId?: string | null; selectionHash?: string | null }) => ({ ...batchFixture({ id: "batch-stored", ...overrides }), items: [] }) as never;

  beforeEach(() => {
    repo.findExportableNovelties.mockResolvedValue([novelty()]);
    repo.findClosuresForExport.mockResolvedValue([{ employeeId: "employee-1", status: "CERRADO", snapshot: null }]);
  });

  it("con employeeId: 400 FINNEGANS_EXPORT_SCOPE_WITH_SELECTION, sin leer ni crear nada", async () => {
    await expect(finnegansExportService.exportDefinitive(requestInput({ employeeId: EMPLOYEE_A }))).rejects.toMatchObject({ statusCode: 400, code: "FINNEGANS_EXPORT_SCOPE_WITH_SELECTION" });
    expect(batchRepo.findByIdempotencyKey).not.toHaveBeenCalled();
    expect(repo.findExportableNovelties).not.toHaveBeenCalled();
    expect(batchRepo.createBatchWithItems).not.toHaveBeenCalled();
  });

  it("el lote guarda la selección y nunca un alcance por legajo", async () => {
    await exportReviewed();
    expect(batchRepo.createBatchWithItems.mock.calls[0]![0]).toMatchObject({ scopeEmployeeId: null, selectionHash: SELECTION });
  });

  it("misma key y misma selección: devuelve el lote guardado sin revalidar ni auditar", async () => {
    batchRepo.findByIdempotencyKey.mockResolvedValue(stored({ selectionHash: SELECTION }));
    const result = await finnegansExportService.exportDefinitive(requestInput());
    expect(result.batch.id).toBe("batch-stored");
    expect(repo.findExportableNovelties).not.toHaveBeenCalled();
    expect(batchRepo.createBatchWithItems).not.toHaveBeenCalled();
    expect(mockedRegister).not.toHaveBeenCalled();
  });

  it.each([
    ["un lote por legajo (D14)", { scopeEmployeeId: EMPLOYEE_A }],
    ["un lote de todo el período, anterior a FN6", {}],
    ["un lote que, por error, guardara legajo y selección", { scopeEmployeeId: EMPLOYEE_A, selectionHash: SELECTION }],
  ])("misma key con %s: 409, sin devolver el lote ni crear otro", async (_label, overrides) => {
    batchRepo.findByIdempotencyKey.mockResolvedValue(stored(overrides));
    await expect(finnegansExportService.exportDefinitive(requestInput())).rejects.toMatchObject({ statusCode: 409, code: "FINNEGANS_EXPORT_IDEMPOTENCY_KEY_CONFLICT" });
    expect(batchRepo.createBatchWithItems).not.toHaveBeenCalled();
  });

  it("la carrera transaccional por la misma key con otra selección también responde 409", async () => {
    batchRepo.createBatchWithItems.mockResolvedValue({ ...batchFixture({ selectionHash: computeSelectionHash(["novelty-9"]) }), items: [] } as never);
    await expect(exportReviewed()).rejects.toMatchObject({ code: "FINNEGANS_EXPORT_IDEMPOTENCY_KEY_CONFLICT" });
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
    return { ...batchFixture({ idempotencyKey: "idem-1", selectionHash: SELECTION }), format, layout: format === "XLS" ? "FINNEGANS_IMPORT_V1" : "LEGACY_V1", applicationDate, items } as never;
  };

  it("XLS con fecha de aplicación distinta del inicio: la creación, el reintento y el historial devuelven las mismas filas", async () => {
    const first = await exportReviewed({ format: "XLS", applicationDate: "2026-09-20", idempotencyKey: "idem-1" });
    expect(first.rows[0]).toMatchObject({ "Fecha Aplicación": "20/09/2026" });
    expect(first.import!.rows[0]).toMatchObject({ FECHAAPLICACION: "20/09/2026" });

    const stored = storedFrom("XLS", new Date("2026-09-20T00:00:00Z"));
    batchRepo.findByIdempotencyKey.mockResolvedValue(stored);
    batchRepo.findByIdWithItems.mockResolvedValue(stored);
    const retry = await finnegansExportService.exportDefinitive(requestInput({ format: "XLS", applicationDate: "2026-09-20", idempotencyKey: "idem-1" }));
    const detail = await finnegansExportService.getHistoryDetail("batch-1");

    expect(retry.rows).toEqual(first.rows);
    expect(detail.rows).toEqual(first.rows);
    expect(retry.batch.composition).toEqual(first.batch.composition);
    expect(detail.composition).toEqual(first.batch.composition);
    const columns = (rows: Array<Record<string, unknown>>) => rows.map(({ aviso: _aviso, ...rest }) => rest);
    expect(columns(retry.import!.rows)).toEqual(columns(first.import!.rows));
    expect(columns(detail.import!.rows)).toEqual(columns(first.import!.rows));
  });

  it("XLSX conserva la fecha de inicio y también coincide entre creación, reintento e historial", async () => {
    const first = await exportReviewed({ format: "XLSX", idempotencyKey: "idem-1" });
    expect(first.rows[0]).toMatchObject({ "Fecha Aplicación": "05/09/2026", sourceId: "novelty-1", employeeId: "employee-1", estado: "LISTO" });
    expect(first.import).toBeUndefined();
    const stored = storedFrom("XLSX", null);
    batchRepo.findByIdempotencyKey.mockResolvedValue(stored);
    batchRepo.findByIdWithItems.mockResolvedValue(stored);
    expect((await finnegansExportService.exportDefinitive(requestInput({ format: "XLSX", idempotencyKey: "idem-1" }))).rows).toEqual(first.rows);
    expect((await finnegansExportService.getHistoryDetail("batch-1")).rows).toEqual(first.rows);
  });
});

// FN6 (§24, D18): revisión previa de la selección (sólo lectura).
describe("finnegansExportService.reviewSelection — FN6", () => {
  beforeEach(() => {
    repo.findClosuresForExport.mockResolvedValue([{ employeeId: "employee-1", status: "CERRADO", snapshot: null }]);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("desglose de la selección: nuevas, reexportadas sin cambios y con cambios, rango en curso; no crea ni audita nada", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-09-06T15:00:00Z"));
    repo.findExportableNovelties.mockResolvedValue([
      novelty(),
      novelty({ id: "novelty-2", fromDate: new Date("2026-09-01"), toDate: new Date("2026-09-02") }),
      novelty({ id: "novelty-3", fromDate: new Date("2026-09-01"), toDate: new Date("2026-09-02") }),
    ]);
    batchRepo.findLatestExportsByNovelty.mockResolvedValue([
      exportedItem({ exportKey: "novelty-2", noveltyId: "novelty-2", fileCount: 2 }),
      exportedItem({ exportKey: "novelty-3", noveltyId: "novelty-3", value1: "7" }),
    ]);

    const review = await reviewOf({ noveltyIds: ["novelty-1", "novelty-2", "novelty-3"] });

    expect(review).toMatchObject({
      period: "2026-09", format: "XLSX", layout: "LEGACY_V1", applicationDate: null,
      selectedCount: 3,
      composition: { new: 1, reexportedUnchanged: 1, reexportedModified: 1 },
      rangeInProgressCount: 1,
      requiresReexportConfirmation: true,
      selectionHash: computeSelectionHash(["novelty-1", "novelty-2", "novelty-3"]),
    });
    // FN6-3: cada fila, con su estado de exportación y el aviso de rango en curso.
    expect(review.import).toBeUndefined();
    expect(review.rows.map((row) => [row.sourceId, row.exportState.status, row.exportState.fileCount, row.rangeInProgress])).toEqual([
      ["novelty-1", "NEW", 0, true],
      ["novelty-2", "EXPORTED", 2, false],
      ["novelty-3", "MODIFIED", 1, false],
    ]);
    expect(review.confirmationFingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(repo.findExportableNovelties).toHaveBeenCalledWith("2026-09", { noveltyIds: ["novelty-1", "novelty-2", "novelty-3"] }, undefined);
    expect(batchRepo.findLatestExportsByNovelty).toHaveBeenCalledWith("2026-09", { noveltyIds: ["novelty-1", "novelty-2", "novelty-3"] }, undefined);
    expect(batchRepo.createBatchWithItems).not.toHaveBeenCalled();
    expect(batchRepo.findByIdempotencyKey).not.toHaveBeenCalled();
    expect(mockedRegister).not.toHaveBeenCalled();
  });

  it("una novedad elegida que no es candidata del período: 409 SELECTION_NOT_EXPORTABLE con sus ids", async () => {
    repo.findExportableNovelties.mockResolvedValue([novelty()]);
    await expect(reviewOf({ noveltyIds: ["novelty-1", "novelty-9", "novelty-8"] })).rejects.toMatchObject({
      statusCode: 409,
      code: "FINNEGANS_EXPORT_SELECTION_NOT_EXPORTABLE",
      message: expect.stringContaining("2 novedades seleccionadas ya no se pueden exportar"),
      details: { noveltyIds: ["novelty-9", "novelty-8"] },
    });
  });

  it("una fila bloqueada elegida: 409 NOT_READY con la novedad; sin elegirla, la revisión pasa (D15)", async () => {
    repo.findExportableNovelties.mockResolvedValue([novelty(), novelty({ id: "novelty-2", finnegansCode: null })]);
    await expect(reviewOf({ noveltyIds: ["novelty-1", "novelty-2"] })).rejects.toMatchObject({ code: "FINNEGANS_EXPORT_NOT_READY", details: { noveltyIds: ["novelty-2"] } });
    await expect(reviewOf({ noveltyIds: ["novelty-1"] })).resolves.toMatchObject({ selectedCount: 1, requiresReexportConfirmation: false });
  });

  it("XLS: layout de importación y fecha de aplicación resuelta", async () => {
    repo.findExportableNovelties.mockResolvedValue([novelty()]);
    await expect(reviewOf({ format: "XLS", applicationDate: "2026-10-05" })).resolves.toMatchObject({ layout: "FINNEGANS_IMPORT_V1", applicationDate: "2026-10-05", import: { applicationDate: "2026-10-05", warnings: { total: 0 }, rows: [expect.objectContaining({ FECHAAPLICACION: "05/10/2026" })] } });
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
    expect(batchRepo.findLatestExportsByNovelty).toHaveBeenCalledWith("2026-09", { employeeId: "employee-1" });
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

// FN6-3 (revisión de Codex): lo que RRHH revisa es exactamente lo que se
// exporta, y la idempotencia nunca pasa por encima de un rechazo de permiso.
describe("finnegansExportService — FN6-3: lo revisado es lo exportado; permisos en la idempotencia", () => {
  const days = (quantity: string, firstName = "Ana") => {
    const base = novelty({ finnegansValueUnit: "DAYS", quantityDays: decimal(quantity) });
    return { ...base, observation: null, employee: { ...base.employee, firstName } } as never;
  };
  const withoutReviewFields = (rows: ReadonlyArray<{ exportState: unknown; rangeInProgress: unknown }>) => rows.map(({ exportState: _state, rangeInProgress: _range, ...row }) => row);
  const exportWith = (fingerprint: string, overrides: ExportOverrides = {}, audit?: { userId: string }) =>
    finnegansExportService.exportDefinitive(requestInput({ ...overrides, confirmationFingerprint: fingerprint }), audit);
  const winner = () => ({ ...batchFixture({ id: "batch-winner", idempotencyKey: "idem-1", selectionHash: SELECTION }), items: [] }) as never;
  const revoked = { role: "NIVEL_2_SUPERVISION", status: "ACTIVO" };

  beforeEach(() => {
    repo.findClosuresForExport.mockResolvedValue([{ employeeId: "employee-1", status: "CERRADO", snapshot: null }] as never);
    repo.findExportableNovelties.mockResolvedValue([days("2")]);
  });

  describe("P1: la revisión devuelve las filas exactas, ligadas a la huella", () => {
    it.each(["XLS", "XLSX", "CSV"] as const)("%s: la revisión devuelve exactamente las filas que la exportación guarda y responde", async (format) => {
      const review = await reviewOf({ format });
      expect(review.rows).toEqual([expect.objectContaining({ sourceId: "novelty-1", employeeName: "Gomez, Ana", estado: "LISTO", exportState: { status: "NEW", fileCount: 0, lastBatchId: null }, rangeInProgress: false })]);
      expect(review.selectedCount).toBe(review.rows.length);
      expect(review.import === undefined).toBe(format !== "XLS");

      const result = await exportWith(review.confirmationFingerprint, { format });
      expect(result.rows).toEqual(withoutReviewFields(review.rows));
      expect(result.import).toEqual(review.import);
      expect(persistedItems).toEqual([expect.objectContaining({ noveltyId: "novelty-1", employeeName: "Gomez, Ana", value1: review.rows[0]!["Valor 1"] })]);
    });

    it("vista previa → cambio → revisión → exportación: la revisión muestra el valor nuevo y se exporta exactamente ese", async () => {
      const preview = await finnegansExportService.getPreview({ period: "2026-09", format: "XLS" });
      repo.findExportableNovelties.mockResolvedValue([days("5")]);
      const review = await reviewOf({ format: "XLS" });
      expect(review.import!.rows[0]!.VALOR1).not.toBe(preview.import!.rows[0]!.VALOR1);

      const result = await exportWith(review.confirmationFingerprint, { format: "XLS" });
      expect(result.import!.rows).toEqual(review.import!.rows);
      expect(persistedItems).toEqual([expect.objectContaining({ noveltyId: "novelty-1", value1: review.import!.rows[0]!.VALOR1 })]);
    });

    it.each([
      ["una columna exportada (Valor 1)", () => days("5")],
      ["un dato visible que se guarda (nombre)", () => days("2", "Ana María")],
    ])("revisión → cambio en %s → exportación con esa huella: 409, sin lote", async (_label, changed) => {
      const review = await reviewOf({ format: "XLS" });
      repo.findExportableNovelties.mockResolvedValue([changed()]);
      await expect(exportWith(review.confirmationFingerprint, { format: "XLS" })).rejects.toMatchObject({ statusCode: 409, code: "FINNEGANS_EXPORT_CONTENT_CHANGED" });
      expect(batchRepo.createBatchWithItems).not.toHaveBeenCalled();
      // La revisión nueva muestra el cambio y se exporta exactamente eso.
      const again = await reviewOf({ format: "XLS" });
      await expect(exportWith(again.confirmationFingerprint, { format: "XLS" })).resolves.toMatchObject({ import: { rows: again.import!.rows } });
    });
  });

  describe("P2: un rechazo de permiso siempre se propaga", () => {
    it("el permiso se revoca antes de la revalidación mientras otro pedido con la misma key creó el lote: 403, nunca ese lote", async () => {
      const review = await reviewOf();
      batchRepo.findByIdempotencyKey.mockResolvedValueOnce(null).mockResolvedValue(winner());
      repo.findUserAccess.mockResolvedValue(revoked);
      await expect(exportWith(review.confirmationFingerprint, {}, { userId: "user-1" })).rejects.toMatchObject({ statusCode: 403, code: "FORBIDDEN" });
      expect(repo.findUserAccess).toHaveBeenCalledWith("user-1", { lock: true }, fakeTx);
      // No se busca el lote ganador: el 403 no es un error de concurrencia.
      expect(batchRepo.findByIdempotencyKey).toHaveBeenCalledTimes(1);
      expect(mockedRegister).not.toHaveBeenCalled();
    });

    it.each([
      ["sin permiso", revoked, { statusCode: 403, code: "FORBIDDEN" }],
      ["con permiso", { role: "NIVEL_1_RRHH", status: "ACTIVO" }, null],
    ])("el lote ganador cambió la huella antes del bloqueo (CONTENT_CHANGED); %s al recuperarlo", async (_label, user, rejection) => {
      const review = await reviewOf();
      batchRepo.findLatestExportsByNovelty.mockResolvedValue([exportedItem({ batchId: "batch-winner" })]);
      batchRepo.findByIdempotencyKey.mockResolvedValueOnce(null).mockResolvedValue(winner());
      repo.findUserAccess.mockResolvedValue(user);
      const outcome = exportWith(review.confirmationFingerprint, {}, { userId: "user-1" });
      if (rejection) await expect(outcome).rejects.toMatchObject(rejection);
      else await expect(outcome).resolves.toMatchObject({ batch: { id: "batch-winner" } });
      expect(repo.findUserAccess).toHaveBeenCalledWith("user-1", { lock: false }, undefined);
      expect(batchRepo.createBatchWithItems).not.toHaveBeenCalled();
    });

    it.each([
      ["perdió el rol de RRHH", revoked],
      ["quedó inactivo", { role: "NIVEL_1_RRHH", status: "INACTIVO" }],
      ["ya no existe", null],
    ])("atajo de idempotencia: un usuario que %s recibe 403, no el lote guardado", async (_label, user) => {
      batchRepo.findByIdempotencyKey.mockResolvedValue(winner());
      repo.findUserAccess.mockResolvedValue(user);
      await expect(exportWith(UNREVIEWED, {}, { userId: "user-1" })).rejects.toMatchObject({ statusCode: 403, code: "FORBIDDEN" });
      expect(repo.findExportableNovelties).not.toHaveBeenCalled();
    });

    it.each([
      ["la selección ya no es exportable", async () => { repo.findExportableNovelties.mockResolvedValue([]); return {}; }, "FINNEGANS_EXPORT_SELECTION_NOT_EXPORTABLE"],
      ["falta confirmar la reexportación", async () => ({ acknowledgePreviouslyExported: false, reexportReason: "Motivo válido" }), "FINNEGANS_EXPORT_REEXPORT_CONFIRMATION_REQUIRED"],
    ])("sólo CONTENT_CHANGED se recupera: si %s, el error se propaga aunque exista un lote con esa key", async (_label, prepare, code) => {
      batchRepo.findLatestExportsByNovelty.mockResolvedValue([exportedItem()]);
      const review = await reviewOf();
      const overrides = await prepare();
      batchRepo.findByIdempotencyKey.mockResolvedValueOnce(null).mockResolvedValue(winner());
      await expect(exportWith(review.confirmationFingerprint, overrides, { userId: "user-1" })).rejects.toMatchObject({ statusCode: 409, code });
      expect(batchRepo.findByIdempotencyKey).toHaveBeenCalledTimes(1);
    });
  });
});
