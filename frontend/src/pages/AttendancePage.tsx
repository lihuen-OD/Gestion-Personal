import { useEffect, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { AlertTriangle, CalendarDays, CheckCircle2, DoorOpen, TimerReset } from "lucide-react";
import { PunchPhotoSessionChangedError } from "../services/api/punchPhotoCache";
import { attendanceApiService, type AttendanceObservation, type AttendanceShift } from "../services/api/attendanceApiService";
import { getUserErrorMessage } from "../services/api/apiClient";
import { WorkShiftSegmentsPanel } from "../components/attendance/WorkShiftSegmentsPanel";
import { AttendanceProblemsTable, type ObservationKind } from "../components/attendance/AttendanceProblemsTable";
import { AttendanceShiftsTable, type ShiftActionType } from "../components/attendance/AttendanceShiftsTable";
import { MissingExitHoursModal } from "../components/attendance/MissingExitHoursModal";
import { attendanceEmployeeName, attendanceObservationId, formatAttendanceDateTime } from "../components/attendance/attendanceFormat";
import { Button } from "../components/ui/Button";
import { ErrorState } from "../components/ui/ErrorState";
import { FilterPanel } from "../components/ui/FilterPanel";
import { LoadingState } from "../components/ui/LoadingState";
import { PageHeader } from "../components/ui/PageHeader";
import { Section } from "../components/ui/Section";
import { StatCard } from "../components/ui/StatCard";
import { Modal } from "../components/ui/Modal";
import { Tabs, tabPanelProps } from "../components/ui/Tabs";
import { useDebouncedValue } from "../utils/useDebouncedValue";
import { argentinaDateKey } from "../utils/argentinaDateKey";
import { NoveltyFromContextModal } from "../components/novelties/NoveltyFromContextModal";
import type { NoveltyPrefillContext } from "../utils/noveltyFromAlert";
import { TOAST_SUCCESS_MS } from "../utils/toast";
import { ATTENDANCE_SEARCH_MAX_LENGTH, isCalendarDateKey, readAttendanceFilters, type AttendanceObservationTypeFilter, type AttendanceReviewStatusFilter } from "../utils/attendanceHoursLink";

const OBSERVED_PAGE_SIZE = 10;
// Refresco automático del resumen mientras la pestaña está visible: una
// fichada del kiosco aparece en Asistencia sin recargar (sin WebSockets/SSE).
export const ATTENDANCE_REFRESH_INTERVAL_MS = 15_000;

const TABS_ID = "attendance";
const ATTENDANCE_TABS = ["problemas", "abiertas", "cerradas"] as const;
type AttendanceTab = (typeof ATTENDANCE_TABS)[number];

function todayKey() {
  return argentinaDateKey(new Date());
}

function toDateTimeLocalValue(value = new Date()) {
  const local = new Date(value.getTime() - value.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 16);
}

/**
 * Pestaña inicial: la de la URL si es válida. Si no, `?date=` sin filtro de
 * observaciones es la llegada desde Cierres mensuales por una jornada abierta
 * de ese día → «Jornadas abiertas»; cualquier otra entrada abre la bandeja de
 * revisión («Problemas de fichada»).
 */
function initialTab(params: URLSearchParams): AttendanceTab {
  const requested = params.get("tab");
  if ((ATTENDANCE_TABS as readonly string[]).includes(requested ?? "")) return requested as AttendanceTab;
  return params.get("date") && !params.get("observationDate") ? "abiertas" : "problemas";
}

const MANUAL_CLOSE_REASONS = [
  "Olvido de salida",
  "Error de fichada",
  "Corte de sistema",
  "Corrección autorizada por supervisor",
  "Jornada de campo/campaña",
  "Otro",
];

type ShiftAction = {
  shift: AttendanceShift;
  type: ShiftActionType;
};

export function AttendancePage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const [tab, setTab] = useState<AttendanceTab>(() => initialTab(searchParams));
  // `?date=YYYY-MM-DD`: llegada desde Cierres mensuales (jornada abierta de ese día).
  const [date, setDate] = useState(() => {
    const requested = searchParams.get("date");
    return isCalendarDateKey(requested) ? requested : todayKey();
  });
  // `?observationDate`, `type`, `status`, `q`, `focus`: llegada desde Cierres
  // mensuales o regreso desde Carga de horas («Cargar horas» de un problema).
  // Cada valor se valida; uno inválido se ignora y queda el default.
  const [initialFilters] = useState(() => readAttendanceFilters(searchParams));
  const [observationDate, setObservationDate] = useState(initialFilters.observationDate ?? "");
  const [observedQuery, setObservedQuery] = useState(initialFilters.q ?? "");
  const debouncedObservedQuery = useDebouncedValue(observedQuery, 300);
  const [observedType, setObservedType] = useState<AttendanceObservationTypeFilter>(initialFilters.type ?? "ALL");
  const [observedStatus, setObservedStatus] = useState<AttendanceReviewStatusFilter>(initialFilters.status ?? "PENDIENTE");
  const focusObservationId = initialFilters.focus;
  const focusScrolled = useRef(false);
  const [observations, setObservations] = useState<AttendanceObservation[]>([]);
  const [observationsMeta, setObservationsMeta] = useState({ total: 0, hasMore: false, nextBefore: null as string | null });
  const [observationsLoading, setObservationsLoading] = useState(true);
  const [observationsLoadingMore, setObservationsLoadingMore] = useState(false);
  const [observationsError, setObservationsError] = useState("");
  const [loadMoreError, setLoadMoreError] = useState("");
  const [observationsRefresh, setObservationsRefresh] = useState(0);
  const [reviewAction, setReviewAction] = useState<{ kind: ObservationKind; id: string }>();
  // «Corregir horas» de una jornada FALTA_SALIDA (modal, sin salir de Asistencia).
  const [hoursShift, setHoursShift] = useState<AttendanceShift>();
  const [reviewReason, setReviewReason] = useState("");
  // Etapa 15G.2: contexto de la observación desde la que se está creando una
  // novedad. Crear la novedad no resuelve la observación -- eso sigue siendo
  // una acción manual aparte ("Resolver").
  const [noveltyContext, setNoveltyContext] = useState<NoveltyPrefillContext>();
  const [noveltyNotice, setNoveltyNotice] = useState("");
  const [refreshKey, setRefreshKey] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [actionError, setActionError] = useState("");
  const [actionLoading, setActionLoading] = useState(false);
  const [shiftAction, setShiftAction] = useState<ShiftAction>();
  const [actionReason, setActionReason] = useState("");
  const [closeReasonOption, setCloseReasonOption] = useState("");
  const [manualEndAt, setManualEndAt] = useState(toDateTimeLocalValue());
  const [summary, setSummary] = useState<Awaited<ReturnType<typeof attendanceApiService.getSummary>>>();
  const [photoPreview, setPhotoPreview] = useState<{ url: string; title: string }>();
  const [photoError, setPhotoError] = useState("");
  const [photoLoading, setPhotoLoading] = useState(false);
  const photoRequest = useRef(0);
  const [segmentsShift, setSegmentsShift] = useState<AttendanceShift>();

  useEffect(() => {
    let cancelled = false;
    // Etapa 9B: el refresco automático (más abajo) bumpea `refreshKey`,
    // que es dependencia de este efecto — sin esta guarda, cada ciclo volvía
    // a blanquear las tablas de jornadas abiertas/cerradas con el skeleton
    // completo aunque el usuario las estuviera mirando en ese momento. Sólo
    // se muestra el loading grande en la carga inicial real (sin summary
    // todavía); un cambio de fecha también queda silencioso y mantiene la
    // fecha/filtros elegidos, reemplazando la tabla recién cuando llega la
    // respuesta nueva.
    if (!summary) setLoading(true);
    setError("");
    // Desde el primer refresco (automático, al volver a la pestaña o tras una
    // acción) el resumen se pide a la red: con la caché, cada refresco
    // mostraba el dato del anterior.
    attendanceApiService.getSummary(date, { networkFirst: refreshKey > 0 })
      .then((result) => {
        if (!cancelled) setSummary(result);
      })
      .catch(() => {
        if (!cancelled) setError("No se pudo cargar el control de asistencia.");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [date, refreshKey]);

  // Sólo con la pestaña visible: oculta no pide nada; al volver refresca en el
  // acto y reinicia el ciclo (sin un segundo pedido inmediato). Cada refresco
  // descarta la respuesta en vuelo anterior (efecto de arriba) y getSummary
  // deduplica el pedido si sigue pendiente: nunca dos requests de la misma fecha.
  useEffect(() => {
    let timer: number | undefined;
    const refresh = () => setRefreshKey((value) => value + 1);
    const stop = () => window.clearInterval(timer);
    const start = () => { timer = window.setInterval(refresh, ATTENDANCE_REFRESH_INTERVAL_MS); };
    const onVisibilityChange = () => {
      stop();
      if (document.visibilityState !== "visible") return;
      refresh();
      start();
    };
    if (document.visibilityState === "visible") start();
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    // Etapa 14G.3: mismo criterio que el efecto de `summary` arriba (Etapa
    // 9B) — sin esta guarda, cambiar la fecha/búsqueda/tipo/estado de
    // "Problemas de fichada", o resolver una observación (bumpea
    // `observationsRefresh`), blanqueaba la tabla con el skeleton completo
    // aunque ya hubiera datos visibles. Sólo se muestra el loading grande en
    // la carga inicial real (sin observaciones todavía); un refetch por
    // filtro queda silencioso y reemplaza la tabla recién cuando llega la
    // respuesta nueva.
    if (!observations.length) setObservationsLoading(true);
    setObservationsError("");
    setLoadMoreError("");
    attendanceApiService.getObservations({ date: observationDate || undefined, search: debouncedObservedQuery, type: observedType, reviewStatus: observedStatus, take: OBSERVED_PAGE_SIZE })
      .then((result) => {
        if (cancelled) return;
        setObservations(result.data);
        setObservationsMeta({ total: result.meta.total, hasMore: result.meta.hasMore, nextBefore: result.meta.nextBefore });
      })
      .catch(() => { if (!cancelled) setObservationsError("No se pudieron cargar los problemas de fichada."); })
      .finally(() => { if (!cancelled) setObservationsLoading(false); });
    return () => { cancelled = true; };
  }, [observationDate, debouncedObservedQuery, observedType, observedStatus, observationsRefresh]);

  // Última URL que la propia vista escribió (o con la que se montó). Distingue
  // los cambios propios de una navegación externa a la misma ruta.
  const lastSyncedSearch = useRef(searchParams.toString());

  // URL → vista: una navegación a /asistencia sin desmontar la pantalla (p. ej.
  // el menú lateral estando en `?tab=cerradas`) vuelve a aplicar la pestaña y
  // los filtros de la URL nueva, igual que una carga desde cero. Declarado
  // antes que el efecto de abajo para que en el montaje no haga nada.
  useEffect(() => {
    const current = searchParams.toString();
    if (current === lastSyncedSearch.current) return;
    lastSyncedSearch.current = current;
    const requestedDate = searchParams.get("date");
    const filters = readAttendanceFilters(searchParams);
    setTab(initialTab(searchParams));
    setDate(isCalendarDateKey(requestedDate) ? requestedDate : todayKey());
    setObservationDate(filters.observationDate ?? "");
    setObservedQuery(filters.q ?? "");
    setObservedType(filters.type ?? "ALL");
    setObservedStatus(filters.status ?? "PENDIENTE");
  }, [searchParams]);

  // Vista → URL: la pestaña y los filtros quedan en la URL (replace: sin
  // entradas nuevas en el historial), así volver desde otra pantalla o recargar
  // conserva la vista. Sólo escribe la URL: los efectos de datos de arriba no
  // dependen de `searchParams`, así que esto nunca dispara un request.
  useEffect(() => {
    const next = new URLSearchParams();
    if (tab !== "problemas") next.set("tab", tab);
    if (date !== todayKey()) next.set("date", date);
    if (observationDate) next.set("observationDate", observationDate);
    if (observedType !== "ALL") next.set("type", observedType);
    if (observedStatus !== "PENDIENTE") next.set("status", observedStatus);
    if (debouncedObservedQuery.trim()) next.set("q", debouncedObservedQuery.trim());
    const value = next.toString();
    lastSyncedSearch.current = value;
    if (value !== searchParams.toString()) setSearchParams(next, { replace: true });
  }, [tab, date, observationDate, observedType, observedStatus, debouncedObservedQuery]);

  // Regreso desde Carga de horas: la fila del problema queda resaltada y a la
  // vista una sola vez. Si ya no está en la lista (p. ej. se resolvió), nada.
  useEffect(() => {
    if (!focusObservationId || focusScrolled.current || observationsLoading) return;
    const row = document.querySelector(`[data-observation-id="${focusObservationId}"]`);
    if (!row) return;
    focusScrolled.current = true;
    row.scrollIntoView?.({ block: "center" });
  }, [focusObservationId, observations, observationsLoading]);

  useEffect(() => {
    return () => {
      if (photoPreview?.url) URL.revokeObjectURL(photoPreview.url);
    };
  }, [photoPreview?.url]);

  const loadMoreObservations = async () => {
    if (!observationsMeta.nextBefore || observationsLoadingMore) return;
    setObservationsLoadingMore(true);
    setLoadMoreError("");
    try {
      const result = await attendanceApiService.getObservations({ date: observationDate || undefined, search: debouncedObservedQuery, type: observedType, reviewStatus: observedStatus, before: observationsMeta.nextBefore, take: OBSERVED_PAGE_SIZE });
      setObservations((current) => [...current, ...result.data.filter((next) => !current.some((item) => attendanceObservationId(item) === attendanceObservationId(next)))]);
      setObservationsMeta({ total: result.meta.total, hasMore: result.meta.hasMore, nextBefore: result.meta.nextBefore });
    } catch {
      setLoadMoreError("No se pudieron cargar más problemas de fichada.");
    } finally {
      setObservationsLoadingMore(false);
    }
  };

  const confirmReviewAction = async () => {
    if (!reviewAction || !reviewReason.trim()) return;
    setActionLoading(true);
    setActionError("");
    try {
      await attendanceApiService.resolveObservation(reviewAction.kind, reviewAction.id, "RESUELTA", reviewReason.trim());
      setReviewAction(undefined);
      setReviewReason("");
      setObservationsRefresh((value) => value + 1);
      setRefreshKey((value) => value + 1);
    } catch (err) {
      setActionError(getUserErrorMessage(err, "No se pudo resolver el problema de fichada."));
    } finally {
      setActionLoading(false);
    }
  };

  const openAction = (shift: AttendanceShift, type: ShiftActionType) => {
    setShiftAction({ shift, type });
    setActionReason("");
    setCloseReasonOption("");
    setActionError("");
    setManualEndAt(toDateTimeLocalValue());
  };

  const closeAction = () => {
    setShiftAction(undefined);
    setActionReason("");
    setCloseReasonOption("");
    setActionError("");
  };

  const selectCloseReason = (value: string) => {
    setCloseReasonOption(value);
    setActionReason(value === "Otro" ? "" : value);
  };

  const closePhotoPreview = () => {
    if (photoPreview?.url) URL.revokeObjectURL(photoPreview.url);
    setPhotoPreview(undefined);
    setPhotoError("");
  };

  const openPunchPhoto = async (id: string) => {
    // NT5: si se abre otra foto antes de que llegue ésta, la respuesta vieja no pisa a la nueva.
    const request = ++photoRequest.current;
    setPhotoError("");
    setPhotoLoading(true);
    try {
      const result = await attendanceApiService.downloadPunchPhoto(id);
      if (request !== photoRequest.current) return;
      closePhotoPreview();
      setPhotoPreview({
        url: URL.createObjectURL(result.blob),
        title: result.fileName || "Foto de fichada",
      });
    } catch (err) {
      // Una descarga de una sesión anterior (logout/cambio de cuenta) no muestra nada.
      if (request === photoRequest.current && !(err instanceof PunchPhotoSessionChangedError)) setPhotoError(getUserErrorMessage(err, "No se pudo abrir la foto de la fichada."));
    } finally {
      if (request === photoRequest.current) setPhotoLoading(false);
    }
  };

  const confirmShiftAction = async () => {
    if (!shiftAction || !actionReason.trim()) return;
    setActionLoading(true);
    setActionError("");
    try {
      if (shiftAction.type === "close") {
        await attendanceApiService.closeWorkShiftManually(shiftAction.shift.id, {
          endAt: new Date(manualEndAt).toISOString(),
          reason: actionReason.trim(),
        });
      } else if (shiftAction.type === "missing") {
        await attendanceApiService.markMissingOut(shiftAction.shift.id, actionReason.trim());
      } else {
        await attendanceApiService.observeWorkShift(shiftAction.shift.id, actionReason.trim());
      }
      closeAction();
      setRefreshKey((value) => value + 1);
    } catch (err) {
      setActionError(getUserErrorMessage(err, "No se pudo registrar la acción."));
    } finally {
      setActionLoading(false);
    }
  };

  const clearObservationFilters = () => {
    setObservationDate("");
    setObservedQuery("");
    setObservedType("ALL");
    setObservedStatus("PENDIENTE");
  };

  const actionTitle = shiftAction?.type === "close" ? "Cerrar jornada manualmente" : shiftAction?.type === "missing" ? "Marcar olvido de salida" : "Observar jornada";

  // Contadores de las pestañas: salen de la MISMA respuesta que llena cada
  // tabla (sin pedidos extra). Problemas: el total de la consulta con los
  // filtros activos; jornadas: los totales del resumen de la fecha, que el
  // backend calcula como el largo de esas mismas listas. Sin dato confiable
  // (cargando o con error) no se muestra un número.
  const problemsCount = !observationsLoading && !observationsError ? observationsMeta.total : undefined;
  const openCount = summary && !error ? summary.totals.open : undefined;
  const closedCount = summary && !error ? summary.totals.closed : undefined;
  const withCount = (label: string, count?: number) => (count === undefined ? label : `${label} (${count})`);
  const tabs = [
    { key: "problemas", label: withCount("Problemas de fichada", problemsCount) },
    { key: "abiertas", label: withCount("Jornadas abiertas", openCount) },
    { key: "cerradas", label: withCount("Jornadas cerradas", closedCount) },
  ];
  const kpiValue = (value: number | string) => (summary ? value : "—");
  const summaryUnavailable = Boolean(error) && !summary;
  const retrySummary = () => setRefreshKey((value) => value + 1);
  const statusLabel = observedStatus === "PENDIENTE" ? "pendientes" : "resueltos";

  const shiftPanel = (variant: "open" | "closed") => {
    if (loading) return variant === "open" ? <LoadingState variant="table" columns={7} /> : <LoadingState variant="table" columns={8} />;
    if (summaryUnavailable) return <ErrorState message="No pudimos cargar las jornadas de esta fecha." onRetry={retrySummary} />;
    return (
      <>
        {error ? <div className="form-error" role="status">No se pudo actualizar la información. Se muestran los últimos datos cargados.</div> : null}
        <AttendanceShiftsTable
          variant={variant}
          items={(variant === "open" ? summary?.openShifts : summary?.closedShifts) || []}
          emptyText={variant === "open" ? "No hay jornadas abiertas para esta fecha." : "No hay jornadas cerradas para esta fecha."}
          onAction={openAction}
          onViewPhoto={openPunchPhoto}
          onViewSegments={variant === "closed" ? setSegmentsShift : undefined}
        />
      </>
    );
  };

  // Sin `.page-wrap` propio: AppShell ya lo provee y es el único dueño del
  // scroll vertical (antes había un segundo contenedor de scroll anidado).
  return (
    <div className="attendance-page">
      <PageHeader
        eyebrow="Asistencia"
        title="Control de asistencia"
        description="Revisión de problemas de fichada y seguimiento diario de jornadas abiertas y cerradas."
        action={(
          <div className="attendance-journey-filter">
            <span>Jornadas del día</span>
            <label className="date-filter"><CalendarDays size={16} aria-hidden="true" /><input type="date" value={date} onChange={(event) => setDate(event.target.value)} aria-label="Fecha de las jornadas" /></label>
          </div>
        )}
      />

      <div className="stat-grid">
        <StatCard label="Jornadas abiertas" value={kpiValue(summary?.totals.open ?? 0)} detail="Ingresos sin salida en la fecha" icon={DoorOpen} tone="orange" />
        <StatCard label="Jornadas cerradas" value={kpiValue(summary?.totals.closed ?? 0)} detail="Con salida registrada" icon={CheckCircle2} tone="green" />
        <StatCard label="Problemas del día" value={kpiValue(summary?.totals.observed ?? 0)} detail="Jornadas y fichadas pendientes de la fecha" icon={AlertTriangle} tone="red" />
        <StatCard label="Horas registradas" value={kpiValue(`${summary?.totals.workedHours ?? 0} h`)} detail="Sobre jornadas cerradas" icon={TimerReset} tone="blue" />
      </div>

      <Tabs className="attendance-tabs" ariaLabel="Secciones de asistencia" idBase={TABS_ID} tabs={tabs} active={tab} onChange={(key) => setTab(key as AttendanceTab)} />

      {photoError ? <div className="form-error" role="alert">{photoError}</div> : null}

      {/* Los tres paneles quedan montados (los inactivos con `hidden`): cambiar
          de pestaña no vuelve a pedir datos ni rearma las tablas. */}
      <div {...tabPanelProps(TABS_ID, "problemas")} hidden={tab !== "problemas"}>
        <Section
          title="Problemas de fichada"
          subtitle="Casos que requieren revisión. Cargá las horas reales cuando falte la salida y resolvé cada caso dejando el motivo."
          className="attendance-observed-panel"
        >
          <FilterPanel
            title="Filtros"
            search={{
              value: observedQuery,
              // Mismo tope que el regreso desde Carga de horas: un texto más largo no
              // sobreviviría a la vuelta (parseAttendanceReturnPath lo rechaza).
              onChange: (value) => setObservedQuery(value.slice(0, ATTENDANCE_SEARCH_MAX_LENGTH)),
              placeholder: "Nombre, legajo o puesto",
            }}
            onClear={clearObservationFilters}
          >
            <label>
              Fecha del problema
              <input type="date" value={observationDate} onChange={(event) => setObservationDate(event.target.value)} aria-label="Fecha de observaciones; vacío muestra todas" />
              <small className="attendance-filter-help">Vacía: todas las fechas</small>
            </label>
            <label>
              Mostrar
              <select value={observedType} onChange={(event) => setObservedType(event.target.value as AttendanceObservationTypeFilter)}>
                <option value="ALL">Todos los tipos</option>
                <option value="SHIFT">Jornadas con conflicto</option>
                <option value="PUNCH">Intentos inválidos</option>
                <option value="INACTIVITY">Sin actividad registrada</option>
              </select>
            </label>
            <label>
              Estado
              <select value={observedStatus} onChange={(event) => setObservedStatus(event.target.value as AttendanceReviewStatusFilter)}>
                <option value="PENDIENTE">Pendientes</option>
                <option value="RESUELTA">Resueltos</option>
              </select>
            </label>
          </FilterPanel>
          {observationsLoading ? <LoadingState variant="table" columns={6} rows={4} /> : observationsError ? (
            <ErrorState message={observationsError} onRetry={() => setObservationsRefresh((value) => value + 1)} />
          ) : (
            <>
              <div className="attendance-results-bar" aria-live="polite">
                <span><b>{observationsMeta.total}</b> problemas {statusLabel} · mostrando {observations.length}</span>
                <small>Se cargan de a {OBSERVED_PAGE_SIZE}</small>
              </div>
              <AttendanceProblemsTable
                items={observations}
                focusId={focusObservationId}
                onCorrectHours={setHoursShift}
                onViewPhoto={openPunchPhoto}
                onResolve={(kind, id) => { setReviewAction({ kind, id }); setReviewReason(""); setActionError(""); }}
                onViewSegments={setSegmentsShift}
                onCreateNovelty={setNoveltyContext}
              />
              {loadMoreError ? <div className="form-error">{loadMoreError}</div> : null}
              {observationsMeta.hasMore ? <div className="attendance-load-more"><Button variant="subtle" onClick={loadMoreObservations} loading={observationsLoadingMore}>Cargar {OBSERVED_PAGE_SIZE} más</Button></div> : null}
            </>
          )}
        </Section>
      </div>

      <div {...tabPanelProps(TABS_ID, "abiertas")} hidden={tab !== "abiertas"}>
        <Section title="Jornadas abiertas" subtitle="Ordenadas por riesgo: vencidas y con posible olvido de salida primero.">
          {shiftPanel("open")}
        </Section>
      </div>

      <div {...tabPanelProps(TABS_ID, "cerradas")} hidden={tab !== "cerradas"}>
        <Section title="Jornadas cerradas" subtitle="Jornadas procesadas con sus tramos calculados y la carga horaria generada.">
          {shiftPanel("closed")}
        </Section>
      </div>

      {hoursShift ? (
        <MissingExitHoursModal
          shift={hoursShift}
          filters={{ observationDate: observationDate || undefined, type: observedType, status: observedStatus, q: observedQuery || undefined }}
          onClose={(saved) => {
            setHoursShift(undefined);
            if (saved) setRefreshKey((value) => value + 1);
          }}
          onResolved={() => {
            setHoursShift(undefined);
            setObservationsRefresh((value) => value + 1);
            setRefreshKey((value) => value + 1);
          }}
        />
      ) : null}

      {reviewAction ? (
        <Modal title="Resolver problema de fichada" close={() => setReviewAction(undefined)}>
          <div className="form-stack">
            <div className="info-note compact"><b>Resolución con trazabilidad</b><p>El caso saldrá de pendientes y quedará disponible en el historial.</p></div>
            <label>Cómo se resolvió<textarea spellCheck lang="es-AR" value={reviewReason} onChange={(event) => setReviewReason(event.target.value)} placeholder="Ej.: se corrigió la salida según lo informado por el responsable" /></label>
            {actionError ? <p className="error" role="alert">{actionError}</p> : null}
            <div className="form-actions"><Button variant="subtle" onClick={() => setReviewAction(undefined)}>Cancelar</Button><Button onClick={confirmReviewAction} loading={actionLoading} disabled={!reviewReason.trim()}>Confirmar resolución</Button></div>
          </div>
        </Modal>
      ) : null}

      {shiftAction ? (
        <Modal title={actionTitle} close={closeAction}>
          <div className="form-stack">
            <div className="info-note compact">
              <b>{attendanceEmployeeName(shiftAction.shift)}</b>
              <p>Ingreso: {formatAttendanceDateTime(shiftAction.shift.startAt)} · Legajo {shiftAction.shift.employee.legajo}</p>
            </div>
            {shiftAction.type === "close" ? (
              <>
                <label>
                  Hora de salida
                  <input type="datetime-local" value={manualEndAt} onChange={(event) => setManualEndAt(event.target.value)} />
                </label>
                <label>
                  Motivo
                  <select value={closeReasonOption} onChange={(event) => selectCloseReason(event.target.value)}>
                    <option value="">Seleccionar motivo...</option>
                    {MANUAL_CLOSE_REASONS.map((option) => <option key={option} value={option}>{option}</option>)}
                  </select>
                </label>
              </>
            ) : null}
            {shiftAction.type !== "close" || closeReasonOption === "Otro" ? (
              <label>
                {shiftAction.type === "close" ? "Detalle del motivo" : "Motivo obligatorio"}
                <textarea spellCheck lang="es-AR" value={actionReason} onChange={(event) => setActionReason(event.target.value)} placeholder="Indicá el motivo para dejar trazabilidad" />
              </label>
            ) : null}
            {!actionReason.trim() ? <p className="error">El motivo es obligatorio.</p> : null}
            {actionError ? <p className="error" role="alert">{actionError}</p> : null}
            <div className="form-actions">
              <Button variant="subtle" onClick={closeAction}>Cancelar</Button>
              <Button variant={shiftAction.type === "missing" ? "danger" : "primary"} onClick={confirmShiftAction} loading={actionLoading} disabled={!actionReason.trim()}>
                Confirmar
              </Button>
            </div>
          </div>
        </Modal>
      ) : null}

      {segmentsShift ? (
        <Modal title="Segmentos de la jornada" close={() => setSegmentsShift(undefined)}>
          <div className="info-note compact">
            <b>{attendanceEmployeeName(segmentsShift)}</b>
            <p>Legajo {segmentsShift.employee.legajo} · Ingreso {formatAttendanceDateTime(segmentsShift.startAt)} · Salida {formatAttendanceDateTime(segmentsShift.endAt)}</p>
          </div>
          <WorkShiftSegmentsPanel segments={segmentsShift.timeSegments} entries={segmentsShift.timeEntries} />
        </Modal>
      ) : null}

      {photoPreview ? (
        <Modal title={photoPreview.title} close={closePhotoPreview}>
          <div className="attendance-photo-preview">
            <img src={photoPreview.url} alt="Evidencia de fichada" />
          </div>
        </Modal>
      ) : null}

      {photoLoading ? (
        <Modal title="Evidencia de fichada" close={() => undefined} closeDisabled>
          <LoadingState text="Cargando evidencia fotográfica..." />
        </Modal>
      ) : null}

      {noveltyContext ? (
        <NoveltyFromContextModal
          context={noveltyContext}
          close={() => setNoveltyContext(undefined)}
          saved={() => {
            setNoveltyContext(undefined);
            setNoveltyNotice("Novedad creada. RRHH la revisa como cualquier otra novedad.");
            // Etapa 15M.16: faltaba este auto-cierre -- el mensaje quedaba
            // anclado en pantalla indefinidamente (mismo bug duplicado en
            // NotificationsPage.tsx, mismo flujo de origen). El resto de los
            // ".toast" de la app siempre se limpian solos; éste era la
            // excepción, no la regla.
            setTimeout(() => setNoveltyNotice(""), TOAST_SUCCESS_MS);
          }}
        />
      ) : null}

      {noveltyNotice ? <div className="toast" role="status">{noveltyNotice}</div> : null}
    </div>
  );
}
