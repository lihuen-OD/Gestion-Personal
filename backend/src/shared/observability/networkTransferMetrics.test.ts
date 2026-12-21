import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { env } from "../../config/env";
import express, { Router } from "express";
import type { AddressInfo } from "node:net";
import { networkTransferScope } from "../../middlewares/networkTransferScope";
import {
  _setNetworkTransferRandomForTests,
  estimateResultSize,
  getNetworkTransferSnapshot,
  recordTransferQuery,
  resetNetworkTransferMetrics,
  withTransferScope,
} from "./networkTransferMetrics";

const original = { enabled: env.NETWORK_TRANSFER_METRICS_ENABLED, rate: env.NETWORK_TRANSFER_METRICS_SAMPLE_RATE };

beforeEach(() => {
  env.NETWORK_TRANSFER_METRICS_ENABLED = true;
  env.NETWORK_TRANSFER_METRICS_SAMPLE_RATE = 1;
  _setNetworkTransferRandomForTests(() => 0);
  resetNetworkTransferMetrics();
});

afterEach(() => {
  env.NETWORK_TRANSFER_METRICS_ENABLED = original.enabled;
  env.NETWORK_TRANSFER_METRICS_SAMPLE_RATE = original.rate;
  _setNetworkTransferRandomForTests(Math.random);
  resetNetworkTransferMetrics();
});

const scope = (label: string) => getNetworkTransferSnapshot().scopes.find((item) => item.scope === label);

