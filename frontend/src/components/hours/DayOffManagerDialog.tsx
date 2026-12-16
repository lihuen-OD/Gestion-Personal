import { useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, ArrowRightLeft, Plus, Trash2 } from "lucide-react";
import { getUserErrorMessage } from "../../services/api/apiClient";
import { employeeDayOffApiService, type DayOffCandidate, type DayOffSaveSummary } from "../../services/api/employeeDayOffApiService";
import type { ListMeta } from "../../services/api/listQuery";
import { workforceApiService, type ShiftTemplate } from "../../services/api/workforceApiService";
import { useDebouncedValue } from "../../utils/useDebouncedValue";
import { Badge } from "../ui/Badge";
import { Button } from "../ui/Button";
import { EmptyState } from "../ui/EmptyState";
import { ErrorState } from "../ui/ErrorState";
import { LoadingState } from "../ui/LoadingState";
import { Modal } from "../ui/Modal";
import { Pagination } from "../ui/Pagination";
import { SearchInput } from "../ui/SearchInput";
import { TableShell } from "../ui/TableShell";
import { hasFixedSchedule } from "../../utils/shiftSchedule";

const PAGE_SIZE = 50;
const MAX_BLOCKS = 10;
// Máximo de personas por guardado (saveEmployeeDayOffsSchema): el lote es atómico.
export const MAX_SELECTION = 500;
const emptyMeta: ListMeta = { total: 0, page: 1, pageSize: PAGE_SIZE, hasMore: false };

function formatDateLabel(date: string) {
  const [year, month, day] = date.split("-");
  return `${day}/${month}/${year}`;
}

const personLabel = (candidate: DayOffCandidate) => `${candidate.employee.lastName}, ${candidate.employee.firstName}`;
// Quitar el franco de un Descanso de la rotación deja a la persona trabajando ese día: se elige su horario.
const isRotationRest = (candidate: DayOffCandidate) => candidate.effectiveRest;
const activeWorkday = (candidate: DayOffCandidate) => !candidate.dayOff && candidate.exception?.status === "ACTIVO" && candidate.exception.kind === "WORKDAY";

function plural(count: number, singular: string, pluralForm: string) {
  return `${count} ${count === 1 ? singular : pluralForm}`;
}

function rotationHint(candidate: DayOffCandidate) {
  const rotation = candidate.rotation;
  if (!rotation) return null;
  if (rotation.planKind === "SHIFTS") return `Rotación: ${rotation.blocks.map((block) => `${block.startTime}–${block.endTime}`).join(" + ")}`;
  if (rotation.planKind === "REST") return "Rotación: descanso";
  if (rotation.planKind === "CONTINUATION") return "Rotación: continuación de jornada";
  return null;
}

function StatusBadges({ item }: { item: DayOffCandidate }) {
  const workday = activeWorkday(item);
  const schedule = workday && item.exception!.blocks.length
    ? item.exception!.blocks.map((block) => `${block.shiftTemplate.startTime}–${block.shiftTemplate.endTime}`).join(" + ")
    : "sin horario programado";
  return (
    <span className="day-off-status">
      {item.dayOffSource === "ROTATION" ? <Badge tone="info">Franco de rotación</Badge> : null}
      {item.dayOffSource === "INDIVIDUAL" ? <Badge tone="info">Franco individual</Badge> : null}
      {item.dayOffSource === "MANUAL" ? <Badge tone="info">Franco histórico</Badge> : null}
      {workday ? <Badge tone="neutral">{`Trabaja: ${schedule}`}</Badge> : null}
      {!item.dayOff && !workday ? <span className="day-off-muted">Sin franco</span> : null}
      {item.holidayWork ? <Badge tone="warning">Convocado al feriado</Badge> : null}
      {item.periodLocked ? <Badge tone="neutral">Período cerrado</Badge> : null}
    </span>
  );
}

