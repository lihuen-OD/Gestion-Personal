import { apiRequest } from "./apiClient";

// Etapa 15L.3A (docs/decisions/FINNEGANS_EXPORT_NORMALIZED_15L3A.md): estado
// de preparación de una fila, calculado en el backend — nunca se infiere en
// el frontend.
// FN6, D15: el cierre mensual ya no bloquea (se retiró `CIERRE_PENDIENTE`).
export type FinnegansRowStatus = "LISTO" | "FALTA_CANTIDAD" | "FALTA_CONFIGURACION" | "REVISION_PENDIENTE";

/** FN6: motivos de bloqueo de una fila (el backend los calcula; la pantalla sólo los traduce). */
export type FinnegansReasonCode =
  | "MISSING_LINK"
  | "MISSING_VALUE_UNIT"
  | "MISSING_HOURS_QUANTITY"
  | "MISSING_DAYS_QUANTITY"
  | "MISSING_VALIDITY_TO_DATE"
  | "COVERAGE_REVIEW_PENDING"
  | "COVERAGE_MISSING";

/**
 * FN6 (docs/plans/FINNEGANS_NOVELTIES_INTEGRATION_PLAN.md §24): situación de una
 * novedad frente a los archivos generados del período. "Exportada" significa
 * incluida en un archivo generado, nunca importada en Finnegans.
 */
export type FinnegansExportStatus = "NEW" | "EXPORTED" | "MODIFIED";
/** FN6-5: qué corregir para desbloquear una fila — la novedad o la configuración de su tipo. */
export type FinnegansBlockFix = "NOVELTY" | "NOVELTY_TYPE" | "COVERAGE";
export type FinnegansRowExportState = { status: FinnegansExportStatus; fileCount: number; lastBatchId: string | null };
export type FinnegansExportBatchRef = { id: string; version: number; createdAt: string; createdByName: string | null };
export type FinnegansRetiredReason = "REJECTED" | "DELETED" | "NOT_APPROVED" | "NO_LONGER_EXPORTED";
export type FinnegansRetiredExport = {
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
};
/** FN6, D19: filas de un archivo frente a los archivos anteriores del período. */
export type FinnegansBatchComposition = { new: number; reexportedUnchanged: number; reexportedModified: number };

export type FinnegansReadinessSummary = {
  ready: boolean;
  totalRows: number;
  readyRows: number;
  blockedRows: number;
  reasons: string[];
};

export type FinnegansExportRow = {
  id: string;
  source: "Novedad";
  employeeName: string;
  legajo: string;
  novedad: string;
  centroCosto: string;
  valor1: string;
  fechaAplicacion: string;
  fechaDesde: string;
  fechaHasta: string;
  detail: string;
  estado: FinnegansRowStatus;
};

// FN4, D12: la interfaz sólo genera XLS; XLSX/CSV quedan para el historial.
export type FinnegansExportFormat = "XLSX" | "CSV" | "XLS";
export type FinnegansExportLayout = "LEGACY_V1" | "FINNEGANS_IMPORT_V1";

// FN3/FN4 (docs/plans/FINNEGANS_NOVELTIES_INTEGRATION_PLAN.md §13): fila del
// formato de importación (nueve columnas oficiales) + datos sólo de pantalla.
export type FinnegansDuplicateWarning = "RANGO_SUPERPUESTO" | "MISMAS_FECHAS" | "FILA_IDENTICA";
export type FinnegansImportRow = {
  LEGAJO: string;
  NOVEDAD: string;
  CENTROCOSTO: string;
  VALOR1: string;
  DATOADICIONAL: string;
  FECHAAPLICACION: string;
  FECHADESDE: string;
  FECHAHASTA: string;
  DESCRIPCION: string;
  sourceId?: string;
  employeeName?: string;
  detail?: string;
  estado?: FinnegansRowStatus;
  aviso: FinnegansDuplicateWarning | null;
};
export type FinnegansDuplicateWarnings = { total: number; overlappingRanges: number; sameDates: number; identicalRows: number };
export type FinnegansImportResult = {
  /** "YYYY-MM-DD". */
  applicationDate: string;
  rows: FinnegansImportRow[];
  warnings: FinnegansDuplicateWarnings;
};

