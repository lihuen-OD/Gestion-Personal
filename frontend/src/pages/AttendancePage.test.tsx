import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Link, MemoryRouter, useLocation } from "react-router-dom";
import { ATTENDANCE_REFRESH_INTERVAL_MS, AttendancePage } from "./AttendancePage";
import { attendanceApiService, type AttendanceInactivityIncident, type AttendanceObservation, type AttendanceShift, type AttendanceSummary } from "../services/api/attendanceApiService";
import { employeeApiService, type EmployeeTimeGrid } from "../services/api/employeeApiService";
import { timeEntryApiService } from "../services/api/timeEntryApiService";
import { ApiError } from "../services/api/apiClient";
import type { TimeEntry } from "../types";
import { noveltyApiService } from "../services/api/noveltyApiService";
import { noveltyTypeApiService } from "../services/api/noveltyTypeApiService";
import { hourConceptApiService } from "../services/api/hourConceptApiService";
import type { NoveltyType } from "../types/noveltyType.types";
import { TOAST_SUCCESS_MS } from "../utils/toast";
import { defaultNoveltyTypeCoverage } from "../utils/noveltyTypeCoverage";

// Etapa 15L.2B (docs/decisions/NOVELTY_TYPE_FRONTEND_REDESIGN_15L2B.md,
// punto 25): NoveltyModal (montado acá vía "Crear novedad") ahora usa
// useAuth para filtrar el catálogo por rol -- se mockea RRHH (autoridad
// global, ve todo) para no cambiar el comportamiento de estos tests.
vi.mock("../context/AuthContext", () => ({
  useAuth: () => ({ user: { id: "user-1", name: "RRHH", email: "", password: "", role: "Nivel 1 - RRHH", status: "Activo" }, login: vi.fn(), loginAs: vi.fn(), logout: vi.fn() }),
}));

vi.mock("../services/api/attendanceApiService", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/api/attendanceApiService")>();
  return {
    ...actual,
    attendanceApiService: {
      ...actual.attendanceApiService,
      getSummary: vi.fn(),
      getObservations: vi.fn(),
    },
  };
});

// Etapa 15G.2 (docs/decisions/ALERT_TO_NOVELTY_FLOW_15G2.md): mocks para el
// flujo "Crear novedad" desde una observación de asistencia.
// employeeApiService se mockea sólo para poder afirmar que NUNCA se llama
// (ver "evitar over-fetching" más abajo) -- la observación ya trae los
// datos mínimos del empleado, no hace falta ningún fetch adicional.
vi.mock("../services/api/employeeApiService", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/api/employeeApiService")>();
  return { ...actual, employeeApiService: { ...actual.employeeApiService, getById: vi.fn(), getTimeGrid: vi.fn(), saveManualHourConceptBreakdown: vi.fn() } };
});
vi.mock("../services/api/timeEntryApiService", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/api/timeEntryApiService")>();
  return { ...actual, timeEntryApiService: { ...actual.timeEntryApiService, save: vi.fn() } };
});
vi.mock("../services/api/noveltyApiService", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/api/noveltyApiService")>();
  return { ...actual, noveltyApiService: { ...actual.noveltyApiService, create: vi.fn(), previewCoverage: vi.fn().mockReturnValue(new Promise(() => undefined)) } };
});
vi.mock("../services/api/noveltyTypeApiService", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/api/noveltyTypeApiService")>();
  return { ...actual, noveltyTypeApiService: { ...actual.noveltyTypeApiService, getAll: vi.fn() } };
});
vi.mock("../services/api/hourConceptApiService", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/api/hourConceptApiService")>();
  return { ...actual, hourConceptApiService: { ...actual.hourConceptApiService, getAll: vi.fn().mockResolvedValue([]) } };
});

function buildShift(overrides: Partial<AttendanceShift> = {}): AttendanceShift {
  return {
    id: "shift-1",
    employeeId: "employee-1",
    source: "APP",
    status: "ABIERTO",
    startAt: "2026-08-27T12:00:00.000Z",
    workedMinutes: 120,
    workedHours: 2,
    crossesMidnight: false,
    employee: { id: "employee-1", legajo: "100", dni: "30111222", firstName: "Ana", lastName: "Gomez", status: "ACTIVO" },
    timeSegments: [],
    timeEntries: [],
    ...overrides,
  };
}

function buildSummary(overrides: Partial<AttendanceSummary> = {}): AttendanceSummary {
  return {
    date: "2026-08-27",
    totals: { open: 1, closed: 0, observed: 0, workedHours: 2 },
    openShifts: [buildShift()],
    closedShifts: [],
    observedShifts: [],
    observedPunches: [],
    ...overrides,
  };
}

function buildInactivityIncident(overrides: Partial<AttendanceInactivityIncident> = {}): AttendanceInactivityIncident {
  return {
    id: "incident-1",
    employeeId: "employee-1",
    operationalDate: "2026-08-27",
    status: "PENDIENTE",
    observation: "El legajo no registró fichadas, jornadas ni horas cargadas el 27/08/2026.",
    detectedAt: "2026-08-28T09:00:00.000Z",
    employee: { id: "employee-1", legajo: "100", dni: "30111222", firstName: "Ana", lastName: "Gomez", status: "ACTIVO" },
    ...overrides,
  };
}

function buildGenericActiveType(): NoveltyType {
  return {
    id: "type-vacaciones",
    code: "NOV-VACACIONES",
    name: "Vacaciones",
    uiColor: "blue",
    kind: "VACACIONES",
    description: "",
    status: "ACTIVO",
    rules: {
      exportsToFinnegans: false,
      requiresDocumentation: false,
      allowsHours: false,
      timeEntryBehavior: "NO_BLOQUEA",
      allowsDateRange: true,
      finnegansValueUnit: null,
      finnegansRequiresValidity: false, finnegansPeriodStrategy: null, finnegansIncludeDescription: false,
      requiresObservation: false,
    },
    coverage: defaultNoveltyTypeCoverage(),
    allowedLoadRoles: [],
    finnegansCode: null,
    finnegansName: null,
    createdAt: "",
    updatedAt: "",
    createdBy: "",
    updatedBy: "",
  };
}

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location">{location.pathname + location.search}</output>;
}

function renderPage(url = "/asistencia") {
  return render(
    <MemoryRouter initialEntries={[url]}>
      <AttendancePage />
      <LocationProbe />
    </MemoryRouter>,
  );
}

const currentUrl = () => screen.getByTestId("location").textContent;

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(attendanceApiService.getObservations).mockResolvedValue({ data: [], meta: { total: 0, pageSize: 10, hasMore: false, nextBefore: null } });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("AttendancePage — Etapa 9B (loading grande sólo en la carga inicial)", () => {
  it("muestra el loading grande en la carga inicial, cuando todavía no hay resumen en pantalla", async () => {
    let resolveSummary!: (value: AttendanceSummary) => void;
    vi.mocked(attendanceApiService.getSummary).mockReturnValue(new Promise((resolve) => { resolveSummary = resolve; }));

    renderPage();

    expect(document.querySelectorAll(".skeleton-bar").length).toBeGreaterThan(0);

    resolveSummary(buildSummary());
    await screen.findByText("Gomez, Ana");
    expect(document.querySelectorAll(".skeleton-bar").length).toBe(0);
  });
});

