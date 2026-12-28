/**
 * Inventario de conservación de datos antes/después de aplicar migraciones
 * (docs/decisions/SHIFT_ROTATION_AUDIT_PLAN.md §25.20, docs/DATABASE_STANDARDS.md
 * "Migrations"). Núcleo PURO: configuración, SQL de agregados y comparación.
 *
 * Garantías:
 * - Las consultas sólo devuelven AGREGADOS (conteos y md5): nunca valores de
 *   filas, así que el inventario no contiene datos personales.
 * - Las columnas que la migración AGREGA se excluyen del hash, para que antes y
 *   después sean comparables; todas las demás deben quedar idénticas.
 * - Una tabla que la migración elimina debe estar vacía antes.
 */

export const INVENTORY_VERSION = 1;

export interface InventoryConfig {
  /** Tablas cuyas filas (columnas preexistentes) deben conservarse idénticas. */
  preservedTables: readonly string[];
  /** Columnas que la migración agrega, por tabla: fuera del hash y NULL después (sin backfill). */
  newColumns: Readonly<Record<string, readonly string[]>>;
  /**
   * Columnas nuevas NOT NULL con DEFAULT (subconjunto de `newColumns`), por tabla:
   * literal SQL del default. Después de migrar, toda fila preexistente debe
   * tenerlo (se cuentan las que difieren, en vez de las no nulas).
   */
  newColumnDefaults?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  /** Tablas que la migración elimina: deben estar vacías antes y ausentes después. */
  droppedTables: readonly string[];
  /** Tablas que la migración crea: ausentes antes y presentes (vacías) después. */
  createdTables: readonly string[];
}

/**
 * Migraciones pendientes en Neon development tras R4.9C (R4.1A, R4.3a, R4.5 y
 * R4.6): `20261120180000`, `20261121090000`, `20261124120000`, `20261125120000`.
 */
export const R49_PENDING_MIGRATIONS_CONFIG: InventoryConfig = {
  preservedTables: [
    "Employee", "User", "LaborMovement", "AttendancePunch", "ClockPunchAttempt", "WorkShift", "TimeSegment", "TimeEntry",
    "AttendanceInactivityIncident", "ShiftAlert", "SystemNotification", "ShiftTemplate", "ShiftGroup", "ShiftAssignment",
    "EmployeeWorkRegime", "WorkRegime", "EmployeeDayOff", "HolidayWorkAssignment", "DoubleHourRule", "SpecialHourRuleDate",
    "Novelty", "NoveltyType", "NoveltyDayCoverage", "MonthlyTimeClosure", "StorageFile", "AuditLog", "JobCheckpoint",
    "EmployeeAssignment", "ClockDevice", "ShiftRotation", "ShiftRotationVersion", "ShiftRotationCrew", "ShiftRotationCrewMember",
  ],
  newColumns: { AttendanceInactivityIncident: ["scheduledStartAt"], WorkShift: ["templateRulesSnapshot"] },
  droppedTables: ["ShiftRotationSlot"],
  createdTables: ["ShiftRotationDay", "ShiftRotationBlock"],
};

/**
 * R8 (docs/decisions/SHIFT_ROTATION_AUDIT_PLAN.md §26): migración pendiente en
 * Neon development `20261126120000_add_user_shift_group_scopes`. Aditiva: crea
 * `UserShiftGroupScope` vacía y no toca columnas existentes. Se preservan las
 * mismas tablas que en R4.9, más la configuración de rotaciones (ya aplicada)
 * y las relaciones de usuarios que la nueva tabla referencia.
 */
export const R8_PENDING_MIGRATIONS_CONFIG: InventoryConfig = {
  preservedTables: [
    ...R49_PENDING_MIGRATIONS_CONFIG.preservedTables,
    "ShiftRotationDay", "ShiftRotationBlock", "UserSupervisionAssignment",
  ],
  newColumns: {},
  droppedTables: [],
  createdTables: ["UserShiftGroupScope"],
};

