import { useId } from "react";
import type { ShiftGroup } from "../../services/api/shiftGroupApiService";
import type { UserInheritedShiftGroup, UserShiftGroup, UserSupervisionPerson } from "../../types";
import { Badge } from "../ui/Badge";
import { MultiOptionSelector, type MultiOption } from "./MultiOptionSelector";

/**
 * R8 (docs/decisions/SHIFT_ROTATION_AUDIT_PLAN.md §26): alcance de turnos en
 * el alta y edición de usuarios. Sólo visualiza y edita lo que resuelve el
 * backend (`shiftGroups`, `inheritedShiftGroups`); la autorización real se
 * decide siempre en el servidor.
 */

/** Opciones: grupos ACTIVOS más los ya asignados aunque estén inactivos (para verlos y quitarlos). */
export function shiftGroupOptions(catalog: ShiftGroup[], keepIds: ReadonlySet<string>, assigned: UserShiftGroup[] = []): MultiOption[] {
  const byId = new Map<string, MultiOption & { sortOrder: number }>();
  for (const group of catalog) {
    if (group.status === "ACTIVO" || keepIds.has(group.id)) byId.set(group.id, { id: group.id, label: group.name, detail: group.code, inactive: group.status !== "ACTIVO", sortOrder: group.sortOrder });
  }
  // Un grupo asignado que el catálogo no trajo (carrera, borrado) igual se puede ver y quitar.
  for (const group of assigned) {
    if (!byId.has(group.id)) byId.set(group.id, { id: group.id, label: group.name, detail: group.code, inactive: group.status !== "Activo", sortOrder: Number.MAX_SAFE_INTEGER });
  }
  return [...byId.values()]
    .sort((a, b) => a.sortOrder - b.sortOrder || a.label.localeCompare(b.label, "es"))
    .map(({ sortOrder: _sortOrder, ...option }) => option);
}

export function ShiftGroupsSelector({
  options,
  selectedIds,
  onChange,
  disabled,
  status,
  onRetry,
  variant = "supervision",
}: {
  /** `carga`: Nivel 3 restringido, elige entre los grupos que hereda. */
  variant?: "supervision" | "carga";
  options: MultiOption[];
  selectedIds: string[];
  onChange: (ids: string[]) => void;
  disabled?: boolean;
  status: "loading" | "error" | "ready";
  onRetry: () => void;
}) {
  return (
    <MultiOptionSelector
      title={variant === "carga" ? "Grupos de turnos autorizados" : "Grupos de turnos que administra"}
      help={variant === "carga"
        ? "Sólo verá y cargará horas de los legajos de sus supervisores que hoy pertenecen a estos grupos (turno fijo o rotación). Sólo se ofrecen los grupos que hereda de sus Nivel 2 activos."
        : "Podrá ver y administrar turnos, rotaciones y asignaciones de estos grupos, siempre dentro de los legajos a su alcance. Los responsables de carga que supervisa los heredan."}
      options={options}
      selectedIds={selectedIds}
      onChange={onChange}
      disabled={disabled}
      status={status}
      onRetry={onRetry}
      labels={{
        searchPlaceholder: "Buscar grupo por nombre o código",
        searchLabel: "Buscar grupo de turnos",
        resultsLabel: "Grupos de turnos disponibles",
        noMatch: "No encontramos grupos con esa búsqueda.",
        noOptions: variant === "carga"
          ? "No hereda grupos de turnos: asigná grupos a sus supervisores Nivel 2."
          : "Todavía no hay grupos de turnos activos. Crealos desde Configuración › Turnos.",
        noneSelected: variant === "carga" ? "Sin grupos autorizados: no verá ningún legajo." : "Sin grupos asignados: no podrá administrar turnos.",
        loading: "Cargando grupos de turnos...",
        error: "No pudimos cargar los grupos de turnos. Los grupos actuales se conservan si guardás.",
        count: (count) => `${count} grupo${count === 1 ? "" : "s"} seleccionado${count === 1 ? "" : "s"}`,
      }}
    />
  );
}

function supervisorNames(people: Array<{ name: string }>) {
  return people.map((person) => person.name).join(", ");
}

/** Nivel 3: grupos heredados de sus Nivel 2 activos, sólo lectura. */
export function InheritedShiftGroupsPanel({
  inherited,
  supervisors,
  stored,
  authorizedIds = null,
  orphanGroups = [],
}: {
  inherited: UserInheritedShiftGroup[];
  supervisors: UserSupervisionPerson[];
  /** Restricción activa: grupos autorizados (`null` = sin restricción, hereda todos). */
  authorizedIds?: ReadonlySet<string> | null;
  /** Restricción activa: grupos autorizados que ya no transmite ningún supervisor (sin efecto). */
  orphanGroups?: string[];
  /** `false` en el alta o si recién se elige el rol: todavía no hay herencia que mostrar. */
  stored: boolean;
}) {
  const titleId = useId();
  return (
    <section className="inherited-shift-groups people-search" aria-labelledby={titleId}>
      <div className="multi-option-select-head">
        <b id={titleId}>Grupos de turnos heredados</b>
        <small>{authorizedIds
          ? "Restringido: sólo ve los legajos de los grupos autorizados, siempre que alguno de sus Nivel 2 activos también los tenga."
          : "Hereda, en forma automática, los grupos de los Nivel 2 activos que lo supervisan. Se actualizan solos cuando cambian sus supervisores o los grupos de ellos."}</small>
      </div>
      {!stored ? (
        <em className="inherited-shift-groups-empty">Los heredará cuando un Nivel 2 lo tenga entre sus responsables de carga supervisados.</em>
      ) : inherited.length ? (
        <ul className="inherited-shift-groups-list">
          {inherited.map((entry) => (
            <li key={entry.group.id}>
              <span className="inherited-shift-groups-name">
                <b>{entry.group.name}</b>
                <small>{entry.group.code}</small>
                {entry.group.status === "Inactivo" ? <Badge tone="neutral">Inactivo</Badge> : null}
                {authorizedIds ? (authorizedIds.has(entry.group.id) ? <Badge tone="success">Autorizado</Badge> : <Badge tone="neutral">No autorizado</Badge>) : null}
              </span>
              <small className="inherited-shift-groups-via">vía {supervisorNames(entry.viaSupervisors)}</small>
            </li>
          ))}
        </ul>
      ) : (
        <em className="inherited-shift-groups-empty">
          {supervisors.length
            ? `No hereda grupos: ${supervisorNames(supervisors)} no ${supervisors.length === 1 ? "tiene" : "tienen"} grupos asignados o no ${supervisors.length === 1 ? "está activo" : "están activos"}.`
            : "No hereda grupos: todavía no lo supervisa ningún Nivel 2."}
        </em>
      )}
      {orphanGroups.length ? (
        <em className="inherited-shift-groups-empty">Autorizados sin efecto (ningún supervisor activo los tiene): {orphanGroups.join(", ")}.</em>
      ) : null}
    </section>
  );
}