// Refresco automático del resumen cada ATTENDANCE_REFRESH_INTERVAL_MS (15 s),
// sólo con la pestaña visible. Timers falsos acotados a
// setTimeout/setInterval (Date real) y avance explícito dentro de act: cada
// aserción depende de cuántos ciclos se avanzaron, nunca de tiempo real.
describe("AttendancePage — refresco automático cada 15 s con la pestaña visible", () => {
  const flush = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  let visibility: DocumentVisibilityState = "visible";
  const setVisibility = (next: DocumentVisibilityState) => act(async () => {
    visibility = next;
    document.dispatchEvent(new Event("visibilitychange"));
  });

  beforeEach(() => {
    visibility = "visible";
    vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("refresca recién a los 15 s, en silencio: sin skeleton y sin blanquear la tabla mientras llega la respuesta", async () => {
    expect(ATTENDANCE_REFRESH_INTERVAL_MS).toBe(15_000);
    vi.mocked(attendanceApiService.getSummary).mockResolvedValueOnce(buildSummary());
    renderPage();
    await flush();
    expect(screen.getByText("Gomez, Ana")).toBeInTheDocument();

    let resolveRefresh!: (value: AttendanceSummary) => void;
    vi.mocked(attendanceApiService.getSummary).mockReturnValue(new Promise((resolve) => { resolveRefresh = resolve; }));

    await flush(ATTENDANCE_REFRESH_INTERVAL_MS - 1);
    expect(attendanceApiService.getSummary).toHaveBeenCalledTimes(1);
    await flush(1);
    expect(attendanceApiService.getSummary).toHaveBeenCalledTimes(2);
    // La carga inicial puede usar la caché; el refresco va siempre a la red.
    expect(attendanceApiService.getSummary).toHaveBeenNthCalledWith(1, expect.any(String), { networkFirst: false });
    expect(attendanceApiService.getSummary).toHaveBeenNthCalledWith(2, expect.any(String), { networkFirst: true });

    // Respuesta en vuelo: la fila anterior sigue visible, sin skeleton.
    expect(screen.getByText("Gomez, Ana")).toBeInTheDocument();
    expect(document.querySelectorAll(".skeleton-bar").length).toBe(0);

    resolveRefresh(buildSummary({ openShifts: [buildShift({ id: "shift-2", employeeId: "employee-2", employee: { id: "employee-2", legajo: "200", dni: "30999888", firstName: "Luis", lastName: "Perez", status: "ACTIVO" } })] }));
    await flush();
    expect(screen.getByText("Perez, Luis")).toBeInTheDocument();
    expect(screen.queryByText("Gomez, Ana")).not.toBeInTheDocument();
  });

  it("conserva la fecha elegida y no toca Problemas de fichada: ni sus filtros ni las páginas ya cargadas", async () => {
    vi.mocked(attendanceApiService.getSummary).mockResolvedValue(buildSummary());
    const observation = (id: string, firstName: string, lastName: string): AttendanceObservation => ({
      kind: "SHIFT",
      occurredAt: "2026-08-27T20:00:00.000Z",
      shift: buildShift({ id, status: "OBSERVADO", reviewStatus: "PENDIENTE", employee: { id: `employee-${id}`, legajo: id, dni: "30777666", firstName, lastName, status: "ACTIVO" } }),
    });
    vi.mocked(attendanceApiService.getObservations).mockImplementation(async (filters) => (filters?.before
      ? { data: [observation("obs-2", "Marta", "Diaz")], meta: { total: 2, pageSize: 10, hasMore: false, nextBefore: null } }
      : { data: [observation("obs-1", "Carla", "Ruiz")], meta: { total: 2, pageSize: 10, hasMore: true, nextBefore: "cursor-1" } }));

    renderPage();
    await flush();
    // El input de fecha principal es el primer <input type="date"> — el
    // segundo es el filtro de observaciones, con su propio aria-label.
    const dateInput = document.querySelector('input[type="date"]') as HTMLInputElement;
    fireEvent.change(dateInput, { target: { value: "2026-08-27" } });
    fireEvent.change(screen.getByLabelText("Mostrar"), { target: { value: "SHIFT" } });
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Cargar 10 más" }));
    await flush();
    expect(screen.getByText("Diaz, Marta")).toBeInTheDocument();
    const summaryCalls = vi.mocked(attendanceApiService.getSummary).mock.calls.length;
    const observationCalls = vi.mocked(attendanceApiService.getObservations).mock.calls.length;

    await flush(ATTENDANCE_REFRESH_INTERVAL_MS);

    expect(attendanceApiService.getSummary).toHaveBeenCalledTimes(summaryCalls + 1);
    expect(attendanceApiService.getSummary).toHaveBeenLastCalledWith("2026-08-27", { networkFirst: true });
    expect(dateInput.value).toBe("2026-08-27");
    expect(screen.getByLabelText("Mostrar")).toHaveValue("SHIFT");
    expect(attendanceApiService.getObservations).toHaveBeenCalledTimes(observationCalls);
    expect(screen.getByText("Ruiz, Carla")).toBeInTheDocument();
    expect(screen.getByText("Diaz, Marta")).toBeInTheDocument();
  });

  it("con la pestaña oculta no refresca; al volver refresca en el acto y retoma un único ciclo de 15 s", async () => {
    vi.mocked(attendanceApiService.getSummary).mockResolvedValue(buildSummary());
    renderPage();
    await flush();
    expect(attendanceApiService.getSummary).toHaveBeenCalledTimes(1);

    await setVisibility("hidden");
    await flush(3 * ATTENDANCE_REFRESH_INTERVAL_MS);
    expect(attendanceApiService.getSummary).toHaveBeenCalledTimes(1);

    await setVisibility("visible");
    await flush();
    expect(attendanceApiService.getSummary).toHaveBeenCalledTimes(2);

    // Ocultar/mostrar de nuevo no acumula intervalos ni listeners: un único
    // refresco al volver y después exactamente uno por ciclo.
    await setVisibility("hidden");
    await setVisibility("visible");
    await flush();
    expect(attendanceApiService.getSummary).toHaveBeenCalledTimes(3);
    await flush(ATTENDANCE_REFRESH_INTERVAL_MS - 1);
    expect(attendanceApiService.getSummary).toHaveBeenCalledTimes(3);
    await flush(1);
    expect(attendanceApiService.getSummary).toHaveBeenCalledTimes(4);
    await flush(ATTENDANCE_REFRESH_INTERVAL_MS);
    expect(attendanceApiService.getSummary).toHaveBeenCalledTimes(5);
  });

  it("montada con la pestaña oculta hace la carga inicial, pero no arranca el ciclo hasta que vuelva a estar visible", async () => {
    visibility = "hidden";
    vi.mocked(attendanceApiService.getSummary).mockResolvedValue(buildSummary());
    renderPage();
    await flush(3 * ATTENDANCE_REFRESH_INTERVAL_MS);
    expect(attendanceApiService.getSummary).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Gomez, Ana")).toBeInTheDocument();

    await setVisibility("visible");
    await flush();
    expect(attendanceApiService.getSummary).toHaveBeenCalledTimes(2);
  });

  it("al desmontar no deja intervalos ni listeners: ni el tiempo ni visibilitychange vuelven a pedir el resumen", async () => {
    vi.mocked(attendanceApiService.getSummary).mockResolvedValue(buildSummary());
    const view = renderPage();
    await flush();
    view.unmount();

    await flush(3 * ATTENDANCE_REFRESH_INTERVAL_MS);
    await setVisibility("hidden");
    await setVisibility("visible");
    await flush();

    expect(attendanceApiService.getSummary).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("AttendancePage — Etapa 14G.3 (refresh silencioso de Problemas de fichada)", () => {
  it("muestra el loading grande sólo en la carga inicial de Problemas de fichada, cuando todavía no hay observaciones en pantalla", async () => {
    vi.mocked(attendanceApiService.getSummary).mockResolvedValue(buildSummary());
    let resolveObservations!: (value: { data: AttendanceObservation[]; meta: { total: number; pageSize: number; hasMore: boolean; nextBefore: string | null } }) => void;
    vi.mocked(attendanceApiService.getObservations).mockReturnValue(new Promise((resolve) => { resolveObservations = resolve; }));

    renderPage();
    await screen.findByText("Gomez, Ana");
    expect(document.querySelectorAll(".skeleton-bar").length).toBeGreaterThan(0);

    resolveObservations({ data: [], meta: { total: 0, pageSize: 10, hasMore: false, nextBefore: null } });
    await waitFor(() => expect(document.querySelectorAll(".skeleton-bar").length).toBe(0));
  });

  it("cambiar el filtro 'Mostrar' no blanquea la tabla de problemas de fichada mientras llega la respuesta nueva", async () => {
    vi.mocked(attendanceApiService.getSummary).mockResolvedValue(buildSummary());
    const firstObservation: AttendanceObservation = {
      kind: "SHIFT",
      occurredAt: "2026-08-27T20:00:00.000Z",
      shift: buildShift({
        id: "shift-obs-1",
        status: "OBSERVADO",
        reviewStatus: "PENDIENTE",
        employee: { id: "employee-3", legajo: "300", dni: "30777666", firstName: "Marta", lastName: "Diaz", status: "ACTIVO" },
      }),
    };
    vi.mocked(attendanceApiService.getObservations).mockResolvedValueOnce({
      data: [firstObservation],
      meta: { total: 1, pageSize: 10, hasMore: false, nextBefore: null },
    });

    renderPage();
    await screen.findByText("Diaz, Marta");
    expect(document.querySelectorAll(".skeleton-bar").length).toBe(0);

    let resolveObservations!: (value: { data: AttendanceObservation[]; meta: { total: number; pageSize: number; hasMore: boolean; nextBefore: string | null } }) => void;
    vi.mocked(attendanceApiService.getObservations).mockReturnValue(new Promise((resolve) => { resolveObservations = resolve; }));

    fireEvent.change(screen.getByLabelText("Mostrar"), { target: { value: "SHIFT" } });
    await waitFor(() => expect(attendanceApiService.getObservations).toHaveBeenCalledTimes(2));

    // Mientras la respuesta del nuevo filtro está en vuelo, la fila anterior
    // sigue visible (no se reemplaza por el skeleton de carga completo).
    expect(screen.getByText("Diaz, Marta")).toBeInTheDocument();
    expect(document.querySelectorAll(".skeleton-bar").length).toBe(0);

    resolveObservations({ data: [], meta: { total: 0, pageSize: 10, hasMore: false, nextBefore: null } });
    await waitFor(() => expect(screen.queryByText("Diaz, Marta")).not.toBeInTheDocument());
  });
});

describe("AttendancePage — Etapa 10E (traducción de problemas de fichada, sin enums crudos)", () => {
  it("una jornada con status FALTA_SALIDA se muestra como 'Falta registrar la salida', nunca como el enum crudo", async () => {
    vi.mocked(attendanceApiService.getSummary).mockResolvedValueOnce(buildSummary({ totals: { open: 0, closed: 0, observed: 1, workedHours: 0 }, openShifts: [] }));
    const observation: AttendanceObservation = {
      kind: "SHIFT",
      occurredAt: "2026-08-27T20:00:00.000Z",
      shift: buildShift({ id: "shift-falta-salida", status: "FALTA_SALIDA", reviewStatus: "PENDIENTE" }),
    };
    vi.mocked(attendanceApiService.getObservations).mockResolvedValueOnce({
      data: [observation],
      meta: { total: 1, pageSize: 10, hasMore: false, nextBefore: null },
    });

    renderPage();

    await screen.findByText("Falta registrar la salida");
    expect(screen.queryByText(/FALTA_SALIDA/)).not.toBeInTheDocument();
    expect(screen.queryByText(/FALTA SALIDA/)).not.toBeInTheDocument();
  });
});

async function findModalScope() {
  // NoveltyFromContextModal muestra "Crear novedad desde alerta" mientras
  // resuelve el legajo (breve, síncrono en los mocks de test) y "Nueva
  // novedad" (el título propio de NoveltyModal) una vez resuelto -- se
  // espera directamente por el título final para no correr contra un
  // estado transitorio que ya pasó.
  const heading = await screen.findByText("Nueva novedad");
  return within(heading.closest(".modal") as HTMLElement);
}

// Etapa 15G.2 (docs/decisions/ALERT_TO_NOVELTY_FLOW_15G2.md): "Crear
// novedad" desde una observación de asistencia (ausencia/falta de
// fichada) -- mismo endpoint/flujo normal de creación, sin efecto sobre
// TimeEntry ni cambio de estado de la observación.
describe("AttendancePage — Etapa 15G.2 (crear novedad desde alerta/observación de asistencia)", () => {
  it("una incidencia de inactividad (ausencia) muestra el botón 'Crear novedad'", async () => {
    vi.mocked(attendanceApiService.getSummary).mockResolvedValueOnce(buildSummary({ totals: { open: 0, closed: 0, observed: 1, workedHours: 0 }, openShifts: [] }));
    vi.mocked(attendanceApiService.getObservations).mockResolvedValueOnce({
      data: [{ kind: "INACTIVITY", occurredAt: "2026-08-27T00:00:00.000Z", incident: buildInactivityIncident() }],
      meta: { total: 1, pageSize: 10, hasMore: false, nextBefore: null },
    });

    renderPage();

    expect(await screen.findByRole("button", { name: "Crear novedad" })).toBeInTheDocument();
  });

  // Ajuste (evitar over-fetching, docs/decisions/ALERT_TO_NOVELTY_FLOW_15G2.md):
  // la incidencia ya trae id/legajo/nombre/apellido del empleado -- el
  // modal abre precargado sin ninguna llamada de red adicional.
  it("click en 'Crear novedad' de una ausencia abre NoveltyModal precargado con fecha y observación de la incidencia, SIN llamar a employeeApiService.getById", async () => {
    vi.mocked(attendanceApiService.getSummary).mockResolvedValueOnce(buildSummary({ totals: { open: 0, closed: 0, observed: 1, workedHours: 0 }, openShifts: [] }));
    vi.mocked(attendanceApiService.getObservations).mockResolvedValueOnce({
      data: [{ kind: "INACTIVITY", occurredAt: "2026-08-27T00:00:00.000Z", incident: buildInactivityIncident() }],
      meta: { total: 1, pageSize: 10, hasMore: false, nextBefore: null },
    });
    vi.mocked(noveltyTypeApiService.getAll).mockResolvedValue([buildGenericActiveType()]);

    renderPage();
    await userEvent.click(await screen.findByRole("button", { name: "Crear novedad" }));

    const modal = await findModalScope();
    await waitFor(() => expect(modal.getByLabelText(/^(Desde|Fecha) \*$/)).toHaveValue("2026-08-27"));
    // Ausencia no tiene NoveltyType "Ausencia" seedeado garantizado -> sin
    // tipo sugerido, cae al primer tipo activo (mismo comportamiento de
    // siempre, sin romper).
    expect(modal.getByLabelText("Tipo de novedad")).toHaveValue("type-vacaciones");
    expect(modal.getByText(/Origen: alerta del fichador/)).toBeInTheDocument();
    expect(modal.getByText(/no registró fichadas/)).toBeInTheDocument();
    expect(modal.queryByText(/incident-1/)).not.toBeInTheDocument();
    expect(employeeApiService.getById).not.toHaveBeenCalled();
  });

  it("una jornada con falta de fichada (SHIFT) también muestra 'Crear novedad', con una observación humana sin id técnico de la jornada", async () => {
    vi.mocked(attendanceApiService.getSummary).mockResolvedValueOnce(buildSummary({ totals: { open: 0, closed: 0, observed: 1, workedHours: 0 }, openShifts: [] }));
    vi.mocked(attendanceApiService.getObservations).mockResolvedValueOnce({
      data: [{ kind: "SHIFT", occurredAt: "2026-08-27T20:00:00.000Z", shift: buildShift({ id: "shift-falta-salida", status: "FALTA_SALIDA", reviewStatus: "PENDIENTE" }) }],
      meta: { total: 1, pageSize: 10, hasMore: false, nextBefore: null },
    });
    vi.mocked(noveltyTypeApiService.getAll).mockResolvedValue([buildGenericActiveType()]);

    renderPage();
    await screen.findByText("Falta registrar la salida");
    await userEvent.click(screen.getByRole("button", { name: "Crear novedad" }));

    const modal = await findModalScope();
    expect(modal.getByText(/Origen: alerta del fichador/)).toBeInTheDocument();
    expect(modal.queryByText(/shift-falta-salida/)).not.toBeInTheDocument();
  });

  it("guardar la novedad precargada usa el flujo normal de creación y no cambia el estado de la observación", async () => {
    vi.mocked(attendanceApiService.getSummary).mockResolvedValueOnce(buildSummary({ totals: { open: 0, closed: 0, observed: 1, workedHours: 0 }, openShifts: [] }));
    vi.mocked(attendanceApiService.getObservations).mockResolvedValueOnce({
      data: [{ kind: "INACTIVITY", occurredAt: "2026-08-27T00:00:00.000Z", incident: buildInactivityIncident() }],
      meta: { total: 1, pageSize: 10, hasMore: false, nextBefore: null },
    });
    vi.mocked(noveltyTypeApiService.getAll).mockResolvedValue([buildGenericActiveType()]);
    vi.mocked(noveltyApiService.create).mockResolvedValue([{ id: "novelty-1" } as never]);
    const resolveObservationSpy = vi.spyOn(attendanceApiService, "resolveObservation");

    renderPage();
    await userEvent.click(await screen.findByRole("button", { name: "Crear novedad" }));
    const modal = await findModalScope();
    await userEvent.click(modal.getByRole("button", { name: "Guardar novedad" }));

    await waitFor(() => expect(noveltyApiService.create).toHaveBeenCalledWith(
      expect.objectContaining({ employeeIds: ["employee-1"], noveltyTypeId: "type-vacaciones" }),
    ));
    await screen.findByText("Novedad creada. RRHH la revisa como cualquier otra novedad.");
    expect(resolveObservationSpy).not.toHaveBeenCalled();
    expect(employeeApiService.getById).not.toHaveBeenCalled();
    resolveObservationSpy.mockRestore();
  });
});

// Etapa 15M.16: mismo bug que NotificationsPage.test.tsx (mismo flujo de
// origen, Etapa 15G.2) -- al ".toast" de "Novedad creada..." le faltaba el
// auto-cierre y quedaba anclado en pantalla para siempre.
describe("AttendancePage — Etapa 15M.16 (el toast de 'Novedad creada' es temporal)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("el mensaje desaparece solo después de TOAST_SUCCESS_MS, sin acción del usuario", async () => {
    vi.mocked(attendanceApiService.getSummary).mockResolvedValueOnce(buildSummary({ totals: { open: 0, closed: 0, observed: 1, workedHours: 0 }, openShifts: [] }));
    vi.mocked(attendanceApiService.getObservations).mockResolvedValueOnce({
      data: [{ kind: "INACTIVITY", occurredAt: "2026-08-27T00:00:00.000Z", incident: buildInactivityIncident() }],
      meta: { total: 1, pageSize: 10, hasMore: false, nextBefore: null },
    });
    vi.mocked(noveltyTypeApiService.getAll).mockResolvedValue([buildGenericActiveType()]);
    vi.mocked(noveltyApiService.create).mockResolvedValue([{ id: "novelty-1" } as never]);
    vi.useFakeTimers({ shouldAdvanceTime: true });

    renderPage();
    await userEvent.click(await screen.findByRole("button", { name: "Crear novedad" }));
    const modal = await findModalScope();
    await userEvent.click(modal.getByRole("button", { name: "Guardar novedad" }));

    await vi.waitFor(() => expect(screen.getByText("Novedad creada. RRHH la revisa como cualquier otra novedad.")).toBeInTheDocument());
    expect(screen.getByText("Novedad creada. RRHH la revisa como cualquier otra novedad.").closest('[role="status"]')).not.toBeNull();

    vi.advanceTimersByTime(TOAST_SUCCESS_MS);

    await vi.waitFor(() =>
      expect(screen.queryByText("Novedad creada. RRHH la revisa como cualquier otra novedad.")).not.toBeInTheDocument(),
    );
  });
});

// F9 (docs/decisions/FICHADOR_STANDALONE_PWA_PLAN.md §28): el origen de una
// jornada de kiosco nombra al dispositivo con el dato que trae la misma
// respuesta (sin pedir dispositivos aparte).
describe("AttendancePage — F9 (Kiosco · <dispositivo>)", () => {
  const punchEvidence = (deviceName: string | null) => ({ id: `p-${deviceName}`, timestamp: "2026-08-27T12:00:00.000Z", source: "KIOSK", status: "VALIDA", faceDetected: true, device: deviceName === null ? null : { name: deviceName } });

  it("muestra 'Kiosco · <nombre>' con dispositivo, 'Kiosco' en el histórico sin dispositivo y conserva el resto de los orígenes", async () => {
    vi.mocked(attendanceApiService.getSummary).mockResolvedValue(buildSummary({
      totals: { open: 3, closed: 0, observed: 0, workedHours: 0 },
      openShifts: [
        buildShift({ id: "s-kiosk", source: "KIOSK", startPunch: punchEvidence("Pañol principal") }),
        buildShift({ id: "s-history", employeeId: "employee-2", source: "KIOSK", startPunch: punchEvidence(null), employee: { id: "employee-2", legajo: "200", dni: "30222333", firstName: "Bruno", lastName: "Diaz", status: "ACTIVO" } }),
        buildShift({ id: "s-legacy", employeeId: "employee-3", source: "PUBLIC_CLOCK_PHOTO", startPunch: { ...punchEvidence("Pañol principal"), source: "PUBLIC_CLOCK_PHOTO" }, employee: { id: "employee-3", legajo: "300", dni: "30333444", firstName: "Carla", lastName: "Ruiz", status: "ACTIVO" } }),
      ],
    }));
    renderPage();

    expect(await screen.findByText("Kiosco · Pañol principal")).toBeInTheDocument();
    expect(screen.getByText("Kiosco")).toBeInTheDocument();
    expect(screen.getByText("Fichador con foto")).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/undefined|KIOSK|PUBLIC_CLOCK_PHOTO/);
  });
});

// Problemas de fichada → «Corregir horas» (FALTA_SALIDA): modal sin salir de
// Asistencia, con la carga horaria de la grilla (getTimeGrid) y su mismo
// guardado (timeEntryApiService.save / saveManualHourConceptBreakdown). Después
// de guardar, la resolución pide motivo. «Resolver» sigue siendo independiente.
describe("AttendancePage — «Corregir horas» en problemas FALTA_SALIDA", () => {
  const faltaSalida = (overrides: Partial<AttendanceShift> = {}): AttendanceObservation => ({
    kind: "SHIFT",
    occurredAt: "2026-08-27T12:00:00.000Z",
    shift: buildShift({ id: "shift-fs", status: "FALTA_SALIDA", reviewStatus: "PENDIENTE", startAt: "2026-08-27T12:00:00.000Z", ...overrides }),
  });
  const mockObservations = (data: AttendanceObservation[]) => vi.mocked(attendanceApiService.getObservations).mockResolvedValue({ data, meta: { total: data.length, pageSize: 10, hasMore: false, nextBefore: null } });

  const concept = (id: string, name: string, extra: Record<string, unknown> = {}) => ({ id, code: id.toUpperCase(), name, kind: "NORMAL", status: "ACTIVO", ...extra });
  const baseRow = { concept: concept("hc-base", "Hora normal", { systemRole: "NORMAL_BASE", loadMode: null }), role: "NORMAL_BASE", enabled: true, minutesByDay: {}, totalMinutes: 0, manualMinutesByDay: {}, automaticMinutesByDay: {}, accumulatedMinutesByDay: {} };
  const serenoRow = (minutesByDay: Record<string, number> = {}) => ({ concept: concept("hc-sereno", "Sereno", { kind: "ADICIONAL", loadMode: "MANUAL", workTreatment: "ADDITIVE" }), role: "ADDITIONAL", enabled: true, minutesByDay, totalMinutes: 0, manualMinutesByDay: minutesByDay, automaticMinutesByDay: {}, accumulatedMinutesByDay: {} });
  const autoRow = { concept: concept("hc-auto", "Nocturnas", { kind: "ADICIONAL", loadMode: "AUTOMATIC" }), role: "ADDITIONAL", enabled: true, minutesByDay: {}, totalMinutes: 0, manualMinutesByDay: {}, automaticMinutesByDay: {}, accumulatedMinutesByDay: {} };
  const disabledRow = { concept: concept("hc-off", "Camioneta", { kind: "ADICIONAL", loadMode: "MANUAL" }), role: "ADDITIONAL", enabled: false, minutesByDay: {}, totalMinutes: 0, manualMinutesByDay: {}, automaticMinutesByDay: {}, accumulatedMinutesByDay: {} };
  const entry = (overrides: Partial<TimeEntry>): TimeEntry => ({ id: "te-1", employeeId: "employee-1", period: "2026-08", day: 27, type: "Hora normal", hours: 0, status: "Aprobado", conceptId: "hc-base", ...overrides });
  const automaticZero = (period: string, day: number) => entry({ id: `zero-${day}`, period, day, hours: 0, totalMinutes: 0, source: "KIOSK", workShiftId: "shift-fs", notes: "0 h — Falta registrar la salida." });
  const grid = (entries: TimeEntry[], rows: unknown[] = [baseRow, serenoRow(), autoRow, disabledRow]) => ({ employee: {}, entries, rows } as unknown as EmployeeTimeGrid);

  beforeEach(() => {
    vi.mocked(attendanceApiService.getSummary).mockResolvedValue(buildSummary({ totals: { open: 0, closed: 0, observed: 1, workedHours: 0 }, openShifts: [] }));
    vi.mocked(employeeApiService.getTimeGrid).mockResolvedValue(grid([automaticZero("2026-08", 27)]));
    vi.mocked(timeEntryApiService.save).mockImplementation(async (payload) => ({ ...payload, id: `saved-${payload.period}-${payload.day}` }) as TimeEntry);
    vi.mocked(employeeApiService.saveManualHourConceptBreakdown).mockResolvedValue({});
  });

  async function openModal() {
    await userEvent.click(await screen.findByRole("button", { name: "Corregir horas" }));
    return screen.findByRole("dialog", { name: "Corregir horas · Falta registrar la salida" });
  }

  it("abre un modal sin navegar, con empleado, las dos fechas de la jornada y sólo los conceptos habilitados", async () => {
    mockObservations([faltaSalida()]);
    renderPage();
    const dialog = await openModal();
    expect(currentUrl()).toBe("/asistencia");
    expect(employeeApiService.getTimeGrid).toHaveBeenCalledTimes(1);
    expect(employeeApiService.getTimeGrid).toHaveBeenCalledWith("employee-1", "2026-08", { includeDetails: false });
    expect(within(dialog).getAllByText("Gomez, Ana · Legajo 100").length).toBeGreaterThan(0);
    expect(await within(dialog).findByRole("columnheader", { name: /Jue 27\/08/ })).toBeInTheDocument();
    expect(within(dialog).getByRole("columnheader", { name: /Vie 28\/08/ })).toBeInTheDocument();
    expect(within(dialog).getByRole("rowheader", { name: /Horas base/ })).toBeInTheDocument();
    expect(within(dialog).getByRole("rowheader", { name: /Sereno/ })).toBeInTheDocument();
    expect(within(dialog).getByRole("rowheader", { name: /Nocturnas/ })).toBeInTheDocument();
    expect(within(dialog).queryByRole("rowheader", { name: /Camioneta/ })).not.toBeInTheDocument();
    // El automático no se edita.
    expect(within(dialog).queryByLabelText(/Nocturnas, Jue 27\/08/)).not.toBeInTheDocument();
  });

  it("no sugiere horas: el 0 h automático y el día sin carga quedan vacíos; una carga de una persona muestra su valor", async () => {
    vi.mocked(employeeApiService.getTimeGrid).mockResolvedValue(grid([automaticZero("2026-08", 27), entry({ id: "te-28", day: 28, hours: 6.5, totalMinutes: 390, createdBy: "RRHH" })], [baseRow, serenoRow({ "27": 120 })]));
    mockObservations([faltaSalida()]);
    renderPage();
    const dialog = await openModal();
    expect(await within(dialog).findByLabelText("Horas base, Jue 27/08 (horas y minutos)")).toHaveValue("");
    expect(within(dialog).getByText("Registro automático de 0 h (vencimiento)")).toBeInTheDocument();
    expect(within(dialog).getByLabelText("Horas base, Vie 28/08 (horas y minutos)")).toHaveValue("06:30");
    expect(within(dialog).getByLabelText("Sereno, Jue 27/08 (horas y minutos)")).toHaveValue("02:00");
    expect(within(dialog).getByRole("button", { name: "Guardar horas" })).toBeDisabled();
    expect(within(dialog).queryByDisplayValue("8")).not.toBeInTheDocument();
  });

  it("jornada que cruza de mes: carga los dos períodos y guarda cada fecha en el suyo, corrigiendo el 0 h existente", async () => {
    vi.mocked(employeeApiService.getTimeGrid).mockImplementation(async (_id, period) => grid(period === "2026-08" ? [automaticZero("2026-08", 31)] : []));
    // 31/08 23:15 ART
    mockObservations([faltaSalida({ startAt: "2026-09-01T02:15:00.000Z" })]);
    renderPage();
    const dialog = await openModal();
    expect(employeeApiService.getTimeGrid).toHaveBeenCalledWith("employee-1", "2026-08", { includeDetails: false });
    expect(employeeApiService.getTimeGrid).toHaveBeenCalledWith("employee-1", "2026-09", { includeDetails: false });
    fireEvent.change(await within(dialog).findByLabelText("Horas base, Lun 31/08 (horas y minutos)"), { target: { value: "0:45" } });
    fireEvent.change(within(dialog).getByLabelText("Horas base, Mar 01/09 (horas y minutos)"), { target: { value: "7" } });
    await userEvent.click(within(dialog).getByRole("button", { name: "Guardar horas" }));
    expect(timeEntryApiService.save).toHaveBeenNthCalledWith(1, expect.objectContaining({ period: "2026-08", day: 31, totalMinutes: 45, conceptId: "hc-base", notes: "" }), { knownExistingId: "zero-31" });
    expect(timeEntryApiService.save).toHaveBeenNthCalledWith(2, expect.objectContaining({ period: "2026-09", day: 1, totalMinutes: 420 }), { knownExistingId: null });
    expect(await within(dialog).findByText("Horas guardadas")).toBeInTheDocument();
  });

  it("guardar y resolver: el motivo es obligatorio, se resuelve la jornada y la lista se actualiza", async () => {
    const resolveSpy = vi.spyOn(attendanceApiService, "resolveObservation").mockResolvedValue({ data: {} });
    mockObservations([faltaSalida()]);
    renderPage();
    const dialog = await openModal();
    fireEvent.change(await within(dialog).findByLabelText("Horas base, Vie 28/08 (horas y minutos)"), { target: { value: "5" } });
    fireEvent.change(within(dialog).getByLabelText("Sereno, Vie 28/08 (horas y minutos)"), { target: { value: "5" } });
    await userEvent.click(within(dialog).getByRole("button", { name: "Guardar horas" }));
    expect(timeEntryApiService.save).toHaveBeenCalledTimes(1);
    expect(employeeApiService.saveManualHourConceptBreakdown).toHaveBeenCalledWith("employee-1", { date: "2026-08-28", hourConceptId: "hc-sereno", minutes: 300, observation: null });
    const resolveButton = await within(dialog).findByRole("button", { name: "Resolver observación" });
    expect(resolveButton).toBeDisabled();
    const callsBefore = vi.mocked(attendanceApiService.getObservations).mock.calls.length;
    fireEvent.change(within(dialog).getByLabelText("Cómo se resolvió"), { target: { value: "Se cargaron las horas informadas" } });
    await userEvent.click(resolveButton);
    expect(resolveSpy).toHaveBeenCalledWith("SHIFT", "shift-fs", "RESUELTA", "Se cargaron las horas informadas");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await waitFor(() => expect(vi.mocked(attendanceApiService.getObservations).mock.calls.length).toBeGreaterThan(callsBefore));
    resolveSpy.mockRestore();
  });

  it("si falla un guardado informa el error, conserva lo escrito y el reintento no repite lo ya guardado", async () => {
    vi.mocked(employeeApiService.saveManualHourConceptBreakdown)
      .mockRejectedValueOnce(new ApiError("Las horas superan la base.", "WITHIN_BASE_EXCEEDS_BASE_HOURS", 400))
      .mockResolvedValueOnce({});
    mockObservations([faltaSalida()]);
    renderPage();
    const dialog = await openModal();
    fireEvent.change(await within(dialog).findByLabelText("Horas base, Jue 27/08 (horas y minutos)"), { target: { value: "4" } });
    fireEvent.change(within(dialog).getByLabelText("Sereno, Jue 27/08 (horas y minutos)"), { target: { value: "6" } });
    await userEvent.click(within(dialog).getByRole("button", { name: "Guardar horas" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Jue 27/08, Sereno: Las horas superan la base.");
    expect(within(dialog).getByLabelText("Horas base, Jue 27/08 (horas y minutos)")).toHaveValue("4");
    expect(within(dialog).getByLabelText("Sereno, Jue 27/08 (horas y minutos)")).toHaveValue("6");
    fireEvent.change(within(dialog).getByLabelText("Sereno, Jue 27/08 (horas y minutos)"), { target: { value: "3" } });
    await userEvent.click(within(dialog).getByRole("button", { name: "Guardar horas" }));
    // Horas base ya había quedado guardada: no se vuelve a enviar (ni se crea otra fila).
    expect(timeEntryApiService.save).toHaveBeenCalledTimes(1);
    expect(employeeApiService.saveManualHourConceptBreakdown).toHaveBeenLastCalledWith("employee-1", expect.objectContaining({ minutes: 180 }));
    expect(await within(dialog).findByText("Horas guardadas")).toBeInTheDocument();
  });

  it("un rechazo de Horas base muestra el mensaje de la grilla y no avanza a resolver", async () => {
    vi.mocked(timeEntryApiService.save).mockRejectedValueOnce(new ApiError("Período cerrado", "PERIOD_CLOSED", 409));
    mockObservations([faltaSalida()]);
    renderPage();
    const dialog = await openModal();
    fireEvent.change(await within(dialog).findByLabelText("Horas base, Jue 27/08 (horas y minutos)"), { target: { value: "30" } });
    await userEvent.click(within(dialog).getByRole("button", { name: "Guardar horas" }));
    expect(within(dialog).getByRole("alert")).toHaveTextContent("El máximo es 24:00.");
    expect(timeEntryApiService.save).not.toHaveBeenCalled();
    fireEvent.change(within(dialog).getByLabelText("Horas base, Jue 27/08 (horas y minutos)"), { target: { value: "8" } });
    await userEvent.click(within(dialog).getByRole("button", { name: "Guardar horas" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("El período está cerrado. Reabrilo desde Cierres mensuales para modificarlo.");
    expect(within(dialog).queryByText("Horas guardadas")).not.toBeInTheDocument();
  });

  it("si falla la resolución, las horas no se vuelven a guardar y el motivo se conserva para reintentar", async () => {
    const resolveSpy = vi.spyOn(attendanceApiService, "resolveObservation").mockRejectedValueOnce(new ApiError("Error", "INTERNAL", 500)).mockResolvedValueOnce({ data: {} });
    mockObservations([faltaSalida()]);
    renderPage();
    const dialog = await openModal();
    fireEvent.change(await within(dialog).findByLabelText("Horas base, Jue 27/08 (horas y minutos)"), { target: { value: "4" } });
    await userEvent.click(within(dialog).getByRole("button", { name: "Guardar horas" }));
    fireEvent.change(await within(dialog).findByLabelText("Cómo se resolvió"), { target: { value: "Horas confirmadas" } });
    await userEvent.click(within(dialog).getByRole("button", { name: "Resolver observación" }));
    expect(await within(dialog).findByRole("alert")).toBeInTheDocument();
    expect(within(dialog).getByLabelText("Cómo se resolvió")).toHaveValue("Horas confirmadas");
    await userEvent.click(within(dialog).getByRole("button", { name: "Resolver observación" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(resolveSpy).toHaveBeenCalledTimes(2);
    expect(timeEntryApiService.save).toHaveBeenCalledTimes(1);
    resolveSpy.mockRestore();
  });

  it("«Abrir en Carga de horas» lleva a la grilla del legajo con el día en foco y regreso al problema con los filtros activos", async () => {
    mockObservations([faltaSalida()]);
    renderPage();
    await screen.findByRole("button", { name: "Corregir horas" });
    fireEvent.change(screen.getByLabelText("Mostrar"), { target: { value: "SHIFT" } });
    fireEvent.change(screen.getByPlaceholderText("Nombre, legajo o puesto"), { target: { value: "Gomez" } });
    const dialog = await openModal();
    const link = await within(dialog).findByRole("link", { name: "Abrir en Carga de horas" });
    const url = new URL(link.getAttribute("href")!, "http://app.test");
    expect(url.pathname).toBe("/horas/employee-1");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      period: "2026-08",
      date: "2026-08-27",
      shift: "shift-fs",
      from: "attendance-problem",
      returnTo: "/asistencia?type=SHIFT&q=Gomez&focus=SHIFT-shift-fs",
    });
  });

  it("no aparece en otros problemas (jornada observada, intento inválido, sin actividad)", async () => {
    mockObservations([
      { kind: "SHIFT", occurredAt: "2026-08-27T12:00:00.000Z", shift: buildShift({ id: "shift-obs", status: "OBSERVADO", reviewStatus: "PENDIENTE" }) },
      { kind: "PUNCH", occurredAt: "2026-08-27T12:00:00.000Z", punch: { id: "punch-1", type: "INGRESO", reviewStatus: "PENDIENTE", source: "KIOSK", faceValidationStatus: "NO_FACE", employee: { id: "employee-1", legajo: "100", firstName: "Ana", lastName: "Gomez" } } as never },
      { kind: "INACTIVITY", occurredAt: "2026-08-27T00:00:00.000Z", incident: buildInactivityIncident() },
    ]);
    renderPage();
    await screen.findByText("Jornada observada");
    expect(screen.queryByRole("button", { name: "Corregir horas" })).not.toBeInTheDocument();
  });

  it("«Resolver» sigue siendo independiente: abre su modal con motivo obligatorio y no carga horas", async () => {
    mockObservations([faltaSalida()]);
    const resolveSpy = vi.spyOn(attendanceApiService, "resolveObservation");
    renderPage();
    await screen.findByRole("button", { name: "Corregir horas" });
    await userEvent.click(screen.getByRole("button", { name: "Resolver" }));
    expect(await screen.findByText("Resolver problema de fichada")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Confirmar resolución" })).toBeDisabled();
    expect(resolveSpy).not.toHaveBeenCalled();
    expect(employeeApiService.getTimeGrid).not.toHaveBeenCalled();
    resolveSpy.mockRestore();
  });

  it("también se ofrece en problemas ya resueltos (corregir horas no depende de la resolución)", async () => {
    mockObservations([faltaSalida({ reviewStatus: "RESUELTA" })]);
    renderPage("/asistencia?status=RESUELTA");
    expect(await screen.findByRole("button", { name: "Corregir horas" })).toBeInTheDocument();
  });

  it("al volver, aplica los filtros validados de la URL y resalta la fila del problema", async () => {
    mockObservations([faltaSalida()]);
    renderPage("/asistencia?type=SHIFT&status=RESUELTA&q=Gomez&observationDate=2026-08-27&focus=SHIFT-shift-fs");
    await screen.findByRole("button", { name: "Corregir horas" });
    expect(attendanceApiService.getObservations).toHaveBeenCalledWith(expect.objectContaining({ type: "SHIFT", reviewStatus: "RESUELTA", search: "Gomez", date: "2026-08-27" }));
    expect(screen.getByLabelText("Mostrar")).toHaveValue("SHIFT");
    expect(document.querySelector('tr.is-focus-row')?.getAttribute("data-observation-id")).toBe("SHIFT-shift-fs");
  });

  it("ignora parámetros de regreso inválidos y usa los valores por defecto", async () => {
    mockObservations([faltaSalida()]);
    renderPage("/asistencia?type=OTRO&status=X&focus=PUNCH-1&observationDate=2026-02-30");
    await screen.findByRole("button", { name: "Corregir horas" });
    expect(attendanceApiService.getObservations).toHaveBeenCalledWith(expect.objectContaining({ type: "ALL", reviewStatus: "PENDIENTE", date: undefined }));
    expect(document.querySelector("tr.is-focus-row")).toBeNull();
  });
});

describe("AttendancePage — E2 (pestañas con contadores, filtros unificados, estados)", () => {
  const observation = (id: string): AttendanceObservation => ({
    kind: "SHIFT",
    occurredAt: "2026-08-27T12:00:00.000Z",
    shift: buildShift({ id, status: "FALTA_SALIDA", reviewStatus: "PENDIENTE" }),
  });

  beforeEach(() => {
    vi.mocked(attendanceApiService.getSummary).mockResolvedValue(buildSummary({
      totals: { open: 1, closed: 2, observed: 9, workedHours: 4 },
      openShifts: [buildShift()],
      closedShifts: [
        buildShift({ id: "closed-1", status: "CERRADO", endAt: "2026-08-27T16:00:00.000Z", employee: { id: "employee-2", legajo: "200", dni: "1", firstName: "Bruno", lastName: "Diaz", status: "ACTIVO" } }),
        buildShift({ id: "closed-2", status: "CERRADO", endAt: "2026-08-27T16:00:00.000Z", employee: { id: "employee-3", legajo: "300", dni: "2", firstName: "Carla", lastName: "Ruiz", status: "ACTIVO" } }),
      ],
    }));
    vi.mocked(attendanceApiService.getObservations).mockResolvedValue({ data: [observation("p-1"), observation("p-2")], meta: { total: 14, pageSize: 10, hasMore: true, nextBefore: "cursor-1" } });
  });

  it("abre en «Problemas de fichada» y cada pestaña muestra el total de la misma respuesta que llena su tabla", async () => {
    renderPage();
    expect(await screen.findByRole("tab", { name: "Problemas de fichada (14)" })).toHaveAttribute("aria-selected", "true");
    expect(await screen.findByRole("tab", { name: "Jornadas abiertas (1)" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Jornadas cerradas (2)" })).toBeInTheDocument();
    expect(screen.getByText(/problemas pendientes · mostrando 2/)).toBeInTheDocument();
  });

  it("al cambiar un filtro, el contador y las filas se actualizan juntos con la nueva respuesta", async () => {
    renderPage();
    await screen.findByRole("tab", { name: "Problemas de fichada (14)" });
    vi.mocked(attendanceApiService.getObservations).mockResolvedValue({ data: [observation("p-3")], meta: { total: 1, pageSize: 10, hasMore: false, nextBefore: null } });
    fireEvent.change(screen.getByLabelText("Estado"), { target: { value: "RESUELTA" } });
    expect(await screen.findByRole("tab", { name: "Problemas de fichada (1)" })).toBeInTheDocument();
    expect(screen.getByText(/problemas resueltos · mostrando 1/)).toBeInTheDocument();
    expect(attendanceApiService.getObservations).toHaveBeenLastCalledWith(expect.objectContaining({ reviewStatus: "RESUELTA" }));
  });

  it("cambiar de pestaña no vuelve a pedir datos y queda reflejado en la URL (?tab)", async () => {
    renderPage();
    await screen.findByRole("tab", { name: "Jornadas abiertas (1)" });
    const summaryCalls = vi.mocked(attendanceApiService.getSummary).mock.calls.length;
    const observationCalls = vi.mocked(attendanceApiService.getObservations).mock.calls.length;
    await userEvent.click(screen.getByRole("tab", { name: "Jornadas cerradas (2)" }));
    expect(screen.getByRole("tab", { name: "Jornadas cerradas (2)" })).toHaveAttribute("aria-selected", "true");
    expect(currentUrl()).toBe("/asistencia?tab=cerradas");
    await userEvent.click(screen.getByRole("tab", { name: "Jornadas abiertas (1)" }));
    expect(currentUrl()).toBe("/asistencia?tab=abiertas");
    await userEvent.click(screen.getByRole("tab", { name: "Problemas de fichada (14)" }));
    expect(currentUrl()).toBe("/asistencia");
    expect(attendanceApiService.getSummary).toHaveBeenCalledTimes(summaryCalls);
    expect(attendanceApiService.getObservations).toHaveBeenCalledTimes(observationCalls);
  });

  it("sólo el panel activo es visible; los inactivos quedan ocultos", async () => {
    renderPage("/asistencia?tab=cerradas");
    expect(await screen.findByRole("tab", { name: "Jornadas cerradas (2)" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("tabpanel")).toHaveTextContent("Diaz, Bruno");
    expect(screen.queryByRole("tabpanel", { name: /Problemas/ })).not.toBeInTheDocument();
  });

  it("los filtros de Problemas quedan en la URL sin entradas por defecto", async () => {
    renderPage();
    await screen.findByRole("tab", { name: "Problemas de fichada (14)" });
    fireEvent.change(screen.getByLabelText("Mostrar"), { target: { value: "PUNCH" } });
    fireEvent.change(screen.getByLabelText("Estado"), { target: { value: "RESUELTA" } });
    await waitFor(() => expect(currentUrl()).toBe("/asistencia?type=PUNCH&status=RESUELTA"));
    await userEvent.click(screen.getByRole("button", { name: "Limpiar" }));
    await waitFor(() => expect(currentUrl()).toBe("/asistencia"));
  });

  it("llegar con ?date= (Cierres mensuales, jornada abierta) abre «Jornadas abiertas» de esa fecha", async () => {
    renderPage("/asistencia?date=2026-08-20");
    expect(await screen.findByRole("tab", { name: /Jornadas abiertas/ })).toHaveAttribute("aria-selected", "true");
    expect(attendanceApiService.getSummary).toHaveBeenCalledWith("2026-08-20", expect.anything());
  });

  it("con ?date= y ?observationDate= (problema de un día) abre «Problemas de fichada»", async () => {
    renderPage("/asistencia?date=2026-08-20&observationDate=2026-08-20");
    expect(await screen.findByRole("tab", { name: /Problemas de fichada/ })).toHaveAttribute("aria-selected", "true");
  });

  it("si falla Problemas de fichada muestra el error con reintento, sin contador ni vacío falso", async () => {
    vi.mocked(attendanceApiService.getObservations).mockRejectedValueOnce(new Error("network"));
    renderPage();
    expect(await screen.findByText("No se pudieron cargar los problemas de fichada.")).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Problemas de fichada" })).toBeInTheDocument();
    expect(screen.queryByText("No hay problemas de fichada para los filtros seleccionados.")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /Reintentar/ }));
    expect(await screen.findByRole("tab", { name: "Problemas de fichada (14)" })).toBeInTheDocument();
  });

  it("si falla el resumen de jornadas muestra el error con reintento, no «No hay jornadas»", async () => {
    vi.mocked(attendanceApiService.getSummary).mockRejectedValue(new Error("network"));
    renderPage("/asistencia?tab=abiertas");
    expect(await screen.findAllByText("No pudimos cargar las jornadas de esta fecha.")).not.toHaveLength(0);
    expect(screen.queryByText("No hay jornadas abiertas para esta fecha.")).not.toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Jornadas abiertas" })).toBeInTheDocument();
  });

  it("«Cargar 10 más» agrega la página siguiente; si falla, avisa sin perder lo cargado", async () => {
    renderPage();
    await screen.findByRole("tab", { name: "Problemas de fichada (14)" });
    vi.mocked(attendanceApiService.getObservations).mockRejectedValueOnce(new Error("network"));
    await userEvent.click(screen.getByRole("button", { name: "Cargar 10 más" }));
    expect(await screen.findByText("No se pudieron cargar más problemas de fichada.")).toBeInTheDocument();
    expect(screen.getByText(/mostrando 2/)).toBeInTheDocument();
  });
});

describe("AttendancePage — E3 (tarjetas en móvil y acciones agrupadas)", () => {
  it("cada celda de Problemas lleva la etiqueta de su columna (la usa la vista de tarjetas) y las acciones van en dos grupos", async () => {
    vi.mocked(attendanceApiService.getSummary).mockResolvedValue(buildSummary());
    vi.mocked(attendanceApiService.getObservations).mockResolvedValue({
      data: [
        { kind: "SHIFT", occurredAt: "2026-08-27T12:00:00.000Z", shift: buildShift({ id: "shift-fs", status: "FALTA_SALIDA", reviewStatus: "PENDIENTE" }) },
        { kind: "INACTIVITY", occurredAt: "2026-08-27T00:00:00.000Z", incident: buildInactivityIncident() },
      ],
      meta: { total: 2, pageSize: 10, hasMore: false, nextBefore: null },
    });
    renderPage();
    await screen.findByRole("button", { name: "Corregir horas" });
    const table = document.querySelector("table.attendance-review-table")!;
    const headers = [...table.querySelectorAll("thead th")].map((th) => th.textContent);
    for (const row of table.querySelectorAll("tbody tr")) {
      expect([...row.querySelectorAll("td")].map((td) => td.getAttribute("data-label"))).toEqual(headers);
    }
    const firstRowGroups = table.querySelectorAll("tbody tr:first-child .attendance-row-actions-group");
    expect(firstRowGroups).toHaveLength(2);
    expect(within(firstRowGroups[0] as HTMLElement).getByRole("button", { name: "Corregir horas" })).toBeInTheDocument();
    expect(within(firstRowGroups[0] as HTMLElement).getByRole("button", { name: "Resolver" })).toBeInTheDocument();
    expect(within(firstRowGroups[1] as HTMLElement).getByRole("button", { name: "Crear novedad" })).toBeInTheDocument();
  });
});

describe("AttendancePage — navegación a la misma ruta (M1) y tope de búsqueda (M2)", () => {
  function renderWithMenu(url: string) {
    return render(
      <MemoryRouter initialEntries={[url]}>
        <Link to="/asistencia">Menú: Asistencia</Link>
        <Link to="/asistencia?type=PUNCH&status=RESUELTA">Menú: intentos resueltos</Link>
        <AttendancePage />
        <LocationProbe />
      </MemoryRouter>,
    );
  }

  beforeEach(() => {
    vi.mocked(attendanceApiService.getSummary).mockResolvedValue(buildSummary());
  });

  it("volver a /asistencia desde el menú estando en otra pestaña reinicia la vista y la URL queda coherente", async () => {
    renderWithMenu("/asistencia?tab=cerradas&type=SHIFT");
    expect(await screen.findByRole("tab", { name: /Jornadas cerradas/ })).toHaveAttribute("aria-selected", "true");
    await userEvent.click(screen.getByRole("link", { name: "Menú: Asistencia" }));
    await waitFor(() => expect(screen.getByRole("tab", { name: /Problemas de fichada/ })).toHaveAttribute("aria-selected", "true"));
    expect(screen.getByLabelText("Mostrar")).toHaveValue("ALL");
    expect(currentUrl()).toBe("/asistencia");
    await waitFor(() => expect(attendanceApiService.getObservations).toHaveBeenLastCalledWith(expect.objectContaining({ type: "ALL" })));
  });

  it("una navegación externa con filtros en la URL los aplica a la vista", async () => {
    renderWithMenu("/asistencia");
    await screen.findByRole("tab", { name: /Problemas de fichada/ });
    await userEvent.click(screen.getByRole("link", { name: "Menú: intentos resueltos" }));
    await waitFor(() => expect(screen.getByLabelText("Mostrar")).toHaveValue("PUNCH"));
    expect(screen.getByLabelText("Estado")).toHaveValue("RESUELTA");
    expect(currentUrl()).toBe("/asistencia?type=PUNCH&status=RESUELTA");
    await waitFor(() => expect(attendanceApiService.getObservations).toHaveBeenLastCalledWith(expect.objectContaining({ type: "PUNCH", reviewStatus: "RESUELTA" })));
  });

  it("los cambios propios de la vista no se pisan con la URL que ella misma escribe", async () => {
    renderWithMenu("/asistencia");
    await screen.findByRole("tab", { name: /Problemas de fichada/ });
    fireEvent.change(screen.getByLabelText("Mostrar"), { target: { value: "SHIFT" } });
    await userEvent.click(screen.getByRole("tab", { name: /Jornadas abiertas/ }));
    expect(currentUrl()).toBe("/asistencia?tab=abiertas&type=SHIFT");
    expect(screen.getByRole("tab", { name: /Jornadas abiertas/ })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByLabelText("Mostrar")).toHaveValue("SHIFT");
  });

  it("la búsqueda no supera los 100 caracteres, así sobrevive al regreso desde Carga de horas", async () => {
    vi.mocked(attendanceApiService.getObservations).mockResolvedValue({
      data: [{ kind: "SHIFT", occurredAt: "2026-08-27T12:00:00.000Z", shift: buildShift({ id: "shift-fs", status: "FALTA_SALIDA", reviewStatus: "PENDIENTE" }) }],
      meta: { total: 1, pageSize: 10, hasMore: false, nextBefore: null },
    });
    vi.mocked(employeeApiService.getTimeGrid).mockResolvedValue({ employee: {}, entries: [], rows: [] } as unknown as EmployeeTimeGrid);
    renderWithMenu("/asistencia");
    await screen.findByRole("button", { name: "Corregir horas" });
    const search = screen.getByPlaceholderText("Nombre, legajo o puesto");
    fireEvent.change(search, { target: { value: "a".repeat(120) } });
    expect(search).toHaveValue("a".repeat(100));
    await userEvent.click(screen.getByRole("button", { name: "Corregir horas" }));
    const href = (await screen.findByRole("link", { name: "Abrir en Carga de horas" })).getAttribute("href")!;
    expect(new URL(href, "http://app.test").searchParams.get("returnTo")).toBe(`/asistencia?q=${"a".repeat(100)}&focus=SHIFT-shift-fs`);
  });
});

// NT5 (docs/performance/NETWORK_TRANSFER_NT5.md): dos fotos pedidas seguidas.
describe("AttendancePage — foto de fichada (NT5)", () => {
  it("si se abre otra foto antes de que llegue la primera, la respuesta vieja no reemplaza a la nueva y cada URL se libera", async () => {
    const photo = (id: string) => ({ id, timestamp: "2026-08-27T12:00:00.000Z", source: "KIOSK", status: "VALIDA", faceDetected: true, photoFileId: `f-${id}` });
    vi.mocked(attendanceApiService.getSummary).mockResolvedValue(buildSummary({
      totals: { open: 2, closed: 0, observed: 0, workedHours: 0 },
      openShifts: [
        buildShift({ startPunch: photo("p-1") }),
        buildShift({ id: "shift-2", employeeId: "employee-2", startPunch: photo("p-2"), employee: { id: "employee-2", legajo: "200", dni: "30222333", firstName: "Bruno", lastName: "Diaz", status: "ACTIVO" } }),
      ],
    }));
    let resolveFirst: (value: { blob: Blob; fileName?: string }) => void = () => undefined;
    const download = vi.spyOn(attendanceApiService, "downloadPunchPhoto")
      .mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve; }))
      .mockResolvedValueOnce({ blob: new Blob(["salida"]), fileName: "salida.jpg" });
    const created: string[] = [];
    const revoked: string[] = [];
    const createObjectURL = vi.fn((blob: Blob) => { const url = `blob:${created.length}-${blob.size}`; created.push(url); return url; });
    const revokeObjectURL = vi.fn((url: string) => { revoked.push(url); });
    Object.assign(URL, { createObjectURL, revokeObjectURL });
    const view = renderPage();

    fireEvent.click(await screen.findByRole("tab", { name: "Jornadas abiertas (2)" }));
    const buttons = await screen.findAllByRole("button", { name: "Ver foto" });
    fireEvent.click(buttons[0]!);
    fireEvent.click(buttons[1]!);
    expect(await screen.findByRole("dialog", { name: "salida.jpg" })).toBeInTheDocument();
    await act(async () => { resolveFirst({ blob: new Blob(["ingreso-tardio"]), fileName: "ingreso.jpg" }); });

    expect(screen.getByRole("dialog", { name: "salida.jpg" })).toBeInTheDocument();
    expect(screen.queryByRole("dialog", { name: "ingreso.jpg" })).not.toBeInTheDocument();
    expect(download).toHaveBeenCalledTimes(2);
    expect(created).toHaveLength(1);

    view.unmount();
    expect(revoked).toContain(created[0]);
    download.mockRestore();
  });
});
