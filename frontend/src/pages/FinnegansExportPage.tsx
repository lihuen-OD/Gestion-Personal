import { useEffect, useRef, useState } from "react";
import { Link, Navigate } from "react-router-dom";
import { AlertTriangle, CalendarClock, CheckCircle2, Eye, EyeOff, FileBarChart, FilePen, FilePlus2, History, ListChecks, RefreshCw, Settings2 } from "lucide-react";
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
import { Tabs } from "../components/ui/Tabs";
import { FinnegansExportHistory } from "../components/finnegans-export/FinnegansExportHistory";
import { FinnegansRetiredExports } from "../components/finnegans-export/FinnegansRetiredExports";
import { FinnegansValidity } from "../components/finnegans-export/FinnegansValidity";
import { FinnegansReviewModal, type FinnegansReviewSession } from "../components/finnegans-export/FinnegansReviewModal";
import { NoveltyModal } from "../components/novelties/NoveltyModal";
import { ApiError, getUserErrorMessage } from "../services/api/apiClient";
import { employeeApiService } from "../services/api/employeeApiService";
import { noveltyApiService, type NoveltyCorrectionSource } from "../services/api/noveltyApiService";
import type { Employee } from "../types";
import {
  finnegansExportApiService,
  type FinnegansExportHistoryEntry,
  type FinnegansExportPreview,
  type FinnegansExportRequest,
  type FinnegansPreviewEntry,
} from "../services/api/finnegansExportApiService";
import { downloadFinnegansImportXls, FINNEGANS_XLS_MAX_DATA_ROWS, FinnegansXlsCellTooLongError, FinnegansXlsRowLimitError, findXlsCellTooLong } from "../utils/finnegansExportFile";
import {
  changedSincePreview,
  compositionSentence,
  defaultSelection,
  describeExportFailure,
  duplicateWarningLabels,
  exportFilterLabels,
  exportHistoryLines,
  exportStatusBadges,
  filterCounts,
  matchesFilter,
  matchesSearch,
  blockedByTheSameFix,
  pruneSelection,
  reasonLabels,
  selectionAfterFix,
  type FinnegansExportFailure,
  type FinnegansExportFilter,
} from "../utils/finnegansSelection";
import { currentMonthPeriod } from "../utils/period";
import { clearFinnegansExportReturn, readFinnegansExportReturn, saveFinnegansExportReturn } from "../utils/finnegansExportReturn";
import { formatCalendarDate, formatDateTime } from "../utils/date";

// FN6-4 (docs/plans/FINNEGANS_NOVELTIES_INTEGRATION_PLAN.md §24): RRHH elige
// qué novedades van al archivo. La vista previa sólo sirve para elegir; lo que
// se exporta es lo que devuelve la revisión (`/review`) y se confirma con su
// huella. El archivo se arma con las filas que devuelve la exportación (o el
// historial guardado), nunca con la vista previa (FN4, D12: sólo XLS).

const FILTERS: FinnegansExportFilter[] = ["NEW", "MODIFIED", "EXPORTED", "ALL"];

/** D3: del primer día del período al último del mes siguiente ("YYYY-MM-DD"); null mientras el período está incompleto. */
function applicationDateBounds(period: string) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) return null;
  const [year, month] = period.split("-").map(Number);
  const lastOfNextMonth = new Date(Date.UTC(year!, month! + 1, 0)).toISOString().slice(0, 10);
  return { min: `${period}-01`, max: lastOfNextMonth };
}

const plural = (count: number, singular: string, pluralForm: string) => `${count} ${count === 1 ? singular : pluralForm}`;

