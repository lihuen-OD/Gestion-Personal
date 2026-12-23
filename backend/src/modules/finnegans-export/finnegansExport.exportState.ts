import type { ApprovalStatus } from "@prisma/client";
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

/**
 * Columnas que se comparan: las del formato de importación salvo FECHAAPLICACION,
 * que se elige para todo el archivo. DATOADICIONAL y DESCRIPCION sólo existen en
 * FINNEGANS_IMPORT_V1: contra un lote LEGACY_V1 se comparan las columnas en común.
 */
function sameContent(entry: DatasetRow, last: PeriodExportedItem): boolean {
  const current = toImportRow(entry, "");
  const common =
    current.LEGAJO === last.legajo &&
    current.NOVEDAD === last.noveltyCode &&
    current.CENTROCOSTO === last.costCenter &&
    current.VALOR1 === last.value1 &&
    current.FECHADESDE === last.validFrom &&
    current.FECHAHASTA === last.validTo;
  if (!common || last.layout !== "FINNEGANS_IMPORT_V1") return common;
  return current.DATOADICIONAL === last.additionalData && current.DESCRIPCION === last.description;
}

export function rowExportState(entry: DatasetRow, last: PeriodExportedItem | undefined): FinnegansRowExportState {
  if (!last) return { status: "NEW", fileCount: 0, lastBatchId: null };
  return { status: sameContent(entry, last) ? "EXPORTED" : "MODIFIED", fileCount: last.fileCount, lastBatchId: last.batchId };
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
  const exportedByNovelty = new Map<string, PeriodExportedItem>();
  for (const item of exported) if (item.noveltyId) exportedByNovelty.set(item.noveltyId, item);
  const states = rows.map((entry) => rowExportState(entry, entry.row.sourceId ? exportedByNovelty.get(entry.row.sourceId) : undefined));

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
