import { expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { ShiftEmployeesPanel } from "./ShiftEmployeesPanel";
import { ApiError } from "../../services/api/apiClient";
import { shiftAssignmentApiService } from "../../services/api/shiftAssignmentApiService";

vi.mock("../../services/api/shiftAssignmentApiService", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../services/api/shiftAssignmentApiService")>();
  return { ...actual, shiftAssignmentApiService: { ...actual.shiftAssignmentApiService, getAll: vi.fn(), assign: vi.fn() } };
});
vi.mock("../employees/EmployeeRemoteSelector", () => ({
  EmployeeRemoteSelector: ({ onChange }: { onChange: (value: unknown[]) => void }) => <button type="button" onClick={() => onChange([{ id: "e1" }])}>Elegir a Ana</button>,
}));

it("muestra dentro del modal por qué no se puede asignar un segundo turno sin horario fijo", async () => {
  const message = "Pérez, Ana · Legajo 001 ya tiene el turno sin horario fijo GR-L - Libre en esas fechas.";
  vi.mocked(shiftAssignmentApiService.getAll).mockResolvedValue([]);
  vi.mocked(shiftAssignmentApiService.assign).mockRejectedValue(new ApiError(message, "SHIFT_ASSIGNMENT_UNSCHEDULED_OVERLAP", 409));
  render(<ShiftEmployeesPanel shiftTemplateId="t1" canEdit />);
  fireEvent.click(await screen.findByRole("button", { name: "Asignar empleados" }));
  const dialog = screen.getByRole("dialog");
  fireEvent.click(within(dialog).getByRole("button", { name: "Elegir a Ana" }));
  fireEvent.click(within(dialog).getByRole("button", { name: "Asignar seleccionados" }));
  expect(await within(dialog).findByRole("alert")).toHaveTextContent(message);
});
