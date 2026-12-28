import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { FinnegansExportPage } from "./FinnegansExportPage";
import { ApiError } from "../services/api/apiClient";
import {
  finnegansExportApiService,
  type FinnegansBatchComposition,
  type FinnegansExportBatchSummary,
  type FinnegansExportHistoryEntry,
  type FinnegansExportPreview,
  type FinnegansExportRequest,
  type FinnegansExportResult,
  type FinnegansImportRow,
  type FinnegansPreviewEntry,
  type FinnegansReviewEntry,
  type FinnegansSelectionReview,
} from "../services/api/finnegansExportApiService";
import { noveltyApiService, type NoveltyCorrectionSource } from "../services/api/noveltyApiService";
import { employeeApiService } from "../services/api/employeeApiService";
import type { Employee } from "../types";
import { currentMonthPeriod } from "../utils/period";
import { downloadFinnegansImportXls } from "../utils/finnegansExportFile";

// FN6-4: exportación selectiva. La vista previa sirve para elegir; el modal
// muestra lo que devolvió /review y la exportación envía su huella.

const initialPeriod = currentMonthPeriod();
const [initialYear, initialMonth] = initialPeriod.split("-").map(Number);
const changedPeriod = initialMonth === 12 ? `${initialYear + 1}-01` : `${initialYear}-${String(initialMonth + 1).padStart(2, "0")}`;
const lastDayOfPeriod = new Date(Date.UTC(initialYear!, initialMonth!, 0)).toISOString().slice(0, 10);

const mockUseAuth = vi.fn();
vi.mock("../context/AuthContext", () => ({ useAuth: () => mockUseAuth() }));

vi.mock("../services/api/finnegansExportApiService", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/api/finnegansExportApiService")>();
  return {
    ...actual,
    finnegansExportApiService: {
      ...actual.finnegansExportApiService,
      getPreview: vi.fn(),
      reviewSelection: vi.fn(),
      exportDefinitive: vi.fn(),
      getHistory: vi.fn(),
      getHistoryDetail: vi.fn(),
    },
  };
});

// FN6-5: el formulario de corrección tiene sus propias pruebas (NoveltyModal.test.tsx);
// acá sólo importa qué recibe y qué pasa al guardar o cerrar.
vi.mock("../services/api/noveltyApiService", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/api/noveltyApiService")>();
  return { ...actual, noveltyApiService: { ...actual.noveltyApiService, getForCorrection: vi.fn() } };
});
vi.mock("../services/api/employeeApiService", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/api/employeeApiService")>();
  return { ...actual, employeeApiService: { ...actual.employeeApiService, getById: vi.fn() } };
});
vi.mock("../components/novelties/NoveltyModal", () => ({
  NoveltyModal: (props: { employees: Array<{ id: string }>; correction?: { id: string }; correctionReasons?: readonly string[]; close: () => void; saved: (items: unknown[]) => void }) => (
    <div role="dialog" aria-label="Corregir novedad">
      <span>{`corrigiendo ${props.correction?.id} de ${props.employees.map((employee) => employee.id).join(",")}`}</span>
      <span>{`motivos: ${(props.correctionReasons ?? []).join(",")}`}</span>
      <button onClick={() => props.saved([])}>Guardar corrección</button>
      <button onClick={props.close}>Cancelar</button>
    </div>
  ),
}));

// FN4 §20: el límite de filas se baja en las pruebas para no renderizar 65.536 filas.
const fileLimits = vi.hoisted(() => ({ maxRows: 65_535 }));
vi.mock("../utils/finnegansExportFile", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../utils/finnegansExportFile")>();
  return {
    ...actual,
    get FINNEGANS_XLS_MAX_DATA_ROWS() { return fileLimits.maxRows; },
    downloadFinnegansImportXls: vi.fn(actual.downloadFinnegansImportXls),
  };
});

const XLSX_WRITE = vi.fn();
vi.mock("xlsx", () => ({
  utils: { aoa_to_sheet: vi.fn(() => ({})), book_new: vi.fn(() => ({})), book_append_sheet: vi.fn() },
  writeFile: (...args: unknown[]) => XLSX_WRITE(...args),
}));

const service = vi.mocked(finnegansExportApiService);
const noveltyService = vi.mocked(noveltyApiService);
const employeeService = vi.mocked(employeeApiService);

function importRow(overrides: Partial<FinnegansImportRow> = {}): FinnegansImportRow {
  return {
    LEGAJO: "100",
    NOVEDAD: "VAC",
    CENTROCOSTO: "",
    VALOR1: "5",
    DATOADICIONAL: "",
    FECHAAPLICACION: "31/08/2026",
    FECHADESDE: "01/08/2026",
    FECHAHASTA: "05/08/2026",
    DESCRIPCION: "",
    employeeName: "Gomez, Ana",
    detail: "Vacaciones",
    aviso: null,
    ...overrides,
  };
}

type EntryOverrides = Partial<Omit<FinnegansPreviewEntry, "row" | "exportState">> & { row?: Partial<FinnegansImportRow>; exportState?: Partial<FinnegansPreviewEntry["exportState"]> };

function entry(noveltyId: string, overrides: EntryOverrides = {}): FinnegansPreviewEntry {
  const { row, exportState, ...rest } = overrides;
  return {
    noveltyId,
    row: importRow({ sourceId: noveltyId, ...row }),
    exportable: true,
    reasonCodes: [],
    fixes: [],
    noveltyTypeId: "type-1",
    employeeId: `emp-${noveltyId}`,
    rangeInProgress: false,
    exportState: { status: "NEW", fileCount: 0, lastBatchId: null, ...exportState },
    ...rest,
  };
}

function buildPreview(entries: FinnegansPreviewEntry[], overrides: Partial<FinnegansExportPreview> = {}): FinnegansExportPreview {
  const blocked = entries.filter((item) => !item.exportable).length;
  return {
    period: initialPeriod,
    applicationDate: lastDayOfPeriod,
    entries,
    readiness: { ready: blocked === 0, totalRows: entries.length, readyRows: entries.length - blocked, blockedRows: blocked, reasons: [] },
    hash: "hash-1",
    lastExport: null,
    exportBatches: [],
    retired: [],
    ...overrides,
  };
}

function reviewOf(entries: Array<FinnegansPreviewEntry | FinnegansReviewEntry>, overrides: Partial<FinnegansSelectionReview> = {}): FinnegansSelectionReview {
  const reviewEntries = entries.map(({ noveltyId, row, exportState, rangeInProgress }) => ({ noveltyId, row, exportState, rangeInProgress }));
  const composition: FinnegansBatchComposition = {
    new: reviewEntries.filter((item) => item.exportState.status === "NEW").length,
    reexportedUnchanged: reviewEntries.filter((item) => item.exportState.status === "EXPORTED").length,
    reexportedModified: reviewEntries.filter((item) => item.exportState.status === "MODIFIED").length,
  };
  return {
    period: initialPeriod,
    applicationDate: lastDayOfPeriod,
    selectionHash: "sel-1",
    confirmationFingerprint: "fp-1",
    selectedCount: reviewEntries.length,
    composition,
    rangeInProgressCount: reviewEntries.filter((item) => item.rangeInProgress).length,
    requiresReexportConfirmation: composition.reexportedUnchanged + composition.reexportedModified > 0,
    warnings: { total: 0, overlappingRanges: 0, sameDates: 0, identicalRows: 0 },
    entries: reviewEntries,
    ...overrides,
  };
}

function batchSummary(overrides: Partial<FinnegansExportBatchSummary> = {}): FinnegansExportBatchSummary {
  return {
    id: "batch-1",
    version: 1,
    format: "XLS",
    layout: "FINNEGANS_IMPORT_V1",
    applicationDate: lastDayOfPeriod,
    createdAt: "2026-09-16T14:20:00.000Z",
    createdByName: "RRHH",
    rowCount: 1,
    reason: null,
    isReexport: false,
    sameAsPrevious: false,
    ...overrides,
  };
}

function exportResult(rows: FinnegansImportRow[], composition: FinnegansBatchComposition, batch: Partial<FinnegansExportBatchSummary> = {}): FinnegansExportResult {
  return {
    period: initialPeriod,
    import: { applicationDate: lastDayOfPeriod, rows, warnings: { total: 0, overlappingRanges: 0, sameDates: 0, identicalRows: 0 } },
    readiness: { ready: true, totalRows: rows.length, readyRows: rows.length, blockedRows: 0, reasons: [] },
    batch: { ...batchSummary({ rowCount: rows.length, ...batch }), diff: null, composition },
  };
}

