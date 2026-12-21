/**
 * NT2 — E/S y recorrido de fechas del verificador de equivalencia, separados del
 * script para poder probarlos sin base de datos.
 */
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { nextCalendarDateKey } from "../../src/shared/datetime/argentinaTime";

export class EquivalencePathError extends Error {}

/** Fechas de `from` a `to` inclusive, avanzando con el helper compartido de calendario. */
export function snapshotDateKeys(from: string, to: string): string[] {
  const keys: string[] = [];
  for (let dateKey = from; dateKey <= to; dateKey = nextCalendarDateKey(dateKey)) keys.push(dateKey);
  return keys;
}

/**
 * Identidad física de una ruta: resuelve rutas relativas y enlaces simbólicos. Si
 * el archivo todavía no existe, resuelve su carpeta (que puede ser un enlace).
 */
function physicalPath(path: string): string {
  const absolute = resolve(path);
  if (existsSync(absolute)) return realpathSync(absolute);
  const parent = dirname(absolute);
  return join(existsSync(parent) ? realpathSync(parent) : parent, basename(absolute));
}

/**
 * Valida TODO lo de E/S antes de que el verificador haga nada (en particular,
 * antes de escribir en un clon): rutas distintas (también por ruta relativa o
 * enlace), referencia existente y JSON válido (se lee ya, antes de escribir el
 * snapshot nuevo) y carpeta de destino existente. Con `requireOut`, exige `--out`.
 * Devuelve la referencia y la escritura del snapshot para después.
 */
export function prepareSnapshotIo(paths: { out?: string; compare?: string }, options: { requireOut?: boolean } = {}) {
  if (options.requireOut && !paths.out) throw new EquivalencePathError("--out es obligatorio: sin él, la corrida no deja snapshot reproducible.");
  if (paths.out && paths.compare && physicalPath(paths.out) === physicalPath(paths.compare)) {
    throw new EquivalencePathError("--out y --compare identifican el mismo archivo; la referencia se sobrescribiría.");
  }
  if (paths.out && !existsSync(dirname(resolve(paths.out)))) throw new EquivalencePathError(`La carpeta de --out no existe: ${dirname(resolve(paths.out))}.`);
  let reference: Record<string, unknown> | null = null;
  if (paths.compare) {
    if (!existsSync(paths.compare)) throw new EquivalencePathError(`La referencia --compare no existe: ${paths.compare}.`);
    try {
      reference = JSON.parse(readFileSync(paths.compare, "utf8")) as Record<string, unknown>;
    } catch {
      throw new EquivalencePathError(`La referencia --compare no es JSON válido: ${paths.compare}.`);
    }
  }
  return {
    reference,
    write(snapshot: unknown) {
      if (paths.out) writeFileSync(paths.out, JSON.stringify(snapshot, null, 1));
    },
  };
}

/**
 * Lee la referencia ANTES de escribir el snapshot nuevo y rechaza que `out` y
 * `compare` identifiquen el mismo archivo: si no, el resultado pisaría la
 * referencia y la comparación daría siempre igual.
 */
export function writeSnapshotAndLoadReference(
  snapshot: Record<string, unknown>,
  paths: { out?: string; compare?: string },
): Record<string, unknown> | null {
  const io = prepareSnapshotIo(paths);
  io.write(snapshot);
  return io.reference;
}

/**
 * El ORDEN de los candidatos no es determinista ni antes ni después de NT2/NT3
 * (membresías y asignaciones se consultan sin ORDER BY): dos corridas del mismo
 * código sobre la misma base pueden diferir sólo en el orden. Se comparan como
 * multiconjunto; el contenido de cada candidato se compara completo.
 */
export function canonical(value: unknown): string {
  if (!value || typeof value !== "object") return JSON.stringify(value);
  const entry = value as { candidates?: { candidates?: unknown[] } & Record<string, unknown>; yesterdayCandidates?: unknown[] };
  const sorted = (items: unknown[] = []) => items.map((item) => JSON.stringify(item)).sort();
  return JSON.stringify({
    today: { ...entry.candidates, candidates: sorted(entry.candidates?.candidates) },
    yesterday: sorted(entry.yesterdayCandidates),
  });
}

export class EmptyEquivalenceError extends Error {}

/** Una verificación sin comparaciones (base vacía, período sin membresías) nunca es un éxito. */
export function assertCompared(comparisons: number, context: string): void {
  if (!Number.isInteger(comparisons) || comparisons <= 0) {
    throw new EmptyEquivalenceError(`NT3_EQ_EMPTY ${context}: 0 comparaciones; la verificación no cubrió ningún plan.`);
  }
}

/** Filas en orden canónico (por su JSON), sin depender del orden de la consulta. */
export function canonicalRows<T>(rows: T[]): T[] {
  return rows.map((row) => [JSON.stringify(row), row] as const).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)).map(([, row]) => row);
}

export type ExpireCoverage = {
  overLimitAtStart: number;
  autoClosed: number;
  alertOnlyFlagged: number;
  fallbackConceptClosed: number;
  secondTickAlertsCreated: number;
  secondTickClosed: number;
};

/**
 * NT4: una verificación del cierre automático sólo vale si ejercitó los caminos
 * optimizados: cierre automático, régimen de solo alerta, concepto de respaldo
 * y prevención de alertas duplicadas (el segundo tick no crea ni cierra nada).
 */
export function assertExpireCoverage(coverage: ExpireCoverage): void {
  const missing = [
    coverage.overLimitAtStart > 0 ? null : "jornadas excedidas al inicio",
    coverage.autoClosed > 0 ? null : "cierre automático",
    coverage.alertOnlyFlagged > 0 ? null : "régimen de solo alerta",
    coverage.fallbackConceptClosed > 0 ? null : "concepto de respaldo",
    coverage.alertOnlyFlagged > 0 && coverage.secondTickAlertsCreated === 0 && coverage.secondTickClosed === 0 ? null : "prevención de duplicados en el segundo tick",
  ].filter((item): item is string => item !== null);
  if (missing.length) throw new EmptyEquivalenceError(`NT4_EXPIRE_EMPTY sin cobertura de: ${missing.join(", ")}.`);
}
