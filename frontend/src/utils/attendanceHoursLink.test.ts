import { describe, expect, it } from "vitest";
import type { TimeEntry } from "../types";
import {
  CLOCK_TIME_ENTRY_SOURCES,
  buildAttendanceHoursLink,
  nextCalendarDateKey,
  buildAttendanceReturnPath,
  isCalendarDateKey,
  missingExitDayState,
  parseAttendanceReturnPath,
  readAttendanceFilters,
  readHoursProblemContext,
} from "./attendanceHoursLink";

const shift = { id: "shift-1", employeeId: "employee-1", startAt: "2026-08-27T11:00:00.000Z" };

function entry(overrides: Partial<TimeEntry> = {}): TimeEntry {
  return { id: "entry-1", employeeId: "employee-1", period: "2026-08", day: 27, type: "Hora normal", hours: 0, status: "Aprobado", conceptId: "normal", ...overrides };
}

describe("buildAttendanceHoursLink", () => {
  it("lleva a la Carga de horas del legajo con período, fecha, jornada, origen y regreso al problema", () => {
    const url = new URL(buildAttendanceHoursLink(shift, { status: "PENDIENTE", type: "SHIFT", q: "Diaz" }), "http://app.test");
    expect(url.pathname).toBe("/horas/employee-1");
    expect(url.searchParams.get("period")).toBe("2026-08");
    expect(url.searchParams.get("date")).toBe("2026-08-27");
    expect(url.searchParams.get("shift")).toBe("shift-1");
    expect(url.searchParams.get("from")).toBe("attendance-problem");
    expect(url.searchParams.get("returnTo")).toBe("/asistencia?type=SHIFT&q=Diaz&focus=SHIFT-shift-1");
  });

  it("usa el día calendario de Argentina: un ingreso 23:30 ART del 31/08 (02:30Z del 01/09) queda en 2026-08-31", () => {
    const url = new URL(buildAttendanceHoursLink({ ...shift, startAt: "2026-09-01T02:30:00.000Z" }, {}), "http://app.test");
    expect(url.searchParams.get("period")).toBe("2026-08");
    expect(url.searchParams.get("date")).toBe("2026-08-31");
  });
});

describe("parseAttendanceReturnPath — validación estricta", () => {
  it("acepta /asistencia con parámetros permitidos y lo reconstruye", () => {
    expect(parseAttendanceReturnPath("/asistencia")).toBe("/asistencia");
    expect(parseAttendanceReturnPath("/asistencia?observationDate=2026-08-27&type=SHIFT&status=RESUELTA&q=Ana%20D&focus=SHIFT-abc_1")).toBe(
      "/asistencia?observationDate=2026-08-27&type=SHIFT&status=RESUELTA&q=Ana+D&focus=SHIFT-abc_1",
    );
  });

  it.each([
    ["vacío", ""],
    ["null", null],
    ["otro módulo", "/horas?period=2026-08"],
    ["subruta", "/asistencia/x"],
    ["prefijo engañoso", "/asistenciaX"],
    ["host relativo al protocolo", "//evil.test/asistencia"],
    ["URL absoluta", "https://evil.test/asistencia"],
    ["javascript:", "javascript:alert(1)"],
    ["backslash", "/asistencia\\..\\horas"],
    ["ruta codificada", "/asistencia%2F..%2Fhoras"],
    ["doble codificación", "/asistencia%252F..%252Fhoras"],
    ["hash", "/asistencia#x"],
    ["parámetro desconocido", "/asistencia?redirect=https://evil.test"],
    ["parámetro repetido", "/asistencia?type=SHIFT&type=PUNCH"],
    ["tipo inválido", "/asistencia?type=OTRO"],
    ["estado inválido", "/asistencia?status=APROBADA"],
    ["fecha inválida", "/asistencia?observationDate=2026-02-30"],
    ["foco inválido", "/asistencia?focus=PUNCH-1"],
    ["foco con inyección", "/asistencia?focus=SHIFT-1%22%5D"],
    ["búsqueda demasiado larga", `/asistencia?q=${"a".repeat(101)}`],
    ["búsqueda con control", "/asistencia?q=a%0Ab"],
  ])("rechaza %s", (_label, value) => {
    expect(parseAttendanceReturnPath(value)).toBeNull();
  });

  it("omite los valores por defecto al reconstruir", () => {
    expect(buildAttendanceReturnPath({ type: "ALL", status: "PENDIENTE", q: "  " })).toBe("/asistencia");
  });
});

