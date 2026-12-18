import { useEffect, useRef, useState } from "react";

// Tamaño de página inicial y de cada "Cargar más" — nunca se trae todo de una sola vez.
const PAGE_SIZE = 20;

export type PagedSearchLoader<T> = (filters: { search?: string; page: number; take: number }) => Promise<{ items: T[]; meta: { hasMore: boolean; total: number } }>;

function mergeById<T extends { id: string }>(current: T[], incoming: T[]): T[] {
  const byId = new Map(current.map((item) => [item.id, item]));
  for (const item of incoming) if (!byId.has(item.id)) byId.set(item.id, item);
  return [...byId.values()];
}

/**
 * Búsqueda remota con páginas que se agregan ("Cargar más"). `search` llega ya
 * demorada (useDebouncedValue) y `load` debe ser estable entre renders: si
 * cambia, se vuelve a buscar.
 */
export function usePagedSearch<T extends { id: string }>({ search, enabled = true, load }: { search: string; enabled?: boolean; load: PagedSearchLoader<T> }) {
  const [results, setResults] = useState<T[]>([]);
  const [status, setStatus] = useState<"idle" | "loading" | "success" | "error">("idle");
  const [page, setPage] = useState(1);
  const [hasMore, setHasMore] = useState(false);
  const [total, setTotal] = useState<number | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState(false);
  const query = search.trim();
  // Contador de "request vigente": cada reset (búsqueda/filtro) y cada
  // "Cargar más" lo incrementa y captura su propio valor. Una respuesta que
  // llega cuando el contador ya avanzó (por un reset posterior, un nuevo
  // "Cargar más", o el desmontaje del componente) se descarta — evita que
  // una búsqueda vieja pise una más nueva (ver ejemplo "Oficina"/"Granja").
  const requestSeqRef = useRef(0);

  function reset() {
    requestSeqRef.current += 1;
    setResults([]);
    setStatus("idle");
    setPage(1);
    setHasMore(false);
    setTotal(null);
    setLoadingMore(false);
    setLoadMoreError(false);
  }

  useEffect(() => {
    if (!enabled) {
      reset();
      return undefined;
    }
    const seq = ++requestSeqRef.current;
    setStatus("loading");
    setLoadingMore(false);
    setLoadMoreError(false);
    load({ search: query || undefined, page: 1, take: PAGE_SIZE })
      .then((response) => {
        if (requestSeqRef.current !== seq) return;
        setResults(response.items);
        setPage(1);
        setHasMore(response.meta.hasMore);
        setTotal(response.meta.total);
        setStatus("success");
      })
      .catch(() => {
        if (requestSeqRef.current !== seq) return;
        setResults([]);
        setStatus("error");
        setHasMore(false);
        setTotal(null);
      });
    return () => {
      requestSeqRef.current += 1;
    };
  }, [query, enabled, load]);

  function loadMore() {
    if (loadingMore || !hasMore) return;
    const nextPage = page + 1;
    const seq = ++requestSeqRef.current;
    setLoadingMore(true);
    setLoadMoreError(false);
    load({ search: query || undefined, page: nextPage, take: PAGE_SIZE })
      .then((response) => {
        if (requestSeqRef.current !== seq) return;
        setResults((current) => mergeById(current, response.items));
        setPage(nextPage);
        setHasMore(response.meta.hasMore);
        setTotal(response.meta.total);
        setLoadingMore(false);
      })
      .catch(() => {
        if (requestSeqRef.current !== seq) return;
        setLoadingMore(false);
        setLoadMoreError(true);
      });
  }

  return { results, status, hasMore, total, loadingMore, loadMoreError, loadMore, reset };
}
