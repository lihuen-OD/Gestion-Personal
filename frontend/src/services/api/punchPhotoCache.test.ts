import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearAllAppCaches } from "../cache";
import { clearPunchPhotoCache, getPunchPhoto, PUNCH_PHOTO_CACHE_MAX_BYTES, PUNCH_PHOTO_CACHE_MAX_ENTRIES, PunchPhotoSessionChangedError, punchPhotoCacheStats } from "./punchPhotoCache";

const etagOf = (seed: string) => `"sha256-${seed.repeat(64).slice(0, 64)}"`;

function photo(body: string, etag?: string) {
  const headers: Record<string, string> = { "content-type": "image/jpeg", "content-disposition": "inline; filename*=UTF-8''fichada.jpg" };
  if (etag) headers.etag = etag;
  return new Response(body, { status: 200, headers });
}

const notModified = () => new Response(null, { status: 304 });

/** fetch que queda pendiente hasta que la prueba lo resuelve (ignora el abort, como un fetch que ya no se puede cancelar). */
function deferredFetch() {
  let settle: { resolve: (value: Response) => void; reject: (error: unknown) => void } = { resolve: () => undefined, reject: () => undefined };
  const promise = new Promise<Response>((resolve, reject) => { settle = { resolve, reject }; });
  return { promise, settle: () => settle };
}

function sentEtag(fetchMock: ReturnType<typeof vi.fn>, call: number) {
  const [, init] = fetchMock.mock.calls[call]!;
  return new Headers((init as RequestInit).headers).get("if-none-match");
}

beforeEach(() => clearPunchPhotoCache());
afterEach(() => vi.unstubAllGlobals());

