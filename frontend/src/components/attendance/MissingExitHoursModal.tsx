import { useEffect, useMemo, useState } from "react";
import { getUserErrorMessage } from "../../services/api/apiClient";
import { attendanceApiService, type AttendanceShift } from "../../services/api/attendanceApiService";
import { employeeApiService, type EmployeeTimeGrid, type EmployeeTimeGridRow } from "../../services/api/employeeApiService";
import { timeEntryApiService } from "../../services/api/timeEntryApiService";
import type { TimeEntry } from "../../types";
import { buildAttendanceHoursLink, missingExitDayState, nextCalendarDateKey, type AttendanceReturnFilters, type MissingExitDayState } from "../../utils/attendanceHoursLink";
import { argentinaDateKey } from "../../utils/argentinaDateKey";
import { breakdownEditorMinutes, hourConceptLoadModeLabel, isManualBreakdownEditable } from "../../utils/employeeHoursGrid";
import { formatDurationMinutes, hoursDecimalToMinutes } from "../../utils/hours";
import { DAY_DURATION_MAX_MINUTES, formatDurationInput, normalizeDurationInput } from "../../utils/duration";
import { baseHoursMinutes, baseHoursPayload, manualBreakdownSaveErrorMessage, timeEntrySaveErrorMessage } from "../../utils/hoursSave";
import { getWeekdayAbbr } from "../../utils/period";
import { formatTimeEntryObservation } from "../../utils/userFacingText";
import { Button } from "../ui/Button";
import { DurationInput } from "../ui/DurationInput";
import { Modal } from "../ui/Modal";
import { attendanceEmployeeName, formatAttendanceDateTime } from "./attendanceFormat";

// Asistencia → Problemas de fichada → «Corregir horas» (jornada FALTA_SALIDA).
// Corrige la carga horaria del día de inicio y del día siguiente (jornada que
// cruza la medianoche, aunque cambie el mes) con el MISMO mecanismo que la
// grilla de Carga de horas: los datos salen de getTimeGrid y se guardan con
// timeEntryApiService.save (Horas base) y saveManualHourConceptBreakdown
// (conceptos manuales). No sugiere horas, no crea ninguna fichada de salida y
// no resuelve sola: después de guardar, la resolución pide motivo.

type DateColumn = { dateKey: string; period: string; day: number; label: string; role: string };

type ConceptLine = {
  conceptId: string;
  label: string;
  detail: string;
  kind: "base" | "manual" | "automatic";
};

/** Valor de cada campo editable (clave `fecha:concepto`), como duración HH:MM (DurationInput). */
type Values = Record<string, string>;

const fieldKey = (dateKey: string, conceptId: string) => `${dateKey}:${conceptId}`;

function columnFor(dateKey: string, role: string): DateColumn {
  const period = dateKey.slice(0, 7);
  const day = Number(dateKey.slice(8, 10));
  return { dateKey, period, day, role, label: `${getWeekdayAbbr(period, day)} ${dateKey.slice(8, 10)}/${dateKey.slice(5, 7)}` };
}

function entryFor(grid: EmployeeTimeGrid | undefined, day: number, row: EmployeeTimeGridRow) {
  return grid?.entries.find((entry) => entry.day === day && (entry.conceptId === row.concept.id || entry.type === row.concept.name));
}

function baseStateText(state: MissingExitDayState) {
  if (state.kind === "none") return "Sin horas cargadas";
  if (state.kind === "automatic-zero") return "Registro automático de 0 h (vencimiento)";
  return `Cargadas: ${formatDurationMinutes(state.entry.totalMinutes ?? hoursDecimalToMinutes(state.entry.hours))}`;
}

