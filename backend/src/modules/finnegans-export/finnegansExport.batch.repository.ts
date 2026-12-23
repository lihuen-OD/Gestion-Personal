import { Prisma } from "@prisma/client";
import type { FinnegansExportFormat, FinnegansExportLayout } from "@prisma/client";
import { prisma, type PrismaTransactionClient } from "../../shared/prisma/client";

export interface CreateBatchItemInput {
  noveltyId: string | null;
  employeeId: string;
  legajo: string;
  employeeName: string;
  noveltyCode: string;
  detail: string;
  costCenter: string;
  value1: string;
  applicationDate: string;
  validFrom: string;
  validTo: string;
  /** FN3: sólo FINNEGANS_IMPORT_V1 (default "" en la base). */
  additionalData?: string;
  description?: string;
}

export interface CreateBatchInput {
  period: string;
  format: FinnegansExportFormat;
  /** FN3: LEGACY_V1 (XLSX/CSV, sin fecha) o FINNEGANS_IMPORT_V1 (XLS, con fecha; CHECK en la base). */
  layout: FinnegansExportLayout;
  applicationDate: Date | null;
  hash: string;
  reason: string | null;
  idempotencyKey: string;
  /** FN3 D14: legajo interno del filtro; null = todo el período. */
  scopeEmployeeId: string | null;
  /** FN6 (D20): `computeSelectionHash` de la selección; null en lotes anteriores. Nunca junto con `scopeEmployeeId` (lo valida el servicio). */
  selectionHash: string | null;
  createdByUserId: string | null;
  items: CreateBatchItemInput[];
}

// Etapa 15L.4 §14/§26: `previousBatch.hash` viaja siempre junto al batch
// para poder resolver `sameAsPrevious` (finnegansExport.service.ts::toBatchSummary)
// sin una consulta aparte.
const batchWithCreatedBy = {
  createdBy: { select: { name: true } },
  previousBatch: { select: { hash: true } },
} as const;

const MAX_VERSION_ATTEMPTS = 5;

/**
 * FN3 (FINNEGANS_NOVELTIES_INTEGRATION_PLAN.md §14): ganchos que corren DENTRO
 * de la transacción de cada intento. `revalidate` antes de crear (bloqueos y
 * revalidación de lo que pudo cambiar); `afterCreate` con la versión ya
 * asignada (reglas que dependen de ella y auditoría). Si cualquiera lanza, no
 * queda nada escrito.
 */
export interface CreateBatchHooks<TBatch> {
  /** FN3 §15: si devuelve filas, son las que se persisten (las releídas bajo bloqueo). */
  revalidate?: (tx: PrismaTransactionClient) => Promise<CreateBatchItemInput[] | void>;
  afterCreate?: (tx: PrismaTransactionClient, batch: TBatch) => Promise<void>;
}

function isUniqueConstraintOn(error: unknown, fields: string[]): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2002") return false;
  const target = error.meta?.target;
  const targetFields = Array.isArray(target) ? target.map(String) : typeof target === "string" ? [target] : [];
  return fields.every((field) => targetFields.some((entry) => entry.includes(field)));
}

type BatchWithCreatedBy = Prisma.FinnegansExportBatchGetPayload<{ include: typeof batchWithCreatedBy }>;

/**
 * FN6 (FINNEGANS_NOVELTIES_INTEGRATION_PLAN.md §24): última fila con la que una
 * novedad salió en un archivo generado del período, y en cuántos archivos
 * distintos del período se incluyó. Generar el archivo no implica que Finnegans
 * lo haya importado. Las filas cuya novedad se eliminó (noveltyId = null por
 * SetNull) se agrupan por legajo interno, código, detalle, vigencia y valor.
 */
export interface PeriodExportedItem {
  exportKey: string;
  noveltyId: string | null;
  employeeId: string;
  legajo: string;
  employeeName: string;
  noveltyCode: string;
  detail: string;
  costCenter: string;
  value1: string;
  validFrom: string;
  validTo: string;
  additionalData: string;
  description: string;
  batchId: string;
  version: number;
  layout: FinnegansExportLayout;
  createdAt: Date;
  createdByName: string | null;
  fileCount: number;
}

