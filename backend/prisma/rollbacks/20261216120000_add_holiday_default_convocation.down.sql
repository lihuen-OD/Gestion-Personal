-- Revertir primero el código que lee la política y escribe exclusiones.
-- Se rechaza si hay exclusiones guardadas: sin ellas cambiaría quién debía
-- trabajar esos feriados.
BEGIN;

LOCK TABLE "HolidayWorkAssignment", "HolidayConvocationPolicy" IN ACCESS EXCLUSIVE MODE;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "HolidayWorkAssignment" WHERE "status" = 'EXCLUIDA') THEN
    RAISE EXCEPTION 'Hay exclusiones de feriado guardadas. Se conserva el esquema.';
  END IF;
  IF EXISTS (
    SELECT 1 FROM "HolidayConvocationPolicy"
    WHERE "convokedByDefault" AND "effectiveFrom" <= (CURRENT_TIMESTAMP AT TIME ZONE 'America/Argentina/Cordoba')::date
  ) THEN
    RAISE EXCEPTION 'La convocatoria por defecto ya está vigente. Se conserva el esquema.';
  END IF;
END $$;

DROP TABLE "HolidayConvocationPolicy";

ALTER TYPE "HolidayWorkAssignmentStatus" RENAME TO "HolidayWorkAssignmentStatus_old";
CREATE TYPE "HolidayWorkAssignmentStatus" AS ENUM ('ACTIVA', 'CANCELADA');
ALTER TABLE "HolidayWorkAssignment" ALTER COLUMN "status" DROP DEFAULT;
ALTER TABLE "HolidayWorkAssignment" ALTER COLUMN "status" TYPE "HolidayWorkAssignmentStatus" USING ("status"::text::"HolidayWorkAssignmentStatus");
ALTER TABLE "HolidayWorkAssignment" ALTER COLUMN "status" SET DEFAULT 'ACTIVA';
DROP TYPE "HolidayWorkAssignmentStatus_old";

DELETE FROM "_prisma_migrations"
WHERE migration_name = '20261216120000_add_holiday_default_convocation';

COMMIT;
