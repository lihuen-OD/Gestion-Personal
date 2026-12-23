import type { FinnegansExportFormat, FinnegansExportLayout, Prisma } from "@prisma/client";
import { AppError } from "../../shared/errors/AppError";
import { humanizePeriodEs } from "../../shared/datetime/argentinaTime";
import { isMonthlyClosureApproved } from "../../shared/monthlyClosure/closureLock";
import type { AuditContext } from "../audit/audit.service";
import { auditService, clearAuditDerivedCaches } from "../audit/audit.service";
import { lockClosurePeriods } from "../../shared/monthlyClosure/closurePeriodGuard";
import type { PrismaTransactionClient } from "../../shared/prisma/client";
import { roles } from "../../shared/security/roles";
import { FINNEGANS_EXPORT_CANDIDATE_LIMIT, finnegansExportRepository, type FinnegansExportClosure, type FinnegansExportNovelty } from "./finnegansExport.repository";
import { frozenFinnegansConfigOf, frozenFinnegansExtrasOf } from "../workforce-management/closureSnapshot";
import { argentinaCalendarDate, calendarDateKey, todayArgentinaDateKey } from "../../shared/datetime/argentinaTime";
import { buildReadinessSummary, type FinnegansReadinessReasonCode, type FinnegansReadinessSummary } from "./finnegansExport.readiness";
import { resolvePeriodExportState, retiredNoveltyIds, type FinnegansExportBatchRef, type FinnegansRetiredExport, type FinnegansRowExportState } from "./finnegansExport.exportState";
import { buildFinnegansNoveltyExportRows, effectivePeriodStrategy, type DatasetRow, type FinnegansExportRow } from "./finnegansExport.rows";
import {
  describeDuplicateWarnings,
  formatApplicationDate,
  markDuplicateWarnings,
  assertXlsCellLengths,
  assertXlsRowLimit,
  resolveApplicationDate,
  toImportRow,
  type FinnegansDuplicateWarningSummary,
  type FinnegansImportRow,
} from "./finnegansExport.import";
import { finnegansExportBatchRepository, type CreateBatchItemInput } from "./finnegansExport.batch.repository";
import { computeConfirmationFingerprint, computeExportHash, computeImportHash } from "./finnegansExport.hash";
import { diffBatchItems, type BatchDiffSummary } from "./finnegansExport.diff";
import type { FinnegansExportHistoryQuery, FinnegansExportQuery, FinnegansExportRequest } from "./finnegansExport.schemas";

export type { FinnegansExportRow } from "./finnegansExport.rows";
export type { FinnegansImportRow } from "./finnegansExport.import";

/**
 * FN3 (docs/plans/FINNEGANS_NOVELTIES_INTEGRATION_PLAN.md §13): datos del
 * formato de importación (layout FINNEGANS_IMPORT_V1, nueve columnas). Sólo
 * con format XLS; XLSX/CSV conservan el layout histórico sin cambios.
 */
export type FinnegansImportLayoutResult = {
  /** "YYYY-MM-DD" (D3). */
  applicationDate: string;
  rows: FinnegansImportRow[];
  warnings: FinnegansDuplicateWarningSummary;
  /**
   * FN3 §15: huella de lo que RRHH ve y confirma (identidad de las novedades,
   * rangos reales, columnas, fecha de aplicación y advertencias). Se devuelve
   * en el POST como `confirmationFingerprint`. Ausente en lotes guardados.
   */
  confirmationFingerprint?: string;
};

export type FinnegansExportResult = {
  period: string;
  rows: FinnegansExportRow[];
  readiness: FinnegansReadinessSummary;
};

// Etapa 15L.4 (docs/decisions/FINNEGANS_EXPORT_HISTORY_IDEMPOTENCY_15L4.md
// §26): forma humana de un batch — nunca se muestran ids técnicos como
// mensaje, `id` viaja sólo como referencia de navegación (mismo criterio ya
// usado para `sourceId`/`employeeId` en las filas desde 15L.3A).
export type FinnegansExportBatchSummary = {
  id: string;
  version: number;
  format: FinnegansExportFormat;
  layout: FinnegansExportLayout;
  /** "YYYY-MM-DD"; null en LEGACY_V1. */
  applicationDate: string | null;
  createdAt: string;
  createdByName: string | null;
  rowCount: number;
  reason: string | null;
  isReexport: boolean;
  sameAsPrevious: boolean;
};

/**
 * FN6 (FINNEGANS_NOVELTIES_INTEGRATION_PLAN.md §24): fila de la vista previa con
 * lo que necesita la selección. `exportable` = lista (el cierre ya no bloquea,
 * D15); `rangeInProgress` = el rango de la fila termina hoy o después (D17:
 * se puede exportar, con aviso); `exportState` = nueva, exportada o modificada
 * frente a los archivos generados del período.
 */
