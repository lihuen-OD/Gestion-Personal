import { useState } from "react";
import type { ResponsibleCandidate } from "../../services/api/hourConceptResponsibleApiService";
import { roleLevel } from "../../utils/roles";
import { useDebouncedValue } from "../../utils/useDebouncedValue";
import { usePagedSearch, type PagedSearchLoader } from "../../utils/usePagedSearch";
import { LoadMoreResults } from "../ui/LoadMoreResults";
import { SearchInput } from "../ui/SearchInput";

/** Elige UN usuario entre los que el backend considera elegibles. `load` debe ser estable entre renders. */
export function ResponsibleUserSelector({ selected, load, disabled, onChange }: {
  selected: ResponsibleCandidate | null;
  load: PagedSearchLoader<ResponsibleCandidate>;
  disabled?: boolean;
  onChange: (user: ResponsibleCandidate | null) => void;
}) {
  return (
    <div className="people-search" role="group" aria-label="Usuario">
      {selected ? (
        <div className="selected-people">
          <span>
            {selected.name} · Nivel {roleLevel(selected.role)} · {selected.email}
            <button type="button" aria-label={`Quitar ${selected.name}`} disabled={disabled} onClick={() => onChange(null)}>×</button>
          </span>
        </div>
      ) : <CandidateSearch load={load} onChoose={onChange} />}
    </div>
  );
}

// Sólo se monta (y consulta) mientras no hay nadie elegido.
function CandidateSearch({ load, onChoose }: { load: PagedSearchLoader<ResponsibleCandidate>; onChoose: (user: ResponsibleCandidate) => void }) {
  const [search, setSearch] = useState("");
  const { results, status, ...more } = usePagedSearch({ search: useDebouncedValue(search, 300), load });
  return (
    <>
      <SearchInput value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Buscar usuario por nombre o email" />
      {status === "loading" ? <small>Buscando usuarios...</small> : null}
      {status === "error" ? <small className="error">No se pudo completar la búsqueda.</small> : null}
      {status === "success" ? (
        <div className="people-search-results">
          {results.map((user) => (
            <button key={user.id} type="button" onClick={() => onChoose(user)}>
              <span className="people-result-check" />
              <span><b>{user.name}</b><small>Nivel {roleLevel(user.role)} · {user.email}</small></span>
            </button>
          ))}
          {results.length ? null : <span>{search.trim() ? "No encontramos usuarios disponibles con esa búsqueda." : "No hay usuarios de Nivel 2 o 3 disponibles."}</span>}
          <LoadMoreResults {...more} itemLabel="usuarios" />
        </div>
      ) : null}
    </>
  );
}
