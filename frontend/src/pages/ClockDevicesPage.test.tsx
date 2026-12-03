import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../services/api/clockDeviceApiService", () => ({
  clockDeviceApiService: { list: vi.fn(), resolvePairing: vi.fn(), activate: vi.fn(), update: vi.fn(), revoke: vi.fn(), deletePending: vi.fn(), issueMaintenanceCode: vi.fn() },
}));
vi.mock("../services/api/orgStructureApiService", () => ({ orgStructureApiService: { getCatalog: vi.fn() } }));
vi.mock("../services/appDialog", () => ({ confirmAction: vi.fn().mockResolvedValue(true) }));

import { ApiError } from "../services/api/apiClient";
import { clockDeviceApiService, type ClockDevice } from "../services/api/clockDeviceApiService";
import { orgStructureApiService } from "../services/api/orgStructureApiService";
import { CLOCK_DEVICES_ACTIVITY_NOTE, CLOCK_DEVICES_REFRESH_ERROR, ClockDevicesPage } from "./ClockDevicesPage";

const pending: ClockDevice = { id: "device-1", name: null, status: "PENDING", establishmentId: null, establishment: null, activatedAt: null, revokedAt: null, lastSeenAt: "2026-10-06T12:00:00Z", lastIp: null, lastUserAgent: null, lastAppVersion: "0.1.0", createdAt: "2026-10-06T11:00:00Z", updatedAt: "2026-10-06T11:00:00Z" };
const zone = { id: "zone-1", name: "Norte" };
const active = (overrides: Partial<ClockDevice> = {}): ClockDevice => ({
  ...pending, id: "device-2", name: "Pañol principal", status: "ACTIVE", activatedAt: "2026-10-07T13:00:00Z",
  establishmentId: "est-1", establishment: { id: "est-1", name: "Recepción", zone }, lastSeenAt: "2026-10-14T14:58:00Z", lastIp: "10.0.0.5", lastUserAgent: "Mozilla/5.0 (iPad)", lastAppVersion: "1.4.0",
  ...overrides,
});
const listOf = (data: ClockDevice[]) => ({ data, meta: { total: data.length, page: 1, pageSize: 25, hasMore: false } });
const rowOf = (name: string) => screen.getByText(name).closest("tr")!;
// El Modal compartido no expone role="dialog": se ubica por su título.
const editModal = () => (screen.queryByRole("heading", { name: "Editar dispositivo" })?.closest(".modal") ?? null) as HTMLElement | null;
const findEditModal = async () => (await screen.findByRole("heading", { name: "Editar dispositivo" })).closest(".modal") as HTMLElement;