/** Horario del día que deja de ser franco: 0..N turnos en orden (sin turnos, trabaja sin horario programado). */
function ScheduleEditor({ templates, value, onChange, title, help }: { templates: ShiftTemplate[]; value: string[]; onChange: (next: string[]) => void; title: string; help: string }) {
  return (
    <div className="day-off-schedule">
      <div className="day-off-schedule-head">
        <b>{title}</b>
        <span>{help}</span>
      </div>
      {value.map((templateId, index) => (
        <div className="day-off-block-row" key={index}>
          <select
            aria-label={`Turno ${index + 1}`}
            value={templateId}
            onChange={(event) => onChange(value.map((current, position) => (position === index ? event.target.value : current)))}
          >
            <option value="">Elegí un turno</option>
            {templates.map((template) => (
              <option key={template.id} value={template.id}>{`${template.code} · ${template.startTime}–${template.endTime}`}</option>
            ))}
          </select>
          <Button type="button" variant="ghost" icon={Trash2} aria-label={`Quitar turno ${index + 1}`} onClick={() => onChange(value.filter((_, position) => position !== index))} />
        </div>
      ))}
      {value.length < MAX_BLOCKS ? (
        <Button type="button" variant="subtle" icon={Plus} onClick={() => onChange([...value, ""])}>
          Agregar turno
        </Button>
      ) : null}
    </div>
  );
}

/**
 * "Gestionar francos" (docs/decisions/EMPLOYEE_DAY_OFF.md §20): fecha →
 * personas del alcance → asignar, quitar (con horario opcional si era un
 * descanso de su rotación) o trasladar un franco. La excepción es sólo de esa
 * persona: el resto de su equipo sigue su rotación. Lo trabajado en un franco
 * nuevo computa normalmente. El backend decide alcance, período cerrado y
 * conflictos; acá sólo se anticipan en la UI.
 */
