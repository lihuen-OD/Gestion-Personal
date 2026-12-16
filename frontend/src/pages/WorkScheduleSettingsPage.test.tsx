import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { ruleSectorOptions, WorkScheduleSettingsPage } from "./WorkScheduleSettingsPage";
import { ApiError } from "../services/api/apiClient";
import { workforceApiService, type DoubleHourRule } from "../services/api/workforceApiService";
import { orgStructureApiService } from "../services/api/orgStructureApiService";
import { positionApiService } from "../services/api/positionApiService";
import { employeeApiService } from "../services/api/employeeApiService";
import { confirmAction } from "../services/appDialog";

// jsdom no implementa scrollIntoView — editRule() lo llama al abrir una
// regla para editar, sin relación con lo que este archivo prueba.
if (!Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {};
}

// confirmAction dispara un evento que sólo resuelve cuando el diálogo global
// de la app (no montado en este render aislado) responde — sin mockear,
// toggleRule/removeRule quedarían esperando para siempre. Se simula "el
// usuario confirmó" directamente.
vi.mock("../services/appDialog", () => ({
  confirmAction: vi.fn().mockResolvedValue(true),
}));
vi.mock("../components/shared/DeletionPreviewModal", () => ({ DeletionPreviewModal: ({ basePath, close, onDeleted }: { basePath: string; close: () => void; onDeleted: () => void }) => <div role="dialog"><span>{basePath}</span><button onClick={close}>Cancelar eliminación</button><button onClick={onDeleted}>Ejecutar eliminación</button></div> }));

const mockUseAuth = vi.fn();
vi.mock("../context/AuthContext", () => ({
  useAuth: () => mockUseAuth(),
}));

function authAsRrhh() {
  mockUseAuth.mockReturnValue({
    user: { id: "user-1", name: "RRHH", email: "rrhh@test.com", password: "", role: "Nivel 1 - RRHH", status: "Activo" },
    login: vi.fn(),
    loginAs: vi.fn(),
    logout: vi.fn(),
  });
}

vi.mock("../services/api/workforceApiService", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/api/workforceApiService")>();
  return {
    ...actual,
    workforceApiService: {
      ...actual.workforceApiService,
      doubleHourRules: vi.fn(),
      createDoubleHourRule: vi.fn(),
      updateDoubleHourRule: vi.fn(),
      removeDoubleHourRule: vi.fn(),
      doubleHourRulesCalendar: vi.fn(),
    },
  };
});

vi.mock("../services/api/orgStructureApiService", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/api/orgStructureApiService")>();
  return { ...actual, orgStructureApiService: { ...actual.orgStructureApiService, getCatalog: vi.fn() } };
});

vi.mock("../services/api/positionApiService", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/api/positionApiService")>();
  return { ...actual, positionApiService: { ...actual.positionApiService, getAll: vi.fn() } };
});

vi.mock("../services/api/employeeApiService", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/api/employeeApiService")>();
  return { ...actual, employeeApiService: { ...actual.employeeApiService, getOptions: vi.fn() } };
});

const catalog = {
  companies: [{ id: "company-odwyer", code: "ODW", name: "Odwyer", legalName: "Odwyer SA", cuit: "1", status: "ACTIVO" as const }],
  businessUnits: [],
  establishments: [],
  zones: [],
  areas: [],
  // Pañol: sector del modelo anterior; Agricultura: del árbol nuevo (A7).
  sectors: [{ id: "sector-panol", code: "PAN", name: "Pañol", status: "ACTIVO" as const }, { id: "sector-agro", code: "AGR", name: "Agricultura", status: "ACTIVO" as const, businessUnitId: "bu-1" }],
  costCenters: [],
};

function renderPage() {
  return render(
    <MemoryRouter>
      <WorkScheduleSettingsPage />
    </MemoryRouter>,
  );
}

async function fillRequiredBaseFields(user: ReturnType<typeof userEvent.setup>) {
  await user.type(screen.getByLabelText("Nombre de la regla"), "Domingo Odwyer");
  await user.type(screen.getByLabelText("Motivo o descripción"), "Los domingos valen doble");
  const desde = screen.getByLabelText("Desde") as HTMLInputElement;
  await user.clear(desde);
  await user.type(desde, "2026-01-01");
}

// El select "Clasificación" del formulario y el select "Filtrar por
// clasificación" de la tabla (Etapa 12C) comparten la subcadena
// "clasificación" en su nombre accesible (que además incluye el texto de
// cada <option>, igual que ya pasaba con "Prioridad"/su <small> desde la
// Etapa 10D) — con reglas cargadas en la tabla, ambos matchean por texto.
// Se acota al <form> (el filtro vive fuera de él, en la sección de listado)
// para no depender de qué reglas estén mockeadas en cada test.
function classificationSelect() {
  return within(document.querySelector("form")!).getByLabelText("Clasificación", { exact: false }) as HTMLSelectElement;
}

function existingRule(overrides: Partial<DoubleHourRule> = {}): DoubleHourRule {
  return {
    id: "rule-1",
    name: "Domingo",
    recurrenceType: "SEMANAL",
    fromDate: "2026-01-01",
    toDate: null,
    weekdays: [0],
    multiplier: 2,
    priority: 0,
    kind: "OTRO",
    companyId: null,
    sectorId: null,
    costCenterId: null,
    positionId: null,
    dates: [],
    reason: "Domingo x2",
    status: "ACTIVO",
    employees: [],
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  authAsRrhh();
  vi.mocked(workforceApiService.doubleHourRules).mockResolvedValue([]);
  vi.mocked(orgStructureApiService.getCatalog).mockResolvedValue(catalog);
  vi.mocked(positionApiService.getAll).mockResolvedValue([]);
  vi.mocked(employeeApiService.getOptions).mockResolvedValue({ items: [], meta: { total: 0, page: 1, pageSize: 20, hasMore: false } });
  vi.mocked(workforceApiService.doubleHourRulesCalendar).mockResolvedValue([]);
  vi.mocked(workforceApiService.createDoubleHourRule).mockResolvedValue({ id: "rule-1" } as never);
});

