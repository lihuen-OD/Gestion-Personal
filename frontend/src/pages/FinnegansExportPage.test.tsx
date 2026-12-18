import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { FinnegansExportPage } from "./FinnegansExportPage";
import { ApiError } from "../services/api/apiClient";
import {
  finnegansExportApiService,
  type FinnegansExportBatchSummary,
  type FinnegansExportHistory,
  type FinnegansExportPreview,
  type FinnegansExportResult,
  type FinnegansExportRow,
  type FinnegansImportResult,
  type FinnegansImportRow,
  type FinnegansReadinessSummary,
} from "../services/api/finnegansExportApiService";
import { currentMonthPeriod } from "../utils/period";
import { downloadFinnegansImportXls, FinnegansXlsRowLimitError } from "../utils/finnegansExportFile";

const initialPeriod = currentMonthPeriod();
// Etapa 15L.3A: distinto del período inicial sin importar cuándo corra el
// test (currentMonthPeriod() depende de la fecha real) — evita que "cambiar
// de período" termine escribiendo el mismo valor que ya estaba.
const [initialYear, initialMonth] = initialPeriod.split("-").map(Number);
const changedPeriod = initialMonth === 12 ? `${initialYear + 1}-01` : `${initialYear}-${String(initialMonth + 1).padStart(2, "0")}`;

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

vi.mock("../services/api/finnegansExportApiService", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/api/finnegansExportApiService")>();
  return {
    ...actual,
    finnegansExportApiService: {
      ...actual.finnegansExportApiService,
      getPreview: vi.fn(),
      exportDefinitive: vi.fn(),
      getHistory: vi.fn(),
      getHistoryDetail: vi.fn(),
    },
  };
});

// FN4 §20: el límite de filas se baja en las pruebas de la página para no
// renderizar 65.536 filas; la frontera real está en finnegansExportFile.test.ts.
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

function buildRow(overrides: Partial<FinnegansExportRow> = {}): FinnegansExportRow {
  return {
    id: "row-1",
    source: "Novedad",
    employeeName: "Gomez, Ana",
    legajo: "100",
    novedad: "Vacaciones",
    centroCosto: "",
    valor1: "5",
    fechaAplicacion: "01/08/2026",
    fechaDesde: "01/08/2026",
    fechaHasta: "05/08/2026",
    detail: "Novedad exportable",
    estado: "LISTO",
    ...overrides,
  };
}

function buildReadiness(overrides: Partial<FinnegansReadinessSummary> = {}): FinnegansReadinessSummary {
  return { ready: true, totalRows: 1, readyRows: 1, blockedRows: 0, reasons: [], ...overrides };
}

function buildBatchSummary(overrides: Partial<FinnegansExportBatchSummary> = {}): FinnegansExportBatchSummary {
  return {
    id: "batch-1",
    version: 1,
    format: "XLS",
    layout: "FINNEGANS_IMPORT_V1",
    applicationDate: "2026-09-30",
    createdAt: "2026-09-16T14:20:00.000Z",
    createdByName: "RRHH",
    rowCount: 1,
    reason: null,
    isReexport: false,
    sameAsPrevious: false,
    ...overrides,
  };
}

// FN4: la página muestra y exporta el formato de importación (nueve columnas).
function toImportRow(row: FinnegansExportRow, overrides: Partial<FinnegansImportRow> = {}): FinnegansImportRow {
  return {
    LEGAJO: row.legajo,
    NOVEDAD: row.novedad,
    CENTROCOSTO: row.centroCosto,
    VALOR1: row.valor1,
    DATOADICIONAL: "",
    FECHAAPLICACION: row.fechaAplicacion,
    FECHADESDE: row.fechaDesde,
    FECHAHASTA: row.fechaHasta,
    DESCRIPCION: "",
    sourceId: row.id,
    employeeName: row.employeeName,
    detail: row.detail,
    estado: row.estado,
    aviso: null,
    ...overrides,
  };
}

function buildImport(rows: FinnegansExportRow[], overrides: Partial<FinnegansImportResult> = {}): FinnegansImportResult {
  return {
    applicationDate: `${initialPeriod}-28`,
    rows: rows.map((row) => toImportRow(row)),
    warnings: { total: 0, overlappingRanges: 0, sameDates: 0, identicalRows: 0 },
    confirmationFingerprint: "fp-preview",
    ...overrides,
  };
}

function buildPreview(rows: FinnegansExportRow[], overrides: Partial<{ readiness: Partial<FinnegansReadinessSummary>; hash: string; lastExport: FinnegansExportPreview["lastExport"]; import: Partial<FinnegansImportResult> }> = {}): FinnegansExportPreview {
  return {
    period: initialPeriod,
    rows,
    import: buildImport(rows, overrides.import),
    readiness: buildReadiness({ totalRows: rows.length, readyRows: rows.filter((row) => row.estado === "LISTO").length, ...overrides.readiness }),
    hash: overrides.hash ?? "hash-preview",
    lastExport: overrides.lastExport === undefined ? null : overrides.lastExport,
  };
}

function buildExportResult(rows: FinnegansExportRow[], batchOverrides: Partial<FinnegansExportBatchSummary & { diff: FinnegansExportResult["batch"]["diff"] }> = {}): FinnegansExportResult {
  return {
    period: initialPeriod,
    rows,
    import: { ...buildImport(rows), confirmationFingerprint: undefined },
    readiness: buildReadiness({ totalRows: rows.length, readyRows: rows.length }),
    batch: { ...buildBatchSummary(), diff: null, ...batchOverrides },
  };
}

function emptyHistory(): FinnegansExportHistory {
  return { period: initialPeriod, batches: [] };
}

function renderPage() {
  return render(
    <MemoryRouter>
      <FinnegansExportPage />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  authAsRrhh();
  vi.mocked(finnegansExportApiService.getHistory).mockResolvedValue(emptyHistory());
});

