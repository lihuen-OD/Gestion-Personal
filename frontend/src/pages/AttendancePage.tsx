import { useEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { AlertTriangle, CalendarDays, Camera, CheckCircle2, Clock3, DoorOpen, Eye, FilePlus2, Search, TimerReset, X } from "lucide-react";
import { attendanceApiService, type AttendanceObservation, type AttendancePunch, type AttendanceShift } from "../services/api/attendanceApiService";
import { getUserErrorMessage } from "../services/api/apiClient";
import { WorkShiftSegmentsPanel } from "../components/attendance/WorkShiftSegmentsPanel";
import { Badge } from "../components/ui/Badge";
import { Button } from "../components/ui/Button";
import { EmptyState } from "../components/ui/EmptyState";
import { LoadingState } from "../components/ui/LoadingState";
import { PageHeader } from "../components/ui/PageHeader";
import { Section } from "../components/ui/Section";
import { StatCard } from "../components/ui/StatCard";
import { Modal } from "../components/ui/Modal";
import { TableShell } from "../components/ui/TableShell";
import { useDebouncedValue } from "../utils/useDebouncedValue";
import { argentinaDateKey } from "../utils/argentinaDateKey";
import { formatCalendarDate } from "../utils/date";
import { formatDurationMinutes } from "../utils/hours";
import { NoveltyFromContextModal } from "../components/novelties/NoveltyFromContextModal";
import { buildNoveltyPrefillFromAttendanceShiftProblem, buildNoveltyPrefillFromInactivityIncident, type NoveltyPrefillContext } from "../utils/noveltyFromAlert";
import { TOAST_SUCCESS_MS } from "../utils/toast";
import { workShiftStatusLabel, workShiftStatusTone } from "../utils/status";
import { attendanceSourceLabel } from "../utils/attendanceSource";
import { buildAttendanceHoursLink, readAttendanceFilters, type AttendanceObservationTypeFilter, type AttendanceReturnFilters, type AttendanceReviewStatusFilter } from "../utils/attendanceHoursLink";

const OBSERVED_PAGE_SIZE = 10;
// Refresco automático del resumen mientras la pestaña está visible: una
// fichada del kiosco aparece en Asistencia sin recargar (sin WebSockets/SSE).
export const ATTENDANCE_REFRESH_INTERVAL_MS = 15_000;

function observationId(item: AttendanceObservation) {
  if (item.kind === "SHIFT") return `${item.kind}-${item.shift.id}`;
  if (item.kind === "PUNCH") return `${item.kind}-${item.punch.id}`;
  return `${item.kind}-${item.incident.id}`;
}

function todayKey() {
  return argentinaDateKey(new Date());
}

function employeeName(shift: Pick<AttendanceShift, "employee"> | Pick<AttendancePunch, "employee">) {
  return `${shift.employee.lastName}, ${shift.employee.firstName}`;
}

function formatTime(value?: string | null) {
  if (!value) return "-";
  return new Intl.DateTimeFormat("es-AR", {
    timeZone: "America/Argentina/Cordoba",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date(value));
}

const dayMonthFormatter = new Intl.DateTimeFormat("es-AR", {
  timeZone: "America/Argentina/Cordoba",
  day: "2-digit",
  month: "2-digit",
});

function formatDateTime(value?: string | null) {
  if (!value) return "-";
  return `${dayMonthFormatter.format(new Date(value))} · ${formatTime(value)}`;
}

function toDateTimeLocalValue(value = new Date()) {
  const local = new Date(value.getTime() - value.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 16);
}

function faceStatusLabel(status?: string | null) {
  const labels: Record<string, string> = {
    VALID: "Rostro válido",
    NO_FACE: "Sin rostro",
    MULTIPLE_FACES: "Más de una cara",
    LOW_LIGHT: "Baja luz",
    FACE_TOO_SMALL: "Rostro pequeño",
    CAMERA_ERROR: "Error cámara",
  };
  // Etapa 15M.20: idem attendanceSourceLabel — cubre hoy los 6/6 valores de
  // FaceValidationStatus, con fallback fijo en vez del enum crudo.
  if (!status) return "Sin validación";
  return labels[status] || "Estado de validación no identificado";
}

// Etapa 10E: antes se mostraba item.shift.status.replace(/_/g, " ") crudo
// ("FALTA SALIDA", "INVALIDO" sin acento) — sólo cubre los 4 status que
// attendanceObservations puede devolver para type=SHIFT (ver
// timeEntries.repository.ts:attendanceObservations, shiftTotalWhere).
// Etapa 15M.20: el fallback pasó de "status crudo" a un texto fijo — hoy
// sólo cubre 4 de los 9 WorkShiftStatus, así que un 5to status usado como
// "problema" en el futuro debe mostrar un mensaje humano, nunca el enum.
function shiftProblemLabel(status: string) {
  const labels: Record<string, string> = {
    OBSERVADO: "Jornada observada",
    FALTA_SALIDA: "Falta registrar la salida",
    FALTA_INGRESO: "Falta registrar el ingreso",
    INVALIDO: "Jornada inválida",
  };
  return labels[status] || "Problema no identificado";
}

function hasPunchPhoto(punch?: { photoStoragePath?: string | null; photoUrl?: string | null; photoFileId?: string | null; thumbnailFileId?: string | null } | null) {
  return Boolean(punch?.photoFileId || punch?.thumbnailFileId || punch?.photoStoragePath || punch?.photoUrl);
}

const RISK_LABEL: Record<string, string> = {
  NORMAL: "Normal",
  MISSING_OUT: "Posible olvido de salida",
  EXPIRED: "Jornada vencida",
};

const RISK_TONE: Record<string, "success" | "warning" | "danger"> = {
  NORMAL: "success",
  MISSING_OUT: "warning",
  EXPIRED: "danger",
};

function PunchEvidence({ punch, label, onViewPhoto }: { punch?: AttendanceShift["startPunch"] | AttendanceShift["endPunch"] | null; label: string; onViewPhoto: (id: string) => void }) {
  if (!punch) return null;
  return (
    <div className="attendance-evidence">
      <span>{faceStatusLabel(punch.faceValidationStatus)}</span>
      {hasPunchPhoto(punch) ? (
        <button type="button" className="table-icon-action" title={label} aria-label={label} onClick={() => onViewPhoto(punch.id)}>
          <Camera size={14} />
          <span>{label}</span>
        </button>
      ) : null}
    </div>
  );
}

function ShiftRows({ items, emptyText, showSegments = false, showRisk = false, onAction, onViewPhoto, onViewSegments }: { items: AttendanceShift[]; emptyText: string; showSegments?: boolean; showRisk?: boolean; onAction?: (shift: AttendanceShift, action: ShiftActionType) => void; onViewPhoto: (id: string) => void; onViewSegments?: (shift: AttendanceShift) => void }) {
  if (!items.length) return <EmptyState text={emptyText} icon={Clock3} />;
  return (
    <TableShell minWidth={showRisk ? 1420 : 1080}>
    <table className="attendance-table">
      <thead>
        <tr>
          <th>Empleado</th>
          <th>Legajo</th>
          <th>Puesto</th>
          <th>Ingreso</th>
          <th>Salida</th>
          <th>Total</th>
          <th>Origen</th>
          {showRisk && <th>Turno</th>}
          {showRisk && <th>Salida esperada</th>}
          <th>Estado</th>
          {showRisk && <th>Riesgo</th>}
          {showSegments && <th>Tramos</th>}
          <th>Acción</th>
        </tr>
      </thead>
      <tbody>
        {items.map((shift) => (
          <tr key={shift.id}>
            <td>
              <strong>{employeeName(shift)}</strong>
              <span className="muted-line">Legajo {shift.employee.legajo}</span>
            </td>
            <td>{shift.employee.legajo}</td>
            <td>{shift.employee.position?.name || "-"}</td>
            <td>
              {formatDateTime(shift.startAt)}
              <PunchEvidence punch={shift.startPunch} label="Ver foto" onViewPhoto={onViewPhoto} />
            </td>
            <td>
              {formatDateTime(shift.endAt)}
              <PunchEvidence punch={shift.endPunch} label="Ver foto" onViewPhoto={onViewPhoto} />
            </td>
            <td>{formatDurationMinutes(shift.workedMinutes || shift.totalMinutes)}</td>
            <td>{attendanceSourceLabel(shift.source, shift.startPunch?.device?.name)}</td>
            {showRisk && <td>{shift.shiftTemplate ? shift.shiftTemplate.name : <em>Sin turno</em>}</td>}
            {showRisk && <td>{formatDateTime(shift.risk?.expectedExitAt)}</td>}
            <td><Badge tone={workShiftStatusTone(shift.status)}>{workShiftStatusLabel(shift.status)}</Badge></td>
            {showRisk && <td>{shift.risk ? <Badge tone={RISK_TONE[shift.risk.level]}>{RISK_LABEL[shift.risk.level]}</Badge> : "-"}</td>}
            {showSegments && (
              <td>
                <div className="attendance-segments">
                  {shift.timeSegments.length ? shift.timeSegments.map((segment) => (
                    <span key={segment.id}>{formatTime(segment.fromDateTime)} a {formatTime(segment.toDateTime)} · {formatDurationMinutes(segment.minutes)}</span>
                  )) : <span>Sin tramos</span>}
                </div>
                {onViewSegments ? (
                  <button type="button" className="table-icon-action" title="Ver detalle de tramos" aria-label="Ver detalle de tramos" onClick={() => onViewSegments(shift)}>
                    <Eye size={14} />
                    <span>Ver detalle</span>
                  </button>
                ) : null}
              </td>
            )}
            <td>
              <div className="attendance-actions">
                <Link className="table-icon-action" title="Ver carga de horas" aria-label="Ver carga de horas" to={`/horas/${shift.employeeId}?period=${argentinaDateKey(shift.startAt).slice(0, 7)}`}>
                  <Eye size={14} />
                  <span>Ver carga</span>
                </Link>
                {onAction && shift.status === "ABIERTO" ? (
                  <>
                    <button type="button" className="table-icon-action" title="Cerrar jornada" aria-label="Cerrar jornada" onClick={() => onAction(shift, "close")}><CheckCircle2 size={14} /><span>Cerrar</span></button>
                    <button type="button" className="table-icon-action" title="Registrar olvido de salida" aria-label="Registrar olvido de salida" onClick={() => onAction(shift, "missing")}><DoorOpen size={14} /><span>Olvido salida</span></button>
                  </>
                ) : null}
                {onAction && shift.status !== "OBSERVADO" ? (
                  <button type="button" className="table-icon-action" title="Marcar como observada" aria-label="Marcar como observada" onClick={() => onAction(shift, "observe")}><AlertTriangle size={14} /><span>Observar</span></button>
                ) : null}
              </div>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
    </TableShell>
  );
}

type ShiftActionType = "close" | "missing" | "observe";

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

function ObservationRows({ items, filters, focusId, onViewPhoto, onResolve, onViewSegments, onCreateNovelty }: { items: AttendanceObservation[]; filters: AttendanceReturnFilters; focusId?: string; onViewPhoto: (id: string) => void; onResolve: (kind: "SHIFT" | "PUNCH" | "INACTIVITY", id: string) => void; onViewSegments: (shift: AttendanceShift) => void; onCreateNovelty: (context: NoveltyPrefillContext) => void }) {
  if (!items.length) {
    return <EmptyState text="No hay problemas de fichada para los filtros seleccionados." icon={AlertTriangle} />;
  }
  return (
    <TableShell minWidth={1080}>
    <table className="attendance-table attendance-review-table">
      <thead><tr><th>Empleado</th><th>Fecha y hora</th><th>Problema</th><th>Detalle</th><th>Origen</th><th>Acción</th></tr></thead>
      <tbody>{items.map((item) => {
        if (item.kind === "INACTIVITY") {
          const incident = item.incident;
          const isPending = incident.status === "PENDIENTE";
          return <tr key={`INACTIVITY-${incident.id}`}>
            <td><strong>{employeeName(incident)}</strong><span className="muted-line">Legajo {incident.employee.legajo}</span></td>
            <td>{formatCalendarDate(incident.operationalDate)}</td>
            <td><Badge tone="danger">Sin actividad registrada</Badge></td>
            <td><span className="attendance-review-detail">{incident.observation}</span></td>
            <td>Control automático</td>
            <td>
              {isPending ? <button type="button" className="table-icon-action" title="Resolver" aria-label="Resolver" onClick={() => onResolve("INACTIVITY", incident.id)}><CheckCircle2 size={14} /><span>Resolver</span></button> : <Badge tone="success">Resuelta</Badge>}
              <button type="button" className="table-icon-action" title="Registrar novedad a partir de esta alerta" aria-label="Crear novedad" onClick={() => onCreateNovelty(buildNoveltyPrefillFromInactivityIncident(incident))}><FilePlus2 size={14} /><span>Crear novedad</span></button>
            </td>
          </tr>;
        }
        const record = item.kind === "SHIFT" ? item.shift : item.punch;
        const isPending = record.reviewStatus === "PENDIENTE";
        const problem = item.kind === "SHIFT" ? shiftProblemLabel(item.shift.status) : item.punch.type === "INGRESO" ? "Intento de ingreso" : "Intento de salida";
        const detail = item.kind === "SHIFT"
          ? item.shift.observation || (item.shift.status === "FALTA_SALIDA" ? "No se registró la salida" : "Jornada con conflicto")
          : item.punch.observation || faceStatusLabel(item.punch.faceValidationStatus);
        const rowId = observationId(item);
        return <tr key={rowId} data-observation-id={rowId} className={rowId === focusId ? "is-focus-row" : undefined}>
          <td><strong>{employeeName(record)}</strong><span className="muted-line">Legajo {record.employee.legajo}</span></td>
          <td>{formatDateTime(item.occurredAt)}</td>
          <td><Badge tone="danger">{problem}</Badge></td>
          <td>
            <span className="attendance-review-detail">{detail}</span>
            {item.kind === "PUNCH" && hasPunchPhoto(item.punch) ? <button type="button" className="table-icon-action" title="Ver foto" aria-label="Ver foto" onClick={() => onViewPhoto(item.punch.id)}><Camera size={14} /><span>Ver foto</span></button> : null}
            {item.kind === "SHIFT" ? <button type="button" className="table-icon-action" title="Ver tramos" aria-label="Ver tramos" onClick={() => onViewSegments(item.shift)}><Eye size={14} /><span>Ver tramos</span></button> : null}
          </td>
          <td>{attendanceSourceLabel(record.source, item.kind === "SHIFT" ? item.shift.startPunch?.device?.name : item.punch.device?.name)}</td>
          <td>
            {/* FALTA_SALIDA: ir a cargar las horas reales del día en la Carga de horas
                existente. Sólo navegación — no crea la salida ni resuelve el problema. */}
            {item.kind === "SHIFT" && item.shift.status === "FALTA_SALIDA" ? (
              <Link className="table-link attendance-hours-link" to={buildAttendanceHoursLink(item.shift, filters)} title="Cargar las horas reales del día en Carga de horas">
                <Clock3 size={14} aria-hidden="true" />
                Cargar horas
              </Link>
            ) : null}
            {isPending ? <button type="button" className="table-icon-action" title="Resolver" aria-label="Resolver" onClick={() => onResolve(item.kind, record.id)}><CheckCircle2 size={14} /><span>Resolver</span></button> : <Badge tone="success">Resuelta</Badge>}
            {item.kind === "SHIFT" ? <button type="button" className="table-icon-action" title="Registrar novedad a partir de esta alerta" aria-label="Crear novedad" onClick={() => onCreateNovelty(buildNoveltyPrefillFromAttendanceShiftProblem(item.shift, problem))}><FilePlus2 size={14} /><span>Crear novedad</span></button> : null}
          </td>
        </tr>;
      })}</tbody>
    </table>
    </TableShell>
  );
}

export function AttendancePage() {
  const [searchParams] = useSearchParams();
  // `?date=YYYY-MM-DD`: llegada desde Cierres mensuales (jornada abierta de ese día).
  const [date, setDate] = useState(() => {
    const requested = searchParams.get("date");
    return requested && /^\d{4}-\d{2}-\d{2}$/.test(requested) ? requested : todayKey();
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
  const [observationsRefresh, setObservationsRefresh] = useState(0);
  const [reviewAction, setReviewAction] = useState<{ kind: "SHIFT" | "PUNCH" | "INACTIVITY"; id: string }>();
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
    setObservationsError("");
    try {
      const result = await attendanceApiService.getObservations({ date: observationDate || undefined, search: debouncedObservedQuery, type: observedType, reviewStatus: observedStatus, before: observationsMeta.nextBefore, take: OBSERVED_PAGE_SIZE });
      setObservations((current) => [...current, ...result.data.filter((next) => !current.some((item) => observationId(item) === observationId(next)))]);
      setObservationsMeta({ total: result.meta.total, hasMore: result.meta.hasMore, nextBefore: result.meta.nextBefore });
    } catch {
      setObservationsError("No se pudieron cargar más problemas de fichada.");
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
    setPhotoError("");
    setPhotoLoading(true);
    try {
      const result = await attendanceApiService.downloadPunchPhoto(id);
      closePhotoPreview();
      setPhotoPreview({
        url: URL.createObjectURL(result.blob),
        title: result.fileName || "Foto de fichada",
      });
    } catch (err) {
      setPhotoError(getUserErrorMessage(err, "No se pudo abrir la foto de la fichada."));
    } finally {
      setPhotoLoading(false);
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

  const actionTitle = shiftAction?.type === "close" ? "Cerrar jornada manualmente" : shiftAction?.type === "missing" ? "Marcar olvido de salida" : "Observar jornada";

  return (
    <div className="page-wrap attendance-page">
      <PageHeader
        eyebrow="Asistencia"
        title="Control de fichadas"
        description="Seguimiento diario de ingresos, salidas, jornadas abiertas y marcaciones observadas."
        action={(
          <div className="attendance-journey-filter">
            <span>Jornadas del día</span>
            <label className="date-filter"><CalendarDays size={16} /><input type="date" value={date} onChange={(event) => setDate(event.target.value)} /></label>
          </div>
        )}
      />

      <div className="stat-grid">
        <StatCard label="Jornadas abiertas" value={summary?.totals.open || 0} detail="Ingresos sin salida" icon={DoorOpen} tone="orange" />
        <StatCard label="Jornadas cerradas" value={summary?.totals.closed || 0} detail="Con salida registrada" icon={CheckCircle2} tone="green" />
        <StatCard label="Problemas del día" value={summary?.totals.observed || 0} detail="Detectados en la fecha de jornadas" icon={AlertTriangle} tone="red" />
        <StatCard label="Horas registradas" value={`${summary?.totals.workedHours || 0} h`} detail="Sobre jornadas cerradas" icon={TimerReset} tone="blue" />
      </div>

      {error && <div className="form-error">{error}</div>}

      <Section title="Jornadas abiertas" subtitle="Ordenadas por riesgo: vencidas y con posible olvido de salida primero, sin esperar siempre a las 20hs.">
        {loading ? <LoadingState variant="table" columns={12} /> : <ShiftRows items={summary?.openShifts || []} emptyText="No hay jornadas abiertas para esta fecha." showRisk onAction={openAction} onViewPhoto={openPunchPhoto} />}
      </Section>

      {photoError ? <div className="form-error">{photoError}</div> : null}

      <Section title="Jornadas cerradas" subtitle="Jornadas procesadas con sus tramos calculados y carga horaria generada.">
        {loading ? <LoadingState variant="table" columns={10} /> : <ShiftRows items={summary?.closedShifts || []} emptyText="No hay jornadas cerradas para esta fecha." showSegments onAction={openAction} onViewPhoto={openPunchPhoto} onViewSegments={setSegmentsShift} />}
      </Section>

      <Section
        title="Problemas de fichada"
        subtitle="Casos que requieren revisión. Podés resolverlos o descartarlos dejando un motivo."
        className="attendance-observed-panel"
        action={<button type="button" className="table-link" onClick={() => setObservedStatus((current) => current === "PENDIENTE" ? "RESUELTA" : "PENDIENTE")}>{observedStatus === "PENDIENTE" ? "Ver resueltas" : "Volver a pendientes"}</button>}
      >
        <div className="attendance-observed-filters">
          <label>
            <span>Fecha de observaciones</span>
            <div className="attendance-filter-control">
              <CalendarDays size={16} />
              <input type="date" value={observationDate} onChange={(event) => setObservationDate(event.target.value)} aria-label="Fecha de observaciones; vacío muestra todas" />
            </div>
            <small className="attendance-filter-help">Vacía: todas las fechas</small>
          </label>
          <label className="attendance-observed-search">
            <span>Empleado</span>
            <div className="attendance-filter-control">
              <Search size={16} />
              <input spellCheck={false} value={observedQuery} onChange={(event) => setObservedQuery(event.target.value)} placeholder="Nombre, legajo o puesto" />
            </div>
          </label>
          <label>
            <span>Mostrar</span>
            <select value={observedType} onChange={(event) => setObservedType(event.target.value as typeof observedType)}>
              <option value="ALL">Todos los tipos</option>
              <option value="SHIFT">Jornadas con conflicto</option>
              <option value="PUNCH">Intentos inválidos</option>
              <option value="INACTIVITY">Sin actividad registrada</option>
            </select>
          </label>
          {(observationDate || observedQuery || observedType !== "ALL") ? (
            <div className="attendance-clear-filters-slot">
              <span className="attendance-filter-spacer" aria-hidden="true">&nbsp;</span>
              <button type="button" className="attendance-clear-filters" onClick={() => { setObservationDate(""); setObservedQuery(""); setObservedType("ALL"); }}>
                <X size={15} /> Limpiar
              </button>
            </div>
          ) : null}
        </div>
        <div className="attendance-results-bar">
          <span><b>{observationsMeta.total}</b> {observedStatus === "PENDIENTE" ? "problemas pendientes" : "problemas resueltos"} · mostrando {observations.length}</span>
          <small>El servidor carga únicamente {OBSERVED_PAGE_SIZE} por vez</small>
        </div>
        {observationsError ? <div className="form-error">{observationsError}</div> : null}
        {observationsLoading ? <LoadingState variant="table" columns={6} rows={4} /> : (
          <>
            <ObservationRows items={observations} filters={{ observationDate: observationDate || undefined, type: observedType, status: observedStatus, q: observedQuery || undefined }} focusId={focusObservationId} onViewPhoto={openPunchPhoto} onResolve={(kind, id) => { setReviewAction({ kind, id }); setReviewReason(""); setActionError(""); }} onViewSegments={setSegmentsShift} onCreateNovelty={setNoveltyContext} />
            {observationsMeta.hasMore ? <div className="attendance-load-more"><Button variant="subtle" onClick={loadMoreObservations} loading={observationsLoadingMore}>Cargar 10 más</Button></div> : null}
          </>
        )}
      </Section>

      {reviewAction ? (
        <Modal title="Resolver problema de fichada" close={() => setReviewAction(undefined)}>
          <div className="form-stack">
            <div className="info-note compact"><b>Resolución con trazabilidad</b><p>El caso saldrá de pendientes y quedará disponible en el historial.</p></div>
            <label>Cómo se resolvió<textarea spellCheck lang="es-AR" value={reviewReason} onChange={(event) => setReviewReason(event.target.value)} placeholder="Ej.: se corrigió la salida según lo informado por el responsable" /></label>
            {actionError ? <p className="error">{actionError}</p> : null}
            <div className="form-actions"><Button variant="subtle" onClick={() => setReviewAction(undefined)}>Cancelar</Button><Button onClick={confirmReviewAction} loading={actionLoading} disabled={!reviewReason.trim()}>Confirmar resolución</Button></div>
          </div>
        </Modal>
      ) : null}

      {shiftAction ? (
        <Modal title={actionTitle} close={closeAction}>
          <div className="form-stack">
            <div className="info-note compact">
              <b>{employeeName(shiftAction.shift)}</b>
              <p>Ingreso: {formatDateTime(shiftAction.shift.startAt)} · Legajo {shiftAction.shift.employee.legajo}</p>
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
            {actionError ? <p className="error">{actionError}</p> : null}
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
            <b>{employeeName(segmentsShift)}</b>
            <p>Legajo {segmentsShift.employee.legajo} · Ingreso {formatDateTime(segmentsShift.startAt)} · Salida {formatDateTime(segmentsShift.endAt)}</p>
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
