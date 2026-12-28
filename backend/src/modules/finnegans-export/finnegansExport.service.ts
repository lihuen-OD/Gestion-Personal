import type { FinnegansExportFormat, FinnegansExportLayout, Prisma } from "@prisma/client";
import { AppError } from "../../shared/errors/AppError";
import { humanizePeriodEs } from "../../shared/datetime/argentinaTime";
import { isMonthlyClosureApproved } from "../../shared/monthlyClosure/closureLock";
import type { AuditContext } from "../audit/audit.service";
import { auditService, clearAuditDerivedCaches } from "../audit/audit.service";
import { lockClosurePeriods } from "../../shared/monthlyClosure/closurePeriodGuard";
import type { PrismaTransactionClient } from "../../shared/prisma/client";
import { roles } from "../../shared/security/roles";
import { FINNEGANS_EXPORT_CANDIDATE_LIMIT, finnegansExportRepository, type ExportableNoveltiesFilter, type FinnegansExportClosure, type FinnegansExportNovelty } from "./finnegansExport.repository";
import { frozenAllowsDateRangeOf, frozenFinnegansConfigOf, frozenFinnegansExtrasOf } from "../workforce-management/closureSnapshot";
import { argentinaCalendarDate, calendarDateKey, todayArgentinaDateKey } from "../../shared/datetime/argentinaTime";
import { buildReadinessSummary, type FinnegansBlockFix, type FinnegansReadinessReasonCode, type FinnegansReadinessSummary } from "./finnegansExport.readiness";
import {
  batchComposition,
  periodCompositions,
  priorExportsByKey,
  resolvePeriodExportState,
  retiredNoveltyIds,
  rowExportStates,
  type FinnegansBatchComposition,
  type FinnegansExportBatchRef,
  type FinnegansRetiredExport,
  type FinnegansRowExportState,
} from "./finnegansExport.exportState";
import { buildFinnegansNoveltyExportRows, effectivePeriodStrategy, type DatasetRow, type FinnegansExportCandidate, type FinnegansExportRow } from "./finnegansExport.rows";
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
import { computeConfirmationFingerprint, computeExportHash, computeImportHash, computeSelectionHash } from "./finnegansExport.hash";
import { diffBatchItems, type BatchDiffSummary } from "./finnegansExport.diff";
import type { FinnegansExportHistoryQuery, FinnegansExportQuery, FinnegansExportRequest, FinnegansSelectionReviewRequest } from "./finnegansExport.schemas";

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
  /**
   * `version > 1`: no es el primer archivo del período. FN6: no implica que el
   * archivo repita novedades; eso lo dice `composition` (D19).
   */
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
  /** FN6-5: qué corregir para desbloquearla (la novedad o la configuración de su tipo). */
  fixes: FinnegansBlockFix[];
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

/** FN6-3: fila de la revisión — la fila exacta que se guardará, con su estado de exportación y el aviso D17. */
export type FinnegansSelectionReviewRow = FinnegansExportRow & {
  exportState: FinnegansRowExportState;
  rangeInProgress: boolean;
};

/**
 * FN6 (§24, D18): revisión de una selección, sólo lectura. `composition` es la
 * del archivo que se generaría (D19); `confirmationFingerprint` es lo que la
 * exportación tiene que enviar. Si `requiresReexportConfirmation`, la
 * exportación exige además `acknowledgePreviouslyExported` y un motivo.
 *
 * FN6-3: `rows` (y en XLS `import`) son exactamente las filas que la
 * exportación guardará y responderá si la huella sigue siendo la misma: salen
 * de los mismos snapshots que cubre la huella y se arman con las mismas
 * funciones que la respuesta de la creación, el reintento y el historial. La
 * confirmación se muestra con estas filas, nunca con las de la vista previa.
 */
