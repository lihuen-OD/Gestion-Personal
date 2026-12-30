import type { FinnegansPeriodStrategy, Prisma } from "@prisma/client";
import { calendarDateKey } from "../../shared/datetime/argentinaTime";
import type { NoveltyExportCoverageDay } from "../novelties/noveltyCoverageAccounting";
import type { FinnegansExportNovelty } from "./finnegansExport.repository";
import { blockFixes, evaluateNoveltyReadiness, type FinnegansBlockFix, type FinnegansReadinessReasonCode, type FinnegansRowStatus } from "./finnegansExport.readiness";

export type FinnegansExportRow = {
  Legajo: string;
  Novedad: string;
  "Centro de costo": string;
  "Valor 1": string;
  "Fecha Aplicación": string;
  "Fecha desde": string;
  "Fecha hasta": string;
  sourceId?: string;
  employeeId?: string;
  /** FN6-5: referencia técnica (como sourceId) para ofrecer la configuración del tipo; nunca va al archivo ni a los hashes. */
  noveltyTypeId?: string;
  employeeName?: string;
  detail?: string;
  // Etapa 15L.3A §30: sólo para la tabla de preview del frontend — nunca se
  // incluye en las columnas de CSV/XLSX.
  estado?: FinnegansRowStatus;
};

export interface DatasetRow {
  employeeId: string;
  row: FinnegansExportRow;
  ready: boolean;
  reasonCodes: FinnegansReadinessReasonCode[];
  /** FN6-5: qué corregir para desbloquear la fila (vacío si está lista o se resuelve en Gestión horaria). */
  fixes?: FinnegansBlockFix[];
  /** Días de cobertura en revisión dentro del período (0 si no aplica). */
  reviewDays: number;
  /** FN3: DESCRIPCION del formato de importación ("" salvo tipo con descripción habilitada). */
  description: string;
  /** FN3: rango de la fila (porción del mes o rango completo), "YYYY-MM-DD", para detectar superposiciones (D11). */
  rangeFromKey: string;
  rangeToKey: string;
}

/**
 * FN3, D4 (docs/plans/FINNEGANS_NOVELTIES_INTEGRATION_PLAN.md §11.3): estrategia
 * efectiva de un tipo. `null` conserva el comportamiento histórico: sin
 * cobertura, una fila en el mes de fromDate; con cobertura, una por mes.
 */
export function effectivePeriodStrategy(type: { finnegansPeriodStrategy?: FinnegansPeriodStrategy | null; coverageMode: string }): FinnegansPeriodStrategy {
  return type.finnegansPeriodStrategy ?? (type.coverageMode === "NONE" ? "START_MONTH" : "MONTHLY_SPLIT");
}

/** FN3, D6: observación como DESCRIPCION sólo si el tipo (o su configuración congelada) lo habilita; en una línea. */
function descriptionOf(item: FinnegansExportCandidate): string {
  if (!item.noveltyType.finnegansIncludeDescription) return "";
  return (item.observation ?? "").replace(/\s+/g, " ").trim();
}

/**
 * Una novedad candidata con la configuración de Finnegans del período (D16):
 * `noveltyType` ya trae la congelada en el cierre CERRADO del legajo o la
 * vigente. `frozenConfig` sólo existe con configuración congelada.
 */
export type FinnegansExportCandidate = FinnegansExportNovelty & {
  /** FN6-5 (§24.12): `allowsDateRange` del cierre; null = snapshot anterior que no lo guardó (desconocido). */
  frozenConfig?: { allowsDateRange: boolean | null };
};

/** Si el tipo admite rango en el período: el del cierre CERRADO (null si no se guardó) o el vigente. */
function periodAllowsDateRange(item: FinnegansExportCandidate): boolean | null {
  return item.frozenConfig ? item.frozenConfig.allowsDateRange : item.noveltyType.allowsDateRange;
}

