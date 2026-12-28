import { ApiError } from "../services/api/apiClient";
import { FINNEGANS_IMPORT_COLUMNS } from "./finnegansExportFile";
import type {
  FinnegansBatchComposition,
  FinnegansDuplicateWarning,
  FinnegansExportBatchRef,
  FinnegansExportStatus,
  FinnegansPreviewEntry,
  FinnegansReasonCode,
  FinnegansRetiredReason,
  FinnegansSelectionReview,
} from "../services/api/finnegansExportApiService";

// FN6-4 (docs/plans/FINNEGANS_NOVELTIES_INTEGRATION_PLAN.md §24): reglas de
// presentación de la exportación selectiva. Puras: la pantalla las usa y las
// pruebas las fijan. "Exportada" = incluida en un archivo generado desde esta
// pantalla; nunca significa que Finnegans la haya importado.

export type FinnegansExportFilter = "ALL" | "NEW" | "EXPORTED" | "MODIFIED";

export const exportFilterLabels: Record<FinnegansExportFilter, string> = {
  ALL: "Todas",
  NEW: "Sin exportar",
  EXPORTED: "Exportadas",
  MODIFIED: "Modificadas",
};

export const exportStatusBadges: Record<FinnegansExportStatus, { tone: "info" | "neutral" | "warning"; label: string }> = {
  NEW: { tone: "info", label: "Sin exportar" },
  EXPORTED: { tone: "neutral", label: "Exportada" },
  MODIFIED: { tone: "warning", label: "Modificada" },
};

/** Por qué una novedad no se puede exportar todavía (y qué hacer). */
export const reasonLabels: Record<FinnegansReasonCode, string> = {
  MISSING_LINK: "El tipo de novedad no tiene código Finnegans.",
  MISSING_VALUE_UNIT: "El tipo de novedad no tiene unidad de Valor 1.",
  MISSING_HOURS_QUANTITY: "Falta la cantidad de horas.",
  MISSING_DAYS_QUANTITY: "Falta la cantidad de días.",
  MISSING_VALIDITY_TO_DATE: "Falta la fecha hasta (el tipo exige vigencia).",
  COVERAGE_REVIEW_PENDING: "Tiene días pendientes de revisión en Gestión horaria.",
  COVERAGE_MISSING: "Falta calcular su cobertura en el período.",
};

/** Filas del mismo legajo y novedad que Finnegans podría tomar como repetidas (no se combinan ni se eliminan). */
export const duplicateWarningLabels: Record<FinnegansDuplicateWarning, string> = {
  FILA_IDENTICA: "Fila idéntica",
  MISMAS_FECHAS: "Mismas fechas",
  RANGO_SUPERPUESTO: "Rango superpuesto",
};

export const retiredReasonLabels: Record<FinnegansRetiredReason, string> = {
  REJECTED: "Rechazada",
  DELETED: "Eliminada",
  NOT_APPROVED: "Ya no está aprobada",
  NO_LONGER_EXPORTED: "Ya no se exporta en este período",
};

/** Selección por defecto: las exportables que todavía no se incluyeron en ningún archivo del período. */
export function defaultSelection(entries: readonly FinnegansPreviewEntry[]): Set<string> {
  return new Set(entries.filter((entry) => entry.exportable && entry.exportState.status === "NEW").map((entry) => entry.noveltyId));
}

/** Conserva lo elegido que sigue siendo exportable en la vista previa nueva. */
export function pruneSelection(selected: ReadonlySet<string>, entries: readonly FinnegansPreviewEntry[]): Set<string> {
  const exportable = new Set(entries.filter((entry) => entry.exportable).map((entry) => entry.noveltyId));
  return new Set([...selected].filter((id) => exportable.has(id)));
}

/**
 * FN6-5: selección después de actualizar la vista previa por una corrección
 * (la novedad, la configuración de su tipo o su cobertura). Conserva la manual
 * (podada a las exportables) y suma las novedades que se fueron a corregir
 * sólo si quedaron exportables y nunca salieron en un archivo: una ya
 * exportada (modificada o no) no se elige sola, porque reexportarla pide
 * confirmación.
 */
export function selectionAfterFix(selected: ReadonlySet<string>, entries: readonly FinnegansPreviewEntry[], fixedIds: readonly string[]): Set<string> {
  const next = pruneSelection(selected, entries);
  const fixed = new Set(fixedIds);
  for (const entry of entries) {
    if (fixed.has(entry.noveltyId) && entry.exportable && entry.exportState.status === "NEW") next.add(entry.noveltyId);
  }
  return next;
}

/**
 * FN6-5: las filas bloqueadas que resuelve la misma corrección fuera de esta
 * pantalla: las del mismo tipo (configuración) o las de la misma persona
 * (cobertura en Gestión horaria).
 */
