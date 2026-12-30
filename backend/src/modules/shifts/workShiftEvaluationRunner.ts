import type { WorkShift } from "@prisma/client";
import { prisma, type PrismaTransactionClient } from "../../shared/prisma/client";
import { errorCode } from "../../shared/errors/errorCode";
import { argentinaDateKey, argentinaDateParts, argentinaDayRange, formatArgentinaDate } from "../../shared/datetime/argentinaTime";
import { formatMinutes } from "../../shared/datetime/duration";
import type { z } from "zod";
import type { rotationEntryPayloadSchema, exitPayloadSchema } from "../clock/clockPunchPostProcess.payload";
import { resolveFlexibleSession, type FlexibleDay } from "./flexibleShiftPolicy";
import { shiftOverBeforeExit } from "./flexibleShiftSelection";
import { isRotationBlockShift } from "./rotationEntry";
import type { ShiftTemplateLike } from "./shiftTemplateRef.types";
import { buildTemplateRulesSnapshot, effectiveShiftTemplate } from "./templateRulesSnapshot";
import { recordAttendanceIncident } from "../workforce-management/attendanceNotifications";
import { attendanceRecipients } from "../workforce-management/workforce.service";
import { resolveActiveWorkRegime, shouldSuppressMissingShiftAlert } from "../work-regimes/workRegimes.service";
import { classifyFixedEntry, hasNoEnforceableShift, hasVigentEnabledAssignment, loadConvocationTemplateId, loadEntryDayFacts, unscheduledWorkNote, type UnscheduledWorkReason } from "./unscheduledWork";
import {
  evaluateEntryPunctuality,
  evaluateExitPunctuality,
  evaluateOutOfShiftWorkday,
  evaluateWorkedDuration,
  isEarlyArrivalReviewRequired,
  matchShiftForEmployee,
  workShiftOperationalDateKey,
  type EmployeeShiftAssignmentRef,
  type ShiftMatchResult,
  type ShiftTemplateRef,
} from "./workShiftEvaluation.service";

export type ShiftAlertTypeValue =
  | "INGRESO_TARDE"
  | "INGRESO_ANTICIPADO"
  | "SALIDA_ANTICIPADA"
  | "SALIDA_TARDIA"
  | "TURNO_NO_IDENTIFICADO"
  | "SHIFT_NOT_ENABLED_FOR_EMPLOYEE"
  // Etapa 13E.1: legacy -- ningún camino de código genera este tipo de acá
  // en adelante (ver alertTypeForMatch más abajo). Se conserva en el enum de
  // Prisma y en estos mapas de labels/severidad/mensaje sólo para que las
  // filas de ShiftAlert ya persistidas antes de esta etapa se sigan
  // mostrando correctamente en "Alertas de Turnos" -- ver
  // docs/decisions/SHIFT_CONFIGURATION_ALERT_POLICY_13E.md.
  | "POSSIBLE_SHIFT_CONFIGURATION_MISSING"
  | "JORNADA_INSUFICIENTE"
  | "JORNADA_EXTENDIDA"
  // Etapa 13I: legacy -- ya no se genera (ver evaluateShiftEntry más abajo).
  // El umbral (480 min) estaba hardcodeado, sin ningún campo de Turno/Régimen
  // que lo respaldara, y generaba ruido para regímenes flexibles/turnos
  // partidos. Se conserva en el enum de Prisma y en estos mapas sólo para
  // que las filas ya persistidas se sigan mostrando correctamente -- ver
  // docs/decisions/SHIFT_REST_BETWEEN_SHIFTS_DISABLED_13I.md.
  | "DESCANSO_INSUFICIENTE"
  | "POSIBLE_OLVIDO_SALIDA"
  | "CONCEPTO_NO_HABILITADO"
  | "SEGMENTO_SIN_CLASIFICAR"
  | "JORNADA_FUERA_DE_TURNO"
  // docs/decisions/EMPLOYEE_DAY_OFF.md §9: jornada del fichador en un día de
  // franco. La crea employee-day-offs (post-proceso y guardado del franco).
  | "ACTIVIDAD_EN_FRANCO"
  // docs/decisions/MANUAL_HOURS_VS_CLOCK_PUNCH.md: jornada del fichador sobre
  // una fecha con horas cargadas a mano. La crea time-entries (post-proceso).
  | "ACTIVIDAD_SOBRE_CARGA_MANUAL"
  // R4.5 (SHIFT_ROTATION_AUDIT_PLAN.md §25.7): clasificación informativa de una
  // jornada sin turno programado. Se crea ya RESUELTA y nunca avisa
  // (recordInformativeShiftAlert); nunca pasa por createShiftAlert.
  | "TRABAJO_NO_PROGRAMADO"
  // R4.5: ingreso de un miembro de rotación antes de la ventana de asignación
  // de su bloque posterior del mismo día (antes, TURNO_NO_IDENTIFICADO).
  | "INGRESO_FUERA_DE_VENTANA"
  // Sólo las crea la evaluación diferida de un grupo flexible
  // (docs/decisions/SMART_ATTENDANCE_NOTIFICATIONS.md §B).
  | "POSIBLE_INGRESO_TARDE"
  | "POSIBLE_SALIDA_ANTICIPADA"
  | "HORARIO_NO_IDENTIFICADO";
type ShiftAlertSeverityValue = "INFO" | "ADVERTENCIA" | "CRITICA";

const severityByAlertType: Record<ShiftAlertTypeValue, ShiftAlertSeverityValue> = {
  INGRESO_TARDE: "ADVERTENCIA",
  INGRESO_ANTICIPADO: "INFO",
  SALIDA_ANTICIPADA: "ADVERTENCIA",
  SALIDA_TARDIA: "INFO",
  TURNO_NO_IDENTIFICADO: "ADVERTENCIA",
  SHIFT_NOT_ENABLED_FOR_EMPLOYEE: "ADVERTENCIA",
  POSSIBLE_SHIFT_CONFIGURATION_MISSING: "INFO",
  JORNADA_INSUFICIENTE: "ADVERTENCIA",
  JORNADA_EXTENDIDA: "INFO",
  DESCANSO_INSUFICIENTE: "ADVERTENCIA",
  POSIBLE_OLVIDO_SALIDA: "ADVERTENCIA",
  CONCEPTO_NO_HABILITADO: "ADVERTENCIA",
  SEGMENTO_SIN_CLASIFICAR: "ADVERTENCIA",
  JORNADA_FUERA_DE_TURNO: "ADVERTENCIA",
  ACTIVIDAD_EN_FRANCO: "ADVERTENCIA",
  ACTIVIDAD_SOBRE_CARGA_MANUAL: "ADVERTENCIA",
  TRABAJO_NO_PROGRAMADO: "INFO",
  INGRESO_FUERA_DE_VENTANA: "ADVERTENCIA",
  POSIBLE_INGRESO_TARDE: "ADVERTENCIA",
  POSIBLE_SALIDA_ANTICIPADA: "ADVERTENCIA",
  HORARIO_NO_IDENTIFICADO: "ADVERTENCIA",
};

const labelByAlertType: Record<ShiftAlertTypeValue, string> = {
  INGRESO_TARDE: "Ingreso fuera de tolerancia",
  INGRESO_ANTICIPADO: "Ingreso anticipado",
  SALIDA_ANTICIPADA: "Salida anticipada",
  SALIDA_TARDIA: "Salida fuera de tolerancia",
  TURNO_NO_IDENTIFICADO: "Turno no identificado",
  SHIFT_NOT_ENABLED_FOR_EMPLOYEE: "Turno no habilitado para el empleado",
  // Etapa 13E (docs/decisions/SHIFT_CONFIGURATION_ALERT_POLICY_13E.md): el
  // label anterior ("Posible falta de configuración de turno") afirmaba un
  // hecho de configuración cuando en realidad es sólo una coincidencia
  // horaria contra un turno que no le pertenece al empleado (GENERAL_UNASSIGNED
  // en matchShiftForEmployee) -- nunca una certeza. "Revisar..." pide una
  // acción sin afirmar el diagnóstico.
  POSSIBLE_SHIFT_CONFIGURATION_MISSING: "Revisar configuración de turno",
  JORNADA_INSUFICIENTE: "Jornada por debajo del mínimo",
  JORNADA_EXTENDIDA: "Jornada extendida",
  DESCANSO_INSUFICIENTE: "Descanso insuficiente entre jornadas",
  POSIBLE_OLVIDO_SALIDA: "Posible olvido de salida",
  CONCEPTO_NO_HABILITADO: "Concepto horario detectado pero no habilitado para el empleado",
  SEGMENTO_SIN_CLASIFICAR: "Tramo de jornada sin concepto horario compatible",
  JORNADA_FUERA_DE_TURNO: "Jornada fuera de turno",
  ACTIVIDAD_EN_FRANCO: "Actividad registrada en día de franco",
  ACTIVIDAD_SOBRE_CARGA_MANUAL: "Actividad fichada sobre horas cargadas manualmente",
  TRABAJO_NO_PROGRAMADO: "Trabajo no programado",
  INGRESO_FUERA_DE_VENTANA: "Ingreso fuera del horario del turno",
  POSIBLE_INGRESO_TARDE: "Posible llegada tarde",
  POSIBLE_SALIDA_ANTICIPADA: "Posible salida anticipada",
  HORARIO_NO_IDENTIFICADO: "Horario no identificado",
};

