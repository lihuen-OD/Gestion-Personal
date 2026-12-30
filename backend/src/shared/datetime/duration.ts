/** Duración para mostrar: "50 min", "1 h", "1 h 15 min". El dato sigue siendo en minutos enteros. */
export function formatMinutes(minutes: number) {
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (!hours) return `${rest} min`;
  return rest ? `${hours} h ${rest} min` : `${hours} h`;
}
