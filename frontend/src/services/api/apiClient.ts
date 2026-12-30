const API_URL = (import.meta.env.VITE_API_URL || "http://localhost:4002/api").replace(/\/$/, "");
const TOKEN_KEY = "losod_access_token";
const REFRESH_TOKEN_KEY = "losod_refresh_token";

export class ApiError extends Error {
  code: string;
  status: number;
  /** Cuerpo de la respuesta de error (p. ej. la vista previa actualizada de una eliminación). */
  payload?: unknown;

  constructor(message: string, code: string, status: number, payload?: unknown) {
    super(message);
    this.name = "ApiError";
    this.code = code;
    this.status = status;
    this.payload = payload;
  }
}

export function getUserErrorMessage(error: unknown, fallback = "No pudimos completar la operación. Intentá nuevamente.") {
  return error instanceof ApiError && error.message ? error.message : fallback;
}

export const API_ERROR_EVENT = "app:api-error";

const fieldLabels: Record<string, string> = {
  gender: "Sexo",
  nationality: "Nacionalidad",
  birthDate: "Fecha de nacimiento",
  firstName: "Nombre",
  lastName: "Apellido",
  legajo: "Legajo",
  legajoFinnegans: "Legajo Finnegans",
  dni: "DNI",
  cuil: "CUIL",
  email: "Email",
  companyIds: "Empresa",
  primaryCompanyId: "Empresa principal",
  sectorId: "Sector",
  costCenterId: "Centro de costo",
  positionId: "Puesto",
  employeeId: "Empleado",
  employeeIds: "Empleados",
  supervisedUserIds: "Responsables de carga supervisados",
  companyId: "Empresa",
  recurrenceType: "Tipo de recurrencia",
  weekdays: "Días de la semana",
  multiplier: "Multiplicador",
  dates: "Fechas",
  fromDate: "Fecha desde",
  toDate: "Fecha hasta",
  reason: "Motivo",
  fileName: "Archivo",
  categoryId: "Categoría",
  workRegimeId: "Régimen laboral",
  hourConceptId: "Concepto horario",
  effectiveFrom: "Vigencia desde",
  effectiveTo: "Vigencia hasta",
  code: "Código",
  name: "Nombre",
  kind: "Tipo",
  priority: "Prioridad",
  startTime: "Hora desde",
  endTime: "Hora hasta",
  crossesMidnight: "Cruza medianoche",
  status: "Estado",
  openShiftOverflowAction: "Acción ante jornada excedida",
  alertOnOutOfShift: "Alerta fuera de turno",
  description: "Descripción",
  // Tipos de Novedad (motor de cobertura, docs/decisions/NOVELTY_COVERAGE_ENGINE.md §14).
  coverageMode: "Tiempo que cubre",
  coverageFixedMinutes: "Cantidad de horas",
  coverageDayRule: "Días que puede cubrir",
  coverageWeekdays: "Días de la semana",
  coverageOnDayOff: "Qué sucede si tiene franco",
  coverageOnHoliday: "Qué sucede si es feriado",
  coverageAppliesSpecialHours: "Reglas de domingos y feriados",
  coverageCountsTowardTotal: "Suma al total",
  realWorkCompatibility: "Convivencia con horas trabajadas",
  requiresObservation: "Observación obligatoria",
  allowsDateRange: "Carga para varios días",
  allowsHours: "Horas al cargar",
};

