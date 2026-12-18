import { apiRequest } from "./apiClient";
import type { ListMeta } from "./listQuery";
import { roleFromApi, type ApiRole } from "./userApiService";
import type { Role } from "../../types";
import type { AssociatedEmployeeStatus } from "../../types/associatedEmployee.types";

// Responsables de carga de un concepto (docs/decisions/HOUR_CONCEPT_RESPONSIBLES.md).
// Sólo RRHH. Son permisos: nunca se cachean.
export type HourConceptResponsible = {
  user: { id: string; name: string; email: string; role: Role; status: AssociatedEmployeeStatus };
  coversAllEmployees: boolean;
  /** Empleados específicos asignados; 0 si cubre a todos los habilitados. */
  employeeCount: number;
  updatedAt: string;
};
/** Lo que necesita el editor. `updatedAt` es la versión de estos empleados: si otra persona la cambió, guardar responde 409. */
export type HourConceptResponsibleDetail = HourConceptResponsible & {
  employees: Array<{ id: string; legajo: string; firstName: string; lastName: string; status: AssociatedEmployeeStatus }>;
};
export type ResponsibleCandidate = { id: string; name: string; email: string; role: Role };
export type SaveHourConceptResponsibleInput = { coversAllEmployees: boolean; employeeIds: string[]; expectedUpdatedAt: string | null };

type FromApi<T extends { role: Role }> = Omit<T, "role"> & { role: ApiRole };
const withRole = <T extends { role: ApiRole }>(user: T) => ({ ...user, role: roleFromApi[user.role] });
const withUserRole = <T extends { user: { role: ApiRole } }>(item: T) => ({ ...item, user: withRole(item.user) });
type ApiResponsible<T extends HourConceptResponsible> = Omit<T, "user"> & { user: FromApi<T["user"]> };

const responsiblesPath = (conceptId: string, userId?: string) => `/hour-concepts/${encodeURIComponent(conceptId)}/responsibles${userId ? `/${encodeURIComponent(userId)}` : ""}`;

export const hourConceptResponsibleApiService = {
  async list(conceptId: string, { page, take }: { page: number; take: number }): Promise<{ items: HourConceptResponsible[]; meta: ListMeta }> {
    const response = await apiRequest<{ data: ApiResponsible<HourConceptResponsible>[]; meta: ListMeta }>(`${responsiblesPath(conceptId)}?page=${page}&take=${take}`, { apiCache: false, silentErrors: true });
    return { items: response.data.map(withUserRole) as HourConceptResponsible[], meta: response.meta };
  },

  async get(conceptId: string, userId: string): Promise<HourConceptResponsibleDetail> {
    const response = await apiRequest<{ data: ApiResponsible<HourConceptResponsibleDetail> }>(responsiblesPath(conceptId, userId), { apiCache: false, silentErrors: true });
    return withUserRole(response.data) as HourConceptResponsibleDetail;
  },

  /** Usuarios activos de Nivel 2 o 3 que todavía no son responsables del concepto: lo filtra el backend. */
  async searchCandidates(conceptId: string, { search, page, take }: { search?: string; page: number; take: number }): Promise<{ items: ResponsibleCandidate[]; meta: ListMeta }> {
    const params = new URLSearchParams({ page: String(page), take: String(take) });
    if (search) params.set("search", search);
    const response = await apiRequest<{ data: FromApi<ResponsibleCandidate>[]; meta: ListMeta }>(`/hour-concepts/${encodeURIComponent(conceptId)}/responsible-candidates?${params}`, { apiCache: false, silentErrors: true });
    return { items: response.data.map(withRole), meta: response.meta };
  },

  async save(conceptId: string, userId: string, input: SaveHourConceptResponsibleInput) {
    await apiRequest(responsiblesPath(conceptId, userId), { method: "PUT", body: input, silentErrors: true });
  },

  async revoke(conceptId: string, userId: string) {
    await apiRequest(responsiblesPath(conceptId, userId), { method: "DELETE", silentErrors: true });
  },
};
