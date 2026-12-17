import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../services/api/apiClient";
import { assignedHourConceptApiService, type AssignedHoursRow } from "../services/api/assignedHourConceptApiService";
import { timeEntryApiService } from "../services/api/timeEntryApiService";
import { HoursPage } from "./HoursPage";

const mockUseAuth = vi.fn();
vi.mock("../context/AuthContext", () => ({ useAuth: () => mockUseAuth() }));
vi.mock("../services/api/assignedHourConceptApiService", () => ({ assignedHourConceptApiService: { list: vi.fn(), getGrid: vi.fn(), save: vi.fn(), revoke: vi.fn() } }));
vi.mock("../services/api/orgStructureApiService", () => ({ orgStructureApiService: { getCatalog: vi.fn().mockResolvedValue({ costCenters: [] }) } }));
vi.mock("../services/api/manualHoursConflictApiService", () => ({ manualHoursConflictApiService: { list: vi.fn().mockResolvedValue([]) } }));
vi.mock("../services/api/timeEntryApiService", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/api/timeEntryApiService")>();
  return { ...actual, timeEntryApiService: { ...actual.timeEntryApiService, getSummary: vi.fn(), getPeriodEmployees: vi.fn() } };
});

const service = vi.mocked(assignedHourConceptApiService);
const guard = { id: "c1", name: "Guardia pasiva", loadMode: "MANUAL", workTreatment: "ADDITIVE_TO_WORKED_TOTAL" } as const;
const transport = { id: "c2", name: "Transporte", loadMode: "BOTH", workTreatment: "WITHIN_BASE" } as const;
const row = (overrides: Partial<AssignedHoursRow> = {}): AssignedHoursRow => ({
  employee: { id: "e1", legajo: "30", firstName: "Ana", lastName: "Gomez" },
  periodClosed: false, minutesByDay: { 3: 90 }, totalMinutes: 90, manualMinutesByDay: { 3: 90 }, automaticMinutesByDay: {}, accumulatedMinutesByDay: {}, editRevisionByDay: { 3: "rev-3", 4: "rev-4" },
  ...overrides,
});
const grid = (items: AssignedHoursRow[], concept: typeof guard | typeof transport = guard, period = "2026-12") =>
  ({ concept, period, items, meta: { total: items.length, page: 1, pageSize: 25, hasMore: false } });

function open(role: string, path = "/horas?period=2026-12&vista=conceptos") {
  mockUseAuth.mockReturnValue({ user: { id: "u1", name: "Test", role, status: "Activo" } });
  return render(<MemoryRouter initialEntries={[path]}><HoursPage /></MemoryRouter>);
}
const N2 = "Nivel 2 - Supervisión / Gestión";

beforeEach(() => {
  vi.clearAllMocks();
  service.list.mockResolvedValue([guard, transport]);
  service.getGrid.mockImplementation(async (conceptId, filters) => grid([row()], conceptId === "c2" ? transport : guard, filters.period));
  service.save.mockResolvedValue(undefined);
  service.revoke.mockResolvedValue(undefined);
  vi.mocked(timeEntryApiService.getSummary).mockResolvedValue({ activeEmployees: 0, employeesWithEntries: 0, pendingEmployees: 0, countableHours: 0, coveredHours: 0, computableHours: 0, coverage: 0 } as never);
  vi.mocked(timeEntryApiService.getPeriodEmployees).mockResolvedValue({ items: [], meta: { total: 0, page: 1, pageSize: 25, hasMore: false } });
});