const errorMessagesByCode: Record<string, string> = {
  INVALID_CREDENTIALS: "El email o la contraseña no son correctos.",
  AUTH_REQUIRED: "Tu sesión venció. Iniciá sesión nuevamente.",
  INVALID_TOKEN: "Tu sesión venció. Iniciá sesión nuevamente.",
  INVALID_REFRESH_TOKEN: "Tu sesión venció. Iniciá sesión nuevamente.",
  USER_INACTIVE: "Tu usuario está inactivo. Comunicate con un administrador.",
  USER_SELF_DEACTIVATION_FORBIDDEN: "No podés inactivar tu propio usuario mientras tenés la sesión iniciada.",
  FORBIDDEN: "No tenés permisos para realizar esta acción.",
  EMPLOYEE_SCOPE_FORBIDDEN: "Uno o más legajos están fuera de tu alcance.",
  VALIDATION_ERROR: "Revisá los datos ingresados e intentá nuevamente.",
  EMPLOYEE_UNIQUE_CONSTRAINT: "Ya existe otro legajo con el mismo Legajo, Legajo Finnegans, CUIL o DNI.",
  EMPLOYEE_ALREADY_EXISTS: "Ya existe otro legajo con el mismo Legajo, Legajo Finnegans, CUIL o DNI.",
  EMPLOYEE_NOT_FOUND: "No encontramos el legajo solicitado.",
  RELATION_CONSTRAINT: "Alguno de los datos relacionados ya no está disponible. Actualizá la página y volvé a seleccionarlo.",
  UNIQUE_CONSTRAINT: "Ya existe un registro con los mismos datos únicos.",
  RECORD_NOT_FOUND: "No encontramos el registro solicitado.",
  POSITION_UNIQUE_CONSTRAINT: "Ya existe un puesto con ese código.",
  POSITION_NOT_FOUND: "No encontramos el puesto solicitado.",
  POSITION_RELATION_CONSTRAINT: "El área o sector seleccionado ya no está disponible.",
  SALARY_CATEGORY_DUPLICATED: "Ya existe una categoría salarial con esos datos.",
  SALARY_CATEGORY_NOT_FOUND: "No encontramos la categoría salarial solicitada.",
  HOUR_CONCEPT_UNIQUE_CONSTRAINT: "Ya existe un concepto de horas con ese código.",
  HOUR_CONCEPT_NOT_FOUND: "No encontramos el concepto de horas solicitado.",
  HOUR_CONCEPT_RULE_NOT_FOUND: "No encontramos la regla horaria solicitada.",
  HOUR_CONCEPT_RULE_INVALID_RANGE: "La hora desde y la hora hasta no pueden ser iguales.",
  WORK_REGIME_UNIQUE_CONSTRAINT: "Ya existe un régimen laboral con ese código.",
  WORK_REGIME_NOT_FOUND: "No encontramos el régimen laboral solicitado.",
  WORK_REGIME_ASSIGNMENT_NOT_FOUND: "No encontramos la asignación de régimen laboral solicitada.",
  WORK_REGIME_ASSIGNMENT_INVALID_RANGE: "La fecha hasta no puede ser anterior a la fecha desde.",
  DOCUMENT_CATEGORY_DUPLICATED: "Ya existe una categoría documental con ese código.",
  DOCUMENT_CATEGORY_NOT_FOUND: "No encontramos la categoría documental solicitada.",
  DOCUMENT_NOT_FOUND: "No encontramos el documento solicitado.",
  DOCUMENT_FILE_NOT_AVAILABLE: "El archivo no está disponible.",
  DOCUMENT_FILE_NOT_FOUND: "No encontramos el archivo solicitado.",
  NOVELTY_NOT_FOUND: "No encontramos la novedad solicitada.",
  NOVELTY_TYPE_NOT_FOUND: "No encontramos el tipo de novedad solicitado.",
  NOVELTY_TYPE_NOT_AVAILABLE: "El tipo de novedad no está disponible.",
  NOVELTY_TYPE_UNIQUE_CONSTRAINT: "Ya existe un tipo de novedad con ese código o vínculo.",
  NOVELTY_APPROVAL_FORBIDDEN: "No tenés permisos para aprobar o rechazar este tipo de novedad.",
  NOVELTY_LOAD_FORBIDDEN: "No tenés permisos para cargar este tipo de novedad.",
  NOVELTY_HOURS_NOT_ALLOWED: "Este tipo de novedad no permite indicar una cantidad de horas.",
  NOVELTY_TO_DATE_NOT_ALLOWED: "Este tipo de novedad no permite indicar una fecha hasta.",
  NOVELTY_VALIDITY_REQUIRED: "Este tipo de novedad requiere fecha desde y fecha hasta.",
  NOVELTY_STATUS_NOT_APPROVABLE: "Solo se pueden aprobar novedades pendientes.",
  NOVELTY_STATUS_NOT_REJECTABLE: "Solo se pueden rechazar novedades pendientes.",
  NOVELTY_DELETE_HAS_DOCUMENTS: "La novedad tiene documentación asociada y debe conservarse para mantener la trazabilidad.",
  NOVELTY_DELETE_HAS_TIME_IMPACT: "La novedad ya generó movimientos horarios y no se puede eliminar. Debe corregirse mediante una anulación.",
  NOVELTY_DELETE_EXPORTABLE_APPROVED: "La novedad está aprobada y puede haber sido informada externamente. Debe conservarse o anularse.",
  NOVELTY_COVERAGE_DAY_NOT_FOUND: "No encontramos ese día dentro de la cobertura de la novedad.",
  NOVELTY_COVERAGE_DAY_NOT_IN_REVIEW: "Ese día ya no requiere una resolución manual. Actualizá la pantalla.",
  NOVELTY_COVERAGE_RESOLUTION_NOT_ALLOWED: "La resolución elegida no es válida para este conflicto. Corregí las horas o gestioná la novedad.",
  NOVELTY_COVERAGE_EXCEEDS_EXPECTED: "El trabajo registrado más la cobertura superaría la jornada esperada.",
  // Etapa 15G.3 (docs/decisions/NOVELTY_OVERLAP_DUPLICATE_RULES_15G3.md):
  // NOVELTY_DUPLICATE y NOVELTY_OVERLAP se dejan deliberadamente afuera de
  // este mapa. El backend ya arma, para estos dos códigos, un mensaje
  // específico (tipo de novedad + legajo) en `error.message` -- un texto
  // genérico acá lo pisaría (este mapa tiene prioridad sobre el mensaje
  // crudo en formatApiErrorMessage) y el usuario perdería el detalle de
  // qué novedad/legajo generó el conflicto.
  TIME_ENTRY_NOT_FOUND: "No encontramos la carga horaria solicitada.",
  TIME_ENTRY_DUPLICATED: "Ya existe una carga para ese empleado, fecha y concepto de horas.",
  // docs/decisions/MANUAL_HOURS_VS_CLOCK_PUNCH.md
  TIME_ENTRY_CLOCK_HOURS_EXIST: "Esa fecha ya tiene horas registradas por el fichador. Para reemplazarlas, corregí esa carga desde el detalle del día.",
  MANUAL_HOURS_CONFLICT_NOT_FOUND: "No encontramos la revisión solicitada.",
  MANUAL_HOURS_CONFLICT_ALREADY_RESOLVED: "Esta revisión ya fue resuelta. Actualizá la pantalla para ver la decisión tomada.",
  SHIFT_ALERT_REQUIRES_HOURS_DECISION: "Esta revisión se resuelve desde Carga de horas, eligiendo qué horas se computan.",
  TIME_ENTRY_LOCKED: "Las cargas aprobadas o cerradas no se pueden editar.",
  TIME_ENTRY_STATUS_NOT_SUBMITTABLE: "Solo se pueden enviar cargas en borrador o devueltas.",
  TIME_ENTRY_STATUS_NOT_APPROVABLE: "Solo se pueden aprobar cargas en revisión.",
  TIME_ENTRY_STATUS_NOT_REJECTABLE: "Solo se pueden rechazar cargas en revisión.",
  TIME_ENTRY_STATUS_NOT_RETURNABLE: "Solo se pueden devolver cargas en revisión.",
  HOUR_CONCEPT_NOT_ENABLED: "El concepto de horas no está habilitado para este empleado.",
  WORK_SHIFT_NOT_FOUND: "No encontramos la jornada solicitada.",
  SHIFT_TEMPLATE_NOT_FOUND: "No encontramos el turno solicitado.",
  SHIFT_GROUP_DUPLICATE: "Ya existe un grupo con ese código o nombre.",
  SHIFT_GROUP_IN_USE: "Este grupo tiene turnos asociados. Podés inactivarlo, pero no eliminarlo.",
  SHIFT_GROUP_INACTIVE: "El grupo elegido está inactivo: no se le pueden asociar turnos nuevos. Elegí un grupo activo o «Sin grupo».",
  SHIFT_GROUP_NOT_FOUND: "No encontramos el grupo de turnos. Recargá la pantalla e intentá nuevamente.",
  SHIFT_GROUP_MODE_NOT_FUTURE: "La modalidad sólo puede cambiar desde mañana: las jornadas en curso y pasadas conservan la que tenían.",
  SHIFT_ASSIGNMENT_NOT_FOUND: "No encontramos la asignación de turno solicitada.",
  SHIFT_ALERT_NOT_FOUND: "No encontramos la alerta solicitada.",
  SHIFT_ALERT_ALREADY_RESOLVED: "La alerta ya fue resuelta.",
  EMAIL_ALREADY_EXISTS: "El email ya está asociado a otro usuario.",
  EMPLOYEE_ALREADY_LINKED_TO_USER: "Este empleado ya está vinculado a otro usuario.",
  USER_EMPLOYEE_NOT_FOUND: "El empleado seleccionado ya no existe. Recargá la pantalla e intentá nuevamente.",
  USER_SUPERVISION_REQUIRES_SUPERVISOR_ROLE: "Sólo un usuario Nivel 2 - Supervisión / Gestión puede tener responsables de carga supervisados.",
  USER_SUPERVISION_CONCURRENT_UPDATE: "Los responsables de carga se modificaron en paralelo. Recargá la pantalla e intentá nuevamente.",
  USER_RELATED_RECORD_NOT_FOUND: "Alguno de los datos seleccionados ya no existe. Recargá la pantalla e intentá nuevamente.",
  USER_NOT_FOUND: "No encontramos el usuario solicitado.",
  CLOCK_DEVICE_PAIRING_NOT_FOUND: "El código no existe o venció. Generá uno nuevo desde el fichador.",
  CLOCK_DEVICE_ACTIVATION_CONFLICT: "La solicitud ya no está pendiente o el código venció.",
  CLOCK_DEVICE_NOT_ACTIVE: "Sólo se pueden revocar dispositivos activos.",
  CLOCK_DEVICE_DELETE_FORBIDDEN: "Sólo se pueden eliminar solicitudes pendientes sin actividad.",
  CLOCK_MAINTENANCE_DEVICE_NOT_ACTIVE: "Sólo un dispositivo activo puede recibir un acceso de mantenimiento.",
  AUDIT_PARAMETER_DUPLICATED: "Ya existe un parámetro de auditoría con ese código.",
  AUDIT_PARAMETER_NOT_FOUND: "No encontramos el parámetro de auditoría solicitado.",
  STORAGE_FILE_NOT_FOUND: "No encontramos el archivo solicitado.",
  STORAGE_FILE_NOT_AVAILABLE: "El archivo no está disponible.",
  STORAGE_FILE_BUFFER_REQUIRED: "No pudimos procesar el archivo seleccionado.",
  STORAGE_GOOGLE_DRIVE_NOT_CONFIGURED: "El servicio de archivos no está disponible. Comunicate con el área de sistemas.",
  STORAGE_GOOGLE_DRIVE_AUTH_FAILED: "No pudimos acceder al servicio de archivos. Intentá nuevamente.",
  STORAGE_GOOGLE_DRIVE_API_ERROR: "No pudimos completar la operación con el archivo. Intentá nuevamente.",
  STORAGE_GOOGLE_DRIVE_UPLOAD_FAILED: "No pudimos guardar el archivo. Intentá nuevamente.",
  STORAGE_CLOUDINARY_DELETE_FAILED: "No pudimos eliminar el archivo. Intentá nuevamente.",
  STORAGE_CLOUDINARY_FILE_NOT_AVAILABLE: "El archivo no está disponible.",
  STORAGE_CLOUDINARY_DOWNLOAD_FAILED: "No pudimos descargar el archivo. Intentá nuevamente.",
  STORAGE_LOCAL_INVALID_KEY: "El archivo no está disponible.",
  STORAGE_LOCAL_FILE_NOT_FOUND: "No encontramos el archivo solicitado.",
  INTERNAL_ERROR: "Ocurrió un problema inesperado. Intentá nuevamente.",
  // La transacción se revirtió completa: el backend sólo emite este código
  // cuando no quedó nada guardado.
  TRANSACTION_TIMEOUT: "El guardado no se completó porque la operación tardó demasiado. No se guardó ningún cambio: podés intentarlo de nuevo.",
  ROUTE_NOT_FOUND: "La operación solicitada no está disponible.",
  MISSING_ROUTE_PARAM: "Falta información necesaria para completar la operación.",
};