export function DayOffManagerDialog({
  initialDate,
  initialSearch = "",
  initialSelectedEmployeeId,
  close,
  onSaved,
}: {
  initialDate: string;
  initialSearch?: string;
  initialSelectedEmployeeId?: string;
  close: () => void;
  onSaved: () => void;
}) {
  const [date, setDate] = useState(initialDate);
  const [search, setSearch] = useState(initialSearch);
  const debouncedSearch = useDebouncedValue(search);
  const [page, setPage] = useState(1);
  const [items, setItems] = useState<DayOffCandidate[]>([]);
  const [meta, setMeta] = useState<ListMeta>(emptyMeta);
  const [loadState, setLoadState] = useState<"loading" | "ready" | "error">("loading");
  // Fecha de las filas visibles: mientras se consulta otra, no se selecciona ni se guarda.
  const [loadedDate, setLoadedDate] = useState("");
  const [reloadToken, setReloadToken] = useState(0);
  const [templates, setTemplates] = useState<ShiftTemplate[]>([]);
  // Seleccionados con su última foto conocida (pueden estar en otra página).
  const [selected, setSelected] = useState<Map<string, DayOffCandidate>>(new Map());
  const [notes, setNotes] = useState("");
  const [blocks, setBlocks] = useState<string[]>([]);
  // `status`: sólo con el destino cargado (de esta persona y esta fecha) se puede confirmar.
  const [transfer, setTransfer] = useState<{ toDate: string; destination: DayOffCandidate | null; status: "idle" | "loading" | "ready" | "error" } | null>(null);
  // Vaciar el horario de quien ya tiene turnos exige confirmarlo.
  const [clearSchedule, setClearSchedule] = useState(false);
  const [saving, setSaving] = useState<"assign" | "remove" | "schedule" | "transfer" | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  // La preselección desde una celda vale sólo para la primera carga.
  const pendingPreselect = useRef(initialSelectedEmployeeId);
  // Sólo la última consulta del destino de un traslado puede aplicar su resultado.
  const transferRequest = useRef(0);

  useEffect(() => {
    workforceApiService
      .shiftTemplates()
      .then((result) => setTemplates(result.filter((template) => template.status === "ACTIVO" && hasFixedSchedule(template))))
      .catch(() => setTemplates([]));
  }, []);

  useEffect(() => {
    if (!date) return;
    let cancelled = false;
    // Refresco sin blanquear: la tabla sigue visible mientras llega la respuesta.
    if (!items.length) setLoadState("loading");
    employeeDayOffApiService
      .getByDate({ date, search: debouncedSearch, page, take: PAGE_SIZE })
      .then((result) => {
        if (cancelled) return;
        setItems(result.items);
        setMeta(result.meta);
        setLoadState("ready");
        setLoadedDate(date);
        if (pendingPreselect.current) {
          const preselected = result.items.find((item) => item.employee.id === pendingPreselect.current);
          pendingPreselect.current = undefined;
          if (preselected) setSelected(new Map([[preselected.employee.id, preselected]]));
        }
        setSelected((current) => {
          if (!current.size) return current;
          const next = new Map(current);
          for (const item of result.items) if (next.has(item.employee.id)) next.set(item.employee.id, item);
          return next;
        });
      })
      .catch(() => {
        if (!cancelled) setLoadState("error");
      });
    return () => {
      cancelled = true;
    };
    // `items` sólo decide si mostrar el skeleton inicial: no es dependencia.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [date, debouncedSearch, page, reloadToken]);

  const selectedList = useMemo(() => [...selected.values()], [selected]);
  // Con filas de otra fecha no hay acciones (la selección ya se limpió al cambiarla).
  const actionable = loadedDate === date ? selectedList : [];
  const toAssign = actionable.filter((item) => !item.dayOff && !item.holidayWork);
  const toRemove = actionable.filter((item) => item.dayOff);
  const toReschedule = actionable.filter(activeWorkday);
  const removingRest = toRemove.some(isRotationRest);
  const transferSource = actionable.length === 1 && actionable[0]!.dayOff ? actionable[0]! : null;
  const stale = loadedDate !== date;
  const selectable = (item: DayOffCandidate) => !stale && !item.periodLocked && !(item.holidayWork && !item.dayOff);
  const visibleSelectable = items.filter(selectable);
  const allVisibleSelected = visibleSelectable.length > 0 && visibleSelectable.every((item) => selected.has(item.employee.id));
  const chosenBlocks = blocks.filter(Boolean).map((shiftTemplateId) => ({ shiftTemplateId }));
  const incompleteBlocks = blocks.some((value) => !value);
  const clearsExistingSchedule = !chosenBlocks.length && toReschedule.some((item) => item.exception!.blocks.length > 0);
  // Una sola persona que ya trabaja en su descanso: el editor arranca con su horario vigente.
  const singleWorkday = !transfer && actionable.length === 1 && activeWorkday(actionable[0]!) ? actionable[0]! : null;
  const singleWorkdayKey = singleWorkday ? `${singleWorkday.employee.id}|${singleWorkday.exception!.id}` : "";
  useEffect(() => {
    if (singleWorkday) setBlocks(singleWorkday.exception!.blocks.map((block) => block.shiftTemplate.id));
    // Sólo al cambiar la persona elegida, no en cada refresco de su foto.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [singleWorkdayKey]);

  // Cambiar la selección invalida un traslado en curso (y su consulta pendiente) y el horario elegido.
  const cancelTransfer = () => {
    transferRequest.current += 1;
    setTransfer(null);
    setBlocks([]);
    setClearSchedule(false);
  };

  const resetSelection = () => {
    setSelected(new Map());
    cancelTransfer();
  };

  const changeDate = (value: string) => {
    setDate(value);
    setPage(1);
    // La selección es de una fecha: al cambiarla se empieza de cero.
    resetSelection();
    setError("");
    setNotice("");
  };

  const selectionLimitMessage = `Podés seleccionar hasta ${MAX_SELECTION} personas por guardado.`;

  const toggle = (item: DayOffCandidate) => {
    cancelTransfer();
    if (!selected.has(item.employee.id) && selected.size >= MAX_SELECTION) {
      setError(selectionLimitMessage);
      return;
    }
    setSelected((current) => {
      const next = new Map(current);
      if (next.has(item.employee.id)) next.delete(item.employee.id);
      else next.set(item.employee.id, item);
      return next;
    });
  };

  const toggleAllVisible = () => {
    cancelTransfer();
    const next = new Map(selected);
    let truncated = false;
    for (const item of visibleSelectable) {
      if (allVisibleSelected) next.delete(item.employee.id);
      else if (next.has(item.employee.id)) continue;
      else if (next.size >= MAX_SELECTION) truncated = true;
      else next.set(item.employee.id, item);
    }
    setSelected(next);
    if (truncated) setError(selectionLimitMessage);
  };

  const finish = (message: string, summary: DayOffSaveSummary) => {
    const alerts = summary.activityAlerts > 0
      ? ` ${plural(summary.activityAlerts, "jornada ya registrada quedó informada", "jornadas ya registradas quedaron informadas")} como actividad en franco: sus horas computan normalmente.`
      : "";
    setNotice(`${message}${alerts}`);
    resetSelection();
    setNotes("");
    setReloadToken((value) => value + 1);
    onSaved();
  };

  const run = async (kind: NonNullable<typeof saving>, action: () => Promise<void>) => {
    if (saving) return;
    setSaving(kind);
    setError("");
    setNotice("");
    try {
      await action();
    } catch (saveError) {
      setError(getUserErrorMessage(saveError, "No pudimos guardar los francos. Intentá nuevamente."));
    } finally {
      setSaving(null);
    }
  };

  const assign = () =>
    run("assign", async () => {
      const result = await employeeDayOffApiService.save({ date, employees: toAssign.map((item) => ({ employeeId: item.employee.id, dayOff: true, notes: notes.trim() || null })) });
      finish(`Franco asignado a ${plural(result.summary.changed, "persona", "personas")} para el ${formatDateLabel(date)}.`, result.summary);
    });

  const remove = () =>
    run("remove", async () => {
      const result = await employeeDayOffApiService.save({
        date,
        // El horario sólo aplica a quien deja un descanso de su rotación.
        employees: toRemove.map((item) => ({ employeeId: item.employee.id, dayOff: false, blocks: isRotationRest(item) ? chosenBlocks : [], notes: notes.trim() || undefined })),
      });
      finish(`Franco quitado a ${plural(result.summary.changed, "persona", "personas")} el ${formatDateLabel(date)}.`, result.summary);
    });

  const reschedule = () =>
    run("schedule", async () => {
      const result = await employeeDayOffApiService.save({ date, employees: toReschedule.map((item) => ({ employeeId: item.employee.id, dayOff: false, blocks: chosenBlocks, notes: notes.trim() || undefined })) });
      finish(`Horario actualizado para ${plural(result.summary.changed, "persona", "personas")} el ${formatDateLabel(date)}.`, result.summary);
    });

  const startTransfer = () => {
    transferRequest.current += 1;
    setTransfer({ toDate: "", destination: null, status: "idle" });
    setBlocks([]);
    setError("");
    setNotice("");
  };

  // Destino del traslado: su estado vigente y, como sugerencia, el horario que la rotación le daba ese día.
  const changeTransferDate = async (toDate: string) => {
    const request = ++transferRequest.current;
    setTransfer({ toDate, destination: null, status: toDate ? "loading" : "idle" });
    if (!toDate || !transferSource) return;
    try {
      const result = await employeeDayOffApiService.getByDate({ date: toDate, employeeId: transferSource.employee.id, take: 1 });
      // Una respuesta vieja (otra fecha, otra persona, traslado cancelado) no pisa destino ni horario.
      if (request !== transferRequest.current) return;
      const destination = result.items.find((item) => item.employee.id === transferSource.employee.id) ?? null;
      setTransfer({ toDate, destination, status: destination ? "ready" : "error" });
      if (destination && isRotationRest(transferSource)) setBlocks(destination.rotation?.blocks.map((block) => block.shiftTemplateId) ?? []);
    } catch {
      if (request === transferRequest.current) setTransfer({ toDate, destination: null, status: "error" });
    }
  };

  const confirmTransfer = () =>
    run("transfer", async () => {
      if (!transferSource || !transfer?.toDate) return;
      const result = await employeeDayOffApiService.transfer({
        employeeId: transferSource.employee.id,
        fromDate: date,
        toDate: transfer.toDate,
        blocks: isRotationRest(transferSource) ? chosenBlocks : [],
        notes: notes.trim() || null,
      });
      finish(`Franco de ${personLabel(transferSource)} trasladado del ${formatDateLabel(date)} al ${formatDateLabel(transfer.toDate)}.`, result.summary);
    });

  const destinationProblem = transfer?.status === "error"
    ? "No pudimos consultar esa fecha. Elegila de nuevo para reintentar."
    : transfer?.status === "loading"
      ? "Consultando la fecha destino..."
      : transfer?.destination
    ? transfer.destination.dayOff
      ? "Ese día ya es franco."
      : transfer.destination.periodLocked
        ? "El período de esa fecha está cerrado."
        : transfer.destination.holidayWork
          ? "Está convocado a trabajar el feriado de esa fecha."
          : null
    : null;

  return (
    <Modal
      title="Gestionar francos"
      subtitle="Asigná, quitá o trasladá el franco de una persona sin cambiar la rotación de su equipo. Las horas trabajadas en un franco computan normalmente."
      close={close}
      closeDisabled={Boolean(saving)}
    >
      <div className="day-off-manager">
        <div className="day-off-toolbar">
          <label className="field">
            <span>Fecha</span>
            <input type="date" value={date} onChange={(event) => changeDate(event.target.value)} required />
          </label>
          <div className="field day-off-search">
            <span>Personas</span>
            <SearchInput
              placeholder="Buscar por legajo, apellido o nombre"
              value={search}
              onChange={(event) => {
                setSearch(event.target.value);
                setPage(1);
              }}
              aria-label="Buscar persona"
            />
          </div>
        </div>

        {loadState === "loading" && !items.length ? (
          <LoadingState variant="table" rows={5} columns={5} text="Cargando personas..." />
        ) : loadState === "error" ? (
          <ErrorState size="compact" message="No pudimos cargar las personas de esa fecha." onRetry={() => setReloadToken((value) => value + 1)} />
        ) : !items.length ? (
          <EmptyState size="compact" text={debouncedSearch ? "Nadie de tu alcance coincide con la búsqueda." : "No hay personas activas en tu alcance."} />
        ) : (
          <TableShell className="day-off-table-shell" minWidth={640}>
            <table className="day-off-table">
              <thead>
                <tr>
                  <th className="day-off-check">
                    <input type="checkbox" checked={allVisibleSelected} onChange={toggleAllVisible} disabled={!visibleSelectable.length} aria-label="Seleccionar todas las personas visibles" />
                  </th>
                  <th>Legajo</th>
                  <th>Persona</th>
                  <th>Franco del {formatDateLabel(date)}</th>
                  <th>Observación</th>
                </tr>
              </thead>
              <tbody>
                {items.map((item) => {
                  const checked = selected.has(item.employee.id);
                  const disabledReason = item.periodLocked
                    ? "El período está cerrado: reabrilo desde Cierres mensuales para modificarlo."
                    : item.holidayWork && !item.dayOff
                      ? "Está convocado a trabajar el feriado de esa fecha: cancelá la convocatoria antes de asignar franco."
                      : undefined;
                  const hint = rotationHint(item);
                  return (
                    <tr key={item.employee.id} className={checked ? "is-selected" : undefined}>
                      <td className="day-off-check">
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={stale || Boolean(disabledReason)}
                          title={disabledReason}
                          onChange={() => toggle(item)}
                          aria-label={`Seleccionar a ${personLabel(item)}`}
                        />
                      </td>
                      <td><b>{item.employee.legajo}</b></td>
                      <td>
                        {personLabel(item)}
                        {hint ? <div className="day-off-rotation-hint">{hint}</div> : null}
                      </td>
                      <td><StatusBadges item={item} /></td>
                      <td className="day-off-notes">{item.exception?.notes || <span className="day-off-muted">Sin observación</span>}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </TableShell>
        )}

        {meta.total > PAGE_SIZE ? <Pagination page={meta.page} pageSize={meta.pageSize} total={meta.total} hasMore={meta.hasMore} onPageChange={setPage} itemLabel="personas" /> : null}

        {transfer && transferSource ? (
          <div className="day-off-transfer">
            <label className="field">
              <span>Trasladar al</span>
              <input type="date" value={transfer.toDate} onChange={(event) => void changeTransferDate(event.target.value)} aria-label="Fecha destino del franco" />
            </label>
            <span className="day-off-muted">
              {destinationProblem ?? `${personLabel(transferSource)} deja de tener franco el ${formatDateLabel(date)}${transfer.toDate ? ` y lo tiene el ${formatDateLabel(transfer.toDate)}` : ""}.`}
            </span>
          </div>
        ) : null}

        {(removingRest && !transfer) || toReschedule.length || (transfer && transferSource && isRotationRest(transferSource)) ? (
          <ScheduleEditor
            templates={templates}
            value={blocks}
            onChange={setBlocks}
            title={transfer ? `Horario del ${formatDateLabel(date)}` : "Horario del día sin franco"}
            help="Opcional: sin turnos trabaja sin horario programado; con varios, uno por bloque."
          />
        ) : null}
        {!transfer && clearsExistingSchedule ? (
          <label className="day-off-clear-schedule">
            <input type="checkbox" checked={clearSchedule} onChange={(event) => setClearSchedule(event.target.checked)} />
            <span>Quitar el horario programado vigente (queda sin horario)</span>
          </label>
        ) : null}

        <div className="day-off-inputs">
          <label className="field">
            <span>Observación (opcional)</span>
            <input value={notes} onChange={(event) => setNotes(event.target.value)} maxLength={500} placeholder="Ej.: franco compensatorio acordado con el encargado" />
          </label>
        </div>

        {error ? <div className="rule-form-alert-error" role="alert"><AlertTriangle size={16} /><span>{error}</span></div> : null}
        {notice ? <div className="info-note" role="status">{notice}</div> : null}

        <div className="form-actions day-off-actions">
          <span className="day-off-selection">
            {selected.size ? plural(selected.size, "persona seleccionada", "personas seleccionadas") : "Seleccioná una o más personas"}
            {selected.size ? <Button type="button" variant="ghost" onClick={resetSelection}>Limpiar</Button> : null}
          </span>
          {transfer ? (
            <>
              <Button variant="subtle" onClick={cancelTransfer} disabled={Boolean(saving)}>Cancelar traslado</Button>
              <Button variant="primary" onClick={() => void confirmTransfer()} disabled={transfer.status !== "ready" || transfer.toDate === date || Boolean(destinationProblem) || incompleteBlocks || Boolean(saving)} loading={saving === "transfer"}>
                {saving === "transfer" ? "Trasladando..." : "Confirmar traslado"}
              </Button>
            </>
          ) : (
            <>
              <Button variant="subtle" icon={ArrowRightLeft} onClick={startTransfer} disabled={!transferSource || Boolean(saving)}>
                Trasladar franco
              </Button>
              {toReschedule.length ? (
                <Button variant="subtle" onClick={() => void reschedule()} disabled={incompleteBlocks || (clearsExistingSchedule && !clearSchedule) || Boolean(saving)} loading={saving === "schedule"}>
                  {`Guardar horario (${toReschedule.length})`}
                </Button>
              ) : null}
              <Button variant="subtle" onClick={() => void remove()} disabled={!toRemove.length || incompleteBlocks || Boolean(saving)} loading={saving === "remove"}>
                {saving === "remove" ? "Quitando..." : `Quitar franco${toRemove.length ? ` (${toRemove.length})` : ""}`}
              </Button>
              <Button variant="primary" onClick={() => void assign()} disabled={!toAssign.length || Boolean(saving)} loading={saving === "assign"}>
                {saving === "assign" ? "Guardando..." : `Asignar franco${toAssign.length ? ` (${toAssign.length})` : ""}`}
              </Button>
            </>
          )}
        </div>
      </div>
    </Modal>
  );
}
