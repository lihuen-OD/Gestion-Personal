import type { HourConcept } from "../../types/hourConcept.types";
import { formatDurationMinutes } from "../../utils/hours";

// Editor de un concepto (docs/decisions/MANUAL_BREAKDOWN_PRECEDENCE.md): lo que
// se guarda fija el total de esa persona, fecha y concepto hasta ahora y
// reemplaza lo calculado de las jornadas ya registradas; las jornadas que se
// registren después se suman. Lo calculado se muestra como evidencia.
export function ManualBreakdownEvidence({ loadMode, correctionMinutes, automaticMinutes, accumulatedMinutes }: {
  loadMode: HourConcept["loadMode"];
  /** Valor de la corrección vigente (0 incluido); `null` si no hay. */
  correctionMinutes: number | null;
  /** Lo calculado por el sistema para todas las jornadas del día. */
  automaticMinutes: number;
  /** Lo calculado de jornadas registradas después de la corrección. */
  accumulatedMinutes: number;
}) {
  const calculatesAutomatically = loadMode === "BOTH" || loadMode === "AUTOMATIC";
  const hasCorrection = correctionMinutes !== null;
  return <div className="info-note compact manual-breakdown-evidence" role="note">
    {calculatesAutomatically ? (
      <p>
        <b>Calculado por el sistema: {automaticMinutes > 0 ? formatDurationMinutes(automaticMinutes) : "sin horas"}.</b>{" "}
        {hasCorrection
          ? accumulatedMinutes > 0
            ? `Corrección vigente: ${formatDurationMinutes(correctionMinutes)}, más ${formatDurationMinutes(accumulatedMinutes)} de jornadas registradas después. Computa ${formatDurationMinutes(correctionMinutes + accumulatedMinutes)}.`
            : `Corrección vigente: ${formatDurationMinutes(correctionMinutes)}; reemplaza lo calculado hasta que se guardó.`
          : null}{" "}
        Lo que guardes fija el total de este día hasta ahora; las jornadas que se registren después se suman.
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