type ApiErrorPayload = {
  error?: {
    code?: string;
    message?: string;
    details?: {
      formErrors?: string[];
      fieldErrors?: Record<string, string[]>;
    };
  };
};

function humanizeField(field: string) {
  return fieldLabels[field] || field.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/^./, (letter) => letter.toUpperCase());
}

// Un mensaje con códigos o valores internos (NOVELTY_TYPE_..., EXPECTED_SCHEDULE)
// o con estructura JSON nunca se muestra tal cual.
const TECHNICAL_TOKEN = /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b|[{}[\]]/;

function isInternalMessage(message: string) {
  return TECHNICAL_TOKEN.test(message)
    || /\b(backend|api|storage|cloudinary|google drive|not found|invalid|missing|required|already exists|unexpected server error|permission to|only (draft|entries|pending|rrhh|supervision))\b/i.test(message);
}

// Sólo se usan cuando el mensaje del backend no es apto para mostrarse: el
// backend ya explica estos rechazos en lenguaje de negocio y ese texto es más
// específico que cualquier genérico (por eso no van en errorMessagesByCode).
const fallbackMessagesByCode: Record<string, string> = {
  USER_SUPERVISION_INVALID_TARGET: "Revisá los responsables de carga seleccionados: sólo se pueden supervisar usuarios Nivel 3 - Administrativo de Carga Horaria.",
  // El código del turno existente puede parecer un término técnico (p. ej. GR_LIBRE).
  SHIFT_ASSIGNMENT_UNSCHEDULED_OVERLAP: "Una o más personas ya tienen otro turno sin horario fijo en esas fechas. Cerrá o deshabilitá el anterior, o elegí fechas que no se superpongan.",
  SHIFT_GROUP_FORBIDDEN: "No administrás ese grupo de turnos. Elegí uno de tus grupos o pedile a RRHH que te lo asigne.",
  ROTATION_FIXED_ASSIGNMENT_OUT_OF_SCOPE: "Hay turnos fijos superpuestos de otro grupo: no podés cerrarlos desde esta rotación. Pedíselo a RRHH o a quien administre ese grupo.",
  USER_SHIFT_GROUP_INVALID: "Uno de los grupos de turnos seleccionados ya no existe. Recargá la pantalla e intentá nuevamente.",
  USER_SHIFT_GROUPS_REQUIRE_SUPERVISOR_ROLE: "Sólo un usuario Nivel 2 - Supervisión / Gestión puede tener grupos de turnos asignados.",
  USER_SHIFT_GROUP_CONCURRENT_UPDATE: "Los grupos de turnos se modificaron en paralelo. Recargá la pantalla e intentá nuevamente.",
  NOVELTY_TYPE_COVERAGE_CONFIG_INVALID: "La combinación elegida para el tiempo que cubre la novedad no es válida. Revisá las secciones de tiempo, días e impacto.",
  NOVELTY_TYPE_HOURS_DAYS_CONFLICT: "Si al cargar la novedad se indican horas, la unidad de Valor 1 no puede ser \"Días\".",
  NOVELTY_TYPE_FINNEGANS_LINK_REQUIRED: "Para exportar a Finnegans completá el código y el nombre Finnegans.",
  NOVELTY_TYPE_FINNEGANS_VALUE_UNIT_REQUIRED: "Para exportar a Finnegans elegí la unidad de Valor 1.",
  NOVELTY_TYPE_FINNEGANS_PERIOD_STRATEGY_CONFLICT: "La forma de exportar las novedades de más de un mes no es compatible con la unidad de Valor 1 y el tiempo cubierto.",
};

