import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { AlertTriangle, Bell, CalendarDays, CheckCircle2, ClipboardList } from "lucide-react";
import { useAuth } from "../context/AuthContext";
import { employeeApiService } from "../services/api/employeeApiService";
import { ApiError, getUserErrorMessage } from "../services/api/apiClient";
import { noveltyApiService } from "../services/api/noveltyApiService";
import { noveltyTypeApiService } from "../services/api/noveltyTypeApiService";
import { timeEntryApiService } from "../services/api/timeEntryApiService";
import type { Employee, Novelty, TimeEntry, TimeStatus } from "../types";
import type { ApiTimeGridSpecialHourDay, EmployeeTimeGridRow, NoveltyCoverageRow } from "../services/api/employeeApiService";
import type { TimeGridDayOff } from "../services/api/employeeDayOffApiService";
import { DayOffMark, dayOffDescription } from "../components/hours/DayOffMark";
import { formatMultiplier } from "../components/attendance/segmentDisplay";
import type { NoveltyType } from "../types/noveltyType.types";
import { displayLegajo, fullName } from "../utils/employee";
import { currentMonthPeriod, formatPeriodDay, formatPeriodLabel, getMonthDays, getWeekdayAbbr, monthDate } from "../utils/period";
import { formatCompactDurationMinutes, formatDurationMinutes, hoursDecimalToMinutes } from "../utils/hours";
import { formatTimeEntryObservation } from "../utils/userFacingText";
import {
  applyBreakdownToRows,
  applyNormalEntryToRows,
  breakdownEditorMinutes,
  hourConceptLoadModeLabel,
  isManualBreakdownEditable,
  normalWorkedDays,
  revokeBreakdownInRows,
  timeGridRowLabel,
  timeGridRowSubtitle,
  upsertTimeEntry,
} from "../utils/employeeHoursGrid";
import { conceptDayAmount, conceptPeriodAmount, emptyPeriodAccounting, normalDayAmount, workTreatmentDescriptions, workTreatmentLabels } from "../utils/workedTimeAccounting";
import type { NoveltyCoverageItem, PeriodAccounting } from "../types/workedTimeAccounting.types";
import { AccountingStatCards } from "../components/hours/AccountingStatCards";
import { HoursAccountingSummary } from "../components/hours/HoursAccountingSummary";
import { MonthlyHoursTableSections } from "../components/hours/MonthlyHoursTableSections";
import { amountDescription, amountMinutes, realLabel, SettlementTotalCell, SpecialHourDot } from "../components/hours/SettlementAmount";
import { roleLevel } from "../utils/roles";
import { useAsyncAction } from "../utils/useAsyncAction";
import { Modal } from "../components/ui/Modal";
import { Section } from "../components/ui/Section";
import { StatCard } from "../components/ui/StatCard";
import { Button } from "../components/ui/Button";
import { Badge } from "../components/ui/Badge";
import { NoveltyCoverageChipList, NoveltyCoverageResolutionModal, type NoveltyCoverageReviewTarget } from "../components/hours/NoveltyCoverage";
import { NoveltyCoveragePreviewPanel } from "../components/novelties/NoveltyCoveragePreviewPanel";
import { NoveltyLoadFields, NoveltyTypeLoadSummary } from "../components/novelties/NoveltyLoadFields";
import { useNoveltyCoveragePreview } from "../components/novelties/useNoveltyCoveragePreview";
import { adaptNoveltyLoadValues, buildNoveltyCreateInput, buildNoveltyPreviewInput, initialNoveltyLoadValues, noveltyLoadIssues, noveltyLoadLayout, type NoveltyLoadValues } from "../utils/noveltyLoad";
import { missingExitDayState, readHoursProblemContext, type MissingExitDayState } from "../utils/attendanceHoursLink";
import { BASE_HOURS_LIMITS, baseHoursMinutes, baseHoursPayload, manualBreakdownSaveErrorMessage, timeEntrySaveErrorMessage } from "../utils/hoursSave";
import { DAY_DURATION_MAX_MINUTES, formatDurationInput, parseDurationInput } from "../utils/duration";
import { DurationInput } from "../components/ui/DurationInput";
import { ManualBreakdownEvidence } from "../components/hours/ManualBreakdownEvidence";

async function fetchPeriodNovelties(employeeId: string, forPeriod: string) {
  const [noveltiesResult, typesResult] = await Promise.allSettled([
    noveltyApiService.getAll({ employeeId, period: forPeriod }),
    noveltyTypeApiService.getAll(),
  ]);
  return {
    // El listado trae `timeEntryBehavior` por novedad. No se descarta si el
    // catálogo auxiliar falla: los IDs diarios resueltos siguen viniendo de
    // `noveltiesByDay`, sin volver a expandir rangos en el frontend.
    novelties: noveltiesResult.status === "fulfilled" ? noveltiesResult.value : [],
    noveltyTypes: typesResult.status === "fulfilled" ? typesResult.value : [],
  };
}

function missingExitStateText(state: MissingExitDayState) {
  if (state.kind === "none") return "No hay horas cargadas para este día.";
  if (state.kind === "automatic-zero") return "Hay un registro automático de 0 h generado al vencer la jornada. Si la persona trabajó, reemplazalo por las horas reales.";
  const minutes = state.entry.totalMinutes ?? hoursDecimalToMinutes(state.entry.hours);
  return `Ya hay ${formatDurationMinutes(minutes)} registradas para este día. Revisalas antes de modificarlas.`;
}

