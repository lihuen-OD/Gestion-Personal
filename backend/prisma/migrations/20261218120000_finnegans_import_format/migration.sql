-- FN2 — formato de importación de novedades de Finnegans
-- (docs/plans/FINNEGANS_NOVELTIES_INTEGRATION_PLAN.md §11).
-- Migración ADITIVA. Sin backfill: no cambia ningún dato existente, no
-- habilita exportaciones ni toca cierres o snapshots.
--   - Valores nuevos de enum: FinnegansValueUnit.FIXED_ZERO, FinnegansExportFormat.XLS.
--     No se usan en esta migración (ADD VALUE no admite usarlos en la misma transacción).
--   - NoveltyType: finnegansPeriodStrategy (NULL = comportamiento histórico) y
--     finnegansIncludeDescription (false).
--   - FinnegansExportBatch: layout (LEGACY_V1 en los batches existentes) y applicationDate (NULL).
--   - FinnegansExportBatchItem: additionalData y description ('' en las filas existentes).
-- Rollback: prisma/rollbacks/20261218120000_finnegans_import_format.down.sql
-- (aborta si algún dato ya usa la configuración o el formato nuevos).

-- CreateEnum
CREATE TYPE "FinnegansExportLayout" AS ENUM ('LEGACY_V1', 'FINNEGANS_IMPORT_V1');

-- CreateEnum
CREATE TYPE "FinnegansPeriodStrategy" AS ENUM ('START_MONTH', 'MONTHLY_SPLIT');

-- AlterEnum
ALTER TYPE "FinnegansValueUnit" ADD VALUE 'FIXED_ZERO';

-- AlterEnum
ALTER TYPE "FinnegansExportFormat" ADD VALUE 'XLS';

-- AlterTable
ALTER TABLE "NoveltyType" ADD COLUMN     "finnegansIncludeDescription" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "finnegansPeriodStrategy" "FinnegansPeriodStrategy";

-- AlterTable
ALTER TABLE "FinnegansExportBatch" ADD COLUMN     "applicationDate" DATE,
ADD COLUMN     "layout" "FinnegansExportLayout" NOT NULL DEFAULT 'LEGACY_V1';

-- AlterTable
ALTER TABLE "FinnegansExportBatchItem" ADD COLUMN     "additionalData" TEXT NOT NULL DEFAULT '',
ADD COLUMN     "description" TEXT NOT NULL DEFAULT '';

-- Un batch LEGACY_V1 nunca tiene fecha de aplicación; uno FINNEGANS_IMPORT_V1
-- siempre. La coherencia formato/layout (XLS ⇔ FINNEGANS_IMPORT_V1) la exige
-- la aplicación: el valor XLS recién agregado no puede usarse en esta transacción.
ALTER TABLE "FinnegansExportBatch" ADD CONSTRAINT "FinnegansExportBatch_layout_application_date_check"
  CHECK (("layout" = 'LEGACY_V1' AND "applicationDate" IS NULL) OR ("layout" = 'FINNEGANS_IMPORT_V1' AND "applicationDate" IS NOT NULL));
