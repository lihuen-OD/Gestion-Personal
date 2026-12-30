-- Reversión de 20261229120000_group_attendance_notifications
-- (docs/decisions/SMART_ATTENDANCE_NOTIFICATIONS.md).
--
-- Aborta sin cambios si ya hay notificaciones agrupadas: sus hechos sólo
-- existen en "SystemNotificationIncident" y se perderían. Antes, volver al
-- código anterior y decidir esas filas por un procedimiento autorizado.
BEGIN;

LOCK TABLE "SystemNotification", "SystemNotificationIncident" IN ACCESS EXCLUSIVE MODE;

DO $$
DECLARE
  grouped integer;
BEGIN
  SELECT count(*) INTO grouped FROM "SystemNotification" WHERE "operationalDate" IS NOT NULL;
  IF grouped > 0 THEN
    RAISE EXCEPTION 'Rollback abortado: % notificación(es) de asistencia agrupadas.', grouped;
  END IF;
END $$;

DROP TABLE "SystemNotificationIncident";
ALTER TABLE "SystemNotification" DROP COLUMN "operationalDate", DROP COLUMN "lastActivityAt", DROP COLUMN "revision";

DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261229120000_group_attendance_notifications';

COMMIT;
