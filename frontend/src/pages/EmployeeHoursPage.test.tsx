import { StrictMode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, within, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { EmployeeHoursPage } from "./EmployeeHoursPage";
import { employeeApiService } from "../services/api/employeeApiService";
import { noveltyApiService } from "../services/api/noveltyApiService";
import { noveltyTypeApiService } from "../services/api/noveltyTypeApiService";
import { documentCategoryApiService } from "../services/api/documentCategoryApiService";
import { timeEntryApiService } from "../services/api/timeEntryApiService";
import { ApiError } from "../services/api/apiClient";
import type { Employee, Novelty } from "../types";
import type { NoveltyType } from "../types/noveltyType.types";
import type { EmployeeTimeGrid } from "../services/api/employeeApiService";
import { dayAccounting, timeGridFixture } from "../test/workedTimeAccountingFixtures";
import { defaultNoveltyTypeCoverage } from "../utils/noveltyTypeCoverage";

const mockUseAuth = vi.fn();
vi.mock("../context/AuthContext", () => ({
  useAuth: () => mockUseAuth(),
}));

function authAs(role: string, overrides: Partial<{ id: string; name: string }> = {}) {
  mockUseAuth.mockReturnValue({
    user: { id: overrides.id || "user-1", name: overrides.name || "Ana Test", email: "ana@test.com", password: "", role, status: "Activo" },
    login: vi.fn(),
    loginAs: vi.fn(),
    logout: vi.fn(),
  });
}

vi.mock("../services/api/employeeApiService", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/api/employeeApiService")>();
  return {
    ...actual,
    employeeApiService: {
      ...actual.employeeApiService,
      getTimeGrid: vi.fn(),
      saveManualHourConceptBreakdown: vi.fn(),
      revokeManualHourConceptBreakdown: vi.fn(),
    },
  };
});

vi.mock("../services/api/noveltyApiService", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/api/noveltyApiService")>();
  return { ...actual, noveltyApiService: { ...actual.noveltyApiService, getAll: vi.fn().mockResolvedValue([]), create: vi.fn(), createWithDocument: vi.fn(), previewCoverage: vi.fn().mockReturnValue(new Promise(() => undefined)) } };
});

vi.mock("../services/api/noveltyTypeApiService", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/api/noveltyTypeApiService")>();
  return { ...actual, noveltyTypeApiService: { ...actual.noveltyTypeApiService, getAll: vi.fn().mockResolvedValue([]) } };
});

vi.mock("../services/api/documentApiService", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/api/documentApiService")>();
  return { ...actual, documentApiService: { ...actual.documentApiService, create: vi.fn() } };
});

vi.mock("../services/api/documentCategoryApiService", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/api/documentCategoryApiService")>();
  return { ...actual, documentCategoryApiService: { ...actual.documentCategoryApiService, getAll: vi.fn().mockResolvedValue([]) } };
});

vi.mock("../services/api/timeEntryApiService", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/api/timeEntryApiService")>();
  return {
    ...actual,
    timeEntryApiService: {
      ...actual.timeEntryApiService,
      canReview: vi.fn(() => true),
      canEdit: vi.fn(() => true),
      save: vi.fn(),
      update: vi.fn(),
    },
  };
});

function buildEmployee(): Employee {
  return {
    id: "employee-1",
    legajo: "100",
    legajoInterno: "100",
    lastName: "Prueba",
    firstName: "Ana",
    dni: "12345678",
    cuil: "20-12345678-9",
    birthDate: "",
    gender: "",
    civilStatus: "",
    nationality: "Argentina",
    phone: "",
    mobile: "",
    email: "",
    address: "",
    addressStreet: "",
    addressNumber: "",
    city: "",
    department: "",
    province: "",
    zip: "",
    domicilio: {
      calle: "",
      numero: "",
      provinciaId: "",
      provinciaNombre: "",
      departamentoId: "",
      departamentoNombre: "",
      localidadId: "",
      localidadNombre: "",
      codigoPostal: "",
      ubicacionMapa: { lat: null, lng: null, source: "API", label: "" },
    },
    emergencyContact: "",
    emergencyRelation: "",
    emergencyPhone: "",
    company: "",
    businessUnit: "",
    establishment: "",
    costCenter: "",
    sector: "",
    position: "",
    receiptCategory: "",
    internalCategory: "",
    agreement: "",
    healthInsurance: "",
    directManager: "",
    timeResponsible: "",
    startDate: "",
    transport: false,
    transportRoute: "",
    transportNotes: "",
    enabledHours: [],
    status: "Activo",
    directManagerFrom: "",
    directManagerStatus: "",
    directManagerNotes: "",
    timeResponsibleRole: "",
    timeResponsibleFrom: "",
    timeResponsibleStatus: "",
    timeResponsibleNotes: "",
    mapLocation: "",
    locationMap: { lat: null, lng: null, source: "API", label: "" },
    novelties: [],
    documents: [],
    historyEvents: [],
    audit: [],
    routeHistory: [],
  };
}

// Fixtures del modelo de tiempo trabajado (docs/decisions/WORKED_TIME_ACCOUNTING_MODEL.md):
// default = un día común (4) con base 8, Sereno 3 dentro de la jornada y
// Colectivo 1 adicional. Los valores replican lo que calcula el backend.
function buildGrid(days = [dayAccounting(4)], overrides: Partial<EmployeeTimeGrid> = {}): EmployeeTimeGrid {
  return timeGridFixture(days, { employee: buildEmployee(), ...overrides });
}

function buildNormalOnlyGrid(): EmployeeTimeGrid {
  const grid = buildGrid([]);
  return { ...grid, rows: grid.rows.filter((row) => row.role === "NORMAL_BASE") };
}

