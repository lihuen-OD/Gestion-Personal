import { useEffect, useMemo, useRef, useState } from "react";
import { Bell, Check, ChevronDown, ChevronRight, Eye, FilePlus2, User } from "lucide-react";
import { Link } from "react-router-dom";
import { PageHeader } from "../components/ui/PageHeader";
import { Section } from "../components/ui/Section";
import { LoadingState } from "../components/ui/LoadingState";
import { ErrorState } from "../components/ui/ErrorState";
import { Badge } from "../components/ui/Badge";
import { Button } from "../components/ui/Button";
import { FilterPanel } from "../components/ui/FilterPanel";
import { NOTIFICATIONS_POLL_INTERVAL_MS, NOTIFICATIONS_REFRESH_WINDOW_MAX, workforceApiService, type AttendanceNotificationIncident, type SystemNotification, type SystemNotificationListMeta, type SystemNotificationListParams } from "../services/api/workforceApiService";
import { NoveltyFromContextModal } from "../components/novelties/NoveltyFromContextModal";
import { buildNoveltyPrefillFromNotification, type NoveltyPrefillContext } from "../utils/noveltyFromAlert";
import { TOAST_SUCCESS_MS } from "../utils/toast";
import { formatCalendarDate, formatDateTime, formatInstantDate } from "../utils/date";
import { DATE_RANGE_ORDER_MESSAGE, isInvalidDateRange, useDebouncedDateRange } from "../utils/dateRangeFilter";
import { startVisibleInterval } from "../utils/visibleInterval";
import { groupNotifications, isGroupPossiblyIncomplete, notificationDayLabel, type NotificationGroup } from "../utils/notificationGroups";

const PAGE_SIZE = 20;
type StatusFilter = "" | "NO_LEIDA" | "LEIDA";
type Filters = { status: StatusFilter; dateFrom: string; dateTo: string };

const emptyFilters: Filters = { status: "", dateFrom: "", dateTo: "" };
const emptyMeta: SystemNotificationListMeta = { total: 0, page: 1, pageSize: PAGE_SIZE, hasMore: false, nextCursor: null };

function filterParams(filters: Filters): SystemNotificationListParams {
  return { status: filters.status || undefined, dateFrom: filters.dateFrom || undefined, dateTo: filters.dateTo || undefined };
}

// docs/decisions/NOTIFICATIONS_EVENT_ORDER.md: `eventAt` es la única fuente
// de la fecha visible de cada hecho — la misma con la que el backend filtra
// Desde/Hasta. Sólo cambia el FORMATO: "sin actividad registrada" es un
// hecho de día calendario (eventAt = 00:00 Argentina de ese día), mostrar
// "00:00" sugeriría una hora que no existe.
function notificationDateLabel(item: Pick<SystemNotification, "entityType" | "eventAt">): string {
  return item.entityType === "AttendanceInactivityIncident" ? formatInstantDate(item.eventAt) : formatDateTime(item.eventAt);
}

function countLabel(count: number, singular: string, plural: string) {
  return `${count} ${count === 1 ? singular : plural}`;
}

const INCIDENT_STATUS: Record<NonNullable<AttendanceNotificationIncident["state"]>["status"], { label: string; tone: "warning" | "success" | "neutral" }> = {
  PENDIENTE: { label: "Pendiente", tone: "warning" },
  RESUELTA: { label: "Resuelta", tone: "success" },
  DESCARTADA: { label: "Descartada", tone: "neutral" },
};

function groupAriaLabel(group: NotificationGroup) {
  if (group.employee && group.items[0]?.incidents) return `Jornada del ${formatCalendarDate(group.dayKey)} de ${group.employee.lastName}, ${group.employee.firstName}`;
  const day = notificationDayLabel(group.dayKey);
  return group.employee ? `Notificaciones de ${group.employee.lastName}, ${group.employee.firstName} del ${day}` : `Aviso general del ${day}`;
}