// Destino del aviso: Asistencia, salvo los tipos que se deciden en otra pantalla.
const linkByAlertType: Partial<Record<ShiftAlertTypeValue, string>> = {
  ACTIVIDAD_SOBRE_CARGA_MANUAL: "/horas",
};

const DEFAULT_ALERT_NOTIFICATION_MESSAGE = "La fichada requiere seguimiento. Las horas no fueron modificadas automáticamente.";

// Etapa 13E: cuerpo de notificación específico sólo para los tipos donde el
// mensaje genérico ("la fichada requiere seguimiento") no comunica qué
// revisar -- el resto de los 12 tipos sigue usando el mensaje genérico
// (mismo criterio ya establecido en 13A: no introducir contenido dinámico
// por instancia, sólo variar el texto fijo por TIPO).
const messageByAlertType: Partial<Record<ShiftAlertTypeValue, string>> = {
  POSSIBLE_SHIFT_CONFIGURATION_MISSING:
    "La persona registró una fichada, pero no tiene un turno asignado compatible para ese horario. Revisá si corresponde asignarle un turno.",
  JORNADA_FUERA_DE_TURNO:
    "La jornada registrada no tuvo superposición con el turno asignado para ese día.",
  // Situación para revisión, nunca un incumplimiento (EMPLOYEE_DAY_OFF.md §9).
  ACTIVIDAD_EN_FRANCO:
    "La persona tenía franco asignado para esta fecha y registró actividad. Revisá si corresponde reconocer horas trabajadas.",
  ACTIVIDAD_SOBRE_CARGA_MANUAL:
    "La persona ya tenía horas cargadas manualmente para esta jornada y posteriormente registró actividad mediante el fichador. Revisá si corresponde conservar la carga manual o reemplazarla por las horas efectivamente fichadas.",
};

/**
 * PERF-5D (docs/decisions/F12_PERF_5.md): el post-proceso durable de una fichada
 * corre estas evaluaciones dentro de la transacción de su paso (`db`), junto con
 * la marca del paso: un reintento nunca duplica alertas ni avisos. Las lecturas
 * siguen yendo por el cliente global; sólo las escrituras usan `db`.
 */
export type ShiftEvaluationOptions = { db?: PrismaTransactionClient };

export function toTemplateRef<T extends ShiftTemplateLike>(template: T): ShiftTemplateRef & Pick<T, "startTime" | "endTime"> {
  return {
    id: template.id,
    code: template.code,
    startTime: template.startTime,
    endTime: template.endTime,
    crossesMidnight: template.crossesMidnight,
    entryToleranceBeforeMinutes: template.entryToleranceBeforeMinutes,
    entryToleranceAfterMinutes: template.entryToleranceAfterMinutes,
    exitToleranceBeforeMinutes: template.exitToleranceBeforeMinutes,
    exitToleranceAfterMinutes: template.exitToleranceAfterMinutes,
    minimumMinutesForCompliance: template.minimumMinutesForCompliance,
    maximumInformativeMinutes: template.maximumInformativeMinutes,
    missingOutAlertAfterMinutes: template.missingOutAlertAfterMinutes,
    absoluteOpenShiftLimitMinutes: template.absoluteOpenShiftLimitMinutes,
  };
}

/** Los pasos del post-proceso leen por su transacción: con otra conexión, varios a la vez agotarían el pool esperándose. */
async function loadMatchingContext(employeeId: string, db: Pick<PrismaTransactionClient, "shiftAssignment" | "shiftTemplate">) {
  const [assignments, templates] = await Promise.all([
    db.shiftAssignment.findMany({ where: { employeeId } }),
    db.shiftTemplate.findMany({ where: { status: "ACTIVO" } }),
  ]);
  const employeeAssignments: EmployeeShiftAssignmentRef[] = assignments.map((a) => ({
    shiftTemplateId: a.shiftTemplateId,
    status: a.status,
    effectiveFrom: a.effectiveFrom,
    effectiveTo: a.effectiveTo,
    weekdays: a.weekdays,
  }));
  const activeTemplates = templates.map(toTemplateRef);
  return { employeeAssignments, activeTemplates };
}

export async function createShiftAlert(input: {
  employeeId: string;
  workShiftId: string;
  type: ShiftAlertTypeValue;
  scheduledAt?: Date;
  actualAt: Date;
  differenceMinutes?: number | null;
  severity?: ShiftAlertSeverityValue;
  // Etapa 13B: la alerta (ShiftAlert, historial/auditoría) SIEMPRE se
  // persiste — `notify=false` sólo suprime el aviso (SystemNotification) a
  // RRHH, para no duplicar avisos cuando otra alerta de mayor prioridad ya
  // explica el mismo evento de salida (ver política en
  // docs/decisions/SHIFT_EXIT_CLASSIFICATION_13B.md). Default `true`: no
  // cambia el comportamiento de ningún llamador existente que no lo pase.
  notify?: boolean;
  /** R4.4: texto del aviso para esta instancia (contexto de la situación). Sin él, el texto fijo del tipo. */
  message?: string;
  /** La alerta estaba resuelta y el hecho volvió a darse: la jornada vuelve a quedar sin leer. */
  reactivated?: boolean;
  /** Jornada a la que pertenece, si quien la crea ya la determinó (evaluación flexible). */
  operationalDateKey?: string;
  db?: PrismaTransactionClient;
}) {
  // El override solo existe para casos puntuales que ya tienen su propia
  // severidad de negocio explícita (ej. jornada abierta excedida bajo
  // régimen ALERT_ONLY) — no reemplaza la severidad por defecto del tipo.
  const severity = input.severity ?? severityByAlertType[input.type];
  const db = input.db ?? prisma;
  const alert = await db.shiftAlert.upsert({
    where: { workShiftId_type: { workShiftId: input.workShiftId, type: input.type } },
    create: { employeeId: input.employeeId, workShiftId: input.workShiftId, type: input.type, severity, scheduledAt: input.scheduledAt, actualAt: input.actualAt, differenceMinutes: input.differenceMinutes ?? undefined },
    update: { actualAt: input.actualAt, scheduledAt: input.scheduledAt, differenceMinutes: input.differenceMinutes ?? undefined, severity, status: "PENDIENTE" },
  });
  if (input.notify === false) return alert;
  await notifyShiftAlert({ id: alert.id, employeeId: input.employeeId, workShiftId: input.workShiftId, type: input.type, actualAt: input.actualAt, reactivated: input.reactivated, operationalDateKey: input.operationalDateKey }, input.db, input.message);
  return alert;
}

/**
 * R4.9C.2 (SHIFT_ROTATION_AUDIT_PLAN.md §25.18): crea la alerta SÓLO si no
 * existe (INSERT … ON CONFLICT DO NOTHING sobre el único workShiftId+type) y
 * avisa únicamente quien la insertó. Para chequeos periódicos que pueden
 * correr en paralelo (dos instancias durante un deploy): con leer-y-crear,
 * ambos veían "no existe" y mandaban dos avisos. Nunca reabre ni modifica una
 * alerta existente (a diferencia del upsert de createShiftAlert). Devuelve
 * null si ya existía.
 */
export async function createShiftAlertIfAbsent(input: { employeeId: string; workShiftId: string; type: ShiftAlertTypeValue; actualAt: Date; differenceMinutes?: number | null }) {
  const inserted = await prisma.shiftAlert.createMany({
    data: [{ employeeId: input.employeeId, workShiftId: input.workShiftId, type: input.type, severity: severityByAlertType[input.type], actualAt: input.actualAt, differenceMinutes: input.differenceMinutes ?? undefined }],
    skipDuplicates: true,
  });
  if (inserted.count === 0) return null;
  const alert = await prisma.shiftAlert.findUniqueOrThrow({ where: { workShiftId_type: { workShiftId: input.workShiftId, type: input.type } } });
  await notifyShiftAlert({ id: alert.id, employeeId: input.employeeId, workShiftId: input.workShiftId, type: input.type, actualAt: input.actualAt });
  return alert;
}

