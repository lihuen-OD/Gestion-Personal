-- Turnos sin horario fijo (docs/decisions/UNSCHEDULED_SHIFT_TEMPLATES.md).
-- Aditiva: todos los turnos existentes quedan PROGRAMADO, con su mismo horario.

-- CreateEnum
CREATE TYPE "ShiftScheduleType" AS ENUM ('PROGRAMADO', 'SIN_HORARIO_FIJO');

-- AlterTable
ALTER TABLE "ShiftTemplate" ADD COLUMN     "controlsDailyAbsence" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "scheduleType" "ShiftScheduleType" NOT NULL DEFAULT 'PROGRAMADO',
ALTER COLUMN "startTime" DROP NOT NULL,
ALTER COLUMN "endTime" DROP NOT NULL;

-- Un turno programado siempre tiene entrada y salida; uno sin horario fijo nunca
-- tiene horas, minutos esperados ni mínimo.
ALTER TABLE "ShiftTemplate" ADD CONSTRAINT "ShiftTemplate_schedule_type_check" CHECK (
  ("scheduleType" = 'PROGRAMADO' AND "startTime" IS NOT NULL AND "endTime" IS NOT NULL AND NOT "controlsDailyAbsence")
  OR
  ("scheduleType" = 'SIN_HORARIO_FIJO' AND "startTime" IS NULL AND "endTime" IS NULL AND NOT "crossesMidnight"
    AND "expectedMinutes" IS NULL AND "minimumMinutesForCompliance" IS NULL)
);