type NotificationRowProps = {
  item: SystemNotification;
  onCreateNovelty: (context: NoveltyPrefillContext) => void;
  onMarkRead: (item: SystemNotification) => void;
};

function NotificationRow({ item, onCreateNovelty, onMarkRead }: NotificationRowProps) {
  const employee = item.employee;
  return <div className={`notification-row ${item.status === "NO_LEIDA" ? "unread" : ""}`}>
    <div className="notification-icon" aria-hidden="true"><Bell size={17}/></div><div><b>{item.title}</b><p>{item.message}</p><small>{notificationDateLabel(item)}</small></div>
    {/* Etapa 14G.6: "Ver detalle" antes marcaba como leída como efecto
        colateral de la navegación (además del botón explícito "Marcar
        leída", que hacía lo mismo) -- sin ninguna distinción visual
        entre ambas acciones. Ahora navegar sólo navega; "Marcar leída"
        sigue siendo la única forma explícita de marcar como leída. */}
    <div className="notification-actions">
      {item.link ? <Link className="table-icon-action" title="Ver detalle" aria-label="Ver detalle" to={item.link}><Eye size={14} /><span>Ver detalle</span></Link> : null}
      {/* Sólo si el backend ya resolvió el empleado para esta
          notificación (ShiftAlert/WorkShift/Employee/
          AttendanceInactivityIncident -- los 4 entityType que
          workforce.service.ts::notifications() enriquece hoy). Sin
          eso no hay datos suficientes para precargar nada. */}
      {employee ? <button type="button" className="table-icon-action" title="Crear novedad" aria-label="Crear novedad" onClick={() => onCreateNovelty(buildNoveltyPrefillFromNotification({ ...item, employee }))}><FilePlus2 size={14} /><span>Crear novedad</span></button> : null}
      {item.status === "NO_LEIDA" ? <button type="button" className="table-link" onClick={() => onMarkRead(item)}><Check size={15}/> Marcar leída</button> : <Badge tone="neutral">Leída</Badge>}
    </div>
  </div>;
}

type IncidentRowProps = {
  item: SystemNotification;
  incident: AttendanceNotificationIncident;
  onCreateNovelty: (context: NoveltyPrefillContext) => void;
};

/** Un hecho de la jornada: tipo, detalle y estado propios (no hay un estado común). */
function IncidentRow({ item, incident, onCreateNovelty }: IncidentRowProps) {
  const { state } = incident;
  const employee = item.employee;
  const status = state ? INCIDENT_STATUS[state.status] : undefined;
  return <li className="notification-row notification-incident">
    <div className="notification-icon" aria-hidden="true"><Bell size={17}/></div>
    <div><b>{incident.title}</b><p>{incident.message}</p>{state?.resolutionNote ? <p>{`Resolución: ${state.resolutionNote}`}</p> : null}<small>{notificationDateLabel(incident)}</small></div>
    <div className="notification-actions">
      {incident.link ? <Link className="table-icon-action" title="Ver detalle" aria-label={`Ver detalle: ${incident.title}`} to={incident.link}><Eye size={14} /><span>Ver detalle</span></Link> : null}
      {employee ? <button type="button" className="table-icon-action" title="Crear novedad" aria-label={`Crear novedad: ${incident.title}`} onClick={() => onCreateNovelty(buildNoveltyPrefillFromNotification({ ...item, message: incident.message, employee }))}><FilePlus2 size={14} /><span>Crear novedad</span></button> : null}
      {status ? <Badge tone={status.tone}>{status.label}</Badge> : null}
    </div>
  </li>;
}

/** Las individuales no tienen revisión propia: no cambian después de creadas. */
const revisionOf = (item: Pick<SystemNotification, "revision">) => item.revision ?? 0;

