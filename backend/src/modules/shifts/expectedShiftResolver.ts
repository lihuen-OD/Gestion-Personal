/**
 * Resolución central del turno esperado — Etapa R2
 * (docs/decisions/SHIFT_ROTATION_AUDIT_PLAN.md §22). Núcleo PURO: no consulta
 * la base, no conoce HTTP ni Prisma; los consumidores cargan sus datos en lote
 * (como ya lo hacían) y le pasan el contexto de un empleado + fecha operativa.
 *
 * R2 es una refactorización en MODO PARIDAD: sólo modela las fuentes que ya
 * existen (franco, feriado/convocatoria, régimen, asignaciones fijas) y
 * conserva exactamente el comportamiento actual de cada consumidor, incluidos
 * los bugs conocidos que R1 congeló en shiftBehavior.characterization.test.ts.
 *
 * Tres piezas:
 *   1. Bloque de asignaciones fijas (único lugar con vigencia, día de semana,
 *      estado de la asignación y de la plantilla).
 *   2. `resolveExpectedShift(input, policy)`: precedencia explícita. Hoy los
 *      consumidores difieren en el orden y en la semántica de algunos casos
 *      (SIN_TURNO, TURNO_FLEXIBLE, alcance del feriado), así que la diferencia
 *      se declara como `policy` en vez de esconderse en cada servicio.
 *   3. Reglas de selección LEGACY entre varias asignaciones aplicables
 *      (`pickEarliestFixedCandidate`, `entryReferenceCandidates`). El resolver
 *      NO elige un turno para todos: devuelve `fixedCandidates` y cada
 *      consumidor aplica su regla actual. Corregirlo es una decisión posterior
 *      (R10), no de esta etapa.
 *
 * Extensión prevista (R4/R7): nuevas fuentes `ROTATION` y `OVERRIDE` entran
 * en `resolveExpectedShift` con resultado único (`shift`), sin tocar el bloque
 * legacy de asignaciones fijas.
 */
import type { WorkRegimeKind } from "@prisma/client";
import { argentinaCalendarDate, argentinaDayRange, scheduledInstantForShiftTime } from "../../shared/datetime/argentinaTime";
import type { Scheduled } from "./shiftTemplateTime";
import { buildExpectedBlock, isTemplateUsable, type ExpectedBlock, type ExpectedDayPlan, type RotationTemplateRef } from "./rotationPlan";

// ── 1. Asignaciones fijas ───────────────────────────────────────────────────

export type ShiftAssignmentStatusValue = "HABILITADO" | "DESHABILITADO";

// effectiveFrom/effectiveTo/weekdays opcionales a propósito (Etapa 8J): en la
// base siempre existen, pero los fixtures previos a 8I no los cargan —
// ausente = sin restricción ("siempre vigente, todos los días").
export type ShiftAssignmentVigency = {
  effectiveFrom?: Date;
  effectiveTo?: Date | null;
  weekdays?: number[];
};

// Vigencia: effectiveFrom <= fecha y (effectiveTo null o >= fecha), mismo
// criterio que EmployeeWorkRegime. `referenceDate` es una fecha calendario ya
// resuelta (medianoche UTC), no un instante real.
export function isShiftAssignmentActiveOnDate(assignment: Pick<ShiftAssignmentVigency, "effectiveFrom" | "effectiveTo">, referenceDate: Date): boolean {
  if (assignment.effectiveFrom && assignment.effectiveFrom > referenceDate) return false;
  if (assignment.effectiveTo && assignment.effectiveTo < referenceDate) return false;
  return true;
}

// weekdays: 0=domingo..6=sábado (mismo criterio que DoubleHourRule.weekdays).
// Vacío o ausente = todos los días. getUTCDay() sobre la fecha calendario ya
// resuelta da el día correcto sin volver a aplicar el huso.
export function isShiftAssignmentApplicableOnWeekday(assignment: Pick<ShiftAssignmentVigency, "weekdays">, referenceDate: Date): boolean {
  if (!assignment.weekdays?.length) return true;
  return assignment.weekdays.includes(referenceDate.getUTCDay());
}

