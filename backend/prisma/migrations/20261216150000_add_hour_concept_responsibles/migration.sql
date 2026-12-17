-- Responsables de carga por concepto horario
-- (docs/decisions/HOUR_CONCEPT_RESPONSIBLES.md). Aditiva: dos tablas vacías,
-- sin backfill ni cambios en tablas existentes. Sin filas, todo concepto
-- funciona igual que antes. Rol, modo de carga y habilitación los valida la
-- aplicación (dependen de otras filas).
BEGIN;

-- CreateTable
CREATE TABLE "HourConceptResponsible" (
    "id" TEXT NOT NULL,
    "hourConceptId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "coversAllEmployees" BOOLEAN NOT NULL,
    "createdByUserId" TEXT,
    "updatedByUserId" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "HourConceptResponsible_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "HourConceptResponsibleEmployee" (
    "responsibleId" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "createdByUserId" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "HourConceptResponsibleEmployee_pkey" PRIMARY KEY ("responsibleId","employeeId")
);

-- CreateIndex
CREATE INDEX "HourConceptResponsible_userId_idx" ON "HourConceptResponsible"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "HourConceptResponsible_hourConceptId_userId_key" ON "HourConceptResponsible"("hourConceptId", "userId");

-- CreateIndex
CREATE INDEX "HourConceptResponsibleEmployee_employeeId_idx" ON "HourConceptResponsibleEmployee"("employeeId");

-- AddForeignKey
ALTER TABLE "HourConceptResponsible" ADD CONSTRAINT "HourConceptResponsible_hourConceptId_fkey" FOREIGN KEY ("hourConceptId") REFERENCES "HourConcept"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "HourConceptResponsible" ADD CONSTRAINT "HourConceptResponsible_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "HourConceptResponsible" ADD CONSTRAINT "HourConceptResponsible_createdByUserId_fkey" FOREIGN KEY ("createdByUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "HourConceptResponsible" ADD CONSTRAINT "HourConceptResponsible_updatedByUserId_fkey" FOREIGN KEY ("updatedByUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "HourConceptResponsibleEmployee" ADD CONSTRAINT "HourConceptResponsibleEmployee_responsibleId_fkey" FOREIGN KEY ("responsibleId") REFERENCES "HourConceptResponsible"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "HourConceptResponsibleEmployee" ADD CONSTRAINT "HourConceptResponsibleEmployee_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "HourConceptResponsibleEmployee" ADD CONSTRAINT "HourConceptResponsibleEmployee_createdByUserId_fkey" FOREIGN KEY ("createdByUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;


COMMIT;
