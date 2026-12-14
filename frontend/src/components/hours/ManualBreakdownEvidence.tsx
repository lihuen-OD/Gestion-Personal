import type { HourConcept } from "../../types/hourConcept.types";
import { formatDurationMinutes } from "../../utils/hours";

// Editor de un concepto (docs/decisions/MANUAL_BREAKDOWN_PRECEDENCE.md): lo que
// se guarda REEMPLAZA al cálculo del sistema para esa persona, fecha y
// concepto; nunca se suma. El valor automático se muestra como evidencia.
export function ManualBreakdownEvidence({ loadMode, hasCorrection, automaticMinutes }: { loadMode: HourConcept["loadMode"]; hasCorrection: boolean; automaticMinutes: number }) {
  const calculatesAutomatically = loadMode === "BOTH" || loadMode === "AUTOMATIC";
  return <div className="info-note compact manual-breakdown-evidence" role="note">
    {calculatesAutomatically ? (
      <p>
        <b>Calculado por el sistema: {automaticMinutes > 0 ? formatDurationMinutes(automaticMinutes) : "sin horas"}.</b>{" "}
        {hasCorrection
          ? "Hay una corrección manual vigente: es el valor que computa y reemplaza al cálculo del sistema."
          : "Lo que guardes reemplaza ese valor para este día; no se suma."}
      </p>
    ) : null}
    <p>
      Para registrar cero horas escribí 00:00.
      {hasCorrection
        ? calculatesAutomatically ? " «Volver al cálculo automático» quita la corrección y vuelve a computar lo que calcula el sistema." : " «Quitar carga» elimina la carga de este día."
        : ""}
    </p>
  </div>;
}
