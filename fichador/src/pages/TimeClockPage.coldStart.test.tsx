import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { KIOSK_IDLE_MS, SLOW_SEARCH_NOTICE_MS, TimeClockPage } from "./TimeClockPage";
import { SLOW_SEARCH_MESSAGE } from "../features/clock/EmployeeSearch";
import { timeClockApiService, type ClockEmployee } from "../services/api/timeClockApiService";
import { NetworkError, RequestTimeoutError } from "../services/api/apiClient";
import { kioskActivity } from "../pwa/kioskActivity";

/**
 * Primera búsqueda después del reposo (docs/plans/DEVICE_IDLE_PRESENCE_PLAN.md
 * §2 y §7 "Cold start"): cancelación de búsquedas obsoletas, una sola en vuelo
 * por consulta, aviso informativo y espera larga sin reiniciar el kiosco. El
 * servicio está simulado; el plazo y los reintentos se prueban en
 * services/api/coldStartRead.test.ts.
 */
vi.mock("../services/api/timeClockApiService", () => ({
  timeClockApiService: { searchEmployees: vi.fn(), status: vi.fn(), photoPunch: vi.fn(), attemptStatus: vi.fn() },
}));

const ANA: ClockEmployee = { id: "employee-1", dni: "30123456", firstName: "Ana", lastName: "Gomez", name: "Gomez, Ana" };
const BETO: ClockEmployee = { id: "employee-2", dni: "28999111", firstName: "Beto", lastName: "Perez", name: "Perez, Beto" };

type PendingSearch = { query: string; signal: AbortSignal; resolve: (items: ClockEmployee[]) => void; reject: (error: unknown) => void };
let pending: PendingSearch[];

const flush = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const searchInput = () => screen.getByLabelText("Buscar por nombre, apellido o DNI") as HTMLInputElement;
const type = async (text: string) => {
  fireEvent.change(searchInput(), { target: { value: text } });
  await flush(300);
};
const settle = (request: PendingSearch, run: () => void) => act(async () => { run(); await vi.advanceTimersByTimeAsync(0); });

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  Object.defineProperty(navigator, "onLine", { value: true, configurable: true });
  pending = [];
  // Cada búsqueda queda en vuelo hasta que el test la resuelve (como un
  // servidor despertando); una cancelada igual puede "llegar tarde".
  vi.mocked(timeClockApiService.searchEmployees).mockImplementation((query, options) => new Promise((resolve, reject) => {
    pending.push({ query, signal: options!.signal!, resolve, reject });
  }));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  Reflect.deleteProperty(navigator, "onLine");
});