export type FinnegansSelectionReviewResult = {
  period: string;
  format: FinnegansExportFormat;
  layout: FinnegansExportLayout;
  /** "YYYY-MM-DD"; null fuera de XLS. */
  applicationDate: string | null;
  selectionHash: string;
  confirmationFingerprint: string;
  selectedCount: number;
  composition: FinnegansBatchComposition;
  /** D17: filas cuyo rango termina hoy o después (se exportan, con aviso). */
  rangeInProgressCount: number;
  requiresReexportConfirmation: boolean;
  rows: FinnegansSelectionReviewRow[];
  /** Sólo XLS: las nueve columnas, los avisos D11 y su resumen, como se exportarán. */
  import?: FinnegansImportLayoutResult;
};

export type FinnegansExportDefinitiveResult = {
  period: string;
  rows: FinnegansExportRow[];
  import?: FinnegansImportLayoutResult;
  readiness: FinnegansReadinessSummary;
  batch: FinnegansExportBatchSummary & { diff: BatchDiffSummary | null; composition: FinnegansBatchComposition };
};

export type FinnegansExportHistoryEntry = FinnegansExportBatchSummary & { diff: BatchDiffSummary | null; composition: FinnegansBatchComposition };

export type FinnegansExportHistoryResult = {
  period: string;
  batches: FinnegansExportHistoryEntry[];
};

export type FinnegansExportHistoryDetailResult = {
  batch: FinnegansExportBatchSummary;
  rows: FinnegansExportRow[];
  import?: FinnegansImportLayoutResult;
  diff: BatchDiffSummary | null;
  composition: FinnegansBatchComposition;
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
): FinnegansExportCandidate[] {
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
    // FN6-5 (§24.12): si admitía rango también sale del cierre (null = snapshot anterior, desconocido).
    return [frozen ? { ...item, noveltyType, frozenConfig: { allowsDateRange: frozenAllowsDateRangeOf(frozen) } } : { ...item, noveltyType }];
  });
}