export function formatApiErrorMessage(payload: ApiErrorPayload) {
  const error = payload.error;
  const fields = Object.entries(error?.details?.fieldErrors || {})
    .filter(([, messages]) => messages?.length)
    .map(([field]) => humanizeField(field));
  if (fields.length) return `Revisá los campos obligatorios o inválidos: ${fields.join(", ")}.`;
  const formError = error?.details?.formErrors?.find(Boolean);
  if (formError && !isInternalMessage(formError)) return formError;
  const rawMessage = error?.message && !isInternalMessage(error.message) ? error.message : undefined;
  return (error?.code && errorMessagesByCode[error.code])
    || rawMessage
    || (error?.code && fallbackMessagesByCode[error.code])
    || "No pudimos completar la operación. Intentá nuevamente.";
}

function notifyApiError(message: string, code: string, status: number) {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(API_ERROR_EVENT, { detail: { message, code, status } }));
}

type RequestOptions = Omit<RequestInit, "body"> & {
  body?: unknown;
  auth?: boolean;
  /** @deprecated Compatibilidad temporal: apiClient ya no implementa cache propia. */
  apiCache?: boolean;
  /** @deprecated Compatibilidad temporal: usar services/cache para políticas TTL. */
  cacheTtlMs?: number;
  /** El llamador muestra el error en contexto (p. ej. el modal de eliminación): sin aviso global. */
  silentErrors?: boolean;
};