/**
 * Aviso (SystemNotification) de una alerta ya persistida. createShiftAlert lo
 * manda al crearla; quien crea la alerta dentro de una transacción crítica con
 * `notify=false` (la salida con horas manuales, MANUAL_HOURS_VS_CLOCK_PUNCH.md)
 * lo manda después desde el post-proceso durable.
 */
export async function notifyShiftAlert(alert: { id: string; employeeId: string; workShiftId: string; type: ShiftAlertTypeValue; actualAt: Date; reactivated?: boolean; operationalDateKey?: string }, db?: PrismaTransactionClient, message?: string) {
  // Etapa 10E: la notificación es best-effort — un fallo acá (ej. un
  // problema transitorio de DB al insertar SystemNotification) nunca debe
  // tirar abajo la fichada real que ya se confirmó, ni impedir que la alerta
  // ya persistida quede registrada. Mismo criterio ya usado para
  // resolveOpenShiftOverflowAlert (Etapa 10B).
  try {
    await recordAttendanceIncident(await attendanceRecipients(alert.employeeId, alert.actualAt, db), alert.operationalDateKey ? { employeeId: alert.employeeId, operationalDateKey: alert.operationalDateKey } : { employeeId: alert.employeeId, workShiftId: alert.workShiftId }, {
      type: "ALERTA_FICHADA",
      title: labelByAlertType[alert.type],
      message: message ?? messageByAlertType[alert.type] ?? DEFAULT_ALERT_NOTIFICATION_MESSAGE,
      entityType: "ShiftAlert",
      entityId: alert.id,
      // Congelado al crear: un upsert posterior de la alerta no mueve esta notificación.
      eventAt: alert.actualAt,
      link: linkByAlertType[alert.type] ?? "/asistencia",
      priority: "ALTA",
      reactivated: alert.reactivated,
    }, db);
  } catch (error) {
    // PERF-5D: dentro de una transacción el fallo ya la abortó; se propaga y
    // el paso entero (alerta + aviso) se reintenta junto.
    if (db) throw error;
    console.error("SHIFT_ALERT_NOTIFY_FAILED", {
      severity: "warning",
      shiftAlertId: alert.id,
      type: alert.type,
      code: errorCode(error),
    });
  }
}

/**
 * R4.5 (SHIFT_ROTATION_AUDIT_PLAN.md §25.7): clasificación INFORMATIVA de una
 * jornada sin turno programado. Se persiste ya RESUELTA (patrón de resolución
 * automática: `resolvedByUserId` NULL + nota), con severidad INFO y sin aviso:
 * no queda pendiente para nadie, se consulta en Alertas (Resueltas/Todas, por
 * tipo) y la fila es su trazabilidad. Idempotente: el `update` vacío nunca
 * reabre, re-clasifica ni avisa (a diferencia de `createShiftAlert`).
 */
export async function recordInformativeShiftAlert(input: { employeeId: string; workShiftId: string; actualAt: Date; reason: UnscheduledWorkReason; dateKey: string; db?: PrismaTransactionClient }) {
  const db = input.db ?? prisma;
  return db.shiftAlert.upsert({
    where: { workShiftId_type: { workShiftId: input.workShiftId, type: "TRABAJO_NO_PROGRAMADO" } },
    create: {
      employeeId: input.employeeId,
      workShiftId: input.workShiftId,
      type: "TRABAJO_NO_PROGRAMADO",
      severity: severityByAlertType.TRABAJO_NO_PROGRAMADO,
      status: "RESUELTA",
      actualAt: input.actualAt,
      resolvedAt: new Date(),
      resolutionNote: unscheduledWorkNote(input.reason, input.dateKey),
    },
    update: {},
  });
}

// Aviso de la actividad en un franco de rotación: informativo, las horas computan.
const ROTATION_REST_ACTIVITY_MESSAGE = "La persona registró actividad en un día de franco de su rotación. Las horas trabajadas se contabilizan normalmente y no requieren aprobación.";

const ROTATION_UNSCHEDULED_REASON: Record<"HOLIDAY_NOT_CONVOKED" | "NO_BLOCKS", UnscheduledWorkReason> = {
  HOLIDAY_NOT_CONVOKED: "FERIADO_NO_CONVOCADO",
  NO_BLOCKS: "FUERA_DEL_TURNO",
};

// Etapa 13E.1 (docs/decisions/SHIFT_CONFIGURATION_ALERT_POLICY_13E.md):
// matchShiftForEmployee (entrada, único llamador de esta función) ya nunca
// produce GENERAL_UNASSIGNED — la búsqueda contra turnos ajenos se eliminó
// por completo. POSSIBLE_SHIFT_CONFIGURATION_MISSING queda sin ningún caso
// funcional real que la dispare: el enum de Prisma se conserva (alertas
// históricas ya persistidas siguen existiendo y se siguen mostrando
// correctamente en "Alertas de Turnos"), pero no hay ningún camino de código
// que vuelva a crear una fila nueva de este tipo. Si resolveMatchForExit
// (salida) resolviera GENERAL_UNASSIGNED en su escenario residual (una
// asignación que dejó de existir entre el ingreso y la salida — ver ese
// comentario más abajo), tampoco corresponde alertar: esta función nunca se
// llama desde salida.
function alertTypeForMatch(match: ShiftMatchResult): ShiftAlertTypeValue | null {
  if (match.case === "DISABLED_FOR_EMPLOYEE") return "SHIFT_NOT_ENABLED_FOR_EMPLOYEE";
  if (match.case === "NO_MATCH") return "TURNO_NO_IDENTIFICADO";
  return null;
}

// Las tres alertas que un régimen con alertOnOutOfShift = false puede
// suprimir: "no tiene turno compatible", "el turno existe pero no está
// habilitado para este empleado" y "posible falta de configuración de
// turno". Las tres son, en esencia, variantes de "este empleado no matcheó
// contra un turno propio válido" — exactamente lo que alertOnOutOfShift=false
// dice que no interesa vigilar para este régimen.
//
// Historial (Etapa 8K): hasta la Etapa 8J, POSSIBLE_SHIFT_CONFIGURATION_MISSING
// quedaba fuera de esta lista a propósito, porque antes solo se generaba
// cuando el empleado no tenía ninguna relación con el turno general que
// matcheó por coincidencia — una señal de configuración real, independiente
// del régimen. Pero desde que matchShiftForEmployee (Etapa 8J) empezó a
// filtrar los turnos "propios" por vigencia/weekday, una asignación
// HABILITADO o DESHABILITADO que no aplica ese día también cae en
// GENERAL_UNASSIGNED si la fichada coincide con la tolerancia general del
// mismo turno — y ese caso SÍ es "este empleado está fuera de su propio
// turno hoy", el escenario exacto que alertOnOutOfShift=false existe para
// silenciar. Se decidió sumarla a la lista en vez de distinguir el origen
// exacto del GENERAL_UNASSIGNED (turno ajeno vs. turno propio no aplicable
// hoy), que hubiera requerido un campo/lógica nueva en ShiftMatchResult sin
// necesidad real.
//
// Etapa 13E.1: POSSIBLE_SHIFT_CONFIGURATION_MISSING queda en esta lista sin
// efecto práctico -- alertTypeForMatch nunca vuelve a devolver ese tipo, así
// que la condición de abajo jamás se evalúa para él. Se deja tal cual (no se
// achica el Set) porque no cuesta nada mantenerlo y documenta la intención
// histórica; si el tipo se retirara del todo más adelante, este Set es uno
// de los lugares a revisar.
const SUPPRESSIBLE_OUT_OF_SHIFT_ALERTS: ReadonlySet<ShiftAlertTypeValue> = new Set([
  "TURNO_NO_IDENTIFICADO",
  "SHIFT_NOT_ENABLED_FOR_EMPLOYEE",
  "POSSIBLE_SHIFT_CONFIGURATION_MISSING",
]);

// Etapa 15M.7C: WorkRegime.kind es la fuente semántica principal. Los
// regímenes SIN_TURNO y TURNO_FLEXIBLE nunca producen alertas por ausencia o
// incompatibilidad de turno, incluso con alertOnOutOfShift=true histórico.
// Sin régimen se conserva el fallback; TURNO_OBLIGATORIO mantiene el opt-out
// histórico del booleano.
async function isOutOfShiftAlertSuppressed(employeeId: string, actualAt: Date, alertType: ShiftAlertTypeValue, db?: PrismaTransactionClient): Promise<boolean> {
  if (!SUPPRESSIBLE_OUT_OF_SHIFT_ALERTS.has(alertType)) return false;
  const regime = await resolveActiveWorkRegime(employeeId, actualAt, db);
  return shouldSuppressMissingShiftAlert(regime);
}