describe("Carga de horas: pestaña Conceptos asignados", () => {
  it("RRHH no la ve ni consulta asignaciones, aunque la dirección la pida", async () => {
    open("Nivel 1 - RRHH");
    await screen.findByText("Personas habilitadas para carga");
    expect(service.list).not.toHaveBeenCalled();
    expect(screen.queryByRole("tab")).toBeNull();
  });

  it("sin asignaciones, o si no se pueden consultar, la pantalla es la habitual", async () => {
    service.list.mockResolvedValueOnce([]);
    const first = open(N2);
    await screen.findByText("Personas habilitadas para carga");
    expect(screen.queryByRole("tab")).toBeNull();
    first.unmount();
    service.list.mockRejectedValueOnce(new Error("red"));
    open(N2);
    await screen.findByText("Personas habilitadas para carga");
    expect(screen.queryByRole("tab")).toBeNull();
  });

  it("abre en Mis empleados, cambia de pestaña y no pide la grilla habitual dentro de la otra", async () => {
    open(N2, "/horas?period=2026-12");
    await userEvent.click(await screen.findByRole("tab", { name: "Conceptos asignados" }));
    await screen.findByText("Gomez, Ana");
    expect(service.getGrid).toHaveBeenCalledWith("c1", { period: "2026-12", search: "", page: 1, take: 25, sort: null });
    expect(screen.queryByText("Personas habilitadas para carga")).toBeNull();
    expect(screen.queryByRole("button", { name: "Gestionar francos" })).toBeNull();
    const before = vi.mocked(timeEntryApiService.getPeriodEmployees).mock.calls.length;
    await userEvent.selectOptions(screen.getByLabelText("Concepto"), "c2");
    await waitFor(() => expect(service.getGrid).toHaveBeenLastCalledWith("c2", expect.objectContaining({ period: "2026-12" })));
    expect(timeEntryApiService.getPeriodEmployees).toHaveBeenCalledTimes(before);
  });

  it("guarda contra la revisión vista y vuelve a pedir la grilla", async () => {
    open("Nivel 3 - Administrativo de Carga Horaria");
    await userEvent.click(await screen.findByRole("button", { name: "Gomez, Ana, día 4: agregar horas" }));
    const dialog = within(screen.getByRole("dialog"));
    expect(dialog.getByText("Gomez, Ana · Legajo 30")).toBeInTheDocument();
    await userEvent.type(dialog.getByLabelText("Cantidad de horas"), "02:30");
    await userEvent.click(dialog.getByRole("button", { name: "Guardar carga" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(service.save).toHaveBeenCalledWith("c1", "e1", { date: "2026-12-04", minutes: 150, observation: null, expectedRevision: "rev-4" });
    await waitFor(() => expect(service.getGrid).toHaveBeenCalledTimes(2));
  });

  it("quita la carga existente", async () => {
    open(N2);
    await userEvent.click(await screen.findByRole("button", { name: "Gomez, Ana, día 3: 1 h 30 min" }));
    await userEvent.click(screen.getByRole("button", { name: "Quitar carga" }));
    await waitFor(() => expect(service.revoke).toHaveBeenCalledWith("c1", "e1", { date: "2026-12-03", observation: null, expectedRevision: "rev-3" }));
  });

  it("muestra el rechazo tal como lo redacta el backend y deja corregir", async () => {
    service.save.mockRejectedValueOnce(new ApiError("No se puede guardar esa cantidad de horas para este día. Verificala o consultá con RRHH.", "ASSIGNED_HOURS_NOT_ALLOWED", 409));
    open(N2);
    await userEvent.click(await screen.findByRole("button", { name: "Gomez, Ana, día 3: 1 h 30 min" }));
    await userEvent.click(screen.getByRole("button", { name: "Guardar carga" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("No se puede guardar esa cantidad de horas para este día. Verificala o consultá con RRHH.");
    expect(screen.getByRole("button", { name: "Guardar carga" })).toBeEnabled();
  });

  it("si otro cambió la celda, obliga a reabrir en vez de pisarla", async () => {
    service.save.mockRejectedValueOnce(new ApiError("cambió", "MANUAL_BREAKDOWN_STALE", 409));
    open(N2);
    await userEvent.click(await screen.findByRole("button", { name: "Gomez, Ana, día 3: 1 h 30 min" }));
    await userEvent.click(screen.getByRole("button", { name: "Guardar carga" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Los datos del día cambiaron mientras editabas");
    expect(screen.getByRole("button", { name: "Guardar carga" })).toBeDisabled();
    await waitFor(() => expect(service.getGrid).toHaveBeenCalledTimes(2));
  });

  it("si le revocan el concepto con una celda abierta, cierra el editor y no lo reabre en el otro concepto asignado", async () => {
    let revoked = false;
    service.getGrid.mockImplementation(async (conceptId, filters) => {
      if (conceptId === "c1" && revoked) throw new ApiError("no asignada", "ASSIGNED_HOURS_NOT_FOUND", 404);
      return grid([row()], conceptId === "c2" ? transport : guard, filters.period);
    });
    service.save.mockImplementationOnce(async () => {
      revoked = true;
      service.list.mockResolvedValue([transport]);
      throw new ApiError("no asignada", "ASSIGNED_HOURS_NOT_FOUND", 404);
    });
    open(N2);
    await userEvent.click(await screen.findByRole("button", { name: "Gomez, Ana, día 4: agregar horas" }));
    await userEvent.type(within(screen.getByRole("dialog")).getByLabelText("Cantidad de horas"), "02:30");
    await userEvent.click(screen.getByRole("button", { name: "Guardar carga" }));

    expect(await screen.findByText("Ya no tenés autorización para cargar horas en este concepto.")).toBeInTheDocument();
    // Pasó solo al otro concepto asignado, que también incluye a Ana.
    await waitFor(() => expect(service.getGrid).toHaveBeenLastCalledWith("c2", expect.anything()));
    expect(await screen.findByRole("button", { name: "Gomez, Ana, día 4: agregar horas" })).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("combobox", { name: "Concepto" })).toHaveValue("c2");
    expect(service.save).toHaveBeenCalledTimes(1);
    expect(service.save).toHaveBeenCalledWith("c1", "e1", expect.objectContaining({ date: "2026-12-04", minutes: 150 }));
  });

  it("cambiar de concepto con una celda abierta la cierra y no se reabre al volver", async () => {
    open(N2);
    await userEvent.click(await screen.findByRole("button", { name: "Gomez, Ana, día 4: agregar horas" }));
    await userEvent.type(within(screen.getByRole("dialog")).getByLabelText("Cantidad de horas"), "02:30");
    // El editor es modal: el cambio llega como lo haría desde la dirección o el padre.
    const select = screen.getByRole("combobox", { name: "Concepto", hidden: true });
    fireEvent.change(select, { target: { value: "c2" } });
    await waitFor(() => expect(service.getGrid).toHaveBeenLastCalledWith("c2", expect.anything()));
    await screen.findByRole("button", { name: "Gomez, Ana, día 4: agregar horas" });
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.change(screen.getByRole("combobox", { name: "Concepto" }), { target: { value: "c1" } });
    await waitFor(() => expect(service.getGrid).toHaveBeenLastCalledWith("c1", expect.anything()));
    await screen.findByRole("button", { name: "Gomez, Ana, día 4: agregar horas" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(service.save).not.toHaveBeenCalled();
  });

  it("período cerrado: solo lectura", async () => {
    service.getGrid.mockResolvedValue(grid([row({ periodClosed: true })]));
    open(N2);
    await screen.findByText("Legajo 30 · Período cerrado");
    expect(screen.queryByRole("button", { name: /Gomez, Ana, día/ })).toBeNull();
  });

  it("si le revocan todo mientras la usa, vuelve a la pantalla habitual", async () => {
    service.getGrid.mockRejectedValue(new ApiError("no asignada", "ASSIGNED_HOURS_NOT_FOUND", 404));
    service.list.mockResolvedValueOnce([guard]).mockResolvedValue([]);
    open(N2);
    await screen.findByText("Personas habilitadas para carga");
    expect(screen.queryByRole("tab")).toBeNull();
  });
});