function renderPage(url = "/horas/employee-1?period=2026-08") {
  return render(
    <MemoryRouter initialEntries={[url]}>
      <Routes>
        <Route path="/horas/:id" element={<EmployeeHoursPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

// Filas de la grilla mensual (no del resumen "Composición del período", que
// también usa filas de tabla con los mismos nombres).
function rowFor(name: string) {
  const table = document.querySelector("table.monthly-concept-table") as HTMLElement | null;
  if (!table) throw new Error("No se encontró la grilla mensual");
  const row = within(table).getAllByRole("row").find((candidate) => within(candidate).queryByText(name, { selector: "b" }));
  if (!row) throw new Error(`No se encontró la fila de "${name}"`);
  return row;
}

function totalCellText(row: HTMLElement) {
  const cells = within(row).getAllByRole("cell");
  return cells[cells.length - 1]!.textContent;
}

function statCardValue(label: string) {
  const card = screen.getAllByText(label).map((element) => element.closest(".stat-card")).find(Boolean);
  if (!card) throw new Error(`No se encontró la tarjeta de estadística "${label}"`);
  // Etapa 11B: se apunta directo al <strong> (el value de StatCard) en vez de
  // getByText(/\d/) — una tarjeta con `detail` (ej. "Valor liquidable", que
  // también tiene dígitos en su detalle) rompía ese query por ambigüedad.
  return card.querySelector("strong")?.textContent ?? null;
}

function dayCellText(row: HTMLElement, dayIndex: number) {
  const buttons = within(row).getAllByRole("button");
  if (buttons[dayIndex]) return buttons[dayIndex].textContent;
  return within(row).getAllByRole("cell")[dayIndex + 1]?.textContent;
}

// La grilla ya cargó cuando aparece el encabezado de la grilla mensual.
const waitForGridLoaded = () => screen.findByText("Grilla mensual por concepto");
const LOADING_TEXT = "Preparando grilla horaria...";

beforeEach(() => {
  vi.mocked(employeeApiService.getTimeGrid).mockReset();
  vi.mocked(employeeApiService.saveManualHourConceptBreakdown).mockReset();
  vi.mocked(employeeApiService.revokeManualHourConceptBreakdown).mockReset();
  vi.mocked(noveltyApiService.getAll).mockResolvedValue([]);
  vi.mocked(noveltyTypeApiService.getAll).mockResolvedValue([]);
  vi.mocked(documentCategoryApiService.getAll).mockResolvedValue([]);
  vi.mocked(timeEntryApiService.save).mockReset();
  vi.mocked(timeEntryApiService.update).mockReset();
  authAs("Nivel 1 - RRHH");
});

describe("EmployeeHoursPage — Hora normal es universal (bug: HOUR_CONCEPT_NOT_ENABLED sin conceptos adicionales)", () => {
  it("el modal 'Cargar Hora normal' permite guardar aunque el legajo no tenga ningún concepto adicional asignado", async () => {
    const user = userEvent.setup();
    vi.mocked(employeeApiService.getTimeGrid).mockResolvedValue(buildNormalOnlyGrid());
    vi.mocked(timeEntryApiService.save).mockResolvedValueOnce({
      id: "entry-1", employeeId: "employee-1", period: "2026-08", day: 1, type: "Hora normal", hours: 8, status: "Aprobado", conceptId: "normal",
    });
    renderPage();
    await waitForGridLoaded();

    const normalDay1 = within(rowFor("Horas base")).getAllByRole("button")[0]!;
    await user.click(normalDay1);
    expect(await screen.findByText(/Cargar Horas base/i)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Guardar" }));

    await waitFor(() => expect(timeEntryApiService.save).toHaveBeenCalledTimes(1));
    expect(timeEntryApiService.save).toHaveBeenCalledWith(
      expect.objectContaining({ conceptId: "normal", totalMinutes: 480 }),
      { knownExistingId: null },
    );
    await waitFor(() => expect(screen.queryByText(/Cargar Horas base/i)).not.toBeInTheDocument());
  });

  it("no muestra 'Ese tipo de hora no esta habilitado para este legajo' al guardar Hora normal sin conceptos adicionales", async () => {
    const user = userEvent.setup();
    vi.mocked(employeeApiService.getTimeGrid).mockResolvedValue(buildNormalOnlyGrid());
    vi.mocked(timeEntryApiService.save).mockResolvedValueOnce({
      id: "entry-1", employeeId: "employee-1", period: "2026-08", day: 1, type: "Hora normal", hours: 8, status: "Aprobado", conceptId: "normal",
    });
    renderPage();
    await waitForGridLoaded();

    const normalDay1 = within(rowFor("Horas base")).getAllByRole("button")[0]!;
    await user.click(normalDay1);
    await user.click(screen.getByRole("button", { name: "Guardar" }));

    await waitFor(() => expect(timeEntryApiService.save).toHaveBeenCalledTimes(1));
    expect(screen.queryByText("Ese tipo de hora no esta habilitado para este legajo.")).not.toBeInTheDocument();
  });

  it("si el backend igual rechazara la carga por otro motivo, sigue mostrando ese error tal cual (la corrección no oculta errores reales)", async () => {
    const user = userEvent.setup();
    vi.mocked(employeeApiService.getTimeGrid).mockResolvedValue(buildNormalOnlyGrid());
    vi.mocked(timeEntryApiService.save).mockRejectedValueOnce(new ApiError("blocked", "TIME_ENTRY_DAY_BLOCKED_BY_NOVELTY", 409));
    renderPage();
    await waitForGridLoaded();

    const normalDay1 = within(rowFor("Horas base")).getAllByRole("button")[0]!;
    await user.click(normalDay1);
    await user.click(screen.getByRole("button", { name: "Guardar" }));

    expect(await screen.findByText("Ese dia esta bloqueado por una novedad. Solo se permiten 0 hs salvo que se modifique la novedad.")).toBeInTheDocument();
  });
});

describe("EmployeeHoursPage — flujo de aprobación por rol en carga manual (Etapa 6L.3)", () => {
  it("RRHH ve una única acción 'Guardar' y no 'Enviar a revisión' en el modal de Hora normal", async () => {
    const user = userEvent.setup();
    authAs("Nivel 1 - RRHH");
    vi.mocked(employeeApiService.getTimeGrid).mockResolvedValue(buildNormalOnlyGrid());
    renderPage();
    await waitForGridLoaded();

    const normalDay1 = within(rowFor("Horas base")).getAllByRole("button")[0]!;
    await user.click(normalDay1);

    expect(screen.getByRole("button", { name: "Guardar" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Guardar borrador/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Enviar a revisión/i })).not.toBeInTheDocument();
  });

  it("RRHH al guardar Hora normal llama a timeEntryApiService.save con estado 'Aprobado', sin encadenar un envío a revisión", async () => {
    const user = userEvent.setup();
    authAs("Nivel 1 - RRHH");
    vi.mocked(employeeApiService.getTimeGrid).mockResolvedValue(buildNormalOnlyGrid());
    vi.mocked(timeEntryApiService.save).mockResolvedValueOnce({
      id: "entry-1", employeeId: "employee-1", period: "2026-08", day: 1, type: "Hora normal", hours: 8, status: "Aprobado", conceptId: "normal",
    });
    renderPage();
    await waitForGridLoaded();

    const normalDay1 = within(rowFor("Horas base")).getAllByRole("button")[0]!;
    await user.click(normalDay1);
    await user.click(screen.getByRole("button", { name: "Guardar" }));

    await waitFor(() => expect(timeEntryApiService.save).toHaveBeenCalledTimes(1));
    expect(timeEntryApiService.save).toHaveBeenCalledWith(
      expect.objectContaining({ status: "Aprobado" }),
      { knownExistingId: null },
    );
  });

  it.each(["Nivel 2 - Supervisión / Gestión", "Nivel 3 - Administrativo de Carga Horaria"])(
    "%s guarda Hora normal efectiva con un único 'Guardar', sin borrador ni envío a revisión",
    async (role) => {
      const user = userEvent.setup();
      authAs(role);
      vi.mocked(employeeApiService.getTimeGrid).mockResolvedValue(buildNormalOnlyGrid());
      vi.mocked(timeEntryApiService.save).mockResolvedValueOnce({
        id: "entry-1", employeeId: "employee-1", period: "2026-08", day: 1, type: "Hora normal", hours: 8, status: "Aprobado", conceptId: "normal",
      });
      renderPage();
      await waitForGridLoaded();

      const normalDay1 = within(rowFor("Horas base")).getAllByRole("button")[0]!;
      await user.click(normalDay1);

      expect(screen.queryByRole("button", { name: /Guardar borrador/i })).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /Enviar a revisión/i })).not.toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: "Guardar" }));

      await waitFor(() => expect(timeEntryApiService.save).toHaveBeenCalledTimes(1));
      expect(timeEntryApiService.save).toHaveBeenCalledWith(expect.objectContaining({ status: "Aprobado" }), { knownExistingId: null });
    },
  );
});

describe("EmployeeHoursPage — el botón 'Recalcular automáticos' ya no se expone en la grilla (Etapa 6L.4)", () => {
  it("no muestra el botón 'Recalcular automáticos'", async () => {
    vi.mocked(employeeApiService.getTimeGrid).mockResolvedValueOnce(buildGrid());
    renderPage();
    await waitForGridLoaded();
    expect(screen.queryByRole("button", { name: /Recalcular/i })).not.toBeInTheDocument();
  });

  it("un concepto AUTOMATIC sigue mostrando sus minutos (vienen de HourConceptBreakdown, no de un botón) y es solo lectura", async () => {
    const grid = buildGrid();
    grid.rows = grid.rows.map((row) => (row.concept.id === "sereno" ? { ...row, concept: { ...row.concept, loadMode: "AUTOMATIC" as const } } : row));
    vi.mocked(employeeApiService.getTimeGrid).mockResolvedValueOnce(grid);
    renderPage();
    await waitForGridLoaded();
    expect(within(rowFor("Sereno")).queryAllByRole("button")).toHaveLength(0);
    expect(totalCellText(rowFor("Sereno"))).toBe("3h");
  });

  it("el concepto MANUAL (Colectivo) sigue siendo editable", async () => {
    vi.mocked(employeeApiService.getTimeGrid).mockResolvedValueOnce(buildGrid());
    renderPage();
    await waitForGridLoaded();
    const colectivoDay1 = within(rowFor("Colectivo")).getAllByRole("button")[0]!;
    await userEvent.setup().click(colectivoDay1);
    expect(await screen.findByText(/Cargar Colectivo/i)).toBeInTheDocument();
  });

  it("no expone 'priority' en la grilla", async () => {
    vi.mocked(employeeApiService.getTimeGrid).mockResolvedValueOnce(buildGrid());
    const { container } = renderPage();
    await waitForGridLoaded();
    expect(container.textContent).not.toMatch(/priority/i);
  });

  it("no expone 'countsAsWorked' en la grilla", async () => {
    vi.mocked(employeeApiService.getTimeGrid).mockResolvedValueOnce(buildGrid());
    const { container } = renderPage();
    await waitForGridLoaded();
    expect(container.textContent).not.toMatch(/countsAsWorked/i);
  });
});

