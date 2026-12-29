import { describe, expect, it } from "vitest";
import type { SystemNotification } from "../services/api/workforceApiService";
import { groupNotifications, isGroupPossiblyIncomplete, notificationDayKey, notificationDayLabel } from "./notificationGroups";

const ana = { id: "emp-ana", legajo: "101", firstName: "Ana", lastName: "Pérez" };
const juan = { id: "emp-juan", legajo: "102", firstName: "Juan", lastName: "Gómez" };

function notification(id: string, eventAt: string, overrides: Partial<SystemNotification> = {}): SystemNotification {
  return { id, type: "ALERTA_FICHADA", priority: "NORMAL", title: `Título ${id}`, message: "", status: "NO_LEIDA", eventAt, createdAt: eventAt, ...overrides };
}

describe("groupNotifications", () => {
  it("agrupa por empleado y día calendario argentino, en el orden del backend", () => {
    const items = [
      notification("a1", "2026-10-05T18:00:00.000Z", { employee: ana }),
      notification("j1", "2026-10-05T15:00:00.000Z", { employee: juan }),
      notification("a2", "2026-10-05T12:00:00.000Z", { employee: ana, status: "LEIDA" }),
      notification("a3", "2026-10-04T12:00:00.000Z", { employee: ana }),
    ];

    const groups = groupNotifications(items);

    expect(groups.map((group) => group.items.map((item) => item.id))).toEqual([["a1", "a2"], ["j1"], ["a3"]]);
    expect(groups.map((group) => group.dayKey)).toEqual(["2026-10-05", "2026-10-05", "2026-10-04"]);
    expect(groups.map((group) => group.unreadCount)).toEqual([1, 1, 1]);
    expect(groups[0]!.employee).toEqual(ana);
  });

  it("corta el día a la medianoche argentina (UTC-3), no a la de UTC", () => {
    // 02:30 UTC del 06/10 = 23:30 del 05/10 en Argentina: mismo día que las 12:00 UTC del 05/10.
    const items = [
      notification("late", "2026-10-06T02:30:00.000Z", { employee: ana }),
      notification("noon", "2026-10-05T12:00:00.000Z", { employee: ana }),
      // 03:00 UTC del 06/10 = 00:00 del 06/10 en Argentina: ya es otro día.
      notification("midnight", "2026-10-06T03:00:00.000Z", { employee: juan }),
    ];

    expect(notificationDayKey(items[0]!)).toBe("2026-10-05");
    expect(notificationDayKey(items[2]!)).toBe("2026-10-06");
    expect(groupNotifications(items.slice(0, 2))).toHaveLength(1);
  });

  it("una inasistencia (eventAt = 00:00 Argentina) cae en su día calendario", () => {
    const absence = notification("absence", "2026-09-19T03:00:00.000Z", { employee: ana, entityType: "AttendanceInactivityIncident" });
    const sameDay = notification("late", "2026-09-19T12:00:00.000Z", { employee: ana });

    const groups = groupNotifications([sameDay, absence]);

    expect(groups).toHaveLength(1);
    expect(groups[0]!.dayKey).toBe("2026-09-19");
  });

  it("sin empleado asociado, cada notificación forma su propio grupo aunque sean del mismo día", () => {
    const groups = groupNotifications([
      notification("c1", "2026-10-05T18:00:00.000Z"),
      notification("c2", "2026-10-05T17:00:00.000Z"),
    ]);

    expect(groups.map((group) => group.items.map((item) => item.id))).toEqual([["c1"], ["c2"]]);
    expect(groups.every((group) => group.employee === undefined)).toBe(true);
  });

  it("la clave del grupo es estable entre agrupaciones sucesivas (refresco o página siguiente)", () => {
    const first = groupNotifications([notification("a1", "2026-10-05T18:00:00.000Z", { employee: ana })]);
    const refreshed = groupNotifications([
      notification("new", "2026-10-05T20:00:00.000Z", { employee: ana }),
      notification("a1", "2026-10-05T18:00:00.000Z", { employee: ana }),
    ]);

    expect(refreshed[0]!.key).toBe(first[0]!.key);
  });
});

