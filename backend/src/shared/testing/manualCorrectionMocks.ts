import { vi } from "vitest";

/**
 * Delegados que usa `recordManualCorrection` (punto de corte de una
 * corrección, docs/decisions/MANUAL_BREAKDOWN_PRECEDENCE.md) dentro de una
 * transacción simulada. `contemplatedShiftIds` hace una sola lectura de
 * WorkShift (con tramos en la fecha O abiertas): `shiftsWithSegments` y
 * `openShifts` son las dos partes de su resultado.
 */
export function manualCorrectionMocks(input: { shiftsWithSegments?: string[]; openShifts?: string[] } = {}) {
  return {
    workShift: {
      findMany: vi.fn()
        .mockResolvedValueOnce([...(input.shiftsWithSegments ?? []), ...(input.openShifts ?? [])].map((id) => ({ id })))
        .mockResolvedValue([]),
    },
    manualHoursCorrection: { upsert: vi.fn().mockResolvedValue({ id: "correction-1" }) },
    manualHoursCorrectionShift: { createMany: vi.fn().mockResolvedValue({ count: 0 }), deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
  };
}
