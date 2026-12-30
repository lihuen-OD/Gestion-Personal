import type { MonthlyClosureStatus, Prisma } from "@prisma/client";
import { prisma, type PrismaTransactionClient } from "../../shared/prisma/client";
import { periodNoveltyCoverageDaysForExport } from "../novelties/noveltyCoverageAccounting";

export type FinnegansExportNovelty = Awaited<ReturnType<typeof finnegansExportRepository.findExportableNovelties>>[number];

/**
 * FN6 (FINNEGANS_NOVELTIES_INTEGRATION_PLAN.md §24): máximo de novedades
 * candidatas que procesa una exportación. El repositorio pide una más para que
 * el servicio pueda rechazar el exceso: el conjunto nunca se recorta en silencio.
 */
export const FINNEGANS_EXPORT_CANDIDATE_LIMIT = 10_000;

/** Cierre de un legajo para la exportación: `snapshot` trae sólo la configuración de Finnegans congelada (FN6). */
export type FinnegansExportClosure = { employeeId: string; status: MonthlyClosureStatus; snapshot: Prisma.JsonValue | null };

function periodRange(period: string) {
  const [yearPart, monthPart] = period.split("-");
  const year = Number(yearPart);
  const month = Number(monthPart);
  const from = new Date(Date.UTC(year, month - 1, 1, 0, 0, 0, 0));
  const to = new Date(Date.UTC(year, month, 0, 23, 59, 59, 999));
  return { from, to };
}

// Etapa 15L.3A §3/§5: candidata = Novelty APROBADO de un NoveltyType ACTIVO
// con exportsToFinnegans=true. A propósito ya NO filtra por vínculo
// Finnegans activo (antes: `finnegansLinks: { some: { status: "ACTIVO" } }`)
// — la ausencia de un vínculo activo pasa a ser un blocker de readiness
// (MISSING_LINK, ver finnegansExport.readiness.ts), no un motivo para que
// la fila desaparezca en silencio de la preview (antes:
// `.filter((row) => row.Novedad)` en el service, retirado en esa etapa).
//
// Etapa 15L.3B.1 (docs/decisions/FINNEGANS_EXPORT_MONTHLY_OWNERSHIP_15L3B.md):
// el período dueño de una novedad es EXCLUSIVAMENTE el mes de `fromDate` —
// `toDate` ya no participa en la selección. Antes, un filtro de
// solapamiento (`fromDate <= finMes AND (toDate IS NULL OR toDate >=
// inicioMes)`) podía hacer que una novedad cross-month (30/01→02/02)
// apareciera como candidata tanto en enero como en febrero, y que una
// novedad open-ended (toDate=null) reapareciera indefinidamente en todos
// los meses posteriores a fromDate — ambos casos, confirmados y auditados
// en 15L.3B (no implementada), quedan resueltos acá: `fromDate` dentro de
// `[range.from, range.to]` es la única condición de pertenencia mensual.
// `toDate` sigue siendo el dato real de vigencia/"Fecha hasta" exportada
// (finnegansExport.service.ts, sin cambios) y lo que usa la grilla horaria
// para mostrar la novedad en pantalla (`novelties.dateRange.ts`, módulo
// distinto, no tocado) — sólo deja de decidir en qué período Finnegans se
// exporta.
//
// Etapa 9 de cobertura (docs/decisions/NOVELTY_COVERAGE_ENGINE.md §16): una
// novedad CON cobertura (coverageMode distinto de NONE) se exporta por mes:
// además de las que empiezan en el período, entran las que empezaron antes y
// siguen dentro de él (decisión del usuario, 2026-11-16). Las novedades sin
// cobertura conservan la regla de fromDate.
//
// §16.2: que el tipo exporte, esté activo y tenga cobertura se decide en el
// servicio con la configuración congelada en el cierre (o la vigente, si el
// cierre no la tiene), así que acá sólo se filtra por novedad: APROBADA y con
// fecha desde en el mes, o un rango que empezó antes y llega al mes.
//
// FN6: `noveltyIds` limita las candidatas a una selección (revisión y
// exportación); las reglas de pertenencia al período no cambian.
export interface ExportableNoveltiesFilter {
  employeeId?: string;
  noveltyIds?: readonly string[];
}

function buildWhere(period: string, filter: ExportableNoveltiesFilter): Prisma.NoveltyWhereInput {
  const range = periodRange(period);
  return {
    ...(filter.employeeId ? { employeeId: filter.employeeId } : {}),
    ...(filter.noveltyIds ? { id: { in: [...filter.noveltyIds] } } : {}),
    status: "APROBADO",
    OR: [
      { fromDate: { gte: range.from, lte: range.to } },
      { fromDate: { lt: range.from }, toDate: { gte: range.from } },
    ],
  };
}