describe("Búsqueda durante el arranque en frío", () => {
  it("cambiar la búsqueda aborta la anterior y su respuesta tardía no se muestra", async () => {
    render(<TimeClockPage />);
    await type("Gomez");
    expect(pending).toHaveLength(1);
    await type("Perez");
    expect(pending).toHaveLength(2);
    expect(pending[0]!.signal.aborted).toBe(true);
    expect(pending[1]!.signal.aborted).toBe(false);

    await settle(pending[0]!, () => pending[0]!.resolve([ANA]));
    expect(screen.queryByText(/Gomez/)).not.toBeInTheDocument();
    await settle(pending[1]!, () => pending[1]!.resolve([BETO]));
    expect(screen.getByRole("button", { name: /Perez, Beto/ })).toBeInTheDocument();
    expect(screen.queryByText(/Gomez/)).not.toBeInTheDocument();
  });

  it("el error de una búsqueda cancelada no se muestra", async () => {
    render(<TimeClockPage />);
    await type("Gomez");
    await type("Perez");
    await settle(pending[0]!, () => pending[0]!.reject(new NetworkError()));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    await settle(pending[1]!, () => pending[1]!.resolve([BETO]));
    expect(screen.getByRole("button", { name: /Perez, Beto/ })).toBeInTheDocument();
  });

  it("la misma consulta normalizada en otro render no crea un request paralelo", async () => {
    render(<TimeClockPage />);
    await type("Gomez");
    await type("Gomez ");
    await type(" Gomez");
    expect(timeClockApiService.searchEmployees).toHaveBeenCalledTimes(1);
    expect(pending[0]!.signal.aborted).toBe(false);

    await settle(pending[0]!, () => pending[0]!.resolve([ANA]));
    expect(screen.getByRole("button", { name: /Gomez, Ana/ })).toBeInTheDocument();
  });

  it.each([
    ["puntos y espacios de un DNI", ["30.123.456", "30123456", "30 123 456", "30-123-456"]],
    ["mayúsculas y bordes de un nombre ASCII", ["Gomez", "GOMEZ", "gomez ", " GoMeZ"]],
  ])("%s: la búsqueda efectiva no cambia, no se cancela ni se duplica", async (_label, texts) => {
    render(<TimeClockPage />);
    for (const text of texts) await type(text);
    expect(timeClockApiService.searchEmployees).toHaveBeenCalledTimes(1);
    expect(pending[0]!.signal.aborted).toBe(false);

    await settle(pending[0]!, () => pending[0]!.resolve([ANA]));
    expect(screen.getByRole("button", { name: /Gomez, Ana/ })).toBeInTheDocument();
  });

  it("un nombre fuera de ASCII distingue mayúsculas (como la caché): consulta otra vez", async () => {
    render(<TimeClockPage />);
    await type("Muñoz");
    await type("muñoz");
    expect(timeClockApiService.searchEmployees).toHaveBeenCalledTimes(2);
    expect(pending[0]!.signal.aborted).toBe(true);
  });

  it("elegir a alguien cancela la búsqueda pendiente aunque el texto visible coincida con ella", async () => {
    vi.mocked(timeClockApiService.status).mockResolvedValue({ employee: ANA, openShift: null });
    // 12 resultados (el máximo): la respuesta no es completa y la caché no
    // puede responder "Gomez, Ana" sola, así que esa búsqueda sale al backend.
    const page = [ANA, ...Array.from({ length: 11 }, (_, index) => ({ ...BETO, id: `employee-x${index}`, firstName: `Beto${index}` }))];
    render(<TimeClockPage />);
    await type("Gom");
    await settle(pending[0]!, () => pending[0]!.resolve(page));
    await type("Gomez, Ana");
    expect(pending).toHaveLength(2);
    expect(pending[1]!.signal.aborted).toBe(false);

    // La lista anterior sigue visible mientras se busca; se elige a Ana.
    fireEvent.click(screen.getByRole("button", { name: /Gomez, Ana/ }));
    await flush();
    expect(timeClockApiService.status).toHaveBeenCalledWith("employee-1");
    expect(pending[1]!.signal.aborted).toBe(true);
  });

  it("borrar la búsqueda o desmontar aborta la búsqueda en vuelo", async () => {
    const { unmount } = render(<TimeClockPage />);
    await type("Gomez");
    await type("");
    expect(pending[0]!.signal.aborted).toBe(true);

    await type("Perez");
    unmount();
    expect(pending[1]!.signal.aborted).toBe(true);
  });

  it("una espera larga muestra el aviso de arranque sin afirmar error, y desaparece con la respuesta", async () => {
    render(<TimeClockPage />);
    await type("Gomez");
    await flush(SLOW_SEARCH_NOTICE_MS - 100);
    expect(screen.queryByText(SLOW_SEARCH_MESSAGE)).not.toBeInTheDocument();
    await flush(100);
    expect(screen.getByRole("status")).toHaveTextContent(SLOW_SEARCH_MESSAGE);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Marcar/ })).not.toBeInTheDocument();

    await settle(pending[0]!, () => pending[0]!.resolve([ANA]));
    expect(screen.queryByText(SLOW_SEARCH_MESSAGE)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Gomez, Ana/ })).toBeInTheDocument();
  });

  it("una búsqueda retenida 85 s no reinicia el kiosco; el plazo de abandono corre después de la respuesta", async () => {
    render(<TimeClockPage />);
    await type("Gomez");
    await flush(85_000);
    expect(searchInput()).toHaveValue("Gomez");
    expect(pending[0]!.signal.aborted).toBe(false);
    expect(kioskActivity.isIdle()).toBe(false);

    await settle(pending[0]!, () => pending[0]!.resolve([ANA]));
    expect(screen.getByRole("button", { name: /Gomez, Ana/ })).toBeInTheDocument();
    await flush(KIOSK_IDLE_MS - 1_000);
    expect(searchInput()).toHaveValue("Gomez");
    await flush(1_000);
    expect(searchInput()).toHaveValue("");
  });

  it("el timeout muestra un error recuperable y conserva lo escrito; cambiar la búsqueda vuelve a consultar", async () => {
    render(<TimeClockPage />);
    await type("Gomez");
    await settle(pending[0]!, () => pending[0]!.reject(new RequestTimeoutError()));
    expect(screen.getByRole("alert")).toHaveTextContent("El servicio tardó demasiado en responder");
    expect(searchInput()).toHaveValue("Gomez");
    expect(timeClockApiService.searchEmployees).toHaveBeenCalledTimes(1);

    await type("Gome");
    expect(timeClockApiService.searchEmployees).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});