export function blockedByTheSameFix(entries: readonly FinnegansPreviewEntry[], entry: FinnegansPreviewEntry, fix: "NOVELTY_TYPE" | "COVERAGE"): string[] {
  const sameTarget = (item: FinnegansPreviewEntry) => (fix === "NOVELTY_TYPE" ? item.noveltyTypeId === entry.noveltyTypeId : item.employeeId === entry.employeeId);
  return entries.filter((item) => !item.exportable && item.fixes.includes(fix) && sameTarget(item)).map((item) => item.noveltyId);
}

export function matchesFilter(entry: FinnegansPreviewEntry, filter: FinnegansExportFilter) {
  return filter === "ALL" || entry.exportState.status === filter;
}

export function filterCounts(entries: readonly FinnegansPreviewEntry[]): Record<FinnegansExportFilter, number> {
  const counts: Record<FinnegansExportFilter, number> = { ALL: entries.length, NEW: 0, EXPORTED: 0, MODIFIED: 0 };
  for (const entry of entries) counts[entry.exportState.status] += 1;
  return counts;
}

export function matchesSearch(entry: FinnegansPreviewEntry, search: string) {
  const normalized = search.trim().toLowerCase();
  if (!normalized) return true;
  const { row } = entry;
  return `${row.LEGAJO} ${row.employeeName ?? ""} ${row.NOVEDAD} ${row.detail ?? ""}`.toLowerCase().includes(normalized);
}

const plural = (count: number, singular: string, pluralForm: string) => `${count} ${count === 1 ? singular : pluralForm}`;

export const reexportedCount = (composition: FinnegansBatchComposition) => composition.reexportedUnchanged + composition.reexportedModified;

/** "3 novedades: 2 nuevas, 1 reexportada con cambios". */
export function compositionSentence(composition: FinnegansBatchComposition) {
  const total = composition.new + reexportedCount(composition);
  const parts = [
    composition.new ? plural(composition.new, "nueva", "nuevas") : null,
    composition.reexportedUnchanged ? plural(composition.reexportedUnchanged, "reexportada sin cambios", "reexportadas sin cambios") : null,
    composition.reexportedModified ? plural(composition.reexportedModified, "reexportada con cambios", "reexportadas con cambios") : null,
  ].filter(Boolean);
  return `${plural(total, "novedad", "novedades")}${parts.length ? `: ${parts.join(", ")}` : ""}`;
}

/** "Incluida en 2 archivos · último: versión 3" (sin la fecha si el lote no está en la lista). */
export function exportHistoryLabel(fileCount: number, lastBatch: FinnegansExportBatchRef | undefined, formatDateTime: (iso: string) => string) {
  if (!fileCount) return "Todavía no se incluyó en ningún archivo.";
  const files = `Incluida en ${plural(fileCount, "archivo", "archivos")}`;
  if (!lastBatch) return files;
  return `${files} · último: versión ${lastBatch.version}, ${formatDateTime(lastBatch.createdAt)}${lastBatch.createdByName ? `, ${lastBatch.createdByName}` : ""}`;
}

/** Versión compacta para la tabla: ["2 archivos · versión 3", "23/12/2026 11:19", "Marta"]. */
export function exportHistoryLines(fileCount: number, lastBatch: FinnegansExportBatchRef | undefined, formatDateTime: (iso: string) => string) {
  if (!fileCount) return [];
  const files = plural(fileCount, "archivo", "archivos");
  if (!lastBatch) return [files];
  return [`${files} · versión ${lastBatch.version}`, formatDateTime(lastBatch.createdAt), ...(lastBatch.createdByName ? [lastBatch.createdByName] : [])];
}

type ShownEntry = Pick<FinnegansPreviewEntry, "row" | "exportState" | "rangeInProgress">;

/** Todo lo que la pantalla muestra de una fila: las nueve columnas, persona, detalle, avisos y estado de exportación. */
function sameAsShown(before: ShownEntry, after: ShownEntry) {
  return FINNEGANS_IMPORT_COLUMNS.every((column) => before.row[column] === after.row[column])
    && (before.row.employeeName ?? "") === (after.row.employeeName ?? "")
    && (before.row.detail ?? "") === (after.row.detail ?? "")
    && before.row.aviso === after.row.aviso
    && before.rangeInProgress === after.rangeInProgress
    && before.exportState.status === after.exportState.status
    && before.exportState.fileCount === after.exportState.fileCount
    && before.exportState.lastBatchId === after.exportState.lastBatchId;
}

/**
 * Novedades cuya fila revisada difiere de la que mostraba la vista previa (o
 * que la vista previa no tenía): el modal las marca, porque lo que se exporta
 * es lo revisado, no lo que RRHH miró al elegir. Incluye cambios que no tocan
 * el archivo (nombre, detalle) y exportaciones de otra persona en el medio.
 */