describe("EmployeeHoursPage — actualización local sin recarga completa (Etapa 6L.4)", () => {
  it("guardar Hora normal actualiza la celda visible sin esperar un segundo getTimeGrid", async () => {
    const user = userEvent.setup();
    vi.mocked(employeeApiService.getTimeGrid)
      .mockResolvedValueOnce(buildGrid())
      .mockReturnValueOnce(new Promise(() => {})); // el refresh de fondo nunca resuelve: si la celda igual se actualiza, fue local.
    vi.mocked(timeEntryApiService.save).mockResolvedValueOnce({
      id: "entry-2", employeeId: "employee-1", period: "2026-08", day: 2, type: "Hora normal", hours: 5, status: "Aprobado", conceptId: "normal",
    });
    renderPage();
    await waitForGridLoaded();

    const normalDay2 = within(rowFor("Horas base")).getAllByRole("button")[1]!;
    await user.click(normalDay2);
    const hoursInput = screen.getByLabelText(/^Cantidad de horas( \*)?$/);
    await user.clear(hoursInput);
    await user.type(hoursInput, "5");
    await user.click(screen.getByRole("button", { name: "Guardar" }));

    await waitFor(() => expect(screen.queryByText(/Cargar Horas base/i)).not.toBeInTheDocument());
    expect(dayCellText(rowFor("Horas base"), 1)).toBe("5h");
  });

  it("guardar Horas base actualiza la celda y el total de la fila de inmediato; los totales calculados quedan 'actualizando' hasta que llega el backend", async () => {
    const user = userEvent.setup();
    vi.mocked(employeeApiService.getTimeGrid)
      .mockResolvedValueOnce(buildGrid())
      .mockReturnValueOnce(new Promise(() => {}));
    vi.mocked(timeEntryApiService.save).mockResolvedValueOnce({
      id: "entry-2", employeeId: "employee-1", period: "2026-08", day: 2, type: "Hora normal", hours: 5, status: "Aprobado", conceptId: "normal",
    });
    renderPage();
    await waitForGridLoaded();
    expect(statCardValue("Total trabajado")).toBe("9 h");

    const normalDay2 = within(rowFor("Horas base")).getAllByRole("button")[1]!;
    await user.click(normalDay2);
    const hoursInput = screen.getByLabelText(/^Cantidad de horas( \*)?$/);
    await user.clear(hoursInput);
    await user.type(hoursInput, "5");
    await user.click(screen.getByRole("button", { name: "Guardar" }));

    await waitFor(() => expect(screen.queryByText(/Cargar Horas base/i)).not.toBeInTheDocument());
    expect(totalCellText(rowFor("Horas base"))).toBe("13h");
    // El frontend no recalcula total ni Horas normales: quedan atenuados.
    expect(rowFor("Total para liquidación")).toHaveClass("is-syncing");
    expect(rowFor("Horas normales")).toHaveClass("is-syncing");
    expect(document.querySelector(".hours-composition")).toHaveClass("is-syncing");
  });

  it("guardar Colectivo actualiza su celda y, al llegar la contabilidad del backend, el total trabajado pasa a 10 h (base + adicionales)", async () => {
    const user = userEvent.setup();
    vi.mocked(employeeApiService.getTimeGrid)
      .mockResolvedValueOnce(buildGrid())
      .mockResolvedValueOnce(buildGrid([dayAccounting(4, { colectivo: 2 })]));
    vi.mocked(employeeApiService.saveManualHourConceptBreakdown).mockResolvedValueOnce({ id: "breakdown-1" });
    renderPage();
    await waitForGridLoaded();
    expect(statCardValue("Total trabajado")).toBe("9 h");

    const colectivoDay4 = within(rowFor("Colectivo")).getAllByRole("button")[3]!;
    await user.click(colectivoDay4);
    const hoursInput = screen.getByLabelText(/^Cantidad de horas( \*)?$/);
    await user.clear(hoursInput);
    await user.type(hoursInput, "2");
    await user.click(screen.getByRole("button", { name: /Guardar carga/i }));

    await waitFor(() => expect(statCardValue("Total trabajado")).toBe("10 h"));
    expect(totalCellText(rowFor("Horas base"))).toBe("8h");
    expect(rowFor("Total para liquidación")).not.toHaveClass("is-syncing");
  });

  it("guardar la carga manual de un concepto actualiza su celda de inmediato sin esperar un segundo getTimeGrid", async () => {
    const user = userEvent.setup();
    vi.mocked(employeeApiService.getTimeGrid)
      .mockResolvedValueOnce(buildGrid())
      .mockReturnValueOnce(new Promise(() => {}));
    vi.mocked(employeeApiService.saveManualHourConceptBreakdown).mockResolvedValueOnce({ id: "breakdown-1" });
    renderPage();
    await waitForGridLoaded();

    const colectivoDay1 = within(rowFor("Colectivo")).getAllByRole("button")[0]!;
    await user.click(colectivoDay1);
    const hoursInput = screen.getByLabelText(/^Cantidad de horas( \*)?$/);
    await user.clear(hoursInput);
    await user.type(hoursInput, "2");
    await user.click(screen.getByRole("button", { name: /Guardar carga/i }));

    await waitFor(() => expect(screen.queryByText(/Cargar Colectivo/i)).not.toBeInTheDocument());
    expect(dayCellText(rowFor("Colectivo"), 0)).toBe("2h");
  });

  it("no vuelve a mostrar 'Preparando grilla horaria...' después de guardar (no hay recarga completa)", async () => {
    const user = userEvent.setup();
    vi.mocked(employeeApiService.getTimeGrid)
      .mockResolvedValueOnce(buildGrid())
      .mockResolvedValueOnce(buildGrid()); // background refresh: si tarda, no debe mostrar el placeholder mientras tanto.
    vi.mocked(timeEntryApiService.save).mockResolvedValueOnce({
      id: "entry-2", employeeId: "employee-1", period: "2026-08", day: 2, type: "Hora normal", hours: 5, status: "Aprobado", conceptId: "normal",
    });
    renderPage();
    await waitForGridLoaded();
    expect(screen.queryByText(LOADING_TEXT)).not.toBeInTheDocument();

    const normalDay2 = within(rowFor("Horas base")).getAllByRole("button")[1]!;
    await user.click(normalDay2);
    const hoursInput = screen.getByLabelText(/^Cantidad de horas( \*)?$/);
    await user.clear(hoursInput);
    await user.type(hoursInput, "5");
    await user.click(screen.getByRole("button", { name: "Guardar" }));

    await waitFor(() => expect(screen.queryByText(/Cargar Horas base/i)).not.toBeInTheDocument());
    expect(screen.queryByText(LOADING_TEXT)).not.toBeInTheDocument();
    await waitFor(() => expect(employeeApiService.getTimeGrid).toHaveBeenCalledTimes(2));
    expect(screen.queryByText(LOADING_TEXT)).not.toBeInTheDocument();
  });

  // Etapa 14I.11: el efecto de re-sincronización silenciosa (dependiente de
  // `refresh`) usaba un `useRef(false)` que se ponía en `true` en su primera
  // ejecución para "saltarse" el mount — pero bajo React.StrictMode (dev),
  // React vuelve a ejecutar ese mismo efecto una segunda vez con el MISMO
  // `refresh` inicial, y como el ref ya había quedado en `true` tras la
  // primera pasada, la segunda pasada ya no entraba a la rama de skip y
  // disparaba un tercer `getTimeGrid` espurio (confirmado con el journey de
  // Gestión Horaria: x3 en vez de x2 — ver docs/decisions/
  // TIME_GRID_DUPLICATE_REQUESTS_DIAGNOSTIC_14I11.md). Este test renderiza
  // bajo `StrictMode` explícitamente (a diferencia de `renderPage()`, que no
  // lo hace) para reproducir el double-invoke real y confirmar que, tras el
  // fix, sólo quedan los 2 llamados esperables del efecto de carga inicial
  // (Effect A, doble-invocado por StrictMode — sin costo en producción, no
  // se toca) y ninguno de más del efecto de refresh.
  it("Etapa 14I.11: bajo React.StrictMode no dispara un tercer getTimeGrid espurio al montar (x2 esperado, no x3)", async () => {
    vi.mocked(employeeApiService.getTimeGrid).mockResolvedValue(buildGrid());

    render(
      <StrictMode>
        <MemoryRouter initialEntries={["/horas/employee-1?period=2026-08"]}>
          <Routes>
            <Route path="/horas/:id" element={<EmployeeHoursPage />} />
          </Routes>
        </MemoryRouter>
      </StrictMode>,
    );
    await waitForGridLoaded();

    await waitFor(() => expect(employeeApiService.getTimeGrid).toHaveBeenCalledTimes(2));
  });

  it("si el desglose manual falla por un conflicto concurrente, muestra un mensaje específico (no genérico)", async () => {
    const user = userEvent.setup();
    vi.mocked(employeeApiService.getTimeGrid).mockResolvedValue(buildGrid());
    vi.mocked(employeeApiService.saveManualHourConceptBreakdown).mockRejectedValueOnce(
      new ApiError("Concurrent manual breakdown update", "MANUAL_BREAKDOWN_CONCURRENT_CONFLICT", 409),
    );
    renderPage();
    await waitForGridLoaded();

    const colectivoDay1 = within(rowFor("Colectivo")).getAllByRole("button")[0]!;
    await user.click(colectivoDay1);
    const hoursInput = screen.getByLabelText(/^Cantidad de horas( \*)?$/);
    await user.clear(hoursInput);
    await user.type(hoursInput, "2");
    await user.click(screen.getByRole("button", { name: /Guardar carga/i }));

    expect(await screen.findByText("Alguien más modificó esta carga al mismo tiempo. Volvé a intentar.")).toBeInTheDocument();
  });
});

