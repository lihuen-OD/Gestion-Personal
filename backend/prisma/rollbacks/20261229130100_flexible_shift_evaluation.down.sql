-- Reversión de 20261229130100_flexible_shift_evaluation
-- (docs/decisions/SMART_ATTENDANCE_NOTIFICATIONS.md §B).
--
-- NO es una reversión general: sólo procede si no se pierde información. Aborta
-- sin cambios si:
--   1. algún grupo tuvo una modalidad o hay evaluaciones (jornadas ya
--      interpretadas), o
--   2. "ShiftTemplateVersion" guarda algo que "ShiftTemplate" no permite
--      reconstruir: un turno que cambió, se desactivó o se eliminó desde que se
--      aplicó la migración.
-- En esos casos no hay reversión segura de esquema: las tablas son aditivas y se
-- revierte SÓLO el código. Los valores de enum de 20261229130000 quedan
-- (PostgreSQL no permite quitarlos). Si ya hay alertas con ellos, el código
-- anterior necesita conocerlos: ver §B.7 antes de volver atrás.
BEGIN;

LOCK TABLE "ShiftTemplate", "ShiftTemplateVersion", "ShiftGroupEvaluationMode", "FlexibleShiftEvaluation", "WorkShiftAttendanceDate", "FlexibleEvaluationRetry" IN ACCESS EXCLUSIVE MODE;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "ShiftGroupEvaluationMode") OR EXISTS (SELECT 1 FROM "FlexibleShiftEvaluation") OR EXISTS (SELECT 1 FROM "FlexibleEvaluationRetry") OR EXISTS (SELECT 1 FROM "WorkShiftAttendanceDate") THEN
    RAISE EXCEPTION 'Rollback abortado: hay modalidades de grupo o evaluaciones registradas.';
  END IF;
  -- Reconstruible = una única versión por turno, igual al turno actual.
  IF EXISTS (
    SELECT 1 FROM "ShiftTemplateVersion" v
    LEFT JOIN "ShiftTemplate" t ON t."id" = v."templateId"
    WHERE t."id" IS NULL
      OR (v."shiftGroupId", v."code", v."name", v."status", v."scheduleType", v."startTime", v."endTime", v."crossesMidnight", v."entryToleranceBeforeMinutes", v."entryToleranceAfterMinutes", v."exitToleranceBeforeMinutes", v."exitToleranceAfterMinutes", v."absoluteOpenShiftLimitMinutes") IS DISTINCT FROM (t."shiftGroupId", t."code", t."name", t."status", t."scheduleType", t."startTime", t."endTime", t."crossesMidnight", t."entryToleranceBeforeMinutes", t."entryToleranceAfterMinutes", t."exitToleranceBeforeMinutes", t."exitToleranceAfterMinutes", t."absoluteOpenShiftLimitMinutes")
      OR EXISTS (SELECT 1 FROM "ShiftTemplateVersion" o WHERE o."templateId" = v."templateId" AND o."validFrom" <> v."validFrom")
  ) THEN
    RAISE EXCEPTION 'Rollback abortado: hay historia de turnos que no se puede reconstruir (ShiftTemplateVersion). Revertir sólo el código; las tablas son aditivas.';
  END IF;
END $$;

DROP TRIGGER "ShiftTemplate_version" ON "ShiftTemplate";
DROP FUNCTION "record_shift_template_version"();
DROP TABLE "FlexibleEvaluationRetry";
DROP TABLE "WorkShiftAttendanceDate";
DROP TABLE "FlexibleShiftEvaluation";
DROP TABLE "ShiftTemplateVersion";
DROP TABLE "ShiftGroupEvaluationMode";
DROP TYPE "AttendanceEvaluationMode";

DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261229130100_flexible_shift_evaluation';

COMMIT;
