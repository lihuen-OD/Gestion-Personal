import { AsyncLocalStorage } from "node:async_hooks";
import { performance } from "node:perf_hooks";
import { env } from "../../config/env";

/**
 * NT1 (docs/performance/NETWORK_TRANSFER_NT1.md): medición del volumen que
 * cada endpoint, worker y proceso automático trae de PostgreSQL.
 *
 * - Desactivada por defecto (NETWORK_TRANSFER_METRICS_ENABLED). Apagada, la
 *   extensión de Prisma sólo evalúa un booleano y no hay AsyncLocalStorage.
 * - Agrega en memoria por (alcance, operación). Nunca persiste en la base ni
 *   guarda SQL, argumentos, IDs ni resultados: sólo contadores.
 * - Tamaño ESTIMADO: lo que pesaría el resultado ya decodificado como JSON
 *   (más los bytes de los binarios). No es el tráfico real de red (protocolo
 *   de PostgreSQL, TLS, metadatos de columnas, sentencias preparadas, BEGIN y
 *   COMMIT); la prueba reproducible mide ese tráfico real con un proxy TCP y
 *   reporta la relación entre ambos.
 * - Conteo, duración y filas se registran siempre; el tamaño sólo en las
 *   consultas muestreadas: una de cada k = 1/p (NETWORK_TRANSFER_METRICS_SAMPLE_RATE
 *   = p) por operación, desde un desfase al azar, con peso k: estimador sin
 *   sesgo (Horvitz-Thompson). Una operación con pocas muestras se marca
 *   `lowConfidence`.
 * - Etiquetas: nombres fijos en el código y, en HTTP, el patrón de la ruta
 *   registrada (middlewares/networkTransferScope.ts).
 */

export type TransferOperationStats = {
  calls: number;
  durationMs: number;
  maxDurationMs: number;
  rows: number;
  sampledCalls: number;
  // Horvitz-Thompson: cada muestra suma bytes / probabilidad de inclusión.
  weightedBytes: number;
  maxSampledBytes: number;
  // Muestras con peso > 1: si hay alguna, el total es una estimación.
  weightedSamples: number;
  // Muestreo sistemático: llamadas que faltan para la próxima medición.
  sampleCountdown: number;
};

type ScopeStats = {
  runs: number;
  runDurationMs: number;
  operations: Map<string, TransferOperationStats>;
};

type ScopeTable = Map<string, ScopeStats>;

/**
 * Buffer de un request HTTP: la ruta registrada recién se conoce al terminar,
 * así que hasta entonces se acumula aparte con etiquetas relativas ("" = raíz
 * del request). Al terminar (`finish` o `close`) recibe su etiqueta una sola
 * vez; lo que llegue después (consultas que terminan tras una cancelación) va
 * directo a las métricas con esa etiqueta.
 */
type RequestBuffer = { table: ScopeTable; label?: string };
type ScopeContext = { label: string; request?: RequestBuffer };

const OVERFLOW_KEY = "(other)";
const MAX_SCOPES = 300;
const MAX_OPERATIONS_PER_SCOPE = 100;
// Tope de nodos por estimación: un resultado más grande se reporta truncado
// (cota inferior) en vez de gastar CPU sin límite.
const MAX_ESTIMATION_NODES = 500_000;
// Por debajo de estas muestras el tamaño de una operación es poco confiable.
const LOW_CONFIDENCE_SAMPLES = 5;

const storage = new AsyncLocalStorage<ScopeContext>();
const scopes: ScopeTable = new Map();
const overhead = { estimations: 0, estimationMs: 0, truncatedEstimations: 0, recordMs: 0, records: 0 };
let windowStartedAt = Date.now();
let random: () => number = Math.random;

export function isNetworkTransferMetricsEnabled(): boolean {
  return env.NETWORK_TRANSFER_METRICS_ENABLED;
}

/** k = 1/p redondeado: se mide una de cada k llamadas de cada operación. */
function samplingStride() {
  return Math.max(1, Math.round(1 / env.NETWORK_TRANSFER_METRICS_SAMPLE_RATE));
}

function emptyScope(): ScopeStats {
  return { runs: 0, runDurationMs: 0, operations: new Map() };
}

function emptyOperation(): TransferOperationStats {
  // Desfase inicial al azar en [0, k): cada llamada tiene probabilidad 1/k
  // de medirse, pero la cantidad de muestras es casi fija (calls / k).
  return { calls: 0, durationMs: 0, maxDurationMs: 0, rows: 0, sampledCalls: 0, weightedBytes: 0, maxSampledBytes: 0, weightedSamples: 0, sampleCountdown: Math.floor(random() * samplingStride()) };
}