// docs/decisions/WORKED_TIME_ACCOUNTING_MODEL.md — reemplaza los casos 11B
// (8 + 4 Sereno x2 = 24): la pantalla muestra la composición real y la
// equivalencia para liquidación que calcula el backend.
describe("EmployeeHoursPage — composición del período y Hora Especial", () => {
  it("día común: Horas base 8, Horas normales 5, Sereno 3, Colectivo 1, Total trabajado 9 — Sereno no se suma de nuevo", async () => {
    vi.mocked(employeeApiService.getTimeGrid).mockResolvedValue(buildGrid());
    renderPage();
    await waitForGridLoaded();

    expect(statCardValue("Total trabajado")).toBe("9 h");
    expect(screen.getByText("Base 8 h + adicionales 1 h")).toBeInTheDocument();
    const composition = document.querySelector(".hours-composition") as HTMLElement;
    expect(composition).toHaveTextContent("Horas base");
    expect(composition).toHaveTextContent("Distribución de la jornada");
    expect(composition).toHaveTextContent("Horas normales5 h");
    expect(composition).toHaveTextContent("Sereno3 h");
    expect(composition).toHaveTextContent("Horas adicionales");
    expect(composition).toHaveTextContent("Colectivo1 h");
    expect(composition).toHaveTextContent("Total computableTrabajo real + cobertura válida9 h");
    expect(composition).toHaveTextContent("Total trabajado real9 h");
    expect(totalCellText(rowFor("Horas normales"))).toBe("5h");
    expect(totalCellText(rowFor("Total para liquidación"))).toBe("9h");
    expect(screen.queryByText("Equivalencia para liquidación")).not.toBeInTheDocument();
  });

  it("domingo x2 — base 8 + Sereno 3 + Colectivo 1: real 9, para liquidación 10 + 6 + 2 = 18 (nunca 22 ni 24)", async () => {
    vi.mocked(employeeApiService.getTimeGrid).mockResolvedValue(buildGrid([dayAccounting(2, { multiplier: 2 })]));
    const { container } = renderPage();
    await waitForGridLoaded();

    expect(statCardValue("Total trabajado")).toBe("9 h");
    expect(statCardValue("Para liquidación")).toBe("18 h");
    const composition = document.querySelector(".hours-composition") as HTMLElement;
    expect(composition).toHaveTextContent("Horas normales5 h10 h");
    expect(composition).toHaveTextContent("Sereno3 h6 h");
    expect(composition).toHaveTextContent("Colectivo1 h2 h");
    // El resumen conserva la equivalencia total como control...
    expect(composition).toHaveTextContent("Total computableTrabajo real + cobertura válida9 h18 h");
    // ...pero la grilla se lee por concepto: cada fila dice cuánto liquidar (§17).
    expect(totalCellText(rowFor("Horas normales"))).toBe("10h5h reales");
    expect(totalCellText(rowFor("Sereno"))).toBe("6h3h reales");
    expect(totalCellText(rowFor("Colectivo"))).toBe("2h1h real");
    // La fila final de la grilla suma lo liquidable; el real queda en la tarjeta "Total trabajado".
    expect(totalCellText(rowFor("Total para liquidación"))).toBe("18h");
    expect(rowFor("Horas base").querySelector(".alert-dot.orange")).toBeNull();
    expect(screen.queryByText("Equivalencia para liquidación")).not.toBeInTheDocument();
    expect(container.textContent).not.toMatch(/22 h|24 h|22h|24h/);
  });

  it("copy de negocio: sin enums técnicos en la pantalla", async () => {
    vi.mocked(employeeApiService.getTimeGrid).mockResolvedValue(buildGrid([dayAccounting(2, { multiplier: 2 })]));
    const { container } = renderPage();
    await waitForGridLoaded();
    expect(container.textContent).not.toMatch(/WITHIN_BASE|ADDITIVE_TO_WORKED_TOTAL|NORMAL_BASE|HourConceptBreakdown|Valor liquidable|Desglose/);
  });

  it("el modal de Horas base muestra el aviso de Hora especial con multiplicador, regla y las Horas normales para liquidación", async () => {
    const user = userEvent.setup();
    vi.mocked(employeeApiService.getTimeGrid).mockResolvedValue(buildGrid([dayAccounting(1, { multiplier: 2 })]));
    renderPage();
    await waitForGridLoaded();

    await user.click(within(rowFor("Horas base")).getAllByRole("button")[0]!);

    expect(await screen.findByText(/Hora especial aplicada.*Multiplicador x2.*Domingos/)).toBeInTheDocument();
    expect(screen.getByText(/Horas normales ese día: 5 h reales → 10 h para liquidación \(total trabajado 9 h\)/)).toBeInTheDocument();
  });

  it("humaniza observaciones históricas y permite editar directo una carga aprobada de un período abierto", async () => {
    const user = userEvent.setup();
    const uuid = "a90b1c2d-3456-4789-8abc-def012345678";
    const grid = buildGrid([dayAccounting(1, { multiplier: 2 })]);
    grid.entries = [{
      id: "entry-1",
      employeeId: "employee-1",
      period: "2026-08",
      day: 1,
      type: "Hora normal",
      hours: 8,
      totalMinutes: 480,
      status: "Aprobado",
      conceptId: "normal",
      notes: `Fichada ${uuid}: generado por ingreso/salida. Reglas aplicadas: Domingo. Multiplicador efectivo x2 (146 min reales).`,
    }];
    vi.mocked(employeeApiService.getTimeGrid).mockResolvedValue(grid);
    renderPage();
    await waitForGridLoaded();

    await user.click(within(rowFor("Horas base")).getAllByRole("button")[0]!);

    expect(await screen.findByDisplayValue(/Generado automáticamente a partir de la fichada/)).toBeInTheDocument();
    expect(screen.getByDisplayValue(/2 h 26 min trabajadas/)).toBeInTheDocument();
    expect(screen.queryByDisplayValue(new RegExp(uuid))).not.toBeInTheDocument();
    // Una carga aprobada de un período abierto se edita directo: sin aviso de corrección administrativa.
    expect(screen.queryByText("Corrección administrativa")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Guardar" })).toBeInTheDocument();
    expect(screen.getByText(/Horas normales ese día: 5 h reales → 10 h para liquidación/)).toBeInTheDocument();
    expect(document.querySelector(".time-entry-modal-summary .context-hour-card")).toBeInTheDocument();
    expect(document.querySelector(".time-entry-modal-summary .special-hour")).toBeInTheDocument();
    expect(document.querySelector(".time-entry-modal-content > .time-entry-fields")).toBeInTheDocument();
    expect(document.querySelector(".time-entry-modal-content > .context-novelty-card")).toBeInTheDocument();
    // Duración en HH:MM (MANUAL_BREAKDOWN_PRECEDENCE.md §Duraciones): nunca horas decimales.
    expect(screen.getByRole("textbox", { name: "Cantidad de horas" })).toHaveValue("08:00");
    expect(screen.getByRole("textbox", { name: "Cantidad de horas" })).toHaveAccessibleDescription(/por ejemplo 08:30/);
  });

  it("el modal de Colectivo explica que suma al total y avisa la Hora Especial del día", async () => {
    const user = userEvent.setup();
    vi.mocked(employeeApiService.getTimeGrid).mockResolvedValue(buildGrid([dayAccounting(1, { multiplier: 2 })]));
    renderPage();
    await waitForGridLoaded();

    await user.click(within(rowFor("Colectivo")).getAllByRole("button")[0]!);

    expect(await screen.findByText(/Hora especial aplicada.*Multiplicador x2.*Domingos/)).toBeInTheDocument();
    expect(screen.getByText(/Colectivo ese día: 1 h real → 2 h para liquidación\./)).toBeInTheDocument();
    expect(screen.getByText("Horas adicionales · Manual")).toBeInTheDocument();
    expect(screen.getByText(/Suma al total trabajado/)).toBeInTheDocument();
  });

  it("el modal de Sereno (dentro de la jornada, manual y automático) aclara que no suma al total y requiere horas base", async () => {
    const user = userEvent.setup();
    vi.mocked(employeeApiService.getTimeGrid).mockResolvedValue(buildGrid());
    renderPage();
    await waitForGridLoaded();

    await user.click(within(rowFor("Sereno")).getAllByRole("button")[3]!);

    expect(await screen.findByText("Dentro de la jornada · Manual y automático")).toBeInTheDocument();
    expect(screen.getByText(/No suma al total trabajado\. Reduce las horas normales de ese día y requiere horas base registradas\./)).toBeInTheDocument();
  });

  it("si el backend rechaza Sereno sin horas base, muestra su mensaje de negocio (nunca lo convierte en horas adicionales)", async () => {
    const user = userEvent.setup();
    const message = "No se puede cargar Sereno dentro de la jornada porque no hay horas base registradas para ese día.";
    vi.mocked(employeeApiService.getTimeGrid).mockResolvedValue(buildGrid());
    vi.mocked(employeeApiService.saveManualHourConceptBreakdown).mockRejectedValueOnce(new ApiError(message, "WITHIN_BASE_REQUIRES_BASE_HOURS", 409));
    renderPage();
    await waitForGridLoaded();

    await user.click(within(rowFor("Sereno")).getAllByRole("button")[0]!);
    const hoursInput = screen.getByLabelText(/^Cantidad de horas( \*)?$/);
    await user.clear(hoursInput);
    await user.type(hoursInput, "2");
    await user.click(screen.getByRole("button", { name: /Guardar carga/i }));

    expect(await screen.findByText(message)).toBeInTheDocument();
  });

  it("sin Hora Especial ese día: el modal no muestra ningún aviso adicional", async () => {
    const user = userEvent.setup();
    vi.mocked(employeeApiService.getTimeGrid).mockResolvedValue(buildGrid());
    renderPage();
    await waitForGridLoaded();

    await user.click(within(rowFor("Horas base")).getAllByRole("button")[0]!);

    expect(await screen.findByText(/Cargar Horas base/i)).toBeInTheDocument();
    expect(screen.queryByText(/Hora especial aplicada/)).not.toBeInTheDocument();
  });
});

function buildBlockingNovelty(overrides: Partial<Novelty> = {}): Novelty {
  return {
    id: "novelty-1",
    employeeId: "employee-1",
    type: "Suspensión",
    from: "2026-08-05",
    to: "2026-08-05",
    quantity: "1 día",
    status: "Aprobado",
    createdBy: "Sistema",
    ...overrides,
  };
}

function buildHourlyNoveltyType(overrides: Partial<NoveltyType> = {}): NoveltyType {
  return {
    id: "type-late",
    code: "NOV-LLEGADA-TARDE",
    name: "Llegada tarde",
    uiColor: "amber",
    kind: "HORARIA",
    description: "Ingreso posterior al horario previsto.",
    status: "ACTIVO",
    rules: {
      exportsToFinnegans: false,
      requiresDocumentation: false,
      allowsHours: true,
      timeEntryBehavior: "NO_BLOQUEA",
      allowsDateRange: false,
      finnegansValueUnit: "HOURS",
      finnegansRequiresValidity: false, finnegansPeriodStrategy: null, finnegansIncludeDescription: false,
      requiresObservation: false,
    },
    coverage: defaultNoveltyTypeCoverage(),
    allowedLoadRoles: ["Nivel 1 - RRHH"],
    finnegansCode: null,
    finnegansName: null,
    createdAt: "2026-01-01",
    updatedAt: "2026-01-01",
    createdBy: "Sistema",
    updatedBy: "Sistema",
    ...overrides,
  };
}

describe("EmployeeHoursPage — estado de novedad en el modal (Etapa 15M.10)", () => {
  async function openNormalDayOne() {
    renderPage();
    await waitForGridLoaded();
    await userEvent.click(within(rowFor("Horas base")).getAllByRole("button")[0]!);
    await screen.findByText(/Cargar Horas base/i);
  }

  it("muestra un estado vacío cuando no hay selección ni detección", async () => {
    vi.mocked(employeeApiService.getTimeGrid).mockResolvedValue(buildGrid());
    await openNormalDayOne();
    expect(screen.getByLabelText("Tipo de novedad")).toHaveValue("");
    expect(screen.getByText("No hay novedad asociada a esta hora.")).toBeInTheDocument();
    expect(screen.queryByText("Detección del sistema")).not.toBeInTheDocument();
  });

  it("distingue una detección existente de una novedad seleccionada", async () => {
    vi.mocked(employeeApiService.getTimeGrid).mockResolvedValue(buildGrid([], { noveltiesByDay: { "1": [{ noveltyId: "novelty-1", noveltyTypeId: "type-late", code: "NOV-LLEGADA-TARDE", label: "Llegada tarde", uiColor: "amber", minutes: 60, settlementMinutes: 60, state: "COUNTED", countsTowardTotal: true, reviewRequired: false, reviewReasons: [] }] } }));
    await openNormalDayOne();
    expect(screen.getByLabelText("Tipo de novedad")).toHaveValue("");
    expect(screen.getByText("Detección del sistema")).toBeInTheDocument();
    expect(screen.getByText("Llegada tarde")).toBeInTheDocument();
    expect(screen.getByText("1h")).toBeInTheDocument();
    expect(screen.getByText(/provienen de la cobertura diaria/i)).toBeInTheDocument();
  });

  it("muestra la novedad aplicada y permite volver a Sin novedad", async () => {
    const user = userEvent.setup();
    vi.mocked(employeeApiService.getTimeGrid).mockResolvedValue(buildGrid());
    vi.mocked(noveltyTypeApiService.getAll).mockResolvedValue([buildHourlyNoveltyType()]);
    await openNormalDayOne();

    const selector = await screen.findByLabelText("Tipo de novedad");
    await user.selectOptions(selector, "type-late");
    expect(screen.getByText("Novedad asociada", { selector: ".hour-novelty-eyebrow" })).toBeInTheDocument();
    // Etapa 8: los campos dependen del Tipo (acá, registro heredado de horas, sólo informativo).
    expect(screen.getByLabelText("Cantidad de horas informativa")).toBeInTheDocument();
    expect(screen.getByText(/Se asociará únicamente a esta fila/i)).toBeInTheDocument();

    await user.selectOptions(selector, "");
    expect(screen.getByText("No hay novedad asociada a esta hora.")).toBeInTheDocument();
    expect(screen.queryByText(/Se asociará únicamente a esta fila/i)).not.toBeInTheDocument();
  });

  it("mantiene legible un nombre y una duración largos", async () => {
    const user = userEvent.setup();
    vi.mocked(employeeApiService.getTimeGrid).mockResolvedValue(buildGrid());
    vi.mocked(noveltyTypeApiService.getAll).mockResolvedValue([
      buildHourlyNoveltyType({ name: "Llegada tarde con justificación administrativa pendiente de revisión" }),
    ]);
    await openNormalDayOne();
    await user.selectOptions(await screen.findByLabelText("Tipo de novedad"), "type-late");
    expect(screen.getByText(/justificación administrativa pendiente/i, { selector: ".hour-novelty-state b" })).toBeInTheDocument();
  });
});

// Las horas manuales no heredan la sugerencia de carga normal al asociar una
// novedad: la cobertura sale sólo de la configuración del Tipo.
describe("EmployeeHoursPage — horas manuales al asociar una novedad", () => {
  const bankType = () => buildHourlyNoveltyType({ id: "type-bank", code: "NOV-TRAMITE", name: "Trámite bancario", coverage: { ...defaultNoveltyTypeCoverage(), mode: "FIXED_MINUTES", fixedMinutes: 240 } });

  async function openNormalDayOneWithTypes(grid = buildGrid()) {
    const user = userEvent.setup();
    vi.mocked(employeeApiService.getTimeGrid).mockResolvedValue(grid);
    vi.mocked(noveltyTypeApiService.getAll).mockResolvedValue([bankType(), buildHourlyNoveltyType()]);
    renderPage();
    await waitForGridLoaded();
    await user.click(within(rowFor("Horas base")).getAllByRole("button")[0]!);
    await screen.findByText(/Cargar Horas base/i);
    const selector = await screen.findByLabelText("Tipo de novedad");
    await screen.findByRole("option", { name: "Trámite bancario" });
    return { user, selector, hoursInput: screen.getByLabelText(/^Cantidad de horas( \*)?$/) };
  }

  it("una fila con 8 h sugeridas pasa a 0 h al seleccionar una novedad", async () => {
    const { user, selector, hoursInput } = await openNormalDayOneWithTypes();
    expect(hoursInput).toHaveValue("08:00");
    await user.selectOptions(selector, "type-bank");
    expect(hoursInput).toHaveValue("00:00");
  });

  it("una carga existente con 8 h reales conserva sus horas al seleccionar una novedad", async () => {
    const grid = buildGrid([], { entries: [{ id: "entry-1", employeeId: "employee-1", period: "2026-08", day: 1, type: "Hora normal", hours: 8, status: "Borrador", conceptId: "normal", origin: "MANUAL" }] });
    const { user, selector, hoursInput } = await openNormalDayOneWithTypes(grid);
    expect(hoursInput).toHaveValue("08:00");
    await user.selectOptions(selector, "type-bank");
    expect(hoursInput).toHaveValue("08:00");
  });

  it("no pisa horas que el usuario editó antes de elegir la novedad, aunque coincidan con la sugerencia", async () => {
    const { user, selector, hoursInput } = await openNormalDayOneWithTypes();
    await user.clear(hoursInput);
    await user.type(hoursInput, "8");
    await user.selectOptions(selector, "type-bank");
    expect(hoursInput).toHaveValue("08:00");
  });

  it("respeta las horas que el usuario carga explícitamente después de elegir la novedad", async () => {
    const { user, selector, hoursInput } = await openNormalDayOneWithTypes();
    await user.selectOptions(selector, "type-bank");
    await user.clear(hoursInput);
    await user.type(hoursInput, "3");
    expect(hoursInput).toHaveValue("3"); // se normaliza a 03:00 al salir del campo
    // Cambiar de novedad no pisa un valor cargado por el usuario.
    await user.selectOptions(selector, "type-late");
    expect(hoursInput).toHaveValue("03:00");
  });

  it("cambiar entre novedades no reintroduce las 8 h sugeridas", async () => {
    const { user, selector, hoursInput } = await openNormalDayOneWithTypes();
    await user.selectOptions(selector, "type-bank");
    await user.selectOptions(selector, "type-late");
    expect(hoursInput).toHaveValue("00:00");
    await user.selectOptions(selector, "type-bank");
    expect(hoursInput).toHaveValue("00:00");
  });

  it("quitar la novedad no restaura la sugerencia: el campo conserva su valor actual (comportamiento existente)", async () => {
    const { user, selector, hoursInput } = await openNormalDayOneWithTypes();
    await user.selectOptions(selector, "type-bank");
    await user.selectOptions(selector, "");
    expect(hoursInput).toHaveValue("00:00");
    // La sugerencia se recalcula sólo al reabrir la celda (openCell).
    await user.click(screen.getByRole("button", { name: /Cancelar/i }));
    await user.click(within(rowFor("Horas base")).getAllByRole("button")[0]!);
    expect(await screen.findByLabelText(/^Cantidad de horas( \*)?$/)).toHaveValue("08:00");
  });

  it("guardar sin tocar las horas después de elegir la novedad no crea horas manuales accidentales", async () => {
    vi.mocked(noveltyApiService.create).mockClear();
    vi.mocked(timeEntryApiService.save).mockResolvedValue({ id: "entry-1", employeeId: "employee-1", period: "2026-08", day: 1, type: "Hora normal", hours: 0, status: "Aprobado", conceptId: "normal" });
    vi.mocked(noveltyApiService.create).mockResolvedValue([{ id: "nov-1", employeeId: "employee-1" } as never]);
    const { user, selector } = await openNormalDayOneWithTypes();
    await user.selectOptions(selector, "type-bank");
    await user.click(screen.getByRole("button", { name: "Guardar" }));

    await waitFor(() => expect(timeEntryApiService.save).toHaveBeenCalledTimes(1));
    expect(timeEntryApiService.save).toHaveBeenCalledWith(expect.objectContaining({ conceptId: "normal", totalMinutes: 0 }), { knownExistingId: null });
    await waitFor(() => expect(noveltyApiService.create).toHaveBeenCalledWith(expect.objectContaining({ noveltyTypeId: "type-bank" })));
  });
});

// Etapa 8 (NOVELTY_COVERAGE_ENGINE.md §15): la novedad de la grilla usa los
// mismos campos, validación y payload que el alta de novedades.
describe("EmployeeHoursPage — novedad asociada a una hora (Etapa 8)", () => {
  it("valida los datos de la novedad antes de guardar la hora y envía el payload del tipo", async () => {
    const user = userEvent.setup();
    vi.mocked(employeeApiService.getTimeGrid).mockResolvedValue(buildGrid());
    vi.mocked(noveltyTypeApiService.getAll).mockResolvedValue([
      buildHourlyNoveltyType({ rules: { ...buildHourlyNoveltyType().rules, requiresObservation: true }, coverage: { ...defaultNoveltyTypeCoverage(), mode: "MANUAL_MINUTES" } }),
    ]);
    vi.mocked(timeEntryApiService.save).mockResolvedValue({ id: "entry-1", employeeId: "employee-1", period: "2026-08", day: 1, type: "Hora normal", hours: 8, status: "Aprobado", conceptId: "normal" });
    vi.mocked(noveltyApiService.create).mockResolvedValue([{ id: "nov-1", employeeId: "employee-1" } as never]);
    renderPage();
    await waitForGridLoaded();
    await user.click(within(rowFor("Horas base")).getAllByRole("button")[0]!);
    await user.selectOptions(await screen.findByLabelText("Tipo de novedad"), "type-late");

    await user.click(screen.getByRole("button", { name: "Guardar" }));
    expect(screen.getByText("Faltan datos de la novedad. Revisá los campos marcados.")).toBeInTheDocument();
    expect(screen.getByLabelText("Duración *")).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByLabelText("Observación *")).toHaveAttribute("aria-invalid", "true");
    expect(timeEntryApiService.save).not.toHaveBeenCalled();

    await user.type(screen.getByLabelText("Duración *"), "00:45");
    await user.type(screen.getByLabelText("Observación *"), "Ingresó 8:45");
    await user.click(screen.getByRole("button", { name: "Guardar" }));

    await waitFor(() => expect(noveltyApiService.create).toHaveBeenCalledWith(expect.objectContaining({
      employeeIds: ["employee-1"], noveltyTypeId: "type-late", toDate: null, quantityHours: 0.75, quantityDays: null, observation: "Ingresó 8:45",
    })));
  });
});

