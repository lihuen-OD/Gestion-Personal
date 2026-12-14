import { apiRequest } from "./apiClient";
import { formatDurationInput, parseDurationInput } from "../../utils/duration";
import { collectAllPages } from "./listQuery";
import { cachePolicies, cachedData, invalidateCacheFamily, NOVELTY_COVERAGE_DERIVED_CACHE_FAMILIES } from "../cache";
import { associatedEmployeesQuery, mapAssociatedEmployeeFromApi, type ApiAssociatedEmployee } from "./associatedEmployeeMapper";
import type {
  EmployeeWorkRegimeAssignment,
  OpenShiftOverflowAction,
  WorkRegime,
  WorkRegimeFilters,
  WorkRegimeKind,
  WorkRegimeStatus,
} from "../../types/workRegime.types";
import type { AssociatedEmployeeFilters, AssociatedEmployeesResult, WorkRegimeEmployeeAssociation, WorkRegimeEmployeesStatusFilter } from "../../types/associatedEmployee.types";

// Etapa 5 (docs/decisions/NOVELTY_COVERAGE_ENGINE.md §13.7): este cambio puede reinterpretar la cobertura de novedades.
function invalidateNoveltyCoverageDerivedCaches(reason: string) {
  return Promise.all(NOVELTY_COVERAGE_DERIVED_CACHE_FAMILIES.map((family) => invalidateCacheFamily(family, reason)));
}

type ApiWorkRegime = {
  id: string;
  code: string;
  name: string;
  kind: WorkRegimeKind;
  alertOnOutOfShift: boolean;
  openShiftOverflowAction: OpenShiftOverflowAction;
  extendedShiftAlertMinutes?: number | null;
  description?: string | null;
  status: WorkRegimeStatus;
  createdAt: string;
  updatedAt: string;
};

type ApiEmployeeWorkRegimeAssignment = {
  id: string;
  employeeId: string;
  workRegimeId: string;
  effectiveFrom: string;
  effectiveTo?: string | null;
  assignedByUserId?: string | null;
  createdAt: string;
  workRegime: ApiWorkRegime;
};

type ApiListMeta = { total: number; page: number; pageSize: number; hasMore: boolean };
type ApiItemResponse = { data: ApiWorkRegime };
type ApiPaginatedResponse = { data: ApiWorkRegime[]; meta: ApiListMeta };
type ApiAssignmentItemResponse = { data: ApiEmployeeWorkRegimeAssignment };
type ApiAssignmentItemOrNullResponse = { data: ApiEmployeeWorkRegimeAssignment | null };
type ApiAssignmentListResponse = { data: ApiEmployeeWorkRegimeAssignment[] };

export function mapWorkRegimeFromApi(item: ApiWorkRegime): WorkRegime {
  return {
    id: item.id,
    code: item.code,
    name: item.name,
    kind: item.kind,
    alertOnOutOfShift: item.alertOnOutOfShift,
    openShiftOverflowAction: item.openShiftOverflowAction,
    extendedShiftAlertMinutes: item.extendedShiftAlertMinutes ?? null,
    description: item.description ?? null,
    status: item.status,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  };
}

// Etapa 10D: el backend guarda/valida extendedShiftAlertMinutes en minutos.
// La UI lo edita como duración HH:MM (MANUAL_BREAKDOWN_PRECEDENCE.md
// §Duraciones): antes se editaba en horas enteras y un umbral de 90 min se
// mostraba como 2 h y se volvía a guardar como 120 (pérdida silenciosa).
export const EXTENDED_SHIFT_ALERT_LIMITS = { minMinutes: 0, maxMinutes: 24 * 60 } as const;

export function extendedShiftAlertMinutesToInput(minutes: number | null): string {
  return formatDurationInput(minutes);
}

/** HH:MM -> minutos; vacío -> null (sin umbral); inválido -> mensaje. */
export function extendedShiftAlertInputToMinutes(text: string): { minutes: number | null } | { error: string } {
  const result = parseDurationInput(text, EXTENDED_SHIFT_ALERT_LIMITS);
  if (result.kind === "empty") return { minutes: null };
  if (result.kind === "invalid") return { error: `Alerta de jornada extendida: ${result.message}` };
  return { minutes: result.minutes };
}

type ApiWorkRegimeEmployeeAssociation = {
  id: string;
  employeeId: string;
  effectiveFrom: string;
  effectiveTo: string | null;
  vigencyStatus: "current" | "historical" | "future";
  employee: ApiAssociatedEmployee;
};
type ApiWorkRegimeEmployeesResponse = { data: ApiWorkRegimeEmployeeAssociation[]; meta: ApiListMeta };