/**
 * FN6-5 (FINNEGANS_NOVELTIES_INTEGRATION_PLAN.md §24.10/§24.12): fin de
 * vigencia conocido. Un tipo sin rango (`allowsDateRange = false`) se carga
 * siempre para un solo día y el alta guarda `toDate = null`
 * (normalizeCreateInput): su vigencia es `fromDate`, no una fecha inventada.
 * En un tipo con rango, `toDate = null` sigue sin fecha hasta (Etapa 15L.3A
 * §11/§12): se corrige la novedad, nunca se completa acá. Con un cierre
 * anterior a FN6-5 no se sabe si el tipo admitía rango al cerrar: tampoco se
 * completa (se exporta como entonces, bloqueada).
 */
function knownValidityTo(item: FinnegansExportCandidate): Date | null {
  return item.toDate ?? (periodAllowsDateRange(item) === false ? item.fromDate : null);
}

/** Qué corregir, con la configuración del período (§24.12: la de un cierre CERRADO no se cambia desde el tipo). */
function fixesOf(item: FinnegansExportCandidate, reasonCodes: FinnegansReadinessReasonCode[]) {
  return blockFixes(reasonCodes, { allowsHours: item.noveltyType.allowsHours, allowsDateRange: periodAllowsDateRange(item), frozen: !!item.frozenConfig });
}

function rangeKeys(from: Date, to: Date | null) {
  return { rangeFromKey: calendarDateKey(from), rangeToKey: calendarDateKey(to ?? from) };
}

const DAY_MS = 86_400_000;

function formatDate(value: Date | null | undefined) {
  if (!value) return "";
  const day = String(value.getUTCDate()).padStart(2, "0");
  const month = String(value.getUTCMonth() + 1).padStart(2, "0");
  const year = value.getUTCFullYear();
  return `${day}/${month}/${year}`;
}

function decimalToString(value: Prisma.Decimal | null | undefined) {
  if (!value) return "";
  return value.toString();
}

/** Minutos → horas con hasta 2 decimales, mismo formato que un quantityHours guardado (240 → "4", 90 → "1.5"). */
export function minutesToHoursValue(minutes: number) {
  return String(Number((minutes / 60).toFixed(2)));
}

function periodBounds(period: string) {
  const [year, month] = period.split("-").map(Number);
  return { start: new Date(Date.UTC(year!, month! - 1, 1)), end: new Date(Date.UTC(year!, month!, 0)) };
}

function inclusiveDays(from: Date, to: Date) {
  return Math.round((to.getTime() - from.getTime()) / DAY_MS) + 1;
}

// Etapa 15L.3A §8/§9/§10: novedades SIN cobertura — Valor 1 depende sólo de
// finnegansValueUnit, sin fallback entre cantidades (comportamiento previo).
function legacyValue1(item: FinnegansExportCandidate): string {
  const unit = item.noveltyType.finnegansValueUnit;
  if (unit === "HOURS") return decimalToString(item.quantityHours);
  if (unit === "DAYS") return decimalToString(item.quantityDays);
  if (unit === "UNIT") return "1";
  return "";
}

function baseRow(item: FinnegansExportCandidate, applicationDate: Date, validFrom: Date, validTo: Date | null, value1: string, estado: FinnegansRowStatus): FinnegansExportRow {
  const requiresValidity = item.noveltyType.finnegansRequiresValidity;
  return {
    Legajo: item.employee.legajoFinnegans || item.employee.legajo,
    Novedad: item.noveltyType.finnegansCode || "",
    // Etapa 15L.3A §14: vacío — "Si queda vacío, Finnegans toma el del legajo".
    "Centro de costo": "",
    "Valor 1": value1,
    "Fecha Aplicación": formatDate(applicationDate),
    // Etapa 15L.3A §11/§12: vigencia sólo si el tipo la exige; sin toDate no se inventa.
    "Fecha desde": requiresValidity ? formatDate(validFrom) : "",
    "Fecha hasta": requiresValidity ? formatDate(validTo) : "",
    sourceId: item.id,
    employeeId: item.employeeId,
    noveltyTypeId: item.noveltyTypeId,
    employeeName: `${item.employee.lastName}, ${item.employee.firstName}`,
    detail: item.noveltyType.name,
    estado,
  };
}

function reviewDaysOf(days: NoveltyExportCoverageDay[] | undefined) {
  return (days ?? []).filter((day) => day.state === "REVIEW_REQUIRED").length;
}

