-- Empleados que no participan de los feriados de una regla
-- (docs/decisions/HOLIDAY_DEFAULT_CONVOCATION.md §7). Aditiva: la tabla nace
-- vacía y ninguna regla, hora ni convocatoria existente cambia.
BEGIN;

CREATE TABLE "DoubleHourRuleExcludedEmployee" (
    "ruleId" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,

    CONSTRAINT "DoubleHourRuleExcludedEmployee_pkey" PRIMARY KEY ("ruleId","employeeId")
);

CREATE INDEX "DoubleHourRuleExcludedEmployee_employeeId_idx" ON "DoubleHourRuleExcludedEmployee"("employeeId");

ALTER TABLE "DoubleHourRuleExcludedEmployee" ADD CONSTRAINT "DoubleHourRuleExcludedEmployee_ruleId_fkey" FOREIGN KEY ("ruleId") REFERENCES "DoubleHourRule"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "DoubleHourRuleExcludedEmployee" ADD CONSTRAINT "DoubleHourRuleExcludedEmployee_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

COMMIT;
