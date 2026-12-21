/**
 * NT5 — prueba reproducible de la foto de una fichada (docs/performance/NETWORK_TRANSFER_NT5.md).
 * SÓLO PostgreSQL local y un Object Storage SIMULADO en este proceso; nunca Neon
 * ni un bucket real. Fotos sintéticas (bytes pseudoaleatorios), nada real.
 *
 *   NT_BENCH_DATABASE_URL=postgresql://<user>@localhost:5432/nt_bench_photo \
 *   NT_BENCH_WORKDIR=<directorio fuera del repo> \
 *   node --import tsx scripts/network-transfer/photoBenchmark.mts --label=antes [--photos=10] [--reopens=2] [--storage-latency-ms=60]
 *
 * - La base debe ser local, llamarse EXACTAMENTE nt_bench_photo y tener las
 *   migraciones; la URL sólo admite schema=public (benchDatabaseUrl.ts). Si no
 *   tiene datos NT5-*, los siembra (1 empleado, N fichadas con foto en
 *   NEON_OBJECT_STORAGE, un usuario RRHH y un Nivel 3 restringido sin grupos).
 * - Tres contadores separados: PostgreSQL (proxy TCP: bytes del protocolo),
 *   Object Storage (servidor S3 simulado: GET y bytes servidos) y Render
 *   (proxy TCP delante de la app: bytes que salen hacia el navegador).
 * - El cliente imita al frontend: cache "no-store" (Cache-Control/Pragma
 *   no-cache) y, si conoce un ETag "sha256-…" de esa foto, If-None-Match.
 *   Con el backend previo a NT5 no hay ETag: cada vista es una descarga completa.
 * - El cliente aplica la MISMA política que el frontend: LRU en memoria con los
 *   límites leídos de frontend/src/services/api/punchPhotoCache.ts (20 fotos /
 *   8 MB); una foto desalojada vuelve a pedirse sin If-None-Match.
 * - Escenario: N fotos vistas por primera vez y luego reabiertas R veces.
 *   Control de seguridad: el Nivel 3 sin alcance pide con el ETag vigente y
 *   debe recibir 404 sin tocar Object Storage.
 */
import crypto from "node:crypto";
import http from "node:http";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";

import { BENCH_DATABASES, parseLocalBenchDatabaseUrl, proxiedBenchDatabaseUrl } from "./benchDatabaseUrl.ts";

const args = new Map(process.argv.slice(2).map((arg) => arg.replace(/^--/, "").split("=") as [string, string]));
// Antes de importar Prisma o abrir conexiones (ver benchDatabaseUrl.ts).
const target = parseLocalBenchDatabaseUrl(process.env.NT_BENCH_DATABASE_URL ?? "", BENCH_DATABASES.photo);
const workDir = process.env.NT_BENCH_WORKDIR ?? "";
if (!workDir) throw new Error("NT_BENCH_WORKDIR es obligatoria (directorio fuera del repo).");
const label = (args.get("label") || "run").replace(/[^a-z0-9_-]/gi, "_");
const photoCount = Number(args.get("photos") || 10);
const reopens = Number(args.get("reopens") || 2);
const storageLatencyMs = Number(args.get("storage-latency-ms") || 60);
const PHOTO_BYTES = 110 * 1024; // orden de una foto del fichador (800 px, JPEG 0,82)

// --------------------------------------------------------- contadores de bytes
function countingProxy(upstreamTarget: { host: string; port: number }, counter: { toClient: number }) {
  const server = net.createServer((client) => {
    const upstream = net.connect(upstreamTarget.port, upstreamTarget.host);
    client.on("data", (chunk) => upstream.write(chunk));
    upstream.on("data", (chunk) => { counter.toClient += chunk.length; client.write(chunk); });
    const close = () => { client.destroy(); upstream.destroy(); };
    client.on("error", close); upstream.on("error", close); client.on("close", close); upstream.on("close", close);
  });
  return new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as net.AddressInfo).port)));
}

const pgWire = { toClient: 0 };
const renderWire = { toClient: 0 };
const storage = { gets: 0, bytes: 0, other: 0 };
const objects = new Map<string, Buffer>();