export type RotationEntryPayload = z.output<typeof rotationEntryPayloadSchema>;
export type RotationExitPayload = NonNullable<z.output<typeof exitPayloadSchema>["rotationExit"]>;

const hhmm = (instant: Date) => {
  const { hour, minute } = argentinaDateParts(instant);
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
};

/**
 * R4.4 (SHIFT_ROTATION_AUDIT_PLAN.md §25.6): entrada de un miembro de rotación.
 * La clasificación vino CONGELADA de la fichada (payload); acá sólo se
 * generan sus alertas. La adopción ya quedó escrita en la apertura: nunca se
 * recurre a las asignaciones fijas (la rotación las reemplaza ese día).
 */
async function evaluateRotationEntry(employeeId: string, workShiftId: string, actualAt: Date, entry: RotationEntryPayload, options: ShiftEvaluationOptions, flexible: boolean) {
  const db = options.db ?? prisma;
  // Evaluación flexible: el horario se evalúa al terminar la jornada. Una
  // rotación sin configurar y la actividad en franco se siguen avisando ya.
  if (flexible && (entry.kind === "ASSIGNED" || entry.kind === "OUTSIDE_WINDOW" || entry.reason === "NO_BLOCKS")) return;
  if (entry.kind === "ASSIGNED" && entry.block) {
    const differenceMinutes = entry.differenceMinutes ?? 0;
    if (entry.punctuality === "LATE") {
      await createShiftAlert({ employeeId, workShiftId, type: "INGRESO_TARDE", actualAt, scheduledAt: entry.block.scheduledStartAt, differenceMinutes, db: options.db });
    }
    if (entry.punctuality === "EARLY") {
      const severity = isEarlyArrivalReviewRequired(differenceMinutes) ? "ADVERTENCIA" : undefined;
      await createShiftAlert({ employeeId, workShiftId, type: "INGRESO_ANTICIPADO", actualAt, scheduledAt: entry.block.scheduledStartAt, differenceMinutes, severity, db: options.db });
    }
    return;
  }
  if (entry.kind === "CONFIGURATION") {
    // D3: no suprimible por régimen. Un aviso por (empleado, fecha): las demás
    // jornadas del mismo día se registran sin volver a avisar.
    const day = argentinaDayRange(argentinaDateKey(actualAt));
    const alreadyAlerted = await db.shiftAlert.findFirst({
      where: { employeeId, type: "POSSIBLE_SHIFT_CONFIGURATION_MISSING", workShiftId: { not: workShiftId }, actualAt: { gte: day.startAt, lt: day.endAt } },
      select: { id: true },
    });
    const what = entry.reason === "CONFLICT" ? "tiene una configuración contradictoria" : "no tiene un turno configurado";
    const message = `La persona fichó el ${formatArgentinaDate(argentinaDateKey(actualAt))} y su programación por rotación ${what} para ese día. Revisá la configuración de la rotación.`;
    await db.workShift.update({ where: { id: workShiftId }, data: { observation: `Programación por rotación ${entry.reason === "CONFLICT" ? "contradictoria" : "sin configurar"} para la fecha del ingreso; la fichada se registró sin turno.` } });
    await createShiftAlert({ employeeId, workShiftId, type: "POSSIBLE_SHIFT_CONFIGURATION_MISSING", actualAt, notify: !alreadyAlerted, message, db: options.db });
    return;
  }
  if (entry.kind === "OUTSIDE_WINDOW" && entry.nearestBlock) {
    // D3: posible ingreso muy anticipado — requiere revisión, no se suprime;
    // no se clasifica como trabajo no programado ni como ausencia.
    const minutesBefore = entry.minutesBefore ?? 0;
    const message = `La persona ingresó ${formatMinutes(minutesBefore)} antes de su turno de las ${hhmm(entry.nearestBlock.scheduledStartAt)}, fuera del horario en que se toma como ingreso a ese turno. Revisá si fue un ingreso muy anticipado o trabajo no programado.`;
    await db.workShift.update({ where: { id: workShiftId }, data: { observation: `Ingreso ${formatMinutes(minutesBefore)} antes del turno de las ${hhmm(entry.nearestBlock.scheduledStartAt)}, fuera de la ventana de asignación; requiere revisión.` } });
    // R4.5: tipo propio (antes TURNO_NO_IDENTIFICADO); mismo aviso inmediato (D3).
    await createShiftAlert({ employeeId, workShiftId, type: "INGRESO_FUERA_DE_VENTANA", actualAt, scheduledAt: entry.nearestBlock.scheduledStartAt, differenceMinutes: -minutesBefore, message, db: options.db });
    return;
  }
  if (entry.kind === "UNSCHEDULED" && entry.reason === "REST") {
    // Franco de rotación: la fichada y sus horas siguen como siempre (computan,
    // sin aprobación ni reconocimiento). Una sola ACTIVIDAD_EN_FRANCO por
    // jornada, con su aviso: si ya existe (reintento) no se toca ni se reavisa.
    const existing = await db.shiftAlert.findUnique({ where: { workShiftId_type: { workShiftId, type: "ACTIVIDAD_EN_FRANCO" } }, select: { id: true } });
    if (!existing) {
      await createShiftAlert({ employeeId, workShiftId, type: "ACTIVIDAD_EN_FRANCO", actualAt, severity: "INFO", message: ROTATION_REST_ACTIVITY_MESSAGE, db: options.db });
    }
    return;
  }
  if (entry.kind === "UNSCHEDULED") {
    // R4.5: trabajo no programado — informativo, ya resuelto y sin aviso. Los
    // regímenes sin obligación de turno (SIN_TURNO, TURNO_FLEXIBLE,
    // alertOnOutOfShift=false) no dejan fila (D5): sus fichadas, horas y
    // auditoría siguen trazables por sí mismas.
    if (entry.reason === "REGIME_SIN_TURNO") return;
    if (await isOutOfShiftAlertSuppressed(employeeId, actualAt, "TURNO_NO_IDENTIFICADO", options.db)) return;
    const reason = ROTATION_UNSCHEDULED_REASON[entry.reason as keyof typeof ROTATION_UNSCHEDULED_REASON] ?? "FUERA_DEL_TURNO";
    await recordInformativeShiftAlert({ employeeId, workShiftId, actualAt, reason, dateKey: argentinaDateKey(actualAt), db: options.db });
    return;
  }
  // DAY_OFF: sólo ACTIVIDAD_EN_FRANCO (paso de francos) — nunca dos alertas por la misma situación.
  // CONVOKED_WITHOUT_SCHEDULE: la convocatoria autoriza el trabajo; sólo diagnóstico (AuditLog).
}

/**
 * R4.4: régimen ALERT_ONLY y cambio de bloque — la jornada anterior quedó en
 * FALTA_SALIDA y su revisión se marca CRÍTICA y pendiente. Nunca reabre ni
 * modifica una alerta ya resuelta o descartada. Sin aviso propio: el aviso de
 * esta situación es el de falta de salida (uno solo).
 */
export async function escalateBlockChangeMissingExit(employeeId: string, previousShiftId: string, actualAt: Date, db: PrismaTransactionClient) {
  const existing = await db.shiftAlert.findUnique({ where: { workShiftId_type: { workShiftId: previousShiftId, type: "POSIBLE_OLVIDO_SALIDA" } } });
  if (existing && existing.status !== "PENDIENTE") return existing;
  if (existing) return existing.severity === "CRITICA" ? existing : db.shiftAlert.update({ where: { id: existing.id }, data: { severity: "CRITICA" } });
  return createShiftAlert({ employeeId, workShiftId: previousShiftId, type: "POSIBLE_OLVIDO_SALIDA", actualAt, severity: "CRITICA", notify: false, db });
}

