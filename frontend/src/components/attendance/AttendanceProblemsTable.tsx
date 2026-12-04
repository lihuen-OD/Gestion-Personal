import { AlertTriangle, Camera, CheckCircle2, Clock3, FilePlus2, ListTree } from "lucide-react";
import type { AttendanceObservation, AttendanceShift } from "../../services/api/attendanceApiService";
import { attendanceSourceLabel } from "../../utils/attendanceSource";
import { buildAttendanceHoursLink, type AttendanceReturnFilters } from "../../utils/attendanceHoursLink";
import { formatCalendarDate } from "../../utils/date";
import { buildNoveltyPrefillFromAttendanceShiftProblem, buildNoveltyPrefillFromInactivityIncident, type NoveltyPrefillContext } from "../../utils/noveltyFromAlert";
import { attendanceProblemTone, attendanceShiftProblemLabel, faceValidationLabel } from "../../utils/status";
import { Badge } from "../ui/Badge";
import { EmptyState } from "../ui/EmptyState";
import { TableShell } from "../ui/TableShell";
import { attendanceEmployeeName, attendanceObservationId, formatAttendanceDateTime, hasPunchPhoto } from "./attendanceFormat";
import { IconAction, RowAction, RowActions } from "./AttendanceRowActions";

export type ObservationKind = "SHIFT" | "PUNCH" | "INACTIVITY";

function ResolveOrResolved({ pending, onResolve }: { pending: boolean; onResolve: () => void }) {
  // «Resolver» es la acción auditada (motivo obligatorio); queda visible con
  // texto. Una vez resuelto, el estado reemplaza a la acción.
  return pending
    ? <RowAction icon={CheckCircle2} label="Resolver" title="Resolver dejando el motivo" onClick={onResolve} />
    : <Badge tone="success">Resuelta</Badge>;
}

/**
 * Problemas de fichada. «Cargar horas» (sólo jornadas FALTA_SALIDA) es
 * navegación a la Carga de horas existente; «Resolver» y «Crear novedad»
 * siguen siendo acciones independientes.
 */
export function AttendanceProblemsTable({ items, filters, focusId, onViewPhoto, onResolve, onViewSegments, onCreateNovelty }: {
  items: AttendanceObservation[];
  filters: AttendanceReturnFilters;
  focusId?: string;
  onViewPhoto: (id: string) => void;
  onResolve: (kind: ObservationKind, id: string) => void;
  onViewSegments: (shift: AttendanceShift) => void;
  onCreateNovelty: (context: NoveltyPrefillContext) => void;
}) {
  if (!items.length) {
    return <EmptyState text="No hay problemas de fichada para los filtros seleccionados." icon={AlertTriangle} />;
  }
  // `data-label`: en móvil cada fila se muestra como tarjeta (sólo CSS) y la
  // etiqueta de la columna acompaña a cada dato. Mismo markup y mismas
  // acciones que en escritorio.
  return (
    <TableShell minWidth={720}>
      <table className="attendance-table attendance-review-table">
        <thead><tr><th>Empleado</th><th>Fecha y origen</th><th>Problema</th><th>Detalle</th><th>Acciones</th></tr></thead>
        <tbody>{items.map((item) => {
          const rowId = attendanceObservationId(item);
          const rowClass = rowId === focusId ? "is-focus-row" : undefined;
          if (item.kind === "INACTIVITY") {
            const incident = item.incident;
            return <tr key={rowId} data-observation-id={rowId} className={rowClass}>
              <td data-label="Empleado"><strong>{attendanceEmployeeName(incident)}</strong><span className="muted-line">Legajo {incident.employee.legajo}</span></td>
              <td data-label="Fecha y origen"><div><span className="attendance-datetime">{formatCalendarDate(incident.operationalDate)}</span><span className="muted-line">Control automático</span></div></td>
              <td data-label="Problema"><Badge tone={attendanceProblemTone(item)}>Sin actividad registrada</Badge></td>
              <td data-label="Detalle"><span className="attendance-review-detail">{incident.observation}</span></td>
              <td data-label="Acciones">
                <RowActions
                  primary={<ResolveOrResolved pending={incident.status === "PENDIENTE"} onResolve={() => onResolve("INACTIVITY", incident.id)} />}
                  secondary={<IconAction icon={FilePlus2} label="Crear novedad" title="Registrar novedad a partir de esta alerta" onClick={() => onCreateNovelty(buildNoveltyPrefillFromInactivityIncident(incident))} />}
                />
              </td>
            </tr>;
          }
          const record = item.kind === "SHIFT" ? item.shift : item.punch;
          const problem = item.kind === "SHIFT" ? attendanceShiftProblemLabel(item.shift.status) : item.punch.type === "INGRESO" ? "Intento de ingreso" : "Intento de salida";
          const detail = item.kind === "SHIFT"
            ? item.shift.observation || (item.shift.status === "FALTA_SALIDA" ? "No se registró la salida" : "Jornada con conflicto")
            : item.punch.observation || faceValidationLabel(item.punch.faceValidationStatus);
          return <tr key={rowId} data-observation-id={rowId} className={rowClass}>
            <td data-label="Empleado"><strong>{attendanceEmployeeName(record)}</strong><span className="muted-line">Legajo {record.employee.legajo}</span></td>
            <td data-label="Fecha y origen">
              <div>
                <span className="attendance-datetime">{formatAttendanceDateTime(item.occurredAt)}</span>
                <span className="muted-line">{attendanceSourceLabel(record.source, item.kind === "SHIFT" ? item.shift.startPunch?.device?.name : item.punch.device?.name)}</span>
              </div>
            </td>
            <td data-label="Problema"><Badge tone={attendanceProblemTone(item.kind === "SHIFT" ? { kind: "SHIFT", status: item.shift.status } : item)}>{problem}</Badge></td>
            <td data-label="Detalle"><span className="attendance-review-detail">{detail}</span></td>
            <td data-label="Acciones">
              <RowActions
                primary={<>
                  {/* FALTA_SALIDA: ir a cargar las horas reales del día en la Carga de horas
                      existente. Sólo navegación — no crea la salida ni resuelve el problema. */}
                  {item.kind === "SHIFT" && item.shift.status === "FALTA_SALIDA" ? (
                    <RowAction icon={Clock3} label="Cargar horas" title="Cargar las horas reales del día en Carga de horas" emphasis to={buildAttendanceHoursLink(item.shift, filters)} />
                  ) : null}
                  <ResolveOrResolved pending={record.reviewStatus === "PENDIENTE"} onResolve={() => onResolve(item.kind, record.id)} />
                </>}
                secondary={item.kind === "SHIFT" ? <>
                  <IconAction icon={FilePlus2} label="Crear novedad" title="Registrar novedad a partir de esta alerta" onClick={() => onCreateNovelty(buildNoveltyPrefillFromAttendanceShiftProblem(item.shift, problem))} />
                  <IconAction icon={ListTree} label="Ver tramos" title="Ver tramos de la jornada" onClick={() => onViewSegments(item.shift)} />
                </> : hasPunchPhoto(item.punch) ? (
                  <IconAction icon={Camera} label="Ver foto" title="Ver foto de la fichada" onClick={() => onViewPhoto(item.punch.id)} />
                ) : undefined}
              />
            </td>
          </tr>;
        })}</tbody>
      </table>
    </TableShell>
  );
}
