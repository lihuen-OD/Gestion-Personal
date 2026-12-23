import { useState } from "react";
import { Eye, EyeOff, FileDown, RefreshCw } from "lucide-react";
import { Badge } from "../ui/Badge";
import { Button } from "../ui/Button";
import { DataTable } from "../ui/DataTable";
import { Modal } from "../ui/Modal";
import { OverflowCell } from "../ui/OverflowCell";
import { formatCalendarDate } from "../../utils/date";
import { FINNEGANS_IMPORT_COLUMNS } from "../../utils/finnegansExportFile";
import { compositionSentence, duplicateWarningLabels, exportStatusBadges, reexportedCount, type FinnegansExportFailure } from "../../utils/finnegansSelection";
import type { FinnegansExportRequest, FinnegansSelectionReview } from "../../services/api/finnegansExportApiService";

const MIN_REASON_LENGTH = 5;

/**
 * Una revisión abierta (FN6-4). `review` son las filas exactas que devolvió
 * `/review` y cuya huella se envía al exportar; `idempotencyKey` vale para esta
 * revisión. `invalid`: el backend rechazó la huella y hay que revisar de nuevo.
 * `pending`: el último intento terminó sin respuesta; el reintento reenvía ese
 * mismo pedido (misma key), así nunca se crea otra versión.
 */
export type FinnegansReviewSession = {
  noveltyIds: string[];
  review: FinnegansSelectionReview;
  changed: ReadonlySet<string>;
  idempotencyKey: string;
  invalid: boolean;
  pending: FinnegansExportRequest | null;
};

type Props = {
  session: FinnegansReviewSession;
  failure: FinnegansExportFailure | null;
  exporting: boolean;
  reviewing: boolean;
  onConfirm: (confirmation: { acknowledged: boolean; reason: string }) => void;
  onReviewAgain: () => void;
  onClose: () => void;
};