/** Vigente y aplicable al día de semana de `referenceDate`. */
export function isShiftAssignmentApplicableOnDate(assignment: ShiftAssignmentVigency, referenceDate: Date): boolean {
  return isShiftAssignmentActiveOnDate(assignment, referenceDate) && isShiftAssignmentApplicableOnWeekday(assignment, referenceDate);
}

/** Asignación fija con su plantilla. `template.status` ausente = la consulta ya garantizó ACTIVO. */
export type FixedAssignment<T> = ShiftAssignmentVigency & { status: ShiftAssignmentStatusValue; template: T };

/** Plantilla utilizable: sin `status` (la consulta ya filtró ACTIVO) o con `status` ACTIVO. */
function isTemplateActive(template: object): boolean {
  return !("status" in template) || template.status === undefined || template.status === "ACTIVO";
}

/**
 * "Planificación vigente": HABILITADA, plantilla ACTIVO y vigente en la fecha,
 * sin mirar el día de semana. Conserva el orden de lectura.
 */
export function fixedAssignmentsInVigency<T extends object>(assignments: FixedAssignment<T>[], referenceDate: Date): FixedAssignment<T>[] {
  return assignments.filter(
    (assignment) =>
      assignment.status === "HABILITADO" && isTemplateActive(assignment.template) && isShiftAssignmentActiveOnDate(assignment, referenceDate),
  );
}

/** Planificación vigente que además aplica al día de semana. Conserva el orden de lectura. */
export function applicableFixedAssignments<T extends object>(assignments: FixedAssignment<T>[], referenceDate: Date): FixedAssignment<T>[] {
  return fixedAssignmentsInVigency(assignments, referenceDate).filter((assignment) => isShiftAssignmentApplicableOnWeekday(assignment, referenceDate));
}

/** ¿La plantilla tiene horario? `startTime` ausente = la consulta no lo cargó (siempre programado). */
function isScheduled<T extends object>(template: T): template is Scheduled<T> {
  return !("startTime" in template) || template.startTime !== null;
}

function codeOf(template: object): string {
  return "code" in template && typeof template.code === "string" ? template.code : "";
}

/**
 * Plantilla efectiva entre turnos sin horario fijo: la de menor código. La
 * escritura impide que convivan dos (`assertNoUnscheduledOverlap`); esto
 * protege ante datos inconsistentes. Único criterio: fichadas, obligación,
 * feriados y novedades tienen que mirar siempre la misma.
 */
export function effectiveUnscheduledTemplate<T extends object>(templates: readonly T[]): T | null {
  return templates.reduce<T | null>((winner, template) => (!winner || codeOf(template) < codeOf(winner) ? template : winner), null);
}

/** Turno sin horario fijo con control de ausencia diaria activado. */
export function controlsDailyAbsence(template: object): boolean {
  return "controlsDailyAbsence" in template && template.controlsDailyAbsence === true;
}

// ── 2. Régimen ──────────────────────────────────────────────────────────────

export type RegimePeriod = { effectiveFrom: Date; effectiveTo: Date | null; kind: WorkRegimeKind };

/** Régimen vigente en la fecha; si hay más de uno, el de effectiveFrom más reciente (mismo criterio que findActiveEmployeeWorkRegime). */
export function activeRegimeKindOn(regimes: RegimePeriod[], date: Date): WorkRegimeKind | null {
  let winner: RegimePeriod | null = null;
  for (const regime of regimes) {
    if (regime.effectiveFrom > date || (regime.effectiveTo && regime.effectiveTo < date)) continue;
    if (!winner || regime.effectiveFrom > winner.effectiveFrom) winner = regime;
  }
  return winner?.kind ?? null;
}

// ── 3. Precedencia ──────────────────────────────────────────────────────────

/**
 * Estado de feriado de la fecha para el legajo. null = no es feriado.
 *   IN_SCOPE: alguna regla FERIADO lo alcanza.
 *   OUT_OF_SCOPE: es feriado por calendario pero ninguna regla lo alcanza.
 *   SCOPE_HISTORY_MISSING: no se puede decidir por falta de historia laboral.
 * P7 resuelto (WORKED_TIME_ACCOUNTING_MODEL.md §20, 2026-11-27): para la
 * OBLIGACIÓN un feriado del calendario es feriado para todos. Asistencia,
 * fichador y Novedades pasan IN_SCOPE para todo feriado por calendario; el
 * alcance de la regla sólo decide el multiplicador (motor de Horas
 * Especiales). OUT_OF_SCOPE y SCOPE_HISTORY_MISSING quedan para llamadores
 * que modelen el alcance explícitamente (caracterización R1).
 */