describe("FinnegansExportPage — preview (Etapa 15L.3A/15L.4)", () => {
  it("muestra el loading grande en la carga inicial, cuando todavía no hay filas en pantalla", async () => {
    let resolveRows!: (value: FinnegansExportPreview) => void;
    vi.mocked(finnegansExportApiService.getPreview).mockReturnValue(new Promise((resolve) => { resolveRows = resolve; }));

    renderPage();

    expect(document.querySelector(".skeleton-bar")).not.toBeNull();

    resolveRows(buildPreview([buildRow()]));
    await screen.findByText("Gomez, Ana");
    expect(document.querySelector(".skeleton-bar")).toBeNull();
  });

  it("la preview pide preview=true (vía getPreview) y nunca dispara la exportación definitiva", async () => {
    vi.mocked(finnegansExportApiService.getPreview).mockResolvedValue(buildPreview([buildRow()]));
    renderPage();
    await screen.findByText("Gomez, Ana");
    expect(finnegansExportApiService.getPreview).toHaveBeenCalledWith(initialPeriod, { format: "XLS" });
    expect(finnegansExportApiService.exportDefinitive).not.toHaveBeenCalled();
    expect(XLSX_WRITE).not.toHaveBeenCalled();
  });

  it("al cambiar de período con filas ya cargadas, no blanquea la vista previa mientras llega la respuesta nueva", async () => {
    vi.mocked(finnegansExportApiService.getPreview).mockResolvedValueOnce(buildPreview([buildRow({ employeeName: "Gomez, Ana" })]));
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Gomez, Ana");

    let resolveNextPeriod!: (value: FinnegansExportPreview) => void;
    vi.mocked(finnegansExportApiService.getPreview).mockReturnValue(new Promise((resolve) => { resolveNextPeriod = resolve; }));

    // Cambio directo entre períodos válidos (FN4 §20: borrar el período sí limpia la vista).
    fireEvent.change(screen.getByLabelText("Periodo"), { target: { value: changedPeriod } });

    expect(screen.getByText("Gomez, Ana")).toBeInTheDocument();
    expect(document.querySelector(".skeleton-bar")).toBeNull();

    resolveNextPeriod(buildPreview([buildRow({ id: "row-2", employeeName: "Perez, Luis" })]));
    await waitFor(() => expect(vi.mocked(finnegansExportApiService.getPreview)).toHaveBeenLastCalledWith(changedPeriod, { format: "XLS" }));
    await screen.findByText("Perez, Luis");
  });

  it("empty state: sin filas muestra la tabla vacía y el banner neutro", async () => {
    vi.mocked(finnegansExportApiService.getPreview).mockResolvedValue(buildPreview([]));
    renderPage();
    await screen.findByText("No hay registros para exportar en este periodo.");
    expect(screen.getByText("No hay novedades exportables en este período.")).toBeInTheDocument();
  });

  it("muestra el badge de Estado por fila", async () => {
    vi.mocked(finnegansExportApiService.getPreview).mockResolvedValue(
      buildPreview([buildRow({ valor1: "3", estado: "FALTA_CANTIDAD" })], { readiness: { ready: false, blockedRows: 1, readyRows: 0, reasons: ["1 novedad sin cantidad de días"] } }),
    );
    renderPage();
    await screen.findByText("Gomez, Ana");
    expect(screen.getByText("3")).toBeInTheDocument();
    expect(screen.getByText("Falta cantidad")).toBeInTheDocument();
  });

  it("una fila con días de cobertura en revisión muestra 'Revisión pendiente'", async () => {
    vi.mocked(finnegansExportApiService.getPreview).mockResolvedValue(
      buildPreview([buildRow({ valor1: "", estado: "REVISION_PENDIENTE" })], { readiness: { ready: false, blockedRows: 1, readyRows: 0, reasons: ["1 día de novedades pendiente de revisión"] } }),
    );
    renderPage();
    await screen.findByText("Gomez, Ana");
    expect(screen.getByText("Revisión pendiente")).toBeInTheDocument();
    expect(screen.getByText(/1 día de novedades pendiente de revisión/)).toBeInTheDocument();
  });

  it("muestra los motivos humanos del banner de readiness y nunca UUIDs", async () => {
    vi.mocked(finnegansExportApiService.getPreview).mockResolvedValue(
      buildPreview([buildRow({ estado: "CIERRE_PENDIENTE" })], { readiness: { ready: false, readyRows: 0, blockedRows: 1, reasons: ["1 persona con cierre mensual pendiente"] } }),
    );
    renderPage();
    await screen.findByText("⚠ Exportación pendiente de completar");
    expect(screen.getByText("1 persona con cierre mensual pendiente")).toBeInTheDocument();
    expect(document.body.innerHTML).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
  });

  it("readiness.ready=false deshabilita visualmente el botón de exportar", async () => {
    vi.mocked(finnegansExportApiService.getPreview).mockResolvedValue(
      buildPreview([buildRow({ estado: "FALTA_CONFIGURACION" })], { readiness: { ready: false, readyRows: 0, blockedRows: 1 } }),
    );
    renderPage();
    await screen.findByText("Gomez, Ana");
    expect(screen.getByRole("button", { name: /exportar xls finnegans/i })).toBeDisabled();
  });

  it("readiness.ready=true habilita el botón de exportar", async () => {
    vi.mocked(finnegansExportApiService.getPreview).mockResolvedValue(buildPreview([buildRow()]));
    renderPage();
    await screen.findByText("Gomez, Ana");
    expect(screen.getByRole("button", { name: /exportar xls finnegans/i })).toBeEnabled();
  });
});

describe("FinnegansExportPage — estado del período (Etapa 15L.4 §29)", () => {
  it("sin exportaciones previas: informa que el período nunca fue exportado", async () => {
    vi.mocked(finnegansExportApiService.getPreview).mockResolvedValue(buildPreview([buildRow()], { lastExport: null }));
    renderPage();
    await screen.findByText(/sin exportaciones registradas para este período/i);
  });

  it("con exportación previa: muestra la última versión y su fecha", async () => {
    vi.mocked(finnegansExportApiService.getPreview).mockResolvedValue(
      buildPreview([buildRow()], { lastExport: { ...buildBatchSummary({ version: 2 }), sameAsCurrent: true } }),
    );
    renderPage();
    await screen.findByText(/última exportación: versión 2/i);
  });

  it("hash igual al último batch: informa que no hay cambios", async () => {
    vi.mocked(finnegansExportApiService.getPreview).mockResolvedValue(
      buildPreview([buildRow()], { lastExport: { ...buildBatchSummary(), sameAsCurrent: true } }),
    );
    renderPage();
    await screen.findByText(/sin cambios desde la última exportación/i);
  });

  it("hash distinto al último batch: informa que hay cambios", async () => {
    vi.mocked(finnegansExportApiService.getPreview).mockResolvedValue(
      buildPreview([buildRow()], { lastExport: { ...buildBatchSummary(), sameAsCurrent: false } }),
    );
    renderPage();
    await screen.findByText(/hay cambios desde la última exportación/i);
  });
});