function historyEntry(overrides: Partial<FinnegansExportBatchSummary>, composition: FinnegansBatchComposition): FinnegansExportHistoryEntry {
  return { ...batchSummary(overrides), diff: null, composition };
}

const apiError = (status: number, code: string, message = "Mensaje técnico del servidor") => new ApiError(message, code, status);

function renderPage() {
  return render(
    <MemoryRouter>
      <FinnegansExportPage />
    </MemoryRouter>,
  );
}

// A y B sin exportar; C exportada; D modificada; E sin exportar pero bloqueada.
const A = entry("nov-a", { row: { employeeName: "Gomez, Ana", LEGAJO: "100" } });
const B = entry("nov-b", { row: { employeeName: "Perez, Luis", LEGAJO: "200", NOVEDAD: "LIC" } });
const C = entry("nov-c", { row: { employeeName: "Diaz, Eva", LEGAJO: "300" }, exportState: { status: "EXPORTED", fileCount: 1, lastBatchId: "batch-1" } });
const D = entry("nov-d", { row: { employeeName: "Ruiz, Tomas", LEGAJO: "400" }, exportState: { status: "MODIFIED", fileCount: 2, lastBatchId: "batch-1" } });
const E = entry("nov-e", { row: { employeeName: "Sosa, Ines", LEGAJO: "500", VALOR1: "" }, exportable: false, reasonCodes: ["MISSING_HOURS_QUANTITY"] });
const BATCH_REF = { id: "batch-1", version: 1, createdAt: "2026-09-16T14:20:00.000Z", createdByName: "Marta RRHH" };
const fullPreview = () => buildPreview([A, B, C, D, E], { exportBatches: [BATCH_REF] });

const table = () => screen.getByRole("table", { name: "Novedades del período" });
const dialog = () => screen.getByRole("dialog");
const reviewButton = () => screen.getByRole("button", { name: /revisar y generar/i });
const checkboxFor = (name: string) => within(table()).getByRole("checkbox", { name: new RegExp(name) });
const lastExportRequest = (): FinnegansExportRequest => service.exportDefinitive.mock.lastCall![0];

beforeEach(() => {
  vi.clearAllMocks();
  fileLimits.maxRows = 65_535;
  mockUseAuth.mockReturnValue({ user: { id: "user-1", name: "RRHH", email: "rrhh@test.com", password: "", role: "Nivel 1 - RRHH", status: "Activo" } });
  service.getHistory.mockResolvedValue({ period: initialPeriod, batches: [] });
});

