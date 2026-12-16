-- Revertir primero el código que lee y escribe las exclusiones.
-- Se rechaza si hay empleados excluidos: sin ellos cambiarían su multiplicador
-- y su obligación de asistir.
BEGIN;

LOCK TABLE "DoubleHourRuleExcludedEmployee" IN ACCESS EXCLUSIVE MODE;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "DoubleHourRuleExcludedEmployee") THEN
    RAISE EXCEPTION 'Hay empleados que no participan de un feriado. Se conserva el esquema.';
  END IF;
END $$;

DROP TABLE "DoubleHourRuleExcludedEmployee";

DELETE FROM "_prisma_migrations"
WHERE migration_name = '20261216130000_add_double_hour_rule_excluded_employees';

COMMIT;
