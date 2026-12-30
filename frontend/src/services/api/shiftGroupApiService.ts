import { apiRequest } from "./apiClient";
import { cachePolicies, cachedData, invalidateCacheFamily } from "../cache";

/**
 * Grupos de turnos (R3, docs/decisions/SHIFT_ROTATION_AUDIT_PLAN.md §23): el
 * lugar / ámbito operativo de un turno (Planta, Granja, Oficina…), no su
 * función (eso es `ShiftTemplate.categoryName`). Sólo clasificación: no
 * cambia ningún cálculo de jornada.
 */
export type ShiftGroupStatus = "ACTIVO" | "INACTIVO";

/**
 * Cómo se evalúan las llegadas y salidas del grupo. FLEXIBLE es
 * `FLEXIBLE_DIFERIDO` en la API; la prueba en sombra del backend no se ofrece
 * ni se muestra (sus alertas son las de NORMAL).
 */
export type ShiftGroupEvaluationMode = "NORMAL" | "FLEXIBLE";
export type ShiftGroupEvaluation = { mode: ShiftGroupEvaluationMode; next: { mode: ShiftGroupEvaluationMode; effectiveFrom: string } | null };
export type ShiftGroupEvaluationChange = { mode: ShiftGroupEvaluationMode; effectiveFrom: string; createdByName: string | null };

type ApiMode = "NORMAL" | "FLEXIBLE_DIFERIDO";
type ApiModeDetail = { history: Array<{ mode: ApiMode; effectiveFrom: string; createdByName: string | null }> };
const fromApiMode = (mode: ApiMode): ShiftGroupEvaluationMode => (mode === "FLEXIBLE_DIFERIDO" ? "FLEXIBLE" : "NORMAL");
const toHistory = ({ history }: ApiModeDetail): ShiftGroupEvaluationChange[] => history.map(({ mode, effectiveFrom, createdByName }) => ({ mode: fromApiMode(mode), effectiveFrom, createdByName }));

export type ShiftGroup = {
  id: string;
  code: string;
  name: string;
  sortOrder: number;
  status: ShiftGroupStatus;
  templateCount: number;
  /** Sólo llega para RRHH. */
  evaluation?: ShiftGroupEvaluation;
  createdAt: string;
  updatedAt: string;
};

/** Forma del grupo embebida en cada plantilla del catálogo (`shiftGroup: null` = sin grupo). */
export type ShiftGroupSummary = Pick<ShiftGroup, "id" | "code" | "name" | "status" | "sortOrder">;

export type ShiftGroupCreateInput = { code: string; name: string; sortOrder: number };
export type ShiftGroupUpdateInput = Partial<ShiftGroupCreateInput & { status: ShiftGroupStatus }>;

type ApiShiftGroup = Omit<ShiftGroup, "evaluation"> & { evaluation?: { mode: ApiMode; next: { mode: ApiMode; effectiveFrom: string } | null } };
function fromApiGroup({ evaluation, ...group }: ApiShiftGroup): ShiftGroup {
  if (!evaluation) return group;
  return { ...group, evaluation: { mode: fromApiMode(evaluation.mode), next: evaluation.next && { ...evaluation.next, mode: fromApiMode(evaluation.next.mode) } } };
}

// Las escrituras son siempre de la misma pantalla: invalidar la familia
// "workforce-config" también refresca el catálogo de plantillas, que trae el
// grupo de cada una (nombre, orden y estado). `silentErrors`: el modal o la
// acción muestran el error en contexto, sin el aviso global duplicado.
export const shiftGroupApiService = {
  list() {
    return cachedData({
      requestKey: "GET:/shifts/groups",
      policy: cachePolicies.shiftGroupsCatalog,
      fetcher: () => apiRequest<{ data: ApiShiftGroup[] }>("/shifts/groups", { apiCache: false }).then((response) => response.data.map(fromApiGroup)),
      validate: (value) => Array.isArray(value),
    });
  },
  async create(input: ShiftGroupCreateInput) {
    const result = await apiRequest<{ data: ShiftGroup }>("/shifts/groups", { method: "POST", body: input, silentErrors: true }).then((response) => response.data);
    await invalidateCacheFamily("workforce-config", "shift group created");
    return result;
  },
  async update(id: string, input: ShiftGroupUpdateInput) {
    const result = await apiRequest<{ data: ShiftGroup }>(`/shifts/groups/${id}`, { method: "PATCH", body: input, silentErrors: true }).then((response) => response.data);
    await invalidateCacheFamily("workforce-config", "shift group updated");
    return result;
  },
  async remove(id: string) {
    const result = await apiRequest<{ data: { id: string } }>(`/shifts/groups/${id}`, { method: "DELETE", silentErrors: true }).then((response) => response.data);
    await invalidateCacheFamily("workforce-config", "shift group removed");
    return result;
  },
  /** Cambios de modalidad del grupo, del más nuevo al más viejo. Sin cambios, siempre fue NORMAL. */
  evaluationHistory(id: string) {
    return apiRequest<{ data: ApiModeDetail }>(`/shifts/groups/${id}/evaluation-mode`, { apiCache: false, silentErrors: true }).then((response) => toHistory(response.data));
  },
  async setEvaluationMode(id: string, input: { mode: ShiftGroupEvaluationMode; effectiveFrom: string }) {
    const body = { mode: input.mode === "FLEXIBLE" ? "FLEXIBLE_DIFERIDO" : "NORMAL", shadow: false, effectiveFrom: input.effectiveFrom };
    const result = await apiRequest<{ data: ApiModeDetail }>(`/shifts/groups/${id}/evaluation-mode`, { method: "PUT", body, silentErrors: true }).then((response) => toHistory(response.data));
    await invalidateCacheFamily("workforce-config", "shift group evaluation mode updated");
    return result;
  },
};