export function mapWorkRegimeEmployeeAssociationFromApi(item: ApiWorkRegimeEmployeeAssociation): WorkRegimeEmployeeAssociation {
  return {
    id: item.id,
    employeeId: item.employeeId,
    effectiveFrom: item.effectiveFrom,
    effectiveTo: item.effectiveTo ?? null,
    vigencyStatus: item.vigencyStatus,
    employee: mapAssociatedEmployeeFromApi(item.employee),
  };
}

export function mapAssignmentFromApi(item: ApiEmployeeWorkRegimeAssignment): EmployeeWorkRegimeAssignment {
  return {
    id: item.id,
    employeeId: item.employeeId,
    workRegimeId: item.workRegimeId,
    effectiveFrom: item.effectiveFrom,
    effectiveTo: item.effectiveTo ?? null,
    assignedByUserId: item.assignedByUserId ?? null,
    createdAt: item.createdAt,
    workRegime: mapWorkRegimeFromApi(item.workRegime),
  };
}

export type WorkRegimeInput = Pick<WorkRegime, "code" | "name" | "kind" | "alertOnOutOfShift" | "openShiftOverflowAction" | "extendedShiftAlertMinutes" | "description" | "status">;

function mapToApi(item: WorkRegimeInput) {
  return {
    code: item.code,
    name: item.name,
    kind: item.kind,
    alertOnOutOfShift: item.alertOnOutOfShift,
    openShiftOverflowAction: item.openShiftOverflowAction,
    extendedShiftAlertMinutes: item.extendedShiftAlertMinutes,
    description: item.description || null,
    status: item.status,
  };
}

function toQuery(filters?: Partial<WorkRegimeFilters> & { page?: number; take?: number }) {
  const params = new URLSearchParams();
  params.set("page", String(filters?.page || 1));
  params.set("take", String(filters?.take || 200));
  if (filters?.search?.trim()) params.set("search", filters.search.trim());
  if (filters?.kind) params.set("kind", filters.kind);
  if (filters?.status) params.set("status", filters.status);
  return `?${params.toString()}`;
}

function isWorkRegimeList(value: WorkRegime[]) {
  return Array.isArray(value) && value.every((item) => typeof item.id === "string" && typeof item.code === "string" && typeof item.name === "string");
}