export function FinnegansReviewModal({ session, failure, exporting, reviewing, onConfirm, onReviewAgain, onClose }: Props) {
  const { review, changed, invalid, pending } = session;
  // La confirmación y la privacidad valen para UNA revisión (su huella): una
  // revisión nueva llega sin confirmar y con las descripciones ocultas.
  const [acknowledgedFor, setAcknowledgedFor] = useState<string | null>(null);
  const [descriptionsFor, setDescriptionsFor] = useState<string | null>(null);
  const [reason, setReason] = useState("");
  const acknowledged = acknowledgedFor === review.confirmationFingerprint;
  const showDescriptions = descriptionsFor === review.confirmationFingerprint;
  const hasDescriptions = review.entries.some((entry) => entry.row.DESCRIPCION);
  const reexported = reexportedCount(review.composition);
  const reasonValid = reason.trim().length >= MIN_REASON_LENGTH;
  const busy = exporting || reviewing;
  const canConfirm = !invalid && !busy && (!!pending || !review.requiresReexportConfirmation || (acknowledged && reasonValid));

  return (
    <Modal
      size="wide"
      title="Revisar y generar archivo"
      subtitle={`Período ${review.period} · fecha de aplicación ${formatCalendarDate(review.applicationDate)}`}
      close={onClose}
      closeDisabled={busy}
    >
      <div className="form-stack finnegans-review">
        {invalid ? (
          <div className="info-note readiness-blocked" role="alert">
            <b>⚠ La revisión ya no está vigente</b>
            <p>{failure?.message}</p>
          </div>
        ) : (
          <>
            <div className="info-note compact">
              <b>{compositionSentence(review.composition)}</b>
              <p>El archivo va a tener exactamente las filas de esta tabla. Generarlo no las importa en Finnegans: después hay que importar el archivo allá.</p>
            </div>
            {changed.size ? (
              <div className="info-note compact readiness-blocked">
                <b>⚠ {changed.size === 1 ? "1 fila cambió" : `${changed.size} filas cambiaron`} desde que armaste la selección</b>
                <p>Están marcadas como «Cambió». Se exporta lo que ves en esta revisión.</p>
              </div>
            ) : null}
            {review.rangeInProgressCount ? (
              <div className="info-note compact">
                <b>{review.rangeInProgressCount === 1 ? "1 novedad tiene un rango que todavía no terminó" : `${review.rangeInProgressCount} novedades tienen un rango que todavía no terminó`}</b>
                <p>Se pueden exportar. Si después cambian sus fechas o su valor, van a figurar como modificadas para volver a exportarlas.</p>
              </div>
            ) : null}
            {review.warnings.total ? (
              <div className="info-note compact">
                <b>{review.warnings.total === 1 ? "1 fila" : `${review.warnings.total} filas`} del mismo legajo y novedad que Finnegans podría tomar como repetidas</b>
                <p>No se elimina ni se combina ninguna. Revisalas en la columna «Avisos».</p>
              </div>
            ) : null}
            {hasDescriptions ? (
              <div className="finnegans-review-toolbar">
                <Button variant="ghost" icon={showDescriptions ? EyeOff : Eye} onClick={() => setDescriptionsFor(showDescriptions ? null : review.confirmationFingerprint)}>
                  {showDescriptions ? "Ocultar descripciones" : "Mostrar descripciones"}
                </Button>
              </div>
            ) : null}
            <DataTable status="ready" minWidth={1320}>
              <table aria-label="Filas que se van a exportar">
                <thead>
                  <tr>
                    <th>Persona</th>
                    {FINNEGANS_IMPORT_COLUMNS.map((column) => <th key={column}>{column}</th>)}
                    <th>Exportación</th>
                    <th>Avisos</th>
                  </tr>
                </thead>
                <tbody>
                  {review.entries.map((entry) => {
                    const badge = exportStatusBadges[entry.exportState.status];
                    return (
                      <tr key={entry.noveltyId}>
                        <td className="finnegans-person">
                          <OverflowCell value={entry.row.employeeName || "-"} />
                          <span className="table-sub">{entry.row.detail}</span>
                        </td>
                        {FINNEGANS_IMPORT_COLUMNS.map((column) => (
                          <td key={column} className={column === "DESCRIPCION" ? undefined : "finnegans-nowrap"}>
                            {column === "LEGAJO" ? <b>{entry.row.LEGAJO}</b>
                              : column === "DESCRIPCION" ? (!entry.row.DESCRIPCION ? "-" : showDescriptions ? <OverflowCell value={entry.row.DESCRIPCION} /> : <span className="table-sub">Oculta</span>)
                              : entry.row[column] || "-"}
                          </td>
                        ))}
                        <td><Badge tone={badge.tone}>{badge.label}</Badge></td>
                        <td>
                          <div className="finnegans-badges">
                            {changed.has(entry.noveltyId) ? <Badge tone="warning">Cambió</Badge> : null}
                            {entry.rangeInProgress ? <Badge tone="info">Rango en curso</Badge> : null}
                            {entry.row.aviso ? <Badge tone="warning">{duplicateWarningLabels[entry.row.aviso]}</Badge> : null}
                            {!changed.has(entry.noveltyId) && !entry.rangeInProgress && !entry.row.aviso ? "-" : null}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </DataTable>
            {review.requiresReexportConfirmation ? (
              <div className="info-note readiness-blocked">
                <b>⚠ {reexported === 1 ? "1 novedad ya está" : `${reexported} novedades ya están`} en archivos generados de este período</b>
                <p>Si Finnegans ya las importó, volver a importarlas puede duplicarlas. Confirmá la reexportación e indicá el motivo.</p>
                <label className="mini-check">
                  <input
                    type="checkbox"
                    checked={acknowledged}
                    disabled={busy || !!pending}
                    onChange={(event) => setAcknowledgedFor(event.target.checked ? review.confirmationFingerprint : null)}
                  />
                  <span>Quiero incluirlas de nuevo en un archivo</span>
                </label>
                <label className="finnegans-reason">
                  Motivo de la reexportación
                  <textarea
                    spellCheck
                    lang="es-AR"
                    value={reason}
                    maxLength={500}
                    disabled={busy || !!pending}
                    aria-invalid={reason.length > 0 && !reasonValid ? true : undefined}
                    onChange={(event) => setReason(event.target.value)}
                    placeholder="Ej.: se corrigió la cantidad de días de una licencia"
                  />
                </label>
              </div>
            ) : null}
          </>
        )}
        {failure && !invalid ? <div className="form-error" role="alert">{failure.message}</div> : null}
        <div className="form-actions">
          <Button variant="subtle" disabled={busy} onClick={onClose}>Cancelar</Button>
          {invalid ? (
            <Button icon={RefreshCw} loading={reviewing} disabled={busy} onClick={onReviewAgain}>
              {reviewing ? "Revisando..." : "Revisar de nuevo"}
            </Button>
          ) : (
            <Button icon={FileDown} loading={exporting} disabled={!canConfirm} onClick={() => onConfirm({ acknowledged, reason: reason.trim() })}>
              {exporting ? "Generando..." : pending ? "Reintentar" : "Generar archivo XLS"}
            </Button>
          )}
        </div>
      </div>
    </Modal>
  );
}
