import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { ClockDeviceGate, MANUAL_APPROVAL_HINT, PAIRING_WINDOW_MS, POLL_INTERRUPTED_MESSAGE, approvalWaitMessage } from "./ClockDeviceGate";
import { clockDeviceStorage } from "./clockDeviceStorage";
import { ApiError, NetworkError } from "../../services/api/apiClient";
import { clockDeviceApiService, type ClockDeviceState } from "../../services/api/clockDeviceApiService";
import { clockDeviceSession } from "../../services/api/clockDeviceSession";

/**
 * docs/plans/DEVICE_IDLE_PRESENCE_PLAN.md (Etapa 3, `perf(fichador): bound
 * pending-device polling`): un equipo PENDING consulta la aprobación cada 7,5 s
 * sólo durante la vinculación activa (código en memoria) y como mucho diez
 * minutos desde que se generó o renovó el código. Fuera de esa ventana no hay
 * temporizadores ni listeners de red: la aprobación se consulta a pedido.
 * Temporizadores y reloj simulados; servicios del dispositivo simulados.
 */
vi.mock("./clockDeviceStorage", () => ({ clockDeviceStorage: { get: vi.fn(), set: vi.fn(), clear: vi.fn() } }));
vi.mock("../../services/api/clockDeviceApiService", () => ({ clockDeviceApiService: { register: vi.fn(), status: vi.fn(), refreshPairing: vi.fn() } }));

const IDENTITY = { id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", secret: "s".repeat(43) };
const NOW = new Date("2026-11-11T18:00:00.000Z");
const POLL_MS = 7_500;
const device = (status: ClockDeviceState["status"]): ClockDeviceState => ({ id: IDENTITY.id, name: "Recepción", status });

const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const statusCalls = () => vi.mocked(clockDeviceApiService.status).mock.calls.length;
const goOnline = () => act(() => { window.dispatchEvent(new Event("online")); });
const fichador = () => screen.queryByText("Fichador de personal");
const waitingPill = () => screen.queryByText("Se habilita sola cuando RRHH lo apruebe");
const shownCode = () => document.querySelector(".pairing-code")?.textContent ?? null;
const checkButton = () => screen.getByRole("button", { name: "Consultar aprobación" });
/** Avanza en pasos de un tick para que cada consulta se resuelva antes de la siguiente. */
async function advanceInTicks(ms: number) {
  for (let elapsed = 0; elapsed < ms; elapsed += POLL_MS) await advance(Math.min(POLL_MS, ms - elapsed));
}

let addSpy: { mock: { calls: unknown[][] } };
let removeSpy: { mock: { calls: unknown[][] } };
/** Listeners de "online" que siguen registrados en window. */
const onlineListeners = () => addSpy.mock.calls.filter((args) => args[0] === "online").length - removeSpy.mock.calls.filter((args) => args[0] === "online").length;

/** Configuración nueva: el servidor entrega el código y empieza la ventana. */
async function pairNewDevice() {
  vi.mocked(clockDeviceStorage.get).mockResolvedValue(undefined);
  vi.mocked(clockDeviceApiService.register).mockResolvedValue({ identity: IDENTITY, device: { id: IDENTITY.id, name: null, status: "PENDING", pairingCode: "K7Q4-M2XB", pairingExpiresAt: "2026-11-11T18:10:00.000Z" } });
  render(<ClockDeviceGate><h1>Fichador de personal</h1></ClockDeviceGate>);
  await advance(0);
  fireEvent.click(screen.getByRole("button", { name: "Configurar dispositivo" }));
  await advance(0);
  expect(shownCode()).toBe("K7Q4-M2XB");
}

/** Recarga de un equipo PENDING: identidad guardada, sin código en memoria. */
async function reloadPendingDevice() {
  vi.mocked(clockDeviceStorage.get).mockResolvedValue(IDENTITY);
  render(<ClockDeviceGate><h1>Fichador de personal</h1></ClockDeviceGate>);
  await advance(0);
  expect(screen.getByRole("heading", { name: "Esperando aprobación" })).toBeInTheDocument();
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  vi.setSystemTime(NOW);
  vi.stubGlobal("matchMedia", vi.fn().mockReturnValue({ matches: true }));
  vi.mocked(clockDeviceApiService.status).mockResolvedValue(device("PENDING"));
  addSpy = vi.spyOn(window, "addEventListener");
  removeSpy = vi.spyOn(window, "removeEventListener");
});