export function MissingExitHoursModal({ shift, filters, onClose, onResolved }: {
  shift: AttendanceShift;
  filters: AttendanceReturnFilters;
  /** `saved`: si se guardó alguna carga (la vista puede refrescar). */
  onClose: (saved: boolean) => void;
  onResolved: () => void;
}) {
  const columns = useMemo(() => {
    const startKey = argentinaDateKey(shift.startAt);
    return [columnFor(startKey, "Inicio de la jornada"), columnFor(nextCalendarDateKey(startKey), "Día siguiente")];
  }, [shift.startAt]);
  const crossesMonth = columns[0]!.period !== columns[1]!.period;

  const [grids, setGrids] = useState<Record<string, EmployeeTimeGrid>>({});
  const [loadState, setLoadState] = useState<"loading" | "ready" | "error">("loading");
  const [reloadKey, setReloadKey] = useState(0);
  // `baseline`: lo persistido (lo que está en la base); `values`: lo que se
  // escribió. Sólo se guardan los campos que difieren, y cada campo guardado
  // pasa a ser baseline: un reintento después de un error nunca repite (ni
  // duplica) lo que ya quedó guardado.
  const [baseline, setBaseline] = useState<Values>({});
  const [values, setValues] = useState<Values>({});
  // Id de la fila de Horas base de cada fecha (persistida o recién creada): el
  // guardado siguiente actualiza esa fila en vez de crear otra.
  const [baseEntryIds, setBaseEntryIds] = useState<Record<string, string | null>>({});
  const [notes, setNotes] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [savedAny, setSavedAny] = useState(false);
  const [step, setStep] = useState<"edit" | "resolve">("edit");
  const [reason, setReason] = useState("");
  const [resolving, setResolving] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const periods = [...new Set(columns.map((column) => column.period))];
    setLoadState("loading");
    Promise.all(periods.map((period) => employeeApiService.getTimeGrid(shift.employeeId, period, { includeDetails: false })))
      .then((results) => {
        if (cancelled) return;
        const byPeriod = Object.fromEntries(periods.map((period, index) => [period, results[index]!]));
        const nextBaseline: Values = {};
        const nextIds: Record<string, string | null> = {};
        for (const column of columns) {
          const grid = byPeriod[column.period]!;
          for (const row of grid.rows) {
            if (row.role === "NORMAL_BASE") {
              const entry = entryFor(grid, column.day, row);
              const state = missingExitDayState(entry, shift.id);
              // Sin sugerencia: vacío si no hay carga o si es el 0 h automático; el valor real si una persona ya cargó.
              nextBaseline[fieldKey(column.dateKey, row.concept.id)] = state.kind === "loaded" ? formatDurationInput(state.entry.totalMinutes ?? hoursDecimalToMinutes(state.entry.hours)) : "";
              nextIds[column.dateKey] = entry?.id ?? null;
            } else if (isManualBreakdownEditable(row)) {
              // Corrección vigente (aunque sea 0), si no lo calculado por el sistema, si no vacío.
              nextBaseline[fieldKey(column.dateKey, row.concept.id)] = formatDurationInput(breakdownEditorMinutes(row, column.day));
            }
          }
        }
        setGrids(byPeriod);
        setBaseline(nextBaseline);
        setValues(nextBaseline);
        setBaseEntryIds(nextIds);
        setLoadState("ready");
      })
      .catch(() => {
        if (!cancelled) setLoadState("error");
      });
    return () => {
      cancelled = true;
    };
  }, [columns, shift.employeeId, shift.id, reloadKey]);

  const startGrid = grids[columns[0]!.period];
  const baseRow = startGrid?.rows.find((row) => row.role === "NORMAL_BASE");
  // Conceptos habilitados del legajo (los mismos de la grilla). Los automáticos
  // se muestran pero no se editan: los calcula el sistema.
  const lines: ConceptLine[] = (startGrid?.rows ?? [])
    .filter((row) => row.role === "NORMAL_BASE" || row.enabled)
    .map((row) => ({
      conceptId: row.concept.id,
      label: row.role === "NORMAL_BASE" ? "Horas base" : row.concept.name,
      detail: row.role === "NORMAL_BASE" ? "Horas trabajadas del día" : hourConceptLoadModeLabel(row.concept.loadMode),
      kind: row.role === "NORMAL_BASE" ? "base" : isManualBreakdownEditable(row) ? "manual" : "automatic",
    }));

  const rowOf = (column: DateColumn, conceptId: string) => grids[column.period]?.rows.find((row) => row.concept.id === conceptId);
  const baseEntryOf = (column: DateColumn): TimeEntry | undefined => {
    const row = rowOf(column, baseRow?.concept.id ?? "");
    return row ? entryFor(grids[column.period], column.day, row) : undefined;
  };
  const isLocked = (column: DateColumn) => !timeEntryApiService.canEdit(baseEntryOf(column));
  // "8" y "08:00" son el mismo valor: se compara la forma canónica.
  const dirtyKeys = Object.keys(values).filter((key) => normalizeDurationInput(values[key]!.trim()) !== normalizeDurationInput((baseline[key] ?? "").trim()));

  const setValue = (key: string, value: string) => {
    setValues((current) => ({ ...current, [key]: value }));
    setError("");
  };

  async function save() {
    if (!baseRow || !dirtyKeys.length || saving) return;
    const minutesByKey: Record<string, number> = {};
    for (const key of dirtyKeys) {
      const parsed = baseHoursMinutes(values[key]!);
      if ("error" in parsed) return setError(`Revisá los campos modificados: ${parsed.error}`);
      minutesByKey[key] = parsed.minutes;
    }
    setSaving(true);
    setError("");
    try {
      // Por fecha, primero Horas base y después los conceptos manuales: los
      // conceptos que no suman al total requieren horas base de ese día.
      for (const column of columns) {
        const baseKey = fieldKey(column.dateKey, baseRow.concept.id);
        if (dirtyKeys.includes(baseKey)) {
          const entry = baseEntryOf(column);
          const state = missingExitDayState(entry, shift.id);
          // Igual que la grilla: la observación del 0 h automático no se arrastra; la de una persona se conserva salvo que escribas otra.
          const keptNotes = state.kind === "loaded" ? formatTimeEntryObservation(entry?.notes) : "";
          let saved: TimeEntry | undefined;
          try {
            saved = await timeEntryApiService.save(
              baseHoursPayload({ employeeId: shift.employeeId, period: column.period, day: column.day, conceptId: baseRow.concept.id, conceptName: baseRow.concept.name, minutes: minutesByKey[baseKey]!, notes: notes.trim() || keptNotes, status: "Aprobado" }),
              { knownExistingId: baseEntryIds[column.dateKey] ?? null },
            );
          } catch (saveError) {
            return setError(`${column.label}, Horas base: ${timeEntrySaveErrorMessage(saveError)}`);
          }
          if (!saved) return setError(`${column.label}, Horas base: la carga está bloqueada para edición.`);
          setBaseEntryIds((current) => ({ ...current, [column.dateKey]: saved!.id }));
          setBaseline((current) => ({ ...current, [baseKey]: values[baseKey]! }));
          setSavedAny(true);
        }
        for (const line of lines.filter((item) => item.kind === "manual")) {
          const key = fieldKey(column.dateKey, line.conceptId);
          if (!dirtyKeys.includes(key)) continue;
          try {
            await employeeApiService.saveManualHourConceptBreakdown(shift.employeeId, {
              date: column.dateKey,
              hourConceptId: line.conceptId,
              minutes: minutesByKey[key]!,
              observation: notes.trim() || null,
            });
          } catch (saveError) {
            return setError(`${column.label}, ${line.label}: ${manualBreakdownSaveErrorMessage(saveError)}`);
          }
          setBaseline((current) => ({ ...current, [key]: values[key]! }));
          setSavedAny(true);
        }
      }
      setStep("resolve");
    } finally {
      setSaving(false);
    }
  }

  async function resolve() {
    if (!reason.trim() || resolving) return;
    setResolving(true);
    setError("");
    try {
      await attendanceApiService.resolveObservation("SHIFT", shift.id, "RESUELTA", reason.trim());
      onResolved();
    } catch (resolveError) {
      // Las horas ya quedaron guardadas; sólo se reintenta la resolución (el motivo se conserva).
      setError(getUserErrorMessage(resolveError, "No se pudo resolver el problema de fichada. Las horas ya quedaron guardadas."));
    } finally {
      setResolving(false);
    }
  }

  const close = () => onClose(savedAny);
  const employeeLabel = `${attendanceEmployeeName(shift)} · Legajo ${shift.employee.legajo}`;

  return (
    <Modal title="Corregir horas · Falta registrar la salida" subtitle={employeeLabel} close={close} closeDisabled={saving || resolving}>
      <div className="form-stack missing-exit-hours">
        <dl className="missing-exit-hours-summary">
          <div><dt>Empleado</dt><dd>{employeeLabel}</dd></div>
          <div><dt>Ingreso registrado</dt><dd>{formatAttendanceDateTime(shift.startAt)}</dd></div>
          <div><dt>Fechas</dt><dd>{columns.map((column) => column.label).join(" y ")}{crossesMonth ? " · cruza de mes" : ""}</dd></div>
        </dl>

        {loadState === "loading" ? <p className="muted-line" role="status">Cargando la carga horaria del legajo…</p> : null}
        {loadState === "error" ? (
          <div className="info-note compact" role="alert">
            <b>No pudimos cargar la carga horaria del legajo.</b>
            <p><Button variant="subtle" onClick={() => setReloadKey((value) => value + 1)}>Reintentar</Button></p>
          </div>
        ) : null}

        {loadState === "ready" && step === "edit" ? (
          <>
            <div className="info-note compact">
              <b>Cargá las horas reales en cada fecha trabajada</b>
              <p>
                No se registra ninguna fichada de salida ni se sugieren horas. Si la jornada siguió después de la medianoche, cargá cada parte en su fecha
                {crossesMonth ? "; cada fecha se guarda en su propio período." : "."} Escribí horas y minutos (por ejemplo 07:30; para cero, 00:00) y dejá vacío lo que no corresponda.
              </p>
            </div>
            <div className="table-shell missing-exit-hours-table-shell">
              <table className="missing-exit-hours-table">
                <thead>
                  <tr>
                    <th scope="col">Concepto</th>
                    {columns.map((column) => (
                      <th scope="col" key={column.dateKey}>{column.label}<span className="muted-line">{column.role}</span></th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {lines.map((line) => (
                    <tr key={line.conceptId}>
                      <th scope="row">{line.label}<span className="muted-line">{line.detail}</span></th>
                      {columns.map((column) => {
                        const key = fieldKey(column.dateKey, line.conceptId);
                        if (line.kind === "automatic") return <td key={key}><span className="muted-line">Lo calcula el sistema</span></td>;
                        const locked = isLocked(column);
                        const state = line.kind === "base" ? missingExitDayState(baseEntryOf(column), shift.id) : undefined;
                        return (
                          <td key={key}>
                            <DurationInput
                              hideLabel
                              hint={null}
                              label={`${line.label}, ${column.label} (horas y minutos)`}
                              placeholder="—"
                              maxMinutes={DAY_DURATION_MAX_MINUTES}
                              value={values[key] ?? ""}
                              disabled={locked || saving}
                              onChange={(next) => setValue(key, next)}
                            />
                            {locked ? <span className="muted-line">Carga cerrada</span> : state ? <span className="muted-line">{baseStateText(state)}</span> : null}
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <label>
              Observación (opcional)
              <textarea spellCheck lang="es-AR" value={notes} disabled={saving} onChange={(event) => setNotes(event.target.value)} placeholder="Ej.: salida informada por el responsable a las 07:00" />
            </label>
            {error ? <p className="error" role="alert">{error}</p> : null}
            <div className="form-actions">
              <Button variant="subtle" to={buildAttendanceHoursLink(shift, filters)}>Abrir en Carga de horas</Button>
              <Button variant="subtle" onClick={close} disabled={saving}>Cancelar</Button>
              <Button variant="primary" onClick={save} loading={saving} disabled={!dirtyKeys.length || saving}>Guardar horas</Button>
            </div>
          </>
        ) : null}

        {loadState === "ready" && step === "resolve" ? (
          <>
            <div className="info-note compact" role="status">
              <b>Horas guardadas</b>
              <p>La carga horaria quedó registrada. El problema de fichada sigue pendiente hasta que lo resuelvas con un motivo.</p>
            </div>
            <label>
              Cómo se resolvió
              <textarea spellCheck lang="es-AR" data-modal-initial-focus value={reason} disabled={resolving} onChange={(event) => { setReason(event.target.value); setError(""); }} placeholder="Ej.: se cargaron las horas informadas por el responsable" />
            </label>
            {error ? <p className="error" role="alert">{error}</p> : null}
            <div className="form-actions">
              <Button variant="subtle" onClick={close} disabled={resolving}>Cerrar sin resolver</Button>
              <Button variant="primary" onClick={resolve} loading={resolving} disabled={!reason.trim() || resolving}>Resolver observación</Button>
            </div>
          </>
        ) : null}
      </div>
    </Modal>
  );
}
