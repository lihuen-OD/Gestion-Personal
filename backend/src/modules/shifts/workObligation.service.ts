import { ACTIVE_DAY_OFF } from "../employee-day-offs/dayOffFilters";
import type { Prisma } from "@prisma/client";
import { prisma, type PrismaTransactionClient } from "../../shared/prisma/client";
import { argentinaCalendarDate } from "../../shared/datetime/argentinaTime";
import { workforceService } from "../workforce-management/workforce.service";
import { resolveActiveWorkRegimesForDate } from "../work-regimes/workRegimes.service";
import { applicableFixedAssignments, controlsDailyAbsence, pickEarliestFixedCandidate, resolveExpectedShift, type FixedAssignment } from "./expectedShiftResolver";
import type { ShiftTemplateRef } from "./workShiftEvaluation.service";
import type { Scheduled } from "./shiftTemplateTime";
import { toTemplateRef } from "./workShiftEvaluationRunner";
import { EFFECTIVE_HOLIDAY_WORK_STATUSES, loadDefaultConvocationDates, loadHolidayRuleExclusions } from "./holidayConvocationPolicy";
import { resolveRotationObligations, type RotationObligationMap, type RotationObligationReader } from "./rotationObligation.service";
import { shiftTemplateLikeSelect } from "./shiftTemplateRef.types";
import { loadTemplatesAsOf, type TemplateAsOf } from "./shiftTemplateAsOf";
import type { LoadedRotationTemplate } from "./rotationPlan.loader";
import type { ExpectedBlock } from "./rotationPlan";

export interface WorkObligationCandidate {
  employeeId: string;
  template: Scheduled<ShiftTemplateRef>;
  scheduledStartAt: Date;
  /**
   * R4.3b: sólo en obligaciones de ROTACIÓN — el bloque efectivo (identidad
   * `obligationKey` = empleado + inicio programado). Los candidatos de turnos
   * fijos NO tienen esta clave (forma idéntica a la previa).
   */
  block?: ExpectedBlock<LoadedRotationTemplate>;
  /** Feriado con convocatoria por defecto: crear un incidente exige revalidar (holidayObligation.ts). */
  defaultConvocation?: true;
}

export interface WorkObligationResolution {
  isHoliday: boolean;
  candidates: WorkObligationCandidate[];
  /**
   * Convocados al feriado SIN turno resoluble ese día (sin turno fijo, régimen
   * SIN_TURNO, rotación sin bloques, sin plantilla) y sin franco: obligación de
   * DÍA, sin horario. No generan falta de ingreso ni controles de puntualidad;
   * sólo el chequeo diario de inactividad (una incidencia al terminar el día si
   * no registran actividad ni novedad). Vacío fuera de un feriado.
   */
  convokedWithoutSchedule?: string[];
  /**
   * Turno sin horario fijo con control de ausencia diaria: obligación de DÍA,
   * sólo para el chequeo diario de inactividad (UNSCHEDULED_SHIFT_TEMPLATES.md).
   */
  unscheduledWithDailyControl?: string[];
  /** Feriado con convocatoria por defecto (HOLIDAY_DEFAULT_CONVOCATION.md). */
  defaultConvocation?: true;
}