export async function evaluateShiftEntry(employeeId: string, workShiftId: string, actualAt: Date, options: ShiftEvaluationOptions & { rotationEntry?: RotationEntryPayload } = {}) {
  const flexible = await resolveFlexibleSession(employeeId, { id: workShiftId, startAt: actualAt }, options.db);
  if (options.rotationEntry) {
    if (flexible) await adoptForFlexibleSession(workShiftId, flexible, null, options.db ?? prisma);
    return evaluateRotationEntry(employeeId, workShiftId, actualAt, options.rotationEntry, options, Boolean(flexible));
  }
  const db = options.db ?? prisma;
  const { employeeAssignments, activeTemplates } = await loadMatchingContext(employeeId, db);
  // P8 (§20): en un feriado convocado con plantilla, la entrada se evalúa
  // contra ESA plantilla (adopción, puntualidad y salida), no contra el turno
  // habitual. Mismo día calendario que el matching (P9).
  const convocationTemplateId = await loadConvocationTemplateId(employeeId, argentinaDateKey(actualAt), options.db);
  const matchingAssignments: EmployeeShiftAssignmentRef[] = convocationTemplateId ? [{ shiftTemplateId: convocationTemplateId, status: "HABILITADO" }] : employeeAssignments;
  const match = matchShiftForEmployee({ actualAt, employeeAssignments: matchingAssignments, activeTemplates });

  // Etapa 13E: un turno GENERAL_UNASSIGNED (ajeno -- coincide por horario
  // pero no está asignado a este empleado) nunca se adopta como el turno real
  // de esta jornada. Antes de la Etapa 13E sí se escribía acá, y ese dato
  // "contaminaba" evaluaciones posteriores que confían en
  // shift.shiftTemplateId/shift.maxAllowedMinutes -- evaluateWorkedDuration
  // en la salida (JORNADA_INSUFICIENTE/EXTENDIDA contra el mínimo/máximo de
  // un turno ajeno), checkMissingOutRisk (POSIBLE_OLVIDO_SALIDA contra
  // missingOutAlertAfterMinutes de un turno ajeno) y expireOpenWorkShifts
  // (auto-cierre contra maxAllowedMinutes de un turno ajeno). ENABLED y
  // DISABLED_FOR_EMPLOYEE sí siguen adoptando el turno: en ambos casos existe
  // una ShiftAssignment real del empleado a ese ShiftTemplate (habilitada o
  // no), evidencia genuina, no una coincidencia.
  //
  // Etapa 13E.1 (docs/decisions/SHIFT_CONFIGURATION_ALERT_POLICY_13E.md):
  // matchShiftForEmployee (entrada) ya nunca produce GENERAL_UNASSIGNED -- la
  // búsqueda contra turnos ajenos se eliminó en el origen (workShiftEvaluation.service.ts).
  // La condición `match.case !== "GENERAL_UNASSIGNED"` de acá abajo queda
  // como defensa en profundidad (nunca hace daño, documenta la invariante) —
  // no como el mecanismo que evita la adopción, que ahora es estructural.
  const adoptedTemplate = match.template && match.case !== "GENERAL_UNASSIGNED" ? match.template : null;
  // Evaluación flexible: el turno trabajado se decide al terminar la jornada.
  if (flexible) return adoptForFlexibleSession(workShiftId, flexible, adoptedTemplate, db);
  if (adoptedTemplate) {
    await db.workShift.update({
      where: { id: workShiftId },
      // R4.6 (§25.9): las reglas quedan congeladas junto con la adopción.
      data: { shiftTemplateId: adoptedTemplate.id, maxAllowedMinutes: adoptedTemplate.absoluteOpenShiftLimitMinutes, templateRulesSnapshot: buildTemplateRulesSnapshot(adoptedTemplate, new Date()) },
    });
  }

  // R4.5 (SHIFT_ROTATION_AUDIT_PLAN.md §25.7): la obligación decide primero.
  // La fecha operativa es la misma que usan el paso de francos y la exclusión
  // de horas (con la plantilla adoptada). En franco o feriado no convocado la
  // plantilla se sigue adoptando (fija la fecha operativa y los límites de
  // jornada abierta), pero no hay turno exigible: sin alertas de turno.
  const dateKey = workShiftOperationalDateKey(actualAt, adoptedTemplate, null);
  const facts = await loadEntryDayFacts(employeeId, dateKey, options.db);
  const classification = classifyFixedEntry({
    match,
    facts,
    hasVigentEnabledAssignment: hasVigentEnabledAssignment(employeeAssignments, new Set(activeTemplates.map((template) => template.id)), dateKey),
  });
  if (classification.kind === "UNSCHEDULED") {
    if (!(await isOutOfShiftAlertSuppressed(employeeId, actualAt, "TURNO_NO_IDENTIFICADO", options.db))) {
      await recordInformativeShiftAlert({ employeeId, workShiftId, actualAt, reason: classification.reason, dateKey, db: options.db });
    }
    return;
  }
  // Franco: sólo ACTIVIDAD_EN_FRANCO (paso de francos). Convocado sin turno: sólo diagnóstico.
  if (classification.kind === "DAY_OFF" || classification.kind === "CONVOKED_WITHOUT_SCHEDULE") return;

  // ASSIGNED / NO_ASSIGNMENTS: exactamente como antes.
  const configurationAlertType = alertTypeForMatch(match);
  if (configurationAlertType && !(await isOutOfShiftAlertSuppressed(employeeId, actualAt, configurationAlertType, options.db))) {
    await createShiftAlert({ employeeId, workShiftId, type: configurationAlertType, actualAt, differenceMinutes: match.differenceMinutes, db: options.db });
  }

  const punctuality = evaluateEntryPunctuality(match);
  if (punctuality.evaluated && punctuality.lateArrival) {
    await createShiftAlert({ employeeId, workShiftId, type: "INGRESO_TARDE", actualAt, differenceMinutes: punctuality.differenceMinutes, db: options.db });
  }
  // Etapa 13A: contraparte del bloque anterior — ingreso antes del horario/
  // tolerancia del turno YA asignado al empleado (nunca contra un turno
  // ajeno, ver matchShiftForEmployee/closestOwnMatch). Un adelanto que supera
  // EARLY_ARRIVAL_REVIEW_THRESHOLD_MINUTES sube de severidad (INFO ->
  // ADVERTENCIA) para señalar revisión manual, sin cambiar el tipo de alerta
  // ni bloquear la fichada.
  if (punctuality.evaluated && punctuality.earlyArrival) {
    const severity = isEarlyArrivalReviewRequired(punctuality.differenceMinutes ?? 0) ? "ADVERTENCIA" : undefined;
    await createShiftAlert({ employeeId, workShiftId, type: "INGRESO_ANTICIPADO", actualAt, differenceMinutes: punctuality.differenceMinutes, severity, db: options.db });
  }

  // Etapa 13I (docs/decisions/SHIFT_REST_BETWEEN_SHIFTS_DISABLED_13I.md):
  // DESCANSO_INSUFICIENTE deja de generarse -- el umbral (480 min) estaba
  // hardcodeado, sin ningún campo de ShiftTemplate/WorkRegime detrás (Etapa
  // 13C, hallazgo confirmado), y no distingue empleados con turno fijo de
  // regímenes flexibles/turnos partidos, generando ruido/falsas alarmas para
  // esa población. Se quita la consulta de `previousShift` y la llamada a
  // `createShiftAlert` -- una consulta menos por evaluación de entrada, sin
  // efecto en ninguna otra alerta. `evaluateRestPeriod` (workShiftEvaluation.service.ts)
  // se conserva intacta y exportada, sin llamador en producción por ahora,
  // lista para reactivarse si en el futuro se define una configuración real
  // de descanso mínimo por régimen/turno. El tipo `DESCANSO_INSUFICIENTE`
  // sigue en el enum de Prisma, en `severityByAlertType`/`labelByAlertType`
  // y en el schema Zod -- las alertas ya persistidas siguen renderizando
  // correctamente en "Alertas de Turnos"/"Notificaciones", legacy, no se
  // genera ninguna fila nueva.
}

/**
 * Evaluación flexible: la jornada adopta el turno programado (`template`; null =
 * ninguno, o ya adoptado en la apertura por una rotación), pero puede ser otro
 * del grupo. En horario de ese turno rigen sus límites, como siempre. Si no, los
 * límites de jornada abierta no pueden ser los suyos: rige el MAYOR entre el que
 * la jornada tenía ANTES de adoptar, el del turno y los de los turnos posibles,
 * y no se espera su salida programada para el aviso de olvido. El vencimiento
 * sigue siendo el de siempre (expireOpenWorkShifts, desde la entrada real).
 *
 * Adopción y límite van en una sola escritura, condicionada a que siga abierta.
 * Si ya cerró, sólo se registra el turno: el límite no se toca.
 */