export function EmployeeHoursPage() {
  const { id } = useParams();
  const { user } = useAuth();
  const [searchParams] = useSearchParams();
  const [employee, setEmployee] = useState<Employee | null>(null);
  const period = searchParams.get("period") || currentMonthPeriod();
  // Llegada desde Asistencia → Problemas de fichada (FALTA_SALIDA): día en
  // foco y regreso validado. Sólo navegación: nada se carga ni se resuelve solo.
  const problemContext = useMemo(() => readHoursProblemContext(searchParams, period), [searchParams, period]);
  const focusDay = problemContext?.day;
  const [requireExplicitHours, setRequireExplicitHours] = useState(false);
  const gridScrollRef = useRef<HTMLDivElement | null>(null);
  const focusDayHeaderRef = useRef<HTMLTableCellElement | null>(null);
  const [selected, setSelected] = useState<{ day: number; conceptId: string }>();
  const [manualSelected, setManualSelected] = useState<{ day: number; conceptId: string; expectedMinutes: number; expectedRevision?: string }>();
  const [manualHours, setManualHours] = useState("");
  const [manualObservation, setManualObservation] = useState("");
  const [manualError, setManualError] = useState("");
  const [hours, setHours] = useState("08:00");
  // true mientras `hours` sea la sugerencia automática de una carga nueva
  // (openCell sin carga persistida) y el usuario no la haya editado.
  const [hoursFromSuggestion, setHoursFromSuggestion] = useState(false);
  const [notes, setNotes] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [noveltyTypes, setNoveltyTypes] = useState<NoveltyType[]>([]);
  const [rows, setRows] = useState<EmployeeTimeGridRow[]>([]);
  const activeTypes = noveltyTypes.filter((item) => item.status === "ACTIVO");
  // Mismo criterio que el backend (assertCanLoad) y que el alta de novedades: RRHH carga cualquiera.
  const loadableTypes = user && roleLevel(user.role) === 1 ? activeTypes : activeTypes.filter((item) => Boolean(user && item.allowedLoadRoles.includes(user.role)));
  const noveltyTypesById = new Map(noveltyTypes.map((item) => [item.id, item]));
  const [noveltyTypeId, setNoveltyTypeId] = useState("");
  // Etapa 8 (NOVELTY_COVERAGE_ENGINE.md §15): mismos campos, validación y
  // payload que el alta de novedades (utils/noveltyLoad.ts).
  const [noveltyValues, setNoveltyValues] = useState<NoveltyLoadValues>(() => initialNoveltyLoadValues(undefined, { fromDate: monthDate(period, 1) }));
  const [showNoveltyIssues, setShowNoveltyIssues] = useState(false);
  const [error, setError] = useState("");
  const [savingStatus, setSavingStatus] = useState<TimeStatus | null>(null);
  const [entries, setEntries] = useState<TimeEntry[]>([]);
  const [periodNovelties, setPeriodNovelties] = useState<Novelty[]>([]);
  const periodNoveltiesById = new Map(periodNovelties.map((item) => [item.id, item]));
  const [attendanceIssues, setAttendanceIssues] = useState(0);
  // Contabilidad del período (docs/decisions/WORKED_TIME_ACCOUNTING_MODEL.md)
  // e indicador de Hora Especial por día: se sincronizan con el mismo refetch
  // (inicial y silencioso) que `entries`/`rows`, nunca se recalculan acá.
  // `syncing` marca la ventana entre un guardado optimista y la llegada de la
  // contabilidad recalculada por el backend.
  const [accounting, setAccounting] = useState<PeriodAccounting>(emptyPeriodAccounting);
  const [specialHoursByDay, setSpecialHoursByDay] = useState<Record<string, ApiTimeGridSpecialHourDay>>({});
  const [noveltyCoverageRows, setNoveltyCoverageRows] = useState<NoveltyCoverageRow[]>([]);
  const [noveltiesByDay, setNoveltiesByDay] = useState<Record<string, NoveltyCoverageItem[]>>({});
  const [coverageReview, setCoverageReview] = useState<NoveltyCoverageReviewTarget | null>(null);
  // Francos activos del período (docs/decisions/EMPLOYEE_DAY_OFF.md §15): la
  // celda de Horas base muestra "Franco" + lo que computa según el backend.
  const [dayOffsByDay, setDayOffsByDay] = useState<Record<string, TimeGridDayOff>>({});
  const [syncing, setSyncing] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const monthDays = getMonthDays(period);

  // Carga inicial (o cambio de legajo/período): la única que muestra el
  // placeholder "Preparando información" — arranca de cero, así que no hay
  // nada útil que mostrar mientras tanto.
  useEffect(() => {
    let cancelled = false;
    async function load() {
      if (!id) return;
      setLoading(true);
      setLoadError("");
      try {
        const grid = await employeeApiService.getTimeGrid(id, period, { includeDetails: false });
        if (cancelled) return;
        setEmployee(grid.employee);
        setEntries(grid.entries);
        setPeriodNovelties([]);
        setNoveltyTypes([]);
        setRows(grid.rows);
        setAttendanceIssues(grid.attendanceIssues);
        setAccounting(grid.accounting);
        setSpecialHoursByDay(grid.specialHoursByDay);
        setDayOffsByDay(grid.dayOffsByDay);
        setNoveltyCoverageRows(grid.noveltyCoverageRows);
        setNoveltiesByDay(grid.noveltiesByDay);
        setLoading(false);

        fetchPeriodNovelties(id, period).then(({ novelties, noveltyTypes: apiNoveltyTypes }) => {
          if (cancelled) return;
          setPeriodNovelties(novelties);
          setNoveltyTypes(apiNoveltyTypes);
        }).catch(() => {
          if (!cancelled) {
            setPeriodNovelties([]);
            setNoveltyTypes([]);
          }
        });
      } catch (loadError) {
        if (cancelled) return;
        setEmployee(null);
        setEntries([]);
        setPeriodNovelties([]);
        setNoveltyTypes([]);
        setRows([]);
        setAttendanceIssues(0);
        setAccounting(emptyPeriodAccounting());
        setSpecialHoursByDay({});
        setDayOffsByDay({});
        setNoveltyCoverageRows([]);
        setNoveltiesByDay({});
        setLoadError("No pudimos cargar la grilla horaria. Verificá el legajo e intentá nuevamente.");
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    load();
    return () => {
      cancelled = true;
    };
  }, [id, period]);

  // Etapa 6L.4: re-sincronización silenciosa en segundo plano después de
  // guardar (Hora normal o desglose manual). save()/saveManualBreakdown() ya
  // actualizan `entries`/`rows` de forma optimista apenas el guardado
  // responde, así que esto no vuelve a mostrar "Preparando información" ni
  // bloquea la pantalla — sólo corrige en silencio cualquier diferencia
  // (p. ej. novedades asociadas, problemas de fichada) sin que la grilla
  // parpadee. Se salta la primera corrida porque la carga inicial de arriba
  // ya cubre el mount.
  //
  // Etapa 14I.11: el guard original (`useRef(false)` que se pone en `true`
  // en su primera ejecución) no es robusto a StrictMode en desarrollo — el
  // doble-invoke de efectos vuelve a ejecutar este mismo efecto con el
  // MISMO `refresh` inicial, pero el ref ya había quedado en `true` tras la
  // primera pasada, así que la segunda pasada ya no entraba a la rama de
  // skip y disparaba un fetch real de más (confirmado con el journey de
  // Gestión Horaria: `GET /employees/:id/time-grid` medía x3 en vez de x2 al
  // abrir "Carga de horas" de un empleado — ver docs/decisions/
  // TIME_GRID_DUPLICATE_REQUESTS_DIAGNOSTIC_14I11.md). Se reemplaza por
  // comparar contra el último `refresh` efectivamente sincronizado: sigue
  // sin disparar nada mientras `refresh` no cambie de verdad (cualquier
  // cantidad de invocaciones del efecto con el mismo valor, StrictMode
  // incluido), y dispara exactamente una vez por cada `refresh` nuevo real
  // — mismo comportamiento observable para el caso real (guardar horas),
  // sin el falso positivo de StrictMode.
  const lastSyncedRefresh = useRef(refresh);
  useEffect(() => {
    if (lastSyncedRefresh.current === refresh) return;
    lastSyncedRefresh.current = refresh;
    if (!id) return;
    let cancelled = false;
    employeeApiService.getTimeGrid(id, period, { includeDetails: false }).then((grid) => {
      if (cancelled) return;
      setEmployee(grid.employee);
      setEntries(grid.entries);
      setRows(grid.rows);
      setAttendanceIssues(grid.attendanceIssues);
      setAccounting(grid.accounting);
      setSpecialHoursByDay(grid.specialHoursByDay);
      setDayOffsByDay(grid.dayOffsByDay);
      setNoveltyCoverageRows(grid.noveltyCoverageRows);
      setNoveltiesByDay(grid.noveltiesByDay);
    }).catch(() => {
      // Re-sincronización silenciosa: si falla, se conserva el último estado
      // local ya actualizado de forma optimista.
    }).finally(() => {
      if (!cancelled) setSyncing(false);
    });
    fetchPeriodNovelties(id, period).then(({ novelties, noveltyTypes: apiNoveltyTypes }) => {
      if (cancelled) return;
      setPeriodNovelties(novelties);
      setNoveltyTypes(apiNoveltyTypes);
    }).catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [refresh]);

  // Lleva el día en foco al centro de la grilla (sólo scroll horizontal del
  // contenedor: la página no salta y el aviso de contexto queda visible).
  useEffect(() => {
    if (loading || !focusDay) return;
    const container = gridScrollRef.current;
    const header = focusDayHeaderRef.current;
    if (!container || !header) return;
    const stickyWidth = container.querySelector("thead th")?.getBoundingClientRect().width ?? 0;
    const headerRect = header.getBoundingClientRect();
    const offset = headerRect.left - container.getBoundingClientRect().left + container.scrollLeft;
    const visible = Math.max(container.clientWidth - stickyWidth, headerRect.width);
    container.scrollLeft = Math.max(0, offset - stickyWidth - (visible - headerRect.width) / 2);
  }, [loading, focusDay]);

  const selectedType = activeTypes.find((item) => item.id === noveltyTypeId);
  const coverageForDay = (day: number) => noveltiesByDay[String(day)] ?? [];
  const entryFor = (day: number, conceptId: string, conceptName: string) =>
    entries.find((entry) => entry.day === day && (entry.conceptId === conceptId || entry.type === conceptName));
  const isBlocked = (day: number) => coverageForDay(day).some((item) =>
    periodNoveltiesById.get(item.noveltyId)?.timeEntryBehavior === "BLOQUEA_NUEVA_CARGA" ||
    noveltyTypesById.get(item.noveltyTypeId)?.rules.timeEntryBehavior === "BLOQUEA_NUEVA_CARGA",
  );
  const openCell = (day: number, conceptId: string, conceptName: string, entry?: TimeEntry) => {
    const date = monthDate(period, day);
    setSelected({ day, conceptId });
    setHours(
      formatDurationInput(
        entry
          ? entry.totalMinutes ?? hoursDecimalToMinutes(entry.hours)
          : isBlocked(day) && conceptName === "Hora normal"
            ? 0
            : conceptName === "Hora normal"
              ? 480
              : 60,
      ),
    );
    setHoursFromSuggestion(entry?.hours == null);
    // Problema de fichada (FALTA_SALIDA): sin sugerencia — ni las 8 h de una
    // carga nueva ni el 0 del registro automático del vencimiento. Una carga
    // existente de una persona muestra su valor real (dato persistido).
    const fromProblem = Boolean(problemContext && day === problemContext.day);
    setRequireExplicitHours(fromProblem);
    const problemDayState = problemContext && fromProblem ? missingExitDayState(entry, problemContext.shiftId) : undefined;
    if (problemDayState && problemDayState.kind !== "loaded") {
      setHours("");
      setHoursFromSuggestion(false);
    }
    // La observación del registro automático («0 h — Falta registrar la
    // salida…») describe al vencimiento, no a las horas reales: no se arrastra
    // a la corrección. Una observación de una persona se conserva.
    setNotes(problemDayState?.kind === "automatic-zero" ? "" : formatTimeEntryObservation(entry?.notes));
    setNoveltyTypeId("");
    setNoveltyValues(initialNoveltyLoadValues(undefined, { fromDate: date }));
    setShowNoveltyIssues(false);
    setError("");
  };
  const selectedRow = selected ? rows.find((row) => row.concept.id === selected.conceptId) : undefined;
  const selectedConceptName = selectedRow?.concept.name ?? "Hora normal";
  const selectedEntry = selectedRow && selected ? entryFor(selected.day, selectedRow.concept.id, selectedRow.concept.name) : undefined;
  const selectedConceptNovelties = selected ? coverageForDay(selected.day) : [];
  const selectedLocked = selectedEntry ? !timeEntryApiService.canEdit(selectedEntry) : false;
  // Etapa 11B: multiplicador de Hora Especial del día que se está editando —
  // aplica igual sea la fila de Hora normal o un concepto adicional (11A.1).
  const selectedDaySpecialHour = selected ? specialHoursByDay[String(selected.day)] : undefined;
  const selectedDayAccounting = selected ? accounting.days[String(selected.day)] : undefined;
  const selectedDayOff = selected && selectedRow?.role === "NORMAL_BASE" ? dayOffsByDay[String(selected.day)] : undefined;
  const manualRow = manualSelected ? rows.find((row) => row.concept.id === manualSelected.conceptId) : undefined;
  const manualDaySpecialHour = manualSelected ? specialHoursByDay[String(manualSelected.day)] : undefined;
  // Lo que se liquida de ESE concepto ese día (backend), para la nota de Hora Especial del modal.
  const manualAmount = manualSelected && manualRow
    ? conceptDayAmount(accounting, manualSelected.day, manualRow.concept.id, manualRow.minutesByDay[String(manualSelected.day)] ?? 0)
    : undefined;
  const [manualStale, setManualStale] = useState(false);
  const manualRevisionChanged = manualSelected?.expectedRevision !== manualRow?.editRevisionByDay?.[String(manualSelected?.day)];
  const manualRequiresReopen = manualStale || manualRevisionChanged;
  function handleManualMutationError(error: unknown) {
    setManualError(manualBreakdownSaveErrorMessage(error));
    if (error instanceof ApiError && error.code === "MANUAL_BREAKDOWN_STALE") {
      setManualStale(true);
      setSyncing(true);
      setRefresh((value) => value + 1);
    }
  }
  const { isRunning: isSavingManual, run: saveManualBreakdown } = useAsyncAction(async () => {
    if (!id || !manualSelected || !manualRow || !isManualBreakdownEditable(manualRow) || manualRequiresReopen) return;
    const parsed = parseDurationInput(manualHours, BASE_HOURS_LIMITS);
    if (parsed.kind === "empty") return setManualError("Ingresá la cantidad (HH:MM). Para registrar cero, escribí 00:00.");
    if (parsed.kind === "invalid") return setManualError(parsed.message);
    const minutes = parsed.minutes;
    try {
      const input = { date: monthDate(period, manualSelected.day), hourConceptId: manualRow.concept.id };
      await employeeApiService.saveManualHourConceptBreakdown(id, {
        ...input,
        minutes,
        observation: manualObservation || null,
        expectedMinutes: manualSelected.expectedMinutes,
        expectedRevision: manualSelected.expectedRevision,
      });
      // Etapa 6L.4: actualización local inmediata de la celda — los valores
      // calculados (Horas normales, total, equivalencia) quedan atenuados
      // hasta que el refetch trae la contabilidad del backend.
      setRows((prevRows) => applyBreakdownToRows(prevRows, manualRow.concept.id, manualSelected.day, minutes));
      setManualSelected(undefined);
      setSyncing(true);
      setRefresh((value) => value + 1);
    } catch (saveError) {
      handleManualMutationError(saveError);
    }
  });
  // Volver al cálculo automático (acción separada y auditada en el backend):
  // quita la corrección y el día vuelve a computar lo que calcula el sistema.
  const { isRunning: isRevokingManual, run: revokeManualBreakdown } = useAsyncAction(async () => {
    if (!id || !manualSelected || !manualRow || !isManualBreakdownEditable(manualRow) || manualRequiresReopen) return;
    try {
      await employeeApiService.revokeManualHourConceptBreakdown(id, {
        date: monthDate(period, manualSelected.day),
        hourConceptId: manualRow.concept.id,
        observation: manualObservation || null,
        expectedRevision: manualSelected.expectedRevision,
      });
      setRows((prevRows) => revokeBreakdownInRows(prevRows, manualRow.concept.id, manualSelected.day));
      setManualSelected(undefined);
      setSyncing(true);
      setRefresh((value) => value + 1);
    } catch (revokeError) {
      handleManualMutationError(revokeError);
    }
  });
  const manualDayKey = manualSelected ? String(manualSelected.day) : "";
  const manualHasCorrection = Boolean(manualRow && manualDayKey in manualRow.manualMinutesByDay);
  const manualAutomaticMinutes = manualRow ? manualRow.automaticMinutesByDay[manualDayKey] ?? 0 : 0;
  const manualCorrectionMinutes = manualRow && manualHasCorrection ? manualRow.manualMinutesByDay[manualDayKey]! : null;
  const manualAccumulatedMinutes = manualRow ? manualRow.accumulatedMinutesByDay[manualDayKey] ?? 0 : 0;
  const noveltyIssues = selectedType ? noveltyLoadIssues(selectedType, noveltyValues, 1) : [];
  const noveltyPreviewInput = useMemo(() => (selected && id ? buildNoveltyPreviewInput(selectedType, noveltyValues, [id]) : null), [selected, id, selectedType, noveltyValues]);
  const noveltyPreview = useNoveltyCoveragePreview(noveltyPreviewInput);
  const { isRunning: isSaving, run: save } = useAsyncAction(async (status: TimeStatus) => {
    if (!selected || !employee) return;
    if (!user || !id) return;
    if (selectedRow?.role !== "NORMAL_BASE") return;
    if (selectedLocked) {
      return setError(
        "La carga ya fue aprobada. Para modificarla primero hay que reabrirla.",
      );
    }
    const baseMinutes = baseHoursMinutes(hours);
    if ("error" in baseMinutes) {
      return setError(requireExplicitHours && !hours.trim() ? "Ingresá las horas reales trabajadas ese día (HH:MM)." : baseMinutes.error);
    }
    if (noveltyIssues.length) {
      setShowNoveltyIssues(true);
      return setError("Faltan datos de la novedad. Revisá los campos marcados.");
    }
    const concept = selectedRow?.concept;
    const payload = baseHoursPayload({ employeeId: id!, period, day: selected.day, conceptId: concept?.id, conceptName: selectedConceptName, minutes: baseMinutes.minutes, notes, status });
    let savedEntry: TimeEntry | undefined;
    setSavingStatus(status);
    try {
      try {
        savedEntry = await timeEntryApiService.save(payload, { knownExistingId: selectedEntry?.id ?? null });
      } catch (saveError) {
        return setError(timeEntrySaveErrorMessage(saveError));
      }
      if (!savedEntry) {
        return setError(
          "La carga no se pudo guardar porque el registro esta bloqueado para edicion.",
        );
      }
      // Etapa 6L.4: actualización local inmediata de la celda y el total —
      // no depende de esperar el refetch en segundo plano (que igual se
      // dispara más abajo como red de seguridad, sin bloquear la pantalla).
      setEntries((prevEntries) => upsertTimeEntry(prevEntries, savedEntry!));
      setRows((prevRows) => applyNormalEntryToRows(prevRows, savedEntry!));
      if (selectedType) {
        const noveltyInput = buildNoveltyCreateInput(selectedType, noveltyValues, [id], { targetHourConceptId: concept?.id || null });
        try {
          // Con documento, un único pedido: novedad y documento quedan juntos o no queda ninguno.
          if (noveltyValues.file) await noveltyApiService.createWithDocument(noveltyInput, noveltyValues.file, noveltyValues.observation.trim() || null);
          else await noveltyApiService.create(noveltyInput);
        } catch (noveltyError) {
          return setError(`La hora se guardó, pero la novedad no: ${getUserErrorMessage(noveltyError, "revisá el tipo seleccionado e intentá nuevamente.")}`);
        }
      }
      setSyncing(true);
      setRefresh((value) => value + 1);
      setSelected(undefined);
    } finally {
      setSavingStatus(null);
    }
  });

  if (loading) {
    return (
      <Section title="Carga de horas" subtitle="Cargando información">
        <div className="empty">Preparando grilla horaria...</div>
      </Section>
    );
  }

  if (loadError || !employee) {
    return (
      <Section title="Carga de horas" subtitle="No pudimos obtener la información del legajo">
        <div className="empty">{loadError || "Legajo no encontrado."}</div>
      </Section>
    );
  }
  const daysWithNormalHours = normalWorkedDays(rows);
  const exportableNovelties = periodNovelties.filter(
    (novelty) =>
      novelty.status !== "Rechazado" &&
      (novelty.exportsToFinnegans || novelty.finnegansCode),
  ).length;
  const entriesWithNovelties = entries.filter((entry) => coverageForDay(entry.day).length > 0).length;
  const coverageReviewDays = accounting.novelty?.reviewDays ?? 0;
  // Sólo incidencias operativas reales: fichadas con problemas y días de
  // cobertura de novedades por revisar (ya no hay estados de aprobación).
  const actionableCount = attendanceIssues + coverageReviewDays;
  const periodState = actionableCount > 0
    ? { label: "Con pendientes", tone: "warning" as const }
    : entries.length
        ? { label: "Sin pendientes", tone: "success" as const }
        : { label: "Sin cargas", tone: "neutral" as const };

  const baseRow = rows.find((row) => row.role === "NORMAL_BASE");
  const focusDayState = problemContext && baseRow
    ? missingExitDayState(entryFor(problemContext.day, baseRow.concept.id, baseRow.concept.name), problemContext.shiftId)
    : undefined;
  const selectedProblemState = problemContext && requireExplicitHours ? missingExitDayState(selectedEntry, problemContext.shiftId) : undefined;

  return (
    <>
      <div className="detail-hero compact">
        {problemContext?.returnTo ? (
          <Link to={problemContext.returnTo} className="back-link">
            ← Volver al problema de fichada
          </Link>
        ) : (
          <Link to={`/horas?period=${period}`} className="back-link">
            ← Volver a carga de horas
          </Link>
        )}
        <div>
          <div className="avatar">
            {employee.firstName[0]}
            {employee.lastName[0]}
          </div>
          <div>
            <p className="eyebrow">
              {formatPeriodLabel(period)} · LEGAJO {displayLegajo(employee)}
            </p>
            <h1>
              {employee.firstName} {employee.lastName}
            </h1>
            <p>
              {[employee.company, employee.costCenter, employee.position].filter(Boolean).join(" · ")}
            </p>
          </div>
        </div>
        <div className="hero-actions">
          <Badge tone={periodState.tone}>{periodState.label}</Badge>
        </div>
      </div>

      {problemContext ? (
        <div className="novelty-review-banner hours-problem-banner" role="status">
          <AlertTriangle size={18} aria-hidden="true" />
          <div>
            <b>Problema de fichada · Falta registrar la salida · {formatPeriodDay(period, problemContext.day)}</b>
            {focusDayState ? <span>{missingExitStateText(focusDayState)}</span> : null}
            <span>No se registra ninguna fichada de salida. Cargar horas no resuelve el problema: después resolvelo en Asistencia.</span>
          </div>
          <div className="hours-problem-banner-actions">
            {baseRow && focusDayState ? (
              <Button variant="primary" onClick={() => openCell(problemContext.day, baseRow.concept.id, baseRow.concept.name, focusDayState.kind === "none" ? undefined : focusDayState.entry)}>
                Cargar horas del {`${String(problemContext.day).padStart(2, "0")}/${period.slice(5, 7)}`}
              </Button>
            ) : null}
            {problemContext.returnTo ? <Link className="table-link" to={problemContext.returnTo}>Volver al problema</Link> : null}
          </div>
        </div>
      ) : null}

      <div className={accounting.hasSpecialMultiplier ? "stat-grid employee-hours-kpis" : "stat-grid three employee-hours-kpis"}>
        <AccountingStatCards accounting={accounting} />
        <StatCard
          label="Dias con carga"
          value={daysWithNormalHours}
          icon={CalendarDays}
          tone="blue"
        />
        <StatCard
          label="Novedades Finnegans"
          value={exportableNovelties}
          icon={Bell}
          tone="purple"
        />
      </div>

      <Section
        title="Estado del período"
        subtitle="Resumen de cargas que requieren seguimiento para este legajo."
        action={actionableCount > 0 ? <Badge tone="warning">{actionableCount} {actionableCount === 1 ? "incidencia" : "incidencias"}</Badge> : <Badge tone="success">Al día</Badge>}
        className="employee-hours-status"
      >
        <div className="employee-hours-status-grid">
          <div className="employee-hours-status-item success"><CheckCircle2 size={18} /><b>{entries.length}</b><span>Cargas registradas</span></div>
          <div className="employee-hours-status-item warning"><ClipboardList size={18} /><b>{coverageReviewDays}</b><span>Días de novedad por revisar</span></div>
          <div className="employee-hours-status-item purple"><Bell size={18} /><b>{entriesWithNovelties}</b><span>Cargas con novedades</span></div>
          <Link className="employee-hours-status-item orange" to="/asistencia"><AlertTriangle size={18} /><b>{attendanceIssues}</b><span>Problemas de fichada</span></Link>
        </div>
        {coverageReviewDays > 0 ? <div className="novelty-review-banner" role="status"><AlertTriangle size={18} /><div><b>{coverageReviewDays} día(s) con cobertura por revisar</b><span>{accounting.novelty.reviewDates.map((date) => formatPeriodDay(period, Number(date.slice(-2)))).join(" · ")}</span></div></div> : null}
      </Section>

      <Section
        title="Composición del período"
        subtitle="Cuánto se trabajó realmente y cómo se compone para liquidación. Las horas dentro de la jornada no se vuelven a sumar al total."
        className="employee-hours-composition"
      >
        <HoursAccountingSummary accounting={accounting} concepts={rows.map((row) => row.concept)} syncing={syncing} />
      </Section>

      <Section
        title="Grilla mensual por concepto"
        subtitle={`Horas base registradas, su distribución dentro de la jornada y las horas adicionales fuera de la fichada (${formatPeriodLabel(period)}). Los conceptos automáticos se calculan por sistema.`}
      >
        <div ref={gridScrollRef} className="hours-grid monthly-concept-grid" tabIndex={0} aria-label="Grilla mensual por concepto; desplazamiento horizontal disponible">
          <table className="monthly-concept-table">
            <thead>
              <tr>
                <th>Concepto</th>
                {monthDays.map((day) => (
                  day === focusDay ? (
                    <th key={day} ref={focusDayHeaderRef} className="is-focus-day" title="Día del problema de fichada">{getWeekdayAbbr(period, day)} {day}<span className="sr-only"> (día del problema de fichada)</span></th>
                  ) : (
                    <th key={day}>{getWeekdayAbbr(period, day)} {day}</th>
                  )
                ))}
                <th>Total</th>
              </tr>
            </thead>
            <MonthlyHoursTableSections
              rows={rows}
              accounting={accounting}
              monthDays={monthDays}
              syncing={syncing}
              specialHoursByDay={specialHoursByDay}
              noveltyCoverageRows={noveltyCoverageRows}
              noveltiesByDay={noveltiesByDay}
              onReviewNovelty={(item, day) => setCoverageReview({ item, date: monthDate(period, day), employeeId: id, period, workedMinutes: accounting.days[String(day)]?.totalWorkedMinutes ?? 0, computableMinutes: accounting.days[String(day)]?.computableMinutes })}
              renderRow={(row) => {
                const label = timeGridRowLabel(row);
                return (
                <tr key={row.concept.id} className={row.role === "NORMAL_BASE" ? "hours-base-row" : undefined}>
                  <td>
                    <b>{label}</b>
                    <span className="table-sub" title={timeGridRowSubtitle(row)}>{timeGridRowSubtitle(row)}</span>
                  </td>
                  {monthDays.map((day) => {
                    const entry = row.role === "NORMAL_BASE" ? entryFor(day, row.concept.id, row.concept.name) : undefined;
                    // Franco: la celda dice "Franco" + lo que computa (backend);
                    // abrirla sigue siendo el flujo de corrección que reconoce horas.
                    const dayOff = row.role === "NORMAL_BASE" ? dayOffsByDay[String(day)] : undefined;
                    const countedBaseMinutes = row.minutesByDay[String(day)] ?? 0;
                    const breakdownMinutes = row.minutesByDay[String(day)] ?? 0;
                    // Corrección manual en 0 (MANUAL_BREAKDOWN_PRECEDENCE.md): es un
                    // valor explícito, distinto de una celda sin carga.
                    const explicitZero = row.role === "ADDITIONAL" && breakdownMinutes === 0 && String(day) in row.manualMinutesByDay;
                    const daySpecialHour = specialHoursByDay[String(day)];
                    // Conceptos: la celda muestra lo que se liquida ese día
                    // (backend), con el real en el indicador; editar sigue
                    // trabajando en horas reales. Horas base: siempre tiempo
                    // real registrado.
                    const amount = row.role === "NORMAL_BASE" ? null : conceptDayAmount(accounting, day, row.concept.id, breakdownMinutes);
                    const cellClass = [
                      "hour-cell",
                      dayOff ? "day-off" : entry || breakdownMinutes || explicitZero ? "filled" : "",
                      row.role === "NORMAL_BASE" && isBlocked(day) ? "blocked" : "",
                      amount?.pending ? "is-syncing" : "",
                    ]
                      .filter(Boolean)
                      .join(" ");
                    // Horas base es tiempo real registrado: sin indicador de Hora Especial.
                    const specialHourDot = amount && breakdownMinutes ? <SpecialHourDot amount={amount} ruleNames={daySpecialHour?.ruleNames} /> : null;
                    const minutes = entry ? entry.totalMinutes ?? hoursDecimalToMinutes(entry.hours) : amount ? amountMinutes(amount) : breakdownMinutes;
                    const compactDuration = formatCompactDurationMinutes(minutes);
                    const fullDuration = amount ? amountDescription(amount, daySpecialHour?.ruleNames) : formatDurationMinutes(minutes);
                    return (
                      <td key={`${row.concept.id}-${day}`} className={day === focusDay ? "is-focus-day" : undefined}>
                        {row.role === "NORMAL_BASE" ? (
                          <button
                            className={cellClass}
                            title={dayOff ? dayOffDescription(dayOff, countedBaseMinutes) : entry || isBlocked(day) ? fullDuration : "Agregar horas"}
                            aria-label={`${label}, día ${day}: ${dayOff ? dayOffDescription(dayOff, countedBaseMinutes) : entry || isBlocked(day) ? fullDuration : "agregar horas"}`}
                            onClick={() => openCell(day, row.concept.id, row.concept.name, entry)}
                          >
                            {dayOff ? <DayOffMark countedMinutes={countedBaseMinutes} /> : <span>{entry ? compactDuration : isBlocked(day) ? "0m" : "+"}</span>}
                            {specialHourDot}
                          </button>
                        ) : isManualBreakdownEditable(row) ? (
                          <button
                            className={cellClass}
                            title={`${breakdownMinutes || explicitZero ? `${fullDuration} · ` : ""}${timeGridRowSubtitle(row)} · editar`}
                            aria-label={`${label}, día ${day}: ${breakdownMinutes || explicitZero ? fullDuration : "agregar horas"}`}
                            onClick={() => {
                              setManualSelected({
                                day,
                                conceptId: row.concept.id,
                                expectedMinutes: breakdownMinutes,
                                expectedRevision: row.editRevisionByDay?.[String(day)],
                              });
                              setManualStale(false);
                              setManualHours(formatDurationInput(breakdownEditorMinutes(row, day)));
                              setManualObservation("");
                              setManualError("");
                            }}
                          >
                            {breakdownMinutes || explicitZero ? compactDuration : "+"}
                            {specialHourDot}
                          </button>
                        ) : (
                          <span className={cellClass} title={`${breakdownMinutes || explicitZero ? `${fullDuration} · ` : ""}${timeGridRowSubtitle(row)} · solo lectura`} aria-label={`${label}, día ${day}: ${breakdownMinutes || explicitZero ? fullDuration : "sin horas"}`}>
                            {breakdownMinutes || explicitZero ? compactDuration : "—"}
                            {specialHourDot}
                          </span>
                        )}
                      </td>
                    );
                  })}
                  {row.role === "NORMAL_BASE" ? (
                    <td>
                      <b title={formatDurationMinutes(row.totalMinutes)}>{formatCompactDurationMinutes(row.totalMinutes)}</b>
                    </td>
                  ) : (
                    <SettlementTotalCell amount={conceptPeriodAmount(accounting, row.concept.id, row.totalMinutes)} />
                  )}
                </tr>
                );
              }}
            />
          </table>
        </div>
      </Section>

      {manualSelected && manualRow ? (
        <Modal
          title={`Cargar ${manualRow.concept.name} · ${formatPeriodDay(period, manualSelected.day)}`}
          close={() => setManualSelected(undefined)}
        >
          <div className="form-stack time-entry-modal-stack">
            {manualRow.concept.workTreatment ? (
              <div className="info-note compact">
                <b>{workTreatmentLabels[manualRow.concept.workTreatment]} · {hourConceptLoadModeLabel(manualRow.concept.loadMode)}</b>
                <p>
                  {workTreatmentDescriptions[manualRow.concept.workTreatment]}
                  {manualRow.concept.workTreatment === "WITHIN_BASE" ? " Reduce las horas normales de ese día y requiere horas base registradas." : ""}
                </p>
              </div>
            ) : null}
            {manualDaySpecialHour ? (
              <div className="info-note compact special-hour">
                <b>Hora especial aplicada · Multiplicador {formatMultiplier(manualDaySpecialHour.multiplier)}{manualDaySpecialHour.ruleNames.length ? `: ${manualDaySpecialHour.ruleNames.join(", ")}` : ""}</b>
                <p>
                  {manualAmount && manualAmount.realMinutes
                    ? `${manualRow.concept.name} ese día: ${realLabel(manualAmount.realMinutes)} → ${formatDurationMinutes(manualAmount.settlementMinutes)} para liquidación.`
                    : `Las horas de ${manualRow.concept.name} que cargues ese día se liquidan con este multiplicador.`}
                  {manualDaySpecialHour.conflict ? " · Hay más de una regla en conflicto — se aplicó la de mayor prioridad." : ""}
                </p>
              </div>
            ) : null}
            <div className="form-grid">
              <label>
                Fecha
                <input value={formatPeriodDay(period, manualSelected.day)} disabled />
              </label>
              <DurationInput
                label="Cantidad de horas"
                value={manualHours}
                onChange={(next) => { setManualHours(next); setManualError(""); }}
                maxMinutes={DAY_DURATION_MAX_MINUTES}
                autoFocus
              />
              <label className="form-wide">
                Observaciones
                <textarea spellCheck lang="es-AR" value={manualObservation} onChange={(event) => setManualObservation(event.target.value)} />
              </label>
            </div>
            <ManualBreakdownEvidence
              loadMode={manualRow.concept.loadMode}
              correctionMinutes={manualCorrectionMinutes}
              automaticMinutes={manualAutomaticMinutes}
              accumulatedMinutes={manualAccumulatedMinutes}
            />
            {manualRequiresReopen || manualError ? (
              <p className="error" role="alert">{manualRequiresReopen ? "Los datos del día cambiaron mientras editabas. Cerrá el editor y volvé a abrir la celda para revisar los valores vigentes." : manualError}</p>
            ) : null}
            <div className="form-actions">
              {manualHasCorrection ? (
                <Button variant="subtle" className="form-actions-start" onClick={revokeManualBreakdown} disabled={isSavingManual || isRevokingManual || manualRequiresReopen}>
                  {isRevokingManual ? "Restaurando..." : manualRow.concept.loadMode === "MANUAL" ? "Quitar carga" : "Volver al cálculo automático"}
                </Button>
              ) : null}
              <Button variant="subtle" onClick={() => setManualSelected(undefined)}>Cancelar</Button>
              <Button variant="primary" onClick={saveManualBreakdown} disabled={isSavingManual || isRevokingManual || manualRequiresReopen}>
                {isSavingManual ? "Guardando..." : "Guardar carga"}
              </Button>
            </div>
          </div>
        </Modal>
      ) : null}

      {selected ? (
        <Modal
          title={`Cargar ${selectedRow ? timeGridRowLabel(selectedRow) : "Horas base"} · ${formatPeriodDay(period, selected.day)}`}
          close={() => setSelected(undefined)}
        >
          <div className="form-stack time-entry-modal-layout">
            <div className="time-entry-modal-summary">
              <div className="context-hour-card">
              <div>
                <b>{selectedRow ? timeGridRowLabel(selectedRow) : "Horas base"}</b>
                <span>
                  {fullName(employee)} · {monthDate(period, selected.day)}
                </span>
              </div>
              <Badge tone="neutral">
                {selectedConceptNovelties.length
                  ? `${selectedConceptNovelties.length} novedad(es)`
                  : "Sin novedad cargada"}
              </Badge>
              </div>

              {selectedDaySpecialHour ? (
                <div className="info-note compact special-hour">
                <b>Hora especial aplicada · Multiplicador {formatMultiplier(selectedDaySpecialHour.multiplier)}{selectedDaySpecialHour.ruleNames.length ? `: ${selectedDaySpecialHour.ruleNames.join(", ")}` : ""}</b>
                <p>
                  Las horas registradas no cambian.
                  {selectedDayAccounting
                    ? ` Horas normales ese día: ${realLabel(normalDayAmount(selectedDayAccounting).realMinutes)} → ${formatDurationMinutes(normalDayAmount(selectedDayAccounting).settlementMinutes)} para liquidación (total trabajado ${formatDurationMinutes(selectedDayAccounting.totalWorkedMinutes)}).`
                    : ""}
                  {selectedDaySpecialHour.conflict ? " · Hay más de una regla en conflicto — se aplicó la de mayor prioridad." : ""}
                </p>
                </div>
              ) : null}
            </div>
            {selectedDayOff?.source === "ROTATION" || selectedDayOff?.source === "INDIVIDUAL" ? (
              <div className="info-note compact day-off">
                <b>{selectedDayOff.source === "ROTATION" ? "Franco: descanso de su rotación" : "Franco individual asignado"}</b>
                <p>
                  Si registró actividad, las horas trabajadas computan normalmente; no requieren reconocimiento. La carga y corrección manual siguen las reglas de siempre.
                  {selectedDayOff.notes ? ` Observación: ${selectedDayOff.notes}` : ""}
                </p>
              </div>
            ) : selectedDayOff ? (
              <div className="info-note compact day-off">
                <b>Franco asignado este día</b>
                <p>
                  No debía trabajar: las horas que registra el fichador no computan.
                  {selectedDayOff.activityShifts > 0 ? ` Actividad registrada: ${selectedDayOff.activityMinutes > 0 ? formatDurationMinutes(selectedDayOff.activityMinutes) : "jornada abierta"}.` : ""}
                  {" "}Si corresponde reconocer horas, cargalas o corregilas acá con un motivo: lo que guardes computa y el franco se mantiene.
                </p>
              </div>
            ) : null}
            {selectedProblemState ? (
              <div className="info-note compact hours-problem-note">
                <b>Problema de fichada · Falta registrar la salida</b>
                <p>
                  {selectedProblemState.kind === "automatic-zero"
                    ? "Este día tiene un registro automático de 0 h generado al vencer la jornada: lo que guardes corrige ese mismo registro."
                    : selectedProblemState.kind === "loaded"
                      ? "Este día ya tiene horas registradas: revisalas antes de modificarlas."
                      : "Ingresá las horas reales trabajadas ese día, si corresponde."}
                  {" "}No se registra ninguna fichada de salida y el problema sigue pendiente hasta que lo resuelvas en Asistencia.
                </p>
              </div>
            ) : null}
            {selectedLocked ? (
              <div className="info-note compact">
                <b>Período cerrado</b>
                <p>Esta carga pertenece a un período cerrado. Reabrilo desde Cierres mensuales para modificarla.</p>
              </div>
            ) : null}

            <div className="time-entry-modal-content">
            <div className="form-grid time-entry-fields">
              <label>
                Fecha
                <input value={formatPeriodDay(period, selected.day)} disabled />
              </label>
              <DurationInput
                className="time-entry-hours-field"
                label="Cantidad de horas"
                value={hours}
                required={requireExplicitHours}
                disabled={selectedLocked}
                maxMinutes={DAY_DURATION_MAX_MINUTES}
                onChange={(next) => {
                  setHours(next);
                  setHoursFromSuggestion(false);
                }}
              />
              <label className="form-wide">
                Observaciones
                <textarea
                  spellCheck
                  lang="es-AR"
                  value={notes}
                  disabled={selectedLocked}
                  onChange={(event) => setNotes(event.target.value)}
                />
              </label>
            </div>

            <div className="context-novelty-card">
              <div>
                <b>Novedad asociada a esta hora</b>
                <span>
                  Opcional. Si cargas una novedad aca, queda marcada solo en esta fila de la
                  grilla.
                </span>
              </div>
              <div className="form-grid">
                <label>
                  Tipo de novedad
                  <select
                    value={noveltyTypeId}
                    disabled={selectedLocked}
                    onChange={(event) => {
                      const next = loadableTypes.find((item) => item.id === event.target.value);
                      // Las horas manuales y la cobertura de la novedad son
                      // cosas separadas: la cobertura sale sólo de la
                      // configuración del Tipo. Al pasar de "Sin novedad" a una
                      // novedad, sólo se descarta la sugerencia automática de
                      // una carga nueva (el campo queda en 0). Nunca se pisan
                      // horas de una carga persistida ni horas editadas por el
                      // usuario. Cambiar de novedad o volver a "Sin novedad"
                      // no toca el campo (no se restaura la sugerencia).
                      if (!noveltyTypeId && next && hoursFromSuggestion) {
                        setHours("00:00");
                        setHoursFromSuggestion(false);
                      }
                      setNoveltyTypeId(event.target.value);
                      if (next) setNoveltyValues((current) => adaptNoveltyLoadValues(current, next));
                      setShowNoveltyIssues(false);
                      setError("");
                    }}
                  >
                    <option value="">Sin novedad</option>
                    {loadableTypes.map((item) => (
                      <option key={item.id} value={item.id}>
                        {item.name}
                      </option>
                    ))}
                  </select>
                </label>
              </div>

              {selectedType ? <>
                <NoveltyTypeLoadSummary type={selectedType} />
                <NoveltyLoadFields type={selectedType} values={noveltyValues} onChange={setNoveltyValues} issues={showNoveltyIssues ? noveltyIssues : undefined} disabled={selectedLocked} />
                <NoveltyCoveragePreviewPanel state={noveltyPreview.state} layout={noveltyLoadLayout(selectedType)} employeeCount={1} missingHint="Completá los datos de la novedad para ver cómo quedará." onRetry={noveltyPreview.retry} />
              </> : null}

              {selectedType ? (
                <div className="hour-novelty-state applied" role="status">
                  <span className="hour-novelty-eyebrow">Novedad asociada</span>
                  <b>{selectedType.name}</b>
                  <p>Se asociará únicamente a esta fila cuando guardes la hora.</p>
                </div>
              ) : selectedConceptNovelties.length ? (
                <div className="hour-novelty-state suggested" role="status">
                  <span className="hour-novelty-eyebrow">Detección del sistema</span>
                  <NoveltyCoverageChipList items={selectedConceptNovelties} compact onReview={(item) => setCoverageReview({ item, date: monthDate(period, selected!.day), employeeId: id, period, workedMinutes: selectedDayAccounting?.totalWorkedMinutes ?? 0, computableMinutes: selectedDayAccounting?.computableMinutes })} />
                  <p>El estado y las horas provienen de la cobertura diaria calculada por el sistema.</p>
                </div>
              ) : (
                <div className="hour-novelty-state empty" role="status">
                  <span className="hour-novelty-eyebrow">Sin novedad</span>
                  <b>No hay novedad asociada a esta hora.</b>
                  <p>Podés seleccionar una arriba si necesitás justificar esta carga.</p>
                </div>
              )}


            </div>
            </div>

            {error ? <p className="error">{error}</p> : null}

            <div className="form-actions">
              <Button variant="subtle" onClick={() => setSelected(undefined)}>
                Cancelar
              </Button>
              {!selectedLocked ? <Button variant="primary" onClick={() => save("Aprobado")} disabled={isSaving || (requireExplicitHours && !hours.trim())}>{isSaving ? "Guardando..." : "Guardar"}</Button> : null}
            </div>
          </div>
        </Modal>
      ) : null}
      {coverageReview ? <NoveltyCoverageResolutionModal target={coverageReview} close={() => setCoverageReview(null)} onResolved={() => { setSyncing(true); setRefresh((value) => value + 1); }} /> : null}
    </>
  );
}
