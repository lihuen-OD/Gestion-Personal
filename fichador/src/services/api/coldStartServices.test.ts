import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RequestTimeoutError } from "./apiClient";
import { clockDeviceApiService } from "./clockDeviceApiService";
import { clockDeviceSession } from "./clockDeviceSession";
import { COLD_START_READ_TIMEOUT_MS } from "./coldStartRead";
import { timeClockApiService } from "./timeClockApiService";

// Búsqueda y verificación del equipo contra un backend que despierta
// (docs/plans/DEVICE_IDLE_PRESENCE_PLAN.md §7 "Cold start"): fetch simulado,
// cliente, credencial y sesión reales.

const IDENTITY = { id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", secret: "s".repeat(43) };
const ANA = { id: "employee-1", dni: "30123456", firstName: "Ana", lastName: "Gomez", name: "Gomez, Ana" };

function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}
/** Lo que suele devolver el proxy mientras el servicio arranca: sin JSON ni código CLOCK_*. */
const proxyUnavailable = (status = 503) => new Response("Service Unavailable", { status, headers: { "content-type": "text/plain" } });
/** fetch que no responde hasta que se aborta su señal. */
const hangingFetch = (_url: string, init?: RequestInit) => new Promise<Response>((_, reject) => {
  init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
});

/**
 * fetch que entrega las cabeceras (200 JSON) y un cuerpo incompleto que sólo
 * termina con error al abortarse la señal, como un fetch real cortado a mitad
 * de response.json().
 */
const headersThenHangingBody = (_url: string, init?: RequestInit) => {
  const body = new ReadableStream<Uint8Array>({
    start(stream) {
      stream.enqueue(new TextEncoder().encode('{"data":'));
      init?.signal?.addEventListener("abort", () => stream.error(new DOMException("aborted", "AbortError")), { once: true });
    },
  });
  return Promise.resolve(new Response(body, { status: 200, headers: { "content-type": "application/json" } }));
};

let authFailures: ReturnType<typeof vi.fn<(failure: string) => void>>;
let unsubscribe: () => void;

beforeEach(() => {
  vi.useFakeTimers();
  clockDeviceSession.start(IDENTITY);
  authFailures = vi.fn<(failure: string) => void>();
  unsubscribe = clockDeviceSession.onAuthFailure(authFailures);
});

