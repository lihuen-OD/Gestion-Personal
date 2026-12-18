import { useEffect, useState } from "react";
import { Navigate } from "react-router-dom";
import { Download, Eye, EyeOff, FileBarChart, History } from "lucide-react";
import { useAuth } from "../context/AuthContext";
import { roleLevel } from "../utils/roles";
import { useAsyncAction } from "../utils/useAsyncAction";
import { OverflowCell } from "../components/ui/OverflowCell";
import { FilterPanel } from "../components/ui/FilterPanel";
import { DataTable } from "../components/ui/DataTable";
import { PageHeader } from "../components/ui/PageHeader";
import { Section } from "../components/ui/Section";
import { Button } from "../components/ui/Button";
import { Badge } from "../components/ui/Badge";
import { StatCard } from "../components/ui/StatCard";
import { Modal } from "../components/ui/Modal";
import { ApiError } from "../services/api/apiClient";
import {
  finnegansExportApiService,
  type FinnegansDuplicateWarning,
  type FinnegansDuplicateWarnings,
  type FinnegansExportHistoryEntry,
  type FinnegansExportPreview,
  type FinnegansRowStatus,
} from "../services/api/finnegansExportApiService";
import { downloadFinnegansImportXls, downloadLegacyFinnegansFile, FINNEGANS_IMPORT_COLUMNS, FINNEGANS_XLS_MAX_DATA_ROWS, FinnegansXlsCellTooLongError, FinnegansXlsRowLimitError, findXlsCellTooLong, xlsRowLimitMessage } from "../utils/finnegansExportFile";
import { currentMonthPeriod } from "../utils/period";
import { formatDateTime } from "../utils/date";

// FN4: el archivo (XLS BIFF8 del formato de importación, o el formato anterior
// para versiones históricas) se arma sólo con filas que devolvió el backend al
// exportar o desde el historial guardado — nunca con la preview ni con el
// subconjunto filtrado por la búsqueda en pantalla.

const warningLabels: Record<FinnegansDuplicateWarning, string> = {
  FILA_IDENTICA: "Fila idéntica",
  MISMAS_FECHAS: "Mismas fechas",
  RANGO_SUPERPUESTO: "Rango superpuesto",
};

function warningsSentence(warnings: FinnegansDuplicateWarnings) {
  const parts: string[] = [];
  if (warnings.identicalRows) parts.push(`${warnings.identicalRows} idéntica${warnings.identicalRows === 1 ? "" : "s"}`);
  if (warnings.sameDates) parts.push(`${warnings.sameDates} con las mismas fechas`);
  if (warnings.overlappingRanges) parts.push(`${warnings.overlappingRanges} con rangos superpuestos`);
  return parts.join(", ");
}

/** D3: del primer día del período al último del mes siguiente ("YYYY-MM-DD"); null mientras el período está incompleto. */
function applicationDateBounds(period: string) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) return null;
  const [year, month] = period.split("-").map(Number);
  const lastOfNextMonth = new Date(Date.UTC(year!, month! + 1, 0)).toISOString().slice(0, 10);
  return { min: `${period}-01`, max: lastOfNextMonth };
}

function formatDateKey(dateKey: string) {
  return `${dateKey.slice(8, 10)}/${dateKey.slice(5, 7)}/${dateKey.slice(0, 4)}`;
}

const rowStatusBadge: Record<FinnegansRowStatus, { tone: "success" | "warning"; label: string }> = {
  LISTO: { tone: "success", label: "Listo" },
  FALTA_CANTIDAD: { tone: "warning", label: "Falta cantidad" },
  FALTA_CONFIGURACION: { tone: "warning", label: "Falta configuración" },
  // Etapa 9 de cobertura: días de la novedad en revisión en la grilla de horas.
  REVISION_PENDIENTE: { tone: "warning", label: "Revisión pendiente" },
  CIERRE_PENDIENTE: { tone: "warning", label: "Cierre pendiente" },
};

function exportStatusLabel(lastExport: FinnegansExportPreview["lastExport"]) {
  if (!lastExport) return "Sin exportaciones registradas para este período.";
  const changeLabel = lastExport.sameAsCurrent ? "Sin cambios desde la última exportación." : "Hay cambios desde la última exportación.";
  return `Última exportación: versión ${lastExport.version} · ${formatDateTime(lastExport.createdAt)} — ${changeLabel}`;
}

