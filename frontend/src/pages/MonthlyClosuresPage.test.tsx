import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { MonthlyClosuresPage } from "./MonthlyClosuresPage";
import { employeeApiService } from "../services/api/employeeApiService";
import { workforceApiService, type ClosureBlocker, type ClosureBlockersPreview, type MonthlyClosure, type MonthlyClosuresList } from "../services/api/workforceApiService";
import { ApiError, saveDownloadedFile } from "../services/api/apiClient";

vi.mock("../services/api/employeeApiService", () => ({ employeeApiService: { getAllOptions: vi.fn() } }));
vi.mock("../services/api/workforceApiService", async (importOriginal) => ({ ...(await importOriginal<typeof import("../services/api/workforceApiService")>()), workforceApiService: { closures: vi.fn(), closeClosures: vi.fn(), reopenClosure: vi.fn(), closureBlockers: vi.fn(), exportClosureHours: vi.fn() } }));
vi.mock("../services/api/apiClient", async (importOriginal) => ({ ...(await importOriginal<typeof import("../services/api/apiClient")>()), saveDownloadedFile: vi.fn() }));
const auth = vi.hoisted(() => ({ role: "Nivel 1 - RRHH" }));
vi.mock("../context/AuthContext", () => ({ useAuth: () => ({ user: { id: "user-1", name: "Usuario", role: auth.role } }) }));
vi.mock("../components/hours/MonthlyClosureReviewPanel", () => ({ MonthlyClosureReviewPanel: () => null }));

const employee = { id: "11111111-1111-4111-8111-111111111111", legajo: "100", firstName: "Ana", lastName: "Gómez" };
const other = { id: "22222222-2222-4222-8222-222222222222", legajo: "200", firstName: "Bruno", lastName: "Paz" };

const PERIOD = "2026-10";
const FINGERPRINT = "f".repeat(64);
const listOf = (items: MonthlyClosure[], closedEmployeesFingerprint = FINGERPRINT): MonthlyClosuresList => ({ items, closedEmployeesFingerprint });
const openShift = (owner = employee): ClosureBlocker => ({
  id: `shift:${owner.id}`,
  type: "INCOMPLETE_SHIFT",
  employee: owner,
  date: "2026-10-27",
  title: "Jornada sin salida registrada",
  reason: "La jornada quedó incompleta y sin revisar: sus horas no están cargadas, así que el total del período puede cambiar.",
  action: "Si la persona trabajó, cargá las horas reales del día en Carga de horas; después resolvé la observación de la jornada en Asistencia.",
  resolution: { module: "ATTENDANCE", label: "Ir a observaciones", path: "/asistencia?observationDate=2026-10-27" },
});
const preview = (blockers: ClosureBlocker[]): ClosureBlockersPreview => {
  const groups = new Map<string, ClosureBlocker[]>();
  for (const blocker of blockers) groups.set(blocker.employee.id, [...(groups.get(blocker.employee.id) ?? []), blocker]);
  return { period: PERIOD, employees: [...groups.values()].map((items) => ({ employee: items[0]!.employee, blockers: items })), totals: { employees: groups.size, blockers: blockers.length } };
};

const renderPage = () => render(<MemoryRouter initialEntries={[`/cierres?period=${PERIOD}`]}><MonthlyClosuresPage /></MemoryRouter>);

beforeEach(() => {
  vi.clearAllMocks();
  auth.role = "Nivel 1 - RRHH";
  vi.mocked(employeeApiService.getAllOptions).mockResolvedValue([employee, other] as never);
  vi.mocked(workforceApiService.closures).mockResolvedValue(listOf([]));
  vi.mocked(workforceApiService.closeClosures).mockResolvedValue([]);
  vi.mocked(workforceApiService.closureBlockers).mockResolvedValue(preview([]));
});