function scopeStats(table: ScopeTable, label: string): ScopeStats {
  let stats = table.get(label);
  if (stats) return stats;
  const key = table.size >= MAX_SCOPES ? OVERFLOW_KEY : label;
  stats = table.get(key);
  if (!stats) {
    stats = emptyScope();
    table.set(key, stats);
  }
  return stats;
}

function operationStats(scope: ScopeStats, operation: string): TransferOperationStats {
  let stats = scope.operations.get(operation);
  if (stats) return stats;
  const key = scope.operations.size >= MAX_OPERATIONS_PER_SCOPE ? OVERFLOW_KEY : operation;
  stats = scope.operations.get(key);
  if (!stats) {
    stats = emptyOperation();
    scope.operations.set(key, stats);
  }
  return stats;
}

function childLabel(parent: string, name: string) {
  return parent ? `${parent} > ${name}` : name;
}

/** Dónde registrar para un contexto: buffer del request, o métricas si ya cerró. */
function target(context: ScopeContext | undefined): { table: ScopeTable; label: string } {
  if (!context) return { table: scopes, label: "unscoped" };
  const request = context.request;
  if (!request) return { table: scopes, label: context.label };
  if (request.label === undefined) return { table: request.table, label: context.label };
  return { table: scopes, label: context.label ? childLabel(request.label, context.label) : request.label };
}

async function runScope<T>(context: ScopeContext, operation: () => Promise<T>): Promise<T> {
  const startedAt = performance.now();
  try {
    // El await va DENTRO del contexto: una PrismaPromise es diferida y recién
    // ejecuta la consulta en su `then`; afuera quedaría sin alcance.
    return await storage.run(context, async () => await operation());
  } finally {
    const destination = target(context);
    const stats = scopeStats(destination.table, destination.label);
    stats.runs += 1;
    stats.runDurationMs += performance.now() - startedAt;
  }
}

/**
 * Corre `operation` bajo un alcance con nombre fijo (nunca datos variables).
 * Anidado, el nombre se compone: `maintenance > checkMissingExpectedEntries`.
 * Apagada la medición, sólo llama a `operation`.
 */
export function withTransferScope<T>(name: string, operation: () => Promise<T>): Promise<T> {
  if (!isNetworkTransferMetricsEnabled()) return operation();
  const parent = storage.getStore();
  return runScope({ label: childLabel(parent?.label ?? "", name), request: parent?.request }, operation);
}

/**
 * Alcance raíz: ignora el contexto heredado. Para trabajo de fondo que puede
 * dispararse desde un request (setImmediate conserva el AsyncLocalStorage) y
 * no debe atribuirse a ese request.
 */
export function withRootTransferScope<T>(name: string, operation: () => Promise<T>): Promise<T> {
  if (!isNetworkTransferMetricsEnabled()) return operation();
  return runScope({ label: name }, operation);
}

/**
 * Para un request HTTP: abre un alcance sin etiqueta y devuelve `finish`, que
 * lo vuelca a las métricas con la etiqueta ya resuelta (patrón de ruta).
 * Idempotente: sólo la primera llamada cuenta.
 */
export function enterRequestTransferScope<T>(operation: () => T): { result: T; finish: (label: string, durationMs: number) => void } {
  const request: RequestBuffer = { table: new Map() };
  const pending = request.table;
  const result = storage.run({ label: "", request }, operation);
  return {
    result,
    finish: (label: string, durationMs: number) => {
      if (request.label !== undefined) return;
      request.label = label;
      const root = scopeStats(scopes, label);
      root.runs += 1;
      root.runDurationMs += durationMs;
      for (const [relative, source] of pending) {
        const target = scopeStats(scopes, relative ? `${label} > ${relative}` : label);
        if (relative) {
          target.runs += source.runs;
          target.runDurationMs += source.runDurationMs;
        }
        for (const [operationName, from] of source.operations) {
          const into = operationStats(target, operationName);
          into.calls += from.calls;
          into.durationMs += from.durationMs;
          into.maxDurationMs = Math.max(into.maxDurationMs, from.maxDurationMs);
          into.rows += from.rows;
          into.sampledCalls += from.sampledCalls;
          into.weightedBytes += from.weightedBytes;
          into.weightedSamples += from.weightedSamples;
          // sampleCountdown no se fusiona: cada tabla lleva su propio ciclo.
          into.maxSampledBytes = Math.max(into.maxSampledBytes, from.maxSampledBytes);
        }
      }
      pending.clear();
    },
  };
}

type Estimate = { bytes: number; rows: number; truncated: boolean };