describe("FinnegansExportPage — historial (Etapa 15L.4 §28/§38)", () => {
  it("el historial se pide para el período seleccionado", async () => {
    vi.mocked(finnegansExportApiService.getPreview).mockResolvedValue(buildPreview([buildRow()]));
    renderPage();
    await screen.findByText("Gomez, Ana");
    expect(finnegansExportApiService.getHistory).toHaveBeenCalledWith(initialPeriod);
  });

  it("sin historial: muestra el estado vacío", async () => {
    vi.mocked(finnegansExportApiService.getPreview).mockResolvedValue(buildPreview([buildRow()]));
    vi.mocked(finnegansExportApiService.getHistory).mockResolvedValue(emptyHistory());
    renderPage();
    await screen.findByText("Historial de exportaciones");
    expect(await screen.findAllByText(/sin exportaciones registradas para este período/i)).not.toHaveLength(0);
  });

  it("con historial: lista las versiones, más nueva primero, sin ids técnicos", async () => {
    vi.mocked(finnegansExportApiService.getPreview).mockResolvedValue(buildPreview([buildRow()]));
    vi.mocked(finnegansExportApiService.getHistory).mockResolvedValue({
      period: initialPeriod,
      batches: [
        { ...buildBatchSummary({ id: "batch-2", version: 2, isReexport: true, reason: "Corrección licencia Juan Pérez" }), diff: { added: 0, removed: 0, modified: 1 } },
        { ...buildBatchSummary({ id: "batch-1", version: 1 }), diff: null },
      ],
    });

    renderPage();

    await screen.findByText("Versión 2");
    expect(screen.getByText("Versión 1")).toBeInTheDocument();
    expect(screen.getByText("Corrección licencia Juan Pérez", { exact: false })).toBeInTheDocument();
    expect(document.body.innerHTML).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
  });

  it("muestra el resumen de diff de una reexportación (§33)", async () => {
    vi.mocked(finnegansExportApiService.getPreview).mockResolvedValue(buildPreview([buildRow()]));
    vi.mocked(finnegansExportApiService.getHistory).mockResolvedValue({
      period: initialPeriod,
      batches: [{ ...buildBatchSummary({ version: 2, isReexport: true }), diff: { added: 2, removed: 1, modified: 3 } }],
    });

    renderPage();

    await screen.findByText(/\+2 novedades.*-1 novedad.*~3 modificadas/);
  });

  it("el historial se refresca después de una exportación exitosa", async () => {
    vi.mocked(finnegansExportApiService.getPreview).mockResolvedValue(buildPreview([buildRow()]));
    vi.mocked(finnegansExportApiService.exportDefinitive).mockResolvedValue(buildExportResult([buildRow()]));
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Gomez, Ana");
    const callsBefore = vi.mocked(finnegansExportApiService.getHistory).mock.calls.length;

    await user.click(screen.getByRole("button", { name: /exportar xls finnegans/i }));

    await waitFor(() => expect(vi.mocked(finnegansExportApiService.getHistory).mock.calls.length).toBeGreaterThan(callsBefore));
  });
});

describe("FinnegansExportPage — primera exportación (Etapa 15L.4 §31)", () => {
  it("sin historial: el botón dice 'Exportar XLS Finnegans' y no pide confirmación", async () => {
    vi.mocked(finnegansExportApiService.getPreview).mockResolvedValue(buildPreview([buildRow()], { lastExport: null }));
    renderPage();
    await screen.findByText("Gomez, Ana");
    expect(screen.getByRole("button", { name: /exportar xls finnegans/i })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /reexportar xls finnegans/i })).not.toBeInTheDocument();
  });

  it("click exporta directo (sin abrir modal) y vuelve a pedir el endpoint definitivo con idempotencyKey", async () => {
    vi.mocked(finnegansExportApiService.getPreview).mockResolvedValue(buildPreview([buildRow()], { lastExport: null }));
    vi.mocked(finnegansExportApiService.exportDefinitive).mockResolvedValue(buildExportResult([buildRow()]));
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Gomez, Ana");

    await user.click(screen.getByRole("button", { name: /exportar xls finnegans/i }));

    await waitFor(() => expect(finnegansExportApiService.exportDefinitive).toHaveBeenCalledWith(
      expect.objectContaining({
        period: initialPeriod,
        format: "XLS",
        applicationDate: `${initialPeriod}-28`,
        confirmationFingerprint: "fp-preview",
        reexportReason: undefined,
        idempotencyKey: expect.stringMatching(/^[0-9a-f-]{36}$/),
      }),
    ));
    expect(screen.queryByText("Reexportar período")).not.toBeInTheDocument();
    await waitFor(() => expect(XLSX_WRITE).toHaveBeenCalledWith(expect.anything(), `finnegans_novedades_${initialPeriod}.xls`, { bookType: "biff8", bookSST: true }));
  });
});

