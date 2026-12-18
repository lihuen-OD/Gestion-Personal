// Intervalo que sólo corre con la pestaña visible (mismo criterio que
// AttendancePage): oculta no pide nada; al volver ejecuta `tick` en el acto y
// reinicia el ciclo, así no hay un segundo pedido inmediato. Devuelve la
// función de limpieza.
export function startVisibleInterval(tick: () => void, intervalMs: number) {
  let timer: number | undefined;
  const stop = () => window.clearInterval(timer);
  const start = () => {
    timer = window.setInterval(tick, intervalMs);
  };
  const onVisibilityChange = () => {
    stop();
    if (document.visibilityState !== "visible") return;
    tick();
    start();
  };
  if (document.visibilityState === "visible") start();
  document.addEventListener("visibilitychange", onVisibilityChange);
  return () => {
    stop();
    document.removeEventListener("visibilitychange", onVisibilityChange);
  };
}