describe("ClockDevicesPage", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(clockDeviceApiService.list).mockResolvedValue(listOf([pending]));
    vi.mocked(clockDeviceApiService.resolvePairing).mockResolvedValue(pending);
    vi.mocked(clockDeviceApiService.activate).mockResolvedValue({ ...pending, name: "iPad Recepción", status: "ACTIVE" });
    vi.mocked(orgStructureApiService.getCatalog).mockResolvedValue({ sectors: [], companies: [], businessUnits: [], establishments: [
      { id: "est-1", code: "REC", name: "Recepción", status: "ACTIVO", zoneId: "zone-1", province: "", department: "", locality: "", address: "" },
      { id: "est-2", code: "PAN", name: "Pañol", status: "ACTIVO", zoneId: "zone-1", province: "", department: "", locality: "", address: "" },
      { id: "est-3", code: "OLD", name: "Depósito cerrado", status: "INACTIVO", zoneId: "zone-1", province: "", department: "", locality: "", address: "" },
    ], areas: [], zones: [{ id: "zone-1", code: "N", name: "Norte", status: "ACTIVO" }], costCenters: [] });
  });

  it("aprueba en dos pasos: código, metadata, nombre/establecimiento y activación", async () => {
    const user = userEvent.setup();
    render(<ClockDevicesPage />);
    await screen.findByText("Solicitud pendiente");
    await user.click(screen.getAllByRole("button", { name: "Aprobar dispositivo" }).at(-1)!);
    await user.type(screen.getByLabelText("Código de vinculación"), "ABCD-2345");
    await user.click(screen.getByRole("button", { name: "Verificar código" }));
    await screen.findByText("Solicitud encontrada");
    expect(clockDeviceApiService.resolvePairing).toHaveBeenCalledWith("ABCD-2345");
    await user.type(screen.getByLabelText("Nombre del dispositivo *"), "iPad Recepción");
    await user.selectOptions(screen.getByLabelText("Establecimiento (opcional)"), "est-1");
    await user.click(screen.getAllByRole("button", { name: "Aprobar dispositivo" }).at(-1)!);
    await waitFor(() => expect(clockDeviceApiService.activate).toHaveBeenCalledWith("device-1", { pairingCode: "ABCD-2345", name: "iPad Recepción", establishmentId: "est-1" }));
  });

  it("la tabla traduce estados y no expone el identificador técnico", async () => {
    render(<ClockDevicesPage />);
    expect(await screen.findByText("Pendiente")).toBeVisible();
    expect(screen.queryByText("PENDING")).not.toBeInTheDocument();
    expect(screen.queryByText("device-1")).not.toBeInTheDocument();
  });

  // docs/plans/DEVICE_IDLE_PRESENCE_PLAN.md (Etapa 2): autorización y última
  // actividad autenticada son conceptos separados; nunca se afirma "en línea".
  it("separa autorización de la última actividad autenticada y nunca afirma conexión", async () => {
    vi.mocked(clockDeviceApiService.list).mockResolvedValue(listOf([
      active(),
      active({ id: "d3", name: "Portería", lastSeenAt: "2026-10-14T09:05:00Z" }),
      active({ id: "d4", name: "Taller", lastSeenAt: null, establishmentId: null, establishment: null }),
      active({ id: "d5", name: "Oficina vieja", status: "REVOKED", revokedAt: "2026-10-10T15:00:00Z", lastSeenAt: "2026-10-14T14:59:00Z" }),
      pending,
    ]));
    render(<ClockDevicesPage />);
    await screen.findByText("Pañol principal");

    const headers = screen.getAllByRole("columnheader").map((cell) => cell.textContent);
    expect(headers).toEqual(["Dispositivo", "Autorización", "Establecimiento", "Última actividad autenticada", "Versión", "Acciones"]);
    expect(screen.getByText(CLOCK_DEVICES_ACTIVITY_NOTE)).toBeInTheDocument();
    expect(within(rowOf("Pañol principal")).getByText("Autorizado")).toBeInTheDocument();
    expect(within(rowOf("Pañol principal")).getByText("Norte · Recepción")).toBeInTheDocument();
    expect(within(rowOf("Pañol principal")).getByText("14/10/2026 · 11:58")).toBeInTheDocument();
    expect(within(rowOf("Pañol principal")).getByText("Aprobado el 07/10/2026")).toBeInTheDocument();
    expect(within(rowOf("Portería")).getByText("14/10/2026 · 06:05")).toBeInTheDocument();
    expect(within(rowOf("Taller")).getByText("Sin actividad registrada")).toBeInTheDocument();
    expect(within(rowOf("Taller")).getByText("Sin establecimiento")).toBeInTheDocument();
    expect(within(rowOf("Oficina vieja")).getByText("Revocado")).toBeInTheDocument();
    expect(within(rowOf("Oficina vieja")).queryByRole("button", { name: /Editar/ })).not.toBeInTheDocument();
    // Ni el más reciente se muestra como conectado.
    expect(document.body.textContent).not.toMatch(/En línea|Sin conexión|Conexión/);
    // Nada técnico en pantalla: ni enums, ni ISO, ni IP, ni user-agent.
    expect(document.body.textContent).not.toMatch(/ONLINE|OFFLINE|NEVER_SEEN|2026-10-14T|10\.0\.0\.5|Mozilla/);
  });

  it("F9: edita nombre y establecimiento con validación inline y confirma con un aviso breve", async () => {
    const user = userEvent.setup();
    vi.mocked(clockDeviceApiService.list).mockResolvedValue(listOf([active()]));
    vi.mocked(clockDeviceApiService.update).mockResolvedValue(active({ name: "Pañol central" }));
    render(<ClockDevicesPage />);
    await user.click(await screen.findByRole("button", { name: "Editar Pañol principal" }));
    const dialog = await findEditModal();
    expect(within(dialog).getByText("Indica dónde está instalado el equipo. No limita qué personas pueden fichar en él.")).toBeInTheDocument();
    const establishmentSelect = within(dialog).getByLabelText("Establecimiento");
    await waitFor(() => expect(within(establishmentSelect).getAllByRole("option").map((option) => option.textContent)).toEqual(["Sin establecimiento", "Norte · Recepción", "Norte · Pañol"]));

    await user.clear(within(dialog).getByLabelText("Nombre del dispositivo *"));
    await user.click(within(dialog).getByRole("button", { name: "Guardar cambios" }));
    expect(await within(dialog).findByText("Ingresá un nombre de al menos 2 caracteres.")).toBeInTheDocument();
    expect(clockDeviceApiService.update).not.toHaveBeenCalled();

    await user.type(within(dialog).getByLabelText("Nombre del dispositivo *"), "  Pañol central ");
    await user.selectOptions(establishmentSelect, "est-2");
    await user.click(within(dialog).getByRole("button", { name: "Guardar cambios" }));

    await waitFor(() => expect(clockDeviceApiService.update).toHaveBeenCalledWith("device-2", { name: "Pañol central", establishmentId: "est-2" }));
    expect(await screen.findByRole("status")).toHaveTextContent("Dispositivo actualizado");
    expect(editModal()).toBeNull();
  });

  it("F9: sin cambios no llama al backend; un error del backend queda en el modal", async () => {
    const user = userEvent.setup();
    vi.mocked(clockDeviceApiService.list).mockResolvedValue(listOf([active()]));
    vi.mocked(clockDeviceApiService.update).mockRejectedValue(new ApiError("El establecimiento elegido no existe o no está activo.", "CLOCK_DEVICE_ESTABLISHMENT_INVALID", 400));
    render(<ClockDevicesPage />);
    await user.click(await screen.findByRole("button", { name: "Editar Pañol principal" }));
    await user.click(await screen.findByRole("button", { name: "Guardar cambios" }));
    expect(clockDeviceApiService.update).not.toHaveBeenCalled();
    expect(editModal()).toBeNull();

    await user.click(screen.getByRole("button", { name: "Editar Pañol principal" }));
    await user.selectOptions(await screen.findByLabelText("Establecimiento"), "");
    await user.click(screen.getByRole("button", { name: "Guardar cambios" }));
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(clockDeviceApiService.update).toHaveBeenCalledWith("device-2", { establishmentId: null });
    expect(editModal()).not.toBeNull();
  });
});

