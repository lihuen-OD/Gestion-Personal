-- Modalidad de evaluación por grupo de turnos, historia de plantillas y
-- evaluaciones diferidas (docs/decisions/SMART_ATTENDANCE_NOTIFICATIONS.md §B).
-- Aditiva. Sin filas en "ShiftGroupEvaluationMode", todos los grupos siguen en NORMAL.
BEGIN;

-- CreateEnum
CREATE TYPE "AttendanceEvaluationMode" AS ENUM ('NORMAL', 'FLEXIBLE_DIFERIDO');

-- CreateTable
CREATE TABLE "ShiftGroupEvaluationMode" (
    "id" TEXT NOT NULL,
    "shiftGroupId" TEXT NOT NULL,
    "effectiveFrom" DATE NOT NULL,
    "mode" "AttendanceEvaluationMode" NOT NULL,
    "shadow" BOOLEAN NOT NULL DEFAULT false,
    "createdByUserId" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ShiftGroupEvaluationMode_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ShiftTemplateVersion" (
    "templateId" TEXT NOT NULL,
    "validFrom" DATE NOT NULL,
    "shiftGroupId" TEXT,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "status" "RecordStatus" NOT NULL,
    "scheduleType" "ShiftScheduleType" NOT NULL,
    "startTime" TEXT,
    "endTime" TEXT,
    "crossesMidnight" BOOLEAN NOT NULL,
    "entryToleranceBeforeMinutes" INTEGER NOT NULL,
    "entryToleranceAfterMinutes" INTEGER NOT NULL,
    "exitToleranceBeforeMinutes" INTEGER NOT NULL,
    "exitToleranceAfterMinutes" INTEGER NOT NULL,
    "absoluteOpenShiftLimitMinutes" INTEGER NOT NULL,

    CONSTRAINT "ShiftTemplateVersion_pkey" PRIMARY KEY ("templateId","validFrom")
);

