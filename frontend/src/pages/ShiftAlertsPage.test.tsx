import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { ShiftAlertsPage } from "./ShiftAlertsPage";
import { shiftAlertApiService, type ShiftAlert } from "../services/api/shiftAlertApiService";

vi.mock("../services/api/shiftAlertApiService", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/api/shiftAlertApiService")>();
  return { ...actual, shiftAlertApiService: { ...actual.shiftAlertApiService, getAll: vi.fn() } };
});

function buildAlert(overrides: Partial<ShiftAlert> = {}): ShiftAlert {
  return {
    id: "alert-1",
    employeeId: "employee-1",
    workShiftId: "shift-1",
    type: "CONCEPTO_NO_HABILITADO",
    status: "PENDIENTE",
    severity: "ADVERTENCIA",
    actualAt: "2026-08-20T10:00:00.000Z",
    createdAt: "2026-08-20T10:00:00.000Z",
    employee: { id: "employee-1", legajo: "100", dni: "30111222", firstName: "Ana", lastName: "Gomez", status: "ACTIVO" },
    workShift: { id: "shift-1", startAt: "2026-08-20T08:00:00.000Z", status: "CERRADO", shiftTemplate: null },
    ...overrides,
  };
}

function renderPage() {
  return render(
    <MemoryRouter>
      <ShiftAlertsPage />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("ShiftAlertsPage — Etapa 10B (enum drift corregido, 10A §11.4)", () => {
  it("muestra JORNADA_FUERA_DE_TURNO con label legible y disponible en filtros", async () => {
    vi.mocked(shiftAlertApiService.getAll).mockResolvedValue({
      data: [buildAlert({ type: "JORNADA_FUERA_DE_TURNO" })],
      meta: { total: 1, pageSize: 20, hasMore: false, nextBefore: null },
    });

    renderPage();

    expect(await screen.findByText("Jornada fuera de turno")).toBeInTheDocument();
    expect(screen.queryByText("JORNADA_FUERA_DE_TURNO")).not.toBeInTheDocument();
    const typeSelect = screen.getByLabelText("Tipo") as HTMLSelectElement;
    expect(Array.from(typeSelect.options).map((option) => option.text)).toContain("Jornada fuera de turno");
  });

  it("muestra un texto claro para CONCEPTO_NO_HABILITADO, no el enum crudo ni una celda en blanco", async () => {
    vi.mocked(shiftAlertApiService.getAll).mockResolvedValue({
      data: [buildAlert({ type: "CONCEPTO_NO_HABILITADO" })],
      meta: { total: 1, pageSize: 20, hasMore: false, nextBefore: null },
    });

    renderPage();

    await screen.findByText("Concepto no habilitado");
    expect(screen.queryByText("CONCEPTO_NO_HABILITADO")).not.toBeInTheDocument();
  });

  it("muestra un texto claro para SEGMENTO_SIN_CLASIFICAR, no el enum crudo ni una celda en blanco", async () => {
    vi.mocked(shiftAlertApiService.getAll).mockResolvedValue({
      data: [buildAlert({ id: "alert-2", type: "SEGMENTO_SIN_CLASIFICAR" })],
      meta: { total: 1, pageSize: 20, hasMore: false, nextBefore: null },
    });

    renderPage();

    await screen.findByText("Segmento sin clasificar");
    expect(screen.queryByText("SEGMENTO_SIN_CLASIFICAR")).not.toBeInTheDocument();
  });

  it("el filtro de Tipo incluye las dos alertas antes faltantes, con label legible", async () => {
    vi.mocked(shiftAlertApiService.getAll).mockResolvedValue({
      data: [],
      meta: { total: 0, pageSize: 20, hasMore: false, nextBefore: null },
    });

    renderPage();
    await screen.findByText("No hay alertas para los filtros seleccionados.");

    const typeSelect = screen.getByLabelText("Tipo") as HTMLSelectElement;
    const optionLabels = Array.from(typeSelect.options).map((option) => option.text);
    expect(optionLabels).toContain("Concepto no habilitado");
    expect(optionLabels).toContain("Segmento sin clasificar");
  });
});

describe("ShiftAlertsPage — Etapa 10E (severidad legible, sin enum crudo en la tabla)", () => {
  it("una alerta CRITICA se muestra como 'Crítica' en la tabla, no como el enum crudo sin acento", async () => {
    vi.mocked(shiftAlertApiService.getAll).mockResolvedValue({
      data: [buildAlert({ severity: "CRITICA" })],
      meta: { total: 1, pageSize: 20, hasMore: false, nextBefore: null },
    });

    renderPage();

    await screen.findByText("Crítica");
    expect(screen.queryByText("CRITICA")).not.toBeInTheDocument();
  });

  it("el filtro de Severidad muestra labels legibles ('Informativa', 'Advertencia', 'Crítica')", async () => {
    vi.mocked(shiftAlertApiService.getAll).mockResolvedValue({
      data: [],
      meta: { total: 0, pageSize: 20, hasMore: false, nextBefore: null },
    });

    renderPage();
    await screen.findByText("No hay alertas para los filtros seleccionados.");

    const severitySelect = screen.getByLabelText("Severidad") as HTMLSelectElement;
    const optionLabels = Array.from(severitySelect.options).map((option) => option.text);
    expect(optionLabels).toEqual(["Todas", "Informativa", "Advertencia", "Crítica"]);
  });
});

describe("ShiftAlertsPage — Etapa 13A (nuevo tipo INGRESO_ANTICIPADO)", () => {
  it("muestra 'Ingreso anticipado' para el nuevo tipo, no el enum crudo", async () => {
    vi.mocked(shiftAlertApiService.getAll).mockResolvedValue({
      data: [buildAlert({ type: "INGRESO_ANTICIPADO", differenceMinutes: -30 })],
      meta: { total: 1, pageSize: 20, hasMore: false, nextBefore: null },
    });

    renderPage();

    await screen.findByText("Ingreso anticipado");
    expect(screen.queryByText("INGRESO_ANTICIPADO")).not.toBeInTheDocument();
  });

  it("el filtro de Tipo incluye 'Ingreso anticipado'", async () => {
    vi.mocked(shiftAlertApiService.getAll).mockResolvedValue({
      data: [],
      meta: { total: 0, pageSize: 20, hasMore: false, nextBefore: null },
    });

    renderPage();
    await screen.findByText("No hay alertas para los filtros seleccionados.");

    const typeSelect = screen.getByLabelText("Tipo") as HTMLSelectElement;
    const optionLabels = Array.from(typeSelect.options).map((option) => option.text);
    expect(optionLabels).toContain("Ingreso anticipado");
  });

  it("una diferencia negativa (ingreso antes del horario) se muestra con signo '-' en la columna Diferencia", async () => {
    vi.mocked(shiftAlertApiService.getAll).mockResolvedValue({
      data: [buildAlert({ type: "INGRESO_ANTICIPADO", severity: "INFO", differenceMinutes: -30 })],
      meta: { total: 1, pageSize: 20, hasMore: false, nextBefore: null },
    });

    renderPage();

    await screen.findByText("Ingreso anticipado");
    expect(screen.getByText("-30 min")).toBeInTheDocument();
  });
});

// Etapa 13E (docs/decisions/SHIFT_CONFIGURATION_ALERT_POLICY_13E.md): copy
// más honesto para POSSIBLE_SHIFT_CONFIGURATION_MISSING -- pide revisar, no
// afirma un diagnóstico de configuración que sólo es una hipótesis.
describe("ShiftAlertsPage — Etapa 13E (copy revisado de POSSIBLE_SHIFT_CONFIGURATION_MISSING)", () => {
  it("muestra 'Revisar configuración de turno', ni el enum crudo ni el copy técnico anterior", async () => {
    vi.mocked(shiftAlertApiService.getAll).mockResolvedValue({
      data: [buildAlert({ type: "POSSIBLE_SHIFT_CONFIGURATION_MISSING" })],
      meta: { total: 1, pageSize: 20, hasMore: false, nextBefore: null },
    });

    renderPage();

    await screen.findByText("Revisar configuración de turno");
    expect(screen.queryByText("POSSIBLE_SHIFT_CONFIGURATION_MISSING")).not.toBeInTheDocument();
    expect(screen.queryByText("Posible falta de configuración")).not.toBeInTheDocument();
    expect(screen.queryByText("Posible falta de configuración de turno")).not.toBeInTheDocument();
  });

  it("el filtro de Tipo muestra 'Revisar configuración de turno', no el copy anterior", async () => {
    vi.mocked(shiftAlertApiService.getAll).mockResolvedValue({
      data: [],
      meta: { total: 0, pageSize: 20, hasMore: false, nextBefore: null },
    });

    renderPage();
    await screen.findByText("No hay alertas para los filtros seleccionados.");

    const typeSelect = screen.getByLabelText("Tipo") as HTMLSelectElement;
    const optionLabels = Array.from(typeSelect.options).map((option) => option.text);
    expect(optionLabels).toContain("Revisar configuración de turno");
    expect(optionLabels).not.toContain("Posible falta de configuración");
  });
});

// Etapa 13H (docs/decisions/SHIFT_ALERTS_GROUPED_VIEW_13H.md): Alertas de
// Turnos agrupa las filas que comparten workShiftId (misma jornada/fichada)
// en vez de mostrarlas como filas sueltas -- Notificaciones ya quedó
// limpia desde la Etapa 13G, esta etapa hace lo mismo por el lado de la
// vista técnica/detallada.
describe("ShiftAlertsPage — Etapa 13H (agrupación por jornada/fichada)", () => {
  it("Tests obligatorios #1/#10: dos alertas con el mismo workShiftId se muestran como un único grupo, no como filas sueltas", async () => {
    vi.mocked(shiftAlertApiService.getAll).mockResolvedValue({
      data: [
        buildAlert({ id: "alert-concepto", workShiftId: "shift-1", type: "CONCEPTO_NO_HABILITADO" }),
        buildAlert({ id: "alert-segmento", workShiftId: "shift-1", type: "SEGMENTO_SIN_CLASIFICAR" }),
      ],
      meta: { total: 2, pageSize: 20, hasMore: false, nextBefore: null },
    });

    renderPage();

    await screen.findByText("Concepto no habilitado");
    // Una sola fila de empleado (el legajo aparece una sola vez) -- no dos
    // filas sueltas para el mismo cierre.
    expect(screen.getAllByText("Legajo 100")).toHaveLength(1);
    // "Segmento sin clasificar" sigue existiendo como opción del filtro de
    // Tipo (siempre presente) -- lo que se verifica acá es que NO aparece
    // además como contenido de la tabla (lo que daría 2 coincidencias).
    expect(screen.queryAllByText("Segmento sin clasificar")).toHaveLength(1);
  });

  it("Tests obligatorios #2: alertas de empleados distintos (distinto workShiftId) no se agrupan", async () => {
    vi.mocked(shiftAlertApiService.getAll).mockResolvedValue({
      data: [
        buildAlert({ id: "alert-a", workShiftId: "shift-empleado-a", employeeId: "employee-a", employee: { id: "employee-a", legajo: "100", dni: "1", firstName: "Ana", lastName: "Gomez", status: "ACTIVO" } }),
        buildAlert({ id: "alert-b", workShiftId: "shift-empleado-b", employeeId: "employee-b", employee: { id: "employee-b", legajo: "200", dni: "2", firstName: "Beto", lastName: "Diaz", status: "ACTIVO" } }),
      ],
      meta: { total: 2, pageSize: 20, hasMore: false, nextBefore: null },
    });

    renderPage();

    await screen.findByText("Legajo 100");
    expect(screen.getByText("Legajo 200")).toBeInTheDocument();
  });

  it("Tests obligatorios #3: alertas de días distintos (distinto workShiftId) no se agrupan", async () => {
    vi.mocked(shiftAlertApiService.getAll).mockResolvedValue({
      data: [
        buildAlert({ id: "alert-day1", workShiftId: "shift-day-1", actualAt: "2026-08-20T10:00:00.000Z" }),
        buildAlert({ id: "alert-day2", workShiftId: "shift-day-2", actualAt: "2026-08-21T10:00:00.000Z" }),
      ],
      meta: { total: 2, pageSize: 20, hasMore: false, nextBefore: null },
    });

    renderPage();

    // Dos filas de empleado (mismo empleado, dos jornadas distintas) -- cada
    // una con su propia fecha, no combinadas en un solo grupo.
    await waitFor(() => expect(screen.getAllByText("Legajo 100")).toHaveLength(2));
  });

  it("Tests obligatorios #4: la fila principal muestra el tipo de mayor prioridad (CONCEPTO_NO_HABILITADO sobre SALIDA_TARDIA)", async () => {
    vi.mocked(shiftAlertApiService.getAll).mockResolvedValue({
      data: [
        buildAlert({ id: "alert-tardia", workShiftId: "shift-1", type: "SALIDA_TARDIA" }),
        buildAlert({ id: "alert-concepto", workShiftId: "shift-1", type: "CONCEPTO_NO_HABILITADO" }),
      ],
      meta: { total: 2, pageSize: 20, hasMore: false, nextBefore: null },
    });

    renderPage();

    await screen.findByText("Concepto no habilitado");
    // "Salida tardía" sigue existiendo como opción del filtro de Tipo -- lo
    // que se verifica es que no aparece TAMBIÉN como contenido de la tabla.
    expect(screen.queryAllByText("Salida tardía")).toHaveLength(1);
  });

  it("15M.7D: Jornada fuera de turno es principal frente a duración y puntualidad", async () => {
    vi.mocked(shiftAlertApiService.getAll).mockResolvedValue({
      data: [
        buildAlert({ id: "alert-extended", workShiftId: "shift-1", type: "JORNADA_EXTENDIDA" }),
        buildAlert({ id: "alert-late", workShiftId: "shift-1", type: "INGRESO_TARDE" }),
        buildAlert({ id: "alert-outside", workShiftId: "shift-1", type: "JORNADA_FUERA_DE_TURNO" }),
      ],
      meta: { total: 3, pageSize: 20, hasMore: false, nextBefore: null },
    });

    renderPage();

    expect(await screen.findByText("Jornada fuera de turno")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Ver 3 alertas" })).toHaveAttribute("aria-expanded", "false");
  });

  it("Tests obligatorios #5/#11: muestra el total de alertas de la jornada sin lenguaje técnico", async () => {
    vi.mocked(shiftAlertApiService.getAll).mockResolvedValue({
      data: [
        buildAlert({ id: "alert-concepto", workShiftId: "shift-1", type: "CONCEPTO_NO_HABILITADO" }),
        buildAlert({ id: "alert-segmento", workShiftId: "shift-1", type: "SEGMENTO_SIN_CLASIFICAR" }),
      ],
      meta: { total: 2, pageSize: 20, hasMore: false, nextBefore: null },
    });

    renderPage();

    await screen.findByRole("button", { name: "Ver 2 alertas" });
    expect(screen.queryByText("shift-1")).not.toBeInTheDocument();
    expect(screen.queryByText("SEGMENTO_SIN_CLASIFICAR")).not.toBeInTheDocument();
  });

  it("Tests obligatorios #6: al expandir, muestra el hallazgo secundario con su propio detalle", async () => {
    vi.mocked(shiftAlertApiService.getAll).mockResolvedValue({
      data: [
        buildAlert({ id: "alert-concepto", workShiftId: "shift-1", type: "CONCEPTO_NO_HABILITADO", differenceMinutes: 30 }),
        buildAlert({ id: "alert-segmento", workShiftId: "shift-1", type: "SEGMENTO_SIN_CLASIFICAR", differenceMinutes: 226 }),
      ],
      meta: { total: 2, pageSize: 20, hasMore: false, nextBefore: null },
    });

    renderPage();
    await userEvent.click(await screen.findByRole("button", { name: "Ver 2 alertas" }));

    const detailHeading = await screen.findByText("Alertas de esta jornada");
    const detail = within(detailHeading.closest(".shift-alert-group-detail") as HTMLElement);
    expect(detail.getByText("Segmento sin clasificar")).toBeInTheDocument();
    expect(detail.getByText("+3 h 46 min")).toBeInTheDocument(); // 226 min
  });

  it("Tests obligatorios #8: el grupo queda parcialmente resuelto si mezcla alertas pendientes y resueltas", async () => {
    vi.mocked(shiftAlertApiService.getAll).mockResolvedValue({
      data: [
        buildAlert({ id: "alert-concepto", workShiftId: "shift-1", type: "CONCEPTO_NO_HABILITADO", status: "RESUELTA" }),
        buildAlert({ id: "alert-segmento", workShiftId: "shift-1", type: "SEGMENTO_SIN_CLASIFICAR", status: "PENDIENTE" }),
      ],
      meta: { total: 2, pageSize: 20, hasMore: false, nextBefore: null },
    });

    renderPage();

    await screen.findByText("Concepto no habilitado");
    expect(screen.getByText("Parcialmente resuelta")).toBeInTheDocument();
  });

  it("marca los tipos históricos sin ocultarlos", async () => {
    vi.mocked(shiftAlertApiService.getAll).mockResolvedValue({
      data: [buildAlert({ type: "SEGMENTO_SIN_CLASIFICAR" })],
      meta: { total: 1, pageSize: 20, hasMore: false, nextBefore: null },
    });
    renderPage();
    await screen.findByText("Segmento sin clasificar");
    expect(screen.getByText("Registro anterior")).toBeInTheDocument();
  });

  it("Tests obligatorios #9: la acción de detalle ('Ver legajo') sigue funcionando sobre la fila principal del grupo", async () => {
    vi.mocked(shiftAlertApiService.getAll).mockResolvedValue({
      data: [
        buildAlert({ id: "alert-concepto", workShiftId: "shift-1", type: "CONCEPTO_NO_HABILITADO" }),
        buildAlert({ id: "alert-segmento", workShiftId: "shift-1", type: "SEGMENTO_SIN_CLASIFICAR" }),
      ],
      meta: { total: 2, pageSize: 20, hasMore: false, nextBefore: null },
    });

    renderPage();
    await screen.findByText("Concepto no habilitado");

    const legajoLink = screen.getByRole("link", { name: /Ver legajo de Ana Gomez/i });
    expect(legajoLink).toHaveAttribute("href", "/legajos/employee-1");
  });

  it("un empleado con una sola alerta muestra una jornada y pluralización singular", async () => {
    vi.mocked(shiftAlertApiService.getAll).mockResolvedValue({
      data: [buildAlert({ id: "alert-unica", workShiftId: "shift-1", type: "SALIDA_TARDIA" })],
      meta: { total: 1, pageSize: 20, hasMore: false, nextBefore: null },
    });

    renderPage();

    await screen.findByText("Salida tardía");
    expect(screen.getByRole("button", { name: "Ver 1 alerta" })).toBeInTheDocument();
  });

  it("el subtítulo distingue grupos de alertas individuales cuando difieren", async () => {
    vi.mocked(shiftAlertApiService.getAll).mockResolvedValue({
      data: [
        buildAlert({ id: "alert-concepto", workShiftId: "shift-1", type: "CONCEPTO_NO_HABILITADO" }),
        buildAlert({ id: "alert-segmento", workShiftId: "shift-1", type: "SEGMENTO_SIN_CLASIFICAR" }),
      ],
      meta: { total: 2, pageSize: 20, hasMore: false, nextBefore: null },
    });

    renderPage();

    await screen.findByText("1 jornada con alertas · 2 alertas");
  });
});

// Etapa 14G.5 (docs/decisions/WORKFORCE_MANAGEMENT_SHIFT_ALERTS_PERFORMANCE_14G5.md):
// antes, cada cambio de filtro hacía `setLoadStatus("loading")` incondicional,
// blanqueando la tabla completa con el skeleton aunque ya hubiera alertas
// visibles -- mismo criterio que ya corrigieron HoursPage/AttendancePage en
// etapas previas (9F/14G.3).
describe("ShiftAlertsPage — Etapa 14G.5 (no blanquea la tabla en un refetch con datos ya visibles)", () => {
  it("cambiar el filtro de Estado con datos ya cargados no blanquea la tabla mientras llega la respuesta nueva", async () => {
    vi.mocked(shiftAlertApiService.getAll).mockResolvedValueOnce({
      data: [buildAlert()],
      meta: { total: 1, pageSize: 20, hasMore: false, nextBefore: null },
    });

    renderPage();
    await screen.findByText("Legajo 100");

    let resolveNext!: (value: { data: ShiftAlert[]; meta: { total: number; pageSize: number; hasMore: boolean; nextBefore: string | null } }) => void;
    vi.mocked(shiftAlertApiService.getAll).mockReturnValue(new Promise((resolve) => { resolveNext = resolve; }));

    await userEvent.selectOptions(screen.getByLabelText("Estado"), "Todas");

    // Mientras la respuesta de la página filtrada sigue en vuelo, la fila
    // anterior sigue visible y no aparece el skeleton de carga completo.
    expect(screen.getByText("Legajo 100")).toBeInTheDocument();
    expect(document.querySelector(".loading-table")).toBeNull();

    resolveNext({
      data: [buildAlert({ id: "alert-2", employee: { id: "employee-2", legajo: "200", dni: "1", firstName: "Beto", lastName: "Diaz", status: "ACTIVO" } })],
      meta: { total: 1, pageSize: 20, hasMore: false, nextBefore: null },
    });
    await screen.findByText("Legajo 200");
  });

  it("carga inicial (sin datos previos) sigue mostrando el skeleton de carga completo", async () => {
    let resolveFirst!: (value: { data: ShiftAlert[]; meta: { total: number; pageSize: number; hasMore: boolean; nextBefore: string | null } }) => void;
    vi.mocked(shiftAlertApiService.getAll).mockReturnValue(new Promise((resolve) => { resolveFirst = resolve; }));

    renderPage();

    expect(document.querySelector(".loading-table")).not.toBeNull();

    resolveFirst({ data: [buildAlert()], meta: { total: 1, pageSize: 20, hasMore: false, nextBefore: null } });
    await screen.findByText("Legajo 100");
  });

  it("buscar/filtrar sigue disparando exactamente un pedido a getAll por cambio de filtro", async () => {
    vi.mocked(shiftAlertApiService.getAll).mockResolvedValue({
      data: [buildAlert()],
      meta: { total: 1, pageSize: 20, hasMore: false, nextBefore: null },
    });

    renderPage();
    await screen.findByText("Legajo 100");
    const callsBefore = vi.mocked(shiftAlertApiService.getAll).mock.calls.length;

    await userEvent.selectOptions(screen.getByLabelText("Severidad"), "Crítica");
    await waitFor(() => expect(vi.mocked(shiftAlertApiService.getAll).mock.calls.length).toBe(callsBefore + 1));

    expect(vi.mocked(shiftAlertApiService.getAll)).toHaveBeenLastCalledWith(
      expect.objectContaining({ severity: "CRITICA" }),
    );
  });

  it("resolver una alerta no se ejecuta como parte de la carga/filtro (sólo se dispara con un click explícito en 'Confirmar')", async () => {
    vi.mocked(shiftAlertApiService.getAll).mockResolvedValue({
      data: [buildAlert()],
      meta: { total: 1, pageSize: 20, hasMore: false, nextBefore: null },
    });
    const resolveSpy = vi.spyOn(shiftAlertApiService, "resolve");

    renderPage();
    await screen.findByText("Legajo 100");
    await userEvent.selectOptions(screen.getByLabelText("Estado"), "Todas");
    await userEvent.selectOptions(screen.getByLabelText("Tipo"), "Salida tardía");

    expect(resolveSpy).not.toHaveBeenCalled();
    resolveSpy.mockRestore();
  });
});

// Ajuste final (docs/decisions/ALERT_TO_NOVELTY_FLOW_15G2.md): esta página
// tuvo brevemente un botón "Crear novedad" (acceso secundario); el usuario
// decidió quitarlo por completo -- el punto operativo correcto para
// justificar una anomalía del fichador es Notificaciones (flujo
// principal) y AttendancePage → Problemas de fichada (complementario).
// ShiftAlertsPage queda como consulta/análisis de alertas de turno,
// sin ninguna acción de creación de novedad.
describe("ShiftAlertsPage — Etapa 15G.2 (ajuste final: SIN acción 'Crear novedad')", () => {
  it("no muestra ningún botón/acción 'Crear novedad' sobre una alerta", async () => {
    vi.mocked(shiftAlertApiService.getAll).mockResolvedValue({
      data: [buildAlert({ type: "INGRESO_TARDE", differenceMinutes: 120 })],
      meta: { total: 1, pageSize: 20, hasMore: false, nextBefore: null },
    });

    renderPage();
    await screen.findByText("Legajo 100");

    expect(screen.queryByText(/Crear novedad/i)).not.toBeInTheDocument();
  });

  it("tampoco aparece en los hallazgos secundarios de un grupo de alertas", async () => {
    vi.mocked(shiftAlertApiService.getAll).mockResolvedValue({
      data: [
        buildAlert({ id: "alert-concepto", workShiftId: "shift-1", type: "CONCEPTO_NO_HABILITADO" }),
        buildAlert({ id: "alert-segmento", workShiftId: "shift-1", type: "SEGMENTO_SIN_CLASIFICAR" }),
      ],
      meta: { total: 2, pageSize: 20, hasMore: false, nextBefore: null },
    });

    renderPage();
    await userEvent.click(await screen.findByRole("button", { name: "Ver 2 alertas" }));

    await screen.findByText("Alertas de esta jornada");
    expect(screen.queryByText(/Crear novedad/i)).not.toBeInTheDocument();
  });

  it("las demás acciones (Ver legajo, Ver turno, Resolver) siguen intactas", async () => {
    vi.mocked(shiftAlertApiService.getAll).mockResolvedValue({
      data: [buildAlert({ type: "INGRESO_TARDE", differenceMinutes: 120, status: "PENDIENTE" })],
      meta: { total: 1, pageSize: 20, hasMore: false, nextBefore: null },
    });

    renderPage();
    await screen.findByText("Legajo 100");

    expect(screen.getByRole("link", { name: /Ver legajo/i })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Ver 1 alerta" }));
    expect(screen.getByRole("button", { name: /Resolver Llegada tarde/i })).toBeInTheDocument();
  });
});

// Ajuste visual: "Ver legajo" y "Ver turno" usaban el mismo ícono (Eye),
// dando la impresión de que hacían lo mismo. Se diferencian por destino real
// (legajo del empleado vs. plantilla de turno) sin tocar navegación,
// permisos ni el resto de las acciones.
describe("ShiftAlertsPage — 'Ver legajo' y 'Ver turno' con iconos distintos (ajuste visual)", () => {
  it("'Ver legajo' usa un icono de usuario y 'Ver turno' un icono de reloj, ninguno usa el ojo (Eye)", async () => {
    vi.mocked(shiftAlertApiService.getAll).mockResolvedValue({
      data: [buildAlert({
        workShift: { id: "shift-1", startAt: "2026-08-20T08:00:00.000Z", status: "CERRADO", shiftTemplate: { id: "template-1", code: "T-MAÑANA", name: "Mañana" } },
      })],
      meta: { total: 1, pageSize: 20, hasMore: false, nextBefore: null },
    });

    renderPage();
    await screen.findByText("Legajo 100");

    const legajoLink = screen.getByRole("link", { name: /Ver legajo/i });
    const turnoLink = screen.getByRole("link", { name: "Ver turno" });

    expect(legajoLink.querySelector("svg.lucide-user")).not.toBeNull();
    expect(legajoLink.querySelector("svg.lucide-eye")).toBeNull();

    expect(turnoLink.querySelector("svg.lucide-clock")).not.toBeNull();
    expect(turnoLink.querySelector("svg.lucide-eye")).toBeNull();

    // Siguen navegando exactamente a donde navegaban antes.
    expect(legajoLink).toHaveAttribute("href", "/legajos/employee-1");
    expect(turnoLink).toHaveAttribute("href", "/configuracion/turnos/template-1");
  });
});

// R4.5 (docs/decisions/SHIFT_ROTATION_AUDIT_PLAN.md §25.7): trabajo no
// programado (informativa, ya resuelta) e ingreso fuera del horario del turno.
describe("ShiftAlertsPage — R4.5 trabajo no programado", () => {
  const informative = (overrides: Partial<ShiftAlert> = {}) =>
    buildAlert({ id: "alert-tnp", type: "TRABAJO_NO_PROGRAMADO", status: "RESUELTA", severity: "INFO", resolutionNote: "Informativa: trabajo sin turno programado el sábado 07/11/2026 (día no incluido en su turno asignado). No requiere revisión.", ...overrides } as Partial<ShiftAlert>);

  it("una jornada sólo con trabajo no programado se muestra como 'No requiere revisión', sin acción de resolver", async () => {
    vi.mocked(shiftAlertApiService.getAll).mockResolvedValue({ data: [informative()], meta: { total: 1, pageSize: 20, hasMore: false, nextBefore: null } });

    renderPage();

    await screen.findByText("Trabajo no programado");
    expect(screen.getAllByText("No requiere revisión").length).toBeGreaterThan(0);
    expect(screen.queryByText("Resuelta")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Resolver/ })).not.toBeInTheDocument();
    expect(screen.queryByText("TRABAJO_NO_PROGRAMADO")).not.toBeInTheDocument();
  });

  it("la informativa no cambia el estado del grupo: con otra alerta pendiente sigue 'Pendiente' y no es la principal", async () => {
    vi.mocked(shiftAlertApiService.getAll).mockResolvedValue({
      data: [informative(), buildAlert({ id: "alert-ext", type: "JORNADA_EXTENDIDA", status: "PENDIENTE", severity: "INFO" })],
      meta: { total: 2, pageSize: 20, hasMore: false, nextBefore: null },
    });

    renderPage();

    await screen.findByText("Jornada extendida");
    expect(screen.getByText("Pendiente")).toBeInTheDocument();
    expect(screen.queryByText("Parcialmente resuelta")).not.toBeInTheDocument();
  });

  it("muestra 'Ingreso fuera del horario del turno' con label legible y en el filtro de Tipo", async () => {
    vi.mocked(shiftAlertApiService.getAll).mockResolvedValue({
      data: [buildAlert({ id: "alert-fv", type: "INGRESO_FUERA_DE_VENTANA", status: "PENDIENTE", severity: "ADVERTENCIA" })],
      meta: { total: 1, pageSize: 20, hasMore: false, nextBefore: null },
    });

    renderPage();

    expect(await screen.findAllByText("Ingreso fuera del horario del turno")).not.toHaveLength(0);
    expect(screen.getByRole("option", { name: "Ingreso fuera del horario del turno" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "Trabajo no programado" })).toBeInTheDocument();
  });
});

describe("ShiftAlertsPage — filtro Desde/Hasta", () => {
  const page = (alerts: ShiftAlert[], total = alerts.length, nextBefore: string | null = null) => ({
    data: alerts,
    meta: { total, pageSize: 20, hasMore: Boolean(nextBefore), nextBefore },
  });
  const setDate = (label: "Desde" | "Hasta", value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
  const getAll = () => vi.mocked(shiftAlertApiService.getAll);

  it("renderiza Desde y Hasta en el panel de filtros, vacíos y con límites cruzados", async () => {
    getAll().mockResolvedValue(page([buildAlert()]));
    renderPage();
    await screen.findByText("Legajo 100");

    const from = screen.getByLabelText("Desde") as HTMLInputElement;
    const to = screen.getByLabelText("Hasta") as HTMLInputElement;
    expect(from.type).toBe("date");
    expect(to.type).toBe("date");
    expect(from.value).toBe("");
    expect(to.value).toBe("");

    setDate("Desde", "2026-12-01");
    setDate("Hasta", "2026-12-15");
    expect(to.min).toBe("2026-12-01");
    expect(from.max).toBe("2026-12-15");
  });

  it("sin fechas consulta igual que antes (sin rango)", async () => {
    getAll().mockResolvedValue(page([buildAlert()]));
    renderPage();
    await screen.findByText("Legajo 100");

    expect(getAll()).toHaveBeenCalledTimes(1);
    expect(getAll()).toHaveBeenCalledWith(expect.objectContaining({ status: "PENDIENTE", dateFrom: undefined, dateTo: undefined, take: 20 }));
  });

  it("un día específico envía Desde = Hasta y actualiza resultados y totales", async () => {
    getAll().mockResolvedValueOnce(page([buildAlert()], 5));
    renderPage();
    await screen.findByText(/5 alertas/);

    getAll().mockResolvedValue(page([buildAlert({ id: "alert-9", workShiftId: "shift-9", employee: { id: "employee-9", legajo: "900", dni: "9", firstName: "Eva", lastName: "Paz", status: "ACTIVO" } })], 1));
    setDate("Desde", "2026-12-10");
    setDate("Hasta", "2026-12-10");

    await screen.findByText("Legajo 900");
    expect(screen.queryByText("Legajo 100")).not.toBeInTheDocument();
    expect(screen.getByText("1 jornada con alertas · 1 alerta")).toBeInTheDocument();
    expect(getAll()).toHaveBeenLastCalledWith(expect.objectContaining({ dateFrom: "2026-12-10", dateTo: "2026-12-10" }));
  });

  it("se combina con búsqueda, tipo, severidad y estado en un único pedido al backend", async () => {
    getAll().mockResolvedValue(page([buildAlert()]));
    renderPage();
    await screen.findByText("Legajo 100");

    await userEvent.selectOptions(screen.getByLabelText("Tipo"), "Llegada tarde");
    await userEvent.selectOptions(screen.getByLabelText("Severidad"), "Crítica");
    await userEvent.selectOptions(screen.getByLabelText("Estado"), "Todas");
    await userEvent.type(screen.getByPlaceholderText("Nombre, legajo o DNI"), "ana");
    setDate("Desde", "2026-12-01");
    setDate("Hasta", "2026-12-15");

    await waitFor(() => expect(getAll()).toHaveBeenLastCalledWith({
      search: "ana", type: "INGRESO_TARDE", severity: "CRITICA", status: "ALL", dateFrom: "2026-12-01", dateTo: "2026-12-15", take: 20,
    }));
  });

  it("Desde posterior a Hasta: avisa en contexto, no consulta y no deja resultados de un filtro anterior", async () => {
    getAll().mockResolvedValue(page([buildAlert()]));
    renderPage();
    await screen.findByText("Legajo 100");

    setDate("Hasta", "2026-12-10");
    await waitFor(() => expect(getAll()).toHaveBeenLastCalledWith(expect.objectContaining({ dateTo: "2026-12-10" })));
    const callsBefore = getAll().mock.calls.length;

    setDate("Desde", "2026-12-11");

    expect(await screen.findByRole("alert")).toHaveTextContent("La fecha «Desde» no puede ser posterior a «Hasta».");
    // Los resultados del filtro anterior se retiran cuando el rango se asienta (debounce).
    await waitFor(() => expect(screen.queryByText("Legajo 100")).not.toBeInTheDocument());
    expect(screen.queryByText("No hay alertas para los filtros seleccionados.")).not.toBeInTheDocument();
    expect(getAll().mock.calls.length).toBe(callsBefore);

    setDate("Desde", "2026-12-10");
    await waitFor(() => expect(getAll()).toHaveBeenLastCalledWith(expect.objectContaining({ dateFrom: "2026-12-10", dateTo: "2026-12-10" })));
    await screen.findByText("Legajo 100");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("sin resultados en el rango muestra el estado vacío de filtros", async () => {
    getAll().mockResolvedValueOnce(page([buildAlert()]));
    renderPage();
    await screen.findByText("Legajo 100");

    getAll().mockResolvedValue(page([]));
    setDate("Desde", "2026-01-01");

    expect(await screen.findByText("No hay alertas para los filtros seleccionados.")).toBeInTheDocument();
    expect(screen.getByText("0 jornadas con alertas · 0 alertas")).toBeInTheDocument();
  });

  it("'Cargar más' mantiene el rango y pagina con el cursor del backend", async () => {
    getAll().mockResolvedValue(page([buildAlert()], 2, "2026-12-10T10:00:00.000Z"));
    renderPage();
    await screen.findByText("Legajo 100");
    setDate("Desde", "2026-12-01");
    setDate("Hasta", "2026-12-15");
    await waitFor(() => expect(getAll()).toHaveBeenLastCalledWith(expect.objectContaining({ dateFrom: "2026-12-01", dateTo: "2026-12-15" })));

    getAll().mockResolvedValue(page([buildAlert({ id: "alert-2", workShiftId: "shift-2", employee: { id: "employee-2", legajo: "200", dni: "2", firstName: "Beto", lastName: "Diaz", status: "ACTIVO" } })], 2));
    await userEvent.click(await screen.findByRole("button", { name: "Cargar 20 más" }));

    await screen.findByText("Legajo 200");
    expect(screen.getByText("Legajo 100")).toBeInTheDocument();
    expect(getAll()).toHaveBeenLastCalledWith(expect.objectContaining({ dateFrom: "2026-12-01", dateTo: "2026-12-15", before: "2026-12-10T10:00:00.000Z" }));
  });

  it("'Limpiar' vacía Desde y Hasta y vuelve a consultar sin rango", async () => {
    getAll().mockResolvedValue(page([buildAlert()]));
    renderPage();
    await screen.findByText("Legajo 100");
    setDate("Desde", "2026-12-01");
    setDate("Hasta", "2026-12-15");
    await waitFor(() => expect(getAll()).toHaveBeenLastCalledWith(expect.objectContaining({ dateFrom: "2026-12-01", dateTo: "2026-12-15" })));

    await userEvent.click(screen.getByRole("button", { name: "Limpiar" }));

    expect((screen.getByLabelText("Desde") as HTMLInputElement).value).toBe("");
    expect((screen.getByLabelText("Hasta") as HTMLInputElement).value).toBe("");
    await waitFor(() => expect(getAll()).toHaveBeenLastCalledWith(expect.objectContaining({ dateFrom: undefined, dateTo: undefined, status: "PENDIENTE" })));
  });

  it("cambiar el rango con datos visibles no blanquea la lista mientras llega la respuesta", async () => {
    getAll().mockResolvedValueOnce(page([buildAlert()]));
    renderPage();
    await screen.findByText("Legajo 100");

    getAll().mockReturnValue(new Promise(() => undefined));
    setDate("Desde", "2026-12-01");

    expect(screen.getByText("Legajo 100")).toBeInTheDocument();
    expect(document.querySelector(".loading-table")).toBeNull();
  });
});

describe("ShiftAlertsPage — 'Cargar más' pendiente al cambiar filtros (respuestas en orden inverso)", () => {
  type ListResponse = { data: ShiftAlert[]; meta: { total: number; pageSize: number; hasMore: boolean; nextBefore: string | null } };
  const deferred = () => {
    let resolve!: (value: ListResponse) => void;
    const promise = new Promise<ListResponse>((done) => { resolve = done; });
    return { promise, resolve };
  };
  const alertOf = (legajo: string) => buildAlert({ id: `alert-${legajo}`, workShiftId: `shift-${legajo}`, employee: { id: `employee-${legajo}`, legajo, dni: legajo, firstName: "Nombre", lastName: `Apellido${legajo}`, status: "ACTIVO" } });
  const response = (legajos: string[], total: number, nextBefore: string | null = null): ListResponse => ({
    data: legajos.map(alertOf),
    meta: { total, pageSize: 20, hasMore: Boolean(nextBefore), nextBefore },
  });
  const getAll = () => vi.mocked(shiftAlertApiService.getAll);

  async function startLoadMoreThenChangeFilter(changeFilter: () => Promise<void> | void) {
    getAll().mockResolvedValueOnce(response(["100"], 40, "2026-12-01T10:00:00.000Z"));
    renderPage();
    await screen.findByText("Legajo 100");

    const stalePage = deferred();
    const freshFirstPage = deferred();
    getAll().mockReturnValueOnce(stalePage.promise).mockReturnValueOnce(freshFirstPage.promise);

    await userEvent.click(screen.getByRole("button", { name: "Cargar 20 más" }));
    await changeFilter();
    await waitFor(() => expect(getAll()).toHaveBeenCalledTimes(3));
    return { stalePage, freshFirstPage };
  }

  it("cambiar el rango con una página pendiente: la página vieja que llega después no se agrega ni pisa total ni cursor", async () => {
    const { stalePage, freshFirstPage } = await startLoadMoreThenChangeFilter(() => {
      fireEvent.change(screen.getByLabelText("Desde"), { target: { value: "2026-12-10" } });
    });
    expect(getAll().mock.calls[1]![0]).toMatchObject({ before: "2026-12-01T10:00:00.000Z" });
    expect(getAll().mock.calls[2]![0]).toMatchObject({ dateFrom: "2026-12-10" });
    expect(getAll().mock.calls[2]![0]!.before).toBeUndefined();

    // Primero llega el filtro nuevo, después la página del filtro anterior.
    freshFirstPage.resolve(response(["300"], 1));
    await screen.findByText("Legajo 300");
    stalePage.resolve(response(["200"], 40, "2026-11-30T10:00:00.000Z"));
    await new Promise((done) => setTimeout(done, 0));

    expect(screen.queryByText("Legajo 200")).not.toBeInTheDocument();
    expect(screen.queryByText("Legajo 100")).not.toBeInTheDocument();
    expect(screen.getByText("1 jornada con alertas · 1 alerta")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Cargar 20 más" })).not.toBeInTheDocument();
    expect(getAll()).toHaveBeenCalledTimes(3);
  });

  it("'Limpiar' con una página pendiente: tampoco se mezcla la página del filtro anterior", async () => {
    getAll().mockResolvedValueOnce(response(["100"], 40, "2026-12-01T10:00:00.000Z"));
    renderPage();
    await screen.findByText("Legajo 100");
    getAll().mockResolvedValueOnce(response(["110"], 30, "2026-12-10T10:00:00.000Z"));
    fireEvent.change(screen.getByLabelText("Desde"), { target: { value: "2026-12-10" } });
    await screen.findByText("Legajo 110");

    const stalePage = deferred();
    const freshFirstPage = deferred();
    getAll().mockReturnValueOnce(stalePage.promise).mockReturnValueOnce(freshFirstPage.promise);
    await userEvent.click(screen.getByRole("button", { name: "Cargar 20 más" }));
    await userEvent.click(screen.getByRole("button", { name: "Limpiar" }));
    await waitFor(() => expect(getAll()).toHaveBeenCalledTimes(4));
    expect(getAll().mock.calls[2]![0]).toMatchObject({ dateFrom: "2026-12-10", before: "2026-12-10T10:00:00.000Z" });
    expect(getAll().mock.calls[3]![0]).toMatchObject({ status: "PENDIENTE" });
    expect(getAll().mock.calls[3]![0]).not.toHaveProperty("before");
    expect(getAll().mock.calls[3]![0]!.dateFrom).toBeUndefined();
    expect(getAll().mock.calls[3]![0]!.dateTo).toBeUndefined();

    freshFirstPage.resolve(response(["400", "401"], 2));
    await screen.findByText("Legajo 401");
    stalePage.resolve(response(["200"], 30, "2026-11-30T10:00:00.000Z"));
    await new Promise((done) => setTimeout(done, 0));

    expect(screen.queryByText("Legajo 200")).not.toBeInTheDocument();
    expect(screen.queryByText("Legajo 110")).not.toBeInTheDocument();
    expect(screen.getByText("2 jornadas con alertas · 2 alertas")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Cargar 20 más" })).not.toBeInTheDocument();
  });

  it("mientras carga la primera página del filtro nuevo no se ofrece 'Cargar más' con el cursor anterior", async () => {
    getAll().mockResolvedValueOnce(response(["100"], 40, "2026-12-01T10:00:00.000Z"));
    renderPage();
    await screen.findByText("Legajo 100");
    expect(screen.getByRole("button", { name: "Cargar 20 más" })).toBeInTheDocument();

    const freshFirstPage = deferred();
    getAll().mockReturnValueOnce(freshFirstPage.promise);
    fireEvent.change(screen.getByLabelText("Desde"), { target: { value: "2026-12-10" } });

    await waitFor(() => expect(screen.queryByRole("button", { name: "Cargar 20 más" })).not.toBeInTheDocument());
    // La lista anterior sigue visible (no se blanquea) y el total no se pierde.
    expect(screen.getByText("Legajo 100")).toBeInTheDocument();
    expect(screen.getByText(/40 alertas/)).toBeInTheDocument();

    freshFirstPage.resolve(response(["300"], 25, "2026-12-10T10:00:00.000Z"));
    await screen.findByText("Legajo 300");
    getAll().mockResolvedValueOnce(response(["301"], 25));
    await userEvent.click(screen.getByRole("button", { name: "Cargar 20 más" }));
    await screen.findByText("Legajo 301");
    expect(getAll()).toHaveBeenLastCalledWith(expect.objectContaining({ dateFrom: "2026-12-10", before: "2026-12-10T10:00:00.000Z" }));
  });
});

// Mejora rápida de rendimiento: tipear una fecha pasa por valores válidos
// intermedios (año 0002, 0020, 0202...); sólo se consulta el valor asentado.
describe("ShiftAlertsPage — debounce del filtro Desde/Hasta", () => {
  const getAll = () => vi.mocked(shiftAlertApiService.getAll);
  const setDate = (label: "Desde" | "Hasta", value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

  it("los valores intermedios al tipear el año no generan consultas; sólo el valor final", async () => {
    getAll().mockResolvedValue({ data: [buildAlert()], meta: { total: 1, pageSize: 20, hasMore: false, nextBefore: null } });
    renderPage();
    await screen.findByText("Legajo 100");
    const callsBefore = getAll().mock.calls.length;

    for (const year of ["0002", "0020", "0202", "2026"]) setDate("Desde", `${year}-12-01`);

    await waitFor(() => expect(getAll()).toHaveBeenLastCalledWith(expect.objectContaining({ dateFrom: "2026-12-01" })));
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(getAll().mock.calls.length).toBe(callsBefore + 1);
  });
});

// Evaluación flexible (docs/decisions/SMART_ATTENDANCE_NOTIFICATIONS.md §B).
describe("ShiftAlertsPage — evaluación flexible", () => {
  it.each([
    ["POSIBLE_INGRESO_TARDE", "Posible llegada tarde"],
    ["POSIBLE_SALIDA_ANTICIPADA", "Posible salida anticipada"],
    ["HORARIO_NO_IDENTIFICADO", "Horario no identificado"],
  ] as const)("%s se muestra con su nombre, nunca con el código", async (type, label) => {
    vi.mocked(shiftAlertApiService.getAll).mockResolvedValue({ data: [buildAlert({ type, status: "PENDIENTE" })], meta: { total: 1, pageSize: 20, hasMore: false, nextBefore: null } });

    renderPage();

    expect((await screen.findAllByText(label)).length).toBeGreaterThan(0);
    expect(screen.queryByText(type)).not.toBeInTheDocument();
  });
});

describe("ShiftAlertsPage — duración de la diferencia", () => {
  it.each([
    [0, "0 min"], [10, "+10 min"], [50, "+50 min"], [59, "+59 min"], [60, "+1 h"],
    [61, "+1 h 1 min"], [75, "+1 h 15 min"], [120, "+2 h"], [135, "+2 h 15 min"], [-75, "-1 h 15 min"],
  ])("%i minutos se muestra %s", async (differenceMinutes, label) => {
    vi.mocked(shiftAlertApiService.getAll).mockResolvedValue({ data: [buildAlert({ type: "INGRESO_TARDE", differenceMinutes })], meta: { total: 1, pageSize: 20, hasMore: false, nextBefore: null } });

    renderPage();

    expect((await screen.findAllByText(label)).length).toBeGreaterThan(0);
  });
});