afterEach(() => {
  unsubscribe();
  clockDeviceSession.end();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("búsqueda de empleados en arranque en frío", () => {
  it("503 del proxy seguido de éxito: misma búsqueda reintentada, sesión intacta", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(proxyUnavailable()).mockResolvedValueOnce(jsonResponse(200, { data: [ANA] }));
    vi.stubGlobal("fetch", fetchMock);

    const search = timeClockApiService.searchEmployees(" ana ");
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(search).resolves.toEqual([ANA]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0]![0]).toBe(fetchMock.mock.calls[1]![0]);
    expect((fetchMock.mock.calls[1]![1] as RequestInit).method).toBe("GET");
    expect(clockDeviceSession.isActive()).toBe(true);
    expect(authFailures).not.toHaveBeenCalled();
  });

  it("error de red seguido de éxito", async () => {
    const fetchMock = vi.fn().mockRejectedValueOnce(new TypeError("Failed to fetch")).mockResolvedValueOnce(jsonResponse(200, { data: [ANA] }));
    vi.stubGlobal("fetch", fetchMock);

    const search = timeClockApiService.searchEmployees("ana");
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(search).resolves.toEqual([ANA]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("tres 503 seguidos: devuelve el error sin invalidar identidad ni sesión", async () => {
    const fetchMock = vi.fn().mockImplementation(async () => proxyUnavailable());
    vi.stubGlobal("fetch", fetchMock);

    const search = timeClockApiService.searchEmployees("ana");
    const outcome = expect(search).rejects.toMatchObject({ name: "ApiError", status: 503 });
    await vi.advanceTimersByTimeAsync(4_000);
    await outcome;
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(clockDeviceSession.isActive()).toBe(true);
    expect(authFailures).not.toHaveBeenCalled();
  });

  it("timeout total: un solo request, error recuperable y la sesión sigue abierta", async () => {
    const fetchMock = vi.fn(hangingFetch);
    vi.stubGlobal("fetch", fetchMock);

    const search = timeClockApiService.searchEmployees("ana");
    const outcome = expect(search).rejects.toBeInstanceOf(RequestTimeoutError);
    await vi.advanceTimersByTimeAsync(COLD_START_READ_TIMEOUT_MS);
    await outcome;
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect((fetchMock.mock.calls[0]![1] as RequestInit).signal!.aborted).toBe(true);
    expect(clockDeviceSession.isActive()).toBe(true);
    expect(authFailures).not.toHaveBeenCalled();
  });

  it("vence el plazo con las cabeceras recibidas y el cuerpo a medias: timeout recuperable, sin reintento", async () => {
    const fetchMock = vi.fn(headersThenHangingBody);
    vi.stubGlobal("fetch", fetchMock);

    const search = timeClockApiService.searchEmployees("ana");
    const outcome = expect(search).rejects.toBeInstanceOf(RequestTimeoutError);
    await vi.advanceTimersByTimeAsync(COLD_START_READ_TIMEOUT_MS);
    await outcome;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(clockDeviceSession.isActive()).toBe(true);
    expect(authFailures).not.toHaveBeenCalled();
  });

  it("cancelada con las cabeceras recibidas y el cuerpo a medias: AbortError, no una respuesta vacía", async () => {
    vi.stubGlobal("fetch", vi.fn(headersThenHangingBody));
    const controller = new AbortController();

    const search = timeClockApiService.searchEmployees("ana", { signal: controller.signal });
    const outcome = expect(search).rejects.toMatchObject({ name: "AbortError" });
    await vi.advanceTimersByTimeAsync(1_000);
    controller.abort();
    await outcome;
  });

  it.each([
    [403, "CLOCK_DEVICE_REVOKED"],
    [401, "CLOCK_DEVICE_INVALID_CREDENTIAL"],
  ])("un %i %s no se reintenta y cierra la sesión", async (status, code) => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(status, { error: { code, message: "rechazado" } }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(timeClockApiService.searchEmployees("ana")).rejects.toMatchObject({ code });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(clockDeviceSession.isActive()).toBe(false);
    expect(authFailures).toHaveBeenCalledWith(code);
  });

  it("un 429 no se reintenta y no toca la sesión", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(429, { error: { code: "CLOCK_SEARCH_RATE_LIMITED", message: "x", retryAfterSeconds: 30 } }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(timeClockApiService.searchEmployees("ana")).rejects.toMatchObject({ status: 429 });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(clockDeviceSession.isActive()).toBe(true);
  });

  it("un 503 que trae un código de credencial no cierra la sesión (sólo 401/403 lo hacen)", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(503, { error: { code: "CLOCK_DEVICE_REVOKED", message: "x" } }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(timeClockApiService.searchEmployees("ana")).rejects.toMatchObject({ status: 503 });
    expect(clockDeviceSession.isActive()).toBe(true);
    expect(authFailures).not.toHaveBeenCalled();
  });

  it("cancelada por la página: aborta el fetch, AbortError y sin reintento", async () => {
    const fetchMock = vi.fn(hangingFetch);
    vi.stubGlobal("fetch", fetchMock);
    const controller = new AbortController();

    const search = timeClockApiService.searchEmployees("ana", { signal: controller.signal });
    const outcome = expect(search).rejects.toMatchObject({ name: "AbortError" });
    await vi.advanceTimersByTimeAsync(5_000);
    controller.abort();
    await outcome;
    expect((fetchMock.mock.calls[0]![1] as RequestInit).signal!.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(COLD_START_READ_TIMEOUT_MS);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(clockDeviceSession.isActive()).toBe(true);
  });
});

describe("verificación inicial del dispositivo en arranque en frío", () => {
  it("espera hasta 90 s y responde el estado real", async () => {
    let respond: (response: Response) => void = () => undefined;
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => { respond = resolve; })));

    const status = clockDeviceApiService.status(IDENTITY);
    const settled = vi.fn();
    void status.then(settled, settled);
    await vi.advanceTimersByTimeAsync(COLD_START_READ_TIMEOUT_MS - 1_000);
    expect(settled).not.toHaveBeenCalled();
    respond(jsonResponse(200, { data: { id: IDENTITY.id, name: null, status: "ACTIVE" } }));
    await expect(status).resolves.toMatchObject({ status: "ACTIVE" });
  });

  it("cabeceras recibidas y cuerpo a medias al vencer el plazo: timeout, no un estado vacío", async () => {
    const fetchMock = vi.fn(headersThenHangingBody);
    vi.stubGlobal("fetch", fetchMock);

    const status = clockDeviceApiService.status(IDENTITY);
    const outcome = expect(status).rejects.toBeInstanceOf(RequestTimeoutError);
    await vi.advanceTimersByTimeAsync(COLD_START_READ_TIMEOUT_MS);
    await outcome;
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("sin respuesta en 90 s falla con timeout (no es un rechazo de credencial)", async () => {
    const fetchMock = vi.fn(hangingFetch);
    vi.stubGlobal("fetch", fetchMock);

    const status = clockDeviceApiService.status(IDENTITY);
    const outcome = expect(status).rejects.toBeInstanceOf(RequestTimeoutError);
    await vi.advanceTimersByTimeAsync(COLD_START_READ_TIMEOUT_MS);
    await outcome;
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
