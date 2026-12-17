import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { confirmAction } from "../../services/appDialog";
import { ApiError } from "../../services/api/apiClient";
import { hourConceptApiService } from "../../services/api/hourConceptApiService";
import { hourConceptResponsibleApiService, type HourConceptResponsible, type HourConceptResponsibleDetail } from "../../services/api/hourConceptResponsibleApiService";
import type { HourConcept } from "../../types/hourConcept.types";
import { HourConceptResponsiblesPanel } from "./HourConceptResponsiblesPanel";

vi.mock("../../services/appDialog", () => ({ confirmAction: vi.fn() }));
vi.mock("../../services/api/hourConceptResponsibleApiService", () => ({ hourConceptResponsibleApiService: { list: vi.fn(), get: vi.fn(), searchCandidates: vi.fn(), save: vi.fn(), revoke: vi.fn() } }));
vi.mock("../../services/api/hourConceptApiService", () => ({ hourConceptApiService: { getHourConceptEmployees: vi.fn() } }));

const service = vi.mocked(hourConceptResponsibleApiService);
const concept = { id: "c1", code: "HOR-1", name: "Guardia", kind: "GUARDIA", status: "ACTIVO", loadMode: "MANUAL", systemRole: null, workTreatment: "ADDITIVE_TO_WORKED_TOTAL", createdAt: "", updatedAt: "" } as HourConcept;
const assigned: HourConceptResponsible = {
  user: { id: "u2", name: "Beto Nivel Dos", email: "beto@x.test", role: "Nivel 2 - Supervisión / Gestión", status: "ACTIVO" },
  coversAllEmployees: false, employeeCount: 1, updatedAt: "2026-12-16T10:00:00.000Z",
};
// La versión del detalle es más nueva que la del listado: se guarda con la del detalle.
const detail: HourConceptResponsibleDetail = { ...assigned, updatedAt: "2026-12-16T10:05:00.000Z", employees: [{ id: "e1", legajo: "30", firstName: "Ana", lastName: "Gomez", status: "ACTIVO" }] };
const caro = { id: "u3", name: "Caro Nivel Tres", email: "caro@x.test", role: "Nivel 3 - Administrativo de Carga Horaria" as const };
const meta = (total: number, page = 1) => ({ total, page, pageSize: 20, hasMore: page * 20 < total });
const STALE_MESSAGE = "Esta asignación fue modificada mientras la estabas editando. Volvé a abrirla para consultar los datos actualizados.";
const openEditor = async () => {
  await userEvent.click(await screen.findByRole("button", { name: "Editar responsable Beto Nivel Dos" }));
  return within(screen.getByRole("dialog"));
};

beforeEach(() => {
  vi.clearAllMocks();
  service.list.mockResolvedValue({ items: [assigned], meta: meta(1) });
  service.get.mockResolvedValue(detail);
  service.searchCandidates.mockResolvedValue({ items: [caro], meta: meta(1) });
  service.save.mockResolvedValue(undefined);
  service.revoke.mockResolvedValue(undefined);
  vi.mocked(hourConceptApiService.getHourConceptEmployees).mockResolvedValue({
    items: [{ employeeId: "e2", employee: { id: "e2", legajo: "31", cuil: "20-1-1", firstName: "Luis", lastName: "Perez", status: "ACTIVO", sector: null, costCenter: null, companies: [] } }],
    meta: { total: 1, page: 1, pageSize: 20, hasMore: false },
  });
});

