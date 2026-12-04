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
  return (
    <TableShell minWidth={900}>
      <table className="attendance-table attendance-review-table">
        <thead><tr><th>Empleado</th><th>Fecha y hora</th><th>Problema</th><th>Detalle</th><th>Origen</th><th>Acciones</th></tr></thead>
        <tbody>{items.map((item) => {
          const rowId = attendanceObservationId(item);
          const rowClass = rowId === focusId ? "is-focus-row" : undefined;
          if (item.kind === "INACTIVITY") {
            const incident = item.incident;
            return <tr key={rowId} data-observation-id={rowId} className={rowClass}>
              <td><strong>{attendanceEmployeeName(incident)}</strong><span className="muted-line">Legajo {incident.employee.legajo}</span></td>
              <td>{formatCalendarDate(incident.operationalDate)}</td>
              <td><Badge tone={attendanceProblemTone(item)}>Sin actividad registrada</Badge></td>
              <td><span className="attendance-review-detail">{incident.observation}</span></td>
              <td>Control automático</td>
              <td>
                <RowActions>
                  <ResolveOrResolved pending={incident.status === "PENDIENTE"} onResolve={() => onResolve("INACTIVITY", incident.id)} />
                  <IconAction icon={FilePlus2} label="Crear novedad" title="Registrar novedad a partir de esta alerta" onClick={() => onCreateNovelty(buildNoveltyPrefillFromInactivityIncident(incident))} />
                </RowActions>
              </td>
            </tr>;
          }
          const record = item.kind === "SHIFT" ? item.shift : item.punch;
          const problem = item.kind === "SHIFT" ? attendanceShiftProblemLabel(item.shift.status) : item.punch.type === "INGRESO" ? "Intento de ingreso" : "Intento de salida";
          const detail = item.kind === "SHIFT"
            ? item.shift.observation || (item.shift.status === "FALTA_SALIDA" ? "No se registró la salida" : "Jornada con conflicto")
            : item.punch.observation || faceValidationLabel(item.punch.faceValidationStatus);
          return <tr key={rowId} data-observation-id={rowId} className={rowClass}>
            <td><strong>{attendanceEmployeeName(record)}</strong><span className="muted-line">Legajo {record.employee.legajo}</span></td>
            <td>{formatAttendanceDateTime(item.occurredAt)}</td>
            <td><Badge tone={attendanceProblemTone(item.kind === "SHIFT" ? { kind: "SHIFT", status: item.shift.status } : item)}>{problem}</Badge></td>
            <td><span className="attendance-review-detail">{detail}</span></td>
            <td>{attendanceSourceLabel(record.source, item.kind === "SHIFT" ? item.shift.startPunch?.device?.name : item.punch.device?.name)}</td>
            <td>
              <RowActions>
                {/* FALTA_SALIDA: ir a cargar las horas reales del día en la Carga de horas
                    existente. Sólo navegación — no crea la salida ni resuelve el problema. */}
                {item.kind === "SHIFT" && item.shift.status === "FALTA_SALIDA" ? (
                  <RowAction icon={Clock3} label="Cargar horas" title="Cargar las horas reales del día en Carga de horas" emphasis to={buildAttendanceHoursLink(item.shift, filters)} />
                ) : null}
                <ResolveOrResolved pending={record.reviewStatus === "PENDIENTE"} onResolve={() => onResolve(item.kind, record.id)} />
                {item.kind === "SHIFT" ? <IconAction icon={FilePlus2} label="Crear novedad" title="Registrar novedad a partir de esta alerta" onClick={() => onCreateNovelty(buildNoveltyPrefillFromAttendanceShiftProblem(item.shift, problem))} /> : null}
                {item.kind === "SHIFT" ? <IconAction icon={ListTree} label="Ver tramos" title="Ver tramos de la jornada" onClick={() => onViewSegments(item.shift)} /> : null}
                {item.kind === "PUNCH" && hasPunchPhoto(item.punch) ? <IconAction icon={Camera} label="Ver foto" title="Ver foto de la fichada" onClick={() => onViewPhoto(item.punch.id)} /> : null}
              </RowActions>
            </td>
          </tr>;
        })}</tbody>
      </table>
    </TableShell>
  );
}