-- CreateTable
CREATE TABLE "FlexibleShiftEvaluation" (
    "id" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "shiftGroupId" TEXT NOT NULL,
    "operationalDate" DATE NOT NULL,
    "shadow" BOOLEAN NOT NULL,
    "outcome" TEXT NOT NULL,
    "scheduledShift" JSONB NOT NULL,
    "detectedShift" JSONB,
    "findings" JSONB NOT NULL,
    "sessions" JSONB NOT NULL,
    "currentFindings" JSONB,
    "thresholds" JSONB NOT NULL,
    "evaluatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FlexibleShiftEvaluation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WorkShiftAttendanceDate" (
    "workShiftId" TEXT NOT NULL,
    "operationalDate" DATE NOT NULL,
    "shiftGroupId" TEXT NOT NULL,
    "scheduledShift" JSONB NOT NULL,
    "entryAt" TIMESTAMPTZ(3) NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WorkShiftAttendanceDate_pkey" PRIMARY KEY ("workShiftId")
);

-- CreateTable
CREATE TABLE "FlexibleEvaluationRetry" (
    "id" TEXT NOT NULL,
    "operationalDate" DATE NOT NULL,
    "target" TEXT NOT NULL,
    "employeeId" TEXT,
    "shiftGroupId" TEXT,
    "shadow" BOOLEAN NOT NULL DEFAULT false,
    "status" TEXT NOT NULL DEFAULT 'PENDIENTE',
    "reason" TEXT NOT NULL,
    "attemptCount" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMPTZ(3) NOT NULL,
    "lastErrorCode" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "FlexibleEvaluationRetry_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ShiftGroupEvaluationMode_effectiveFrom_idx" ON "ShiftGroupEvaluationMode"("effectiveFrom");

-- CreateIndex
CREATE UNIQUE INDEX "ShiftGroupEvaluationMode_shiftGroupId_effectiveFrom_key" ON "ShiftGroupEvaluationMode"("shiftGroupId", "effectiveFrom");

-- CreateIndex
CREATE INDEX "ShiftTemplateVersion_shiftGroupId_validFrom_idx" ON "ShiftTemplateVersion"("shiftGroupId", "validFrom");

-- CreateIndex
CREATE INDEX "FlexibleShiftEvaluation_shiftGroupId_operationalDate_idx" ON "FlexibleShiftEvaluation"("shiftGroupId", "operationalDate");

-- CreateIndex
CREATE UNIQUE INDEX "FlexibleShiftEvaluation_employeeId_operationalDate_shadow_key" ON "FlexibleShiftEvaluation"("employeeId", "operationalDate", "shadow");

-- CreateIndex
CREATE INDEX "FlexibleEvaluationRetry_shadow_status_nextAttemptAt_idx" ON "FlexibleEvaluationRetry"("shadow", "status", "nextAttemptAt");

-- CreateIndex
CREATE INDEX "FlexibleEvaluationRetry_shiftGroupId_operationalDate_idx" ON "FlexibleEvaluationRetry"("shiftGroupId", "operationalDate");

-- CreateIndex
CREATE UNIQUE INDEX "FlexibleEvaluationRetry_operationalDate_target_shadow_key" ON "FlexibleEvaluationRetry"("operationalDate", "target", "shadow");

-- AddForeignKey
ALTER TABLE "ShiftGroupEvaluationMode" ADD CONSTRAINT "ShiftGroupEvaluationMode_shiftGroupId_fkey" FOREIGN KEY ("shiftGroupId") REFERENCES "ShiftGroup"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ShiftGroupEvaluationMode" ADD CONSTRAINT "ShiftGroupEvaluationMode_createdByUserId_fkey" FOREIGN KEY ("createdByUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FlexibleShiftEvaluation" ADD CONSTRAINT "FlexibleShiftEvaluation_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WorkShiftAttendanceDate" ADD CONSTRAINT "WorkShiftAttendanceDate_workShiftId_fkey" FOREIGN KEY ("workShiftId") REFERENCES "WorkShift"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FlexibleEvaluationRetry" ADD CONSTRAINT "FlexibleEvaluationRetry_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Historia de plantillas. Trigger (y no código de la aplicación) para que
-- ninguna vía de escritura quede sin versión. Un alta rige desde ese día
-- (Argentina); un cambio o una baja, desde el siguiente: la jornada en curso se
-- evalúa con las reglas con las que empezó.
CREATE FUNCTION "record_shift_template_version"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  today date := (now() AT TIME ZONE 'America/Argentina/Cordoba')::date;
  item "ShiftTemplate"%ROWTYPE;
  valid_from date := today + 1;
BEGIN
  IF TG_OP = 'DELETE' THEN
    item := OLD;
    item."status" := 'INACTIVO';
  ELSE
    item := NEW;
    IF TG_OP = 'INSERT' THEN
      valid_from := today;
    ELSIF (OLD."shiftGroupId", OLD."code", OLD."name", OLD."status", OLD."scheduleType", OLD."startTime", OLD."endTime", OLD."crossesMidnight", OLD."entryToleranceBeforeMinutes", OLD."entryToleranceAfterMinutes", OLD."exitToleranceBeforeMinutes", OLD."exitToleranceAfterMinutes", OLD."absoluteOpenShiftLimitMinutes")
      IS NOT DISTINCT FROM
      (NEW."shiftGroupId", NEW."code", NEW."name", NEW."status", NEW."scheduleType", NEW."startTime", NEW."endTime", NEW."crossesMidnight", NEW."entryToleranceBeforeMinutes", NEW."entryToleranceAfterMinutes", NEW."exitToleranceBeforeMinutes", NEW."exitToleranceAfterMinutes", NEW."absoluteOpenShiftLimitMinutes") THEN
      RETURN NULL;
    END IF;
  END IF;
  INSERT INTO "ShiftTemplateVersion" ("templateId", "validFrom", "shiftGroupId", "code", "name", "status", "scheduleType", "startTime", "endTime", "crossesMidnight", "entryToleranceBeforeMinutes", "entryToleranceAfterMinutes", "exitToleranceBeforeMinutes", "exitToleranceAfterMinutes", "absoluteOpenShiftLimitMinutes")
  VALUES (item."id", valid_from, item."shiftGroupId", item."code", item."name", item."status", item."scheduleType", item."startTime", item."endTime", item."crossesMidnight", item."entryToleranceBeforeMinutes", item."entryToleranceAfterMinutes", item."exitToleranceBeforeMinutes", item."exitToleranceAfterMinutes", item."absoluteOpenShiftLimitMinutes")
  ON CONFLICT ("templateId", "validFrom") DO UPDATE SET
    "shiftGroupId" = EXCLUDED."shiftGroupId",
    "code" = EXCLUDED."code",
    "name" = EXCLUDED."name",
    "status" = EXCLUDED."status",
    "scheduleType" = EXCLUDED."scheduleType",
    "startTime" = EXCLUDED."startTime",
    "endTime" = EXCLUDED."endTime",
    "crossesMidnight" = EXCLUDED."crossesMidnight",
    "entryToleranceBeforeMinutes" = EXCLUDED."entryToleranceBeforeMinutes",
    "entryToleranceAfterMinutes" = EXCLUDED."entryToleranceAfterMinutes",
    "exitToleranceBeforeMinutes" = EXCLUDED."exitToleranceBeforeMinutes",
    "exitToleranceAfterMinutes" = EXCLUDED."exitToleranceAfterMinutes",
    "absoluteOpenShiftLimitMinutes" = EXCLUDED."absoluteOpenShiftLimitMinutes";
  RETURN NULL;
END $$;

CREATE TRIGGER "ShiftTemplate_version" AFTER INSERT OR UPDATE OR DELETE ON "ShiftTemplate"
FOR EACH ROW EXECUTE FUNCTION "record_shift_template_version"();

-- Plantillas existentes: su historia conocida empieza hoy.
INSERT INTO "ShiftTemplateVersion" ("templateId", "validFrom", "shiftGroupId", "code", "name", "status", "scheduleType", "startTime", "endTime", "crossesMidnight", "entryToleranceBeforeMinutes", "entryToleranceAfterMinutes", "exitToleranceBeforeMinutes", "exitToleranceAfterMinutes", "absoluteOpenShiftLimitMinutes")
SELECT t."id", (now() AT TIME ZONE 'America/Argentina/Cordoba')::date, t."shiftGroupId", t."code", t."name", t."status", t."scheduleType", t."startTime", t."endTime", t."crossesMidnight", t."entryToleranceBeforeMinutes", t."entryToleranceAfterMinutes", t."exitToleranceBeforeMinutes", t."exitToleranceAfterMinutes", t."absoluteOpenShiftLimitMinutes"
FROM "ShiftTemplate" t;

COMMIT;