/** Responsables de conceptos horarios (HOUR_CONCEPT_RESPONSIBLES.md): sólo crea dos tablas vacías. */
export const HOUR_CONCEPT_RESPONSIBLES_CONFIG: InventoryConfig = {
  preservedTables: [...new Set([
    ...R8_PENDING_MIGRATIONS_CONFIG.preservedTables,
    "UserShiftGroupScope", "HourConcept", "EmployeeHourConcept", "HourConceptRule", "HourConceptBreakdown",
  ])],
  newColumns: {},
  droppedTables: [],
  createdTables: ["HourConceptResponsible", "HourConceptResponsibleEmployee"],
};

/** Configuraciones por etapa para el CLI (`--config=`). `r49` sigue siendo el default. */
/**
 * FN2 — formato de importación Finnegans (docs/plans/FINNEGANS_NOVELTIES_INTEGRATION_PLAN.md §11):
 * `20261218120000_finnegans_import_format`. Sólo agrega columnas; las NOT NULL
 * llevan su default en todas las filas existentes y las nullable quedan en NULL.
 */
export const FINNEGANS_IMPORT_FORMAT_CONFIG: InventoryConfig = {
  preservedTables: [...new Set([
    ...HOUR_CONCEPT_RESPONSIBLES_CONFIG.preservedTables,
    "HourConceptResponsible", "HourConceptResponsibleEmployee", "FinnegansExportBatch", "FinnegansExportBatchItem",
  ])],
  newColumns: {
    NoveltyType: ["finnegansPeriodStrategy", "finnegansIncludeDescription"],
    FinnegansExportBatch: ["layout", "applicationDate"],
    FinnegansExportBatchItem: ["additionalData", "description"],
  },
  newColumnDefaults: {
    NoveltyType: { finnegansIncludeDescription: "false" },
    FinnegansExportBatch: { layout: "'LEGACY_V1'" },
    FinnegansExportBatchItem: { additionalData: "''", description: "''" },
  },
  droppedTables: [],
  createdTables: [],
};

/**
 * FN3, D14 (docs/plans/FINNEGANS_NOVELTIES_INTEGRATION_PLAN.md §18):
 * `20261218150000_finnegans_export_batch_scope`. Sólo agrega
 * `FinnegansExportBatch.scopeEmployeeId` (nullable): todo lo demás idéntico y
 * todos los lotes previos en NULL.
 */
export const FINNEGANS_EXPORT_SCOPE_CONFIG: InventoryConfig = {
  preservedTables: FINNEGANS_IMPORT_FORMAT_CONFIG.preservedTables,
  newColumns: { FinnegansExportBatch: ["scopeEmployeeId"] },
  droppedTables: [],
  createdTables: [],
};

/**
 * FN6, D20 (docs/plans/FINNEGANS_NOVELTIES_INTEGRATION_PLAN.md §24):
 * `20261223120000_finnegans_export_batch_selection`. Sólo agrega
 * `FinnegansExportBatch.selectionHash` (nullable, con un CHECK de formato): todo lo demás
 * idéntico y todos los lotes previos en NULL.
 */
export const FINNEGANS_EXPORT_SELECTION_CONFIG: InventoryConfig = {
  preservedTables: FINNEGANS_EXPORT_SCOPE_CONFIG.preservedTables,
  newColumns: { FinnegansExportBatch: ["selectionHash"] },
  droppedTables: [],
  createdTables: [],
};

export const INVENTORY_CONFIGS: Readonly<Record<string, InventoryConfig>> = {
  r49: R49_PENDING_MIGRATIONS_CONFIG,
  r8: R8_PENDING_MIGRATIONS_CONFIG,
  hcr: HOUR_CONCEPT_RESPONSIBLES_CONFIG,
  fn2: FINNEGANS_IMPORT_FORMAT_CONFIG,
  fn3: FINNEGANS_EXPORT_SCOPE_CONFIG,
  fn6: FINNEGANS_EXPORT_SELECTION_CONFIG,
};

