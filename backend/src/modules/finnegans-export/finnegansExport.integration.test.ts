/**
 * Exportación Finnegans FN3 contra PostgreSQL REAL
 * (docs/plans/FINNEGANS_NOVELTIES_INTEGRATION_PLAN.md §13): formato de
 * importación XLS de punta a punta, legajos con ceros, descripción según la
 * configuración congelada, lotes históricos intactos, confirmación de
 * advertencias, idempotencia y versiones concurrentes.
 *
 * Opt-in: sólo corre con `FINNEGANS_EXPORT_IT_DATABASE_URL` → `localhost`,
 * base `clock_it*` PROPIA con el schema de este commit. VACÍA la base al
 * empezar, sólo después de la guarda de FN2 (`resetLocalIntegrationDatabase`,
 * plan §17): URL local con parámetros permitidos y `schema` sólo `public`, y el
 * servidor tiene que confirmar exactamente esa base y una dirección local. Las
 * tablas se truncan calificadas con `public`. Nunca usa el DATABASE_URL del .env.
 */
import { PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resetLocalIntegrationDatabase } from "../../shared/migrationInventory/migrationTestHarness";

const url = process.env.FINNEGANS_EXPORT_IT_DATABASE_URL;
const PERIOD = "2026-09";
const day = (key: string) => new Date(`${key}T00:00:00.000Z`);