export type FinnegansExportDiffSummary = {
  added: number;
  removed: number;
  modified: number;
};

// Etapa 15L.4 (docs/decisions/FINNEGANS_EXPORT_HISTORY_IDEMPOTENCY_15L4.md):
// `id` viaja sólo como referencia de navegación (para pedir el detalle) —
// nunca se muestra como texto en pantalla.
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
 * FN6-4: una novedad de la vista previa — las nueve columnas del formato de
 * importación (`row`) y lo que necesita la selección. Sólo para elegir: lo que
 * se confirma y se exporta son las filas de la revisión.
 */
export type FinnegansPreviewEntry = {
  noveltyId: string;
  row: FinnegansImportRow;
  exportable: boolean;
  reasonCodes: FinnegansReasonCode[];
  /** FN6-5: dónde se resuelve el bloqueo (vacío si está lista): la novedad, su tipo o Gestión horaria (cobertura). */
  fixes: FinnegansBlockFix[];
  /** Referencia técnica para abrir la configuración del tipo; nunca se muestra. */
  noveltyTypeId: string | null;
  /** Referencia técnica para abrir Gestión horaria de la persona; nunca se muestra. */
  employeeId: string | null;
  rangeInProgress: boolean;
  exportState: FinnegansRowExportState;
};

export type FinnegansExportPreview = {
  period: string;
  /** "YYYY-MM-DD": la fecha de aplicación resuelta (D3). */
  applicationDate: string;
  entries: FinnegansPreviewEntry[];
  readiness: FinnegansReadinessSummary;
  hash: string;
  lastExport: (FinnegansExportBatchSummary & { sameAsCurrent: boolean }) | null;
  /** FN6: lotes que referencian `exportState.lastBatchId` y `retired[].lastBatchId`. */
  exportBatches: FinnegansExportBatchRef[];
  /** FN6: incluidas en archivos del período que hoy ya no se exportarían. */
  retired: FinnegansRetiredExport[];
};

/** FN6-3/FN6-4: una fila exacta de la revisión — la que se guardará y se exportará. */
export type FinnegansReviewEntry = {
  noveltyId: string;
  row: FinnegansImportRow;
  exportState: FinnegansRowExportState;
  rangeInProgress: boolean;
};

export type FinnegansSelectionReview = {
  period: string;
  applicationDate: string;
  selectionHash: string;
  confirmationFingerprint: string;
  selectedCount: number;
  composition: FinnegansBatchComposition;
  rangeInProgressCount: number;
  requiresReexportConfirmation: boolean;
  warnings: FinnegansDuplicateWarnings;
  entries: FinnegansReviewEntry[];
};

export type FinnegansExportResult = {
  period: string;
  import?: FinnegansImportResult;
  readiness: FinnegansReadinessSummary;
  batch: FinnegansExportBatchSummary & { diff: FinnegansExportDiffSummary | null; composition: FinnegansBatchComposition };
};

// Etapa 15L.4 §33: cada versión trae el resumen de diff contra su anterior
// inmediata (null para la primera versión de un período). FN6, D19: y su
// composición (nuevas y reexportadas).
export type FinnegansExportHistoryEntry = FinnegansExportBatchSummary & { diff: FinnegansExportDiffSummary | null; composition: FinnegansBatchComposition };

export type FinnegansExportHistory = {
  period: string;
  batches: FinnegansExportHistoryEntry[];
};

export type FinnegansExportHistoryDetail = {
  batch: FinnegansExportBatchSummary;
  rows: FinnegansExportRow[];
  import?: FinnegansImportResult;
  diff: FinnegansExportDiffSummary | null;
};

type ApiFinnegansRow = {
  Legajo: string;
  Novedad: string;
  "Centro de costo": string;
  "Valor 1": string;
  "Fecha Aplicación": string;
  "Fecha desde": string;
  "Fecha hasta": string;
  sourceId?: string;
  employeeName?: string;
  detail?: string;
  estado?: FinnegansRowStatus;
  noveltyTypeId?: string;
  employeeId?: string;
};

