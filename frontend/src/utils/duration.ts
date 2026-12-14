// Entrada de duraciones (docs/decisions/MANUAL_BREAKDOWN_PRECEDENCE.md
// §Duraciones; HUMAN_DURATION_FORMAT_15M5.md): toda duración que una persona
// escribe se expresa como horas y minutos (HH:MM) y viaja como minutos
// enteros. Nunca horas decimales: "8.17" se lee "8 h 17 min" pero son 8 h 10 min.
//
// Formatos aceptados (espacios alrededor ignorados):
//   "8", "08", "12"      -> horas enteras (480, 480, 720)
//   "8:17", "08:17"      -> 497
//   "8h17", "8 h 17", "8h" -> separador «h» (cómodo en teclados sin «:»)
//   "8 17"               -> separador espacio
//   "0:00", "0"          -> cero explícito (distinto de vacío)
// Rechazados: decimales ("8.17", "8,5"), negativos, minutos >= 60 o de un
// solo dígito ("8:5" es ambiguo: ¿8:05 u 8:50?), texto y valores fuera de
// los límites del campo.

export type DurationLimits = { minMinutes?: number; maxMinutes?: number };

export type DurationParseResult =
  | { kind: "empty" }
  | { kind: "value"; minutes: number }
  | { kind: "invalid"; message: string };

// «:» y el espacio exigen minutos; «h» puede cerrar sin ellos ("8h").
const DURATION_PATTERN = /^(\d{1,3})(?:\s*:\s*(\d{2})|\s*[hH]\s*(\d{2})?|\s+(\d{2}))?$/;

export function parseDurationInput(text: string | null | undefined, limits: DurationLimits = {}): DurationParseResult {
  const value = (text ?? "").trim();
  if (!value) return { kind: "empty" };
  if (/^\d+[.,]\d*$/.test(value)) {
    return { kind: "invalid", message: "Usá horas y minutos (HH:MM), no decimales. Por ejemplo, 8 h 30 min es 08:30." };
  }
  const match = DURATION_PATTERN.exec(value);
  if (!match) return { kind: "invalid", message: "Formato inválido. Escribí horas y minutos, por ejemplo 08:30." };
  const hours = Number(match[1]);
  const minutesText = match[2] ?? match[3] ?? match[4];
  const minutesPart = minutesText === undefined ? 0 : Number(minutesText);
  if (minutesPart >= 60) return { kind: "invalid", message: "Los minutos van de 00 a 59." };
  const minutes = hours * 60 + minutesPart;
  const { minMinutes = 0, maxMinutes } = limits;
  if (maxMinutes !== undefined && minutes > maxMinutes) {
    return { kind: "invalid", message: `El máximo es ${formatDurationInput(maxMinutes)}.` };
  }
  if (minutes < minMinutes) {
    return { kind: "invalid", message: minMinutes === 1 ? "La duración debe ser mayor a 00:00." : `El mínimo es ${formatDurationInput(minMinutes)}.` };
  }
  return { kind: "value", minutes };
}

/** Minutos válidos o null (vacío o inválido). */
export function durationInputMinutes(text: string | null | undefined, limits: DurationLimits = {}): number | null {
  const result = parseDurationInput(text, limits);
  return result.kind === "value" ? result.minutes : null;
}

/** Minutos -> "HH:MM" (497 -> "08:17", 0 -> "00:00", 1440 -> "24:00"). null/negativo -> "". */
export function formatDurationInput(totalMinutes: number | null | undefined): string {
  if (totalMinutes == null || !Number.isFinite(totalMinutes) || totalMinutes < 0) return "";
  const rounded = Math.round(totalMinutes);
  return `${String(Math.floor(rounded / 60)).padStart(2, "0")}:${String(rounded % 60).padStart(2, "0")}`;
}

/** Texto escrito -> forma canónica "HH:MM" si es válido; si no, el texto tal cual. */
export function normalizeDurationInput(text: string, limits: DurationLimits = {}): string {
  const result = parseDurationInput(text, limits);
  return result.kind === "value" ? formatDurationInput(result.minutes) : text;
}

export const DAY_DURATION_MAX_MINUTES = 24 * 60;