describe.skipIf(!url)("Exportación Finnegans FN3 contra PostgreSQL local", () => {
  let service: typeof import("./finnegansExport.service").finnegansExportService;
  let holder: PrismaClient;
  let appPrisma: typeof import("../../shared/prisma/client").prisma;
  let userId = "";
  const employees = { current: "", frozen: "" };
  let typeId = "";
  let legacyBatch: Record<string, unknown> = {};

  const exportXls = (overrides: Record<string, unknown> = {}) =>
    service.exportDefinitive({ period: PERIOD, format: "XLS", idempotencyKey: randomUUID(), ...overrides } as never, { userId });

  beforeAll(async () => {
    // La app (y su cliente Prisma) sólo se carga si la URL pasó la validación;
    // la conexión verificada es la misma que usa la suite.
    const validatedUrl = await resetLocalIntegrationDatabase("FINNEGANS_EXPORT_IT_DATABASE_URL", url, {
      connect: async (candidate) => {
        process.env.DATABASE_URL = candidate;
        delete (globalThis as { prisma?: unknown }).prisma;
        const [{ prisma }, { finnegansExportService }] = await Promise.all([import("../../shared/prisma/client"), import("./finnegansExport.service")]);
        appPrisma = prisma;
        service = finnegansExportService;
        const [row] = await prisma.$queryRaw<Array<{ database: string; serverAddress: string | null }>>`SELECT current_database() AS database, inet_server_addr()::text AS "serverAddress"`;
        return { database: row?.database, serverAddress: row ? row.serverAddress : undefined };
      },
      listPublicTables: async () => (await appPrisma.$queryRaw<Array<{ name: string }>>`SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public'`).map((table) => table.name),
      execute: (sql) => appPrisma.$executeRawUnsafe(sql),
    });
    holder = new PrismaClient({ datasourceUrl: validatedUrl });

    userId = (await holder.user.create({ data: { name: "RRHH", email: "rrhh@example.com", passwordHash: "x", role: "NIVEL_1_RRHH" } })).id;
    employees.current = (await holder.employee.create({ data: { legajo: "00123", dni: "30000123", firstName: "Ana", lastName: "Gómez" } })).id;
    employees.frozen = (await holder.employee.create({ data: { legajo: "00456", dni: "30000456", firstName: "Luis", lastName: "Pérez" } })).id;
    // Configuración vigente: Valor 1 = 0 y descripción activada.
    typeId = (await holder.noveltyType.create({
      data: {
        code: "NOV-IT-1", name: "Enfermedad", uiColor: "blue", kind: "LICENCIA", status: "ACTIVO",
        exportsToFinnegans: true, finnegansCode: "ENF", finnegansName: "Enfermedad", finnegansValueUnit: "FIXED_ZERO", finnegansIncludeDescription: true,
      },
    })).id;
    for (const employeeId of [employees.current, employees.frozen]) {
      await holder.novelty.create({ data: { employeeId, noveltyTypeId: typeId, fromDate: day("2026-09-07"), toDate: day("2026-09-09"), status: "APROBADO", observation: "Reposo  médico" } });
    }
    // Cierre sin configuración congelada → usa el tipo vigente.
    await holder.monthlyTimeClosure.create({ data: { employeeId: employees.current, period: PERIOD, status: "CERRADO", snapshot: { accounting: {} } } });
    // Cierre anterior a FN2: congeló el tipo sin estrategia ni descripción, en UNIT.
    const frozenType = { noveltyTypeId: typeId, name: "Enfermedad", status: "ACTIVO", exportsToFinnegans: true, finnegansCode: "ENF", finnegansValueUnit: "UNIT", finnegansRequiresValidity: false, coverageMode: "NONE" };
    await holder.monthlyTimeClosure.create({ data: { employeeId: employees.frozen, period: PERIOD, status: "CERRADO", snapshot: { accounting: {}, finnegans: { model: "FINNEGANS_CONFIG_V1", types: [frozenType] } } } });

    // Lote histórico (layout de siempre) generado antes del formato nuevo.
    const legacy = await service.exportDefinitive({ period: PERIOD, format: "XLSX", idempotencyKey: randomUUID() } as never, { userId });
    legacyBatch = (await holder.finnegansExportBatch.findUniqueOrThrow({ where: { id: legacy.batch.id }, include: { items: { orderBy: { legajo: "asc" } } } })) as never;
  }, 60_000);

  afterAll(async () => {
    await holder?.$disconnect();
    await appPrisma?.$disconnect();
  });

  it("el lote histórico XLSX queda con el layout de siempre, sin fecha de aplicación ni descripción", () => {
    expect(legacyBatch).toMatchObject({ format: "XLSX", layout: "LEGACY_V1", applicationDate: null, version: 1 });
    expect((legacyBatch.items as Array<{ description: string; additionalData: string }>).every((item) => item.description === "" && item.additionalData === "")).toBe(true);
  });

  it("XLS de punta a punta: nueve columnas, ceros del legajo, Valor 1 y descripción según la configuración de cada cierre", async () => {
    const preview = await service.getPreview({ period: PERIOD, format: "XLS" });
    const byLegajo = new Map(preview.import!.rows.map((row) => [row.LEGAJO, row]));
    expect(byLegajo.get("00123")).toMatchObject({ NOVEDAD: "ENF", CENTROCOSTO: "", VALOR1: "0", DATOADICIONAL: "", FECHAAPLICACION: "30/09/2026", DESCRIPCION: "Reposo médico", aviso: null });
    expect(byLegajo.get("00456")).toMatchObject({ VALOR1: "1", DESCRIPCION: "" });

    const result = await exportXls({ reexportReason: "Formato de importación", confirmationFingerprint: preview.import!.confirmationFingerprint });
    expect(result.batch).toMatchObject({ version: 2, layout: "FINNEGANS_IMPORT_V1", applicationDate: "2026-09-30" });

    const [stored] = await holder.$queryRawUnsafe<Array<{ layout: string; applicationDate: string; hash: string }>>(`SELECT layout::text, "applicationDate"::text AS "applicationDate", hash FROM "FinnegansExportBatch" WHERE id = $1`, result.batch.id);
    expect(stored).toEqual({ layout: "FINNEGANS_IMPORT_V1", applicationDate: "2026-09-30", hash: preview.hash });
    const items = await holder.finnegansExportBatchItem.findMany({ where: { batchId: result.batch.id }, orderBy: { legajo: "asc" } });
    expect(items.map(({ legajo, value1, description, additionalData, applicationDate }) => ({ legajo, value1, description, additionalData, applicationDate }))).toEqual([
      { legajo: "00123", value1: "0", description: "Reposo médico", additionalData: "", applicationDate: "30/09/2026" },
      { legajo: "00456", value1: "1", description: "", additionalData: "", applicationDate: "30/09/2026" },
    ]);

    const audit = await holder.auditLog.findFirst({ where: { entity: "FinnegansExport", entityId: result.batch.id } });
    expect(audit?.after).toMatchObject({ layout: "FINNEGANS_IMPORT_V1", applicationDate: "2026-09-30", confirmedWarnings: { total: 0 } });

    // El historial devuelve el bloque guardado; el lote histórico sigue igual.
    expect((await service.getHistoryDetail(result.batch.id)).import!.rows).toHaveLength(2);
    const legacyNow = await holder.finnegansExportBatch.findUniqueOrThrow({ where: { id: legacyBatch.id as string }, include: { items: { orderBy: { legajo: "asc" } } } });
    expect(legacyNow).toEqual(legacyBatch);
    expect((await service.getHistoryDetail(legacyBatch.id as string)).import).toBeUndefined();
  });

  it("§16. XLS con fecha de aplicación personalizada: creación, reintento con la misma key e historial devuelven las mismas filas", async () => {
    const key = randomUUID();
    const request = { reexportReason: "Fecha personalizada", idempotencyKey: key, applicationDate: "2026-10-15" };
    const first = await exportXls(request);
    const retry = await exportXls(request);
    const detail = await service.getHistoryDetail(first.batch.id);
    expect(first.rows.map((row) => row["Fecha Aplicación"])).toEqual(["15/10/2026", "15/10/2026"]);
    expect(first.import!.rows.map((row) => row.FECHAAPLICACION)).toEqual(["15/10/2026", "15/10/2026"]);
    const byLegajo = <T extends { Legajo?: string; LEGAJO?: string }>(rows: T[]) => [...rows].sort((a, b) => String(a.Legajo ?? a.LEGAJO).localeCompare(String(b.Legajo ?? b.LEGAJO)));
    const columns = (rows: Array<Record<string, unknown>>) => byLegajo(rows.map(({ aviso: _aviso, ...rest }) => rest) as Array<{ LEGAJO: string }>);
    expect(byLegajo(retry.rows)).toEqual(byLegajo(first.rows));
    expect(byLegajo(detail.rows)).toEqual(byLegajo(first.rows));
    expect(columns(retry.import!.rows)).toEqual(columns(first.import!.rows));
    expect(columns(detail.import!.rows)).toEqual(columns(first.import!.rows));
    expect(retry.batch.id).toBe(first.batch.id);
  });

  it("advertencias: sin confirmar no exporta; con otro contenido tampoco; con el contenido vigente, sí", async () => {
    const twin = await holder.novelty.create({ data: { employeeId: employees.current, noveltyTypeId: typeId, fromDate: day("2026-09-07"), toDate: day("2026-09-09"), status: "APROBADO", observation: "Reposo médico" } });
    const before = await holder.finnegansExportBatch.count();
    const preview = await service.getPreview({ period: PERIOD, format: "XLS" });
    expect(preview.import!.warnings).toMatchObject({ total: 2, identicalRows: 2 });

    await expect(exportXls({ reexportReason: "Con duplicado" })).rejects.toMatchObject({ statusCode: 409, code: "FINNEGANS_EXPORT_WARNINGS_CONFIRMATION_REQUIRED" });
    await expect(exportXls({ reexportReason: "Con duplicado", confirmationFingerprint: "0".repeat(64) })).rejects.toMatchObject({ statusCode: 409, code: "FINNEGANS_EXPORT_CONTENT_CHANGED" });
    expect(await holder.finnegansExportBatch.count()).toBe(before);

    const result = await exportXls({ reexportReason: "Con duplicado", confirmationFingerprint: preview.import!.confirmationFingerprint });
    expect(result.import!.rows).toHaveLength(3);
    expect(await holder.finnegansExportBatchItem.count({ where: { batchId: result.batch.id } })).toBe(3);
    await holder.novelty.delete({ where: { id: twin.id } });
  });

  it("fecha de aplicación fuera de rango: 400 sin crear lote", async () => {
    const before = await holder.finnegansExportBatch.count();
    await expect(exportXls({ reexportReason: "Fecha inválida", applicationDate: "2026-11-01" })).rejects.toMatchObject({ statusCode: 400, code: "FINNEGANS_EXPORT_APPLICATION_DATE_OUT_OF_RANGE" });
    expect(await holder.finnegansExportBatch.count()).toBe(before);
  });

  it("concurrencia: la misma key crea un solo lote; keys distintas, versiones consecutivas sin huecos", async () => {
    const key = randomUUID();
    const sameKey = await Promise.all([0, 1, 2].map(() => exportXls({ reexportReason: "Reintento concurrente", idempotencyKey: key, applicationDate: "2026-10-05" })));
    expect(new Set(sameKey.map((result) => result.batch.id)).size).toBe(1);
    expect(await holder.finnegansExportBatch.count({ where: { idempotencyKey: key } })).toBe(1);
    // FN3 §14: un único registro de auditoría por lote creado.
    expect(await holder.auditLog.count({ where: { entity: "FinnegansExport", entityId: sameKey[0]!.batch.id } })).toBe(1);
    expect(sameKey[0]!.import).toMatchObject({ applicationDate: "2026-10-05" });

    const distinct = await Promise.all([0, 1, 2].map(() => exportXls({ reexportReason: "Exportaciones paralelas" })));
    const versions = distinct.map((result) => result.batch.version).sort((a, b) => a - b);
    expect(versions[2]! - versions[0]!).toBe(2);
    const all = await holder.finnegansExportBatch.findMany({ where: { period: PERIOD }, orderBy: { version: "asc" }, select: { version: true } });
    expect(all.map((batch) => batch.version)).toEqual(all.map((_batch, index) => index + 1));

    // Un reintento posterior con la misma key devuelve lo guardado.
    const retry = await exportXls({ reexportReason: "Reintento concurrente", idempotencyKey: key, applicationDate: "2026-10-05" });
    expect(retry.batch.id).toBe(sameKey[0]!.batch.id);
  });

  // FN3 §14: otra transacción toma los mismos bloqueos que un cierre/reapertura
  // o un cambio de rol; la exportación valida, queda esperando su bloqueo y,
  // al obtenerlo, revalida lo que cambió.
  describe("FN3 §14 — cambios concurrentes durante la exportación", () => {
    const closureLockKey = () => `closure:${employees.current}:${PERIOD}`;
    const settle = <T>(promise: Promise<T>) => promise.then((value) => ({ value, error: undefined }), (error: unknown) => ({ value: undefined, error }));

    async function waitForLockWaiters() {
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const [row] = await holder.$queryRaw<Array<{ n: number }>>`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
        if (row!.n > 0) return;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error("La exportación nunca quedó esperando el bloqueo.");
    }

    async function duringExport(lock: (tx: Parameters<Parameters<PrismaClient["$transaction"]>[0]>[0]) => Promise<unknown>, change: (tx: Parameters<Parameters<PrismaClient["$transaction"]>[0]>[0]) => Promise<unknown>, request: Record<string, unknown>) {
      let pending!: Promise<{ value: unknown; error: unknown }>;
      await holder.$transaction(async (tx) => {
        await lock(tx);
        pending = settle(exportXls(request));
        await waitForLockWaiters();
        await change(tx);
      }, { timeout: 20_000 });
      return pending;
    }

    const lockClosureExclusive = (tx: Parameters<Parameters<PrismaClient["$transaction"]>[0]>[0]) => tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${closureLockKey()}, 0))`;

    it("3. reapertura del cierre después de la vista previa: 409 de cierre pendiente, sin lote", async () => {
      const preview = await service.getPreview({ period: PERIOD, format: "XLS" });
      const before = await holder.finnegansExportBatch.count();
      const outcome = await duringExport(lockClosureExclusive, (tx) => tx.monthlyTimeClosure.update({ where: { employeeId_period: { employeeId: employees.current, period: PERIOD } }, data: { status: "ABIERTO" } }), { reexportReason: "Reapertura concurrente", confirmationFingerprint: preview.import!.confirmationFingerprint });
      expect(outcome.error).toMatchObject({ statusCode: 409, code: "FINNEGANS_MONTHLY_CLOSURE_NOT_APPROVED" });
      expect(await holder.finnegansExportBatch.count()).toBe(before);
      await holder.monthlyTimeClosure.update({ where: { employeeId_period: { employeeId: employees.current, period: PERIOD } }, data: { status: "CERRADO" } });
    });

    it("3. reapertura, edición y recierre mientras se exporta: el contenido confirmado ya no es el actual → 409, sin lote", async () => {
      const preview = await service.getPreview({ period: PERIOD, format: "XLS" });
      const before = await holder.finnegansExportBatch.count();
      const target = await holder.novelty.findFirstOrThrow({ where: { employeeId: employees.current, noveltyTypeId: typeId } });
      const where = { employeeId_period: { employeeId: employees.current, period: PERIOD } };
      const outcome = await duringExport(lockClosureExclusive, async (tx) => {
        await tx.monthlyTimeClosure.update({ where, data: { status: "ABIERTO" } });
        await tx.novelty.update({ where: { id: target.id }, data: { observation: "Reposo extendido" } });
        await tx.monthlyTimeClosure.update({ where, data: { status: "CERRADO" } });
      }, { reexportReason: "Edición concurrente", confirmationFingerprint: preview.import!.confirmationFingerprint });
      expect(outcome.error).toMatchObject({ statusCode: 409, code: "FINNEGANS_EXPORT_CONTENT_CHANGED" });
      expect(await holder.finnegansExportBatch.count()).toBe(before);
      await holder.novelty.update({ where: { id: target.id }, data: { observation: target.observation } });
    });

    it("3. el usuario pierde el rol de RRHH mientras se exporta: 403, sin lote ni auditoría", async () => {
      const before = await holder.finnegansExportBatch.count();
      const audits = await holder.auditLog.count();
      const outcome = await duringExport(
        (tx) => tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId} FOR UPDATE`,
        (tx) => tx.user.update({ where: { id: userId }, data: { role: "NIVEL_2_SUPERVISION" } }),
        { reexportReason: "Cambio de rol concurrente" },
      );
      expect(outcome.error).toMatchObject({ statusCode: 403, code: "FORBIDDEN" });
      expect(await holder.finnegansExportBatch.count()).toBe(before);
      expect(await holder.auditLog.count()).toBe(audits);
      await holder.user.update({ where: { id: userId }, data: { role: "NIVEL_1_RRHH" } });
    });

    it("sin cambios mientras espera el bloqueo: exporta normalmente", async () => {
      const preview = await service.getPreview({ period: PERIOD, format: "XLS" });
      const outcome = await duringExport(lockClosureExclusive, async () => undefined, { reexportReason: "Espera sin cambios", confirmationFingerprint: preview.import!.confirmationFingerprint });
      expect(outcome.error).toBeUndefined();
    });

    it("§15. reemplazo de una novedad por otra con las mismas columnas mientras se exporta: 409, sin lote", async () => {
      const preview = await service.getPreview({ period: PERIOD, format: "XLS" });
      const before = await holder.finnegansExportBatch.count();
      const original = await holder.novelty.findFirstOrThrow({ where: { employeeId: employees.current, noveltyTypeId: typeId, status: "APROBADO", fromDate: day("2026-09-07") } });
      const where = { employeeId_period: { employeeId: employees.current, period: PERIOD } };
      let replacementId = "";
      const outcome = await duringExport(lockClosureExclusive, async (tx) => {
        await tx.monthlyTimeClosure.update({ where, data: { status: "ABIERTO" } });
        await tx.novelty.update({ where: { id: original.id }, data: { status: "RECHAZADO" } });
        replacementId = (await tx.novelty.create({ data: { employeeId: original.employeeId, noveltyTypeId: original.noveltyTypeId, fromDate: original.fromDate, toDate: original.toDate, status: "APROBADO", observation: original.observation } })).id;
        await tx.monthlyTimeClosure.update({ where, data: { status: "CERRADO" } });
      }, { reexportReason: "Reemplazo concurrente", confirmationFingerprint: preview.import!.confirmationFingerprint });
      // Mismas nueve columnas: el hash del contenido no cambia, la huella sí.
      expect((await service.getPreview({ period: PERIOD, format: "XLS" })).hash).toBe(preview.hash);
      expect(outcome.error).toMatchObject({ statusCode: 409, code: "FINNEGANS_EXPORT_CONTENT_CHANGED" });
      expect(await holder.finnegansExportBatch.count()).toBe(before);

      // Una exportación nueva se asocia a la novedad vigente.
      const fresh = await service.getPreview({ period: PERIOD, format: "XLS" });
      const result = await exportXls({ reexportReason: "Tras el reemplazo", confirmationFingerprint: fresh.import!.confirmationFingerprint });
      const items = await holder.finnegansExportBatchItem.findMany({ where: { batchId: result.batch.id, employeeId: employees.current } });
      expect(items.map((item) => item.noveltyId)).toEqual([replacementId]);
      // Diff de 15L.4: con otro id empareja por legajo+código+fecha; mismas columnas → sin cambios.
      expect(result.batch.diff).toEqual({ added: 0, removed: 0, modified: 0 });
    });

    it("§15. misma key sin motivo en pedidos simultáneos de un período nuevo: todos reciben el mismo lote, con una auditoría", async () => {
      const period = "2026-07";
      await holder.novelty.create({ data: { employeeId: employees.current, noveltyTypeId: typeId, fromDate: day("2026-07-10"), status: "APROBADO" } });
      await holder.monthlyTimeClosure.create({ data: { employeeId: employees.current, period, status: "CERRADO", snapshot: { accounting: {} } } });
      const key = randomUUID();
      const outcomes = await Promise.all([0, 1, 2, 3].map(() => settle(service.exportDefinitive({ period, format: "XLS", idempotencyKey: key } as never, { userId }))));
      expect(outcomes.map((outcome) => outcome.error)).toEqual([undefined, undefined, undefined, undefined]);
      expect(new Set(outcomes.map((outcome) => (outcome.value as { batch: { id: string } }).batch.id)).size).toBe(1);
      const batches = await holder.finnegansExportBatch.findMany({ where: { period } });
      expect(batches).toHaveLength(1);
      expect(await holder.auditLog.count({ where: { entity: "FinnegansExport", entityId: batches[0]!.id } })).toBe(1);
      // Reusar la key para otro pedido es incompatible.
      await expect(service.exportDefinitive({ period, format: "XLSX", idempotencyKey: key } as never, { userId })).rejects.toMatchObject({ statusCode: 409, code: "FINNEGANS_EXPORT_IDEMPOTENCY_KEY_CONFLICT" });
    });

    it("2. dos primeras exportaciones simultáneas de un período: una crea la v1 y la otra exige motivo", async () => {
      const period = "2026-08";
      await holder.novelty.create({ data: { employeeId: employees.current, noveltyTypeId: typeId, fromDate: day("2026-08-10"), status: "APROBADO" } });
      await holder.monthlyTimeClosure.create({ data: { employeeId: employees.current, period, status: "CERRADO", snapshot: { accounting: {} } } });
      const outcomes = await Promise.all([0, 1, 2].map(() => settle(service.exportDefinitive({ period, format: "XLS", idempotencyKey: randomUUID() } as never, { userId }))));
      expect(outcomes.filter((outcome) => !outcome.error)).toHaveLength(1);
      for (const outcome of outcomes.filter((item) => item.error)) expect(outcome.error).toMatchObject({ statusCode: 400, code: "FINNEGANS_EXPORT_REASON_REQUIRED" });
      const batches = await holder.finnegansExportBatch.findMany({ where: { period }, select: { id: true, version: true, reason: true } });
      expect(batches).toEqual([expect.objectContaining({ version: 1, reason: null })]);
      expect(await holder.auditLog.count({ where: { entity: "FinnegansExport", entityId: batches[0]!.id } })).toBe(1);
    });
  });

  // FN3 D14 (plan §18): el alcance del pedido se guarda en el lote y forma parte
  // de la identidad de la key.
  describe("FN3 D14 — alcance en la idempotencia", () => {
    const settle = <T>(promise: Promise<T>) => promise.then((value) => ({ value, error: undefined }), (error: unknown) => ({ value: undefined, error }));
    const conflict = { statusCode: 409, code: "FINNEGANS_EXPORT_IDEMPOTENCY_KEY_CONFLICT" };

    it("lote histórico (sin alcance): el reintento sin filtro lo devuelve; con un legajo, 409", async () => {
      const key = legacyBatch.idempotencyKey as string;
      expect(legacyBatch.scopeEmployeeId).toBeNull();
      const retry = await service.exportDefinitive({ period: PERIOD, format: "XLSX", idempotencyKey: key } as never, { userId });
      expect(retry.batch.id).toBe(legacyBatch.id);
      await expect(service.exportDefinitive({ period: PERIOD, format: "XLSX", idempotencyKey: key, employeeId: employees.current } as never, { userId })).rejects.toMatchObject(conflict);
      expect(await holder.finnegansExportBatch.count({ where: { idempotencyKey: key } })).toBe(1);
    });

    it("misma key: mismo legajo devuelve el lote; otro legajo o todo el período, 409; todo el período a un legajo, 409", async () => {
      const before = await holder.finnegansExportBatch.count();
      const scopedKey = randomUUID();
      const scoped = await exportXls({ reexportReason: "Exportación por legajo", idempotencyKey: scopedKey, employeeId: employees.current });
      const stored = await holder.finnegansExportBatch.findUniqueOrThrow({ where: { id: scoped.batch.id }, include: { items: true } });
      expect(stored.scopeEmployeeId).toBe(employees.current);
      expect(stored.items.map((item) => item.employeeId)).toEqual([employees.current]);

      const same = await exportXls({ reexportReason: "Exportación por legajo", idempotencyKey: scopedKey, employeeId: employees.current });
      expect(same.batch.id).toBe(scoped.batch.id);
      await expect(exportXls({ reexportReason: "Exportación por legajo", idempotencyKey: scopedKey, employeeId: employees.frozen })).rejects.toMatchObject(conflict);
      await expect(exportXls({ reexportReason: "Exportación por legajo", idempotencyKey: scopedKey })).rejects.toMatchObject(conflict);

      const allKey = randomUUID();
      const all = await exportXls({ reexportReason: "Todo el período", idempotencyKey: allKey });
      expect((await holder.finnegansExportBatch.findUniqueOrThrow({ where: { id: all.batch.id } })).scopeEmployeeId).toBeNull();
      await expect(exportXls({ reexportReason: "Todo el período", idempotencyKey: allKey, employeeId: employees.current })).rejects.toMatchObject(conflict);

      expect(await holder.finnegansExportBatch.count()).toBe(before + 2);
      expect(await holder.auditLog.count({ where: { entity: "FinnegansExport", entityId: { in: [scoped.batch.id, all.batch.id] } } })).toBe(2);
    });

    it("concurrencia: la misma key con el mismo legajo crea un solo lote con una auditoría", async () => {
      const key = randomUUID();
      const results = await Promise.all([0, 1, 2].map(() => exportXls({ reexportReason: "Legajo concurrente", idempotencyKey: key, employeeId: employees.frozen })));
      expect(new Set(results.map((result) => result.batch.id)).size).toBe(1);
      const stored = await holder.finnegansExportBatch.findMany({ where: { idempotencyKey: key } });
      expect(stored.map((batch) => batch.scopeEmployeeId)).toEqual([employees.frozen]);
      expect(await holder.auditLog.count({ where: { entity: "FinnegansExport", entityId: stored[0]!.id } })).toBe(1);
    });

    it("concurrencia: la misma key con alcances distintos crea un solo lote; los demás pedidos reciben 409", async () => {
      const key = randomUUID();
      const scopes = [employees.current, employees.frozen, undefined];
      const results = await Promise.all(scopes.map((employeeId) => settle(exportXls({ reexportReason: "Alcances concurrentes", idempotencyKey: key, ...(employeeId ? { employeeId } : {}) }))));
      const winners = results.filter((result) => !result.error);
      expect(winners).toHaveLength(1);
      for (const loser of results.filter((result) => result.error)) expect(loser.error).toMatchObject(conflict);

      const stored = await holder.finnegansExportBatch.findMany({ where: { idempotencyKey: key } });
      expect(stored).toHaveLength(1);
      expect(stored[0]!.id).toBe(winners[0]!.value!.batch.id);
      expect(stored[0]!.scopeEmployeeId).toBe(scopes[results.indexOf(winners[0]!)] ?? null);
      expect(await holder.auditLog.count({ where: { entity: "FinnegansExport", entityId: stored[0]!.id } })).toBe(1);
    });
  });

  // FN4 §21/§22: límites de celda del XLS contra la base real (al final: agrega filas al período).
  it("§21. XLS: una descripción de 800 caracteres se persiste completa; una de 4.111 se rechaza antes de crear el lote o auditar", async () => {
    const employeeId = (await holder.employee.create({ data: { legajo: "00789", dni: "30000789", firstName: "Eva", lastName: "Ríos" } })).id;
    await holder.monthlyTimeClosure.create({ data: { employeeId, period: PERIOD, status: "CERRADO", snapshot: { accounting: {} } } });
    const long = "Reposo médico ñandú «año» & <ok> — ".repeat(30).slice(0, 800);
    const novelty = await holder.novelty.create({ data: { employeeId, noveltyTypeId: typeId, fromDate: day("2026-09-21"), toDate: day("2026-09-21"), status: "APROBADO", observation: long } });

    const preview = await service.getPreview({ period: PERIOD, format: "XLS" });
    expect(preview.import!.rows.find((row) => row.LEGAJO === "00789")?.DESCRIPCION).toBe(long);
    const ok = await exportXls({ reexportReason: "Descripción larga", confirmationFingerprint: preview.import!.confirmationFingerprint });
    const item = await holder.finnegansExportBatchItem.findFirstOrThrow({ where: { batchId: ok.batch.id, legajo: "00789" } });
    expect(item.description).toBe(long);
    expect(item.description).toHaveLength(800);

    await holder.novelty.update({ where: { id: novelty.id }, data: { observation: "é".repeat(4_111) } });
    const tooLong = await service.getPreview({ period: PERIOD, format: "XLS" });
    const batches = await holder.finnegansExportBatch.count();
    const audits = await holder.auditLog.count({ where: { entity: "FinnegansExport" } });
    await expect(exportXls({ reexportReason: "Demasiado larga", confirmationFingerprint: tooLong.import!.confirmationFingerprint }))
      .rejects.toMatchObject({ statusCode: 422, code: "FINNEGANS_EXPORT_XLS_CELL_TOO_LONG", details: { column: "DESCRIPCION", length: 4_111, maxLength: 4_110 } });
    expect(await holder.finnegansExportBatch.count()).toBe(batches);
    expect(await holder.auditLog.count({ where: { entity: "FinnegansExport" } })).toBe(audits);
  });
});
