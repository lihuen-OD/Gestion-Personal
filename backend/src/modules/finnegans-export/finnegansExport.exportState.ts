import type { ApprovalStatus, FinnegansExportLayout } from "@prisma/client";
import type { PeriodExportedItem } from "./finnegansExport.batch.repository";
import { toImportRow } from "./finnegansExport.import";
import type { DatasetRow } from "./finnegansExport.rows";

/**
 * FN6 (docs/plans/FINNEGANS_NOVELTIES_INTEGRATION_PLAN.md §24): situación de
 * cada novedad frente a los archivos generados del período. "Exportada" quiere
 * decir que se incluyó en un archivo generado; nunca que Finnegans la importó.
 *   - NEW: ningún archivo del período la incluyó.
 *   - EXPORTED: la última inclusión tiene el mismo contenido que hoy.
 *   - MODIFIED: el contenido cambió desde la última inclusión.
 */
export type FinnegansExportStatus = "NEW" | "EXPORTED" | "MODIFIED";

export interface FinnegansRowExportState {
  status: FinnegansExportStatus;
  /** Archivos generados del período que incluyeron la novedad (0 si es nueva). */
  fileCount: number;
  /** Lote de la última inclusión (ver `exportBatches` de la vista previa); null si es nueva. */
  lastBatchId: string | null;
}

/** Por qué una novedad incluida en un archivo del período ya no es candidata. */
export type FinnegansRetiredReason = "REJECTED" | "DELETED" | "NOT_APPROVED" | "NO_LONGER_EXPORTED";

/** FN6: novedad incluida en un archivo del período que hoy no se exportaría. Sólo informativa. */
export interface FinnegansRetiredExport {
  reason: FinnegansRetiredReason;
  sourceId?: string;
  employeeId: string;
  legajo: string;
  employeeName: string;
  detail: string;
  noveltyCode: string;
  value1: string;
  validFrom: string;
  validTo: string;
  fileCount: number;
  lastBatchId: string;
}

/** Lote referenciado por las filas de la vista previa (fecha y usuario de la última inclusión). */
export interface FinnegansExportBatchRef {
  id: string;
  version: number;
  createdAt: string;
  createdByName: string | null;
}

/** Columnas exportadas que se comparan entre una novedad y su última inclusión. */
export interface ExportedContent {
  legajo: string;
  noveltyCode: string;
  costCenter: string;
  value1: string;
  validFrom: string;
  validTo: string;
  /** Sólo FINNEGANS_IMPORT_V1. */
  additionalData?: string;
  description?: string;
}

/**
 * Columnas que se comparan: las del formato de importación salvo FECHAAPLICACION,
 * que se elige para todo el archivo. DATOADICIONAL y DESCRIPCION sólo existen en
 * FINNEGANS_IMPORT_V1: si alguno de los dos lados es LEGACY_V1 se comparan las
 * columnas en común.
 */
export function sameExportedContent(current: ExportedContent, currentLayout: FinnegansExportLayout, previous: ExportedContent, previousLayout: FinnegansExportLayout): boolean {
  const common =
    current.legajo === previous.legajo &&
    current.noveltyCode === previous.noveltyCode &&
    current.costCenter === previous.costCenter &&
    current.value1 === previous.value1 &&
    current.validFrom === previous.validFrom &&
    current.validTo === previous.validTo;
  if (!common || currentLayout !== "FINNEGANS_IMPORT_V1" || previousLayout !== "FINNEGANS_IMPORT_V1") return common;
  return (current.additionalData ?? "") === (previous.additionalData ?? "") && (current.description ?? "") === (previous.description ?? "");
}

/** Contenido de una fila candidata en el formato de importación (independiente del formato pedido). */
function rowContent(entry: DatasetRow): ExportedContent {
  const row = toImportRow(entry, "");
  return { legajo: row.LEGAJO, noveltyCode: row.NOVEDAD, costCenter: row.CENTROCOSTO, value1: row.VALOR1, validFrom: row.FECHADESDE, validTo: row.FECHAHASTA, additionalData: row.DATOADICIONAL, description: row.DESCRIPCION };
}

export function rowExportState(entry: DatasetRow, last: PeriodExportedItem | undefined): FinnegansRowExportState {
  if (!last) return { status: "NEW", fileCount: 0, lastBatchId: null };
  const same = sameExportedContent(rowContent(entry), "FINNEGANS_IMPORT_V1", last, last.layout);
  return { status: same ? "EXPORTED" : "MODIFIED", fileCount: last.fileCount, lastBatchId: last.batchId };
}

/** Estado de cada fila frente a la última inclusión de su novedad en el período (filas sin novedad: nuevas). */
export function rowExportStates(rows: readonly DatasetRow[], exported: readonly PeriodExportedItem[]): FinnegansRowExportState[] {
  const exportedByNovelty = new Map<string, PeriodExportedItem>();
  for (const item of exported) if (item.noveltyId) exportedByNovelty.set(item.noveltyId, item);
  return rows.map((entry) => rowExportState(entry, entry.row.sourceId ? exportedByNovelty.get(entry.row.sourceId) : undefined));
}

/**
 * FN6, D19: composición de un archivo generado. Cada fila es nueva (ningún
 * archivo anterior del período la incluyó), reexportada sin cambios o
 * reexportada con cambios respecto de su última inclusión.
 */