type ApiPreviewRow = ApiFinnegansRow & { exportable: boolean; reasonCodes: FinnegansReasonCode[]; fixes?: FinnegansBlockFix[]; rangeInProgress: boolean; exportState: FinnegansRowExportState };

type ApiPreviewResponse = {
  data: {
    period: string;
    rows: ApiPreviewRow[];
    import?: FinnegansImportResult;
    readiness: FinnegansReadinessSummary;
    hash: string;
    lastExport: (FinnegansExportBatchSummary & { sameAsCurrent: boolean }) | null;
    exportBatches: FinnegansExportBatchRef[];
    retired: FinnegansRetiredExport[];
  };
};

type ApiReviewResponse = {
  data: {
    period: string;
    applicationDate: string | null;
    selectionHash: string;
    confirmationFingerprint: string;
    selectedCount: number;
    composition: FinnegansBatchComposition;
    rangeInProgressCount: number;
    requiresReexportConfirmation: boolean;
    rows: Array<ApiFinnegansRow & { exportState: FinnegansRowExportState; rangeInProgress: boolean }>;
    import?: FinnegansImportResult;
  };
};

type ApiExportResponse = {
  data: { period: string; import?: FinnegansImportResult; readiness: FinnegansReadinessSummary; batch: FinnegansExportResult["batch"] };
};

/** FN6-4: pedido de exportación de una selección revisada (sólo XLS desde la interfaz, D12). */
export type FinnegansExportRequest = {
  period: string;
  noveltyIds: string[];
  applicationDate: string;
  confirmationFingerprint: string;
  acknowledgePreviouslyExported?: boolean;
  reexportReason?: string;
  idempotencyKey: string;
};

/**
 * `rows` e `import.rows` salen de las mismas filas del backend, en el mismo
 * orden (FN6-3): se unen por posición y se verifica que coincida la novedad.
 */
function zipWithImport<T extends { sourceId?: string }>(rows: T[], importResult: FinnegansImportResult | undefined, what: string) {
  const importRows = importResult?.rows ?? [];
  if (importRows.length !== rows.length || rows.some((row, index) => row.sourceId !== importRows[index]!.sourceId || !row.sourceId)) {
    throw new Error(`La respuesta de ${what} no trae las filas del formato de importación esperadas.`);
  }
  return rows.map((row, index) => ({ noveltyId: row.sourceId!, source: row, row: importRows[index]! }));
}

type ApiHistoryResponse = { data: FinnegansExportHistory };

type ApiHistoryDetailResponse = { data: { batch: FinnegansExportBatchSummary; rows: ApiFinnegansRow[]; import?: FinnegansImportResult; diff: FinnegansExportDiffSummary | null } };

function mapFromApi(row: ApiFinnegansRow, index: number): FinnegansExportRow {
  return {
    id: row.sourceId || `fin-${index}`,
    source: "Novedad",
    employeeName: row.employeeName || "-",
    legajo: row.Legajo,
    novedad: row.Novedad,
    centroCosto: row["Centro de costo"],
    valor1: row["Valor 1"],
    fechaAplicacion: row["Fecha Aplicación"],
    fechaDesde: row["Fecha desde"],
    fechaHasta: row["Fecha hasta"],
    detail: row.detail || "Novedad exportable",
    estado: row.estado || "LISTO",
  };
}