describe("FinnegansExportPage — reexportación (Etapa 15L.4 §30/§32)", () => {
  function previewWithHistory(sameAsCurrent: boolean) {
    return buildPreview([buildRow()], { lastExport: { ...buildBatchSummary({ version: 2 }), sameAsCurrent } });
  }

  it("con historial: el botón dice 'Reexportar XLS Finnegans'", async () => {
    vi.mocked(finnegansExportApiService.getPreview).mockResolvedValue(previewWithHistory(false));
    renderPage();
    await screen.findByText("Gomez, Ana");
    expect(screen.getByRole("button", { name: /reexportar xls finnegans/i })).toBeInTheDocument();
  });

  it("click abre el modal de confirmación con motivo obligatorio, sin exportar todavía", async () => {
    vi.mocked(finnegansExportApiService.getPreview).mockResolvedValue(previewWithHistory(false));
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Gomez, Ana");

    await user.click(screen.getByRole("button", { name: /reexportar xls finnegans/i }));

    await screen.findByText("Reexportar período");
    expect(screen.getByLabelText(/motivo de reexportación/i)).toBeInTheDocument();
    expect(finnegansExportApiService.exportDefinitive).not.toHaveBeenCalled();
  });

  it("motivo obligatorio: el botón de confirmar queda deshabilitado hasta escribir al menos 5 caracteres", async () => {
    vi.mocked(finnegansExportApiService.getPreview).mockResolvedValue(previewWithHistory(false));
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Gomez, Ana");
    await user.click(screen.getByRole("button", { name: /reexportar xls finnegans/i }));
    await screen.findByText("Reexportar período");

    const confirmButton = screen.getByRole("button", { name: /confirmar reexportación/i });
    expect(confirmButton).toBeDisabled();

    await user.type(screen.getByLabelText(/motivo de reexportación/i), "abc");
    expect(confirmButton).toBeDisabled();

    await user.type(screen.getByLabelText(/motivo de reexportación/i), "de");
    expect(confirmButton).toBeEnabled();
  });

  it("mismo dataset (sameAsCurrent=true): el modal advierte que no hay cambios, pero permite continuar", async () => {
    vi.mocked(finnegansExportApiService.getPreview).mockResolvedValue(previewWithHistory(true));
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Gomez, Ana");
    await user.click(screen.getByRole("button", { name: /reexportar xls finnegans/i }));

    await screen.findByText(/no se detectaron cambios respecto de la última exportación/i);
    expect(screen.getByRole("button", { name: /confirmar reexportación/i })).toBeInTheDocument();
  });

  it("dataset con cambios (sameAsCurrent=false): el modal informa que hay cambios", async () => {
    vi.mocked(finnegansExportApiService.getPreview).mockResolvedValue(previewWithHistory(false));
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Gomez, Ana");
    await user.click(screen.getByRole("button", { name: /reexportar xls finnegans/i }));

    await screen.findByText(/hay cambios respecto de la última exportación/i);
  });

  it("confirmar con motivo válido: exporta con el motivo y cierra el modal", async () => {
    vi.mocked(finnegansExportApiService.getPreview).mockResolvedValue(previewWithHistory(false));
    vi.mocked(finnegansExportApiService.exportDefinitive).mockResolvedValue(buildExportResult([buildRow()], { version: 2, isReexport: true, reason: "Corrección de licencia" }));
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Gomez, Ana");
    await user.click(screen.getByRole("button", { name: /reexportar xls finnegans/i }));
    await user.type(screen.getByLabelText(/motivo de reexportación/i), "Corrección de licencia");
    await user.click(screen.getByRole("button", { name: /confirmar reexportación/i }));

    await waitFor(() => expect(finnegansExportApiService.exportDefinitive).toHaveBeenCalledWith(
      expect.objectContaining({ reexportReason: "Corrección de licencia" }),
    ));
    await waitFor(() => expect(screen.queryByText("Reexportar período")).not.toBeInTheDocument());
    expect(XLSX_WRITE).toHaveBeenCalled();
  });

  it("cancelar cierra el modal sin exportar", async () => {
    vi.mocked(finnegansExportApiService.getPreview).mockResolvedValue(previewWithHistory(false));
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Gomez, Ana");
    await user.click(screen.getByRole("button", { name: /reexportar xls finnegans/i }));
    await screen.findByText("Reexportar período");

    await user.click(screen.getByRole("button", { name: /cancelar/i }));

    expect(screen.queryByText("Reexportar período")).not.toBeInTheDocument();
    expect(finnegansExportApiService.exportDefinitive).not.toHaveBeenCalled();
  });
});

describe("FinnegansExportPage — errores de exportación definitiva", () => {
  it("409 FINNEGANS_MONTHLY_CLOSURE_NOT_APPROVED: no genera el xlsx y muestra el mensaje", async () => {
    vi.mocked(finnegansExportApiService.getPreview).mockResolvedValue(buildPreview([buildRow()], { lastExport: null }));
    vi.mocked(finnegansExportApiService.exportDefinitive).mockRejectedValue(
      new ApiError("El período tiene cierres pendientes para personas incluidas en la exportación.", "FINNEGANS_MONTHLY_CLOSURE_NOT_APPROVED", 409),
    );
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Gomez, Ana");

    await user.click(screen.getByRole("button", { name: /exportar xls finnegans/i }));

    await screen.findByText("El período tiene cierres pendientes para personas incluidas en la exportación.");
    expect(XLSX_WRITE).not.toHaveBeenCalled();
  });

  // Etapa 9 de cobertura (NOVELTY_COVERAGE_ENGINE.md §16).
  it("409 FINNEGANS_EXPORT_COVERAGE_REVIEW_PENDING: no genera el xlsx y muestra el mensaje con los días", async () => {
    vi.mocked(finnegansExportApiService.getPreview).mockResolvedValue(buildPreview([buildRow()], { lastExport: null }));
    vi.mocked(finnegansExportApiService.exportDefinitive).mockRejectedValue(
      new ApiError("No se puede generar la exportación porque hay 2 días de novedades pendientes de revisión.", "FINNEGANS_EXPORT_COVERAGE_REVIEW_PENDING", 409),
    );
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Gomez, Ana");

    await user.click(screen.getByRole("button", { name: /exportar xls finnegans/i }));

    await screen.findByText("No se puede generar la exportación porque hay 2 días de novedades pendientes de revisión.");
    expect(XLSX_WRITE).not.toHaveBeenCalled();
  });

  it("409 FINNEGANS_EXPORT_NOT_READY: no genera el xlsx y muestra el mensaje", async () => {
    vi.mocked(finnegansExportApiService.getPreview).mockResolvedValue(buildPreview([buildRow()], { lastExport: null }));
    vi.mocked(finnegansExportApiService.exportDefinitive).mockRejectedValue(
      new ApiError("Hay novedades que necesitan completar su configuración antes de exportar.", "FINNEGANS_EXPORT_NOT_READY", 409),
    );
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Gomez, Ana");

    await user.click(screen.getByRole("button", { name: /exportar xls finnegans/i }));

    await screen.findByText("Hay novedades que necesitan completar su configuración antes de exportar.");
    expect(XLSX_WRITE).not.toHaveBeenCalled();
  });

  it("400 FINNEGANS_EXPORT_REASON_REQUIRED: no genera el xlsx, muestra el mensaje y abre el modal de motivo", async () => {
    // Carrera: la preview todavía no reflejaba un batch creado por otra sesión.
    vi.mocked(finnegansExportApiService.getPreview).mockResolvedValue(buildPreview([buildRow()], { lastExport: null }));
    vi.mocked(finnegansExportApiService.exportDefinitive).mockRejectedValue(
      new ApiError("Reexportar este período requiere indicar un motivo.", "FINNEGANS_EXPORT_REASON_REQUIRED", 400),
    );
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Gomez, Ana");

    await user.click(screen.getByRole("button", { name: /exportar xls finnegans/i }));

    await screen.findByText(/indicá un motivo para reexportar este período/i);
    expect(screen.getByText("Reexportar período")).toBeInTheDocument();
    expect(XLSX_WRITE).not.toHaveBeenCalled();
  });

  it("loading state: muestra 'Generando...' mientras espera el endpoint definitivo", async () => {
    vi.mocked(finnegansExportApiService.getPreview).mockResolvedValue(buildPreview([buildRow()], { lastExport: null }));
    let resolveDefinitive!: (value: FinnegansExportResult) => void;
    vi.mocked(finnegansExportApiService.exportDefinitive).mockReturnValue(new Promise((resolve) => { resolveDefinitive = resolve; }));
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Gomez, Ana");

    await user.click(screen.getByRole("button", { name: /exportar xls finnegans/i }));

    expect(await screen.findByRole("button", { name: /generando/i })).toBeDisabled();
    resolveDefinitive(buildExportResult([buildRow()]));
    await waitFor(() => expect(XLSX_WRITE).toHaveBeenCalled());
  });
});