export type TableInventory = { rows: number; idsHash: string; rowsHash: string; columns: number } | "ABSENT";

export interface MigrationRow {
  name: string;
  finished: boolean;
  rolledBack: boolean;
  checksum: string;
}

export interface InventorySnapshot {
  version: number;
  meta: { database: string; serverVersion: string; readOnly: boolean; takenAt: string };
  migrations: MigrationRow[];
  tables: Record<string, TableInventory>;
  /** Filas por tabla eliminada/creada ("ABSENT" si no existe). */
  structuralTables: Record<string, number | "ABSENT">;
  /** Filas con valor en cada columna nueva (debe ser 0: sin backfill). "ABSENT" si la columna no existe. */
  newColumnValues: Record<string, number | "ABSENT">;
  /** Controles de integridad: todos deben ser 0. */
  integrity: Record<string, number>;
}

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Identificador entre comillas dobles; rechaza cualquier nombre que no sea un identificador simple. */
export function quoteIdent(name: string): string {
  if (!IDENTIFIER.test(name)) throw new Error(`Identificador inválido para el inventario: ${JSON.stringify(name)}`);
  return `"${name}"`;
}

const DEFAULT_LITERAL = /^(?:'[A-Za-z0-9_ ]*'|true|false|-?\d+)$/;

/** Condición SQL de "fila con valor" de una columna nueva: no nula, o distinta de su default declarado. */
export function newColumnValueCondition(table: string, column: string, config: InventoryConfig): string {
  const literal = config.newColumnDefaults?.[table]?.[column];
  if (literal === undefined) return `${quoteIdent(column)} IS NOT NULL`;
  if (!DEFAULT_LITERAL.test(literal)) throw new Error(`Default inválido para el inventario: ${table}.${column}`);
  return `${quoteIdent(column)} IS DISTINCT FROM ${literal}`;
}

/** Columnas que entran en el hash de conservación: todas menos las que agrega la migración. */
export function preservedColumns(table: string, allColumns: readonly string[], config: InventoryConfig): string[] {
  const excluded = new Set(config.newColumns[table] ?? []);
  return [...allColumns].filter((column) => !excluded.has(column)).sort();
}

/**
 * SQL que devuelve SÓLO agregados de una tabla: cantidad, md5 de los IDs en
 * orden y md5 de los md5 de cada fila (columnas dadas, en orden de id). Con
 * TimeZone UTC el texto de cada fila es estable.
 */
export function tableInventorySql(table: string, columns: readonly string[]): string {
  if (!columns.length) throw new Error(`La tabla ${table} no tiene columnas para el inventario.`);
  const rowText = `json_build_array(${columns.map(quoteIdent).join(", ")})::text`;
  const hasId = columns.includes("id");
  const order = hasId ? quoteIdent("id") : rowText;
  const idText = hasId ? `${quoteIdent("id")}::text` : rowText;
  return `SELECT count(*)::int AS "rows", md5(coalesce(string_agg(${idText}, ',' ORDER BY ${order}), '')) AS "idsHash", md5(coalesce(string_agg(md5(${rowText}), '' ORDER BY ${order}), '')) AS "rowsHash" FROM ${quoteIdent(table)}`;
}

export interface InventoryComparison {
  ok: boolean;
  /** Tablas preservadas que cambiaron (conteo, IDs o filas) o que aparecieron/desaparecieron. */
  changedTables: Array<{ table: string; before: TableInventory | undefined; after: TableInventory | undefined }>;
  migrationsAdded: string[];
  /** Migraciones aplicadas antes cuyo checksum cambió, o que dejaron de figurar como aplicadas. */
  previousMigrationsAltered: string[];
  failedMigrationsAfter: string[];
  droppedTablesNotEmptyBefore: string[];
  droppedTablesStillPresent: string[];
  createdTablesMissing: string[];
  newColumnsWithValues: string[];
  integrityIssuesAfter: string[];
}