export function FinnegansExportPage() {
  const { user } = useAuth();
  // FN6-5: al volver de resolver un bloqueo en otra pantalla, la vista que se
  // dejó (período, fecha, pestaña y selección). Se lee una vez y se descarta.
  const [returned] = useState(() => readFinnegansExportReturn(user?.id));
  useEffect(() => clearFinnegansExportReturn(), []);
  const [period, setPeriod] = useState(returned?.period ?? currentMonthPeriod());
  // "" = la fecha por defecto del backend (último día del período, D3).
  const [applicationDate, setApplicationDate] = useState(returned?.applicationDate ?? "");
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<FinnegansExportFilter>(returned?.filter ?? "NEW");
  // FN4 §21 (privacidad): ver descripciones se autoriza para UNA preview recibida.
  const [descriptionsRevealedFor, setDescriptionsRevealedFor] = useState<FinnegansExportPreview | null>(null);
  const [preview, setPreview] = useState<FinnegansExportPreview | undefined>();
  const [status, setStatus] = useState<"loading" | "success" | "error">("loading");
  const [refreshing, setRefreshing] = useState(true);
  const [retry, setRetry] = useState(0);
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set(returned?.selected));
  // La selección vuelve a "sin exportar" con un período nuevo y después de generar un archivo.
  const resetSelection = useRef(!returned);
  const [pageError, setPageError] = useState("");
  const [notice, setNotice] = useState("");
  const [historyBatches, setHistoryBatches] = useState<FinnegansExportHistoryEntry[]>([]);
  const [historyStatus, setHistoryStatus] = useState<"loading" | "success" | "error">("loading");
  const [session, setSession] = useState<FinnegansReviewSession | null>(null);
  const [modalFailure, setModalFailure] = useState<FinnegansExportFailure | null>(null);
  // FN6-5: corregir una novedad bloqueada con el formulario de carga.
  const [correction, setCorrection] = useState<{ source: NoveltyCorrectionSource; employee: Employee; reasons: FinnegansPreviewEntry["reasonCodes"] } | null>(null);
  const [openingCorrectionId, setOpeningCorrectionId] = useState<string | null>(null);
  // Las novedades que se fueron a corregir, para decidir su selección con la vista previa nueva.
  const fixedIds = useRef<readonly string[]>(returned?.fixing ?? []);

  const bounds = applicationDateBounds(period);
  const dateError = !bounds
    ? "Elegí un período válido."
    : applicationDate && (applicationDate < bounds.min || applicationDate > bounds.max)
    ? `La fecha de aplicación tiene que estar entre el ${formatCalendarDate(bounds.min)} y el ${formatCalendarDate(bounds.max)}.`
    : "";

  useEffect(() => {
    // FN4 §20/§22: con el período incompleto o la fecha fuera de rango no se
    // consulta y no queda en pantalla una vista previa que ya no corresponde.
    if (dateError) {
      // La selección manual se conserva: se poda recién con la próxima vista previa válida.
      setPreview(undefined);
      setStatus("success");
      setRefreshing(false);
      setDescriptionsRevealedFor(null);
      return undefined;
    }
    let mounted = true;
    // Etapa 9G: el loading grande sólo cuando todavía no hay filas en pantalla.
    if (!preview?.entries.length) setStatus("loading");
    setRefreshing(true);

    finnegansExportApiService
      .getPreview(period, applicationDate ? { applicationDate } : {})
      .then((result) => {
        if (!mounted) return;
        const reset = resetSelection.current;
        const fixed = fixedIds.current;
        resetSelection.current = false;
        fixedIds.current = [];
        setPreview(result);
        // FN6-5: después de una corrección se conserva la selección manual.
        setSelected((current) => (reset ? defaultSelection(result.entries) : fixed.length ? selectionAfterFix(current, result.entries, fixed) : pruneSelection(current, result.entries)));
        setStatus("success");
      })
      .catch(() => {
        if (!mounted) return;
        // Error transitorio: la selección queda para el reintento.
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

  const entries = preview?.entries ?? [];
  const counts = filterCounts(entries);
  const blockedCount = entries.filter((entry) => !entry.exportable).length;
  const visible = entries.filter((entry) => matchesFilter(entry, filter) && matchesSearch(entry, search));
  const visibleExportable = visible.filter((entry) => entry.exportable);
  const selectedEntries = entries.filter((entry) => entry.exportable && selected.has(entry.noveltyId));
  const visibleSelectedCount = visibleExportable.filter((entry) => selected.has(entry.noveltyId)).length;
  const hiddenSelectedCount = selectedEntries.length - visibleSelectedCount;
  const allVisibleSelected = visibleExportable.length > 0 && visibleSelectedCount === visibleExportable.length;
  const selectedInProgress = selectedEntries.filter((entry) => entry.rangeInProgress).length;
  const selectedPreviouslyExported = selectedEntries.filter((entry) => entry.exportState.status !== "NEW").length;
  const batchById = new Map((preview?.exportBatches ?? []).map((batch) => [batch.id, batch]));
  // FN4 §20/§21: límites del XLS sobre lo elegido (el backend también los valida).
  const overRowLimit = selectedEntries.length > FINNEGANS_XLS_MAX_DATA_ROWS;
  const cellTooLong = findXlsCellTooLong(selectedEntries.map((entry) => entry.row));
  const hasDescriptions = entries.some((entry) => entry.row.DESCRIPCION);
  const showDescriptions = !!preview && descriptionsRevealedFor === preview && !refreshing;

  const { isRunning: reviewing, run: runReview } = useAsyncAction(async (noveltyIds: string[], target: { period: string; applicationDate: string }, fromModal: boolean) => {
    setPageError("");
    setNotice("");
    // Desde el modal, el aviso de por qué hay que revisar de nuevo queda hasta tener la respuesta.
    if (!fromModal) setModalFailure(null);
    try {
      const review = await finnegansExportApiService.reviewSelection({ ...target, noveltyIds });
      setModalFailure(null);
      // Cada revisión es un intento nuevo: su propia key y su propia confirmación.
      setSession({ noveltyIds, review, changed: changedSincePreview(review, entries), idempotencyKey: crypto.randomUUID(), invalid: false, pending: null });
    } catch (error) {
      const failure = describeExportFailure(error, "review");
      if (failure.action === "refresh-selection") {
        setSession(null);
        setPageError(failure.message);
        setRetry((value) => value + 1);
      } else if (fromModal) {
        setModalFailure(failure);
      } else {
        setPageError(failure.message);
      }
    }
  });

  const { isRunning: exporting, run: runExport } = useAsyncAction(async (request: FinnegansExportRequest, requiresConfirmation: boolean) => {
    setModalFailure(null);
    try {
      const result = await finnegansExportApiService.exportDefinitive(request);
      // FN4 §22: el lote ya quedó creado y auditado. La pantalla se actualiza
      // antes de descargar, para que un fallo de descarga no invite a repetirlo.
      setSession(null);
      resetSelection.current = true;
      setRetry((value) => value + 1);
      const version = result.batch.version;
      try {
        if (!result.import) throw new Error("La exportación no devolvió el formato de importación.");
        await downloadFinnegansImportXls(result.import.rows, result.period);
        setNotice(`Se generó el archivo XLS (versión ${version}) con ${compositionSentence(result.batch.composition)}. Recordá importarlo en Finnegans: la app no registra esa importación.`);
      } catch (downloadError) {
        const detail = downloadError instanceof FinnegansXlsRowLimitError || downloadError instanceof FinnegansXlsCellTooLongError ? ` ${downloadError.message}` : "";
        setPageError(`La versión ${version} quedó registrada, pero no se pudo descargar el archivo.${detail} Descargala desde el historial; no hace falta generarla de nuevo.`);
      }
    } catch (error) {
      const failure = describeExportFailure(error, "export");
      if (failure.action === "unknown-outcome") {
        // Sin respuesta: el reintento reenvía exactamente este pedido (misma key).
        setSession((current) => current && { ...current, pending: request });
        setModalFailure(failure);
      } else if (failure.action === "refresh-selection") {
        setSession(null);
        setPageError(failure.message);
        setRetry((value) => value + 1);
      } else if (failure.action === "review-again" || (failure.action === "confirm" && !requiresConfirmation)) {
        // La confirmación ya no vale: se descartan las filas revisadas y hay que revisar de nuevo.
        setSession((current) => current && { ...current, invalid: true, pending: null });
        setModalFailure(failure);
      } else {
        setSession((current) => current && { ...current, pending: null });
        setModalFailure(failure);
      }
    }
  });

  const { isRunning: openingCorrection, run: openCorrection } = useAsyncAction(async (noveltyId: string, reasons: FinnegansPreviewEntry["reasonCodes"]) => {
    setPageError("");
    setNotice("");
    setOpeningCorrectionId(noveltyId);
    try {
      const source = await noveltyApiService.getForCorrection(noveltyId);
      const employee = await employeeApiService.getById(source.employeeId);
      setCorrection({ source, employee, reasons });
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) {
        setPageError("La novedad ya no existe o no está a tu alcance. Se actualizaron las novedades del período.");
        setRetry((value) => value + 1);
      } else {
        setPageError(getUserErrorMessage(error, "No pudimos abrir la novedad para corregirla. Intentá nuevamente."));
      }
    } finally {
      setOpeningCorrectionId(null);
    }
  });

  const correctionSaved = () => {
    if (!correction) return;
    fixedIds.current = [correction.source.id];
    setCorrection(null);
    setNotice("Se guardó la corrección. Las novedades del período se actualizan con los datos nuevos.");
    setRetry((value) => value + 1);
  };

  // FN6-5: antes de ir a resolver un bloqueo a otra pantalla, se guarda la vista para volver a ella.
  const rememberReturn = (fixing: string[]) => {
    if (!user) return;
    // La selección es la de la vista previa en pantalla: se guarda con su período.
    saveFinnegansExportReturn({ userId: user.id, period: preview?.period ?? period, applicationDate, filter, selected: [...selected], fixing });
  };

  const startReview = () => {
    if (!preview) return;
    void runReview(selectedEntries.map((entry) => entry.noveltyId), { period: preview.period, applicationDate: preview.applicationDate }, false);
  };

  const reviewAgain = () => {
    if (!session) return;
    void runReview(session.noveltyIds, { period: session.review.period, applicationDate: session.review.applicationDate }, true);
  };

  const confirmExport = ({ acknowledged, reason }: { acknowledged: boolean; reason: string }) => {
    if (!session || session.invalid) return;
    const { review } = session;
    const request: FinnegansExportRequest = session.pending ?? {
      period: review.period,
      noveltyIds: session.noveltyIds,
      applicationDate: review.applicationDate,
      confirmationFingerprint: review.confirmationFingerprint,
      idempotencyKey: session.idempotencyKey,
      ...(review.requiresReexportConfirmation ? { acknowledgePreviouslyExported: acknowledged, reexportReason: reason } : {}),
    };
    void runExport(request, review.requiresReexportConfirmation);
  };

  const closeReview = () => {
    if (!session || exporting || reviewing) return;
    // Si la revisión mostró cambios, quedó vencida o no se supo si se generó el
    // archivo, la tabla y el historial se actualizan al cerrar.
    const stale = session.invalid || !!session.pending || session.changed.size > 0;
    // Sin saber si el archivo se generó, la selección vuelve a "sin exportar":
    // si se generó, esas novedades ya no quedan elegidas.
    if (session.pending) resetSelection.current = true;
    setSession(null);
    setModalFailure(null);
    if (stale) setRetry((value) => value + 1);
  };

  const changePeriod = (value: string) => {
    setPeriod(value);
    setApplicationDate("");
    setNotice("");
    setPageError("");
    setSelected(new Set());
    resetSelection.current = true;
    // FN4 §20 (privacidad): otro período exige volver a pedir las descripciones.
    setDescriptionsRevealedFor(null);
    if (!applicationDateBounds(value)) {
      setPreview(undefined);
      setStatus("success");
      setRefreshing(false);
      setHistoryBatches([]);
      setHistoryStatus("success");
    }
  };

  const toggle = (noveltyId: string, checked: boolean) => {
    setSelected((current) => {
      const next = new Set(current);
      if (checked) next.add(noveltyId);
      else next.delete(noveltyId);
      return next;
    });
  };

  const toggleVisible = (checked: boolean) => {
    setSelected((current) => {
      const next = new Set(current);
      for (const entry of visibleExportable) {
        if (checked) next.add(entry.noveltyId);
        else next.delete(entry.noveltyId);
      }
      return next;
    });
  };

  const busy = reviewing || exporting;
  // Mientras llega la vista previa nueva, la tabla visible es la anterior: no se puede elegir sobre ella.
  const selectionLocked = busy || refreshing;
  const canReview = status === "success" && !refreshing && !dateError && !busy && selectedEntries.length > 0 && !overRowLimit && !cellTooLong;

  if (roleLevel(user!.role) !== 1) return <Navigate to="/" />;

  return (
    <>
      <PageHeader
        eyebrow="FINNEGANS"
        title="Exportacion Finnegans"
        description="Elegí qué novedades aprobadas incluir en el archivo XLS de importación de Finnegans. «Exportada» quiere decir que ya salió en un archivo generado acá: la importación en Finnegans se hace aparte y la app no la registra."
      />

      {pageError ? <div className="form-error" role="alert">{pageError}</div> : null}
      {notice ? <div className="info-note readiness-ready" role="status">{notice}</div> : null}

      <div className="stat-grid novelty-type-summary">
        <StatCard label="Sin exportar" value={counts.NEW} detail="Todavía en ningún archivo" icon={FilePlus2} tone="blue" />
        <StatCard label="Modificadas" value={counts.MODIFIED} detail="Cambiaron desde su último archivo" icon={FilePen} tone="orange" />
        <StatCard label="Exportadas" value={counts.EXPORTED} detail="Sin cambios desde su último archivo" icon={CheckCircle2} tone="green" />
        <StatCard label="No se pueden exportar" value={blockedCount} detail="Les falta completar datos" icon={AlertTriangle} tone="red" />
      </div>

      <Section title="Novedades del período" subtitle="Por defecto quedan elegidas las que todavía no salieron en ningún archivo." action={<FileBarChart size={22} />}>
        <FilterPanel search={{ value: search, onChange: setSearch, placeholder: "Buscar por legajo, persona, código o detalle" }}>
          <label>
            Periodo
            <input type="month" value={period} disabled={busy} onChange={(event) => changePeriod(event.target.value)} />
          </label>
          <label>
            Fecha de aplicación
            <input
              type="date"
              min={bounds?.min}
              max={bounds?.max}
              value={applicationDate || preview?.applicationDate || ""}
              aria-invalid={dateError ? true : undefined}
              disabled={busy}
              onChange={(event) => setApplicationDate(event.target.value)}
            />
          </label>
        </FilterPanel>
        {dateError ? <small className="field-error" role="alert">{dateError}</small> : null}

        {status === "success" && preview ? (
          <div className="finnegans-notes">
            {refreshing ? (
              <div className="info-note compact finnegans-refreshing" role="status">
                <RefreshCw size={14} aria-hidden="true" />
                <span><b>Actualizando las novedades del período…</b> Hasta que lleguen, la tabla muestra los datos anteriores y no se puede cambiar la selección.</span>
              </div>
            ) : null}
            {!entries.length ? <div className="info-note">No hay novedades aprobadas para exportar en este período.</div> : null}
            {blockedCount ? (
              <div className="info-note readiness-blocked">
                <b>⚠ {blockedCount === 1 ? "1 novedad no se puede exportar todavía" : `${blockedCount} novedades no se pueden exportar todavía`}</b>
                <p>El motivo figura en la columna «Estado», con la acción para corregirlo cuando se resuelve desde acá. Las demás se pueden exportar igual.</p>
              </div>
            ) : null}
            {selectedInProgress ? (
              <div className="info-note compact">
                <b>{selectedInProgress === 1 ? "1 novedad elegida tiene un rango que todavía no terminó" : `${selectedInProgress} novedades elegidas tienen un rango que todavía no terminó`}</b>
                <p>Se pueden exportar. Si después cambian sus fechas o su valor, van a figurar como modificadas.</p>
              </div>
            ) : null}
            {selectedPreviouslyExported ? (
              <div className="info-note compact">
                <b>{selectedPreviouslyExported === 1 ? "1 novedad elegida ya salió en un archivo" : `${selectedPreviouslyExported} novedades elegidas ya salieron en un archivo`}</b>
                <p>Antes de generar el archivo vas a tener que confirmar la reexportación e indicar el motivo.</p>
              </div>
            ) : null}
            {overRowLimit ? (
              <div className="form-error" role="alert">
                El archivo XLS admite hasta {FINNEGANS_XLS_MAX_DATA_ROWS.toLocaleString("es-AR")} novedades y elegiste {selectedEntries.length.toLocaleString("es-AR")}. Elegí menos y generá el archivo en partes.
              </div>
            ) : null}
            {cellTooLong ? <div className="form-error" role="alert">{cellTooLong.message}</div> : null}
          </div>
        ) : null}

        {status === "success" && entries.length ? (
          <>
            <Tabs
              className="finnegans-filter-tabs"
              ariaLabel="Filtrar por estado de exportación"
              tabs={FILTERS.map((key) => ({ key, label: `${exportFilterLabels[key]} (${counts[key]})` }))}
              active={filter}
              onChange={(key) => setFilter(key as FinnegansExportFilter)}
            />
            <div className="bulk-toolbar finnegans-selection-toolbar">
              <label>
                <input
                  type="checkbox"
                  ref={(input) => {
                    if (input) input.indeterminate = visibleSelectedCount > 0 && !allVisibleSelected;
                  }}
                  checked={allVisibleSelected}
                  disabled={!visibleExportable.length || selectionLocked}
                  onChange={(event) => toggleVisible(event.target.checked)}
                />
                <span>
                  {plural(selectedEntries.length, "elegida", "elegidas")} de {plural(entries.length - blockedCount, "exportable", "exportables")}
                  {hiddenSelectedCount ? ` · ${hiddenSelectedCount} no ${hiddenSelectedCount === 1 ? "se ve" : "se ven"} con este filtro` : ""}
                </span>
              </label>
              <div className="bulk-toolbar-actions">
                <Button variant="ghost" disabled={selectionLocked} onClick={() => setSelected(defaultSelection(entries))}>Elegir sin exportar</Button>
                <Button variant="ghost" disabled={selectionLocked} onClick={() => setSelected(new Set(entries.filter((entry) => entry.exportable).map((entry) => entry.noveltyId)))}>Elegir todas</Button>
                <Button variant="ghost" disabled={selectionLocked || !selected.size} onClick={() => setSelected(new Set())}>Limpiar</Button>
                <Button icon={ListChecks} loading={reviewing} disabled={!canReview} onClick={startReview}>
                  {reviewing ? "Revisando..." : `Revisar y generar (${selectedEntries.length})`}
                </Button>
              </div>
            </div>
            {hasDescriptions ? (
              <div className="finnegans-review-toolbar">
                <Button variant="ghost" icon={showDescriptions ? EyeOff : Eye} disabled={refreshing} onClick={() => setDescriptionsRevealedFor(showDescriptions ? null : preview ?? null)}>
                  {showDescriptions ? "Ocultar descripciones" : "Mostrar descripciones"}
                </Button>
              </div>
            ) : null}
          </>
        ) : null}

        <DataTable
          status={status === "loading" ? "loading" : status === "error" ? "error" : visible.length === 0 ? "empty" : "ready"}
          minWidth={980}
          emptyText={entries.length ? "No hay novedades con este filtro." : "No hay novedades para exportar en este período."}
          errorMessage="No pudimos cargar las novedades del período. Intentá nuevamente."
          onRetry={() => setRetry((value) => value + 1)}
        >
          <table aria-label="Novedades del período" aria-busy={refreshing || undefined} className={refreshing ? "finnegans-table-refreshing" : undefined}>
            <thead>
              <tr>
                <th aria-label="Elegir" />
                <th>Persona</th>
                <th>Legajo</th>
                <th>Novedad</th>
                <th>Valor 1</th>
                <th>Vigencia</th>
                <th>Descripción</th>
                <th>Exportación</th>
                <th>Estado</th>
              </tr>
            </thead>
            <tbody>
              {visible.map((entry) => {
                const { row } = entry;
                const badge = exportStatusBadges[entry.exportState.status];
                const label = `${row.employeeName || row.LEGAJO} · ${row.NOVEDAD} · ${row.FECHADESDE || "sin fecha"}`;
                return (
                  <tr key={entry.noveltyId} className={entry.exportable ? undefined : "finnegans-row-blocked"}>
                    <td>
                      <input
                        type="checkbox"
                        aria-label={entry.exportable ? `Elegir ${label}` : `No se puede exportar ${label}`}
                        disabled={!entry.exportable || selectionLocked}
                        checked={entry.exportable && selected.has(entry.noveltyId)}
                        onChange={(event) => toggle(entry.noveltyId, event.target.checked)}
                      />
                    </td>
                    <td className="finnegans-person">
                      <OverflowCell value={row.employeeName || "-"} />
                      <span className="table-sub">{row.detail}</span>
                    </td>
                    <td className="cell-nowrap"><b>{row.LEGAJO}</b></td>
                    <td className="cell-nowrap">{row.NOVEDAD || "-"}</td>
                    <td>{row.VALOR1 || "-"}</td>
                    <td><FinnegansValidity from={row.FECHADESDE} to={row.FECHAHASTA} /></td>
                    <td>{!row.DESCRIPCION ? "-" : showDescriptions ? <OverflowCell value={row.DESCRIPCION} /> : <span className="table-sub">Oculta</span>}</td>
                    <td>
                      <Badge tone={badge.tone}>{badge.label}</Badge>
                      {exportHistoryLines(entry.exportState.fileCount, entry.exportState.lastBatchId ? batchById.get(entry.exportState.lastBatchId) : undefined, formatDateTime).map((line) => (
                        <span key={line} className="table-sub finnegans-nowrap">{line}</span>
                      ))}
                    </td>
                    <td>
                      <div className="finnegans-badges">
                        {entry.exportable ? <Badge tone="success">Lista</Badge> : <Badge tone="warning">No exportable</Badge>}
                        {entry.rangeInProgress ? <Badge tone="info">Rango en curso</Badge> : null}
                        {row.aviso ? <Badge tone="warning">{duplicateWarningLabels[row.aviso]}</Badge> : null}
                      </div>
                      {entry.reasonCodes.map((code) => <span key={code} className="table-sub">{reasonLabels[code]}</span>)}
                      {!entry.exportable && entry.fixes.length ? (
                        <div className="finnegans-fix-actions">
                          {entry.fixes.includes("NOVELTY") ? (
                            <button
                              type="button"
                              className="table-link"
                              disabled={selectionLocked || openingCorrection}
                              aria-label={`Corregir novedad: ${label}`}
                              onClick={() => void openCorrection(entry.noveltyId, entry.reasonCodes)}
                            >
                              <FilePen size={14} aria-hidden="true" />
                              {openingCorrectionId === entry.noveltyId ? "Abriendo..." : "Corregir novedad"}
                            </button>
                          ) : null}
                          {entry.fixes.includes("NOVELTY_TYPE") && entry.noveltyTypeId ? (
                            <Link
                              className="table-link"
                              to={`/configuracion/tipos-novedades/${entry.noveltyTypeId}`}
                              aria-label={row.detail ? `Configurar tipo ${row.detail}` : "Configurar tipo"}
                              onClick={() => rememberReturn(blockedByTheSameFix(entries, entry, "NOVELTY_TYPE"))}
                            >
                              <Settings2 size={14} aria-hidden="true" />
                              Configurar tipo
                            </Link>
                          ) : null}
                          {entry.fixes.includes("COVERAGE") && entry.employeeId ? (
                            <Link
                              className="table-link"
                              to={`/horas/${entry.employeeId}?period=${encodeURIComponent(preview?.period ?? period)}`}
                              aria-label={`Revisar cobertura en Gestión horaria: ${label}`}
                              onClick={() => rememberReturn(blockedByTheSameFix(entries, entry, "COVERAGE"))}
                            >
                              <CalendarClock size={14} aria-hidden="true" />
                              Revisar cobertura
                            </Link>
                          ) : null}
                        </div>
                      ) : null}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </DataTable>
      </Section>

      {preview?.retired.length ? (
        <Section title="Exportadas que ya no corresponden" subtitle="Salieron en un archivo de este período y después se rechazaron, se eliminaron o dejaron de exportarse." action={<AlertTriangle size={22} />}>
          <FinnegansRetiredExports retired={preview.retired} batches={preview.exportBatches} />
        </Section>
      ) : null}

      <Section title="Historial de archivos" subtitle="Archivos ya generados para el período. Cada uno se descarga tal como se generó." action={<History size={22} />}>
        {bounds ? <FinnegansExportHistory status={historyStatus} batches={historyBatches} period={period} /> : <div className="empty"><span>Elegí un período para ver el historial.</span></div>}
      </Section>

      {correction ? (
        <NoveltyModal
          employees={[correction.employee]}
          correction={correction.source}
          correctionReasons={correction.reasons}
          contextNote="Al guardar se recalcula la cobertura de la novedad y se actualizan las novedades del período. La selección que hiciste se conserva."
          close={() => setCorrection(null)}
          saved={correctionSaved}
        />
      ) : null}

      {session ? (
        <FinnegansReviewModal
          session={session}
          failure={modalFailure}
          exporting={exporting}
          reviewing={reviewing}
          onConfirm={confirmExport}
          onReviewAgain={reviewAgain}
          onClose={closeReview}
        />
      ) : null}
    </>
  );
}
