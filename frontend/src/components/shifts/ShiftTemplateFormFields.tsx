import type { ShiftScheduleType, ShiftTemplate } from "../../services/api/workforceApiService";
import { useId } from "react";
import type { ShiftGroupOption } from "../../utils/shiftGroups";
import { describedBy, FieldMessages } from "../ui/FieldMessages";
import { DurationInput } from "../ui/DurationInput";
import { durationInputMinutes, formatDurationInput, parseDurationInput, type DurationLimits } from "../../utils/duration";

export type ShiftTemplateFormValue = {
  code: string;
  name: string;
  description: string;
  categoryName: string;
  /** R3: "" = sin grupo. */
  shiftGroupId: string;
  scheduleType: ShiftScheduleType;
  controlsDailyAbsence: boolean;
  startTime: string;
  endTime: string;
  entryToleranceBeforeMinutes: number;
  entryToleranceAfterMinutes: number;
  exitToleranceBeforeMinutes: number;
  exitToleranceAfterMinutes: number;
  // Duraciones como texto HH:MM (DurationInput; MANUAL_BREAKDOWN_PRECEDENCE.md
  // §Duraciones). Vacío = sin definir. Las tolerancias siguen en minutos.
  minimumMinutesForCompliance: string;
  maximumInformativeMinutes: string;
  missingOutAlertAfterMinutes: string;
  absoluteOpenShiftLimitMinutes: string;
  status: "ACTIVO" | "INACTIVO";
};

export function emptyShiftTemplate(): ShiftTemplateFormValue {
  return {
    code: "",
    name: "",
    description: "",
    categoryName: "",
    shiftGroupId: "",
    scheduleType: "PROGRAMADO",
    controlsDailyAbsence: false,
    startTime: "08:00",
    endTime: "16:00",
    entryToleranceBeforeMinutes: 10,
    entryToleranceAfterMinutes: 10,
    exitToleranceBeforeMinutes: 20,
    exitToleranceAfterMinutes: 20,
    minimumMinutesForCompliance: "",
    maximumInformativeMinutes: "",
    missingOutAlertAfterMinutes: "",
    absoluteOpenShiftLimitMinutes: formatDurationInput(1200),
    status: "ACTIVO",
  };
}

export function shiftTemplateToFormValue(item: ShiftTemplate): ShiftTemplateFormValue {
  return {
    code: item.code,
    name: item.name,
    description: item.description || "",
    categoryName: item.categoryName || "",
    shiftGroupId: item.shiftGroupId || "",
    scheduleType: item.scheduleType ?? "PROGRAMADO",
    controlsDailyAbsence: item.controlsDailyAbsence ?? false,
    startTime: item.startTime ?? "",
    endTime: item.endTime ?? "",
    entryToleranceBeforeMinutes: item.entryToleranceBeforeMinutes,
    entryToleranceAfterMinutes: item.entryToleranceAfterMinutes,
    exitToleranceBeforeMinutes: item.exitToleranceBeforeMinutes,
    exitToleranceAfterMinutes: item.exitToleranceAfterMinutes,
    minimumMinutesForCompliance: formatDurationInput(item.minimumMinutesForCompliance ?? null),
    maximumInformativeMinutes: formatDurationInput(item.maximumInformativeMinutes ?? null),
    missingOutAlertAfterMinutes: formatDurationInput(item.missingOutAlertAfterMinutes ?? null),
    absoluteOpenShiftLimitMinutes: formatDurationInput(item.absoluteOpenShiftLimitMinutes),
    status: (item.status as "ACTIVO" | "INACTIVO") || "ACTIVO",
  };
}