const pgPort = await countingProxy(target, pgWire);
const fakeS3 = http.createServer((req, res) => {
  const key = decodeURIComponent((req.url || "").split("?")[0]!.split("/").slice(2).join("/"));
  if (req.method !== "GET") { storage.other += 1; res.writeHead(405).end(); return; }
  const body = objects.get(key);
  setTimeout(() => {
    if (!body) { res.writeHead(404).end(); return; }
    storage.gets += 1;
    storage.bytes += body.length;
    res.writeHead(200, { "content-type": "image/jpeg", "content-length": body.length }).end(body);
  }, storageLatencyMs);
});
await new Promise<void>((resolve) => fakeS3.listen(0, "127.0.0.1", resolve));

Object.assign(process.env, {
  NODE_ENV: "development",
  DATABASE_URL: proxiedBenchDatabaseUrl(target, pgPort),
  JWT_ACCESS_SECRET: "nt-bench-access-secret-not-real-000000",
  JWT_REFRESH_SECRET: "nt-bench-refresh-secret-not-real-00000",
  AUTOMATIC_JOBS_ENABLED: "false",
  CLOCK_POSTPROCESS_WORKER_ENABLED: "false",
  GOOGLE_DRIVE_ENABLED: "false",
  STORAGE_PROVIDER: "local",
  PERFORMANCE_LOGGING_ENABLED: "false",
  NETWORK_TRANSFER_METRICS_ENABLED: "false",
  NEON_OBJECT_STORAGE_ENDPOINT: `http://127.0.0.1:${(fakeS3.address() as net.AddressInfo).port}`,
  NEON_OBJECT_STORAGE_REGION: "local-bench",
  NEON_OBJECT_STORAGE_BUCKET: "nt5-bench",
  NEON_OBJECT_STORAGE_ACCESS_KEY_ID: "nt5-bench-not-real",
  NEON_OBJECT_STORAGE_SECRET_ACCESS_KEY: "nt5-bench-not-real",
});

const { default: jwt } = await import("jsonwebtoken");
const { env } = await import("../../src/config/env.ts");
const { prisma } = await import("../../src/shared/prisma/client.ts");
const { createApp } = await import("../../src/app.ts");

// ------------------------------------------------------------------- siembra
function syntheticPhoto(index: number) {
  const out = Buffer.alloc(PHOTO_BYTES);
  let seed = crypto.createHash("sha256").update(`nt5-photo-${index}`).digest();
  for (let offset = 0; offset < out.length; offset += seed.length) {
    seed.copy(out, offset);
    seed = crypto.createHash("sha256").update(seed).digest();
  }
  return out;
}

async function seed() {
  let employee = await prisma.employee.findFirst({ where: { legajo: "NT5-0001" }, select: { id: true } });
  if (!employee) {
    employee = await prisma.employee.create({ data: { legajo: "NT5-0001", cuil: "20-90000001-1", dni: "90000001", firstName: "Foto", lastName: "Sintetica", status: "ACTIVO" }, select: { id: true } });
  }
  const users = {
    rrhh: await prisma.user.upsert({ where: { email: "nt5-rrhh@bench.invalid" }, update: {}, create: { name: "NT5 RRHH", email: "nt5-rrhh@bench.invalid", passwordHash: "x", role: "NIVEL_1_RRHH" }, select: { id: true, email: true, role: true } }),
    restricted: await prisma.user.upsert({ where: { email: "nt5-n3@bench.invalid" }, update: {}, create: { name: "NT5 N3", email: "nt5-n3@bench.invalid", passwordHash: "x", role: "NIVEL_3_CARGA_HORARIA", shiftGroupScopeRestricted: true }, select: { id: true, email: true, role: true } }),
  };
  const punches: string[] = [];
  for (let index = 0; index < photoCount; index += 1) {
    const buffer = syntheticPhoto(index);
    const storageKey = `nt5/fichadas/foto-${index}.jpg`;
    objects.set(storageKey, buffer);
    const existing = await prisma.attendancePunch.findFirst({ where: { employeeId: employee.id, photoStoragePath: storageKey }, select: { id: true } });
    if (existing) { punches.push(existing.id); continue; }
    const file = await prisma.storageFile.create({
      data: {
        storageProvider: "NEON_OBJECT_STORAGE", storageKey, fileName: `foto-${index}.jpg`, originalFileName: `foto-${index}.jpg`, mimeType: "image/jpeg", extension: "jpg",
        sizeBytes: buffer.length, module: "FICHADAS", entityType: "ATTENDANCE_PUNCH", entityId: employee.id, employeeId: employee.id,
        checksum: crypto.createHash("sha256").update(buffer).digest("hex"),
      },
      select: { id: true },
    });
    const punch = await prisma.attendancePunch.create({
      data: { employeeId: employee.id, type: index % 2 ? "SALIDA" : "INGRESO", timestamp: new Date(Date.UTC(2026, 11, 16, 11, index)), photoStoragePath: storageKey, photoFileId: file.id },
      select: { id: true },
    });
    punches.push(punch.id);
  }
  return { users, punches };
}