export interface FinnegansBatchComposition {
  new: number;
  reexportedUnchanged: number;
  reexportedModified: number;
}

/** Fila de lote con lo necesario para la composición. */
export interface ComposableItem extends ExportedContent {
  noveltyId: string | null;
  employeeId: string;
  detail: string;
}

/**
 * Misma clave que `findLatestExportsByNovelty` (SQL): la novedad o, si se
 * eliminó (`noveltyId` null por SetNull), legajo interno, código, detalle,
 * vigencia y valor.
 */
export function exportKeyOf(item: ComposableItem): string {
  return item.noveltyId ?? ["sin-novedad", item.employeeId, item.noveltyCode, item.detail, item.validFrom, item.validTo, item.value1].join("|");
}

type PriorExport = ExportedContent & { layout: FinnegansExportLayout };

/** Composición de las filas de un archivo frente a la última inclusión anterior de cada una (`prior`, por `exportKeyOf`). */
export function batchComposition(items: readonly ComposableItem[], layout: FinnegansExportLayout, prior: ReadonlyMap<string, PriorExport>): FinnegansBatchComposition {
  const composition: FinnegansBatchComposition = { new: 0, reexportedUnchanged: 0, reexportedModified: 0 };
  for (const item of items) {
    const previous = prior.get(exportKeyOf(item));
    if (!previous) composition.new += 1;
    else if (sameExportedContent(item, layout, previous, previous.layout)) composition.reexportedUnchanged += 1;
    else composition.reexportedModified += 1;
  }
  return composition;
}

/** Última inclusión por clave, desde la consulta agregada (`findLatestExportsByNovelty`). */
export function priorExportsByKey(exported: readonly PeriodExportedItem[]): Map<string, PriorExport> {
  return new Map(exported.map((item) => [item.exportKey, item]));
}

/**
 * Composición de todos los lotes de un período, en memoria y en orden de
 * versión: cada lote se compara con la última inclusión anterior de cada fila.
 */
export function periodCompositions(batches: ReadonlyArray<{ id: string; version: number; layout: FinnegansExportLayout; items: readonly ComposableItem[] }>): Map<string, FinnegansBatchComposition> {
  const prior = new Map<string, PriorExport>();
  const result = new Map<string, FinnegansBatchComposition>();
  for (const batch of [...batches].sort((left, right) => left.version - right.version)) {
    result.set(batch.id, batchComposition(batch.items, batch.layout, prior));
    for (const item of batch.items) prior.set(exportKeyOf(item), { ...item, layout: batch.layout });
  }
  return result;
}

function retiredReason(item: PeriodExportedItem, statusById: ReadonlyMap<string, ApprovalStatus>): FinnegansRetiredReason {
  const status = item.noveltyId ? statusById.get(item.noveltyId) : undefined;
  if (!status) return "DELETED";
  if (status === "RECHAZADO") return "REJECTED";
  return status === "APROBADO" ? "NO_LONGER_EXPORTED" : "NOT_APPROVED";
}

/**
 * Estados de las filas candidatas y novedades exportadas que ya no lo son. Las
 * filas se emparejan por novedad (una fila por novedad y período); una fila sin
 * novedad nunca se empareja.
 */
export function resolvePeriodExportState(rows: readonly DatasetRow[], exported: readonly PeriodExportedItem[], statusById: ReadonlyMap<string, ApprovalStatus>) {
  const states = rowExportStates(rows, exported);

  const candidateIds = new Set(rows.map((entry) => entry.row.sourceId).filter((id): id is string => !!id));
  const retired: FinnegansRetiredExport[] = exported
    .filter((item) => !item.noveltyId || !candidateIds.has(item.noveltyId))
    .map((item) => ({
      reason: retiredReason(item, statusById),
      ...(item.noveltyId ? { sourceId: item.noveltyId } : {}),
      employeeId: item.employeeId,
      legajo: item.legajo,
      employeeName: item.employeeName,
      detail: item.detail,
      noveltyCode: item.noveltyCode,
      value1: item.value1,
      validFrom: item.validFrom,
      validTo: item.validTo,
      fileCount: item.fileCount,
      lastBatchId: item.batchId,
    }));

  // Sólo los lotes referenciados, una vez cada uno.
  const referenced = new Set([...states.map((state) => state.lastBatchId), ...retired.map((item) => item.lastBatchId)].filter((id): id is string => !!id));
  const batches = new Map<string, FinnegansExportBatchRef>();
  for (const item of exported) {
    if (referenced.has(item.batchId) && !batches.has(item.batchId)) {
      batches.set(item.batchId, { id: item.batchId, version: item.version, createdAt: item.createdAt.toISOString(), createdByName: item.createdByName });
    }
  }
  return { states, retired, exportBatches: [...batches.values()].sort((left, right) => right.version - left.version) };
}

/** Novedades exportadas que ya no son candidatas y todavía existen: se consulta su estado actual. */
export function retiredNoveltyIds(rows: readonly DatasetRow[], exported: readonly PeriodExportedItem[]): string[] {
  const candidateIds = new Set(rows.map((entry) => entry.row.sourceId));
  return [...new Set(exported.map((item) => item.noveltyId).filter((id): id is string => !!id && !candidateIds.has(id)))];
}