describe("readAttendanceFilters — lectura tolerante en Asistencia", () => {
  it("toma los válidos e ignora los inválidos", () => {
    const filters = readAttendanceFilters(new URLSearchParams("observationDate=2026-13-01&type=PUNCH&status=X&q=Ana&focus=SHIFT-s1"));
    expect(filters).toEqual({ type: "PUNCH", q: "Ana", focus: "SHIFT-s1" });
  });
});

describe("readHoursProblemContext", () => {
  const base = "from=attendance-problem&date=2026-08-27&shift=shift-1&period=2026-08";

  it("arma el contexto con día y regreso validado", () => {
    expect(readHoursProblemContext(new URLSearchParams(`${base}&returnTo=${encodeURIComponent("/asistencia?focus=SHIFT-shift-1")}`), "2026-08")).toEqual({
      dateKey: "2026-08-27",
      day: 27,
      shiftId: "shift-1",
      returnTo: "/asistencia?focus=SHIFT-shift-1",
    });
  });

  it("un returnTo inválido deja el contexto pero sin regreso", () => {
    expect(readHoursProblemContext(new URLSearchParams(`${base}&returnTo=${encodeURIComponent("https://evil.test")}`), "2026-08")?.returnTo).toBeNull();
  });

  it.each([
    ["sin origen", "date=2026-08-27&shift=shift-1"],
    ["otro origen", "from=x&date=2026-08-27&shift=shift-1"],
    ["fecha fuera del período", "from=attendance-problem&date=2026-09-01&shift=shift-1"],
    ["fecha inválida", "from=attendance-problem&date=2026-08-32&shift=shift-1"],
    ["sin jornada", "from=attendance-problem&date=2026-08-27"],
    ["jornada inválida", "from=attendance-problem&date=2026-08-27&shift=a%20b"],
    ["fecha repetida", "from=attendance-problem&date=2026-08-27&date=2026-08-28&shift=shift-1"],
  ])("sin contexto: %s", (_label, query) => {
    expect(readHoursProblemContext(new URLSearchParams(query), "2026-08")).toBeNull();
  });
});

describe("missingExitDayState — usa origen y vínculo con la jornada", () => {
  it("sin carga → none", () => {
    expect(missingExitDayState(undefined, "shift-1").kind).toBe("none");
  });

  it("fila del vencimiento (canal del fichador, de esta jornada, 0 h, sin autor) → automatic-zero", () => {
    expect(missingExitDayState(entry({ source: "KIOSK", workShiftId: "shift-1" }), "shift-1").kind).toBe("automatic-zero");
  });

  it.each([
    ["corregida por una persona (source ADMIN)", { source: "ADMIN", workShiftId: "shift-1", hours: 7, updatedBy: "user-1" }],
    ["0 h corregida explícitamente (source ADMIN)", { source: "ADMIN", workShiftId: "shift-1", updatedBy: "user-1" }],
    ["carga manual (sin source, con autor)", { source: null, workShiftId: null, hours: 8, createdBy: "user-1" }],
    ["de otra jornada", { source: "KIOSK", workShiftId: "shift-2" }],
    ["sin vínculo con la jornada", { source: "KIOSK", workShiftId: null }],
    ["del fichador con horas reales", { source: "KIOSK", workShiftId: "shift-1", hours: 4 }],
    ["con autor aunque sea del fichador", { source: "KIOSK", workShiftId: "shift-1", updatedBy: "user-1" }],
    ["jornada creada por ADMIN (conservador)", { source: "ADMIN", workShiftId: "shift-1" }],
  ])("%s → loaded", (_label, overrides) => {
    expect(missingExitDayState(entry(overrides), "shift-1").kind).toBe("loaded");
  });

  it("la lista de canales del fichador es la del backend", () => {
    expect([...CLOCK_TIME_ENTRY_SOURCES]).toEqual(["PORTAL_DNI", "PUBLIC_CLOCK_PHOTO", "KIOSK", "BIOTIME", "FACIAL"]);
  });
});

describe("isCalendarDateKey", () => {
  it("valida formato y día real", () => {
    expect(isCalendarDateKey("2028-02-29")).toBe(true);
    expect(isCalendarDateKey("2026-02-29")).toBe(false);
    expect(isCalendarDateKey("2026-8-1")).toBe(false);
  });
});

describe("nextCalendarDateKey (jornada que cruza la medianoche)", () => {
  it.each([
    ["2026-08-14", "2026-08-15"],
    ["2026-08-31", "2026-09-01"],
    ["2026-12-31", "2027-01-01"],
    ["2028-02-28", "2028-02-29"],
    ["2026-02-28", "2026-03-01"],
  ])("%s → %s", (from, to) => {
    expect(nextCalendarDateKey(from)).toBe(to);
  });
});
