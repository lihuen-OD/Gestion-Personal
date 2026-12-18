import { useEffect, useMemo, useState } from "react";
import { AlertTriangle, CalendarDays, ChevronLeft, ChevronRight } from "lucide-react";
import {
  holidayWorkAssignmentApiService,
  type HolidayDate,
  type HolidayWorkAssignmentCandidate,
  type HolidayWorkAssignmentInput,
} from "../../services/api/holidayWorkAssignmentApiService";
import { workforceApiService, type ShiftTemplate } from "../../services/api/workforceApiService";
import { orgStructureApiService } from "../../services/api/orgStructureApiService";
import { getUserErrorMessage } from "../../services/api/apiClient";
import type { OrgStructureCatalog } from "../../types/orgStructure.types";
import { useDebouncedValue } from "../../utils/useDebouncedValue";
import { expectedScheduleLabel, scheduleRequiresTemplate } from "../../utils/holidayConvocationSchedule";
import { Badge } from "../ui/Badge";
import { Button } from "../ui/Button";
import { EmptyState } from "../ui/EmptyState";
import { ErrorState } from "../ui/ErrorState";
import { LoadingState } from "../ui/LoadingState";
import { Modal } from "../ui/Modal";
import { SearchInput } from "../ui/SearchInput";
import { TableShell } from "../ui/TableShell";
import { hasFixedSchedule } from "../../utils/shiftSchedule";

function monthRange(year: number, month: number) {
  const from = new Date(Date.UTC(year, month, 1));
  const to = new Date(Date.UTC(year, month + 1, 0));
  return { from: from.toISOString().slice(0, 10), to: to.toISOString().slice(0, 10) };
}

function formatDayLabel(dateKey: string) {
  return new Date(`${dateKey}T00:00:00Z`).toLocaleDateString("es-AR", { weekday: "short", day: "2-digit", month: "short", timeZone: "UTC" });
}

function formatFullDateLabel(dateKey: string) {
  const label = new Date(`${dateKey}T00:00:00Z`).toLocaleDateString("es-AR", { weekday: "long", day: "2-digit", month: "long", year: "numeric", timeZone: "UTC" });
  return label.charAt(0).toUpperCase() + label.slice(1);
}

type EmployeeDetails = { shiftTemplateId: string; expectedStartTime: string; expectedEndTime: string; notes: string };
const emptyDetails: EmployeeDetails = { shiftTemplateId: "", expectedStartTime: "", expectedEndTime: "", notes: "" };

// Campos editables tal como viajan al guardar (vacío → null, notas sin
// espacios). La detección de cambios compara esta misma forma, así un dato
// que no cambia lo que se guardaría no cuenta como modificación.
function assignmentFields(details: EmployeeDetails) {
  return {
    shiftTemplateId: details.shiftTemplateId || null,
    expectedStartTime: details.expectedStartTime || null,
    expectedEndTime: details.expectedEndTime || null,
    notes: details.notes.trim() || null,
  };
}

function sameAssignmentFields(left: EmployeeDetails, right: EmployeeDetails) {
  const a = assignmentFields(left);
  const b = assignmentFields(right);
  return a.shiftTemplateId === b.shiftTemplateId && a.expectedStartTime === b.expectedStartTime && a.expectedEndTime === b.expectedEndTime && a.notes === b.notes;
}

// Decisión sobre una persona. DEFAULT: sin excepción, trabaja si el día la obliga
// (nunca en las fechas con convocatoria expresa). WORKS: convocada expresamente.
// EXCLUDED: no trabaja aunque el día la obligue.
type Choice = "DEFAULT" | "WORKS" | "EXCLUDED";
type SavedException = { choice: "WORKS" | "EXCLUDED"; details: EmployeeDetails };

const personLabel = (candidate: HolidayWorkAssignmentCandidate) => `${candidate.lastName}, ${candidate.firstName}`;
const DAY_OFF_BLOCKED = "Tiene un franco manual asignado ese día (carga anterior): no se puede convocar.";
const PERIOD_BLOCKED = "El período está cerrado: reabrilo desde Cierres mensuales para modificarlo.";

