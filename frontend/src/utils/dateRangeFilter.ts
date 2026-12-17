// Filtro Desde/Hasta por días ("AAAA-MM-DD", inclusive) de los listados que
// filtran en el backend por la fecha del hecho (Notificaciones, Alertas de
// turnos). El backend vuelve a validar el orden; acá sólo se evita pedir un
// rango imposible y se avisa en contexto.
export const DATE_RANGE_ORDER_MESSAGE = "La fecha «Desde» no puede ser posterior a «Hasta».";

export function isInvalidDateRange(dateFrom: string, dateTo: string) {
  return Boolean(dateFrom && dateTo && dateFrom > dateTo);
}
