/**
 * Transición de la cobertura de novedades al modelo de convocatoria por
 * defecto (docs/decisions/HOLIDAY_DEFAULT_CONVOCATION.md §6). Las novedades
 * cargadas antes de migrar sobre feriados posteriores al corte quedaron
 * calculadas con la regla anterior; esto las recalcula con el motor vigente.
 *
 * Sólo toca los días de feriado con convocatoria por defecto: nunca una fecha
 * anterior al corte, un feriado que conserva la convocatoria expresa ni un
 * período protegido (modo SKIP). Idempotente: se escribe por diferencia. Una
 * transacción por feriado; el dry-run hace el mismo cálculo y la revierte.
 */
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { argentinaCalendarDate, calendarDateKey, formatArgentinaDate } from "../../shared/datetime/argentinaTime";
import { employeePeriodKey } from "../../shared/monthlyClosure/closurePeriodGuard";
import { prisma } from "../../shared/prisma/client";
import { loadDefaultConvocationDates } from "../shifts/holidayConvocationPolicy";
import { workforceService } from "../workforce-management/workforce.service";
import { auditNoveltyCoverageRecalculationWithin, recalculateNoveltyCoverage, type NoveltyCoverageRecalculation } from "./noveltyCoverageRecalculation";

const DAY_MS = 86_400_000;
const RANGE_DAYS = 365;
const TRANSACTION_OPTIONS = { timeout: 120_000, maxWait: 10_000 };

class DryRunRollback extends Error {
  constructor(public readonly result: NoveltyCoverageRecalculation) {
    super("dry-run");
  }
}

/** Feriados con convocatoria por defecto que alcanza alguna novedad ya cargada. */
export async function findTransitionHolidays(): Promise<string[]> {
  const policies = await prisma.holidayConvocationPolicy.findMany({ where: { convokedByDefault: true }, orderBy: { effectiveFrom: "asc" }, take: 1 });
  const cutover = policies[0]?.effectiveFrom;
  if (!cutover) return [];
  const last = await prisma.novelty.aggregate({ where: { status: { not: "RECHAZADO" } }, _max: { fromDate: true, toDate: true } });
  const end = Math.max(last._max.fromDate?.getTime() ?? 0, last._max.toDate?.getTime() ?? 0);
  const holidays: string[] = [];
  for (let start = cutover.getTime(); start <= end; start += RANGE_DAYS * DAY_MS) {
    const days = await workforceService.holidayDatesInRange(new Date(start), new Date(Math.min(end, start + (RANGE_DAYS - 1) * DAY_MS)));
    const keys = days.map((item) => (typeof item.date === "string" ? item.date.slice(0, 10) : calendarDateKey(item.date as Date)));
    holidays.push(...(await loadDefaultConvocationDates(prisma, keys)));
  }
  return holidays.sort();
}

/** Filas actuales de cobertura de esos feriados (respaldo previo a escribir). */
export function readTransitionCoverage(dateKeys: string[]) {
  return prisma.noveltyDayCoverage.findMany({ where: { date: { in: dateKeys.map(argentinaCalendarDate) } }, orderBy: [{ date: "asc" }, { id: "asc" }] });
}

export type TransitionReport = {
  mode: "apply" | "dry-run";
  holidays: Array<{ date: string; novelties: number; changedDays: number; pendingReviewDays: number; droppedResolutions: number; protectedPeriodsSkipped: string[]; rebuiltClosures: number }>;
  failures: Array<{ date: string; error: string }>;
};

export async function reconcileHolidayDefaultCoverage(dateKeys: string[], apply: boolean): Promise<TransitionReport> {
  const report: TransitionReport = { mode: apply ? "apply" : "dry-run", holidays: [], failures: [] };
  for (const dateKey of dateKeys) {
    const date = argentinaCalendarDate(dateKey);
    try {
      const result = await prisma.$transaction(async (tx) => {
        // Un escritor activo hace fallar este feriado (se informa y se reintenta), nunca lo deja esperando sin límite.
        await tx.$executeRaw`SELECT set_config('lock_timeout', '10s', true)`;
        const changed = await recalculateNoveltyCoverage(tx, { from: date, to: date }, { source: "HOLIDAY_WORK_ASSIGNMENT_CHANGED", label: `convocatoria por defecto del feriado del ${formatArgentinaDate(dateKey)}` });
        if (!apply) throw new DryRunRollback(changed);
        if (changed.changedDays) await auditNoveltyCoverageRecalculationWithin(tx, changed, undefined);
        return changed;
      }, TRANSACTION_OPTIONS).catch((error: unknown) => {
        if (error instanceof DryRunRollback) return error.result;
        throw error;
      });
      report.holidays.push({
        date: dateKey,
        novelties: result.novelties,
        changedDays: result.changedDays,
        pendingReviewDays: result.pendingReviewDays,
        droppedResolutions: result.droppedResolutions.length,
        protectedPeriodsSkipped: result.protectedPeriods.map(employeePeriodKey),
        rebuiltClosures: result.rebuiltClosures.length,
      });
    } catch (error) {
      report.failures.push({ date: dateKey, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return report;
}

/**
 * Ruta real donde escribir el respaldo (contiene datos de personas): archivo
 * nuevo, en un directorio existente fuera de `projectRoot` y de cualquier árbol
 * de Git (otro worktree incluido). Resuelve rutas relativas y enlaces
 * simbólicos; hay que escribir en la ruta devuelta, no en la recibida.
 */
export function resolveBackupPath(backup: string, projectRoot: string): string {
  const requested = resolve(backup);
  if (lstatSync(requested, { throwIfNoEntry: false })) throw new Error("El archivo de backup ya existe: indicá uno nuevo.");
  let directory: string;
  try {
    directory = realpathSync.native(dirname(requested));
  } catch {
    throw new Error("El directorio del backup no existe: crealo fuera del repositorio.");
  }
  const root = realpathSync.native(projectRoot);
  for (let current = directory; ; current = dirname(current)) {
    if (current === root || existsSync(join(current, ".git"))) throw new Error("El backup contiene datos de personas: guardalo fuera del repositorio.");
    if (current === dirname(current)) break;
  }
  return join(directory, basename(requested));
}

/**
 * Destino explícito: una base que no es local exige `--target=<host>/<base>`
 * idéntico a DATABASE_URL, también para el dry-run (toma locks mientras calcula).
 */
export function assertTransitionTarget(databaseUrl: string | undefined, target: string | undefined) {
  if (!databaseUrl) throw new Error("DATABASE_URL es obligatoria.");
  const { hostname, pathname } = new URL(databaseUrl);
  const actual = `${hostname}${pathname}`;
  const isLocal = ["localhost", "127.0.0.1", "::1", "[::1]"].includes(hostname);
  if (target === undefined ? !isLocal : target !== actual) throw new Error(`Destino sin confirmar: indicá --target=${actual} si es la base correcta.`);
  return actual;
}
