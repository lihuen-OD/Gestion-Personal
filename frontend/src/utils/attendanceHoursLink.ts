import type { TimeEntry } from "../types";
import { argentinaDateKey } from "./argentinaDateKey";

// Asistencia → Problemas de fichada → «Cargar horas» (jornada FALTA_SALIDA):
// lleva a la Carga de horas existente del legajo, con el día del problema en
// foco y un regreso validado al problema. Es sólo navegación: no crea ni
// completa fichadas, no carga horas y no resuelve la observación.

export const ATTENDANCE_PROBLEM_ORIGIN = "attendance-problem";

/** Canales del fichador: espejo de CLOCK_TIME_ENTRY_SOURCES (backend/src/modules/time-entries/workedTimeAccounting.ts). */
export const CLOCK_TIME_ENTRY_SOURCES = ["PORTAL_DNI", "PUBLIC_CLOCK_PHOTO", "KIOSK", "BIOTIME", "FACIAL"] as const;

export const ATTENDANCE_OBSERVATION_TYPES = ["ALL", "SHIFT", "PUNCH", "INACTIVITY"] as const;
export const ATTENDANCE_REVIEW_STATUSES = ["PENDIENTE", "RESUELTA"] as const;
export type AttendanceObservationTypeFilter = (typeof ATTENDANCE_OBSERVATION_TYPES)[number];
export type AttendanceReviewStatusFilter = (typeof ATTENDANCE_REVIEW_STATUSES)[number];

export type AttendanceReturnFilters = {
  observationDate?: string;
  type?: AttendanceObservationTypeFilter;
  status?: AttendanceReviewStatusFilter;
  q?: string;
  focus?: string;
};

const ATTENDANCE_PATH = "/asistencia";
const PARSE_BASE = "http://local.invalid";
const RECORD_ID = /^[A-Za-z0-9_-]{1,64}$/;
const FOCUS_ID = /^SHIFT-[A-Za-z0-9_-]{1,64}$/;
const DATE_KEY = /^(\d{4})-(\d{2})-(\d{2})$/;
export const ATTENDANCE_SEARCH_MAX_LENGTH = 100;

