import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, NetworkError, RequestTimeoutError } from "./apiClient";
import { COLD_START_READ_TIMEOUT_MS, TRANSIENT_RETRY_DELAYS_MS, coldStartRead, isTransientReadFailure } from "./coldStartRead";

// docs/plans/DEVICE_IDLE_PRESENCE_PLAN.md §2 y §7 "Cold start".

/** Un intento que sólo termina cuando se aborta su señal (servidor que no responde). */
const hanging = (signal: AbortSignal) => new Promise<never>((_, reject) => {
  signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
});

const unavailable = (status = 503, code = "API_ERROR") => new ApiError("caído", code, status);

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("isTransientReadFailure", () => {
  it.each([
    ["error de red", new NetworkError(), true],
    ["502 sin código", unavailable(502), true],
    ["503 sin código", unavailable(503), true],
    ["504 sin código", unavailable(504), true],
    ["503 con código CLOCK_*", unavailable(503, "CLOCK_DEVICE_REVOKED"), false],
    ["500", unavailable(500), false],
    ["401", new ApiError("x", "CLOCK_DEVICE_INVALID_CREDENTIAL", 401), false],
    ["403", new ApiError("x", "CLOCK_DEVICE_REVOKED", 403), false],
    ["429", new ApiError("x", "CLOCK_SEARCH_RATE_LIMITED", 429), false],
    ["400 de validación", new ApiError("x", "VALIDATION_ERROR", 400), false],
    ["timeout", new RequestTimeoutError(), false],
    ["abort", new DOMException("aborted", "AbortError"), false],
  ])("%s → %s", (_label, error, expected) => {
    expect(isTransientReadFailure(error)).toBe(expected);
  });
});

