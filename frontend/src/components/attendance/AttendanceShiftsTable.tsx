import { AlertTriangle, Camera, CheckCircle2, Clock3, DoorOpen, Eye, ListTree } from "lucide-react";
import type { AttendanceShift } from "../../services/api/attendanceApiService";
import { argentinaDateKey } from "../../utils/argentinaDateKey";
import { attendanceSourceLabel } from "../../utils/attendanceSource";
import { formatDurationMinutes } from "../../utils/hours";
import { faceValidationLabel, openShiftRiskLabel, openShiftRiskTone, workShiftStatusLabel, workShiftStatusTone } from "../../utils/status";
import { Badge } from "../ui/Badge";
import { EmptyState } from "../ui/EmptyState";
import { TableShell } from "../ui/TableShell";
import { attendanceEmployeeName, formatAttendanceDateTime, formatAttendanceTime, hasPunchPhoto } from "./attendanceFormat";
import { IconAction, RowAction, RowActions } from "./AttendanceRowActions";

export type ShiftActionType = "close" | "missing" | "observe";

function PunchEvidence({ punch, onViewPhoto }: { punch?: AttendanceShift["startPunch"] | AttendanceShift["endPunch"] | null; onViewPhoto: (id: string) => void }) {
  if (!punch) return null;
  return (
    <div className="attendance-evidence">
      <span>{faceValidationLabel(punch.faceValidationStatus)}</span>
      {hasPunchPhoto(punch) ? <IconAction icon={Camera} label="Ver foto" title="Ver foto de la fichada" onClick={() => onViewPhoto(punch.id)} /> : null}
    </div>
  );
}

function EmployeeCell({ shift }: { shift: AttendanceShift }) {
  const position = shift.employee.position?.name;
  return (
    <td>
      <strong>{attendanceEmployeeName(shift)}</strong>
      <span className="muted-line">Legajo {shift.employee.legajo}{position ? ` · ${position}` : ""}</span>
    </td>
  );
}

function hoursLoadLink(shift: AttendanceShift) {
  return `/horas/${shift.employeeId}?period=${argentinaDateKey(shift.startAt).slice(0, 7)}`;
}

/**
 * Jornadas del día seleccionado. "open": ordenadas por riesgo (backend), con
 * turno, salida esperada y las acciones de cierre. "closed": salida, total y
 * tramos calculados. Las acciones siguen siendo las mismas de siempre: sólo
 * cambia su jerarquía visual.
 */
export function AttendanceShiftsTable({ variant, items, emptyText, onAction, onViewPhoto, onViewSegments }: {
  variant: "open" | "closed";
  items: AttendanceShift[];
  emptyText: string;
  onAction: (shift: AttendanceShift, action: ShiftActionType) => void;
  onViewPhoto: (id: string) => void;
  onViewSegments?: (shift: AttendanceShift) => void;
}) {
  if (!items.length) return <EmptyState text={emptyText} icon={Clock3} />;
  const open = variant === "open";
  return (
    <TableShell minWidth={900}>
      <table className={`attendance-table attendance-${variant}-table`}>
        <thead>
          <tr>
            <th>Empleado</th>
            <th>Ingreso</th>
            {open ? <th>Turno</th> : <th>Salida</th>}
            {open ? <th>Salida esperada</th> : <th>Total</th>}
            {open ? <th>Riesgo</th> : <th>Tramos</th>}
            <th>Origen</th>
            {!open && <th>Estado</th>}
            <th>Acciones</th>
          </tr>
        </thead>
        <tbody>
          {items.map((shift) => (
            <tr key={shift.id}>
              <EmployeeCell shift={shift} />
              <td>
                <span className="attendance-datetime">{formatAttendanceDateTime(shift.startAt)}</span>
                <PunchEvidence punch={shift.startPunch} onViewPhoto={onViewPhoto} />
              </td>
              {open ? (
                <td>{shift.shiftTemplate ? shift.shiftTemplate.name : <em>Sin turno</em>}</td>
              ) : (
                <td>
                  <span className="attendance-datetime">{formatAttendanceDateTime(shift.endAt)}</span>
                  <PunchEvidence punch={shift.endPunch} onViewPhoto={onViewPhoto} />
                </td>
              )}
              {open ? <td><span className="attendance-datetime">{formatAttendanceDateTime(shift.risk?.expectedExitAt)}</span></td> : <td>{formatDurationMinutes(shift.workedMinutes || shift.totalMinutes)}</td>}
              {open ? (
                <td>{shift.risk ? <Badge tone={openShiftRiskTone(shift.risk.level)}>{openShiftRiskLabel(shift.risk.level)}</Badge> : "-"}</td>
              ) : (
                <td>
                  <div className="attendance-segments">
                    {shift.timeSegments.length ? shift.timeSegments.map((segment) => (
                      <span key={segment.id}>{formatAttendanceTime(segment.fromDateTime)} a {formatAttendanceTime(segment.toDateTime)} · {formatDurationMinutes(segment.minutes)}</span>
                    )) : <span>Sin tramos</span>}
                  </div>
                </td>
              )}
              <td>{attendanceSourceLabel(shift.source, shift.startPunch?.device?.name)}</td>
              {!open && <td><Badge tone={workShiftStatusTone(shift.status)}>{workShiftStatusLabel(shift.status)}</Badge></td>}
              <td>
                <RowActions
                  primary={shift.status === "ABIERTO" ? <RowAction icon={CheckCircle2} label="Cerrar" title="Cerrar jornada" emphasis onClick={() => onAction(shift, "close")} /> : undefined}
                  secondary={<>
                    {shift.status === "ABIERTO" ? <IconAction icon={DoorOpen} label="Olvido de salida" title="Registrar olvido de salida" onClick={() => onAction(shift, "missing")} /> : null}
                    {!open && onViewSegments ? <IconAction icon={ListTree} label="Ver detalle de tramos" onClick={() => onViewSegments(shift)} /> : null}
                    {shift.status !== "OBSERVADO" ? <IconAction icon={AlertTriangle} label="Marcar como observada" onClick={() => onAction(shift, "observe")} /> : null}
                    <IconAction icon={Eye} label="Ver carga de horas" to={hoursLoadLink(shift)} />
                  </>}
                />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </TableShell>
  );
}