export function NotificationsPage() {
  const [items, setItems] = useState<SystemNotification[]>([]);
  const [meta, setMeta] = useState<SystemNotificationListMeta>(emptyMeta);
  const [filters, setFilters] = useState<Filters>(emptyFilters);
  const [status, setStatus] = useState<"loading" | "success" | "error">("loading");
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0);
  // Etapa 15G.2 (docs/decisions/ALERT_TO_NOVELTY_FLOW_15G2.md): "Crear
  // novedad" es el punto principal de este flujo -- Notificaciones agrupa
  // TODAS las alertas del fichador, no sólo las de turno. Crear la
  // novedad no marca la notificación como leída ni cambia su estado; eso
  // sigue siendo "Marcar leída", una acción manual aparte.
  const [noveltyContext, setNoveltyContext] = useState<NoveltyPrefillContext>();
  const [noveltyNotice, setNoveltyNotice] = useState("");
  // La lista visible es siempre un prefijo exacto del orden del backend
  // (lastActivityAt, createdAt, id DESC) que termina en `cursorRef` (meta.nextCursor).
  // Refs y no estado: el polling y "Cargar más" corren desde closures viejas
  // y necesitan el valor vigente, no el del render en que se crearon.
  const cursorRef = useRef<string | null>(null);
  // Sube con cada cambio de filtros/reintento: descarta respuestas de una
  // consulta anterior aunque su cursor coincida por casualidad.
  const generationRef = useRef(0);
  const loadingMoreRef = useRef(false);
  // "Leída" es monótono (no existe "marcar como no leída"): una respuesta
  // pedida antes del POST de lectura nunca revierte lo que ya se marcó acá.
  // Excepción: una notificación agrupada vuelve a no leída cuando suma una
  // incidencia, y eso se reconoce por su `revision` mayor a la marcada.
  const readRevisionsRef = useRef(new Map<string, number>());
  // Lo mostrado y el filtro vigentes, para decidir con ellos (y no con los del
  // render que originó el pedido) cuando llega una respuesta.
  const itemsRef = useRef<SystemNotification[]>([]);
  const statusFilterRef = useRef<StatusFilter>("");
  statusFilterRef.current = filters.status;
  // Las respuestas de la lista pueden llegar en otro orden que los pedidos:
  // sólo se aplica una pedida después de la última aplicada.
  const requestRef = useRef(0);
  const appliedRef = useRef(0);
  // Un cambio avisado mientras había otro pedido en vuelo, que quizás no lo vio.
  const refreshQueuedRef = useRef(false);
  const refreshRef = useRef<() => void>(() => undefined);
  // `markRead` avisa a la campana con "app:notifications-changed"; esta misma
  // página ya actualizó la fila (y el total) en el acto, así que ignora su
  // propio aviso en vez de volver a pedir toda la ventana visible.
  const ownNotifyRef = useRef(false);
  // Tarjetas (empleado + día) desplegadas, por clave de grupo: plegadas por
  // defecto y nunca se limpian, así que sobreviven al refresco silencioso,
  // a "Cargar más" y a marcar como leída (que reemplazan `items`).
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(() => new Set());
  const groups = useMemo(() => groupNotifications(items), [items]);

  const toggleGroup = (key: string) => {
    setExpandedGroups((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  // El aviso de rango usa lo tipeado; las consultas, el rango ya asentado.
  const invalidRange = isInvalidDateRange(filters.dateFrom, filters.dateTo);
  const queryRange = useDebouncedDateRange(filters.dateFrom, filters.dateTo);
  const queryFilters: Filters = { status: filters.status, ...queryRange };
  const queryInvalidRange = isInvalidDateRange(queryRange.dateFrom, queryRange.dateTo);

  function commitItems(next: SystemNotification[]) {
    itemsRef.current = next;
    setItems(next);
  }

  function commitMeta(next: SystemNotificationListMeta) {
    cursorRef.current = next.nextCursor;
    setMeta(next);
  }

  /**
   * Una respuesta de la lista contra lo que ya se sabe acá: no revierte una
   * lectura ni reemplaza una revisión por otra anterior. Lo que por eso ya no
   * corresponde al filtro se quita y se descuenta del total que la contaba.
   */
  function reconcile(result: { items: SystemNotification[]; meta: SystemNotificationListMeta }) {
    const statusFilter = statusFilterRef.current;
    const shown = new Map(itemsRef.current.map((item) => [item.id, item]));
    const rows = result.items.flatMap((fresh) => {
      const current = shown.get(fresh.id);
      const latest = current && revisionOf(current) > revisionOf(fresh) ? current : fresh;
      const isRead = revisionOf(latest) <= (readRevisionsRef.current.get(latest.id) ?? -1);
      const item = isRead && latest.status !== "LEIDA" ? { ...latest, status: "LEIDA" as const } : latest;
      return item !== fresh && statusFilter && item.status !== statusFilter ? [] : [item];
    });
    return { rows, meta: { ...result.meta, total: Math.max(0, result.meta.total - (result.items.length - rows.length)) } };
  }

  useEffect(() => {
    let mounted = true;
    const generation = ++generationRef.current;
    // Cambiar un filtro descarta el cursor y lo acumulado con "Cargar más":
    // la lista se reemplaza entera por la primera página del filtro nuevo.
    // Etapa 9I: sin blanquear la lista ya poblada mientras llega la respuesta
    // ("Cargar más" queda oculto hasta entonces — no hay cursor).
    cursorRef.current = null;
    setMeta((current) => ({ ...current, hasMore: false, nextCursor: null }));
    setError("");
    if (queryInvalidRange) {
      commitItems([]);
      setMeta(emptyMeta);
      setStatus("success");
      return () => { mounted = false; };
    }
    if (!items.length) setStatus("loading");
    const params = filterParams(queryFilters);
    const request = ++requestRef.current;
    workforceApiService
      .notifications({ ...params, page: 1, take: PAGE_SIZE })
      .then((result) => {
        if (!mounted) return;
        setStatus("success");
        if (request < appliedRef.current) return;
        appliedRef.current = request;
        const next = reconcile(result);
        commitItems(next.rows);
        commitMeta(next.meta);
      })
      .catch(() => {
        if (!mounted || request < appliedRef.current) return;
        setError("No se pudieron cargar las notificaciones.");
        setStatus("error");
      });

    // Etapa 15M.19C (docs/decisions/NOTIFICATIONS_PAGE_LIVE_REFRESH_15M19C.md):
    // refresco silencioso, nunca toca loading/error. Desde la etapa de orden
    // por fecha efectiva vuelve a pedir la VENTANA VISIBLE COMPLETA (`through`
    // = última fila cargada, con los mismos filtros) y la reemplaza: una
    // notificación atrasada por catch-up puede caer en el medio de la lista,
    // no sólo arriba, y sólo así aparece en su lugar cronológico. Acotado a
    // NOTIFICATIONS_REFRESH_WINDOW_MAX: si la ventana creció por encima, la
    // respuesta corta ahí (prefijo correcto) y "Cargar más" sigue desde su
    // última fila — nunca crece indefinidamente ni pierde filas. Un fallo se
    // ignora: el próximo tick/evento reintenta.
    // Foco y visibilidad suelen llegar juntos al volver a la pestaña: con un
    // refresco en vuelo, el segundo disparo no pide otra vez.
    let refreshing = false;
    function refreshSilently() {
      if (loadingMoreRef.current || refreshing) return;
      refreshing = true;
      refreshQueuedRef.current = false;
      const through = cursorRef.current;
      const sequence = ++requestRef.current;
      const request = through
        ? workforceApiService.notifications({ ...params, through, take: NOTIFICATIONS_REFRESH_WINDOW_MAX })
        : workforceApiService.notifications({ ...params, page: 1, take: PAGE_SIZE });
      request
        .then((result) => {
          // La ventana cambió mientras tanto ("Cargar más", otro refresco o filtros).
          if (!mounted || generation !== generationRef.current || cursorRef.current !== through || sequence < appliedRef.current) return;
          appliedRef.current = sequence;
          const next = reconcile(result);
          commitItems(next.rows);
          commitMeta(next.meta);
          setStatus((current) => (current === "loading" ? "success" : current));
        })
        .catch(() => undefined)
        .finally(() => {
          refreshing = false;
          if (mounted && refreshQueuedRef.current) refreshSilently();
        });
    }
    refreshRef.current = refreshSilently;
    // A diferencia del foco, avisa un cambio concreto: si hay un pedido en vuelo
    // (que pudo salir antes del cambio), se vuelve a pedir cuando termine.
    function onNotificationsChanged() {
      if (ownNotifyRef.current) return;
      refreshQueuedRef.current = true;
      refreshSilently();
    }

    // Con la pestaña oculta no se consulta; al volver, refresca en el acto.
    const stopPolling = startVisibleInterval(refreshSilently, NOTIFICATIONS_POLL_INTERVAL_MS);
    // Etapa 15M.19C §11/21: mismo evento que ya usa la campana del topbar
    // (AppShell.tsx) — reacciona sin esperar al próximo tick. `markRead`, más
    // abajo, ya lo dispara al marcar como leída; también puede llegar de
    // otra pestaña/flujo futuro. `focus` cubre volver a la pestaña/app.
    window.addEventListener("app:notifications-changed", onNotificationsChanged);
    window.addEventListener("focus", refreshSilently);

    return () => {
      mounted = false;
      stopPolling();
      window.removeEventListener("app:notifications-changed", onNotificationsChanged);
      window.removeEventListener("focus", refreshSilently);
    };
  }, [filters.status, queryRange.dateFrom, queryRange.dateTo, refresh]);

  const loadMore = async () => {
    const after = cursorRef.current;
    if (!meta.hasMore || loadingMoreRef.current || !after) return;
    const generation = generationRef.current;
    const readsBefore = readRevisionsRef.current;
    loadingMoreRef.current = true;
    setLoadingMore(true);
    setError("");
    try {
      // Cursor (lastActivityAt, createdAt, id) de la última fila, mismos filtros:
      // estable aunque entren notificaciones nuevas o atrasadas entre medio.
      const result = await workforceApiService.notifications({ ...filterParams(queryFilters), after, take: PAGE_SIZE });
      if (generation !== generationRef.current || cursorRef.current !== after) return;
      const next = reconcile(result);
      const existingIds = new Set(itemsRef.current.map((row) => row.id));
      commitItems([...itemsRef.current, ...next.rows.filter((row) => !existingIds.has(row.id))]);
      commitMeta(next.meta);
      // Se leyó algo mientras tanto: este total puede no haberlo visto.
      if (readsBefore !== readRevisionsRef.current) refreshQueuedRef.current = true;
    } catch {
      setError("No se pudieron cargar las notificaciones.");
    } finally {
      loadingMoreRef.current = false;
      setLoadingMore(false);
      if (refreshQueuedRef.current) refreshRef.current();
    }
  };

  const markRead = async (item: SystemNotification) => {
    if (item.status === "LEIDA") return;
    try {
      const result = await (item.incidents ? workforceApiService.readNotification(item.id, item.revision) : workforceApiService.readNotification(item.id));
      if (item.incidents && result?.data?.count === 0) {
        // Entró otra incidencia mientras se la miraba: sigue sin leer y se
        // vuelve a pedir la lista para mostrarla.
        window.dispatchEvent(new Event("app:notifications-changed"));
        return;
      }
      const revision = Math.max(revisionOf(item), readRevisionsRef.current.get(item.id) ?? 0);
      readRevisionsRef.current = new Map(readRevisionsRef.current).set(item.id, revision);
      // Mientras se confirmaba pudo llegar una incidencia nueva (otra revisión,
      // sigue sin leer) o un refresco que ya la había quitado y descontado.
      const current = itemsRef.current.find((row) => row.id === item.id);
      if (current && current.status === "NO_LEIDA" && revisionOf(current) <= revision) {
        // Etapa 15M.19C §12: bajo el filtro "No leídas", una fila recién
        // marcada como leída deja de pertenecer a la vista actual — se
        // quita de inmediato en vez de quedar visible con el badge "Leída"
        // hasta el próximo refresco. El cursor no cambia: sigue marcando el
        // mismo punto del orden aunque esa fila ya no se vea.
        const unreadOnly = statusFilterRef.current === "NO_LEIDA";
        commitItems(unreadOnly
          ? itemsRef.current.filter((row) => row.id !== item.id)
          : itemsRef.current.map((row) => (row.id === item.id ? { ...row, status: "LEIDA" } : row)));
        if (unreadOnly) setMeta((value) => ({ ...value, total: Math.max(0, value.total - 1) }));
      }
      ownNotifyRef.current = true;
      try {
        window.dispatchEvent(new Event("app:notifications-changed"));
      } finally {
        ownNotifyRef.current = false;
      }
    } catch {
      setError("No se pudo marcar la notificación como leída.");
    }
  };

  const totalLabel = filters.status === "NO_LEIDA" ? `${meta.total} sin leer`
    : filters.status === "LEIDA" ? `${meta.total} leídas`
    : `${meta.total} notificaciones`;
  // El total de grupos no se conoce sin otra consulta: se informa sólo lo cargado.
  const subtitle = status === "loading"
    ? "Consultando notificaciones..."
    : groups.length ? `${totalLabel} · ${countLabel(groups.length, "grupo visible", "grupos visibles")}` : totalLabel;

  const hasFilters = Boolean(filters.status || filters.dateFrom || filters.dateTo);
  const emptyText = hasFilters ? "No hay notificaciones para los filtros seleccionados." : "Todavía no hay notificaciones.";

  return <>
    <PageHeader eyebrow="SEGUIMIENTO" title="Notificaciones" description="Alertas de fichada, novedades, cierres mensuales y solicitudes que requieren atención." />
    <Section title="Historial" subtitle={subtitle}>
      <FilterPanel title="Filtros" onClear={hasFilters ? () => setFilters(emptyFilters) : undefined}>
        <label>Desde<input type="date" value={filters.dateFrom} max={filters.dateTo || undefined} onChange={(event) => setFilters((current) => ({ ...current, dateFrom: event.target.value }))} /></label>
        <label>Hasta<input type="date" value={filters.dateTo} min={filters.dateFrom || undefined} onChange={(event) => setFilters((current) => ({ ...current, dateTo: event.target.value }))} /></label>
        <label>Estado<select value={filters.status} onChange={(event) => setFilters((current) => ({ ...current, status: event.target.value as StatusFilter }))}>
          <option value="">Todas</option>
          <option value="NO_LEIDA">No leídas</option>
          <option value="LEIDA">Leídas</option>
        </select></label>
      </FilterPanel>
      {invalidRange ? <div className="form-error" role="alert">{DATE_RANGE_ORDER_MESSAGE}</div> : null}
      {error && status !== "error" ? <div className="form-error">{error}</div> : null}
      <div className="notification-list">
        {status === "loading" ? <LoadingState text="Cargando notificaciones..." /> : null}
        {status === "error" ? <ErrorState message={error} onRetry={() => setRefresh((value) => value + 1)} /> : null}
        {status === "success" && groups.length ? <div className="notification-group-list">{groups.map((group) => {
          const employee = group.employee;
          const single = group.items.length === 1;
          // Una sola notificación se muestra siempre abierta; varias, plegadas
          // hasta que se despliegan (el encabezado ya dice cuántas faltan leer).
          const open = single || expandedGroups.has(group.key);
          const latest = group.items[0]!;
          const incidents = latest.incidents;
          const detailId = `notification-group-${group.key}`;
          const possiblyIncomplete = isGroupPossiblyIncomplete(group, items, meta.hasMore);
          return <article className={`notification-group-card${group.unreadCount ? " has-unread" : ""}`} aria-label={groupAriaLabel(group)} key={group.key}>
            <header className="notification-group-header">
              <div className="notification-group-identity">
                <div className="notification-icon" aria-hidden="true">{employee ? <User size={17} /> : <Bell size={17} />}</div>
                <div><h3>{employee ? `${employee.lastName}, ${employee.firstName}` : "Aviso general"}</h3><span>{employee ? `Legajo ${employee.legajo}` : "Sin legajo asociado"}</span></div>
              </div>
              <div className="notification-group-context">{incidents
                ? <><b>{`Jornada del ${formatCalendarDate(group.dayKey)}`}</b><span>{countLabel(incidents.length, "incidencia", "incidencias")}</span></>
                : <><b>{notificationDayLabel(group.dayKey)}</b><span>{countLabel(group.items.length, "notificación", "notificaciones")}</span></>}</div>
              <div className="notification-group-badges">
                {incidents
                  ? latest.status === "NO_LEIDA" ? <><Badge tone="warning">Sin leer</Badge><button type="button" className="table-link" onClick={() => void markRead(latest)}><Check size={15}/> Marcar leída</button></> : <Badge tone="neutral">Leída</Badge>
                  : group.unreadCount ? <Badge tone="warning">{`${group.unreadCount} sin leer`}</Badge> : !single && !possiblyIncomplete ? <Badge tone="neutral">Todas leídas</Badge> : null}
              </div>
            </header>
            {!single ? <div className="notification-group-summary">
              {open
                ? <span className="notification-group-label">Notificaciones de este día</span>
                : <div><span className="notification-group-label">Última</span><b>{latest.title}</b><span>{notificationDateLabel(latest)}</span></div>}
              <button type="button" className="shift-alert-toggle notification-group-toggle" onClick={() => toggleGroup(group.key)} aria-expanded={open} aria-controls={detailId}>
                {open ? <ChevronDown size={15} /> : <ChevronRight size={15} />}<span>{open ? "Ocultar" : `Ver ${countLabel(group.items.length, "notificación", "notificaciones")}`}</span>
              </button>
            </div> : null}
            {incidents ? <ul className="notification-group-items notification-incident-list">{incidents.map((incident) => <IncidentRow key={incident.id} item={latest} incident={incident} onCreateNovelty={setNoveltyContext} />)}</ul>
              : open ? <div className="notification-group-items" id={detailId}>{group.items.map((item) => <NotificationRow key={item.id} item={item} onCreateNovelty={setNoveltyContext} onMarkRead={(target) => void markRead(target)} />)}</div> : null}
            {possiblyIncomplete ? <p className="notification-group-note">Puede haber más notificaciones de este día. Cargá más para verlas.</p> : null}
          </article>;
        })}</div> : null}
        {status === "success" && !items.length && !invalidRange ? <div className="empty">{emptyText}</div> : null}
      </div>
      {status === "success" && meta.hasMore ? <div className="attendance-load-more"><Button variant="subtle" onClick={() => void loadMore()} loading={loadingMore}>Cargar {Math.min(PAGE_SIZE, meta.total - items.length)} más</Button></div> : null}
    </Section>

    {noveltyContext ? (
      <NoveltyFromContextModal
        context={noveltyContext}
        close={() => setNoveltyContext(undefined)}
        saved={() => {
          setNoveltyContext(undefined);
          setNoveltyNotice("Novedad creada. RRHH la revisa como cualquier otra novedad.");
          // Etapa 15M.16: faltaba este auto-cierre -- el mensaje quedaba
          // anclado en pantalla indefinidamente (mismo bug duplicado en
          // AttendancePage.tsx, mismo flujo de origen). El resto de los
          // ".toast" de la app siempre se limpian solos; éste era la
          // excepción, no la regla.
          setTimeout(() => setNoveltyNotice(""), TOAST_SUCCESS_MS);
        }}
      />
    ) : null}

    {noveltyNotice ? <div className="toast" role="status">{noveltyNotice}</div> : null}
  </>;
}