describe("FinnegansExportPage — doble click e idempotencia (Etapa 15L.4 §23/§24/§38)", () => {
  it("dos clicks rápidos sólo generan una llamada al endpoint definitivo (double click bloqueado)", async () => {
    vi.mocked(finnegansExportApiService.getPreview).mockResolvedValue(buildPreview([buildRow()], { lastExport: null }));
    let resolveDefinitive!: (value: FinnegansExportResult) => void;
    vi.mocked(finnegansExportApiService.exportDefinitive).mockReturnValue(new Promise((resolve) => { resolveDefinitive = resolve; }));
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Gomez, Ana");

    const button = screen.getByRole("button", { name: /exportar xls finnegans/i });
    await user.click(button);
    await user.click(button);

    expect(finnegansExportApiService.exportDefinitive).toHaveBeenCalledTimes(1);
    resolveDefinitive(buildExportResult([buildRow()]));
    await waitFor(() => expect(XLSX_WRITE).toHaveBeenCalled());
  });

  it("dos exportaciones separadas (no un doble click del mismo intento) usan idempotencyKey distinta", async () => {
    vi.mocked(finnegansExportApiService.getPreview).mockResolvedValue(buildPreview([buildRow()], { lastExport: null }));
    vi.mocked(finnegansExportApiService.exportDefinitive).mockResolvedValue(buildExportResult([buildRow()]));
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Gomez, Ana");

    await user.click(screen.getByRole("button", { name: /exportar xls finnegans/i }));
    await waitFor(() => expect(finnegansExportApiService.exportDefinitive).toHaveBeenCalledTimes(1));

    await user.click(screen.getByRole("button", { name: /exportar xls finnegans/i }));
    await waitFor(() => expect(finnegansExportApiService.exportDefinitive).toHaveBeenCalledTimes(2));

    const calls = vi.mocked(finnegansExportApiService.exportDefinitive).mock.calls;
    const firstKey = calls[0]![0].idempotencyKey;
    const secondKey = calls[1]![0].idempotencyKey;
    expect(firstKey).not.toBe(secondKey);
  });
});

describe("FinnegansExportPage — Etapa 9G (refresh silencioso al cambiar de período)", () => {
  it("la exportación no se dispara al montar la pantalla — sólo al hacer click en el botón", async () => {
    vi.mocked(finnegansExportApiService.getPreview).mockResolvedValue(buildPreview([buildRow()], { lastExport: null }));
    renderPage();

    await screen.findByText("Gomez, Ana");
    expect(finnegansExportApiService.exportDefinitive).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: /exportar xls finnegans/i })).toBeEnabled();
  });
});