export type FinnegansExportPreviewRow = FinnegansExportRow & {
  exportable: boolean;
  reasonCodes: FinnegansReadinessReasonCode[];
  rangeInProgress: boolean;
  exportState: FinnegansRowExportState;
};

export type FinnegansExportPreviewResult = Omit<FinnegansExportResult, "rows"> & {
  rows: FinnegansExportPreviewRow[];
  /** Hash del layout pedido: con format XLS, el del contenido de nueve columnas (lo que se confirma, D7). */
  hash: string;
  import?: FinnegansImportLayoutResult;
  lastExport: (FinnegansExportBatchSummary & { sameAsCurrent: boolean }) | null;
  /** FN6: lotes que referencian `exportState.lastBatchId` y `retired[].lastBatchId`. */
  exportBatches: FinnegansExportBatchRef[];
  /** FN6: novedades incluidas en archivos del período que hoy ya no se exportarían (historial conservado). */
  retired: FinnegansRetiredExport[];
};

export type FinnegansExportDefinitiveResult = {
  period: string;
  rows: FinnegansExportRow[];
  import?: FinnegansImportLayoutResult;
  readiness: FinnegansReadinessSummary;
  batch: FinnegansExportBatchSummary & { diff: BatchDiffSummary | null };
};

export type FinnegansExportHistoryEntry = FinnegansExportBatchSummary & { diff: BatchDiffSummary | null };

export type FinnegansExportHistoryResult = {
  period: string;
  batches: FinnegansExportHistoryEntry[];
};

export type FinnegansExportHistoryDetailResult = {
  batch: FinnegansExportBatchSummary;
  rows: FinnegansExportRow[];
  import?: FinnegansImportLayoutResult;
  diff: BatchDiffSummary | null;
};

