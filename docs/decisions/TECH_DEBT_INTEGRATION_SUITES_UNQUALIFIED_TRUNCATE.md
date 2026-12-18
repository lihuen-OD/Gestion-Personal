# Deuda técnica: vaciado sin esquema calificado en las suites de inventario R4.9 y R8

Registrada el 2026-12-18. Origen: Codex Review 3/3 de FN3 (P1) y su corrección en
`docs/plans/FINNEGANS_NOVELTIES_INTEGRATION_PLAN.md` §17 y §18.5. Fuera del alcance de
la integración Finnegans.

## Situación

Las suites de integración opt-in de FN, de la exportación y de las migraciones FN2 y D14
vacían su base con `resetLocalIntegrationDatabase` (`backend/src/shared/migrationInventory/migrationTestHarness.ts`):

- validan la URL y la base efectivamente conectada (nombre exacto y servidor local);
- recién después ejecutan `TRUNCATE TABLE "public"."X", …`.

Dos suites anteriores siguen usando su propio `TRUNCATE` con nombres sin esquema:

| Suite | Línea |
|---|---|
| `backend/src/shared/migrationInventory/migrationInventory.integration.test.ts` | `TRUNCATE TABLE ${tables…}` en el `beforeAll` |
| `backend/src/shared/migrationInventory/migrationInventory.r8.integration.test.ts` | ídem |

## Riesgo

Es bajo:

- solo corren con su variable de entorno;
- apuntan a una base `clock_it*` local;
- listan las tablas de `public`.

Aun así, los nombres sin calificar dependen del `search_path`. Además, la validación no
es la guarda compartida, que es estricta.

## Corrección propuesta

Reemplazar el bloque por `resetLocalIntegrationDatabase`, igual que en
`finnegansImportFormat.migration.integration.test.ts`, con `connect` idempotente
(`prisma ??= new PrismaClient(...)`). Verificar en un PostgreSQL local aislado. Esfuerzo
estimado: menos de una hora. Sin cambios de producción.
