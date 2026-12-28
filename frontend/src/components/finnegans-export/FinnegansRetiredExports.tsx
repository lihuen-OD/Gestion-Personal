import { Badge } from "../ui/Badge";
import { DataTable } from "../ui/DataTable";
import { OverflowCell } from "../ui/OverflowCell";
import { FinnegansValidity } from "./FinnegansValidity";
import { formatDateTime } from "../../utils/date";
import { exportHistoryLabel, retiredReasonLabels } from "../../utils/finnegansSelection";
import type { FinnegansExportBatchRef, FinnegansRetiredExport } from "../../services/api/finnegansExportApiService";

/**
 * FN6 (D17): novedades que ya salieron en un archivo del período y después se
 * rechazaron, se eliminaron o dejaron de exportarse. La app no puede quitarlas
 * de Finnegans: RRHH tiene que corregirlas allá si ya se habían importado.
 */
export function FinnegansRetiredExports({ retired, batches }: { retired: FinnegansRetiredExport[]; batches: FinnegansExportBatchRef[] }) {
  const batchById = new Map(batches.map((batch) => [batch.id, batch]));
  return (
    <>
      <div className="finnegans-notes">
        <div className="info-note readiness-blocked">
          <b>⚠ {retired.length === 1 ? "1 novedad ya incluida en un archivo dejó" : `${retired.length} novedades ya incluidas en archivos dejaron`} de exportarse</b>
          <p>Generar el archivo no la quita de Finnegans. Si ya se había importado allá, corregila directamente en Finnegans.</p>
        </div>
      </div>
      <DataTable status="ready" minWidth={960}>
        <table>
          <thead>
            <tr>
              <th>Persona</th>
              <th>Legajo</th>
              <th>Novedad</th>
              <th>Valor 1</th>
              <th>Vigencia</th>
              <th>Situación actual</th>
              <th>Archivos generados</th>
            </tr>
          </thead>
          <tbody>
            {retired.map((item, index) => (
              <tr key={`${item.sourceId ?? item.employeeId}-${item.lastBatchId}-${index}`}>
                <td className="finnegans-person">
                  <OverflowCell value={item.employeeName || "-"} />
                  <span className="table-sub">{item.detail}</span>
                </td>
                <td className="cell-nowrap"><b>{item.legajo}</b></td>
                <td className="cell-nowrap">{item.noveltyCode || "-"}</td>
                <td>{item.value1 || "-"}</td>
                <td><FinnegansValidity from={item.validFrom} to={item.validTo} /></td>
                <td><Badge tone={item.reason === "NO_LONGER_EXPORTED" ? "warning" : "danger"}>{retiredReasonLabels[item.reason]}</Badge></td>
                <td><span className="table-sub">{exportHistoryLabel(item.fileCount, batchById.get(item.lastBatchId), formatDateTime)}</span></td>
              </tr>
            ))}
          </tbody>
        </table>
      </DataTable>
    </>
  );
}