describe("MonthlyClosuresPage", () => {
  it("permite cerrar directamente un legajo sin pendientes", async () => {
    renderPage();
    expect(await screen.findByText(/Sin pendientes: los legajos abiertos de octubre de 2026 se pueden cerrar/)).toBeInTheDocument();
    await userEvent.click(screen.getByLabelText("Seleccionar 100"));
    await userEvent.click(screen.getByRole("button", { name: "Cerrar seleccionados" }));
    expect(workforceApiService.closeClosures).toHaveBeenCalledWith(PERIOD, [employee.id]);
    expect(workforceApiService.closureBlockers).toHaveBeenCalledWith(PERIOD);
  });

  it("al consultar el período muestra quién tiene pendientes y el detalle por incidencia, con acceso al módulo", async () => {
    vi.mocked(workforceApiService.closureBlockers).mockResolvedValue(preview([openShift()]));
    renderPage();

    expect(await screen.findByText(/legajo tiene/)).toHaveTextContent("1 legajo tiene 1 pendiente que impide cerrar.");
    const summaryRow = screen.getByText("Jornada incompleta · 1").closest("tr")!;
    expect(within(summaryRow).getByText("Gómez, Ana")).toBeInTheDocument();
    expect(within(summaryRow).getByText("100")).toBeInTheDocument();
    expect(within(summaryRow).getByText("27/10/2026")).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Ver incidencias" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Pendientes de Gómez, Ana")).toBeInTheDocument();
    expect(within(dialog).getByText("Legajo 100 · octubre de 2026")).toBeInTheDocument();
    expect(within(dialog).getByText("Jornada sin salida registrada")).toBeInTheDocument();
    expect(within(dialog).getByText(/sus horas no están cargadas/)).toBeInTheDocument();
    expect(within(dialog).getByText(/cargá las horas reales del día/)).toBeInTheDocument();
    expect(within(dialog).getByRole("link", { name: /Ir a observaciones/ })).toHaveAttribute("href", "/asistencia?observationDate=2026-10-27");
  });

  it("la columna Pendientes distingue listos para cerrar de bloqueados", async () => {
    vi.mocked(workforceApiService.closureBlockers).mockResolvedValue(preview([openShift()]));
    renderPage();
    const anaRow = (await screen.findByLabelText("Seleccionar 100")).closest("tr")!;
    const brunoRow = screen.getByLabelText("Seleccionar 200").closest("tr")!;
    expect(within(anaRow).getByRole("button", { name: /1 pendiente/ })).toBeInTheDocument();
    expect(within(brunoRow).getByText("Listo para cerrar")).toBeInTheDocument();
  });

  it("cerrar varios con alguno bloqueado muestra el resumen agrupado y permite cerrar sólo los listos", async () => {
    vi.mocked(workforceApiService.closureBlockers).mockResolvedValue(preview([openShift(), { ...openShift(), id: "conflict:1", type: "MANUAL_CLOCK_CONFLICT", date: "2026-10-12", title: "Fichada sobre horas cargadas a mano", resolution: { module: "HOURS", label: "Ir a Carga de horas", path: "/horas?period=2026-10" } }]));
    renderPage();
    await userEvent.click(await screen.findByLabelText("Seleccionar abiertos"));
    await userEvent.click(screen.getByRole("button", { name: "Cerrar seleccionados" }));

    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("No se pueden cerrar todos los seleccionados")).toBeInTheDocument();
    expect(within(dialog).getByText("2 pendientes")).toBeInTheDocument();
    expect(within(dialog).getByText("Jornada sin salida registrada")).toBeInTheDocument();
    expect(within(dialog).getByText("Fichada sobre horas cargadas a mano")).toBeInTheDocument();
    expect(workforceApiService.closeClosures).not.toHaveBeenCalled();

    await userEvent.click(within(dialog).getByRole("button", { name: "Cerrar sólo 1 sin pendientes" }));
    expect(workforceApiService.closeClosures).toHaveBeenCalledWith(PERIOD, [other.id]);
  });

  it("si el backend rechaza el cierre por pendientes, vuelve a consultar y los muestra agrupados (sin interpretar el texto)", async () => {
    vi.mocked(workforceApiService.closureBlockers).mockResolvedValueOnce(preview([])).mockResolvedValue(preview([openShift()]));
    vi.mocked(workforceApiService.closeClosures).mockRejectedValueOnce(new ApiError("texto libre", "CLOSURE_HAS_OPERATIONAL_BLOCKERS", 409));
    renderPage();
    await userEvent.click(await screen.findByLabelText("Seleccionar 100"));
    await userEvent.click(screen.getByRole("button", { name: "Cerrar seleccionados" }));

    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Jornada sin salida registrada")).toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: /Cerrar sólo/ })).not.toBeInTheDocument();
    expect(screen.queryByText("texto libre")).not.toBeInTheDocument();
  });

  it("si no se pueden revisar los pendientes muestra el error con reintento y no bloquea la tabla", async () => {
    vi.mocked(workforceApiService.closureBlockers).mockRejectedValueOnce(new Error("red")).mockResolvedValue(preview([]));
    renderPage();
    expect(await screen.findByText("No se pudieron revisar los pendientes")).toBeInTheDocument();
    expect(await screen.findByLabelText("Seleccionar 100")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Reintentar" }));
    await waitFor(() => expect(screen.getByText(/Sin pendientes/)).toBeInTheDocument());
  });

  it("al volver a la pestaña recalcula los pendientes", async () => {
    renderPage();
    await screen.findByText(/Sin pendientes/);
    const calls = vi.mocked(workforceApiService.closureBlockers).mock.calls.length;
    window.dispatchEvent(new Event("focus"));
    await waitFor(() => expect(vi.mocked(workforceApiService.closureBlockers).mock.calls.length).toBe(calls + 1));
  });

  it("muestra el historial exportado sin alterar sus versiones", async () => {
    vi.mocked(workforceApiService.closures).mockResolvedValue(listOf([{ id: "c1", employeeId: employee.id, period: PERIOD, status: "CERRADO", employee, exportHistory: { count: 2, latestVersion: 2, latestExportedAt: "2026-11-27T12:00:00Z" } }]));
    renderPage();
    expect(await screen.findByText("2 · última v2")).toBeInTheDocument();
  });

  it("la columna de exportaciones existente se identifica como Finnegans", async () => {
    renderPage();
    expect(await screen.findByRole("columnheader", { name: "Exportaciones Finnegans" })).toBeInTheDocument();
  });
});