function legacyRow(item: FinnegansExportCandidate, days: NoveltyExportCoverageDay[] | undefined): DatasetRow {
  // Sin cobertura no hay horas que leer, pero un día en revisión (p. ej. Falta
  // sin aviso incompatible con trabajo real) igual bloquea, como en el cierre.
  const reviewDays = reviewDaysOf(days);
  const readiness = evaluateNoveltyReadiness({
    quantityHours: item.quantityHours,
    quantityDays: item.quantityDays,
    toDate: knownValidityTo(item),
    finnegansValueUnit: item.noveltyType.finnegansValueUnit,
    finnegansRequiresValidity: item.noveltyType.finnegansRequiresValidity,
    hasFinnegansCode: !!item.noveltyType.finnegansCode,
    reviewDays,
  });
  return {
    employeeId: item.employeeId,
    row: baseRow(item, item.fromDate, item.fromDate, knownValidityTo(item), legacyValue1(item), readiness.estado),
    ready: readiness.ready,
    reasonCodes: readiness.reasonCodes,
    fixes: fixesOf(item, readiness.reasonCodes),
    reviewDays,
    description: descriptionOf(item),
    ...rangeKeys(item.fromDate, item.toDate),
  };
}

/**
 * Etapa 9 de cobertura (docs/decisions/NOVELTY_COVERAGE_ENGINE.md §16).
 * Novedad CON cobertura: la fila del período representa sólo los días de su
 * rango dentro del período (decisión del usuario: se divide por mes).
 *   - HOURS: suma de la base efectiva de los días que cuentan o son
 *     informativos (resolución manual incluida), SIN multiplicador: el
 *     multiplicador lo aplica Finnegans con su concepto (P2). Nunca
 *     quantityHours.
 *   - DAYS: días corridos de la porción del período (mismo criterio que antes).
 *   - UNIT: "1", sólo en el mes de inicio (una novedad es una unidad).
 * Un día en revisión bloquea la fila; sin horas que exportar no hay fila.
 * Devuelve null cuando no corresponde ninguna fila en este período.
 */
function coverageRow(item: FinnegansExportCandidate, period: string, days: NoveltyExportCoverageDay[] | undefined): DatasetRow | null {
  const unit = item.noveltyType.finnegansValueUnit;
  const bounds = periodBounds(period);
  const portionFrom = item.fromDate < bounds.start ? bounds.start : item.fromDate;
  const rangeTo = item.toDate ?? item.fromDate;
  const portionTo = rangeTo > bounds.end ? bounds.end : rangeTo;
  const startsInPeriod = calendarDateKey(item.fromDate).slice(0, 7) === period;
  if (unit === "UNIT" && !startsInPeriod) return null;

  const periodDays = days ?? [];
  const reviewDays = reviewDaysOf(days);
  const exportedMinutes = periodDays
    .filter((day) => day.state === "COUNTED" || day.state === "INFORMATIVE")
    .reduce((sum, day) => sum + day.baseMinutes, 0);
  const missing = periodDays.length === 0;

  // Nada que exportar en horas (p. ej. vacaciones sólo en francos de este mes).
  if (unit === "HOURS" && !missing && reviewDays === 0 && exportedMinutes === 0) return null;

  const readiness = evaluateNoveltyReadiness({
    quantityHours: null,
    quantityDays: null,
    toDate: knownValidityTo(item),
    finnegansValueUnit: unit,
    finnegansRequiresValidity: item.noveltyType.finnegansRequiresValidity,
    hasFinnegansCode: !!item.noveltyType.finnegansCode,
    coverage: { missing },
    reviewDays,
  });
  const value1 = !readiness.ready && (missing || reviewDays > 0)
    ? ""
    : unit === "HOURS"
      ? minutesToHoursValue(exportedMinutes)
      : unit === "DAYS"
        ? String(inclusiveDays(portionFrom, portionTo))
        : unit === "UNIT"
          ? "1"
          : "";
  return {
    employeeId: item.employeeId,
    row: baseRow(item, portionFrom, portionFrom, knownValidityTo(item) ? portionTo : null, value1, readiness.estado),
    ready: readiness.ready,
    reasonCodes: readiness.reasonCodes,
    fixes: fixesOf(item, readiness.reasonCodes),
    reviewDays,
    description: descriptionOf(item),
    ...rangeKeys(portionFrom, portionTo),
  };
}

