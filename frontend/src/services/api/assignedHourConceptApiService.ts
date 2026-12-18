import { invalidateHourConceptBreakdownDependentCaches } from "./employeeApiService";
import { apiRequest } from "./apiClient";
import { appendSortParams, type ListMeta } from "./listQuery";
import type { HourConcept } from "../../types/hourConcept.types";
import type { ConceptHoursRow } from "../../utils/employeeHoursGrid";
import type { SortState } from "../../utils/sort";

// Conceptos cuya carga tiene asignada el usuario (Nivel 2/3) por
// responsabilidad, fuera de su alcance habitual
// (docs/decisions/HOUR_CONCEPT_RESPONSIBLES.md). Sin caché en ninguna capa: una
// revocación rige en el pedido siguiente.
export type AssignedHourConcept = Pick<HourConcept, "id" | "name" | "loadMode" | "workTreatment">;
export type AssignedHoursSortKey = "legajo" | "employee";
export type AssignedHoursRow = ConceptHoursRow & {
  employee: { id: string; legajo: string; firstName: string; lastName: string };
  periodClosed: boolean;
  totalMinutes: number;
};
export type AssignedHoursGrid = { concept: AssignedHourConcept; period: string; items: AssignedHoursRow[]; meta: ListMeta };
export type AssignedHoursFilters = { period: string; search?: string; page: number; take: number; sort?: SortState<AssignedHoursSortKey> };
type Change = { date: string; observation: string | null; expectedRevision?: string };

const hoursPath = (conceptId: string, employeeId: string) => `/assigned-hour-concepts/${encodeURIComponent(conceptId)}/employees/${encodeURIComponent(employeeId)}/hours`;

export const assignedHourConceptApiService = {
  async list() {
    return (await apiRequest<{ data: AssignedHourConcept[] }>("/assigned-hour-concepts", { apiCache: false, silentErrors: true })).data;
  },

  async getGrid(conceptId: string, filters: AssignedHoursFilters): Promise<AssignedHoursGrid> {
    const params = new URLSearchParams({ period: filters.period, page: String(filters.page), take: String(filters.take) });
    if (filters.search?.trim()) params.set("search", filters.search.trim());
    appendSortParams(params, filters.sort);
    const response = await apiRequest<{ data: Omit<AssignedHoursGrid, "meta">; meta: ListMeta }>(`/assigned-hour-concepts/${encodeURIComponent(conceptId)}/grid?${params}`, { apiCache: false, silentErrors: true });
    return { ...response.data, meta: response.meta };
  },

  async save(conceptId: string, employeeId: string, input: Change & { minutes: number }) {
    await apiRequest(hoursPath(conceptId, employeeId), { method: "PUT", body: input, silentErrors: true });
    await invalidateHourConceptBreakdownDependentCaches("assigned hour concept saved");
  },

  async revoke(conceptId: string, employeeId: string, input: Change) {
    await apiRequest(`${hoursPath(conceptId, employeeId)}/revoke`, { method: "POST", body: input, silentErrors: true });
    await invalidateHourConceptBreakdownDependentCaches("assigned hour concept revoked");
  },
};