let refreshPromise: Promise<boolean> | null = null;

export const tokenStorage = {
  get: () => sessionStorage.getItem(TOKEN_KEY),
  set: (token: string) => {
    sessionStorage.setItem(TOKEN_KEY, token);
  },
  clear: () => {
    sessionStorage.removeItem(TOKEN_KEY);
  },
};

export const refreshTokenStorage = {
  get: () => sessionStorage.getItem(REFRESH_TOKEN_KEY),
  set: (token: string) => sessionStorage.setItem(REFRESH_TOKEN_KEY, token),
  clear: () => sessionStorage.removeItem(REFRESH_TOKEN_KEY),
};

async function parseResponse(response: Response) {
  const contentType = response.headers.get("content-type") || "";
  if (!contentType.includes("application/json")) return response.text();
  return response.json();
}

async function requestRaw(path: string, options: RequestOptions = {}) {
  const headers = new Headers(options.headers);
  const hasBody = options.body !== undefined;

  if (hasBody && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }

  if (options.auth !== false) {
    const token = tokenStorage.get();
    if (token) headers.set("Authorization", `Bearer ${token}`);
  }

  return fetch(`${API_URL}${path}`, {
    ...options,
    headers,
    body: hasBody ? JSON.stringify(options.body) : undefined,
  });
}