export const finnegansExportApiService = {
  // Etapa 15L.3A §15/§26 / 15L.4 §29: sólo informa — nunca exige cierre
  // mensual aprobado y nunca queda auditada ni crea historial. Además del
  // dataset y el readiness, trae `hash` (para comparar sin exportar) y
  // `lastExport` (resumen de la última exportación definitiva del período,
  // si existe).
  // FN4: con `format: "XLS"` trae además `import` (nueve columnas, advertencias
  // y huella de confirmación) para la fecha de aplicación pedida (o la default).
  // FN6-4: siempre en el formato de importación (XLS, D12). Cada fila trae su
  // estado de exportación y sus motivos de bloqueo.
  async getPreview(period: string, options: { applicationDate?: string } = {}): Promise<FinnegansExportPreview> {
    const params = new URLSearchParams({ period, preview: "true", format: "XLS" });
    if (options.applicationDate) params.set("applicationDate", options.applicationDate);
    const { data } = await apiRequest<ApiPreviewResponse>(`/finnegans-export/novelties?${params.toString()}`);
    return {
      period: data.period,
      applicationDate: data.import?.applicationDate ?? "",
      entries: zipWithImport(data.rows, data.import, "la vista previa").map(({ noveltyId, source, row }) => ({
        noveltyId,
        row,
        exportable: source.exportable,
        reasonCodes: source.reasonCodes,
        fixes: source.fixes ?? [],
        noveltyTypeId: source.noveltyTypeId ?? null,
        employeeId: source.employeeId ?? null,
        rangeInProgress: source.rangeInProgress,
        exportState: source.exportState,
      })),
      readiness: data.readiness,
      hash: data.hash,
      lastExport: data.lastExport,
      exportBatches: data.exportBatches,
      retired: data.retired,
    };
  },

  // FN6-3/FN6-4: revisión de una selección (sólo lectura). Devuelve las filas
  // exactas que se exportarán y la huella que la exportación tiene que enviar.
  // El error se muestra en el modal (`silentErrors`), no como aviso global.
  async reviewSelection(input: { period: string; applicationDate: string; noveltyIds: string[] }): Promise<FinnegansSelectionReview> {
    const { data } = await apiRequest<ApiReviewResponse>("/finnegans-export/novelties/export/review", {
      method: "POST",
      body: { period: input.period, format: "XLS", applicationDate: input.applicationDate, noveltyIds: input.noveltyIds },
      silentErrors: true,
    });
    return {
      period: data.period,
      applicationDate: data.import?.applicationDate ?? data.applicationDate ?? input.applicationDate,
      selectionHash: data.selectionHash,
      confirmationFingerprint: data.confirmationFingerprint,
      selectedCount: data.selectedCount,
      composition: data.composition,
      rangeInProgressCount: data.rangeInProgressCount,
      requiresReexportConfirmation: data.requiresReexportConfirmation,
      warnings: data.import?.warnings ?? { total: 0, overlappingRanges: 0, sameDates: 0, identicalRows: 0 },
      entries: zipWithImport(data.rows, data.import, "la revisión").map(({ noveltyId, source, row }) => ({
        noveltyId,
        row,
        exportState: source.exportState,
        rangeInProgress: source.rangeInProgress,
      })),
    };
  },

  // Etapa 15L.4 §18/§22/§23 + FN6-4: genera el archivo de la selección revisada.
  // `idempotencyKey` es una por confirmación: un doble clic o un reintento tras
  // un error de conexión reusan la misma y nunca crean otra versión.
  async exportDefinitive(input: FinnegansExportRequest): Promise<FinnegansExportResult> {
    const response = await apiRequest<ApiExportResponse>("/finnegans-export/novelties/export", { method: "POST", body: { ...input, format: "XLS" }, silentErrors: true });
    return {
      period: response.data.period,
      ...(response.data.import ? { import: response.data.import } : {}),
      readiness: response.data.readiness,
      batch: response.data.batch,
    };
  },

  // Etapa 15L.4 §26: historial de exportaciones definitivas de un período,
  // más nueva primero.
  async getHistory(period: string): Promise<FinnegansExportHistory> {
    const params = new URLSearchParams({ period });
    const response = await apiRequest<ApiHistoryResponse>(`/finnegans-export/history?${params.toString()}`);
    return response.data;
  },

  // Etapa 15L.4 §27: detalle de un batch — metadata + snapshot de filas +
  // comparación contra el anterior.
  async getHistoryDetail(batchId: string): Promise<FinnegansExportHistoryDetail> {
    const response = await apiRequest<ApiHistoryDetailResponse>(`/finnegans-export/history/${batchId}`);
    return {
      batch: response.data.batch,
      rows: response.data.rows.map(mapFromApi),
      ...(response.data.import ? { import: response.data.import } : {}),
      diff: response.data.diff,
    };
  },
};
