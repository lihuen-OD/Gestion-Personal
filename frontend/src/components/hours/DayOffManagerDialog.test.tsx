import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { ApiError } from "../../services/api/apiClient";
import { employeeDayOffApiService, type DayOffCandidate } from "../../services/api/employeeDayOffApiService";
import { workforceApiService } from "../../services/api/workforceApiService";
import { DayOffManagerDialog } from "./DayOffManagerDialog";

vi.mock("../../services/api/employeeDayOffApiService", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../services/api/employeeDayOffApiService")>();
  return { ...actual, employeeDayOffApiService: { getByDate: vi.fn(), save: vi.fn(), transfer: vi.fn() } };
});
vi.mock("../../services/api/workforceApiService", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../services/api/workforceApiService")>();
  return { ...actual, workforceApiService: { shiftTemplates: vi.fn() } };
});

const SHIFTS = { planKind: "SHIFTS", blocks: [{ shiftTemplateId: "t-0715", code: "M", startTime: "07:00", endTime: "15:00" }] };
const REST = { planKind: "REST", blocks: [] };

const candidate = (id: string, legajo: string, lastName: string, overrides: Partial<DayOffCandidate> = {}): DayOffCandidate => ({
  employee: { id, legajo, firstName: "Ana", lastName },
  dayOff: false,
  effectiveRest: overrides.rotation?.planKind === "REST",
  dayOffSource: null,
  exception: null,
  rotation: null,
  holidayWork: false,
  periodLocked: false,
  ...overrides,
});

const exception = (kind: "DAY_OFF" | "WORKDAY", extra: Partial<NonNullable<DayOffCandidate["exception"]>> = {}) => ({ id: `x-${kind}`, status: "ACTIVO" as const, kind, notes: null, transferId: null, blocks: [], ...extra });

const people = [
  candidate("e1", "10", "Pérez", { rotation: SHIFTS }),
  candidate("e2", "20", "Gómez", { dayOff: true, dayOffSource: "INDIVIDUAL", exception: exception("DAY_OFF", { notes: "Compensatorio" }) }),
  candidate("e3", "30", "Ruiz", { dayOff: true, dayOffSource: "ROTATION", rotation: REST }),
  candidate("e4", "40", "Sosa", { holidayWork: true }),
  candidate("e5", "50", "Vera", { periodLocked: true }),
  candidate("e6", "60", "Luna", { rotation: REST, exception: exception("WORKDAY", { blocks: [{ blockIndex: 0, shiftTemplate: { id: "t-0715", code: "M", name: "Mañana", startTime: "07:00", endTime: "15:00" } }] }) }),
  candidate("e7", "70", "Díaz", { dayOff: true, dayOffSource: "MANUAL", exception: exception("DAY_OFF") }),
];

const summary = { changed: 1, unchanged: 0, activityAlerts: 0, resolvedActivityAlerts: 0, resolvedInactivityIncidents: 0 };

function renderDialog(props: Partial<Parameters<typeof DayOffManagerDialog>[0]> = {}) {
  const onSaved = vi.fn();
  const close = vi.fn();
  render(<DayOffManagerDialog initialDate="2026-11-05" close={close} onSaved={onSaved} {...props} />);
  return { onSaved, close };
}

const rowOf = async (lastName: string) => (await screen.findByText(`${lastName}, Ana`)).closest("tr")!;
const checkboxOf = async (lastName: string) => within(await rowOf(lastName)).getByRole("checkbox");

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(employeeDayOffApiService.getByDate).mockResolvedValue({ items: people, meta: { total: people.length, page: 1, pageSize: 50, hasMore: false } });
  vi.mocked(employeeDayOffApiService.save).mockResolvedValue({ date: "2026-11-05", summary });
  vi.mocked(employeeDayOffApiService.transfer).mockResolvedValue({ transferId: "tr-1", summary: { ...summary, changed: 2 } });
  vi.mocked(workforceApiService.shiftTemplates).mockResolvedValue([
    { id: "t-0715", code: "M", name: "Mañana", startTime: "07:00", endTime: "15:00", status: "ACTIVO" },
    { id: "t-1523", code: "T", name: "Tarde", startTime: "15:00", endTime: "23:00", status: "ACTIVO" },
    { id: "t-old", code: "X", name: "Vieja", startTime: "01:00", endTime: "02:00", status: "INACTIVO" },
  ] as never);
});