function scalarBytes(value: unknown): number {
  switch (typeof value) {
    case "string":
      // Bytes UTF-8 + comillas. Las strings del dominio son casi todas ASCII.
      return Buffer.byteLength(value) + 2;
    case "number":
      return String(value).length;
    case "boolean":
      return value ? 4 : 5;
    case "bigint":
      return value.toString().length;
    default:
      return 4; // null / undefined
  }
}

/**
 * Tamaño aproximado del resultado como JSON, recorriendo el valor sin
 * serializarlo (no crea strings grandes). Binarios cuentan sus bytes reales;
 * fechas, su ISO entre comillas; Decimal, su texto.
 */
export function estimateResultSize(value: unknown, maxNodes = MAX_ESTIMATION_NODES): Estimate {
  const rows = Array.isArray(value) ? value.length : typeof value === "number" ? 0 : value == null ? 0 : 1;
  let bytes = 0;
  let truncated = false;
  // `scheduled` cuenta lo apilado (no lo visitado): el tope se aplica al apilar,
  // así una colección enorme nunca se copia entera a la pila.
  let scheduled = 1;
  const stack: unknown[] = [value];
  // Se consulta ANTES de leer el hijo: nunca se lee más allá del presupuesto.
  const hasBudget = () => {
    if (scheduled < maxNodes) return true;
    truncated = true;
    return false;
  };
  const schedule = (child: unknown) => {
    scheduled += 1;
    stack.push(child);
  };
  while (stack.length) {
    const item = stack.pop();
    if (item === null || typeof item !== "object") {
      bytes += scalarBytes(item);
      continue;
    }
    if (item instanceof Date) {
      bytes += 26;
      continue;
    }
    if (ArrayBuffer.isView(item)) {
      bytes += item.byteLength;
      continue;
    }
    if (Array.isArray(item)) {
      bytes += 2 + Math.max(item.length - 1, 0);
      for (let index = 0; index < item.length && hasBudget(); index += 1) schedule(item[index]);
      continue;
    }
    // Prisma.Decimal y similares: su representación textual.
    if (typeof (item as { toFixed?: unknown }).toFixed === "function" && typeof (item as { d?: unknown }).d !== "undefined") {
      bytes += String(item).length;
      continue;
    }
    // for...in (no Object.keys) para no materializar todas las claves.
    let keys = 0;
    for (const key in item) {
      if (!Object.prototype.hasOwnProperty.call(item, key)) continue;
      if (!hasBudget()) break;
      schedule((item as Record<string, unknown>)[key]);
      bytes += key.length + 3 + (keys > 0 ? 1 : 0);
      keys += 1;
    }
    bytes += 2;
  }
  return { bytes, rows, truncated };
}

/**
 * Lo llama la extensión de Prisma después de cada operación (modelo o raw).
 * Muestreo sistemático por (alcance, operación): una de cada k = 1/p
 * llamadas, desde un desfase al azar, con peso k (Horvitz-Thompson). Cada
 * llamada tiene probabilidad 1/k, así que el total no tiene sesgo, también
 * para operaciones infrecuentes; la varianza es menor que con una moneda por
 * llamada. La incertidumbre se informa con `sampledCalls` y `lowConfidence`.
 */
export function recordTransferQuery(operation: string, durationMs: number, result: unknown) {
  const recordStartedAt = performance.now();
  const destination = target(storage.getStore());
  const stats = operationStats(scopeStats(destination.table, destination.label), operation);
  stats.calls += 1;
  stats.durationMs += durationMs;
  if (durationMs > stats.maxDurationMs) stats.maxDurationMs = durationMs;
  stats.rows += Array.isArray(result) ? result.length : result != null && typeof result === "object" ? 1 : 0;
  const stride = samplingStride();
  if (stats.sampleCountdown > 0) {
    stats.sampleCountdown -= 1;
  } else {
    stats.sampleCountdown = stride - 1;
    const estimationStartedAt = performance.now();
    const estimate = estimateResultSize(result);
    overhead.estimationMs += performance.now() - estimationStartedAt;
    overhead.estimations += 1;
    if (estimate.truncated) overhead.truncatedEstimations += 1;
    stats.sampledCalls += 1;
    stats.weightedBytes += estimate.bytes * stride;
    if (stride > 1) stats.weightedSamples += 1;
    if (estimate.bytes > stats.maxSampledBytes) stats.maxSampledBytes = estimate.bytes;
  }
  overhead.records += 1;
  overhead.recordMs += performance.now() - recordStartedAt;
}

const round = (value: number, digits = 1) => Number(value.toFixed(digits));

