-- Convocatoria a feriados por defecto (docs/decisions/HOLIDAY_DEFAULT_CONVOCATION.md).
-- Aditiva: no modifica ninguna convocatoria, hora, novedad ni cierre.
BEGIN;

ALTER TYPE "HolidayWorkAssignmentStatus" ADD VALUE 'EXCLUIDA';

CREATE TABLE "HolidayConvocationPolicy" (
    "effectiveFrom" DATE NOT NULL,
    "convokedByDefault" BOOLEAN NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "HolidayConvocationPolicy_pkey" PRIMARY KEY ("effectiveFrom")
);

-- Corte: rige desde mañana (fecha argentina). Hoy y todo lo anterior conservan
-- la convocatoria expresa. Un feriado futuro que ya tiene convocados también la
-- conserva: se preparó con el criterio "sólo trabajan los convocados".
WITH cutover AS (
    SELECT (CURRENT_TIMESTAMP AT TIME ZONE 'America/Argentina/Cordoba')::date + 1 AS day
), prepared AS (
    SELECT DISTINCT assignment."date" AS day
    FROM "HolidayWorkAssignment" assignment, cutover
    WHERE assignment."status" = 'ACTIVA' AND assignment."date" >= cutover.day
), boundaries AS (
    SELECT day FROM cutover
    UNION SELECT day FROM prepared
    UNION SELECT day + 1 FROM prepared
)
INSERT INTO "HolidayConvocationPolicy" ("effectiveFrom", "convokedByDefault")
SELECT boundaries.day, NOT EXISTS (SELECT 1 FROM prepared WHERE prepared.day = boundaries.day)
FROM boundaries;

COMMIT;
