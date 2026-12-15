-- Revertir primero el código que escribe o lee CONTINUATION.
-- PostgreSQL no permite quitar un valor de un enum: se recrea el tipo.
BEGIN;

LOCK TABLE "ShiftRotationDay", "ShiftRotationBlock" IN ACCESS EXCLUSIVE MODE;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "ShiftRotationDay" WHERE "kind"::text = 'CONTINUATION') THEN
    RAISE EXCEPTION 'Hay días de continuación guardados. Se conserva el valor CONTINUATION.';
  END IF;
END $$;

ALTER TABLE "ShiftRotationBlock" DROP CONSTRAINT "ShiftRotationBlock_dayId_dayKind_fkey";
ALTER TABLE "ShiftRotationBlock" DROP CONSTRAINT "ShiftRotationBlock_day_kind_check";
ALTER TABLE "ShiftRotationBlock" ALTER COLUMN "dayKind" DROP DEFAULT;
DROP INDEX "ShiftRotationDay_id_kind_key";

ALTER TYPE "ShiftRotationCellKind" RENAME TO "ShiftRotationCellKind_old";
CREATE TYPE "ShiftRotationCellKind" AS ENUM ('SHIFT', 'REST');
ALTER TABLE "ShiftRotationDay" ALTER COLUMN "kind" TYPE "ShiftRotationCellKind" USING "kind"::text::"ShiftRotationCellKind";
ALTER TABLE "ShiftRotationBlock" ALTER COLUMN "dayKind" TYPE "ShiftRotationCellKind" USING "dayKind"::text::"ShiftRotationCellKind";
DROP TYPE "ShiftRotationCellKind_old";

ALTER TABLE "ShiftRotationBlock" ALTER COLUMN "dayKind" SET DEFAULT 'SHIFT';
CREATE UNIQUE INDEX "ShiftRotationDay_id_kind_key" ON "ShiftRotationDay"("id", "kind");
ALTER TABLE "ShiftRotationBlock" ADD CONSTRAINT "ShiftRotationBlock_day_kind_check" CHECK ("dayKind" = 'SHIFT');
ALTER TABLE "ShiftRotationBlock" ADD CONSTRAINT "ShiftRotationBlock_dayId_dayKind_fkey" FOREIGN KEY ("dayId", "dayKind") REFERENCES "ShiftRotationDay"("id", "kind") ON DELETE CASCADE ON UPDATE RESTRICT;

DELETE FROM "_prisma_migrations"
WHERE migration_name = '20261215180000_add_rotation_continuation_day';

COMMIT;