export type HolidayScopeStatus = "IN_SCOPE" | "OUT_OF_SCOPE" | "SCOPE_HISTORY_MISSING";

/**
 * Semántica de cada consumidor. NO es un detalle de implementación: son las
 * diferencias reales que hoy existen (§7.4 de NOVELTY_COVERAGE_ENGINE.md) y
 * que R2 conserva.
 *   WORK_OBLIGATION: falta de ingreso e inactividad ("¿debía fichar?").
 *   EXPECTED_WORKDAY: cobertura de Novedades ("¿cuánta jornada tenía?";
 *     ante la duda, UNRESOLVED en vez de 0).
 */
export type ExpectedShiftPolicy = "WORK_OBLIGATION" | "EXPECTED_WORKDAY";

/** DAY: trabaja ese día con un turno sin horario fijo (nunca una hora ni minutos esperados). */
export type ExpectedShiftObligation = "SHIFT" | "DAY" | "NO_OBLIGATION" | "UNRESOLVED";

/** Evidencia que decidió el resultado. ROTATION se agregó en R4.2; OVERRIDE llega en R7. */
export type ExpectedShiftSource = "DAY_OFF" | "HOLIDAY_NOT_CONVOKED" | "HOLIDAY_SCOPE" | "HOLIDAY_CONVOCATION" | "REGIME" | "FIXED_ASSIGNMENT" | "ROTATION" | "OVERRIDE" | "NONE";

export type ExpectedShiftReason =
  | "DAY_OFF"
  | "HOLIDAY_NOT_CONVOKED"
  | "HOLIDAY_SCOPE_HISTORY_MISSING"
  | "REGIME_SIN_TURNO"
  | "FLEXIBLE_REGIME_NO_ASSIGNMENT"
  | "NO_APPLICABLE_ASSIGNMENT"
  | "SCHEDULE_MISSING"
  | "PLAN_EXCLUDES_DAY"
  // Turno sin horario fijo (UNSCHEDULED_SHIFT_TEMPLATES.md):
  | "UNSCHEDULED_SHIFT"
  // R4.2 — camino de rotación:
  | "ROTATION_REST_DAY"
  // Continuación de jornada: termina el nocturno del día anterior; no es franco.
  | "ROTATION_CONTINUATION_DAY"
  // Excepción individual WORKDAY sin horario: trabaja sin obligación programada.
  | "INDIVIDUAL_WORKDAY_WITHOUT_SCHEDULE"
  | "ROTATION_DAY_MISSING"
  | "ROTATION_CONFIG_CONFLICT"
  | "HOLIDAY_CONVOCATION_WITHOUT_SCHEDULE";