export function getNetworkTransferSnapshot(options: { topScopes?: number; topOperations?: number } = {}) {
  const scopeRows = [...scopes.entries()].map(([label, scope]) => {
    const operations = [...scope.operations.entries()].map(([operation, stats]) => ({
      operation,
      calls: stats.calls,
      rows: stats.rows,
      durationMs: round(stats.durationMs),
      maxDurationMs: round(stats.maxDurationMs),
      sampledCalls: stats.sampledCalls,
      estimatedBytes: Math.round(stats.weightedBytes),
      maxSampledBytes: stats.maxSampledBytes,
      // Exacto sólo si TODAS las llamadas se midieron con peso 1. Si no, es una
      // estimación ponderada; con pocas muestras el total de la ventana puede
      // quedar lejos del real (aunque sin sesgo entre ventanas).
      exact: stats.sampledCalls === stats.calls && stats.weightedSamples === 0,
      lowConfidence: (stats.sampledCalls < stats.calls || stats.weightedSamples > 0) && stats.sampledCalls < LOW_CONFIDENCE_SAMPLES,
    }));
    operations.sort((a, b) => b.estimatedBytes - a.estimatedBytes || b.calls - a.calls);
    return {
      scope: label,
      runs: scope.runs,
      runDurationMs: round(scope.runDurationMs),
      queries: operations.reduce((sum, item) => sum + item.calls, 0),
      rows: operations.reduce((sum, item) => sum + item.rows, 0),
      queryDurationMs: round(operations.reduce((sum, item) => sum + item.durationMs, 0)),
      estimatedBytes: operations.reduce((sum, item) => sum + item.estimatedBytes, 0),
      lowConfidenceOperations: operations.filter((item) => item.lowConfidence).length,
      operations: options.topOperations === undefined ? operations : operations.slice(0, options.topOperations),
    };
  });
  scopeRows.sort((a, b) => b.estimatedBytes - a.estimatedBytes || b.queries - a.queries);
  const memory = process.memoryUsage();
  return {
    windowStartedAt: new Date(windowStartedAt).toISOString(),
    windowMs: Date.now() - windowStartedAt,
    sampleRate: env.NETWORK_TRANSFER_METRICS_SAMPLE_RATE,
    // Tasa efectiva: 1/k con k = 1/p redondeado.
    effectiveSampleRate: 1 / samplingStride(),
    totals: {
      queries: scopeRows.reduce((sum, item) => sum + item.queries, 0),
      rows: scopeRows.reduce((sum, item) => sum + item.rows, 0),
      estimatedBytes: scopeRows.reduce((sum, item) => sum + item.estimatedBytes, 0),
    },
    instrumentation: {
      records: overhead.records,
      recordMs: round(overhead.recordMs, 2),
      estimations: overhead.estimations,
      estimationMs: round(overhead.estimationMs, 2),
      truncatedEstimations: overhead.truncatedEstimations,
      scopes: scopes.size,
      operations: [...scopes.values()].reduce((sum, scope) => sum + scope.operations.size, 0),
      heapUsedMb: round(memory.heapUsed / 1_048_576),
      rssMb: round(memory.rss / 1_048_576),
    },
    scopes: options.topScopes === undefined ? scopeRows : scopeRows.slice(0, options.topScopes),
  };
}

export function resetNetworkTransferMetrics() {
  scopes.clear();
  Object.assign(overhead, { estimations: 0, estimationMs: 0, truncatedEstimations: 0, recordMs: 0, records: 0 });
  windowStartedAt = Date.now();
}

let reporter: NodeJS.Timeout | null = null;

/**
 * Log periódico (ventanas: cada reporte reinicia los contadores). Sólo
 * stdout; nada se escribe en la base.
 */
export function startNetworkTransferReporter() {
  if (reporter || !isNetworkTransferMetricsEnabled() || env.NETWORK_TRANSFER_METRICS_REPORT_INTERVAL_MS <= 0) return false;
  reporter = setInterval(() => {
    const snapshot = getNetworkTransferSnapshot({ topScopes: 15, topOperations: 5 });
    if (snapshot.totals.queries) console.info(JSON.stringify({ level: "info", event: "network_transfer_metrics", ...snapshot }));
    resetNetworkTransferMetrics();
  }, env.NETWORK_TRANSFER_METRICS_REPORT_INTERVAL_MS);
  reporter.unref();
  return true;
}

export function stopNetworkTransferReporter() {
  if (reporter) clearInterval(reporter);
  reporter = null;
}

export function _setNetworkTransferRandomForTests(source: () => number) {
  random = source;
}
