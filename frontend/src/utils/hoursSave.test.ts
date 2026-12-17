import { describe, expect, it } from "vitest";
import { ApiError, formatApiErrorMessage } from "../services/api/apiClient";
import { manualBreakdownSaveErrorMessage } from "./hoursSave";

describe("manualBreakdownSaveErrorMessage", () => {
  it("timeout de la transacción (TRANSACTION_TIMEOUT): informa que no se guardó nada, sin detalle técnico", () => {
    const payload = { error: { code: "TRANSACTION_TIMEOUT", message: "Transaction API error: Transaction not found." } };
    const message = manualBreakdownSaveErrorMessage(new ApiError(formatApiErrorMessage(payload), "TRANSACTION_TIMEOUT", 503, payload));
    expect(message).toContain("No se guardó ningún cambio");
    expect(message).not.toMatch(/Transaction|Prisma|P2028/);
  });

  it("un error sin redacción propia conserva el mensaje genérico", () => {
    const payload = { error: { code: "INTERNAL_ERROR", message: "Unexpected server error" } };
    expect(manualBreakdownSaveErrorMessage(new ApiError(formatApiErrorMessage(payload), "INTERNAL_ERROR", 500, payload)))
      .toBe("No pudimos guardar la carga del concepto. Revisá los datos e intentá nuevamente.");
  });
});