export type ExpectedShiftInput<T extends object, C> = {
  dateKey: string;
  /**
   * Legajo: identidad de los bloques (`obligationKey`). Obligatorio para que
   * una convocatoria con plantilla obligue en el camino de turnos fijos (P8);
   * en rotación se toma del plan.
   */
  employeeId?: string;
  /** Todas las asignaciones conocidas del empleado (el resolver filtra vigencia, día y estado). */
  assignments: FixedAssignment<T>[];
  dayOff: boolean;
  holiday: HolidayScopeStatus | null;
  /** Convocatoria ACTIVA a feriado de esa fecha (sin feriado no aporta nada). */
  convocation: C | null;
  /**
   * Feriado con convocatoria por defecto y sin excepción de la persona
   * (HOLIDAY_DEFAULT_CONVOCATION.md): rige exactamente la obligación de un día
   * común. Ausente = convocatoria expresa (comportamiento histórico).
   */
  convokedByDefault?: boolean;
  regimeKind: WorkRegimeKind | null;
  /**
   * R4.2: plan del día según la rotación del empleado (rotationPlan.ts).
   * Ausente o null = el empleado no está en una rotación vigente ese día ⇒ el
   * resolver es EXACTAMENTE el legacy (ningún consumidor actual lo pasa).
   * Presente ⇒ la rotación reemplaza a las asignaciones fijas (nunca se mezclan).
   */
  rotationPlan?: ExpectedDayPlan | null;
  /**
   * Plantilla de la convocatoria ACTIVA del día, si la tiene. Una convocatoria
   * con turno explícito (plantilla ACTIVA con horario válido) reemplaza ese
   * día al turno habitual: en rotación, al plan (REST, MISSING, CONFLICT o
   * SHIFTS, R4.2); en turnos fijos, a las asignaciones aplicables (P8,
   * WORKED_TIME_ACCOUNTING_MODEL.md §20). Sólo el franco la anula. También
   * precede al régimen SIN_TURNO: es una obligación explícita con horario.
   */
  convocationTemplate?: RotationTemplateRef | null;
  /**
   * Excepción individual WORKDAY ACTIVA de la fecha (EMPLOYEE_DAY_OFF.md §20):
   * quita el Descanso de la rotación. Con plantillas, sus bloques reemplazan al
   * plan; sin plantillas trabaja sin horario programado. Sólo camino de rotación.
   */
  workday?: { templates: RotationTemplateRef[] } | null;
};

export type ExpectedShiftResolution<T, C> = {
  dateKey: string;
  policy: ExpectedShiftPolicy;
  obligation: ExpectedShiftObligation;
  source: ExpectedShiftSource;
  reason: ExpectedShiftReason | null;
  isHoliday: boolean;
  convoked: boolean;
  convocation: C | null;
  /**
   * Plantillas de las asignaciones fijas aplicables ese día, en orden de
   * lectura. LEGACY: puede haber más de una; el resolver no elige — cada
   * consumidor aplica su regla actual (más temprana, suma, más cercana).
   * Vacío en el camino de rotación. Sólo turnos con horario.
   */
  fixedCandidates: Scheduled<T>[];
  /** Turno sin horario fijo que rige el día; null si no hay o si aplica uno programado. */
  unscheduledTemplate: T | null;
  /**
   * R4.2: plan de rotación recibido, tal cual (incluido CONFLICT con su motivo
   * y detalle: el diagnóstico nunca se oculta, aunque una convocatoria decida
   * la obligación). null en el camino legacy.
   */
  dayPlan: ExpectedDayPlan | null;
  /**
   * R4.2: bloques que efectivamente obligan (1..N) cuando la obligación sale
   * del camino de rotación: los del plan o el de la convocatoria con turno.
   * Vacío en el camino legacy y cuando no hay obligación.
   */
  blocks: ExpectedBlock[];
};

/**
 * Precedencia actual, verificada en código y en los tests de caracterización:
 *
 * WORK_OBLIGATION (workObligation.service.ts):
 *   1. feriado sin convocatoria → sin obligación
 *   2. convocado con plantilla utilizable y sin franco → obligación con UN
 *      bloque de esa plantilla (P8, §20: reemplaza al turno habitual)
 *   3. sin asignación aplicable → sin obligación
 *   4. régimen SIN_TURNO → sin obligación (TURNO_FLEXIBLE con asignación sí obliga)
 *   5. franco → sin obligación
 *   6. asignaciones aplicables → obligación (convocado sin plantilla: con su
 *      turno habitual); si ninguna tiene horario, obligación de día (DAY)
 *   (El empleado ACTIVO y la plantilla ACTIVO los filtra la consulta.)
 *
 * EXPECTED_WORKDAY (expectedWorkday.ts):
 *   1. franco → DAY_OFF (gana incluso sobre la convocatoria)
 *   2. feriado (cualquier estado de alcance) + convocatoria → obligación de la
 *      convocatoria (con el bloque de su plantilla, si la tiene)
 *   3. feriado IN_SCOPE → sin obligación; SCOPE_HISTORY_MISSING → no resuelto
 *   4. régimen SIN_TURNO → no resuelto
 *   5. asignaciones aplicables → obligación; si ninguna tiene horario, no resuelto
 *   6. TURNO_FLEXIBLE sin asignación aplicable → no resuelto, salvo que sólo
 *      haya turnos sin horario fijo vigentes (sigue en 8)
 *   7. sin planificación vigente → no resuelto
 *   8. planificación vigente que excluye el día → sin obligación
 *
 * Los resultados finales de los pasos "sin obligación" no dependen de su orden
 * en WORK_OBLIGATION; sí el `reason`, que se conserva tal cual el código.
 */
