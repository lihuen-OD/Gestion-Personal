import type { WorkTreatment } from "./workedTimeAccounting";

/**
 * Orden y rótulos de las columnas de conceptos horarios en las exportaciones
 * de horas (export de Carga de horas y exportación para liquidación de
 * Cierres mensuales). Única implementación: primero los conceptos dentro de
 * la jornada, después los adicionales, por nombre; un nombre repetido lleva
 * su código para que ninguna columna sea ambigua.
 */
export type ExportConcept = { id: string; name: string; code: string; treatment: WorkTreatment | null };

export function orderExportConcepts<T extends ExportConcept>(concepts: T[]): Array<T & { label: string }> {
  const ordered = [...concepts].sort((a, b) =>
    (a.treatment === b.treatment ? 0 : a.treatment === "WITHIN_BASE" ? -1 : 1) || a.name.localeCompare(b.name, "es"));
  const repeatedNames = new Set(ordered.filter((concept, index) => ordered.findIndex((item) => item.name === concept.name) !== index).map((concept) => concept.name));
  return ordered.map((concept) => ({ ...concept, label: repeatedNames.has(concept.name) ? `${concept.name} (${concept.code})` : concept.name }));
}
