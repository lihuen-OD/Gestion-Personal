import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { ShiftGroupEvaluationModal } from "./ShiftGroupEvaluationModal";
import { shiftGroupApiService, type ShiftGroup, type ShiftGroupEvaluationChange } from "../../services/api/shiftGroupApiService";
import { ApiError } from "../../services/api/apiClient";

vi.mock("../../services/api/shiftGroupApiService", () => ({ shiftGroupApiService: { evaluationHistory: vi.fn(), setEvaluationMode: vi.fn() } }));

const api = vi.mocked(shiftGroupApiService);
const GROUP: ShiftGroup = { id: "g-1", code: "NORTE", name: "Norte", sortOrder: 10, status: "ACTIVO", templateCount: 3, createdAt: "", updatedAt: "" };
const change = (mode: "NORMAL" | "FLEXIBLE", effectiveFrom: string): ShiftGroupEvaluationChange => ({ mode, effectiveFrom, createdByName: "Persona RRHH" });

async function open(history: ShiftGroupEvaluationChange[] = []) {
  api.evaluationHistory.mockResolvedValue(history);
  const onSaved = vi.fn();
  render(<ShiftGroupEvaluationModal group={GROUP} close={vi.fn()} onSaved={onSaved} />);
  await screen.findByLabelText("Rige desde *");
  return { onSaved };
}
const option = (name: RegExp) => screen.getByRole("radio", { name });
const date = () => screen.getByLabelText("Rige desde *");
const save = () => screen.getByRole("button", { name: "Guardar cambio" });

beforeEach(() => {
  vi.clearAllMocks();
  // 22:30 del 30/12 en Argentina: en UTC ya es 31/12.
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-31T01:30:00.000Z") });
});
afterEach(() => vi.useRealTimers());

describe("ShiftGroupEvaluationModal", () => {
  it("ofrece sólo NORMAL y FLEXIBLE, desde mañana en hora argentina, y sin cambios no se puede guardar", async () => {
    await open();
    expect(screen.getAllByRole("radio").map((item) => (item as HTMLInputElement).value)).toEqual(["NORMAL", "FLEXIBLE"]);
    expect(option(/^NORMAL/)).toBeChecked();
    expect(date()).toHaveValue("2026-12-31");
    expect(date()).toHaveAttribute("min", "2026-12-31");
    expect(save()).toBeDisabled();
    expect(screen.getByRole("dialog")).not.toHaveTextContent(/sombra|shadow|DIFERIDO/i);
  });

  it("guarda la modalidad y la fecha elegidas", async () => {
    api.setEvaluationMode.mockResolvedValue([]);
    const { onSaved } = await open();
    fireEvent.click(option(/^FLEXIBLE/));
    fireEvent.change(date(), { target: { value: "2027-01-10" } });
    fireEvent.click(save());
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith("Norte: evaluación FLEXIBLE desde el 10/01/2027."));
    expect(api.setEvaluationMode).toHaveBeenCalledWith("g-1", { mode: "FLEXIBLE", effectiveFrom: "2027-01-10" });
  });

  it.each(["2026-12-30", ""])("fecha «%s»: la rechaza sin llamar al backend", async (value) => {
    await open();
    fireEvent.click(option(/^FLEXIBLE/));
    fireEvent.change(date(), { target: { value } });
    expect(screen.getByRole("alert")).toHaveTextContent("Elegí una fecha desde mañana en adelante.");
    expect(date()).toHaveAttribute("aria-invalid", "true");
    expect(save()).toBeDisabled();
    fireEvent.submit(save().closest("form")!);
    expect(api.setEvaluationMode).not.toHaveBeenCalled();
  });

  it("historial con vigente, programado y autor; avisa del cambio posterior y permite anular el programado", async () => {
    await open([change("NORMAL", "2027-01-10"), change("FLEXIBLE", "2026-12-01"), change("NORMAL", "2026-11-01")]);
    expect(within(screen.getByRole("list", { name: "Historial" })).getAllByRole("listitem").map((item) => item.textContent)).toEqual([
      "NORMALdesde el 10/01/2027Programado · Persona RRHH",
      "FLEXIBLEdesde el 01/12/2026Vigente · Persona RRHH",
      "NORMALdesde el 01/11/2026Persona RRHH",
    ]);
    expect(option(/^FLEXIBLE/)).toBeChecked();
    expect(screen.getByText("Rige hasta el cambio a NORMAL programado para el 10/01/2027.")).toBeInTheDocument();
    fireEvent.change(date(), { target: { value: "2027-01-10" } });
    fireEvent.click(option(/^NORMAL/));
    expect(screen.getByText("Ya hay un cambio a NORMAL programado para esa fecha.")).toBeInTheDocument();
    expect(save()).toBeDisabled();
    fireEvent.click(option(/^FLEXIBLE/));
    expect(screen.getByText("Reemplaza el cambio a NORMAL programado para esa fecha.")).toBeInTheDocument();
    expect(save()).toBeEnabled();
  });

  it("error al guardar: queda abierto con el mensaje", async () => {
    api.setEvaluationMode.mockRejectedValue(new ApiError("La modalidad sólo puede cambiar desde mañana.", "SHIFT_GROUP_MODE_NOT_FUTURE", 400));
    const { onSaved } = await open();
    fireEvent.click(option(/^FLEXIBLE/));
    fireEvent.click(save());
    expect(await screen.findByRole("alert")).toHaveTextContent("La modalidad sólo puede cambiar desde mañana.");
    expect(onSaved).not.toHaveBeenCalled();
    expect(save()).toBeEnabled();
  });

  it("si no carga, ofrece reintentar", async () => {
    api.evaluationHistory.mockRejectedValueOnce(new Error("red"));
    render(<ShiftGroupEvaluationModal group={GROUP} close={vi.fn()} onSaved={vi.fn()} />);
    expect(await screen.findByText("No pudimos cargar la modalidad del grupo.")).toBeInTheDocument();
    api.evaluationHistory.mockResolvedValue([]);
    fireEvent.click(screen.getByRole("button", { name: /Reintentar/ }));
    expect(await screen.findByLabelText("Rige desde *")).toBeInTheDocument();
  });
});