/** Bloque único de la convocatoria con plantilla utilizable (null sin convocatoria, sin plantilla o sin legajo). */
/** Bloques de una excepción WORKDAY (0..N plantillas en orden); null si no hay excepción o no tiene horario. */
function workdayBlocksOf(input: ExpectedShiftInput<object, unknown>, employeeId: string): ExpectedBlock[] | null {
  const templates = input.workday?.templates.filter(isTemplateUsable) ?? [];
  if (!templates.length) return null;
  return templates.map((template, blockIndex) => buildExpectedBlock({ employeeId, dateKey: input.dateKey, blockIndex, template, source: "OVERRIDE", origin: null })!);
}

function convocationBlocksOf(input: ExpectedShiftInput<object, unknown>, convoked: boolean, employeeId: string | undefined): ExpectedBlock[] | null {
  if (!convoked || !employeeId || !input.convocationTemplate || !isTemplateUsable(input.convocationTemplate)) return null;
  return [buildExpectedBlock({ employeeId, dateKey: input.dateKey, blockIndex: 0, template: input.convocationTemplate, source: "HOLIDAY_CONVOCATION", origin: null })!];
}

export function resolveExpectedShift<T extends object, C>(input: ExpectedShiftInput<T, C>, policy: ExpectedShiftPolicy): ExpectedShiftResolution<T, C> {
  if (input.holiday && input.convokedByDefault && !input.convocation) {
    // Mismas precedencias que un día común: un descanso, franco, continuación o
    // régimen sin turno no pasa a obligar por ser feriado. `convoked` sale siempre
    // de la obligación de asistir (WORK_OBLIGATION): una jornada que Novedades no
    // puede resolver (UNRESOLVED) no convoca a nadie.
    const ordinaryInput = { ...input, holiday: null, convokedByDefault: false, convocationTemplate: null };
    const attendance = resolveExpectedShift(ordinaryInput, "WORK_OBLIGATION");
    const ordinary = policy === "WORK_OBLIGATION" ? attendance : resolveExpectedShift(ordinaryInput, policy);
    return { ...ordinary, isHoliday: true, convoked: attendance.obligation === "SHIFT" || attendance.obligation === "DAY" };
  }
  if (input.rotationPlan) return resolveRotationShift(input, input.rotationPlan, policy);
  const date = argentinaCalendarDate(input.dateKey);
  const applicable = applicableFixedAssignments(input.assignments, date).map((assignment) => assignment.template);
  const scheduled = applicable.filter(isScheduled);
  const unscheduledTemplate = scheduled.length ? null : effectiveUnscheduledTemplate(applicable);
  const convoked = Boolean(input.holiday && input.convocation);
  const isHoliday = policy === "WORK_OBLIGATION" ? input.holiday !== null : input.holiday === "IN_SCOPE" || convoked;
  // P8 (§20): la convocatoria con plantilla reemplaza al turno habitual.
  const convocationBlocks = convocationBlocksOf(input, convoked, input.employeeId);
  const resolution = (obligation: ExpectedShiftObligation, source: ExpectedShiftSource, reason: ExpectedShiftReason | null, blocks: ExpectedBlock[] = []): ExpectedShiftResolution<T, C> => ({
    dateKey: input.dateKey,
    policy,
    obligation,
    source,
    reason,
    isHoliday,
    convoked,
    convocation: convoked ? input.convocation : null,
    fixedCandidates: scheduled,
    unscheduledTemplate,
    dayPlan: null,
    blocks,
  });

  if (policy === "WORK_OBLIGATION") {
    if (input.holiday && !convoked) return resolution("NO_OBLIGATION", "HOLIDAY_NOT_CONVOKED", "HOLIDAY_NOT_CONVOKED");
    if (convocationBlocks && !input.dayOff) return resolution("SHIFT", "HOLIDAY_CONVOCATION", null, convocationBlocks);
    if (!applicable.length) return resolution("NO_OBLIGATION", "NONE", "NO_APPLICABLE_ASSIGNMENT");
    if (input.regimeKind === "SIN_TURNO") return resolution("NO_OBLIGATION", "REGIME", "REGIME_SIN_TURNO");
    if (input.dayOff) return resolution("NO_OBLIGATION", "DAY_OFF", "DAY_OFF");
    const source = convoked ? "HOLIDAY_CONVOCATION" : "FIXED_ASSIGNMENT";
    return scheduled.length ? resolution("SHIFT", source, null) : resolution("DAY", source, "UNSCHEDULED_SHIFT");
  }

  if (input.dayOff) return resolution("NO_OBLIGATION", "DAY_OFF", "DAY_OFF");
  if (convoked) return resolution("SHIFT", "HOLIDAY_CONVOCATION", null, convocationBlocks ?? []);
  if (input.holiday === "IN_SCOPE") return resolution("NO_OBLIGATION", "HOLIDAY_NOT_CONVOKED", "HOLIDAY_NOT_CONVOKED");
  if (input.holiday === "SCOPE_HISTORY_MISSING") return resolution("UNRESOLVED", "HOLIDAY_SCOPE", "HOLIDAY_SCOPE_HISTORY_MISSING");
  if (input.regimeKind === "SIN_TURNO") return resolution("UNRESOLVED", "REGIME", "REGIME_SIN_TURNO");
  if (scheduled.length) return resolution("SHIFT", "FIXED_ASSIGNMENT", null);
  // Trabaja ese día, pero nadie definió cuántos minutos: no se inventan.
  if (unscheduledTemplate) return resolution("UNRESOLVED", "FIXED_ASSIGNMENT", "UNSCHEDULED_SHIFT");
  const inVigency = fixedAssignmentsInVigency(input.assignments, date);
  // Con sólo turnos sin horario fijo vigentes, sus días laborales definen el
  // plan también en régimen flexible: el día excluido es no laboral. Con algún
  // turno programado vigente, el día sigue sin resolverse, como siempre.
  const onlyUnscheduled = inVigency.length > 0 && !inVigency.some((assignment) => isScheduled(assignment.template));
  if (input.regimeKind === "TURNO_FLEXIBLE" && !onlyUnscheduled) return resolution("UNRESOLVED", "REGIME", "FLEXIBLE_REGIME_NO_ASSIGNMENT");
  if (!inVigency.length) return resolution("UNRESOLVED", "NONE", "SCHEDULE_MISSING");
  return resolution("NO_OBLIGATION", "FIXED_ASSIGNMENT", "PLAN_EXCLUDES_DAY");
}