describe("Responsables de carga", () => {
  it("agrega: usuario elegido entre los candidatos del servidor, alcance explícito y empleados habilitados", async () => {
    render(<HourConceptResponsiblesPanel concept={concept} />);
    await screen.findByText(/Beto Nivel Dos/);
    await userEvent.click(screen.getByRole("button", { name: "Agregar responsable" }));
    const dialog = within(screen.getByRole("dialog"));
    await userEvent.click(await dialog.findByRole("button", { name: /Caro Nivel Tres.*Nivel 3 · caro@x.test/ }));
    expect(service.searchCandidates).toHaveBeenCalledWith("c1", { search: undefined, page: 1, take: 20 });
    await userEvent.click(dialog.getByRole("button", { name: "Guardar" }));
    expect(dialog.getByRole("alert")).toHaveTextContent("Elegí para qué empleados");
    await userEvent.click(dialog.getByRole("radio", { name: /Empleados específicos/ }));
    await userEvent.click(await dialog.findByRole("button", { name: /Perez, Luis/ }));
    expect(hourConceptApiService.getHourConceptEmployees).toHaveBeenCalledWith("c1", expect.objectContaining({ status: "ACTIVO" }));
    await userEvent.click(dialog.getByRole("button", { name: "Guardar" }));
    expect(service.save).toHaveBeenCalledWith("c1", "u3", { coversAllEmployees: false, employeeIds: ["e2"], expectedUpdatedAt: null });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(service.list).toHaveBeenCalledTimes(2);
  });

  it("pagina en el servidor, muestra el resumen y vuelve atrás si la página queda vacía", async () => {
    service.list.mockImplementation(async (_id, { page }) => (page === 1 ? { items: [assigned], meta: meta(21) } : { items: [{ ...assigned, user: { ...assigned.user, id: "u9", name: "Zoe" }, employeeCount: 3 }], meta: meta(21, 2) }));
    vi.mocked(confirmAction).mockResolvedValue(true);
    render(<HourConceptResponsiblesPanel concept={concept} />);
    expect(await screen.findByText("1 empleado específico")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /siguiente/i }));
    expect(await screen.findByText("3 empleados específicos")).toBeInTheDocument();
    expect(service.list).toHaveBeenLastCalledWith("c1", { page: 2, take: 20 });
    expect(service.get).not.toHaveBeenCalled();
    service.list.mockImplementation(async (_id, { page }) => (page === 1 ? { items: [assigned], meta: meta(20) } : { items: [], meta: meta(20, 2) }));
    await userEvent.click(screen.getByRole("button", { name: "Quitar responsable Zoe" }));
    expect(await screen.findByText("1 empleado específico")).toBeInTheDocument();
    expect(service.list).toHaveBeenLastCalledWith("c1", { page: 1, take: 20 });
  });

  it("conflicto: avisa, actualiza el listado, no deja guardar encima y reabre con la versión vigente", async () => {
    service.save.mockRejectedValueOnce(new ApiError(STALE_MESSAGE, "HOUR_CONCEPT_RESPONSIBLE_STALE", 409));
    render(<HourConceptResponsiblesPanel concept={concept} />);
    let dialog = await openEditor();
    expect(await dialog.findByText(/Gomez, Ana/)).toBeInTheDocument();
    await userEvent.click(dialog.getByRole("radio", { name: /Todos los habilitados/ }));
    service.list.mockResolvedValue({ items: [{ ...assigned, employeeCount: 7 }], meta: meta(1) });
    await userEvent.click(dialog.getByRole("button", { name: "Guardar" }));
    expect(service.save).toHaveBeenCalledWith("c1", "u2", { coversAllEmployees: true, employeeIds: [], expectedUpdatedAt: detail.updatedAt });
    expect((await dialog.findByRole("alert")).textContent).toBe(STALE_MESSAGE);
    expect(dialog.queryByRole("button", { name: "Guardar" })).toBeNull();
    expect(dialog.queryByRole("radio")).toBeNull();
    expect(await screen.findByText("7 empleados específicos")).toBeInTheDocument();
    expect(service.save).toHaveBeenCalledTimes(1);

    await userEvent.click(dialog.getAllByRole("button", { name: "Cerrar" }).at(-1)!);
    service.get.mockResolvedValue({ ...detail, updatedAt: "2026-12-16T11:00:00.000Z", employees: [{ ...detail.employees[0]!, id: "e7", lastName: "Nueva" }] });
    dialog = await openEditor();
    expect(await dialog.findByText(/Nueva, Ana/)).toBeInTheDocument();
    await userEvent.click(dialog.getByRole("button", { name: "Guardar" }));
    expect(service.save).toHaveBeenLastCalledWith("c1", "u2", { coversAllEmployees: false, employeeIds: ["e7"], expectedUpdatedAt: "2026-12-16T11:00:00.000Z" });
  });

  it("si la asignación ya no existe al abrirla, avisa y actualiza; si falla la red, permite reintentar", async () => {
    service.get.mockRejectedValueOnce(new ApiError("x", "HOUR_CONCEPT_RESPONSIBLE_NOT_FOUND", 404)).mockRejectedValueOnce(new Error("red"));
    render(<HourConceptResponsiblesPanel concept={concept} />);
    let dialog = await openEditor();
    expect(await dialog.findByText("Esta asignación ya no existe. Actualizamos el listado.")).toBeInTheDocument();
    expect(dialog.queryByRole("button", { name: /reintentar/i })).toBeNull();
    expect(service.list).toHaveBeenCalledTimes(2);
    await userEvent.keyboard("{Escape}");
    if (screen.queryByRole("dialog")) await userEvent.click(dialog.getByRole("button", { name: /cerrar/i }));
    dialog = await openEditor();
    await userEvent.click(await dialog.findByRole("button", { name: /reintentar/i }));
    expect(await dialog.findByText(/Gomez, Ana/)).toBeInTheDocument();
  });

  it("el buscador de usuarios espera a que se termine de escribir y descarta respuestas viejas", async () => {
    render(<HourConceptResponsiblesPanel concept={concept} />);
    await userEvent.click(await screen.findByRole("button", { name: "Agregar responsable" }));
    const dialog = within(screen.getByRole("dialog"));
    await dialog.findByRole("button", { name: /Caro/ });
    const pending: Record<string, (value: Awaited<ReturnType<typeof service.searchCandidates>>) => void> = {};
    service.searchCandidates.mockImplementation((_id, { search }) => new Promise((resolve) => { pending[search ?? ""] = resolve; }));
    const input = dialog.getByPlaceholderText("Buscar usuario por nombre o email");
    for (const value of ["v", "vi", "vieja"]) fireEvent.change(input, { target: { value } });
    await waitFor(() => expect(pending.vieja).toBeDefined());
    fireEvent.change(input, { target: { value: "nueva" } });
    await waitFor(() => expect(pending.nueva).toBeDefined());
    expect(Object.keys(pending)).toEqual(["vieja", "nueva"]);
    await act(async () => pending.nueva!({ items: [{ ...caro, id: "n", name: "Nueva" }], meta: meta(1) }));
    await act(async () => pending.vieja!({ items: [{ ...caro, id: "v", name: "Vieja" }], meta: meta(1) }));
    expect(dialog.getByRole("button", { name: /Nueva/ })).toBeInTheDocument();
    expect(dialog.queryByRole("button", { name: /Vieja/ })).toBeNull();
  });

  it("carga más usuarios a pedido, sin repetirlos, y una búsqueda nueva no queda trabada", async () => {
    service.searchCandidates.mockImplementation(async (_id, { page }) => (page === 1 ? { items: [caro], meta: meta(21) } : { items: [caro, { ...caro, id: "u5", name: "Dora" }], meta: meta(21, 2) }));
    render(<HourConceptResponsiblesPanel concept={concept} />);
    await userEvent.click(await screen.findByRole("button", { name: "Agregar responsable" }));
    const dialog = within(screen.getByRole("dialog"));
    await userEvent.click(await dialog.findByRole("button", { name: "Cargar más usuarios" }));
    expect(await dialog.findByRole("button", { name: /Dora/ })).toBeInTheDocument();
    expect(dialog.getAllByRole("button", { name: /Caro/ })).toHaveLength(1);

    fireEvent.change(dialog.getByPlaceholderText(/Buscar usuario/), { target: { value: "a" } });
    const more = await waitFor(() => { const button = dialog.getByRole("button", { name: "Cargar más usuarios" }); return button; });
    service.searchCandidates.mockImplementation((_id, { page }) => (page === 2 ? new Promise(() => {}) : Promise.resolve({ items: [caro], meta: meta(21) })));
    await userEvent.click(more);
    fireEvent.change(dialog.getByPlaceholderText(/Buscar usuario/), { target: { value: "ab" } });
    expect(await dialog.findByRole("button", { name: "Cargar más usuarios" })).toBeEnabled();
  });

  it("quita sólo después de confirmar", async () => {
    vi.mocked(confirmAction).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    render(<HourConceptResponsiblesPanel concept={concept} />);
    const remove = await screen.findByRole("button", { name: "Quitar responsable Beto Nivel Dos" });
    await userEvent.click(remove);
    expect(service.revoke).not.toHaveBeenCalled();
    await userEvent.click(remove);
    await waitFor(() => expect(service.revoke).toHaveBeenCalledWith("c1", "u2"));
  });

  it("advierte la posible deducción de horas base sólo en conceptos dentro de la jornada", async () => {
    const { rerender } = render(<HourConceptResponsiblesPanel concept={concept} />);
    await userEvent.click(await screen.findByRole("button", { name: "Agregar responsable" }));
    expect(screen.queryByText("Este concepto está dentro de la jornada")).toBeNull();
    rerender(<HourConceptResponsiblesPanel concept={{ ...concept, workTreatment: "WITHIN_BASE" }} />);
    expect(screen.getByText("Este concepto está dentro de la jornada")).toBeInTheDocument();
  });

  it("un concepto automático no admite altas, pero deja quitar lo existente", async () => {
    render(<HourConceptResponsiblesPanel concept={{ ...concept, loadMode: "AUTOMATIC" }} />);
    await screen.findByRole("button", { name: "Quitar responsable Beto Nivel Dos" });
    expect(screen.queryByRole("button", { name: "Agregar responsable" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Editar responsable/ })).toBeNull();
  });
});