describe("NT1 networkTransferMetrics", () => {
  it("la estimación coincide con el largo del JSON para valores planos", () => {
    const value = [{ id: "abc", n: 12, ok: true, none: null }, { id: "ñandú", n: 3, ok: false, none: null }];
    const json = Buffer.byteLength(JSON.stringify(value));
    const estimate = estimateResultSize(value);
    expect(estimate.rows).toBe(2);
    expect(estimate.truncated).toBe(false);
    expect(estimate.bytes).toBe(json);
  });

  it("binarios cuentan sus bytes y fechas un ISO entre comillas", () => {
    expect(estimateResultSize({ photo: Buffer.alloc(1000) }).bytes).toBe(2 + "photo".length + 3 + 1000);
    expect(estimateResultSize(new Date()).bytes).toBe(JSON.stringify(new Date()).length);
  });

  it("agrega por alcance anidado y operación, sin guardar resultados", async () => {
    await withTransferScope("maintenance", async () => {
      recordTransferQuery("Employee.findMany", 5, [{ secret: "Juan Pérez" }, { secret: "Ana" }]);
      await withTransferScope("rotation.loadConfiguration", async () => {
        recordTransferQuery("$queryRaw", 2, [{ a: 1 }]);
      });
    });
    const outer = scope("maintenance")!;
    expect(outer.runs).toBe(1);
    expect(outer.operations[0]).toMatchObject({ operation: "Employee.findMany", calls: 1, rows: 2 });
    const inner = scope("maintenance > rotation.loadConfiguration")!;
    expect(inner.operations[0]).toMatchObject({ operation: "$queryRaw", calls: 1, rows: 1 });
    expect(JSON.stringify(getNetworkTransferSnapshot())).not.toContain("Juan");
  });

  it("extrapola el tamaño de las consultas no muestreadas", () => {
    let call = 0;
    _setNetworkTransferRandomForTests(() => (call++ % 2 === 0 ? 0 : 0.99));
    env.NETWORK_TRANSFER_METRICS_SAMPLE_RATE = 0.5;
    for (let index = 0; index < 4; index += 1) recordTransferQuery("Employee.findMany", 1, [{ id: "x" }]);
    const operation = scope("unscoped")!.operations[0]!;
    expect(operation.calls).toBe(4);
    expect(operation.sampledCalls).toBe(2);
    expect(operation.estimatedBytes).toBe(estimateResultSize([{ id: "x" }]).bytes * 4);
  });

  it("una promesa diferida (como PrismaPromise) se registra en el alcance que la espera", async () => {
    const lazy = { then: (resolve: (value: unknown) => void) => { recordTransferQuery("$queryRaw", 1, [{ one: 1 }]); resolve([{ one: 1 }]); } };
    await withTransferScope("manual.raw", () => lazy as unknown as Promise<unknown>);
    expect(scope("manual.raw")!.operations[0]).toMatchObject({ operation: "$queryRaw", calls: 1 });
    expect(scope("unscoped")).toBeUndefined();
  });

  it("apagada, withTransferScope sólo ejecuta y no registra", async () => {
    env.NETWORK_TRANSFER_METRICS_ENABLED = false;
    expect(await withTransferScope("maintenance", async () => 7)).toBe(7);
    expect(getNetworkTransferSnapshot().scopes).toHaveLength(0);
  });

  it("extrapola sin sesgo una operación infrecuente (hallazgo Codex P2)", () => {
    // Una sola consulta de tamaño fijo por ventana, p = 0,2, 20 000 ventanas
    // con un generador determinístico: el promedio estimado converge al real.
    // El extrapolador anterior aportaba el tamaño sólo en el 20 % de las
    // ventanas (promedio ≈ 20 % del real).
    let seed = 42;
    _setNetworkTransferRandomForTests(() => ((seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648) / 2_147_483_648));
    env.NETWORK_TRANSFER_METRICS_SAMPLE_RATE = 0.2;
    const value = [{ payload: "x".repeat(990) }];
    const real = estimateResultSize(value).bytes;
    let total = 0;
    const windows = 20_000;
    for (let index = 0; index < windows; index += 1) {
      resetNetworkTransferMetrics();
      recordTransferQuery("ShiftRotation.findMany", 1, value);
      total += getNetworkTransferSnapshot().totals.estimatedBytes;
    }
    expect(Math.abs(total / windows - real) / real).toBeLessThan(0.03);
  });

  it("muestreo sistemático: con tamaños homogéneos la ventana es exacta con cualquier desfase", () => {
    env.NETWORK_TRANSFER_METRICS_SAMPLE_RATE = 0.2;
    const value = [{ payload: "y".repeat(500) }];
    for (const offset of [0, 0.3, 0.5, 0.99]) {
      resetNetworkTransferMetrics();
      _setNetworkTransferRandomForTests(() => offset);
      for (let index = 0; index < 40; index += 1) recordTransferQuery("ShiftRotation.findMany", 1, value);
      const operation = scope("unscoped")!.operations[0]!;
      expect(operation.sampledCalls).toBe(8);
      expect(operation.estimatedBytes).toBe(estimateResultSize(value).bytes * 40);
    }
  });

  it("una sola llamada medida con peso k es una estimación, nunca exacta (2.ª revisión Codex P2)", () => {
    _setNetworkTransferRandomForTests(() => 0);
    env.NETWORK_TRANSFER_METRICS_SAMPLE_RATE = 0.2;
    recordTransferQuery("User.findUnique", 1, { id: "y" });
    const weighted = scope("unscoped")!.operations[0]!;
    expect(weighted).toMatchObject({ calls: 1, sampledCalls: 1, exact: false, lowConfidence: true });
    expect(weighted.estimatedBytes).toBe(estimateResultSize({ id: "y" }).bytes * 5);

    resetNetworkTransferMetrics();
    env.NETWORK_TRANSFER_METRICS_SAMPLE_RATE = 1;
    recordTransferQuery("User.findUnique", 1, { id: "y" });
    expect(scope("unscoped")!.operations[0]).toMatchObject({ calls: 1, sampledCalls: 1, exact: true, lowConfidence: false, estimatedBytes: estimateResultSize({ id: "y" }).bytes });
  });

  it("marca de baja confianza a una operación con pocas muestras", () => {
    let call = 0;
    _setNetworkTransferRandomForTests(() => (call++ === 0 ? 0 : 0.99));
    env.NETWORK_TRANSFER_METRICS_SAMPLE_RATE = 0.2;
    for (let index = 0; index < 3; index += 1) recordTransferQuery("Employee.findMany", 1, [{ id: "x" }]);
    expect(scope("unscoped")!.operations[0]).toMatchObject({ calls: 3, sampledCalls: 1, exact: false, lowConfidence: true });
    expect(scope("unscoped")!.lowConfidenceOperations).toBe(1);
  });

  it("el recorrido respeta el tope al apilar: nunca lee más elementos que el presupuesto (2.ª revisión Codex P3)", () => {
    let reads = 0;
    const huge = new Proxy(new Array(1_000_000).fill(1), {
      get(targetArray, property, receiver) {
        if (typeof property === "string" && /^\d+$/.test(property)) reads += 1;
        return Reflect.get(targetArray, property, receiver);
      },
    });
    const estimate = estimateResultSize(huge, 1_000);
    expect(estimate.truncated).toBe(true);
    expect(reads).toBeLessThanOrEqual(1_000);
    expect(estimate.rows).toBe(1_000_000);

    let keyReads = 0;
    const wide: Record<string, number> = {};
    for (let index = 0; index < 5_000; index += 1) wide[`k${index}`] = index;
    const counted = new Proxy(wide, { get: (target, key) => ((keyReads += 1), Reflect.get(target, key)) });
    expect(estimateResultSize(counted, 100).truncated).toBe(true);
    expect(keyReads).toBeLessThanOrEqual(100);
  });
});

