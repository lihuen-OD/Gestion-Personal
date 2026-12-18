import { Plus, Power, X } from "lucide-react";
import { useEffect, useState } from "react";
import { confirmAction } from "../../services/appDialog";
import { shiftAssignmentApiService, type ShiftAssignment } from "../../services/api/shiftAssignmentApiService";
import { workforceApiService, type ShiftTemplate } from "../../services/api/workforceApiService";
import { getUserErrorMessage } from "../../services/api/apiClient";
import type { Employee, User } from "../../types";
import { useAsyncAction } from "../../utils/useAsyncAction";
import { assignmentVigencyLabel, assignmentVigencyStatus, assignmentVigencyTone, buildShiftAssignmentVigencyPayload, formatAssignmentDate, formatWeekdays } from "../../utils/shiftAssignment";
import { Badge } from "../ui/Badge";
import { EmptyState } from "../ui/EmptyState";
import { ErrorState } from "../ui/ErrorState";
import { LoadingState } from "../ui/LoadingState";
import { Button } from "../ui/Button";
import { TableShell } from "../ui/TableShell";
import { ShiftAssignmentVigencyFields } from "../shared/ShiftAssignmentVigencyFields";
import { argentinaDateKey } from "../../utils/argentinaDateKey";
import { shiftGroupLabel } from "../../utils/shiftGroups";
import { useShiftGroupAccess } from "../../utils/shiftGroupAccess";
import { shiftScheduleLabel } from "../../utils/shiftSchedule";

function todayDateInput() {
  return argentinaDateKey(new Date());
}

// R3.2: el grupo mostrado es el del TURNO (lugar donde se trabaja ese turno),
// no un atributo del empleado. Sale del catálogo de turnos que el panel ya carga.
// R8: un turno que no está en el catálogo de quien consulta es de un grupo que
// no administra (el backend filtra el catálogo): se muestra sólo lectura.
function ShiftAssignmentTable({ rows, canEditRow, onToggle, onRemove, templatesById }: { rows: ShiftAssignment[]; canEditRow: (assignment: ShiftAssignment) => boolean; onToggle: (assignment: ShiftAssignment) => void; onRemove: (assignment: ShiftAssignment) => void; templatesById: ReadonlyMap<string, ShiftTemplate> }) {
  const canEdit = rows.some(canEditRow);
  return (
    <TableShell minWidth={1060}>
      <table>
        <thead>
          <tr>
            <th>Turno</th>
            <th>Grupo</th>
            <th>Categoría</th>
            <th>Horario</th>
            <th>Desde</th>
            <th>Hasta</th>
            <th>Días</th>
            <th>Vigencia</th>
            <th>Observación</th>
            {canEdit ? <th>Acciones</th> : null}
          </tr>
        </thead>
        <tbody>
          {rows.map((assignment) => (
            <tr key={assignment.id}>
              <td><b>{assignment.shiftTemplate.name}</b></td>
              <td>{templatesById.has(assignment.shiftTemplateId) ? shiftGroupLabel(templatesById.get(assignment.shiftTemplateId)?.shiftGroup) : <span className="shift-assignment-foreign">Otro grupo</span>}</td>
              <td>{assignment.shiftTemplate.categoryName || <em>Sin categoría</em>}</td>
              <td>{shiftScheduleLabel(assignment.shiftTemplate)}</td>
              <td>{formatAssignmentDate(assignment.effectiveFrom)}</td>
              <td>{formatAssignmentDate(assignment.effectiveTo)}</td>
              <td>{formatWeekdays(assignment.weekdays)}</td>
              <td><Badge tone={assignmentVigencyTone(assignmentVigencyStatus(assignment.effectiveFrom, assignment.effectiveTo))}>{assignmentVigencyLabel(assignmentVigencyStatus(assignment.effectiveFrom, assignment.effectiveTo))}</Badge></td>
              <td>{assignment.observation || <em>Sin observación</em>}</td>
              {canEdit && !canEditRow(assignment) ? (
                <td><span className="muted small" title="Turno de un grupo que no administrás">Sólo lectura</span></td>
              ) : canEdit ? (
                <td>
                  <div className="table-actions">
                    <button type="button" className="table-icon-action" title={assignment.status === "HABILITADO" ? "Deshabilitar" : "Habilitar"} aria-label={assignment.status === "HABILITADO" ? "Deshabilitar" : "Habilitar"} onClick={() => onToggle(assignment)}>
                      <Power size={14} /><span>{assignment.status === "HABILITADO" ? "Deshabilitar" : "Habilitar"}</span>
                    </button>
                    <button type="button" className="table-icon-action danger-link" title="Quitar" aria-label="Quitar" onClick={() => onRemove(assignment)}>
                      <X size={14} /><span>Quitar</span>
                    </button>
                  </div>
                </td>
              ) : null}
            </tr>
          ))}
        </tbody>
      </table>
    </TableShell>
  );
}