export function shiftTemplateFormToInput(value: ShiftTemplateFormValue) {
  // Sin horario fijo no se envían horas, tolerancias ni mínimo, aunque hayan
  // quedado escritos antes de elegir el tipo.
  const unscheduled = value.scheduleType === "SIN_HORARIO_FIJO";
  return {
    code: value.code.trim(),
    name: value.name.trim(),
    description: value.description.trim() || null,
    categoryName: value.categoryName.trim() || null,
    shiftGroupId: value.shiftGroupId || null,
    scheduleType: value.scheduleType,
    controlsDailyAbsence: unscheduled && value.controlsDailyAbsence,
    startTime: unscheduled ? null : value.startTime,
    endTime: unscheduled ? null : value.endTime,
    entryToleranceBeforeMinutes: unscheduled ? 0 : Number(value.entryToleranceBeforeMinutes),
    entryToleranceAfterMinutes: unscheduled ? 0 : Number(value.entryToleranceAfterMinutes),
    exitToleranceBeforeMinutes: unscheduled ? 0 : Number(value.exitToleranceBeforeMinutes),
    exitToleranceAfterMinutes: unscheduled ? 0 : Number(value.exitToleranceAfterMinutes),
    minimumMinutesForCompliance: unscheduled ? null : durationInputMinutes(value.minimumMinutesForCompliance, SHIFT_TEMPLATE_DURATION_LIMITS.minimumMinutesForCompliance),
    maximumInformativeMinutes: durationInputMinutes(value.maximumInformativeMinutes, SHIFT_TEMPLATE_DURATION_LIMITS.maximumInformativeMinutes),
    missingOutAlertAfterMinutes: durationInputMinutes(value.missingOutAlertAfterMinutes, SHIFT_TEMPLATE_DURATION_LIMITS.missingOutAlertAfterMinutes),
    // Validado antes por shiftTemplateDurationError (obligatorio).
    absoluteOpenShiftLimitMinutes: durationInputMinutes(value.absoluteOpenShiftLimitMinutes, SHIFT_TEMPLATE_DURATION_LIMITS.absoluteOpenShiftLimitMinutes) ?? Number.NaN,
    status: value.status,
  };
}

// Mismos rangos que valida el backend (workforce schemas).
export const SHIFT_TEMPLATE_DURATION_LIMITS = {
  minimumMinutesForCompliance: { minMinutes: 0, maxMinutes: 1440 },
  maximumInformativeMinutes: { minMinutes: 0, maxMinutes: 1440 },
  missingOutAlertAfterMinutes: { minMinutes: 0, maxMinutes: 600 },
  absoluteOpenShiftLimitMinutes: { minMinutes: 60, maxMinutes: 1440 },
} as const satisfies Record<string, DurationLimits>;

const SHIFT_TEMPLATE_DURATION_LABELS: Record<keyof typeof SHIFT_TEMPLATE_DURATION_LIMITS, string> = {
  minimumMinutesForCompliance: "Mínimo informativo",
  maximumInformativeMinutes: "Máximo informativo",
  missingOutAlertAfterMinutes: "Alerta de olvido de salida",
  absoluteOpenShiftLimitMinutes: "Límite absoluto de jornada abierta",
};

/** Primer error de las duraciones del turno (para mostrar antes de enviar), o null. */
export function shiftTemplateDurationError(value: ShiftTemplateFormValue): string | null {
  for (const key of Object.keys(SHIFT_TEMPLATE_DURATION_LIMITS) as Array<keyof typeof SHIFT_TEMPLATE_DURATION_LIMITS>) {
    // Campo oculto: no puede bloquear el guardado.
    if (key === "minimumMinutesForCompliance" && value.scheduleType === "SIN_HORARIO_FIJO") continue;
    const result = parseDurationInput(value[key], SHIFT_TEMPLATE_DURATION_LIMITS[key]);
    if (result.kind === "invalid") return `${SHIFT_TEMPLATE_DURATION_LABELS[key]}: ${result.message}`;
    if (result.kind === "empty" && key === "absoluteOpenShiftLimitMinutes") return `${SHIFT_TEMPLATE_DURATION_LABELS[key]}: completá la duración.`;
  }
  return null;
}

function minutesOfDay(time: string) {
  const [hours, minutes] = time.split(":").map(Number);
  return (hours || 0) * 60 + (minutes || 0);
}

export function previewShiftSchedule(startTime: string, endTime: string) {
  const crossesMidnight = endTime <= startTime;
  const start = minutesOfDay(startTime);
  const end = minutesOfDay(endTime);
  const expectedMinutes = crossesMidnight ? 24 * 60 - start + end : end - start;
  return { crossesMidnight, expectedMinutes };
}

