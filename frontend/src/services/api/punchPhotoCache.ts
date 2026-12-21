import { apiDownloadRevalidated } from "./apiClient";
import { subscribeCacheEvent } from "../cache/cacheEvents";

/**
 * NT5 (docs/performance/NETWORK_TRANSFER_NT5.md): fotos de fichadas ya vistas,
 * SÓLO en memoria de la pestaña (nunca IndexedDB, Cache Storage ni la caché
 * HTTP: la respuesta sigue en no-store). Cada vista vuelve al servidor con
 * If-None-Match, así que permisos y revocaciones se evalúan siempre; un 304
 * reutiliza la copia sin bajar la foto de Object Storage ni de Render. Un
 * error (403/404/red) descarta la copia y nunca se muestra en su lugar.
 *
 * Sesiones: cerrar sesión, cambiar de cuenta o fallar el login
 * (clearAllAppCaches) abre una generación nueva: vacía las fotos, aborta las
 * descargas pendientes y toda respuesta tardía de una generación anterior
 * —exitosa o fallida— se descarta sin tocar la caché ni llegar a la UI.
 */
export const PUNCH_PHOTO_CACHE_MAX_ENTRIES = 20;
export const PUNCH_PHOTO_CACHE_MAX_BYTES = 8 * 1024 * 1024;

type CachedPhoto = { etag: string; blob: Blob; fileName?: string };
type PunchPhoto = { blob: Blob; fileName?: string };

/** La sesión cambió mientras se descargaba la foto: el resultado no se usa. */
export class PunchPhotoSessionChangedError extends Error {
  constructor() {
    super("La sesión cambió mientras se descargaba la foto.");
    this.name = "PunchPhotoSessionChangedError";
  }
}

const photos = new Map<string, CachedPhoto>();
const inFlight = new Map<string, Promise<PunchPhoto>>();
const controllers = new Set<AbortController>();
let generation = 0;
let storedBytes = 0;

subscribeCacheEvent("cleared", () => clearPunchPhotoCache());

export function clearPunchPhotoCache() {
  generation += 1;
  for (const controller of controllers) controller.abort();
  controllers.clear();
  photos.clear();
  inFlight.clear();
  storedBytes = 0;
}

export function punchPhotoCacheStats() {
  return { entries: photos.size, bytes: storedBytes };
}

function forget(id: string) {
  const entry = photos.get(id);
  if (!entry) return;
  photos.delete(id);
  storedBytes -= entry.blob.size;
}

function remember(id: string, entry: CachedPhoto) {
  forget(id);
  if (entry.blob.size > PUNCH_PHOTO_CACHE_MAX_BYTES) return;
  photos.set(id, entry);
  storedBytes += entry.blob.size;
  // LRU por orden de inserción del Map: se descarta la menos reciente.
  for (const oldest of photos.keys()) {
    if (photos.size <= PUNCH_PHOTO_CACHE_MAX_ENTRIES && storedBytes <= PUNCH_PHOTO_CACHE_MAX_BYTES) break;
    forget(oldest);
  }
}

async function load(id: string, session: number, signal: AbortSignal): Promise<PunchPhoto> {
  // La copia cuyo ETag se envía; es de esta misma sesión (si la sesión cambia,
  // la respuesta se descarta abajo). Si el LRU la desaloja mientras tanto, un
  // 304 la sigue validando: el servidor acaba de autorizarla para esta sesión.
  const cached = photos.get(id);
  try {
    const result = await apiDownloadRevalidated(`/time-entries/attendance/punches/${encodeURIComponent(id)}/photo`, cached?.etag, signal);
    if (session !== generation) throw new PunchPhotoSessionChangedError();
    if (result.notModified) {
      remember(id, cached!);
      return { blob: cached!.blob, fileName: cached!.fileName };
    }
    // Sólo validadores de contenido emitidos por el backend (NT5); sin ellos, no se guarda.
    if (result.etag?.startsWith('"sha256-')) remember(id, { etag: result.etag, blob: result.blob, fileName: result.fileName });
    else forget(id);
    return { blob: result.blob, fileName: result.fileName };
  } catch (error) {
    if (session !== generation) throw error instanceof PunchPhotoSessionChangedError ? error : new PunchPhotoSessionChangedError();
    forget(id);
    throw error;
  }
}

/** Foto de una fichada; dos pedidos simultáneos de la misma comparten la request. */
export function getPunchPhoto(id: string) {
  const pending = inFlight.get(id);
  if (pending) return pending;
  const session = generation;
  const controller = new AbortController();
  controllers.add(controller);
  const request = load(id, session, controller.signal).finally(() => {
    controllers.delete(controller);
    if (inFlight.get(id) === request) inFlight.delete(id);
  });
  inFlight.set(id, request);
  return request;
}
