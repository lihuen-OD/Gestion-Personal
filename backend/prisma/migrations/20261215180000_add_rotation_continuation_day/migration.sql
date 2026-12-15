-- Continuación de jornada: tercer tipo de día de la grilla de rotación.
-- Es el día en que termina el turno nocturno del día anterior: sin bloques
-- propios, sin obligación y sin franco. La base ya impide que tenga bloques
-- (ShiftRotationBlock_day_kind_check exige dayKind = 'SHIFT').
-- El valor nuevo no se usa en esta misma transacción.
BEGIN;

ALTER TYPE "ShiftRotationCellKind" ADD VALUE 'CONTINUATION';

COMMIT;
