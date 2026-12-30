-- FN6, D20 — identidad de la selección en el lote Finnegans
-- (docs/plans/FINNEGANS_NOVELTIES_INTEGRATION_PLAN.md §24).
-- Migración ADITIVA. Sin backfill: los lotes existentes quedan en NULL
-- (exportación de todo el período o de un legajo, D14) y no cambian.
-- `selectionHash`: SHA-256 hex de los ids de novedad elegidos (FN6-3).
-- La única restricción (formato) mira sólo esta columna: revertir D14 nunca la
-- altera. Que un lote no tenga a la vez alcance (D14) y selección lo valida el
-- servicio (FN6-3).
-- Rollback: prisma/rollbacks/20261223120000_finnegans_export_batch_selection.down.sql
-- (aborta si algún lote ya guarda una selección).

-- AlterTable
ALTER TABLE "FinnegansExportBatch" ADD COLUMN     "selectionHash" TEXT;

ALTER TABLE "FinnegansExportBatch" ADD CONSTRAINT "FinnegansExportBatch_selection_hash_format_check"
  CHECK ("selectionHash" IS NULL OR "selectionHash" ~ '^[0-9a-f]{64}$');
