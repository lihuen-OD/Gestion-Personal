/** Pie de una lista de usePagedSearch: "Cargar más", progreso y reintento. */
export function LoadMoreResults({ hasMore, loadingMore, loadMoreError, loadMore, itemLabel }: { hasMore: boolean; loadingMore: boolean; loadMoreError: boolean; loadMore: () => void; itemLabel: string }) {
  if (!hasMore && !loadingMore && !loadMoreError) return null;
  return (
    <div className="people-results-load-more">
      {loadingMore ? (
        <small>Cargando más {itemLabel}...</small>
      ) : loadMoreError ? (
        <>
          <span className="error">No pudimos cargar más {itemLabel}.</span>
          <button type="button" onClick={loadMore}>Reintentar</button>
        </>
      ) : (
        <button type="button" onClick={loadMore}>Cargar más {itemLabel}</button>
      )}
    </div>
  );
}
