-- FN3, D14 — alcance de la exportación Finnegans en el lote
-- (docs/plans/FINNEGANS_NOVELTIES_INTEGRATION_PLAN.md §18).
-- Migración ADITIVA. Sin backfill: los lotes existentes quedan en NULL
-- ("todo el período"; verificado en §18.2 que ningún cliente envió el filtro).
-- Rollback: prisma/rollbacks/20261218150000_finnegans_export_batch_scope.down.sql
-- (aborta si algún lote ya guarda un alcance).

-- AlterTable
ALTER TABLE "FinnegansExportBatch" ADD COLUMN     "scopeEmployeeId" TEXT;