describe("EmployeeHoursPage — novedad con documentación obligatoria (Etapa 8 §15.1)", () => {
  it("envía la novedad y su documento en un solo pedido; si falla, avisa que la novedad no se guardó", async () => {
    vi.mocked(noveltyApiService.create).mockClear();
    const user = userEvent.setup();
    vi.mocked(employeeApiService.getTimeGrid).mockResolvedValue(buildGrid());
    vi.mocked(noveltyTypeApiService.getAll).mockResolvedValue([buildHourlyNoveltyType({ rules: { ...buildHourlyNoveltyType().rules, allowsHours: false, requiresDocumentation: true } })]);
    vi.mocked(timeEntryApiService.save).mockResolvedValue({ id: "entry-1", employeeId: "employee-1", period: "2026-08", day: 1, type: "Hora normal", hours: 8, status: "Aprobado", conceptId: "normal" });
    vi.mocked(noveltyApiService.createWithDocument).mockRejectedValueOnce(new ApiError("No pudimos guardar la documentación, así que la novedad no se creó. Intentá nuevamente.", "NOVELTY_DOCUMENT_UPLOAD_FAILED", 502));
    renderPage();
    await waitForGridLoaded();
    await user.click(within(rowFor("Horas base")).getAllByRole("button")[0]!);
    await user.selectOptions(await screen.findByLabelText("Tipo de novedad"), "type-late");
    const file = new File(["%PDF"], "certificado.pdf", { type: "application/pdf" });
    await user.upload(screen.getByLabelText("Documentación *"), file);
    await user.click(screen.getByRole("button", { name: "Guardar" }));

    expect(await screen.findByText("La hora se guardó, pero la novedad no: No pudimos guardar la documentación, así que la novedad no se creó. Intentá nuevamente.")).toBeInTheDocument();
    expect(noveltyApiService.createWithDocument).toHaveBeenCalledWith(expect.objectContaining({ employeeIds: ["employee-1"], noveltyTypeId: "type-late" }), file, null);
    expect(noveltyApiService.create).not.toHaveBeenCalled();
  });
});