/**
 * Etapa 15M.19B (docs/decisions/MISSING_EXPECTED_ENTRY_15M19B.md): única
 * fuente de "¿quién tiene obligación REAL de trabajar esta fecha operativa?"
 * — reutilizada tanto por el chequeo intradía de falta de ingreso
 * (missingEntry.service.ts) como por el chequeo diario de inactividad
 * (attendanceInactivity.service.ts). Tener un turno asignado no alcanza por
 * sí solo: la asignación debe estar HABILITADO, vigente para esta fecha,
 * aplicable a este día de la semana (`ShiftAssignment.weekdays`), su
 * `ShiftTemplate` debe estar ACTIVO, el empleado debe estar ACTIVO, su
 * régimen (si tiene uno vigente) no puede ser `SIN_TURNO`. Si la fecha es
 * feriado decide su política (HOLIDAY_DEFAULT_CONVOCATION.md): con convocatoria
 * expresa sólo cuentan los convocados (`HolidayWorkAssignment` ACTIVA, Etapa
 * 12D/12E); por defecto todos conservan la obligación de un día común, salvo
 * los EXCLUIDA, y una ACTIVA obliga igual a quien ese día no trabajaba.
 *
 * `TURNO_FLEXIBLE` y la ausencia de régimen vigente NO se excluyen acá: 15M.7D
 * ya estableció que una `ShiftAssignment` propia HABILITADA y aplicable es,
 * en sí misma, la "obligación explícita" que ese régimen exige (nunca se
 * infiere de una plantilla global) — el fallback sin régimen ya era
 * conservador por diseño (15M.7C). Sólo `SIN_TURNO` se excluye siempre,
 * incluso si conserva asignaciones históricas (mismo criterio que
 * `shouldSuppressMissingShiftAlert`, pero sin su componente
 * `alertOnOutOfShift`: ese flag sólo gobierna alertas de "no pude identificar
 * el turno", una pregunta distinta de "sé exactamente qué turno le
 * corresponde y no fichó").
 *
 * Novedades y evidencia de actividad (fichadas/jornadas/horas cargadas) NO
 * se resuelven acá — son un chequeo posterior, distinto para cada llamador
 * (todo el día transcurrido vs. sólo lo que ya pasó de tolerancia).
 *
 * Franco (docs/decisions/EMPLOYEE_DAY_OFF.md §5-§6): un `EmployeeDayOff`
 * ACTIVO en `dateKey` anula la obligación, aunque el turno, el régimen y la
 * fecha la exijan. Se aplica acá, después de la convocatoria a feriado (la
 * escritura ya impide que franco y convocatoria coexistan; si igual pasara,
 * gana el franco) — falta de ingreso e inactividad lo heredan sin filtros
 * propios.
 */
/** Lo que se lee para resolver obligaciones: por la transacción del llamador, si la hay. */
export type WorkObligationReader = RotationObligationReader & Pick<PrismaTransactionClient, "shiftAssignment" | "shiftTemplateVersion">;

type ObligationTemplate = ShiftTemplateRef & { controlsDailyAbsence: boolean };

/**
 * NT2: `rotationPrefetch` = obligaciones de rotación ya resueltas (empleados
 * activos, sin filtro de legajos) para un rango que incluye `dateKey`, dentro
 * del mismo ciclo de mantenimiento. Sólo se usa cuando la carga propia iría
 * sin filtro de legajos (no en un feriado con convocatoria expresa); si no,
 * se carga como siempre. Nunca persiste entre ciclos.
 *
 * `asOf`: con las reglas de plantilla que regían en `dateKey` (horario, estado,
 * tolerancias), para interpretar una fecha pasada aunque el turno haya cambiado
 * o se haya desactivado después. Sólo lo usa la evaluación flexible.
 */