async function requestParsed<T>(path: string, options: RequestOptions) {
  await ensureFreshAccessToken(options);
  let response = await requestRaw(path, options);

  if (response.status === 401 && options.auth !== false) {
    const refreshed = await refreshAccessToken();
    if (refreshed) response = await requestRaw(path, options);
  }

  const payload = await parseResponse(response);
  if (!response.ok) {
    const parsed = typeof payload === "object" && payload ? payload as ApiErrorPayload : {};
    const error = parsed.error;
    const message = formatApiErrorMessage(parsed);
    const code = error?.code || "API_ERROR";
    if (!options.silentErrors && (options.method || "GET").toUpperCase() !== "GET" && [400, 409, 422].includes(response.status)) {
      notifyApiError(message, code, response.status);
    }
    throw new ApiError(message, code, response.status, parsed);
  }

  return payload as T;
}

async function refreshAccessToken() {
  if (refreshPromise) return refreshPromise;
  const refreshToken = refreshTokenStorage.get();
  if (!refreshToken) return false;

  refreshPromise = (async () => {
    const response = await requestRaw("/auth/refresh", {
      method: "POST",
      auth: false,
      body: { refreshToken },
    });
    const payload = await parseResponse(response);
    if (!response.ok) {
      tokenStorage.clear();
      refreshTokenStorage.clear();
      return false;
    }

    const tokens = payload as { accessToken?: string; refreshToken?: string };
    if (!tokens.accessToken || !tokens.refreshToken) return false;
    tokenStorage.set(tokens.accessToken);
    refreshTokenStorage.set(tokens.refreshToken);
    return true;
  })().finally(() => {
    refreshPromise = null;
  });

  return refreshPromise;
}

