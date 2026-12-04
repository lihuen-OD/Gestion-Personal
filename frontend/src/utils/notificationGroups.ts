import type { SystemNotification } from "../services/api/workforceApiService";
import { argentinaDateKey } from "./argentinaDateKey";
import { formatCalendarDate } from "./date";

/**
 * Agrupación visual de Notificaciones por empleado y día calendario argentino.
 *
 * Es sólo presentación: opera sobre la lista ya cargada, que es siempre un
 * prefijo exacto del orden del backend (eventAt, createdAt, id DESC —
 * docs/decisions/NOTIFICATIONS_EVENT_ORDER.md). No reordena ni filtra nada:
 * cada grupo conserva el orden del backend y los grupos aparecen en el orden
 * de su notificación más reciente. Un grupo partido entre páginas se completa
 * solo al cargar la siguiente, porque se vuelve a agrupar la lista acumulada.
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

/** Día calendario Argentina "AAAA-MM-DD" de la fecha efectiva (`eventAt`). */
export function notificationDayKey(item: SystemNotification): string {
  return argentinaDateKey(item.eventAt);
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
  return item.employee ? `employee:${item.employee.id}:${dayKey}` : `notification:${item.id}`;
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
 * Un grupo de empleado del mismo día que la última fila cargada puede seguir
 * en la página siguiente mientras haya más (`hasMore`): dentro de un día los
 * empleados se intercalan, así que vale aunque esa última fila sea de otro
 * empleado. Los días más recientes ya están completos. Los grupos sin
 * empleado tienen siempre una sola notificación: nunca quedan incompletos.
 */
export function isGroupPossiblyIncomplete(group: NotificationGroup, loaded: SystemNotification[], hasMore: boolean): boolean {
  const last = loaded.at(-1);
  return Boolean(hasMore && group.employee && last && notificationDayKey(last) === group.dayKey);
}
