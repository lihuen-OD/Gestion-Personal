import { vi } from "vitest";

/**
 * Delegados que usa `recordManualCorrection` (punto de corte de una
 * corrección, docs/decisions/MANUAL_BREAKDOWN_PRECEDENCE.md) dentro de una
 * transacción simulada. `contemplatedShiftIds` hace dos lecturas de
 * WorkShift (con tramos en la fecha / abiertas): `shiftsWithSegments` y
 * `openShifts` son sus resultados.
 */
export function manualCorrectionMocks(input: { shiftsWithSegments?: string[]; openShifts?: string[] } = {}) {
  return {
    workShift: {
      findMany: vi.fn()
        .mockResolvedValueOnce((input.shiftsWithSegments ?? []).map((id) => ({ id })))
        .mockResolvedValueOnce((input.openShifts ?? []).map((id) => ({ id })))
        .mockResolvedValue([]),
    },
    manualHoursCorrection: { upsert: vi.fn().mockResolvedValue({ id: "correction-1" }) },
    manualHoursCorrectionShift: { createMany: vi.fn().mockResolvedValue({ count: 0 }), deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
  };
}