afterEach(() => {
  clockDeviceSession.end();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Ventana de vinculación — consulta automática acotada", () => {
  it("consulta cada 7,5 s y a los diez minutos corta intervalo, plazo y listener de red; el código sigue a la vista", async () => {
    await pairNewDevice();
    expect(statusCalls()).toBe(0);
    await advance(POLL_MS - 1);
    expect(statusCalls()).toBe(0);
    await advance(1);
    expect(statusCalls()).toBe(1);
    expect(waitingPill()).toBeInTheDocument();
    expect(onlineListeners()).toBe(1);

    await advanceInTicks(PAIRING_WINDOW_MS - POLL_MS);
    const atClose = statusCalls();
    expect(atClose).toBe(Math.floor(PAIRING_WINDOW_MS / POLL_MS) - 1); // el tick de los 10:00 ya ve la ventana cerrada
    expect(vi.getTimerCount()).toBe(0);
    expect(onlineListeners()).toBe(0);

    // Afuera de la ventana: ni el tiempo ni la red consultan.
    await advance(60 * 60_000);
    goOnline();
    await advance(0);
    expect(statusCalls()).toBe(atClose);
    // Sin afirmar que el código venció (F6-08): se ofrece la consulta manual y la renovación.
    expect(waitingPill()).not.toBeInTheDocument();
    expect(screen.getByText(MANUAL_APPROVAL_HINT)).toBeInTheDocument();
    expect(shownCode()).toBe("K7Q4-M2XB");
    expect(screen.queryByText(/venció|vencido|expir/i)).not.toBeInTheDocument();
    expect(checkButton()).toBeEnabled();
    expect(screen.getByRole("button", { name: "Generar código nuevo" })).toBeEnabled();
  });

  it("aprobado durante la ventana: habilita el fichador y no queda ninguna consulta", async () => {
    await pairNewDevice();
    await advanceInTicks(3 * POLL_MS);
    vi.mocked(clockDeviceApiService.status).mockResolvedValue(device("ACTIVE"));
    await advance(POLL_MS);
    expect(fichador()).toBeInTheDocument();
    expect(clockDeviceSession.isActive()).toBe(true);
    const calls = statusCalls();
    await advance(PAIRING_WINDOW_MS);
    goOnline();
    await advance(0);
    expect(statusCalls()).toBe(calls);
    expect(onlineListeners()).toBe(0);
  });

  it("«Generar código nuevo» abre una ventana nueva de diez minutos", async () => {
    await pairNewDevice();
    await advanceInTicks(PAIRING_WINDOW_MS);
    const closed = statusCalls();
    vi.mocked(clockDeviceApiService.refreshPairing).mockResolvedValue({ pairingCode: "P3X9-D6WR", pairingExpiresAt: "2026-11-11T19:20:00.000Z" });
    fireEvent.click(screen.getByRole("button", { name: "Generar código nuevo" }));
    await advance(0);
    expect(shownCode()).toBe("P3X9-D6WR");
    expect(waitingPill()).toBeInTheDocument();
    expect(screen.queryByText(MANUAL_APPROVAL_HINT)).not.toBeInTheDocument();

    await advance(POLL_MS);
    expect(statusCalls()).toBe(closed + 1);
    await advanceInTicks(PAIRING_WINDOW_MS);
    const reclosed = statusCalls();
    expect(reclosed - closed).toBe(Math.floor(PAIRING_WINDOW_MS / POLL_MS) - 1);
    await advance(30 * 60_000);
    expect(statusCalls()).toBe(reclosed);
  });

  it("renovar a mitad de la ventana la reinicia desde la renovación", async () => {
    await pairNewDevice();
    await advanceInTicks(8 * 60_000);
    vi.mocked(clockDeviceApiService.refreshPairing).mockResolvedValue({ pairingCode: "P3X9-D6WR", pairingExpiresAt: "2026-11-11T18:18:00.000Z" });
    fireEvent.click(screen.getByRole("button", { name: "Generar código nuevo" }));
    await advance(0);
    await advanceInTicks(9 * 60_000); // 17 min desde el primer código, 9 desde la renovación
    expect(waitingPill()).toBeInTheDocument();
    const before = statusCalls();
    await advanceInTicks(POLL_MS);
    expect(statusCalls()).toBe(before + 1);
  });

  it("iOS en segundo plano: si los temporizadores llegan tarde, la ventana ya pasada no consulta", async () => {
    await pairNewDevice();
    await advanceInTicks(2 * POLL_MS);
    const calls = statusCalls();
    // El JS se durmió 11 minutos: el reloj avanzó sin disparar temporizadores.
    vi.setSystemTime(Date.now() + 11 * 60_000);
    goOnline();
    await advance(0);
    await advance(POLL_MS);
    expect(statusCalls()).toBe(calls);
    expect(screen.getByText(MANUAL_APPROVAL_HINT)).toBeInTheDocument();
    expect(onlineListeners()).toBe(0);
  });

  it("sin Internet dentro de la ventana: avisa, consulta en el acto al volver la red y habilita si ya fue aprobado", async () => {
    await pairNewDevice();
    vi.mocked(clockDeviceApiService.status).mockRejectedValue(new NetworkError());
    await advanceInTicks(2 * POLL_MS);
    expect(screen.getByText(POLL_INTERRUPTED_MESSAGE)).toBeInTheDocument();
    expect(fichador()).not.toBeInTheDocument();

    vi.mocked(clockDeviceApiService.status).mockResolvedValue(device("ACTIVE"));
    const before = statusCalls();
    goOnline();
    await advance(0);
    expect(statusCalls()).toBe(before + 1);
    expect(fichador()).toBeInTheDocument();
  });

  it("sin Internet hasta el final de la ventana: no sigue consultando y al volver la red pide la consulta manual", async () => {
    await pairNewDevice();
    vi.mocked(clockDeviceApiService.status).mockRejectedValue(new NetworkError());
    await advanceInTicks(PAIRING_WINDOW_MS);
    const calls = statusCalls();
    expect(screen.queryByText(POLL_INTERRUPTED_MESSAGE)).not.toBeInTheDocument();
    expect(screen.getByText(MANUAL_APPROVAL_HINT)).toBeInTheDocument();

    vi.mocked(clockDeviceApiService.status).mockResolvedValue(device("ACTIVE"));
    goOnline();
    await advance(5 * 60_000);
    expect(statusCalls()).toBe(calls);
    fireEvent.click(checkButton());
    await advance(0);
    expect(statusCalls()).toBe(calls + 1);
    expect(fichador()).toBeInTheDocument();
  });
});