/**
 * FN3 (plan §11.3, D4/D9): Valor 1 fijo en cero (cualquier estrategia) y
 * estrategias explícitas distintas de la histórica del tipo. Las combinaciones
 * válidas por D9 son: FIXED_ZERO con cualquiera; sin cobertura + MONTHLY_SPLIT
 * con DAYS o UNIT; con cobertura + START_MONTH con UNIT. Cualquier otra (sólo
 * posible con datos inconsistentes) queda bloqueada por falta de cantidad.
 *   - START_MONTH: una fila, en el mes de fromDate, con el rango real completo.
 *   - MONTHLY_SPLIT: una fila por mes, con la porción del mes.
 * La Fecha Aplicación de esta fila sólo se usa en el layout legado; el formato
 * de importación la reemplaza por la elegida (D3).
 */
function strategyRow(item: FinnegansExportCandidate, period: string, days: NoveltyExportCoverageDay[] | undefined): DatasetRow | null {
  const unit = item.noveltyType.finnegansValueUnit;
  const split = effectivePeriodStrategy(item.noveltyType) === "MONTHLY_SPLIT";
  const bounds = periodBounds(period);
  const startsInPeriod = calendarDateKey(item.fromDate).slice(0, 7) === period;
  if (!startsInPeriod && (!split || unit === "UNIT")) return null;
  const rangeTo = item.toDate ?? item.fromDate;
  const from = split && item.fromDate < bounds.start ? bounds.start : item.fromDate;
  const to = split && rangeTo > bounds.end ? bounds.end : rangeTo;
  const withoutCoverage = item.noveltyType.coverageMode === "NONE";

  const value1 = unit === "FIXED_ZERO"
    ? "0"
    : unit === "UNIT"
      ? "1"
      : unit === "DAYS" && split && withoutCoverage
        ? String(inclusiveDays(from, to))
        : "";
  const reviewDays = reviewDaysOf(days);
  const readiness = evaluateNoveltyReadiness({
    quantityHours: unit === "HOURS" ? null : { toString: () => value1 },
    quantityDays: unit === "DAYS" && value1 === "" ? null : { toString: () => value1 },
    toDate: knownValidityTo(item),
    finnegansValueUnit: unit,
    finnegansRequiresValidity: item.noveltyType.finnegansRequiresValidity,
    hasFinnegansCode: !!item.noveltyType.finnegansCode,
    reviewDays,
  });
  return {
    employeeId: item.employeeId,
    row: baseRow(item, split ? from : item.fromDate, from, knownValidityTo(item) ? to : null, value1, readiness.estado),
    ready: readiness.ready,
    reasonCodes: readiness.reasonCodes,
    fixes: fixesOf(item, readiness.reasonCodes),
    reviewDays,
    description: descriptionOf(item),
    ...rangeKeys(from, to),
  };
}

/**
 * Filas de la exportación de novedades a Finnegans para un período: una por
 * novedad y período (nunca por día; los días se agregan después de calcular
 * cada uno). Única implementación compartida por preview y exportación
 * definitiva.
 */
export function buildFinnegansNoveltyExportRows(input: {
  period: string;
  novelties: FinnegansExportCandidate[];
  coverageByNovelty: ReadonlyMap<string, NoveltyExportCoverageDay[]>;
}): DatasetRow[] {
  const rows: DatasetRow[] = [];
  for (const item of input.novelties) {
    const type = item.noveltyType;
    // FN3: FIXED_ZERO o una estrategia explícita distinta de la histórica.
    if (type.finnegansValueUnit === "FIXED_ZERO" || (type.finnegansPeriodStrategy && type.finnegansPeriodStrategy !== effectivePeriodStrategy({ coverageMode: type.coverageMode }))) {
      const row = strategyRow(item, input.period, input.coverageByNovelty.get(item.id));
      if (row) rows.push(row);
      continue;
    }
    if (item.noveltyType.coverageMode === "NONE") {
      rows.push(legacyRow(item, input.coverageByNovelty.get(item.id)));
      continue;
    }
    const row = coverageRow(item, input.period, input.coverageByNovelty.get(item.id));
    if (row) rows.push(row);
  }
  return rows;
}