export async function resolveWorkObligationCandidates(dateKey: string, options: { rotationPrefetch?: RotationObligationMap; /** Acota a estos legajos (mismo resultado que filtrar). */ employeeIds?: string[]; asOf?: boolean } = {}, db: WorkObligationReader = prisma): Promise<WorkObligationResolution> {
  const referenceDate = argentinaCalendarDate(dateKey);
  const requested = options.employeeIds && new Set(options.employeeIds);
  const templatesAsOf = options.asOf ? await loadTemplatesAsOf(dateKey, db) : null;
  const asOf: TemplateAsOf = templatesAsOf ?? ((template) => template);

  // Feriado por calendario, sin alcance de la regla (P7 resuelto, §20): para la
  // obligación, todo feriado alcanza a todos. Con convocatoria expresa y sin
  // ningún convocado corta antes de leer asignaciones.
  const holidayDays = await workforceService.holidayDatesInRange(referenceDate, referenceDate, db);
  const isHoliday = holidayDays.length > 0;
  let convokedEmployeeIds: string[] | null = null;
  let convokedByDefault = false;
  const excludedEmployeeIds: string[] = [];
  // P8 (§20): plantilla de cada convocatoria (null = sin plantilla, con su turno habitual).
  const convocationTemplates = new Map<string, Prisma.ShiftTemplateGetPayload<object> | null>();
  if (isHoliday) {
    const [rows, defaultDates] = await Promise.all([
      db.holidayWorkAssignment.findMany({
        where: { date: referenceDate, status: { in: EFFECTIVE_HOLIDAY_WORK_STATUSES }, employee: { status: "ACTIVO" } },
        select: { employeeId: true, status: true, shiftTemplate: true },
      }),
      loadDefaultConvocationDates(db, [dateKey]),
    ]);
    convokedByDefault = defaultDates.has(dateKey);
    excludedEmployeeIds.push(...rows.filter((item) => item.status === "EXCLUIDA").map((item) => item.employeeId));
    const assignments = rows.filter((item) => item.status !== "EXCLUIDA");
    for (const item of assignments) convocationTemplates.set(item.employeeId, item.shiftTemplate && asOf(item.shiftTemplate));
    convokedEmployeeIds = assignments.map((item) => item.employeeId);
    // Exclusión general de la regla de feriado: no obliga, salvo convocatoria expresa.
    const ruleExclusions = convokedByDefault ? await loadHolidayRuleExclusions(db, [dateKey]) : new Set<string>();
    for (const key of ruleExclusions) {
      const employeeId = key.slice(0, key.indexOf("|"));
      if (!convocationTemplates.has(employeeId)) excludedEmployeeIds.push(employeeId);
    }
    if (!convokedByDefault && !convokedEmployeeIds.length) return { isHoliday, candidates: [], convokedWithoutSchedule: [] };
  }

  // R4.3b (docs/decisions/SHIFT_ROTATION_AUDIT_PLAN.md §25.5): miembros
  // vigentes de rotaciones ACTIVAS — un candidato por bloque efectivo (0..N).
  // La rotación reemplaza a sus asignaciones fijas ese día. Sin membresías
  // (hoy, todos los entornos) es una sola consulta vacía y nada más cambia.
  // Por defecto el universo es el de un día común menos los excluidos.
  const defaultConvocation = convokedByDefault ? { defaultConvocation: true as const } : {};
  if (requested) convokedEmployeeIds = convokedEmployeeIds?.filter((id) => requested.has(id)) ?? null;
  const onlyEmployeeIds = convokedByDefault ? options.employeeIds ?? null : convokedEmployeeIds ?? options.employeeIds ?? null;
  const { rotation, candidates: rotationCandidates } = await resolveRotationBlockCandidates(dateKey, onlyEmployeeIds ?? undefined, onlyEmployeeIds || templatesAsOf ? undefined : options.rotationPrefetch, templatesAsOf, db);
  // Una continuación nocturna nunca exige un ingreso nuevo: sin turno propio no
  // agrega la obligación de día (sólo en el modelo por defecto).
  const dayConvokedIds = convokedByDefault
    ? convokedEmployeeIds!.filter((employeeId) => rotation.get(employeeId)?.get(dateKey)?.plan.kind !== "CONTINUATION")
    : convokedEmployeeIds;

  const excluded = new Set(excludedEmployeeIds);
  const assignments = await db.shiftAssignment.findMany({
    where: {
      status: "HABILITADO",
      employee: { status: "ACTIVO" },
      // Con reglas de la fecha, el estado que cuenta es el de entonces (abajo).
      ...(templatesAsOf ? {} : { shiftTemplate: { status: "ACTIVO" } }),
      ...(onlyEmployeeIds ? { employeeId: { in: onlyEmployeeIds.filter((id) => !excluded.has(id)) } } : excludedEmployeeIds.length ? { employeeId: { notIn: excludedEmployeeIds } } : {}),
    },
    // NT2: sólo lo que leen el resolver y toTemplateRef (antes, la plantilla completa).
    select: {
      employeeId: true,
      status: true,
      effectiveFrom: true,
      effectiveTo: true,
      weekdays: true,
      shiftTemplate: { select: { ...shiftTemplateLikeSelect, controlsDailyAbsence: true, ...(templatesAsOf ? { status: true } : {}) } },
    },
  });

  // Etapa R2: vigencia, día de semana y estado los decide el resolver central
  // (expectedShiftResolver.ts). Sólo se agrupan las asignaciones aplicables,
  // en orden de lectura: el orden de los candidatos resultantes es el mismo
  // que antes (un empleado entra al mapa con su primera asignación aplicable).
  const applicableByEmployee = new Map<string, FixedAssignment<ObligationTemplate>[]>();
  for (const assignment of assignments) {
    const template = asOf(assignment.shiftTemplate);
    if (templatesAsOf && template.status !== "ACTIVO") continue;
    const fixed: FixedAssignment<ObligationTemplate> = {
      status: assignment.status,
      effectiveFrom: assignment.effectiveFrom,
      effectiveTo: assignment.effectiveTo,
      weekdays: assignment.weekdays,
      template: { ...toTemplateRef(template), controlsDailyAbsence: template.controlsDailyAbsence },
    };
    if (!applicableFixedAssignments([fixed], referenceDate).length) continue;
    const list = applicableByEmployee.get(assignment.employeeId) ?? [];
    list.push(fixed);
    applicableByEmployee.set(assignment.employeeId, list);
  }

  // P8 (§20): un convocado con plantilla obliga con ella aunque no tenga
  // ningún turno fijo aplicable ese día.
  for (const [employeeId, template] of convocationTemplates) {
    if (requested && !requested.has(employeeId)) continue;
    if (template && !applicableByEmployee.has(employeeId)) applicableByEmployee.set(employeeId, []);
  }
  // La rotación reemplaza a los turnos fijos: quien tiene plan de rotación ese
  // día no aporta candidatos fijos (defensa de la Opción C, §24.11).
  for (const employeeId of rotation.keys()) applicableByEmployee.delete(employeeId);
  if (!applicableByEmployee.size) return { isHoliday, candidates: rotationCandidates, convokedWithoutSchedule: await convokedWithoutScheduleIds(referenceDate, dayConvokedIds, rotationCandidates, db), ...defaultConvocation };

  const [regimes, dayOffs] = await Promise.all([
    resolveActiveWorkRegimesForDate(referenceDate, undefined, db),
    db.employeeDayOff.findMany({ where: { date: referenceDate, ...ACTIVE_DAY_OFF, employeeId: { in: [...applicableByEmployee.keys()] } }, select: { employeeId: true } }),
  ]);
  const withDayOff = new Set(dayOffs.map((item) => item.employeeId));
  const candidates: WorkObligationCandidate[] = [];
  const unscheduledWithDailyControl: string[] = [];
  for (const [employeeId, employeeAssignments] of applicableByEmployee) {
    const convocationTemplate = convocationTemplates.get(employeeId) ?? null;
    const resolution = resolveExpectedShift(
      {
        dateKey,
        employeeId,
        assignments: employeeAssignments,
        dayOff: withDayOff.has(employeeId),
        // En un feriado llegan hasta acá los convocados: expresos o por defecto.
        holiday: isHoliday ? "IN_SCOPE" : null,
        convocation: isHoliday && (!convokedByDefault || convocationTemplates.has(employeeId)) ? { employeeId } : null,
        convokedByDefault,
        regimeKind: regimes.get(employeeId)?.kind ?? null,
        convocationTemplate,
      },
      "WORK_OBLIGATION",
    );
    if (resolution.obligation === "DAY" && resolution.unscheduledTemplate && controlsDailyAbsence(resolution.unscheduledTemplate)) unscheduledWithDailyControl.push(employeeId);
    if (resolution.obligation !== "SHIFT") continue;
    // Convocatoria con plantilla: su bloque (mismo inicio programado que el fichador y la evidencia).
    const block = resolution.blocks[0];
    if (block && convocationTemplate) {
      candidates.push({ employeeId, template: { ...toTemplateRef(convocationTemplate), startTime: block.template.startTime, endTime: block.template.endTime }, scheduledStartAt: block.scheduledStartAt, ...defaultConvocation });
      continue;
    }
    // Selección LEGACY entre varias aplicables: inicio más temprano (P1).
    const earliest = pickEarliestFixedCandidate(dateKey, resolution.fixedCandidates);
    if (earliest) candidates.push({ employeeId, template: earliest.template, scheduledStartAt: earliest.scheduledStartAt, ...defaultConvocation });
  }

  const all = [...candidates, ...rotationCandidates];
  return { isHoliday, candidates: all, convokedWithoutSchedule: await convokedWithoutScheduleIds(referenceDate, dayConvokedIds, all, db), ...(unscheduledWithDailyControl.length ? { unscheduledWithDailyControl } : {}), ...defaultConvocation };
}

