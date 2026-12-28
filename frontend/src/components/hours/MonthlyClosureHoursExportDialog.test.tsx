import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MonthlyClosureHoursExportDialog } from "./MonthlyClosureHoursExportDialog";
import { CLOSURE_HOURS_EXPORT_MAX_SELECTED, workforceApiService, type MonthlyClosure } from "../../services/api/workforceApiService";

vi.mock("../../services/api/workforceApiService", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../services/api/workforceApiService")>()),
  workforceApiService: { exportClosureHours: vi.fn() },
}));
vi.mock("../../services/api/apiClient", async (importOriginal) => ({ ...(await importOriginal<typeof import("../../services/api/apiClient")>()), saveDownloadedFile: vi.fn() }));

const PERIOD = "2026-10";
const closedRows = (count: number): MonthlyClosure[] => Array.from({ length: count }, (_, index) => {
  const id = `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
  return { id: `c${index}`, employeeId: id, period: PERIOD, status: "CERRADO", employee: { id, legajo: String(index + 1), firstName: "N", lastName: "A" } } as MonthlyClosure;
});
const renderDialog = (selectedRows: MonthlyClosure[], closedCount = selectedRows.length) => render(
  <MonthlyClosureHoursExportDialog period={PERIOD} closedCount={closedCount} closedEmployeesFingerprint={"c".repeat(64)} selectedRows={selectedRows} close={vi.fn()} onExported={vi.fn()} onScopeChanged={vi.fn()} />,
);

beforeEach(() => {
  vi.mocked(workforceApiService.exportClosureHours).mockReset().mockResolvedValue({ blob: new Blob(["x"]), fileName: "f.xlsx" });
});

describe("MonthlyClosureHoursExportDialog — tope de la selección", () => {
  it("el tope coincide con el del backend", () => {
    expect(CLOSURE_HOURS_EXPORT_MAX_SELECTED).toBe(500);
  });

  it("aclara que Horas normales incluye la cobertura de novedades que también va a Finnegans", () => {
    renderDialog(closedRows(1));
    expect(screen.getByText(/Horas normales incluye la cobertura de novedades/)).toHaveTextContent("también se informan en la exportación a Finnegans");
    expect(screen.queryByText(/No incluye novedades/)).not.toBeInTheDocument();
  });

  it("500 seleccionados se exportan", async () => {
    const rows = closedRows(500);
    renderDialog(rows);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Exportar 500 legajos" }));
    expect(workforceApiService.exportClosureHours).toHaveBeenCalledWith({ period: PERIOD, scope: "SELECTED", employeeIds: rows.map((row) => row.employeeId) });
  });

  it("501 seleccionados se bloquean con un aviso claro; «Todos los legajos cerrados» no tiene tope", async () => {
    renderDialog(closedRows(501), 800);
    expect(screen.getByRole("alert")).toHaveTextContent("Se pueden exportar hasta 500 legajos seleccionados por vez y hay 501 seleccionados.");
    expect(screen.getByRole("alert")).toHaveTextContent("Reducí la selección o elegí «Todos los legajos cerrados»");
    expect(screen.getByRole("button", { name: "Exportar 501 legajos" })).toBeDisabled();

    await userEvent.click(screen.getByRole("radio", { name: /Todos los legajos cerrados/ }));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Exportar 800 legajos" }));
    expect(workforceApiService.exportClosureHours).toHaveBeenCalledWith({ period: PERIOD, scope: "ALL_CLOSED", expectedEmployeeCount: 800, closedEmployeesFingerprint: "c".repeat(64) });
  });
});