describe("ClockDevicesPage — consultas sin polling (DEVICE_IDLE_PRESENCE_PLAN)", () => {
  const flush = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  let hidden = false;
  const setHidden = async (next: boolean) => {
    hidden = next;
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    await flush();
  };

  beforeEach(() => {
    vi.clearAllMocks();
    hidden = false;
    vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    vi.mocked(clockDeviceApiService.list).mockResolvedValue(listOf([active()]));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("consulta al abrir y nunca más sola: 30 minutos con la pantalla abierta no generan consultas", async () => {
    render(<ClockDevicesPage />);
    await flush(250);
    expect(clockDeviceApiService.list).toHaveBeenCalledTimes(1);
    await flush(30 * 60_000);
    expect(clockDeviceApiService.list).toHaveBeenCalledTimes(1);
  });

  it("una consulta por cada vez que la pestaña vuelve a estar visible; ninguna al ocultarse", async () => {
    render(<ClockDevicesPage />);
    await flush(250);
    await setHidden(true);
    await flush(10 * 60_000);
    expect(clockDeviceApiService.list).toHaveBeenCalledTimes(1);
    await setHidden(false);
    expect(clockDeviceApiService.list).toHaveBeenCalledTimes(2);
    await flush(10 * 60_000);
    expect(clockDeviceApiService.list).toHaveBeenCalledTimes(2);
  });

  it("'Actualizar' consulta sin skeleton; si falla conserva la lista y avisa; la siguiente consulta limpia el aviso", async () => {
    vi.mocked(clockDeviceApiService.list)
      .mockResolvedValueOnce(listOf([active()]))
      .mockRejectedValueOnce(new Error("network"))
      .mockResolvedValueOnce(listOf([active({ lastSeenAt: "2026-10-14T15:30:00Z" })]));
    render(<ClockDevicesPage />);
    await flush(250);
    expect(screen.getByText("14/10/2026 · 11:58")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Actualizar" }));
    await flush();
    expect(clockDeviceApiService.list).toHaveBeenCalledTimes(2);
    expect(screen.getByText(CLOCK_DEVICES_REFRESH_ERROR)).toBeInTheDocument();
    expect(screen.getByText("14/10/2026 · 11:58")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Actualizar" }));
    await flush();
    expect(screen.queryByText(CLOCK_DEVICES_REFRESH_ERROR)).not.toBeInTheDocument();
    expect(screen.getByText("14/10/2026 · 12:30")).toBeInTheDocument();
  });

  it("vuelve a consultar después de revocar, y la consulta por visibilidad no cierra ni resetea un modal abierto", async () => {
    vi.mocked(clockDeviceApiService.revoke).mockResolvedValue(active({ status: "REVOKED" }));
    vi.mocked(orgStructureApiService.getCatalog).mockResolvedValue({ sectors: [], companies: [], businessUnits: [], establishments: [], areas: [], zones: [], costCenters: [] });
    render(<ClockDevicesPage />);
    await flush(250);

    fireEvent.click(screen.getByRole("button", { name: "Revocar Pañol principal" }));
    await flush();
    expect(clockDeviceApiService.revoke).toHaveBeenCalledWith("device-2");
    expect(clockDeviceApiService.list).toHaveBeenCalledTimes(2);

    fireEvent.click(screen.getByRole("button", { name: "Editar Pañol principal" }));
    await flush();
    fireEvent.change(screen.getByLabelText("Nombre del dispositivo *"), { target: { value: "Nombre a medio escribir" } });
    await setHidden(true);
    await setHidden(false);
    expect(clockDeviceApiService.list).toHaveBeenCalledTimes(3);
    expect(editModal()).not.toBeNull();
    expect(screen.getByLabelText("Nombre del dispositivo *")).toHaveValue("Nombre a medio escribir");
  });
});

// Modo mantenimiento (docs/decisions/FICHADOR_MAINTENANCE_MODE.md)
describe("ClockDevicesPage — coordinación de cargas (2.ª revisión Codex, P2)", () => {
  const flush = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  let hidden = false;
  const becomeVisible = async () => {
    hidden = true;
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    hidden = false;
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    await flush();
  };
  type Pending = { resolve: (value: ReturnType<typeof listOf>) => void; reject: (error: unknown) => void };
  let requests: Pending[];
  const loading = () => document.querySelector(".loading-table");
  const settle = (run: () => void) => act(async () => { run(); await vi.advanceTimersByTimeAsync(0); });

  beforeEach(() => {
    vi.clearAllMocks();
    hidden = false;
    vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    requests = [];
    vi.mocked(clockDeviceApiService.list).mockImplementation(() => new Promise((resolve, reject) => { requests.push({ resolve, reject }); }));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("carga inicial: volver a la pestaña mientras carga no la invalida ni lanza otra consulta; la tabla termina de cargar", async () => {
    render(<ClockDevicesPage />);
    await flush(250);
    expect(requests).toHaveLength(1);
    await becomeVisible();
    await becomeVisible();
    expect(requests).toHaveLength(1);
    expect(loading()).not.toBeNull();

    await settle(() => requests[0]!.resolve(listOf([active()])));
    expect(loading()).toBeNull();
    expect(screen.getByText("Pañol principal")).toBeInTheDocument();
  });

  it("visibilidad durante la espera de la carga inicial (antes de que salga) tampoco consulta en paralelo", async () => {
    render(<ClockDevicesPage />);
    await flush(50);
    await becomeVisible();
    expect(requests).toHaveLength(0);
    await flush(200);
    expect(requests).toHaveLength(1);
    await settle(() => requests[0]!.resolve(listOf([active()])));
    expect(screen.getByText("Pañol principal")).toBeInTheDocument();
  });

  it("cambio de filtros: un refresco silencioso que empezó antes no pisa la carga nueva, y la nueva no queda colgada", async () => {
    render(<ClockDevicesPage />);
    await flush(250);
    await settle(() => requests[0]!.resolve(listOf([active()])));
    await becomeVisible();
    expect(requests).toHaveLength(2); // silencioso con el filtro viejo, en vuelo

    fireEvent.change(screen.getByLabelText("Autorización"), { target: { value: "REVOKED" } });
    await flush(250);
    expect(requests).toHaveLength(3);
    expect(clockDeviceApiService.list).toHaveBeenLastCalledWith(expect.objectContaining({ status: "REVOKED" }));
    expect(loading()).not.toBeNull();

    // La respuesta vieja (y hasta su error) llega tarde: se descarta.
    await settle(() => requests[1]!.reject(new Error("network")));
    expect(screen.queryByText(CLOCK_DEVICES_REFRESH_ERROR)).not.toBeInTheDocument();
    expect(loading()).not.toBeNull();

    await settle(() => requests[2]!.resolve(listOf([active({ id: "d9", name: "Oficina vieja", status: "REVOKED" })])));
    expect(loading()).toBeNull();
    expect(screen.getByText("Oficina vieja")).toBeInTheDocument();
    expect(screen.queryByText("Pañol principal")).not.toBeInTheDocument();
  });

  it("cambio de filtros con un refresco silencioso exitoso en vuelo: gana la carga del filtro nuevo", async () => {
    render(<ClockDevicesPage />);
    await flush(250);
    await settle(() => requests[0]!.resolve(listOf([active()])));
    await becomeVisible();
    fireEvent.change(screen.getByLabelText("Autorización"), { target: { value: "REVOKED" } });
    await flush(250);
    await settle(() => requests[1]!.resolve(listOf([active({ name: "Respuesta vieja" })])));
    expect(screen.queryByText("Respuesta vieja")).not.toBeInTheDocument();
    expect(loading()).not.toBeNull();
    await settle(() => requests[2]!.resolve(listOf([])));
    expect(screen.getByText("No hay dispositivos con estos filtros.")).toBeInTheDocument();
  });

  it("error del refresco silencioso: conserva la lista, lo avisa, y la próxima visibilidad lo recupera", async () => {
    render(<ClockDevicesPage />);
    await flush(250);
    await settle(() => requests[0]!.resolve(listOf([active()])));
    await becomeVisible();
    await settle(() => requests[1]!.reject(new Error("network")));
    expect(screen.getByText(CLOCK_DEVICES_REFRESH_ERROR)).toBeInTheDocument();
    expect(screen.getByText("Pañol principal")).toBeInTheDocument();
    expect(loading()).toBeNull();

    await becomeVisible();
    await settle(() => requests[2]!.resolve(listOf([active({ name: "Pañol renombrado" })])));
    expect(screen.queryByText(CLOCK_DEVICES_REFRESH_ERROR)).not.toBeInTheDocument();
    expect(screen.getByText("Pañol renombrado")).toBeInTheDocument();
  });

  it("error de la carga principal: se ve con «Reintentar» y volver a la pestaña la reintenta (con skeleton), sin quedar colgada", async () => {
    render(<ClockDevicesPage />);
    await flush(250);
    await settle(() => requests[0]!.reject(new Error("network")));
    expect(screen.getByText("No se pudieron cargar los dispositivos.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Reintentar" })).toBeInTheDocument();

    await becomeVisible();
    expect(requests).toHaveLength(2);
    expect(loading()).not.toBeNull();
    await settle(() => requests[1]!.resolve(listOf([active()])));
    expect(screen.getByText("Pañol principal")).toBeInTheDocument();
  });

  it("sin polling: después de todo esto, el tiempo solo no genera consultas", async () => {
    render(<ClockDevicesPage />);
    await flush(250);
    await settle(() => requests[0]!.resolve(listOf([active()])));
    await flush(30 * 60_000);
    expect(requests).toHaveLength(1);
  });
});

describe("ClockDevicesPage — acceso de mantenimiento", () => {
  const maintenanceModal = () => (screen.queryByRole("heading", { name: "Acceso de mantenimiento" })?.closest(".modal") ?? null) as HTMLElement | null;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(clockDeviceApiService.list).mockResolvedValue(listOf([
      active(),
      active({ id: "d5", name: "Oficina vieja", status: "REVOKED", revokedAt: "2026-10-10T15:00:00Z" }),
      pending,
    ]));
  });

  it("sólo un dispositivo ACTIVE ofrece generar el acceso", async () => {
    render(<ClockDevicesPage />);
    await screen.findByText("Pañol principal");
    expect(within(rowOf("Pañol principal")).getByRole("button", { name: "Generar acceso de mantenimiento para Pañol principal" })).toBeInTheDocument();
    expect(within(rowOf("Oficina vieja")).queryByRole("button", { name: /mantenimiento/ })).not.toBeInTheDocument();
    expect(within(rowOf("Solicitud pendiente")).queryByRole("button", { name: /mantenimiento/ })).not.toBeInTheDocument();
  });

  it("genera el código, lo muestra con su vencimiento y cómo usarlo; otro código lo reemplaza; al cerrar desaparece", async () => {
    const user = userEvent.setup();
    vi.mocked(clockDeviceApiService.issueMaintenanceCode)
      .mockResolvedValueOnce({ code: "482731", expiresAt: "2026-10-26T12:05:00Z", expiresInSeconds: 300 })
      .mockResolvedValueOnce({ code: "905112", expiresAt: "2026-10-26T12:06:00Z", expiresInSeconds: 300 });
    render(<ClockDevicesPage />);
    await user.click(await screen.findByRole("button", { name: "Generar acceso de mantenimiento para Pañol principal" }));

    const dialog = maintenanceModal()!;
    expect(await within(dialog).findByText("482731")).toBeInTheDocument();
    expect(clockDeviceApiService.issueMaintenanceCode).toHaveBeenCalledWith("device-2");
    expect(within(dialog).getByText("Pañol principal")).toBeInTheDocument();
    expect(within(dialog).getByText(/Vence en (5:00|4:59) · un solo uso/)).toBeInTheDocument();
    expect(within(dialog).getByText(/mantené presionado el título/)).toBeInTheDocument();
    expect(within(dialog).getByText(/Sirve una sola vez y sólo en este dispositivo/)).toBeInTheDocument();
    // Nada técnico: ni el id del dispositivo ni el vencimiento ISO.
    expect(dialog.textContent).not.toMatch(/device-2|2026-10-26T/);

    await user.click(within(dialog).getByRole("button", { name: "Generar nuevo código" }));
    expect(await within(dialog).findByText("905112")).toBeInTheDocument();
    expect(within(dialog).queryByText("482731")).not.toBeInTheDocument();
    expect(clockDeviceApiService.issueMaintenanceCode).toHaveBeenCalledTimes(2);

    await user.click(within(dialog).getByRole("button", { name: "Listo" }));
    expect(maintenanceModal()).toBeNull();
    expect(screen.queryByText("905112")).not.toBeInTheDocument();
  });

  it("un error del backend queda en el modal, en lenguaje humano", async () => {
    const user = userEvent.setup();
    vi.mocked(clockDeviceApiService.issueMaintenanceCode).mockRejectedValue(new ApiError("Sólo un dispositivo activo puede recibir un acceso de mantenimiento.", "CLOCK_MAINTENANCE_DEVICE_NOT_ACTIVE", 409));
    render(<ClockDevicesPage />);
    await user.click(await screen.findByRole("button", { name: "Generar acceso de mantenimiento para Pañol principal" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Sólo un dispositivo activo puede recibir un acceso de mantenimiento.");
    expect(maintenanceModal()).not.toBeNull();
  });
});

describe("ClockDevicesPage — vencimiento del código de mantenimiento", () => {
  const flush = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    vi.mocked(clockDeviceApiService.list).mockResolvedValue(listOf([active()]));
    vi.mocked(clockDeviceApiService.issueMaintenanceCode).mockResolvedValue({ code: "482731", expiresAt: "2026-10-26T12:05:00Z", expiresInSeconds: 300 });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("la cuenta regresiva baja con el reloj de la pantalla y al vencer deja de mostrar el código", async () => {
    render(<ClockDevicesPage />);
    await flush(250);
    fireEvent.click(screen.getByRole("button", { name: "Generar acceso de mantenimiento para Pañol principal" }));
    await flush();
    expect(screen.getByText("Vence en 5:00 · un solo uso")).toBeInTheDocument();

    await flush(61_000);
    expect(screen.getByText("Vence en 3:59 · un solo uso")).toBeInTheDocument();

    await flush(240_000);
    expect(screen.getByText("Vencido")).toBeInTheDocument();
    expect(screen.queryByText("482731")).not.toBeInTheDocument();
    expect(screen.getByText("Generá uno nuevo si todavía lo necesitás.")).toBeInTheDocument();
  });
});