/** Convocados sin ningún candidato con horario y sin franco ACTIVO ese día (una consulta, sólo en feriados con convocados). */
async function convokedWithoutScheduleIds(referenceDate: Date, convokedEmployeeIds: string[] | null, candidates: WorkObligationCandidate[], db: WorkObligationReader): Promise<string[]> {
  if (!convokedEmployeeIds?.length) return [];
  const withSchedule = new Set(candidates.map((candidate) => candidate.employeeId));
  const leftover = convokedEmployeeIds.filter((employeeId) => !withSchedule.has(employeeId));
  if (!leftover.length) return [];
  const dayOffs = await db.employeeDayOff.findMany({ where: { date: referenceDate, ...ACTIVE_DAY_OFF, employeeId: { in: leftover } }, select: { employeeId: true } });
  const withDayOff = new Set(dayOffs.map((row) => row.employeeId));
  return leftover.filter((employeeId) => !withDayOff.has(employeeId));
}

/**
 * R4.3b (§25.5): candidatos por BLOQUE de una fecha — un candidato por
 * bloque efectivo de cada miembro vigente (empleado ACTIVO) de una rotación
 * ACTIVA. `employeeIds` acota (convocados de un feriado). Devuelve también
 * el mapa de obligaciones: un miembro con plan de rotación (aun REST,
 * MISSING o CONFLICT, sin bloques) NO usa sus asignaciones fijas ese día.
 */
