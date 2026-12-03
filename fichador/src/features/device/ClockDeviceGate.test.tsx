import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ClockDeviceGate } from "./ClockDeviceGate";
import { clockDeviceStorage } from "./clockDeviceStorage";
import { ApiError, NetworkError, RequestTimeoutError } from "../../services/api/apiClient";
import { clockDeviceApiService } from "../../services/api/clockDeviceApiService";
import { clockDeviceSession } from "../../services/api/clockDeviceSession";
import { timeClockApiService } from "../../services/api/timeClockApiService";

vi.mock("./clockDeviceStorage", () => ({ clockDeviceStorage: { get: vi.fn(), set: vi.fn(), clear: vi.fn() } }));
vi.mock("../../services/api/clockDeviceApiService", () => ({ clockDeviceApiService: { register: vi.fn(), status: vi.fn(), refreshPairing: vi.fn() } }));

const IDENTITY = { id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", secret: "s".repeat(43) };
const device = (status: "PENDING" | "ACTIVE" | "REVOKED") => ({ id: IDENTITY.id, name: "Recepción", status });

function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function renderGate() {
  return render(<ClockDeviceGate><h1>Fichador de personal</h1></ClockDeviceGate>);
}

/** Simula el siguiente request operativo del fichador con la respuesta dada por el backend. */
async function nextOperationalRequest(status: number, code: string) {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(status, { error: { code, message: "rechazado" } })));
  await act(async () => { await timeClockApiService.searchEmployees("ana").catch(() => undefined); });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(clockDeviceStorage.clear).mockResolvedValue(undefined);
  // jsdom no implementa matchMedia; el Gate lo usa para detectar la PWA instalada.
  vi.stubGlobal("matchMedia", vi.fn().mockReturnValue({ matches: true }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  clockDeviceSession.end();
});