/**
 * "Gestionar feriados" (Gestión Horaria):
 * feriado → personas del alcance → quiénes deben trabajarlo. La convocatoria
 * sólo define la obligación de asistir (docs/decisions/
 * WORKED_TIME_ACCOUNTING_MODEL.md §20); cuánto vale la hora del feriado lo
 * define la regla de RRHH. Desde el corte (docs/decisions/
 * HOLIDAY_DEFAULT_CONVOCATION.md) trabajan todos los que tienen turno y se
 * desmarca a quien no; las fechas anteriores conservan la convocatoria expresa.
 * Nivel 1, 2 y 3 gestionan legajos de su alcance: el backend filtra los
 * candidatos y valida el guardado todo o nada.
 */
export function HolidayWorkAssignmentDialog({
  initialMonth,
  close,
  onSaved,
}: {
  initialMonth: string;
  close: () => void;
  onSaved: () => void;
}) {
  const [initialYear, initialMonthNumber] = initialMonth.split("-").map(Number);
  const [cursor, setCursor] = useState({ year: initialYear!, month: initialMonthNumber! - 1 });
  const [holidayDates, setHolidayDates] = useState<HolidayDate[] | null>(null);
  const [datesStatus, setDatesStatus] = useState<"loading" | "success" | "error">("loading");
  const [datesRetryToken, setDatesRetryToken] = useState(0);

  const [selectedDate, setSelectedDate] = useState("");

  const [catalog, setCatalog] = useState<OrgStructureCatalog | null>(null);
  const [shiftTemplates, setShiftTemplates] = useState<ShiftTemplate[]>([]);

  const [zoneFilter, setZoneFilter] = useState("");
  const [shiftFilter, setShiftFilter] = useState("");
  const [withoutShift, setWithoutShift] = useState(false);
  const [search, setSearch] = useState("");
  const debouncedSearch = useDebouncedValue(search, 350);

  const [candidates, setCandidates] = useState<HolidayWorkAssignmentCandidate[] | null>(null);
  const [candidatesStatus, setCandidatesStatus] = useState<"loading" | "success" | "error">("loading");
  const [candidatesRetryToken, setCandidatesRetryToken] = useState(0);

  // Excepciones guardadas de la fecha; null = todavía sin cargar.
  const [saved, setSaved] = useState<Map<string, SavedException> | null>(null);
  const [convokedByDefault, setConvokedByDefault] = useState(false);
  const [savedStatus, setSavedStatus] = useState<"loading" | "success" | "error">("loading");
  const [savedRetryToken, setSavedRetryToken] = useState(0);
  // Decisiones sin guardar y personas ya vistas de la fecha: sobreviven a un cambio de filtro.
  const [choices, setChoices] = useState<Map<string, Choice>>(new Map());
  const [known, setKnown] = useState<Map<string, HolidayWorkAssignmentCandidate>>(new Map());
  const [details, setDetails] = useState<Map<string, EmployeeDetails>>(new Map());
  // Plantillas de las convocatorias ya guardadas de la fecha (para mostrarlas aunque no estén entre las visibles).
  const [savedTemplates, setSavedTemplates] = useState<Map<string, string>>(new Map());

  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState("");
  const [formError, setFormError] = useState("");

  // Feriados del mes visible — mismo criterio "mes visible" que el
  // calendario de Horas Especiales (docs/PERFORMANCE_STANDARDS.md §7).
  useEffect(() => {
    let alive = true;
    if (!holidayDates) setDatesStatus("loading");
    const { from, to } = monthRange(cursor.year, cursor.month);
    holidayWorkAssignmentApiService
      .getHolidayDates(from, to)
      .then((days) => {
        if (!alive) return;
        setHolidayDates(days);
        setDatesStatus("success");
      })
      .catch(() => {
        if (alive) setDatesStatus("error");
      });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cursor, datesRetryToken]);

  useEffect(() => {
    let alive = true;
    Promise.all([orgStructureApiService.getCatalog(), workforceApiService.shiftTemplates()])
      .then(([catalogResult, templates]) => {
        if (!alive) return;
        setCatalog(catalogResult);
        setShiftTemplates(templates.filter((template) => template.status === "ACTIVO"));
      })
      .catch(() => {
        // Catálogos de filtro — si fallan, los selects quedan vacíos pero el
        // resto (feriados, candidatos sin filtrar) sigue usable.
      });
    return () => {
      alive = false;
    };
  }, []);

  // Convocatoria ya guardada para la fecha (sólo la del alcance del usuario):
  // se recarga al cambiar de fecha, nunca al cambiar un filtro.
  useEffect(() => {
    if (!selectedDate) return;
    let alive = true;
    holidayWorkAssignmentApiService
      .getAssignmentsByDate(selectedDate)
      .then((result) => {
        if (!alive) return;
        const savedMap = new Map<string, SavedException>();
        for (const item of result.assignments) {
          savedMap.set(item.employeeId, {
            choice: item.status === "EXCLUIDA" ? "EXCLUDED" : "WORKS",
            details: {
              shiftTemplateId: item.shiftTemplateId || "",
              expectedStartTime: item.expectedStartTime || "",
              expectedEndTime: item.expectedEndTime || "",
              notes: item.notes || "",
            },
          });
        }
        setSaved(savedMap);
        setDetails(new Map([...savedMap].map(([employeeId, item]) => [employeeId, item.details])));
        setConvokedByDefault(Boolean(result.convokedByDefault));
        setSavedStatus("success");
        setSavedTemplates(new Map(result.assignments.flatMap((item) => (item.shiftTemplate ? [[item.shiftTemplate.id, `${item.shiftTemplate.code} · ${item.shiftTemplate.name}`] as const] : []))));
      })
      .catch(() => {
        if (alive) setSavedStatus("error");
      });
    return () => {
      alive = false;
    };
  }, [selectedDate, savedRetryToken]);

  // Candidatos — se recarga por fecha y por cada filtro. No blanquea la tabla
  // mientras llega la respuesta de un filtro nuevo; sólo muestra el loading
  // grande la primera vez que se abre una fecha (forzado por openDate()).
  useEffect(() => {
    if (!selectedDate) return;
    let alive = true;
    if (!candidates) setCandidatesStatus("loading");
    holidayWorkAssignmentApiService
      .getCandidates({ date: selectedDate, locationZoneId: zoneFilter || undefined, locationDate: selectedDate, shiftTemplateId: shiftFilter || undefined, withoutShift: withoutShift || undefined, search: debouncedSearch || undefined })
      .then((result) => {
        if (!alive) return;
        setCandidates(result.items);
        setKnown((current) => new Map([...current, ...result.items.map((item) => [item.id, item] as const)]));
        setCandidatesStatus("success");
      })
      .catch(() => {
        if (alive) setCandidatesStatus("error");
      });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedDate, zoneFilter, shiftFilter, withoutShift, debouncedSearch, candidatesRetryToken]);

  const openDate = (dateKey: string) => {
    if (dateKey === selectedDate) return;
    setSelectedDate(dateKey);
    setCandidates(null);
    setCandidatesStatus("loading");
    setSaved(null);
    setSavedStatus("loading");
    setChoices(new Map());
    setDetails(new Map());
    setKnown(new Map());
    setFormError("");
    setNotice("");
  };

  // Las acciones masivas dependen de la política y de la lista de ESTA fecha:
  // sin ambas cargadas decidirían con las del feriado anterior o sobre gente que no se ve.
  const bulkReady = savedStatus === "success" && candidatesStatus === "success";
  const savedChoice = (employeeId: string): Choice => saved?.get(employeeId)?.choice ?? "DEFAULT";
  const choiceOf = (employeeId: string): Choice => choices.get(employeeId) ?? savedChoice(employeeId);
  const worksByDefault = (employeeId: string) => Boolean(known.get(employeeId)?.worksByDefault);
  const works = (employeeId: string) => choiceOf(employeeId) === "WORKS" || (choiceOf(employeeId) === "DEFAULT" && worksByDefault(employeeId));

  // Franco ACTIVO ese día: no se puede convocar (el backend lo rechaza); si ya
  // estaba convocado se puede cancelar igual.
  const blockedByDayOff = (candidate: HolidayWorkAssignmentCandidate) => Boolean(candidate.dayOff) && !works(candidate.id);
  // Período enviado/aprobado: Nivel 2/3 no lo cambian (el backend lo rechaza).
  // Un período CERRADO no se modifica hasta reabrirlo (ningún rol).
  const blockedByPeriod = (candidate: HolidayWorkAssignmentCandidate) => Boolean(candidate.periodLocked);
  const blockReason = (candidate: HolidayWorkAssignmentCandidate) => (blockedByPeriod(candidate) ? PERIOD_BLOCKED : blockedByDayOff(candidate) ? DAY_OFF_BLOCKED : undefined);

  // Nunca se propone un turno: sin plantilla rige el turno real del día
  // (§20); si no hay ninguno, el selector lo pide antes de guardar. La
  // observación de una exclusión no pasa a la convocatoria ni al revés.
  const applyChoices = (next: Array<[string, Choice]>) => {
    const crossing = next.filter(([employeeId, choice]) => (choice === "EXCLUDED") !== (choiceOf(employeeId) === "EXCLUDED"));
    setChoices((current) => new Map([...current, ...next]));
    if (crossing.length) setDetails((current) => new Map([...current, ...crossing.map(([employeeId, choice]) => [employeeId, (choice === savedChoice(employeeId) && saved?.get(employeeId)?.details) || emptyDetails] as const)]));
  };
  // Marcar a quien trabaja por defecto sólo quita la exclusión; a quien descansa, lo convoca expresamente.
  const checkedChoice = (employeeId: string): Choice => (worksByDefault(employeeId) && savedChoice(employeeId) !== "WORKS" ? "DEFAULT" : "WORKS");
  const uncheckedChoice = (employeeId: string): Choice => (worksByDefault(employeeId) || savedChoice(employeeId) === "EXCLUDED" ? "EXCLUDED" : "DEFAULT");
  const isLocked = (employeeId: string) => Boolean(known.get(employeeId)?.periodLocked);

  const toggleEmployee = (candidate: HolidayWorkAssignmentCandidate) => {
    if (blockReason(candidate)) return;
    applyChoices([[candidate.id, works(candidate.id) ? uncheckedChoice(candidate.id) : checkedChoice(candidate.id)]]);
  };

  const selectAllVisible = () => applyChoices((candidates || []).filter((candidate) => !blockReason(candidate) && !works(candidate.id)).map((candidate) => [candidate.id, checkedChoice(candidate.id)]));
  const deselectAllVisible = () => applyChoices((candidates || []).filter((candidate) => !blockedByPeriod(candidate) && works(candidate.id)).map((candidate) => [candidate.id, uncheckedChoice(candidate.id)]));
  const touchedIds = new Set([...(saved?.keys() ?? []), ...choices.keys(), ...details.keys()]);
  const convokedIds = [...touchedIds].filter((employeeId) => choiceOf(employeeId) === "WORKS");
  const excludedIds = [...touchedIds].filter((employeeId) => choiceOf(employeeId) === "EXCLUDED");
  // Los de un período cerrado que no se puede corregir quedan como estaban.
  const deselectAll = () => applyChoices(convokedIds.filter((employeeId) => !isLocked(employeeId)).map((employeeId) => [employeeId, "DEFAULT"]));
  // Quitar exclusiones nunca convoca a quien descansa: cada uno vuelve a lo que le toca ese día.
  const removeExclusions = (employeeIds: string[]) => applyChoices(employeeIds.filter((employeeId) => !isLocked(employeeId)).map((employeeId) => [employeeId, "DEFAULT"]));
  const visibleExcludedIds = (candidates || []).map((candidate) => candidate.id).filter((employeeId) => choiceOf(employeeId) === "EXCLUDED");
  const visibleWorking = (candidates || []).filter((candidate) => works(candidate.id)).length;
  // Fuera del feriado por la regla de RRHH (y sin convocatoria ni exclusión propia de la fecha).
  const visibleOutOfHoliday = (candidates || []).filter((candidate) => candidate.excludedByRule && choiceOf(candidate.id) === "DEFAULT").length;

  // Turnos que se pueden elegir para la convocatoria. La convocatoria se
  // autoriza por legajo (nunca por grupo, §20): además de las plantillas
  // visibles para el usuario (para Nivel 2/3, las de sus grupos, R8), los
  // turnos reales de las personas de su alcance ese día y los ya guardados.
  const templateChoices = useMemo(() => {
    const choices = new Map<string, string>();
    for (const template of shiftTemplates.filter(hasFixedSchedule)) choices.set(template.id, `${template.code} ${template.startTime}–${template.endTime}`);
    for (const candidate of candidates ?? []) {
      for (const block of candidate.expectedSchedule?.blocks ?? []) if (!choices.has(block.templateId)) choices.set(block.templateId, `${block.code} ${block.startTime}–${block.endTime}`);
    }
    for (const [id, label] of savedTemplates) if (!choices.has(id)) choices.set(id, label);
    return [...choices].map(([id, label]) => ({ id, label })).sort((left, right) => left.label.localeCompare(right.label));
  }, [shiftTemplates, candidates, savedTemplates]);
  const templateLabel = (templateId: string) => (templateId ? templateChoices.find((choice) => choice.id === templateId)?.label ?? "Turno guardado" : "El turno del día");

  const updateDetail = (employeeId: string, patch: Partial<EmployeeDetails>) => {
    setDetails((current) => new Map(current).set(employeeId, { ...emptyDetails, ...current.get(employeeId), ...patch }));
  };

  // Lo que hay que guardar de una persona; null si no cambió nada.
  const pendingInput = (employeeId: string): HolidayWorkAssignmentInput | null => {
    const previous = saved?.get(employeeId);
    const choice = choiceOf(employeeId);
    const current = details.get(employeeId) || emptyDetails;
    if (choice === "EXCLUDED") {
      const notes = assignmentFields(current).notes;
      return previous?.choice === "EXCLUDED" && assignmentFields(previous.details).notes === notes ? null : { employeeId, status: "EXCLUIDA", notes };
    }
    if (works(employeeId)) {
      if (previous?.choice === "WORKS" && sameAssignmentFields(current, previous.details)) return null;
      // Un turno u observación propios se guardan como convocatoria expresa; sin ellos, alcanza con no tener excepción.
      if (!worksByDefault(employeeId) || !sameAssignmentFields(current, emptyDetails)) return { employeeId, status: "ACTIVA", ...assignmentFields(current) };
    }
    return previous ? { employeeId, status: "CANCELADA" } : null;
  };

  const handleSave = async () => {
    setFormError("");
    setNotice("");
    const payload = [...touchedIds].flatMap((employeeId) => pendingInput(employeeId) ?? []);
    if (!payload.length) {
      setNotice("No hay cambios para guardar.");
      return;
    }
    // Misma regla que el backend (§20): ninguna convocatoria sin horario resoluble.
    const withoutSchedule = payload.flatMap((item) => {
      const candidate = known.get(item.employeeId);
      return candidate && item.status === "ACTIVA" && !item.shiftTemplateId && scheduleRequiresTemplate(candidate.expectedSchedule, convokedByDefault) ? [candidate] : [];
    });
    if (withoutSchedule.length) {
      setFormError(`${withoutSchedule.map(personLabel).join("; ")} no ${withoutSchedule.length === 1 ? "tiene" : "tienen"} turno ese día: elegí el turno de la convocatoria.`);
      return;
    }
    setSaving(true);
    try {
      const rows = await holidayWorkAssignmentApiService.saveAssignments(selectedDate, payload);
      const warnings = rows.flatMap((row) => (row.scheduleWarning ? [`${row.employee.lastName}, ${row.employee.firstName}: ${row.scheduleWarning}`] : []));
      const nextSaved = new Map(saved);
      for (const item of payload) {
        if (item.status === "CANCELADA") nextSaved.delete(item.employeeId);
        else nextSaved.set(item.employeeId, { choice: item.status === "EXCLUIDA" ? "EXCLUDED" : "WORKS", details: details.get(item.employeeId) || emptyDetails });
      }
      setSaved(nextSaved);
      // Lo que se haya tocado mientras guardaba sigue pendiente.
      setDetails((current) => new Map([...[...nextSaved].map(([employeeId, item]) => [employeeId, item.details] as const), ...[...current].filter(([employeeId, item]) => item !== details.get(employeeId))]));
      setChoices((current) => new Map([...current].filter(([employeeId, choice]) => choice !== choices.get(employeeId))));
      setNotice([convokedByDefault ? "Cambios del feriado guardados correctamente." : "Convocatoria guardada correctamente.", ...warnings].join(" "));
      onSaved();
    } catch (reason) {
      setFormError(getUserErrorMessage(reason, "No pudimos guardar los cambios. Intentá nuevamente."));
    } finally {
      setSaving(false);
    }
  };

  const goToPreviousMonth = () => setCursor((current) => (current.month === 0 ? { year: current.year - 1, month: 11 } : { year: current.year, month: current.month - 1 }));
  const goToNextMonth = () => setCursor((current) => (current.month === 11 ? { year: current.year + 1, month: 0 } : { year: current.year, month: current.month + 1 }));
  const monthLabel = new Date(Date.UTC(cursor.year, cursor.month, 1)).toLocaleDateString("es-AR", { month: "long", year: "numeric", timeZone: "UTC" });

  return (
    <Modal
      size="wide"
      title="Gestionar feriados"
      subtitle={`La convocatoria define quién debe trabajar el feriado: ${savedStatus === "success" && !convokedByDefault ? "sólo los convocados tienen obligación de asistir y alertas por ausencia" : "trabajan todos los que tienen turno ese día, salvo quienes desmarques"}. Cuánto vale la hora del feriado lo define la regla de RRHH, no la convocatoria.`}
      close={close}
      closeDisabled={saving}
    >
      <div className="holiday-work-manager">
        <section className="holiday-work-block" aria-label="Feriados del mes">
          <div className="holiday-work-month-nav">
            <button type="button" className="table-icon-action" onClick={goToPreviousMonth} aria-label="Mes anterior"><ChevronLeft /></button>
            <strong>{monthLabel}</strong>
            <button type="button" className="table-icon-action" onClick={goToNextMonth} aria-label="Mes siguiente"><ChevronRight /></button>
          </div>
          {datesStatus === "loading" ? (
            <LoadingState text="Cargando feriados..." />
          ) : datesStatus === "error" ? (
            <ErrorState message="No pudimos cargar los feriados de este mes." onRetry={() => setDatesRetryToken((value) => value + 1)} size="compact" />
          ) : !holidayDates?.length ? (
            <EmptyState icon={CalendarDays} text="No hay feriados en este mes." size="compact" />
          ) : (
            <div className="holiday-work-date-list">
              {holidayDates.map((holiday) => (
                <button
                  key={holiday.date}
                  type="button"
                  className={`holiday-work-date-chip${selectedDate === holiday.date ? " is-selected" : ""}`}
                  onClick={() => openDate(holiday.date)}
                  disabled={saving}
                  title={holiday.rules.map((rule) => rule.name).join(", ")}
                  aria-pressed={selectedDate === holiday.date}
                >
                  <CalendarDays size={14} />
                  {formatDayLabel(holiday.date)}
                </button>
              ))}
            </div>
          )}
        </section>

        {selectedDate ? (
          <section className="holiday-work-block" aria-label={`Convocatoria — ${formatFullDateLabel(selectedDate)}`}>
            <h4 className="holiday-work-block-title">Convocatoria — {formatFullDateLabel(selectedDate)}</h4>
            {savedStatus === "success" && !convokedByDefault ? (
              <div className="info-note">Este feriado conserva la modalidad anterior: sólo trabaja quien esté marcado.</div>
            ) : null}

            <div className="holiday-work-filters">
              <SearchInput value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Buscar por nombre o legajo" aria-label="Buscar persona" />
              <label className="field">
                <span>Turno</span>
                <select value={shiftFilter} onChange={(event) => setShiftFilter(event.target.value)}>
                  <option value="">Todos</option>
                  {shiftTemplates.map((template) => (
                    <option key={template.id} value={template.id}>{template.name}</option>
                  ))}
                </select>
              </label>
              <label className="field">
                <span>Zona (vigente ese día)</span>
                <select value={zoneFilter} onChange={(event) => setZoneFilter(event.target.value)}>
                  <option value="">Todas</option>
                  {catalog?.zones.map((zone) => (
                    <option key={zone.id} value={zone.id}>{zone.name}</option>
                  ))}
                </select>
              </label>
              <label className="holiday-work-without-shift-toggle">
                <input type="checkbox" checked={withoutShift} onChange={(event) => setWithoutShift(event.target.checked)} />
                Mostrar empleados sin turno
              </label>
            </div>

            <div className="holiday-work-quick-actions">
              {convokedByDefault ? (
                <>
                  <Button type="button" variant="subtle" onClick={() => removeExclusions(visibleExcludedIds)} disabled={!bulkReady || !visibleExcludedIds.length} title="Quita la exclusión a los visibles. No convoca a quienes descansan.">Convocar visibles</Button>
                  <Button type="button" variant="subtle" onClick={deselectAllVisible} disabled={!bulkReady || !visibleWorking}>Excluir visibles</Button>
                  <Button type="button" variant="subtle" onClick={() => removeExclusions(excludedIds)} disabled={!bulkReady || !excludedIds.length}>Quitar todas las exclusiones{excludedIds.length ? ` (${excludedIds.length})` : ""}</Button>
                  <span className="holiday-work-selected-count">Visibles · Trabajan: {visibleWorking} · Excluidos: {visibleExcludedIds.length} {visibleOutOfHoliday ? ` · No participan: ${visibleOutOfHoliday}` : ""} · Descansan: {(candidates?.length ?? 0) - visibleWorking - visibleExcludedIds.length - visibleOutOfHoliday}</span>
                </>
              ) : (
                <>
                  <Button type="button" variant="subtle" onClick={selectAllVisible} disabled={!bulkReady || !candidates?.length}>Seleccionar todos los visibles</Button>
                  <Button type="button" variant="subtle" onClick={deselectAllVisible} disabled={!bulkReady || !candidates?.length}>Deseleccionar visibles</Button>
                  <Button type="button" variant="subtle" onClick={deselectAll} disabled={!bulkReady || !convokedIds.length}>Deseleccionar todos</Button>
                  <span className="holiday-work-selected-count">{convokedIds.length} seleccionado{convokedIds.length === 1 ? "" : "s"}</span>
                </>
              )}
            </div>

            {savedStatus === "error" ? (
              <ErrorState message="No pudimos cargar lo ya guardado para este feriado." onRetry={() => { setSavedStatus("loading"); setSavedRetryToken((value) => value + 1); }} size="compact" />
            ) : savedStatus === "loading" || candidatesStatus === "loading" ? (
              <LoadingState variant="table" text="Cargando empleados..." />
            ) : candidatesStatus === "error" ? (
              <ErrorState message="No pudimos cargar los empleados candidatos." onRetry={() => setCandidatesRetryToken((value) => value + 1)} size="compact" />
            ) : !candidates?.length ? (
              <EmptyState text={debouncedSearch || zoneFilter || shiftFilter || withoutShift ? "Nadie de tu alcance coincide con los filtros elegidos." : "No hay personas activas en tu alcance."} size="compact" />
            ) : (
              <TableShell className="holiday-work-table-shell" minWidth={1000}>
                <table className="holiday-work-table">
                  <thead>
                    <tr>
                      <th>Trabaja</th>
                      <th>Legajo</th>
                      <th>Empleado</th>
                      <th>Turno del día</th>
                      <th>Turno de la convocatoria</th>
                      <th>Observación</th>
                    </tr>
                  </thead>
                  <tbody>
                    {candidates.map((candidate) => {
                      const checked = works(candidate.id);
                      const excluded = choiceOf(candidate.id) === "EXCLUDED";
                      const requiresTemplate = scheduleRequiresTemplate(candidate.expectedSchedule, convokedByDefault);
                      const reason = blockReason(candidate);
                      const editable = checked && !blockedByPeriod(candidate);
                      const notesEditable = (checked || excluded) && !blockedByPeriod(candidate);
                      const employeeDetails = details.get(candidate.id) || emptyDetails;
                      return (
                        <tr key={candidate.id} className={(convokedByDefault ? excluded : checked) ? "is-selected" : ""}>
                          <td>
                            <input
                              type="checkbox"
                              checked={checked}
                              disabled={Boolean(reason)}
                              title={reason}
                              onChange={() => toggleEmployee(candidate)}
                              aria-label={`Trabaja este feriado — ${personLabel(candidate)}`}
                            />
                          </td>
                          <td>{candidate.legajo}</td>
                          <td>
                            <span className="holiday-work-person">
                              {personLabel(candidate)}
                              {candidate.dayOff ? <Badge tone="info">Franco</Badge> : null}
                              {excluded ? <Badge tone="warning">No trabaja</Badge> : null}
                              {convokedByDefault && checked && !candidate.worksByDefault ? <Badge tone="info">Convocado</Badge> : null}
                              {candidate.excludedByRule ? <Badge tone="neutral">No participa del feriado</Badge> : null}
                              {candidate.periodLocked ? <Badge tone="neutral">Período cerrado</Badge> : null}
                            </span>
                          </td>
                          <td>{expectedScheduleLabel(candidate.expectedSchedule, convokedByDefault)}</td>
                          <td>
                            {editable ? (
                              <select
                                value={employeeDetails.shiftTemplateId}
                                onChange={(event) => updateDetail(candidate.id, { shiftTemplateId: event.target.value })}
                                aria-label={`Turno de la convocatoria — ${personLabel(candidate)}`}
                                aria-invalid={!employeeDetails.shiftTemplateId && requiresTemplate}
                              >
                                <option value="">{requiresTemplate ? "Elegí un turno" : candidate.expectedSchedule?.blocks.length ? "El turno del día" : "Sin turno"}</option>
                                {templateChoices.map((choice) => (
                                  <option key={choice.id} value={choice.id}>{choice.label}</option>
                                ))}
                              </select>
                            ) : checked ? (
                              <span>{templateLabel(employeeDetails.shiftTemplateId)}</span>
                            ) : (
                              <span className="holiday-work-muted">-</span>
                            )}
                          </td>
                          <td>
                            {checked && (employeeDetails.expectedStartTime || employeeDetails.expectedEndTime) ? (
                              <small className="holiday-work-muted holiday-work-legacy-hours">Horario anterior (informativo): {employeeDetails.expectedStartTime || "?"}–{employeeDetails.expectedEndTime || "?"}</small>
                            ) : null}
                            {notesEditable ? (
                              <input
                                value={employeeDetails.notes}
                                onChange={(event) => updateDetail(candidate.id, { notes: event.target.value })}
                                placeholder={excluded ? "Ej: No trabaja por acuerdo" : "Ej: Convocado por feriado"}
                                maxLength={500}
                                aria-label={`Observación — ${personLabel(candidate)}`}
                              />
                            ) : checked || excluded ? (
                              employeeDetails.notes || <span className="holiday-work-muted">Sin observación</span>
                            ) : (
                              <span className="holiday-work-muted">-</span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </TableShell>
            )}

            {formError ? (
              <div className="rule-form-alert-error" role="alert"><AlertTriangle size={16} /><span>{formError}</span></div>
            ) : null}
            {notice ? <div className="info-note" role="status">{notice}</div> : null}

            <div className="holiday-work-save-bar">
              <small className="rule-scope-help">{convokedByDefault ? "Los marcados deben trabajar ese día con su turno o el que elijas acá. Para que trabaje alguien que descansa, marcalo." : "Sólo los convocados deben trabajar ese día, con el turno del día o el de la convocatoria."} Quien trabaje sin estar convocado cobra igual el valor del feriado si la regla lo alcanza.{(candidates || []).some((candidate) => candidate.excludedByRule) ? " Quien no participa del feriado, según la regla de RRHH, no cobra ese valor aunque lo convoques." : ""}</small>
              <Button variant="primary" onClick={() => void handleSave()} disabled={saving || savedStatus !== "success"}>{saving ? "Guardando..." : "Guardar cambios"}</Button>
            </div>
          </section>
        ) : (
          <p className="holiday-work-muted holiday-work-hint">Elegí un feriado para ver o cargar quiénes deben trabajarlo.</p>
        )}
      </div>
    </Modal>
  );
}
