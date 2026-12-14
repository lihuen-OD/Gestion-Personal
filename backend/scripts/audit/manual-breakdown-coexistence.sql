-- Auditoría histórica de solo lectura: corrección manual vs. cálculo automático.
-- docs/decisions/MANUAL_BREAKDOWN_PRECEDENCE.md ("Datos históricos", D4).
--
-- QUÉ HACE: lista las claves persona+fecha+concepto donde hoy se suman una
-- corrección MANUAL y filas AUTOMATIC (y que pasarán a computar sólo la
-- manual al desplegar), las candidatas a compensación/amplificación y las
-- Horas base fijadas por una persona con `actualMinutes` desalineado.
-- Además (sección 5), las filas sin punto de corte (anteriores a la migración
-- 20261214120000_manual_hours_correction_cutoff) que la regla de acumulación
-- trata con el criterio conservador: corrección de concepto que desplaza
-- automáticos de jornadas registradas después, Horas base históricas que
-- retienen jornadas nuevas y cargas anticipadas. Funciona con o sin la
-- migración aplicada (sin ella, toda fila manual es histórica).
--
-- NO ESCRIBE NADA: cada consulta corre dentro de una transacción READ ONLY
-- que termina en ROLLBACK. No crea tablas, vistas ni funciones.
--
-- AUTORIZACIÓN: correrlo contra Production (o cualquier base compartida)
-- requiere autorización explícita y aparte. Uso previsto:
--   psql "$URL_AUTORIZADA" -v ON_ERROR_STOP=1 -f backend/scripts/audit/manual-breakdown-coexistence.sql
-- Filtro opcional de período (por defecto, todos):
--   psql ... -v period_from=2026-01 -v period_to=2026-12 -f ...
-- La salida contiene legajos y nombres: tratarla como dato personal.

\if :{?period_from}
\else
  \set period_from '0000-00'
\endif
\if :{?period_to}
\else
  \set period_to '9999-99'
\endif

BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;

-- 1. Coexistencias: claves con MANUAL y AUTOMATIC contadas (no RECHAZADO).
--    `minutes_before` = lo que computaba el sistema (suma);
--    `minutes_after`  = lo que computa con la precedencia (sólo manual).
--    Las heurísticas no son concluyentes: se revisan con el negocio.
--    * compensation_candidate: la suma "redondea" a media hora y la manual
--      sola no (alguien pudo cargar 08:44 para que la suma diera 09:00).
--    * amplification_candidate: la manual ya contiene al automático
--      (manual >= automático > 0 y la manual se editó después del cálculo).
WITH counted AS (
  SELECT b."employeeId", b."date", b."period", b."hourConceptId", b."source", b."status",
         b."minutes", b."createdAt", b."updatedAt"
  FROM "HourConceptBreakdown" b
  WHERE b."status" <> 'RECHAZADO'
    AND b."period" BETWEEN :'period_from' AND :'period_to'
),
keyed AS (
  SELECT "employeeId", "date", "period", "hourConceptId",
         SUM("minutes") FILTER (WHERE "source" = 'MANUAL')    AS manual_minutes,
         SUM("minutes") FILTER (WHERE "source" = 'AUTOMATIC') AS automatic_minutes,
         COUNT(*)       FILTER (WHERE "source" = 'AUTOMATIC') AS automatic_rows,
         MAX("updatedAt") FILTER (WHERE "source" = 'MANUAL')    AS manual_updated_at,
         MAX("updatedAt") FILTER (WHERE "source" = 'AUTOMATIC') AS automatic_updated_at,
         STRING_AGG(DISTINCT "status"::text, ',') AS statuses
  FROM counted
  GROUP BY "employeeId", "date", "period", "hourConceptId"
  HAVING COUNT(*) FILTER (WHERE "source" = 'MANUAL') > 0
     AND COUNT(*) FILTER (WHERE "source" = 'AUTOMATIC') > 0
)
SELECT e."legajo",
       e."lastName" || ', ' || e."firstName"                  AS employee,
       k."period",
       to_char(k."date", 'YYYY-MM-DD')                         AS date,
       c."code"                                               AS concept_code,
       c."name"                                               AS concept,
       c."workTreatment"::text                                AS work_treatment,
       k.manual_minutes,
       k.automatic_minutes,
       k.automatic_rows,
       k.manual_minutes + k.automatic_minutes                 AS minutes_before,
       k.manual_minutes                                       AS minutes_after,
       -k.automatic_minutes                                   AS delta_minutes,
       k.statuses,
       COALESCE(m."status"::text, 'SIN_CIERRE')               AS closure_status,
       ((k.manual_minutes + k.automatic_minutes) % 30 = 0
         AND k.manual_minutes % 30 <> 0)                      AS compensation_candidate,
       (k.manual_minutes >= k.automatic_minutes
         AND k.automatic_minutes > 0
         AND k.manual_updated_at > k.automatic_updated_at)    AS amplification_candidate
