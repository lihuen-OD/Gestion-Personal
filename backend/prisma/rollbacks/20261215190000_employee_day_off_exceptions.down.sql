-- Revertir primero el código que escribe excepciones individuales.
-- Se rechaza si ya hay excepciones nuevas: borrarlas cambiaría obligaciones,
-- alertas y la contabilidad de esos días.
BEGIN;

LOCK TABLE "EmployeeDayOff", "EmployeeDayOffBlock" IN ACCESS EXCLUSIVE MODE;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "EmployeeDayOff" WHERE "kind" = 'WORKDAY' OR NOT "excludesAutomaticHours" OR "transferId" IS NOT NULL)
     OR EXISTS (SELECT 1 FROM "EmployeeDayOffBlock") THEN
    RAISE EXCEPTION 'Hay excepciones individuales de franco guardadas. Se conserva el esquema.';
  END IF;
END $$;

DROP TABLE "EmployeeDayOffBlock";
DROP INDEX "EmployeeDayOff_transferId_idx";
DROP INDEX "EmployeeDayOff_id_kind_key";
ALTER TABLE "EmployeeDayOff" DROP CONSTRAINT "EmployeeDayOff_workday_counts_check";
ALTER TABLE "EmployeeDayOff" DROP COLUMN "transferId", DROP COLUMN "excludesAutomaticHours", DROP COLUMN "kind";
DROP TYPE "EmployeeDayOffKind";

DELETE FROM "_prisma_migrations"
WHERE migration_name = '20261215190000_employee_day_off_exceptions';

COMMIT;