describe("DayOffManagerDialog — Gestionar francos (EMPLOYEE_DAY_OFF.md §20)", () => {
  it("muestra el origen de cada franco, el horario de quien trabaja en su descanso y lo que dice la rotación", async () => {
    renderDialog();

    expect(employeeDayOffApiService.getByDate).toHaveBeenCalledWith({ date: "2026-11-05", search: "", page: 1, take: 50 });
    expect(within(await rowOf("Gómez")).getByText("Franco individual")).toBeInTheDocument();
    expect(within(await rowOf("Gómez")).getByText("Compensatorio")).toBeInTheDocument();
    expect(within(await rowOf("Ruiz")).getByText("Franco de rotación")).toBeInTheDocument();
    expect(within(await rowOf("Díaz")).getByText("Franco histórico")).toBeInTheDocument();
    expect(within(await rowOf("Luna")).getByText("Trabaja: 07:00–15:00")).toBeInTheDocument();
    expect(within(await rowOf("Pérez")).getByText("Sin franco")).toBeInTheDocument();
    expect(within(await rowOf("Pérez")).getByText("Rotación: 07:00–15:00")).toBeInTheDocument();
    expect(within(await rowOf("Sosa")).getByText("Convocado al feriado")).toBeInTheDocument();
  });

  it("asigna franco a varias personas con la observación (también a quien trabaja en su descanso: lo restituye) y avisa a la grilla", async () => {
    const { onSaved } = renderDialog();

    fireEvent.click(await checkboxOf("Pérez"));
    fireEvent.click(await checkboxOf("Luna"));
    fireEvent.click(await checkboxOf("Gómez")); // ya tiene franco: no se vuelve a asignar
    fireEvent.change(screen.getByPlaceholderText(/franco compensatorio/), { target: { value: "Pedido del encargado" } });
    fireEvent.click(screen.getByRole("button", { name: "Asignar franco (2)" }));

    await waitFor(() => expect(employeeDayOffApiService.save).toHaveBeenCalledWith({
      date: "2026-11-05",
      employees: [
        { employeeId: "e1", dayOff: true, notes: "Pedido del encargado" },
        { employeeId: "e6", dayOff: true, notes: "Pedido del encargado" },
      ],
    }));
    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(await screen.findByText(/Franco asignado a 1 persona para el 05\/11\/2026\./)).toBeInTheDocument();
    await waitFor(() => expect(employeeDayOffApiService.getByDate).toHaveBeenCalledTimes(2));
  });

  it("quitar un franco de rotación permite elegir varios turnos (sólo plantillas activas); al resto se le quita sin horario", async () => {
    renderDialog();

    fireEvent.click(await checkboxOf("Ruiz"));
    fireEvent.click(await checkboxOf("Gómez"));
    expect(screen.getByText("Horario del día sin franco")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Agregar turno" }));
    fireEvent.click(screen.getByRole("button", { name: "Agregar turno" }));
    // Un turno sin elegir bloquea el guardado.
    expect(screen.getByRole("button", { name: "Quitar franco (2)" })).toBeDisabled();
    await waitFor(() => expect(within(screen.getByLabelText("Turno 1")).queryByText("X · 01:00–02:00")).toBeNull());
    fireEvent.change(screen.getByLabelText("Turno 1"), { target: { value: "t-0715" } });
    fireEvent.change(screen.getByLabelText("Turno 2"), { target: { value: "t-1523" } });
    fireEvent.click(screen.getByRole("button", { name: "Quitar franco (2)" }));

    await waitFor(() => expect(employeeDayOffApiService.save).toHaveBeenCalledWith({
      date: "2026-11-05",
      employees: [
        { employeeId: "e3", dayOff: false, blocks: [{ shiftTemplateId: "t-0715" }, { shiftTemplateId: "t-1523" }], notes: undefined },
        { employeeId: "e2", dayOff: false, blocks: [], notes: undefined },
      ],
    }));
  });

  it("quitar sin turnos: trabaja sin horario programado", async () => {
    renderDialog();
    fireEvent.click(await checkboxOf("Ruiz"));
    fireEvent.click(screen.getByRole("button", { name: "Quitar franco (1)" }));
    await waitFor(() => expect(employeeDayOffApiService.save).toHaveBeenCalledWith({ date: "2026-11-05", employees: [{ employeeId: "e3", dayOff: false, blocks: [], notes: undefined }] }));
  });

  it("corrige el horario de quien ya trabaja en su descanso y guarda la observación escrita (Codex P2)", async () => {
    renderDialog();
    fireEvent.click(await checkboxOf("Luna"));
    // Codex P2 (2.ª): el editor arranca con el horario vigente; se reemplaza el turno.
    expect(await screen.findByLabelText("Turno 1", { selector: "select" })).toHaveValue("t-0715");
    fireEvent.change(screen.getByLabelText("Turno 1", { selector: "select" }), { target: { value: "t-1523" } });
    fireEvent.change(screen.getByPlaceholderText(/franco compensatorio/), { target: { value: "Cubre la tarde" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar horario (1)" }));
    await waitFor(() => expect(employeeDayOffApiService.save).toHaveBeenCalledWith({ date: "2026-11-05", employees: [{ employeeId: "e6", dayOff: false, blocks: [{ shiftTemplateId: "t-1523" }], notes: "Cubre la tarde" }] }));
  });

  it("Codex 2.ª P2 — guardar sólo la observación conserva el horario; vaciarlo exige confirmarlo", async () => {
    renderDialog();
    fireEvent.click(await checkboxOf("Luna"));
    await screen.findByLabelText("Turno 1", { selector: "select" });
    fireEvent.change(screen.getByPlaceholderText(/franco compensatorio/), { target: { value: "Sólo nota" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar horario (1)" }));
    await waitFor(() => expect(employeeDayOffApiService.save).toHaveBeenCalledWith({ date: "2026-11-05", employees: [{ employeeId: "e6", dayOff: false, blocks: [{ shiftTemplateId: "t-0715" }], notes: "Sólo nota" }] }));

    vi.mocked(employeeDayOffApiService.save).mockClear();
    fireEvent.click(await checkboxOf("Luna"));
    fireEvent.click(await screen.findByRole("button", { name: "Quitar turno 1" }));
    expect(screen.getByRole("button", { name: "Guardar horario (1)" })).toBeDisabled();
    fireEvent.click(screen.getByLabelText("Quitar el horario programado vigente (queda sin horario)"));
    fireEvent.click(screen.getByRole("button", { name: "Guardar horario (1)" }));
    await waitFor(() => expect(employeeDayOffApiService.save).toHaveBeenCalledWith({ date: "2026-11-05", employees: [{ employeeId: "e6", dayOff: false, blocks: [], notes: undefined }] }));
  });

  it("Codex 2.ª P1 — el traslado sólo se confirma con el destino cargado; si la consulta falla, lo informa", async () => {
    let release!: (value: Awaited<ReturnType<typeof employeeDayOffApiService.getByDate>>) => void;
    vi.mocked(employeeDayOffApiService.getByDate).mockImplementation((filters) =>
      filters.employeeId
        ? new Promise((resolve) => { release = resolve; })
        : Promise.resolve({ items: people, meta: { total: people.length, page: 1, pageSize: 50, hasMore: false } }),
    );
    renderDialog();
    fireEvent.click(await checkboxOf("Ruiz"));
    fireEvent.click(screen.getByRole("button", { name: "Trasladar franco" }));
    fireEvent.change(screen.getByLabelText("Fecha destino del franco"), { target: { value: "2026-11-09" } });
    expect(screen.getByRole("button", { name: "Confirmar traslado" })).toBeDisabled();
    release({ items: [candidate("e3", "30", "Ruiz", { rotation: SHIFTS })], meta: { total: 1, page: 1, pageSize: 1, hasMore: false } });
    await waitFor(() => expect(screen.getByRole("button", { name: "Confirmar traslado" })).toBeEnabled());

    vi.mocked(employeeDayOffApiService.getByDate).mockImplementation((filters) =>
      filters.employeeId ? Promise.reject(new Error("network")) : Promise.resolve({ items: people, meta: { total: people.length, page: 1, pageSize: 50, hasMore: false } }),
    );
    fireEvent.change(screen.getByLabelText("Fecha destino del franco"), { target: { value: "2026-11-10" } });
    expect(await screen.findByText(/No pudimos consultar esa fecha/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Confirmar traslado" })).toBeDisabled();
  });

  it("Codex 2.ª P2 — cambiar de persona invalida la consulta pendiente del destino", async () => {
    let release!: (value: Awaited<ReturnType<typeof employeeDayOffApiService.getByDate>>) => void;
    vi.mocked(employeeDayOffApiService.getByDate).mockImplementation((filters) =>
      filters.employeeId
        ? new Promise((resolve) => { release = resolve; })
        : Promise.resolve({ items: people, meta: { total: people.length, page: 1, pageSize: 50, hasMore: false } }),
    );
    renderDialog();
    fireEvent.click(await checkboxOf("Ruiz"));
    fireEvent.click(screen.getByRole("button", { name: "Trasladar franco" }));
    fireEvent.change(screen.getByLabelText("Fecha destino del franco"), { target: { value: "2026-11-09" } });
    fireEvent.click(await checkboxOf("Ruiz"));
    fireEvent.click(await checkboxOf("Gómez"));
    release({ items: [candidate("e3", "30", "Ruiz", { rotation: SHIFTS })], meta: { total: 1, page: 1, pageSize: 1, hasMore: false } });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByLabelText("Fecha destino del franco")).toBeNull();
    expect(screen.queryByLabelText("Turno 1", { selector: "select" })).toBeNull();
    expect(screen.getByRole("button", { name: "Trasladar franco" })).toBeEnabled();
  });

  it("Codex 2.ª P2 — la selección se limita a 500 personas por guardado", async () => {
    const many = Array.from({ length: 501 }, (_, index) => candidate(`m${index}`, String(1000 + index), `Persona${index}`));
    vi.mocked(employeeDayOffApiService.getByDate).mockResolvedValue({ items: many, meta: { total: many.length, page: 1, pageSize: 501, hasMore: false } });
    renderDialog();
    await screen.findByText("Persona0, Ana");
    fireEvent.click(screen.getByLabelText("Seleccionar todas las personas visibles"));
    expect(screen.getByText("500 personas seleccionadas")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("Podés seleccionar hasta 500 personas por guardado.");
    fireEvent.click(await checkboxOf("Persona500"));
    expect(screen.getByText("500 personas seleccionadas")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Asignar franco (500)" }));
    await waitFor(() => expect(vi.mocked(employeeDayOffApiService.save).mock.calls[0]![0].employees).toHaveLength(500));
  });

  it("Codex P1 — un Descanso reemplazado por feriado o convocatoria no ofrece horario al quitar el franco", async () => {
    vi.mocked(employeeDayOffApiService.getByDate).mockResolvedValue({ items: [candidate("e8", "80", "Paz", { rotation: REST, effectiveRest: false, dayOff: true, dayOffSource: "INDIVIDUAL", exception: exception("DAY_OFF") })], meta: { total: 1, page: 1, pageSize: 50, hasMore: false } });
    renderDialog();
    fireEvent.click(await checkboxOf("Paz"));
    expect(screen.queryByText("Horario del día sin franco")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Quitar franco (1)" }));
    await waitFor(() => expect(employeeDayOffApiService.save).toHaveBeenCalledWith({ date: "2026-11-05", employees: [{ employeeId: "e8", dayOff: false, blocks: [], notes: undefined }] }));
  });

  it("Codex P2 — mientras se consulta otra fecha, las filas anteriores no se pueden seleccionar ni guardar", async () => {
    let release!: (value: Awaited<ReturnType<typeof employeeDayOffApiService.getByDate>>) => void;
    renderDialog();
    expect(await checkboxOf("Pérez")).toBeEnabled();
    vi.mocked(employeeDayOffApiService.getByDate).mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    fireEvent.change(screen.getByLabelText("Fecha"), { target: { value: "2026-11-06" } });

    expect(await checkboxOf("Pérez")).toBeDisabled();
    expect(screen.getByRole("button", { name: "Asignar franco" })).toBeDisabled();
    release({ items: people, meta: { total: people.length, page: 1, pageSize: 50, hasMore: false } });
    await waitFor(async () => expect(await checkboxOf("Pérez")).toBeEnabled());
    fireEvent.click(await checkboxOf("Pérez"));
    fireEvent.click(screen.getByRole("button", { name: "Asignar franco (1)" }));
    await waitFor(() => expect(employeeDayOffApiService.save).toHaveBeenCalledWith(expect.objectContaining({ date: "2026-11-06" })));
  });

  it("Codex P2 — traslado: una respuesta vieja del destino no pisa el horario de la fecha vigente", async () => {
    const pending = new Map<string, (value: Awaited<ReturnType<typeof employeeDayOffApiService.getByDate>>) => void>();
    vi.mocked(employeeDayOffApiService.getByDate).mockImplementation((filters) =>
      filters.employeeId ? new Promise((resolve) => { pending.set(filters.date, resolve); }) : Promise.resolve({ items: people, meta: { total: people.length, page: 1, pageSize: 50, hasMore: false } }),
    );
    const destination = (templateId: string) => ({ items: [candidate("e3", "30", "Ruiz", { rotation: { planKind: "SHIFTS", blocks: [{ shiftTemplateId: templateId, code: "X", startTime: "00:00", endTime: "08:00" }] } })], meta: { total: 1, page: 1, pageSize: 1, hasMore: false } });
    renderDialog();
    fireEvent.click(await checkboxOf("Ruiz"));
    fireEvent.click(screen.getByRole("button", { name: "Trasladar franco" }));
    fireEvent.change(screen.getByLabelText("Fecha destino del franco"), { target: { value: "2026-11-09" } });
    fireEvent.change(screen.getByLabelText("Fecha destino del franco"), { target: { value: "2026-11-10" } });
    await waitFor(() => expect(pending.size).toBe(2));

    pending.get("2026-11-10")!(destination("t-1523"));
    await waitFor(() => expect(screen.getByLabelText("Turno 1", { selector: "select" })).toHaveValue("t-1523"));
    pending.get("2026-11-09")!(destination("t-0715"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.getByLabelText("Turno 1", { selector: "select" })).toHaveValue("t-1523");
    expect(screen.getByLabelText("Fecha destino del franco")).toHaveValue("2026-11-10");
  });

  it("traslado: sólo con una persona con franco; sugiere el horario de la rotación del destino y confirma de una vez", async () => {
    vi.mocked(employeeDayOffApiService.getByDate).mockImplementation(async (filters) =>
      filters.employeeId
        ? { items: [candidate("e3", "30", "Ruiz", { rotation: SHIFTS })], meta: { total: 1, page: 1, pageSize: 1, hasMore: false } }
        : { items: people, meta: { total: people.length, page: 1, pageSize: 50, hasMore: false } },
    );
    const { onSaved } = renderDialog();

    expect(screen.getByRole("button", { name: "Trasladar franco" })).toBeDisabled();
    fireEvent.click(await checkboxOf("Ruiz"));
    fireEvent.click(await checkboxOf("Gómez"));
    expect(screen.getByRole("button", { name: "Trasladar franco" })).toBeDisabled();
    fireEvent.click(await checkboxOf("Gómez"));
    fireEvent.click(screen.getByRole("button", { name: "Trasladar franco" }));

    fireEvent.change(screen.getByLabelText("Fecha destino del franco"), { target: { value: "2026-11-09" } });
    await waitFor(() => expect(employeeDayOffApiService.getByDate).toHaveBeenCalledWith({ date: "2026-11-09", employeeId: "e3", take: 1 }));
    await waitFor(() => expect(screen.getByLabelText("Turno 1")).toHaveValue("t-0715"));
    fireEvent.click(screen.getByRole("button", { name: "Confirmar traslado" }));

    await waitFor(() => expect(employeeDayOffApiService.transfer).toHaveBeenCalledWith({ employeeId: "e3", fromDate: "2026-11-05", toDate: "2026-11-09", blocks: [{ shiftTemplateId: "t-0715" }], notes: null }));
    expect(await screen.findByText("Franco de Ruiz, Ana trasladado del 05/11/2026 al 09/11/2026.")).toBeInTheDocument();
    expect(onSaved).toHaveBeenCalledTimes(1);
  });

  it("traslado a un día que ya es franco: lo avisa y no deja confirmar", async () => {
    vi.mocked(employeeDayOffApiService.getByDate).mockImplementation(async (filters) =>
      filters.employeeId
        ? { items: [candidate("e2", "20", "Gómez", { dayOff: true, dayOffSource: "ROTATION" })], meta: { total: 1, page: 1, pageSize: 1, hasMore: false } }
        : { items: people, meta: { total: people.length, page: 1, pageSize: 50, hasMore: false } },
    );
    renderDialog();
    fireEvent.click(await checkboxOf("Gómez"));
    fireEvent.click(screen.getByRole("button", { name: "Trasladar franco" }));
    fireEvent.change(screen.getByLabelText("Fecha destino del franco"), { target: { value: "2026-11-07" } });

    expect(await screen.findByText("Ese día ya es franco.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Confirmar traslado" })).toBeDisabled();
    // Un franco individual no deja un descanso: no se elige horario.
    expect(screen.queryByText(/^Horario del/)).toBeNull();
  });

  it("convocado al feriado o período cerrado: no se puede seleccionar", async () => {
    renderDialog();
    expect(await checkboxOf("Sosa")).toBeDisabled();
    expect(await checkboxOf("Vera")).toBeDisabled();
  });

  it("muestra el error del backend dentro del modal y no avisa a la grilla", async () => {
    vi.mocked(employeeDayOffApiService.save).mockRejectedValue(new ApiError("El horario del 05/11/2026 se superpone con otro turno de la persona.", "DAY_OFF_BLOCKS_OVERLAP", 409));
    const { onSaved } = renderDialog();

    fireEvent.click(await checkboxOf("Ruiz"));
    fireEvent.click(screen.getByRole("button", { name: "Quitar franco (1)" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("se superpone con otro turno");
    expect(onSaved).not.toHaveBeenCalled();
  });

  it("estados de carga con error y reintento, y vacío", async () => {
    vi.mocked(employeeDayOffApiService.getByDate).mockRejectedValueOnce(new Error("network"));
    renderDialog();
    fireEvent.click(await screen.findByRole("button", { name: "Reintentar" }));
    expect(await screen.findByText("Pérez, Ana")).toBeInTheDocument();
  });

  it("abierto desde una celda: preselecciona a esa persona una sola vez; cambiar la fecha limpia la selección", async () => {
    renderDialog({ initialSearch: "10", initialSelectedEmployeeId: "e1" });

    await waitFor(() => expect(employeeDayOffApiService.getByDate).toHaveBeenCalledWith(expect.objectContaining({ search: "10" })));
    expect(await checkboxOf("Pérez")).toBeChecked();
    fireEvent.change(screen.getByLabelText("Fecha"), { target: { value: "2026-11-06" } });
    await waitFor(() => expect(employeeDayOffApiService.getByDate).toHaveBeenCalledWith(expect.objectContaining({ date: "2026-11-06" })));
    expect(screen.getByText("Seleccioná una o más personas")).toBeInTheDocument();
  });
});