// FN4 (docs/plans/FINNEGANS_NOVELTIES_INTEGRATION_PLAN.md §19).
describe("FinnegansExportPage — FN4 formato de importación", () => {
  const warned = (fingerprint: string) => buildPreview([buildRow(), buildRow({ id: "row-2" })], {
    import: {
      confirmationFingerprint: fingerprint,
      warnings: { total: 2, overlappingRanges: 0, sameDates: 0, identicalRows: 2 },
      rows: [toImportRow(buildRow(), { aviso: "FILA_IDENTICA" }), toImportRow(buildRow({ id: "row-2" }), { aviso: "FILA_IDENTICA" })],
    },
  });

  it("muestra las nueve columnas oficiales en orden y pide la preview en XLS", async () => {
    vi.mocked(finnegansExportApiService.getPreview).mockResolvedValue(buildPreview([buildRow()]));
    renderPage();
    await screen.findByText("Gomez, Ana");
    const headers = screen.getAllByRole("columnheader").map((cell) => cell.textContent);
    expect(headers).toEqual(["Persona", "LEGAJO", "NOVEDAD", "CENTROCOSTO", "VALOR1", "DATOADICIONAL", "FECHAAPLICACION", "FECHADESDE", "FECHAHASTA", "DESCRIPCION", "Estado", "Aviso"]);
    expect(screen.getByRole("button", { name: /exportar xls finnegans/i })).toBeEnabled();
  });

  it("con advertencias: exportar exige confirmar; la confirmación se invalida si cambia la huella", async () => {
    vi.mocked(finnegansExportApiService.getPreview).mockResolvedValue(warned("fp-1"));
    vi.mocked(finnegansExportApiService.exportDefinitive).mockResolvedValue(buildExportResult([buildRow()]));
    const user = userEvent.setup();
    renderPage();
    await screen.findAllByText("Fila idéntica");
    const exportButton = screen.getByRole("button", { name: /exportar xls finnegans/i });
    expect(exportButton).toBeDisabled();

    await user.click(screen.getByRole("checkbox", { name: /revisé las advertencias/i }));
    expect(exportButton).toBeEnabled();

    // Otra fecha → otra preview con otra huella: hay que volver a confirmar.
    vi.mocked(finnegansExportApiService.getPreview).mockResolvedValue(warned("fp-2"));
    fireEvent.change(screen.getByLabelText("Fecha de aplicación"), { target: { value: `${initialPeriod}-15` } });
    await waitFor(() => expect(finnegansExportApiService.getPreview).toHaveBeenLastCalledWith(initialPeriod, { format: "XLS", applicationDate: `${initialPeriod}-15` }));
    await waitFor(() => expect(screen.getByRole("checkbox", { name: /revisé las advertencias/i })).not.toBeChecked());
    expect(screen.getByRole("button", { name: /exportar xls finnegans/i })).toBeDisabled();

    await user.click(screen.getByRole("checkbox", { name: /revisé las advertencias/i }));
    await user.click(screen.getByRole("button", { name: /exportar xls finnegans/i }));
    await waitFor(() => expect(finnegansExportApiService.exportDefinitive).toHaveBeenCalledWith(expect.objectContaining({ confirmationFingerprint: "fp-2" })));
  });

  it("fecha de aplicación fuera de rango: avisa y no consulta ni permite exportar", async () => {
    vi.mocked(finnegansExportApiService.getPreview).mockResolvedValue(buildPreview([buildRow()]));
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Gomez, Ana");
    const calls = vi.mocked(finnegansExportApiService.getPreview).mock.calls.length;
    fireEvent.change(screen.getByLabelText("Fecha de aplicación"), { target: { value: "2001-01-01" } });
    expect(await screen.findByText(/la fecha de aplicación tiene que estar entre/i)).toBeInTheDocument();
    expect(vi.mocked(finnegansExportApiService.getPreview).mock.calls.length).toBe(calls);
    expect(screen.getByRole("button", { name: /exportar xls finnegans/i })).toBeDisabled();
  });

  it("409 FINNEGANS_EXPORT_CONTENT_CHANGED: no genera archivo, avisa y recarga la preview", async () => {
    vi.mocked(finnegansExportApiService.getPreview).mockResolvedValue(buildPreview([buildRow()]));
    vi.mocked(finnegansExportApiService.exportDefinitive).mockRejectedValue(new ApiError("cambió", "FINNEGANS_EXPORT_CONTENT_CHANGED", 409));
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Gomez, Ana");
    const calls = vi.mocked(finnegansExportApiService.getPreview).mock.calls.length;
    await user.click(screen.getByRole("button", { name: /exportar xls finnegans/i }));
    expect(await screen.findByText(/cambiaron desde la vista previa/i)).toBeInTheDocument();
    await waitFor(() => expect(vi.mocked(finnegansExportApiService.getPreview).mock.calls.length).toBeGreaterThan(calls));
    expect(XLSX_WRITE).not.toHaveBeenCalled();
  });

  it("la descripción (observación) queda oculta hasta pedir verla", async () => {
    vi.mocked(finnegansExportApiService.getPreview).mockResolvedValue(buildPreview([buildRow()], { import: { rows: [toImportRow(buildRow(), { DESCRIPCION: "Reposo médico" })] } }));
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Oculta");
    expect(screen.queryByText("Reposo médico")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /mostrar descripciones/i }));
    expect(screen.getByText("Reposo médico")).toBeInTheDocument();
  });

  it("historial: cada versión se descarga en su formato original desde el lote guardado", async () => {
    vi.mocked(finnegansExportApiService.getPreview).mockResolvedValue(buildPreview([buildRow()]));
    vi.mocked(finnegansExportApiService.getHistory).mockResolvedValue({
      period: initialPeriod,
      batches: [
        { ...buildBatchSummary({ id: "b-2", version: 2, isReexport: true }), diff: null },
        { ...buildBatchSummary({ id: "b-1", version: 1, format: "XLSX", layout: "LEGACY_V1", applicationDate: null }), diff: null },
      ],
    });
    vi.mocked(finnegansExportApiService.getHistoryDetail).mockImplementation(async (id) => id === "b-2"
      ? { batch: buildBatchSummary({ id: "b-2", version: 2 }), rows: [buildRow()], import: { ...buildImport([buildRow()]), confirmationFingerprint: undefined }, diff: null }
      : { batch: buildBatchSummary({ id: "b-1", format: "XLSX", layout: "LEGACY_V1", applicationDate: null }), rows: [buildRow()], diff: null });
    const user = userEvent.setup();
    renderPage();
    expect(await screen.findByText(/XLSX \(formato anterior\)/)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Descargar versión 2" }));
    await waitFor(() => expect(XLSX_WRITE).toHaveBeenLastCalledWith(expect.anything(), `finnegans_novedades_${initialPeriod}.xls`, { bookType: "biff8", bookSST: true }));
    await user.click(screen.getByRole("button", { name: "Descargar versión 1" }));
    await waitFor(() => expect(XLSX_WRITE).toHaveBeenLastCalledWith(expect.anything(), `finnegans_novedades_${initialPeriod}.xlsx`, { compression: true }));
    expect(finnegansExportApiService.exportDefinitive).not.toHaveBeenCalled();
  });
});

