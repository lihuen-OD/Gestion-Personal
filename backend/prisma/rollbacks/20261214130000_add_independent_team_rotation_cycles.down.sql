-- Revertir primero el código que usa crewCycleWeeks y detener sus escrituras.
BEGIN;

LOCK TABLE "ShiftRotationVersion" IN ACCESS EXCLUSIVE MODE;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "ShiftRotationVersion" WHERE "crewCycleWeeks" IS NOT NULL) THEN
    RAISE EXCEPTION 'Hay ciclos por equipo guardados. Se conserva la columna crewCycleWeeks.';
  END IF;
END $$;

ALTER TABLE "ShiftRotationVersion" DROP COLUMN "crewCycleWeeks";
DELETE FROM "_prisma_migrations"
WHERE migration_name = '20261214130000_add_independent_team_rotation_cycles';

COMMIT;