function escapeCsv(value: string) {
  if (/[",\r\n;]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

// Etapa 15L.3A §27: columnas sin cambios (mismo orden, mismos encabezados,
// incluido el acento en "Fecha Aplicación" que ya traía el backend) — el
// exportador nunca escribe "estado" acá, sin importar qué traiga la fila.
export function toCsv(rows: FinnegansExportRow[]) {
  const headers: (keyof FinnegansExportRow)[] = [
    "Legajo",
    "Novedad",
    "Centro de costo",
    "Valor 1",
    "Fecha Aplicación",
    "Fecha desde",
    "Fecha hasta",
  ];
  return [headers.join(";"), ...rows.map((row) => headers.map((header) => escapeCsv(String(row[header] ?? ""))).join(";"))].join("\r\n");
}

// Etapa 15L.3A §3/§17/§18 / 15L.3B.1: candidatas = filtro base del
// repositorio (status/tipo/pertenencia mensual por fromDate, sin exigir
// todavía vínculo/valor/cierre); acá se calcula, por fila, si además está
// LISTA para exportar (readiness) y se agrega el resumen que consume tanto
// preview como definitivo. FN6: el cierre mensual ya no bloquea; se consulta
// sólo para los empleados con alguna novedad candidata, para resolver la
// configuración congelada de los períodos CERRADO (D16).
/**
 * §16.2: configuración de Finnegans de cada novedad para el período: la
 * congelada en el snapshot del cierre CERRADO del legajo (FN6, D16) (código, unidad, vigencia,
 * nombre, si exporta, si está activo, si tiene cobertura) o, si el cierre no
 * existe o es anterior a esa congelación (o el tipo no figura en él), la del
 * tipo vigente. Con ella se decide si la novedad es candidata.
 */
function withPeriodFinnegansConfig(
  period: string,
  novelties: FinnegansExportNovelty[],
  closuresByEmployeeId: ReadonlyMap<string, FinnegansExportClosure>,
): FinnegansExportNovelty[] {
  const frozenByEmployee = new Map<string, ReturnType<typeof frozenFinnegansConfigOf>>();
  // FN6, D16: la configuración congelada vale sólo mientras el cierre está
  // CERRADO. Un cierre reabierto conserva su snapshot, pero el período vuelve a
  // usar la configuración vigente (la que congelará el próximo cierre).
  const frozenFor = (employeeId: string) => {
    if (!frozenByEmployee.has(employeeId)) {
      const closure = closuresByEmployeeId.get(employeeId);
      frozenByEmployee.set(employeeId, isMonthlyClosureApproved(closure) ? frozenFinnegansConfigOf(closure!.snapshot) : null);
    }
    return frozenByEmployee.get(employeeId)!;
  };
  const periodStart = `${period}-01`;
  return novelties.flatMap((item) => {
    const frozen = frozenFor(item.employeeId)?.get(item.noveltyTypeId);
    const noveltyType = frozen
      ? {
          ...item.noveltyType,
          name: frozen.name,
          status: frozen.status,
          exportsToFinnegans: frozen.exportsToFinnegans,
          finnegansCode: frozen.finnegansCode,
          finnegansValueUnit: frozen.finnegansValueUnit,
          finnegansRequiresValidity: frozen.finnegansRequiresValidity,
          coverageMode: frozen.coverageMode,
          // FN2: nunca la configuración vigente para un período cerrado antes.
          ...frozenFinnegansExtrasOf(frozen),
        }
      : item.noveltyType;
    if (noveltyType.status !== "ACTIVO" || !noveltyType.exportsToFinnegans) return [];
    // Un rango que empezó el mes anterior sólo entra si el tipo se divide por
    // mes (FN3, D4: estrategia efectiva; sin configurar, la histórica).
    const startsBeforePeriod = calendarDateKey(item.fromDate) < periodStart;
    if (startsBeforePeriod && effectivePeriodStrategy(noveltyType) === "START_MONTH") return [];
    return [{ ...item, noveltyType }];
  });
}

async function buildDataset(period: string, employeeId?: string, db?: PrismaTransactionClient): Promise<{ rows: DatasetRow[]; readiness: FinnegansReadinessSummary }> {
  const novelties = await finnegansExportRepository.findExportableNovelties(period, employeeId, db);
  // FN6: el conjunto candidato nunca se recorta en silencio.
  if (novelties.length > FINNEGANS_EXPORT_CANDIDATE_LIMIT) {
    throw new AppError(
      `El período supera el máximo de ${FINNEGANS_EXPORT_CANDIDATE_LIMIT.toLocaleString("es-AR")} novedades candidatas que procesa una exportación.`,
      422,
      "FINNEGANS_EXPORT_TOO_MANY_CANDIDATES",
      { limit: FINNEGANS_EXPORT_CANDIDATE_LIMIT },
    );
  }
  const employeeIds = Array.from(new Set(novelties.map((item) => item.employeeId)));
  // Etapa 9 de cobertura (NOVELTY_COVERAGE_ENGINE.md §16): estados diarios en
  // lote de los legajos con novedades candidatas (las horas de los tipos con
  // cobertura y los días en revisión de cualquier tipo).
  const [closures, coverageByNovelty] = await Promise.all([
    employeeIds.length ? finnegansExportRepository.findClosuresForExport(employeeIds, period, db) : Promise.resolve([]),
    employeeIds.length ? finnegansExportRepository.findCoverageDaysForExport(period, employeeIds, db) : Promise.resolve(new Map()),
  ]);
  const closuresByEmployeeId = new Map(closures.map((closure) => [closure.employeeId, closure]));
  const candidates = withPeriodFinnegansConfig(period, novelties, closuresByEmployeeId);

  const rows = buildFinnegansNoveltyExportRows({
    period,
    novelties: candidates,
    coverageByNovelty,
  });
  const readiness = buildReadinessSummary(
    rows.map((entry) => ({ reviewDays: entry.reviewDays, readiness: { ready: entry.ready, estado: entry.row.estado!, reasonCodes: entry.reasonCodes } })),
  );

  return { rows, readiness };
}

// Etapa 15L.4 §5/§6: convierte una fila candidata en el snapshot que se
// persiste (y en la base del hash) — exactamente las 7 columnas exportadas
// más las referencias técnicas internas (noveltyId/employeeId) y dos
// campos de presentación (employeeName/detail) que nunca se muestran como
// "el dato exportado" pero ayudan a leer el historial sin adivinar quién es
// cada legajo.
function toRowSnapshot(entry: DatasetRow, importRow?: FinnegansImportRow): CreateBatchItemInput {
  if (importRow) {
    // FN3: el snapshot de FINNEGANS_IMPORT_V1 guarda exactamente las nueve columnas.
    return {
      noveltyId: entry.row.sourceId ?? null,
      employeeId: entry.employeeId,
      legajo: importRow.LEGAJO,
      employeeName: entry.row.employeeName ?? "",
      noveltyCode: importRow.NOVEDAD,
      detail: entry.row.detail ?? "",
      costCenter: importRow.CENTROCOSTO,
      value1: importRow.VALOR1,
      applicationDate: importRow.FECHAAPLICACION,
      validFrom: importRow.FECHADESDE,
      validTo: importRow.FECHAHASTA,
      additionalData: importRow.DATOADICIONAL,
      description: importRow.DESCRIPCION,
    };
  }
  return {
    noveltyId: entry.row.sourceId ?? null,
    employeeId: entry.employeeId,
    legajo: entry.row.Legajo,
    employeeName: entry.row.employeeName ?? "",
    noveltyCode: entry.row.Novedad,
    detail: entry.row.detail ?? "",
    costCenter: entry.row["Centro de costo"],
    value1: entry.row["Valor 1"],
    applicationDate: entry.row["Fecha Aplicación"],
    validFrom: entry.row["Fecha desde"],
    validTo: entry.row["Fecha hasta"],
  };
}

// Reconstruye una fila pública desde un snapshot persistido — usada tanto
// para el atajo de idempotencia (mismo idempotencyKey → misma respuesta,
// reconstruida del batch ya creado, nunca del dataset en vivo) como para el
// detalle de historial. `estado` siempre es "LISTO": un batch sólo existe
// si, al momento de crearlo, todas sus filas estaban listas.
//
// FN3 §16: también arma la respuesta de la creación, desde las mismas filas que
// se persisten, para que creación, reintento e historial devuelvan lo mismo (en
// XLS, la fecha de aplicación elegida). Las referencias internas viajan igual
// que en la fila en vivo.
function toExportRowFromSnapshot(item: { legajo: string; noveltyCode: string; costCenter: string; value1: string; applicationDate: string; validFrom: string; validTo: string; employeeName: string; detail: string; noveltyId?: string | null; employeeId?: string }): FinnegansExportRow {
  return {
    ...(item.noveltyId ? { sourceId: item.noveltyId } : {}),
    ...(item.employeeId ? { employeeId: item.employeeId } : {}),
    Legajo: item.legajo,
    Novedad: item.noveltyCode,
    "Centro de costo": item.costCenter,
    "Valor 1": item.value1,
    "Fecha Aplicación": item.applicationDate,
    "Fecha desde": item.validFrom,
    "Fecha hasta": item.validTo,
    employeeName: item.employeeName,
    detail: item.detail,
    estado: "LISTO",
  };
}

/** FN3 §16: fila de nueve columnas desde un snapshot persistido (creación, reintento e historial). */
function importRowFromSnapshot(item: CreateBatchItemInput, aviso: FinnegansImportRow["aviso"]): FinnegansImportRow {
  return {
    LEGAJO: item.legajo,
    NOVEDAD: item.noveltyCode,
    CENTROCOSTO: item.costCenter,
    VALOR1: item.value1,
    DATOADICIONAL: item.additionalData ?? "",
    FECHAAPLICACION: item.applicationDate,
    FECHADESDE: item.validFrom,
    FECHAHASTA: item.validTo,
    DESCRIPCION: item.description ?? "",
    sourceId: item.noveltyId ?? undefined,
    employeeId: item.employeeId,
    employeeName: item.employeeName,
    detail: item.detail,
    estado: "LISTO",
    aviso,
  };
}

type StoredBatchItem = { legajo: string; noveltyCode: string; costCenter: string; value1: string; applicationDate: string; validFrom: string; validTo: string; employeeName: string; detail: string; additionalData: string; description: string; noveltyId: string | null; employeeId: string };

/** FN3: filas de nueve columnas de un batch FINNEGANS_IMPORT_V1 (null en LEGACY_V1). */
function importFromStoredBatch(batch: { layout: FinnegansExportLayout; applicationDate: Date | null; items: StoredBatchItem[] }): FinnegansImportLayoutResult | undefined {
  if (batch.layout !== "FINNEGANS_IMPORT_V1" || !batch.applicationDate) return undefined;
  return {
    applicationDate: calendarDateKey(batch.applicationDate),
    // Las advertencias se confirmaron al exportar; el snapshot no guarda rangos.
    rows: batch.items.map((item) => importRowFromSnapshot(item, null)),
    warnings: { total: 0, overlappingRanges: 0, sameDates: 0, identicalRows: 0 },
  };
}

/** FN3: filas de nueve columnas, advertencias D11 y hash del contenido confirmable. */
function buildImportLayout(rows: DatasetRow[], applicationDate: string) {
  const label = formatApplicationDate(applicationDate);
  const importRows = rows.map((entry) => toImportRow(entry, label));
  const warnings = markDuplicateWarnings(importRows, rows);
  const snapshots = rows.map((entry, index) => toRowSnapshot(entry, importRows[index]));
  const hash = computeImportHash(snapshots.map((item) => ({ ...item, additionalData: item.additionalData ?? "", description: item.description ?? "" })));
  return { result: { applicationDate, rows: importRows, warnings }, snapshots, hash };
}

/** Columnas exportadas de un snapshot, en un orden fijo (ambos layouts). */
function snapshotColumns(item: CreateBatchItemInput): string[] {
  return [item.legajo, item.noveltyCode, item.costCenter, item.value1, item.additionalData ?? "", item.applicationDate, item.validFrom, item.validTo, item.description ?? ""];
}

/**
 * Contenido de una exportación a partir de las filas: snapshots a persistir,
 * hash del contenido exportable (el histórico, sin cambios) y huella de
 * revalidación/confirmación (FN3 §15), que además fija la identidad de cada
 * novedad, sus rangos reales y las advertencias.
 */
function prepareExportContent(rows: DatasetRow[], applicationDate: string | null) {
  const importLayout = applicationDate ? buildImportLayout(rows, applicationDate) : null;
  const snapshots = importLayout ? importLayout.snapshots : rows.map((entry) => toRowSnapshot(entry));
  const hash = importLayout ? importLayout.hash : computeExportHash(snapshots);
  const fingerprint = computeConfirmationFingerprint({
    layout: importLayout ? "FINNEGANS_IMPORT_V1" : "LEGACY_V1",
    applicationDate,
    warnings: importLayout ? { ...importLayout.result.warnings } : null,
    rows: rows.map((entry, index) => ({
      noveltyId: entry.row.sourceId ?? null,
      employeeId: entry.employeeId,
      rangeFrom: entry.rangeFromKey,
      rangeTo: entry.rangeToKey,
      columns: snapshotColumns(snapshots[index]!),
      warning: importLayout?.result.rows[index]?.aviso ?? null,
    })),
  });
  const importResult: FinnegansImportLayoutResult | null = importLayout ? { ...importLayout.result, confirmationFingerprint: fingerprint } : null;
  return { importResult, snapshots, hash, fingerprint };
}

function toBatchSummary(batch: {
  id: string;
  version: number;
  format: FinnegansExportFormat;
  layout: FinnegansExportLayout;
  applicationDate: Date | null;
  createdAt: Date;
  createdBy: { name: string } | null;
  rowCount: number;
  reason: string | null;
  hash: string;
  previousBatch: { hash: string } | null;
}): FinnegansExportBatchSummary {
  return {
    id: batch.id,
    version: batch.version,
    format: batch.format,
    layout: batch.layout,
    applicationDate: batch.applicationDate ? calendarDateKey(batch.applicationDate) : null,
    createdAt: batch.createdAt.toISOString(),
    createdByName: batch.createdBy?.name ?? null,
    rowCount: batch.rowCount,
    reason: batch.reason,
    isReexport: batch.version > 1,
    sameAsPrevious: batch.previousBatch ? batch.previousBatch.hash === batch.hash : false,
  };
}

// Etapa 15L.4 §15/§16: diff vs. el batch inmediato anterior — null si no hay
// anterior (v1). Se recibe el `previousBatchId` en vez de un batch entero
// para no forzar al caller a haberlo cargado de antemano.
async function computeDiff(previousBatchId: string | null, currentItems: readonly CreateBatchItemInput[]): Promise<BatchDiffSummary | null> {
  if (!previousBatchId) return null;
  const previous = await finnegansExportBatchRepository.findByIdWithItems(previousBatchId);
  return diffBatchItems(previous?.items ?? null, currentItems);
}

// Etapa 15L.4 §23/§24: mismo idempotencyKey ya usado → se reconstruye la
// MISMA respuesta desde lo persistido, sin volver a validar readiness/cierre
// ni crear una versión nueva. Esto es deliberadamente distinto de una
// reexportación voluntaria (que siempre manda una key nueva).
async function buildDefinitiveResultFromStoredBatch(batch: Awaited<ReturnType<typeof finnegansExportBatchRepository.findByIdempotencyKey>> & object): Promise<FinnegansExportDefinitiveResult> {
  const diff = await computeDiff(batch.previousBatchId, batch.items);
  return {
    period: batch.period,
    rows: batch.items.map(toExportRowFromSnapshot),
    import: importFromStoredBatch(batch),
    readiness: { ready: true, totalRows: batch.items.length, readyRows: batch.items.length, blockedRows: 0, reasons: [] },
    batch: { ...toBatchSummary(batch), diff },
  };
}

// Etapa 15L.4 §10: la primera exportación de un período no exige motivo; a
// partir de la segunda, sí — decidido por el backend (existencia real de un
// batch anterior), nunca confiando sólo en que el frontend lo haya pedido.
// La longitud mínima (5 caracteres) ya la exige
// finnegansExportRequestSchema cuando el campo viene presente — acá sólo se
// exige la PRESENCIA cuando corresponde.
// (FN3 §15: el chequeo vive en exportDefinitive, después de resolver la idempotencia.)

/** Etapa 15L.3A/15L.4 + cobertura (§16): readiness de la exportación definitiva; FN3 §14 la reusa dentro de la transacción. */
function assertDatasetReady(rows: DatasetRow[], readiness: FinnegansReadinessSummary) {
  if (!readiness.ready) {
    // Etapa 9 de cobertura: una cobertura en revisión nunca sale como definitiva.
    const reviewDays = rows.reduce((sum, entry) => sum + entry.reviewDays, 0);
    if (reviewDays > 0) {
      throw new AppError(
        `No se puede generar la exportación porque hay ${reviewDays === 1 ? "1 día" : `${reviewDays} días`} de novedades pendientes de revisión.`,
        409,
        "FINNEGANS_EXPORT_COVERAGE_REVIEW_PENDING",
      );
    }
    // FN6, D15: el cierre mensual ya no bloquea; sólo los datos de las novedades.
    throw new AppError("Hay novedades que necesitan completar su configuración antes de exportar.", 409, "FINNEGANS_EXPORT_NOT_READY");
  }
}

/**
 * FN3 §14: el rol del usuario puede cambiar entre el middleware y el commit.
 * `FOR SHARE` sobre su fila (mismo criterio que el módulo de usuarios, que
 * cambia rol y estado con `FOR UPDATE`) y relectura dentro de la transacción.
 */
async function assertExporterStillAuthorized(tx: PrismaTransactionClient, userId: string) {
  const [user] = await tx.$queryRaw<Array<{ role: string; status: string }>>`SELECT role::text AS role, status::text AS status FROM "User" WHERE id = ${userId} FOR SHARE`;
  if (!user || user.role !== roles.rrhh || user.status !== "ACTIVO") {
    throw new AppError("You do not have permission to perform this action", 403, "FORBIDDEN");
  }
}

type StoredBatchWithItems = NonNullable<Awaited<ReturnType<typeof finnegansExportBatchRepository.findByIdempotencyKey>>>;

/**
 * FN3 §15: una key sólo identifica el mismo pedido. Si el lote guardado con
 * esa key es de otro período, formato, fecha de aplicación, motivo o alcance
 * (D14, §18: legajo filtrado o todo el período), el pedido es incompatible:
 * 409, sin devolver un lote que no pidió. Un lote previo a D14 tiene alcance
 * null (todo el período).
 */
function assertSameIdempotentRequest(stored: StoredBatchWithItems, input: FinnegansExportRequest, applicationDate: string | null, reason: string | null) {
  const storedDate = stored.applicationDate ? calendarDateKey(stored.applicationDate) : null;
  if (
    stored.period !== input.period
    || stored.format !== input.format
    || storedDate !== applicationDate
    || (stored.reason ?? null) !== reason
    || (stored.scopeEmployeeId ?? null) !== (input.employeeId ?? null)
  ) {
    throw new AppError("Esta exportación ya se registró con otros datos. Volvé a la vista previa y generala de nuevo.", 409, "FINNEGANS_EXPORT_IDEMPOTENCY_KEY_CONFLICT");
  }
}

function contentChangedError() {
  return new AppError(
    "Las novedades o los cierres del período cambiaron mientras se generaba la exportación. Revisá la vista previa y volvé a intentar.",
    409,
    "FINNEGANS_EXPORT_CONTENT_CHANGED",
  );
}

/**
 * FN3, D7/D10/D11: la confirmación queda atada al contenido. Si el pedido trae
 * `confirmationFingerprint` (§15), lo actual tiene que ser exactamente lo confirmado
 * (también protege de cambios entre la preview y la exportación). Si hay
 * advertencias, `confirmationFingerprint` es obligatoria. Nunca se elimina ni se fusiona
 * ninguna fila.
 */
function assertConfirmedContent(fingerprint: string, warnings: FinnegansDuplicateWarningSummary, confirmed: string | undefined) {
  if (confirmed && confirmed !== fingerprint) {
    throw new AppError("Las novedades cambiaron desde la vista previa. Revisá la vista previa y volvé a confirmar.", 409, "FINNEGANS_EXPORT_CONTENT_CHANGED");
  }
  if (warnings.total > 0 && !confirmed) {
    throw new AppError(
      `Hay advertencias que necesitan confirmación antes de exportar: ${describeDuplicateWarnings(warnings)}.`,
      409,
      "FINNEGANS_EXPORT_WARNINGS_CONFIRMATION_REQUIRED",
      { warnings },
    );
  }
}

export const finnegansExportService = {
  // Etapa 15L.3A §15/§17/§24 / 15L.4 §29: NO exige cierre aprobado y NO
  // audita — sólo informa. Además de `readiness`, ahora también informa
  // `hash` (para que el frontend pueda comparar sin crear nada) y
  // `lastExport` (resumen de la última exportación definitiva del período,
  // si existe, con `sameAsCurrent` ya resuelto).
  async getPreview(query: Pick<FinnegansExportQuery, "period" | "employeeId" | "format" | "applicationDate">): Promise<FinnegansExportPreviewResult> {
    const isImport = query.format === "XLS";
    const applicationDate = isImport ? resolveApplicationDate(query.period, query.applicationDate) : null;
    // FN6: el estado de exportación por novedad sale de una consulta agregada en
    // paralelo con el dataset (sin N+1).
    const [{ rows, readiness }, lastBatch, exported] = await Promise.all([
      buildDataset(query.period, query.employeeId),
      finnegansExportBatchRepository.findLatestForPeriod(query.period),
      finnegansExportBatchRepository.findLatestExportsByNovelty(query.period, query.employeeId),
    ]);
    const { importResult, hash } = prepareExportContent(rows, applicationDate);
    const layout: FinnegansExportLayout = importResult ? "FINNEGANS_IMPORT_V1" : "LEGACY_V1";
    // Un batch de otro layout nunca es "igual": sus columnas son otras.
    const lastExport = lastBatch ? { ...toBatchSummary(lastBatch), sameAsCurrent: lastBatch.layout === layout && lastBatch.hash === hash } : null;

    const missingIds = retiredNoveltyIds(rows, exported);
    const statuses = missingIds.length ? await finnegansExportRepository.findNoveltyStatuses(missingIds) : [];
    const { states, retired, exportBatches } = resolvePeriodExportState(rows, exported, new Map(statuses.map((item) => [item.id, item.status])));
    const today = todayArgentinaDateKey();
    const previewRows: FinnegansExportPreviewRow[] = rows.map((entry, index) => ({
      ...entry.row,
      exportable: entry.ready,
      reasonCodes: entry.reasonCodes,
      rangeInProgress: entry.rangeToKey >= today,
      exportState: states[index]!,
    }));

    return { period: query.period, rows: previewRows, ...(importResult ? { import: importResult } : {}), readiness, hash, lastExport, exportBatches, retired };
  },

  // Etapa 15L.4 §3/§18: revalida todo desde cero (nunca confía en una
  // preview previa) y, si autoriza, deja evidencia persistente (batch +
  // items snapshot) además del AuditLog ya existente desde 15L.3A.
  async exportDefinitive(input: FinnegansExportRequest, audit?: AuditContext): Promise<FinnegansExportDefinitiveResult> {
    // FN3, D3: la fecha se valida antes que todo lo demás (400, sin efectos);
    // también es parte de la identidad del pedido idempotente.
    const applicationDate = input.format === "XLS" ? resolveApplicationDate(input.period, input.applicationDate) : null;
    const reason = input.reexportReason?.trim() || null;
    const storedResult = (stored: StoredBatchWithItems) => {
      assertSameIdempotentRequest(stored, input, applicationDate, reason);
      return buildDefinitiveResultFromStoredBatch(stored);
    };

    // Etapa 15L.4 §23/§24: atajo de idempotencia — un reintento con la MISMA
    // key nunca vuelve a validar ni crea una versión nueva (FN3 §15: siempre
    // que sea el mismo pedido).
    const existing = await finnegansExportBatchRepository.findByIdempotencyKey(input.idempotencyKey);
    if (existing) return storedResult(existing);

    // Chequeo temprano del motivo; la regla autoritativa se vuelve a aplicar con
    // la versión asignada dentro de la transacción (FN3 §14). FN3 §15: antes de
    // rechazar se resuelve la idempotencia — el lote que falta puede ser el de
    // un pedido simultáneo con esta misma key, que ya terminó.
    if (!reason && (await finnegansExportBatchRepository.hasAnyBatch(input.period))) {
      const winner = await finnegansExportBatchRepository.findByIdempotencyKey(input.idempotencyKey);
      if (winner) return storedResult(winner);
      throw new AppError("Reexportar este período requiere indicar un motivo.", 400, "FINNEGANS_EXPORT_REASON_REQUIRED");
    }

    const { rows, readiness } = await buildDataset(input.period, input.employeeId);
    assertDatasetReady(rows, readiness);

    const validated = prepareExportContent(rows, applicationDate);
    // FN4 §20: el límite de BIFF8 se controla antes de cualquier efecto…
    if (validated.importResult) assertXlsRowLimit(validated.snapshots.length);
    if (validated.importResult) assertXlsCellLengths(validated.importResult.rows);
    if (validated.importResult) assertConfirmedContent(validated.fingerprint, validated.importResult.warnings, input.confirmationFingerprint);

    const lockedPairs = [...new Set(rows.map((entry) => entry.employeeId))].map((employeeId) => ({ employeeId, period: input.period }));
    // Lo que se persiste y se responde sale de la relectura bajo bloqueo.
    let final = { rows, content: validated };
    let created = false;

    // FN3 §14/§15: todo lo que puede cambiar en paralelo se revalida en la misma
    // transacción que crea el lote. Orden de bloqueos: fila del usuario
    // (FOR SHARE) → cierres de los legajos incluidos (advisory COMPARTIDO, el
    // último eslabón del orden de cobertura/cierres: un cierre o reapertura toma
    // el EXCLUSIVO y espera al commit). Con los cierres bloqueados se relee el
    // dataset y su huella (identidad de cada novedad, rangos reales, columnas,
    // fecha de aplicación y advertencias) tiene que ser la validada —y, con
    // advertencias, la confirmada—. Se guardan las filas releídas.
    const batch = await finnegansExportBatchRepository.createBatchWithItems({
      period: input.period,
      format: input.format,
      layout: validated.importResult ? "FINNEGANS_IMPORT_V1" : "LEGACY_V1",
      applicationDate: applicationDate ? argentinaCalendarDate(applicationDate) : null,
      hash: validated.hash,
      reason,
      idempotencyKey: input.idempotencyKey,
      scopeEmployeeId: input.employeeId ?? null,
      createdByUserId: audit?.userId ?? null,
      items: validated.snapshots,
    }, {
      revalidate: async (tx) => {
        if (audit?.userId) await assertExporterStillAuthorized(tx, audit.userId);
        await lockClosurePeriods(tx, lockedPairs, "SHARED");
        const current = await buildDataset(input.period, input.employeeId, tx);
        assertDatasetReady(current.rows, current.readiness);
        const content = prepareExportContent(current.rows, applicationDate);
        if (content.fingerprint !== validated.fingerprint) throw contentChangedError();
        // …y otra vez sobre las filas definitivas, antes de persistir y auditar.
        if (content.importResult) assertXlsRowLimit(content.snapshots.length);
        if (content.importResult) assertXlsCellLengths(content.importResult.rows);
        final = { rows: current.rows, content };
        return content.snapshots;
      },
      afterCreate: async (tx, created_) => {
        // Etapa 15L.4 §10 con la versión real: dos pedidos simultáneos no pueden
        // ser ambos "la primera exportación".
        if (created_.version > 1 && !reason) {
          throw new AppError("Reexportar este período requiere indicar un motivo.", 400, "FINNEGANS_EXPORT_REASON_REQUIRED");
        }
        const warnings = final.content.importResult?.warnings;
        // Etapa 15L.4 §34: el AuditLog (evento global) se mantiene además del
        // batch; FN3 §14: en la misma transacción, una sola vez por lote.
        await auditService.registerWithin(tx, {
          ...audit,
          action: "EXPORT",
          entity: "FinnegansExport",
          entityId: created_.id,
          description: `${created_.version > 1 ? "Reexportación" : "Exportación"} Finnegans (${input.format}) de ${humanizePeriodEs(input.period)}, versión ${created_.version}, ${final.rows.length} registros.${applicationDate ? ` Fecha de aplicación: ${formatApplicationDate(applicationDate)}.` : ""}${warnings?.total ? ` Advertencias confirmadas: ${describeDuplicateWarnings(warnings)}.` : ""}${reason ? ` Motivo: ${reason}` : ""}`,
          after: {
            period: input.period,
            format: input.format,
            version: created_.version,
            totalRows: final.rows.length,
            ...(warnings ? { layout: "FINNEGANS_IMPORT_V1", applicationDate, confirmedWarnings: { ...warnings } } : {}),
          } as unknown as Prisma.InputJsonValue,
        });
        created = true;
      },
    });

    // El mismo intento (misma key) ya lo creó otro pedido simultáneo: misma
    // respuesta que el atajo de idempotencia, sin auditar de nuevo.
    if (!created) return storedResult(batch as StoredBatchWithItems);
    clearAuditDerivedCaches();
    const diff = await computeDiff(batch.previousBatchId, final.content.snapshots);

    // FN3 §16: la respuesta sale de las filas persistidas (las mismas que leen el
    // reintento y el historial); en la creación se conservan los avisos D11.
    const persisted = final.content.snapshots;
    const importResult = final.content.importResult;
    return {
      period: input.period,
      rows: persisted.map(toExportRowFromSnapshot),
      ...(importResult ? { import: { ...importResult, rows: persisted.map((item, index) => importRowFromSnapshot(item, importResult.rows[index]?.aviso ?? null)) } } : {}),
      readiness: { ...readiness },
      batch: { ...toBatchSummary(batch), diff },
    };
  },

  // Etapa 15L.4 §26/§33: listado de historial, más nueva primero, con el
  // resumen de diff de cada versión contra la inmediata anterior (agregadas/
  // eliminadas/modificadas — sin diff celda por celda). Se resuelve en una
  // sola consulta con items (findManyForPeriodWithItems) en vez de N+1.
  async getHistory(query: FinnegansExportHistoryQuery): Promise<FinnegansExportHistoryResult> {
    const batches = await finnegansExportBatchRepository.findManyForPeriodWithItems(query.period);
    const itemsById = new Map(batches.map((batch) => [batch.id, batch.items]));
    return {
      period: query.period,
      batches: batches.map((batch) => ({
        ...toBatchSummary(batch),
        diff: diffBatchItems(batch.previousBatchId ? (itemsById.get(batch.previousBatchId) ?? null) : null, batch.items),
      })),
    };
  },

  // Etapa 15L.4 §27: detalle de un batch — metadata + snapshot de filas +
  // diff contra el anterior si existe.
  async getHistoryDetail(batchId: string): Promise<FinnegansExportHistoryDetailResult> {
    const batch = await finnegansExportBatchRepository.findByIdWithItems(batchId);
    if (!batch) {
      throw new AppError("Finnegans export batch not found", 404, "FINNEGANS_EXPORT_BATCH_NOT_FOUND");
    }
    const diff = await computeDiff(batch.previousBatchId, batch.items);
    return { batch: toBatchSummary(batch), rows: batch.items.map(toExportRowFromSnapshot), import: importFromStoredBatch(batch), diff };
  },
};
