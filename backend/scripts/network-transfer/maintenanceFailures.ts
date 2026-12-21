/**
 * NT1 (hallazgo Codex P2): `maintainClockPunchAttempts` captura los errores de
 * cada paso y del tick y sólo los loguea con `console.error`, así que un tick
 * incompleto se ve como exitoso (con menos consultas, bytes y duración). La
 * prueba reproducible corre cada tick dentro de esta captura y, si aparece
 * cualquier `console.error`, invalida el informe.
 *
 * Criterio estricto a propósito: también cuentan los avisos de datos que el
 * tick loguea por `console.error` (intentos vencidos, evidencia huérfana).
 * Con la siembra sintética no deberían aparecer, y si aparecen la corrida ya
 * no es comparable. Sólo se guarda el nombre del evento, nunca su detalle.
 */
export async function runCapturingMaintenanceFailures<T>(operation: () => Promise<T>): Promise<{ result: T; failures: string[] }> {
  const original = console.error;
  const failures: string[] = [];
  console.error = (...args: unknown[]) => {
    const [first] = args;
    failures.push(typeof first === "string" && /^[A-Z0-9_]+$/.test(first) ? first : "(error sin nombre de evento)");
  };
  try {
    const result = await operation();
    return { result, failures };
  } finally {
    console.error = original;
  }
}

export class InvalidBenchmarkRunError extends Error {
  constructor(readonly phase: string, readonly failures: string[]) {
    super(`Corrida inválida: la fase "${phase}" registró fallos del mantenimiento (${[...new Set(failures)].join(", ")}).`);
  }
}

export function assertNoMaintenanceFailures(phase: string, failures: string[]) {
  if (failures.length) throw new InvalidBenchmarkRunError(phase, failures);
}