// FN4 §20 (Codex Review 1/3 de FN4).
describe("FinnegansExportPage — FN4 §20 límite, privacidad y período", () => {
  afterEach(() => { fileLimits.maxRows = 65_535; });

  it("P1: más filas que el límite del XLS: avisa y no permite exportar", async () => {
    fileLimits.maxRows = 1;
    vi.mocked(finnegansExportApiService.getPreview).mockResolvedValue(buildPreview([buildRow(), buildRow({ id: "row-2" })]));
    renderPage();
    expect(await screen.findByText(/el archivo xls admite hasta/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /exportar xls finnegans/i })).toBeDisabled();
  });

  it("P1: el 422 del backend por el límite se muestra tal cual, sin archivo", async () => {
    vi.mocked(finnegansExportApiService.getPreview).mockResolvedValue(buildPreview([buildRow()]));
    vi.mocked(finnegansExportApiService.exportDefinitive).mockRejectedValue(new ApiError("El archivo XLS admite hasta 65.535 novedades y este período tiene 70.000. No se generó la exportación.", "FINNEGANS_EXPORT_XLS_ROW_LIMIT_EXCEEDED", 422));
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Gomez, Ana");
    await user.click(screen.getByRole("button", { name: /exportar xls finnegans/i }));
    expect(await screen.findByText(/este período tiene 70\.000/)).toBeInTheDocument();
    expect(XLSX_WRITE).not.toHaveBeenCalled();
  });

  it("P1: una versión histórica que no entra en un XLS muestra el error explícito", async () => {
    vi.mocked(finnegansExportApiService.getPreview).mockResolvedValue(buildPreview([buildRow()]));
    vi.mocked(finnegansExportApiService.getHistory).mockResolvedValue({ period: initialPeriod, batches: [{ ...buildBatchSummary(), diff: null }] });
    vi.mocked(finnegansExportApiService.getHistoryDetail).mockResolvedValue({ batch: buildBatchSummary(), rows: [buildRow()], import: buildImport([buildRow()]), diff: null });
    vi.mocked(downloadFinnegansImportXls).mockRejectedValueOnce(new FinnegansXlsRowLimitError(70_000));
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "Descargar versión 1" }));
    expect(await screen.findByText(/este período tiene 70\.000/)).toBeInTheDocument();
  });

  it("P2: al cambiar de período las descripciones vuelven a ocultarse", async () => {
    const withDescription = (period: string) => ({ ...buildPreview([buildRow()], { import: { rows: [toImportRow(buildRow(), { DESCRIPCION: `Reposo ${period}` })] } }), period });
    vi.mocked(finnegansExportApiService.getPreview).mockImplementation(async (period) => withDescription(period));
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: /mostrar descripciones/i }));
    expect(screen.getByText(`Reposo ${initialPeriod}`)).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("Periodo"), { target: { value: changedPeriod } });
    await waitFor(() => expect(finnegansExportApiService.getPreview).toHaveBeenLastCalledWith(changedPeriod, { format: "XLS" }));
    expect(await screen.findByText("Oculta")).toBeInTheDocument();
    expect(screen.queryByText(`Reposo ${changedPeriod}`)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /mostrar descripciones/i })).toBeInTheDocument();
  });

  it("P2: período borrado: limpia la vista, no consulta, no exporta y descarta la respuesta pendiente", async () => {
    vi.mocked(finnegansExportApiService.getPreview).mockResolvedValueOnce(buildPreview([buildRow()], {
      import: { warnings: { total: 1, overlappingRanges: 0, sameDates: 0, identicalRows: 1 }, rows: [toImportRow(buildRow(), { aviso: "FILA_IDENTICA" })] },
    }));
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Gomez, Ana");
    await user.click(screen.getByRole("checkbox", { name: /revisé las advertencias/i }));

    // Pedido del período siguiente que queda pendiente…
    let resolvePending!: (value: FinnegansExportPreview) => void;
    vi.mocked(finnegansExportApiService.getPreview).mockReturnValueOnce(new Promise((resolve) => { resolvePending = resolve; }));
    fireEvent.change(screen.getByLabelText("Periodo"), { target: { value: changedPeriod } });
    await waitFor(() => expect(finnegansExportApiService.getPreview).toHaveBeenLastCalledWith(changedPeriod, { format: "XLS" }));

    // …y el período se borra antes de que llegue.
    const previewCalls = vi.mocked(finnegansExportApiService.getPreview).mock.calls.length;
    const historyCalls = vi.mocked(finnegansExportApiService.getHistory).mock.calls.length;
    fireEvent.change(screen.getByLabelText("Periodo"), { target: { value: "" } });
    expect(await screen.findByText("Elegí un período válido.")).toBeInTheDocument();
    expect(screen.queryByText("Gomez, Ana")).not.toBeInTheDocument();
    expect(screen.queryByText(/revisé las advertencias/i)).not.toBeInTheDocument();
    expect(screen.getByText("Elegí un período para ver el historial.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /exportar xls finnegans/i })).toBeDisabled();

    resolvePending(buildPreview([buildRow({ employeeName: "Respuesta vieja" })]));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByText("Respuesta vieja")).not.toBeInTheDocument();
    expect(vi.mocked(finnegansExportApiService.getPreview).mock.calls.length).toBe(previewCalls);
    expect(vi.mocked(finnegansExportApiService.getHistory).mock.calls.length).toBe(historyCalls);
  });
});

// FN4 §21 (Codex Review 2/3 de FN4).
describe("FinnegansExportPage — FN4 §21", () => {
  it("P2: con una respuesta demorada, mostrar descripciones no se aplica a la preview nueva", async () => {
    const withDescription = (label: string) => buildPreview([buildRow()], { import: { rows: [toImportRow(buildRow(), { DESCRIPCION: label })] } });
    vi.mocked(finnegansExportApiService.getPreview).mockResolvedValueOnce(withDescription("Reposo anterior"));
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: /mostrar descripciones/i }));
    expect(screen.getByText("Reposo anterior")).toBeInTheDocument();

    let resolveLate!: (value: FinnegansExportPreview) => void;
    vi.mocked(finnegansExportApiService.getPreview).mockReturnValueOnce(new Promise((resolve) => { resolveLate = resolve; }));
    fireEvent.change(screen.getByLabelText("Periodo"), { target: { value: changedPeriod } });

    // Mientras llega la preview nueva: descripciones ocultas y el control deshabilitado.
    const toggle = await screen.findByRole("button", { name: /mostrar descripciones/i });
    expect(toggle).toBeDisabled();
    await user.click(toggle);
    expect(screen.queryByText("Reposo anterior")).not.toBeInTheDocument();

    resolveLate(withDescription("Reposo nuevo"));
    expect(await screen.findByText("Oculta")).toBeInTheDocument();
    expect(screen.queryByText("Reposo nuevo")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /mostrar descripciones/i }));
    expect(screen.getByText("Reposo nuevo")).toBeInTheDocument();
  });

  it("P1: una descripción que no entra en una celda XLS avisa y bloquea la exportación", async () => {
    vi.mocked(finnegansExportApiService.getPreview).mockResolvedValue(buildPreview([buildRow()], { import: { rows: [toImportRow(buildRow(), { DESCRIPCION: "x".repeat(4_111) })] } }));
    renderPage();
    expect(await screen.findByText(/la columna descripcion de la fila 1 tiene 4\.111 caracteres/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /exportar xls finnegans/i })).toBeDisabled();
  });
});