describe("Recarga de un equipo PENDING (sin código en memoria)", () => {
  it("una sola verificación inicial y ninguna consulta periódica, ni con el tiempo ni con la red", async () => {
    await reloadPendingDevice();
    expect(statusCalls()).toBe(1);
    expect(screen.getByText(MANUAL_APPROVAL_HINT)).toBeInTheDocument();
    expect(waitingPill()).not.toBeInTheDocument();
    expect(onlineListeners()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);

    await advance(60 * 60_000);
    goOnline();
    await advance(0);
    expect(statusCalls()).toBe(1);
  });

  it("«Consultar aprobación» hace una consulta real; aprobado, habilita el fichador", async () => {
    await reloadPendingDevice();
    fireEvent.click(checkButton());
    await advance(0);
    expect(statusCalls()).toBe(2);
    expect(screen.getByRole("heading", { name: "Esperando aprobación" })).toBeInTheDocument();
    // Seguir PENDING no abre una ventana automática.
    await advance(30 * 60_000);
    expect(statusCalls()).toBe(2);

    vi.mocked(clockDeviceApiService.status).mockResolvedValue(device("ACTIVE"));
    fireEvent.click(checkButton());
    await advance(0);
    expect(fichador()).toBeInTheDocument();
    expect(clockDeviceSession.isActive()).toBe(true);
  });

  it("«Consultar aprobación» sin red: muestra el error, sigue esperando y no programa reintentos", async () => {
    await reloadPendingDevice();
    vi.mocked(clockDeviceApiService.status).mockRejectedValue(new NetworkError());
    fireEvent.click(checkButton());
    await advance(0);
    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Esperando aprobación" })).toBeInTheDocument();
    expect(checkButton()).toBeEnabled();
    await advance(30 * 60_000);
    goOnline();
    await advance(0);
    expect(statusCalls()).toBe(2);
  });

  it("«Consultar aprobación» con revocado: muestra el bloqueo y no habilita", async () => {
    await reloadPendingDevice();
    vi.mocked(clockDeviceApiService.status).mockResolvedValueOnce(device("REVOKED"));
    fireEvent.click(checkButton());
    await advance(0);
    expect(screen.getByRole("heading", { name: "Dispositivo deshabilitado" })).toBeInTheDocument();
    expect(fichador()).not.toBeInTheDocument();
  });

  it("«Consultar aprobación» con 401: autorización perdida, sin borrar la identidad", async () => {
    await reloadPendingDevice();
    vi.mocked(clockDeviceApiService.status).mockRejectedValue(new ApiError("x", "CLOCK_DEVICE_INVALID_CREDENTIAL", 401));
    fireEvent.click(checkButton());
    await advance(0);
    expect(screen.getByRole("heading", { name: "Autorización perdida" })).toBeInTheDocument();
    expect(clockDeviceStorage.clear).not.toHaveBeenCalled();
  });

  it("toques repetidos con una consulta en vuelo hacen una sola", async () => {
    await reloadPendingDevice();
    let release: (value: ClockDeviceState) => void = () => undefined;
    vi.mocked(clockDeviceApiService.status).mockImplementation(() => new Promise((resolve) => { release = resolve; }));
    fireEvent.click(checkButton());
    await advance(0);
    expect(screen.getByRole("button", { name: /Consultando…/ })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: /Consultando…/ }));
    await advance(0);
    expect(statusCalls()).toBe(2);
    await act(async () => { release(device("PENDING")); await vi.advanceTimersByTimeAsync(0); });
    expect(checkButton()).toBeEnabled();
  });
});

