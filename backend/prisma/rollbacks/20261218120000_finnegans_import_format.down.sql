-- Reversión de 20261218120000_finnegans_import_format (FN2,
-- docs/plans/FINNEGANS_NOVELTIES_INTEGRATION_PLAN.md §11).
-- Una sola transacción, con las tablas bloqueadas antes de comprobar nada.
--
-- Aborta sin cambios si algún dato ya usa lo nuevo: un tipo con FIXED_ZERO,
-- estrategia de período o descripción habilitada (configuración de RRHH), o
-- un batch FINNEGANS_IMPORT_V1 / XLS (historial de exportaciones, nunca se
-- borra para poder revertir). Antes, volver al código anterior a FN y decidir
-- esos datos por un procedimiento autorizado.
--
-- PostgreSQL no permite quitar valores de un enum: se recrean los tipos con
-- los valores previos. Borra la fila de `_prisma_migrations` (patrón de
-- 20261124120000) para que `prisma migrate status` la muestre pendiente.
BEGIN;

LOCK TABLE "NoveltyType", "FinnegansExportBatch", "FinnegansExportBatchItem" IN ACCESS EXCLUSIVE MODE;

DO $$
DECLARE
  types_in_use integer;
  batches_in_use integer;
BEGIN
  SELECT count(*) INTO types_in_use FROM "NoveltyType"
    WHERE "finnegansValueUnit"::text = 'FIXED_ZERO' OR "finnegansPeriodStrategy" IS NOT NULL OR "finnegansIncludeDescription";
  SELECT count(*) INTO batches_in_use FROM "FinnegansExportBatch"
    WHERE "format"::text = 'XLS' OR "layout" <> 'LEGACY_V1' OR "applicationDate" IS NOT NULL;
  IF types_in_use > 0 OR batches_in_use > 0 THEN
    RAISE EXCEPTION 'Rollback abortado: % tipo(s) de novedad y % exportación(es) usan el formato Finnegans nuevo.', types_in_use, batches_in_use;
  END IF;
  IF EXISTS (SELECT 1 FROM "FinnegansExportBatchItem" WHERE "additionalData" <> '' OR "description" <> '') THEN
    RAISE EXCEPTION 'Rollback abortado: hay filas exportadas con dato adicional o descripción.';
  END IF;
END $$;

ALTER TABLE "FinnegansExportBatch" DROP CONSTRAINT "FinnegansExportBatch_layout_application_date_check";
ALTER TABLE "FinnegansExportBatchItem" DROP COLUMN "additionalData", DROP COLUMN "description";
ALTER TABLE "FinnegansExportBatch" DROP COLUMN "applicationDate", DROP COLUMN "layout";
ALTER TABLE "NoveltyType" DROP COLUMN "finnegansIncludeDescription", DROP COLUMN "finnegansPeriodStrategy";
DROP TYPE "FinnegansPeriodStrategy";
DROP TYPE "FinnegansExportLayout";

ALTER TYPE "FinnegansExportFormat" RENAME TO "FinnegansExportFormat_fn2_old";
CREATE TYPE "FinnegansExportFormat" AS ENUM ('XLSX', 'CSV');
ALTER TABLE "FinnegansExportBatch" ALTER COLUMN "format" TYPE "FinnegansExportFormat" USING ("format"::text::"FinnegansExportFormat");
DROP TYPE "FinnegansExportFormat_fn2_old";

ALTER TYPE "FinnegansValueUnit" RENAME TO "FinnegansValueUnit_fn2_old";
CREATE TYPE "FinnegansValueUnit" AS ENUM ('HOURS', 'DAYS', 'UNIT');
ALTER TABLE "NoveltyType" ALTER COLUMN "finnegansValueUnit" TYPE "FinnegansValueUnit" USING ("finnegansValueUnit"::text::"FinnegansValueUnit");
DROP TYPE "FinnegansValueUnit_fn2_old";

DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261218120000_finnegans_import_format';

COMMIT;