describe("MonthlyClosuresPage — exportación de horas para liquidación", () => {
  const third = { id: "33333333-3333-4333-8333-333333333333", legajo: "300", firstName: "Carla", lastName: "Ruiz" };
  const closedClosure = (owner: typeof employee, id: string) => ({ id, employeeId: owner.id, period: PERIOD, status: "CERRADO" as const, employee: owner });

  it.each(["Nivel 1 - RRHH", "Nivel 2 - Supervisión / Gestión", "Nivel 3 - Administrativo de Carga Horaria"])("%s ve Exportar Excel, selecciona cerrados y exporta los legajos de su listado", async (role) => {
    auth.role = role;
    vi.mocked(workforceApiService.closures).mockResolvedValue(listOf([closedClosure(employee, "c1")]));
    vi.mocked(workforceApiService.exportClosureHours).mockResolvedValue({ blob: new Blob(["xlsx"]), fileName: "horas_liquidacion_2026-10.xlsx" });
    renderPage();
    await userEvent.click(await screen.findByLabelText("Seleccionar 100"));
    await userEvent.click(screen.getByRole("button", { name: "Exportar Excel" }));
    await userEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Exportar 1 legajo" }));
    expect(workforceApiService.exportClosureHours).toHaveBeenCalledWith({ period: PERIOD, scope: "SELECTED", employeeIds: [employee.id] });
  });

  it("legajos fuera del alcance: muestra el rechazo del servidor y no descarga nada", async () => {
    auth.role = "Nivel 3 - Administrativo de Carga Horaria";
    vi.mocked(workforceApiService.closures).mockResolvedValue(listOf([closedClosure(employee, "c1")]));
    vi.mocked(workforceApiService.exportClosureHours).mockRejectedValue(new ApiError("Uno o más legajos están fuera de tu alcance", "EMPLOYEE_SCOPE_FORBIDDEN", 403));
    renderPage();
    await userEvent.click(await screen.findByRole("button", { name: "Exportar Excel" }));
    await userEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Exportar 1 legajo" }));
    expect(await within(screen.getByRole("dialog")).findByText("Uno o más legajos están fuera de tu alcance")).toBeInTheDocument();
    expect(saveDownloadedFile).not.toHaveBeenCalled();
  });

  it("todos los cerrados: informa la cantidad (incluye cierres de legajos que no figuran en la tabla), envía esa cantidad y descarga el archivo", async () => {
    // `third` está dado de baja: no viene en la lista de legajos, sí en los cierres.
    vi.mocked(workforceApiService.closures).mockResolvedValue(listOf([closedClosure(employee, "c1"), closedClosure(third, "c3")]));
    const blob = new Blob(["xlsx"]);
    vi.mocked(workforceApiService.exportClosureHours).mockResolvedValue({ blob, fileName: "horas_liquidacion_2026-10.xlsx" });
    renderPage();

    await userEvent.click(await screen.findByRole("button", { name: "Exportar Excel" }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByRole("radio", { name: /Todos los legajos cerrados/ })).toBeChecked();
    expect(within(dialog).getByText("2 legajos con octubre de 2026 cerrado.")).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole("button", { name: "Exportar 2 legajos" }));

    expect(workforceApiService.exportClosureHours).toHaveBeenCalledWith({ period: PERIOD, scope: "ALL_CLOSED", expectedEmployeeCount: 2, closedEmployeesFingerprint: FINGERPRINT });
    expect(saveDownloadedFile).toHaveBeenCalledWith(blob, "horas_liquidacion_2026-10.xlsx");
    expect(await screen.findByRole("status")).toHaveTextContent("Se descargó el Excel de octubre de 2026 con 2 legajos.");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("seleccionados: exporta sólo los elegidos", async () => {
    vi.mocked(workforceApiService.closures).mockResolvedValue(listOf([closedClosure(employee, "c1"), closedClosure(other, "c2")]));
    vi.mocked(workforceApiService.exportClosureHours).mockResolvedValue({ blob: new Blob(["x"]), fileName: "f.xlsx" });
    renderPage();

    await userEvent.click(await screen.findByLabelText("Seleccionar 200"));
    await userEvent.click(screen.getByRole("button", { name: "Exportar Excel" }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByRole("radio", { name: /Legajos seleccionados/ })).toBeChecked();
    await userEvent.click(within(dialog).getByRole("button", { name: "Exportar 1 legajo" }));
    expect(workforceApiService.exportClosureHours).toHaveBeenCalledWith({ period: PERIOD, scope: "SELECTED", employeeIds: [other.id] });
  });

  it("una selección con legajos abiertos no se exporta: los nombra y bloquea la exportación", async () => {
    vi.mocked(workforceApiService.closures).mockResolvedValue(listOf([closedClosure(employee, "c1")]));
    renderPage();

    await userEvent.click(await screen.findByLabelText("Seleccionar 100"));
    await userEvent.click(screen.getByLabelText("Seleccionar 200"));
    await userEvent.click(screen.getByRole("button", { name: "Exportar Excel" }));
    const dialog = screen.getByRole("dialog");
    const warning = within(dialog).getByRole("alert");
    expect(warning).toHaveTextContent("Un legajo seleccionado no tiene el mes cerrado.");
    expect(warning).toHaveTextContent("200 Paz, Bruno");
    expect(within(dialog).getByRole("button", { name: "Exportar 2 legajos" })).toBeDisabled();
    expect(workforceApiService.exportClosureHours).not.toHaveBeenCalled();
  });

  it("con abiertos seleccionados, «Todos los legajos cerrados» exporta igual; volver a «seleccionados» bloquea", async () => {
    vi.mocked(workforceApiService.closures).mockResolvedValue(listOf([closedClosure(employee, "c1")]));
    vi.mocked(workforceApiService.exportClosureHours).mockResolvedValue({ blob: new Blob(["x"]), fileName: "f.xlsx" });
    renderPage();

    await userEvent.click(await screen.findByLabelText("Seleccionar 100"));
    await userEvent.click(screen.getByLabelText("Seleccionar 200"));
    await userEvent.click(screen.getByRole("button", { name: "Exportar Excel" }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByRole("button", { name: "Exportar 2 legajos" })).toBeDisabled();

    await userEvent.click(within(dialog).getByRole("radio", { name: /Todos los legajos cerrados/ }));
    expect(within(dialog).queryByRole("alert")).not.toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Exportar 1 legajo" })).toBeEnabled();

    await userEvent.click(within(dialog).getByRole("radio", { name: /Legajos seleccionados/ }));
    expect(within(dialog).getByRole("alert")).toHaveTextContent("Un legajo seleccionado no tiene el mes cerrado.");
    expect(within(dialog).getByRole("button", { name: "Exportar 2 legajos" })).toBeDisabled();

    await userEvent.click(within(dialog).getByRole("radio", { name: /Todos los legajos cerrados/ }));
    await userEvent.click(within(dialog).getByRole("button", { name: "Exportar 1 legajo" }));
    expect(workforceApiService.exportClosureHours).toHaveBeenCalledTimes(1);
    expect(workforceApiService.exportClosureHours).toHaveBeenCalledWith({ period: PERIOD, scope: "ALL_CLOSED", expectedEmployeeCount: 1, closedEmployeesFingerprint: FINGERPRINT });
  });

  it("cerrar con una selección mixta cierra sólo los abiertos", async () => {
    vi.mocked(workforceApiService.closures).mockResolvedValue(listOf([closedClosure(employee, "c1")]));
    renderPage();

    await userEvent.click(await screen.findByLabelText("Seleccionar 100"));
    expect(screen.getByRole("button", { name: "Cerrar seleccionados" })).toBeDisabled();
    await userEvent.click(screen.getByLabelText("Seleccionar 200"));
    await userEvent.click(screen.getByRole("button", { name: "Cerrar seleccionados" }));
    expect(workforceApiService.closeClosures).toHaveBeenCalledWith(PERIOD, [other.id]);
  });

  it("si la cantidad de cerrados cambió, muestra el aviso del sistema y recarga el listado", async () => {
    vi.mocked(workforceApiService.closures).mockResolvedValue(listOf([closedClosure(employee, "c1")]));
    vi.mocked(workforceApiService.exportClosureHours).mockRejectedValue(new ApiError("La cantidad de legajos cerrados de octubre de 2026 cambió mientras preparabas la exportación (ahora son 2). Revisá el listado y volvé a exportar.", "CLOSURE_EXPORT_SCOPE_CHANGED", 409));
    renderPage();

    await userEvent.click(await screen.findByRole("button", { name: "Exportar Excel" }));
    await userEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Exportar 1 legajo" }));
    expect(await within(screen.getByRole("dialog")).findByRole("alert")).toHaveTextContent("cambió mientras preparabas la exportación");
    await waitFor(() => expect(workforceApiService.closures).toHaveBeenCalledTimes(2));
    expect(saveDownloadedFile).not.toHaveBeenCalled();
  });

  it("si se reabrieron todos los cerrados, recarga el listado y el diálogo queda sin legajos para exportar", async () => {
    vi.mocked(workforceApiService.closures).mockResolvedValueOnce(listOf([closedClosure(employee, "c1")])).mockResolvedValue(listOf([]));
    vi.mocked(workforceApiService.exportClosureHours).mockRejectedValue(new ApiError("Ya no quedan legajos con octubre de 2026 cerrado: el mes se reabrió mientras preparabas la exportación. Revisá el listado.", "CLOSURE_EXPORT_SCOPE_CHANGED", 409));
    renderPage();

    await userEvent.click(await screen.findByRole("button", { name: "Exportar Excel" }));
    const dialog = screen.getByRole("dialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "Exportar 1 legajo" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Ya no quedan legajos con octubre de 2026 cerrado");
    expect(await within(dialog).findByText("No hay legajos con octubre de 2026 cerrado.")).toBeInTheDocument();
    expect(within(dialog).getByText("0 legajos con octubre de 2026 cerrado.")).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Exportar" })).toBeDisabled();
    expect(workforceApiService.closures).toHaveBeenCalledTimes(2);
    expect(saveDownloadedFile).not.toHaveBeenCalled();
  });

  // Regresión (2.ª revisión Codex, P2): datos y selección atados al período elegido.
  const deferred = <T,>() => { let resolve!: (value: T) => void; let reject!: (reason: unknown) => void; const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; }); return { promise, resolve, reject }; };
  const changePeriod = (value: string) => fireEvent.change(screen.getByLabelText("Período"), { target: { value } });

  it("cambio rápido de período con respuestas fuera de orden: sólo aplica la del mes elegido y no se exporta mientras carga", async () => {
    const november = deferred<MonthlyClosuresList>();
    const december = deferred<MonthlyClosuresList>();
    vi.mocked(workforceApiService.closures).mockImplementation(async (period: string) => {
      if (period === "2026-11") return november.promise;
      if (period === "2026-12") return december.promise;
      return listOf([closedClosure(employee, "c1")]);
    });
    vi.mocked(workforceApiService.exportClosureHours).mockResolvedValue({ blob: new Blob(["x"]), fileName: "f.xlsx" });
    renderPage();
    await screen.findByRole("button", { name: "Exportar Excel" });

    changePeriod("2026-11");
    expect(await screen.findByText("Cargando cierres...")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Exportar Excel" })).not.toBeInTheDocument();
    changePeriod("2026-12");
    december.resolve(listOf([{ ...closedClosure(employee, "d1"), period: "2026-12" }, { ...closedClosure(other, "d2"), period: "2026-12" }], "d".repeat(64)));
    await screen.findByRole("button", { name: "Exportar Excel" });
    // Llega tarde la respuesta de noviembre: se descarta.
    november.resolve(listOf([], "b".repeat(64)));
    await waitFor(() => expect(workforceApiService.closures).toHaveBeenCalledWith("2026-11"));

    await userEvent.click(screen.getByRole("button", { name: "Exportar Excel" }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("2 legajos con diciembre de 2026 cerrado.")).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole("button", { name: "Exportar 2 legajos" }));
    expect(workforceApiService.exportClosureHours).toHaveBeenCalledWith({ period: "2026-12", scope: "ALL_CLOSED", expectedEmployeeCount: 2, closedEmployeesFingerprint: "d".repeat(64) });
  });

  it("al cambiar de período se limpia la selección: no se exportan legajos elegidos en otro mes", async () => {
    vi.mocked(workforceApiService.closures).mockImplementation(async (period: string) => listOf([{ ...closedClosure(employee, `c-${period}`), period }]));
    renderPage();
    await userEvent.click(await screen.findByLabelText("Seleccionar 100"));
    expect(screen.getByLabelText("Seleccionar 100")).toBeChecked();

    changePeriod("2026-11");
    await waitFor(() => expect(workforceApiService.closures).toHaveBeenCalledWith("2026-11"));
    expect(await screen.findByLabelText("Seleccionar 100")).not.toBeChecked();
    await userEvent.click(screen.getByRole("button", { name: "Exportar Excel" }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByRole("radio", { name: /Todos los legajos cerrados/ })).toBeChecked();
    expect(within(dialog).getByText("No hay legajos seleccionados en la tabla.")).toBeInTheDocument();
  });

  it("si falla la carga del período nuevo, no muestra datos del anterior ni permite exportar; reintentar lo carga", async () => {
    vi.mocked(workforceApiService.closures).mockImplementation(async (period: string) => {
      if (period === "2026-11") throw new Error("red");
      return listOf([closedClosure(employee, "c1")]);
    });
    renderPage();
    await userEvent.click(await screen.findByLabelText("Seleccionar 100"));

    changePeriod("2026-11");
    expect(await screen.findByText("No se pudieron cargar los cierres")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Exportar Excel" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Cerrar seleccionados" })).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Seleccionar 100")).not.toBeInTheDocument();

    vi.mocked(workforceApiService.closures).mockResolvedValue(listOf([{ ...closedClosure(other, "n2"), period: "2026-11" }]));
    await userEvent.click(screen.getByRole("button", { name: /Reintentar/ }));
    await userEvent.click(await screen.findByRole("button", { name: "Exportar Excel" }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("1 legajo con noviembre de 2026 cerrado.")).toBeInTheDocument();
    expect(within(dialog).getByText("No hay legajos seleccionados en la tabla.")).toBeInTheDocument();
  });

  // Riesgo residual: otros legajos cerrados con la misma cantidad. El backend lo detecta por la huella;
  // la pantalla recarga y el siguiente intento lleva la huella nueva.
  it("misma cantidad pero otros legajos cerrados: rechaza, recarga el listado y reintenta con la huella nueva", async () => {
    vi.mocked(workforceApiService.closures)
      .mockResolvedValueOnce(listOf([closedClosure(employee, "c1")], "1".repeat(64)))
      .mockResolvedValue(listOf([closedClosure(other, "c2")], "2".repeat(64)));
    vi.mocked(workforceApiService.exportClosureHours)
      .mockRejectedValueOnce(new ApiError("Los legajos cerrados de octubre de 2026 cambiaron mientras preparabas la exportación (ahora son 1). Revisá el listado y volvé a exportar.", "CLOSURE_EXPORT_SCOPE_CHANGED", 409))
      .mockResolvedValue({ blob: new Blob(["x"]), fileName: "f.xlsx" });
    renderPage();

    await userEvent.click(await screen.findByRole("button", { name: "Exportar Excel" }));
    const dialog = screen.getByRole("dialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "Exportar 1 legajo" }));
    expect(workforceApiService.exportClosureHours).toHaveBeenLastCalledWith({ period: PERIOD, scope: "ALL_CLOSED", expectedEmployeeCount: 1, closedEmployeesFingerprint: "1".repeat(64) });
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Los legajos cerrados de octubre de 2026 cambiaron");
    await waitFor(() => expect(workforceApiService.closures).toHaveBeenCalledTimes(2));
    // La tabla ya muestra el legajo cerrado nuevo y el reintento envía su huella.
    expect(await screen.findByText("Paz, Bruno", { selector: "td" })).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole("button", { name: "Exportar 1 legajo" }));
    expect(workforceApiService.exportClosureHours).toHaveBeenLastCalledWith({ period: PERIOD, scope: "ALL_CLOSED", expectedEmployeeCount: 1, closedEmployeesFingerprint: "2".repeat(64) });
  });

  // Regresión (3.ª revisión Codex): un legajo seleccionado se reabrió en otra sesión.
  it("seleccionados con un legajo reabierto en otra sesión: muestra el rechazo y recarga el listado", async () => {
    vi.mocked(workforceApiService.closures)
      .mockResolvedValueOnce(listOf([closedClosure(employee, "c1")]))
      .mockResolvedValue(listOf([]));
    vi.mocked(workforceApiService.exportClosureHours).mockRejectedValue(new ApiError("Un legajo seleccionado no tiene octubre de 2026 cerrado (100 Gómez, Ana). Cerralo o quitalo de la selección para exportar.", "CLOSURE_EXPORT_HAS_OPEN_EMPLOYEES", 409));
    renderPage();

    await userEvent.click(await screen.findByLabelText("Seleccionar 100"));
    await userEvent.click(screen.getByRole("button", { name: "Exportar Excel" }));
    const dialog = screen.getByRole("dialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "Exportar 1 legajo" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Un legajo seleccionado no tiene octubre de 2026 cerrado");
    await waitFor(() => expect(workforceApiService.closures).toHaveBeenCalledTimes(2));
    // La fila vuelve a figurar abierta: se puede cerrar de nuevo desde la tabla.
    await waitFor(() => expect(within(screen.getByLabelText("Seleccionar 100").closest("tr")!).getByText("Abierto")).toBeInTheDocument());
  });

  it("un cierre iniciado en otro período no recarga ni pisa el período elegido al terminar", async () => {
    const closing = deferred<never[]>();
    vi.mocked(workforceApiService.closeClosures).mockReturnValueOnce(closing.promise);
    vi.mocked(workforceApiService.closures).mockImplementation(async (period: string) => listOf(period === "2026-11" ? [{ ...closedClosure(other, "n2"), period }] : []));
    renderPage();

    await userEvent.click(await screen.findByLabelText("Seleccionar 100"));
    await userEvent.click(screen.getByRole("button", { name: "Cerrar seleccionados" }));
    expect(workforceApiService.closeClosures).toHaveBeenCalledWith(PERIOD, [employee.id]);

    changePeriod("2026-11");
    await screen.findByRole("button", { name: "Exportar Excel" });
    closing.resolve([]);
    await waitFor(() => expect(screen.getByRole("button", { name: "Exportar Excel" })).toBeEnabled());

    expect(vi.mocked(workforceApiService.closures).mock.calls.map(([period]) => period)).toEqual([PERIOD, "2026-11"]);
    expect(screen.queryByText("No se pudieron cargar los cierres")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Exportar Excel" }));
    expect(within(screen.getByRole("dialog")).getByText("1 legajo con noviembre de 2026 cerrado.")).toBeInTheDocument();
  });

  it("sin legajos cerrados no permite exportar", async () => {
    renderPage();
    await userEvent.click(await screen.findByRole("button", { name: "Exportar Excel" }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("No hay legajos con octubre de 2026 cerrado.")).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Exportar" })).toBeDisabled();
  });
});
