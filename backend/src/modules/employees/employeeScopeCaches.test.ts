import { describe, expect, it, vi } from "vitest";
import { dashboardMetricsCache } from "../dashboard/dashboard.cache";
import { documentsListCache } from "../documents/documents.cache";
import { noveltiesListCache } from "../novelties/novelties.cache";
import { shiftAlertListCache } from "../shifts/shiftAlert.cache";
import { shiftAssignmentSummaryCache } from "../shifts/shiftAssignment.cache";
import {
  attendanceObservationsCache, attendanceSummaryCache, homeSummaryCache, timeEntriesListCache, timeEntriesPeriodEmployeesCache, timeEntriesSummaryCache,
} from "../time-entries/timeEntries.cache";
import { closuresCache, doubleRulesCache, notificationsListCache, shiftTemplatesCache } from "../workforce-management/workforce.cache";
import { clearEmployeeReadCaches } from "./employees.controller";
import { invalidateEmployeeScopeCaches, startDailyEmployeeScopeInvalidation } from "./employeeScopeCaches";

// Las 6 cachés de Legajos son privadas del controller: se verifica la llamada.
vi.mock("./employees.controller", () => ({ clearEmployeeReadCaches: vi.fn() }));

type AnyCache = { get(key: string): unknown; set(key: string, value: never): void };
const KEY = "user-n2:NIVEL_2_SUPERVISION:/api/x";
const fill = (caches: AnyCache[]) => caches.forEach((cache) => cache.set(KEY, { cached: true } as never));

describe("invalidateEmployeeScopeCaches", () => {
  const scoped: Array<[string, AnyCache]> = [
    ["horas: listado", timeEntriesListCache],
    ["horas: resumen", timeEntriesSummaryCache],
    ["horas: período por persona", timeEntriesPeriodEmployeesCache],
    ["asistencia: resumen", attendanceSummaryCache],
    ["horas: inicio", homeSummaryCache],
    ["asistencia: observaciones", attendanceObservationsCache],
    ["novedades", noveltiesListCache],
    ["documentos", documentsListCache],
    ["alertas de turnos", shiftAlertListCache],
    ["turnos: resumen", shiftAssignmentSummaryCache],
    ["cierres", closuresCache],
    ["dashboard", dashboardMetricsCache],
  ] as Array<[string, AnyCache]>;
  const global: Array<[string, AnyCache]> = [
    ["plantillas de turno", shiftTemplatesCache],
    ["reglas de hora especial", doubleRulesCache],
    ["notificaciones (por destinatario)", notificationsListCache],
  ] as Array<[string, AnyCache]>;

  it("limpia todas las cachés de lectura que dependen de employeeAccessWhere, incluidas las de Legajos", () => {
    fill(scoped.map(([, cache]) => cache));
    invalidateEmployeeScopeCaches();
    for (const [name, cache] of scoped) expect(cache.get(KEY), name).toBeUndefined();
    expect(clearEmployeeReadCaches).toHaveBeenCalledTimes(1);
  });

  it("no toca cachés globales ni las que no dependen del alcance", () => {
    fill(global.map(([, cache]) => cache));
    invalidateEmployeeScopeCaches();
    for (const [name, cache] of global) expect(cache.get(KEY), name).toEqual({ cached: true });
  });
});

describe("startDailyEmployeeScopeInvalidation", () => {
  it("invalida al empezar cada día en Argentina (+1 s) y se vuelve a programar", () => {
    vi.useFakeTimers();
    try {
      // 2026-12-15 23:59:00 en Argentina (UTC-3) = 02:59:00Z del 16.
      vi.setSystemTime(new Date("2026-12-16T02:59:00.000Z"));
      vi.mocked(clearEmployeeReadCaches).mockClear();
      const stop = startDailyEmployeeScopeInvalidation();
      vi.advanceTimersByTime(60_000);
      expect(clearEmployeeReadCaches).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1_000);
      expect(clearEmployeeReadCaches).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(24 * 60 * 60 * 1_000);
      expect(clearEmployeeReadCaches).toHaveBeenCalledTimes(2);
      stop();
      vi.advanceTimersByTime(24 * 60 * 60 * 1_000);
      expect(clearEmployeeReadCaches).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
