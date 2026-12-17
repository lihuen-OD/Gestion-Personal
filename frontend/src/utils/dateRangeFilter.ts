import { useDebouncedValue } from "./useDebouncedValue";

// Filtro Desde/Hasta por días ("AAAA-MM-DD", inclusive) de los listados que
// filtran en el backend por la fecha del hecho (Notificaciones, Alertas de
// turnos). El backend vuelve a validar el orden; acá sólo se evita pedir un
// rango imposible y se avisa en contexto.
export const DATE_RANGE_ORDER_MESSAGE = "La fecha «Desde» no puede ser posterior a «Hasta».";

export function isInvalidDateRange(dateFrom: string, dateTo: string) {
  return Boolean(dateFrom && dateTo && dateFrom > dateTo);
}

// Espera antes de consultar al cambiar Desde/Hasta: al tipear una fecha, el
// input pasa por valores válidos intermedios (año 0002, 0020, 0202...) y cada
// uno dispararía una consulta. Se demora el par como una sola clave, así que
// cambiar ambos extremos (o limpiar) produce una única consulta. Vaciar el
// rango se aplica en el acto: no hay nada que tipear.
export const DATE_RANGE_DEBOUNCE_MS = 300;

export function useDebouncedDateRange(dateFrom: string, dateTo: string) {
  const debouncedKey = useDebouncedValue(`${dateFrom}|${dateTo}`, DATE_RANGE_DEBOUNCE_MS);
  if (!dateFrom && !dateTo) return { dateFrom: "", dateTo: "" };
  const [from = "", to = ""] = debouncedKey.split("|");
  return { dateFrom: from, dateTo: to };
}