/**
 * Camino de rotación — R4.2 (docs/decisions/SHIFT_ROTATION_AUDIT_PLAN.md §25.3).
 * La rotación reemplaza a las asignaciones fijas (`fixedCandidates` vacío).
 *
 * WORK_OBLIGATION:
 *   1. feriado sin convocatoria → sin obligación
 *   2. feriado convocado con plantilla ACTIVA y sin franco → obligación con UN
 *      bloque de esa plantilla (prevalece sobre REST, MISSING, CONFLICT,
 *      SHIFTS y el régimen SIN_TURNO, §20)
 *   3. régimen SIN_TURNO → sin obligación
 *   4. franco → sin obligación (gana incluso sobre la convocatoria)
 *   4b. excepción WORKDAY: con bloques → obligación con ellos; sin bloques y
 *      plan sin turno (REST/CONTINUATION/MISSING) → sin obligación (§20)
 *   5. plan CONFLICT → sin obligación (ROTATION_CONFIG_CONFLICT)
 *   6. convocado sin plantilla y plan REST/MISSING → sin obligación
 *      (HOLIDAY_CONVOCATION_WITHOUT_SCHEDULE)
 *   7. plan REST / CONTINUATION / MISSING → sin obligación (CONTINUATION nunca es franco)
 *   8. plan SHIFTS → obligación con sus bloques (HOLIDAY_CONVOCATION si convocado)
 * EXPECTED_WORKDAY:
 *   1. franco → DAY_OFF
 *   2. convocado → HOLIDAY_CONVOCATION (bloques: convocatoria con plantilla →
 *      plan SHIFTS; los minutos los proyecta expectedWorkday.ts)
 *   3. feriado IN_SCOPE → sin obligación; historia faltante → no resuelto
 *   4. régimen SIN_TURNO → no resuelto
 *   5. plan CONFLICT → no resuelto; SHIFTS → obligación; REST y
 *      CONTINUATION → sin obligación; MISSING → no resuelto
 * En todos los casos `dayPlan` conserva el plan recibido (con CONFLICT, su
 * motivo y detalle quedan visibles aunque una convocatoria decida).
 */
