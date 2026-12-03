import { ApiError, NetworkError, RequestTimeoutError } from "./apiClient";

// Lecturas idempotentes del fichador frente al arranque en frío del backend
// (docs/plans/DEVICE_IDLE_PRESENCE_PLAN.md §2 "Política propuesta"). Sólo para
// lecturas: una fichada nunca pasa por acá (tiene su propio plazo, requestId y
// recuperación en features/punch/punchSubmission.ts).

/** Plazo total de una lectura: un servicio dormido puede tardar ~1 minuto en despertar. */
export const COLD_START_READ_TIMEOUT_MS = 90_000;
/** Esperas entre intentos ante una falla transitoria rápida: 3 intentos como máximo. */
export const TRANSIENT_RETRY_DELAYS_MS: readonly number[] = [1_000, 3_000];

const TRANSIENT_STATUSES = new Set([502, 503, 504]);

/**
 * Falla de infraestructura que vale la pena reintentar: sin respuesta HTTP, o
 * 502/503/504 que no es una respuesta CLOCK_* del backend. Nunca 401/403, 429,
 * validación ni negocio.
 */
export function isTransientReadFailure(error: unknown) {
  if (error instanceof NetworkError) return true;
  return error instanceof ApiError && TRANSIENT_STATUSES.has(error.status) && !error.code.startsWith("CLOCK_");
}

/** La lectura se canceló porque quien la pidió ya no la necesita (p. ej. cambió la búsqueda). */
export function isAbortError(error: unknown) {
  return error instanceof DOMException && error.name === "AbortError";
}

const abortError = () => new DOMException("La consulta se canceló.", "AbortError");

/** Espera `ms`; devuelve false si la señal se abortó antes. */
function pause(ms: number, signal: AbortSignal) {
  return new Promise<boolean>((resolve) => {
    if (signal.aborted) return resolve(false);
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export type ColdStartReadOptions = {
  /** Cancelación de quien pide (sin AbortSignal.any: iPadOS anteriores no lo tienen). */
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Esperas entre reintentos transitorios; vacío = un solo intento. */
  retryDelaysMs?: readonly number[];
};

/**
 * Ejecuta una lectura con un plazo TOTAL (incluye reintentos y esperas):
 * - al vencer, aborta el request en vuelo y falla con RequestTimeoutError, sin
 *   otro intento (evita mandar una copia mientras el anterior sigue en curso);
 * - reintenta de a uno, nunca en paralelo, sólo fallas transitorias rápidas;
 * - cancelada por quien pide, falla con AbortError y no reintenta.
 * Cada intento reusa exactamente la misma lectura: no genera escrituras.
 */
export async function coldStartRead<T>(attempt: (signal: AbortSignal) => Promise<T>, options: ColdStartReadOptions = {}): Promise<T> {
  const { signal: outer, timeoutMs = COLD_START_READ_TIMEOUT_MS, retryDelaysMs = [] } = options;
  if (outer?.aborted) throw abortError();
  const controller = new AbortController();
  let timedOut = false;
  const onOuterAbort = () => controller.abort();
  outer?.addEventListener("abort", onOuterAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  // Lo que pasó primero manda: el plazo o la cancelación, nunca el error ni
  // el resultado derivados del abort (apiRequest podría verlo como falla de
  // red, o un cuerpo cortado como respuesta vacía).
  const interruption = () => (timedOut ? new RequestTimeoutError() : outer?.aborted ? abortError() : null);

  try {
    for (let index = 0; ; index += 1) {
      let failure: unknown;
      try {
        const value = await attempt(controller.signal);
        // El plazo o la cancelación pudieron llegar con las cabeceras ya
        // recibidas, cortando la lectura del cuerpo: apiRequest no lo
        // distingue de un cuerpo vacío. Lo que se devuelve nunca es eso.
        const late = interruption();
        if (late) throw late;
        return value;
      } catch (error) {
        failure = error;
      }
      const interrupted = interruption();
      if (interrupted) throw interrupted;
      const delay = retryDelaysMs[index];
      if (delay === undefined || !isTransientReadFailure(failure)) throw failure;
      if (!(await pause(delay, controller.signal))) throw interruption() ?? failure;
    }
  } finally {
    clearTimeout(timer);
    outer?.removeEventListener("abort", onOuterAbort);
  }
}
