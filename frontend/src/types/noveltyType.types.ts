import type { Role } from "./index";

export type NoveltyTypeStatus = "ACTIVO" | "INACTIVO";
export type NoveltyTypeKind = "AUSENCIA" | "LICENCIA" | "HORARIA" | "ACCIDENTE" | "VACACIONES" | "SANCION" | "OTRO";
// Paleta fija de 23 colores (misma lista que el backend, NOVELTY_UI_COLORS).
export type NoveltyUiColor =
  | "blue"
  | "orange"
  | "violet"
  | "emerald"
  | "red"
  | "cyan"
  | "fuchsia"
  | "yellow"
  | "pine"
  | "pink"
  | "indigo"
  | "lime"
  | "brown"
  | "sky"
  | "tangerine"
  | "purple"
  | "green"
  | "rose"
  | "slate"
  | "amber"
  | "magenta"
  | "teal"
  | "navy";
// Etapa 15L.2A: fuente de verdad del comportamiento en carga horaria.
// Etapa 15L.6 (docs/decisions/NOVELTY_TYPE_LEGACY_REMOVAL_15L6.md): retiró
// los campos legacy que reemplazaba (blocksTimeEntry/setsWorkedHoursToZero/
// timeImpact).
export type NoveltyTimeEntryBehavior = "NO_BLOQUEA" | "BLOQUEA_NUEVA_CARGA";
// Etapa 15L.2A: unidad real de "Valor 1" para exportación Finnegans. null =
// todavía sin determinar (no se infiere sin evidencia).
export type FinnegansValueUnit = "HOURS" | "DAYS" | "UNIT" | "FIXED_ZERO";
// FN4, D4: cómo se reparte entre meses una novedad que cruza períodos. null =
// comportamiento histórico del tipo (sin cobertura: mes de inicio; con cobertura: por mes).
export type FinnegansPeriodStrategy = "START_MONTH" | "MONTHLY_SPLIT";

// Motor de cobertura (docs/decisions/NOVELTY_COVERAGE_ENGINE.md §4). Mismos
// valores que backend/src/modules/novelty-types/noveltyTypes.schemas.ts; la
// pantalla nunca los muestra crudos (ver utils/noveltyTypeCoverage.ts).
export type NoveltyCoverageMode = "NONE" | "FIXED_MINUTES" | "MANUAL_MINUTES" | "EXPECTED_SCHEDULE";
export type NoveltyCoverageDayRule = "EVERY_DAY" | "SELECTED_WEEKDAYS" | "WORK_OBLIGATION";
export type NoveltyCoverageDayOffPolicy = "NO_COVERAGE" | "COVER";
export type NoveltyCoverageHolidayPolicy = "NO_COVERAGE" | "COVER" | "ONLY_IF_CONVOKED";
export type NoveltyRealWorkCompatibility = "COMPATIBLE" | "INCOMPATIBLE";

export interface NoveltyTypeCoverage {
  mode: NoveltyCoverageMode;
  /** Sólo FIXED_MINUTES: 1..1440. */
  fixedMinutes: number | null;
  dayRule: NoveltyCoverageDayRule;
  /** 0 = domingo .. 6 = sábado; sólo SELECTED_WEEKDAYS. */
  weekdays: number[];
  /** Sólo reglas por calendario (EVERY_DAY / SELECTED_WEEKDAYS) con cantidad fija. */
  onDayOff: NoveltyCoverageDayOffPolicy | null;
  onHoliday: NoveltyCoverageHolidayPolicy | null;
  appliesSpecialHours: boolean;
  countsTowardTotal: boolean;
  realWorkCompatibility: NoveltyRealWorkCompatibility;
}

export interface NoveltyTypeRules {
  exportsToFinnegans: boolean;
  requiresDocumentation: boolean;
  allowsHours: boolean;
  timeEntryBehavior: NoveltyTimeEntryBehavior;
  allowsDateRange: boolean;
  finnegansValueUnit: FinnegansValueUnit | null;
  finnegansRequiresValidity: boolean;
  /** FN4, D4: null = comportamiento histórico. */
  finnegansPeriodStrategy: FinnegansPeriodStrategy | null;
  /** FN4, D6: exporta la observación de la novedad como DESCRIPCION. */
  finnegansIncludeDescription: boolean;
  requiresObservation: boolean;
}

export interface NoveltyType {
  id: string;
  code: string;
  name: string;
  uiColor: NoveltyUiColor;
  kind: NoveltyTypeKind;
  description: string;
  status: NoveltyTypeStatus;
  rules: NoveltyTypeRules;
  coverage: NoveltyTypeCoverage;
  allowedLoadRoles: Role[];
  // Etapa 15L.6: reemplaza FinnegansNoveltyLink (1:N) -- 1:1 físico, igual
  // que finnegansValueUnit/finnegansRequiresValidity en NoveltyTypeRules.
  finnegansCode: string | null;
  finnegansName: string | null;
  notes?: string;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  updatedBy: string;
}

export interface NoveltyTypeFilters {
  search: string;
  kind: string;
  exportsToFinnegans: string;
  status: string;
}