async function adoptForFlexibleSession(workShiftId: string, flexible: FlexibleDay, template: ShiftTemplateRef | null, db: Pick<PrismaTransactionClient, "workShift">) {
  const shift = await db.workShift.findUnique({ where: { id: workShiftId }, select: { startAt: true, maxAllowedMinutes: true, shiftTemplateId: true, scheduledStartAt: true, templateRulesSnapshot: true } });
  if (!shift) return;
  const templateId = template?.id ?? shift.shiftTemplateId;
  const occurrence = flexible.templates.find((item) => item.templateId === templateId);
  const late = occurrence ? Math.round((shift.startAt.getTime() - (shift.scheduledStartAt ?? occurrence.startAt).getTime()) / 60_000) : null;
  const onSchedule = Boolean(occurrence && late! <= occurrence.entryToleranceAfterMinutes && late! >= -occurrence.entryToleranceBeforeMinutes);
  if (onSchedule && !template) return;

  const rules = template ?? effectiveShiftTemplate(shift, null);
  const limit = onSchedule
    ? template!.absoluteOpenShiftLimitMinutes
    : Math.max(shift.maxAllowedMinutes, template?.absoluteOpenShiftLimitMinutes ?? 0, ...flexible.templates.map((item) => item.absoluteOpenShiftLimitMinutes));
  const frozen = rules && buildTemplateRulesSnapshot(onSchedule ? rules : { ...rules, absoluteOpenShiftLimitMinutes: limit, missingOutAlertAfterMinutes: null }, new Date());
  const { count } = await db.workShift.updateMany({
    where: { id: workShiftId, status: "ABIERTO", endAt: null },
    data: { maxAllowedMinutes: limit, ...(template ? { shiftTemplateId: template.id } : {}), ...(frozen ? { templateRulesSnapshot: frozen } : {}) },
  });
  if (count === 0 && template) {
    await db.workShift.updateMany({ where: { id: workShiftId }, data: { shiftTemplateId: template.id, templateRulesSnapshot: buildTemplateRulesSnapshot(template, new Date()) } });
  }
}

type ExitShiftRules = { shiftTemplateId: string | null; templateRulesSnapshot?: unknown };
type ExitRulesReader = Pick<PrismaTransactionClient, "shiftTemplate" | "shiftAssignment">;

/**
 * R4.4: la plantilla del bloque congelado es la del turno (sin ShiftAssignment: la rotación es la evidencia).
 * R4.6 (§25.9): con snapshot, sus reglas congeladas gobiernan la salida (sin leer la plantilla en vivo).
 */
async function resolveMatchForBlock(shift: ExitShiftRules & { shiftTemplateId: string }, db: ExitRulesReader = prisma): Promise<ShiftMatchResult> {
  const template = effectiveShiftTemplate(shift, null) ?? await db.shiftTemplate.findUnique({ where: { id: shift.shiftTemplateId } });
  if (!template) return { case: "NO_MATCH", template: null, differenceMinutes: null };
  return { case: "ENABLED", template: toTemplateRef(template), differenceMinutes: null };
}

async function resolveMatchForExit(employeeId: string, shift: ExitShiftRules, db: ExitRulesReader = prisma): Promise<ShiftMatchResult> {
  const { shiftTemplateId } = shift;
  if (!shiftTemplateId) return { case: "NO_MATCH", template: null, differenceMinutes: null };
  const frozen = effectiveShiftTemplate(shift, null);
  const [live, assignment] = await Promise.all([
    frozen ? Promise.resolve(null) : db.shiftTemplate.findUnique({ where: { id: shiftTemplateId } }),
    db.shiftAssignment.findUnique({ where: { employeeId_shiftTemplateId: { employeeId, shiftTemplateId } } }),
  ]);
  const template: ShiftTemplateLike | null = frozen ?? live;
  if (!template) return { case: "NO_MATCH", template: null, differenceMinutes: null };
  const templateRef = toTemplateRef(template);
  if (!assignment) return { case: "GENERAL_UNASSIGNED", template: templateRef, differenceMinutes: null };
  return { case: assignment.status === "HABILITADO" ? "ENABLED" : "DISABLED_FOR_EMPLOYEE", template: templateRef, differenceMinutes: null };
}

// Etapa 10B: cierra el hueco de "alertas huérfanas" detectado en la
// auditoría 10A — cuando una WorkShift pasa de ABIERTO a cualquier estado
// cerrado (salida real, cierre manual de RRHH, auto-expiración por
// mantenimiento, o rollover al registrar un nuevo ingreso sobre una jornada
// vieja), el riesgo que POSIBLE_OLVIDO_SALIDA advertía ya dejó de existir —
// la jornada tiene un desenlace definitivo, revisable por su propio estado
// (FALTA_SALIDA en la bandeja de Asistencia, o la salida real registrada).
// No borra la alerta ni su trazabilidad (resolvedAt/resolutionNote quedan),
// solo actualiza su status — no-op si no había ninguna alerta PENDIENTE para
// esta jornada, y nunca toca alertas de otro workShiftId/empleado (el
// update siempre filtra por este workShiftId puntual).
export async function resolveOpenShiftOverflowAlert(workShiftId: string, note: string, db: Pick<PrismaTransactionClient, "shiftAlert"> = prisma) {
  await db.shiftAlert.updateMany({
    where: { workShiftId, type: "POSIBLE_OLVIDO_SALIDA", status: "PENDIENTE" },
    data: { status: "RESUELTA", resolvedAt: new Date(), resolutionNote: note },
  });
}

async function resolvePunctualityAlertsForOutOfShiftWorkday(workShiftId: string, db: Pick<PrismaTransactionClient, "shiftAlert"> = prisma) {
  await db.shiftAlert.updateMany({
    where: {
      workShiftId,
      type: { in: ["INGRESO_TARDE", "INGRESO_ANTICIPADO", "SALIDA_ANTICIPADA", "SALIDA_TARDIA"] },
      status: "PENDIENTE",
    },
    data: {
      status: "RESUELTA",
      resolvedAt: new Date(),
      resolutionNote: "Resuelta automáticamente: el cierre confirmó que la jornada ocurrió completamente fuera del turno asignado.",
    },
  });
}

export interface ClassifiedSegmentAlertInput {
  startAt: Date;
  minutes: number;
  conceptStatus: "SUGERIDO" | "MANUAL" | "SIN_CONCEPTO_COMPATIBLE" | "CONCEPTO_NO_HABILITADO";
}

async function applyClassificationAlerts(
  employeeId: string,
  workShiftId: string,
  segments: ClassifiedSegmentAlertInput[],
  options: { notifyConceptoNoHabilitado: boolean; db?: PrismaTransactionClient },
) {
  const byStatus = (status: ClassifiedSegmentAlertInput["conceptStatus"]) => segments.filter((segment) => segment.conceptStatus === status);

  const noHabilitado = byStatus("CONCEPTO_NO_HABILITADO");
  if (noHabilitado.length > 0) {
    await createShiftAlert({
      employeeId,
      workShiftId,
      type: "CONCEPTO_NO_HABILITADO",
      actualAt: noHabilitado[0]!.startAt,
      differenceMinutes: noHabilitado.reduce((sum, segment) => sum + segment.minutes, 0),
      notify: options.notifyConceptoNoHabilitado,
      db: options.db,
    });
  }

  // Etapa 15M.7A: SIN_CONCEPTO_COMPATIBLE queda como metadata técnica para
  // indicar que no se aplicó ninguna regla adicional. El tramo ya pertenece
  // a Hora normal (fallback universal), por lo que no es un hallazgo y nunca
  // produce una ShiftAlert nueva. SEGMENTO_SIN_CLASIFICAR se conserva en los
  // enums/mapas para poder leer alertas históricas.
}

// Una sola alerta por tipo por jornada, aunque varios segmentos compartan el
// mismo problema (createShiftAlert ya upsertea por [workShiftId, type], pero
// llamarlo una vez por segmento igual dispararia una notificacion por
// llamada. Desde 15M.7A sólo CONCEPTO_NO_HABILITADO puede producir una alerta
// desde esta metadata; SIN_CONCEPTO_COMPATIBLE representa Hora normal sin
// concepto adicional y se ignora.
export async function notifyClassificationAlerts(employeeId: string, workShiftId: string, segments: ClassifiedSegmentAlertInput[]) {
  await applyClassificationAlerts(employeeId, workShiftId, segments, {
    notifyConceptoNoHabilitado: true,
  });
}

// Etapa 13G (docs/decisions/SHIFT_EXIT_SINGLE_NOTIFICATION_POLICY_13G.md):
// política única de notificación visible para un cierre de salida. Antes de
// esta etapa, SALIDA_TARDIA, JORNADA_EXTENDIDA y CONCEPTO_NO_HABILITADO
// notificaban siempre, sin participar en ninguna cascada de supresión (la de
// la Etapa 13B sólo cubría SALIDA_ANTICIPADA/JORNADA_INSUFICIENTE/
// SEGMENTO_SIN_CLASIFICAR) -- un mismo cierre con, por ejemplo, un concepto
// no habilitado + jornada extendida + salida tardía generaba 3
// notificaciones simultáneas (caso real: legajo 09 "Granja"). Ahora, de
// TODOS los tipos que puede generar un cierre de salida, como máximo uno
// notifica -- el de mayor prioridad según este orden. El resto se sigue
// persistiendo siempre como ShiftAlert (trazabilidad completa en "Alertas de
// Turnos", "no ocultar problemas críticos"), sólo se suprime el AVISO.
// Desde 15M.7A SEGMENTO_SIN_CLASIFICAR ya no participa: el fallback es Hora
// normal sin concepto adicional y no produce ninguna alerta nueva.
const EXIT_ALERT_NOTIFICATION_PRIORITY: readonly ShiftAlertTypeValue[] = [
  "JORNADA_FUERA_DE_TURNO",
  // Contradicción real de configuración: el tramo matcheó un concepto que
  // existe, pero el empleado no lo tiene habilitado -- requiere revisión de
  // configuración, no sólo de horario.
  "CONCEPTO_NO_HABILITADO",
  // Superó el máximo configurado/informativo de horas.
  "JORNADA_EXTENDIDA",
  // Salió después del horario/tolerancia, sin llegar a "extendida".
  "SALIDA_TARDIA",
  // Salió antes del horario/tolerancia. Nunca compite realmente contra
  // SALIDA_TARDIA (evaluateExitPunctuality las computa como mutuamente
  // excluyentes sobre el mismo differenceMinutes), pero sí puede coincidir
  // con JORNADA_EXTENDIDA en un caso límite (ingreso muy anticipado + salida
  // antes de horario, con el total igual por encima del máximo).
  "SALIDA_ANTICIPADA",
  // Por debajo del mínimo configurado -- normalmente ya explicada por una
  // salida anticipada, pero puede darse sola (ingreso tardío, salida puntual).
  "JORNADA_INSUFICIENTE",
];

