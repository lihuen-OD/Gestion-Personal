import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { App } from "../../App";
import { clockDeviceStorage } from "./clockDeviceStorage";
import { clockDeviceSession } from "../../services/api/clockDeviceSession";

/**
 * docs/plans/DEVICE_IDLE_PRESENCE_PLAN.md (Commit 2, §7 "Inactividad" y
 * "Revocación"): con la app real (Gate + fichador + servicios + cliente HTTP),
 * un equipo ACTIVE abierto y ocioso no manda NINGUNA solicitud periódica al
 * backend. El tráfico sale sólo de la actividad real y siempre autenticado.
 * Sólo se simulan IndexedDB, el reloj, la Wake Lock API y el backend (fetch).
 */
vi.mock("./clockDeviceStorage", () => ({ clockDeviceStorage: { get: vi.fn(), set: vi.fn(), clear: vi.fn() } }));

const IDENTITY = { id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", secret: "s".repeat(43) };
const AUTHORIZATION = `ClockDevice ${IDENTITY.id}.${IDENTITY.secret}`;
const ANA = { id: "employee-1", dni: "30123456", firstName: "Ana", lastName: "Gomez", name: "Gomez, Ana" };
const THIRTY_MINUTES = 30 * 60_000;
const REVOKED = { error: { code: "CLOCK_DEVICE_REVOKED", message: "Este dispositivo fue deshabilitado por RRHH." } };

function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

type Call = { call: string; authorization: string | null };
let calls: Call[];
let revoked: boolean;
let visibility: DocumentVisibilityState;
let wakeLockRequest: ReturnType<typeof vi.fn>;
type Sentinel = { released: boolean; release: () => Promise<void>; addEventListener: (type: "release", listener: () => void) => void; listeners: Array<() => void> };
let sentinels: Sentinel[];

const flush = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const setVisibility = async (next: DocumentVisibilityState) => {
  visibility = next;
  // Como el sistema: al pasar a segundo plano libera la pantalla encendida.
  if (next === "hidden") for (const sentinel of sentinels.filter(({ released }) => !released)) {
    sentinel.released = true;
    sentinel.listeners.forEach((listener) => listener());
  }
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  await flush();
};

/** 30 minutos ociosos con lo que hace un kiosco real: pantalla que se apaga y vuelve, foco, red que se corta y vuelve. */
async function idleThirtyMinutes() {
  for (let minute = 0; minute < 30; minute += 1) {
    await flush(60_000);
    if (minute % 5 === 0) {
      await setVisibility("hidden");
      await flush(10_000);
      await setVisibility("visible");
      await act(async () => {
        window.dispatchEvent(new Event("focus"));
        window.dispatchEvent(new Event("pageshow"));
        window.dispatchEvent(new Event("offline"));
        window.dispatchEvent(new Event("online"));
      });
    }
  }
}

async function openKiosk() {
  render(<App pathname="/" />);
  await flush();
  expect(screen.getByLabelText("Buscar por nombre, apellido o DNI")).toBeInTheDocument();
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  vi.mocked(clockDeviceStorage.get).mockResolvedValue(IDENTITY);
  vi.mocked(clockDeviceStorage.clear).mockResolvedValue(undefined);
  vi.stubGlobal("matchMedia", vi.fn().mockReturnValue({ matches: true }));
  visibility = "visible";
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
  Object.defineProperty(navigator, "onLine", { value: true, configurable: true });
  sentinels = [];
  wakeLockRequest = vi.fn(async () => {
    const sentinel: Sentinel = {
      released: false,
      listeners: [],
      release: async () => { sentinel.released = true; },
      addEventListener: (_type, listener) => { sentinel.listeners.push(listener); },
    };
    sentinels.push(sentinel);
    return sentinel;
  });
  Object.defineProperty(navigator, "wakeLock", { value: { request: wakeLockRequest }, configurable: true });
  calls = [];
  revoked = false;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit = {}) => {
    const { pathname } = new URL(url);
    const call = `${init.method || "GET"} ${pathname.replace(/^\/api/, "")}`;
    calls.push({ call, authorization: new Headers(init.headers).get("authorization") });
    if (call === "GET /clock/device/status") return jsonResponse(200, { data: { id: IDENTITY.id, name: "Recepción", status: "ACTIVE" } });
    if (revoked) return jsonResponse(403, REVOKED);
    if (call === "GET /clock/employees") return jsonResponse(200, { data: [ANA] });
    if (call === "POST /clock/status") return jsonResponse(200, { data: { employee: ANA, openShift: null } });
    return jsonResponse(404, { error: { code: "ROUTE_NOT_FOUND" } });
  }));
});

afterEach(() => {
  clockDeviceSession.end();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, "wakeLock");
  Reflect.deleteProperty(navigator, "onLine");
});

describe("Equipo ACTIVE ocioso — sin solicitudes periódicas", () => {
  it("30 minutos abierto (con pantalla apagada/encendida, foco y red intermitente): sólo la verificación inicial, cero heartbeat", async () => {
    await openKiosk();
    expect(calls.map(({ call }) => call)).toEqual(["GET /clock/device/status"]);

    await idleThirtyMinutes();

    expect(calls.map(({ call }) => call)).toEqual(["GET /clock/device/status"]);
    expect(calls.some(({ call }) => call.includes("heartbeat"))).toBe(false);
    // El modo kiosco sigue: reloj en pantalla, sesión abierta y Wake Lock pedido (y renovado al volver a primer plano).
    expect(screen.getByLabelText("Buscar por nombre, apellido o DNI")).toBeInTheDocument();
    expect(clockDeviceSession.isActive()).toBe(true);
    expect(wakeLockRequest).toHaveBeenCalledWith("screen");
    expect(wakeLockRequest.mock.calls.length).toBeGreaterThan(1);
    expect(sentinels[sentinels.length - 1]!.released).toBe(false);
  });

  it("después del reposo, la actividad real (búsqueda y jornada) sale autenticada con la credencial del equipo", async () => {
    await openKiosk();
    await idleThirtyMinutes();

    fireEvent.change(screen.getByLabelText("Buscar por nombre, apellido o DNI"), { target: { value: "Gomez" } });
    await flush(300);
    fireEvent.click(screen.getByRole("button", { name: /Gomez, Ana/ }));
    await flush();

    expect(calls.map(({ call }) => call)).toEqual(["GET /clock/device/status", "GET /clock/employees", "POST /clock/status"]);
    for (const { call, authorization } of calls) expect(authorization, call).toBe(AUTHORIZATION);
  });

  it("revocado mientras está ocioso: sigue mostrando el reloj sin consultar; la primera búsqueda recibe 403 y bloquea sin reintentos", async () => {
    await openKiosk();
    revoked = true;
    await idleThirtyMinutes();
    expect(screen.getByLabelText("Buscar por nombre, apellido o DNI")).toBeInTheDocument();
    expect(calls).toHaveLength(1);

    fireEvent.change(screen.getByLabelText("Buscar por nombre, apellido o DNI"), { target: { value: "Gomez" } });
    await flush(300);
    expect(screen.getByRole("heading", { name: "Dispositivo deshabilitado" })).toBeInTheDocument();
    expect(screen.queryByText("Gomez")).not.toBeInTheDocument();
    expect(clockDeviceSession.isActive()).toBe(false);
    expect(calls.map(({ call }) => call)).toEqual(["GET /clock/device/status", "GET /clock/employees"]);

    await idleThirtyMinutes();
    expect(calls).toHaveLength(2);
    expect(clockDeviceStorage.clear).not.toHaveBeenCalled();
  });
});