/** `YYYY-MM-DD` que además es un día real del calendario (rechaza 2026-02-30). */
export function isCalendarDateKey(value: string | null | undefined): value is string {
  const match = value ? DATE_KEY.exec(value) : null;
  if (!match) return false;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function isRecordId(value: string | null | undefined): value is string {
  return Boolean(value && RECORD_ID.test(value));
}

function isOneOf<T extends string>(options: readonly T[], value: string | null | undefined): value is T {
  return Boolean(value && (options as readonly string[]).includes(value));
}

// Texto libre de búsqueda: acotado y sin caracteres de control.
function isSearchText(value: string): boolean {
  return value.length > 0 && value.length <= ATTENDANCE_SEARCH_MAX_LENGTH && !/[\u0000-\u001f\u007f]/.test(value);
}

/** Valida un único parámetro de regreso; `undefined` si el valor no es aceptable. */
function validReturnValue(key: string, value: string): string | undefined {
  switch (key) {
    case "observationDate":
      return isCalendarDateKey(value) ? value : undefined;
    case "type":
      return isOneOf(ATTENDANCE_OBSERVATION_TYPES, value) ? value : undefined;
    case "status":
      return isOneOf(ATTENDANCE_REVIEW_STATUSES, value) ? value : undefined;
    case "q":
      return isSearchText(value) ? value : undefined;
    case "focus":
      return FOCUS_ID.test(value) ? value : undefined;
    default:
      return undefined;
  }
}

const RETURN_KEYS = ["observationDate", "type", "status", "q", "focus"] as const;

/**
 * Lectura tolerante de los filtros de Asistencia desde su propia URL: cada
 * parámetro inválido se ignora y queda el valor por defecto de la pantalla.
 */
export function readAttendanceFilters(params: URLSearchParams): AttendanceReturnFilters {
  const filters: AttendanceReturnFilters = {};
  for (const key of RETURN_KEYS) {
    const raw = params.get(key);
    if (raw === null) continue;
    const value = validReturnValue(key, raw);
    if (value !== undefined) (filters as Record<string, string>)[key] = value;
  }
  return filters;
}

/** Arma `/asistencia?…` sólo con valores válidos y distintos del default de la pantalla. */
export function buildAttendanceReturnPath(filters: AttendanceReturnFilters): string {
  const params = new URLSearchParams();
  for (const key of RETURN_KEYS) {
    const raw = filters[key];
    if (raw === undefined) continue;
    const value = validReturnValue(key, key === "q" ? raw.trim() : raw);
    if (value === undefined) continue;
    if (key === "type" && value === "ALL") continue;
    if (key === "status" && value === "PENDIENTE") continue;
    params.set(key, value);
  }
  const query = params.toString();
  return query ? `${ATTENDANCE_PATH}?${query}` : ATTENDANCE_PATH;
}

/**
 * Validación estricta del `returnTo` recibido por URL: sólo la ruta
 * `/asistencia` (misma app, sin host, esquema, subruta ni hash) y sólo los
 * parámetros permitidos, una vez cada uno y con valores válidos. Cualquier
 * desvío invalida el valor completo (`null`). El resultado se reconstruye
 * desde los valores validados: nunca se devuelve el string recibido.
 */
export function parseAttendanceReturnPath(value: string | null | undefined): string | null {
  if (!value || value.length > 512) return null;
  if (!value.startsWith(ATTENDANCE_PATH) || value.includes("\\")) return null;
  let url: URL;
  try {
    url = new URL(value, PARSE_BASE);
  } catch {
    return null;
  }
  if (url.origin !== PARSE_BASE || url.pathname !== ATTENDANCE_PATH || url.hash || url.username || url.password) return null;
  const filters: AttendanceReturnFilters = {};
  const seen = new Set<string>();
  for (const [key, raw] of url.searchParams) {
    if (seen.has(key)) return null;
    seen.add(key);
    const valid = validReturnValue(key, raw);
    if (valid === undefined) return null;
    (filters as Record<string, string>)[key] = valid;
  }
  return buildAttendanceReturnPath(filters);
}

/** Día calendario siguiente a `YYYY-MM-DD` (cruza mes y año): la jornada que pasa la medianoche. */
export function nextCalendarDateKey(dateKey: string): string {
  const [year, month, day] = dateKey.split("-").map(Number);
  return new Date(Date.UTC(year!, month! - 1, day! + 1)).toISOString().slice(0, 10);
}

export type AttendanceHoursShift = { id: string; employeeId: string; startAt: string };

/** Link a la Carga de horas del legajo, con el día de la jornada (calendario Argentina) en foco. */
export function buildAttendanceHoursLink(shift: AttendanceHoursShift, filters: AttendanceReturnFilters): string {
  const dateKey = argentinaDateKey(shift.startAt);
  const params = new URLSearchParams({
    period: dateKey.slice(0, 7),
    date: dateKey,
    shift: shift.id,
    from: ATTENDANCE_PROBLEM_ORIGIN,
    returnTo: buildAttendanceReturnPath({ ...filters, focus: `SHIFT-${shift.id}` }),
  });
  return `/horas/${encodeURIComponent(shift.employeeId)}?${params.toString()}`;
}

export type HoursProblemContext = {
  dateKey: string;
  day: number;
  shiftId: string;
  /** `null` si no vino o no pasó la validación: el regreso cae al default de la pantalla. */
  returnTo: string | null;
};

function single(params: URLSearchParams, key: string): string | null {
  const values = params.getAll(key);
  return values.length === 1 ? values[0]! : null;
}

/** Contexto «problema de fichada» de Carga de horas; `null` si falta o no es coherente con el período. */
export function readHoursProblemContext(params: URLSearchParams, period: string): HoursProblemContext | null {
  if (single(params, "from") !== ATTENDANCE_PROBLEM_ORIGIN) return null;
  const dateKey = single(params, "date");
  const shiftId = single(params, "shift");
  if (!isCalendarDateKey(dateKey) || dateKey.slice(0, 7) !== period || !isRecordId(shiftId)) return null;
  return { dateKey, day: Number(dateKey.slice(8)), shiftId, returnTo: parseAttendanceReturnPath(single(params, "returnTo")) };
}

export type MissingExitDayState =
  | { kind: "none" }
  | { kind: "automatic-zero"; entry: TimeEntry }
  | { kind: "loaded"; entry: TimeEntry };

function isClockSource(source: string | null | undefined) {
  return isOneOf(CLOCK_TIME_ENTRY_SOURCES, source);
}

/**
 * Estado de Horas base del día de una jornada FALTA_SALIDA. «automatic-zero»
 * es la fila de 0 h que crea el vencimiento (expireOpenWorkShifts): vinculada
 * a ESA jornada, de un canal del fichador, en 0 h y nunca tocada por una
 * persona. Cualquier otra carga (incluida la ya corregida, que pasa a
 * source ADMIN) es «loaded» y se muestra con su valor real.
 */
export function missingExitDayState(entry: TimeEntry | undefined, shiftId: string): MissingExitDayState {
  if (!entry) return { kind: "none" };
  const automaticZero =
    entry.workShiftId === shiftId &&
    isClockSource(entry.source) &&
    entry.hours === 0 &&
    !entry.createdBy &&
    !entry.updatedBy;
  return automaticZero ? { kind: "automatic-zero", entry } : { kind: "loaded", entry };
}