export function formatMinutes(minutes: number) {
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours}h ${rest}m` : `${hours}h`;
}

/**
 * `groupField`: opciones del selector "Grupo" (ver shiftGroupSelectOptions) y,
 * si el catálogo de grupos no cargó, un aviso. Cambiar el grupo es sólo
 * clasificación: no toca horario, tolerancias ni la categoría.
 * `scheduleTypeLocked`: turno ya creado; el tipo de horario no se cambia.
 */
export function ShiftTemplateFormFields({ value, onChange, disabled, groupField, scheduleTypeLocked }: { value: ShiftTemplateFormValue; onChange: (value: ShiftTemplateFormValue) => void; disabled?: boolean; groupField: { options: ShiftGroupOption[]; unavailableMessage?: string }; scheduleTypeLocked?: boolean }) {
  const set = (patch: Partial<ShiftTemplateFormValue>) => onChange({ ...value, ...patch });
  const baseId = useId();
  const groupId = `${baseId}-group`;
  const categoryId = `${baseId}-category`;
  const groupMessages = { hint: groupField.unavailableMessage };
  const categoryMessages = { hint: "Función del turno. El lugar se elige en Grupo." };
  const scheduleTypeId = `${baseId}-schedule-type`;
  const unscheduled = value.scheduleType === "SIN_HORARIO_FIJO";
  const absenceId = `${baseId}-absence`;
  const absenceMessages = { hint: "Avisa al terminar el día si no hubo fichadas, horas ni novedades. Los días laborales se eligen al asignar a cada persona." };
  const scheduleTypeMessages = {
    hint: scheduleTypeLocked
      ? "El tipo no se puede cambiar: para otro tipo, creá un turno nuevo."
      : unscheduled
        ? "Se puede fichar a cualquier hora. No se avisan llegadas tarde ni salidas anticipadas."
        : "Con entrada, salida y tolerancias.",
  };
  const { crossesMidnight, expectedMinutes } = previewShiftSchedule(value.startTime, value.endTime);

  return (
    <div className="shift-template-fields">
      <div className="form-grid">
        <label className="field"><span>Código</span><input required disabled={disabled} spellCheck={false} value={value.code} onChange={(e) => set({ code: e.target.value })} /></label>
        <label className="field"><span>Nombre</span><input required disabled={disabled} value={value.name} onChange={(e) => set({ name: e.target.value })} /></label>
        <div className="field-stack">
          <label className="field">
            <span>Grupo (lugar)</span>
            <select id={groupId} disabled={disabled} value={value.shiftGroupId} aria-describedby={describedBy(groupId, groupMessages)} onChange={(e) => set({ shiftGroupId: e.target.value })}>
              {groupField.options.map((option) => <option key={option.value || "none"} value={option.value}>{option.label}</option>)}
            </select>
          </label>
          <FieldMessages id={groupId} {...groupMessages} />
        </div>
        <div className="field-stack">
          <label className="field"><span>Categoría / tipo</span><input id={categoryId} disabled={disabled} placeholder="Ej: Administrativo, Cosecha, Sereno" value={value.categoryName} aria-describedby={describedBy(categoryId, categoryMessages)} onChange={(e) => set({ categoryName: e.target.value })} /></label>
          <FieldMessages id={categoryId} {...categoryMessages} />
        </div>
        <label className="field"><span>Estado</span><select disabled={disabled} value={value.status} onChange={(e) => set({ status: e.target.value as "ACTIVO" | "INACTIVO" })}><option value="ACTIVO">Activo</option><option value="INACTIVO">Inactivo</option></select></label>
        <div className="field-stack">
          <label className="field">
            <span>Tipo de horario</span>
            <select id={scheduleTypeId} disabled={disabled || scheduleTypeLocked} value={value.scheduleType} aria-describedby={describedBy(scheduleTypeId, scheduleTypeMessages)} onChange={(e) => set({ scheduleType: e.target.value as ShiftScheduleType })}>
              <option value="PROGRAMADO">Horario programado</option>
              <option value="SIN_HORARIO_FIJO">Sin horario fijo</option>
            </select>
          </label>
          <FieldMessages id={scheduleTypeId} {...scheduleTypeMessages} />
        </div>
        <label className="field form-wide"><span>Descripción</span><textarea disabled={disabled} spellCheck lang="es-AR" value={value.description} onChange={(e) => set({ description: e.target.value })} /></label>
      </div>

      {unscheduled ? null : (
        <div className="form-grid">
          <label className="field"><span>Entrada esperada</span><input type="time" required disabled={disabled} value={value.startTime} onChange={(e) => set({ startTime: e.target.value })} /></label>
          <label className="field"><span>Salida esperada</span><input type="time" required disabled={disabled} value={value.endTime} onChange={(e) => set({ endTime: e.target.value })} /></label>
          <label className="field"><span>Cruza medianoche</span><input disabled value={crossesMidnight ? "Sí" : "No"} readOnly /></label>
          <label className="field"><span>Horas esperadas</span><input disabled value={formatMinutes(expectedMinutes)} readOnly /></label>
        </div>
      )}

      {unscheduled ? null : (
        <div className="form-grid">
          <label className="field"><span>Margen entrada antes (min)</span><input type="number" min={0} max={180} disabled={disabled} value={value.entryToleranceBeforeMinutes} onChange={(e) => set({ entryToleranceBeforeMinutes: Number(e.target.value) })} /></label>
          <label className="field"><span>Margen entrada después (min)</span><input type="number" min={0} max={180} disabled={disabled} value={value.entryToleranceAfterMinutes} onChange={(e) => set({ entryToleranceAfterMinutes: Number(e.target.value) })} /></label>
          <label className="field"><span>Margen salida antes (min)</span><input type="number" min={0} max={180} disabled={disabled} value={value.exitToleranceBeforeMinutes} onChange={(e) => set({ exitToleranceBeforeMinutes: Number(e.target.value) })} /></label>
          <label className="field"><span>Margen salida después (min)</span><input type="number" min={0} max={180} disabled={disabled} value={value.exitToleranceAfterMinutes} onChange={(e) => set({ exitToleranceAfterMinutes: Number(e.target.value) })} /></label>
        </div>
      )}

      <div className="form-grid">
        {unscheduled ? null : <DurationInput className="field" label="Mínimo informativo" placeholder="Sin definir" hint="HH:MM. Vacío: sin definir." disabled={disabled} {...SHIFT_TEMPLATE_DURATION_LIMITS.minimumMinutesForCompliance} value={value.minimumMinutesForCompliance} onChange={(next) => set({ minimumMinutesForCompliance: next })} />}
        <DurationInput className="field" label="Máximo informativo" placeholder="Sin definir" hint="HH:MM. Vacío: sin definir." disabled={disabled} {...SHIFT_TEMPLATE_DURATION_LIMITS.maximumInformativeMinutes} value={value.maximumInformativeMinutes} onChange={(next) => set({ maximumInformativeMinutes: next })} />
        <DurationInput className="field" label="Alerta de olvido de salida" placeholder="Sin definir" hint={unscheduled ? "Tiempo adicional tras el máximo informativo, o tras 10:00 si está vacío (HH:MM, hasta 10:00)." : "Tiempo tras la salida esperada (HH:MM, hasta 10:00). Vacío: sin definir."} disabled={disabled} {...SHIFT_TEMPLATE_DURATION_LIMITS.missingOutAlertAfterMinutes} value={value.missingOutAlertAfterMinutes} onChange={(next) => set({ missingOutAlertAfterMinutes: next })} />
        <DurationInput className="field" label="Límite absoluto de jornada abierta" required hint="HH:MM, entre 01:00 y 24:00." disabled={disabled} {...SHIFT_TEMPLATE_DURATION_LIMITS.absoluteOpenShiftLimitMinutes} value={value.absoluteOpenShiftLimitMinutes} onChange={(next) => set({ absoluteOpenShiftLimitMinutes: next })} />
        {unscheduled ? (
          <div className="field-stack">
            <label className="field">
              <span>Controlar ausencia diaria</span>
              <select id={absenceId} disabled={disabled} value={value.controlsDailyAbsence ? "SI" : "NO"} aria-describedby={describedBy(absenceId, absenceMessages)} onChange={(e) => set({ controlsDailyAbsence: e.target.value === "SI" })}>
                <option value="NO">No</option>
                <option value="SI">Sí</option>
              </select>
            </label>
            <FieldMessages id={absenceId} {...absenceMessages} />
          </div>
        ) : null}
      </div>
    </div>
  );
}
