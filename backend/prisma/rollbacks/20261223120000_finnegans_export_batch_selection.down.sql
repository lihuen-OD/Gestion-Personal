-- Reversión de 20261223120000_finnegans_export_batch_selection (FN6, D20,
-- docs/plans/FINNEGANS_NOVELTIES_INTEGRATION_PLAN.md §24).
-- Una sola transacción, con la tabla bloqueada antes de comprobar nada.
--
-- Aborta sin cambios si algún lote guarda una selección: quitar la columna lo
-- convertiría en una exportación de "todo el período" y una key reutilizada con
-- otra selección volvería a recibir ese lote. Antes, volver al código anterior
-- a FN6-3 y decidir esos lotes por un procedimiento autorizado.
--
-- Orden recomendado: inverso al de aplicación (antes que
-- 20261218150000_finnegans_export_batch_scope), aunque no comparten columnas.
-- La restricción CHECK de formato cae con la columna. Borra la fila de
-- `_prisma_migrations` (patrón de 20261124120000) para que
-- `prisma migrate status` la muestre pendiente.
BEGIN;

LOCK TABLE "FinnegansExportBatch" IN ACCESS EXCLUSIVE MODE;

DO $$
DECLARE
  selected integer;
BEGIN
  SELECT count(*) INTO selected FROM "FinnegansExportBatch" WHERE "selectionHash" IS NOT NULL;
  IF selected > 0 THEN
    RAISE EXCEPTION 'Rollback abortado: % exportación(es) guardan una selección de novedades.', selected;
  END IF;
END $$;

ALTER TABLE "FinnegansExportBatch" DROP COLUMN "selectionHash";

DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261223120000_finnegans_export_batch_selection';

COMMIT;