// Etapa 15L.2C (docs/decisions/NOVELTY_TYPE_CONSUMER_MIGRATION_15L2C.md):
// isBlocked/conceptNovelties usan timeEntryBehavior como única fuente.
describe("EmployeeHoursPage — bloqueo por novedad vía timeEntryBehavior (Etapa 15L.2C)", () => {
  it("timeEntryBehavior=BLOQUEA_NUEVA_CARGA bloquea la celda de Hora normal ese día", async () => {
    const type = buildHourlyNoveltyType({ id: "type-suspension", rules: { ...buildHourlyNoveltyType().rules, timeEntryBehavior: "BLOQUEA_NUEVA_CARGA" } });
    vi.mocked(employeeApiService.getTimeGrid).mockResolvedValue(buildGrid([], { noveltiesByDay: { "5": [{ noveltyId: "novelty-1", noveltyTypeId: type.id, code: type.code, label: "Suspensión", uiColor: "red", minutes: 0, settlementMinutes: 0, state: "COUNTED", countsTowardTotal: true, reviewRequired: false, reviewReasons: [] }] } }));
    vi.mocked(noveltyTypeApiService.getAll).mockResolvedValue([type]);
    renderPage();
    await waitForGridLoaded();

    const day5 = await waitFor(() => within(rowFor("Horas base")).getAllByRole("button")[4]!);
    await waitFor(() => expect(day5.className).toContain("blocked"));
    expect(day5.className).toContain("blocked");
    expect(within(day5).getByText("0m")).toBeInTheDocument();
  });

  it("timeEntryBehavior=NO_BLOQUEA no bloquea la celda", async () => {
    const type = buildHourlyNoveltyType({ id: "type-suspension", rules: { ...buildHourlyNoveltyType().rules, timeEntryBehavior: "NO_BLOQUEA" } });
    vi.mocked(employeeApiService.getTimeGrid).mockResolvedValue(buildGrid([], { noveltiesByDay: { "5": [{ noveltyId: "novelty-1", noveltyTypeId: type.id, code: type.code, label: "Suspensión", uiColor: "red", minutes: 0, settlementMinutes: 0, state: "INFORMATIVE", countsTowardTotal: false, reviewRequired: false, reviewReasons: [] }] } }));
    vi.mocked(noveltyTypeApiService.getAll).mockResolvedValue([type]);
    renderPage();
    await waitForGridLoaded();

    // Día 5 = 5to botón de la fila (sin bloqueo y sin concepto destino, la
    // novedad no aparece en el título -- conceptNovelties la filtra fuera
    // de "Hora normal", comportamiento correcto y sin cambios de esta etapa).
    const day5 = within(rowFor("Horas base")).getAllByRole("button")[4]!;
    expect(day5.className).not.toContain("blocked");
    expect(within(day5).getByText("+")).toBeInTheDocument();
  });

  it("mantiene el bloqueo con la novedad canónica si falla el catálogo y no expande el rango en frontend", async () => {
    const blockingNovelty: Novelty = {
      id: "novelty-1", employeeId: "employee-1", noveltyTypeId: "type-suspension", type: "Suspensión",
      from: "2026-08-01", to: "2026-08-31", quantity: "31 días", status: "Aprobado", createdBy: "Sistema",
      timeEntryBehavior: "BLOQUEA_NUEVA_CARGA",
    };
    vi.mocked(employeeApiService.getTimeGrid).mockResolvedValue(buildGrid([], { noveltiesByDay: {
      "5": [{ noveltyId: "novelty-1", noveltyTypeId: "type-suspension", code: "SUS", label: "Suspensión", uiColor: "red", minutes: 0, settlementMinutes: 0, state: "COUNTED", countsTowardTotal: true, reviewRequired: false, reviewReasons: [] }],
    } }));
    vi.mocked(noveltyApiService.getAll).mockResolvedValue([blockingNovelty]);
    vi.mocked(noveltyTypeApiService.getAll).mockRejectedValue(new Error("catalog unavailable"));

    renderPage();
    await waitForGridLoaded();
    await waitFor(() => expect(noveltyApiService.getAll).toHaveBeenCalledWith({ employeeId: "employee-1", period: "2026-08" }));

    const buttons = within(rowFor("Horas base")).getAllByRole("button");
    await waitFor(() => expect(buttons[4]).toHaveClass("blocked"));
    expect(buttons[3]).not.toHaveClass("blocked");
    expect(within(buttons[4]!).getByText("0m")).toBeInTheDocument();
  });
});

