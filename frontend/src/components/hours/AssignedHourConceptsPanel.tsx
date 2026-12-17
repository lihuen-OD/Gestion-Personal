import { useCallback, useEffect, useState, type ReactNode } from "react";
import { ApiError } from "../../services/api/apiClient";
import { assignedHourConceptApiService, type AssignedHourConcept, type AssignedHoursGrid, type AssignedHoursRow, type AssignedHoursSortKey } from "../../services/api/assignedHourConceptApiService";
import { formatCompactDurationMinutes, formatDurationMinutes } from "../../utils/hours";
import { formatPeriodLabel, getMonthDays, getWeekdayAbbr, monthDate } from "../../utils/period";
import { useSortState } from "../../utils/sort";
import { useDebouncedValue } from "../../utils/useDebouncedValue";
import { hourConceptLoadModeLabel } from "../../utils/employeeHoursGrid";
import { workTreatmentLabels } from "../../utils/workedTimeAccounting";
import { Badge } from "../ui/Badge";
import { EmptyState } from "../ui/EmptyState";
import { ErrorState } from "../ui/ErrorState";
import { FilterPanel } from "../ui/FilterPanel";
import { LoadingState } from "../ui/LoadingState";
import { Pagination } from "../ui/Pagination";
import { Section } from "../ui/Section";
import { SortableHeader } from "../ui/SortableHeader";
import { ManualConceptHoursDialog } from "./ManualConceptHoursDialog";

const PAGE_SIZE = 25;
const personName = (row: AssignedHoursRow) => `${row.employee.lastName}, ${row.employee.firstName}`;
const isRevoked = (error: unknown) => error instanceof ApiError && error.status === 404;
const ACCESS_LOST_MESSAGE = "Ya no tenés autorización para cargar horas en este concepto.";

/** La celda que se edita, con su destino completo: nunca se reinterpreta con otro concepto o período. */
type EditingCell = { conceptId: string; conceptName: string; period: string; employeeId: string; day: number };

/**
 * Carga de los conceptos asignados por responsabilidad
 * (docs/decisions/HOUR_CONCEPT_RESPONSIBLES.md): un concepto a la vez, una fila
 * por empleado. Sólo muestra horas de ese concepto; el permiso lo decide
 * siempre el backend.
 */