// Etapa 13B: además de las alertas de puntualidad/duración, ahora acepta los
// segmentos ya clasificados de la misma salida (`classifiedSegments`) para
// poder aplicar la política de prioridad de arriba en un solo lugar — antes,
// el llamador invocaba `notifyClassificationAlerts` por separado, sin forma
// de saber si `SALIDA_ANTICIPADA`/`JORNADA_INSUFICIENTE` ya habían disparado
// para la misma jornada.
//
// Toda la función es best-effort: el cierre real (WorkShift/TimeEntry/
// TimeSegment) ya se persistió en una transacción propia antes de llamar
// acá (ver timeEntries.repository.ts:closeOpenWorkShift) — un error acá
// (ej. un problema transitorio de DB al crear una ShiftAlert) nunca debe
// revertir ni enmascarar una salida que ya se guardó con éxito. Antes de
// esta etapa, cualquier excepción acá se propagaba sin capturar hasta el
// llamador (timeEntries.service.ts), que la trataba igual que un fallo real
// de guardado: limpiaba la evidencia fotográfica ya referenciada por la
// fichada persistida y devolvía 503 "El intento no fue confirmado" — un
// diagnóstico falso, porque el intento sí se había confirmado. Ver
// docs/decisions/SHIFT_EXIT_CLASSIFICATION_13B.md §4.
export async function evaluateShiftExit(
  employeeId: string,
  workShiftId: string,
  actualAt: Date,
  classifiedSegments: ClassifiedSegmentAlertInput[] = [],
  // PERF-5A: la jornada recién cerrada, tal como la devolvió su transacción;
  // sin ella se lee de la base (cierres sin ese dato a mano).
  closedShift?: Pick<WorkShift, "startAt" | "totalMinutes" | "shiftTemplateId"> & Partial<Pick<WorkShift, "shiftTemplateSource" | "scheduledStartAt" | "templateRulesSnapshot">>,
  // PERF-5D: el post-proceso durable pasa su transacción y necesita que un
  // fallo se propague (para reintentar el paso) en vez de quedar sólo logueado.
  // R4.4: `rotationExit` = salida señalada como posible olvido de salida.
  options: ShiftEvaluationOptions & { rethrow?: boolean; rotationExit?: RotationExitPayload } = {},
) {
  try {
    const shift = closedShift ?? await (options.db ?? prisma).workShift.findUnique({ where: { id: workShiftId } });
    if (!shift) return;
    // Evaluación flexible: fuera de turno, salida anticipada o tardía y jornada
    // insuficiente dependen del turno trabajado, que se decide después. Jornada
    // extendida y conceptos no dependen de él y se evalúan como siempre.
    const flexible = await resolveFlexibleSession(employeeId, { id: workShiftId, startAt: shift.startAt }, options.db);
    const deferred = Boolean(flexible);
    // R4.4: el fichador la señaló comparando con el turno PROGRAMADO. En una
    // jornada flexible sólo es un posible olvido si también terminó el turno que
    // la persona pudo haber empezado: un alternativo completo no lo es.
    const forgottenExit = flexible && options.rotationExit ? shiftOverBeforeExit(shift.startAt, actualAt, flexible.scheduled, flexible.templates) : null;
    const rotationExit = flexible && !forgottenExit ? undefined : options.rotationExit;
    const reviewedForgottenExit = forgottenExit
      ? (await (options.db ?? prisma).shiftAlert.findFirst({ where: { workShiftId, type: "POSIBLE_OLVIDO_SALIDA", status: { not: "PENDIENTE" } }, select: { id: true } })) !== null
      : false;
    // Con un posible olvido vigente, la salida registrada no lo da por aclarado.
    if (!forgottenExit) await resolveOpenShiftOverflowAlert(workShiftId, "Resuelta automáticamente: la jornada se cerró con una salida registrada.", options.db);
    // Etapa 13B: `resolveMatchForExit` nunca busca contra turnos ajenos — usa
    // exclusivamente `shift.shiftTemplateId`, ya resuelto en el ingreso
    // (Etapa 13A: siempre el turno propio del empleado cuando aplica ese
    // día). Confirmado con test de regresión, sin necesidad de cambios acá.
    // R4.4: jornada con bloque de rotación congelado → su plantilla gobierna la
    // salida sin exigir ShiftAssignment (G6) y la salida programada sale del
    // inicio programado del bloque. Jornadas legacy: exactamente como antes.
    const blockStartAt = isRotationBlockShift(shift) ? shift.scheduledStartAt : null;
    const match = isRotationBlockShift(shift) ? await resolveMatchForBlock(shift, options.db) : await resolveMatchForExit(employeeId, shift, options.db);

    // R4.5 (§25.7): jornada legacy que adoptó su plantilla en un franco o un
    // feriado no convocado — no había turno exigible: sin alertas de turno
    // (fuera de turno, salida anticipada/tardía, jornada insuficiente). Se
    // relee al cerrar: un franco cargado después del ingreso también prevalece.
    // Jornada extendida y conceptos siguen evaluándose (anomalías propias).
    const legacyTemplate = !blockStartAt && match.template && match.case !== "GENERAL_UNASSIGNED" ? match.template : null;
    const withoutEnforceableShift = legacyTemplate
      ? hasNoEnforceableShift(await loadEntryDayFacts(employeeId, workShiftOperationalDateKey(shift.startAt, legacyTemplate, null), options.db))
      : false;
    const punctualityResult = evaluateExitPunctuality({ match, startAt: shift.startAt, actualExitAt: actualAt, scheduledStartAt: blockStartAt });
    const punctuality = withoutEnforceableShift || deferred ? { ...punctualityResult, lateLeave: false, earlyLeave: false } : punctualityResult;

    // Etapa 10D: régimen (si tiene extendedShiftAlertMinutes seteado) gana por
    // sobre el umbral del turno para decidir JORNADA_EXTENDIDA — ver
    // evaluateWorkedDuration para la prioridad exacta (Régimen → Turno → Default).
    const regime = await resolveActiveWorkRegime(employeeId, shift.startAt, options.db);
    const overlap = evaluateOutOfShiftWorkday({ match, actualStartAt: shift.startAt, actualEndAt: actualAt, scheduledStartAt: blockStartAt });
    const outsideShift = !deferred && !withoutEnforceableShift && regime?.kind !== "SIN_TURNO" && overlap.evaluated && overlap.outsideShift;
    if (outsideShift) {
      // La alerta temprana de ingreso puede haber sido notificada y no puede
      // "desenviarse". Se conserva el historial, pero deja de quedar activa
      // como un hallazgo independiente al confirmarse la causa real.
      await resolvePunctualityAlertsForOutOfShiftWorkday(workShiftId, options.db);
    }
    // Etapa 13E: defensa en profundidad -- un turno GENERAL_UNASSIGNED (ajeno)
    // nunca debe gobernar el mínimo/máximo de esta evaluación, ni siquiera si
    // `shift.shiftTemplateId` quedó apuntando a uno por datos previos a esta
    // etapa (no se hizo backfill de jornadas ya persistidas). El punto de
    // escritura (evaluateShiftEntry, más arriba en este archivo) ya dejó de
    // adoptar un turno ajeno para jornadas nuevas -- este `null` cubre el
    // resto: cualquier jornada vieja que ya tuviera uno, o cualquier camino
    // futuro que vuelva a resolver GENERAL_UNASSIGNED acá. Sin cambios para
    // ENABLED/DISABLED_FOR_EMPLOYEE (evidencia real de una asignación).
    const durationTemplate = match.case === "GENERAL_UNASSIGNED" ? null : match.template;
    const durationResult = evaluateWorkedDuration({ totalMinutes: shift.totalMinutes ?? 0, template: durationTemplate, regimeMaximumMinutes: regime?.extendedShiftAlertMinutes ?? null });
    const duration = withoutEnforceableShift || deferred ? { ...durationResult, insufficientHours: false } : durationResult;

    const byStatus = (status: ClassifiedSegmentAlertInput["conceptStatus"]) => classifiedSegments.filter((segment) => segment.conceptStatus === status);
    const noHabilitadoCount = byStatus("CONCEPTO_NO_HABILITADO").length;

    // Etapa 13G: qué tipos "dispararon" para este cierre (independientemente
    // de si van a notificar -- todos los que disparan se persisten siempre,
    // ver los createShiftAlert de abajo).
    const fired: Partial<Record<ShiftAlertTypeValue, boolean>> = {
      JORNADA_FUERA_DE_TURNO: outsideShift,
      CONCEPTO_NO_HABILITADO: noHabilitadoCount > 0,
      JORNADA_EXTENDIDA: duration.extendedShift,
      SALIDA_TARDIA: !outsideShift && punctuality.lateLeave,
      SALIDA_ANTICIPADA: !outsideShift && punctuality.earlyLeave,
      JORNADA_INSUFICIENTE: duration.insufficientHours,
    };
    let notifiableWinner: ShiftAlertTypeValue | null = EXIT_ALERT_NOTIFICATION_PRIORITY.find((type) => fired[type]) ?? null;
    // R4.4: salida cerca del inicio de otro turno (posible olvido de salida).
    // Es una anomalía relevante: UN solo aviso para la situación, el que ya
    // elige la prioridad de salida, con su contexto. Por la condición del
    // disparador siempre corresponde SALIDA_TARDIA; si por configuración no
    // disparara ninguna, se avisa igual con SALIDA_TARDIA. En una jornada
    // flexible no se afirma una salida tardía: es POSIBLE_OLVIDO_SALIDA.
    if (forgottenExit) {
      notifiableWinner ??= "POSIBLE_OLVIDO_SALIDA";
    } else if (rotationExit && !notifiableWinner) {
      fired.SALIDA_TARDIA = true;
      notifiableWinner = "SALIDA_TARDIA";
    }
    const winnerMessage = rotationExit
      ? `Registró la salida a las ${hhmm(actualAt)}${forgottenExit ? "" : ` del turno de las ${hhmm(rotationExit.previousBlock.scheduledStartAt)} a las ${hhmm(rotationExit.previousBlock.scheduledEndAt)}`}, cerca de su turno de las ${hhmm(rotationExit.nextBlock.scheduledStartAt)}${rotationExit.confirmed ? ", y confirmó en el fichador que quería registrar esa salida" : ""}. ${forgottenExit ? `Había ingresado a las ${hhmm(shift.startAt)}: por la entrada podría ser el turno de las ${hhmm(forgottenExit.startAt)} a las ${hhmm(forgottenExit.endAt)}, que ya había terminado. ` : ""}Revisá si corresponde a una jornada extendida o a un olvido de salida.`
      : undefined;
    const messageFor = (type: ShiftAlertTypeValue) => (type === notifiableWinner ? winnerMessage : undefined);

    if (outsideShift) {
      await createShiftAlert({
        employeeId,
        workShiftId,
        type: "JORNADA_FUERA_DE_TURNO",
        actualAt,
        scheduledAt: overlap.scheduledStartAt ?? undefined,
        differenceMinutes: 0,
        notify: notifiableWinner === "JORNADA_FUERA_DE_TURNO",
        message: messageFor("JORNADA_FUERA_DE_TURNO"),
        db: options.db,
      });
    }
    if (!outsideShift && punctuality.earlyLeave) {
      await createShiftAlert({ employeeId, workShiftId, type: "SALIDA_ANTICIPADA", actualAt, scheduledAt: punctuality.scheduledExitAt ?? undefined, differenceMinutes: punctuality.differenceMinutes, notify: notifiableWinner === "SALIDA_ANTICIPADA", message: messageFor("SALIDA_ANTICIPADA"), db: options.db });
    }
    if ((!outsideShift && punctuality.lateLeave) || (rotationExit && notifiableWinner === "SALIDA_TARDIA")) {
      await createShiftAlert({ employeeId, workShiftId, type: "SALIDA_TARDIA", actualAt, scheduledAt: punctuality.scheduledExitAt ?? rotationExit?.previousBlock.scheduledEndAt ?? undefined, differenceMinutes: punctuality.differenceMinutes ?? rotationExit?.minutesAfterScheduledEnd ?? null, notify: notifiableWinner === "SALIDA_TARDIA", message: messageFor("SALIDA_TARDIA"), db: options.db });
    }
    // Si una persona ya lo revisó con la jornada abierta, no se reabre.
    if (forgottenExit && !reviewedForgottenExit) {
      await createShiftAlert({ employeeId, workShiftId, type: "POSIBLE_OLVIDO_SALIDA", actualAt, scheduledAt: forgottenExit.endAt, differenceMinutes: forgottenExit.minutesAfterEnd, notify: notifiableWinner === "POSIBLE_OLVIDO_SALIDA", message: messageFor("POSIBLE_OLVIDO_SALIDA"), db: options.db });
    }
    if (duration.insufficientHours) {
      await createShiftAlert({ employeeId, workShiftId, type: "JORNADA_INSUFICIENTE", actualAt, differenceMinutes: shift.totalMinutes, notify: notifiableWinner === "JORNADA_INSUFICIENTE", message: messageFor("JORNADA_INSUFICIENTE"), db: options.db });
    }
    if (duration.extendedShift) {
      await createShiftAlert({ employeeId, workShiftId, type: "JORNADA_EXTENDIDA", actualAt, differenceMinutes: shift.totalMinutes, notify: notifiableWinner === "JORNADA_EXTENDIDA", message: messageFor("JORNADA_EXTENDIDA"), db: options.db });
    }

    if (classifiedSegments.length > 0) {
      await applyClassificationAlerts(employeeId, workShiftId, classifiedSegments, {
        notifyConceptoNoHabilitado: notifiableWinner === "CONCEPTO_NO_HABILITADO",
        db: options.db,
      });
    }
  } catch (error) {
    if (options.rethrow) throw error;
    console.error("EVALUATE_SHIFT_EXIT_FAILED", {
      severity: "critical",
      employeeId,
      workShiftId,
      code: errorCode(error),
    });
  }
}

