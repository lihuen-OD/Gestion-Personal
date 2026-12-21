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
 * Lee la referencia ANTES de escribir el snapshot nuevo y rechaza que `out` y
 * `compare` identifiquen el mismo archivo: si no, el resultado pisaría la
 * referencia y la comparación daría siempre igual.
 */
export function writeSnapshotAndLoadReference(
  snapshot: Record<string, unknown>,
  paths: { out?: string; compare?: string },
): Record<string, unknown> | null {
  if (paths.out && paths.compare && physicalPath(paths.out) === physicalPath(paths.compare)) {
    throw new EquivalencePathError("--out y --compare identifican el mismo archivo; la referencia se sobrescribiría.");
  }
  const reference = paths.compare ? (JSON.parse(readFileSync(paths.compare, "utf8")) as Record<string, unknown>) : null;
  if (paths.out) writeFileSync(paths.out, JSON.stringify(snapshot, null, 1));
  return reference;
}
