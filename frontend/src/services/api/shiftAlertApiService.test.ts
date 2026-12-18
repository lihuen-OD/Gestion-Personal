import { beforeEach, describe, expect, it, vi } from "vitest";
import { apiRequest } from "./apiClient";
import { clearAllAppCaches } from "../cache";
import { shiftAlertApiService } from "./shiftAlertApiService";

vi.mock("./apiClient", () => ({ apiRequest: vi.fn() }));

const emptyList = { data: [], meta: { total: 0, pageSize: 20, hasMore: false, nextBefore: null } };

describe("shiftAlertApiService.getAll — filtro Desde/Hasta", () => {
  beforeEach(async () => {
    await clearAllAppCaches("test setup");
    vi.mocked(apiRequest).mockReset();
    vi.mocked(apiRequest).mockResolvedValue(emptyList);
  });

  it("sin fechas no envía dateFrom/dateTo (misma URL que antes)", async () => {
    await shiftAlertApiService.getAll({ status: "PENDIENTE", take: 20 });

    expect(apiRequest).toHaveBeenCalledWith("/shifts/alerts?status=PENDIENTE&take=20", { apiCache: false });
  });

  it("envía dateFrom/dateTo junto con los filtros existentes y el cursor", async () => {
    await shiftAlertApiService.getAll({ type: "INGRESO_TARDE", severity: "CRITICA", status: "ALL", search: " ana ", dateFrom: "2026-12-01", dateTo: "2026-12-15", before: "2026-12-12T10:00:00.000Z", take: 20 });

    const url = vi.mocked(apiRequest).mock.calls[0]![0] as string;
    const params = new URLSearchParams(url.split("?")[1]);
    expect(Object.fromEntries(params)).toEqual({
      type: "INGRESO_TARDE", severity: "CRITICA", status: "ALL", search: "ana",
      dateFrom: "2026-12-01", dateTo: "2026-12-15", before: "2026-12-12T10:00:00.000Z", take: "20",
    });
  });

  it("las fechas forman parte de la clave de caché: otro rango vuelve a consultar, el mismo rango se sirve de caché", async () => {
    await shiftAlertApiService.getAll({ status: "PENDIENTE", dateFrom: "2026-12-01", dateTo: "2026-12-15" });
    await shiftAlertApiService.getAll({ status: "PENDIENTE", dateFrom: "2026-12-10", dateTo: "2026-12-10" });
    await shiftAlertApiService.getAll({ status: "PENDIENTE" });
    await shiftAlertApiService.getAll({ status: "PENDIENTE", dateFrom: "2026-12-01", dateTo: "2026-12-15" });

    expect(apiRequest).toHaveBeenCalledTimes(3);
  });
});
