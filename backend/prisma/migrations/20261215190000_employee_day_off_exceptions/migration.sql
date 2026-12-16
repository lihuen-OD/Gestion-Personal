-- Excepciones individuales de franco (EMPLOYEE_DAY_OFF.md §20).
-- kind DAY_OFF = franco de la persona; WORKDAY = quita el Descanso de su
-- rotación ese día, con 0..N bloques (EmployeeDayOffBlock).
-- excludesAutomaticHours: las filas existentes son francos históricos y
-- conservan su contabilidad (true); las nuevas computan (default false).
BEGIN;

CREATE TYPE "EmployeeDayOffKind" AS ENUM ('DAY_OFF', 'WORKDAY');

ALTER TABLE "EmployeeDayOff"
  ADD COLUMN "kind" "EmployeeDayOffKind" NOT NULL DEFAULT 'DAY_OFF',
  ADD COLUMN "excludesAutomaticHours" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN "transferId" TEXT;
ALTER TABLE "EmployeeDayOff" ALTER COLUMN "excludesAutomaticHours" SET DEFAULT false;
-- Un WORKDAY nunca reinterpreta horas.
ALTER TABLE "EmployeeDayOff" ADD CONSTRAINT "EmployeeDayOff_workday_counts_check" CHECK ("kind" = 'DAY_OFF' OR NOT "excludesAutomaticHours");

CREATE UNIQUE INDEX "EmployeeDayOff_id_kind_key" ON "EmployeeDayOff"("id", "kind");
CREATE INDEX "EmployeeDayOff_transferId_idx" ON "EmployeeDayOff"("transferId");

CREATE TABLE "EmployeeDayOffBlock" (
    "id" TEXT NOT NULL,
    "dayOffId" TEXT NOT NULL,
    "dayOffKind" "EmployeeDayOffKind" NOT NULL DEFAULT 'WORKDAY',
    "blockIndex" INTEGER NOT NULL,
    "shiftTemplateId" TEXT NOT NULL,

    CONSTRAINT "EmployeeDayOffBlock_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "EmployeeDayOffBlock_day_kind_check" CHECK ("dayOffKind" = 'WORKDAY'),
    CONSTRAINT "EmployeeDayOffBlock_block_index_check" CHECK ("blockIndex" >= 0)
);

CREATE UNIQUE INDEX "EmployeeDayOffBlock_dayOffId_blockIndex_key" ON "EmployeeDayOffBlock"("dayOffId", "blockIndex");
CREATE INDEX "EmployeeDayOffBlock_shiftTemplateId_idx" ON "EmployeeDayOffBlock"("shiftTemplateId");

ALTER TABLE "EmployeeDayOffBlock" ADD CONSTRAINT "EmployeeDayOffBlock_dayOffId_dayOffKind_fkey" FOREIGN KEY ("dayOffId", "dayOffKind") REFERENCES "EmployeeDayOff"("id", "kind") ON DELETE CASCADE ON UPDATE RESTRICT;
ALTER TABLE "EmployeeDayOffBlock" ADD CONSTRAINT "EmployeeDayOffBlock_shiftTemplateId_fkey" FOREIGN KEY ("shiftTemplateId") REFERENCES "ShiftTemplate"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

COMMIT;
