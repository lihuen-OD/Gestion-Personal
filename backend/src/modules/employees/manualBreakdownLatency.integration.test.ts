/**
 * Carga manual de conceptos (habitual y como responsable de un concepto) bajo
 * LATENCIA ALTA de base, como Neon visto desde un entorno lejano (~350 ms por
 * viaje de ida y vuelta). Reproduce el P2028 "Transaction not found" que se
 * vio en pre-development al guardar 03:00 de Colectivo: la transacción
 * interactiva superaba el timeout por defecto de Prisma (5 s).
 *
 * Un proxy TCP local entre la app y PostgreSQL demora cada respuesta del
 * servidor y cuenta los viajes de ida y vuelta (mensajes ReadyForQuery) que
 * ocurren DENTRO de una transacción (estado 'T'), incluidos locks crudos,
 * BEGIN y COMMIT, que las métricas de modelo de Prisma no ven.
 *
 * Opt-in: sólo corre con `MANUAL_BREAKDOWN_LATENCY_IT_DATABASE_URL` →
 * `localhost`, base `clock_it*` PROPIA con el schema de este commit. VACÍA la
 * base al empezar. Nunca usa el DATABASE_URL del .env.
 */
import net from "node:net";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const url = process.env.MANUAL_BREAKDOWN_LATENCY_IT_DATABASE_URL;

const LATENCY_MS = 350;
const DATE = "2026-12-05";
const PERIOD = "2026-12";
// Sentencias que completa la transacción del guardado (BEGIN y COMMIT
// incluidos). Una consulta redundante nueva dentro de ella rompe el presupuesto.
const HABITUAL_SAVE_STATEMENTS = 16;
// + permiso del responsable retenido (FOR SHARE) y revisión vigente de la celda.
const ASSIGNED_SAVE_STATEMENTS = 19;

/** `statements`: sentencias ejecutadas (BEGIN y COMMIT incluidos), sin importar si ya estaban preparadas. */
type Transaction = { startedAt: number; endedAt: number; roundTrips: number; statements: number };

/** Proxy PostgreSQL con demora por respuesta y conteo de viajes dentro de transacciones. */
function startLatencyProxy(target: { host: string; port: number }) {
  const state = { latencyMs: 0, transactions: [] as Transaction[] };
  const sockets = new Set<net.Socket>();
  const server = net.createServer((client) => {
    const upstream = net.connect(target.port, target.host);
    sockets.add(client);
    sockets.add(upstream);
    client.pipe(upstream);
    let buffer = Buffer.alloc(0);
    let open: Transaction | null = null;
    let completed = 0;
    let releaseAt = 0;
    upstream.on("data", (chunk) => {
      // Mensajes del servidor: tipo (1 byte) + largo (int32, incluye el largo).
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 5) {
        const length = buffer.readInt32BE(1);
        if (buffer.length < 1 + length) break;
        if (String.fromCharCode(buffer[0]!) === "C") completed += 1; // CommandComplete
        if (String.fromCharCode(buffer[0]!) === "Z") {
          const status = String.fromCharCode(buffer[5]!);
          const now = Date.now();
          if (status === "T" || status === "E") {
            open ??= { startedAt: now, endedAt: now, roundTrips: 0, statements: 0 };
            open.roundTrips += 1;
            open.statements += completed;
          } else if (open) {
            open.roundTrips += 1; // COMMIT / ROLLBACK
            open.statements += completed;
            open.endedAt = now;
            state.transactions.push(open);
            open = null;
          }
          completed = 0;
        }
        buffer = buffer.subarray(1 + length);
      }
      // Cada respuesta llega `latencyMs` después, en orden.
      releaseAt = Math.max(Date.now() + state.latencyMs, releaseAt);
      setTimeout(() => client.write(chunk), releaseAt - Date.now());
    });
    const close = () => { client.destroy(); upstream.destroy(); };
    client.on("error", close);
    upstream.on("error", close);
    client.on("close", close);
    upstream.on("close", close);
  });
  return {
    state,
    listen: () => new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as net.AddressInfo).port))),
    close: () => new Promise<void>((resolve) => { for (const socket of sockets) socket.destroy(); server.close(() => resolve()); }),
  };
}

type Modules = {
  prisma: typeof import("../../shared/prisma/client").prisma;
  employees: typeof import("./employees.service").employeesService;
  assigned: typeof import("../hour-concepts/assignedHourConcepts.service").assignedHourConceptsService;
  options: typeof import("./employees.repository").MANUAL_BREAKDOWN_TRANSACTION_OPTIONS;
};

