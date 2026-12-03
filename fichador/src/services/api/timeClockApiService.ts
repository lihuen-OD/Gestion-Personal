import { clockDeviceRequest } from "./clockDeviceSession";
import { coldStartRead, TRANSIENT_RETRY_DELAYS_MS } from "./coldStartRead";

// Los endpoints operativos del fichador (más el heartbeat de F9). El fichador no tiene sesión
// de usuario: cada request va autenticado como el ClockDevice ACTIVE de este
// equipo (F6, docs/decisions/FICHADOR_STANDALONE_PWA_PLAN.md). La credencial
// la agrega clockDeviceRequest; acá no se maneja ningún secreto.
//
// F8: única fuente de rutas del fichador, en el namespace del dispositivo
// `/api/clock/*` (las fichadas quedan KIOSK). El alias legacy
// `/api/time-entries/clock/*` se retiró en F11 y responde 404; la PWA no lo usa
// ni cae en él como fallback.
export const clockEndpoints = {
  employees: "/clock/employees",
  status: "/clock/status",
  photoPunch: "/clock/photo-punch",
  attempt: (requestId: string) => `/clock/attempts/${encodeURIComponent(requestId)}`,
  // F9: señal de presencia (features/device/useClockDeviceHeartbeat.ts).
  heartbeat: "/clock/heartbeat",
  // Modo mantenimiento (services/api/clockMaintenanceApiService.ts).
  maintenanceSession: "/clock/maintenance/session",
} as const;

/** Tope de espera del POST de fichada: el backend puede tardar ~10 s guardando la foto (F7, §26.10). */
export const PHOTO_PUNCH_TIMEOUT_MS = 20_000;
/** F9: un heartbeat colgado no debe frenar el siguiente (salen de a uno). */
export const HEARTBEAT_TIMEOUT_MS = 15_000;

/** F9: lo que el dispositivo sabe de sí mismo. `serverTime` es la hora del backend (el reloj del equipo nunca es autoridad). */
export type ClockHeartbeat = {
  device: { id: string; name: string | null; status: "ACTIVE"; establishment: { id: string; name: string; zone: { id: string; name: string } | null } | null };
  serverTime: string;
};

// §32 (reemplaza la política F0 de legajo + últimos 3 dígitos del DNI): el
// backend devuelve el DNI completo y nunca el legajo. `dni` sólo es null en un
// intento guardado con el contrato anterior. El DNI no se registra en logs ni
// se guarda en el dispositivo.
export type ClockEmployee = {
  id: string;
  dni: string | null;
  firstName: string;
  lastName: string;
  name: string;
};

type ClockStatusResponse = {
  data: {
    employee: ClockEmployee;
    openShift: {
      id: string;
      startAt: string;
    } | null;
  };
};

type ClockInResponse = {
  data: {
    employee: ClockEmployee;
    previousOpenShift?: {
      id: string;
      startAt: string;
      status: "FALTA_SALIDA";
    };
    workShift: {
      id: string;
      startAt: string;
    };
  };
};

type ClockOutResponse = {
  data: {
    employee: ClockEmployee;
    workShift: {
      id: string;
      startAt: string;
      endAt: string;
      totalMinutes: number;
      totalHours: number;
    };
    segments: Array<{
      date: string;
      startAt: string;
      endAt: string;
      minutes: number;
      hours: number;
      label: string;
    }>;
  };
};

type ClockSearchResponse = { data: ClockEmployee[] };

export type ClockPhotoPunchInput = {
  requestId: string;
  employeeId: string;
  punchType: "IN" | "OUT";
  photo: string;
  thumbnail?: string;
  faceValidationStatus: "VALID" | "NO_FACE" | "MULTIPLE_FACES" | "LOW_LIGHT" | "FACE_TOO_SMALL" | "CAMERA_ERROR";
  faceDetectionScore?: number;
  device?: {
    userAgent?: string;
    platform?: string;
    language?: string;
    cameraLabel?: string;
  };
  /** R4.4: sólo SALIDA, al confirmar una salida dudosa (ligada a esa jornada y a ese turno siguiente). */
  exitConfirmation?: { openShiftId: string; nextBlockKey: string };
};

export type ClockPunchResult = ClockInResponse["data"] | ClockOutResponse["data"];
export type ClockAttemptState = {
  requestId: string;
  status: "PROCESSING" | "COMPLETED" | "FAILED";
  response: ClockPunchResult | null;
  // F7.1: un FAILED por cooldown conserva el retryAfterSeconds original.
  error: { code: string; message: string; httpStatus: number; retryAfterSeconds?: number; clockGuidance?: unknown } | null;
};
type ClockAttemptStatusResponse = { data: ClockAttemptState };

function body(employeeId: string) {
  return { employeeId };
}

export const timeClockApiService = {
  // Primera lectura después del reposo: puede pagar el arranque en frío del
  // backend. Plazo de 90 s, reintentos transitorios acotados y cancelable por
  // la página cuando la búsqueda cambia (services/api/coldStartRead.ts).
  async searchEmployees(search: string, options: { signal?: AbortSignal } = {}) {
    const params = new URLSearchParams({ search: search.trim() });
    const url = `${clockEndpoints.employees}?${params.toString()}`;
    const response = await coldStartRead((signal) => clockDeviceRequest<ClockSearchResponse>(url, { signal }), {
      signal: options.signal,
      retryDelaysMs: TRANSIENT_RETRY_DELAYS_MS,
    });
    return response.data;
  },

  async status(employeeId: string) {
    const response = await clockDeviceRequest<ClockStatusResponse>(clockEndpoints.status, {
      method: "POST",
      body: body(employeeId),
    });
    return response.data;
  },

  // El payload es exactamente el que armó la PWA: nunca `source` ni
  // `deviceId` (los decide el backend por la ruta y la credencial).
  async photoPunch(input: ClockPhotoPunchInput) {
    const startedAt = performance.now();
    const bytes = new Blob([JSON.stringify(input)]).size;
    try {
      const response = await clockDeviceRequest<ClockInResponse | ClockOutResponse>(clockEndpoints.photoPunch, {
        method: "POST",
        body: input,
        signal: AbortSignal.timeout(PHOTO_PUNCH_TIMEOUT_MS),
      });
      console.info(JSON.stringify({ level: "info", event: "clock_punch_timing", requestId: input.requestId, phase: "request_total", durationMs: Number((performance.now() - startedAt).toFixed(1)), bytes, result: "success" }));
      return response.data;
    } catch (error) {
      console.info(JSON.stringify({ level: "info", event: "clock_punch_timing", requestId: input.requestId, phase: "request_total", durationMs: Number((performance.now() - startedAt).toFixed(1)), bytes, result: "error" }));
      throw error;
    }
  },

  async attemptStatus(requestId: string, employeeId: string) {
    const params = new URLSearchParams({ employeeId });
    const response = await clockDeviceRequest<ClockAttemptStatusResponse>(`${clockEndpoints.attempt(requestId)}?${params.toString()}`);
    return response.data;
  },

  // F9: sin body. La versión de la app viaja en X-Clock-App-Version (la agrega
  // clockDeviceRequest); IP y user-agent los toma el backend de la request.
  async heartbeat() {
    const response = await clockDeviceRequest<{ data: ClockHeartbeat }>(clockEndpoints.heartbeat, {
      method: "POST",
      signal: AbortSignal.timeout(HEARTBEAT_TIMEOUT_MS),
    });
    return response.data;
  },
};