describe("WorkScheduleSettingsPage — Etapa 8B", () => {
  it("test 1 — el formulario permite crear una regla sin tocar el selector de empleados", async () => {
    const user = userEvent.setup();
    renderPage();
    await waitFor(() => expect(orgStructureApiService.getCatalog).toHaveBeenCalled());

    await fillRequiredBaseFields(user);
    await user.click(screen.getByRole("button", { name: /crear regla/i }));

    await waitFor(() => expect(workforceApiService.createDoubleHourRule).toHaveBeenCalled());
    const payload = vi.mocked(workforceApiService.createDoubleHourRule).mock.calls[0]![0];
    expect(payload.employeeIds).toEqual([]);
    expect(screen.queryByText(/seleccioná al menos un empleado/i)).not.toBeInTheDocument();
  });

  it("test 2 — permite elegir una empresa sin seleccionar empleados", async () => {
    const user = userEvent.setup();
    renderPage();
    await waitFor(() => expect(orgStructureApiService.getCatalog).toHaveBeenCalled());

    await fillRequiredBaseFields(user);
    await user.selectOptions(screen.getByLabelText("Empresa empleadora"), "company-odwyer");
    await user.click(screen.getByRole("button", { name: /crear regla/i }));

    await waitFor(() => expect(workforceApiService.createDoubleHourRule).toHaveBeenCalled());
    const payload = vi.mocked(workforceApiService.createDoubleHourRule).mock.calls[0]![0];
    expect(payload.companyId).toBe("company-odwyer");
    expect(payload.employeeIds).toEqual([]);
  });

  it("test 3 — permite elegir empresa + sector sin seleccionar empleados", async () => {
    const user = userEvent.setup();
    renderPage();
    await waitFor(() => expect(orgStructureApiService.getCatalog).toHaveBeenCalled());

    await fillRequiredBaseFields(user);
    await user.selectOptions(screen.getByLabelText("Empresa empleadora"), "company-odwyer");
    expect(Array.from((screen.getByLabelText("Sector organizacional") as HTMLSelectElement).options).map((option) => option.value)).toEqual(["", "sector-panol", "sector-agro"]);
    await user.selectOptions(screen.getByLabelText("Sector organizacional"), "sector-panol");
    await user.click(screen.getByRole("button", { name: /crear regla/i }));

    await waitFor(() => expect(workforceApiService.createDoubleHourRule).toHaveBeenCalled());
    const payload = vi.mocked(workforceApiService.createDoubleHourRule).mock.calls[0]![0];
    expect(payload.companyId).toBe("company-odwyer");
    expect(payload.sectorId).toBe("sector-panol");
    expect(payload.employeeIds).toEqual([]);
  });

  it("test 4 — si se activa 'Limitar a empleados específicos' sin elegir a nadie, bloquea el envío", async () => {
    const user = userEvent.setup();
    renderPage();
    await waitFor(() => expect(orgStructureApiService.getCatalog).toHaveBeenCalled());

    await fillRequiredBaseFields(user);
    await user.click(screen.getByLabelText("Limitar a empleados específicos"));
    await user.click(screen.getByRole("button", { name: /crear regla/i }));

    expect(await screen.findByText(/seleccioná al menos un empleado/i)).toBeInTheDocument();
    expect(workforceApiService.createDoubleHourRule).not.toHaveBeenCalled();
  });

  it("test 5 — el texto de ayuda explica el alcance por default correctamente", async () => {
    renderPage();
    await waitFor(() => expect(orgStructureApiService.getCatalog).toHaveBeenCalled());

    expect(
      screen.getByText(/si no seleccionás empleados, la regla aplica a todos los empleados dentro del alcance configurado/i),
    ).toBeInTheDocument();
  });

  it("test 6 — el preset 'Todo el año actual' completa Desde/Hasta para una regla semanal", async () => {
    const user = userEvent.setup();
    renderPage();
    await waitFor(() => expect(orgStructureApiService.getCatalog).toHaveBeenCalled());

    await user.click(screen.getByRole("button", { name: "Todo el año actual" }));

    const year = new Date().getFullYear();
    expect((screen.getByLabelText("Desde") as HTMLInputElement).value).toBe(`${year}-01-01`);
    expect((screen.getByLabelText("Hasta") as HTMLInputElement).value).toBe(`${year}-12-31`);
  });

  it("test 7 — el calendario muestra la alerta de superposición cuando el backend la reporta", async () => {
    vi.mocked(workforceApiService.doubleHourRulesCalendar).mockResolvedValue([
      { date: new Date().toISOString().slice(0, 10), rules: [{ id: "r1", name: "Domingo", priority: 1, multiplier: 2, kind: "DOMINGO" }, { id: "r2", name: "Feriado", priority: 1, multiplier: 2, kind: "FERIADO" }], hasOverlap: true, hasConflict: false },
    ]);
    renderPage();

    expect(await screen.findByText("Superposición")).toBeInTheDocument();
  });

  it("test 8 — el campo de prioridad se puede editar y viaja en el payload al crear", async () => {
    const user = userEvent.setup();
    renderPage();
    await waitFor(() => expect(orgStructureApiService.getCatalog).toHaveBeenCalled());

    await fillRequiredBaseFields(user);
    // exact:false porque la etiqueta también envuelve el texto de ayuda (<small>).
    const priorityInput = screen.getByLabelText("Prioridad", { exact: false }) as HTMLInputElement;
    await user.clear(priorityInput);
    await user.type(priorityInput, "5");
    await user.click(screen.getByRole("button", { name: /crear regla/i }));

    await waitFor(() => expect(workforceApiService.createDoubleHourRule).toHaveBeenCalled());
    const payload = vi.mocked(workforceApiService.createDoubleHourRule).mock.calls[0]![0];
    expect(payload.priority).toBe(5);
  });

  it("corrección — permite cargar una sola regla 'Feriado' con varias fechas (agregar 3, desactivar 1, quitar 1) sin crear una regla por feriado", async () => {
    const user = userEvent.setup();
    renderPage();
    await waitFor(() => expect(orgStructureApiService.getCatalog).toHaveBeenCalled());

    await user.type(screen.getByLabelText("Nombre de la regla"), "Feriado");
    await user.type(screen.getByLabelText("Motivo o descripción"), "Feriados nacionales");
    await user.selectOptions(screen.getByLabelText("Tipo de calendario"), "FECHA");

    const dateInput = screen.getByLabelText("Nueva fecha") as HTMLInputElement;
    const addButton = screen.getByRole("button", { name: "Agregar fecha" });
    for (const date of ["2026-01-01", "2026-07-09", "2026-12-25"]) {
      await user.clear(dateInput);
      await user.type(dateInput, date);
      await user.click(addButton);
    }

    const items = screen.getAllByRole("listitem");
    expect(items).toHaveLength(3); // no hace falta una regla por feriado — las 3 fechas conviven en la misma regla

    await user.click(within(items[0]!).getByRole("button", { name: /desactivar/i })); // 01/01 queda cargado pero inactivo
    await user.click(within(items[1]!).getByRole("button", { name: /quitar/i })); // 09/07 se quita de la regla

    await user.click(screen.getByRole("button", { name: /crear regla/i }));

    await waitFor(() => expect(workforceApiService.createDoubleHourRule).toHaveBeenCalled());
    const payload = vi.mocked(workforceApiService.createDoubleHourRule).mock.calls[0]![0];
    expect(payload.recurrenceType).toBe("FECHA");
    expect(payload.dates).toHaveLength(2);
    expect(payload.dates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ date: "2026-01-01", isActive: false }),
        expect.objectContaining({ date: "2026-12-25", isActive: true }),
      ]),
    );
  });
});

