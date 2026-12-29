-- Reversión de 20261229130100_flexible_shift_evaluation
-- (docs/decisions/SMART_ATTENDANCE_NOTIFICATIONS.md §B).
--
-- Aborta sin cambios si algún grupo tuvo una modalidad o hay evaluaciones: es
-- historia de jornadas ya interpretadas. Los valores de enum de
-- 20261229130000 quedan (PostgreSQL no permite quitarlos y no molestan).
BEGIN;

LOCK TABLE "ShiftTemplate", "ShiftGroupEvaluationMode", "FlexibleShiftEvaluation" IN ACCESS EXCLUSIVE MODE;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "ShiftGroupEvaluationMode") OR EXISTS (SELECT 1 FROM "FlexibleShiftEvaluation") THEN
    RAISE EXCEPTION 'Rollback abortado: hay modalidades de grupo o evaluaciones registradas.';
  END IF;
END $$;

DROP TRIGGER "ShiftTemplate_version" ON "ShiftTemplate";
DROP FUNCTION "record_shift_template_version"();
DROP TABLE "FlexibleShiftEvaluation";
DROP TABLE "ShiftTemplateVersion";
DROP TABLE "ShiftGroupEvaluationMode";
DROP TYPE "AttendanceEvaluationMode";

DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261229130100_flexible_shift_evaluation';

COMMIT;