describe("Consulta manual y automática no se superponen", () => {
  it("con una consulta manual en vuelo, el tick automático no sale", async () => {
    await pairNewDevice();
    let release: (value: ClockDeviceState) => void = () => undefined;
    vi.mocked(clockDeviceApiService.status).mockImplementation(() => new Promise((resolve) => { release = resolve; }));
    fireEvent.click(checkButton());
    await advance(0);
    expect(statusCalls()).toBe(1);
    await advance(3 * POLL_MS);
    expect(statusCalls()).toBe(1);
    await act(async () => { release(device("PENDING")); await vi.advanceTimersByTimeAsync(0); });
    vi.mocked(clockDeviceApiService.status).mockResolvedValue(device("PENDING"));
    await advance(POLL_MS);
    expect(statusCalls()).toBe(2);
  });
});

describe("«Consultar aprobación» respeta la espera del servidor (429)", () => {
  const rateLimited = (seconds: number) => new ApiError("Hay demasiadas solicitudes.", "RATE_LIMITED", 429, seconds);

  it("durante el Retry-After no sale ninguna consulta aunque se toque repetidamente; muestra cuánto falta y al terminar vuelve a consultar", async () => {
    await reloadPendingDevice();
    vi.mocked(clockDeviceApiService.status).mockRejectedValueOnce(rateLimited(30));
    fireEvent.click(checkButton());
    await advance(0);
    expect(statusCalls()).toBe(2);
    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(screen.getByText(approvalWaitMessage(30))).toBeInTheDocument();
    expect(checkButton()).toBeDisabled();

    for (let tap = 0; tap < 5; tap += 1) fireEvent.click(checkButton());
    await advance(10_000);
    for (let tap = 0; tap < 5; tap += 1) fireEvent.click(checkButton());
    await advance(0);
    expect(statusCalls()).toBe(2);
    expect(screen.getByText(approvalWaitMessage(20))).toBeInTheDocument();

    await advance(19_000);
    expect(checkButton()).toBeDisabled();
    expect(statusCalls()).toBe(2);
    await advance(1_000);
    expect(checkButton()).toBeEnabled();
    expect(screen.queryByText(/Podés volver a consultar/)).not.toBeInTheDocument();

    vi.mocked(clockDeviceApiService.status).mockResolvedValue(device("ACTIVE"));
    fireEvent.click(checkButton());
    await advance(0);
    expect(statusCalls()).toBe(3);
    expect(fichador()).toBeInTheDocument();
  });

  it("un 429 de la consulta automática también bloquea la manual hasta el fin de la espera", async () => {
    await pairNewDevice();
    vi.mocked(clockDeviceApiService.status).mockRejectedValueOnce(rateLimited(60));
    await advance(POLL_MS);
    expect(statusCalls()).toBe(1);
    expect(checkButton()).toBeDisabled();
    expect(screen.getByText(approvalWaitMessage(60))).toBeInTheDocument();
    fireEvent.click(checkButton());
    await advanceInTicks(52_500); // ticks automáticos dentro de la espera tampoco salen
    expect(statusCalls()).toBe(1);
    await advance(POLL_MS);
    expect(checkButton()).toBeEnabled();
    expect(statusCalls()).toBe(2);
  });

  it("un 429 sin Retry-After no deja el botón bloqueado", async () => {
    await reloadPendingDevice();
    vi.mocked(clockDeviceApiService.status).mockRejectedValueOnce(new ApiError("Hay demasiadas solicitudes.", "RATE_LIMITED", 429));
    fireEvent.click(checkButton());
    await advance(0);
    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(checkButton()).toBeEnabled();
    expect(screen.queryByText(/Podés volver a consultar/)).not.toBeInTheDocument();
  });
});