FROM keyed k
JOIN "Employee" e     ON e."id" = k."employeeId"
JOIN "HourConcept" c  ON c."id" = k."hourConceptId"
LEFT JOIN "MonthlyTimeClosure" m ON m."employeeId" = k."employeeId" AND m."period" = k."period"
ORDER BY k."period", e."legajo", k."date", c."code";

-- 2. Resumen por período y estado de cierre: cuántas claves cambian y cuántos
--    minutos dejan de computarse. Un período CERRADO conserva su snapshot;
--    corregirlo requiere reabrirlo (flujo vigente).
WITH keyed AS (
  SELECT b."employeeId", b."date", b."period", b."hourConceptId",
         SUM(b."minutes") FILTER (WHERE b."source" = 'AUTOMATIC') AS automatic_minutes
  FROM "HourConceptBreakdown" b
  WHERE b."status" <> 'RECHAZADO'
    AND b."period" BETWEEN :'period_from' AND :'period_to'
  GROUP BY b."employeeId", b."date", b."period", b."hourConceptId"
  HAVING COUNT(*) FILTER (WHERE b."source" = 'MANUAL') > 0
     AND COUNT(*) FILTER (WHERE b."source" = 'AUTOMATIC') > 0
)
SELECT k."period",
       COALESCE(m."status"::text, 'SIN_CIERRE') AS closure_status,
       COUNT(*)                                 AS affected_keys,
       COUNT(DISTINCT k."employeeId")           AS affected_employees,
       SUM(k.automatic_minutes)                 AS minutes_no_longer_counted
FROM keyed k
LEFT JOIN "MonthlyTimeClosure" m ON m."employeeId" = k."employeeId" AND m."period" = k."period"
GROUP BY k."period", COALESCE(m."status"::text, 'SIN_CIERRE')
ORDER BY k."period", closure_status;

-- 3. Historial auditado de las correcciones en coexistencia: cada cambio de la
--    fila MANUAL (before/after) para revisar si el valor se cargó "sumando"
--    al automático. Sólo lee AuditLog de la entidad HourConceptBreakdown.
WITH manual_rows AS (
  SELECT b."id", b."employeeId", b."date", b."hourConceptId", b."period"
  FROM "HourConceptBreakdown" b
  WHERE b."source" = 'MANUAL' AND b."status" <> 'RECHAZADO'
    AND b."period" BETWEEN :'period_from' AND :'period_to'
    AND EXISTS (
      SELECT 1 FROM "HourConceptBreakdown" a
      WHERE a."source" = 'AUTOMATIC' AND a."status" <> 'RECHAZADO'
        AND a."employeeId" = b."employeeId" AND a."date" = b."date" AND a."hourConceptId" = b."hourConceptId"
    )
)
SELECT e."legajo",
       to_char(r."date", 'YYYY-MM-DD')        AS date,
       c."code"                               AS concept_code,
       l."action"::text                       AS action,
       l."createdAt",
       (l."before" ->> 'minutes')::int        AS minutes_before_change,
       (l."after"  ->> 'minutes')::int        AS minutes_after_change,
       l."description"
FROM manual_rows r
JOIN "AuditLog" l    ON l."entity" = 'HourConceptBreakdown' AND l."entityId" = r."id"
JOIN "Employee" e    ON e."id" = r."employeeId"
JOIN "HourConcept" c ON c."id" = r."hourConceptId"
ORDER BY e."legajo", r."date", c."code", l."createdAt";

-- 4. Horas base fijadas por una persona (source NULL o ADMIN; las fuentes de
--    fichada son PORTAL_DNI, PUBLIC_CLOCK_PHOTO, KIOSK, BIOTIME, FACIAL) con
--    `actualMinutes` nulo o distinto de `totalMinutes`. Desde este cambio no
--    son riesgosas (alta manual de jornada y reconciliación 15M.4 las
--    respetan); alinearlas es opcional y requiere autorización (D6).
SELECT t."period",
       COUNT(*)                                          AS rows_total,
       COUNT(*) FILTER (WHERE t."actualMinutes" IS NULL) AS actual_null,
       COUNT(*) FILTER (WHERE t."actualMinutes" IS NOT NULL
                          AND t."actualMinutes" <> t."totalMinutes") AS actual_mismatch,
       COUNT(*) FILTER (WHERE t."workShiftId" IS NOT NULL
                          AND t."actualMinutes" IS DISTINCT FROM t."totalMinutes") AS with_shift_mismatch
