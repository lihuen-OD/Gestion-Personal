import { createHmac, timingSafeEqual } from "node:crypto";
import { env } from "../../config/env";

// Clave propia de este uso, derivada de un secreto del servidor: sin ella no se
// puede recalcular ni comparar una revisión con contenidos supuestos.
const key = createHmac("sha256", env.JWT_ACCESS_SECRET).update("assigned-hour-concepts/cell-revision/v1").digest();

export type AssignedCell = { employeeId: string; hourConceptId: string; date: string };

/**
 * Revisión que ve un responsable de carga (HOUR_CONCEPT_RESPONSIBLES.md §4).
 * La revisión habitual depende de las jornadas del día, así que dos celdas sin
 * horas del concepto coincidirían salvo que una tuviera jornadas. Esta otra se
 * firma junto con el empleado, el concepto y la fecha: cada celda tiene la suya
 * y compararlas no dice nada. Cambia cuando cambia la habitual, así que la
 * protección contra cambios concurrentes es la misma.
 */
export function assignedCellRevision(cell: AssignedCell, revision: string) {
  return createHmac("sha256", key).update(JSON.stringify([cell.employeeId, cell.hourConceptId, cell.date, revision])).digest("hex");
}

export function matchesAssignedCellRevision(cell: AssignedCell, revision: string, expected: string) {
  const actual = Buffer.from(assignedCellRevision(cell, revision), "hex");
  const received = Buffer.from(expected, "hex");
  return received.length === actual.length && timingSafeEqual(actual, received);
}
