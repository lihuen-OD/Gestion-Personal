/**
 * Exportación Finnegans FN3 contra PostgreSQL REAL
 * (docs/plans/FINNEGANS_NOVELTIES_INTEGRATION_PLAN.md §13): formato de
 * importación XLS de punta a punta, legajos con ceros, descripción según la
 * configuración congelada, lotes históricos intactos, confirmación de
 * advertencias, idempotencia y versiones concurrentes. FN6 (§24): exportación
 * sin cierre (D15), configuración congelada sólo con cierre CERRADO (D16),
 * estado de cada novedad frente a los archivos generados del período y
 * exportación por selección revisada (D18–D20): confirmación y motivo sólo al
 * reexportar, idempotencia por selección y bloqueos frente a cambios
 * concurrentes.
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

  type Overrides = { period?: string; format?: "XLS" | "XLSX" | "CSV"; noveltyIds?: string[]; applicationDate?: string; idempotencyKey?: string; reexportReason?: string; acknowledgePreviouslyExported?: boolean; employeeId?: string };
  /** FN6: lo que elige el frontend con "todas": las exportables del período. */
  const exportableIds = async (period = PERIOD) => (await service.getPreview({ period })).rows.filter((row) => row.exportable).map((row) => row.sourceId!);
  /**
   * FN6: pedido como el del frontend — revisa la selección y usa su huella. Si
   * la selección repite novedades ya exportadas, confirma y manda un motivo.
   */
  async function reviewWithRequest(overrides: Overrides = {}) {
    const { period = PERIOD, format = "XLS", applicationDate, idempotencyKey = randomUUID(), ...rest } = overrides;
    const noveltyIds = overrides.noveltyIds ?? await exportableIds(period);
    const review = await service.reviewSelection({ period, format, noveltyIds, ...(applicationDate ? { applicationDate } : {}) });
    const request = {
      period, format, noveltyIds, idempotencyKey, confirmationFingerprint: review.confirmationFingerprint,
      ...(applicationDate ? { applicationDate } : {}),
      ...(review.requiresReexportConfirmation ? { acknowledgePreviouslyExported: true, reexportReason: "Reexportación de prueba" } : {}),
      ...rest,
    };
    return { review, request };
  }
  const reviewedRequest = async (overrides: Overrides = {}) => (await reviewWithRequest(overrides)).request;
  const exportRequest = (request: Record<string, unknown>) => service.exportDefinitive(request as never, { userId });
  const exportSelected = async (overrides: Overrides = {}) => exportRequest(await reviewedRequest(overrides));
  const settle = <T>(promise: Promise<T>) => promise.then((value) => ({ value, error: undefined }), (error: unknown) => ({ value: undefined, error }));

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

    // Lote histórico (layout de siempre) generado antes del formato nuevo y de
    // FN6: todo el período, sin selección guardada.
    const legacy = await exportSelected({ format: "XLSX" });
    await holder.finnegansExportBatch.update({ where: { id: legacy.batch.id }, data: { selectionHash: null } });
    legacyBatch = (await holder.finnegansExportBatch.findUniqueOrThrow({ where: { id: legacy.batch.id }, include: { items: { orderBy: { legajo: "asc" } } } })) as never;
  }, 60_000);

  afterAll(async () => {
    await holder?.$disconnect();
    await appPrisma?.$disconnect();
  });

  it("el lote histórico XLSX queda con el layout de siempre, sin fecha de aplicación ni descripción", () => {
    expect(legacyBatch).toMatchObject({ format: "XLSX", layout: "LEGACY_V1", applicationDate: null, version: 1, selectionHash: null, scopeEmployeeId: null });
    expect((legacyBatch.items as Array<{ description: string; additionalData: string }>).every((item) => item.description === "" && item.additionalData === "")).toBe(true);
  });

  it("XLS de punta a punta: nueve columnas, ceros del legajo, Valor 1 y descripción según la configuración de cada cierre", async () => {
    const preview = await service.getPreview({ period: PERIOD, format: "XLS" });
    const byLegajo = new Map(preview.import!.rows.map((row) => [row.LEGAJO, row]));
    expect(byLegajo.get("00123")).toMatchObject({ NOVEDAD: "ENF", CENTROCOSTO: "", VALOR1: "0", DATOADICIONAL: "", FECHAAPLICACION: "30/09/2026", DESCRIPCION: "Reposo médico", aviso: null });
    expect(byLegajo.get("00456")).toMatchObject({ VALOR1: "1", DESCRIPCION: "" });

    // FN6: las dos ya salieron en el lote histórico; con columnas en común iguales, reexportadas sin cambios.
    const request = await reviewedRequest({ reexportReason: "Formato de importación" });
    expect(request).toMatchObject({ acknowledgePreviouslyExported: true });
    const result = await exportRequest(request);
    expect(result.batch).toMatchObject({ version: 2, layout: "FINNEGANS_IMPORT_V1", applicationDate: "2026-09-30", composition: { new: 0, reexportedUnchanged: 2, reexportedModified: 0 } });

    const [stored] = await holder.$queryRawUnsafe<Array<{ layout: string; applicationDate: string; hash: string }>>(`SELECT layout::text, "applicationDate"::text AS "applicationDate", hash FROM "FinnegansExportBatch" WHERE id = $1`, result.batch.id);
    expect(stored).toEqual({ layout: "FINNEGANS_IMPORT_V1", applicationDate: "2026-09-30", hash: preview.hash });
    const items = await holder.finnegansExportBatchItem.findMany({ where: { batchId: result.batch.id }, orderBy: { legajo: "asc" } });
    expect(items.map(({ legajo, value1, description, additionalData, applicationDate }) => ({ legajo, value1, description, additionalData, applicationDate }))).toEqual([
      { legajo: "00123", value1: "0", description: "Reposo médico", additionalData: "", applicationDate: "30/09/2026" },
      { legajo: "00456", value1: "1", description: "", additionalData: "", applicationDate: "30/09/2026" },
    ]);

    const audit = await holder.auditLog.findFirst({ where: { entity: "FinnegansExport", entityId: result.batch.id } });
    expect(audit?.after).toMatchObject({ layout: "FINNEGANS_IMPORT_V1", applicationDate: "2026-09-30", confirmedWarnings: { total: 0 }, selectionHash: expect.stringMatching(/^[0-9a-f]{64}$/), composition: { reexportedUnchanged: 2 } });
    expect(audit?.description).toContain("Se generó el archivo Finnegans (XLS)");
    const { selectionHash } = await holder.finnegansExportBatch.findUniqueOrThrow({ where: { id: result.batch.id }, select: { selectionHash: true } });
    expect(selectionHash).toBe((audit?.after as { selectionHash: string }).selectionHash);

    // El historial devuelve el bloque guardado; el lote histórico sigue igual.
    expect((await service.getHistoryDetail(result.batch.id)).import!.rows).toHaveLength(2);
    const legacyNow = await holder.finnegansExportBatch.findUniqueOrThrow({ where: { id: legacyBatch.id as string }, include: { items: { orderBy: { legajo: "asc" } } } });
    expect(legacyNow).toEqual(legacyBatch);
    expect((await service.getHistoryDetail(legacyBatch.id as string)).import).toBeUndefined();
  });

  it("§16. XLS con fecha de aplicación personalizada: creación, reintento con la misma key e historial devuelven las mismas filas", async () => {
    const key = randomUUID();
    const request = await reviewedRequest({ reexportReason: "Fecha personalizada", idempotencyKey: key, applicationDate: "2026-10-15" });
    const first = await exportRequest(request);
    const retry = await exportRequest(request);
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

  it("advertencias: la revisión las informa; sin su huella no exporta; con la huella vigente, sí", async () => {
    const twin = await holder.novelty.create({ data: { employeeId: employees.current, noveltyTypeId: typeId, fromDate: day("2026-09-07"), toDate: day("2026-09-09"), status: "APROBADO", observation: "Reposo médico" } });
    const before = await holder.finnegansExportBatch.count();
    const preview = await service.getPreview({ period: PERIOD, format: "XLS" });
    expect(preview.import!.warnings).toMatchObject({ total: 2, identicalRows: 2 });
    const request = await reviewedRequest({ reexportReason: "Con duplicado" });
    const review = await service.reviewSelection({ period: PERIOD, format: "XLS", noveltyIds: request.noveltyIds });
    expect(review.import!.warnings).toMatchObject({ total: 2, identicalRows: 2 });
    expect(review.import!.rows.map((row) => row.aviso).filter(Boolean)).toEqual(["FILA_IDENTICA", "FILA_IDENTICA"]);
    expect(review.composition).toEqual({ new: 1, reexportedUnchanged: 2, reexportedModified: 0 });

    await expect(exportRequest({ ...request, confirmationFingerprint: "0".repeat(64) })).rejects.toMatchObject({ statusCode: 409, code: "FINNEGANS_EXPORT_CONTENT_CHANGED" });
    expect(await holder.finnegansExportBatch.count()).toBe(before);

    const result = await exportRequest(request);
    expect(result.import!.rows).toHaveLength(3);
    expect(await holder.finnegansExportBatchItem.count({ where: { batchId: result.batch.id } })).toBe(3);
    await holder.novelty.delete({ where: { id: twin.id } });
  });

  it("fecha de aplicación fuera de rango: 400 sin crear lote", async () => {
    const before = await holder.finnegansExportBatch.count();
    const noveltyIds = await exportableIds();
    await expect(service.reviewSelection({ period: PERIOD, format: "XLS", applicationDate: "2026-11-01", noveltyIds })).rejects.toMatchObject({ statusCode: 400, code: "FINNEGANS_EXPORT_APPLICATION_DATE_OUT_OF_RANGE" });
    await expect(exportRequest({ period: PERIOD, format: "XLS", noveltyIds, idempotencyKey: randomUUID(), confirmationFingerprint: "0".repeat(64), applicationDate: "2026-11-01" })).rejects.toMatchObject({ statusCode: 400, code: "FINNEGANS_EXPORT_APPLICATION_DATE_OUT_OF_RANGE" });
    expect(await holder.finnegansExportBatch.count()).toBe(before);
  });

  // FN6-3 (revisión de Codex, P1): la revisión devuelve las filas exactas que se
  // guardan; un cambio entre vista previa, revisión y exportación nunca exporta
  // algo que RRHH no vio.
  describe("FN6-3 — lo revisado es exactamente lo exportado", () => {
    const target = () => holder.novelty.findFirstOrThrow({ where: { employeeId: employees.current, noveltyTypeId: typeId, status: "APROBADO", fromDate: day("2026-09-07") } });
    const withoutAviso = <T extends { aviso?: unknown; sourceId?: string }>(rows: T[]) =>
      rows.map(({ aviso: _aviso, ...row }) => row).sort((a, b) => (a.sourceId ?? "").localeCompare(b.sourceId ?? ""));

    it("vista previa → cambio → revisión → exportación: la revisión muestra el cambio y se guarda exactamente lo revisado", async () => {
      const original = await target();
      const preview = await service.getPreview({ period: PERIOD, format: "XLS" });
      await holder.novelty.update({ where: { id: original.id }, data: { observation: "Reposo ampliado" } });
      try {
        const { review, request } = await reviewWithRequest({ reexportReason: "Cambio después de la vista previa" });
        expect(preview.import!.rows.find((row) => row.sourceId === original.id)!.DESCRIPCION).not.toBe("Reposo ampliado");
        expect(review.import!.rows.find((row) => row.sourceId === original.id)!.DESCRIPCION).toBe("Reposo ampliado");

        const result = await exportRequest(request);
        expect(result.rows).toEqual(review.rows.map(({ exportState: _state, rangeInProgress: _range, ...row }) => row));
        expect(result.import!.rows).toEqual(review.import!.rows);
        const detail = await service.getHistoryDetail(result.batch.id);
        expect(withoutAviso(detail.import!.rows)).toEqual(withoutAviso(review.import!.rows));
      } finally {
        await holder.novelty.update({ where: { id: original.id }, data: { observation: original.observation } });
      }
    });

    it("revisión → cambio → exportación con esa huella: 409 sin lote; la revisión nueva muestra el cambio y se exporta eso", async () => {
      const original = await target();
      const { request } = await reviewWithRequest({ reexportReason: "Cambio después de la revisión" });
      const before = await holder.finnegansExportBatch.count();
      await holder.novelty.update({ where: { id: original.id }, data: { observation: "Reposo revisado" } });
      try {
        await expect(exportRequest(request)).rejects.toMatchObject({ statusCode: 409, code: "FINNEGANS_EXPORT_CONTENT_CHANGED" });
        expect(await holder.finnegansExportBatch.count()).toBe(before);
        const again = await reviewWithRequest({ reexportReason: "Cambio después de la revisión" });
        expect(again.review.import!.rows.find((row) => row.sourceId === original.id)).toMatchObject({ DESCRIPCION: "Reposo revisado" });
        expect((await exportRequest(again.request)).import!.rows).toEqual(again.review.import!.rows);
      } finally {
        await holder.novelty.update({ where: { id: original.id }, data: { observation: original.observation } });
      }
    });

    it("un dato que se guarda y se muestra pero no se exporta (nombre del legajo) también invalida la revisión", async () => {
      const { request } = await reviewWithRequest({ reexportReason: "Cambio de nombre" });
      const before = await holder.finnegansExportBatch.count();
      await holder.employee.update({ where: { id: employees.current }, data: { firstName: "Ana María" } });
      try {
        await expect(exportRequest(request)).rejects.toMatchObject({ statusCode: 409, code: "FINNEGANS_EXPORT_CONTENT_CHANGED" });
        expect(await holder.finnegansExportBatch.count()).toBe(before);
      } finally {
        await holder.employee.update({ where: { id: employees.current }, data: { firstName: "Ana" } });
      }
    });
  });

  it("concurrencia: la misma key crea un solo lote; la misma selección con keys distintas, un solo lote y el resto 409; versiones sin huecos", async () => {
    const key = randomUUID();
    const request = await reviewedRequest({ reexportReason: "Reintento concurrente", idempotencyKey: key, applicationDate: "2026-10-05" });
    const sameKey = await Promise.all([0, 1, 2].map(() => exportRequest(request)));
    expect(new Set(sameKey.map((result) => result.batch.id)).size).toBe(1);
    expect(await holder.finnegansExportBatch.count({ where: { idempotencyKey: key } })).toBe(1);
    // FN3 §14: un único registro de auditoría por lote creado.
    expect(await holder.auditLog.count({ where: { entity: "FinnegansExport", entityId: sameKey[0]!.batch.id } })).toBe(1);
    expect(sameKey[0]!.import).toMatchObject({ applicationDate: "2026-10-05" });

    // FN6: las tres revisaron el mismo estado; la primera en obtener el lock del
    // período cambia el estado de exportación de esas novedades y las demás, al
    // revalidar, reciben 409 (nunca dos archivos sobre el mismo estado).
    const batches = await holder.finnegansExportBatch.count();
    const requests = [];
    for (let index = 0; index < 3; index += 1) requests.push(await reviewedRequest({ reexportReason: "Exportaciones paralelas" }));
    const distinct = await Promise.all(requests.map((item) => settle(exportRequest(item))));
    expect(distinct.filter((outcome) => !outcome.error)).toHaveLength(1);
    for (const outcome of distinct.filter((item) => item.error)) expect(outcome.error).toMatchObject({ statusCode: 409, code: "FINNEGANS_EXPORT_CONTENT_CHANGED" });
    expect(await holder.finnegansExportBatch.count()).toBe(batches + 1);
    const all = await holder.finnegansExportBatch.findMany({ where: { period: PERIOD }, orderBy: { version: "asc" }, select: { version: true } });
    expect(all.map((batch) => batch.version)).toEqual(all.map((_batch, index) => index + 1));

    // Un reintento posterior con la misma key devuelve lo guardado.
    const retry = await exportRequest(request);
    expect(retry.batch.id).toBe(sameKey[0]!.batch.id);
  });

  // FN3 §14: otra transacción toma los mismos bloqueos que un cierre/reapertura
  // o un cambio de rol; la exportación valida, queda esperando su bloqueo y,
  // al obtenerlo, revalida lo que cambió.
  describe("FN3 §14 — cambios concurrentes durante la exportación", () => {
    const closureLockKey = () => `closure:${employees.current}:${PERIOD}`;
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
        pending = settle(exportRequest(request));
        await waitForLockWaiters();
        await change(tx);
      }, { timeout: 20_000 });
      return pending;
    }

    type Tx = Parameters<Parameters<PrismaClient["$transaction"]>[0]>[0];
    const lockClosureExclusiveFor = (employeeId: string) => (tx: Tx) => tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`closure:${employeeId}:${PERIOD}`}, 0))`;
    const lockClosureExclusive = (tx: Tx) => tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${closureLockKey()}, 0))`;
    const reopen = (employeeId: string) => (tx: Tx) => tx.monthlyTimeClosure.update({ where: { employeeId_period: { employeeId, period: PERIOD } }, data: { status: "ABIERTO" } });
    const reclose = (employeeId: string) => holder.monthlyTimeClosure.update({ where: { employeeId_period: { employeeId, period: PERIOD } }, data: { status: "CERRADO" } });

    it("3. FN6, D15: reapertura de un cierre sin configuración congelada mientras se exporta: el contenido no cambia y exporta", async () => {
      const before = await holder.finnegansExportBatch.count();
      const outcome = await duringExport(lockClosureExclusive, reopen(employees.current), await reviewedRequest({ reexportReason: "Reapertura concurrente" }));
      expect(outcome.error).toBeUndefined();
      expect(await holder.finnegansExportBatch.count()).toBe(before + 1);
      await reclose(employees.current);
    });

    it("3. FN6, D16: reapertura del cierre con configuración congelada mientras se exporta: vuelve la vigente → 409, sin lote", async () => {
      const before = await holder.finnegansExportBatch.count();
      const outcome = await duringExport(lockClosureExclusiveFor(employees.frozen), reopen(employees.frozen), await reviewedRequest({ reexportReason: "Reapertura concurrente" }));
      expect(outcome.error).toMatchObject({ statusCode: 409, code: "FINNEGANS_EXPORT_CONTENT_CHANGED" });
      expect(await holder.finnegansExportBatch.count()).toBe(before);
      // Reabierto, la vista previa ya usa la configuración vigente (Valor 1 = 0, con descripción).
      const reopened = await service.getPreview({ period: PERIOD, format: "XLS" });
      expect(reopened.import!.rows.find((row) => row.LEGAJO === "00456")).toMatchObject({ VALOR1: "0", DESCRIPCION: "Reposo médico" });
      await reclose(employees.frozen);
      expect((await service.getPreview({ period: PERIOD, format: "XLS" })).import!.rows.find((row) => row.LEGAJO === "00456")).toMatchObject({ VALOR1: "1", DESCRIPCION: "" });
    });

    it("3. reapertura, edición y recierre mientras se exporta: el contenido confirmado ya no es el actual → 409, sin lote", async () => {
      const request = await reviewedRequest({ reexportReason: "Edición concurrente" });
      const before = await holder.finnegansExportBatch.count();
      const target = await holder.novelty.findFirstOrThrow({ where: { employeeId: employees.current, noveltyTypeId: typeId } });
      const where = { employeeId_period: { employeeId: employees.current, period: PERIOD } };
      const outcome = await duringExport(lockClosureExclusive, async (tx) => {
        await tx.monthlyTimeClosure.update({ where, data: { status: "ABIERTO" } });
        await tx.novelty.update({ where: { id: target.id }, data: { observation: "Reposo extendido" } });
        await tx.monthlyTimeClosure.update({ where, data: { status: "CERRADO" } });
      }, request);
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
        await reviewedRequest({ reexportReason: "Cambio de rol concurrente" }),
      );
      expect(outcome.error).toMatchObject({ statusCode: 403, code: "FORBIDDEN" });
      expect(await holder.finnegansExportBatch.count()).toBe(before);
      expect(await holder.auditLog.count()).toBe(audits);
      await holder.user.update({ where: { id: userId }, data: { role: "NIVEL_1_RRHH" } });
    });

    // FN6-3 (revisión de Codex, P2): dos pedidos con la misma key; el permiso de
    // uno se revoca después de que el otro crea el lote y antes de que el
    // primero revalide su permiso. Con usuarios distintos el lock de la fila
    // separa los dos pedidos de forma determinista (con el mismo usuario, las
    // pruebas unitarias cubren el mismo camino).
    it("FN6-3: misma key — el permiso se revoca mientras el otro pedido crea el lote: 403, nunca el lote ganador; el reintento revocado, 403; con permiso, el lote", async () => {
      const revokedUserId = (await holder.user.create({ data: { name: "RRHH 2", email: `rrhh-${randomUUID()}@example.com`, passwordHash: "x", role: "NIVEL_1_RRHH" } })).id;
      const request = await reviewedRequest({ reexportReason: "Revocación concurrente" });
      const before = await holder.finnegansExportBatch.count();
      let revokedOutcome!: Promise<{ value: unknown; error: unknown }>;
      let winnerId = "";
      await holder.$transaction(async (tx) => {
        // Revocación sin confirmar: el pedido de ese usuario valida y espera su fila (FOR SHARE).
        await tx.user.update({ where: { id: revokedUserId }, data: { role: "NIVEL_2_SUPERVISION" } });
        revokedOutcome = settle(service.exportDefinitive(request as never, { userId: revokedUserId }));
        await waitForLockWaiters();
        // Mientras espera, el mismo pedido (misma key) de un usuario con permiso crea el lote.
        winnerId = (await exportRequest(request)).batch.id;
      }, { timeout: 20_000 });

      expect((await revokedOutcome).error).toMatchObject({ statusCode: 403, code: "FORBIDDEN" });
      expect(await holder.finnegansExportBatch.count()).toBe(before + 1);
      expect(await holder.auditLog.count({ where: { entity: "FinnegansExport", entityId: winnerId } })).toBe(1);
      // Reintento del usuario revocado con la misma key (atajo de idempotencia): 403, no el lote.
      await expect(service.exportDefinitive(request as never, { userId: revokedUserId })).rejects.toMatchObject({ statusCode: 403, code: "FORBIDDEN" });
      // Con permiso, el reintento devuelve el mismo lote, sin crear otro.
      expect((await exportRequest(request)).batch.id).toBe(winnerId);
      expect(await holder.finnegansExportBatch.count()).toBe(before + 1);
    });

    it("sin cambios mientras espera el bloqueo: exporta normalmente", async () => {
      const outcome = await duringExport(lockClosureExclusive, async () => undefined, await reviewedRequest({ reexportReason: "Espera sin cambios" }));
      expect(outcome.error).toBeUndefined();
    });

    it("§15. reemplazo de una novedad por otra con las mismas columnas mientras se exporta: 409, sin lote", async () => {
      const preview = await service.getPreview({ period: PERIOD, format: "XLS" });
      const request = await reviewedRequest({ reexportReason: "Reemplazo concurrente" });
      const before = await holder.finnegansExportBatch.count();
      const original = await holder.novelty.findFirstOrThrow({ where: { employeeId: employees.current, noveltyTypeId: typeId, status: "APROBADO", fromDate: day("2026-09-07") } });
      const where = { employeeId_period: { employeeId: employees.current, period: PERIOD } };
      let replacementId = "";
      const outcome = await duringExport(lockClosureExclusive, async (tx) => {
        await tx.monthlyTimeClosure.update({ where, data: { status: "ABIERTO" } });
        await tx.novelty.update({ where: { id: original.id }, data: { status: "RECHAZADO" } });
        replacementId = (await tx.novelty.create({ data: { employeeId: original.employeeId, noveltyTypeId: original.noveltyTypeId, fromDate: original.fromDate, toDate: original.toDate, status: "APROBADO", observation: original.observation } })).id;
        await tx.monthlyTimeClosure.update({ where, data: { status: "CERRADO" } });
      }, request);
      // Mismas nueve columnas: el hash del contenido no cambia, la huella sí.
      expect((await service.getPreview({ period: PERIOD, format: "XLS" })).hash).toBe(preview.hash);
      expect(outcome.error).toMatchObject({ statusCode: 409, code: "FINNEGANS_EXPORT_CONTENT_CHANGED" });
      expect(await holder.finnegansExportBatch.count()).toBe(before);

      // Una exportación nueva se asocia a la novedad vigente.
      const result = await exportSelected({ reexportReason: "Tras el reemplazo" });
      const items = await holder.finnegansExportBatchItem.findMany({ where: { batchId: result.batch.id, employeeId: employees.current } });
      expect(items.map((item) => item.noveltyId)).toEqual([replacementId]);
      // Diff de 15L.4: con otro id empareja por legajo+código+fecha; mismas columnas → sin cambios.
      expect(result.batch.diff).toEqual({ added: 0, removed: 0, modified: 0 });
      // D19: por novedad, la reemplazante es nueva.
      expect(result.batch.composition).toEqual({ new: 1, reexportedUnchanged: 1, reexportedModified: 0 });
    });

    it("§15. misma key sin motivo en pedidos simultáneos de un período nuevo: todos reciben el mismo lote, con una auditoría", async () => {
      const period = "2026-07";
      await holder.novelty.create({ data: { employeeId: employees.current, noveltyTypeId: typeId, fromDate: day("2026-07-10"), status: "APROBADO" } });
      await holder.monthlyTimeClosure.create({ data: { employeeId: employees.current, period, status: "CERRADO", snapshot: { accounting: {} } } });
      const request = await reviewedRequest({ period });
      expect(request).not.toHaveProperty("reexportReason");
      const outcomes = await Promise.all([0, 1, 2, 3].map(() => settle(exportRequest(request))));
      expect(outcomes.map((outcome) => outcome.error)).toEqual([undefined, undefined, undefined, undefined]);
      expect(new Set(outcomes.map((outcome) => (outcome.value as { batch: { id: string } }).batch.id)).size).toBe(1);
      const batches = await holder.finnegansExportBatch.findMany({ where: { period } });
      expect(batches).toHaveLength(1);
      expect(await holder.auditLog.count({ where: { entity: "FinnegansExport", entityId: batches[0]!.id } })).toBe(1);
      // Reusar la key para otro pedido es incompatible.
      await expect(exportRequest({ ...request, format: "XLSX" })).rejects.toMatchObject({ statusCode: 409, code: "FINNEGANS_EXPORT_IDEMPOTENCY_KEY_CONFLICT" });
    });

    it("2. FN6: tres exportaciones simultáneas de la misma novedad nueva: una crea la v1 sin motivo y las otras reciben 409; después, reexportarla exige confirmación y motivo", async () => {
      const period = "2026-08";
      await holder.novelty.create({ data: { employeeId: employees.current, noveltyTypeId: typeId, fromDate: day("2026-08-10"), status: "APROBADO" } });
      await holder.monthlyTimeClosure.create({ data: { employeeId: employees.current, period, status: "CERRADO", snapshot: { accounting: {} } } });
      const requests = [];
      for (let index = 0; index < 3; index += 1) requests.push(await reviewedRequest({ period }));
      const outcomes = await Promise.all(requests.map((request) => settle(exportRequest(request))));
      expect(outcomes.filter((outcome) => !outcome.error)).toHaveLength(1);
      for (const outcome of outcomes.filter((item) => item.error)) expect(outcome.error).toMatchObject({ statusCode: 409, code: "FINNEGANS_EXPORT_CONTENT_CHANGED" });
      const batches = await holder.finnegansExportBatch.findMany({ where: { period }, select: { id: true, version: true, reason: true } });
      expect(batches).toEqual([expect.objectContaining({ version: 1, reason: null })]);
      expect(await holder.auditLog.count({ where: { entity: "FinnegansExport", entityId: batches[0]!.id } })).toBe(1);

      const again = await reviewedRequest({ period });
      const { acknowledgePreviouslyExported: _ack, reexportReason: _reason, ...unconfirmed } = again;
      await expect(exportRequest(unconfirmed)).rejects.toMatchObject({ statusCode: 409, code: "FINNEGANS_EXPORT_REEXPORT_CONFIRMATION_REQUIRED" });
      await expect(exportRequest({ ...unconfirmed, acknowledgePreviouslyExported: true })).rejects.toMatchObject({ statusCode: 400, code: "FINNEGANS_EXPORT_REASON_REQUIRED" });
      expect((await exportRequest(again)).batch).toMatchObject({ version: 2, composition: { reexportedUnchanged: 1 } });
    });

    // FN6: bloqueo de las novedades elegidas (FOR SHARE) y de sus tipos.
    it("FN6: una edición, un rechazo o una eliminación sin confirmar retienen la exportación; al confirmarse, 409 sin lote", async () => {
      // Legajo con la configuración vigente: la observación sale en DESCRIPCION.
      const target = await holder.novelty.findFirstOrThrow({ where: { employeeId: employees.current, noveltyTypeId: typeId, status: "APROBADO", fromDate: day("2026-09-07") } });
      const changes: Array<(tx: Tx) => Promise<unknown>> = [
        (tx) => tx.novelty.update({ where: { id: target.id }, data: { observation: "Edición concurrente" } }),
        (tx) => tx.novelty.update({ where: { id: target.id }, data: { status: "RECHAZADO" } }),
      ];
      for (const change of changes) {
        const before = await holder.finnegansExportBatch.count();
        const outcome = await duringExport(change, async () => undefined, await reviewedRequest({ reexportReason: "Cambio de novedad concurrente" }));
        expect(outcome.error).toMatchObject({ statusCode: 409, code: "FINNEGANS_EXPORT_CONTENT_CHANGED" });
        expect(await holder.finnegansExportBatch.count()).toBe(before);
        await holder.novelty.update({ where: { id: target.id }, data: { observation: target.observation, status: "APROBADO" } });
      }
      // Eliminación: una novedad propia de la prueba.
      const extra = await holder.novelty.create({ data: { employeeId: employees.frozen, noveltyTypeId: typeId, fromDate: day("2026-09-25"), toDate: day("2026-09-25"), status: "APROBADO" } });
      const before = await holder.finnegansExportBatch.count();
      const outcome = await duringExport((tx) => tx.novelty.delete({ where: { id: extra.id } }), async () => undefined, await reviewedRequest({ reexportReason: "Eliminación concurrente" }));
      expect(outcome.error).toMatchObject({ statusCode: 409, code: "FINNEGANS_EXPORT_CONTENT_CHANGED" });
      expect(await holder.finnegansExportBatch.count()).toBe(before);
    });

    it("FN6: un cambio de configuración del tipo sin confirmar retiene la exportación; al confirmarse, 409 sin lote", async () => {
      const before = await holder.finnegansExportBatch.count();
      const outcome = await duringExport((tx) => tx.noveltyType.update({ where: { id: typeId }, data: { finnegansIncludeDescription: false } }), async () => undefined, await reviewedRequest({ reexportReason: "Tipo concurrente" }));
      expect(outcome.error).toMatchObject({ statusCode: 409, code: "FINNEGANS_EXPORT_CONTENT_CHANGED" });
      expect(await holder.finnegansExportBatch.count()).toBe(before);
      await holder.noveltyType.update({ where: { id: typeId }, data: { finnegansIncludeDescription: true } });
    });

    it("FN6: mientras se genera el archivo, ninguna novedad elegida ni su tipo pueden cambiar (esperan el commit)", async () => {
      const request = await reviewedRequest({ reexportReason: "Bloqueo de lectura" });
      const target = await holder.novelty.findFirstOrThrow({ where: { id: { in: request.noveltyIds } } });
      const next = ((await holder.finnegansExportBatch.aggregate({ where: { period: PERIOD }, _max: { version: true } }))._max.version ?? 0) + 1;
      const tryWithin = (write: (tx: Tx) => Promise<unknown>) => holder.$transaction(async (tx) => {
        await tx.$executeRaw`SET LOCAL lock_timeout = '300ms'`;
        await write(tx);
      }).then(() => "committed", (error: unknown) => String((error as { meta?: { code?: string }; message?: string }).meta?.code ?? (error as Error).message));
      let pending!: Promise<{ value: unknown; error: unknown }>;
      const writes: string[] = [];
      // Un lote sin confirmar con la versión siguiente deja la exportación esperando
      // al insertar su lote, con las novedades y el tipo ya bloqueados.
      await holder.$transaction(async (tx) => {
        await tx.finnegansExportBatch.create({ data: { period: PERIOD, version: next, format: "XLSX", layout: "LEGACY_V1", hash: "0".repeat(64), rowCount: 0, idempotencyKey: randomUUID() } });
        pending = settle(exportRequest(request));
        await waitForLockWaiters();
        writes.push(await tryWithin((other) => other.novelty.update({ where: { id: target.id }, data: { observation: "No debería poder" } })));
        writes.push(await tryWithin((other) => other.noveltyType.update({ where: { id: typeId }, data: { finnegansCode: "XXX" } })));
        throw new Error("rollback del lote de prueba");
      }, { timeout: 20_000 }).catch((error: Error) => expect(error.message).toBe("rollback del lote de prueba"));
      expect(writes).toHaveLength(2);
      for (const write of writes) expect(write).not.toBe("committed");
      const outcome = await pending;
      expect(outcome.error).toBeUndefined();
      expect((outcome.value as { batch: { version: number } }).batch.version).toBe(next);
      expect((await holder.novelty.findUniqueOrThrow({ where: { id: target.id } })).observation).toBe(target.observation);
      expect((await holder.noveltyType.findUniqueOrThrow({ where: { id: typeId } })).finnegansCode).toBe("ENF");
    });
  });

  // FN6 (D20, plan §24.6): la selección es la identidad del pedido; un lote
  // guarda una selección o un alcance por legajo (D14), nunca ambos.
  describe("FN6 — selección en la idempotencia (D20)", () => {
    const conflict = { statusCode: 409, code: "FINNEGANS_EXPORT_IDEMPOTENCY_KEY_CONFLICT" };

    it("lote histórico (todo el período, sin selección): reusar su key con una selección es 409", async () => {
      const key = legacyBatch.idempotencyKey as string;
      await expect(exportRequest(await reviewedRequest({ format: "XLSX", idempotencyKey: key }))).rejects.toMatchObject(conflict);
      expect(await holder.finnegansExportBatch.count({ where: { idempotencyKey: key } })).toBe(1);
    });

    it("una selección con legajo: 400, sin lote", async () => {
      const before = await holder.finnegansExportBatch.count();
      const request = await reviewedRequest({ reexportReason: "Con legajo" });
      await expect(exportRequest({ ...request, employeeId: employees.current })).rejects.toMatchObject({ statusCode: 400, code: "FINNEGANS_EXPORT_SCOPE_WITH_SELECTION" });
      expect(await holder.finnegansExportBatch.count()).toBe(before);
    });

    it("misma key: la misma selección devuelve el lote; otra selección o un lote por legajo (D14), 409", async () => {
      const before = await holder.finnegansExportBatch.count();
      const [first, second] = await exportableIds();
      const request = await reviewedRequest({ reexportReason: "Una novedad", noveltyIds: [first!] });
      const one = await exportRequest(request);
      const stored = await holder.finnegansExportBatch.findUniqueOrThrow({ where: { id: one.batch.id }, include: { items: true } });
      expect(stored).toMatchObject({ scopeEmployeeId: null, selectionHash: expect.stringMatching(/^[0-9a-f]{64}$/), rowCount: 1 });
      expect(stored.items.map((item) => item.noveltyId)).toEqual([first]);

      expect((await exportRequest({ ...request, noveltyIds: [...request.noveltyIds].reverse() })).batch.id).toBe(one.batch.id);
      await expect(exportRequest({ ...request, noveltyIds: [first!, second!] })).rejects.toMatchObject(conflict);

      // Un lote por legajo anterior a FN6 (D14) con su key: incompatible con cualquier selección.
      const scopedKey = randomUUID();
      const next = ((await holder.finnegansExportBatch.aggregate({ where: { period: PERIOD }, _max: { version: true } }))._max.version ?? 0) + 1;
      await holder.finnegansExportBatch.create({ data: { period: PERIOD, version: next, format: "XLS", layout: "FINNEGANS_IMPORT_V1", applicationDate: day("2026-09-30"), hash: "0".repeat(64), rowCount: 0, idempotencyKey: scopedKey, scopeEmployeeId: employees.current } });
      await expect(exportRequest({ ...request, idempotencyKey: scopedKey })).rejects.toMatchObject(conflict);

      expect(await holder.finnegansExportBatch.count()).toBe(before + 2);
      expect(await holder.auditLog.count({ where: { entity: "FinnegansExport", entityId: one.batch.id } })).toBe(1);
    });

    it("concurrencia: la misma key con selecciones distintas crea un solo lote; los demás pedidos reciben 409", async () => {
      const key = randomUUID();
      const [first, second] = await exportableIds();
      const requests = [];
      for (const noveltyIds of [[first!], [second!], [first!, second!]]) requests.push(await reviewedRequest({ reexportReason: "Selecciones concurrentes", idempotencyKey: key, noveltyIds }));
      const results = await Promise.all(requests.map((request) => settle(exportRequest(request))));
      const winners = results.filter((result) => !result.error);
      expect(winners).toHaveLength(1);
      for (const loser of results.filter((result) => result.error)) expect(loser.error).toMatchObject(conflict);

      const stored = await holder.finnegansExportBatch.findMany({ where: { idempotencyKey: key }, include: { items: true } });
      expect(stored).toHaveLength(1);
      expect(stored[0]!.id).toBe(winners[0]!.value!.batch.id);
      expect(stored[0]!.items.map((item) => item.noveltyId).sort()).toEqual([...requests[results.indexOf(winners[0]!)]!.noveltyIds].sort());
      expect(await holder.auditLog.count({ where: { entity: "FinnegansExport", entityId: stored[0]!.id } })).toBe(1);
    });
  });

  // FN6 (plan §24): otro legajo y otros meses, para no alterar los casos anteriores.
  describe("FN6 — exportación sin cierre y estado por novedad", () => {
    const OCT = "2026-10";
    const NOV = "2026-11";
    let employeeId = "";
    let splitNovelty = "";
    let splitType = "";
    const exportPeriod = (period: string, reexportReason?: string) => exportSelected({ period, ...(reexportReason ? { reexportReason } : {}) });
    const rowOf = async (period: string, noveltyId: string) => (await service.getPreview({ period, format: "XLS" })).rows.find((row) => row.sourceId === noveltyId);

    beforeAll(async () => {
      employeeId = (await holder.employee.create({ data: { legajo: "00999", dni: "30000999", firstName: "Sol", lastName: "Paz" } })).id;
      // Valor 1 = 0 con MONTHLY_SPLIT (D9): una fila por mes con la porción del mes.
      splitType = (await holder.noveltyType.create({
        data: {
          code: "NOV-IT-FN6", name: "Licencia FN6", uiColor: "blue", kind: "LICENCIA", status: "ACTIVO",
          exportsToFinnegans: true, finnegansCode: "LFN6", finnegansName: "Licencia", finnegansValueUnit: "FIXED_ZERO", finnegansPeriodStrategy: "MONTHLY_SPLIT", finnegansIncludeDescription: true,
        },
      })).id;
      splitNovelty = (await holder.novelty.create({ data: { employeeId, noveltyTypeId: splitType, fromDate: day("2026-10-28"), toDate: day("2026-11-03"), status: "APROBADO", observation: "Inicial" } })).id;
    });

    it("D15: sin ningún cierre, la novedad es exportable y la primera exportación del mes no pide motivo", async () => {
      expect(await holder.monthlyTimeClosure.count({ where: { employeeId } })).toBe(0);
      expect(await rowOf(OCT, splitNovelty)).toMatchObject({ estado: "LISTO", exportable: true, reasonCodes: [], exportState: { status: "NEW", fileCount: 0, lastBatchId: null } });
      const request = await reviewedRequest({ period: OCT });
      expect(request).not.toHaveProperty("reexportReason");
      const result = await exportRequest(request);
      expect(result.batch).toMatchObject({ version: 1, rowCount: 1, composition: { new: 1, reexportedUnchanged: 0, reexportedModified: 0 } });
    });

    it("cuenta por novedad y período: octubre la ve exportada (fecha y usuario); noviembre sigue nueva", async () => {
      const october = await service.getPreview({ period: OCT, format: "XLS" });
      const row = october.rows.find((item) => item.sourceId === splitNovelty)!;
      expect(row.exportState).toMatchObject({ status: "EXPORTED", fileCount: 1 });
      expect(october.exportBatches).toEqual([expect.objectContaining({ id: row.exportState.lastBatchId, version: 1, createdByName: "RRHH" })]);
      expect(await rowOf(NOV, splitNovelty)).toMatchObject({ exportState: { status: "NEW", fileCount: 0 } });

      await exportPeriod(NOV);
      expect(await rowOf(NOV, splitNovelty)).toMatchObject({ exportState: { status: "EXPORTED", fileCount: 1 } });
      // Exportar noviembre no suma en octubre.
      expect(await rowOf(OCT, splitNovelty)).toMatchObject({ exportState: { status: "EXPORTED", fileCount: 1 } });
    });

    it("modificada desde la última exportación; al volver a exportarla, exportada con dos archivos", async () => {
      await holder.novelty.update({ where: { id: splitNovelty }, data: { observation: "Extendida" } });
      expect(await rowOf(OCT, splitNovelty)).toMatchObject({ exportState: { status: "MODIFIED", fileCount: 1 } });
      expect(await service.reviewSelection({ period: OCT, format: "XLS", noveltyIds: [splitNovelty] })).toMatchObject({ requiresReexportConfirmation: true, composition: { reexportedModified: 1 } });
      const result = await exportPeriod(OCT, "Cambio de observación");
      expect(result.batch.composition).toEqual({ new: 0, reexportedUnchanged: 0, reexportedModified: 1 });
      expect((await service.getHistory({ period: OCT })).batches.map((batch) => batch.composition)).toEqual([
        { new: 0, reexportedUnchanged: 0, reexportedModified: 1 },
        { new: 1, reexportedUnchanged: 0, reexportedModified: 0 },
      ]);
      expect(await rowOf(OCT, splitNovelty)).toMatchObject({ exportState: { status: "EXPORTED", fileCount: 2 } });
    });

    it("conserva el historial de novedades rechazadas y eliminadas después de exportarlas", async () => {
      const single = (await holder.novelty.create({ data: { employeeId, noveltyTypeId: splitType, fromDate: day("2026-10-10"), toDate: day("2026-10-10"), status: "APROBADO" } })).id;
      await exportPeriod(OCT, "Nueva novedad");
      const items = await holder.finnegansExportBatchItem.count({ where: { employeeId } });

      await holder.novelty.update({ where: { id: splitNovelty }, data: { status: "RECHAZADO" } });
      await holder.novelty.delete({ where: { id: single } });
      const october = await service.getPreview({ period: OCT, format: "XLS", employeeId } as never);

      expect(october.rows).toEqual([]);
      expect(october.retired.map(({ reason, sourceId, legajo, fileCount }) => ({ reason, sourceId, legajo, fileCount })).sort((a, b) => a.reason.localeCompare(b.reason))).toEqual([
        { reason: "DELETED", sourceId: undefined, legajo: "00999", fileCount: 1 },
        { reason: "REJECTED", sourceId: splitNovelty, legajo: "00999", fileCount: 3 },
      ]);
      // Las filas exportadas siguen intactas (la eliminada, sin referencia a la novedad).
      expect(await holder.finnegansExportBatchItem.count({ where: { employeeId } })).toBe(items);
      expect(await holder.finnegansExportBatchItem.count({ where: { employeeId, noveltyId: null } })).toBe(1);
    });

    it("selecciones sin novedades en común, en paralelo: se generan las dos, una detrás de la otra y sin motivo", async () => {
      const JAN = "2027-01";
      const first = (await holder.novelty.create({ data: { employeeId, noveltyTypeId: splitType, fromDate: day("2027-01-05"), toDate: day("2027-01-05"), status: "APROBADO" } })).id;
      const second = (await holder.novelty.create({ data: { employeeId, noveltyTypeId: splitType, fromDate: day("2027-01-12"), toDate: day("2027-01-12"), status: "APROBADO" } })).id;
      const requests = [await reviewedRequest({ period: JAN, noveltyIds: [first] }), await reviewedRequest({ period: JAN, noveltyIds: [second] })];
      const results = await Promise.all(requests.map((request) => exportRequest(request)));
      expect(results.map((result) => result.batch.version).sort()).toEqual([1, 2]);
      for (const result of results) expect(result.batch).toMatchObject({ reason: null, rowCount: 1, composition: { new: 1 } });
      // Cada novedad cuenta sólo su archivo.
      expect((await rowOf(JAN, first))!.exportState).toMatchObject({ status: "EXPORTED", fileCount: 1 });
      expect((await rowOf(JAN, second))!.exportState).toMatchObject({ status: "EXPORTED", fileCount: 1 });
    });

    it("D16 + Network Transfer: de los cierres sólo viaja `snapshot.finnegans`, y sólo si el cierre está CERRADO", async () => {
      const { finnegansExportRepository } = await import("./finnegansExport.repository");
      const finnegans = { model: "FINNEGANS_CONFIG_V1", types: [] };
      await holder.monthlyTimeClosure.create({ data: { employeeId, period: "2026-12", status: "CERRADO", snapshot: { accounting: { totalWorkedMinutes: 1 }, finnegans } } });
      await holder.monthlyTimeClosure.create({ data: { employeeId: employees.current, period: "2026-12", status: "ABIERTO", snapshot: { accounting: {}, finnegans } } });
      await holder.monthlyTimeClosure.create({ data: { employeeId: employees.frozen, period: "2026-12", status: "CERRADO", snapshot: { accounting: {} } } });
      const closures = await finnegansExportRepository.findClosuresForExport([employeeId, employees.current, employees.frozen], "2026-12");
      const byEmployee = new Map(closures.map((closure) => [closure.employeeId, closure]));
      expect(byEmployee.get(employeeId)).toEqual({ employeeId, status: "CERRADO", snapshot: { finnegans } });
      expect(byEmployee.get(employees.current)).toEqual({ employeeId: employees.current, status: "ABIERTO", snapshot: null });
      expect(byEmployee.get(employees.frozen)).toEqual({ employeeId: employees.frozen, status: "CERRADO", snapshot: null });
    });
  });

  // FN6-5 (plan §24.10/§24.11): corregir desde la exportación con el servicio
  // real de novedades (GET y PATCH, alcance, validaciones y período cerrado),
  // vigencia de un día y exportación posterior, sin tocar los archivos
  // generados, su historial ni los cierres.
  describe("FN6-5 — corrección de novedades bloqueadas y vigencia de un día", () => {
    const MAR = "2027-03";
    const APR = "2027-04";
    let novelties: typeof import("../novelties/novelties.service").noveltiesService;
    let rrhh: Express.AuthUser;
    let outsider: Express.AuthUser;
    let employeeId = "";
    let closedEmployeeId = "";
    let rangeType = "";
    let dayType = "";
    let timedType = "";
    let documentId = "";
    const audit = () => ({ userId });
    const rowOf = async (period: string, noveltyId: string) => (await service.getPreview({ period, format: "XLS" })).rows.find((row) => row.sourceId === noveltyId);
    /** Todo lo generado: lotes con sus filas, el detalle de cada lote (la descarga) y los cierres con su snapshot. */
    const generated = async () => {
      const batches = await holder.finnegansExportBatch.findMany({ orderBy: { id: "asc" }, include: { items: { orderBy: { id: "asc" } } } });
      const details = await Promise.all(batches.map((batch) => service.getHistoryDetail(batch.id)));
      const closures = await holder.monthlyTimeClosure.findMany({ orderBy: { id: "asc" } });
      return { batches, details, closures };
    };
    const finnegansType = (code: string, data: Record<string, unknown>) => holder.noveltyType.create({
      data: {
        code, name: `Tipo ${code}`, uiColor: "blue", kind: "LICENCIA", status: "ACTIVO",
        exportsToFinnegans: true, finnegansCode: code, finnegansName: `Tipo ${code}`, finnegansValueUnit: "FIXED_ZERO", finnegansRequiresValidity: true,
        ...data,
      },
    });

    beforeAll(async () => {
      ({ noveltiesService: novelties } = await import("../novelties/novelties.service"));
      rrhh = { id: userId, email: "rrhh@example.com", name: "RRHH", role: "NIVEL_1_RRHH" } as Express.AuthUser;
      const outsiderId = (await holder.user.create({ data: { name: "Carga", email: "carga-fn65@example.com", passwordHash: "x", role: "NIVEL_3_CARGA_HORARIA" } })).id;
      outsider = { id: outsiderId, email: "carga-fn65@example.com", name: "Carga", role: "NIVEL_3_CARGA_HORARIA" } as Express.AuthUser;
      employeeId = (await holder.employee.create({ data: { legajo: "00321", dni: "30000321", firstName: "Iris", lastName: "Mena" } })).id;
      closedEmployeeId = (await holder.employee.create({ data: { legajo: "00654", dni: "30000654", firstName: "Hugo", lastName: "Sanz" } })).id;
      rangeType = (await finnegansType("RNG65", { allowsDateRange: true })).id;
      dayType = (await finnegansType("DIA65", { allowsDateRange: false })).id;
      // Registra tiempo: cuenta para el cierre (NOVELTY_COVERAGE_ENGINE.md §6.3).
      timedType = (await finnegansType("TMP65", { allowsDateRange: true, coverageMode: "FIXED_MINUTES", coverageFixedMinutes: 480, coverageOnDayOff: "NO_COVERAGE", coverageOnHoliday: "NO_COVERAGE", coverageCountsTowardTotal: true })).id;
      // Cierre CERRADO con su snapshot en el mes de las correcciones (D16: sin `finnegans`, usa el tipo vigente).
      await holder.monthlyTimeClosure.create({ data: { employeeId, period: MAR, status: "CERRADO", snapshot: { accounting: { totalWorkedMinutes: 9_600 } } } });
      await holder.monthlyTimeClosure.create({ data: { employeeId: closedEmployeeId, period: APR, status: "CERRADO", snapshot: { accounting: { totalWorkedMinutes: 4_800 } } } });
      const category = await holder.documentCategory.create({ data: { code: "CERT-FN65", name: "Certificado" } });
      documentId = (await holder.employeeDocument.create({ data: { employeeId, categoryId: category.id, fileName: "certificado.pdf", fileMimeType: "application/pdf", fileSizeBytes: 1_024, storageKey: "fn65/certificado.pdf" } })).id;
    });

    it("GET: devuelve lo guardado dentro del alcance; fuera del alcance o inexistente, el mismo 404 (y el PATCH tampoco la toca)", async () => {
      const novelty = await holder.novelty.create({ data: { employeeId, noveltyTypeId: rangeType, fromDate: day("2027-03-02"), toDate: null, status: "APROBADO", observation: "Sin hasta" } });
      expect(await novelties.get(novelty.id, rrhh)).toMatchObject({ id: novelty.id, employeeId, noveltyTypeId: rangeType, fromDate: day("2027-03-02"), toDate: null, observation: "Sin hasta" });
      const notFound = { statusCode: 404, code: "NOVELTY_NOT_FOUND" };
      await expect(novelties.get(novelty.id, outsider)).rejects.toMatchObject(notFound);
      await expect(novelties.get(randomUUID(), rrhh)).rejects.toMatchObject(notFound);
      await expect(novelties.update(novelty.id, { toDate: day("2027-03-04") }, outsider, { userId: outsider.id })).rejects.toMatchObject(notFound);
      expect(await holder.novelty.findUniqueOrThrow({ where: { id: novelty.id } })).toMatchObject({ toDate: null, updatedAt: novelty.updatedAt });
      await holder.novelty.delete({ where: { id: novelty.id } });
    });

    it("vigencia de un día: un tipo sin rango exporta Fecha hasta = Fecha desde, sin escribir la fecha en la novedad", async () => {
      const novelty = await holder.novelty.create({ data: { employeeId, noveltyTypeId: dayType, fromDate: day("2027-03-04"), toDate: null, status: "APROBADO" } });
      const row = await rowOf(MAR, novelty.id);
      expect(row).toMatchObject({ exportable: true, reasonCodes: [], fixes: [], "Fecha desde": "04/03/2027", "Fecha hasta": "04/03/2027" });

      const result = await exportSelected({ period: MAR, noveltyIds: [novelty.id] });
      expect(await holder.finnegansExportBatchItem.findFirstOrThrow({ where: { batchId: result.batch.id, noveltyId: novelty.id } })).toMatchObject({ validFrom: "04/03/2027", validTo: "04/03/2027" });
      expect((await holder.novelty.findUniqueOrThrow({ where: { id: novelty.id } })).toDate).toBeNull();
    });

    it("un tipo con rango sin Fecha hasta queda bloqueado: nunca se completa y el PATCH sin la fecha se rechaza", async () => {
      const novelty = await holder.novelty.create({ data: { employeeId, noveltyTypeId: rangeType, fromDate: day("2027-03-10"), toDate: null, status: "APROBADO", observation: "Inicial" } });
      expect(await rowOf(MAR, novelty.id)).toMatchObject({ exportable: false, reasonCodes: ["MISSING_VALIDITY_TO_DATE"], fixes: ["NOVELTY"], "Fecha hasta": "" });
      await expect(novelties.update(novelty.id, { observation: "Otra" }, rrhh, audit())).rejects.toMatchObject({ statusCode: 400, code: "NOVELTY_VALIDITY_REQUIRED" });
      expect(await holder.novelty.findUniqueOrThrow({ where: { id: novelty.id } })).toMatchObject({ toDate: null, observation: "Inicial" });
      await holder.novelty.delete({ where: { id: novelty.id } });
    });

    it("corregir con el PATCH desbloquea la fila; la exportación posterior lleva las fechas corregidas y la documentación queda vinculada", async () => {
      const novelty = await holder.novelty.create({ data: { employeeId, noveltyTypeId: rangeType, fromDate: day("2027-03-15"), toDate: null, status: "APROBADO", observation: "Reposo" } });
      await holder.employeeDocument.update({ where: { id: documentId }, data: { noveltyId: novelty.id } });
      const documentBefore = await holder.employeeDocument.findUniqueOrThrow({ where: { id: documentId } });
      const before = await generated();

      const updated = await novelties.update(novelty.id, { toDate: day("2027-03-17") }, rrhh, audit());
      expect(updated).toMatchObject({ id: novelty.id, fromDate: day("2027-03-15"), toDate: day("2027-03-17"), status: "APROBADO", observation: "Reposo" });
      expect(await holder.employeeDocument.findUniqueOrThrow({ where: { id: documentId } })).toEqual(documentBefore);
      expect(await holder.auditLog.count({ where: { entity: "Novelty", entityId: novelty.id, action: "UPDATE" } })).toBe(1);
      // Lo ya generado y los cierres (con el CERRADO del mes) no cambian.
      expect(await generated()).toEqual(before);

      expect(await rowOf(MAR, novelty.id)).toMatchObject({ exportable: true, reasonCodes: [], fixes: [], "Fecha desde": "15/03/2027", "Fecha hasta": "17/03/2027", exportState: { status: "NEW", fileCount: 0 } });
      const result = await exportSelected({ period: MAR, noveltyIds: [novelty.id] });
      expect(result.batch).toMatchObject({ rowCount: 1, composition: { new: 1, reexportedUnchanged: 0, reexportedModified: 0 } });
      expect(await holder.finnegansExportBatchItem.findFirstOrThrow({ where: { batchId: result.batch.id, noveltyId: novelty.id } })).toMatchObject({ validFrom: "15/03/2027", validTo: "17/03/2027" });
    });

    it("corregir una ya exportada: queda modificada; los archivos, su descarga, el historial y los cierres no cambian", async () => {
      const exported = await holder.novelty.findFirstOrThrow({ where: { employeeId, noveltyTypeId: rangeType, fromDate: day("2027-03-15") } });
      expect((await rowOf(MAR, exported.id))!.exportState).toMatchObject({ status: "EXPORTED", fileCount: 1 });
      const before = await generated();
      const history = await service.getHistory({ period: MAR });

      await novelties.update(exported.id, { toDate: day("2027-03-18"), observation: "Reposo extendido" }, rrhh, audit());

      expect(await generated()).toEqual(before);
      expect(await service.getHistory({ period: MAR })).toEqual(history);
      expect(await holder.employeeDocument.findUniqueOrThrow({ where: { id: documentId } })).toMatchObject({ noveltyId: exported.id });
      expect(await rowOf(MAR, exported.id)).toMatchObject({ exportable: true, "Fecha hasta": "18/03/2027", exportState: { status: "MODIFIED", fileCount: 1 } });
    });

    it("período cerrado: un tipo que registra tiempo responde PERIOD_CLOSED (el período anterior o el nuevo) sin cambiar nada", async () => {
      const inClosed = await holder.novelty.create({ data: { employeeId: closedEmployeeId, noveltyTypeId: timedType, fromDate: day("2027-04-06"), toDate: day("2027-04-07"), status: "APROBADO" } });
      const inOpen = await holder.novelty.create({ data: { employeeId: closedEmployeeId, noveltyTypeId: timedType, fromDate: day("2027-05-04"), toDate: day("2027-05-05"), status: "APROBADO" } });
      const audits = await holder.auditLog.count({ where: { entity: "Novelty" } });
      const before = await generated();

      await expect(novelties.update(inClosed.id, { toDate: day("2027-04-08") }, rrhh, audit())).rejects.toMatchObject({ statusCode: 409, code: "PERIOD_CLOSED" });
      await expect(novelties.update(inOpen.id, { fromDate: day("2027-04-20"), toDate: day("2027-04-21") }, rrhh, audit())).rejects.toMatchObject({ statusCode: 409, code: "PERIOD_CLOSED" });

      expect(await holder.novelty.findUniqueOrThrow({ where: { id: inClosed.id } })).toEqual(inClosed);
      expect(await holder.novelty.findUniqueOrThrow({ where: { id: inOpen.id } })).toEqual(inOpen);
      expect(await holder.auditLog.count({ where: { entity: "Novelty" } })).toBe(audits);
      expect(await generated()).toEqual(before);
    });

    // §24.12 (revisión final): si el tipo admitía rango también se congela en el cierre CERRADO.
    it("§24.12: el cierre congela si el tipo admitía rango; cambiar el tipo después no cambia el período en ningún sentido ni lo generado", async () => {
      const JUN = "2027-06";
      const { buildClosureSnapshots } = await import("../workforce-management/closureSnapshot");
      const dayToRange = (await finnegansType("D2R65", { allowsDateRange: false })).id;
      const rangeToDay = (await finnegansType("R2D65", { allowsDateRange: true })).id;
      const single = (await holder.employee.create({ data: { legajo: "00811", dni: "30000811", firstName: "Ema", lastName: "Gil" } })).id;
      const ranged = (await holder.employee.create({ data: { legajo: "00812", dni: "30000812", firstName: "Leo", lastName: "Paz" } })).id;
      const singleDay = await holder.novelty.create({ data: { employeeId: single, noveltyTypeId: dayToRange, fromDate: day("2027-06-03"), toDate: null, status: "APROBADO" } });
      const openRange = await holder.novelty.create({ data: { employeeId: ranged, noveltyTypeId: rangeToDay, fromDate: day("2027-06-04"), toDate: null, status: "APROBADO" } });
      const snapshots = await buildClosureSnapshots(appPrisma, [single, ranged], JUN);
      const closures = await Promise.all([single, ranged].map((employeeId) => holder.monthlyTimeClosure.create({ data: { employeeId, period: JUN, status: "CERRADO", snapshot: snapshots.get(employeeId)! } })));
      expect((snapshots.get(single) as { finnegans: { types: unknown[] } }).finnegans.types).toEqual([expect.objectContaining({ noveltyTypeId: dayToRange, allowsDateRange: false })]);
      expect((snapshots.get(ranged) as { finnegans: { types: unknown[] } }).finnegans.types).toEqual([expect.objectContaining({ noveltyTypeId: rangeToDay, allowsDateRange: true })]);

      const singleRow = { exportable: true, reasonCodes: [], fixes: [], "Fecha desde": "03/06/2027", "Fecha hasta": "03/06/2027" };
      const blockedRow = { exportable: false, reasonCodes: ["MISSING_VALIDITY_TO_DATE"], fixes: ["NOVELTY"], "Fecha hasta": "" };
      expect(await rowOf(JUN, singleDay.id)).toMatchObject(singleRow);
      expect(await rowOf(JUN, openRange.id)).toMatchObject(blockedRow);
      await exportSelected({ period: JUN, noveltyIds: [singleDay.id] });
      const before = await generated();

      // Después del cierre: el de un día pasa a admitir rango y el de rango deja de admitirlo.
      await holder.noveltyType.update({ where: { id: dayToRange }, data: { allowsDateRange: true } });
      await holder.noveltyType.update({ where: { id: rangeToDay }, data: { allowsDateRange: false } });

      expect(await rowOf(JUN, singleDay.id)).toMatchObject({ ...singleRow, exportState: { status: "EXPORTED", fileCount: 1 } });
      expect(await rowOf(JUN, openRange.id)).toMatchObject(blockedRow);
      expect(await generated()).toEqual(before);

      // Control: reabierto, el período vuelve a la configuración vigente (D16).
      await holder.monthlyTimeClosure.update({ where: { id: closures[0]!.id }, data: { status: "ABIERTO" } });
      await holder.monthlyTimeClosure.update({ where: { id: closures[1]!.id }, data: { status: "ABIERTO" } });
      expect(await rowOf(JUN, singleDay.id)).toMatchObject({ exportable: false, reasonCodes: ["MISSING_VALIDITY_TO_DATE"], "Fecha hasta": "" });
      expect(await rowOf(JUN, openRange.id)).toMatchObject({ exportable: true, "Fecha hasta": "04/06/2027" });
    });

    it("§24.12: un snapshot anterior sin el dato no se completa ni se infiere del tipo vigente (en ningún sentido) y no se modifica", async () => {
      const JUL = "2027-07";
      const legacyType = (await finnegansType("LEG65", { allowsDateRange: false })).id;
      const employee = (await holder.employee.create({ data: { legajo: "00813", dni: "30000813", firstName: "Ada", lastName: "Sol" } })).id;
      const novelty = await holder.novelty.create({ data: { employeeId: employee, noveltyTypeId: legacyType, fromDate: day("2027-07-05"), toDate: null, status: "APROBADO" } });
      // Congelado antes de §24.12: sin `allowsDateRange`.
      const frozenType = { noveltyTypeId: legacyType, name: "Tipo LEG65", status: "ACTIVO", exportsToFinnegans: true, finnegansCode: "LEG65", finnegansValueUnit: "FIXED_ZERO", finnegansRequiresValidity: true, coverageMode: "NONE", finnegansPeriodStrategy: null, finnegansIncludeDescription: false };
      const closure = await holder.monthlyTimeClosure.create({ data: { employeeId: employee, period: JUL, status: "CERRADO", snapshot: { accounting: {}, finnegans: { model: "FINNEGANS_CONFIG_V1", types: [frozenType] } } } });
      const unknownRow = { exportable: false, reasonCodes: ["MISSING_VALIDITY_TO_DATE"], fixes: [], "Fecha hasta": "" };

      expect(await rowOf(JUL, novelty.id)).toMatchObject(unknownRow);
      await holder.noveltyType.update({ where: { id: legacyType }, data: { allowsDateRange: true } });
      expect(await rowOf(JUL, novelty.id)).toMatchObject(unknownRow);
      expect(await holder.monthlyTimeClosure.findUniqueOrThrow({ where: { id: closure.id } })).toEqual(closure);
    });

    it("período cerrado: un tipo sin tiempo no cuenta para el cierre (§6.3) — se corrige y el snapshot del cierre queda igual", async () => {
      const novelty = await holder.novelty.create({ data: { employeeId: closedEmployeeId, noveltyTypeId: dayType, fromDate: day("2027-04-09"), toDate: null, status: "APROBADO" } });
      const closure = await holder.monthlyTimeClosure.findFirstOrThrow({ where: { employeeId: closedEmployeeId, period: APR } });
      await novelties.update(novelty.id, { observation: "Aclaración" }, rrhh, audit());
      expect(await holder.monthlyTimeClosure.findUniqueOrThrow({ where: { id: closure.id } })).toEqual(closure);
      expect(await holder.novelty.findUniqueOrThrow({ where: { id: novelty.id } })).toMatchObject({ observation: "Aclaración", toDate: null });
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
    const ok = await exportSelected({ reexportReason: "Descripción larga", noveltyIds: [novelty.id] });
    const item = await holder.finnegansExportBatchItem.findFirstOrThrow({ where: { batchId: ok.batch.id, legajo: "00789" } });
    expect(item.description).toBe(long);
    expect(item.description).toHaveLength(800);

    await holder.novelty.update({ where: { id: novelty.id }, data: { observation: "é".repeat(4_111) } });
    const batches = await holder.finnegansExportBatch.count();
    const audits = await holder.auditLog.count({ where: { entity: "FinnegansExport" } });
    const tooLong = { statusCode: 422, code: "FINNEGANS_EXPORT_XLS_CELL_TOO_LONG", details: { column: "DESCRIPCION", length: 4_111, maxLength: 4_110 } };
    await expect(service.reviewSelection({ period: PERIOD, format: "XLS", noveltyIds: [novelty.id] })).rejects.toMatchObject(tooLong);
    await expect(exportRequest({ period: PERIOD, format: "XLS", noveltyIds: [novelty.id], idempotencyKey: randomUUID(), confirmationFingerprint: "0".repeat(64), acknowledgePreviouslyExported: true, reexportReason: "Demasiado larga" }))
      .rejects.toMatchObject(tooLong);
    expect(await holder.finnegansExportBatch.count()).toBe(batches);
    expect(await holder.auditLog.count({ where: { entity: "FinnegansExport" } })).toBe(audits);
  });
});
