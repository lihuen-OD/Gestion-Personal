import { Pencil, UserPlus, X } from "lucide-react";
import { useEffect, useState } from "react";
import { ApiError, getUserErrorMessage } from "../../services/api/apiClient";
import { hourConceptApiService } from "../../services/api/hourConceptApiService";
import { hourConceptResponsibleApiService, type HourConceptResponsible, type HourConceptResponsibleDetail, type ResponsibleCandidate } from "../../services/api/hourConceptResponsibleApiService";
import type { ListMeta } from "../../services/api/listQuery";
import { confirmAction } from "../../services/appDialog";
import type { Employee } from "../../types";
import type { HourConcept } from "../../types/hourConcept.types";
import { roleLevel } from "../../utils/roles";
import { activoInactivoLabel } from "../../utils/status";
import { TOAST_SUCCESS_MS } from "../../utils/toast";
import { useAsyncAction } from "../../utils/useAsyncAction";
import { EmployeeRemoteSelector, type EmployeeOptionsLoader } from "../employees/EmployeeRemoteSelector";
import { Badge } from "../ui/Badge";
import { Button } from "../ui/Button";
import { ChoiceGroup } from "../ui/ChoiceGroup";
import { DataTable } from "../ui/DataTable";
import { ErrorState } from "../ui/ErrorState";
import { LoadingState } from "../ui/LoadingState";
import { Modal } from "../ui/Modal";
import { OverflowCell } from "../ui/OverflowCell";
import { Pagination } from "../ui/Pagination";
import { ResponsibleUserSelector } from "./ResponsibleUserSelector";

const PAGE_SIZE = 20;

type Scope = "SPECIFIC" | "ALL";
type SelectableEmployee = Pick<Employee, "id" | "legajo" | "firstName" | "lastName"> & { cuil?: string; status: "ACTIVO" | "INACTIVO" };

// El selector sólo usa estos datos del legajo.
const toSelectable = ({ status, ...employee }: SelectableEmployee) => ({ cuil: "", ...employee, status: activoInactivoLabel(status) }) as Employee;

const enabledEmployeesLoader = (conceptId: string): EmployeeOptionsLoader => async ({ search, page, take }) => {
  const result = await hourConceptApiService.getHourConceptEmployees(conceptId, { search, page, take, status: "ACTIVO" });
  return { items: result.items.map(({ employee: { id, legajo, firstName, lastName, cuil, status } }) => toSelectable({ id, legajo, firstName, lastName, cuil, status })), meta: result.meta };
};

const scopeLabel = (item: HourConceptResponsible) => item.coversAllEmployees
  ? "Todos los habilitados"
  : `${item.employeeCount} ${item.employeeCount === 1 ? "empleado específico" : "empleados específicos"}`;

export const acceptsResponsibles = (concept: HourConcept) =>
  concept.status === "ACTIVO" && !concept.systemRole && (concept.loadMode === "MANUAL" || concept.loadMode === "BOTH");

/**
 * Responsables de carga de un concepto (docs/decisions/HOUR_CONCEPT_RESPONSIBLES.md).
 * `concept` es el guardado, no el borrador en edición: el permiso se evalúa
 * contra lo que está en la base.
 */