// Etapa 15L.3A §17/§29 / 15L.4 §29: mismo dato (readiness) que decide si el
// botón "Exportar" está habilitado, mostrado en formato legible para RRHH —
// sin ningún id técnico. Ahora también informa el estado de exportación del
// período (nunca exportado / última versión / hay o no cambios), todo sin
// crear ningún batch — sólo lectura de la preview.
function PeriodStatusBanner({ preview }: { preview: FinnegansExportPreview }) {
  const { readiness, lastExport } = preview;

  if (!readiness.totalRows) {
    return <div className="info-note">No hay novedades exportables en este período.</div>;
  }

  if (readiness.ready) {
    return (
      <div className="info-note readiness-ready">
        <b>✓ Listo para exportar</b>
        <p>{exportStatusLabel(lastExport)}</p>
      </div>
    );
  }

  return (
    <div className="info-note readiness-blocked">
      <b>⚠ Exportación pendiente de completar</b>
      {readiness.reasons.length > 0 ? (
        <>
          <p>Problemas:</p>
          <ul className="readiness-reasons">
            {readiness.reasons.map((reason) => (
              <li key={reason}>{reason}</li>
            ))}
          </ul>
        </>
      ) : null}
      <p>{exportStatusLabel(lastExport)}</p>
    </div>
  );
}

// Etapa 15L.4 §33: resumen mínimo de diferencias contra la versión
// anterior — sin diff celda por celda, sólo conteos.
function diffSummaryLabel(diff: FinnegansExportHistoryEntry["diff"]) {
  if (!diff) return null;
  const parts: string[] = [];
  if (diff.added) parts.push(`+${diff.added} novedad${diff.added === 1 ? "" : "es"}`);
  if (diff.removed) parts.push(`-${diff.removed} novedad${diff.removed === 1 ? "" : "es"}`);
  if (diff.modified) parts.push(`~${diff.modified} modificada${diff.modified === 1 ? "" : "s"}`);
  return parts.length ? parts.join(" · ") : null;
}

// FN4: cada versión se descarga con su formato original (XLS de importación o
// el XLSX/CSV anterior), siempre desde las filas guardadas en el lote.
function ExportHistoryTimeline({ status, batches, period }: { status: "loading" | "success" | "error"; batches: FinnegansExportHistoryEntry[]; period: string }) {
  const [downloadError, setDownloadError] = useState("");
  const { isRunning: downloading, run: download } = useAsyncAction(async (batch: FinnegansExportHistoryEntry) => {
    setDownloadError("");
    try {
      const detail = await finnegansExportApiService.getHistoryDetail(batch.id);
      if (detail.batch.layout === "FINNEGANS_IMPORT_V1" && detail.import) await downloadFinnegansImportXls(detail.import.rows, period);
      else await downloadLegacyFinnegansFile(detail.rows, period, detail.batch.format === "CSV" ? "CSV" : "XLSX");
    } catch (error) {
      setDownloadError(error instanceof FinnegansXlsRowLimitError || error instanceof FinnegansXlsCellTooLongError ? error.message : "No pudimos descargar esa versión. Intentá nuevamente.");
    }
  });

  if (status === "loading") return <div className="empty"><span>Cargando historial...</span></div>;
  if (status === "error") return <div className="empty"><span>No pudimos cargar el historial de este período.</span></div>;
  if (!batches.length) return <div className="empty"><span>Todavía no se generó ninguna exportación para este período.</span></div>;

  return (
    <>
      {downloadError ? <div className="form-error">{downloadError}</div> : null}
      <div className="timeline">
        {batches.map((batch) => {
          const diffLabel = diffSummaryLabel(batch.diff);
          const formatLabel = batch.layout === "FINNEGANS_IMPORT_V1"
            ? `XLS Finnegans${batch.applicationDate ? ` · aplicación ${formatDateKey(batch.applicationDate)}` : ""}`
            : `${batch.format} (formato anterior)`;
          return (
            <div key={batch.id}>
              <i />
              <b>
                Versión {batch.version}{" "}
                <Badge tone={batch.isReexport ? "warning" : "success"}>{batch.isReexport ? "Reexportación" : "Primera exportación"}</Badge>
              </b>
              <span>
                {formatDateTime(batch.createdAt)} · {formatLabel} · {batch.rowCount} novedades
                {batch.createdByName ? ` · ${batch.createdByName}` : ""}
              </span>
              {batch.reason ? <p>Motivo: {batch.reason}</p> : null}
              {diffLabel ? <p className="table-sub">{diffLabel}</p> : batch.sameAsPrevious ? <p className="table-sub">Sin cambios respecto de la versión anterior.</p> : null}
              <Button variant="ghost" icon={Download} disabled={downloading} onClick={() => void download(batch)} aria-label={`Descargar versión ${batch.version}`}>
                Descargar
              </Button>
            </div>
          );
        })}
      </div>
    </>
  );
}

