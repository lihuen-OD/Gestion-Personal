import { describe, expect, it, vi } from "vitest";

vi.mock("../../shared/prisma/client", () => ({ prisma: {} }));

import { loadRotationRestDayKeys } from "./rotationObligation.service";

// Cliente que falla ante cualquier acceso: la validación debe cortar antes de consultar.
const untouchableDb = new Proxy({}, {
  get(_target, property) {
    throw new Error(`unexpected db access: ${String(property)}`);
  },
}) as never;

describe("loadRotationRestDayKeys — regresión Codex P1", () => {
  it("rechaza un límite inválido (9999-12 → NaN-NaN-NaN) sin quedar en bucle ni consultar", async () => {
    await expect(loadRotationRestDayKeys({ employeeIds: ["e1"], fromKey: "9999-12-01", toKey: "NaN-NaN-NaN" }, untouchableDb)).rejects.toBeInstanceOf(RangeError);
    await expect(loadRotationRestDayKeys({ employeeIds: ["e1"], fromKey: "9999-12-01", toKey: "10000-01-01" }, untouchableDb)).rejects.toBeInstanceOf(RangeError);
  });

  it("rechaza rangos más largos que un período de grilla", async () => {
    await expect(loadRotationRestDayKeys({ employeeIds: ["e1"], fromKey: "2026-01-01", toKey: "2026-12-31" }, untouchableDb)).rejects.toBeInstanceOf(RangeError);
  });

  it("sin empleados no valida ni consulta", async () => {
    await expect(loadRotationRestDayKeys({ employeeIds: [], fromKey: "x", toKey: "y" }, untouchableDb)).resolves.toEqual(new Set());
  });
});
