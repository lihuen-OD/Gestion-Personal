export type StatusTone = "success" | "warning" | "danger" | "neutral";

export function statusTone(value: string): StatusTone {
  if (["Activo", "Aprobado", "Vigente", "Exportado"].includes(value)) return "success";
  if (["Inactivo", "Rechazado", "Vencido", "Devuelto"].includes(value)) return "danger";
  if (["En revisión", "Pendiente", "Por vencer"].includes(value)) return "warning";
  return "neutral";
}

// Etapa 15M.20: el par "ACTIVO"/"INACTIVO" (enum crudo del backend, en varios
// catálogos: estructura organizacional, conceptos horarios, categorías
// documentales, parámetros de auditoría, puestos) se reimplementaba con un
// ternario ad-hoc en cada pantalla — un único punto de verdad acá.
export function activoInactivoLabel(value: string): string {
  if (value === "ACTIVO") return "Activo";
  if (value === "INACTIVO") return "Inactivo";
  return "Estado desconocido";
}

const workShiftStatusLabels: Record<string, string> = {
  ABIERTO: "Abierta",
  PROCESADO: "Procesada",
  OBSERVADO: "Observada",
  ANULADO: "Anulada",
  FALTA_SALIDA: "Falta registrar salida",
  FALTA_INGRESO: "Falta registrar ingreso",
  INVALIDO: "Inválida",
  REVISADO: "Revisada",
  CERRADO_MANUAL: "Cerrada manualmente",
};

const workShiftStatusTones: Record<string, StatusTone> = {
  ABIERTO: "neutral",
  PROCESADO: "success",
  OBSERVADO: "warning",
  ANULADO: "danger",
  FALTA_SALIDA: "danger",
  FALTA_INGRESO: "danger",
  INVALIDO: "danger",
  REVISADO: "success",
  CERRADO_MANUAL: "neutral",
};

export function workShiftStatusLabel(value: string): string {
  return workShiftStatusLabels[value] || "Estado de jornada desconocido";
}

export function workShiftStatusTone(value: string): StatusTone {
  return workShiftStatusTones[value] || "neutral";
}

// Asistencia → Problemas de fichada. Antes vivían como mapas locales de
// AttendancePage; un único punto de verdad para textos y tonos.
// Etapa 10E/15M.20: nunca el enum crudo; un status nuevo muestra un texto fijo.
const attendanceShiftProblemLabels: Record<string, string> = {
  OBSERVADO: "Jornada observada",
  FALTA_SALIDA: "Falta registrar la salida",
  FALTA_INGRESO: "Falta registrar el ingreso",
  INVALIDO: "Jornada inválida",
};

export function attendanceShiftProblemLabel(status: string): string {
  return attendanceShiftProblemLabels[status] || "Problema no identificado";
}

/**
 * Tono del problema según lo que falta: un dato faltante que se completa
 * (salida/ingreso, jornada observada, intento rechazado) es warning; una
 * jornada inválida o un día sin ninguna actividad es danger.
 */
export function attendanceProblemTone(problem: { kind: "SHIFT"; status: string } | { kind: "PUNCH" } | { kind: "INACTIVITY" }): StatusTone {
  if (problem.kind === "INACTIVITY") return "danger";
  if (problem.kind === "PUNCH") return "warning";
  return problem.status === "INVALIDO" ? "danger" : "warning";
}

const openShiftRiskLabels: Record<string, string> = {
  NORMAL: "Normal",
  MISSING_OUT: "Posible olvido de salida",
  EXPIRED: "Jornada vencida",
};

const openShiftRiskTones: Record<string, StatusTone> = {
  NORMAL: "success",
  MISSING_OUT: "warning",
  EXPIRED: "danger",
};

export function openShiftRiskLabel(level: string): string {
  return openShiftRiskLabels[level] || "Riesgo no identificado";
}

export function openShiftRiskTone(level: string): StatusTone {
  return openShiftRiskTones[level] || "neutral";
}

const faceValidationLabels: Record<string, string> = {
  VALID: "Rostro válido",
  NO_FACE: "Sin rostro",
  MULTIPLE_FACES: "Más de una cara",
  LOW_LIGHT: "Baja luz",
  FACE_TOO_SMALL: "Rostro pequeño",
  CAMERA_ERROR: "Error cámara",
};

/** Etapa 15M.20: cubre los 6 FaceValidationStatus, con fallback fijo en vez del enum crudo. */
export function faceValidationLabel(status?: string | null): string {
  if (!status) return "Sin validación";
  return faceValidationLabels[status] || "Estado de validación no identificado";
}
