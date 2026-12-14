import { describe, expect, it } from "vitest";
import type { ShiftTemplate } from "../../services/api/workforceApiService";
import { emptyShiftTemplate, shiftTemplateDurationError, shiftTemplateFormToInput, shiftTemplateToFormValue } from "./ShiftTemplateFormFields";

// Duraciones del turno en HH:MM (MANUAL_BREAKDOWN_PRECEDENCE.md §Duraciones);
// el backend sigue recibiendo minutos enteros. Las tolerancias siguen en minutos.
describe("ShiftTemplateFormFields — duraciones en HH:MM", () => {
  it("el formulario vacío arranca con el límite absoluto por defecto (20:00 = 1200 min) y valida", () => {
    const value = emptyShiftTemplate();
    expect(value.absoluteOpenShiftLimitMinutes).toBe("20:00");
    expect(shiftTemplateDurationError({ ...value, code: "T1", name: "Turno" })).toBeNull();
    expect(shiftTemplateFormToInput(value)).toMatchObject({ absoluteOpenShiftLimitMinutes: 1200, minimumMinutesForCompliance: null, maximumInformativeMinutes: null, missingOutAlertAfterMinutes: null });
  });

  it("minutos del backend -> HH:MM -> los mismos minutos", () => {
    const template = { code: "T", name: "Turno", startTime: "08:00", endTime: "16:00", entryToleranceBeforeMinutes: 10, entryToleranceAfterMinutes: 10, exitToleranceBeforeMinutes: 20, exitToleranceAfterMinutes: 20, minimumMinutesForCompliance: 497, maximumInformativeMinutes: 600, missingOutAlertAfterMinutes: 45, absoluteOpenShiftLimitMinutes: 900, status: "ACTIVO" } as unknown as ShiftTemplate;
    const value = shiftTemplateToFormValue(template);
    expect(value).toMatchObject({ minimumMinutesForCompliance: "08:17", maximumInformativeMinutes: "10:00", missingOutAlertAfterMinutes: "00:45", absoluteOpenShiftLimitMinutes: "15:00" });
    expect(shiftTemplateFormToInput(value)).toMatchObject({ minimumMinutesForCompliance: 497, maximumInformativeMinutes: 600, missingOutAlertAfterMinutes: 45, absoluteOpenShiftLimitMinutes: 900, entryToleranceBeforeMinutes: 10 });
  });

  it("explica el primer error antes de enviar: decimales, rangos del backend y el límite obligatorio", () => {
    const base = emptyShiftTemplate();
    expect(shiftTemplateDurationError({ ...base, minimumMinutesForCompliance: "8.5" })).toMatch(/^Mínimo informativo: .*no decimales/);
    expect(shiftTemplateDurationError({ ...base, missingOutAlertAfterMinutes: "10:01" })).toBe("Alerta de olvido de salida: El máximo es 10:00.");
    expect(shiftTemplateDurationError({ ...base, absoluteOpenShiftLimitMinutes: "00:30" })).toBe("Límite absoluto de jornada abierta: El mínimo es 01:00.");
    expect(shiftTemplateDurationError({ ...base, absoluteOpenShiftLimitMinutes: "" })).toBe("Límite absoluto de jornada abierta: completá la duración.");
  });
});
