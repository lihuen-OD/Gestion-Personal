import type { FinnegansExportFilter } from "./finnegansSelection";

/**
 * FN6-5 (FINNEGANS_NOVELTIES_INTEGRATION_PLAN.md §24.11): lo que se estaba
 * eligiendo al ir a resolver un bloqueo en otra pantalla (configuración del
 * tipo o Gestión horaria). Al volver se restaura una sola vez, siempre con su
 * propio período: la selección nunca se aplica a otro período ni a otro
 * usuario. Sólo identificadores y filtros (sin datos personales), en
 * sessionStorage: por pestaña, como la sesión.
 */
const KEY = "finnegans-export:return";
const FILTERS: readonly FinnegansExportFilter[] = ["ALL", "NEW", "EXPORTED", "MODIFIED"];

export type FinnegansExportReturnState = {
  userId: string;
  period: string;
  /** "" = la fecha por defecto del backend. */
  applicationDate: string;
  filter: FinnegansExportFilter;
  selected: string[];
  /** Las novedades bloqueadas que se fueron a resolver. */
  fixing: string[];
};

const isIdList = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === "string");

export function saveFinnegansExportReturn(state: FinnegansExportReturnState) {
  try {
    window.sessionStorage.setItem(KEY, JSON.stringify(state));
  } catch {
    // Sin almacenamiento disponible se vuelve a la vista por defecto.
  }
}

/** El estado guardado para este usuario, o null si no hay, es de otro usuario o no es válido. */
export function readFinnegansExportReturn(userId: string | undefined): FinnegansExportReturnState | null {
  try {
    const raw = window.sessionStorage.getItem(KEY);
    if (!raw || !userId) return null;
    const value = JSON.parse(raw) as Partial<Record<keyof FinnegansExportReturnState, unknown>>;
    if (value.userId !== userId) return null;
    if (typeof value.period !== "string" || !/^\d{4}-(0[1-9]|1[0-2])$/.test(value.period)) return null;
    if (typeof value.applicationDate !== "string" || !/^(\d{4}-\d{2}-\d{2})?$/.test(value.applicationDate)) return null;
    if (!FILTERS.includes(value.filter as FinnegansExportFilter) || !isIdList(value.selected) || !isIdList(value.fixing)) return null;
    return { userId, period: value.period, applicationDate: value.applicationDate, filter: value.filter as FinnegansExportFilter, selected: value.selected, fixing: value.fixing };
  } catch {
    return null;
  }
}

export function clearFinnegansExportReturn() {
  try {
    window.sessionStorage.removeItem(KEY);
  } catch {
    // Nada que limpiar.
  }
}