export function EmployeeShiftsPanel({ employee, canEdit: canEditAll = false }: { employee: Employee; user: User; canEdit?: boolean }) {
  // R8: RRHH (canEdit) administra todo; un Nivel 2/3 con grupos, sólo los
  // turnos de sus grupos. El backend vuelve a validar grupo y legajo.
  const { hasGroups, canManageGroup } = useShiftGroupAccess();
  const canEdit = canEditAll || hasGroups;
  const [assignments, setAssignments] = useState<ShiftAssignment[]>([]);
  const [templates, setTemplates] = useState<ShiftTemplate[]>([]);
  const [loadStatus, setLoadStatus] = useState<"loading" | "success" | "error">("loading");
  const [refresh, setRefresh] = useState(0);
  const [selectedTemplateId, setSelectedTemplateId] = useState("");
  const [effectiveFrom, setEffectiveFrom] = useState(todayDateInput());
  const [effectiveTo, setEffectiveTo] = useState("");
  const [weekdays, setWeekdays] = useState<number[]>([]);
  const [observation, setObservation] = useState("");
  const [notice, setNotice] = useState("");

  useEffect(() => {
    let mounted = true;
    setLoadStatus("loading");
    Promise.all([shiftAssignmentApiService.getAll({ employeeId: employee.id }), workforceApiService.shiftTemplates()])
      .then(([assignmentItems, templateItems]) => {
        if (!mounted) return;
        setAssignments(assignmentItems);
        setTemplates(templateItems);
        setLoadStatus("success");
      })
      .catch(() => {
        if (mounted) setLoadStatus("error");
      });
    return () => {
      mounted = false;
    };
  }, [employee.id, refresh]);

  const { isRunning: isAssigning, run: assign } = useAsyncAction(async () => {
    if (!selectedTemplateId || !effectiveFrom) return;
    try {
      await shiftAssignmentApiService.assign({
        employeeIds: [employee.id],
        shiftTemplateId: selectedTemplateId,
        observation: observation.trim() || null,
        ...buildShiftAssignmentVigencyPayload({ effectiveFrom, effectiveTo, weekdays }),
      });
      setSelectedTemplateId("");
      setEffectiveFrom(todayDateInput());
      setEffectiveTo("");
      setWeekdays([]);
      setObservation("");
      setNotice("Turno asignado correctamente.");
      setRefresh((value) => value + 1);
      setTimeout(() => setNotice(""), 2200);
    } catch (reason) {
      setNotice(getUserErrorMessage(reason, "No pudimos asignar el turno."));
    }
  });

  const toggle = async (assignment: ShiftAssignment) => {
    const activating = assignment.status === "DESHABILITADO";
    if (!(await confirmAction(`¿Querés ${activating ? "habilitar" : "deshabilitar"} el turno "${assignment.shiftTemplate.name}" para este empleado?`, { title: `${activating ? "Habilitar" : "Deshabilitar"} turno`, confirmLabel: activating ? "Habilitar" : "Deshabilitar", tone: activating ? "primary" : "danger" }))) return;
    try {
      await shiftAssignmentApiService.update(assignment.id, { status: activating ? "HABILITADO" : "DESHABILITADO" });
      setRefresh((value) => value + 1);
    } catch (reason) {
      setNotice(getUserErrorMessage(reason, "No pudimos cambiar el estado del turno."));
    }
  };

  const remove = async (assignment: ShiftAssignment) => {
    if (!(await confirmAction(`¿Querés quitar la asociación con el turno "${assignment.shiftTemplate.name}"?`, { title: "Quitar turno", confirmLabel: "Quitar", tone: "danger" }))) return;
    try {
      await shiftAssignmentApiService.remove(assignment.id);
      setRefresh((value) => value + 1);
    } catch (reason) {
      setNotice(getUserErrorMessage(reason, "No pudimos quitar la asociación."));
    }
  };

  if (loadStatus === "loading") return <LoadingState text="Cargando turnos asociados..." />;
  if (loadStatus === "error") return <ErrorState message="No pudimos cargar los turnos asociados." onRetry={() => setRefresh((value) => value + 1)} />;

  const enabled = assignments.filter((assignment) => assignment.status === "HABILITADO");
  const disabled = assignments.filter((assignment) => assignment.status === "DESHABILITADO");
  const assignedTemplateIds = new Set(assignments.map((assignment) => assignment.shiftTemplateId));
  const availableTemplates = templates.filter((template) => template.status === "ACTIVO" && !assignedTemplateIds.has(template.id) && canManageGroup(template.shiftGroupId ?? null));
  const templatesById = new Map(templates.map((template) => [template.id, template]));
  const canEditRow = (assignment: ShiftAssignment) => canEdit && templatesById.has(assignment.shiftTemplateId) && canManageGroup(templatesById.get(assignment.shiftTemplateId)?.shiftGroupId ?? null);
  const hasForeign = !canEditAll && assignments.some((assignment) => !canEditRow(assignment));

  return (
    <>
      {notice ? <div className="toast">{notice}</div> : null}
      {hasForeign && canEdit ? (
        <div className="info-note compact" role="note"><p>Los turnos de grupos que no administrás se muestran sólo para consulta.</p></div>
      ) : null}
      {canEdit && (canEditAll || availableTemplates.length) ? (
        <>
          <div className="form-grid">
            <label className="field">
              <span>Agregar turno</span>
              <select value={selectedTemplateId} onChange={(e) => setSelectedTemplateId(e.target.value)}>
                <option value="">Seleccionar turno...</option>
                {availableTemplates.map((template) => (
                  <option key={template.id} value={template.id}>
                    {template.name} · {shiftGroupLabel(template.shiftGroup)}{template.categoryName ? ` (${template.categoryName})` : ""}
                  </option>
                ))}
              </select>
            </label>
            <ShiftAssignmentVigencyFields
              effectiveFrom={effectiveFrom}
              effectiveTo={effectiveTo}
              weekdays={weekdays}
              onEffectiveFromChange={setEffectiveFrom}
              onEffectiveToChange={setEffectiveTo}
              onWeekdaysChange={setWeekdays}
            />
            <label className="field"><span>Observación (opcional)</span><input spellCheck lang="es-AR" value={observation} onChange={(e) => setObservation(e.target.value)} placeholder="Ej: rota semana por medio con turno tarde" /></label>
          </div>
          <div className="form-actions">
            <Button variant="primary" disabled={isAssigning || !selectedTemplateId || !effectiveFrom} onClick={assign}>
              <Plus size={15} /> {isAssigning ? "Asignando..." : "Agregar turno"}
            </Button>
          </div>
        </>
      ) : null}

      {!assignments.length ? (
        <EmptyState text="El empleado no tiene turnos asociados. Sus fichadas se evaluarán por horas trabajadas, duración máxima y observaciones, sin control de llegada tarde o salida anticipada." />
      ) : (
        <>
          <h4>Turnos habilitados ({enabled.length})</h4>
          {enabled.length ? <ShiftAssignmentTable rows={enabled} canEditRow={canEditRow} onToggle={toggle} onRemove={remove} templatesById={templatesById} /> : <EmptyState size="compact" text="Ningún turno habilitado." />}
          <h4>Turnos deshabilitados ({disabled.length})</h4>
          {disabled.length ? <ShiftAssignmentTable rows={disabled} canEditRow={canEditRow} onToggle={toggle} onRemove={remove} templatesById={templatesById} /> : <EmptyState size="compact" text="Ningún turno deshabilitado." />}
        </>
      )}
    </>
  );
}