// docs/decisions/EMPLOYEE_DAY_OFF.md §7 y §15: la celda de Horas base de un
// día de franco dice "Franco" + lo que computa (backend); abrirla sigue siendo
// el flujo existente de carga/corrección, que es como se reconocen horas.
describe("EmployeeHoursPage — francos", () => {
  const dayOffGrid = () => ({ ...buildNormalOnlyGrid(), dayOffsByDay: { "3": { status: "ACTIVO" as const, notes: null, activityShifts: 1, activityMinutes: 480 } } });

  it("franco con actividad no reconocida: 'Franco 0 h' en la celda, aunque exista la fila del fichador", async () => {
    vi.mocked(employeeApiService.getTimeGrid).mockResolvedValue(dayOffGrid());
    renderPage();
    await waitForGridLoaded();

    const cell = within(rowFor("Horas base")).getByRole("button", { name: /Horas base, día 3: Franco asignado/ });
    expect(cell).toHaveClass("day-off");
    expect(cell).toHaveTextContent("Franco");
    expect(cell).toHaveTextContent("0 h");
  });

  it("abrir la celda muestra el aviso de franco y deja reconocer horas con el flujo de carga existente", async () => {
    const user = userEvent.setup();
    vi.mocked(employeeApiService.getTimeGrid).mockResolvedValue(dayOffGrid());
    vi.mocked(timeEntryApiService.save).mockResolvedValueOnce({ id: "entry-3", employeeId: "employee-1", period: "2026-08", day: 3, type: "Hora normal", hours: 8, status: "Aprobado", conceptId: "normal" });
    renderPage();
    await waitForGridLoaded();

    await user.click(within(rowFor("Horas base")).getByRole("button", { name: /Horas base, día 3: Franco/ }));

    expect(await screen.findByText("Franco asignado este día")).toBeInTheDocument();
    expect(screen.getByText(/lo que guardes computa y el franco se mantiene/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Guardar" }));
    await waitFor(() => expect(timeEntryApiService.save).toHaveBeenCalledWith(expect.objectContaining({ day: 3, totalMinutes: 480 }), { knownExistingId: null }));
  });
});

// Asistencia → Problemas de fichada → «Cargar horas» (FALTA_SALIDA): mismo
// flujo de carga/corrección de la grilla, con el día en foco, sin sugerir
// horas y con regreso validado al problema. Nunca crea fichadas.
describe("EmployeeHoursPage — llegada desde un problema de fichada FALTA_SALIDA", () => {
  const RETURN_TO = "/asistencia?type=SHIFT&focus=SHIFT-shift-1";
  const contextUrl = (overrides: Record<string, string> = {}) => {
    const params = new URLSearchParams({ period: "2026-08", date: "2026-08-04", shift: "shift-1", from: "attendance-problem", returnTo: RETURN_TO, ...overrides });
    return `/horas/employee-1?${params.toString()}`;
  };
  const automaticZero = { id: "auto-1", employeeId: "employee-1", period: "2026-08", day: 4, type: "Hora normal", hours: 0, totalMinutes: 0, status: "Aprobado" as const, conceptId: "normal", origin: "MANUAL" as const, source: "KIOSK", workShiftId: "shift-1", notes: "0 h — Falta registrar la salida. La jornada venció y requiere revisión del encargado." };
  const manualEntry = { id: "manual-1", employeeId: "employee-1", period: "2026-08", day: 4, type: "Hora normal", hours: 6, totalMinutes: 360, status: "Aprobado" as const, conceptId: "normal", origin: "MANUAL" as const, source: "ADMIN", workShiftId: "shift-1", createdBy: "user-9", updatedBy: "user-9", notes: "Ajuste informado por el encargado" };
  const gridWith = (entries: EmployeeTimeGrid["entries"]) => ({ ...buildNormalOnlyGrid(), entries });
  const hoursInput = () => screen.getByLabelText(/^Cantidad de horas( \*)?$/) as HTMLInputElement;
  const banner = () => document.querySelector(".hours-problem-banner") as HTMLElement;

  beforeEach(() => {
    vi.mocked(timeEntryApiService.canEdit).mockImplementation(() => true);
  });

  it("sin horas: banner, día resaltado, regreso al problema y modal SIN sugerencia; guardar crea la carga recién con un valor explícito", async () => {
    const user = userEvent.setup();
    vi.mocked(employeeApiService.getTimeGrid).mockResolvedValue(gridWith([]));
    vi.mocked(timeEntryApiService.save).mockResolvedValueOnce({ ...automaticZero, id: "entry-new", hours: 7.5, source: null, workShiftId: null });
    renderPage(contextUrl());
    await waitForGridLoaded();

    expect(within(banner()).getByText(/Falta registrar la salida/)).toBeInTheDocument();
    expect(within(banner()).getByText("No hay horas cargadas para este día.")).toBeInTheDocument();
    expect(within(banner()).getByText(/No se registra ninguna fichada de salida/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "← Volver al problema de fichada" })).toHaveAttribute("href", RETURN_TO);
    const focusHeader = document.querySelector("th.is-focus-day");
    expect(focusHeader?.textContent).toMatch(/\b4 \(día del problema de fichada\)$/);
    expect(document.querySelectorAll("th.is-focus-day")).toHaveLength(1);

    await user.click(within(banner()).getByRole("button", { name: "Cargar horas del 04/08" }));
    expect(await screen.findByText(/Cargar Horas base/i)).toBeInTheDocument();
    expect(hoursInput()).toHaveValue("");
    expect(screen.getByRole("button", { name: "Guardar" })).toBeDisabled();

    await user.type(hoursInput(), "7:30");
    await user.click(screen.getByRole("button", { name: "Guardar" }));
    await waitFor(() => expect(timeEntryApiService.save).toHaveBeenCalledTimes(1));
    expect(timeEntryApiService.save).toHaveBeenCalledWith(expect.objectContaining({ day: 4, totalMinutes: 450, conceptId: "normal", origin: "MANUAL" }), { knownExistingId: null });
  });

  it("valor fuera de rango: no guarda y explica por qué", async () => {
    const user = userEvent.setup();
    vi.mocked(employeeApiService.getTimeGrid).mockResolvedValue(gridWith([]));
    renderPage(contextUrl());
    await waitForGridLoaded();
    await user.click(within(banner()).getByRole("button", { name: "Cargar horas del 04/08" }));
    await user.type(hoursInput(), "30");
    await user.click(screen.getByRole("button", { name: "Guardar" }));
    expect((await screen.findAllByText("El máximo es 24:00.")).length).toBeGreaterThan(0);
    expect(timeEntryApiService.save).not.toHaveBeenCalled();
  });

  it("registro automático de 0 h: se explica, el modal no toma el 0 como dato y guardar CORRIGE ese mismo registro (sin duplicar)", async () => {
    const user = userEvent.setup();
    vi.mocked(employeeApiService.getTimeGrid).mockResolvedValue(gridWith([automaticZero]));
    vi.mocked(timeEntryApiService.save).mockResolvedValueOnce({ ...automaticZero, hours: 6, source: "ADMIN" });
    renderPage(contextUrl());
    await waitForGridLoaded();

    expect(within(banner()).getByText(/registro automático de 0 h generado al vencer la jornada/)).toBeInTheDocument();
    // También desde la celda del día en foco (no sólo desde el aviso).
    await user.click(within(rowFor("Horas base")).getAllByRole("button")[3]!);
    expect(await screen.findByText(/corrige ese mismo registro/)).toBeInTheDocument();
    expect(hoursInput()).toHaveValue("");
    // La observación del vencimiento no se arrastra a las horas reales.
    expect(screen.getByLabelText("Observaciones")).toHaveValue("");

    await user.type(hoursInput(), "6");
    await user.click(screen.getByRole("button", { name: "Guardar" }));
    await waitFor(() => expect(timeEntryApiService.save).toHaveBeenCalledTimes(1));
    expect(timeEntryApiService.save).toHaveBeenCalledWith(expect.objectContaining({ day: 4, totalMinutes: 360, notes: "" }), { knownExistingId: "auto-1" });
  });

  it("carga manual existente: muestra su valor real y guardar actualiza ese registro", async () => {
    const user = userEvent.setup();
    vi.mocked(employeeApiService.getTimeGrid).mockResolvedValue(gridWith([manualEntry]));
    vi.mocked(timeEntryApiService.save).mockResolvedValueOnce({ ...manualEntry, hours: 7 });
    renderPage(contextUrl());
    await waitForGridLoaded();

    expect(within(banner()).getByText(/^Ya hay .+ registradas para este día/)).toBeInTheDocument();
    await user.click(within(banner()).getByRole("button", { name: "Cargar horas del 04/08" }));
    expect(await screen.findByText(/ya tiene horas registradas: revisalas/)).toBeInTheDocument();
    expect(hoursInput()).toHaveValue("06:00");
    expect(screen.getByLabelText("Observaciones")).toHaveValue("Ajuste informado por el encargado");

    await user.clear(hoursInput());
    await user.type(hoursInput(), "7");
    await user.click(screen.getByRole("button", { name: "Guardar" }));
    await waitFor(() => expect(timeEntryApiService.save).toHaveBeenCalledWith(expect.objectContaining({ totalMinutes: 420 }), { knownExistingId: "manual-1" }));
  });

  it.each([
    ["PERIOD_CLOSED", "El período está cerrado. Reabrilo desde Cierres mensuales para modificarlo."],
    ["MONTHLY_CLOSURE_LOCKED", "El período está cerrado. Reabrilo desde Cierres mensuales para modificarlo."],
    ["TIME_ENTRY_CLOCK_HOURS_EXIST", "Ese día ya tiene horas registradas por el fichador. Actualizá la página y corregí esa carga."],
    ["TIME_ENTRY_DUPLICATED", "Ya existe una carga para esa persona, dia y tipo de hora."],
    ["TIME_ENTRY_DAY_BLOCKED_BY_NOVELTY", "Ese dia esta bloqueado por una novedad. Solo se permiten 0 hs salvo que se modifique la novedad."],
  ])("respeta el rechazo del backend %s y lo explica sin cerrar el modal", async (code, message) => {
    const user = userEvent.setup();
    vi.mocked(employeeApiService.getTimeGrid).mockResolvedValue(gridWith([automaticZero]));
    vi.mocked(timeEntryApiService.save).mockRejectedValueOnce(new ApiError("rejected", code, 409));
    renderPage(contextUrl());
    await waitForGridLoaded();
    await user.click(within(banner()).getByRole("button", { name: "Cargar horas del 04/08" }));
    await user.type(await screen.findByLabelText(/^Cantidad de horas( \*)?$/), "6");
    await user.click(screen.getByRole("button", { name: "Guardar" }));
    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(screen.getByText(/Cargar Horas base/i)).toBeInTheDocument();
  });

  it("carga bloqueada (cerrada/exportada): avisa y no ofrece guardar", async () => {
    const user = userEvent.setup();
    vi.mocked(timeEntryApiService.canEdit).mockImplementation((entry) => entry?.id !== "auto-1");
    vi.mocked(employeeApiService.getTimeGrid).mockResolvedValue(gridWith([automaticZero]));
    renderPage(contextUrl());
    await waitForGridLoaded();
    await user.click(within(banner()).getByRole("button", { name: "Cargar horas del 04/08" }));
    expect(await screen.findByText("Período cerrado")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Guardar" })).not.toBeInTheDocument();
    expect(timeEntryApiService.save).not.toHaveBeenCalled();
  });

  it("returnTo inválido: el contexto se mantiene, pero el regreso vuelve al default de la pantalla", async () => {
    vi.mocked(employeeApiService.getTimeGrid).mockResolvedValue(gridWith([]));
    renderPage(contextUrl({ returnTo: "https://evil.test/asistencia" }));
    await waitForGridLoaded();
    expect(banner()).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "← Volver a carga de horas" })).toHaveAttribute("href", "/horas?period=2026-08");
    expect(within(banner()).queryByRole("link", { name: "Volver al problema" })).not.toBeInTheDocument();
  });

  it("fecha fuera del período: sin contexto (sin banner ni resaltado)", async () => {
    vi.mocked(employeeApiService.getTimeGrid).mockResolvedValue(gridWith([]));
    renderPage(contextUrl({ date: "2026-09-04" }));
    await waitForGridLoaded();
    expect(document.querySelector(".hours-problem-banner")).toBeNull();
    expect(document.querySelector(".is-focus-day")).toBeNull();
  });

  it("sin contexto nada cambia: la sugerencia de 8 h y el regreso a Carga de horas siguen igual", async () => {
    const user = userEvent.setup();
    vi.mocked(employeeApiService.getTimeGrid).mockResolvedValue(gridWith([]));
    renderPage();
    await waitForGridLoaded();
    expect(document.querySelector(".hours-problem-banner")).toBeNull();
    expect(screen.getByRole("link", { name: "← Volver a carga de horas" })).toBeInTheDocument();
    await user.click(within(rowFor("Horas base")).getAllByRole("button")[3]!);
    expect(await screen.findByText(/Cargar Horas base/i)).toBeInTheDocument();
    expect(hoursInput()).toHaveValue("08:00");
    expect(screen.queryByText(/Problema de fichada/)).not.toBeInTheDocument();
  });

  it("en contexto, otro día del mes conserva el comportamiento normal (sugerencia de 8 h)", async () => {
    const user = userEvent.setup();
    vi.mocked(employeeApiService.getTimeGrid).mockResolvedValue(gridWith([]));
    renderPage(contextUrl());
    await waitForGridLoaded();
    await user.click(within(rowFor("Horas base")).getAllByRole("button")[0]!);
    expect(await screen.findByText(/Cargar Horas base/i)).toBeInTheDocument();
    expect(hoursInput()).toHaveValue("08:00");
    expect(screen.getByRole("button", { name: "Guardar" })).not.toBeDisabled();
  });
});