describe("WorkScheduleSettingsPage — Etapa 12B/12C (clasificación estructurada, kind)", () => {
  it("el formulario arranca con Clasificación = Otro (default seguro, sin regla creada todavía)", async () => {
    renderPage();
    await waitFor(() => expect(orgStructureApiService.getCatalog).toHaveBeenCalled());

    expect(classificationSelect().value).toBe("OTRO");
  });

  it("el copy del campo no usa lenguaje técnico (sin 'kind', 'enum', 'DoubleHourRule', 'API', 'schema' ni 'backend')", async () => {
    renderPage();
    await waitFor(() => expect(orgStructureApiService.getCatalog).toHaveBeenCalled());

    expect(
      screen.getByText("El nombre es sólo descriptivo. La clasificación indica cómo otros módulos interpretan estas fechas."),
    ).toBeInTheDocument();
    expect(screen.queryByText(/kind|enum|DoubleHourRule|schema|backend|\bAPI\b/i)).not.toBeInTheDocument();
  });

  it("al elegir 'Feriado' aparece el aviso de que esas fechas podrán usarse a futuro en Turnos — con otra clasificación, no aparece", async () => {
    const user = userEvent.setup();
    renderPage();
    await waitFor(() => expect(orgStructureApiService.getCatalog).toHaveBeenCalled());

    expect(screen.queryByText(/podrán usarse más adelante para asignar/i)).not.toBeInTheDocument();

    await user.selectOptions(classificationSelect(), "FERIADO");
    expect(screen.getByText(/Las fechas clasificadas como Feriado podrán usarse más adelante para asignar quiénes trabajan un feriado en Turnos\./i)).toBeInTheDocument();

    await user.selectOptions(classificationSelect(), "DOMINGO");
    expect(screen.queryByText(/podrán usarse más adelante para asignar/i)).not.toBeInTheDocument();
  });

  it("seleccionar 'Feriado' y crear la regla manda kind: 'FERIADO' en el payload", async () => {
    const user = userEvent.setup();
    renderPage();
    await waitFor(() => expect(orgStructureApiService.getCatalog).toHaveBeenCalled());

    await fillRequiredBaseFields(user);
    await user.selectOptions(classificationSelect(), "FERIADO");
    await user.click(screen.getByRole("button", { name: /crear regla/i }));

    await waitFor(() => expect(workforceApiService.createDoubleHourRule).toHaveBeenCalled());
    const payload = vi.mocked(workforceApiService.createDoubleHourRule).mock.calls[0]![0];
    expect(payload.kind).toBe("FERIADO");
  });

  it("seleccionar 'Domingo' y crear la regla manda kind: 'DOMINGO' en el payload", async () => {
    const user = userEvent.setup();
    renderPage();
    await waitFor(() => expect(orgStructureApiService.getCatalog).toHaveBeenCalled());

    await fillRequiredBaseFields(user);
    await user.selectOptions(classificationSelect(), "DOMINGO");
    await user.click(screen.getByRole("button", { name: /crear regla/i }));

    await waitFor(() => expect(workforceApiService.createDoubleHourRule).toHaveBeenCalled());
    const payload = vi.mocked(workforceApiService.createDoubleHourRule).mock.calls[0]![0];
    expect(payload.kind).toBe("DOMINGO");
  });

  it("editar una regla existente precarga su clasificación real (no el default) y no la infiere del nombre", async () => {
    // Nombre "Domingo" pero clasificada FERIADO — si algo infiriera por
    // nombre, precargaría DOMINGO en vez del valor real guardado.
    const rule = existingRule({ name: "Domingo", kind: "FERIADO" });
    vi.mocked(workforceApiService.doubleHourRules).mockResolvedValue([rule]);
    const user = userEvent.setup();
    renderPage();

    await screen.findByText("Domingo", { selector: "b" });
    await user.click(screen.getByRole("button", { name: /editar domingo/i }));

    expect(classificationSelect().value).toBe("FERIADO");
  });

  it("cambiar la clasificación de una regla existente y guardar manda el nuevo kind en el payload de update", async () => {
    const rule = existingRule({ kind: "OTRO" });
    vi.mocked(workforceApiService.doubleHourRules).mockResolvedValue([rule]);
    vi.mocked(workforceApiService.updateDoubleHourRule).mockResolvedValue({ ...rule, kind: "DOMINGO" });
    const user = userEvent.setup();
    renderPage();

    await screen.findByText("Domingo", { selector: "b" });
    await user.click(screen.getByRole("button", { name: /editar domingo/i }));
    await user.selectOptions(classificationSelect(), "DOMINGO");
    await user.click(screen.getByRole("button", { name: /guardar cambios/i }));

    await waitFor(() => expect(workforceApiService.updateDoubleHourRule).toHaveBeenCalled());
    const [, payload] = vi.mocked(workforceApiService.updateDoubleHourRule).mock.calls[0]!;
    expect(payload.kind).toBe("DOMINGO");
  });

  it("la tabla muestra la clasificación de cada regla sin depender del nombre — 'Pedro' clasificada Feriado se lista como 'Feriado'", async () => {
    const rule = existingRule({ id: "rule-pedro", name: "Pedro", kind: "FERIADO" });
    vi.mocked(workforceApiService.doubleHourRules).mockResolvedValue([rule]);
    renderPage();

    await screen.findByText("Pedro", { selector: "b" });
    expect(screen.getByText("Feriado", { selector: "span" })).toBeInTheDocument();
  });

  it("la tabla no infiere por nombre — 'Feriados' clasificada Otro se lista como 'Otro', no como 'Feriado'", async () => {
    const rule = existingRule({ id: "rule-feriados", name: "Feriados", kind: "OTRO" });
    vi.mocked(workforceApiService.doubleHourRules).mockResolvedValue([rule]);
    renderPage();

    await screen.findByText("Feriados", { selector: "b" });
    expect(screen.getByText("Otro", { selector: "span" })).toBeInTheDocument();
    expect(screen.queryByText("Feriado", { selector: "span" })).not.toBeInTheDocument();
  });

  it("con al menos una regla clasificada Otro, muestra el aviso informativo de que no alimentará las futuras asignaciones de feriado", async () => {
    vi.mocked(workforceApiService.doubleHourRules).mockResolvedValue([existingRule({ kind: "OTRO" })]);
    renderPage();
    await screen.findByText("Domingo", { selector: "b" });
    expect(screen.getByText(/Las reglas en "Otro" se aplican para liquidación, pero no aparecerán como feriados/i)).toBeInTheDocument();
  });

  it("sin ninguna regla clasificada Otro, no muestra el aviso informativo", async () => {
    vi.mocked(workforceApiService.doubleHourRules).mockResolvedValue([existingRule({ kind: "FERIADO" })]);
    renderPage();
    await screen.findByText("Domingo", { selector: "b" });
    expect(screen.queryByText(/no aparecerán como feriados/i)).not.toBeInTheDocument();
  });

  it("el filtro 'Filtrar por clasificación' muestra sólo las reglas del tipo elegido en la tabla", async () => {
    const feriado = existingRule({ id: "rule-feriado", name: "Feriado nacional", kind: "FERIADO" });
    const domingo = existingRule({ id: "rule-domingo", name: "Domingo", kind: "DOMINGO" });
    vi.mocked(workforceApiService.doubleHourRules).mockResolvedValue([feriado, domingo]);
    const user = userEvent.setup();
    renderPage();

    await screen.findByText("Domingo", { selector: "b" });
    expect(screen.getByText("Feriado nacional", { selector: "b" })).toBeInTheDocument();

    await user.selectOptions(screen.getByLabelText("Filtrar por clasificación"), "FERIADO");

    expect(screen.getByText("Feriado nacional", { selector: "b" })).toBeInTheDocument();
    expect(screen.queryByText("Domingo", { selector: "b" })).not.toBeInTheDocument();
  });

  it("el filtro por clasificación se aplica también al calendario mensual (mismo kind que la tabla)", async () => {
    vi.mocked(workforceApiService.doubleHourRules).mockResolvedValue([existingRule()]);
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Domingo", { selector: "b" });
    await waitFor(() => expect(workforceApiService.doubleHourRulesCalendar).toHaveBeenCalledWith(expect.any(String), expect.any(String), undefined));

    await user.selectOptions(screen.getByLabelText("Filtrar por clasificación"), "FERIADO");

    await waitFor(() => expect(workforceApiService.doubleHourRulesCalendar).toHaveBeenCalledWith(expect.any(String), expect.any(String), "FERIADO"));
  });

  it("el calendario y el listado siguen funcionando con reglas de distinto kind, sin romper por el campo nuevo", async () => {
    vi.mocked(workforceApiService.doubleHourRules).mockResolvedValue([
      existingRule({ id: "rule-1", name: "Domingo", kind: "DOMINGO" }),
      existingRule({ id: "rule-2", name: "Feriados", kind: "FERIADO", recurrenceType: "FECHA", dates: [{ id: "d1", date: "2026-12-25", isActive: true }] }),
    ]);
    renderPage();

    await screen.findByText("Domingo", { selector: "b" });
    expect(screen.getByText("Feriados", { selector: "b" })).toBeInTheDocument();
    expect(screen.getByText("Domingo", { selector: "span" })).toBeInTheDocument();
    expect(screen.getByText("Feriado", { selector: "span" })).toBeInTheDocument();
  });
});