export function changedSincePreview(review: FinnegansSelectionReview, previewEntries: readonly FinnegansPreviewEntry[]): Set<string> {
  const shown = new Map(previewEntries.map((entry) => [entry.noveltyId, entry]));
  const changed = new Set<string>();
  for (const entry of review.entries) {
    const before = shown.get(entry.noveltyId);
    if (!before || !sameAsShown(before, entry)) changed.add(entry.noveltyId);
  }
  return changed;
}

/**
 * Qué hacer ante un rechazo de la revisión o de la exportación:
 * - `review-again`: la confirmación dejó de valer (CONTENT_CHANGED o una key ya usada con otros datos);
 * - `refresh-selection`: alguna novedad elegida ya no se puede exportar (también por días de cobertura
 *   en revisión); se descarta la revisión y se actualiza la vista previa, que poda la selección;
 * - `confirm`: falta confirmar la reexportación o el motivo (el modal lo pide);
 * - `unknown-outcome`: sin respuesta del servidor; reintentar con la MISMA key no duplica nada;
 * - `blocked`: otro motivo que RRHH tiene que resolver antes (el mensaje lo explica).
 * Nunca muestra códigos técnicos.
 */
export type FinnegansExportFailure = { action: "review-again" | "refresh-selection" | "confirm" | "unknown-outcome" | "blocked"; message: string };

// Mensajes del backend que ya están escritos para RRHH (incluyen el detalle).
const BACKEND_MESSAGE_CODES = new Set([
  "FINNEGANS_EXPORT_APPLICATION_DATE_OUT_OF_RANGE",
  "FINNEGANS_EXPORT_XLS_ROW_LIMIT_EXCEEDED",
  "FINNEGANS_EXPORT_XLS_CELL_TOO_LONG",
  "FINNEGANS_EXPORT_TOO_MANY_CANDIDATES",
]);

export function describeExportFailure(error: unknown, stage: "review" | "export"): FinnegansExportFailure {
  if (!(error instanceof ApiError) || error.status >= 500 || error.status === 0) {
    return stage === "export"
      ? { action: "unknown-outcome", message: "No pudimos confirmar si el archivo se generó (falló la conexión o el servidor). Reintentá: si ya se había generado, vas a recibir el mismo archivo, sin crear otra versión." }
      : { action: "unknown-outcome", message: "No pudimos revisar la selección. Revisá la conexión e intentá nuevamente." };
  }
  switch (error.code) {
    case "FINNEGANS_EXPORT_CONTENT_CHANGED":
      return { action: "review-again", message: "Las novedades seleccionadas, su configuración o los archivos del período cambiaron desde la revisión. La confirmación anterior ya no vale: revisá la selección de nuevo." };
    case "FINNEGANS_EXPORT_IDEMPOTENCY_KEY_CONFLICT":
      return { action: "review-again", message: "Este intento ya se había registrado con otros datos. Revisá la selección de nuevo antes de generar el archivo." };
    case "FINNEGANS_EXPORT_SELECTION_NOT_EXPORTABLE":
      return { action: "refresh-selection", message: "Algunas novedades seleccionadas ya no se pueden exportar (por ejemplo, porque se rechazaron o cambió su tipo). Actualizamos la tabla y las quitamos de la selección." };
    case "FINNEGANS_EXPORT_COVERAGE_REVIEW_PENDING":
      // El backend arma el mensaje con las personas y los días en revisión.
      return { action: "refresh-selection", message: error.message };
    case "FINNEGANS_EXPORT_NOT_READY":
      return { action: "refresh-selection", message: "Algunas novedades seleccionadas necesitan completar su configuración. Actualizamos la tabla y las quitamos de la selección; el motivo figura en cada fila." };
    case "FINNEGANS_EXPORT_REEXPORT_CONFIRMATION_REQUIRED":
      return { action: "confirm", message: "La selección incluye novedades que ya están en archivos generados de este período. Confirmá la reexportación para continuar." };
    case "FINNEGANS_EXPORT_REASON_REQUIRED":
      return { action: "confirm", message: "Indicá el motivo de la reexportación (al menos 5 caracteres)." };
    case "FORBIDDEN":
      return { action: "blocked", message: "Tu usuario ya no tiene permiso para generar archivos de Finnegans." };
    default:
      if (BACKEND_MESSAGE_CODES.has(error.code)) return { action: "blocked", message: error.message };
      return { action: "blocked", message: stage === "export" ? "No pudimos generar el archivo. Actualizá la pantalla e intentá nuevamente." : "No pudimos revisar la selección. Actualizá la pantalla e intentá nuevamente." };
  }
}