describe("ClockDeviceGate — sólo un ClockDevice ACTIVE opera (F6)", () => {
  it("sin identidad en IndexedDB muestra la configuración y no habilita requests operativos", async () => {
    vi.mocked(clockDeviceStorage.get).mockResolvedValue(undefined);
    renderGate();

    expect(await screen.findByRole("button", { name: "Configurar dispositivo" })).toBeInTheDocument();
    expect(screen.queryByText("Fichador de personal")).not.toBeInTheDocument();
    expect(clockDeviceSession.isActive()).toBe(false);
    expect(clockDeviceApiService.status).not.toHaveBeenCalled();
  });

  it("ACTIVE muestra el fichador con la sesión individual abierta", async () => {
    vi.mocked(clockDeviceStorage.get).mockResolvedValue(IDENTITY);
    vi.mocked(clockDeviceApiService.status).mockResolvedValue(device("ACTIVE"));
    renderGate();

    expect(await screen.findByText("Fichador de personal")).toBeInTheDocument();
    expect(clockDeviceSession.isActive()).toBe(true);
  });

  it("PENDING queda bloqueado sin sesión operativa", async () => {
    vi.mocked(clockDeviceStorage.get).mockResolvedValue(IDENTITY);
    vi.mocked(clockDeviceApiService.status).mockResolvedValue(device("PENDING"));
    renderGate();

    expect(await screen.findByRole("heading", { name: "Esperando aprobación" })).toBeInTheDocument();
    expect(screen.queryByText("Fichador de personal")).not.toBeInTheDocument();
    expect(clockDeviceSession.isActive()).toBe(false);
  });

  it("PENDING: el vencimiento del código usa la hora Argentina en 24 h (P1, Etapa 2)", async () => {
    vi.mocked(clockDeviceStorage.get).mockResolvedValue(IDENTITY);
    vi.mocked(clockDeviceApiService.status).mockResolvedValue(device("PENDING"));
    // 18:26 UTC = 15:26 en Argentina: nunca "03:26 p. m."
    vi.mocked(clockDeviceApiService.refreshPairing).mockResolvedValue({ pairingCode: "K7Q4M2", pairingExpiresAt: "2026-11-06T18:26:00.000Z" });
    renderGate();

    await userEvent.setup().click(await screen.findByRole("button", { name: "Generar código nuevo" }));

    expect(await screen.findByText("Vence a las 15:26")).toBeInTheDocument();
    expect(screen.queryByText(/p\. ?m\./)).not.toBeInTheDocument();
  });

  it("REVOKED al abrir: deshabilitado y sólo ofrece configurar como nuevo, con confirmación", async () => {
    const user = userEvent.setup();
    vi.mocked(clockDeviceStorage.get).mockResolvedValue(IDENTITY);
    vi.mocked(clockDeviceApiService.status).mockResolvedValue(device("REVOKED"));
    renderGate();

    expect(await screen.findByRole("heading", { name: "Dispositivo deshabilitado" })).toBeInTheDocument();
    expect(screen.getByText(/Este dispositivo fue deshabilitado por RRHH/)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Configurar como nuevo dispositivo" }));
    expect(screen.getByRole("alertdialog", { name: "Confirmar reconfiguración" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Cancelar" }));
    expect(clockDeviceStorage.clear).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Configurar como nuevo dispositivo" }));
    await user.click(screen.getByRole("button", { name: "Borrar y configurar" }));
    expect(clockDeviceStorage.clear).toHaveBeenCalledTimes(1);
    expect(await screen.findByRole("button", { name: "Configurar dispositivo" })).toBeInTheDocument();
  });

  it("RRHH revoca con la app abierta: el siguiente request cierra el fichador y no deja reintentar", async () => {
    vi.mocked(clockDeviceStorage.get).mockResolvedValue(IDENTITY);
    vi.mocked(clockDeviceApiService.status).mockResolvedValue(device("ACTIVE"));
    renderGate();
    await screen.findByText("Fichador de personal");

    await nextOperationalRequest(403, "CLOCK_DEVICE_REVOKED");

    expect(screen.getByRole("heading", { name: "Dispositivo deshabilitado" })).toBeInTheDocument();
    expect(screen.queryByText("Fichador de personal")).not.toBeInTheDocument();
    expect(clockDeviceSession.isActive()).toBe(false);
    await expect(timeClockApiService.status("employee-1")).rejects.toMatchObject({ code: "CLOCK_DEVICE_SESSION_MISSING" });
    expect(clockDeviceStorage.clear).not.toHaveBeenCalled();
  });

  it("credencial inválida en medio de la sesión: autorización perdida + reconfigurar con confirmación", async () => {
    const user = userEvent.setup();
    vi.mocked(clockDeviceStorage.get).mockResolvedValue(IDENTITY);
    vi.mocked(clockDeviceApiService.status).mockResolvedValue(device("ACTIVE"));
    renderGate();
    await screen.findByText("Fichador de personal");

    await nextOperationalRequest(401, "CLOCK_DEVICE_INVALID_CREDENTIAL");

    expect(screen.getByRole("heading", { name: "Autorización perdida" })).toBeInTheDocument();
    expect(screen.getByText("Este dispositivo perdió su autorización. Volvé a configurarlo.")).toBeInTheDocument();
    expect(screen.queryByText("Fichador de personal")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Reconfigurar dispositivo" }));
    expect(clockDeviceStorage.clear).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Borrar y configurar" }));
    expect(clockDeviceStorage.clear).toHaveBeenCalledTimes(1);
  });

  it("NOT_ACTIVE en medio de la sesión: bloquea y vuelve a preguntar el estado real", async () => {
    vi.mocked(clockDeviceStorage.get).mockResolvedValue(IDENTITY);
    vi.mocked(clockDeviceApiService.status).mockResolvedValueOnce(device("ACTIVE")).mockResolvedValueOnce(device("PENDING"));
    renderGate();
    await screen.findByText("Fichador de personal");

    await nextOperationalRequest(403, "CLOCK_DEVICE_NOT_ACTIVE");

    expect(await screen.findByRole("heading", { name: "Esperando aprobación" })).toBeInTheDocument();
    expect(screen.queryByText("Fichador de personal")).not.toBeInTheDocument();
    expect(clockDeviceApiService.status).toHaveBeenCalledTimes(2);
  });

  it("credencial inválida al abrir: no muestra el fichador y ofrece reconfigurar", async () => {
    vi.mocked(clockDeviceStorage.get).mockResolvedValue(IDENTITY);
    vi.mocked(clockDeviceApiService.status).mockRejectedValue(new ApiError("Este dispositivo perdió su autorización. Volvé a configurarlo.", "CLOCK_DEVICE_INVALID_CREDENTIAL", 401));
    renderGate();

    expect(await screen.findByRole("heading", { name: "Autorización perdida" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Reconfigurar dispositivo" })).toBeInTheDocument();
  });

  it("sin red al verificar: reintentar, nunca borrar ni ofrecer reconfigurar", async () => {
    const user = userEvent.setup();
    vi.mocked(clockDeviceStorage.get).mockResolvedValue(IDENTITY);
    vi.mocked(clockDeviceApiService.status).mockRejectedValueOnce(new NetworkError()).mockResolvedValueOnce(device("ACTIVE"));
    renderGate();

    expect(await screen.findByRole("heading", { name: "No pudimos verificar el dispositivo" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Reconfigurar|Configurar como nuevo/ })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Reintentar" }));
    await waitFor(() => expect(screen.getByText("Fichador de personal")).toBeInTheDocument());
    expect(clockDeviceStorage.clear).not.toHaveBeenCalled();
  });
});

// Etapa 4 del rediseño: la presentación refleja sólo el estado confirmado.
describe("ClockDeviceGate — presentación (Etapa 4)", () => {
  it("mientras reintenta conserva la pantalla de error ocupada: nunca muestra 'Configurar este dispositivo'", async () => {
    const user = userEvent.setup();
    vi.mocked(clockDeviceStorage.get).mockResolvedValue(IDENTITY);
    let answer: (value: ReturnType<typeof device>) => void = () => undefined;
    vi.mocked(clockDeviceApiService.status)
      .mockRejectedValueOnce(new NetworkError())
      .mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    renderGate();

    await user.click(await screen.findByRole("button", { name: "Reintentar" }));

    expect(screen.getByRole("heading", { name: "No pudimos verificar el dispositivo" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Verificando…" })).toBeDisabled();
    expect(screen.queryByRole("heading", { name: "Configurar este dispositivo" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Configurar dispositivo" })).not.toBeInTheDocument();
    expect(screen.queryByText("Fichador de personal")).not.toBeInTheDocument();

    await act(async () => { answer(device("PENDING")); });
    expect(await screen.findByRole("heading", { name: "Esperando aprobación" })).toBeInTheDocument();
  });

  it("el código de vinculación se anuncia deletreado y se muestra en casillas", async () => {
    vi.mocked(clockDeviceStorage.get).mockResolvedValue(undefined);
    vi.mocked(clockDeviceApiService.register).mockResolvedValue({ identity: IDENTITY, device: { ...device("PENDING"), pairingCode: "ABCD-2345", pairingExpiresAt: "2026-11-06T18:26:00.000Z" } });
    renderGate();

    await userEvent.setup().click(await screen.findByRole("button", { name: "Configurar dispositivo" }));

    const pairing = await screen.findByRole("region", { name: "Código de vinculación" });
    expect(pairing).toHaveTextContent("A B C D, 2 3 4 5");
    expect(pairing.querySelectorAll(".pairing-char")).toHaveLength(8);
    expect(pairing.querySelector(".pairing-code")).toHaveAttribute("aria-hidden", "true");
    expect(screen.getByRole("status")).toHaveTextContent("Se habilita sola cuando RRHH lo apruebe");
    expect(clockDeviceSession.isActive()).toBe(false);
  });

  it("la confirmación lleva el foco a 'Cancelar' y, al cancelar, vuelve al botón que la abrió", async () => {
    const user = userEvent.setup();
    vi.mocked(clockDeviceStorage.get).mockResolvedValue(IDENTITY);
    vi.mocked(clockDeviceApiService.status).mockResolvedValue(device("REVOKED"));
    renderGate();

    await user.click(await screen.findByRole("button", { name: "Configurar como nuevo dispositivo" }));
    expect(screen.getByRole("button", { name: "Cancelar" })).toHaveFocus();

    await user.keyboard("{Enter}");
    expect(screen.getByRole("button", { name: "Configurar como nuevo dispositivo" })).toHaveFocus();
    expect(clockDeviceStorage.clear).not.toHaveBeenCalled();
  });
});

// F9 (docs/decisions/FICHADOR_STANDALONE_PWA_PLAN.md §28): el Gate es el único
// que manda heartbeats, y sólo con la sesión operativa abierta.
describe("ClockDeviceGate — heartbeat (F9)", () => {
  const heartbeatCalls = () => vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith("/clock/heartbeat"));

  it("ACTIVE: manda el heartbeat al abrir, con la credencial del equipo", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(200, { data: { device: device("ACTIVE"), serverTime: new Date().toISOString() } })));
    vi.mocked(clockDeviceStorage.get).mockResolvedValue(IDENTITY);
    vi.mocked(clockDeviceApiService.status).mockResolvedValue(device("ACTIVE"));
    renderGate();
    await screen.findByText("Fichador de personal");

    await waitFor(() => expect(heartbeatCalls()).toHaveLength(1));
    const [, init] = heartbeatCalls()[0]!;
    expect((init as RequestInit).method).toBe("POST");
    expect(new Headers((init as RequestInit).headers).get("authorization")).toBe(`ClockDevice ${IDENTITY.id}.${IDENTITY.secret}`);
    expect((init as RequestInit).body).toBeUndefined();
  });

  it.each(["PENDING", "REVOKED"] as const)("%s: no manda heartbeat", async (status) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(200, {})));
    vi.mocked(clockDeviceStorage.get).mockResolvedValue(IDENTITY);
    vi.mocked(clockDeviceApiService.status).mockResolvedValue(device(status));
    renderGate();
    await screen.findByRole("heading", { name: status === "PENDING" ? "Esperando aprobación" : "Dispositivo deshabilitado" });

    expect(heartbeatCalls()).toHaveLength(0);
  });

  it("un heartbeat rechazado porque RRHH revocó el equipo cierra el fichador sin reintentos (mecanismo F6)", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(403, { error: { code: "CLOCK_DEVICE_REVOKED", message: "Este dispositivo fue deshabilitado por RRHH." } })));
    vi.mocked(clockDeviceStorage.get).mockResolvedValue(IDENTITY);
    vi.mocked(clockDeviceApiService.status).mockResolvedValue(device("ACTIVE"));
    renderGate();

    expect(await screen.findByRole("heading", { name: "Dispositivo deshabilitado" })).toBeInTheDocument();
    expect(screen.queryByText("Fichador de personal")).not.toBeInTheDocument();
    expect(clockDeviceSession.isActive()).toBe(false);
    expect(heartbeatCalls()).toHaveLength(1);
    expect(clockDeviceStorage.clear).not.toHaveBeenCalled();
  });

  it("sin red el heartbeat falla en silencio: el fichador sigue abierto y la sesión intacta", async () => {
    vi.mocked(clockDeviceStorage.get).mockResolvedValue(IDENTITY);
    vi.mocked(clockDeviceApiService.status).mockResolvedValue(device("ACTIVE"));
    renderGate();
    await screen.findByText("Fichador de personal");

    await waitFor(() => expect(heartbeatCalls()).toHaveLength(1));
    expect(screen.getByText("Fichador de personal")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(clockDeviceSession.isActive()).toBe(true);
  });
});

// F10 (docs/decisions/FICHADOR_STANDALONE_PWA_PLAN.md §29): la pantalla se
// mantiene encendida sólo con la sesión operativa abierta.
describe("ClockDeviceGate — pantalla activa (F10)", () => {
  function stubWakeLock() {
    const sentinels: Array<{ released: boolean; release: ReturnType<typeof vi.fn>; addEventListener: ReturnType<typeof vi.fn> }> = [];
    const request = vi.fn(async () => {
      const sentinel = { released: false, release: vi.fn(async () => { sentinel.released = true; }), addEventListener: vi.fn() };
      sentinels.push(sentinel);
      return sentinel;
    });
    Object.defineProperty(navigator, "wakeLock", { value: { request }, configurable: true });
    return { request, sentinels };
  }

  afterEach(() => {
    Reflect.deleteProperty(navigator, "wakeLock");
  });

  it("ACTIVE: pide mantener la pantalla encendida", async () => {
    const { request } = stubWakeLock();
    vi.mocked(clockDeviceStorage.get).mockResolvedValue(IDENTITY);
    vi.mocked(clockDeviceApiService.status).mockResolvedValue(device("ACTIVE"));
    renderGate();
    await screen.findByText("Fichador de personal");
    await waitFor(() => expect(request).toHaveBeenCalledWith("screen"));
  });

  it.each(["PENDING", "REVOKED"] as const)("%s: no la pide", async (status) => {
    const { request } = stubWakeLock();
    vi.mocked(clockDeviceStorage.get).mockResolvedValue(IDENTITY);
    vi.mocked(clockDeviceApiService.status).mockResolvedValue(device(status));
    renderGate();
    await screen.findByRole("heading", { name: status === "PENDING" ? "Esperando aprobación" : "Dispositivo deshabilitado" });
    expect(request).not.toHaveBeenCalled();
  });

  it("al revocarse con la app abierta la libera junto con el fichador", async () => {
    const { request, sentinels } = stubWakeLock();
    vi.mocked(clockDeviceStorage.get).mockResolvedValue(IDENTITY);
    vi.mocked(clockDeviceApiService.status).mockResolvedValue(device("ACTIVE"));
    renderGate();
    await screen.findByText("Fichador de personal");
    await waitFor(() => expect(request).toHaveBeenCalledTimes(1));

    await nextOperationalRequest(403, "CLOCK_DEVICE_REVOKED");

    expect(screen.getByRole("heading", { name: "Dispositivo deshabilitado" })).toBeInTheDocument();
    await waitFor(() => expect(sentinels[0]!.release).toHaveBeenCalledTimes(1));
  });

  it("sin la API el fichador abre igual", async () => {
    vi.mocked(clockDeviceStorage.get).mockResolvedValue(IDENTITY);
    vi.mocked(clockDeviceApiService.status).mockResolvedValue(device("ACTIVE"));
    renderGate();
    expect(await screen.findByText("Fichador de personal")).toBeInTheDocument();
  });
});

describe("ClockDeviceGate — guía de puesta en marcha (F10)", () => {
  it("sin identidad en el navegador: recomienda instalar antes de configurar, sin términos técnicos", async () => {
    vi.stubGlobal("matchMedia", vi.fn().mockReturnValue({ matches: false }));
    vi.mocked(clockDeviceStorage.get).mockResolvedValue(undefined);
    renderGate();
    expect(await screen.findByText("Instalá el fichador en este equipo")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Configurar dispositivo" })).toBeInTheDocument();
    expect(screen.getByText("Cómo dejar este equipo listo")).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/PWA|standalone|STANDALONE/);
  });

  it("abierto desde el ícono instalado: lo confirma en vez de pedir instalar", async () => {
    vi.mocked(clockDeviceStorage.get).mockResolvedValue(undefined);
    renderGate();
    expect(await screen.findByText("Fichador instalado en este equipo")).toBeInTheDocument();
    expect(screen.queryByText("Instalá el fichador en este equipo")).not.toBeInTheDocument();
  });
});

// docs/plans/DEVICE_IDLE_PRESENCE_PLAN.md §2: un servidor que despierta nunca
// cuesta la identidad del equipo ni abre una sesión sin estado confirmado.
describe("ClockDeviceGate — arranque en frío", () => {
  it("una verificación que vence el plazo conserva la identidad y queda en reintento", async () => {
    vi.mocked(clockDeviceStorage.get).mockResolvedValue(IDENTITY);
    vi.mocked(clockDeviceApiService.status).mockRejectedValueOnce(new RequestTimeoutError());
    renderGate();

    expect(await screen.findByRole("heading", { name: "No pudimos verificar el dispositivo" })).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("El servicio tardó demasiado en responder");
    expect(screen.getByRole("button", { name: "Reintentar" })).toBeInTheDocument();
    expect(screen.queryByText("Fichador de personal")).not.toBeInTheDocument();
    expect(clockDeviceSession.isActive()).toBe(false);
    expect(clockDeviceStorage.clear).not.toHaveBeenCalled();
  });

  it("un 503 con un código de credencial no da la autorización por perdida", async () => {
    vi.mocked(clockDeviceStorage.get).mockResolvedValue(IDENTITY);
    vi.mocked(clockDeviceApiService.status).mockRejectedValueOnce(new ApiError("caído", "CLOCK_DEVICE_INVALID_CREDENTIAL", 503));
    renderGate();

    expect(await screen.findByRole("heading", { name: "No pudimos verificar el dispositivo" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Autorización perdida" })).not.toBeInTheDocument();
    expect(clockDeviceStorage.clear).not.toHaveBeenCalled();
  });

  it("con la sesión abierta, un 503 en una búsqueda no bloquea el fichador", async () => {
    vi.mocked(clockDeviceStorage.get).mockResolvedValue(IDENTITY);
    vi.mocked(clockDeviceApiService.status).mockResolvedValue(device("ACTIVE"));
    renderGate();
    expect(await screen.findByText("Fichador de personal")).toBeInTheDocument();

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(503, { error: { code: "CLOCK_DEVICE_REVOKED", message: "caído" } })));
      await act(async () => { await timeClockApiService.searchEmployees("ana").catch(() => undefined); });
    } finally {
      vi.useRealTimers();
    }
    expect(screen.getByText("Fichador de personal")).toBeInTheDocument();
    expect(clockDeviceSession.isActive()).toBe(true);
  });
});