// -------------------------------------------------------------------- cliente
const { users, punches } = await seed();
const app = createApp();
const appServer = await new Promise<http.Server>((resolve) => { const server = app.listen(0, "127.0.0.1", () => resolve(server)); });
const renderPort = await countingProxy({ host: "127.0.0.1", port: (appServer.address() as net.AddressInfo).port }, renderWire);
const tokenFor = (user: { id: string; email: string; role: string }) => jwt.sign({ sub: user.id, email: user.email, role: user.role }, env.JWT_ACCESS_SECRET, { expiresIn: "10m" });
const tokens = { rrhh: tokenFor(users.rrhh), restricted: tokenFor(users.restricted) };
// ------------------------------------- caché del cliente (misma política que el frontend)
const frontendCache = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../../frontend/src/services/api/punchPhotoCache.ts"), "utf8");
function frontendLimit(name: string) {
  const match = frontendCache.match(new RegExp(`export const ${name} = ([0-9 *]+);`));
  if (!match) throw new Error(`No se encontró ${name} en punchPhotoCache.ts`);
  return match[1]!.split("*").reduce((product, factor) => product * Number(factor.trim()), 1);
}
const CACHE_MAX_ENTRIES = frontendLimit("PUNCH_PHOTO_CACHE_MAX_ENTRIES");
const CACHE_MAX_BYTES = frontendLimit("PUNCH_PHOTO_CACHE_MAX_BYTES");
const clientCache = new Map<string, { etag: string; bytes: number }>();
let clientCacheBytes = 0;
const etags = {
  get: (id: string) => clientCache.get(id)?.etag,
  clear() { clientCache.clear(); clientCacheBytes = 0; },
  forget(id: string) { const entry = clientCache.get(id); if (!entry) return; clientCache.delete(id); clientCacheBytes -= entry.bytes; },
  remember(id: string, entry: { etag: string; bytes: number }) {
    etags.forget(id);
    if (entry.bytes > CACHE_MAX_BYTES) return;
    clientCache.set(id, entry);
    clientCacheBytes += entry.bytes;
    for (const oldest of clientCache.keys()) {
      if (clientCache.size <= CACHE_MAX_ENTRIES && clientCacheBytes <= CACHE_MAX_BYTES) break;
      etags.forget(oldest);
    }
  },
};
const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });

function view(id: string, token: string, etag?: string) {
  return new Promise<{ status: number; etag?: string; cacheControl?: string; bytes: number }>((resolve, reject) => {
    const headers: Record<string, string> = { authorization: `Bearer ${token}`, "cache-control": "no-cache", pragma: "no-cache" };
    if (etag) headers["if-none-match"] = etag;
    const req = http.request({ host: "127.0.0.1", port: renderPort, path: `${env.API_PREFIX}/time-entries/attendance/punches/${id}/photo`, headers, agent }, (res) => {
      let bytes = 0;
      res.on("data", (chunk: Buffer) => { bytes += chunk.length; });
      res.on("end", () => resolve({ status: res.statusCode || 0, etag: res.headers.etag, cacheControl: res.headers["cache-control"], bytes }));
    });
    req.on("error", reject);
    req.end();
  });
}

