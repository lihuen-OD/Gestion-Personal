-- MANUAL_BREAKDOWN_PRECEDENCE.md: punto de corte de las correcciones manuales.
-- Aditiva y compatible con despliegue progresivo: no borra ni reescribe nada.
-- * TimeEntry.accumulationTrackedAt: nullable, sin default (ADD COLUMN sin
--   reescritura de la tabla). Las filas existentes quedan en NULL = anteriores
--   a la regla (ver estrategia histórica en el ADR); no hay backfill.
-- * ManualHoursCorrection / ManualHoursCorrectionShift: tablas nuevas, vacías.

-- AlterTable
ALTER TABLE "TimeEntry" ADD COLUMN     "accumulationTrackedAt" TIMESTAMPTZ(3);

-- CreateTable
CREATE TABLE "ManualHoursCorrection" (
    "id" TEXT NOT NULL,
    "timeEntryId" TEXT,
    "breakdownId" TEXT,
    "baselineMinutes" INTEGER,
    "correctedAt" TIMESTAMPTZ(3) NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ManualHoursCorrection_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ManualHoursCorrectionShift" (
    "correctionId" TEXT NOT NULL,
    "workShiftId" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ManualHoursCorrectionShift_pkey" PRIMARY KEY ("correctionId","workShiftId")
);

-- CreateIndex
CREATE UNIQUE INDEX "ManualHoursCorrection_timeEntryId_key" ON "ManualHoursCorrection"("timeEntryId");

-- CreateIndex
CREATE UNIQUE INDEX "ManualHoursCorrection_breakdownId_key" ON "ManualHoursCorrection"("breakdownId");

-- CreateIndex
CREATE INDEX "ManualHoursCorrectionShift_workShiftId_idx" ON "ManualHoursCorrectionShift"("workShiftId");

-- AddForeignKey
ALTER TABLE "ManualHoursCorrection" ADD CONSTRAINT "ManualHoursCorrection_timeEntryId_fkey" FOREIGN KEY ("timeEntryId") REFERENCES "TimeEntry"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ManualHoursCorrection" ADD CONSTRAINT "ManualHoursCorrection_breakdownId_fkey" FOREIGN KEY ("breakdownId") REFERENCES "HourConceptBreakdown"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ManualHoursCorrectionShift" ADD CONSTRAINT "ManualHoursCorrectionShift_correctionId_fkey" FOREIGN KEY ("correctionId") REFERENCES "ManualHoursCorrection"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ManualHoursCorrectionShift" ADD CONSTRAINT "ManualHoursCorrectionShift_workShiftId_fkey" FOREIGN KEY ("workShiftId") REFERENCES "WorkShift"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Una corrección pertenece a exactamente una fila: Horas base (con su valor
-- de corte) o concepto adicional (el valor vive en la fila MANUAL).
ALTER TABLE "ManualHoursCorrection" ADD CONSTRAINT "ManualHoursCorrection_target_check" CHECK (
  ("timeEntryId" IS NOT NULL AND "breakdownId" IS NULL AND "baselineMinutes" IS NOT NULL AND "baselineMinutes" >= 0)
  OR ("timeEntryId" IS NULL AND "breakdownId" IS NOT NULL AND "baselineMinutes" IS NULL)
);