async function buildDataset(period: string, filter: ExportableNoveltiesFilter = {}, db?: PrismaTransactionClient): Promise<{ rows: DatasetRow[]; readiness: FinnegansReadinessSummary }> {
  const fetched = await finnegansExportRepository.findExportableNovelties(period, filter, db);
  // FN6: el conjunto candidato nunca se recorta en silencio.
  if (fetched.length > FINNEGANS_EXPORT_CANDIDATE_LIMIT) {
    throw new AppError(
      `El período supera el máximo de ${FINNEGANS_EXPORT_CANDIDATE_LIMIT.toLocaleString("es-AR")} novedades candidatas que procesa una exportación.`,
      422,
      "FINNEGANS_EXPORT_TOO_MANY_CANDIDATES",
      { limit: FINNEGANS_EXPORT_CANDIDATE_LIMIT },
    );
  }
  // FN6, D18: una novedad no elegida nunca entra en el archivo (el repositorio ya
  // filtra por id; esto lo garantiza también acá, sin costo).
  const selected = filter.noveltyIds ? new Set(filter.noveltyIds) : null;
  const novelties = selected ? fetched.filter((item) => selected.has(item.id)) : fetched;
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
 * Contenido de una exportación a partir de las filas: snapshots a persistir y
 * hash del contenido exportable (el histórico, sin cambios).
 */
function prepareExportContent(rows: DatasetRow[], applicationDate: string | null) {
  const importLayout = applicationDate ? buildImportLayout(rows, applicationDate) : null;
  const snapshots = importLayout ? importLayout.snapshots : rows.map((entry) => toRowSnapshot(entry));
  const hash = importLayout ? importLayout.hash : computeExportHash(snapshots);
  const importResult: FinnegansImportLayoutResult | null = importLayout ? importLayout.result : null;
  const layout: FinnegansExportLayout = importLayout ? "FINNEGANS_IMPORT_V1" : "LEGACY_V1";
  return { importResult, snapshots, hash, layout };
}

type ExportContent = ReturnType<typeof prepareExportContent>;

/**
 * FN6 (§24, D18): una selección resuelta. Las filas salen del mismo dataset que
 * la vista previa, limitado a las novedades elegidas (las reglas del período,
 * D15–D17, no cambian). `missingIds` = elegidas que hoy no son candidatas.
 * `composition` compara cada fila del archivo con su última inclusión en el
 * período (D19). La huella (FN3 §15) suma la selección y, por fila, cuántos
 * archivos la incluyeron y cuál fue el último: si otra exportación la incluye
 * después de la revisión, la huella cambia.
 */
async function buildSelection(period: string, noveltyIds: readonly string[], applicationDate: string | null, db?: PrismaTransactionClient) {
  const [{ rows, readiness }, exported] = await Promise.all([
    buildDataset(period, { noveltyIds }, db),
    finnegansExportBatchRepository.findLatestExportsByNovelty(period, { noveltyIds }, db),
  ]);
  const present = new Set(rows.map((entry) => entry.row.sourceId));
  const missingIds = noveltyIds.filter((id) => !present.has(id));
  const content = prepareExportContent(rows, applicationDate);
  const states = rowExportStates(rows, exported);
  const composition = batchComposition(content.snapshots, content.layout, priorExportsByKey(exported));
  const selectionHash = computeSelectionHash(noveltyIds);
  const fingerprint = computeConfirmationFingerprint({
    layout: content.layout,
    applicationDate,
    warnings: content.importResult ? { ...content.importResult.warnings } : null,
    selectionHash,
    rows: rows.map((entry, index) => ({
      noveltyId: entry.row.sourceId ?? null,
      employeeId: entry.employeeId,
      rangeFrom: entry.rangeFromKey,
      rangeTo: entry.rangeToKey,
      columns: snapshotColumns(content.snapshots[index]!),
      employeeName: content.snapshots[index]!.employeeName,
      detail: content.snapshots[index]!.detail,
      warning: content.importResult?.rows[index]?.aviso ?? null,
      fileCount: states[index]!.fileCount,
      lastBatchId: states[index]!.lastBatchId,
    })),
  });
  return { rows, readiness, missingIds, content, states, composition, selectionHash, fingerprint };
}

type ResolvedSelection = Awaited<ReturnType<typeof buildSelection>>;

/**
 * FN3 §16 / FN6-3: nueve columnas desde los snapshots que se guardan, con los
 * avisos D11 de la relectura. Lo usan la revisión y la respuesta de la creación.
 */
function importFromSnapshots(snapshots: readonly CreateBatchItemInput[], importResult: FinnegansImportLayoutResult | null): FinnegansImportLayoutResult | undefined {
  if (!importResult) return undefined;
  return { ...importResult, rows: snapshots.map((item, index) => importRowFromSnapshot(item, importResult.rows[index]?.aviso ?? null)) };
}

/** FN6-3: lo que la revisión muestra — las filas que se guardarán, con su estado de exportación y el aviso D17. */
function reviewedRows(selection: ResolvedSelection): FinnegansSelectionReviewRow[] {
  const today = todayArgentinaDateKey();
  return selection.content.snapshots.map((item, index) => ({
    ...toExportRowFromSnapshot(item),
    exportState: selection.states[index]!,
    rangeInProgress: selection.rows[index]!.rangeToKey >= today,
  }));
}

const reexportedCount = (composition: FinnegansBatchComposition) => composition.reexportedUnchanged + composition.reexportedModified;

/** "3 novedades (2 nuevas, 1 reexportada con cambios)". */
function describeComposition(total: number, composition: FinnegansBatchComposition) {
  const plural = (count: number, singular: string, pluralForm: string) => `${count} ${count === 1 ? singular : pluralForm}`;
  const parts = [
    composition.new ? plural(composition.new, "nueva", "nuevas") : null,
    composition.reexportedUnchanged ? plural(composition.reexportedUnchanged, "reexportada sin cambios", "reexportadas sin cambios") : null,
    composition.reexportedModified ? plural(composition.reexportedModified, "reexportada con cambios", "reexportadas con cambios") : null,
  ].filter(Boolean);
  return `${plural(total, "novedad", "novedades")}${parts.length ? ` (${parts.join(", ")})` : ""}`;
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

/**
 * FN6, D19: composición de un lote guardado frente a los lotes anteriores del
 * período (una consulta acotada a sus novedades; la v1 no tiene anteriores).
 */
async function storedBatchComposition(batch: { period: string; version: number; layout: FinnegansExportLayout; items: StoredBatchItem[] }): Promise<FinnegansBatchComposition> {
  if (batch.version === 1 || !batch.items.length) return { new: batch.items.length, reexportedUnchanged: 0, reexportedModified: 0 };
  const noveltyIds = [...new Set(batch.items.map((item) => item.noveltyId).filter((id): id is string => !!id))];
  const includeUnlinked = batch.items.some((item) => !item.noveltyId);
  const prior = await finnegansExportBatchRepository.findLatestExportsByNovelty(batch.period, { noveltyIds, includeUnlinked, beforeVersion: batch.version });
  return batchComposition(batch.items, batch.layout, priorExportsByKey(prior));
}

// Etapa 15L.4 §23/§24: mismo idempotencyKey ya usado → se reconstruye la
// MISMA respuesta desde lo persistido, sin volver a validar readiness/cierre
// ni crear una versión nueva. Esto es deliberadamente distinto de una
// reexportación voluntaria (que siempre manda una key nueva).
async function buildDefinitiveResultFromStoredBatch(batch: StoredBatchWithItems): Promise<FinnegansExportDefinitiveResult> {
  const [diff, composition] = await Promise.all([computeDiff(batch.previousBatchId, batch.items), storedBatchComposition(batch)]);
  return {
    period: batch.period,
    rows: batch.items.map(toExportRowFromSnapshot),
    import: importFromStoredBatch(batch),
    readiness: { ready: true, totalRows: batch.items.length, readyRows: batch.items.length, blockedRows: 0, reasons: [] },
    batch: { ...toBatchSummary(batch), diff, composition },
  };
}

/**
 * Etapa 15L.3A/15L.4 + cobertura (§16): readiness de la exportación definitiva;
 * FN6: sobre las filas seleccionadas (una fila bloqueada fuera de la selección
 * no impide exportar, D15). `details.noveltyIds` = las bloqueadas.
 */
function assertDatasetReady(rows: DatasetRow[], readiness: FinnegansReadinessSummary) {
  if (!readiness.ready) {
    const noveltyIds = rows.filter((entry) => !entry.ready).map((entry) => entry.row.sourceId).filter((id): id is string => !!id);
    // Etapa 9 de cobertura: una cobertura en revisión nunca sale como definitiva.
    const reviewDays = rows.reduce((sum, entry) => sum + entry.reviewDays, 0);
    if (reviewDays > 0) {
      throw new AppError(
        `No se puede generar la exportación porque hay ${reviewDays === 1 ? "1 día" : `${reviewDays} días`} de novedades pendientes de revisión.`,
        409,
        "FINNEGANS_EXPORT_COVERAGE_REVIEW_PENDING",
        { noveltyIds },
      );
    }
    // FN6, D15: el cierre mensual ya no bloquea; sólo los datos de las novedades.
    throw new AppError("Hay novedades seleccionadas que necesitan completar su configuración antes de exportar.", 409, "FINNEGANS_EXPORT_NOT_READY", { noveltyIds });
  }
}

/**
 * FN6, D18: toda novedad elegida tiene que ser hoy una candidata lista del
 * período. Las que no lo son (no aprobadas, de otro período, eliminadas, de un
 * tipo que no exporta) se informan por id, como referencia para la selección.
 */
function assertSelectionExportable(selection: ResolvedSelection) {
  const missing = selection.missingIds.length;
  if (missing) {
    throw new AppError(
      `${missing === 1 ? "Una novedad seleccionada ya no se puede exportar" : `${missing} novedades seleccionadas ya no se pueden exportar`} en este período: no está aprobada, no corresponde al período o su tipo no exporta a Finnegans. Actualizá la vista previa y revisá la selección.`,
      409,
      "FINNEGANS_EXPORT_SELECTION_NOT_EXPORTABLE",
      { noveltyIds: selection.missingIds },
    );
  }
  assertDatasetReady(selection.rows, selection.readiness);
}

/** FN4 §20: límites de BIFF8 (filas y celdas), antes de cualquier efecto. */
function assertXlsLimits(content: ExportContent) {
  if (!content.importResult) return;
  assertXlsRowLimit(content.snapshots.length);
  assertXlsCellLengths(content.importResult.rows);
}

/**
 * FN6 (§24, reemplaza 15L.4 §10): confirmación y motivo sólo cuando la
 * selección incluye novedades que ya salieron en un archivo del período. Que
 * el período tenga otros lotes no alcanza: una selección de novedades nuevas
 * nunca los pide. La longitud del motivo la valida el schema.
 */
function assertReexportConfirmed(composition: FinnegansBatchComposition, acknowledged: boolean | undefined, reason: string | null) {
  const reexported = reexportedCount(composition);
  if (!reexported) return;
  if (acknowledged !== true) {
    throw new AppError(
      `La selección incluye ${reexported === 1 ? "1 novedad que ya se incluyó" : `${reexported} novedades que ya se incluyeron`} en archivos generados de este período. Confirmá la reexportación para continuar.`,
      409,
      "FINNEGANS_EXPORT_REEXPORT_CONFIRMATION_REQUIRED",
      { composition: { ...composition } },
    );
  }
  if (!reason) {
    throw new AppError("Reexportar novedades ya incluidas en archivos del período requiere indicar un motivo.", 400, "FINNEGANS_EXPORT_REASON_REQUIRED");
  }
}

/**
 * FN3 §14: el rol del usuario puede cambiar entre el middleware y el commit.
 * Dentro de la transacción del lote (`tx`), `FOR SHARE` sobre su fila (mismo
 * criterio que el módulo de usuarios, que cambia rol y estado con `FOR UPDATE`).
 * FN6-3: también antes de devolver un lote ya guardado (atajo de idempotencia o
 * lote ganador), sin bloqueo: quien perdió el permiso recibe 403, nunca un lote.
 */
async function assertExporterAuthorized(userId: string | null | undefined, tx?: PrismaTransactionClient) {
  if (!userId) return;
  const user = await finnegansExportRepository.findUserAccess(userId, { lock: !!tx }, tx);
  if (!user || user.role !== roles.rrhh || user.status !== "ACTIVO") {
    throw new AppError("You do not have permission to perform this action", 403, "FORBIDDEN");
  }
}

type StoredBatchWithItems = NonNullable<Awaited<ReturnType<typeof finnegansExportBatchRepository.findByIdempotencyKey>>>;

/**
 * FN3 §15: una key sólo identifica el mismo pedido. Si el lote guardado con
 * esa key es de otro período, formato, fecha de aplicación, motivo o selección
 * (FN6, D20: `selectionHash`), el pedido es incompatible: 409, sin devolver un
 * lote que no pidió. Un lote anterior a FN6 (todo el período o un legajo, D14)
 * no tiene selección y nunca coincide.
 */
function assertSameIdempotentRequest(stored: StoredBatchWithItems, input: FinnegansExportRequest, applicationDate: string | null, reason: string | null, selectionHash: string) {
  const storedDate = stored.applicationDate ? calendarDateKey(stored.applicationDate) : null;
  if (
    stored.period !== input.period
    || stored.format !== input.format
    || storedDate !== applicationDate
    || (stored.reason ?? null) !== reason
    || stored.scopeEmployeeId !== null
    || stored.selectionHash !== selectionHash
  ) {
    throw new AppError("Esta exportación ya se registró con otros datos. Volvé a la vista previa y generala de nuevo.", 409, "FINNEGANS_EXPORT_IDEMPOTENCY_KEY_CONFLICT");
  }
}

const CONTENT_CHANGED = "FINNEGANS_EXPORT_CONTENT_CHANGED";

function contentChangedError() {
  return new AppError(
    "Las novedades seleccionadas, su configuración o los archivos generados del período cambiaron desde la revisión. Volvé a revisar la selección antes de exportar.",
    409,
    CONTENT_CHANGED,
  );
}

/**
 * FN6 (§24): genera el archivo de una selección ya revisada.
 *
 * Antes de cualquier efecto: cada novedad exportable, límites del formato, la
 * huella igual a la de la revisión y, si la selección repite novedades,
 * confirmación y motivo.
 *
 * En la transacción que crea el lote (FN3 §14/§15), en este orden:
 *   1. fila del usuario (`FOR SHARE`): el rol no cambia hasta el commit;
 *   2. lock EXCLUSIVO de exportación del período: las exportaciones del mismo
 *      período se serializan, así el estado de exportación releído no cambia;
 *   3. cierres de los legajos (advisory COMPARTIDO): un cierre o reapertura
 *      espera al commit (cambiaría la configuración congelada, D16);
 *   4. novedades elegidas y sus tipos (`FOR SHARE`, en orden): ninguna se
 *      edita, aprueba, rechaza o elimina, ni cambia la configuración de su tipo,
 *      hasta el commit.
 * Con todo bloqueado se relee la selección: tiene que seguir siendo exportable
 * y con la misma huella; si no, 409 sin escribir nada. Se guardan las filas
 * releídas. Los datos del legajo (legajo Finnegans, centro de costo) y la
 * cobertura diaria no se bloquean: un cambio que confirme después se verá como
 * novedad modificada en la vista previa siguiente.
 */
async function exportSelection(
  input: FinnegansExportRequest,
  request: { applicationDate: string | null; reason: string | null; selectionHash: string },
  audit: AuditContext | undefined,
  storedResult: (stored: StoredBatchWithItems) => Promise<FinnegansExportDefinitiveResult>,
): Promise<FinnegansExportDefinitiveResult> {
  const { applicationDate, reason, selectionHash } = request;
  const validated = await buildSelection(input.period, input.noveltyIds, applicationDate);
  assertSelectionExportable(validated);
  assertXlsLimits(validated.content);
  if (validated.fingerprint !== input.confirmationFingerprint) throw contentChangedError();
  assertReexportConfirmed(validated.composition, input.acknowledgePreviouslyExported, reason);

  const lockedPairs = [...new Set(validated.rows.map((entry) => entry.employeeId))].map((employeeId) => ({ employeeId, period: input.period }));
  // Lo que se persiste, se audita y se responde sale de la relectura bajo bloqueo.
  let final: ResolvedSelection = validated;
  let created = false;

  const batch = await finnegansExportBatchRepository.createBatchWithItems({
    period: input.period,
    format: input.format,
    layout: validated.content.layout,
    applicationDate: applicationDate ? argentinaCalendarDate(applicationDate) : null,
    hash: validated.content.hash,
    reason,
    idempotencyKey: input.idempotencyKey,
    // D20: selección, sin alcance por legajo.
    scopeEmployeeId: null,
    selectionHash,
    createdByUserId: audit?.userId ?? null,
    items: validated.content.snapshots,
  }, {
    revalidate: async (tx) => {
      await assertExporterAuthorized(audit?.userId, tx);
      await finnegansExportBatchRepository.lockPeriodExports(tx, input.period);
      await lockClosurePeriods(tx, lockedPairs, "SHARED");
      await finnegansExportRepository.lockSelectedNovelties(tx, input.noveltyIds);
      const current = await buildSelection(input.period, input.noveltyIds, applicationDate, tx);
      if (current.missingIds.length || !current.readiness.ready || current.fingerprint !== validated.fingerprint) throw contentChangedError();
      // Misma huella = mismas columnas y mismo estado de exportación; se
      // vuelven a aplicar sobre las filas definitivas por las dudas.
      assertXlsLimits(current.content);
      assertReexportConfirmed(current.composition, input.acknowledgePreviouslyExported, reason);
      final = current;
      return current.content.snapshots;
    },
    afterCreate: async (tx, created_) => {
      const warnings = final.content.importResult?.warnings;
      // Etapa 15L.4 §34: el AuditLog (evento global) se mantiene además del
      // batch; FN3 §14: en la misma transacción, una sola vez por lote. FN6:
      // "generó el archivo", nunca "importó en Finnegans".
      await auditService.registerWithin(tx, {
        ...audit,
        action: "EXPORT",
        entity: "FinnegansExport",
        entityId: created_.id,
        description: `Se generó el archivo Finnegans (${input.format}) de ${humanizePeriodEs(input.period)}, versión ${created_.version}, con ${describeComposition(final.rows.length, final.composition)}.${applicationDate ? ` Fecha de aplicación: ${formatApplicationDate(applicationDate)}.` : ""}${warnings?.total ? ` Advertencias confirmadas: ${describeDuplicateWarnings(warnings)}.` : ""}${reason ? ` Motivo: ${reason}` : ""}`,
        after: {
          period: input.period,
          format: input.format,
          version: created_.version,
          totalRows: final.rows.length,
          selectionHash,
          composition: { ...final.composition },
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
    ...(importResult ? { import: importFromSnapshots(persisted, importResult) } : {}),
    readiness: { ...final.readiness },
    batch: { ...toBatchSummary(batch), diff, composition: final.composition },
  };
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
      buildDataset(query.period, { employeeId: query.employeeId }),
      finnegansExportBatchRepository.findLatestForPeriod(query.period),
      finnegansExportBatchRepository.findLatestExportsByNovelty(query.period, { employeeId: query.employeeId }),
    ]);
    // FN6: la huella de confirmación ya no sale de la vista previa sino de la revisión de la selección.
    const { importResult, hash, layout } = prepareExportContent(rows, applicationDate);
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
      fixes: entry.fixes ?? [],
      rangeInProgress: entry.rangeToKey >= today,
      exportState: states[index]!,
    }));

    return { period: query.period, rows: previewRows, ...(importResult ? { import: importResult } : {}), readiness, hash, lastExport, exportBatches, retired };
  },

  /**
   * FN6 (§24, D18): revisión previa de una selección, sólo lectura (no crea
   * nada ni audita). Valida que cada novedad elegida sea exportable y los
   * límites del formato, y devuelve el desglose, los avisos y la huella que la
   * exportación tiene que enviar.
   */
  async reviewSelection(input: FinnegansSelectionReviewRequest): Promise<FinnegansSelectionReviewResult> {
    const applicationDate = input.format === "XLS" ? resolveApplicationDate(input.period, input.applicationDate) : null;
    const selection = await buildSelection(input.period, input.noveltyIds, applicationDate);
    assertSelectionExportable(selection);
    assertXlsLimits(selection.content);
    const rows = reviewedRows(selection);
    const importLayout = importFromSnapshots(selection.content.snapshots, selection.content.importResult);
    return {
      period: input.period,
      format: input.format,
      layout: selection.content.layout,
      applicationDate,
      selectionHash: selection.selectionHash,
      confirmationFingerprint: selection.fingerprint,
      selectedCount: selection.rows.length,
      composition: selection.composition,
      rangeInProgressCount: rows.filter((row) => row.rangeInProgress).length,
      requiresReexportConfirmation: reexportedCount(selection.composition) > 0,
      rows,
      ...(importLayout ? { import: importLayout } : {}),
    };
  },

  // Etapa 15L.4 §3/§18 + FN6: exporta la selección revisada. Revalida todo desde
  // cero (nunca confía en la revisión, sólo compara su huella) y deja evidencia
  // persistente (batch + items snapshot) además del AuditLog.
  async exportDefinitive(input: FinnegansExportRequest, audit?: AuditContext): Promise<FinnegansExportDefinitiveResult> {
    // FN6 (D20, §24.6): un lote guarda un alcance por legajo (D14) o una
    // selección, nunca ambos; la base no lo restringe, lo garantiza el servicio.
    if (input.employeeId) {
      throw new AppError("La exportación por selección no admite filtrar por legajo: elegí las novedades en la vista previa.", 400, "FINNEGANS_EXPORT_SCOPE_WITH_SELECTION");
    }
    // FN3, D3: la fecha se valida antes que todo lo demás (400, sin efectos);
    // también es parte de la identidad del pedido idempotente.
    const applicationDate = input.format === "XLS" ? resolveApplicationDate(input.period, input.applicationDate) : null;
    const reason = input.reexportReason?.trim() || null;
    const selectionHash = computeSelectionHash(input.noveltyIds);
    // FN6-3: un lote guardado sólo se devuelve a quien hoy puede exportar.
    const storedResult = async (stored: StoredBatchWithItems) => {
      await assertExporterAuthorized(audit?.userId);
      assertSameIdempotentRequest(stored, input, applicationDate, reason, selectionHash);
      return buildDefinitiveResultFromStoredBatch(stored);
    };

    // Etapa 15L.4 §23/§24: atajo de idempotencia — un reintento con la MISMA
    // key nunca vuelve a validar ni crea una versión nueva (FN3 §15: siempre
    // que sea el mismo pedido).
    const existing = await finnegansExportBatchRepository.findByIdempotencyKey(input.idempotencyKey);
    if (existing) return storedResult(existing);

    try {
      return await exportSelection(input, { applicationDate, reason, selectionHash }, audit, storedResult);
    } catch (error) {
      // FN3 §15 / FN6-3: el único rechazo que puede deberse a un pedido
      // simultáneo con esta misma key es CONTENT_CHANGED: su lote incluye las
      // mismas novedades y cambia el estado de exportación que cubre la huella
      // (en la validación previa o bajo el bloqueo). Sólo entonces se busca ese
      // lote. Cualquier otro rechazo (permiso, selección, motivo, límites) es de
      // este pedido y se propaga; un reintento con la key encuentra el lote por
      // el atajo, que también verifica el permiso.
      if (error instanceof AppError && error.code === CONTENT_CHANGED) {
        const winner = await finnegansExportBatchRepository.findByIdempotencyKey(input.idempotencyKey);
        if (winner) return storedResult(winner);
      }
      throw error;
    }
  },

  // Etapa 15L.4 §26/§33: listado de historial, más nueva primero, con el
  // resumen de diff de cada versión contra la inmediata anterior (agregadas/
  // eliminadas/modificadas — sin diff celda por celda). Se resuelve en una
  // sola consulta con items (findManyForPeriodWithItems) en vez de N+1.
  // FN6, D19: más la composición de cada lote (nuevas, reexportadas sin cambios
  // y con cambios), en memoria con los mismos items.
  async getHistory(query: FinnegansExportHistoryQuery): Promise<FinnegansExportHistoryResult> {
    const batches = await finnegansExportBatchRepository.findManyForPeriodWithItems(query.period);
    const itemsById = new Map(batches.map((batch) => [batch.id, batch.items]));
    const compositions = periodCompositions(batches);
    return {
      period: query.period,
      batches: batches.map((batch) => ({
        ...toBatchSummary(batch),
        diff: diffBatchItems(batch.previousBatchId ? (itemsById.get(batch.previousBatchId) ?? null) : null, batch.items),
        composition: compositions.get(batch.id)!,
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
    const [diff, composition] = await Promise.all([computeDiff(batch.previousBatchId, batch.items), storedBatchComposition(batch)]);
    return { batch: toBatchSummary(batch), rows: batch.items.map(toExportRowFromSnapshot), import: importFromStoredBatch(batch), diff, composition };
  },
};
