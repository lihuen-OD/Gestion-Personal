import type { FinnegansValueUnit } from "@prisma/client";

// Etapa 15L.3A (docs/decisions/FINNEGANS_EXPORT_NORMALIZED_15L3A.md): motivos
// por los que una novedad candidata todavía no puede exportarse en forma
// definitiva. No incluye nada de negocio inventado — cada código corresponde
// a una regla explícita del pedido de esta etapa (§9, §11, §12, §18).
export type FinnegansReadinessReasonCode =
  | "MISSING_LINK"
  | "MISSING_VALUE_UNIT"
  | "MISSING_HOURS_QUANTITY"
  | "MISSING_DAYS_QUANTITY"
  | "MISSING_VALIDITY_TO_DATE"
  // Etapa 9 de cobertura (NOVELTY_COVERAGE_ENGINE.md §16): la cantidad sale
  // de la cobertura diaria; un día en revisión nunca se exporta como definitivo.
  | "COVERAGE_REVIEW_PENDING"
  | "COVERAGE_MISSING";

// Estado visible en la tabla de preview (Etapa 15L.3A §30). "Falta
// configuración" agrupa todo lo que depende del catálogo (vínculo, unidad de
// Valor 1, vigencia incompleta); "Falta cantidad" es específico de
// quantityHours/quantityDays. FN6, D15 (FINNEGANS_NOVELTIES_INTEGRATION_PLAN.md
// §24): el cierre mensual ya no bloquea la exportación, así que no hay estado
// "Cierre pendiente".
export type FinnegansRowStatus = "LISTO" | "FALTA_CANTIDAD" | "FALTA_CONFIGURACION" | "REVISION_PENDIENTE";

export interface NoveltyReadinessInput {
  quantityHours: { toString(): string } | null;
  quantityDays: { toString(): string } | null;
  toDate: Date | null;
  finnegansValueUnit: FinnegansValueUnit | null;
  finnegansRequiresValidity: boolean;
  hasFinnegansCode: boolean;
  /**
   * Tipos con cobertura: la cantidad sale de la cobertura diaria (no de
   * quantityHours/quantityDays); `missing`: sin cobertura calculada en el período.
   */
  coverage?: { missing: boolean };
  /** Días de la novedad en revisión en el período (cualquier tipo, p. ej. Falta sin aviso con trabajo real). */
  reviewDays?: number;
}

export interface NoveltyReadiness {
  ready: boolean;
  estado: FinnegansRowStatus;
  reasonCodes: FinnegansReadinessReasonCode[];
}

// Etapa 15L.3A §8/§9/§11: Valor 1 depende exclusivamente de
// finnegansValueUnit — sin fallback quantityHours→quantityDays→"1". Un tipo
// con finnegansValueUnit=null queda "sin determinar" (MISSING_VALUE_UNIT);
// HOURS/DAYS exigen la cantidad correspondiente, sin inventar 0 ni tomar la
// otra cantidad; UNIT nunca exige ninguna cantidad.
export function evaluateNoveltyReadiness(input: NoveltyReadinessInput): NoveltyReadiness {
  const reasonCodes: FinnegansReadinessReasonCode[] = [];

  if (!input.hasFinnegansCode) reasonCodes.push("MISSING_LINK");

  const unit = input.finnegansValueUnit;
  if (!unit) {
    reasonCodes.push("MISSING_VALUE_UNIT");
  } else if (input.coverage) {
    if (input.coverage.missing) reasonCodes.push("COVERAGE_MISSING");
  } else if (unit === "HOURS" && input.quantityHours == null) {
    reasonCodes.push("MISSING_HOURS_QUANTITY");
  } else if (unit === "DAYS" && input.quantityDays == null) {
    reasonCodes.push("MISSING_DAYS_QUANTITY");
  }

  if ((input.reviewDays ?? 0) > 0) reasonCodes.push("COVERAGE_REVIEW_PENDING");

  if (input.finnegansRequiresValidity && !input.toDate) {
    reasonCodes.push("MISSING_VALIDITY_TO_DATE");
  }


  return { ready: reasonCodes.length === 0, estado: resolveRowStatus(reasonCodes), reasonCodes };
}

/**
 * FN6-5 (FINNEGANS_NOVELTIES_INTEGRATION_PLAN.md §24.10): qué hay que corregir
 * para desbloquear la fila — los datos de la novedad o la configuración de su
 * tipo. Depende del tipo: las horas sólo se cargan en tipos con horas y los
 * días los calcula el backend con las fechas, así que una cantidad que el
 * tipo no carga es un problema de configuración. Los motivos de cobertura
 * (días en revisión o sin cobertura calculada) se resuelven en Gestión horaria
 * de la persona en el período (`COVERAGE`).
 */
export type FinnegansBlockFix = "NOVELTY" | "NOVELTY_TYPE" | "COVERAGE";

/**
 * `allowsHours` es el del tipo vigente (lo que permite el formulario de
 * corrección). `allowsDateRange` y `frozen` son los del período (§24.12): con
 * la configuración congelada de un cierre CERRADO, cambiar el tipo no cambia
 * ese período, así que nunca se ofrece `NOVELTY_TYPE`; si el cierre no guardó
 * si el tipo admitía rango (null), la falta de fecha hasta no tiene corrección
 * desde acá.
 */