describe.skipIf(!url)("Carga manual de conceptos con latencia alta de base (P2028)", () => {
  let m: Modules;
  let holder: PrismaClient;
  let proxy: ReturnType<typeof startLatencyProxy>;
  let rrhh: Express.AuthUser;
  let granja: Express.AuthUser;
  const ids: Record<string, string> = {};

  /** Corre `operation` con latencia y devuelve la transacción (única) que abrió. */
  async function underLatency<T>(operation: () => Promise<T>) {
    proxy.state.transactions = [];
    proxy.state.latencyMs = LATENCY_MS;
    const startedAt = Date.now();
    try {
      const result = await operation();
      const writes = proxy.state.transactions.filter((tx) => tx.roundTrips > 2);
      expect(writes).toHaveLength(1);
      const tx = writes[0]!;
      return { result, tx, txMs: tx.endedAt - tx.startedAt, totalMs: Date.now() - startedAt };
    } finally {
      proxy.state.latencyMs = 0;
    }
  }

  const manual = (employeeKey: string) =>
    holder.hourConceptBreakdown.findMany({ where: { employeeId: ids[employeeKey]!, hourConceptId: ids.colectivo!, source: "MANUAL" }, select: { minutes: true } });

  beforeAll(async () => {
    const parsed = new URL(url!);
    if (!["localhost", "127.0.0.1"].includes(parsed.hostname) || !parsed.pathname.slice(1).startsWith("clock_it")) {
      throw new Error("MANUAL_BREAKDOWN_LATENCY_IT_DATABASE_URL debe ser localhost/clock_it*.");
    }
    proxy = startLatencyProxy({ host: parsed.hostname, port: Number(parsed.port || 5432) });
    const proxied = new URL(url!);
    proxied.hostname = "127.0.0.1";
    proxied.port = String(await proxy.listen());
    proxied.searchParams.set("sslmode", "disable");
    process.env.DATABASE_URL = proxied.toString();
    delete (globalThis as { prisma?: unknown }).prisma;
    const [{ prisma }, { employeesService }, { assignedHourConceptsService }, { MANUAL_BREAKDOWN_TRANSACTION_OPTIONS }] = await Promise.all([
      import("../../shared/prisma/client"),
      import("./employees.service"),
      import("../hour-concepts/assignedHourConcepts.service"),
      import("./employees.repository"),
    ]);
    m = { prisma, employees: employeesService, assigned: assignedHourConceptsService, options: MANUAL_BREAKDOWN_TRANSACTION_OPTIONS };
    const [connected] = await prisma.$queryRawUnsafe<Array<{ db: string }>>("SELECT current_database() AS db");
    if (!connected?.db.startsWith("clock_it")) throw new Error(`La app quedó conectada a ${connected?.db}, no a clock_it*: se aborta sin escribir.`);
    holder = new PrismaClient({ datasourceUrl: url });
    const tables = await holder.$queryRawUnsafe<Array<{ name: string }>>(`SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`);
    await holder.$executeRawUnsafe(`TRUNCATE TABLE ${tables.map((table) => `"${table.name}"`).join(", ")}`);

    ids.normal = (await holder.hourConcept.create({ data: { code: "HC-NORMAL", name: "Hora normal", kind: "NORMAL", systemRole: "NORMAL_BASE" } })).id;
    // Colectivo como en pre-development: adicional, automático + manual (el caso con más validaciones).
    ids.colectivo = (await holder.hourConcept.create({ data: { code: "HC-COLECTIVO", name: "Colectivo", kind: "TRANSPORTE", loadMode: "BOTH", workTreatment: "ADDITIVE_TO_WORKED_TOTAL" } })).id;
    await holder.hourConceptRule.create({ data: { hourConceptId: ids.colectivo!, startTime: "19:00", endTime: "20:00" } });
    const rrhhUser = await holder.user.create({ data: { name: "RRHH", email: "rrhh-latency@example.com", passwordHash: "x", role: "NIVEL_1_RRHH" } });
    const granjaUser = await holder.user.create({ data: { name: "Granja", email: "granja-latency@example.com", passwordHash: "x", role: "NIVEL_3_CARGA_HORARIA" } });
    rrhh = { id: rrhhUser.id, role: "NIVEL_1_RRHH" } as Express.AuthUser;
    granja = { id: granjaUser.id, role: "NIVEL_3_CARGA_HORARIA" } as Express.AuthUser;
    for (const [index, key] of ["habitual", "corregido", "asignado"].entries()) {
      ids[key] = (await holder.employee.create({ data: { legajo: `LAT-${index}`, cuil: `20-6${index}`, dni: `6${index}000000`, firstName: "Prueba", lastName: key } })).id;
      await holder.employeeHourConcept.createMany({ data: [{ employeeId: ids[key]!, hourConceptId: ids.normal! }, { employeeId: ids[key]!, hourConceptId: ids.colectivo! }] });
    }
    // Granja es responsable de cargar Colectivo para todos los habilitados.
    await holder.hourConceptResponsible.create({ data: { hourConceptId: ids.colectivo!, userId: granjaUser.id, coversAllEmployees: true } });
  }, 60_000);

  afterAll(async () => {
    await m?.prisma.$disconnect();
    await holder?.$disconnect();
    await proxy?.close();
    delete (globalThis as { prisma?: unknown }).prisma;
  });

  /** Revisión que ve Granja en su grilla: un responsable siempre la envía. */
  async function assignedRevision() {
    const { data } = await m.assigned.grid(ids.colectivo!, { period: PERIOD, page: 1, take: 25, sortOrder: "asc" }, granja);
    const item = data.items.find((row) => row.employee.id === ids.asignado);
    const revisions = item!.editRevisionByDay as Record<string, string>;
    return revisions[String(Number(DATE.slice(8)))] ?? revisions[DATE.slice(8)]!;
  }

  const report = (label: string, run: { tx: Transaction; txMs: number; totalMs: number }) =>
    console.info(JSON.stringify({ label, latencyMs: LATENCY_MS, txStatements: run.tx.statements, txRoundTrips: run.tx.roundTrips, txMs: run.txMs, requestMs: run.totalMs }));

  it("la configuración de la transacción cubre la latencia medida con margen", () => {
    // Peor caso medido (asignado con revisión, sentencias sin preparar): ~12 s.
    expect(m.options.timeout).toBeGreaterThanOrEqual(24_000);
    expect(m.options.maxWait).toBeGreaterThanOrEqual(5_000);
    expect(m.options.isolationLevel).toBe("ReadCommitted");
  });

  it("carga habitual: guarda 03:00 de Colectivo aunque la transacción supere los 5 s por defecto de Prisma", async () => {
    const run = await underLatency(() => m.employees.upsertManualHourConceptBreakdown(ids.habitual!, { date: DATE, hourConceptId: ids.colectivo!, minutes: 180 }, rrhh, { userId: rrhh.id }));
    report("habitual:guardar", run);
    expect(await manual("habitual")).toEqual([{ minutes: 180 }]);
    expect(run.txMs).toBeGreaterThan(5_000); // condición del P2028 original
    expect(run.txMs).toBeLessThan(m.options.timeout);
    expect(run.tx.statements).toBe(HABITUAL_SAVE_STATEMENTS);
  }, 90_000);

  it("carga habitual: corrige (UPDATE) y restaura el cálculo automático", async () => {
    // Legajo propio y corrección previa creada acá, sin latencia: no depende de otra prueba.
    const manualRows = () => holder.hourConceptBreakdown.findMany({ where: { employeeId: ids.corregido!, hourConceptId: ids.colectivo!, source: "MANUAL" }, select: { id: true, minutes: true } });
    await m.employees.upsertManualHourConceptBreakdown(ids.corregido!, { date: DATE, hourConceptId: ids.colectivo!, minutes: 180 }, rrhh, { userId: rrhh.id });
    const [existing] = await manualRows();
    expect(existing).toMatchObject({ minutes: 180 });

    const update = await underLatency(() => m.employees.upsertManualHourConceptBreakdown(ids.corregido!, { date: DATE, hourConceptId: ids.colectivo!, minutes: 120 }, rrhh, { userId: rrhh.id }));
    report("habitual:corregir", update);
    // UPDATE de la misma fila, no un alta nueva.
    expect(await manualRows()).toEqual([{ id: existing!.id, minutes: 120 }]);
    expect(update.txMs).toBeLessThan(m.options.timeout);
    const revoke = await underLatency(() => m.employees.revokeManualHourConceptBreakdown(ids.corregido!, { date: DATE, hourConceptId: ids.colectivo!, observation: "Volver al automático" }, rrhh, { userId: rrhh.id }));
    report("habitual:restaurar", revoke);
    expect(revoke.result).toEqual({ revoked: true });
    expect(await manualRows()).toEqual([]);
    expect(revoke.txMs).toBeLessThan(m.options.timeout);
  }, 120_000);

  it("concepto asignado (Granja, responsable de Colectivo): guarda 03:00 y restaura", async () => {
    const saveRevision = await assignedRevision();
    const save = await underLatency(() => m.assigned.save({ hourConceptId: ids.colectivo!, employeeId: ids.asignado! }, { date: DATE, minutes: 180, expectedRevision: saveRevision }, granja, { userId: granja.id }));
    report("asignado:guardar", save);
    expect(save.result).toEqual({ saved: true });
    expect(await manual("asignado")).toEqual([{ minutes: 180 }]);
    expect(save.txMs).toBeGreaterThan(5_000);
    expect(save.txMs).toBeLessThan(m.options.timeout);
    expect(save.tx.statements).toBe(ASSIGNED_SAVE_STATEMENTS);
    const revokeRevision = await assignedRevision();
    const revoke = await underLatency(() => m.assigned.revoke({ hourConceptId: ids.colectivo!, employeeId: ids.asignado! }, { date: DATE, expectedRevision: revokeRevision }, granja, { userId: granja.id }));
    report("asignado:restaurar", revoke);
    expect(revoke.result).toEqual({ revoked: true });
    expect(await manual("asignado")).toEqual([]);
  }, 120_000);
});