// Política de rollover por régimen (etapa de Turnos V1): una WorkShift
// abierta que superó el límite operativo, para un empleado en régimen
// ALERT_ONLY, nunca se cierra ni se reemplaza automáticamente. En su lugar
// se marca para revisión de RRHH con una alerta crítica — se reutiliza
// POSIBLE_OLVIDO_SALIDA.
//
// Etapa 15M.19B (docs/decisions/MISSING_EXPECTED_ENTRY_15M19B.md): hallazgo
// de 15M.18 — el comentario histórico de acá decía que createShiftAlert
// "ya deduplica por [workShiftId, type]", pero eso sólo es cierto para la
// fila de ShiftAlert: createShiftAlert hace upsert con `status: "PENDIENTE"`
// incondicional en su rama `update` y dispara `notifyUsers` de nuevo salvo
// `notify: false`. Sin ningún guard previo, cada tick de 60s (este método se
// llama desde `expireOpenWorkShifts`, en el mismo cron) reenviaba la
// SystemNotification y revertía a PENDIENTE cualquier alerta que RRHH ya
// hubiera resuelto manualmente. Fix: mismo guard que ya usa la alerta
// hermana de esta (`checkMissingOutRisk`, openShiftMonitor.service.ts) — si
// ya existe una fila para este [workShiftId, type], no se vuelve a tocar,
// sin importar su status (PENDIENTE/RESUELTA/DESCARTADA). Primera detección
// crea y notifica una vez; RRHH resolviéndola no se reabre en el próximo
// tick; una jornada nueva (workShiftId distinto) sí genera una alerta propia.
export async function flagOpenShiftOverflowForReview(employeeId: string, workShiftId: string, minutesOpen: number, now: Date) {
  const existingAlert = await prisma.shiftAlert.findUnique({
    where: { workShiftId_type: { workShiftId, type: "POSIBLE_OLVIDO_SALIDA" } },
  });
  if (existingAlert) return existingAlert;

  return createShiftAlert({
    employeeId,
    workShiftId,
    type: "POSIBLE_OLVIDO_SALIDA",
    actualAt: now,
    differenceMinutes: minutesOpen,
    severity: "CRITICA",
  });
}