export const workRegimeApiService = {
  async getAll(filters?: Partial<WorkRegimeFilters> & { page?: number; take?: number }) {
    const path = `/work-regimes${toQuery(filters)}`;
    return cachedData({
      requestKey: `GET:${path}`,
      policy: cachePolicies.workRegimesCatalog,
      // Sin `page` explícito = catálogo completo (WorkRegimesPage filtra/ordena
      // en memoria, EmployeeWorkRegimePanel lo usa como select): se recorren
      // todas las páginas en vez de quedarse con la primera.
      fetcher: async () => {
        if (filters?.page) {
          const response = await apiRequest<ApiPaginatedResponse>(path, { apiCache: false });
          return { items: response.data.map(mapWorkRegimeFromApi), meta: response.meta };
        }
        const rows = await collectAllPages(path, (pagedPath) => apiRequest<ApiPaginatedResponse>(pagedPath, { apiCache: false }));
        return { items: rows.map(mapWorkRegimeFromApi), meta: { total: rows.length, page: 1, pageSize: rows.length, hasMore: false } };
      },
      validate: (value) => isWorkRegimeList(value.items),
    });
  },

  async getById(id: string) {
    const response = await apiRequest<ApiItemResponse>(`/work-regimes/${id}`);
    return mapWorkRegimeFromApi(response.data);
  },

  async create(item: WorkRegimeInput) {
    const response = await apiRequest<ApiItemResponse>("/work-regimes", { method: "POST", body: mapToApi(item) });
    await invalidateCacheFamily("work-regimes", "work regime created");
    return mapWorkRegimeFromApi(response.data);
  },

  async update(id: string, item: WorkRegimeInput) {
    const response = await apiRequest<ApiItemResponse>(`/work-regimes/${id}`, { method: "PATCH", body: mapToApi(item) });
    await Promise.all([invalidateCacheFamily("work-regimes", "work regime updated"), invalidateNoveltyCoverageDerivedCaches("work regime updated")]);
    return mapWorkRegimeFromApi(response.data);
  },

  async updateStatus(id: string, status: WorkRegimeStatus) {
    const response = await apiRequest<ApiItemResponse>(`/work-regimes/${id}/status`, { method: "PATCH", body: { status } });
    await Promise.all([invalidateCacheFamily("work-regimes", "work regime status updated"), invalidateNoveltyCoverageDerivedCaches("work regime status updated")]);
    return mapWorkRegimeFromApi(response.data);
  },

  async getAssignmentHistory(employeeId: string) {
    const response = await apiRequest<ApiAssignmentListResponse>(`/employees/${employeeId}/work-regimes`, { apiCache: false });
    return response.data.map(mapAssignmentFromApi);
  },

  async getCurrentAssignment(employeeId: string, date?: string) {
    const query = date ? `?date=${encodeURIComponent(date)}` : "";
    const response = await apiRequest<ApiAssignmentItemOrNullResponse>(`/employees/${employeeId}/work-regimes/current${query}`, { apiCache: false });
    return response.data ? mapAssignmentFromApi(response.data) : null;
  },

  // Etapa 14H.2: las 3 escrituras de abajo (assign/updateAssignment/
  // closeAssignment) son los únicos 3 mutadores reales de EmployeeWorkRegime
  // en todo el backend (confirmado con grep sobre backend/src, no sólo el
  // módulo work-regimes) -- ahora que getWorkRegimeEmployees() pasa por
  // cachedData (ver abajo), necesitan invalidar esa misma familia para que
  // agregar/editar/finalizar una asignación se refleje sin esperar el TTL.
  async assign(employeeId: string, input: { workRegimeId: string; effectiveFrom: string; effectiveTo?: string | null }) {
    const response = await apiRequest<ApiAssignmentItemResponse>(`/employees/${employeeId}/work-regimes`, { method: "POST", body: input });
    await Promise.all([invalidateCacheFamily("work-regimes", "work regime assigned to employee"), invalidateNoveltyCoverageDerivedCaches("work regime assigned to employee")]);
    return mapAssignmentFromApi(response.data);
  },

  async updateAssignment(employeeId: string, assignmentId: string, input: { workRegimeId?: string; effectiveFrom?: string; effectiveTo?: string | null }) {
    const response = await apiRequest<ApiAssignmentItemResponse>(`/employees/${employeeId}/work-regimes/${assignmentId}`, { method: "PATCH", body: input });
    await Promise.all([invalidateCacheFamily("work-regimes", "work regime assignment updated"), invalidateNoveltyCoverageDerivedCaches("work regime assignment updated")]);
    return mapAssignmentFromApi(response.data);
  },

  async closeAssignment(employeeId: string, assignmentId: string, effectiveTo: string) {
    const response = await apiRequest<ApiAssignmentItemResponse>(`/employees/${employeeId}/work-regimes/${assignmentId}/close`, { method: "PATCH", body: { effectiveTo } });
    await Promise.all([invalidateCacheFamily("work-regimes", "work regime assignment closed"), invalidateNoveltyCoverageDerivedCaches("work regime assignment closed")]);
    return mapAssignmentFromApi(response.data);
  },

  // Empleados asociados al régimen, vistos desde el régimen (Etapa 8G;
  // dedupe/cache agregado en 14H.2) — el journey 14H.1 detectó 4 requests
  // duplicadas (StrictMode) dentro de la ventana de "Filtrar vigencia de
  // empleados asociados" (2878ms). cachedData() con TTL corto colapsa esas
  // duplicadas concurrentes en una sola llamada real vía pendingRevalidations
  // (mismo mecanismo ya usado 7 veces en la serie 14G) sin cambiar el shape
  // de la respuesta. La query string ya incluye workRegimeId (path),
  // page/take/search/sectorId/costCenterId/companyId y status (vigencia) —
  // suficiente para que dos filtros/páginas distintos nunca compartan cache
  // key. No hace falta embeber el usuario en la key: `sensitive: true` +
  // `persist: false` (nunca IndexedDB) es el mismo criterio que el resto de
  // las listas RBAC-scoped de este proyecto (employees/time-entries/pending/
  // notifications/shift-alerts), y `clearAllAppCaches()` ya se dispara en
  // cada cambio de cuenta/login/logout (AuthContext.tsx) — no hay ventana
  // real de fuga entre usuarios distintos en el mismo navegador.
  async getWorkRegimeEmployees(
    workRegimeId: string,
    filters?: AssociatedEmployeeFilters & { status?: WorkRegimeEmployeesStatusFilter; date?: string },
  ): Promise<AssociatedEmployeesResult<WorkRegimeEmployeeAssociation>> {
    const query = associatedEmployeesQuery(filters, { status: filters?.status, date: filters?.date });
    const path = `/work-regimes/${workRegimeId}/employees${query}`;
    return cachedData({
      requestKey: `GET:${path}`,
      policy: cachePolicies.workRegimeEmployeesList,
      fetcher: () =>
        apiRequest<ApiWorkRegimeEmployeesResponse>(path, { apiCache: false }).then((response) => ({
          items: response.data.map(mapWorkRegimeEmployeeAssociationFromApi),
          meta: response.meta,
        })),
      validate: (value) => Array.isArray(value.items),
    });
  },
};