// docs/decisions/MANUAL_BREAKDOWN_PRECEDENCE.md: la corrección manual de un
// concepto reemplaza al cálculo del sistema; el automático queda como evidencia.
describe("EmployeeHoursPage — corrección manual de un concepto (precedencia sobre el automático)", () => {
  // Caso legajo 378: base 12:00, Sereno automático 00:16, corrección 09:00.
  function gridWithSerenoCorrection(manual: Record<string, number>, automatic: Record<string, number>, accumulated: Record<string, number> = {}) {
    const grid = buildGrid([dayAccounting(5)]);
    const effective = { ...automatic, ...Object.fromEntries(Object.entries(manual).map(([day, minutes]) => [day, minutes + (accumulated[day] ?? 0)])) };
    return {
      ...grid,
      rows: grid.rows.map((row) => row.concept.id === "sereno"
        ? { ...row, minutesByDay: effective, totalMinutes: Object.values(effective).reduce((t, m) => t + m, 0), manualMinutesByDay: manual, automaticMinutesByDay: automatic, accumulatedMinutesByDay: accumulated }
        : row),
    };
  }

  async function openSerenoDay5(grid: EmployeeTimeGrid) {
    const user = userEvent.setup();
    vi.mocked(employeeApiService.getTimeGrid).mockResolvedValueOnce(grid).mockReturnValueOnce(new Promise(() => {}));
    renderPage();
    await waitForGridLoaded();
    await user.click(within(rowFor("Sereno")).getAllByRole("button")[4]!);
    await screen.findByText(/Cargar Sereno/i);
    return { user, hoursInput: screen.getByRole("textbox", { name: "Cantidad de horas" }) };
  }

  it("abre con el valor efectivo (09:00, no 09:16), muestra el automático como evidencia y ofrece volver al cálculo automático", async () => {
    const { hoursInput } = await openSerenoDay5(gridWithSerenoCorrection({ "5": 540 }, { "5": 16 }));
    expect(hoursInput).toHaveValue("09:00");
    expect(screen.getByText("Calculado por el sistema: 16 min.")).toBeInTheDocument();
    expect(screen.getByText(/Corrección vigente: 9 h; reemplaza lo calculado hasta que se guardó/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Volver al cálculo automático" })).toBeInTheDocument();
  });

  it("sin corrección abre con lo calculado por el sistema y no ofrece restaurar", async () => {
    const { hoursInput } = await openSerenoDay5(gridWithSerenoCorrection({}, { "5": 180 }));
    expect(hoursInput).toHaveValue("03:00");
    expect(screen.getByText(/Lo que guardes fija el total de este día hasta ahora; las jornadas que se registren después se suman/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Volver al cálculo automático" })).not.toBeInTheDocument();
  });

  it("con una jornada posterior a la corrección (caso D) abre con el total que computa (09:46) y explica corrección + acumulado", async () => {
    const { hoursInput } = await openSerenoDay5(gridWithSerenoCorrection({ "5": 556 }, { "5": 210 }, { "5": 30 }));
    expect(hoursInput).toHaveValue("09:46");
    expect(screen.getByText("Calculado por el sistema: 3 h 30 min.")).toBeInTheDocument();
    expect(screen.getByText(/Corrección vigente: 9 h 16 min, más 30 min de jornadas registradas después\. Computa 9 h 46 min\./)).toBeInTheDocument();
  });

  it("08:17 viaja como 497 minutos exactos", async () => {
    vi.mocked(employeeApiService.saveManualHourConceptBreakdown).mockResolvedValueOnce({ id: "breakdown-1" });
    const { user, hoursInput } = await openSerenoDay5(gridWithSerenoCorrection({}, { "5": 180 }));
    await user.clear(hoursInput);
    await user.type(hoursInput, "8:17");
    await user.click(screen.getByRole("button", { name: "Guardar carga" }));
    await waitFor(() => expect(employeeApiService.saveManualHourConceptBreakdown).toHaveBeenCalledWith("employee-1", expect.objectContaining({ date: "2026-08-05", hourConceptId: "sereno", minutes: 497, expectedMinutes: 180 })));
  });

  // Revisión Codex adversarial: el editor manda el total que vio; si cambió
  // (entró otra jornada), el backend rechaza y la grilla se relee.
  it("un editor desactualizado exige volver a abrir antes de usar la revisión nueva", async () => {
    const withRevision = (minutes: number, revision: string) => {
      const grid = gridWithSerenoCorrection({ "5": minutes }, { "5": 180 });
      return { ...grid, rows: grid.rows.map((row) => row.concept.id === "sereno"
        ? { ...row, editRevisionByDay: { "5": revision } }
        : row) };
    };
    const { user, hoursInput } = await openSerenoDay5(withRevision(180, "old"));
    vi.mocked(employeeApiService.getTimeGrid).mockReset().mockResolvedValue(withRevision(210, "new"));
    const save = vi.mocked(employeeApiService.saveManualHourConceptBreakdown);
    save.mockRejectedValueOnce(new ApiError("Cambió la jornada", "MANUAL_BREAKDOWN_STALE", 409));
    await user.click(screen.getByRole("button", { name: "Guardar carga" }));
    expect(await screen.findByText(/volvé a abrir la celda/)).toBeInTheDocument();
    await waitFor(() => expect(dayCellText(rowFor("Sereno"), 4)).toBe("3h 30m"));
    expect(hoursInput).toHaveValue("03:00");
    expect(screen.getByRole("button", { name: "Guardar carga" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Volver al cálculo automático" })).toBeDisabled();
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenLastCalledWith("employee-1", expect.objectContaining({ expectedMinutes: 180, expectedRevision: "old" }));

    await user.click(screen.getByRole("button", { name: "Cancelar" }));
    await user.click(within(rowFor("Sereno")).getAllByRole("button")[4]!);
    expect(screen.getByRole("textbox", { name: "Cantidad de horas" })).toHaveValue("03:30");
    save.mockResolvedValueOnce({ id: "breakdown-1" });
    await user.click(screen.getByRole("button", { name: "Guardar carga" }));
    expect(save).toHaveBeenLastCalledWith("employee-1", expect.objectContaining({ expectedMinutes: 210, expectedRevision: "new" }));
  });

  it("00:00 es un cero explícito: se guarda 0 y la celda muestra 0m (no vuelve al automático)", async () => {
    vi.mocked(employeeApiService.saveManualHourConceptBreakdown).mockResolvedValueOnce({ id: "breakdown-1" });
    const { user, hoursInput } = await openSerenoDay5(gridWithSerenoCorrection({}, { "5": 180 }));
    await user.clear(hoursInput);
    await user.type(hoursInput, "0:00");
    await user.click(screen.getByRole("button", { name: "Guardar carga" }));
    await waitFor(() => expect(employeeApiService.saveManualHourConceptBreakdown).toHaveBeenCalledWith("employee-1", expect.objectContaining({ minutes: 0 })));
    await waitFor(() => expect(screen.queryByText(/Cargar Sereno/i)).not.toBeInTheDocument());
    expect(dayCellText(rowFor("Sereno"), 4)).toBe("0m");
  });

  it("vacío no se guarda como cero: pide escribir 00:00", async () => {
    const { user, hoursInput } = await openSerenoDay5(gridWithSerenoCorrection({}, {}));
    expect(hoursInput).toHaveValue("");
    await user.click(screen.getByRole("button", { name: "Guardar carga" }));
    expect(await screen.findByText("Ingresá la cantidad (HH:MM). Para registrar cero, escribí 00:00.")).toBeInTheDocument();
    expect(employeeApiService.saveManualHourConceptBreakdown).not.toHaveBeenCalled();
  });

  it("un decimal se rechaza sin convertirlo", async () => {
    const { user, hoursInput } = await openSerenoDay5(gridWithSerenoCorrection({}, {}));
    await user.type(hoursInput, "8.17");
    await user.click(screen.getByRole("button", { name: "Guardar carga" }));
    expect((await screen.findAllByText(/no decimales/)).length).toBeGreaterThan(0);
    expect(employeeApiService.saveManualHourConceptBreakdown).not.toHaveBeenCalled();
  });

  it("volver al cálculo automático llama a la acción auditada y la celda muestra lo que computa según la grilla refrescada", async () => {
    vi.mocked(employeeApiService.revokeManualHourConceptBreakdown).mockResolvedValueOnce({ revoked: true });
    const { user } = await openSerenoDay5(gridWithSerenoCorrection({ "5": 540 }, { "5": 16 }));
    // El refresco posterior trae lo que computa sin corrección (backend).
    vi.mocked(employeeApiService.getTimeGrid).mockReset().mockResolvedValue(gridWithSerenoCorrection({}, { "5": 16 }));
    await user.click(screen.getByRole("button", { name: "Volver al cálculo automático" }));
    await waitFor(() => expect(employeeApiService.revokeManualHourConceptBreakdown).toHaveBeenCalledWith("employee-1", { date: "2026-08-05", hourConceptId: "sereno", observation: null }));
    await waitFor(() => expect(screen.queryByText(/Cargar Sereno/i)).not.toBeInTheDocument());
    await waitFor(() => expect(dayCellText(rowFor("Sereno"), 4)).toBe("16m"));
    expect(employeeApiService.saveManualHourConceptBreakdown).not.toHaveBeenCalled();
  });
});