export const finnegansExportRepository = {
  // FN3 §14: `db` permite releer dentro de la transacción de la exportación.
  findExportableNovelties(period: string, filter: ExportableNoveltiesFilter = {}, db: Pick<PrismaTransactionClient, "novelty"> = prisma) {
    return db.novelty.findMany({
      where: buildWhere(period, filter),
      include: {
        employee: { select: { id: true, legajo: true, legajoFinnegans: true, firstName: true, lastName: true, costCenter: { select: { code: true } } } },
        noveltyType: true,
      },
      orderBy: [{ fromDate: "asc" }, { employee: { legajo: "asc" } }],
      take: FINNEGANS_EXPORT_CANDIDATE_LIMIT + 1,
    });
  },

  // Etapa 15L.3A §18/§21: mismo criterio de consulta que
  // `timeEntriesRepository.findClosuresForExport` (Etapa 15E.2) — se
  // reimplementa acá (no se importa desde time-entries) para no acoplar la
  // exportación Finnegans al exportador de horas; la política de qué estado
  // cuenta como "aprobado" sí se comparte vía
  // `shared/monthlyClosure/closureLock.ts`.
  /** Estado contable diario de la cobertura del período, por novedad (en lote). */
  findCoverageDaysForExport(period: string, employeeIds: string[], db: PrismaTransactionClient = prisma) {
    return periodNoveltyCoverageDaysForExport(period, employeeIds, db);
  },

  // FN6, D16 + Network Transfer: sólo los cierres CERRADO aportan configuración
  // congelada, y de su snapshot sólo se lee `finnegans` (el resto del cierre
  // nunca viaja). La forma `{ finnegans }` es la que lee frozenFinnegansConfigOf.
  findClosuresForExport(employeeIds: string[], period: string, db: Pick<PrismaTransactionClient, "$queryRaw"> = prisma): Promise<FinnegansExportClosure[]> {
    if (!employeeIds.length) return Promise.resolve([]);
    return db.$queryRaw<FinnegansExportClosure[]>`
      SELECT "employeeId", status,
        CASE WHEN status = 'CERRADO' AND snapshot ? 'finnegans' THEN jsonb_build_object('finnegans', snapshot -> 'finnegans') END AS snapshot
      FROM "MonthlyTimeClosure"
      WHERE period = ${period} AND "employeeId" = ANY(${employeeIds}::text[])`;
  },
  /**
   * FN6: bloquea (`FOR SHARE`, en orden de id) las novedades seleccionadas y,
   * después, sus tipos. Hasta el commit de la exportación ninguna puede
   * editarse, aprobarse, rechazarse ni eliminarse, ni puede cambiar la
   * configuración de sus tipos: lo que se relee es lo que se guarda. Se toma
   * después de los locks de cierre, igual que los escritores de novedades
   * (cierre compartido → fila de la novedad).
   */
  async lockSelectedNovelties(tx: Pick<PrismaTransactionClient, "$queryRaw">, noveltyIds: readonly string[]) {
    const ids = [...new Set(noveltyIds)].sort();
    if (!ids.length) return;
    const locked = await tx.$queryRaw<Array<{ noveltyTypeId: string }>>`
      SELECT "noveltyTypeId" FROM "Novelty" WHERE id = ANY(${ids}::text[]) ORDER BY id FOR SHARE`;
    const typeIds = [...new Set(locked.map((row) => row.noveltyTypeId))].sort();
    if (!typeIds.length) return;
    await tx.$queryRaw`SELECT id FROM "NoveltyType" WHERE id = ANY(${typeIds}::text[]) ORDER BY id FOR SHARE`;
  },

  /**
   * FN3 §14 / FN6-3: rol y estado actuales del usuario que exporta (null si ya
   * no existe). Con `lock`, `FOR SHARE` dentro de la transacción del lote: un
   * cambio de rol o estado (el módulo de usuarios lo hace con `FOR UPDATE`)
   * espera al commit. Sin `lock`, lectura simple antes de devolver un lote ya
   * guardado.
   */
  async findUserAccess(userId: string, options: { lock?: boolean } = {}, db: Pick<PrismaTransactionClient, "$queryRaw"> = prisma): Promise<{ role: string; status: string } | null> {
    const [user] = options.lock
      ? await db.$queryRaw<Array<{ role: string; status: string }>>`SELECT role::text AS role, status::text AS status FROM "User" WHERE id = ${userId} FOR SHARE`
      : await db.$queryRaw<Array<{ role: string; status: string }>>`SELECT role::text AS role, status::text AS status FROM "User" WHERE id = ${userId}`;
    return user ?? null;
  },

  /** FN6: estado actual de novedades exportadas que ya no son candidatas (rechazadas, devueltas, etc.). */
  findNoveltyStatuses(ids: string[]) {
    if (!ids.length) return Promise.resolve([]);
    return prisma.novelty.findMany({ where: { id: { in: ids } }, select: { id: true, status: true } });
  },
};