describe("punchPhotoCache (NT5)", () => {
  it("la primera vista descarga; la siguiente revalida con If-None-Match y un 304 reutiliza la copia en memoria", async () => {
    const etag = etagOf("a");
    const fetchMock = vi.fn().mockResolvedValueOnce(photo("foto-a", etag)).mockResolvedValueOnce(notModified());
    vi.stubGlobal("fetch", fetchMock);

    const first = await getPunchPhoto("p1");
    const second = await getPunchPhoto("p1");

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(sentEtag(fetchMock, 0)).toBeNull();
    expect(sentEtag(fetchMock, 1)).toBe(etag);
    expect((fetchMock.mock.calls[1]![1] as RequestInit).cache).toBe("no-store");
    expect(second.blob).toBe(first.blob);
    expect(await second.blob.text()).toBe("foto-a");
    expect(second.fileName).toBe("fichada.jpg");
  });

  it("cada vista pasa por el servidor: un acceso revocado (404/403) descarta la copia y no la muestra", async () => {
    const etag = etagOf("b");
    const denied = new Response(JSON.stringify({ error: { code: "ATTENDANCE_PUNCH_NOT_FOUND", message: "Fichada no encontrada" } }), { status: 404, headers: { "content-type": "application/json" } });
    const fetchMock = vi.fn().mockResolvedValueOnce(photo("foto-b", etag)).mockResolvedValueOnce(denied).mockResolvedValueOnce(photo("foto-b", etag));
    vi.stubGlobal("fetch", fetchMock);

    await getPunchPhoto("p1");
    await expect(getPunchPhoto("p1")).rejects.toMatchObject({ status: 404 });
    expect(punchPhotoCacheStats().entries).toBe(0);

    await getPunchPhoto("p1");
    expect(sentEtag(fetchMock, 2)).toBeNull();
  });

  it("un error de red también descarta la copia (nunca se usa como respaldo)", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(photo("foto-c", etagOf("c"))).mockRejectedValueOnce(new TypeError("Failed to fetch"));
    vi.stubGlobal("fetch", fetchMock);

    await getPunchPhoto("p1");
    await expect(getPunchPhoto("p1")).rejects.toThrow();
    expect(punchPhotoCacheStats().entries).toBe(0);
  });

  it("cerrar sesión / cambiar de cuenta (clearAllAppCaches) vacía las fotos en memoria", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(photo("foto-d", etagOf("d"))).mockResolvedValueOnce(photo("foto-d", etagOf("d")));
    vi.stubGlobal("fetch", fetchMock);

    await getPunchPhoto("p1");
    expect(punchPhotoCacheStats().entries).toBe(1);
    await clearAllAppCaches("logout");
    expect(punchPhotoCacheStats()).toEqual({ entries: 0, bytes: 0 });

    await getPunchPhoto("p1");
    expect(sentEtag(fetchMock, 1)).toBeNull();
  });

  it("sin ETag de contenido del backend (legado o weak) no guarda nada", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(photo("legado")).mockResolvedValueOnce(photo("legado", 'W/"5-abc"')).mockResolvedValueOnce(photo("legado"));
    vi.stubGlobal("fetch", fetchMock);

    await getPunchPhoto("p1");
    await getPunchPhoto("p1");
    await getPunchPhoto("p1");

    expect(punchPhotoCacheStats().entries).toBe(0);
    expect(sentEtag(fetchMock, 1)).toBeNull();
    expect(sentEtag(fetchMock, 2)).toBeNull();
  });

  it("dos aperturas simultáneas de la misma foto comparten una sola request", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(photo("foto-e", etagOf("e")));
    vi.stubGlobal("fetch", fetchMock);

    const [one, two] = await Promise.all([getPunchPhoto("p1"), getPunchPhoto("p1")]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(one.blob).toBe(two.blob);
  });

  it("acota la memoria: máximo de fotos (LRU) y de bytes", async () => {
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => photo("x", etagOf("f"))));
    for (let index = 0; index <= PUNCH_PHOTO_CACHE_MAX_ENTRIES; index += 1) await getPunchPhoto(`p${index}`);
    expect(punchPhotoCacheStats().entries).toBe(PUNCH_PHOTO_CACHE_MAX_ENTRIES);

    clearPunchPhotoCache();
    const half = "x".repeat(Math.floor(PUNCH_PHOTO_CACHE_MAX_BYTES / 2) + 1);
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => photo(half, etagOf("g"))));
    await getPunchPhoto("big-1");
    await getPunchPhoto("big-2");
    expect(punchPhotoCacheStats().entries).toBe(1);
    expect(punchPhotoCacheStats().bytes).toBeLessThanOrEqual(PUNCH_PHOTO_CACHE_MAX_BYTES);
  });

  it("cerrar sesión con una descarga pendiente la aborta y descarta la respuesta tardía exitosa", async () => {
    const pending = deferredFetch();
    const fetchMock = vi.fn().mockReturnValueOnce(pending.promise);
    vi.stubGlobal("fetch", fetchMock);

    const request = getPunchPhoto("p1");
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await clearAllAppCaches("logout");
    expect((fetchMock.mock.calls[0]![1] as RequestInit).signal?.aborted).toBe(true);
    pending.settle().resolve(photo("foto-vieja", etagOf("1")));

    await expect(request).rejects.toBeInstanceOf(PunchPhotoSessionChangedError);
    expect(punchPhotoCacheStats()).toEqual({ entries: 0, bytes: 0 });
  });

  it("cambio de cuenta durante una descarga: la respuesta vieja no pisa ni borra la foto de la cuenta nueva", async () => {
    const old = deferredFetch();
    const fetchMock = vi.fn().mockReturnValueOnce(old.promise).mockResolvedValueOnce(photo("cuenta-nueva", etagOf("2")));
    vi.stubGlobal("fetch", fetchMock);

    const oldRequest = getPunchPhoto("p1");
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await clearAllAppCaches("account switch");
    const fresh = await getPunchPhoto("p1");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(sentEtag(fetchMock, 1)).toBeNull();

    old.settle().resolve(photo("cuenta-vieja", etagOf("3")));
    await expect(oldRequest).rejects.toBeInstanceOf(PunchPhotoSessionChangedError);
    expect(await fresh.blob.text()).toBe("cuenta-nueva");
    expect(punchPhotoCacheStats().entries).toBe(1);

    fetchMock.mockResolvedValueOnce(notModified());
    const again = await getPunchPhoto("p1");
    expect(sentEtag(fetchMock, 2)).toBe(etagOf("2"));
    expect(await again.blob.text()).toBe("cuenta-nueva");
  });

  it("un error tardío de la sesión anterior no desaloja la foto de la sesión nueva", async () => {
    const old = deferredFetch();
    const fetchMock = vi.fn().mockReturnValueOnce(old.promise).mockResolvedValueOnce(photo("nueva", etagOf("4")));
    vi.stubGlobal("fetch", fetchMock);

    const oldRequest = getPunchPhoto("p1");
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await clearAllAppCaches("logout");
    await getPunchPhoto("p1");
    old.settle().reject(new DOMException("aborted", "AbortError"));

    await expect(oldRequest).rejects.toBeInstanceOf(PunchPhotoSessionChangedError);
    expect(punchPhotoCacheStats().entries).toBe(1);
  });

  it("un 304 de una foto desalojada por el LRU mientras se revalidaba devuelve la copia validada de esta sesión", async () => {
    const etag = etagOf("5");
    const revalidation = deferredFetch();
    const fetchMock = vi.fn().mockResolvedValueOnce(photo("foto-p1", etag)).mockReturnValueOnce(revalidation.promise);
    vi.stubGlobal("fetch", fetchMock);
    await getPunchPhoto("p1");

    const reopen = getPunchPhoto("p1");
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(sentEtag(fetchMock, 1)).toBe(etag);
    fetchMock.mockImplementation(async () => photo("otra", etagOf("6")));
    for (let index = 0; index < PUNCH_PHOTO_CACHE_MAX_ENTRIES; index += 1) await getPunchPhoto(`other-${index}`);
    expect(punchPhotoCacheStats().entries).toBe(PUNCH_PHOTO_CACHE_MAX_ENTRIES);

    revalidation.settle().resolve(notModified());
    const result = await reopen;
    expect(await result.blob.text()).toBe("foto-p1");
    expect(punchPhotoCacheStats().entries).toBe(PUNCH_PHOTO_CACHE_MAX_ENTRIES);
  });
});