const snapshot = () => ({ pg: pgWire.toClient, render: renderWire.toClient, storageGets: storage.gets, storageBytes: storage.bytes });
const median = (values: number[]) => { const sorted = [...values].sort((a, b) => a - b); return sorted.length ? sorted[Math.floor((sorted.length - 1) / 2)]! : 0; };

async function phase(name: string, ids: string[], token: string, expected: number[]) {
  const before = snapshot();
  const latencies: number[] = [];
  const statuses = new Map<number, number>();
  for (const id of ids) {
    const started = performance.now();
    const result = await view(id, token, etags.get(id));
    latencies.push(performance.now() - started);
    statuses.set(result.status, (statuses.get(result.status) || 0) + 1);
    if (!expected.includes(result.status)) throw new Error(`${name}: estado inesperado ${result.status}`);
    // Ninguna caché (navegador ni intermediario) puede guardar la foto.
    if (result.cacheControl !== "no-store") throw new Error(`${name}: Cache-Control inesperado "${result.cacheControl}"`);
    if (result.status === 304) etags.remember(id, clientCache.get(id)!);
    else if (result.status === 200 && result.etag?.startsWith('"sha256-')) etags.remember(id, { etag: result.etag, bytes: result.bytes });
    else etags.forget(id);
  }
  const after = snapshot();
  return {
    phase: name,
    views: ids.length,
    statuses: Object.fromEntries(statuses),
    postgresWireBytes: after.pg - before.pg,
    objectStorageGets: after.storageGets - before.storageGets,
    objectStorageBytes: after.storageBytes - before.storageBytes,
    renderEgressBytes: after.render - before.render,
    latencyP50Ms: Number(median(latencies).toFixed(1)),
    latencyMaxMs: Number(Math.max(...latencies).toFixed(1)),
  };
}

// Calentamiento (conexiones, caché de usuario): fuera de la medición.
await view(punches[0]!, tokens.rrhh);
await view(punches[0]!, tokens.restricted);
etags.clear();

const phases = [await phase("primera_vista", punches, tokens.rrhh, [200])];
for (let round = 1; round <= reopens; round += 1) phases.push(await phase(`reapertura_${round}`, punches, tokens.rrhh, [200, 304]));
const restrictedPhase = await phase("nivel3_sin_alcance_con_etag", punches, tokens.restricted, [404]);
if (restrictedPhase.objectStorageGets !== 0) throw new Error("Seguridad: una request sin alcance llegó a Object Storage.");

const total = phases.reduce((sum, item) => ({
  views: sum.views + item.views,
  postgresWireBytes: sum.postgresWireBytes + item.postgresWireBytes,
  objectStorageGets: sum.objectStorageGets + item.objectStorageGets,
  objectStorageBytes: sum.objectStorageBytes + item.objectStorageBytes,
  renderEgressBytes: sum.renderEgressBytes + item.renderEgressBytes,
}), { views: 0, postgresWireBytes: 0, objectStorageGets: 0, objectStorageBytes: 0, renderEgressBytes: 0 });

const result = { label, at: new Date().toISOString(), photoBytes: PHOTO_BYTES, photoCount, reopens, storageLatencyMs, clientCache: { maxEntries: CACHE_MAX_ENTRIES, maxBytes: CACHE_MAX_BYTES }, phases, restrictedPhase, total };
mkdirSync(join(workDir, "results"), { recursive: true });
const file = join(workDir, "results", `photo-${label}-${Date.now()}.json`);
writeFileSync(file, JSON.stringify(result, null, 2));
console.log(JSON.stringify({ file, phases: [...phases, restrictedPhase].map(({ phase: name, statuses, postgresWireBytes, objectStorageGets, objectStorageBytes, renderEgressBytes, latencyP50Ms }) => ({ name, statuses, postgresWireBytes, objectStorageGets, objectStorageBytes, renderEgressBytes, latencyP50Ms })), total }, null, 1));

agent.destroy();
await prisma.$disconnect();
process.exit(0);