describe("coldStartRead", () => {
  it("un request retenido 60–89 s no da error y termina con la respuesta real", async () => {
    let finish: (value: string) => void = () => undefined;
    const attempt = vi.fn(() => new Promise<string>((resolve) => { finish = resolve; }));
    const settled = vi.fn();
    const read = coldStartRead(attempt).then(settled, settled);

    await vi.advanceTimersByTimeAsync(COLD_START_READ_TIMEOUT_MS - 1_000);
    expect(settled).not.toHaveBeenCalled();
    finish("ok");
    await read;
    expect(settled).toHaveBeenCalledWith("ok");
    expect(attempt).toHaveBeenCalledTimes(1);
  });

  it("al vencer los 90 s aborta el intento y falla con timeout, sin reintento duplicado", async () => {
    const signals: AbortSignal[] = [];
    const attempt = vi.fn((signal: AbortSignal) => { signals.push(signal); return hanging(signal); });
    const read = coldStartRead(attempt, { retryDelaysMs: TRANSIENT_RETRY_DELAYS_MS });
    const outcome = expect(read).rejects.toBeInstanceOf(RequestTimeoutError);

    await vi.advanceTimersByTimeAsync(COLD_START_READ_TIMEOUT_MS);
    await outcome;
    expect(attempt).toHaveBeenCalledTimes(1);
    expect(signals[0]!.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(attempt).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["503 rápido", unavailable(503)],
    ["502 rápido", unavailable(502)],
    ["504 rápido", unavailable(504)],
    ["error de red", new NetworkError()],
  ])("%s seguido de éxito: reintenta después de 1 s, de a uno", async (_label, failure) => {
    const attempt = vi.fn().mockRejectedValueOnce(failure).mockResolvedValueOnce("ok");
    const read = coldStartRead(attempt, { retryDelaysMs: TRANSIENT_RETRY_DELAYS_MS });

    await vi.advanceTimersByTimeAsync(999);
    expect(attempt).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(read).resolves.toBe("ok");
    expect(attempt).toHaveBeenCalledTimes(2);
  });

  it("como máximo tres intentos (esperas de 1 s y 3 s) y después devuelve la última falla", async () => {
    const attempt = vi.fn().mockRejectedValue(unavailable(503));
    const read = coldStartRead(attempt, { retryDelaysMs: TRANSIENT_RETRY_DELAYS_MS });
    const outcome = expect(read).rejects.toMatchObject({ status: 503 });

    await vi.advanceTimersByTimeAsync(1_000);
    expect(attempt).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2_999);
    expect(attempt).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    await outcome;
    expect(attempt).toHaveBeenCalledTimes(3);
  });

  it.each([
    ["401", new ApiError("x", "CLOCK_DEVICE_INVALID_CREDENTIAL", 401)],
    ["403", new ApiError("x", "CLOCK_DEVICE_REVOKED", 403)],
    ["429", new ApiError("x", "CLOCK_SEARCH_RATE_LIMITED", 429)],
    ["503 CLOCK_*", unavailable(503, "CLOCK_SOMETHING")],
    ["500", unavailable(500)],
  ])("%s no se reintenta", async (_label, failure) => {
    const attempt = vi.fn().mockRejectedValue(failure);
    await expect(coldStartRead(attempt, { retryDelaysMs: TRANSIENT_RETRY_DELAYS_MS })).rejects.toBe(failure);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(attempt).toHaveBeenCalledTimes(1);
  });

  it("un fallo transitorio cuya espera cruza el plazo termina en timeout sin otro intento", async () => {
    const attempt = vi.fn().mockRejectedValue(unavailable(503));
    const read = coldStartRead(attempt, { timeoutMs: 2_000, retryDelaysMs: TRANSIENT_RETRY_DELAYS_MS });
    const outcome = expect(read).rejects.toBeInstanceOf(RequestTimeoutError);

    await vi.advanceTimersByTimeAsync(2_000);
    await outcome;
    expect(attempt).toHaveBeenCalledTimes(2);
  });

  it("cancelada por quien pide: AbortError, el request se aborta y no se reintenta", async () => {
    const controller = new AbortController();
    const signals: AbortSignal[] = [];
    const attempt = vi.fn((signal: AbortSignal) => { signals.push(signal); return hanging(signal); });
    const read = coldStartRead(attempt, { signal: controller.signal, retryDelaysMs: TRANSIENT_RETRY_DELAYS_MS });
    const outcome = expect(read).rejects.toMatchObject({ name: "AbortError" });

    controller.abort();
    await outcome;
    expect(signals[0]!.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(COLD_START_READ_TIMEOUT_MS);
    expect(attempt).toHaveBeenCalledTimes(1);
  });

  it("cancelada durante la espera entre intentos: no sale el siguiente", async () => {
    const controller = new AbortController();
    const attempt = vi.fn().mockRejectedValue(unavailable(503));
    const read = coldStartRead(attempt, { signal: controller.signal, retryDelaysMs: TRANSIENT_RETRY_DELAYS_MS });
    const outcome = expect(read).rejects.toMatchObject({ name: "AbortError" });

    await vi.advanceTimersByTimeAsync(500);
    controller.abort();
    await outcome;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(attempt).toHaveBeenCalledTimes(1);
  });

  it("un intento que igual resuelve después del plazo (cuerpo cortado) es timeout, no éxito", async () => {
    // apiRequest convierte un cuerpo abortado en `null`: no debe llegar como respuesta.
    const attempt = vi.fn((signal: AbortSignal) => new Promise<null>((resolve) => {
      signal.addEventListener("abort", () => resolve(null), { once: true });
    }));
    const read = coldStartRead(attempt, { retryDelaysMs: TRANSIENT_RETRY_DELAYS_MS });
    const outcome = expect(read).rejects.toBeInstanceOf(RequestTimeoutError);

    await vi.advanceTimersByTimeAsync(COLD_START_READ_TIMEOUT_MS);
    await outcome;
    expect(attempt).toHaveBeenCalledTimes(1);
  });

  it("un intento que igual resuelve después de la cancelación es AbortError, no éxito", async () => {
    const controller = new AbortController();
    const attempt = vi.fn((signal: AbortSignal) => new Promise<null>((resolve) => {
      signal.addEventListener("abort", () => resolve(null), { once: true });
    }));
    const read = coldStartRead(attempt, { signal: controller.signal });
    const outcome = expect(read).rejects.toMatchObject({ name: "AbortError" });

    controller.abort();
    await outcome;
  });

  it("con la señal ya abortada no sale ningún request", async () => {
    const controller = new AbortController();
    controller.abort();
    const attempt = vi.fn();
    await expect(coldStartRead(attempt, { signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
    expect(attempt).not.toHaveBeenCalled();
  });
});
