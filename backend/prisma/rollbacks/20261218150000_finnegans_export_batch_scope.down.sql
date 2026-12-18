-- Reversión de 20261218150000_finnegans_export_batch_scope (FN3, D14,
-- docs/plans/FINNEGANS_NOVELTIES_INTEGRATION_PLAN.md §18).
-- Una sola transacción, con la tabla bloqueada antes de comprobar nada.
--
-- Aborta sin cambios si algún lote guarda un alcance (exportación filtrada por
-- legajo): quitar la columna lo convertiría en "todo el período" y una key
-- reutilizada con otro alcance volvería a recibir ese lote. Antes, volver al
-- código anterior a D14 y decidir esos lotes por un procedimiento autorizado.
--
-- Revertir esta migración ANTES que 20261218120000_finnegans_import_format.
-- Borra la fila de `_prisma_migrations` (patrón de 20261124120000) para que
-- `prisma migrate status` la muestre pendiente.
BEGIN;

LOCK TABLE "FinnegansExportBatch" IN ACCESS EXCLUSIVE MODE;

DO $$
DECLARE
  scoped integer;
BEGIN
  SELECT count(*) INTO scoped FROM "FinnegansExportBatch" WHERE "scopeEmployeeId" IS NOT NULL;
  IF scoped > 0 THEN
    RAISE EXCEPTION 'Rollback abortado: % exportación(es) guardan un alcance por legajo.', scoped;
  END IF;
END $$;

ALTER TABLE "FinnegansExportBatch" DROP COLUMN "scopeEmployeeId";

DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261218150000_finnegans_export_batch_scope';

COMMIT;