export function AssignedHourConceptsPanel({ concepts, conceptId, period, onConceptChange, onPeriodChange, onAccessChanged }: {
  concepts: AssignedHourConcept[];
  conceptId: string;
  period: string;
  onConceptChange: (conceptId: string) => void;
  onPeriodChange: (period: string) => void;
  /** El backend dejó de reconocer la asignación: hay que volver a pedir los conceptos. */
  onAccessChanged: () => void;
}) {
  const [search, setSearch] = useState("");
  const debouncedSearch = useDebouncedValue(search);
  const [page, setPage] = useState(1);
  const resetPage = useCallback(() => setPage(1), []);
  const { sort, toggleSort } = useSortState<AssignedHoursSortKey>(resetPage);
  const [grid, setGrid] = useState<AssignedHoursGrid | null>(null);
  const [failed, setFailed] = useState(false);
  const [reload, setReload] = useState(0);
  const [syncingEmployeeId, setSyncingEmployeeId] = useState<string | null>(null);
  const [editing, setEditing] = useState<EditingCell | null>(null);
  // Concepto en el que se perdió la autorización con una celda abierta.
  const [accessLost, setAccessLost] = useState<string | null>(null);
  const refresh = () => setReload((value) => value + 1);

  useEffect(() => {
    let cancelled = false;
    setFailed(false);
    assignedHourConceptApiService.getGrid(conceptId, { period, search: debouncedSearch, page, take: PAGE_SIZE, sort })
      .then((result) => {
        if (cancelled) return;
        // La página quedó vacía porque cambió quién está asignado: vuelve a la primera.
        if (!result.items.length && result.meta.total && page > 1) setPage(1);
        else setGrid(result);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setGrid(null);
        setFailed(true);
        if (isRevoked(error)) onAccessChanged();
      })
      .finally(() => { if (!cancelled) setSyncingEmployeeId(null); });
    return () => { cancelled = true; };
    // onAccessChanged es una función nueva en cada render del padre.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conceptId, period, debouncedSearch, page, sort, reload]);

  // Otro concepto o período cierra el editor: lo pendiente no pasa a otro destino.
  useEffect(() => setEditing(null), [conceptId, period]);

  // Cambiar de concepto o período nunca deja a la vista horas del anterior.
  const current = grid && grid.concept.id === conceptId && grid.period === period ? grid : null;
  const monthDays = getMonthDays(period);
  const open = editing && editing.conceptId === conceptId && editing.period === period && current ? editing : null;
  const editingRow = open ? current?.items.find((row) => row.employee.id === open.employeeId) : undefined;

  async function change(cell: EditingCell, operation: () => Promise<void>) {
    try {
      await operation();
    } catch (error) {
      if (isRevoked(error)) {
        setEditing(null);
        setAccessLost(cell.conceptName);
        refresh();
      }
      throw error;
    }
    setEditing(null);
    setSyncingEmployeeId(cell.employeeId);
    refresh();
  }
  const edit = (employeeId: string, day: number) => {
    if (!current) return;
    setAccessLost(null);
    setEditing({ conceptId: current.concept.id, conceptName: current.concept.name, period: current.period, employeeId, day });
  };

  let content: ReactNode;
  if (failed) content = <ErrorState message="No pudimos cargar las horas de este concepto. Intentá nuevamente." onRetry={refresh} />;
  else if (!current) content = <LoadingState variant="table" rows={5} columns={9} />;
  else if (!current.items.length) content = <EmptyState text={debouncedSearch.trim() ? "No encontramos empleados asignados con esa búsqueda." : "No hay empleados asignados para este concepto."} />;
  else content = (
    <div className="hours-grid monthly-concept-grid" tabIndex={0} aria-label="Grilla mensual del concepto por empleado; desplazamiento horizontal disponible">
      <table className="monthly-concept-table">
        <thead>
          <tr>
            <SortableHeader label="Empleado" sortKey="employee" sort={sort} onSort={toggleSort} />
            {monthDays.map((day) => <th key={day}>{getWeekdayAbbr(period, day)} {day}</th>)}
            <th>Total</th>
          </tr>
        </thead>
        <tbody>
          {current.items.map((row) => (
            <tr key={row.employee.id} className={syncingEmployeeId === row.employee.id ? "is-syncing" : undefined}>
              <td title={personName(row)}>
                <b className="assigned-person-name">{personName(row)}</b>
                <span className="table-sub">Legajo {row.employee.legajo}{row.periodClosed ? " · Período cerrado" : ""}</span>
              </td>
              {monthDays.map((day) => {
                const key = String(day);
                const minutes = row.minutesByDay[key] ?? 0;
                // Cero explícito: distinto de una celda sin carga.
                const filled = minutes > 0 || key in row.manualMinutesByDay;
                const className = filled ? "hour-cell filled" : "hour-cell";
                const label = `${personName(row)}, día ${day}: ${filled ? formatDurationMinutes(minutes) : row.periodClosed ? "sin horas" : "agregar horas"}`;
                return (
                  <td key={day}>
                    {row.periodClosed ? (
                      <span className={className} title="Período cerrado · solo lectura" aria-label={label}>{filled ? formatCompactDurationMinutes(minutes) : "—"}</span>
                    ) : (
                      <button type="button" className={className} title={filled ? `${formatDurationMinutes(minutes)} · editar` : "Agregar horas"} aria-label={label} onClick={() => edit(row.employee.id, day)}>
                        {filled ? formatCompactDurationMinutes(minutes) : "+"}
                      </button>
                    )}
                  </td>
                );
              })}
              <td><b title={formatDurationMinutes(row.totalMinutes)}>{formatCompactDurationMinutes(row.totalMinutes)}</b></td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );

  const concept = concepts.find((item) => item.id === conceptId);
  return (
    <Section
      title="Horas por concepto asignado"
      subtitle={`RRHH te asignó la carga de este concepto para los empleados del listado (${formatPeriodLabel(period)}). Sólo ves las horas de ese concepto.`}
      action={concept ? <Badge tone="neutral">{[concept.workTreatment ? workTreatmentLabels[concept.workTreatment] : null, hourConceptLoadModeLabel(concept.loadMode)].filter(Boolean).join(" · ")}</Badge> : undefined}
    >
      <FilterPanel search={{ placeholder: "Buscar por legajo, apellido o nombre", value: search, onChange: (value) => { setSearch(value); resetPage(); } }}>
        <label>
          Concepto
          <select value={conceptId} onChange={(event) => { resetPage(); onConceptChange(event.target.value); }}>
            {concepts.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
        </label>
        <label>
          Período
          <input type="month" value={period} onChange={(event) => { resetPage(); onPeriodChange(event.target.value); }} />
        </label>
      </FilterPanel>
      {accessLost ? (
        <div className="info-note compact" role="alert">
          <b>{accessLost}</b>
          <p>{ACCESS_LOST_MESSAGE}</p>
        </div>
      ) : null}
      {content}
      {current?.items.length ? <Pagination page={current.meta.page} pageSize={current.meta.pageSize} total={current.meta.total} hasMore={current.meta.hasMore} onPageChange={setPage} itemLabel="empleados" /> : null}
      {open && current && editingRow ? (
        <ManualConceptHoursDialog
          key={`${open.conceptId}:${open.period}:${open.employeeId}:${open.day}`}
          concept={current.concept}
          period={open.period}
          day={open.day}
          row={editingRow}
          subtitle={`${personName(editingRow)} · Legajo ${editingRow.employee.legajo}`}
          onSave={({ minutes, observation, expectedRevision }) => change(open, () => assignedHourConceptApiService.save(open.conceptId, open.employeeId, { date: monthDate(open.period, open.day), minutes, observation, expectedRevision }))}
          onRevoke={({ observation, expectedRevision }) => change(open, () => assignedHourConceptApiService.revoke(open.conceptId, open.employeeId, { date: monthDate(open.period, open.day), observation, expectedRevision }))}
          onStale={refresh}
          close={() => setEditing(null)}
        />
      ) : null}
    </Section>
  );
}