function resolveRotationShift<T extends object, C>(input: ExpectedShiftInput<T, C>, plan: ExpectedDayPlan, policy: ExpectedShiftPolicy): ExpectedShiftResolution<T, C> {
  const convoked = Boolean(input.holiday && input.convocation);
  const isHoliday = policy === "WORK_OBLIGATION" ? input.holiday !== null : input.holiday === "IN_SCOPE" || convoked;
  const convocationBlocks = convocationBlocksOf(input, convoked, plan.employeeId);
  const planBlocks = plan.kind === "SHIFTS" ? plan.blocks : [];
  // Excepción WORKDAY: con bloques reemplaza al plan; sin bloques sólo quita el
  // franco (o un día sin turno del plan): trabaja sin horario programado.
  const workdayBlocks = workdayBlocksOf(input, plan.employeeId);
  const workdayWithoutSchedule = Boolean(input.workday) && !workdayBlocks && plan.kind !== "SHIFTS" && plan.kind !== "CONFLICT";
  const resolution = (obligation: ExpectedShiftObligation, source: ExpectedShiftSource, reason: ExpectedShiftReason | null, blocks: ExpectedBlock[] = []): ExpectedShiftResolution<T, C> => ({
    dateKey: input.dateKey,
    policy,
    obligation,
    source,
    reason,
    isHoliday,
    convoked,
    convocation: convoked ? input.convocation : null,
    fixedCandidates: [],
    unscheduledTemplate: null,
    dayPlan: plan,
    blocks,
  });
  const planWithoutObligation = (): ExpectedShiftResolution<T, C> | null => {
    if (plan.kind === "REST") return resolution("NO_OBLIGATION", "ROTATION", "ROTATION_REST_DAY");
    if (plan.kind === "CONTINUATION") return resolution("NO_OBLIGATION", "ROTATION", "ROTATION_CONTINUATION_DAY");
    if (plan.kind === "MISSING") return resolution(policy === "WORK_OBLIGATION" ? "NO_OBLIGATION" : "UNRESOLVED", "ROTATION", "ROTATION_DAY_MISSING");
    if (plan.kind === "CONFLICT") return resolution(policy === "WORK_OBLIGATION" ? "NO_OBLIGATION" : "UNRESOLVED", "ROTATION", "ROTATION_CONFIG_CONFLICT");
    return null;
  };

  if (policy === "WORK_OBLIGATION") {
    if (input.holiday && !convoked) return resolution("NO_OBLIGATION", "HOLIDAY_NOT_CONVOKED", "HOLIDAY_NOT_CONVOKED");
    if (convocationBlocks && !input.dayOff) return resolution("SHIFT", "HOLIDAY_CONVOCATION", null, convocationBlocks);
    if (input.regimeKind === "SIN_TURNO") return resolution("NO_OBLIGATION", "REGIME", "REGIME_SIN_TURNO");
    if (input.dayOff) return resolution("NO_OBLIGATION", "DAY_OFF", "DAY_OFF");
    if (workdayBlocks) return resolution("SHIFT", "OVERRIDE", null, workdayBlocks);
    if (workdayWithoutSchedule) return resolution("NO_OBLIGATION", "OVERRIDE", "INDIVIDUAL_WORKDAY_WITHOUT_SCHEDULE");
    if (plan.kind === "CONFLICT") return planWithoutObligation()!;
    if (convoked && plan.kind !== "SHIFTS") return resolution("NO_OBLIGATION", "HOLIDAY_CONVOCATION", "HOLIDAY_CONVOCATION_WITHOUT_SCHEDULE");
    return planWithoutObligation() ?? resolution("SHIFT", convoked ? "HOLIDAY_CONVOCATION" : "ROTATION", null, planBlocks);
  }

  if (input.dayOff) return resolution("NO_OBLIGATION", "DAY_OFF", "DAY_OFF");
  if (convoked) return resolution("SHIFT", "HOLIDAY_CONVOCATION", null, convocationBlocks ?? workdayBlocks ?? planBlocks);
  if (input.holiday === "IN_SCOPE") return resolution("NO_OBLIGATION", "HOLIDAY_NOT_CONVOKED", "HOLIDAY_NOT_CONVOKED");
  if (input.holiday === "SCOPE_HISTORY_MISSING") return resolution("UNRESOLVED", "HOLIDAY_SCOPE", "HOLIDAY_SCOPE_HISTORY_MISSING");
  if (input.regimeKind === "SIN_TURNO") return resolution("UNRESOLVED", "REGIME", "REGIME_SIN_TURNO");
  if (workdayBlocks) return resolution("SHIFT", "OVERRIDE", null, workdayBlocks);
  // Trabaja sin horario: Novedades no puede afirmar cuánta jornada tenía.
  if (workdayWithoutSchedule) return resolution("UNRESOLVED", "OVERRIDE", "INDIVIDUAL_WORKDAY_WITHOUT_SCHEDULE");
  return planWithoutObligation() ?? resolution("SHIFT", "ROTATION", null, planBlocks);
}