describe("NT1 alcance HTTP: sólo patrones registrados (hallazgo Codex P1)", () => {
  it("etiqueta con el patrón de la ruta y nunca con segmentos del usuario", async () => {
    const app = express();
    app.use(networkTransferScope);
    const employees = Router();
    employees.get("/:id", (_req, res) => {
      recordTransferQuery("Employee.findUnique", 1, { id: "1" });
      res.json({});
    });
    employees.get("/fail/:id", (_req, _res, next) => {
      recordTransferQuery("Employee.findFirst", 1, null);
      next(new Error("boom"));
    });
    const regimes = Router();
    regimes.get("/", (_req, res) => {
      recordTransferQuery("EmployeeWorkRegime.findMany", 1, []);
      res.json([]);
    });
    const api = Router();
    api.use("/employees", employees);
    api.use("/employees/:employeeId/work-regimes", regimes);
    // Montaje que no es un patrón de texto: su etiqueta no puede determinarse.
    const odd = Router();
    odd.get("/:id", (_req, res) => res.json({}));
    api.use(/^\/ra(ro)?/, odd);
    app.use("/api", api);
    app.use(((_error, _req, res, _next) => res.status(500).end()) as express.ErrorRequestHandler);

    const server = app.listen(0);
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      for (const path of ["/api/employees/apellido", "/api/employees/Perez/work-regimes?search=Juan", "/api/nombre-libre", "/api/employees/fail/Lopez", "/api/employees/employee/work-regimes", "/API/EMPLOYEES/Mayus", "/api/raro/Gomez"]) {
        await fetch(`${base}${path}`);
      }
      // `finish` puede llegar un instante después de la respuesta.
      await new Promise((resolve) => setTimeout(resolve, 20));
    } finally {
      server.close();
    }

    const labels = getNetworkTransferSnapshot().scopes.map((item) => item.scope).sort();
    expect(labels).toEqual([
      "http GET (unmatched)",
      "http GET /api/employees/:employeeId/work-regimes",
      "http GET /api/employees/:id",
      "http GET /api/employees/fail/:id",
    ]);
    // El valor `employee` (contenido en el literal `employees`) y las mayúsculas
    // recibidas no alteran el patrón registrado (2.ª revisión Codex P2).
    expect(scope("http GET /api/employees/:employeeId/work-regimes")!.runs).toBe(2);
    expect(scope("http GET /api/employees/:id")!.runs).toBe(2);
    expect(scope("http GET (unmatched)")!.runs).toBe(2);
    expect(scope("http GET /api/employees/:employeeId/work-regimes")!.operations[0]).toMatchObject({ operation: "EmployeeWorkRegime.findMany", calls: 2 });
    expect(scope("http GET /api/employees/fail/:id")!.operations[0]).toMatchObject({ operation: "Employee.findFirst", calls: 1 });
    const serialized = JSON.stringify(getNetworkTransferSnapshot());
    for (const userText of ["apellido", "Perez", "Juan", "nombre-libre", "Lopez", "Mayus", "EMPLOYEES", "raro", "Gomez"]) expect(serialized).not.toContain(userText);
  });

  it("rutas inexistentes no agregan alcances: todas comparten la etiqueta fija", async () => {
    const app = express();
    app.use(networkTransferScope);
    const server = app.listen(0);
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      for (let index = 0; index < 20; index += 1) await fetch(`${base}/api/x${index}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    } finally {
      server.close();
    }
    expect(getNetworkTransferSnapshot().scopes.map((item) => [item.scope, item.runs])).toEqual([["http GET (unmatched)", 20]]);
  });
});

describe("NT1 requests cancelados (2.ª revisión Codex P2)", () => {
  it("cuenta las consultas de un request cortado por el cliente, incluidas las que terminan después, una sola vez", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let handlerDone!: () => void;
    const finished = new Promise<void>((resolve) => (handlerDone = resolve));
    const app = express();
    app.use(networkTransferScope);
    app.get("/api/slow/:id", async (_req, res) => {
      recordTransferQuery("Employee.findMany", 1, [{ id: "a" }]);
      await gate;
      // Termina después de que el cliente cortó.
      recordTransferQuery("TimeEntry.findMany", 1, [{ id: "b" }]);
      if (!res.writableEnded) res.end();
      handlerDone();
    });
    app.get("/api/fast", (_req, res) => {
      recordTransferQuery("User.findMany", 1, []);
      res.json({});
    });
    const server = app.listen(0);
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const controller = new AbortController();
      const pendingRequest = fetch(`${base}/api/slow/Perez`, { signal: controller.signal }).catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 50));
      controller.abort();
      await pendingRequest;
      await new Promise((resolve) => setTimeout(resolve, 50));
      release();
      await finished;
      await fetch(`${base}/api/fast`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    } finally {
      server.close();
    }
    const slow = scope("http GET /api/slow/:id")!;
    expect(slow.runs).toBe(1);
    expect(slow.operations.map((item) => [item.operation, item.calls]).sort()).toEqual([["Employee.findMany", 1], ["TimeEntry.findMany", 1]]);
    // Respuesta normal: `finish` y `close` llegan los dos, se cuenta una vez.
    expect(scope("http GET /api/fast")).toMatchObject({ runs: 1, queries: 1 });
  });
});
