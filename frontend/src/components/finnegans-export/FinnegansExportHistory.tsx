import { useState } from "react";
import { Download } from "lucide-react";
import { Badge } from "../ui/Badge";
import { Button } from "../ui/Button";
import { useAsyncAction } from "../../utils/useAsyncAction";
import { formatCalendarDate, formatDateTime } from "../../utils/date";
import { compositionSentence, reexportedCount } from "../../utils/finnegansSelection";
import { downloadFinnegansImportXls, downloadLegacyFinnegansFile, FinnegansXlsCellTooLongError, FinnegansXlsRowLimitError } from "../../utils/finnegansExportFile";
import { finnegansExportApiService, type FinnegansExportHistoryEntry } from "../../services/api/finnegansExportApiService";

// FN6 (D19): cada versión es una selección, no una foto completa del período.
// La etiqueta y el resumen salen de su composición (nuevas / reexportadas), no
// del número de versión; el diff contra la versión anterior ya no informa nada
// útil (compara selecciones distintas) y no se muestra.
function compositionBadge(composition: FinnegansExportHistoryEntry["composition"]) {
  return reexportedCount(composition) > 0
    ? { tone: "warning" as const, label: "Incluye reexportadas" }
    : { tone: "success" as const, label: "Sólo novedades nuevas" };
}

/**
 * FN4/FN6: cada versión se descarga con su formato original (XLS de importación
 * o el XLSX/CSV anterior), siempre desde las filas guardadas en el lote.
 */
export function FinnegansExportHistory({ status, batches, period }: { status: "loading" | "success" | "error"; batches: FinnegansExportHistoryEntry[]; period: string }) {
  const [downloadError, setDownloadError] = useState("");
  const { isRunning: downloading, run: download } = useAsyncAction(async (batch: FinnegansExportHistoryEntry) => {
    setDownloadError("");
    try {
      const detail = await finnegansExportApiService.getHistoryDetail(batch.id);
      if (detail.batch.layout === "FINNEGANS_IMPORT_V1" && detail.import) await downloadFinnegansImportXls(detail.import.rows, period);
      else await downloadLegacyFinnegansFile(detail.rows, period, detail.batch.format === "CSV" ? "CSV" : "XLSX");
    } catch (error) {
      setDownloadError(error instanceof FinnegansXlsRowLimitError || error instanceof FinnegansXlsCellTooLongError ? error.message : "No pudimos descargar esa versión. Intentá nuevamente.");
    }
  });

  if (status === "loading") return <div className="empty"><span>Cargando historial...</span></div>;
  if (status === "error") return <div className="empty"><span>No pudimos cargar el historial de este período.</span></div>;
  if (!batches.length) return <div className="empty"><span>Todavía no se generó ningún archivo para este período.</span></div>;

  return (
    <>
      {downloadError ? <div className="form-error" role="alert">{downloadError}</div> : null}
      <div className="timeline">
        {batches.map((batch) => {
          const badge = compositionBadge(batch.composition);
          const formatLabel = batch.layout === "FINNEGANS_IMPORT_V1"
            ? `XLS Finnegans${batch.applicationDate ? ` · aplicación ${formatCalendarDate(batch.applicationDate)}` : ""}`
            : `${batch.format} (formato anterior)`;
          return (
            <div key={batch.id}>
              <i />
              <b>
                Versión {batch.version} <Badge tone={badge.tone}>{badge.label}</Badge>
              </b>
              <span>
                {formatDateTime(batch.createdAt)} · {formatLabel}
                {batch.createdByName ? ` · ${batch.createdByName}` : ""}
              </span>
              <p>{compositionSentence(batch.composition)}</p>
              {batch.reason ? <p>Motivo de la reexportación: {batch.reason}</p> : null}
              <Button variant="ghost" icon={Download} disabled={downloading} onClick={() => void download(batch)} aria-label={`Descargar versión ${batch.version}`}>
                Descargar
              </Button>
            </div>
          );
        })}
      </div>
    </>
  );
}
