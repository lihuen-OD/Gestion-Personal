import { clearDashboardMetricsCache } from "../dashboard/dashboard.cache";
import { clearDocumentsReadCaches } from "../documents/documents.cache";
import { clearNoveltiesReadCaches } from "../novelties/novelties.cache";
import { clearShiftAlertReadCaches } from "../shifts/shiftAlert.cache";
import { clearShiftAssignmentSummaryCache } from "../shifts/shiftAssignment.cache";
import { clearTimeEntriesReadCaches } from "../time-entries/timeEntries.cache";
import { clearMonthlyClosuresReadCaches } from "../workforce-management/workforce.cache";
import { clearEmployeeReadCaches } from "./employees.controller";
import { nextArgentinaMidnightUtc } from "../../shared/datetime/argentinaTime";

/**
 * Única invalidación para un cambio de ALCANCE de legajos: lo que altera el
 * resultado de `employeeAccessWhere` para algún usuario.
 *
 * Quién la llama (después del commit, nunca dentro de la transacción):
 * - Legajos → responsables/asignaciones (`replaceAssignments`): agrega o quita
 *   un TIME_RESPONSIBLE, que cambia el alcance del Nivel 2 responsable y el
 *   de todo Nivel 3 que él supervise.
 * - Usuarios → alta/edición: rol, estado y supervisión Nivel 2 → Nivel 3.
 * - Turnos fijos, rotaciones (miembros, vigencias, grupo) y plantillas: definen
 *   el grupo de un legajo, que restringe a un Nivel 3 restringido.
 * - `startDailyEmployeeScopeInvalidation`: al cambiar el día (vigencias por fecha).
 *
 * Limpia, completas, las cachés de lectura con clave por usuario cuya
 * respuesta sale de `employeeAccessWhere` (las claves no permiten ubicar a
 * "todos los Nivel 3 que supervisa X", y estos cambios son operaciones de
 * administración poco frecuentes):
 * - Legajos: detalle, grilla horaria, listado, resumen, organigrama, opciones;
 * - Horas/asistencia: listado, resumen, período por persona, asistencia,
 *   inicio y observaciones;
 * - Novedades, Documentos, Alertas de turnos, resumen de Turnos;
 * - Cierres mensuales y correcciones;
 * - Dashboard.
 * Pendientes, Francos y Feriados no tienen caché backend. Las cachés globales
 * (catálogos, plantillas, reglas, auditoría, usuarios) y las de notificaciones
 * (por destinatario, no por alcance) no se tocan.
 */
export function invalidateEmployeeScopeCaches() {
  clearEmployeeReadCaches();
  clearTimeEntriesReadCaches();
  clearNoveltiesReadCaches();
  clearDocumentsReadCaches();
  clearShiftAlertReadCaches();
  clearShiftAssignmentSummaryCache();
  clearMonthlyClosuresReadCaches();
  clearDashboardMetricsCache();
}

/**
 * El alcance depende de vigencias por fecha (TIME_RESPONSIBLE, turnos fijos,
 * membresías de rotación) que cambian solas al empezar el día en Argentina,
 * sin ninguna escritura que invalide. Cada proceso web limpia sus cachés de
 * alcance a esa hora (+1 s de margen). Devuelve cómo detenerlo.
 */
export function startDailyEmployeeScopeInvalidation(now: () => Date = () => new Date()): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = () => {
    const current = now();
    const delay = Math.max(nextArgentinaMidnightUtc(current).getTime() - current.getTime() + 1_000, 1_000);
    timer = setTimeout(() => {
      invalidateEmployeeScopeCaches();
      arm();
    }, delay);
    timer.unref?.();
  };
  arm();
  return () => clearTimeout(timer);
}
