-- Reversión de 20261216150000_add_hour_concept_responsibles
-- (docs/decisions/HOUR_CONCEPT_RESPONSIBLES.md). Revertir primero el código
-- que lee o escribe estas tablas. Aborta sin cambios si hay responsables
-- asignados: son permisos cargados por RRHH que no se pueden re-derivar.
-- Nunca vaciar las tablas a mano para poder revertir.
BEGIN;

LOCK TABLE "HourConceptResponsible", "HourConceptResponsibleEmployee" IN ACCESS EXCLUSIVE MODE;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "HourConceptResponsible") OR EXISTS (SELECT 1 FROM "HourConceptResponsibleEmployee") THEN
    RAISE EXCEPTION 'Rollback abortado: hay responsables de conceptos horarios asignados. Revocarlos antes de revertir.';
  END IF;
END $$;

DROP TABLE "HourConceptResponsibleEmployee";
DROP TABLE "HourConceptResponsible";

DELETE FROM "_prisma_migrations" WHERE migration_name = '20261216150000_add_hour_concept_responsibles';

COMMIT;