FROM "TimeEntry" t
JOIN "HourConcept" c ON c."id" = t."hourConceptId" AND c."systemRole" = 'NORMAL_BASE'
WHERE (t."source" IS NULL OR t."source" = 'ADMIN')
  AND t."period" BETWEEN :'period_from' AND :'period_to'
  AND (t."actualMinutes" IS NULL OR t."actualMinutes" <> t."totalMinutes")
GROUP BY t."period"
ORDER BY t."period";

-- 5. Filas sin punto de corte (MANUAL_BREAKDOWN_PRECEDENCE.md, "Datos históricos").
SELECT to_regclass('public."ManualHoursCorrection"') IS NOT NULL AS has_cutoff \gset

-- 5a. Correcciones de concepto sin punto de corte con desgloses automáticos de
--     jornadas creadas DESPUÉS de la última edición de la corrección: con la
--     regla nueva esas jornadas acumularían; hoy quedan desplazadas. Es la
--     categoría ambigua (la corrección pudo querer cubrirlas o no).
\if :has_cutoff
WITH legacy_manual AS (
  SELECT m.* FROM "HourConceptBreakdown" m
  WHERE m."source" = 'MANUAL' AND m."status" <> 'RECHAZADO'
    AND m."period" BETWEEN :'period_from' AND :'period_to'
    AND NOT EXISTS (SELECT 1 FROM "ManualHoursCorrection" k WHERE k."breakdownId" = m."id")
)
\else
WITH legacy_manual AS (
  SELECT m.* FROM "HourConceptBreakdown" m
  WHERE m."source" = 'MANUAL' AND m."status" <> 'RECHAZADO'
    AND m."period" BETWEEN :'period_from' AND :'period_to'
)
\endif
SELECT e."legajo",
       to_char(m."date", 'YYYY-MM-DD')                 AS date,
       c."code"                                        AS concept_code,
       m."minutes"                                     AS manual_minutes,
       m."updatedAt"                                   AS manual_updated_at,
       SUM(a."minutes")                                AS later_automatic_minutes,
       COUNT(DISTINCT a."workShiftId")                 AS later_shifts
FROM legacy_manual m
JOIN "HourConceptBreakdown" a ON a."source" = 'AUTOMATIC' AND a."status" <> 'RECHAZADO'
  AND a."employeeId" = m."employeeId" AND a."date" = m."date" AND a."hourConceptId" = m."hourConceptId"
JOIN "WorkShift" w   ON w."id" = a."workShiftId" AND w."createdAt" > m."updatedAt"
JOIN "Employee" e    ON e."id" = m."employeeId"
JOIN "HourConcept" c ON c."id" = m."hourConceptId"
GROUP BY e."legajo", m."date", c."code", m."minutes", m."updatedAt"
ORDER BY e."legajo", m."date", c."code";

-- 5b. Horas base históricas fijadas por una persona (sin corrección ni
--     seguimiento): una jornada nueva queda en revisión. Por período, con
--     cuántas tienen jornadas creadas después de su última edición (las que
--     ya generaron o pueden generar revisiones) y cuántas son cargas
--     anticipadas (fecha posterior al día de su alta, hora Argentina).
\if :has_cutoff
WITH legacy_base AS (
  SELECT t.* FROM "TimeEntry" t
  JOIN "HourConcept" c ON c."id" = t."hourConceptId" AND c."systemRole" = 'NORMAL_BASE'
  WHERE (t."source" IS NULL OR t."source" = 'ADMIN') AND t."status" <> 'RECHAZADO'
    AND t."period" BETWEEN :'period_from' AND :'period_to'
    AND t."accumulationTrackedAt" IS NULL
    AND NOT EXISTS (SELECT 1 FROM "ManualHoursCorrection" k WHERE k."timeEntryId" = t."id")
)
\else
WITH legacy_base AS (
  SELECT t.* FROM "TimeEntry" t
  JOIN "HourConcept" c ON c."id" = t."hourConceptId" AND c."systemRole" = 'NORMAL_BASE'
  WHERE (t."source" IS NULL OR t."source" = 'ADMIN') AND t."status" <> 'RECHAZADO'
    AND t."period" BETWEEN :'period_from' AND :'period_to'
)
\endif
SELECT b."period",
       COUNT(*)                                                    AS legacy_rows,
       COUNT(*) FILTER (WHERE EXISTS (
         SELECT 1 FROM "TimeSegment" s JOIN "WorkShift" w ON w."id" = s."workShiftId"
         WHERE s."employeeId" = b."employeeId" AND s."date" = b."date" AND w."createdAt" > b."updatedAt"
       ))                                                          AS with_later_shifts,
       COUNT(*) FILTER (WHERE b."date" > (b."createdAt" AT TIME ZONE 'America/Argentina/Cordoba')::date) AS preloaded
FROM legacy_base b
GROUP BY b."period"
ORDER BY b."period";

ROLLBACK;