export function blockFixes(
  reasonCodes: readonly FinnegansReadinessReasonCode[],
  type: { allowsHours: boolean; allowsDateRange: boolean | null; frozen?: boolean },
): FinnegansBlockFix[] {
  const fixes = new Set<FinnegansBlockFix>();
  for (const code of reasonCodes) {
    if (code === "MISSING_LINK" || code === "MISSING_VALUE_UNIT") fixes.add("NOVELTY_TYPE");
    else if (code === "MISSING_HOURS_QUANTITY") fixes.add(type.allowsHours ? "NOVELTY" : "NOVELTY_TYPE");
    else if (code === "MISSING_DAYS_QUANTITY") fixes.add(type.allowsHours ? "NOVELTY_TYPE" : "NOVELTY");
    else if (code === "MISSING_VALIDITY_TO_DATE" && type.allowsDateRange !== null) fixes.add(type.allowsDateRange ? "NOVELTY" : "NOVELTY_TYPE");
    else if (code === "COVERAGE_REVIEW_PENDING" || code === "COVERAGE_MISSING") fixes.add("COVERAGE");
  }
  if (type.frozen) fixes.delete("NOVELTY_TYPE");
  return (["NOVELTY", "NOVELTY_TYPE", "COVERAGE"] as const).filter((fix) => fixes.has(fix));
}

function resolveRowStatus(reasonCodes: FinnegansReadinessReasonCode[]): FinnegansRowStatus {
  if (reasonCodes.includes("MISSING_LINK") || reasonCodes.includes("MISSING_VALUE_UNIT") || reasonCodes.includes("MISSING_VALIDITY_TO_DATE")) {
    return "FALTA_CONFIGURACION";
  }
  if (reasonCodes.includes("COVERAGE_REVIEW_PENDING")) return "REVISION_PENDIENTE";
  if (reasonCodes.includes("MISSING_HOURS_QUANTITY") || reasonCodes.includes("MISSING_DAYS_QUANTITY") || reasonCodes.includes("COVERAGE_MISSING")) {
    return "FALTA_CANTIDAD";
  }
  return "LISTO";
}

export interface FinnegansReadinessSummary {
  ready: boolean;
  totalRows: number;
  readyRows: number;
  blockedRows: number;
  reasons: string[];
}

const REASON_ORDER: FinnegansReadinessReasonCode[] = [
  "MISSING_LINK",
  "MISSING_VALUE_UNIT",
  "MISSING_HOURS_QUANTITY",
  "MISSING_DAYS_QUANTITY",
  "MISSING_VALIDITY_TO_DATE",
  "COVERAGE_REVIEW_PENDING",
  "COVERAGE_MISSING",
];

function pluralize(count: number, singular: string, plural: string) {
  return `${count} ${count === 1 ? singular : plural}`;
}

const REASON_LABELS: Record<FinnegansReadinessReasonCode, (count: number) => string> = {
  MISSING_LINK: (count) => pluralize(count, "novedad sin código Finnegans configurado", "novedades sin código Finnegans configurado"),
  MISSING_VALUE_UNIT: (count) => pluralize(count, "novedad sin unidad de Valor 1 configurada", "novedades sin unidad de Valor 1 configurada"),
  MISSING_HOURS_QUANTITY: (count) => pluralize(count, "novedad sin cantidad de horas", "novedades sin cantidad de horas"),
  MISSING_DAYS_QUANTITY: (count) => pluralize(count, "novedad sin cantidad de días", "novedades sin cantidad de días"),
  MISSING_VALIDITY_TO_DATE: (count) => pluralize(count, "novedad sin fecha hasta (vigencia requerida)", "novedades sin fecha hasta (vigencia requerida)"),
  // Cuenta días (no novedades): es lo que hay que resolver en la grilla.
  COVERAGE_REVIEW_PENDING: (count) => pluralize(count, "día de novedades pendiente de revisión", "días de novedades pendientes de revisión"),
  COVERAGE_MISSING: (count) => pluralize(count, "novedad sin cobertura calculada en el período", "novedades sin cobertura calculada en el período"),
};

// Etapa 15L.3A §16/§17/§29: agrega los blockers de todas las filas en un
// resumen legible por RRHH, sin exponer ningún id técnico. Cuenta novedades
// (filas), salvo la revisión pendiente, que cuenta días. FN6, D15: `ready`
// sigue significando "todas las filas listas"; una fila bloqueada ya no impide
// exportar las demás cuando se exporta una selección (FN6-3).
export function buildReadinessSummary(rows: readonly { readiness: NoveltyReadiness; reviewDays?: number }[]): FinnegansReadinessSummary {
  const totalRows = rows.length;
  const readyRows = rows.filter((row) => row.readiness.ready).length;
  const blockedRows = totalRows - readyRows;

  const rowReasonCounts = new Map<FinnegansReadinessReasonCode, number>();
  for (const row of rows) {
    for (const code of row.readiness.reasonCodes) {
      const increment = code === "COVERAGE_REVIEW_PENDING" ? row.reviewDays ?? 1 : 1;
      rowReasonCounts.set(code, (rowReasonCounts.get(code) ?? 0) + increment);
    }
  }

  const reasons: string[] = [];
  for (const code of REASON_ORDER) {
    const count = rowReasonCounts.get(code) ?? 0;
    if (count) reasons.push(REASON_LABELS[code](count));
  }

  return { ready: blockedRows === 0, totalRows, readyRows, blockedRows, reasons };
}