describe("FinnegansExportPage — selección (FN6-4)", () => {
  it("carga inicial: loading grande, sólo consulta la vista previa y nunca exporta al montar", async () => {
    let resolvePreview!: (value: FinnegansExportPreview) => void;
    service.getPreview.mockReturnValue(new Promise((resolve) => { resolvePreview = resolve; }));
    renderPage();
    expect(document.querySelector(".skeleton-bar")).not.toBeNull();

    resolvePreview(fullPreview());
    await screen.findByText("Gomez, Ana");
    expect(document.querySelector(".skeleton-bar")).toBeNull();
    expect(service.getPreview).toHaveBeenCalledWith(initialPeriod, {});
    expect(service.reviewSelection).not.toHaveBeenCalled();
    expect(service.exportDefinitive).not.toHaveBeenCalled();
    expect(XLSX_WRITE).not.toHaveBeenCalled();
  });

  it("por defecto elige las exportables sin exportar y muestra el filtro «Sin exportar» con los conteos", async () => {
    service.getPreview.mockResolvedValue(fullPreview());
    renderPage();
    await screen.findByText("Gomez, Ana");

    expect(screen.getByRole("tab", { name: "Sin exportar (3)" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("tab", { name: "Modificadas (1)" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Exportadas (1)" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Todas (5)" })).toBeInTheDocument();
    expect(checkboxFor("Gomez, Ana")).toBeChecked();
    expect(checkboxFor("Perez, Luis")).toBeChecked();
    expect(screen.queryByText("Diaz, Eva")).not.toBeInTheDocument();
    expect(screen.getByText(/2 elegidas de 4 exportables/)).toBeInTheDocument();
    expect(reviewButton()).toHaveTextContent("Revisar y generar (2)");
  });

  it("los filtros muestran cuántas veces salió cada novedad, cuándo y quién generó el último archivo", async () => {
    service.getPreview.mockResolvedValue(fullPreview());
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Gomez, Ana");

    await user.click(screen.getByRole("tab", { name: "Exportadas (1)" }));
    expect(within(table()).getByText("Diaz, Eva")).toBeInTheDocument();
    expect(within(table()).queryByText("Gomez, Ana")).not.toBeInTheDocument();
    expect(within(table()).getByText("1 archivo · versión 1")).toBeInTheDocument();
    expect(within(table()).getByText("Marta RRHH")).toBeInTheDocument();
    expect(checkboxFor("Diaz, Eva")).not.toBeChecked();
    // Las elegidas que no se ven en este filtro se siguen contando.
    expect(screen.getByText(/2 no se ven con este filtro/)).toBeInTheDocument();

    await user.click(screen.getByRole("tab", { name: "Modificadas (1)" }));
    expect(within(table()).getByText("Modificada")).toBeInTheDocument();
    expect(within(table()).getByText("2 archivos · versión 1")).toBeInTheDocument();
  });

  it("elegir una, todas, sólo las sin exportar o ninguna; la casilla general marca las visibles", async () => {
    service.getPreview.mockResolvedValue(fullPreview());
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Gomez, Ana");
    await user.click(screen.getByRole("tab", { name: "Todas (5)" }));

    await user.click(checkboxFor("Diaz, Eva"));
    expect(reviewButton()).toHaveTextContent("(3)");

    await user.click(screen.getByRole("button", { name: "Limpiar" }));
    expect(reviewButton()).toHaveTextContent("(0)");
    expect(reviewButton()).toBeDisabled();

    await user.click(screen.getByRole("button", { name: "Elegir todas" }));
    expect(reviewButton()).toHaveTextContent("(4)");
    expect(checkboxFor("Sosa, Ines")).not.toBeChecked();

    await user.click(screen.getByRole("button", { name: "Elegir sin exportar" }));
    expect(reviewButton()).toHaveTextContent("(2)");

    const general = screen.getByRole("checkbox", { name: /elegidas de 4 exportables/ }) as HTMLInputElement;
    expect(general.indeterminate).toBe(true);
    await user.click(general);
    expect(reviewButton()).toHaveTextContent("(4)");
    await user.click(general);
    expect(reviewButton()).toHaveTextContent("(0)");
  });

  it("una novedad que no se puede exportar queda sin casilla habilitada y explica por qué, sin códigos técnicos", async () => {
    service.getPreview.mockResolvedValue(fullPreview());
    renderPage();
    await screen.findByText("Sosa, Ines");

    expect(within(table()).getByRole("checkbox", { name: /No se puede exportar Sosa, Ines/ })).toBeDisabled();
    expect(within(table()).getByText("Falta la cantidad de horas.")).toBeInTheDocument();
    expect(screen.getByText("1 novedad no se puede exportar todavía", { exact: false })).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/MISSING_|FINNEGANS_|nov-e/);
  });

  it("avisa cuando una novedad elegida tiene el rango en curso, sin impedir exportarla", async () => {
    service.getPreview.mockResolvedValue(buildPreview([entry("nov-a", { rangeInProgress: true })]));
    renderPage();
    await screen.findByText("Gomez, Ana");
    expect(within(table()).getByText("Rango en curso")).toBeInTheDocument();
    expect(screen.getByText(/1 novedad elegida tiene un rango que todavía no terminó/)).toBeInTheDocument();
    expect(reviewButton()).toBeEnabled();
  });

  it("anticipa que elegir novedades ya exportadas exige confirmar la reexportación", async () => {
    service.getPreview.mockResolvedValue(fullPreview());
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Gomez, Ana");
    expect(screen.queryByText(/novedad elegida ya salió en un archivo/)).not.toBeInTheDocument();
    await user.click(screen.getByRole("tab", { name: "Exportadas (1)" }));
    await user.click(checkboxFor("Diaz, Eva"));
    expect(screen.getByText(/1 novedad elegida ya salió en un archivo/)).toBeInTheDocument();
  });

  it("muestra las novedades exportadas que después se rechazaron o eliminaron, aclarando que Finnegans no se corrige solo", async () => {
    service.getPreview.mockResolvedValue(buildPreview([A], {
      exportBatches: [BATCH_REF],
      retired: [{ reason: "REJECTED", sourceId: "nov-x", employeeId: "emp-x", legajo: "900", employeeName: "Rios, Pablo", detail: "Licencia", noveltyCode: "LIC", value1: "3", validFrom: "02/08/2026", validTo: "04/08/2026", fileCount: 1, lastBatchId: "batch-1" }],
    }));
    renderPage();
    const section = (await screen.findByText("Exportadas que ya no corresponden")).closest("section") ?? document.body;
    expect(within(section as HTMLElement).getByText("Rios, Pablo")).toBeInTheDocument();
    expect(within(section as HTMLElement).getByText("Rechazada")).toBeInTheDocument();
    expect(within(section as HTMLElement).getByText(/Generar el archivo no la quita de Finnegans/)).toBeInTheDocument();
    expect(within(section as HTMLElement).getByText(/Incluida en 1 archivo · último: versión 1/)).toBeInTheDocument();
  });

  it("la búsqueda filtra por legajo, persona, código o detalle", async () => {
    service.getPreview.mockResolvedValue(fullPreview());
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Gomez, Ana");
    await user.type(screen.getByPlaceholderText(/buscar por legajo/i), "LIC");
    expect(within(table()).getByText("Perez, Luis")).toBeInTheDocument();
    expect(within(table()).queryByText("Gomez, Ana")).not.toBeInTheDocument();
    expect(screen.getByText(/1 no se ve con este filtro/)).toBeInTheDocument();
  });
});

describe("FinnegansExportPage — revisión y archivo (FN6-4)", () => {
  it("el modal muestra las filas exactas de /review (no las de la vista previa) y marca las que cambiaron", async () => {
    service.getPreview.mockResolvedValue(fullPreview());
    // Entre la vista previa y la revisión cambió el valor de Ana.
    const reviewedA = entry("nov-a", { row: { VALOR1: "8", DESCRIPCION: "Reposo médico" } });
    service.reviewSelection.mockResolvedValue(reviewOf([reviewedA, B]));
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Gomez, Ana");

    await user.click(reviewButton());
    expect(service.reviewSelection).toHaveBeenCalledWith({ period: initialPeriod, applicationDate: lastDayOfPeriod, noveltyIds: ["nov-a", "nov-b"] });
    const modal = within(dialog());
    const rows = within(modal.getByRole("table", { name: "Filas que se van a exportar" })).getAllByRole("row");
    expect(rows).toHaveLength(3);
    expect(within(rows[1]!).getByText("8")).toBeInTheDocument();
    expect(within(rows[1]!).getByText("Cambió")).toBeInTheDocument();
    expect(within(rows[2]!).queryByText("Cambió")).not.toBeInTheDocument();
    expect(modal.getByText(/1 fila cambió desde que armaste la selección/)).toBeInTheDocument();
    expect(modal.getByText("2 novedades: 2 nuevas")).toBeInTheDocument();
    expect(modal.getByText(/Generarlo no las importa en Finnegans/)).toBeInTheDocument();
    // Privacidad: la descripción de la revisión también llega oculta.
    expect(modal.queryByText("Reposo médico")).not.toBeInTheDocument();
    await user.click(modal.getByRole("button", { name: /mostrar descripciones/i }));
    expect(modal.getByText("Reposo médico")).toBeInTheDocument();
  });

  it("sin reexportaciones: no pide confirmación ni motivo, envía la huella revisada y descarga lo que devolvió el backend", async () => {
    service.getPreview.mockResolvedValue(fullPreview());
    service.reviewSelection.mockResolvedValue(reviewOf([A, B]));
    const exportedRows = [importRow({ sourceId: "nov-a", LEGAJO: "100" }), importRow({ sourceId: "nov-b", LEGAJO: "200" })];
    service.exportDefinitive.mockResolvedValue(exportResult(exportedRows, { new: 2, reexportedUnchanged: 0, reexportedModified: 0 }, { version: 3 }));
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Gomez, Ana");
    await user.click(reviewButton());

    expect(within(dialog()).queryByRole("checkbox")).not.toBeInTheDocument();
    expect(within(dialog()).queryByLabelText(/motivo/i)).not.toBeInTheDocument();
    const previewCalls = service.getPreview.mock.calls.length;
    const historyCalls = service.getHistory.mock.calls.length;
    await user.click(within(dialog()).getByRole("button", { name: "Generar archivo XLS" }));

    expect(service.exportDefinitive).toHaveBeenCalledTimes(1);
    const request = lastExportRequest();
    expect(request).toEqual({ period: initialPeriod, noveltyIds: ["nov-a", "nov-b"], applicationDate: lastDayOfPeriod, confirmationFingerprint: "fp-1", idempotencyKey: expect.any(String) });
    await waitFor(() => expect(downloadFinnegansImportXls).toHaveBeenCalledWith(exportedRows, initialPeriod));
    expect(await screen.findByRole("status")).toHaveTextContent(/Se generó el archivo XLS \(versión 3\) con 2 novedades: 2 nuevas\. Recordá importarlo en Finnegans/);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    await waitFor(() => expect(service.getPreview.mock.calls.length).toBe(previewCalls + 1));
    expect(service.getHistory.mock.calls.length).toBe(historyCalls + 1);
  });

  it("después de generar, la selección vuelve a las que siguen sin exportar", async () => {
    service.getPreview.mockResolvedValueOnce(fullPreview());
    service.reviewSelection.mockResolvedValue(reviewOf([A]));
    service.exportDefinitive.mockResolvedValue(exportResult([A.row], { new: 1, reexportedUnchanged: 0, reexportedModified: 0 }));
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Gomez, Ana");
    await user.click(checkboxFor("Perez, Luis"));
    // La vista previa nueva: A ya exportada, B sigue sin exportar.
    const exportedA = entry("nov-a", { row: A.row, exportState: { status: "EXPORTED", fileCount: 1, lastBatchId: "batch-1" } });
    service.getPreview.mockResolvedValueOnce(buildPreview([exportedA, B, C, D, E], { exportBatches: [BATCH_REF] }));

    await user.click(reviewButton());
    await user.click(within(dialog()).getByRole("button", { name: "Generar archivo XLS" }));
    await waitFor(() => expect(checkboxFor("Perez, Luis")).toBeChecked());
    expect(reviewButton()).toHaveTextContent("(1)");
  });

  it("con reexportaciones: exige confirmar e indicar el motivo, y los envía", async () => {
    service.getPreview.mockResolvedValue(fullPreview());
    service.reviewSelection.mockResolvedValue(reviewOf([A, C]));
    service.exportDefinitive.mockResolvedValue(exportResult([A.row, C.row], { new: 1, reexportedUnchanged: 1, reexportedModified: 0 }, { version: 2, reason: "Corrección de días" }));
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Gomez, Ana");
    await user.click(screen.getByRole("tab", { name: "Exportadas (1)" }));
    await user.click(checkboxFor("Diaz, Eva"));
    await user.click(screen.getByRole("tab", { name: "Sin exportar (3)" }));
    await user.click(checkboxFor("Perez, Luis"));
    await user.click(reviewButton());

    const modal = within(dialog());
    expect(modal.getByText(/1 novedad ya está en archivos generados de este período/)).toBeInTheDocument();
    const generate = modal.getByRole("button", { name: "Generar archivo XLS" });
    expect(generate).toBeDisabled();
    await user.click(modal.getByRole("checkbox", { name: /quiero incluirlas de nuevo/i }));
    expect(generate).toBeDisabled();
    await user.type(modal.getByLabelText(/motivo de la reexportación/i), "Abc");
    expect(generate).toBeDisabled();
    await user.type(modal.getByLabelText(/motivo de la reexportación/i), " de días ");
    expect(generate).toBeEnabled();
    await user.click(generate);

    expect(lastExportRequest()).toMatchObject({ noveltyIds: ["nov-a", "nov-c"], acknowledgePreviouslyExported: true, reexportReason: "Abc de días" });
  });

  it("doble click: una sola exportación", async () => {
    service.getPreview.mockResolvedValue(fullPreview());
    service.reviewSelection.mockResolvedValue(reviewOf([A, B]));
    let resolveExport!: (value: FinnegansExportResult) => void;
    service.exportDefinitive.mockReturnValue(new Promise((resolve) => { resolveExport = resolve; }));
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Gomez, Ana");
    await user.click(reviewButton());

    const generate = within(dialog()).getByRole("button", { name: "Generar archivo XLS" });
    fireEvent.click(generate);
    fireEvent.click(generate);
    expect(service.exportDefinitive).toHaveBeenCalledTimes(1);
    expect(within(dialog()).getByRole("button", { name: /generando/i })).toBeDisabled();
    expect(within(dialog()).getByRole("button", { name: "Cancelar" })).toBeDisabled();
    resolveExport(exportResult([A.row, B.row], { new: 2, reexportedUnchanged: 0, reexportedModified: 0 }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("error de conexión: no sabe si se generó; el reintento reenvía el mismo pedido con la misma key", async () => {
    service.getPreview.mockResolvedValue(fullPreview());
    service.reviewSelection.mockResolvedValue(reviewOf([A, C]));
    service.exportDefinitive
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockRejectedValueOnce(apiError(503, "SERVICE_UNAVAILABLE"))
      .mockResolvedValueOnce(exportResult([A.row, C.row], { new: 1, reexportedUnchanged: 1, reexportedModified: 0 }));
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Gomez, Ana");
    await user.click(screen.getByRole("button", { name: "Elegir todas" }));
    service.reviewSelection.mockResolvedValue(reviewOf([A, C]));
    await user.click(reviewButton());
    const modal = within(dialog());
    await user.click(modal.getByRole("checkbox", { name: /quiero incluirlas de nuevo/i }));
    await user.type(modal.getByLabelText(/motivo de la reexportación/i), "Corrección");
    await user.click(modal.getByRole("button", { name: "Generar archivo XLS" }));

    expect(await modal.findByText(/No pudimos confirmar si el archivo se generó/)).toBeInTheDocument();
    expect(XLSX_WRITE).not.toHaveBeenCalled();
    const first = lastExportRequest();
    // El pedido queda fijo: no se puede cambiar el motivo entre reintentos.
    expect(modal.getByLabelText(/motivo de la reexportación/i)).toBeDisabled();
    await user.click(modal.getByRole("button", { name: "Reintentar" }));
    await modal.findByText(/No pudimos confirmar si el archivo se generó/);
    await user.click(modal.getByRole("button", { name: "Reintentar" }));

    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(service.exportDefinitive).toHaveBeenCalledTimes(3);
    for (const [request] of service.exportDefinitive.mock.calls) expect(request).toEqual(first);
    expect(first).toMatchObject({ acknowledgePreviouslyExported: true, reexportReason: "Corrección" });
  });

  it("cerrar sin saber si se generó: actualiza la tabla y vuelve a elegir sólo las que siguen sin exportar", async () => {
    service.getPreview.mockResolvedValueOnce(fullPreview());
    service.reviewSelection.mockResolvedValue(reviewOf([A, B]));
    service.exportDefinitive.mockRejectedValue(new TypeError("Failed to fetch"));
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Gomez, Ana");
    await user.click(reviewButton());
    await user.click(within(dialog()).getByRole("button", { name: "Generar archivo XLS" }));
    await within(dialog()).findByText(/No pudimos confirmar si el archivo se generó/);

    // El archivo sí se había generado: A y B ya figuran exportadas.
    const exported = (item: FinnegansPreviewEntry) => entry(item.noveltyId, { row: item.row, exportState: { status: "EXPORTED", fileCount: 1, lastBatchId: "batch-1" } });
    service.getPreview.mockResolvedValueOnce(buildPreview([exported(A), exported(B), C, D, E, entry("nov-f", { row: { employeeName: "Paz, Leo" } })], { exportBatches: [BATCH_REF] }));
    await user.click(within(dialog()).getByRole("button", { name: "Cancelar" }));
    await screen.findByText("Paz, Leo");
    expect(reviewButton()).toHaveTextContent("(1)");
    expect(checkboxFor("Paz, Leo")).toBeChecked();
    expect(XLSX_WRITE).not.toHaveBeenCalled();
  });

  it("CONTENT_CHANGED: invalida la confirmación, oculta las filas revisadas y pide una revisión nueva con otra key", async () => {
    service.getPreview.mockResolvedValue(fullPreview());
    service.reviewSelection.mockResolvedValueOnce(reviewOf([A, B])).mockResolvedValueOnce(reviewOf([A, B], { confirmationFingerprint: "fp-2" }));
    service.exportDefinitive
      .mockRejectedValueOnce(apiError(409, "FINNEGANS_EXPORT_CONTENT_CHANGED"))
      .mockResolvedValueOnce(exportResult([A.row, B.row], { new: 2, reexportedUnchanged: 0, reexportedModified: 0 }));
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Gomez, Ana");
    await user.click(reviewButton());
    await user.click(within(dialog()).getByRole("button", { name: "Generar archivo XLS" }));

    const modal = within(dialog());
    expect(await modal.findByText("⚠ La revisión ya no está vigente")).toBeInTheDocument();
    expect(modal.getByText(/La confirmación anterior ya no vale/)).toBeInTheDocument();
    expect(modal.queryByRole("table")).not.toBeInTheDocument();
    expect(modal.queryByRole("button", { name: "Generar archivo XLS" })).not.toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/FINNEGANS_|Mensaje técnico/);
    const firstKey = lastExportRequest().idempotencyKey;

    await user.click(modal.getByRole("button", { name: "Revisar de nuevo" }));
    expect(service.reviewSelection).toHaveBeenCalledTimes(2);
    expect(service.reviewSelection).toHaveBeenLastCalledWith({ period: initialPeriod, applicationDate: lastDayOfPeriod, noveltyIds: ["nov-a", "nov-b"] });
    await user.click(await within(dialog()).findByRole("button", { name: "Generar archivo XLS" }));

    expect(lastExportRequest()).toMatchObject({ confirmationFingerprint: "fp-2" });
    expect(lastExportRequest().idempotencyKey).not.toBe(firstKey);
  });

  it("cada revisión nueva usa una key nueva; cerrar sin cambios no recarga la vista previa", async () => {
    service.getPreview.mockResolvedValue(fullPreview());
    service.reviewSelection.mockResolvedValue(reviewOf([A, B]));
    service.exportDefinitive.mockRejectedValue(apiError(403, "FORBIDDEN"));
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Gomez, Ana");
    const previewCalls = service.getPreview.mock.calls.length;

    await user.click(reviewButton());
    await user.click(within(dialog()).getByRole("button", { name: "Generar archivo XLS" }));
    expect(await within(dialog()).findByText("Tu usuario ya no tiene permiso para generar archivos de Finnegans.")).toBeInTheDocument();
    const firstKey = lastExportRequest().idempotencyKey;
    await user.click(within(dialog()).getByRole("button", { name: "Cancelar" }));
    expect(service.getPreview.mock.calls.length).toBe(previewCalls);

    await user.click(reviewButton());
    await user.click(within(dialog()).getByRole("button", { name: "Generar archivo XLS" }));
    await within(dialog()).findByText(/ya no tiene permiso/);
    expect(lastExportRequest().idempotencyKey).not.toBe(firstKey);
  });

  it("SELECTION_NOT_EXPORTABLE: cierra la revisión, actualiza la tabla y quita de la selección lo que ya no se puede exportar", async () => {
    service.getPreview.mockResolvedValueOnce(fullPreview());
    service.reviewSelection.mockResolvedValue(reviewOf([A, B]));
    service.exportDefinitive.mockRejectedValue(apiError(409, "FINNEGANS_EXPORT_SELECTION_NOT_EXPORTABLE"));
    const blockedB = entry("nov-b", { row: B.row, exportable: false, reasonCodes: ["MISSING_LINK"] });
    service.getPreview.mockResolvedValueOnce(buildPreview([A, blockedB, C, D, E], { exportBatches: [BATCH_REF] }));
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Gomez, Ana");
    await user.click(reviewButton());
    await user.click(within(dialog()).getByRole("button", { name: "Generar archivo XLS" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(/ya no se pueden exportar/);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    await waitFor(() => expect(within(table()).getByRole("checkbox", { name: /No se puede exportar Perez, Luis/ })).not.toBeChecked());
    expect(checkboxFor("Gomez, Ana")).toBeChecked();
    expect(reviewButton()).toHaveTextContent("(1)");
    expect(within(table()).getByText("El tipo de novedad no tiene código Finnegans.")).toBeInTheDocument();
  });

  it("si la revisión falla, no abre el modal y explica qué pasó", async () => {
    service.getPreview.mockResolvedValue(fullPreview());
    service.reviewSelection.mockRejectedValueOnce(new TypeError("Failed to fetch")).mockRejectedValueOnce(apiError(422, "FINNEGANS_EXPORT_TOO_MANY_CANDIDATES", "El período tiene demasiadas novedades para revisarlas juntas."));
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Gomez, Ana");

    await user.click(reviewButton());
    expect(await screen.findByRole("alert")).toHaveTextContent("No pudimos revisar la selección. Revisá la conexión e intentá nuevamente.");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    await user.click(reviewButton());
    expect(await screen.findByRole("alert")).toHaveTextContent("El período tiene demasiadas novedades para revisarlas juntas.");
  });

  it("archivo generado pero descarga fallida: informa que la versión quedó registrada y no invita a generarla de nuevo", async () => {
    service.getPreview.mockResolvedValue(fullPreview());
    service.reviewSelection.mockResolvedValue(reviewOf([A, B]));
    service.exportDefinitive.mockResolvedValue(exportResult([A.row, B.row], { new: 2, reexportedUnchanged: 0, reexportedModified: 0 }, { version: 4 }));
    vi.mocked(downloadFinnegansImportXls).mockRejectedValueOnce(new Error("disco lleno"));
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Gomez, Ana");
    await user.click(reviewButton());
    await user.click(within(dialog()).getByRole("button", { name: "Generar archivo XLS" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("La versión 4 quedó registrada, pero no se pudo descargar el archivo. Descargala desde el historial; no hace falta generarla de nuevo.");
    expect(service.exportDefinitive).toHaveBeenCalledTimes(1);
  });

  it("límites del XLS sobre lo elegido: demasiadas filas o una celda demasiado larga bloquean la revisión", async () => {
    fileLimits.maxRows = 1;
    service.getPreview.mockResolvedValue(buildPreview([A, entry("nov-b", { row: { employeeName: "Perez, Luis", DESCRIPCION: "x".repeat(4_111) } })]));
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Gomez, Ana");

    expect(screen.getByText("El archivo XLS admite hasta 1 novedades y elegiste 2. Elegí menos y generá el archivo en partes.")).toBeInTheDocument();
    expect(screen.getByText(/la columna DESCRIPCION de la fila 2 tiene 4\.111 caracteres/i)).toBeInTheDocument();
    expect(reviewButton()).toBeDisabled();
    await user.click(checkboxFor("Perez, Luis"));
    expect(reviewButton()).toBeEnabled();
  });
});

describe("FinnegansExportPage — Codex 2/3 (P2)", () => {
  it("P2-1: marca cambios concurrentes que no tocan el archivo (otra exportación, nombre) y al cancelar actualiza la tabla", async () => {
    service.getPreview.mockResolvedValue(fullPreview());
    // Entre la vista previa y la revisión: otra persona exportó a Ana y a Luis le cambiaron el nombre.
    const exportedA = entry("nov-a", { row: A.row, exportState: { status: "EXPORTED", fileCount: 1, lastBatchId: "batch-1" } });
    const renamedB = entry("nov-b", { row: { ...B.row, employeeName: "Perez, Luis Alberto" } });
    service.reviewSelection.mockResolvedValue(reviewOf([exportedA, renamedB]));
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Gomez, Ana");
    const previewCalls = service.getPreview.mock.calls.length;

    await user.click(reviewButton());
    const modal = within(dialog());
    expect(modal.getAllByText("Cambió")).toHaveLength(2);
    expect(modal.getByText(/2 filas cambiaron desde que armaste la selección/)).toBeInTheDocument();
    expect(modal.getByText("Exportada")).toBeInTheDocument();
    expect(modal.getByText(/1 novedad ya está en archivos generados/)).toBeInTheDocument();

    await user.click(modal.getByRole("button", { name: "Cancelar" }));
    await waitFor(() => expect(service.getPreview.mock.calls.length).toBe(previewCalls + 1));
    expect(service.exportDefinitive).not.toHaveBeenCalled();
  });

  it("P2-2: días de cobertura en revisión al revisar: sin modal, mensaje del servidor y la novedad sale de la selección", async () => {
    service.getPreview.mockResolvedValueOnce(fullPreview());
    service.reviewSelection.mockRejectedValueOnce(apiError(409, "FINNEGANS_EXPORT_COVERAGE_REVIEW_PENDING", "Perez, Luis tiene días en revisión en Gestión horaria (03/12)."));
    const pendingB = entry("nov-b", { row: B.row, exportable: false, reasonCodes: ["COVERAGE_REVIEW_PENDING"] });
    service.getPreview.mockResolvedValueOnce(buildPreview([A, pendingB, C, D, E], { exportBatches: [BATCH_REF] }));
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Gomez, Ana");

    await user.click(reviewButton());
    expect(await screen.findByRole("alert")).toHaveTextContent("Perez, Luis tiene días en revisión en Gestión horaria (03/12).");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    await waitFor(() => expect(within(table()).getByRole("checkbox", { name: /No se puede exportar Perez, Luis/ })).not.toBeChecked());
    expect(within(table()).getByText("Tiene días pendientes de revisión en Gestión horaria.")).toBeInTheDocument();
    expect(reviewButton()).toHaveTextContent("(1)");
  });

  it("P2-2: días de cobertura en revisión al generar: descarta la revisión, no permite insistir y una revisión nueva exporta las demás", async () => {
    service.getPreview.mockResolvedValueOnce(fullPreview());
    service.reviewSelection.mockResolvedValueOnce(reviewOf([A, B])).mockResolvedValueOnce(reviewOf([A], { confirmationFingerprint: "fp-2" }));
    service.exportDefinitive.mockRejectedValueOnce(apiError(409, "FINNEGANS_EXPORT_COVERAGE_REVIEW_PENDING", "Perez, Luis tiene días en revisión."));
    const pendingB = entry("nov-b", { row: B.row, exportable: false, reasonCodes: ["COVERAGE_REVIEW_PENDING"] });
    service.getPreview.mockResolvedValue(buildPreview([A, pendingB, C, D, E], { exportBatches: [BATCH_REF] }));
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Gomez, Ana");
    await user.click(reviewButton());
    await user.click(within(dialog()).getByRole("button", { name: "Generar archivo XLS" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Perez, Luis tiene días en revisión.");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    await waitFor(() => expect(reviewButton()).toHaveTextContent("(1)"));
    await waitFor(() => expect(reviewButton()).toBeEnabled());
    const firstKey = lastExportRequest().idempotencyKey;
    service.exportDefinitive.mockResolvedValueOnce(exportResult([A.row], { new: 1, reexportedUnchanged: 0, reexportedModified: 0 }));
    await user.click(reviewButton());
    expect(service.reviewSelection).toHaveBeenLastCalledWith({ period: initialPeriod, applicationDate: lastDayOfPeriod, noveltyIds: ["nov-a"] });
    await user.click(within(dialog()).getByRole("button", { name: "Generar archivo XLS" }));
    expect(lastExportRequest()).toMatchObject({ noveltyIds: ["nov-a"], confirmationFingerprint: "fp-2" });
    expect(lastExportRequest().idempotencyKey).not.toBe(firstKey);
  });

  it("P2-3: una fecha inválida no pierde la selección manual; se poda recién con la vista previa válida", async () => {
    service.getPreview.mockResolvedValueOnce(fullPreview());
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Gomez, Ana");
    await user.click(checkboxFor("Perez, Luis"));
    await user.click(screen.getByRole("tab", { name: "Exportadas (1)" }));
    await user.click(checkboxFor("Diaz, Eva"));
    expect(reviewButton()).toHaveTextContent("(2)");

    fireEvent.change(screen.getByLabelText("Fecha de aplicación"), { target: { value: `${initialYear - 1}-01-01` } });
    expect(await screen.findByText(/La fecha de aplicación tiene que estar entre/)).toBeInTheDocument();
    expect(screen.queryByText("Gomez, Ana")).not.toBeInTheDocument();

    // La vista previa válida trae a Diaz ya no exportable: sólo esa sale de la selección.
    const blockedC = entry("nov-c", { row: C.row, exportable: false, reasonCodes: ["MISSING_LINK"], exportState: C.exportState });
    service.getPreview.mockResolvedValueOnce(buildPreview([A, B, blockedC, D, E], { exportBatches: [BATCH_REF] }));
    fireEvent.change(screen.getByLabelText("Fecha de aplicación"), { target: { value: lastDayOfPeriod } });
    await screen.findByText("Diaz, Eva");
    await waitFor(() => expect(reviewButton()).toHaveTextContent("(1)"));
    await user.click(screen.getByRole("tab", { name: "Todas (5)" }));
    expect(checkboxFor("Gomez, Ana")).toBeChecked();
    expect(checkboxFor("Perez, Luis")).not.toBeChecked();
  });

  it("P2-3: un error al cargar la vista previa no pierde la selección; el reintento la conserva", async () => {
    service.getPreview.mockResolvedValueOnce(fullPreview());
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Gomez, Ana");
    await user.click(checkboxFor("Perez, Luis"));
    expect(reviewButton()).toHaveTextContent("(1)");

    service.getPreview.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    fireEvent.change(screen.getByLabelText("Fecha de aplicación"), { target: { value: `${initialPeriod}-20` } });
    const retry = await screen.findByRole("button", { name: "Reintentar" });
    expect(screen.queryByText("Gomez, Ana")).not.toBeInTheDocument();

    service.getPreview.mockResolvedValueOnce(buildPreview([A, B, C, D, E], { applicationDate: `${initialPeriod}-20`, exportBatches: [BATCH_REF] }));
    await user.click(retry);
    await screen.findByText("Gomez, Ana");
    await waitFor(() => expect(reviewButton()).toHaveTextContent("(1)"));
    expect(checkboxFor("Gomez, Ana")).toBeChecked();
    expect(checkboxFor("Perez, Luis")).not.toBeChecked();
  });

  it("P2-4: mientras se actualiza el período, la selección queda bloqueada y se indica la actualización", async () => {
    service.getPreview.mockResolvedValueOnce(fullPreview());
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Gomez, Ana");

    let resolveNext!: (value: FinnegansExportPreview) => void;
    service.getPreview.mockReturnValueOnce(new Promise((resolve) => { resolveNext = resolve; }));
    fireEvent.change(screen.getByLabelText("Periodo"), { target: { value: changedPeriod } });

    expect(screen.getByText("Actualizando las novedades del período…")).toBeInTheDocument();
    expect(table()).toHaveAttribute("aria-busy", "true");
    expect(checkboxFor("Gomez, Ana")).toBeDisabled();
    expect(screen.getByRole("checkbox", { name: /elegidas de 4 exportables/ })).toBeDisabled();
    for (const name of ["Elegir sin exportar", "Elegir todas", "Limpiar"]) expect(screen.getByRole("button", { name })).toBeDisabled();
    expect(reviewButton()).toBeDisabled();
    await user.click(checkboxFor("Gomez, Ana"));

    resolveNext(buildPreview([entry("nov-z", { row: { employeeName: "Vera, Juan" } })], { period: changedPeriod }));
    await screen.findByText("Vera, Juan");
    expect(screen.queryByText("Actualizando las novedades del período…")).not.toBeInTheDocument();
    expect(table()).not.toHaveAttribute("aria-busy");
    expect(checkboxFor("Vera, Juan")).toBeEnabled();
    expect(checkboxFor("Vera, Juan")).toBeChecked();
    expect(screen.getByRole("button", { name: "Elegir todas" })).toBeEnabled();
  });
});

describe("FinnegansExportPage — historial (FN6-4)", () => {
  it("cada versión informa su composición, quién la generó y su motivo; se descarga en su formato original", async () => {
    service.getPreview.mockResolvedValue(fullPreview());
    service.getHistory.mockResolvedValue({
      period: initialPeriod,
      batches: [
        historyEntry({ id: "b-2", version: 2, isReexport: true, reason: "Corrección de días", createdByName: "Marta RRHH" }, { new: 1, reexportedUnchanged: 0, reexportedModified: 1 }),
        historyEntry({ id: "b-1", version: 1, format: "XLSX", layout: "LEGACY_V1", applicationDate: null }, { new: 3, reexportedUnchanged: 0, reexportedModified: 0 }),
      ],
    });
    service.getHistoryDetail.mockImplementation(async (id) => id === "b-2"
      ? { batch: batchSummary({ id: "b-2", version: 2 }), rows: [], import: { applicationDate: lastDayOfPeriod, rows: [A.row], warnings: { total: 0, overlappingRanges: 0, sameDates: 0, identicalRows: 0 } }, diff: null }
      : { batch: batchSummary({ id: "b-1", format: "XLSX", layout: "LEGACY_V1", applicationDate: null }), rows: [], diff: null });
    const user = userEvent.setup();
    renderPage();

    expect(await screen.findByText("2 novedades: 1 nueva, 1 reexportada con cambios")).toBeInTheDocument();
    expect(screen.getByText("Incluye reexportadas")).toBeInTheDocument();
    expect(screen.getByText("Motivo de la reexportación: Corrección de días")).toBeInTheDocument();
    expect(screen.getByText(/Marta RRHH/, { selector: ".timeline span" })).toBeInTheDocument();
    expect(screen.getByText("3 novedades: 3 nuevas")).toBeInTheDocument();
    expect(screen.getByText("Sólo novedades nuevas")).toBeInTheDocument();
    expect(screen.getByText(/XLSX \(formato anterior\)/)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Descargar versión 2" }));
    await waitFor(() => expect(XLSX_WRITE).toHaveBeenLastCalledWith(expect.anything(), `finnegans_novedades_${initialPeriod}.xls`, { bookType: "biff8", bookSST: true }));
    await user.click(screen.getByRole("button", { name: "Descargar versión 1" }));
    await waitFor(() => expect(XLSX_WRITE).toHaveBeenLastCalledWith(expect.anything(), `finnegans_novedades_${initialPeriod}.xlsx`, { compression: true }));
    expect(service.exportDefinitive).not.toHaveBeenCalled();
  });
});

describe("FinnegansExportPage — período, fecha y privacidad (FN4 §20–§22)", () => {
  afterEach(() => { fileLimits.maxRows = 65_535; });

  it("al cambiar de período no blanquea la tabla mientras llega la respuesta y vuelve a la selección por defecto", async () => {
    service.getPreview.mockResolvedValueOnce(fullPreview());
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Gomez, Ana");
    await user.click(screen.getByRole("button", { name: "Elegir todas" }));

    let resolveNext!: (value: FinnegansExportPreview) => void;
    service.getPreview.mockReturnValueOnce(new Promise((resolve) => { resolveNext = resolve; }));
    fireEvent.change(screen.getByLabelText("Periodo"), { target: { value: changedPeriod } });
    expect(screen.getByText("Gomez, Ana")).toBeInTheDocument();
    expect(document.querySelector(".skeleton-bar")).toBeNull();
    expect(reviewButton()).toBeDisabled();

    resolveNext(buildPreview([entry("nov-z", { row: { employeeName: "Vera, Juan" } }), entry("nov-y", { row: { employeeName: "Lopez, Ana" }, exportState: { status: "EXPORTED", fileCount: 1, lastBatchId: null } })], { period: changedPeriod }));
    await screen.findByText("Vera, Juan");
    expect(service.getPreview).toHaveBeenLastCalledWith(changedPeriod, {});
    expect(reviewButton()).toHaveTextContent("(1)");
  });

  it("la descripción queda oculta hasta pedirla y vuelve a ocultarse con una vista previa nueva", async () => {
    const withDescription = (text: string) => buildPreview([entry("nov-a", { row: { DESCRIPCION: text } })]);
    service.getPreview.mockResolvedValueOnce(withDescription("Reposo anterior"));
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Oculta");
    expect(screen.queryByText("Reposo anterior")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /mostrar descripciones/i }));
    expect(screen.getByText("Reposo anterior")).toBeInTheDocument();

    let resolveLate!: (value: FinnegansExportPreview) => void;
    service.getPreview.mockReturnValueOnce(new Promise((resolve) => { resolveLate = resolve; }));
    fireEvent.change(screen.getByLabelText("Periodo"), { target: { value: changedPeriod } });
    const toggle = await screen.findByRole("button", { name: /mostrar descripciones/i });
    expect(toggle).toBeDisabled();

    resolveLate(withDescription("Reposo nuevo"));
    expect(await screen.findByText("Oculta")).toBeInTheDocument();
    expect(screen.queryByText("Reposo nuevo")).not.toBeInTheDocument();
  });

  it("fecha de aplicación fuera de rango: avisa, no consulta y no permite revisar", async () => {
    service.getPreview.mockResolvedValue(fullPreview());
    renderPage();
    await screen.findByText("Gomez, Ana");
    const calls = service.getPreview.mock.calls.length;
    fireEvent.change(screen.getByLabelText("Fecha de aplicación"), { target: { value: `${initialYear - 1}-01-01` } });
    expect(await screen.findByText(/La fecha de aplicación tiene que estar entre/)).toBeInTheDocument();
    expect(screen.queryByText("Gomez, Ana")).not.toBeInTheDocument();
    expect(service.getPreview.mock.calls.length).toBe(calls);
    expect(screen.queryByRole("button", { name: /revisar y generar/i })).not.toBeInTheDocument();
  });

  it("la fecha de aplicación elegida se usa en la vista previa y en la revisión; conserva la selección", async () => {
    const date = `${initialPeriod}-15`;
    service.getPreview.mockResolvedValueOnce(fullPreview()).mockResolvedValueOnce(buildPreview([A, B, C, D, E], { applicationDate: date }));
    service.reviewSelection.mockResolvedValue(reviewOf([A], { applicationDate: date }));
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Gomez, Ana");
    await user.click(checkboxFor("Perez, Luis"));
    fireEvent.change(screen.getByLabelText("Fecha de aplicación"), { target: { value: date } });
    await waitFor(() => expect(service.getPreview).toHaveBeenLastCalledWith(initialPeriod, { applicationDate: date }));
    await waitFor(() => expect(reviewButton()).toBeEnabled());
    expect(reviewButton()).toHaveTextContent("(1)");
    await user.click(reviewButton());
    expect(service.reviewSelection).toHaveBeenLastCalledWith({ period: initialPeriod, applicationDate: date, noveltyIds: ["nov-a"] });
  });

  it("período borrado: limpia la vista, no consulta y descarta la respuesta pendiente", async () => {
    service.getPreview.mockResolvedValueOnce(fullPreview());
    renderPage();
    await screen.findByText("Gomez, Ana");
    let resolvePending!: (value: FinnegansExportPreview) => void;
    service.getPreview.mockReturnValueOnce(new Promise((resolve) => { resolvePending = resolve; }));
    fireEvent.change(screen.getByLabelText("Periodo"), { target: { value: changedPeriod } });
    await waitFor(() => expect(service.getPreview).toHaveBeenLastCalledWith(changedPeriod, {}));

    const previewCalls = service.getPreview.mock.calls.length;
    fireEvent.change(screen.getByLabelText("Periodo"), { target: { value: "" } });
    expect(await screen.findByText("Elegí un período válido.")).toBeInTheDocument();
    expect(screen.queryByText("Gomez, Ana")).not.toBeInTheDocument();
    expect(screen.getByText("Elegí un período para ver el historial.")).toBeInTheDocument();

    resolvePending(buildPreview([entry("nov-old", { row: { employeeName: "Respuesta vieja" } })]));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByText("Respuesta vieja")).not.toBeInTheDocument();
    expect(service.getPreview.mock.calls.length).toBe(previewCalls);
  });

  it("sin novedades: estado vacío y nada para revisar", async () => {
    service.getPreview.mockResolvedValue(buildPreview([]));
    renderPage();
    expect(await screen.findByText("No hay novedades aprobadas para exportar en este período.")).toBeInTheDocument();
    expect(screen.getByText("No hay novedades para exportar en este período.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /revisar y generar/i })).not.toBeInTheDocument();
  });
});

// FN6-5 (plan §24.10): corregir desde la fila bloqueada, sin perder la selección.
describe("FinnegansExportPage — corregir novedades bloqueadas (FN6-5)", () => {
  const source = (id: string): NoveltyCorrectionSource => ({ id, employeeId: `emp-${id}`, noveltyTypeId: "type-1", fromDate: `${initialPeriod}-03`, toDate: null, quantityHours: null, observation: "", targetHourConceptId: null });
  const blockedE = (exportState: Partial<FinnegansPreviewEntry["exportState"]> = {}) =>
    entry("nov-e", { row: E.row, exportable: false, reasonCodes: ["MISSING_VALIDITY_TO_DATE"], fixes: ["NOVELTY"], exportState });
  const fixedE = (exportState: Partial<FinnegansPreviewEntry["exportState"]> = {}) => entry("nov-e", { row: E.row, exportState });
  const correctButton = () => within(table()).getByRole("button", { name: /^Corregir novedad: Sosa, Ines/ });

  beforeEach(() => {
    noveltyService.getForCorrection.mockImplementation(async (id: string) => source(id));
    employeeService.getById.mockImplementation(async (id: string) => ({ id }) as Employee);
  });

  it("abre el formulario con la novedad y su persona; al guardar actualiza, conserva la selección manual y suma la corregida si nunca se exportó", async () => {
    const user = userEvent.setup();
    service.getPreview.mockResolvedValueOnce(buildPreview([A, B, blockedE()]));
    renderPage();
    await user.click(await screen.findByRole("checkbox", { name: /Gomez, Ana/ }));
    expect(checkboxFor("Gomez, Ana")).not.toBeChecked();

    await user.click(correctButton());
    expect(noveltyService.getForCorrection).toHaveBeenCalledWith("nov-e");
    expect(employeeService.getById).toHaveBeenCalledWith("emp-nov-e");
    expect(screen.getByText("corrigiendo nov-e de emp-nov-e")).toBeInTheDocument();
    // §24.12: el formulario recibe el motivo del bloqueo (decide qué exige).
    expect(screen.getByText("motivos: MISSING_VALIDITY_TO_DATE")).toBeInTheDocument();

    service.getPreview.mockResolvedValueOnce(buildPreview([A, B, fixedE()]));
    await user.click(screen.getByRole("button", { name: "Guardar corrección" }));

    expect(await screen.findByText(/Se guardó la corrección/)).toBeInTheDocument();
    await waitFor(() => expect(checkboxFor("Sosa, Ines")).toBeChecked());
    expect(checkboxFor("Gomez, Ana")).not.toBeChecked();
    expect(checkboxFor("Perez, Luis")).toBeChecked();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("una corregida que ya salió en un archivo no se elige sola", async () => {
    const user = userEvent.setup();
    const exported = { status: "MODIFIED" as const, fileCount: 1, lastBatchId: "batch-1" };
    service.getPreview.mockResolvedValueOnce(buildPreview([B, blockedE(exported)], { exportBatches: [BATCH_REF] }));
    renderPage();
    await screen.findByText("Perez, Luis");
    await user.click(screen.getByRole("tab", { name: /Todas/ }));
    await user.click(correctButton());

    service.getPreview.mockResolvedValueOnce(buildPreview([B, fixedE(exported)], { exportBatches: [BATCH_REF] }));
    await user.click(screen.getByRole("button", { name: "Guardar corrección" }));

    await waitFor(() => expect(checkboxFor("Sosa, Ines")).toBeEnabled());
    expect(checkboxFor("Sosa, Ines")).not.toBeChecked();
    expect(checkboxFor("Perez, Luis")).toBeChecked();
  });

  it("cerrar sin guardar no consulta de nuevo ni cambia la selección", async () => {
    const user = userEvent.setup();
    service.getPreview.mockResolvedValue(buildPreview([A, blockedE()]));
    renderPage();
    await user.click(await screen.findByRole("button", { name: /^Corregir novedad: Sosa, Ines/ }));
    const calls = service.getPreview.mock.calls.length;
    await user.click(screen.getByRole("button", { name: "Cancelar" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(service.getPreview.mock.calls.length).toBe(calls);
    expect(checkboxFor("Gomez, Ana")).toBeChecked();
  });

  it("la novedad ya no existe o está fuera de alcance: avisa y actualiza la vista previa", async () => {
    const user = userEvent.setup();
    service.getPreview.mockResolvedValue(buildPreview([A, blockedE()]));
    noveltyService.getForCorrection.mockRejectedValueOnce(apiError(404, "NOVELTY_NOT_FOUND"));
    renderPage();
    await user.click(await screen.findByRole("button", { name: /^Corregir novedad: Sosa, Ines/ }));
    expect(await screen.findByText(/La novedad ya no existe o no está a tu alcance/)).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    await waitFor(() => expect(service.getPreview.mock.calls.length).toBeGreaterThanOrEqual(2));
  });

  // La sesión vive en sessionStorage (por pestaña): la configuración y Gestión horaria se abren en la misma.
  it("configuración del tipo y cobertura: enlaces en la misma pestaña, cada uno sólo donde corresponde", async () => {
    const typeBlocked = entry("nov-f", { row: { employeeName: "Vega, Rosa", LEGAJO: "600" }, exportable: false, reasonCodes: ["MISSING_LINK"], fixes: ["NOVELTY_TYPE"], noveltyTypeId: "type-9" });
    const coverageBlocked = entry("nov-g", { row: { employeeName: "Luna, Pablo", LEGAJO: "700" }, exportable: false, reasonCodes: ["COVERAGE_REVIEW_PENDING"], fixes: ["COVERAGE"] });
    service.getPreview.mockResolvedValue(buildPreview([A, typeBlocked, coverageBlocked]));
    renderPage();

    const link = await screen.findByRole("link", { name: /Configurar tipo/ });
    expect(link).toHaveAttribute("href", "/configuracion/tipos-novedades/type-9");
    expect(link).not.toHaveAttribute("target");
    const coverageRow = within(table()).getByText("Luna, Pablo").closest("tr")!;
    const hoursLink = within(coverageRow).getByRole("link", { name: /^Revisar cobertura en Gestión horaria: Luna, Pablo/ });
    expect(hoursLink).toHaveAttribute("href", `/horas/emp-nov-g?period=${initialPeriod}`);
    expect(hoursLink).not.toHaveAttribute("target");
    expect(within(coverageRow).queryByRole("button", { name: /Corregir novedad/ })).not.toBeInTheDocument();
    expect(within(coverageRow).queryByRole("link", { name: /Configurar tipo/ })).not.toBeInTheDocument();
    const typeRow = within(table()).getByText("Vega, Rosa").closest("tr")!;
    expect(within(typeRow).queryByRole("link", { name: /Gestión horaria/ })).not.toBeInTheDocument();
  });

  it("el código Finnegans no se corta en dos líneas", async () => {
    service.getPreview.mockResolvedValue(buildPreview([entry("nov-h", { row: { employeeName: "Paz, Leo", NOVEDAD: "LIC-ENF 50%" } })]));
    renderPage();
    expect(await screen.findByText("LIC-ENF 50%")).toHaveClass("cell-nowrap");
  });
});

// FN6-5 (plan §24.11): al volver de resolver un bloqueo en otra pantalla, la misma vista.
describe("FinnegansExportPage — volver de Configurar tipo o Gestión horaria (FN6-5)", () => {
  const RETURN_KEY = "finnegans-export:return";
  const rosa = { employeeName: "Vega, Rosa", LEGAJO: "600" };
  const typeBlocked = () => entry("nov-f", { row: rosa, exportable: false, reasonCodes: ["MISSING_LINK"], fixes: ["NOVELTY_TYPE"], noveltyTypeId: "type-9" });
  const typeFixed = (exportState: Partial<FinnegansPreviewEntry["exportState"]> = {}) => entry("nov-f", { row: rosa, noveltyTypeId: "type-9", exportState });
  const coverageBlocked = () => entry("nov-g", { row: { employeeName: "Luna, Pablo", LEGAJO: "700" }, exportable: false, reasonCodes: ["COVERAGE_REVIEW_PENDING"], fixes: ["COVERAGE"] });

  beforeEach(() => window.sessionStorage.clear());
  afterEach(() => window.sessionStorage.clear());

  it("restaura una sola vez el período, la fecha, la pestaña y la selección manual; suma la del tipo corregido si quedó lista sin exportar", async () => {
    const user = userEvent.setup();
    const date = `${changedPeriod}-20`;
    service.getPreview.mockResolvedValue(buildPreview([A, B, typeBlocked()]));
    const first = renderPage();
    await screen.findByText("Gomez, Ana");

    service.getPreview.mockResolvedValue(buildPreview([A, B, typeBlocked()], { period: changedPeriod }));
    fireEvent.change(screen.getByLabelText("Periodo"), { target: { value: changedPeriod } });
    await waitFor(() => expect(service.getPreview).toHaveBeenLastCalledWith(changedPeriod, {}));
    fireEvent.change(screen.getByLabelText("Fecha de aplicación"), { target: { value: date } });
    await waitFor(() => expect(service.getPreview).toHaveBeenLastCalledWith(changedPeriod, { applicationDate: date }));
    await user.click(screen.getByRole("tab", { name: /Todas/ }));
    await user.click(checkboxFor("Gomez, Ana"));
    await user.click(within(table()).getByRole("link", { name: /Configurar tipo/ }));

    expect(JSON.parse(window.sessionStorage.getItem(RETURN_KEY)!)).toEqual({ userId: "user-1", period: changedPeriod, applicationDate: date, filter: "ALL", selected: ["nov-b"], fixing: ["nov-f"] });
    first.unmount();

    // Volver: el tipo quedó configurado.
    service.getPreview.mockResolvedValue(buildPreview([A, B, typeFixed()], { period: changedPeriod }));
    const second = renderPage();
    await waitFor(() => expect(checkboxFor("Vega, Rosa")).toBeChecked());
    expect(service.getPreview).toHaveBeenCalledTimes(1 + 2 + 1);
    expect(service.getPreview).toHaveBeenLastCalledWith(changedPeriod, { applicationDate: date });
    expect(screen.getByLabelText("Periodo")).toHaveValue(changedPeriod);
    expect(screen.getByLabelText("Fecha de aplicación")).toHaveValue(date);
    expect(screen.getByRole("tab", { name: /Todas/ })).toHaveAttribute("aria-selected", "true");
    expect(checkboxFor("Gomez, Ana")).not.toBeChecked();
    expect(checkboxFor("Perez, Luis")).toBeChecked();
    expect(window.sessionStorage.getItem(RETURN_KEY)).toBeNull();
    second.unmount();

    // Una visita posterior vuelve a la vista por defecto.
    service.getPreview.mockResolvedValue(fullPreview());
    renderPage();
    await waitFor(() => expect(checkboxFor("Gomez, Ana")).toBeChecked());
    expect(service.getPreview).toHaveBeenLastCalledWith(initialPeriod, {});
  });

  it("volver de Gestión horaria: conserva la selección; una ya exportada que quedó lista no se elige sola", async () => {
    const user = userEvent.setup();
    service.getPreview.mockResolvedValue(buildPreview([A, B, coverageBlocked()]));
    const first = renderPage();
    await screen.findByText("Gomez, Ana");
    await user.click(checkboxFor("Perez, Luis"));
    await user.click(within(table()).getByRole("link", { name: /Revisar cobertura/ }));
    expect(JSON.parse(window.sessionStorage.getItem(RETURN_KEY)!)).toMatchObject({ period: initialPeriod, selected: ["nov-a"], fixing: ["nov-g"] });
    first.unmount();

    const exported = { status: "MODIFIED" as const, fileCount: 1, lastBatchId: "batch-1" };
    service.getPreview.mockResolvedValue(buildPreview([A, B, entry("nov-g", { row: { employeeName: "Luna, Pablo", LEGAJO: "700" }, exportState: exported })], { exportBatches: [BATCH_REF] }));
    renderPage();
    await screen.findByText("Gomez, Ana");
    await user.click(screen.getByRole("tab", { name: /Todas/ }));
    await waitFor(() => expect(checkboxFor("Luna, Pablo")).toBeEnabled());
    expect(checkboxFor("Luna, Pablo")).not.toBeChecked();
    expect(checkboxFor("Gomez, Ana")).toBeChecked();
    expect(checkboxFor("Perez, Luis")).not.toBeChecked();
  });

  it("lo guardado por otro usuario no se restaura", async () => {
    window.sessionStorage.setItem(RETURN_KEY, JSON.stringify({ userId: "user-2", period: changedPeriod, applicationDate: "", filter: "ALL", selected: [], fixing: [] }));
    service.getPreview.mockResolvedValue(fullPreview());
    renderPage();
    await waitFor(() => expect(checkboxFor("Gomez, Ana")).toBeChecked());
    expect(service.getPreview).toHaveBeenLastCalledWith(initialPeriod, {});
    expect(screen.getByRole("tab", { name: /Sin exportar/ })).toHaveAttribute("aria-selected", "true");
    expect(window.sessionStorage.getItem(RETURN_KEY)).toBeNull();
  });
});
