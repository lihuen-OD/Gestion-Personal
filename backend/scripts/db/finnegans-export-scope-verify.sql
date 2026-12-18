-- FN3, D14 (docs/plans/FINNEGANS_NOVELTIES_INTEGRATION_PLAN.md §18.2):
-- verificación de SOLO LECTURA, a correr ANTES de aplicar 20261218150000_finnegans_export_batch_scope,
-- de que los lotes Finnegans existentes (que quedarán sin alcance, NULL) son
-- exportaciones de todo el período. No usa la columna nueva.
--
--   psql "<url>" -v ON_ERROR_STOP=1 -f scripts/db/finnegans-export-scope-verify.sql
--
-- Sólo devuelve ids técnicos, períodos y conteos (sin datos personales).
-- Clasificación de cada lote:
--   SIN_FILTRO_POR_DATOS    filas de 2 o más legajos: un filtro por legajo sólo
--                           exporta las novedades de ese legajo.
--   SIN_FILTRO_POR_CLIENTE  0 o 1 legajo, pero creado desde un navegador (la
--                           interfaz nunca envió el filtro: ver §18.2).
--   REVISAR                 0 o 1 legajo y sin evidencia de navegador: decidir
--                           antes de interpretar NULL como todo el período.
BEGIN READ ONLY;

SELECT
  b."id",
  b."period",
  b."version",
  b."rowCount",
  count(DISTINCT i."employeeId")::int AS "employees",
  CASE
    WHEN count(DISTINCT i."employeeId") >= 2 THEN 'SIN_FILTRO_POR_DATOS'
    WHEN EXISTS (
      SELECT 1 FROM "public"."AuditLog" a
      WHERE a."entity" = 'FinnegansExport' AND a."action" = 'EXPORT' AND a."entityId" = b."id" AND a."userAgent" LIKE 'Mozilla/%'
    ) THEN 'SIN_FILTRO_POR_CLIENTE'
    ELSE 'REVISAR'
  END AS "classification"
FROM "public"."FinnegansExportBatch" b
LEFT JOIN "public"."FinnegansExportBatchItem" i ON i."batchId" = b."id"
GROUP BY b."id", b."period", b."version", b."rowCount"
ORDER BY b."period", b."version";

ROLLBACK;
