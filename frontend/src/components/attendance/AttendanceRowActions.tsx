import type { ReactNode } from "react";
import type { LucideIcon } from "lucide-react";
import { Link } from "react-router-dom";

// Acciones de fila de Asistencia con jerarquía explícita: la acción principal
// de la fila se lee (ícono + texto); las secundarias son íconos con nombre
// accesible y tooltip (patrón .table-icon-action del resto de la app).

type CommonProps = { icon: LucideIcon; label: string; title?: string; emphasis?: boolean };

export function RowAction({ icon: Icon, label, title, emphasis = false, onClick, to }: CommonProps & ({ onClick: () => void; to?: undefined } | { to: string; onClick?: undefined })) {
  const className = `attendance-row-action${emphasis ? " is-primary" : ""}`;
  const content = <><Icon size={14} aria-hidden="true" /><span>{label}</span></>;
  if (to) return <Link className={className} to={to} title={title}>{content}</Link>;
  return <button type="button" className={className} title={title} onClick={onClick}>{content}</button>;
}

export function IconAction({ icon: Icon, label, title, onClick, to }: Omit<CommonProps, "emphasis"> & ({ onClick: () => void; to?: undefined } | { to: string; onClick?: undefined })) {
  const content = <><Icon size={14} aria-hidden="true" /><span>{label}</span></>;
  if (to) return <Link className="table-icon-action" to={to} title={title ?? label} aria-label={label}>{content}</Link>;
  return <button type="button" className="table-icon-action" title={title ?? label} aria-label={label} onClick={onClick}>{content}</button>;
}

/**
 * Dos grupos que nunca se parten por dentro: las acciones con texto
 * (`primary`) y las de ícono (`secondary`). Si la columna es angosta, el
 * grupo de íconos baja entero a la línea siguiente en vez de cortarse al azar.
 */
export function RowActions({ primary, secondary }: { primary?: ReactNode; secondary?: ReactNode }) {
  return (
    <div className="table-actions attendance-row-actions">
      {primary ? <div className="attendance-row-actions-group">{primary}</div> : null}
      {secondary ? <div className="attendance-row-actions-group">{secondary}</div> : null}
    </div>
  );
}
