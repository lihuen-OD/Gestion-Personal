import type { ShiftTemplate } from "@prisma/client";

export type ShiftTemplateLike = Pick<
  ShiftTemplate,
  | "id"
  | "code"
  | "startTime"
  | "endTime"
  | "crossesMidnight"
  | "entryToleranceBeforeMinutes"
  | "entryToleranceAfterMinutes"
  | "exitToleranceBeforeMinutes"
  | "exitToleranceAfterMinutes"
  | "minimumMinutesForCompliance"
  | "maximumInformativeMinutes"
  | "missingOutAlertAfterMinutes"
  | "absoluteOpenShiftLimitMinutes"
>;

/**
 * NT2: exactamente los campos de `ShiftTemplateLike` (los que leen
 * `toTemplateRef`, el riesgo de jornada abierta y la evaluación). Para
 * consultas frecuentes que antes traían la plantilla completa.
 */
export const shiftTemplateLikeSelect = {
  id: true,
  code: true,
  startTime: true,
  endTime: true,
  crossesMidnight: true,
  entryToleranceBeforeMinutes: true,
  entryToleranceAfterMinutes: true,
  exitToleranceBeforeMinutes: true,
  exitToleranceAfterMinutes: true,
  minimumMinutesForCompliance: true,
  maximumInformativeMinutes: true,
  missingOutAlertAfterMinutes: true,
  absoluteOpenShiftLimitMinutes: true,
} as const satisfies Record<keyof ShiftTemplateLike, true>;
