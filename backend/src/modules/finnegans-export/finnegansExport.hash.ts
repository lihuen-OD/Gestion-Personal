import { createHash } from "node:crypto";

// Etapa 15L.4 (docs/decisions/FINNEGANS_EXPORT_HISTORY_IDEMPOTENCY_15L4.md
// §13): hash determinista del dataset definitivo — sólo sobre las 7
// columnas que realmente se exportan (nunca ids, nunca employeeName/detail,
// que son ayudas de presentación, no lo que Finnegans recibe). Cada fila se
// serializa de forma estable y el conjunto se ordena ANTES de unir, así que
// el mismo contenido en distinto orden de filas da el mismo hash (test H) y
// cualquier cambio real en algún campo da un hash distinto (test I).
export interface HashableExportRow {
  legajo: string;
  noveltyCode: string;
  costCenter: string;
  value1: string;
  applicationDate: string;
  validFrom: string;
  validTo: string;
}

function rowKey(row: HashableExportRow): string {
  return [row.legajo, row.noveltyCode, row.costCenter, row.value1, row.applicationDate, row.validFrom, row.validTo].join("|");
}

export function computeExportHash(rows: readonly HashableExportRow[]): string {
  const canonical = rows.map(rowKey).sort().join("\n");
  return createHash("sha256").update(canonical).digest("hex");
}

/**
 * FN3: hash del layout FINNEGANS_IMPORT_V1 — las nueve columnas oficiales
 * (incluidas fecha de aplicación, dato adicional y descripción). Mismo
 * criterio que `computeExportHash` (orden de filas indiferente, filas
 * repetidas cuentan). Es además el contenido que RRHH confirma (D7).
 */
export interface HashableImportRow extends HashableExportRow {
  additionalData: string;
  description: string;
}

export function computeImportHash(rows: readonly HashableImportRow[]): string {
  const canonical = rows
    .map((row) => JSON.stringify([row.legajo, row.noveltyCode, row.costCenter, row.value1, row.additionalData, row.applicationDate, row.validFrom, row.validTo, row.description]))
    .sort()
    .join("\n");
  return createHash("sha256").update(`FINNEGANS_IMPORT_V1\n${canonical}`).digest("hex");
}

/**
 * FN3 §15: huella de revalidación y de confirmación, separada del hash del
 * contenido exportable (que no cambia y sigue siendo el que se guarda en el
 * lote). Cubre, por fila, la identidad de la novedad, el legajo interno, el
 * rango real (aunque no se exporte), las columnas exportadas y el aviso D11;
 * y, para el lote, el layout, la fecha de aplicación y el resumen de
 * advertencias. Determinista: filas ordenadas por su forma canónica.
 */
export interface FingerprintRow {
  noveltyId: string | null;
  employeeId: string;
  rangeFrom: string;
  rangeTo: string;
  columns: readonly string[];
  warning: string | null;
}

export interface FingerprintInput {
  layout: string;
  applicationDate: string | null;
  warnings: Readonly<Record<string, number>> | null;
  rows: readonly FingerprintRow[];
}

export function computeConfirmationFingerprint(input: FingerprintInput): string {
  const rows = input.rows
    .map((row) => JSON.stringify([row.noveltyId, row.employeeId, row.rangeFrom, row.rangeTo, row.columns, row.warning]))
    .sort();
  const warnings = input.warnings ? Object.keys(input.warnings).sort().map((key) => [key, input.warnings![key]]) : null;
  const header = JSON.stringify([input.layout, input.applicationDate, warnings]);
  return createHash("sha256").update(`FINNEGANS_CONFIRMATION_V1\n${header}\n${rows.join("\n")}`).digest("hex");
}