export interface PeriodExportedItemsFilter {
  employeeId?: string;
  noveltyIds?: readonly string[];
  /** Con `noveltyIds`: suma las filas de novedades eliminadas (`noveltyId` null). */
  includeUnlinked?: boolean;
  /** Sólo lotes con versión menor. */
  beforeVersion?: number;
}

export const finnegansExportBatchRepository = {
  findByIdempotencyKey(idempotencyKey: string) {
    return prisma.finnegansExportBatch.findUnique({
      where: { idempotencyKey },
      include: { ...batchWithCreatedBy, items: true },
    });
  },

  // Etapa 15L.4 §29: usado por preview para informar "última exportación"
  // sin crear nada — sólo lectura.
  findLatestForPeriod(period: string) {
    return prisma.finnegansExportBatch.findFirst({
      where: { period },
      orderBy: { version: "desc" },
      include: batchWithCreatedBy,
    });
  },

  // Etapa 15L.4 §26: listado de historial, más nueva primero.
  findManyForPeriod(period: string) {
    return prisma.finnegansExportBatch.findMany({
      where: { period },
      orderBy: { version: "desc" },
      include: batchWithCreatedBy,
    });
  },

  // Etapa 15L.4 §33: mismo listado, con items -- para que el service pueda
  // calcular el resumen de diff (agregadas/eliminadas/modificadas) de cada
  // versión contra la inmediata anterior en una sola consulta, sin N+1.
  findManyForPeriodWithItems(period: string) {
    return prisma.finnegansExportBatch.findMany({
      where: { period },
      orderBy: { version: "desc" },
      include: { ...batchWithCreatedBy, items: true },
    });
  },

  findByIdWithItems(id: string) {
    return prisma.finnegansExportBatch.findUnique({
      where: { id },
      include: { ...batchWithCreatedBy, items: true },
    });
  },

  /**
   * FN6: una fila por novedad exportada en el período (la de la versión más
   * nueva) con la cantidad de archivos que la incluyeron. Una sola consulta; el
   * período sale del lote, así que las exportaciones de otros meses no cuentan.
   * Filtros: legajo (vista previa), novedades (selección; con `includeUnlinked`,
   * también las filas de novedades eliminadas) y versión (composición de un
   * lote: sólo los anteriores).
   */
  findLatestExportsByNovelty(period: string, filter: PeriodExportedItemsFilter = {}, db: Pick<PrismaTransactionClient, "$queryRaw"> = prisma) {
    const conditions: Prisma.Sql[] = [Prisma.sql`b.period = ${period}`];
    if (filter.employeeId) conditions.push(Prisma.sql`i."employeeId" = ${filter.employeeId}`);
    if (filter.beforeVersion !== undefined) conditions.push(Prisma.sql`b.version < ${filter.beforeVersion}`);
    if (filter.noveltyIds) {
      const ids = [...filter.noveltyIds];
      conditions.push(filter.includeUnlinked ? Prisma.sql`(i."noveltyId" = ANY(${ids}::text[]) OR i."noveltyId" IS NULL)` : Prisma.sql`i."noveltyId" = ANY(${ids}::text[])`);
    }
    return db.$queryRaw<PeriodExportedItem[]>`
      WITH exported AS (
        SELECT i."noveltyId", i."employeeId", i.legajo, i."employeeName", i."noveltyCode", i.detail, i."costCenter", i.value1,
          i."validFrom", i."validTo", i."additionalData", i.description,
          b.id AS "batchId", b.version, b.layout, b."createdAt", u.name AS "createdByName",
          COALESCE(i."noveltyId", concat_ws('|', 'sin-novedad', i."employeeId", i."noveltyCode", i.detail, i."validFrom", i."validTo", i.value1)) AS "exportKey"
        FROM "FinnegansExportBatchItem" i
        JOIN "FinnegansExportBatch" b ON b.id = i."batchId"
        LEFT JOIN "User" u ON u.id = b."createdByUserId"
        WHERE ${Prisma.join(conditions, " AND ")}
      ), counts AS (
        SELECT "exportKey", COUNT(DISTINCT "batchId")::int AS "fileCount" FROM exported GROUP BY "exportKey"
      )
      SELECT DISTINCT ON (e."exportKey") e.*, c."fileCount"
      FROM exported e JOIN counts c ON c."exportKey" = e."exportKey"
      ORDER BY e."exportKey", e.version DESC`;
  },

  /**
   * FN6: serializa las exportaciones de un mismo período (advisory lock
   * EXCLUSIVO, dentro de la transacción). Sólo lo toman las exportaciones: el
   * estado de exportación releído bajo este lock no cambia hasta el commit, así
   * que dos selecciones con novedades en común nunca se generan a la vez sobre
   * el mismo estado. Selecciones sin novedades en común se generan una detrás de
   * la otra.
   */
  async lockPeriodExports(tx: Pick<PrismaTransactionClient, "$executeRaw">, period: string) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`finnegans-export:${period}`}::text, 0))`;
  },

  // Etapa 15L.4 §8/§18: crea el batch y sus items en una única transacción
  // (todo o nada). La versión se recalcula en cada intento
  // (MAX(version)+1 para el período) -- si dos requests concurrentes
  // compiten por la misma versión, `@@unique([period, version])` tira
  // P2002 y se reintenta con la versión siguiente (mismo patrón de retry-on-
  // collision que `noveltyTypesRepository::generateNextCode`, Etapa 15L.2A).
  // Un P2002 sobre `idempotencyKey` (dos requests concurrentes con la MISMA
  // key) no se reintenta con otra versión -- se devuelve el batch que la
  // request ganadora ya creó, sin duplicar.
  //
  // FN3 §14: la versión se calcula dentro de la transacción, después de
  // `revalidate`; la auditoría de creación va en `afterCreate`, en la misma
  // transacción. Así un pedido que pierde la carrera por la misma key devuelve
  // el lote ganador sin auditar ni crear nada.
  async createBatchWithItems(input: CreateBatchInput, hooks: CreateBatchHooks<BatchWithCreatedBy> = {}) {
    for (let attempt = 1; attempt <= MAX_VERSION_ATTEMPTS; attempt += 1) {
      try {
        return await prisma.$transaction(async (tx) => {
          const items = (hooks.revalidate ? await hooks.revalidate(tx) : undefined) ?? input.items;
          const last = await tx.finnegansExportBatch.findFirst({
            where: { period: input.period },
            orderBy: { version: "desc" },
            select: { id: true, version: true },
          });
          const batch = await tx.finnegansExportBatch.create({
            data: {
              period: input.period,
              version: (last?.version ?? 0) + 1,
              format: input.format,
              layout: input.layout,
              applicationDate: input.applicationDate,
              hash: input.hash,
              rowCount: items.length,
              reason: input.reason,
              idempotencyKey: input.idempotencyKey,
              scopeEmployeeId: input.scopeEmployeeId,
              selectionHash: input.selectionHash,
              createdByUserId: input.createdByUserId,
              previousBatchId: last?.id ?? null,
            },
            include: batchWithCreatedBy,
          });
          if (items.length) {
            await tx.finnegansExportBatchItem.createMany({
              data: items.map((item) => ({ ...item, batchId: batch.id })),
            });
          }
          if (hooks.afterCreate) await hooks.afterCreate(tx, batch);
          return batch;
        }, { timeout: 30_000, maxWait: 10_000 });
      } catch (error) {
        if (isUniqueConstraintOn(error, ["idempotencyKey"])) {
          const existing = await finnegansExportBatchRepository.findByIdempotencyKey(input.idempotencyKey);
          if (existing) return existing;
        }
        const isVersionCollision = isUniqueConstraintOn(error, ["period", "version"]);
        if (!isVersionCollision || attempt === MAX_VERSION_ATTEMPTS) throw error;
      }
    }
    throw new Error("finnegansExportBatchRepository.createBatchWithItems: unreachable");
  },
};