// FN4 §22 (Codex Review 3/3 de FN4).
describe("FinnegansExportPage — FN4 §22", () => {
  it("P2: POST exitoso con descarga fallida informa que la versión quedó registrada y no crea otra", async () => {
    vi.mocked(finnegansExportApiService.getPreview).mockResolvedValue(buildPreview([buildRow()]));
    vi.mocked(finnegansExportApiService.exportDefinitive).mockResolvedValue(buildExportResult([buildRow()], { version: 3 }));
    vi.mocked(downloadFinnegansImportXls).mockRejectedValueOnce(new Error("chunk xlsx no disponible"));
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Gomez, Ana");
    const historyCalls = vi.mocked(finnegansExportApiService.getHistory).mock.calls.length;
    const previewCalls = vi.mocked(finnegansExportApiService.getPreview).mock.calls.length;

    await user.click(screen.getByRole("button", { name: /exportar xls finnegans/i }));

    expect(await screen.findByText(/la versión 3 quedó registrada, pero no se pudo descargar el archivo/i)).toHaveTextContent(/descargala desde el historial/i);
    expect(screen.queryByText(/no pudimos generar la exportación/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/se generó la versión/i)).not.toBeInTheDocument();
    // Historial y estado del lote se actualizan igual; no hay un segundo POST.
    await waitFor(() => expect(vi.mocked(finnegansExportApiService.getHistory).mock.calls.length).toBeGreaterThan(historyCalls));
    await waitFor(() => expect(vi.mocked(finnegansExportApiService.getPreview).mock.calls.length).toBeGreaterThan(previewCalls));
    expect(finnegansExportApiService.exportDefinitive).toHaveBeenCalledTimes(1);
  });

  it("P2: durante una exportación demorada período y fecha quedan fijos y se restauran al terminar (éxito)", async () => {
    vi.mocked(finnegansExportApiService.getPreview).mockResolvedValue(buildPreview([buildRow()]));
    let resolveExport!: (value: FinnegansExportResult) => void;
    vi.mocked(finnegansExportApiService.exportDefinitive).mockReturnValueOnce(new Promise((resolve) => { resolveExport = resolve; }));
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Gomez, Ana");
    await user.click(screen.getByRole("button", { name: /exportar xls finnegans/i }));

    const periodInput = screen.getByLabelText("Periodo");
    const dateInput = screen.getByLabelText("Fecha de aplicación");
    await waitFor(() => expect(periodInput).toBeDisabled());
    expect(dateInput).toBeDisabled();
    await user.type(periodInput, "1");
    expect(periodInput).toHaveValue(initialPeriod);

    resolveExport(buildExportResult([buildRow()], { version: 2 }));
    expect(await screen.findByText(/se generó la versión 2/i)).toBeInTheDocument();
    expect(periodInput).toHaveValue(initialPeriod);
    expect(finnegansExportApiService.exportDefinitive).toHaveBeenCalledWith(expect.objectContaining({ period: initialPeriod }));
    await waitFor(() => expect(periodInput).toBeEnabled());
    expect(dateInput).toBeEnabled();
  });

  it("P2: un error demorado (motivo requerido) abre el modal sobre el período del intento y restaura los controles", async () => {
    vi.mocked(finnegansExportApiService.getPreview).mockResolvedValue(buildPreview([buildRow()]));
    let rejectExport!: (error: unknown) => void;
    vi.mocked(finnegansExportApiService.exportDefinitive).mockReturnValueOnce(new Promise((_, reject) => { rejectExport = reject; }));
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Gomez, Ana");
    await user.click(screen.getByRole("button", { name: /exportar xls finnegans/i }));
    const periodInput = screen.getByLabelText("Periodo");
    await waitFor(() => expect(periodInput).toBeDisabled());

    rejectExport(new ApiError("Reexportar este período requiere indicar un motivo.", "FINNEGANS_EXPORT_REASON_REQUIRED", 400));
    expect(await screen.findByText("Reexportar período")).toBeInTheDocument();
    expect(periodInput).toHaveValue(initialPeriod);
    await waitFor(() => expect(periodInput).toBeEnabled());
    expect(screen.getByLabelText("Fecha de aplicación")).toBeEnabled();
  });

  it("P2: fecha fuera de rango mientras carga otro período descarta la vista anterior y cierra la recarga", async () => {
    vi.mocked(finnegansExportApiService.getPreview).mockResolvedValueOnce(buildPreview([buildRow({ employeeName: "Periodo, Anterior" })]));
    renderPage();
    await screen.findByText("Periodo, Anterior");

    // B queda cargando…
    let resolveB!: (value: FinnegansExportPreview) => void;
    vi.mocked(finnegansExportApiService.getPreview).mockReturnValueOnce(new Promise((resolve) => { resolveB = resolve; }));
    fireEvent.change(screen.getByLabelText("Periodo"), { target: { value: changedPeriod } });
    await waitFor(() => expect(finnegansExportApiService.getPreview).toHaveBeenLastCalledWith(changedPeriod, { format: "XLS" }));
    // …y se elige una fecha fuera de B (un día del período anterior).
    fireEvent.change(screen.getByLabelText("Fecha de aplicación"), { target: { value: `${initialPeriod}-15` } });

    expect(await screen.findByText(/la fecha de aplicación tiene que estar entre/i)).toBeInTheDocument();
    expect(screen.queryByText("Periodo, Anterior")).not.toBeInTheDocument();
    expect(screen.queryByRole("checkbox", { name: /revisé las advertencias/i })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /xls finnegans/i })).toBeDisabled();

    // La respuesta tardía de B no se aplica: corresponde a otra fecha.
    resolveB(buildPreview([buildRow({ employeeName: "Periodo, Nuevo" })]));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.queryByText("Periodo, Nuevo")).not.toBeInTheDocument();

    // Con una fecha válida la recarga vuelve a funcionar (refreshing no quedó colgado).
    vi.mocked(finnegansExportApiService.getPreview).mockResolvedValueOnce(buildPreview([buildRow({ employeeName: "Periodo, Valido" })]));
    fireEvent.change(screen.getByLabelText("Fecha de aplicación"), { target: { value: `${changedPeriod}-10` } });
    expect(await screen.findByText("Periodo, Valido")).toBeInTheDocument();
    expect(finnegansExportApiService.getPreview).toHaveBeenLastCalledWith(changedPeriod, { format: "XLS", applicationDate: `${changedPeriod}-10` });
    await waitFor(() => expect(screen.getByRole("button", { name: /xls finnegans/i })).toBeEnabled());
  });
});