export function FinnegansExportPage() {
  const { user } = useAuth();
  const [period, setPeriod] = useState(currentMonthPeriod());
  // "" = la fecha por defecto del backend (último día del período, D3).
  const [applicationDate, setApplicationDate] = useState("");
  const [search, setSearch] = useState("");
  // FN4 §21 (privacidad): ver descripciones se autoriza para UNA preview recibida;
  // cualquier preview nueva (otro período, otra fecha o una respuesta tardía) llega oculta.
  const [descriptionsRevealedFor, setDescriptionsRevealedFor] = useState<FinnegansExportPreview | null>(null);
  const [preview, setPreview] = useState<FinnegansExportPreview | undefined>();
  const [status, setStatus] = useState<"loading" | "success" | "error">("loading");
  const [refreshing, setRefreshing] = useState(true);
  const [retry, setRetry] = useState(0);
  const [exportError, setExportError] = useState("");
  const [exportNotice, setExportNotice] = useState("");
  // D7/D10: la confirmación vale sólo para la huella exacta que RRHH vio; si
  // cambia el contenido o la fecha, la preview trae otra huella y deja de valer.
  const [confirmedFingerprint, setConfirmedFingerprint] = useState<string | null>(null);
  const [historyBatches, setHistoryBatches] = useState<FinnegansExportHistoryEntry[]>([]);
  const [historyStatus, setHistoryStatus] = useState<"loading" | "success" | "error">("loading");
  const [reexportModalOpen, setReexportModalOpen] = useState(false);
  const [reexportReason, setReexportReason] = useState("");

  const bounds = applicationDateBounds(period);
  const dateError = !bounds
    ? "Elegí un período válido."
    : applicationDate && (applicationDate < bounds.min || applicationDate > bounds.max)
    ? `La fecha de aplicación tiene que estar entre el ${formatDateKey(bounds.min)} y el ${formatDateKey(bounds.max)}.`
    : "";

  useEffect(() => {
    // FN4 §20: con el período incompleto o la fecha fuera de rango no se consulta;
    // la limpieza del efecto anterior descarta cualquier respuesta pendiente.
    if (dateError) {
      // FN4 §22: una fecha inválida (aun durante una recarga interrumpida) descarta la
      // vista previa, que ya no corresponde a período + fecha, y cierra la recarga.
      setPreview(undefined);
      setStatus("success");
      setRefreshing(false);
      setConfirmedFingerprint(null);
      setDescriptionsRevealedFor(null);
      return undefined;
    }
    let mounted = true;
    // Etapa 9G: el loading grande sólo cuando todavía no hay filas en pantalla.
    if (!preview?.import?.rows.length) setStatus("loading");
    setRefreshing(true);

    // Etapa 15L.3A §15/§26: la preview nunca exige cierre ni queda auditada;
    // exportar vuelve a pedirle al backend el resultado definitivo.
    finnegansExportApiService
      .getPreview(period, { format: "XLS", ...(applicationDate ? { applicationDate } : {}) })
      .then((result) => {
        if (!mounted) return;
        setPreview(result);
        setStatus("success");
      })
      .catch(() => {
        if (!mounted) return;
        setPreview(undefined);
        setStatus("error");
      })
      .finally(() => {
        if (mounted) setRefreshing(false);
      });

    return () => {
      mounted = false;
    };
  }, [period, applicationDate, retry, dateError]);

  useEffect(() => {
    if (!bounds) return undefined;
    let mounted = true;
    setHistoryStatus("loading");
    finnegansExportApiService
      .getHistory(period)
      .then((result) => {
        if (!mounted) return;
        setHistoryBatches(result.batches);
        setHistoryStatus("success");
      })
      .catch(() => {
        if (!mounted) return;
        setHistoryBatches([]);
        setHistoryStatus("error");
      });
    return () => {
      mounted = false;
    };
  }, [period, retry, !bounds]);

  const importResult = preview?.import;
  const rows = importResult?.rows ?? [];
  const warnings = importResult?.warnings;
  const fingerprint = importResult?.confirmationFingerprint ?? null;
  const warningsConfirmed = !warnings?.total || (!!fingerprint && confirmedFingerprint === fingerprint);
  const normalizedSearch = search.toLowerCase();
  const filtered = rows.filter((row) =>
    `${row.LEGAJO} ${row.employeeName ?? ""} ${row.NOVEDAD} ${row.detail ?? ""}`.toLowerCase().includes(normalizedSearch),
  );
  const hasDescriptions = rows.some((row) => row.DESCRIPCION);
  const lastExport = preview?.lastExport ?? null;
  // FN4 §20: un XLS no puede superar el límite de BIFF8 (el backend también lo rechaza).
  const overRowLimit = rows.length > FINNEGANS_XLS_MAX_DATA_ROWS;
  // FN4 §21: una celda que no entra en el XLS también bloquea antes del POST.
  const cellTooLong = findXlsCellTooLong(rows);
  const showDescriptions = !!preview && descriptionsRevealedFor === preview && !refreshing;
  const canExport = status === "success" && !refreshing && !dateError && !overRowLimit && !cellTooLong && !!preview?.readiness.ready && rows.length > 0 && !!fingerprint && warningsConfirmed;

  const changePeriod = (value: string) => {
    setPeriod(value);
    setApplicationDate("");
    setExportNotice("");
    setExportError("");
    // FN4 §20 (privacidad): otro período exige volver a pedir las descripciones.
    setDescriptionsRevealedFor(null);
    setConfirmedFingerprint(null);
    if (!applicationDateBounds(value)) {
      // Período borrado o incompleto: nada del período anterior queda en pantalla.
      setPreview(undefined);
      setStatus("success");
      setRefreshing(false);
      setHistoryBatches([]);
      setHistoryStatus("success");
    }
  };

  // Etapa 15L.4 §18/§23: una idempotencyKey nueva por intento; el backend es la
  // autoridad y un error nunca genera archivo. FN4: el archivo sale de las filas
  // persistidas que devuelve el POST (D12: sólo XLS desde la interfaz).
  const { isRunning: exporting, run: runExport } = useAsyncAction(async (reexportReasonInput?: string) => {
    setExportError("");
    setExportNotice("");
    try {
      const result = await finnegansExportApiService.exportDefinitive({
        period,
        format: "XLS",
        applicationDate: importResult?.applicationDate,
        confirmationFingerprint: fingerprint ?? undefined,
        reexportReason: reexportReasonInput,
        idempotencyKey: crypto.randomUUID(),
      });
      // FN4 §22: el lote ya quedó creado y auditado. El estado se actualiza antes de
      // generar el archivo, para que un fallo de descarga no invite a crear otra versión.
      // Cada exportación exige su propia confirmación de advertencias.
      setConfirmedFingerprint(null);
      setReexportModalOpen(false);
      setReexportReason("");
      setRetry((value) => value + 1);
      const version = result.batch.version;
      try {
        if (!result.import) throw new Error("La exportación no devolvió el formato de importación.");
        await downloadFinnegansImportXls(result.import.rows, period);
        setExportNotice(`Se generó la versión ${version} (${result.import.rows.length} novedades).`);
      } catch (downloadError) {
        const detail = downloadError instanceof FinnegansXlsRowLimitError || downloadError instanceof FinnegansXlsCellTooLongError ? ` ${downloadError.message}` : "";
        setExportError(`La versión ${version} quedó registrada, pero no se pudo descargar el archivo.${detail} Descargala desde el historial; no hace falta exportar de nuevo.`);
      }
    } catch (error) {
      const code = error instanceof ApiError ? error.code : "";
      if (error instanceof FinnegansXlsRowLimitError || error instanceof FinnegansXlsCellTooLongError) {
        setExportError(error.message);
      } else if (code === "FINNEGANS_MONTHLY_CLOSURE_NOT_APPROVED") {
        setExportError("El período tiene cierres pendientes para personas incluidas en la exportación.");
      } else if (code === "FINNEGANS_EXPORT_COVERAGE_REVIEW_PENDING" || code === "FINNEGANS_EXPORT_APPLICATION_DATE_OUT_OF_RANGE" || code === "FINNEGANS_EXPORT_XLS_ROW_LIMIT_EXCEEDED" || code === "FINNEGANS_EXPORT_XLS_CELL_TOO_LONG") {
        // El backend arma el mensaje con el detalle.
        setExportError((error as ApiError).message);
      } else if (code === "FINNEGANS_EXPORT_NOT_READY") {
        setExportError("Hay novedades que necesitan completar su configuración antes de exportar.");
      } else if (code === "FINNEGANS_EXPORT_CONTENT_CHANGED") {
        // La confirmación anterior deja de valer: la tabla se actualiza con lo vigente.
        setExportError("Las novedades o los cierres cambiaron desde la vista previa. Revisá la tabla actualizada y volvé a exportar.");
        setReexportModalOpen(false);
        setRetry((value) => value + 1);
      } else if (code === "FINNEGANS_EXPORT_WARNINGS_CONFIRMATION_REQUIRED") {
        setExportError("Confirmá las advertencias antes de exportar.");
        setReexportModalOpen(false);
      } else if (code === "FINNEGANS_EXPORT_REASON_REQUIRED") {
        // Otra exportación pudo crearse después de la preview: se pide el motivo igual.
        setExportError("Indicá un motivo para reexportar este período.");
        setReexportModalOpen(true);
      } else {
        setExportError("No pudimos generar la exportación. Intentá nuevamente.");
      }
    }
  });

  // Etapa 15L.4 §30/§31: si ya hay historial, exportar es una reexportación con motivo.
  const handleExportClick = () => {
    setExportError("");
    if (lastExport) {
      setReexportReason("");
      setReexportModalOpen(true);
      return;
    }
    void runExport(undefined);
  };

  const canConfirmReexport = reexportReason.trim().length >= 5;

  if (roleLevel(user!.role) !== 1) return <Navigate to="/" />;

  return (
    <>
      <PageHeader
        eyebrow="FINNEGANS"
        title="Exportacion Finnegans"
        description="Archivo de novedades para importar en Finnegans (XLS, hoja Sheet0). La app no calcula sueldos ni exporta horas especiales."
        action={
          <Button variant="subtle" icon={Download} loading={exporting} disabled={!canExport || exporting} onClick={handleExportClick}>
            {exporting ? "Generando..." : lastExport ? "Reexportar XLS Finnegans" : "Exportar XLS Finnegans"}
          </Button>
        }
      />

      {exportError && !reexportModalOpen ? <div className="form-error" role="alert">{exportError}</div> : null}
      {exportNotice ? <div className="info-note readiness-ready" role="status">{exportNotice}</div> : null}

      {status === "success" && preview ? <PeriodStatusBanner preview={preview} /> : null}

      {overRowLimit ? <div className="form-error" role="alert">{xlsRowLimitMessage(rows.length)}</div> : null}
      {cellTooLong ? <div className="form-error" role="alert">{cellTooLong.message}</div> : null}

      {status === "success" && warnings?.total ? (
        <div className="info-note readiness-blocked">
          <b>⚠ {warnings.total} fila{warnings.total === 1 ? "" : "s"} con advertencia: {warningsSentence(warnings)}</b>
          <p>Son filas del mismo legajo y novedad que Finnegans podría tomar como repetidas. No se elimina ni se combina ninguna: revisalas en la columna «Aviso» antes de exportar.</p>
          <label className="mini-check">
            <input
              type="checkbox"
              checked={warningsConfirmed}
              disabled={!fingerprint || refreshing}
              onChange={(event) => setConfirmedFingerprint(event.target.checked ? fingerprint : null)}
            />
            <span>Revisé las advertencias y quiero exportar estas filas</span>
          </label>
        </div>
      ) : null}

      <div className="stat-grid novelty-type-summary">
        <StatCard label="Registros exportables" value={rows.length} detail="Periodo seleccionado" />
        <StatCard label="Legajos" value={new Set(rows.map((row) => row.LEGAJO)).size} detail="Formato texto" />
        <StatCard label="Con advertencia" value={warnings?.total ?? 0} detail="Requieren confirmación" />
        <StatCard label="Pendientes" value={preview?.readiness.blockedRows ?? 0} detail="Bloquean la exportación" />
      </div>

      <Section
        title="Registros preparados para importar"
        subtitle="Columnas oficiales de Finnegans, en su orden. Centro de costo y dato adicional se envían vacíos."
        action={<FileBarChart size={22} />}
      >
        <FilterPanel search={{ value: search, onChange: setSearch, placeholder: "Buscar por legajo, persona, código o detalle" }}>
          <label>
            Periodo
            {/* FN4 §22: con una exportación en curso, período y fecha quedan fijos en los del intento. */}
            <input type="month" value={period} disabled={exporting} onChange={(event) => changePeriod(event.target.value)} />
          </label>
          <label>
            Fecha de aplicación
            <input
              type="date"
              min={bounds?.min}
              max={bounds?.max}
              value={applicationDate || importResult?.applicationDate || ""}
              aria-invalid={dateError ? true : undefined}
              disabled={exporting}
              onChange={(event) => setApplicationDate(event.target.value)}
            />
          </label>
        </FilterPanel>
        {dateError ? <small className="field-error" role="alert">{dateError}</small> : null}
        {hasDescriptions ? (
          <div className="form-actions">
            <Button variant="ghost" icon={showDescriptions ? EyeOff : Eye} disabled={refreshing} onClick={() => setDescriptionsRevealedFor(showDescriptions ? null : preview ?? null)}>
              {showDescriptions ? "Ocultar descripciones" : "Mostrar descripciones"}
            </Button>
          </div>
        ) : null}

        <DataTable
          status={status === "loading" ? "loading" : status === "error" ? "error" : filtered.length === 0 ? "empty" : "ready"}
          minWidth={1400}
          emptyText="No hay registros para exportar en este periodo."
          errorMessage="No pudimos preparar la exportación. Intentá nuevamente."
          onRetry={() => setRetry((value) => value + 1)}
        >
          <table>
            <thead>
              <tr>
                <th>Persona</th>
                {FINNEGANS_IMPORT_COLUMNS.map((column) => <th key={column}>{column}</th>)}
                <th>Estado</th>
                <th>Aviso</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((row, index) => (
                <tr key={`${row.sourceId ?? "fila"}-${index}`}>
                  <td>
                    <OverflowCell value={row.employeeName || "-"} />
                    <span className="table-sub">{row.detail}</span>
                  </td>
                  <td><b>{row.LEGAJO}</b></td>
                  <td>{row.NOVEDAD || "-"}</td>
                  <td>{row.CENTROCOSTO || "-"}</td>
                  <td>{row.VALOR1 || "-"}</td>
                  <td>{row.DATOADICIONAL || "-"}</td>
                  <td>{row.FECHAAPLICACION}</td>
                  <td>{row.FECHADESDE || "-"}</td>
                  <td>{row.FECHAHASTA || "-"}</td>
                  <td>
                    {!row.DESCRIPCION ? "-" : showDescriptions ? <OverflowCell value={row.DESCRIPCION} /> : <span className="table-sub">Oculta</span>}
                  </td>
                  <td>
                    <Badge tone={rowStatusBadge[row.estado ?? "LISTO"].tone}>{rowStatusBadge[row.estado ?? "LISTO"].label}</Badge>
                  </td>
                  <td>{row.aviso ? <Badge tone="warning">{warningLabels[row.aviso]}</Badge> : "-"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </DataTable>
      </Section>

      <Section title="Historial de exportaciones" subtitle="Versiones definitivas ya generadas para el período seleccionado. Cada una se descarga en su formato original." action={<History size={22} />}>
        {bounds ? <ExportHistoryTimeline status={historyStatus} batches={historyBatches} period={period} /> : <div className="empty"><span>Elegí un período para ver el historial.</span></div>}
      </Section>

      {reexportModalOpen ? (
        <Modal title="Reexportar período" subtitle="Este período ya fue exportado." close={() => setReexportModalOpen(false)} closeDisabled={exporting}>
          <div className="form-stack">
            {lastExport ? (
              <div className="info-note compact">
                <b>Última versión: {lastExport.version}</b>
                <p>{formatDateTime(lastExport.createdAt)} · {lastExport.rowCount} novedades</p>
                <p>{lastExport.sameAsCurrent ? "No se detectaron cambios respecto de la última exportación." : "Hay cambios respecto de la última exportación."}</p>
              </div>
            ) : null}
            <label>
              Motivo de reexportación
              <textarea
                spellCheck
                lang="es-AR"
                value={reexportReason}
                onChange={(event) => setReexportReason(event.target.value)}
                placeholder="Ej.: se corrigió una novedad de licencia"
              />
            </label>
            {exportError ? <div className="form-error">{exportError}</div> : null}
            <div className="form-actions">
              <Button variant="subtle" onClick={() => setReexportModalOpen(false)} disabled={exporting}>Cancelar</Button>
              <Button loading={exporting} disabled={!canConfirmReexport || !canExport} onClick={() => void runExport(reexportReason.trim())}>
                Confirmar reexportación
              </Button>
            </div>
          </div>
        </Modal>
      ) : null}
    </>
  );
}
