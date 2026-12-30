import { useCallback, useEffect, useId, useState, type FormEvent } from "react";
import { Badge } from "../ui/Badge";
import { Button } from "../ui/Button";
import { ChoiceGroup, type ChoiceOption } from "../ui/ChoiceGroup";
import { ErrorState } from "../ui/ErrorState";
import { describedBy, FieldMessages } from "../ui/FieldMessages";
import { FormActions } from "../ui/FormControls";
import { LoadingState } from "../ui/LoadingState";
import { Modal } from "../ui/Modal";
import { getUserErrorMessage } from "../../services/api/apiClient";
import { shiftGroupApiService, type ShiftGroup, type ShiftGroupEvaluationChange, type ShiftGroupEvaluationMode } from "../../services/api/shiftGroupApiService";
import { argentinaDateKey, nextCalendarDateKey } from "../../utils/argentinaDateKey";
import { formatCalendarDate } from "../../utils/date";

const OPTIONS: ChoiceOption<ShiftGroupEvaluationMode>[] = [
  { value: "NORMAL", label: "NORMAL", description: "Cada fichada se compara con el turno asignado y avisa en el momento." },
  { value: "FLEXIBLE", label: "FLEXIBLE", description: "Se compara con el turno del grupo que mejor coincide con lo trabajado y avisa cuando termina la jornada." },
];

/** Modalidad que rige en una fecha según los cambios (del más nuevo al más viejo). */
export function modeOn(history: ShiftGroupEvaluationChange[], dateKey: string): ShiftGroupEvaluationMode {
  return history.find((change) => change.effectiveFrom <= dateKey)?.mode ?? "NORMAL";
}

/**
 * Modalidad de evaluación de un grupo (sólo RRHH). Rige desde mañana o después:
 * el backend rechaza otra fecha y conserva los cambios anteriores.
 */
export function ShiftGroupEvaluationModal({ group, close, onSaved }: { group: ShiftGroup; close: () => void; onSaved: (message: string) => void }) {
  const today = argentinaDateKey(new Date());
  const tomorrow = nextCalendarDateKey(today);
  const [history, setHistory] = useState<ShiftGroupEvaluationChange[] | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [mode, setMode] = useState<ShiftGroupEvaluationMode>("NORMAL");
  const [effectiveFrom, setEffectiveFrom] = useState(tomorrow);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const dateId = `${useId()}-from`;

  const load = useCallback(async (isCurrent: () => boolean = () => true) => {
    setLoadFailed(false);
    try {
      const changes = await shiftGroupApiService.evaluationHistory(group.id);
      if (!isCurrent()) return;
      setHistory(changes);
      setMode(modeOn(changes, nextCalendarDateKey(argentinaDateKey(new Date()))));
    } catch {
      if (isCurrent()) setLoadFailed(true);
    }
  }, [group.id]);

  useEffect(() => {
    let current = true;
    void load(() => current);
    return () => { current = false; };
  }, [load]);

  const changes = history ?? [];
  const activeFrom = changes.find((change) => change.effectiveFrom <= today)?.effectiveFrom;
  const replaced = changes.find((change) => change.effectiveFrom === effectiveFrom);
  const later = [...changes].reverse().find((change) => change.effectiveFrom > effectiveFrom);
  const unchanged = modeOn(changes, effectiveFrom) === mode;
  const invalidDate = effectiveFrom < tomorrow;
  const dateMessages = {
    hint: invalidDate
      ? undefined
      : replaced
        ? replaced.mode === mode ? `Ya hay un cambio a ${mode} programado para esa fecha.` : `Reemplaza el cambio a ${replaced.mode} programado para esa fecha.`
        : later
          ? `Rige hasta el cambio a ${later.mode} programado para el ${formatCalendarDate(later.effectiveFrom)}.`
          : "Desde mañana en adelante. Las jornadas anteriores conservan su modalidad.",
    error: invalidDate ? "Elegí una fecha desde mañana en adelante." : undefined,
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || unchanged || invalidDate) return;
    setError("");
    setBusy(true);
    try {
      await shiftGroupApiService.setEvaluationMode(group.id, { mode, effectiveFrom });
      onSaved(`${group.name}: evaluación ${mode} desde el ${formatCalendarDate(effectiveFrom)}.`);
    } catch (reason) {
      setError(getUserErrorMessage(reason, "No pudimos cambiar la modalidad de evaluación."));
      setBusy(false);
    }
  };

  return (
    <Modal title="Modalidad de evaluación" subtitle={`${group.name}. Define cómo se avisan llegadas tarde y salidas anticipadas. No cambia las horas trabajadas ni las liquidaciones.`} close={close} closeDisabled={busy}>
      {loadFailed ? (
        <ErrorState message="No pudimos cargar la modalidad del grupo." onRetry={() => void load()} />
      ) : !history ? (
        <LoadingState text="Cargando modalidad..." />
      ) : (
        <form className="form-stack shift-group-mode-form" onSubmit={(event) => void submit(event)} noValidate>
          <ChoiceGroup legend="Modalidad" options={OPTIONS} value={mode} onChange={setMode} disabled={busy} />
          <div className="field-stack shift-group-mode-date">
            <label htmlFor={dateId}>Rige desde *</label>
            <input id={dateId} type="date" min={tomorrow} value={effectiveFrom} disabled={busy} aria-invalid={invalidDate ? true : undefined} aria-describedby={describedBy(dateId, dateMessages)} onChange={(event) => setEffectiveFrom(event.target.value)} />
            <FieldMessages id={dateId} {...dateMessages} />
          </div>
          <div className="field-stack">
            <span id={`${dateId}-history`} className="shift-group-mode-title">Historial</span>
            {history.length ? (
              <ul className="shift-group-mode-history" aria-labelledby={`${dateId}-history`}>
                {history.map((change) => (
                  <li key={change.effectiveFrom}>
                    <Badge tone={change.mode === "FLEXIBLE" ? "info" : "neutral"}>{change.mode}</Badge>
                    <span>desde el {formatCalendarDate(change.effectiveFrom)}</span>
                    <small>{[change.effectiveFrom > today ? "Programado" : change.effectiveFrom === activeFrom ? "Vigente" : "", change.createdByName ?? ""].filter(Boolean).join(" · ")}</small>
                  </li>
                ))}
              </ul>
            ) : <small className="field-hint">Sin cambios: el grupo siempre se evaluó en NORMAL.</small>}
            {history.some((change) => change.effectiveFrom > today) ? <small className="field-hint">Para anular un cambio programado, elegí su misma fecha y la otra modalidad.</small> : null}
          </div>
          {error ? <p className="error" role="alert">{error}</p> : null}
          <FormActions>
            <Button type="button" onClick={close} disabled={busy}>Cancelar</Button>
            <Button type="submit" variant="primary" loading={busy} disabled={busy || unchanged || invalidDate}>Guardar cambio</Button>
          </FormActions>
        </form>
      )}
    </Modal>
  );
}