describe("isGroupPossiblyIncomplete", () => {
  const items = [
    notification("a1", "2026-10-05T18:00:00.000Z", { employee: ana }),
    notification("a0", "2026-10-04T18:00:00.000Z", { employee: ana }),
    notification("j1", "2026-10-04T12:00:00.000Z", { employee: juan }),
  ];
  const [recentDay, lastDayAna, lastDayJuan] = groupNotifications(items);

  it("mientras haya más páginas, sólo están completos los días posteriores a la última actividad cargada", () => {
    expect(isGroupPossiblyIncomplete(recentDay!, items, true)).toBe(false);
    expect(isGroupPossiblyIncomplete(lastDayAna!, items, true)).toBe(true);
    expect(isGroupPossiblyIncomplete(lastDayJuan!, items, true)).toBe(true);
  });

  it("un aviso viejo recuperado hoy sube a la primera página: su día puede seguir en las siguientes", () => {
    const recovered = notification("a9", "2026-10-01T12:00:00.000Z", { employee: ana, lastActivityAt: "2026-10-05T19:00:00.000Z" });
    const firstPage = [recovered, ...items.slice(0, 1)];
    const [oldDay, today] = groupNotifications(firstPage);
    expect([oldDay!.dayKey, today!.dayKey]).toEqual(["2026-10-01", "2026-10-05"]);
    expect(isGroupPossiblyIncomplete(oldDay!, firstPage, true)).toBe(true);
    // Sigue pendiente aunque las páginas intermedias no traigan nada de ese día…
    const secondPage = [...firstPage, ...items.slice(1)];
    expect(isGroupPossiblyIncomplete(groupNotifications(secondPage)[0]!, secondPage, true)).toBe(true);
    // …y se completa, sin duplicar tarjeta, al llegar a la actividad de ese día y pasarla.
    const rest = notification("a2", "2026-10-01T11:00:00.000Z", { employee: ana });
    const older = notification("j0", "2026-09-30T11:00:00.000Z", { employee: juan });
    const thirdPage = [...secondPage, rest, older];
    const groups = groupNotifications(thirdPage);
    expect(groups[0]!.items.map((item) => item.id)).toEqual(["a9", "a2"]);
    expect(groups.filter((group) => group.dayKey === "2026-10-01")).toHaveLength(1);
    expect(isGroupPossiblyIncomplete(groups[0]!, thirdPage, true)).toBe(false);
  });

  it("sin más páginas ningún grupo queda incompleto", () => {
    expect(isGroupPossiblyIncomplete(lastDayAna!, items, false)).toBe(false);
  });

  it("un grupo sin empleado nunca queda incompleto", () => {
    const loose = [notification("c1", "2026-10-04T10:00:00.000Z")];
    expect(isGroupPossiblyIncomplete(groupNotifications(loose)[0]!, loose, true)).toBe(false);
  });
});

describe("notificationDayLabel", () => {
  it("muestra día de la semana y fecha, sin corrimiento por zona horaria", () => {
    expect(notificationDayLabel("2026-09-19")).toBe("Sábado 19/09/2026");
  });
});

describe("notificaciones agrupadas por jornada en el backend", () => {
  it("cada una es su propia tarjeta, con la fecha de la jornada, y nunca queda incompleta", () => {
    const journey = notification("g1", "2026-12-29T03:00:00.000Z", { employee: ana, operationalDate: "2026-12-29", lastActivityAt: "2026-12-30T10:00:00.000Z", incidents: [] });
    const previous = notification("a1", "2026-12-29T12:00:00.000Z", { employee: ana });
    const groups = groupNotifications([journey, previous]);
    expect(groups.map((group) => [group.dayKey, group.items.length])).toEqual([["2026-12-29", 1], ["2026-12-29", 1]]);
    expect(isGroupPossiblyIncomplete(groups[0]!, [journey, previous], true)).toBe(false);
    expect(isGroupPossiblyIncomplete(groups[1]!, [journey, previous], true)).toBe(true);
  });
});