// Corrección: el calendario (SpecialHourRulesCalendarMonth) tenía su propio
// fetch, desacoplado del listado — crear/editar/activar/borrar una regla
// nunca le llegaba ninguna señal y quedaba mostrando el mes visible con
// datos viejos hasta recargar la página o cambiar de mes. Estos tests
// cubren que el padre ahora avisa al calendario después de cada mutación.
describe("WorkScheduleSettingsPage — Etapa 8B (corrección: sincronización del calendario tras mutaciones)", () => {
  it("1 — crear una regla vuelve a pedir el calendario del mes visible", async () => {
    const user = userEvent.setup();
    renderPage();
    await waitFor(() => expect(workforceApiService.doubleHourRulesCalendar).toHaveBeenCalledTimes(1));

    await fillRequiredBaseFields(user);
    await user.click(screen.getByRole("button", { name: /crear regla/i }));

    await waitFor(() => expect(workforceApiService.createDoubleHourRule).toHaveBeenCalled());
    await waitFor(() => expect(workforceApiService.doubleHourRulesCalendar).toHaveBeenCalledTimes(2));
  });

  it("2 — editar una regla existente también refresca el calendario", async () => {
    const rule = existingRule();
    vi.mocked(workforceApiService.doubleHourRules).mockResolvedValue([rule]);
    vi.mocked(workforceApiService.updateDoubleHourRule).mockResolvedValue(rule);
    const user = userEvent.setup();
    renderPage();
    await waitFor(() => expect(workforceApiService.doubleHourRulesCalendar).toHaveBeenCalledTimes(1));
    await screen.findByText("Domingo", { selector: "b" });

    await user.click(screen.getByRole("button", { name: /editar domingo/i }));
    await user.click(screen.getByRole("button", { name: /guardar cambios/i }));

    await waitFor(() => expect(workforceApiService.updateDoubleHourRule).toHaveBeenCalled());
    await waitFor(() => expect(workforceApiService.doubleHourRulesCalendar).toHaveBeenCalledTimes(2));
  });

  it("3 — cambiar la prioridad de una regla y guardar refresca el calendario (para recalcular conflictos/superposiciones)", async () => {
    const rule = existingRule();
    vi.mocked(workforceApiService.doubleHourRules).mockResolvedValue([rule]);
    vi.mocked(workforceApiService.updateDoubleHourRule).mockResolvedValue({ ...rule, priority: 7 });
    const user = userEvent.setup();
    renderPage();
    await waitFor(() => expect(workforceApiService.doubleHourRulesCalendar).toHaveBeenCalledTimes(1));
    await screen.findByText("Domingo", { selector: "b" });

    await user.click(screen.getByRole("button", { name: /editar domingo/i }));
    const priorityInput = screen.getByLabelText("Prioridad", { exact: false }) as HTMLInputElement;
    await user.clear(priorityInput);
    await user.type(priorityInput, "7");
    await user.click(screen.getByRole("button", { name: /guardar cambios/i }));

    await waitFor(() => expect(workforceApiService.updateDoubleHourRule).toHaveBeenCalledWith("rule-1", expect.objectContaining({ priority: 7 })));
    await waitFor(() => expect(workforceApiService.doubleHourRulesCalendar).toHaveBeenCalledTimes(2));
  });

  it("4 — agregar y quitar una fecha específica en una regla FECHA y guardar refresca el calendario", async () => {
    const rule = existingRule({ recurrenceType: "FECHA", dates: [{ id: "d1", date: "2026-12-25", isActive: true }] });
    vi.mocked(workforceApiService.doubleHourRules).mockResolvedValue([rule]);
    vi.mocked(workforceApiService.updateDoubleHourRule).mockResolvedValue(rule);
    const user = userEvent.setup();
    renderPage();
    await waitFor(() => expect(workforceApiService.doubleHourRulesCalendar).toHaveBeenCalledTimes(1));
    await screen.findByText("Domingo", { selector: "b" });

    await user.click(screen.getByRole("button", { name: /editar domingo/i }));
    const dateInput = screen.getByLabelText("Nueva fecha") as HTMLInputElement;
    await user.type(dateInput, "2027-01-01");
    await user.click(screen.getByRole("button", { name: "Agregar fecha" }));
    const items = screen.getAllByRole("listitem");
    await user.click(within(items[0]!).getByRole("button", { name: /quitar/i }));

    await user.click(screen.getByRole("button", { name: /guardar cambios/i }));

    await waitFor(() => expect(workforceApiService.updateDoubleHourRule).toHaveBeenCalled());
    await waitFor(() => expect(workforceApiService.doubleHourRulesCalendar).toHaveBeenCalledTimes(2));
  });

  it("5 — si el calendario devuelve overlap/conflict actualizado tras la mutación, la UI lo refleja sin recargar la página", async () => {
    const today = new Date().toISOString().slice(0, 10);
    vi.mocked(workforceApiService.doubleHourRulesCalendar)
      .mockResolvedValueOnce([]) // carga inicial: sin superposición
      .mockResolvedValueOnce([{ date: today, rules: [{ id: "r1", name: "Domingo", priority: 1, multiplier: 2, kind: "DOMINGO" }, { id: "r2", name: "Feriado", priority: 1, multiplier: 2, kind: "FERIADO" }], hasOverlap: true, hasConflict: false }]);
    const user = userEvent.setup();
    renderPage();
    await waitFor(() => expect(workforceApiService.doubleHourRulesCalendar).toHaveBeenCalledTimes(1));
    expect(screen.queryByText("Superposición")).not.toBeInTheDocument();

    await fillRequiredBaseFields(user);
    await user.click(screen.getByRole("button", { name: /crear regla/i }));

    expect(await screen.findByText("Superposición")).toBeInTheDocument();
  });

  it("6 — durante el refresh silencioso tras guardar, no se reemplaza el listado ni se vuelve a mostrar el loading de página completa del calendario", async () => {
    vi.mocked(workforceApiService.doubleHourRules).mockResolvedValue([existingRule()]);
    const user = userEvent.setup();
    renderPage();
    await waitFor(() => expect(workforceApiService.doubleHourRulesCalendar).toHaveBeenCalledTimes(1));
    await screen.findByText("Domingo", { selector: "b" }); // listado ya cargado

    await fillRequiredBaseFields(user);
    await user.click(screen.getByRole("button", { name: /crear regla/i }));

    await waitFor(() => expect(workforceApiService.doubleHourRulesCalendar).toHaveBeenCalledTimes(2));
    // El listado sigue en pantalla durante y después del refresh — nunca se vació.
    expect(screen.getByText("Domingo", { selector: "b" })).toBeInTheDocument();
    // El refresh fue silencioso: no volvió a aparecer el esqueleto de carga completo del calendario.
    expect(screen.queryByText("Cargando calendario...")).not.toBeInTheDocument();
  });
});