const applied = (snapshot: InventorySnapshot) => snapshot.migrations.filter((row) => row.finished && !row.rolledBack);

/** Compara dos inventarios; `ok` sólo si nada preexistente cambió y la estructura nueva es la esperada. */
export function compareInventories(before: InventorySnapshot, after: InventorySnapshot, config: InventoryConfig): InventoryComparison {
  const changedTables = config.preservedTables
    .filter((table) => JSON.stringify(before.tables[table]) !== JSON.stringify(after.tables[table]))
    .map((table) => ({ table, before: before.tables[table], after: after.tables[table] }));
  const beforeApplied = new Map(applied(before).map((row) => [row.name, row.checksum]));
  const afterApplied = new Map(applied(after).map((row) => [row.name, row.checksum]));
  const migrationsAdded = [...afterApplied.keys()].filter((name) => !beforeApplied.has(name)).sort();
  const previousMigrationsAltered = [...beforeApplied.entries()].filter(([name, checksum]) => afterApplied.get(name) !== checksum).map(([name]) => name).sort();
  const failedMigrationsAfter = after.migrations.filter((row) => !row.finished && !row.rolledBack).map((row) => row.name);
  const droppedTablesNotEmptyBefore = config.droppedTables.filter((table) => before.structuralTables[table] !== "ABSENT" && before.structuralTables[table] !== 0);
  const droppedTablesStillPresent = config.droppedTables.filter((table) => after.structuralTables[table] !== "ABSENT");
  const createdTablesMissing = config.createdTables.filter((table) => after.structuralTables[table] === "ABSENT" || after.structuralTables[table] === undefined);
  const newColumnsWithValues = Object.entries(after.newColumnValues).filter(([, value]) => value !== 0).map(([column]) => column);
  const integrityIssuesAfter = Object.entries(after.integrity).filter(([, value]) => value !== 0).map(([check]) => check);
  const ok = !changedTables.length && !previousMigrationsAltered.length && !failedMigrationsAfter.length && !droppedTablesNotEmptyBefore.length
    && !droppedTablesStillPresent.length && !createdTablesMissing.length && !newColumnsWithValues.length && !integrityIssuesAfter.length;
  return { ok, changedTables, migrationsAdded, previousMigrationsAltered, failedMigrationsAfter, droppedTablesNotEmptyBefore, droppedTablesStillPresent, createdTablesMissing, newColumnsWithValues, integrityIssuesAfter };
}

export interface ChecksumDrift {
  /** Aplicadas en la base con un checksum distinto del sha256 del archivo del repositorio. */
  mismatched: string[];
  /** En el repositorio y todavía no aplicadas. */
  pending: string[];
  /** Aplicadas en la base sin carpeta en el repositorio. */
  appliedWithoutFile: string[];
}

/**
 * Deriva entre `_prisma_migrations.checksum` y el sha256 de cada
 * `migration.sql` del repositorio. `migrate deploy` no la detecta; antes de
 * producción debe revisarse explícitamente (§25.20, hallazgo B1).
 */
export function migrationChecksumDrift(rows: readonly MigrationRow[], repoChecksums: Readonly<Record<string, string>>): ChecksumDrift {
  const appliedRows = rows.filter((row) => row.finished && !row.rolledBack);
  const appliedNames = new Set(appliedRows.map((row) => row.name));
  return {
    mismatched: appliedRows.filter((row) => repoChecksums[row.name] !== undefined && repoChecksums[row.name] !== row.checksum).map((row) => row.name).sort(),
    pending: Object.keys(repoChecksums).filter((name) => !appliedNames.has(name)).sort(),
    appliedWithoutFile: appliedRows.filter((row) => repoChecksums[row.name] === undefined).map((row) => row.name).sort(),
  };
}
