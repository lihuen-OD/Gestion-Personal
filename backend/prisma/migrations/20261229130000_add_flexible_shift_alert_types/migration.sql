-- Tipos de alerta de la evaluación flexible (docs/decisions/SMART_ATTENDANCE_NOTIFICATIONS.md §B).
-- En su propia migración: un valor nuevo de enum no puede usarse en la
-- transacción que lo agrega. Aditiva; ningún grupo los genera hasta activarse.
ALTER TYPE "ShiftAlertType" ADD VALUE IF NOT EXISTS 'POSIBLE_INGRESO_TARDE';
ALTER TYPE "ShiftAlertType" ADD VALUE IF NOT EXISTS 'POSIBLE_SALIDA_ANTICIPADA';
ALTER TYPE "ShiftAlertType" ADD VALUE IF NOT EXISTS 'HORARIO_NO_IDENTIFICADO';
