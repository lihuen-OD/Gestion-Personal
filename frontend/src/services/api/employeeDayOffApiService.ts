import { apiRequest } from "./apiClient";
import type { ListMeta } from "./listQuery";
import { invalidateCacheFamily, NOVELTY_COVERAGE_DERIVED_CACHE_FAMILIES, type CacheFamily } from "../cache";

// Francos por persona y fecha (docs/decisions/EMPLOYEE_DAY_OFF.md §19–§20).
// - ROTATION: descanso de la rotación. Lo trabajado computa normalmente.
// - INDIVIDUAL: franco asignado a la persona desde Carga de horas (§20). Lo
//   trabajado también computa normalmente.
// - MANUAL: franco histórico (anterior a §20); conserva su contabilidad (las
//   horas del fichador no computan salvo reconocimiento).
// Respuestas previas a esta versión no traen `source`: se tratan como MANUAL.
export type DayOffSource = "MANUAL" | "INDIVIDUAL" | "ROTATION";

// Actividad registrada por el fichador en las jornadas de esa fecha operativa
// (evidencia). Lo que computa lo dice la contabilidad del backend.
export type DayOffActivity = {
  source?: DayOffSource;
  notes: string | null;
  activityShifts: number;
  activityMinutes: number;
};

export type TimeGridDayOff = DayOffActivity & { status: "ACTIVO" };

export type DayOffBlockTemplate = { id: string; code: string; name: string; startTime: string; endTime: string };

export type DayOffCandidate = {
  employee: { id: string; legajo: string; firstName: string; lastName: string };
  dayOff: boolean;
  // Descanso efectivo de la rotación (sin feriado, convocatoria ni SIN_TURNO que lo reemplace): admite horario al quitar o trasladar.
  effectiveRest: boolean;
  dayOffSource: DayOffSource | null;
  // Excepción individual guardada (DAY_OFF = franco; WORKDAY = se quitó el descanso de la rotación).
  exception: {
    id: string;
    status: "ACTIVO" | "CANCELADO";
    kind: "DAY_OFF" | "WORKDAY";
    notes: string | null;
    transferId: string | null;
    blocks: Array<{ blockIndex: number; shiftTemplate: DayOffBlockTemplate }>;
  } | null;
  // Lo que dice la grilla de la rotación (sin excepciones).
  rotation: { planKind: string; blocks: Array<{ shiftTemplateId: string; code: string; startTime: string; endTime: string }> } | null;
  // Convocado a trabajar el feriado de esa fecha: el backend bloquea el franco.
  holidayWork: boolean;
  // Período cerrado: no se modifica hasta reabrirlo.
  periodLocked: boolean;
};

export type DayOffBlocksInput = Array<{ shiftTemplateId: string }>;

export type SaveDayOffsInput = {
  date: string;
  employees: Array<{ employeeId: string; dayOff: boolean; blocks?: DayOffBlocksInput; notes?: string | null }>;
};

export type DayOffSaveSummary = { changed: number; unchanged: number; activityAlerts: number; resolvedActivityAlerts: number; resolvedInactivityIncidents: number };
export type SaveDayOffsResult = { date: string; summary: DayOffSaveSummary };
export type TransferDayOffInput = { employeeId: string; fromDate: string; toDate: string; blocks?: DayOffBlocksInput; notes?: string | null };
export type TransferDayOffResult = { transferId: string; summary: DayOffSaveSummary };

// Un franco cambia obligaciones y horas (grilla, resumen, dashboard, cierres,
// novedades) y puede crear o resolver alertas con su notificación — mismo
// alcance que el backend (EMPLOYEE_DAY_OFF.md §14, §20).
const DAY_OFF_DEPENDENT_CACHE_FAMILIES: readonly CacheFamily[] = [...NOVELTY_COVERAGE_DERIVED_CACHE_FAMILIES, "shift-alerts", "notifications"];

const invalidateDependents = (reason: string) => Promise.all(DAY_OFF_DEPENDENT_CACHE_FAMILIES.map((family) => invalidateCacheFamily(family, reason)));

export const employeeDayOffApiService = {
  // Sin caché: el modal decide con el estado vigente.
  async getByDate(filters: { date: string; search?: string; employeeId?: string; page?: number; take?: number }) {
    const params = new URLSearchParams({ date: filters.date, page: String(filters.page || 1), take: String(filters.take || 50) });
    if (filters.search?.trim()) params.set("search", filters.search.trim());
    if (filters.employeeId) params.set("employeeId", filters.employeeId);
    const response = await apiRequest<{ data: { date: string; items: DayOffCandidate[] }; meta: ListMeta }>(`/employee-day-offs/by-date?${params.toString()}`, { apiCache: false });
    return { items: response.data.items, meta: response.meta };
  },

  async save(input: SaveDayOffsInput): Promise<SaveDayOffsResult> {
    const response = await apiRequest<{ data: SaveDayOffsResult }>("/employee-day-offs", { method: "PUT", body: input });
    await invalidateDependents("employee day offs saved");
    return response.data;
  },

  async transfer(input: TransferDayOffInput): Promise<TransferDayOffResult> {
    const response = await apiRequest<{ data: TransferDayOffResult }>("/employee-day-offs/transfer", { method: "POST", body: input });
    await invalidateDependents("employee day off transferred");
    return response.data;
  },
};