// Corrección de UI: la pantalla mezclaba un módulo ajeno (Turnos) y usaba
// lenguaje técnico de backend (TimeEntry, "regla ganadora") en textos
// pensados para RRHH. Estos tests fijan que ese copy no vuelva a aparecer.
describe("WorkScheduleSettingsPage — Etapa 8B (rediseño visual: copy funcional y limpieza de UI)", () => {
  it("no muestra nombres técnicos de backend (TimeEntry) en ningún texto de la pantalla", async () => {
    renderPage();
    await waitFor(() => expect(orgStructureApiService.getCatalog).toHaveBeenCalled());

    expect(screen.queryByText(/TimeEntry/i)).not.toBeInTheDocument();
  });

  it("no muestra la card de Turnos — ese módulo ya tiene su propia pantalla", async () => {
    renderPage();
    await waitFor(() => expect(orgStructureApiService.getCatalog).toHaveBeenCalled());

    expect(screen.queryByRole("heading", { name: "Turnos" })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /ir a turnos/i })).not.toBeInTheDocument();
  });

  it("muestra el título y la bajada funcional de la pantalla, sin lenguaje técnico", async () => {
    renderPage();
    await waitFor(() => expect(orgStructureApiService.getCatalog).toHaveBeenCalled());

    expect(screen.getByRole("heading", { name: "Horas especiales" })).toBeInTheDocument();
    expect(screen.getByText("Configurá reglas como domingos, feriados o casos especiales para calcular el valor liquidable de las horas registradas.")).toBeInTheDocument();
  });

  it("el formulario está organizado en secciones (Datos principales, Calendario, Alcance) dentro de una sola card", async () => {
    renderPage();
    await waitFor(() => expect(orgStructureApiService.getCatalog).toHaveBeenCalled());

    expect(screen.getByRole("heading", { name: "Nueva regla" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Datos principales" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Calendario" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Alcance" })).toBeInTheDocument();
  });

  it("el título de la card del formulario cambia a 'Editar regla' al editar una regla existente", async () => {
    vi.mocked(workforceApiService.doubleHourRules).mockResolvedValue([existingRule()]);
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Domingo", { selector: "b" });

    await user.click(screen.getByRole("button", { name: /editar domingo/i }));

    expect(screen.getByRole("heading", { name: "Editar regla" })).toBeInTheDocument();
  });
});

// Corrección: el error de validación aparecía como un <div> sin ningún
// estilo (clase "form-error" sin reglas en styles.css) sentado arriba de
// toda la página, entre el header y la card — se veía como un título roto
// en vez de un aviso de formulario. Estos tests fijan que todo error quede
// contenido dentro de la card correspondiente, con aspecto de alert
// compacto (no de heading), y que el formulario/pantalla sigan usables.
describe("WorkScheduleSettingsPage — Etapa 8B (corrección: errores contenidos dentro de cada card, no sueltos en la página)", () => {
  function formCard() {
    const heading = screen.getByRole("heading", { name: /^(Nueva regla|Editar regla)$/ });
    const card = heading.closest("section");
    if (!card) throw new Error("No se encontró la card del formulario");
    return card;
  }

  it("el error de 'fechas específicas sin fechas' se renderiza dentro de la card del formulario, con rol alert", async () => {
    const user = userEvent.setup();
    renderPage();
    await waitFor(() => expect(orgStructureApiService.getCatalog).toHaveBeenCalled());

    await fillRequiredBaseFields(user);
    await user.selectOptions(screen.getByLabelText("Tipo de calendario"), "FECHA");
    await user.click(screen.getByRole("button", { name: /crear regla/i }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Agregá al menos una fecha para guardar esta regla.");
    expect(alert).toHaveClass("rule-form-alert-error");
    expect(formCard()).toContainElement(alert);
    expect(workforceApiService.createDoubleHourRule).not.toHaveBeenCalled();
  });

  it("el error no aparece como heading/título de página — no hay ningún <h1>-<h6> con ese texto", async () => {
    const user = userEvent.setup();
    renderPage();
    await waitFor(() => expect(orgStructureApiService.getCatalog).toHaveBeenCalled());

    await fillRequiredBaseFields(user);
    await user.selectOptions(screen.getByLabelText("Tipo de calendario"), "FECHA");
    await user.click(screen.getByRole("button", { name: /crear regla/i }));

    const alert = await screen.findByRole("alert");
    expect(["DIV", "SPAN", "P"]).toContain(alert.tagName);
    expect(screen.queryByRole("heading", { name: /agregá al menos una fecha/i })).not.toBeInTheDocument();
  });

  it("activar 'empleados específicos' sin elegir a nadie muestra el error dentro de la card del formulario, con rol alert", async () => {
    const user = userEvent.setup();
    renderPage();
    await waitFor(() => expect(orgStructureApiService.getCatalog).toHaveBeenCalled());

    await fillRequiredBaseFields(user);
    await user.click(screen.getByLabelText("Limitar a empleados específicos"));
    await user.click(screen.getByRole("button", { name: /crear regla/i }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Seleccioná al menos un empleado o desactivá la opción de empleados específicos.");
    expect(formCard()).toContainElement(alert);
  });

  it("un error del backend al crear se muestra dentro de la card y el formulario sigue usable", async () => {
    vi.mocked(workforceApiService.createDoubleHourRule).mockRejectedValue(new ApiError("Ya existe una regla con ese nombre.", "DOUBLE_HOUR_RULE_DUPLICATE", 409));
    const user = userEvent.setup();
    renderPage();
    await waitFor(() => expect(orgStructureApiService.getCatalog).toHaveBeenCalled());

    await fillRequiredBaseFields(user);
    await user.click(screen.getByRole("button", { name: /crear regla/i }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Ya existe una regla con ese nombre.");
    expect(formCard()).toContainElement(alert);
    // La pantalla no se rompe: el formulario sigue ahí, con los datos cargados.
    expect(screen.getByRole("button", { name: /crear regla/i })).toBeInTheDocument();
    expect((screen.getByLabelText("Nombre de la regla") as HTMLInputElement).value).toBe("Domingo Odwyer");
  });

  it("un error del backend al editar también se muestra dentro de la card, sin romper la pantalla", async () => {
    vi.mocked(workforceApiService.doubleHourRules).mockResolvedValue([existingRule()]);
    vi.mocked(workforceApiService.updateDoubleHourRule).mockRejectedValue(new ApiError("No se pudo actualizar la regla.", "DOUBLE_HOUR_RULE_UPDATE_FAILED", 400));
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Domingo", { selector: "b" });

    await user.click(screen.getByRole("button", { name: /editar domingo/i }));
    await user.click(screen.getByRole("button", { name: /guardar cambios/i }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("No se pudo actualizar la regla.");
    expect(formCard()).toContainElement(alert);
    expect(screen.getByRole("heading", { name: "Editar regla" })).toBeInTheDocument();
  });

  it("un error al activar/inactivar una regla se muestra dentro de la card del listado, no arriba de toda la página", async () => {
    vi.mocked(workforceApiService.doubleHourRules).mockResolvedValue([existingRule()]);
    vi.mocked(workforceApiService.updateDoubleHourRule).mockRejectedValue(new ApiError("No se pudo cambiar el estado.", "DOUBLE_HOUR_RULE_STATUS_FAILED", 400));
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Domingo", { selector: "b" });

    await user.click(screen.getByRole("button", { name: /inactivar domingo/i }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("No se pudo cambiar el estado.");
    const tableCard = screen.getByRole("heading", { name: "Reglas configuradas" }).closest("section");
    expect(tableCard).not.toBeNull();
    expect(tableCard).toContainElement(alert);
  });
});

describe("WorkScheduleSettingsPage — Etapa 8C (corrección: acciones de la tabla deshabilitadas durante el guardado)", () => {
  it("Editar/Activar-Inactivar/Eliminar quedan deshabilitados mientras una mutación está en curso, y se rehabilitan al terminar", async () => {
    vi.mocked(workforceApiService.doubleHourRules).mockResolvedValue([existingRule()]);
    let resolveUpdate!: (value: DoubleHourRule) => void;
    vi.mocked(workforceApiService.updateDoubleHourRule).mockReturnValue(
      new Promise((resolve) => { resolveUpdate = resolve; }),
    );
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Domingo", { selector: "b" });

    expect(screen.getByRole("button", { name: /editar domingo/i })).not.toBeDisabled();
    expect(screen.getByRole("button", { name: /inactivar domingo/i })).not.toBeDisabled();
    expect(screen.getByRole("button", { name: /eliminar domingo/i })).not.toBeDisabled();

    await user.click(screen.getByRole("button", { name: /inactivar domingo/i }));

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /editar domingo/i })).toBeDisabled();
      expect(screen.getByRole("button", { name: /(inactivar|activar) domingo/i })).toBeDisabled();
      expect(screen.getByRole("button", { name: /eliminar domingo/i })).toBeDisabled();
    });

    resolveUpdate(existingRule({ status: "INACTIVO" }));

    // La lista se recarga tras la mutación (mock siempre devuelve la regla
    // ACTIVO original) — lo que importa acá es que las 3 acciones vuelven a
    // habilitarse, no el estado final de la regla en sí.
    await waitFor(() => expect(screen.getByRole("button", { name: /editar domingo/i })).not.toBeDisabled());
    expect(screen.getByRole("button", { name: /(inactivar|activar) domingo/i })).not.toBeDisabled();
    expect(screen.getByRole("button", { name: /eliminar domingo/i })).not.toBeDisabled();
  });
});

describe("WorkScheduleSettingsPage — Etapa 9B (corrección: la tabla de reglas no se blanquea en un refresh con datos ya cargados)", () => {
  it("muestra el loading grande en la carga inicial, cuando todavía no hay reglas en pantalla", async () => {
    let resolveList!: (value: DoubleHourRule[]) => void;
    vi.mocked(workforceApiService.doubleHourRules).mockReturnValue(new Promise((resolve) => { resolveList = resolve; }));

    renderPage();

    expect(screen.getByText("Cargando reglas de horas especiales...")).toBeInTheDocument();

    resolveList([existingRule()]);
    await screen.findByText("Domingo", { selector: "b" });
    expect(screen.queryByText("Cargando reglas de horas especiales...")).not.toBeInTheDocument();
  });

  it("al activar/inactivar una regla ya cargada, no blanquea la tabla mientras llega la respuesta del reload posterior", async () => {
    vi.mocked(workforceApiService.doubleHourRules).mockResolvedValueOnce([existingRule()]);
    vi.mocked(workforceApiService.updateDoubleHourRule).mockResolvedValue(existingRule({ status: "INACTIVO" }));
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Domingo", { selector: "b" });

    // toggleRule() hace `await updateDoubleHourRule(...)` y recién después
    // `await load()` (que vuelve a pedir doubleHourRules()) — se controla
    // esa segunda llamada para inspeccionar el estado mientras el reload
    // sigue en vuelo, que es exactamente cuando el guard de isLoading actúa.
    let resolveReload!: (value: DoubleHourRule[]) => void;
    vi.mocked(workforceApiService.doubleHourRules).mockReturnValue(new Promise((resolve) => { resolveReload = resolve; }));

    await user.click(screen.getByRole("button", { name: /inactivar domingo/i }));

    await waitFor(() => expect(workforceApiService.updateDoubleHourRule).toHaveBeenCalled());
    expect(screen.getByText("Domingo", { selector: "b" })).toBeInTheDocument();
    expect(screen.queryByText("Cargando reglas de horas especiales...")).not.toBeInTheDocument();

    resolveReload([existingRule({ status: "INACTIVO" })]);

    await waitFor(() => expect(screen.getByText("Inactiva")).toBeInTheDocument());
  });
});

// Eliminar ≠ Inactivar: el tacho borra físicamente la regla (aunque ya haya
// empezado o terminado) y recalcula las horas; el botón Power sigue siendo
// la única forma de pausar/reactivar una regla conservándola.
describe("WorkScheduleSettingsPage — Eliminar regla es borrado definitivo", () => {
  const startedRule = existingRule({ id: "rule-prueba", name: "Validación en staging", fromDate: "2026-09-01", status: "INACTIVO" });

  it("el tacho pide confirmación con el texto de borrado definitivo (sin la vieja promesa de 'quedará inactiva')", async () => {
    vi.mocked(workforceApiService.doubleHourRules).mockResolvedValue([startedRule]);
    vi.mocked(workforceApiService.removeDoubleHourRule).mockResolvedValue({ mode: "DELETED", id: "rule-prueba" });
    const user = userEvent.setup();
    renderPage();

    await user.click(await screen.findByRole("button", { name: "Eliminar Validación en staging" }));

    expect(screen.getByText("/workforce/double-hour-rules/rule-prueba")).toBeInTheDocument();
    expect(workforceApiService.removeDoubleHourRule).not.toHaveBeenCalled();
  });

  it("al confirmar, borra la regla ya iniciada, la fila desaparece, avisa y refresca el calendario", async () => {
    vi.mocked(workforceApiService.doubleHourRules).mockResolvedValueOnce([startedRule, existingRule()]).mockResolvedValue([existingRule()]);
    vi.mocked(workforceApiService.removeDoubleHourRule).mockResolvedValue({ mode: "DELETED", id: "rule-prueba" });
    const user = userEvent.setup();
    renderPage();
    await screen.findByRole("button", { name: "Eliminar Validación en staging" });
    const calendarCalls = vi.mocked(workforceApiService.doubleHourRulesCalendar).mock.calls.length;

    await user.click(screen.getByRole("button", { name: "Eliminar Validación en staging" }));
    await user.click(screen.getByRole("button", { name: "Ejecutar eliminación" }));

    await waitFor(() => expect(screen.queryByRole("button", { name: "Eliminar Validación en staging" })).not.toBeInTheDocument());
    expect(workforceApiService.removeDoubleHourRule).not.toHaveBeenCalled();
    expect(workforceApiService.updateDoubleHourRule).not.toHaveBeenCalled();
    expect(await screen.findByText("Regla eliminada definitivamente. Las horas afectadas se recalcularon.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Eliminar Domingo" })).toBeInTheDocument();
    await waitFor(() => expect(vi.mocked(workforceApiService.doubleHourRulesCalendar).mock.calls.length).toBeGreaterThan(calendarCalls));
  });

  it("si se cancela la confirmación, no borra nada", async () => {
    vi.mocked(workforceApiService.doubleHourRules).mockResolvedValue([startedRule]);
    const user = userEvent.setup();
    renderPage();

    await user.click(await screen.findByRole("button", { name: "Eliminar Validación en staging" }));
    await user.click(screen.getByRole("button", { name: "Cancelar eliminación" }));

    expect(workforceApiService.removeDoubleHourRule).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Eliminar Validación en staging" })).toBeInTheDocument();
  });

  it("el botón Power sigue inactivando (ACTIVA → INACTIVO) y activando (INACTIVA → ACTIVO) sin pasar por el borrado", async () => {
    vi.mocked(workforceApiService.doubleHourRules).mockResolvedValue([existingRule(), startedRule]);
    vi.mocked(workforceApiService.updateDoubleHourRule).mockResolvedValue(existingRule() as never);
    const user = userEvent.setup();
    renderPage();

    await user.click(await screen.findByRole("button", { name: "Inactivar Domingo" }));
    await waitFor(() => expect(workforceApiService.updateDoubleHourRule).toHaveBeenCalledWith("rule-1", { status: "INACTIVO" }));
    await user.click(screen.getByRole("button", { name: "Activar Validación en staging" }));
    await waitFor(() => expect(workforceApiService.updateDoubleHourRule).toHaveBeenCalledWith("rule-prueba", { status: "ACTIVO" }));

    expect(workforceApiService.removeDoubleHourRule).not.toHaveBeenCalled();
  });

  it("abrir la eliminación no ejecuta el DELETE anterior", async () => {
    vi.mocked(workforceApiService.doubleHourRules).mockResolvedValue([startedRule]);
    const user = userEvent.setup();
    renderPage();

    await user.click(await screen.findByRole("button", { name: "Eliminar Validación en staging" }));

    expect(screen.getByText("/workforce/double-hour-rules/rule-prueba")).toBeInTheDocument();
    expect(workforceApiService.removeDoubleHourRule).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Eliminar Validación en staging" })).toBeInTheDocument();
  });
});

describe("ruleSectorOptions — sectores admitidos en reglas (A7)", () => {
  const sectors = [
    { id: "old", name: "Pañol", status: "ACTIVO" },
    { id: "old-off", name: "Viejo inactivo", status: "INACTIVO" },
    { id: "new", name: "Agricultura", status: "ACTIVO", businessUnitId: "bu-1" },
  ];
  it("ofrece sectores anteriores y nuevos activos", () => {
    expect(ruleSectorOptions(sectors, "").map((sector) => sector.id)).toEqual(["old", "new"]);
  });
  it("conserva el sector que la regla ya tiene, aunque no sería elegible hoy", () => {
    expect(ruleSectorOptions(sectors, "old-off").map((sector) => sector.id)).toEqual(["old", "old-off", "new"]);
  });
});

describe("WorkScheduleSettingsPage — empleados que no participan del feriado", () => {
  const person = (id: string, lastName: string) => ({ id, legajo: id.slice(-1), firstName: "Ana", lastName });
  const excludedGroup = () => screen.queryByRole("group", { name: "Empleados que no participan del feriado" });

  beforeEach(() => {
    vi.clearAllMocks();
    authAsRrhh();
    vi.mocked(workforceApiService.doubleHourRules).mockResolvedValue([]);
    vi.mocked(workforceApiService.doubleHourRulesCalendar).mockResolvedValue([]);
    vi.mocked(orgStructureApiService.getCatalog).mockResolvedValue(catalog as never);
    vi.mocked(positionApiService.getAll).mockResolvedValue([]);
    vi.mocked(employeeApiService.getOptions).mockResolvedValue({ items: [{ ...person("emp-1", "Pérez"), dni: "1", cuil: "1", status: "Activo" }], meta: { total: 1, page: 1, pageSize: 20, hasMore: false } } as never);
    vi.mocked(workforceApiService.createDoubleHourRule).mockResolvedValue(existingRule());
    vi.mocked(workforceApiService.updateDoubleHourRule).mockResolvedValue(existingRule());
  });

  it("el selector aparece sólo con clasificación Feriado y lo elegido viaja al crear", async () => {
    const user = userEvent.setup();
    renderPage();
    await fillRequiredBaseFields(user);
    expect(excludedGroup()).toBeNull();
    await user.selectOptions(classificationSelect(), "FERIADO");
    await user.click(await within(excludedGroup()!).findByRole("button", { name: /Pérez/ }));
    await user.click(screen.getByRole("button", { name: "Crear regla" }));
    await waitFor(() => expect(workforceApiService.createDoubleHourRule).toHaveBeenCalledWith(expect.objectContaining({ kind: "FERIADO", employeeIds: [], excludedEmployeeIds: ["emp-1"] })));
    // El formulario queda limpio para la regla siguiente.
    await user.selectOptions(classificationSelect(), "FERIADO");
    expect(within(excludedGroup()!).getByText("No hay empleados seleccionados.")).toBeInTheDocument();
  });

  it("editar precarga a los excluidos sin mezclarlos con «Limitar a empleados específicos»; quitar uno y guardar manda el resto", async () => {
    vi.mocked(workforceApiService.doubleHourRules).mockResolvedValue([existingRule({ kind: "FERIADO", employees: [{ employee: person("emp-3", "Sosa") }], excludedEmployees: [{ employee: person("emp-1", "Pérez") }, { employee: person("emp-2", "Gómez") }] })]);
    const user = userEvent.setup();
    renderPage();
    expect(await screen.findByText("1 persona(s) · 2 no participan")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Editar Domingo" }));
    expect(within(excludedGroup()!).queryByRole("button", { name: /Quitar .*Sosa/ })).toBeNull();
    await user.click(within(excludedGroup()!).getByRole("button", { name: /Quitar .*Pérez/ }));
    await user.click(screen.getByRole("button", { name: "Guardar cambios" }));
    await waitFor(() => expect(workforceApiService.updateDoubleHourRule).toHaveBeenCalledWith("rule-1", expect.objectContaining({ employeeIds: ["emp-3"], excludedEmployeeIds: ["emp-2"] })));
  });

  it("cambiar la clasificación avisa que se quitan y manda la lista vacía; activar o inactivar no la toca", async () => {
    vi.mocked(workforceApiService.doubleHourRules).mockResolvedValue([existingRule({ kind: "FERIADO", excludedEmployees: [{ employee: person("emp-1", "Pérez") }] })]);
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "Inactivar Domingo" }));
    await waitFor(() => expect(workforceApiService.updateDoubleHourRule).toHaveBeenCalledWith("rule-1", { status: "INACTIVO" }));
    await user.click(await screen.findByRole("button", { name: "Editar Domingo" }));
    await user.selectOptions(classificationSelect(), "DOMINGO");
    expect(screen.getByText(/Sólo un feriado puede tener empleados que no participan/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Guardar cambios" }));
    await waitFor(() => expect(workforceApiService.updateDoubleHourRule).toHaveBeenLastCalledWith("rule-1", expect.objectContaining({ kind: "DOMINGO", excludedEmployeeIds: [] })));
  });
});
