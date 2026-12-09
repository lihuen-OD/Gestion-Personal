import type { AttendanceObservation, AttendancePunch, AttendanceShift } from "../../services/api/attendanceApiService";

// Formato de Asistencia compartido por la página y sus tablas
// (hora operativa de Argentina, igual que el resto del módulo).

const timeFormatter = new Intl.DateTimeFormat("es-AR", {
  timeZone: "America/Argentina/Cordoba",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

const dayMonthFormatter = new Intl.DateTimeFormat("es-AR", {
  timeZone: "America/Argentina/Cordoba",
  day: "2-digit",
  month: "2-digit",
});

export function formatAttendanceTime(value?: string | null) {
  if (!value) return "-";
  return timeFormatter.format(new Date(value));
}

export function formatAttendanceDateTime(value?: string | null) {
  if (!value) return "-";
  return `${dayMonthFormatter.format(new Date(value))} · ${formatAttendanceTime(value)}`;
}

export function attendanceEmployeeName(record: Pick<AttendanceShift, "employee"> | Pick<AttendancePunch, "employee">) {
  return `${record.employee.lastName}, ${record.employee.firstName}`;
}

export function hasPunchPhoto(punch?: { photoStoragePath?: string | null; photoUrl?: string | null; photoFileId?: string | null; thumbnailFileId?: string | null } | null) {
  return Boolean(punch?.photoFileId || punch?.thumbnailFileId || punch?.photoStoragePath || punch?.photoUrl);
}

export function attendanceObservationId(item: AttendanceObservation) {
  if (item.kind === "SHIFT") return `${item.kind}-${item.shift.id}`;
  if (item.kind === "PUNCH") return `${item.kind}-${item.punch.id}`;
  return `${item.kind}-${item.incident.id}`;
}