export async function resolveRotationBlockCandidates(dateKey: string, employeeIds?: string[], prefetch?: RotationObligationMap, templatesAsOf: TemplateAsOf | null = null, db: WorkObligationReader = prisma) {
  // NT2: con `prefetch` (sólo sin filtro de legajos) se proyecta la fecha en
  // vez de volver a cargar la configuración.
  const rotation = prefetch && !employeeIds
    ? projectRotationObligations(prefetch, dateKey)
    : await resolveRotationObligations({ dateKeys: [dateKey], activeEmployeesOnly: true, ...(employeeIds ? { employeeIds } : {}), ...(templatesAsOf ? { templatesAsOf } : {}) }, db);
  const candidates: WorkObligationCandidate[] = [];
  for (const byDate of rotation.values()) {
    const obligation = byDate.get(dateKey);
    if (!obligation) continue;
    for (const block of obligation.blocks) {
      candidates.push({ employeeId: obligation.employeeId, template: toTemplateRef(block.template), scheduledStartAt: block.scheduledStartAt, block, ...(obligation.defaultConvocation ? { defaultConvocation: true as const } : {}) });
    }
  }
  return { rotation, candidates };
}

/**
 * NT2: el mapa de una sola fecha que habría devuelto
 * `resolveRotationObligations({ dateKeys: [dateKey] })`: la resolución es por
 * (empleado, fecha) y cada fecha decide su membresía y su versión
 * (`resolveRotationDayPlan`), así que proyectar un rango es equivalente. Sólo
 * entran los empleados con plan ESE día.
 */
export function projectRotationObligations(source: RotationObligationMap, dateKey: string): RotationObligationMap {
  const projected: RotationObligationMap = new Map();
  for (const [employeeId, byDate] of source) {
    const obligation = byDate.get(dateKey);
    if (obligation) projected.set(employeeId, new Map([[dateKey, obligation]]));
  }
  return projected;
}