// ── 4. Selección LEGACY entre varias asignaciones aplicables ────────────────

/**
 * Regla de la obligación de trabajo (falta de ingreso / inactividad): gana el
 * inicio programado más temprano de la fecha operativa; en empate, el primero
 * leído. COMPORTAMIENTO ACTUAL (bug conocido P1, §5.1): con Mañana + Tarde
 * aplicables, siempre elige Mañana.
 */
export function pickEarliestFixedCandidate<T extends { startTime: string }>(dateKey: string, templates: T[]): { template: T; scheduledStartAt: Date } | null {
  const referenceInstant = argentinaDayRange(dateKey).startAt;
  let earliest: { template: T; scheduledStartAt: Date } | null = null;
  for (const template of templates) {
    const scheduledStartAt = scheduledInstantForShiftTime(referenceInstant, template.startTime);
    if (!earliest || scheduledStartAt < earliest.scheduledStartAt) earliest = { template, scheduledStartAt };
  }
  return earliest;
}

export type EntryAssignmentRef = ShiftAssignmentVigency & { shiftTemplateId: string; status: ShiftAssignmentStatusValue };

/**
 * Candidatos del matching de entrada (Etapas 8J/13A/13E): las asignaciones
 * propias aplicables a `referenceDate` (el día CALENDARIO de la fichada, P9),
 * primero las HABILITADAS y después las DESHABILITADAS, en orden de lectura,
 * contra plantillas ACTIVO. Las deshabilitadas se incluyen a propósito: si
 * ganan, producen SHIFT_NOT_ENABLED_FOR_EMPLOYEE. Franco, feriado y régimen no
 * intervienen en el matching (A2/A4 de la caracterización). El orden importa:
 * en un empate exacto de cercanía gana el primero (§21.3).
 */
export function entryReferenceCandidates<T extends { id: string }>(input: {
  referenceDate: Date;
  assignments: EntryAssignmentRef[];
  activeTemplates: T[];
}): Array<{ template: T; enabled: boolean }> {
  const appliesToday = (assignment: EntryAssignmentRef) => isShiftAssignmentApplicableOnDate(assignment, input.referenceDate);
  const templatesById = new Map(input.activeTemplates.map((template) => [template.id, template]));
  const enabledIds = new Set(input.assignments.filter((assignment) => assignment.status === "HABILITADO" && appliesToday(assignment)).map((assignment) => assignment.shiftTemplateId));
  const disabledIds = new Set(input.assignments.filter((assignment) => assignment.status === "DESHABILITADO" && appliesToday(assignment)).map((assignment) => assignment.shiftTemplateId));
  return [...enabledIds, ...disabledIds]
    .map((id) => templatesById.get(id))
    .filter((template): template is T => Boolean(template))
    .map((template) => ({ template, enabled: enabledIds.has(template.id) }));
}
