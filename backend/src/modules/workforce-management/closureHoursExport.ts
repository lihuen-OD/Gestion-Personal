import { createHash } from "node:crypto";
import { orderExportConcepts } from "../time-entries/hoursExportConcepts";
import type { SnapshotSettlementComposition } from "./closureSnapshot";

/**
 * Huella determinista del conjunto de legajos con el mes cerrado: SHA-256 de
 * los ids sin repetir y ordenados (no depende del orden de llegada). El
 * listado de cierres la devuelve con lo que muestra y la exportación "todos
 * los cerrados" la valida en su punto de consistencia: detecta un cambio de
 * legajos aunque la cantidad sea la misma.
 */
export function closedEmployeesFingerprint(employeeIds: Iterable<string>): string {
  return createHash("sha256").update([...new Set(employeeIds)].sort().join("\n")).digest("hex");
}

/**
 * Exportación mensual de horas para liquidación (docs/decisions/
 * MONTHLY_CLOSURE_HOURS_EXPORT_CM1.md). Arma la tabla en minutos enteros a
 * partir de la composición congelada en cada cierre: no recalcula horas ni
 * redondea. Una fila por legajo, ordenadas por legajo.
 *
 *   Horas totales = Horas normales + Σ cada concepto      (suma literal de columnas)
 *
 * Este total es exclusivo de la exportación: no es el "Total trabajado" del
 * sistema (que nunca multiplica ni suma conceptos dentro de la jornada) ni
 * incluye novedades (van por la exportación a Finnegans).
 */

export type ClosureHoursExportCatalogConcept = {
  id: string;
  code: string;
  name: string;
  treatment: "WITHIN_BASE" | "ADDITIVE_TO_WORKED_TOTAL" | null;
  active: boolean;
};

export type ClosureHoursExportEmployee = {
  legajo: string;
  lastName: string;
  firstName: string;
  composition: SnapshotSettlementComposition;
  /** Conceptos asignados al cerrar; null en cierres anteriores que no guardaron el dato. */
  assignedConceptIds: ReadonlySet<string> | null;
};

export type ClosureHoursExportColumn = { hourConceptId: string; label: string };

export type ClosureHoursExportRow = {
  legajo: string;
  fullName: string;
  totalMinutes: number;
  normalMinutes: number;
  /**
   * Minutos por concepto, en el orden de `columns`. null = el concepto no
   * corresponde al legajo (no asignado al cerrar y sin horas); 0 = asignado
   * sin horas. Las horas registradas se informan siempre.
   */
  conceptMinutes: Array<number | null>;
};

export type ClosureHoursExportTable = {
  columns: ClosureHoursExportColumn[];
  rows: ClosureHoursExportRow[];
  totals: { totalMinutes: number; normalMinutes: number; conceptMinutes: number[] };
  /** Legajos (ordenados) cuyo cierre no guardó los conceptos asignados. */
  legajosWithoutAssignment: string[];
};

/** Orden por legajo con criterio numérico ("2" antes que "10"); "0012" y "12" se desempatan por texto. */
export function compareLegajo(left: string, right: string) {
  return left.localeCompare(right, "es", { numeric: true }) || (left < right ? -1 : left > right ? 1 : 0);
}

/**
 * Columnas de conceptos: todo concepto activo del catálogo (aunque nadie tenga
 * horas: muestra 00:00) más todo concepto presente en algún cierre exportado,
 * aunque después se haya deshabilitado. El rótulo es el nombre vigente; si el
 * concepto ya no está en el catálogo, el que quedó congelado en el cierre.
 */
export function closureHoursExportColumns(catalog: ClosureHoursExportCatalogConcept[], employees: ClosureHoursExportEmployee[]): ClosureHoursExportColumn[] {
  const byId = new Map<string, { id: string; code: string; name: string; treatment: "WITHIN_BASE" | "ADDITIVE_TO_WORKED_TOTAL" | null }>();
  for (const concept of catalog) if (concept.active) byId.set(concept.id, concept);
  const catalogById = new Map(catalog.map((concept) => [concept.id, concept]));
  for (const employee of employees) {
    for (const concept of employee.composition.concepts) {
      if (byId.has(concept.hourConceptId)) continue;
      const current = catalogById.get(concept.hourConceptId);
      byId.set(concept.hourConceptId, current ?? {
        id: concept.hourConceptId,
        code: concept.code ?? "",
        name: concept.name ?? concept.code ?? "Concepto sin nombre",
        treatment: concept.treatment,
      });
    }
  }
  return orderExportConcepts([...byId.values()]).map((concept) => ({ hourConceptId: concept.id, label: concept.label }));
}

export function buildClosureHoursExportTable(catalog: ClosureHoursExportCatalogConcept[], employees: ClosureHoursExportEmployee[]): ClosureHoursExportTable {
  const columns = closureHoursExportColumns(catalog, employees);
  const rows = employees
    .map((employee): ClosureHoursExportRow => {
      const minutesById = new Map(employee.composition.concepts.map((concept) => [concept.hourConceptId, concept.settlementMinutes]));
      const conceptMinutes = columns.map((column) =>
        minutesById.get(column.hourConceptId) ?? (employee.assignedConceptIds?.has(column.hourConceptId) ? 0 : null));
      const normalMinutes = employee.composition.normalMinutes;
      return {
        legajo: employee.legajo,
        fullName: `${employee.lastName}, ${employee.firstName}`,
        normalMinutes,
        conceptMinutes,
        totalMinutes: normalMinutes + conceptMinutes.reduce<number>((sum, minutes) => sum + (minutes ?? 0), 0),
      };
    })
    .sort((left, right) => compareLegajo(left.legajo, right.legajo));
  const totals = {
    totalMinutes: rows.reduce((sum, row) => sum + row.totalMinutes, 0),
    normalMinutes: rows.reduce((sum, row) => sum + row.normalMinutes, 0),
    conceptMinutes: columns.map((_, index) => rows.reduce((sum, row) => sum + (row.conceptMinutes[index] ?? 0), 0)),
  };
  const legajosWithoutAssignment = employees.filter((employee) => !employee.assignedConceptIds).map((employee) => employee.legajo).sort(compareLegajo);
  return { columns, rows, totals, legajosWithoutAssignment };
}
