import { useState } from "react";
import { Download } from "lucide-react";
import { Modal } from "../ui/Modal";
import { Button } from "../ui/Button";
import { ChoiceGroup } from "../ui/ChoiceGroup";
import { ApiError, getUserErrorMessage, saveDownloadedFile } from "../../services/api/apiClient";
import { CLOSURE_EXPORT_STALE_LIST_CODES, CLOSURE_HOURS_EXPORT_MAX_SELECTED, workforceApiService, type MonthlyClosure } from "../../services/api/workforceApiService";
import { formatPeriodLabel } from "../../utils/period";

type Scope = "ALL_CLOSED" | "SELECTED";

const legajos = (count: number) => `${count} ${count === 1 ? "legajo" : "legajos"}`;

/**
 * Exportación de horas para liquidación (docs/decisions/MONTHLY_CLOSURE_HOURS_EXPORT_CM1.md).
 * Niveles 1, 2 y 3, sobre los legajos de su alcance. Alcance explícito: todos los cerrados del período o los
 * seleccionados en la tabla; una selección con legajos abiertos no se exporta
 * parcialmente (el backend vuelve a validarlo todo).
 */
export function MonthlyClosureHoursExportDialog({ period, closedCount, closedEmployeesFingerprint, selectedRows, close, onExported, onScopeChanged }: {
  period: string;
  /** Cierres CERRADO del período en el alcance del usuario (incluye legajos dados de baja). */
  closedCount: number;
  /** Huella del backend de esos mismos cierres: "todos los cerrados" exporta sólo si no cambiaron. */
  closedEmployeesFingerprint: string;
  selectedRows: MonthlyClosure[];
  close: () => void;
  onExported: (employeeCount: number) => void;
  /** El backend informó que los cierres cambiaron (alcance o legajos reabiertos): la pantalla recarga el listado. */
  onScopeChanged: () => void;
}) {
  const [scope, setScope] = useState<Scope>(selectedRows.length ? "SELECTED" : "ALL_CLOSED");
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState("");
  const periodLabel = formatPeriodLabel(period);
  const openSelected = selectedRows.filter((row) => row.status !== "CERRADO");
  const count = scope === "ALL_CLOSED" ? closedCount : selectedRows.length;
  const emptyReason = scope === "ALL_CLOSED"
    ? (closedCount ? "" : `No hay legajos con ${periodLabel} cerrado.`)
    : (selectedRows.length ? "" : "Seleccioná en la tabla los legajos que querés exportar.");
  // Las restricciones de la selección (abiertos, tope) sólo aplican al alcance "seleccionados".
  const selectedScope = scope === "SELECTED";
  const showOpenSelected = selectedScope && openSelected.length > 0;
  const overLimit = selectedScope && selectedRows.length > CLOSURE_HOURS_EXPORT_MAX_SELECTED;
  const canExport = !emptyReason && !showOpenSelected && !overLimit && !exporting;

  const changeScope = (value: Scope) => { setScope(value); setError(""); };

  const runExport = async () => {
    setExporting(true); setError("");
    try {
      const file = await workforceApiService.exportClosureHours(scope === "ALL_CLOSED"
        ? { period, scope, expectedEmployeeCount: closedCount, closedEmployeesFingerprint }
        : { period, scope, employeeIds: selectedRows.map((row) => row.employeeId) });
      saveDownloadedFile(file.blob, file.fileName);
      onExported(count);
    } catch (cause) {
      setError(getUserErrorMessage(cause, "No se pudo generar el archivo. Intentá nuevamente."));
      if (cause instanceof ApiError && CLOSURE_EXPORT_STALE_LIST_CODES.has(cause.code)) onScopeChanged();
    } finally { setExporting(false); }
  };

  return <Modal title="Exportar horas para liquidación" subtitle={periodLabel} close={close} closeDisabled={exporting}>
    <div className="form-stack closure-export">
      <ChoiceGroup<Scope>
        legend="¿Qué legajos querés exportar?"
        hint="Incluye a quienes hoy están dados de baja si tienen el mes cerrado."
        value={scope}
        onChange={changeScope}
        disabled={exporting}
        options={[
          { value: "ALL_CLOSED", label: "Todos los legajos cerrados", description: `${legajos(closedCount)} con ${periodLabel} cerrado.` },
          { value: "SELECTED", label: "Legajos seleccionados", description: selectedRows.length ? `${legajos(selectedRows.length)} ${selectedRows.length === 1 ? "seleccionado" : "seleccionados"} en la tabla.` : "No hay legajos seleccionados en la tabla." },
        ]}
      />
      {overLimit ? (
        <div className="closure-export-open" role="alert">
          <b>Se pueden exportar hasta {CLOSURE_HOURS_EXPORT_MAX_SELECTED} legajos seleccionados por vez y hay {selectedRows.length} seleccionados.</b>
          <span>Reducí la selección o elegí «Todos los legajos cerrados», que no tiene límite.</span>
        </div>
      ) : null}
      {showOpenSelected ? (
        <div className="closure-export-open" role="alert">
          <b>{openSelected.length === 1 ? "Un legajo seleccionado no tiene el mes cerrado." : `${openSelected.length} legajos seleccionados no tienen el mes cerrado.`}</b>
          <span>{openSelected.length === 1 ? "Cerralo o quitalo" : "Cerralos o quitalos"} de la selección para exportar. No se exporta una selección incompleta.</span>
          <ul>{openSelected.map((row) => <li key={row.employeeId}><b>{row.employee.legajo}</b> {row.employee.lastName}, {row.employee.firstName}</li>)}</ul>
        </div>
      ) : null}
      {emptyReason ? <p className="closure-export-empty">{emptyReason}</p> : null}
      <div className="info-note">
        El Excel tiene una fila por legajo con Horas totales, Horas normales y cada concepto horario, en horas para liquidación
        (con los multiplicadores de horas especiales) tal como quedaron en cada cierre. Horas normales incluye la cobertura de novedades
        aprobadas que computan en la liquidación (por ejemplo, vacaciones); esas novedades también se informan en la exportación a Finnegans.
      </div>
      {error ? <div className="form-error" role="alert">{error}</div> : null}
      <div className="form-actions">
        <Button variant="subtle" disabled={exporting} onClick={close}>Cancelar</Button>
        <Button variant="primary" icon={Download} loading={exporting} disabled={!canExport} onClick={() => void runExport()}>
          {exporting ? "Generando archivo..." : count ? `Exportar ${legajos(count)}` : "Exportar"}
        </Button>
      </div>
    </div>
  </Modal>;
}
