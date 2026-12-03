import { apiRequest } from "./apiClient";
import { invalidateCacheFamily } from "../cache";

export type ClockDeviceStatus = "PENDING" | "ACTIVE" | "REVOKED";

export type ClockDevice = {
  id: string;
  name: string | null;
  status: ClockDeviceStatus;
  establishmentId: string | null;
  establishment: { id: string; name: string; zone: { id: string; name: string; province?: { id: string; name: string } | null } | null } | null;
  activatedAt: string | null;
  revokedAt: string | null;
  /**
   * Última operación autenticada del equipo (búsqueda, jornada, fichada,
   * mantenimiento). No es una conexión actual: un equipo ocioso no manda nada
   * (docs/plans/DEVICE_IDLE_PRESENCE_PLAN.md).
   */
  lastSeenAt: string | null;
  lastIp: string | null;
  lastUserAgent: string | null;
  lastAppVersion: string | null;
  createdAt: string;
  updatedAt: string;
};

/** Código de mantenimiento: se muestra una vez y vive sólo en memoria del modal. */
export type ClockDeviceMaintenanceCode = { code: string; expiresAt: string; expiresInSeconds: number };

type ListResponse = { data: ClockDevice[]; meta: { total: number; page: number; pageSize: number; hasMore: boolean } };

export const clockDeviceApiService = {
  list: (query: { status?: ClockDeviceStatus; search?: string; page?: number; take?: number } = {}) => {
    const params = new URLSearchParams();
    Object.entries(query).forEach(([key, value]) => { if (value !== undefined && value !== "") params.set(key, String(value)); });
    return apiRequest<ListResponse>(`/clock-devices?${params}`).then((response) => response);
  },
  resolvePairing: (pairingCode: string) => apiRequest<{ data: ClockDevice }>("/clock-devices/resolve-pairing", { method: "POST", body: { pairingCode } }).then((response) => response.data),
  activate: (id: string, input: { pairingCode: string; name: string; establishmentId: string | null }) => apiRequest<{ data: ClockDevice }>(`/clock-devices/${id}/activate`, { method: "POST", body: input }).then((response) => response.data),
  // F9: sólo nombre y establecimiento (null = sin establecimiento). PENDING o
  // ACTIVE. Asistencia muestra el nombre del dispositivo ("Kiosco · <nombre>"),
  // así que se invalida su caché, igual que hace el backend con la suya.
  update: async (id: string, input: { name?: string; establishmentId?: string | null }) => {
    const response = await apiRequest<{ data: ClockDevice }>(`/clock-devices/${id}`, { method: "PATCH", body: input });
    await invalidateCacheFamily("time-entries", "clock device updated");
    return response.data;
  },
  revoke: (id: string) => apiRequest<{ data: ClockDevice }>(`/clock-devices/${id}/revoke`, { method: "POST" }).then((response) => response.data),
  // Modo mantenimiento (docs/decisions/FICHADOR_MAINTENANCE_MODE.md): el modal
  // muestra el error en contexto, sin aviso global.
  issueMaintenanceCode: (id: string) => apiRequest<{ data: ClockDeviceMaintenanceCode }>(`/clock-devices/${id}/maintenance-code`, { method: "POST", silentErrors: true }).then((response) => response.data),
  deletePending: (id: string) => apiRequest<void>(`/clock-devices/${id}`, { method: "DELETE" }),
};
