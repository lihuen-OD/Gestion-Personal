import { useState, type ReactNode } from "react";
import { ApiError } from "../../services/api/apiClient";
import type { HourConcept } from "../../types/hourConcept.types";
import { DAY_DURATION_MAX_MINUTES, formatDurationInput, parseDurationInput } from "../../utils/duration";
import { breakdownEditorMinutes, hourConceptLoadModeLabel, type ConceptHoursRow } from "../../utils/employeeHoursGrid";
import { BASE_HOURS_LIMITS, manualBreakdownSaveErrorMessage } from "../../utils/hoursSave";
import { formatPeriodDay } from "../../utils/period";
import { useAsyncAction } from "../../utils/useAsyncAction";
import { workTreatmentDescriptions, workTreatmentLabels } from "../../utils/workedTimeAccounting";
import { Button } from "../ui/Button";
import { DurationInput } from "../ui/DurationInput";
import { Modal } from "../ui/Modal";
import { ManualBreakdownEvidence } from "./ManualBreakdownEvidence";

export type ConceptHoursSave = { minutes: number; observation: string | null; expectedMinutes: number; expectedRevision?: string };
export type ConceptHoursRevoke = Omit<ConceptHoursSave, "minutes" | "expectedMinutes">;

/**
 * Editor de la celda de un concepto (MANUAL_BREAKDOWN_PRECEDENCE.md). Único
 * para la grilla por legajo y la de conceptos asignados: cada una aporta sus
 * servicios en `onSave`/`onRevoke`, que cierran el editor si salen bien.
 * Guarda contra la revisión vista al abrir; si `row` trae otra, obliga a reabrir.
 */
export function ManualConceptHoursDialog({ concept, period, day, row, subtitle, children, onSave, onRevoke, onStale, close }: {
  concept: Pick<HourConcept, "name" | "loadMode" | "workTreatment">;
  period: string;
  day: number;
  row: ConceptHoursRow;
  subtitle?: string;
  children?: ReactNode;
  onSave: (input: ConceptHoursSave) => Promise<void>;
  onRevoke: (input: ConceptHoursRevoke) => Promise<void>;
  /** El backend rechazó por datos desactualizados: hay que volver a pedir la grilla. */
  onStale: () => void;
  close: () => void;
}) {
  const key = String(day);
  const revision = row.editRevisionByDay?.[key];
  const [opened] = useState({ expectedMinutes: row.minutesByDay[key] ?? 0, expectedRevision: revision });
  const [hours, setHours] = useState(() => formatDurationInput(breakdownEditorMinutes(row, day)));
  const [observation, setObservation] = useState("");
  const [error, setError] = useState("");
  const [stale, setStale] = useState(false);
  const requiresReopen = stale || opened.expectedRevision !== revision;
  const correctionMinutes = row.manualMinutesByDay[key] ?? null;

  async function submit(operation: () => Promise<void>) {
    try {
      await operation();
    } catch (failure) {
      setError(manualBreakdownSaveErrorMessage(failure));
      if (failure instanceof ApiError && failure.code === "MANUAL_BREAKDOWN_STALE") {
        setStale(true);
        onStale();
      }
    }
  }
  const { isRunning: isSaving, run: save } = useAsyncAction(async () => {
    if (requiresReopen) return;
    const parsed = parseDurationInput(hours, BASE_HOURS_LIMITS);
    if (parsed.kind === "empty") return setError("Ingresá la cantidad (HH:MM). Para registrar cero, escribí 00:00.");
    if (parsed.kind === "invalid") return setError(parsed.message);
    await submit(() => onSave({ ...opened, minutes: parsed.minutes, observation: observation || null }));
  });
  // Volver al cálculo automático (acción separada y auditada en el backend):
  // quita la corrección y el día vuelve a computar lo que calcula el sistema.
  const { isRunning: isRevoking, run: revoke } = useAsyncAction(async () => {
    if (requiresReopen) return;
    await submit(() => onRevoke({ expectedRevision: opened.expectedRevision, observation: observation || null }));
  });
  const disabled = isSaving || isRevoking || requiresReopen;

  return (
    <Modal title={`Cargar ${concept.name} · ${formatPeriodDay(period, day)}`} subtitle={subtitle} close={close}>
      <div className="form-stack time-entry-modal-stack">
        {concept.workTreatment ? (
          <div className="info-note compact">
            <b>{workTreatmentLabels[concept.workTreatment]} · {hourConceptLoadModeLabel(concept.loadMode)}</b>
            <p>
              {workTreatmentDescriptions[concept.workTreatment]}
              {concept.workTreatment === "WITHIN_BASE" ? " Reduce las horas normales de ese día y requiere horas base registradas." : ""}
            </p>
          </div>
        ) : null}
        {children}
        <div className="form-grid">
          <label>
            Fecha
            <input value={formatPeriodDay(period, day)} disabled />
          </label>
          <DurationInput
            label="Cantidad de horas"
            value={hours}
            onChange={(next) => { setHours(next); setError(""); }}
            maxMinutes={DAY_DURATION_MAX_MINUTES}
            autoFocus
          />
          <label className="form-wide">
            Observaciones
            <textarea spellCheck lang="es-AR" value={observation} onChange={(event) => setObservation(event.target.value)} />
          </label>
        </div>
        <ManualBreakdownEvidence
          loadMode={concept.loadMode}
          correctionMinutes={correctionMinutes}
          automaticMinutes={row.automaticMinutesByDay[key] ?? 0}
          accumulatedMinutes={row.accumulatedMinutesByDay[key] ?? 0}
        />
        {requiresReopen || error ? (
          <p className="error" role="alert">{requiresReopen ? "Los datos del día cambiaron mientras editabas. Cerrá el editor y volvé a abrir la celda para revisar los valores vigentes." : error}</p>
        ) : null}
        <div className="form-actions">
          {correctionMinutes !== null ? (
            <Button variant="subtle" className="form-actions-start" onClick={revoke} disabled={disabled}>
              {isRevoking ? "Restaurando..." : concept.loadMode === "MANUAL" ? "Quitar carga" : "Volver al cálculo automático"}
            </Button>
          ) : null}
          <Button variant="subtle" onClick={close}>Cancelar</Button>
          <Button variant="primary" onClick={save} disabled={disabled}>
            {isSaving ? "Guardando..." : "Guardar carga"}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
