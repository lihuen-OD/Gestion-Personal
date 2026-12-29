import type { SystemNotification } from "../services/api/workforceApiService";
import { argentinaDateKey } from "./argentinaDateKey";
import { formatCalendarDate } from "./date";

/**
 * Agrupación visual de Notificaciones por empleado y día calendario argentino.
 *
 * Es sólo presentación: opera sobre la lista ya cargada, que es siempre un
 * prefijo exacto del orden del backend (lastActivityAt, createdAt, id DESC —
 * docs/decisions/NOTIFICATIONS_EVENT_ORDER.md). No reordena ni filtra nada:
 * cada grupo conserva el orden del backend y los grupos aparecen en el orden
 * de su notificación más reciente. Un grupo partido entre páginas se completa
 * solo al cargar las siguientes, porque se vuelve a agrupar la lista acumulada.
 *
 * Los avisos de asistencia ya llegan agrupados por jornada desde el backend
 * (`operationalDate`, docs/decisions/SMART_ATTENDANCE_NOTIFICATIONS.md): cada
 * uno es su propia tarjeta. Esta agrupación sigue para los avisos anteriores.
 */
export type NotificationGroup = {
  key: string;
  dayKey: string;
  // Sólo cuando el backend lo resolvió para esa notificación; sin empleado,
  // cada notificación forma su propio grupo (no se mezclan hechos ajenos).
  employee?: NonNullable<SystemNotification["employee"]>;
  items: SystemNotification[];
  unreadCount: number;
};

/** Fecha de la jornada en las agrupadas; si no, día calendario Argentina de `eventAt`. */
export function notificationDayKey(item: SystemNotification): string {
  return item.operationalDate ?? argentinaDateKey(item.eventAt);
}

// El día de un `dayKey` es un día calendario, no un instante: se lee en UTC
// para que la zona horaria del navegador no lo corra.
const weekdayFormatter = new Intl.DateTimeFormat("es-AR", { weekday: "long", timeZone: "UTC" });

/** "Sábado 19/09/2026": encabezado de la tarjeta del día. */
export function notificationDayLabel(dayKey: string): string {
  const weekday = weekdayFormatter.format(new Date(`${dayKey}T00:00:00.000Z`));
  return `${weekday.charAt(0).toUpperCase()}${weekday.slice(1)} ${formatCalendarDate(dayKey)}`;
}

function groupKeyOf(item: SystemNotification, dayKey: string): string {
  return item.employee && !item.operationalDate ? `employee:${item.employee.id}:${dayKey}` : `notification:${item.id}`;
}

export function groupNotifications(items: SystemNotification[]): NotificationGroup[] {
  const groups = new Map<string, NotificationGroup>();
  for (const item of items) {
    const dayKey = notificationDayKey(item);
    const key = groupKeyOf(item, dayKey);
    const group = groups.get(key);
    if (group) {
      group.items.push(item);
      if (item.status === "NO_LEIDA") group.unreadCount += 1;
    } else {
      groups.set(key, { key, dayKey, employee: item.employee, items: [item], unreadCount: item.status === "NO_LEIDA" ? 1 : 0 });
    }
  }
  return [...groups.values()];
}

/**
 * ¿Puede haber, en las páginas que faltan, otro aviso del empleado y día de este
 * grupo? Las páginas van por última actividad, no por la fecha del hecho: un
 * aviso viejo recuperado hoy sube solo y el resto de su día queda más abajo.
 *
 * Lo que falta tiene actividad igual o anterior a la de la última fila cargada,
 * y ningún aviso tiene actividad anterior a su hecho. Entonces sólo los días
 * posteriores al de esa última actividad están completos; de los demás no se
 * afirma nada mientras haya más (`hasMore`). Los grupos sin empleado y las
 * jornadas agrupadas por el backend son una sola notificación: nunca se parten.
 */
export function isGroupPossiblyIncomplete(group: NotificationGroup, loaded: SystemNotification[], hasMore: boolean): boolean {
  const last = loaded.at(-1);
  if (!hasMore || !last || !group.employee || group.items[0]?.operationalDate) return false;
  return group.dayKey <= argentinaDateKey(last.lastActivityAt ?? last.eventAt);
}