function tokenExpiresAt(token: string) {
  try {
    const [, payload] = token.split(".");
    if (!payload) return 0;
    const base64 = payload.replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), "=");
    const decoded = JSON.parse(atob(padded)) as { exp?: number };
    return typeof decoded.exp === "number" ? decoded.exp * 1000 : 0;
  } catch {
    return 0;
  }
}

async function ensureFreshAccessToken(options: RequestOptions) {
  if (options.auth === false) return;
  const method = (options.method || "GET").toUpperCase();
  if (method === "GET") return;

  const token = tokenStorage.get();
  if (!token) return;

  const expiresAt = tokenExpiresAt(token);
  if (!expiresAt || expiresAt - Date.now() > 60_000) return;

  await refreshAccessToken();
}

export async function apiRequest<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const method = (options.method || "GET").toUpperCase();
  return requestParsed<T>(path, { ...options, method });
}

function fileNameFromContentDisposition(value: string | null) {
  if (!value) return undefined;
  const encoded = value.match(/filename\*=UTF-8''([^;]+)/i)?.[1];
  if (encoded) return decodeURIComponent(encoded);
  return value.match(/filename="?([^";]+)"?/i)?.[1];
}

/**
 * Descarga un archivo (blob). Acepta método y cuerpo JSON como apiRequest
 * (p. ej. una exportación que recibe su alcance por POST); el error usa el
 * mismo mensaje de negocio que el resto de la API.
 */
export async function apiDownload(path: string, options: RequestOptions = {}) {
  return downloadedFile(await downloadResponse(path, options));
}

/**
 * NT5: descarga revalidable. Con `etag` (de una descarga anterior guardada en
 * memoria por el llamador) envía If-None-Match y un 304 devuelve
 * `notModified` sin cuerpo; el servidor igual vuelve a autorizar la request.
 * `cache: "no-store"`: el navegador no guarda ni reutiliza nada por su cuenta.
 */
export async function apiDownloadRevalidated(path: string, etag?: string, signal?: AbortSignal) {
  const response = await downloadResponse(path, { cache: "no-store", signal, headers: etag ? { "If-None-Match": etag } : undefined });
  if (etag && response.status === 304) return { notModified: true as const };
  const file = await downloadedFile(response);
  return { ...file, notModified: false as const, etag: response.headers.get("etag") ?? undefined };
}

async function downloadResponse(path: string, options: RequestOptions) {
  await ensureFreshAccessToken(options);
  let response = await requestRaw(path, options);

  if (response.status === 401 && options.auth !== false) {
    const refreshed = await refreshAccessToken();
    if (refreshed) response = await requestRaw(path, options);
  }
  return response;
}

async function downloadedFile(response: Response) {
  if (!response.ok) {
    const payload = await parseResponse(response);
    const parsed = typeof payload === "object" && payload ? payload as ApiErrorPayload : {};
    throw new ApiError(parsed.error ? formatApiErrorMessage(parsed) : "No se pudo descargar el archivo.", parsed.error?.code || "API_DOWNLOAD_ERROR", response.status, parsed);
  }

  return {
    blob: await response.blob(),
    fileName: fileNameFromContentDisposition(response.headers.get("content-disposition")),
  };
}

/** Entrega un blob descargado al navegador como archivo. */
export function saveDownloadedFile(blob: Blob, fileName: string) {
  const url = URL.createObjectURL(blob);
  const link = window.document.createElement("a");
  link.href = url;
  link.download = fileName;
  link.rel = "noopener";
  window.document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}