export function HourConceptResponsiblesPanel({ concept, refreshKey }: { concept: HourConcept; refreshKey?: number }) {
  const [list, setList] = useState<{ rows: HourConceptResponsible[]; meta: ListMeta } | null>(null);
  const [page, setPage] = useState(1);
  const [failed, setFailed] = useState(false);
  const [reload, setReload] = useState(0);
  const [notice, setNotice] = useState("");
  const [editing, setEditing] = useState<HourConceptResponsible | "new" | null>(null);
  const items = list?.rows;
  const allowed = acceptsResponsibles(concept);
  const refresh = () => setReload((value) => value + 1);
  const notify = (text: string, ms = TOAST_SUCCESS_MS) => { setNotice(text); setTimeout(() => setNotice(""), ms); };

  useEffect(() => {
    let cancelled = false;
    setFailed(false);
    hourConceptResponsibleApiService.list(concept.id, { page, take: PAGE_SIZE })
      .then(({ items: rows, meta }) => {
        if (cancelled) return;
        // La última fila de la página se quitó: vuelve a la última que existe.
        if (!rows.length && page > 1) setPage(Math.max(1, Math.min(page - 1, Math.ceil(meta.total / PAGE_SIZE))));
        else setList({ rows, meta });
      })
      .catch(() => { if (!cancelled) { setList(null); setFailed(true); } });
    return () => { cancelled = true; };
  }, [concept.id, page, reload, refreshKey]);

  const { isRunning: isRevoking, run: revoke } = useAsyncAction(async (item: HourConceptResponsible) => {
    if (!(await confirmAction(`${item.user.name} dejará de cargar ${concept.name} por esta asignación. Las horas ya cargadas no cambian.`, { title: "Quitar responsable", confirmLabel: "Quitar", tone: "danger" }))) return;
    try {
      await hourConceptResponsibleApiService.revoke(concept.id, item.user.id);
      notify("Responsable quitado.");
    } catch (error) {
      notify(getUserErrorMessage(error, "No pudimos quitar al responsable. Intentá nuevamente."), 4000);
    }
    refresh();
  });

  return (
    <div className="associated-employees-panel embedded">
      <div className="block-card-head">
        <div>
          <h4>Responsables de carga</h4>
          <p>Opcional. Usuarios de Nivel 2 o 3 que cargan sólo este concepto, aunque los empleados no estén a su cargo.</p>
        </div>
        {allowed ? (
          <div className="tracked-actions">
            <Button variant="primary" icon={UserPlus} onClick={() => setEditing("new")}>Agregar responsable</Button>
          </div>
        ) : null}
      </div>
      {notice ? <div className="toast" role="status">{notice}</div> : null}
      {!allowed ? (
        <div className="info-note compact"><p>Sólo se asignan responsables a conceptos activos con carga manual. {items?.length ? "Las asignaciones existentes no tienen efecto mientras tanto." : ""}</p></div>
      ) : null}
      {allowed || items?.length || failed ? (
        <DataTable
          status={failed ? "error" : !items ? "loading" : items.length ? "ready" : "empty"}
          minWidth={720}
          loadingRows={2}
          emptyText="Sin responsables específicos: cargan este concepto los responsables habituales de cada empleado."
          errorMessage="No pudimos cargar los responsables de este concepto."
          onRetry={refresh}
        >
          <table>
            <thead><tr><th>Usuario</th><th>Nivel</th><th>Empleados</th><th>Estado</th><th>Acciones</th></tr></thead>
            <tbody>
              {items?.map((item) => (
                <tr key={item.user.id}>
                  <td><OverflowCell value={`${item.user.name} · ${item.user.email}`} /></td>
                  <td>Nivel {roleLevel(item.user.role)}</td>
                  <td>{scopeLabel(item)}</td>
                  <td><Badge tone={item.user.status === "ACTIVO" ? "success" : "neutral"}>{activoInactivoLabel(item.user.status)}</Badge></td>
                  <td>
                    <div className="table-actions">
                      {allowed && item.user.status === "ACTIVO" ? (
                        <button type="button" className="table-icon-action" title="Editar" aria-label={`Editar responsable ${item.user.name}`} onClick={() => setEditing(item)}><Pencil size={14} /><span>Editar</span></button>
                      ) : null}
                      <button type="button" className="table-icon-action danger-link" title="Quitar" aria-label={`Quitar responsable ${item.user.name}`} disabled={isRevoking} onClick={() => void revoke(item)}><X size={14} /><span>Quitar</span></button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </DataTable>
      ) : null}
      {list && list.meta.total > PAGE_SIZE ? <Pagination page={list.meta.page} pageSize={list.meta.pageSize} total={list.meta.total} hasMore={list.meta.hasMore} onPageChange={setPage} itemLabel="responsables" /> : null}
      {editing ? (
        <ResponsibleDialog
          concept={concept}
          user={editing === "new" ? null : editing.user}
          onOutdated={refresh}
          close={() => setEditing(null)}
          onSaved={() => { setEditing(null); notify("Responsable guardado."); refresh(); }}
        />
      ) : null}
    </div>
  );
}

const isOutdated = (error: unknown) => error instanceof ApiError && (error.code === "HOUR_CONCEPT_RESPONSIBLE_STALE" || error.code === "HOUR_CONCEPT_RESPONSIBLE_NOT_FOUND");

type DialogProps = {
  concept: HourConcept;
  /** null = alta. */
  user: HourConceptResponsible["user"] | null;
  close: () => void;
  onSaved: () => void;
  /** La asignación cambió o ya no existe: el listado quedó viejo. */
  onOutdated: () => void;
};

function ResponsibleDialog(props: DialogProps) {
  const { concept, user, close, onOutdated } = props;
  // Al editar, los empleados y su versión se leen al abrir: nunca del listado.
  const [detail, setDetail] = useState<HourConceptResponsibleDetail | null>(null);
  const [failure, setFailure] = useState<{ message: string; canRetry: boolean } | null>(null);
  const [reload, setReload] = useState(0);
  const [isSaving, setIsSaving] = useState(false);
  const userId = user?.id;

  useEffect(() => {
    if (!userId) return undefined;
    let cancelled = false;
    setFailure(null);
    hourConceptResponsibleApiService.get(concept.id, userId)
      .then((result) => { if (!cancelled) setDetail(result); })
      .catch((error: unknown) => {
        if (cancelled) return;
        const outdated = isOutdated(error);
        setFailure({ message: outdated ? "Esta asignación ya no existe. Actualizamos el listado." : getUserErrorMessage(error, "No pudimos cargar esta asignación. Intentá nuevamente."), canRetry: !outdated });
        if (outdated) onOutdated();
      });
    return () => { cancelled = true; };
    // onOutdated es una función nueva en cada render del panel.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [concept.id, userId, reload]);

  return (
    <Modal title={user ? "Editar responsable de carga" : "Agregar responsable de carga"} subtitle={concept.name} close={close} closeDisabled={isSaving}>
      {user && failure ? <ErrorState message={failure.message} onRetry={failure.canRetry ? () => setReload((value) => value + 1) : undefined} />
        : user && !detail ? <LoadingState variant="inline" text="Cargando asignación..." />
          : <ResponsibleForm {...props} current={detail} onSavingChange={setIsSaving} />}
    </Modal>
  );
}

function ResponsibleForm({ concept, current, close, onSaved, onOutdated, onSavingChange }: DialogProps & {
  current: HourConceptResponsibleDetail | null;
  onSavingChange: (isSaving: boolean) => void;
}) {
  const [candidate, setCandidate] = useState<ResponsibleCandidate | null>(null);
  // Sin opción previa al agregar: el alcance siempre se elige.
  const [scope, setScope] = useState<Scope | null>(current ? (current.coversAllEmployees ? "ALL" : "SPECIFIC") : null);
  const [employees, setEmployees] = useState<Employee[]>(() => current?.employees.map(toSelectable) ?? []);
  const [loadOptions] = useState(() => enabledEmployeesLoader(concept.id));
  const [loadCandidates] = useState(() => (filters: { search?: string; page: number; take: number }) => hourConceptResponsibleApiService.searchCandidates(concept.id, filters));
  const [error, setError] = useState("");
  // Otra persona cambió la asignación: no se puede guardar encima, hay que reabrir.
  const [outdated, setOutdated] = useState(false);

  const { isRunning: isSaving, run: save } = useAsyncAction(async () => {
    const userId = current?.user.id ?? candidate?.id;
    if (!userId) return setError("Elegí un usuario.");
    if (!scope) return setError("Elegí para qué empleados cargará este concepto.");
    if (scope === "SPECIFIC" && !employees.length) return setError("Elegí al menos un empleado.");
    onSavingChange(true);
    try {
      await hourConceptResponsibleApiService.save(concept.id, userId, {
        coversAllEmployees: scope === "ALL",
        employeeIds: scope === "ALL" ? [] : employees.map((employee) => employee.id),
        expectedUpdatedAt: current?.updatedAt ?? null,
      });
      onSaved();
    } catch (failure) {
      setError(getUserErrorMessage(failure, "No pudimos guardar el responsable. Intentá nuevamente."));
      if (isOutdated(failure)) {
        setOutdated(true);
        onOutdated();
      }
    } finally {
      onSavingChange(false);
    }
  });

  return (
    <div className="form-stack responsible-form">
      {outdated ? null : (
        <>
          {current ? (
            <label>Usuario<input value={`${current.user.name} · ${current.user.email}`} disabled /></label>
          ) : (
            <div className="responsible-user-field">
              <span>Usuario *</span>
              <ResponsibleUserSelector selected={candidate} load={loadCandidates} disabled={isSaving} onChange={(next) => { setCandidate(next); setError(""); }} />
            </div>
          )}
          <ChoiceGroup<Scope>
            legend="¿Para qué empleados?"
            options={[
              { value: "SPECIFIC", label: "Empleados específicos", description: "Sólo los que elijas entre los habilitados." },
              { value: "ALL", label: "Todos los habilitados", description: "Incluye a quienes se habiliten más adelante." },
            ]}
            value={scope}
            onChange={(value) => { setScope(value); setError(""); }}
            disabled={isSaving}
          />
          {scope === "SPECIFIC" ? <EmployeeRemoteSelector selected={employees} multiple browseAll loadOptions={loadOptions} onChange={(next) => { setEmployees(next); setError(""); }} /> : null}
          {concept.workTreatment === "WITHIN_BASE" ? (
            <div className="info-note compact">
              <b>Este concepto está dentro de la jornada</b>
              <p>No puede superar las horas base del día. El responsable no las ve, pero podría deducirlas probando qué cantidades se aceptan.</p>
            </div>
          ) : null}
        </>
      )}
      {error ? <p className="error" role="alert">{error}</p> : null}
      <div className="form-actions">
        <Button variant="subtle" onClick={close} disabled={isSaving}>{outdated ? "Cerrar" : "Cancelar"}</Button>
        {outdated ? null : <Button variant="primary" onClick={save} disabled={isSaving}>{isSaving ? "Guardando..." : "Guardar"}</Button>}
      </div>
    </div>
  );
}
