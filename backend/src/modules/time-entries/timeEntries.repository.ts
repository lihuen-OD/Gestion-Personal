import { randomUUID } from "node:crypto";
import { ApprovalStatus, EmployeeStatus, Prisma, WorkShiftSource, WorkShiftStatus, type HourConceptKind, type WorkShift } from "@prisma/client";
import { prisma, type PrismaTransactionClient } from "../../shared/prisma/client";
import type { ClockGuidance } from "../../shared/errors/clockGuidance";
import { AppError } from "../../shared/errors/AppError";
import { FICHADA_ORIGIN_NOTE } from "./timeEntryObservationText";
import { ClockPunchCooldownConflict, type ClockPunchCooldownGuard } from "./clockPunchCooldown";
import { failedAttemptResponse } from "./clockAttemptErrorMeta";
import { assertClosurePeriodsWritable, employeePeriodKey, findProtectedClosurePeriods } from "../../shared/monthlyClosure/closurePeriodGuard";
import { noveltyCoversDay, noveltyOverlapsRangeWhere } from "../novelties/novelties.dateRange";
import { loadNoveltyCoverageForAccounting, noveltyDayItemsView, periodNoveltyCoveredMinutes, type NoveltyDayItemView } from "../novelties/noveltyCoverageAccounting";
import { dayOffMarksWithin, loadDayOffAccounting, periodDayOffUncountedMinutes } from "../employee-day-offs/employeeDayOffAccounting";
import { loadRotationRestDayKeys } from "../shifts/rotationObligation.service";
import { resolveActiveWorkRegimesForDate, type ActiveWorkRegime } from "../work-regimes/workRegimes.service";
import { createShiftAlert, flagOpenShiftOverflowForReview, resolveOpenShiftOverflowAlert } from "../shifts/workShiftEvaluationRunner";
import { compareEmployeeDays, lockEmployeeDays } from "../employee-day-offs/employeeDayLock";
import {
  calendarDatesOf,
  candidateDateKeys,
  hasNormalEntryOnStartDate,
  MANUAL_HOURS_CONFLICT_ALERT_TYPE,
  MANUAL_HOURS_SHIFT_NOTE,
  manualHoursDateKeys,
  needsOperationalDate,
  operationalDateKeyForShift,
} from "./manualHoursConflict";
import { baseAccumulation, isLegacyManualBaseRow, manualCorrectionSelect, recordManualCorrection } from "./manualHoursCorrections";
import { buildActiveDatesByRule, resolveWinningRules, ruleMatchesDate, specialHourApplicationRows, type SpecialHourRuleResolution } from "../workforce-management/doubleHourRuleMatching";
import { laborHistoryService } from "../labor-history/laborHistory.service";
import { clockPunchMetric } from "../../shared/observability/clockPunchTelemetry";
import { markClockPunchQueryPhase } from "../../shared/observability/clockPunchQueryBudget";
import type { HistoryReader } from "../labor-history/laborHistory.repository";
import { evaluateRuleScope, scopeDimensionLabels, type EngineScopeHistory, type ScopeDimension } from "../labor-history/laborHistory.scope";
import { ruleScopeOf } from "./specialHourRuleScope";
import {
  accountEmployeePeriods,
  accountingBaseEntrySelect,
  accountingBreakdownSelect,
  countedBreakdownStatusWhere,
  emptyPeriodAccounting,
  isAutomaticTimeEntrySource,
  toAccountingBaseEntry,
  toAccountingBreakdown,
  totalWorkedHours,
} from "./workedTimeAccounting";
import { periodEffectiveAdditiveMinutes } from "./effectiveBreakdownTotals";
import {
  argentinaCalendarDate,
  argentinaCalendarDayOfInstant,
  argentinaDateKey,
  argentinaDayRange,
  calendarDateKey,
  dayOfMonthFromCalendarDate,
  formatArgentinaDate,
  periodFromCalendarDate,
  periodFromInstant,
  previousCalendarDateKey,
} from "../../shared/datetime/argentinaTime";
import type { CreateTimeEntryInput, employeeRowSortKeys, ListTimeEntriesQuery, TimeEntriesExportQuery, TimeEntriesPeriodEmployeesQuery, timeEntryListSortKeys, UpdateTimeEntryInput } from "./timeEntries.schemas";
import { CLOCK_SEARCH_MIN_LENGTH } from "./timeEntries.schemas";
import { resolveOrderBy, type SortOrderByMap } from "../../shared/validation/listSort";

// Etapa 10B: nota de la alerta POSIBLE_OLVIDO_SALIDA resuelta por un rollover (también la usa el post-proceso durable, PERF-5D).
/** Regla única de superposición de jornadas (WORK_SHIFT_OVERLAP): sólo jornadas con horas (endAt). */
function findOverlappingWorkShiftWithin(db: Pick<PrismaTransactionClient, "workShift">, employeeId: string, startAt: Date, endAt: Date, excludeId?: string) {
  return db.workShift.findFirst({
    where: {
      employeeId,
      ...(excludeId ? { id: { not: excludeId } } : {}),
      status: { not: "ANULADO" },
      startAt: { lt: endAt },
      endAt: { gt: startAt },
    },
    select: { id: true, startAt: true, endAt: true },
  });
}

/**
 * R4.4 (docs/decisions/SHIFT_ROTATION_AUDIT_PLAN.md §25.6): bloque de rotación
 * adoptado y CONGELADO en la apertura de la jornada (sólo miembros de
 * rotación con la entrada asignada a un bloque). Sin él, la jornada nace como
 * siempre (sin plantilla; la adopción legacy la hace el post-proceso).
 */
export type WorkShiftBlockAdoption = {
  shiftTemplateId: string;
  shiftTemplateSource: "ROTATION" | "HOLIDAY_CONVOCATION" | "OVERRIDE";
  scheduledStartAt: Date;
  maxAllowedMinutes: number;
  /** R4.6 (§25.9): reglas de la plantilla del bloque, congeladas en la apertura. */
  templateRulesSnapshot: Prisma.InputJsonValue;
};

export const ROLLOVER_OVERFLOW_RESOLUTION_NOTE = "Resuelta automáticamente: la jornada quedó marcada como olvido de salida al registrarse un nuevo ingreso.";

const timeEntryListOrderBy: SortOrderByMap<(typeof timeEntryListSortKeys)[number], Prisma.TimeEntryOrderByWithRelationInput> = {
  legajo: (order) => [{ employee: { legajo: order } }, { date: "desc" }],
  employee: (order) => [{ employee: { lastName: order } }, { employee: { firstName: order } }, { date: "desc" }],
  date: (order) => [{ date: order }, { employee: { lastName: "asc" } }],
  hourConcept: (order) => [{ hourConcept: { name: order } }, { date: "desc" }],
  hours: (order) => [{ hours: order }, { date: "desc" }],
  status: (order) => [{ status: order }, { date: "desc" }],
};

const employeeRowOrderBy: SortOrderByMap<(typeof employeeRowSortKeys)[number], Prisma.EmployeeOrderByWithRelationInput> = {
  legajo: (order) => [{ legajo: order }],
  employee: (order) => [{ lastName: order }, { firstName: order }],
};
const employeeRowDefaultOrderBy: Prisma.EmployeeOrderByWithRelationInput[] = [{ lastName: "asc" }, { firstName: "asc" }];

function isEmployeeRowSortKey(key: string | undefined): key is (typeof employeeRowSortKeys)[number] {
  return key === "legajo" || key === "employee";
}

function periodRange(period: string) {
  const year = Number(period.slice(0, 4));
  const month = Number(period.slice(5, 7));
  return {
    start: new Date(Date.UTC(year, month - 1, 1)),
    end: new Date(Date.UTC(year, month, 1)),
  };
}

const timeEntryInclude = {
  employee: { select: { id: true, legajo: true, cuil: true, firstName: true, lastName: true, status: true } },
  hourConcept: true,
  // Etapa 11B: nombre de la/las regla(s) ganadora(s) de Hora Especial — usado
  // por la Bandeja de revisión (mismo criterio ya usado en findPeriodEmployees
  // desde 11A y en el detalle por legajo desde 11B). appliedMultiplier ya
  // viaja por default (escalar de TimeEntry); esto agrega sólo la relación.
  timeSegment: {
    select: {
      specialHourRuleApplications: {
        where: { isWinner: true },
        select: { wasConflicting: true, doubleHourRule: { select: { name: true } } },
      },
    },
  },
} satisfies Prisma.TimeEntryInclude;

// Contrato compartido entre attendanceSummary y attendanceObservations (ver
// auditoría 8E): antes cada uno seleccionaba un subconjunto distinto de
// TimeSegment/TimeEntry sin ninguna razón de negocio — attendanceSummary
// recortaba hourConceptId/hourConceptRuleId/conceptStatus/appliedMultiplier/
// actualMinutes, attendanceObservations los traía por default de Prisma.
// Un solo select para los dos evita que la diferencia sea un accidente de
// implementación en vez de una decisión.
const attendanceTimeSegmentSelect = {
  id: true,
  date: true,
  fromDateTime: true,
  toDateTime: true,
  minutes: true,
  hourConceptId: true,
  hourConceptName: true,
  hourConceptRuleId: true,
  conceptStatus: true,
  isHoliday: true,
  isNight: true,
  isSpecial: true,
  observation: true,
  // SpecialHourRuleApplication nunca se leía en ningún endpoint (ver
  // auditoría 8E) — se agrega acá porque es un select anidado más, sin
  // migración ni endpoint nuevo. doubleHourRule.name es la única forma hoy
  // de saber CUÁL regla especial se aplicó, no solo que "isSpecial=true".
  specialHourRuleApplications: {
    select: {
      id: true,
      multiplierApplied: true,
      doubleHourRule: { select: { id: true, name: true } },
    },
  },
} satisfies Prisma.TimeSegmentSelect;

// F9 (docs/decisions/FICHADOR_STANDALONE_PWA_PLAN.md §28): nombre ACTUAL del
// dispositivo que hizo la fichada, para mostrar "Kiosco · <nombre>" en
// Asistencia. Viaja en la misma consulta (relación anidada: una lectura por
// nivel, nunca una por fila). Sólo el nombre, ni metadata técnica del equipo.
const attendancePunchDevice = { select: { name: true } } satisfies Prisma.ClockDeviceDefaultArgs;

const attendanceTimeEntrySelect = {
  id: true,
  date: true,
  hours: true,
  totalMinutes: true,
  actualMinutes: true,
  appliedMultiplier: true,
  timeSegmentId: true,
  status: true,
  observation: true,
  hourConcept: { select: { id: true, name: true, kind: true } },
} satisfies Prisma.TimeEntrySelect;

// Etapa 14C.2: recortado a lo que la grilla de Carga Horaria realmente
// renderiza — ver docs/decisions/TIME_ENTRIES_PERFORMANCE_14C2.md §1.6-1.7.
// `HoursPage.tsx` (grilla principal) sólo usa legajo/nombre/empresa/centro de
// costo/estado; `sector`/`position`/`dni`/`cuil` no se muestran en ningún
// lado de esta pantalla. `companies` se mantiene (alimenta `employee.company`
// vía el mapper compartido) y `costCenter` se mantiene (se muestra).
const periodEmployeeSelect = {
  id: true,
  legajo: true,
  legajoFinnegans: true,
  firstName: true,
  lastName: true,
  status: true,
  costCenter: { select: { id: true, name: true, code: true } },
  companies: { select: { isPrimary: true, company: { select: { id: true, name: true, code: true } } } },
} satisfies Prisma.EmployeeSelect;

const exportEmployeeInclude = {
  costCenter: true,
  companies: { include: { company: true }, orderBy: { isPrimary: "desc" } },
} satisfies Prisma.EmployeeInclude;

const statusPriority = ["DEVUELTO", "EN_REVISION", "RECHAZADO", "PENDIENTE", "BORRADOR", "APROBADO", "CERRADO"] as const;
const editableStatuses: ApprovalStatus[] = [ApprovalStatus.BORRADOR, ApprovalStatus.PENDIENTE, ApprovalStatus.DEVUELTO, ApprovalStatus.RECHAZADO];

type PunchEvidenceInput = {
  photoUrl?: string | null;
  photoStoragePath?: string | null;
  photoFileId?: string | null;
  thumbnailFileId?: string | null;
  faceDetected?: boolean;
  faceValidationStatus?: "VALID" | "NO_FACE" | "MULTIPLE_FACES" | "LOW_LIGHT" | "FACE_TOO_SMALL" | "CAMERA_ERROR" | null;
  faceDetectionScore?: number | null;
  ipAddress?: string | null;
  userAgent?: string | null;
  // F6: ClockDevice autenticado que registró la fichada. Sale sólo de
  // requireClockDevice (nunca del body); las fichadas sin dispositivo
  // (ADMIN, PORTAL_DNI, históricas) quedan en NULL.
  deviceId?: string | null;
  rawPayload?: Prisma.InputJsonValue;
};

/**
 * Escritura que corre DENTRO de la transacción de una fichada, con la jornada
 * ya escrita (creada o cerrada), que recibe para usar su id y sus horarios.
 * Si falla, la fichada entera se revierte. La fichada la usa para:
 * - F11 (docs/decisions/FICHADOR_STANDALONE_PWA_PLAN.md §30): su AuditLog
 *   (auditService.registerWithin); nunca queda una fichada sin auditoría.
 * - F11.1 (§30.15): pasar su ClockPunchAttempt a COMPLETED con el resultado;
 *   nunca queda una fichada confirmada con el intento PROCESSING, ni un
 *   intento COMPLETED sin fichada.
 */
export type ClockPunchTransactionTimings = { auditMs: number; attemptCompletionMs: number };
export type ClockPunchTransactionWriter = (tx: PrismaTransactionClient, workShift: WorkShift, timings?: ClockPunchTransactionTimings) => Promise<unknown>;
/**
 * PERF-5A: recibe el id que va a tener el AttendancePunch (generado antes de
 * insertarlo) para que el StorageFile nazca vinculado, sin un UPDATE posterior.
 */
export type ClockPunchEvidenceWriter = (tx: PrismaTransactionClient, attendancePunchId: string) => Promise<PunchEvidenceInput>;
/**
 * PERF-5D (docs/decisions/F12_PERF_5.md): encola en la MISMA transacción el
 * post-proceso durable de la fichada (alertas, avisos, adopción de turno,
 * Motor B). Nunca hay fichada confirmada sin su job ni job sin fichada.
 */
export type ClockPunchPostProcessWriter = (tx: PrismaTransactionClient, created: { attendancePunchId: string; workShift: WorkShift }) => Promise<unknown>;

export type ClockPunchAttemptKey = { requestId: string; deviceId: string; employeeId: string; punchType: "INGRESO" | "SALIDA" };

/**
 * F11.1: el intento ya no estaba PROCESSING para ese dispositivo, empleado y
 * tipo cuando la fichada iba a confirmarlo (el TTL lo venció, otro proceso lo
 * cerró). Revierte la fichada: nunca se confirma contra un intento FAILED.
 */
export class ClockPunchAttemptNotProcessing extends Error {
  constructor(readonly requestId: string) {
    super("CLOCK_ATTEMPT_NOT_PROCESSING");
    this.name = "ClockPunchAttemptNotProcessing";
  }
}

// Segmento ya clasificado (etapa de Turnos V1 — clasificación multi-concepto):
// cada tramo trae su propio concepto detectado, no uno uniforme para toda la
// jornada. conceptStatus/hourConceptRuleId son opcionales para no romper los
// llamadores que todavía no clasifican (quedan en el default del schema:
// MANUAL / null).
export type ClassifiedSegmentForPersistence = {
  date: Date;
  startAt: Date;
  endAt: Date;
  minutes: number;
  hours: number;
  hourConceptId: string;
  hourConceptName: string;
  conceptStatus?: "SUGERIDO" | "MANUAL" | "SIN_CONCEPTO_COMPATIBLE" | "CONCEPTO_NO_HABILITADO";
  hourConceptRuleId?: string | null;
  // PERF-5A: kind del concepto del tramo, cuando quien clasificó ya lo tiene
  // cargado (reglas activas + concepto de respaldo). Si todos los tramos lo
  // traen, closeOpenWorkShift no vuelve a leer HourConcept para isNight.
  hourConceptKind?: HourConceptKind;
};

function punchEvidenceData(evidence?: PunchEvidenceInput) {
  if (!evidence) return {};
  return {
    photoUrl: evidence.photoUrl || null,
    photoStoragePath: evidence.photoStoragePath || null,
    photoFileId: evidence.photoFileId || null,
    thumbnailFileId: evidence.thumbnailFileId || null,
    faceDetected: Boolean(evidence.faceDetected),
    faceValidationStatus: evidence.faceValidationStatus || null,
    faceDetectionScore: evidence.faceDetectionScore ?? null,
    ipAddress: evidence.ipAddress || null,
    userAgent: evidence.userAgent || null,
    deviceId: evidence.deviceId || null,
    rawPayload: evidence.rawPayload,
  };
}

// La evidencia que prepara el fichador (prepareEvidence) ya nace vinculada al
// punch (PERF-5A); esto sólo vincula un StorageFile preexistente pasado como
// punchEvidence.
async function linkPunchEvidence(tx: PrismaTransactionClient, punchId: string, evidence?: PunchEvidenceInput) {
  if (evidence?.photoFileId) {
    await tx.storageFile.update({ where: { id: evidence.photoFileId }, data: { attendancePunchId: punchId } });
  }
}

// F7 (clockPunchCooldown.ts): cooldown entre fichadas DISTINTAS del mismo
// empleado. Toda AttendancePunch no rechazada cuenta, sin importar
// dispositivo ni canal.
const cooldownRelevantPunchWhere = (employeeId: string, windowStart: Date): Prisma.AttendancePunchWhereInput => ({
  employeeId,
  status: { not: "RECHAZADA" },
  timestamp: { gt: windowStart },
});

/**
 * Primera sentencia de cada transacción de fichada del kiosco. Toma un
 * advisory lock POR EMPLEADO sin esperar (`pg_try_…`): si otra fichada del
 * mismo empleado lo tiene, ésta pierde al instante, sin colas ni timeouts.
 * Con el lock tomado, la última fichada ya confirmada es visible (READ
 * COMMITTED) y decide la ventana. Son DOS sentencias a propósito: unidas en
 * una sola, la consulta usaría el snapshot del inicio de la sentencia (previo
 * al lock) y podría no ver la fichada que otro confirmó justo antes de
 * soltarlo. Va antes de los locks de cierre (D-5): el
 * orden es siempre clock-punch → closure, y ningún otro camino toma éste,
 * así que no puede formar un ciclo. Empleados distintos no comparten clave.
 */
async function guardClockPunchCooldown(tx: Pick<PrismaTransactionClient, "$queryRaw" | "attendancePunch">, employeeId: string, guard: ClockPunchCooldownGuard) {
  const [lock] = await tx.$queryRaw<Array<{ locked: boolean }>>`SELECT pg_try_advisory_xact_lock(hashtextextended(${`clock-punch:${employeeId}`}, 0)) AS locked`;
  if (!lock?.locked) throw new ClockPunchCooldownConflict(null);
  const recent = await tx.attendancePunch.findFirst({
    where: cooldownRelevantPunchWhere(employeeId, guard.windowStart),
    orderBy: { timestamp: "desc" },
    select: { timestamp: true },
  });
  if (recent) throw new ClockPunchCooldownConflict(recent.timestamp);
}

function minutesFromHours(hours: number) {
  return Math.round(hours * 60);
}

// HourConceptKind es un enum genérico del schema (RRHH elige el kind al
// configurar cada HourConcept; el nombre del concepto sigue siendo 100%
// configurable) — no un nombre de cliente. Usarlo para derivar isNight no
// viola "no hardcodear conceptos": no se compara ningún string de nombre.
const NIGHT_HOUR_CONCEPT_KINDS = new Set(["NOCTURNA", "GUARDIA", "SERENO"]);

type DoubleHourRuleForEngine = Prisma.DoubleHourRuleGetPayload<{ include: { dates: true } }>;
type DoubleHourRuleWithSector = DoubleHourRuleForEngine & { sector: null | { isLegacy: boolean } };

// `ruleScopeOf` y su error de integridad viven en specialHourRuleScope.ts
// (puros) para que la población de R2 de la reorganización use la misma
// construcción de alcance que el motor; se re-exporta el error.
export { SpecialHourRuleSectorIntegrityError } from "./specialHourRuleScope";

// Filtro SQL de candidatas por empleado: sólo las listas explícitas de legajos
// de la regla, alcanzados y "no participan del feriado" (configuración de la regla, no dato del legajo). Las dimensiones
// empresa/sector/centro de costo/puesto se evalúan en memoria contra la
// HISTORIA del legajo para cada fecha (laborHistory.scope.ts): no se pueden
// descartar en SQL con los valores vigentes, porque una fecha anterior puede
// haber tenido otros.
function ruleEmployeeListWhere(employeeId: string): Prisma.DoubleHourRuleWhereInput {
  return { OR: [{ employees: { none: {} } }, { employees: { some: { employeeId } } }], excludedEmployees: { none: { employeeId } } };
}


// De las reglas ya alcanzadas por scope, cuáles matchean la fecha calendario
// de este tramo puntual — mismo criterio de fecha para todos los tramos de la
// jornada, evaluado por separado en cada uno (cruce de medianoche: el tramo del
// día siguiente puede matchear una regla que el tramo anterior no).
function matchingDoubleHourRules(rules: DoubleHourRuleForEngine[], segmentDate: Date): DoubleHourRuleForEngine[] {
  const activeDatesByRule = buildActiveDatesByRule(rules);
  return rules.filter((rule) => ruleMatchesDate(rule, segmentDate, activeDatesByRule));
}

// Etapa 11A: carga manual (create()/update()) no corre dentro de la
// transacción con `tx` extendido que usan createFromWorkShift/
// closeOpenWorkShift — acá alcanza con `prisma` directo, que sí tiene un tipo
// estable. A diferencia del fichador, una carga manual no tiene jornada real
// que partir en tramos: no crea TimeSegment ni SpecialHourRuleApplication (no
// hay a qué tramo asociar la trazabilidad), sólo resuelve el multiplicador
// efectivo para que TimeEntry.appliedMultiplier quede correcto —
// hours/totalMinutes siguen siendo siempre minutos reales, igual que en el
// fichador desde la Etapa 8F.
async function resolveDoubleHourMultiplierForManualEntry(employeeId: string, date: Date): Promise<number> {
  return (await resolveDoubleHourMultipliersByDate(employeeId, [date])).get(calendarDateKey(date)) ?? 1;
}

export type SpecialHourResolution = SpecialHourRuleResolution<DoubleHourRuleForEngine>;

type SpecialHourRuleReader = Pick<PrismaTransactionClient, "doubleHourRule"> & HistoryReader;

/** Fecha que el motor no puede resolver sin inventar: falta la vigencia de alguna dimensión que la regla restringe. */
export type MissingScopeHistory = {
  employeeId: string;
  date: string;
  period: string;
  dimensions: ScopeDimension[];
  ruleId: string;
  ruleName: string;
};

export type SpecialHourEvaluation =
  | { resolution: SpecialHourResolution; missingHistory?: undefined }
  | { resolution?: undefined; missingHistory: MissingScopeHistory };

export class SpecialHourScopeHistoryMissingError extends AppError {
  constructor(public readonly missing: MissingScopeHistory) {
    super(
      `No hay historia laboral registrada para el ${formatArgentinaDate(missing.date)} (${missing.dimensions.map((dimension) => scopeDimensionLabels[dimension]).join(", ")}), que necesita la regla “${missing.ruleName}”. Las horas especiales de esa fecha no se resuelven con los datos actuales: primero hay que registrar la historia desde esa fecha.`,
      409,
      "SPECIAL_HOUR_SCOPE_HISTORY_MISSING",
      missing,
    );
  }
}

const specialHourRuleInclude = { dates: true, sector: { select: { isLegacy: true } } } as const;
type SpecialHourEngineInputs = {
  history: EngineScopeHistory;
  rulesForEmployee: DoubleHourRuleWithSector[];
};

function specialHourDateRange(dates: Date[]) {
  const times = dates.map((date) => date.getTime());
  const from = new Date(Math.min(...times));
  const to = new Date(Math.max(...times));
  return { from, to, vigencyWhere: { status: "ACTIVO" as const, fromDate: { lte: to }, OR: [{ toDate: null }, { toDate: { gte: from } }] } };
}

// Motor ÚNICO de Hora Especial por empleado + fecha (docs/decisions/
// WORKED_TIME_ACCOUNTING_MODEL.md §6, §15 y §20; ORG_LOCATION_REORGANIZATION.md
// §18-§19). Lo usan la carga manual, los desgloses, el fichador
// (createFromWorkShift/closeOpenWorkShift) y la reinterpretación de la historia:
// - reglas ACTIVAS vigentes en la fecha cuyo alcance (empresa empleadora,
//   sector, centro de costo, puesto) se cumple con la HISTORIA del legajo
//   vigente ESE día, y lista explícita de legajos;
// - FERIADO igual que cualquier otra regla: según su alcance, sin mirar la
//   convocatoria (§20; la convocatoria sólo define la obligación de asistir);
// - ganadoras por prioridad (resolveWinningRules).
// Una fecha cuya resolución depende de una dimensión sin vigencia registrada
// queda como `missingHistory`: nunca se completa con el valor actual. Consultas
// fijas por llamada (historia del rango y reglas), sin importar cuántas fechas.
// `db` permite correrlo dentro de la transacción que cambia una regla, para ver
// su estado nuevo.
export async function evaluateSpecialHourRulesByDate(employeeId: string, dates: Date[], db: SpecialHourRuleReader = prisma): Promise<Map<string, SpecialHourEvaluation>> {
  if (!dates.length) return new Map();
  const { from, to, vigencyWhere } = specialHourDateRange(dates);
  const [history, rulesForEmployee] = await Promise.all([
    laborHistoryService.loadEngineScopeHistory(db, employeeId, { fromKey: calendarDateKey(from), toKey: calendarDateKey(to) }),
    db.doubleHourRule.findMany({ where: { ...vigencyWhere, AND: [ruleEmployeeListWhere(employeeId)] }, include: specialHourRuleInclude }),
  ]);
  return evaluateSpecialHourDates(employeeId, dates, { history, rulesForEmployee });
}

/**
 * El mismo motor para varios legajos con consultas fijas (historia y reglas
 * una vez para todos), no 7 por legajo: la
 * reinterpretación de una regla alcanza a muchos legajos dentro de una
 * transacción con tiempo límite. Se carga la ventana que cubre todas las
 * fechas; la evaluación por fecha descarta lo que no está vigente ese día, así
 * que el resultado es idéntico al de evaluateSpecialHourRulesByDate por legajo.
 */
export async function evaluateSpecialHourRulesForEmployees(datesByEmployee: Map<string, Date[]>, db: SpecialHourRuleReader = prisma): Promise<Map<string, Map<string, SpecialHourEvaluation>>> {
  const employees = [...datesByEmployee].filter(([, dates]) => dates.length);
  const result = new Map<string, Map<string, SpecialHourEvaluation>>([...datesByEmployee.keys()].map((employeeId) => [employeeId, new Map()]));
  if (!employees.length) return result;
  const employeeIds = employees.map(([employeeId]) => employeeId);
  const { from, to, vigencyWhere } = specialHourDateRange(employees.flatMap(([, dates]) => dates));
  const [histories, listedRules] = await Promise.all([
    laborHistoryService.loadEngineScopeHistoryByEmployee(db, employeeIds, { fromKey: calendarDateKey(from), toKey: calendarDateKey(to) }),
    // Mismo filtro que ruleEmployeeListWhere, para todos los legajos: las listas
    // explícitas de la regla se resuelven por legajo en memoria.
    db.doubleHourRule.findMany({
      where: { ...vigencyWhere, AND: [{ OR: [{ employees: { none: {} } }, { employees: { some: { employeeId: { in: employeeIds } } } }] }] },
      include: { ...specialHourRuleInclude, employees: { select: { employeeId: true } }, excludedEmployees: { where: { employeeId: { in: employeeIds } }, select: { employeeId: true } } },
    }),
  ]);
  for (const [employeeId, dates] of employees) {
    const rulesForEmployee = listedRules
      .filter((rule) => (!rule.employees.length || rule.employees.some((item) => item.employeeId === employeeId)) && !rule.excludedEmployees.some((item) => item.employeeId === employeeId))
      .map(({ employees: _employees, excludedEmployees: _excludedEmployees, ...rule }) => rule);
    result.set(employeeId, evaluateSpecialHourDates(employeeId, dates, { history: histories.get(employeeId)!, rulesForEmployee }));
  }
  return result;
}

function evaluateSpecialHourDates(employeeId: string, dates: Date[], { history, rulesForEmployee }: SpecialHourEngineInputs): Map<string, SpecialHourEvaluation> {
  const result = new Map<string, SpecialHourEvaluation>();
  const activeDates = buildActiveDatesByRule(rulesForEmployee);
  const isVigent = (rule: DoubleHourRuleForEngine, date: Date) => rule.fromDate <= date && (!rule.toDate || rule.toDate >= date);
  for (const date of dates) {
    const key = calendarDateKey(date);
    if (result.has(key)) continue;
    // Sólo importa el alcance de reglas vigentes que caen en la fecha por
    // calendario (FERIADO incluido: §20).
    const inScope: DoubleHourRuleWithSector[] = [];
    let missingHistory: MissingScopeHistory | null = null;
    for (const rule of rulesForEmployee) {
      if (!isVigent(rule, date) || !ruleMatchesDate(rule, date, activeDates)) continue;
      const evaluation = evaluateRuleScope(ruleScopeOf(rule), history, key);
      if (evaluation.kind === "MATCH") inScope.push(rule);
      else if (evaluation.kind === "MISSING" && !missingHistory) {
        missingHistory = { employeeId, date: key, period: key.slice(0, 7), dimensions: evaluation.dimensions, ruleId: rule.id, ruleName: rule.name };
      }
    }
    if (missingHistory) {
      result.set(key, { missingHistory });
      continue;
    }
    const matchedRules = matchingDoubleHourRules(inScope, date);
    const { winners, multiplier, conflicting } = resolveWinningRules(matchedRules);
    result.set(key, { resolution: { multiplier, matchedRules, winners, conflicting } });
  }
  return result;
}

/**
 * Igual que evaluateSpecialHourRulesByDate, pero exige poder resolver TODAS
 * las fechas: si alguna no tiene historia suficiente lanza
 * SPECIAL_HOUR_SCOPE_HISTORY_MISSING (409) por la primera, antes de que quien
 * llama escriba nada.
 */
export async function resolveSpecialHourRulesByDate(employeeId: string, dates: Date[], db: SpecialHourRuleReader = prisma): Promise<Map<string, SpecialHourResolution>> {
  const evaluations = await evaluateSpecialHourRulesByDate(employeeId, dates, db);
  const missing = [...evaluations.values()].flatMap((evaluation) => (evaluation.missingHistory ? [evaluation.missingHistory] : [])).sort((a, b) => a.date.localeCompare(b.date));
  if (missing.length) throw new SpecialHourScopeHistoryMissingError(missing[0]!);
  return new Map([...evaluations].map(([key, evaluation]) => [key, evaluation.resolution!]));
}

// Sólo el multiplicador: carga manual de horas y desgloses (manual/automáticos).
export async function resolveDoubleHourMultipliersByDate(employeeId: string, dates: Date[], db?: SpecialHourRuleReader): Promise<Map<string, number>> {
  const resolutions = await resolveSpecialHourRulesByDate(employeeId, dates, db);
  return new Map(Array.from(resolutions, ([key, resolution]) => [key, resolution.multiplier]));
}

/**
 * Dígitos con los que el fichador busca por DNI, o `null` si el término no es
 * un DNI. Es DNI si sólo tiene dígitos y separadores (puntos, espacios o
 * guiones) y al menos CLOCK_SEARCH_MIN_LENGTH dígitos —el mismo mínimo que
 * nombre y apellido—. Los separadores se ignoran: "32.401.118" → "32401118".
 */
export function clockDniSearchDigits(search: string): string | null {
  const trimmed = search.trim();
  if (!/^[\d.\s-]+$/.test(trimmed)) return null;
  const digits = trimmed.replace(/\D/g, "");
  return digits.length >= CLOCK_SEARCH_MIN_LENGTH ? digits : null;
}

const CLOCK_SEARCH_LIMIT = 12;

function employeeSearchWhere(search?: string): Prisma.EmployeeWhereInput {
  const trimmed = search?.trim();
  if (!trimmed) return {};
  return {
    OR: [
      { legajo: { contains: trimmed, mode: "insensitive" } },
      { legajoFinnegans: { contains: trimmed, mode: "insensitive" } },
      { cuil: { contains: trimmed, mode: "insensitive" } },
      { dni: { contains: trimmed, mode: "insensitive" } },
      { firstName: { contains: trimmed, mode: "insensitive" } },
      { lastName: { contains: trimmed, mode: "insensitive" } },
    ],
  };
}

function buildWhere(query: ListTimeEntriesQuery, employeeAccessWhere: Prisma.EmployeeWhereInput): Prisma.TimeEntryWhereInput {
  return {
    employee: {
      AND: [
        employeeAccessWhere,
        {
          ...(query.costCenterId ? { costCenterId: query.costCenterId } : {}),
          ...employeeSearchWhere(query.search),
        },
      ],
    },
    ...(query.employeeId ? { employeeId: query.employeeId } : {}),
    ...(query.hourConceptId ? { hourConceptId: query.hourConceptId } : {}),
    ...(query.status ? { status: query.status } : {}),
    ...(query.period ? { period: query.period } : {}),
    ...(query.from || query.to
      ? {
          date: {
            ...(query.from ? { gte: query.from } : {}),
            ...(query.to ? { lte: query.to } : {}),
          },
        }
      : {}),
  };
}

function buildReviewByEmployeeWhere(query: ListTimeEntriesQuery, employeeAccessWhere: Prisma.EmployeeWhereInput): Prisma.EmployeeWhereInput {
  return {
    AND: [
      employeeAccessWhere,
      {
        ...(query.costCenterId ? { costCenterId: query.costCenterId } : {}),
        ...employeeSearchWhere(query.search),
        timeEntries: {
          some: {
            ...(query.status ? { status: query.status } : {}),
            ...(query.period ? { period: query.period } : {}),
          },
        },
      },
    ],
  };
}

// Etapa 14G.7: `prisma.$transaction(async (tx) => {...})` (forma
// interactiva) -> queries planas sobre el cliente `prisma` global. Mismo
// antipatrón ya corregido 5 veces en esta serie (14C.2/14G.2/14G.3/14G.5/
// 14G.6), documentado 2 veces sin corregir (14G.1 §15, 14G.5 §14): una
// transacción interactiva usa una única conexión, así que el `Promise.all`
// de `tx.*` de acá adentro no lograba concurrencia real (mismo hallazgo que
// `findPeriodEmployees` tenía antes de 14C.2). Las 4 lecturas (employee
// findMany+count, luego timeEntry+hourConceptBreakdown) son de sólo lectura
// e independientes entre sí dentro de cada etapa — sin necesidad de una foto
// transaccional consistente para una lista operativa que se refresca sola.
// Mismos `where`/`select`/`orderBy`/`skip`/`take` exactos, misma lógica de
// agregación en memoria (sin cambios).
async function findManyByEmployeeGrouped(query: ListTimeEntriesQuery, employeeAccessWhere: Prisma.EmployeeWhereInput) {
  const employeeWhere = buildReviewByEmployeeWhere(query, employeeAccessWhere);
  const skip = (query.page - 1) * query.take;

  const [employees, total] = await Promise.all([
    prisma.employee.findMany({
      where: employeeWhere,
      select: periodEmployeeSelect,
      orderBy: resolveOrderBy({ sortBy: isEmployeeRowSortKey(query.sortBy) ? query.sortBy : undefined, sortOrder: query.sortOrder }, employeeRowOrderBy, employeeRowDefaultOrderBy, { id: "asc" }),
      skip,
      take: query.take,
    }),
    prisma.employee.count({ where: employeeWhere }),
  ]);

  const employeeIds = employees.map((employee) => employee.id);
  // Francos (docs/decisions/EMPLOYEE_DAY_OFF.md §7): sin período, todos los
  // activos de las personas de esta página (acotado por `take`).
  const dayOffRange = query.period ? periodRange(query.period) : null;
  const [entries, breakdowns, dayOffs] = employeeIds.length
    ? await Promise.all([
        prisma.timeEntry.findMany({
          where: {
            employeeId: { in: employeeIds },
            ...(query.status ? { status: query.status } : {}),
            ...(query.period ? { period: query.period } : {}),
            // Horas base (NORMAL_BASE) — los conceptos viven en
            // HourConceptBreakdown y se contabilizan aparte (abajo).
            hourConcept: { systemRole: "NORMAL_BASE" },
          },
          select: {
            ...accountingBaseEntrySelect,
            timeSegment: {
              select: {
                specialHourRuleApplications: {
                  where: { isWinner: true },
                  select: { wasConflicting: true, doubleHourRule: { select: { name: true } } },
                },
              },
            },
          },
        }),
        query.period
          ? prisma.hourConceptBreakdown.findMany({
              where: { employeeId: { in: employeeIds }, period: query.period, status: countedBreakdownStatusWhere },
              select: accountingBreakdownSelect,
            })
          : Promise.resolve([]),
        loadDayOffAccounting({ employeeIds, ...(dayOffRange ? { from: dayOffRange.start, to: dayOffRange.end } : {}) }),
      ])
    : [[], [], undefined];

  // docs/decisions/WORKED_TIME_ACCOUNTING_MODEL.md: total trabajado = base +
  // conceptos adicionales (nunca + dentro de la jornada); la equivalencia
  // para liquidación sale de las categorías ya sin duplicar. Mismos filtros
  // de estado que antes (TimeEntry según query.status, desgloses sin
  // RECHAZADO).
  const accountingByEmployee = accountEmployeePeriods(entries.map(toAccountingBaseEntry), breakdowns.map(toAccountingBreakdown), dayOffs);
  const ruleNamesByEmployee = new Map<string, Set<string>>();
  const conflictByEmployee = new Set<string>();
  for (const entry of entries) {
    if (Number(entry.appliedMultiplier ?? 1) <= 1) continue;
    const ruleNames = ruleNamesByEmployee.get(entry.employeeId) || new Set<string>();
    for (const application of entry.timeSegment?.specialHourRuleApplications ?? []) {
      ruleNames.add(application.doubleHourRule.name);
      if (application.wasConflicting) conflictByEmployee.add(entry.employeeId);
    }
    ruleNamesByEmployee.set(entry.employeeId, ruleNames);
  }

  const items = employees.map((employee) => {
    const { days: _days, ...accounting } = accountingByEmployee.get(employee.id) ?? emptyPeriodAccounting();
    return {
      employee,
      summary: {
        status: query.status || ApprovalStatus.EN_REVISION,
        accounting,
        specialHourRuleNames: Array.from(ruleNamesByEmployee.get(employee.id) || []),
        specialHourConflict: conflictByEmployee.has(employee.id),
      },
    };
  });

  return [items, total] as const;
}

function buildPeriodEmployeeWhere(query: TimeEntriesPeriodEmployeesQuery, employeeAccessWhere: Prisma.EmployeeWhereInput): Prisma.EmployeeWhereInput {
  return {
    AND: [
      employeeAccessWhere,
      {
        status: EmployeeStatus.ACTIVO,
        ...(query.costCenterId ? { costCenterId: query.costCenterId } : {}),
        ...employeeSearchWhere(query.search),
      },
    ],
  };
}

/** Estados de jornada que cuentan como incidencia en el resumen del período. */
const INCIDENT_SHIFT_STATUSES = ["FALTA_SALIDA", "FALTA_INGRESO", "OBSERVADO", "INVALIDO"] as const satisfies readonly WorkShiftStatus[];

function resolvePeriodStatus(statuses: string[]) {
  return statusPriority.find((status) => statuses.includes(status)) || "PENDIENTE";
}

// Marca de novedad de un día en la grilla: un solo chip aunque lo cubran
// varias. Color y tipo sólo si todas coinciden; si difieren, null (el cliente
// usa su estilo neutro), nunca uno elegido por el orden de la consulta.
function dayNoveltyMark(novelties: Array<{ noveltyType: { id: string; name: string; uiColor: string } }>) {
  const shared = <T>(values: T[]) => (values.every((value) => value === values[0]) ? values[0]! : null);
  return {
    label: novelties.map((novelty) => novelty.noveltyType.name).join(", "),
    uiColor: shared(novelties.map((novelty) => novelty.noveltyType.uiColor)),
    // Con un solo tipo, el cliente resuelve un color histórico inválido igual
    // que el catálogo (fallback determinístico por id del tipo).
    noveltyTypeId: shared(novelties.map((novelty) => novelty.noveltyType.id)),
  };
}

// D-5 (ORG_LOCATION_REORGANIZATION.md §18.1): texto de negocio para jornadas
// cuyas horas caen en un período protegido.
const CLOSED_PERIOD_SHIFT_NOTE = "Período enviado o aprobado: la fichada se registró pero sus horas no se cargaron automáticamente. Requiere corrección explícita de RRHH.";

/**
 * Una sola fila por persona, fecha y concepto. Si la existente la fijó el
 * fichador, la vía para reemplazar ese valor es corregir esa carga (RRHH con
 * motivo), nunca una segunda carga (MANUAL_HOURS_VS_CLOCK_PUNCH.md, caso 3).
 */
export function duplicateTimeEntryError(existingSource: WorkShiftSource | null) {
  if (isAutomaticTimeEntrySource(existingSource)) {
    return new AppError(
      "Esa fecha ya tiene horas registradas por el fichador. Para reemplazarlas, corregí esa carga desde el detalle del día.",
      409,
      "TIME_ENTRY_CLOCK_HOURS_EXIST",
    );
  }
  return new AppError("Time entry already exists for this employee, date and hour concept", 409, "TIME_ENTRY_DUPLICATED");
}

/** Texto de Horas Especiales que acompaña a la carga generada por una fichada. */
export function specialHoursRulesNote(matchedRules: Array<{ name: string }>, multiplier: number, minutes: number) {
  if (!matchedRules.length) return "";
  const workedHours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  const workedDuration = workedHours > 0
    ? `${workedHours} h${remainingMinutes > 0 ? ` ${remainingMinutes} min` : ""}`
    : `${remainingMinutes} min`;
  return ` Reglas aplicadas: ${matchedRules.map((rule) => rule.name).join(", ")}. Multiplicador x${multiplier} · ${workedDuration} trabajadas.`;
}

/**
 * Lo que una jornada del fichador escribe en la fila de Horas base de una
 * fecha. Lo usan la salida (closeOpenWorkShift) y "Usar horas fichadas"
 * (MANUAL_HOURS_VS_CLOCK_PUNCH.md), así ambas dejan exactamente la misma fila.
 */
export type ClockNormalEntryTarget = {
  employeeId: string;
  normalHourConceptId: string;
  workShiftId: string;
  source: WorkShiftSource;
  date: Date;
  minutes: number;
  // null sólo al resolver una carga manual en la fecha operativa sin tramos
  // de esa jornada (la fila queda en 0 h, vinculada a la jornada).
  lastSegment: { id: string; startAt: Date; endAt: Date } | null;
  multiplier: number;
  rulesNote: string;
};

export function clockNormalEntryCreateData(target: ClockNormalEntryTarget) {
  return {
    employeeId: target.employeeId,
    hourConceptId: target.normalHourConceptId,
    workShiftId: target.workShiftId,
    timeSegmentId: target.lastSegment?.id ?? null,
    date: target.date,
    period: periodFromCalendarDate(target.date),
    day: dayOfMonthFromCalendarDate(target.date),
    hours: target.minutes / 60,
    totalMinutes: target.minutes,
    actualMinutes: target.minutes,
    appliedMultiplier: target.multiplier,
    status: "APROBADO" as const,
    segmentStartAt: target.lastSegment?.startAt ?? null,
    segmentEndAt: target.lastSegment?.endAt ?? null,
    source: target.source,
    observation: `${FICHADA_ORIGIN_NOTE}${target.rulesNote}`,
    // MANUAL_BREAKDOWN_PRECEDENCE.md: composición conocida (jornadas acumuladas).
    accumulationTrackedAt: new Date(),
  };
}

type BaseMinutesForAccumulation = {
  totalMinutes: number;
  actualMinutes: number | null;
  manualCorrection?: object | null;
};

function currentBaseMinutes(existing: BaseMinutesForAccumulation) {
  // El total de una fila corregida incluye el corte y lo acumulado después.
  // Sin corte, actualMinutes conserva la reparación de filas infladas de 8F.
  return existing.manualCorrection ? existing.totalMinutes : existing.actualMinutes ?? existing.totalMinutes;
}

/**
 * MERGE: otra jornada fichada del mismo día suma sus minutos a la fila
 * automática existente. REPLACE: "Usar horas fichadas" reemplaza el valor que
 * había fijado una persona (la carga anterior queda en la observación y en la
 * auditoría).
 */
export function clockNormalEntryUpdateData(existing: BaseMinutesForAccumulation & { observation: string | null }, target: ClockNormalEntryTarget, mode: "MERGE" | "REPLACE", replacementNote = "") {
  const nextRealMinutes = (mode === "MERGE" ? currentBaseMinutes(existing) : 0) + target.minutes;
  const currentObservation = existing.observation ? `${existing.observation}\n` : "";
  return {
    workShiftId: target.workShiftId,
    timeSegmentId: target.lastSegment?.id ?? null,
    hours: nextRealMinutes / 60,
    totalMinutes: nextRealMinutes,
    actualMinutes: nextRealMinutes,
    appliedMultiplier: target.multiplier,
    source: target.source,
    segmentStartAt: target.lastSegment?.startAt ?? null,
    segmentEndAt: target.lastSegment?.endAt ?? null,
    observation: `${currentObservation}${replacementNote}${FICHADA_ORIGIN_NOTE}${target.rulesNote}`,
    status: "APROBADO" as const,
    accumulationTrackedAt: new Date(),
  };
}

export const timeEntriesRepository = {
  // F7: chequeo previo (sin lock) del cooldown, antes de guardar la foto. La
  // decisión con autoridad la toma guardClockPunchCooldown dentro de la
  // transacción de escritura. Usa el índice (employeeId, timestamp).
  findLatestClockPunchSince(employeeId: string, windowStart: Date) {
    return prisma.attendancePunch.findFirst({
      where: cooldownRelevantPunchWhere(employeeId, windowStart),
      orderBy: { timestamp: "desc" },
      select: { timestamp: true },
    });
  },

  createClockPunchAttempt(input: { requestId: string; employeeId: string; deviceId: string; punchType: "INGRESO" | "SALIDA"; requestHash: string }) {
    // R4.9C.2 O2: `startedAt` con el reloj de la aplicación, el mismo de la
    // fichada, del TTL (service y expireClockPunchAttempts) y del detector de
    // falta de ingreso, que ubica el intento en curso en su obligación.
    return prisma.clockPunchAttempt.create({ data: { ...input, startedAt: new Date() } });
  },

  findClockPunchAttempt(requestId: string) {
    return prisma.clockPunchAttempt.findUnique({ where: { requestId } });
  },

  // F11.1: el intento pasa a COMPLETED DENTRO de la transacción de la fichada
  // (`db` es esa transacción; ver ClockPunchTransactionWriter) y sólo desde
  // PROCESSING, con su mismo dispositivo, empleado y tipo. Si no coincide,
  // lanza y la fichada se revierte.
  async completeClockPunchAttempt(key: ClockPunchAttemptKey, response: Prisma.InputJsonValue, db: PrismaTransactionClient) {
    const { count } = await db.clockPunchAttempt.updateMany({
      where: { ...key, status: "PROCESSING" },
      data: { status: "COMPLETED", response, completedAt: new Date(), errorCode: null, errorMessage: null, httpStatus: 200 },
    });
    if (count !== 1) throw new ClockPunchAttemptNotProcessing(key.requestId);
  },

  // F7.1: `retryAfterSeconds` (público, si el error lo traía) queda en
  // `response` para reproducir el mismo error en el reintento (clockAttemptErrorMeta.ts).
  // F11.1: sólo un intento PROCESSING pasa a FAILED. Un COMPLETED (fichada ya
  // confirmada en su transacción) nunca se pisa. Devuelve el intento tal como
  // quedó, para que el llamador sepa si la fichada se confirmó.
  async failClockPunchAttempt(requestId: string, error: { code: string; message: string; httpStatus: number; retryAfterSeconds?: number; clockGuidance?: ClockGuidance }) {
    const response = failedAttemptResponse(error);
    await prisma.clockPunchAttempt.updateMany({
      where: { requestId, status: "PROCESSING" },
      data: { status: "FAILED", errorCode: error.code, errorMessage: error.message, httpStatus: error.httpStatus, completedAt: new Date(), ...(response ? { response } : {}) },
    });
    return prisma.clockPunchAttempt.findUnique({ where: { requestId } });
  },

  expireClockPunchAttempts(processingBefore: Date) {
    return prisma.clockPunchAttempt.updateMany({
      where: { status: "PROCESSING", startedAt: { lt: processingBefore } },
      data: {
        status: "FAILED",
        errorCode: "CLOCK_ATTEMPT_TIMEOUT",
        errorMessage: "La fichada excedió el tiempo máximo de procesamiento.",
        httpStatus: 503,
        completedAt: new Date(),
      },
    });
  },

  deleteClockPunchAttempts(completedBefore: Date) {
    return prisma.clockPunchAttempt.deleteMany({
      where: { status: { in: ["COMPLETED", "FAILED"] }, completedAt: { lt: completedBefore } },
    });
  },

  // Etapa 14G.7: `prisma.$transaction([...])` (forma array) -> `Promise.all([...])`
  // sobre el cliente `prisma` global. Mismo antipatrón que
  // `findManyByEmployeeGrouped` de arriba, encontrado en el mismo repositorio
  // durante el mismo diagnóstico -- gobierna el mismo endpoint (`GET
  // /time-entries`) del que depende la vista "Por registro" de la Bandeja de
  // revisión (`view=flat`, el default). Las 2 queries son de sólo lectura e
  // independientes (un listado + su count total), sin necesidad de una foto
  // transaccional consistente entre sí. Mismos `where`/`include`/`orderBy`/
  // `skip`/`take` exactos.
  findMany(query: ListTimeEntriesQuery, employeeAccessWhere: Prisma.EmployeeWhereInput) {
    if (query.view === "byEmployee") return findManyByEmployeeGrouped(query, employeeAccessWhere);
    const where = buildWhere(query, employeeAccessWhere);
    const skip = (query.page - 1) * query.take;
    return Promise.all([
      prisma.timeEntry.findMany({
        where,
        include: timeEntryInclude,
        orderBy: resolveOrderBy(query, timeEntryListOrderBy, [{ date: "desc" }, { employee: { lastName: "asc" } }], { id: "asc" }),
        skip,
        take: query.take,
      }),
      prisma.timeEntry.count({ where }),
    ]);
  },

  // Etapa 14C.2: `$transaction([...])` -> `Promise.all([...])`. Mismo criterio
  // que `findPeriodEmployees` y que `employees.summary()` (Etapa 14C.1): 5
  // conteos/agregados independientes de sólo lectura para tarjetas de
  // resumen, sin necesidad de una foto transaccional consistente entre sí —
  // la forma-array de `$transaction` los ejecutaba secuencialmente sobre una
  // única conexión.
  async summary(period: string, employeeAccessWhere: Prisma.EmployeeWhereInput) {
    const countableStatuses = [ApprovalStatus.APROBADO, ApprovalStatus.EN_REVISION];
    const [activeEmployees, employeesWithEntries, pendingEmployees, hoursResult, additiveResult, dayOffUncounted, noveltyCoveredMinutes] = await Promise.all([
      prisma.employee.count({
        where: { ...employeeAccessWhere, status: EmployeeStatus.ACTIVO },
      }),
      prisma.employee.count({
        where: {
          ...employeeAccessWhere,
          status: EmployeeStatus.ACTIVO,
          timeEntries: {
            some: {
              period,
              status: { in: countableStatuses },
            },
          },
        },
      }),
      prisma.employee.count({
        where: {
          ...employeeAccessWhere,
          status: EmployeeStatus.ACTIVO,
          timeEntries: {
            none: {
              period,
              status: { in: countableStatuses },
            },
          },
        },
      }),
      prisma.timeEntry.aggregate({
        where: {
          period,
          employee: employeeAccessWhere,
          status: { in: countableStatuses },
          // Horas base (NORMAL_BASE). Los conceptos se suman abajo sólo si
          // son ADDITIVE_TO_WORKED_TOTAL (docs/decisions/WORKED_TIME_ACCOUNTING_MODEL.md).
          hourConcept: { systemRole: "NORMAL_BASE" },
        },
        _sum: { hours: true },
      }),
      // Precedencia manual incluida (MANUAL_BREAKDOWN_PRECEDENCE.md).
      periodEffectiveAdditiveMinutes(period, employeeAccessWhere),
      // Horas automáticas de jornadas en franco (EMPLOYEE_DAY_OFF.md §7).
      periodDayOffUncountedMinutes(period, employeeAccessWhere),
      // Cobertura de novedades que cuenta (NOVELTY_COVERAGE_ENGINE.md §12):
      // 1 consulta si no hay ninguna.
      periodNoveltyCoveredMinutes(period, employeeAccessWhere),
    ]);

    // Total trabajado = base + adicionales (nunca + conceptos dentro de la
    // jornada) — mismo criterio que accountDay, sin re-leer día por día —
    // menos lo que un franco deja sin computar.
    const countableHours = totalWorkedHours(
      Number(hoursResult._sum.hours?.toString() || 0) - dayOffUncounted.baseMinutes / 60,
      additiveResult - dayOffUncounted.additiveMinutes,
    );

    return {
      activeEmployees,
      employeesWithEntries,
      // Personas activas sin horas computables en el período (seguimiento
      // operativo de carga, no un estado de aprobación).
      pendingEmployees,
      // "Total trabajado": sólo trabajo real (sin cambios). La cobertura de
      // novedades va aparte y el total computable la suma (aditivo).
      countableHours,
      coveredHours: noveltyCoveredMinutes / 60,
      computableHours: countableHours + noveltyCoveredMinutes / 60,
      coverage: activeEmployees ? Math.round((employeesWithEntries / activeEmployees) * 100) : 0,
    };
  },

  // Etapa 14G.2: mismo criterio que `findPeriodEmployees` (14C.2, ver
  // comentario abajo) — estos 3 counts son de sólo lectura e independientes
  // entre sí, así que envolverlos en `prisma.$transaction([...])` (array-
  // form) sólo fuerza que corran uno detrás del otro sobre una única
  // conexión, sin ninguna ganancia de atomicidad real (nadie necesita ver
  // los 3 counts como una foto consistente de un mismo instante — es un
  // contador de "para hacer hoy", se refresca solo en el próximo request).
  // Medido en 6246ms en el journey real (ver
  // docs/decisions/WORKFORCE_MANAGEMENT_HOME_SUMMARY_PERFORMANCE_14G2.md).
  async homeCounts(period: string, employeeAccessWhere: Prisma.EmployeeWhereInput) {
    const [sinCargar, devueltos, enRevision] = await Promise.all([
      prisma.employee.count({
        where: {
          ...employeeAccessWhere,
          status: EmployeeStatus.ACTIVO,
          timeEntries: { none: { period } },
        },
      }),
      prisma.timeEntry.count({
        where: { period, employee: employeeAccessWhere, status: ApprovalStatus.DEVUELTO },
      }),
      prisma.timeEntry.count({
        where: { period, employee: employeeAccessWhere, status: ApprovalStatus.EN_REVISION },
      }),
    ]);

    return { sinCargar, devueltos, enRevision };
  },

  pendingNoveltiesCount(employeeAccessWhere: Prisma.EmployeeWhereInput) {
    return prisma.novelty.count({
      where: {
        employee: employeeAccessWhere,
        status: { in: [ApprovalStatus.PENDIENTE, ApprovalStatus.EN_REVISION] },
      },
    });
  },

  // Etapa 14G.2: mismo criterio que `homeCounts` arriba — 3 counts de sólo
  // lectura e independientes, sin necesidad de atomicidad transaccional.
  async attendanceObservedCount(input: { startAt: Date; endAt: Date; employeeAccessWhere: Prisma.EmployeeWhereInput }) {
    const operationalDate = argentinaCalendarDate(argentinaDateKey(input.startAt));
    const [observedShifts, observedPunches, inactivityIncidents] = await Promise.all([
      prisma.workShift.count({
        where: {
          employee: input.employeeAccessWhere,
          startAt: { lt: input.endAt },
          OR: [{ endAt: null }, { endAt: { gte: input.startAt } }],
          status: { in: [WorkShiftStatus.OBSERVADO, WorkShiftStatus.FALTA_SALIDA, WorkShiftStatus.FALTA_INGRESO, WorkShiftStatus.INVALIDO] },
          reviewStatus: "PENDIENTE",
        },
      }),
      prisma.attendancePunch.count({
        where: {
          employee: input.employeeAccessWhere,
          status: "OBSERVADA",
          reviewStatus: "PENDIENTE",
          startWorkShifts: { none: {} },
          endWorkShifts: { none: {} },
          timestamp: { gte: input.startAt, lt: input.endAt },
        },
      }),
      prisma.attendanceInactivityIncident.count({
        where: { employee: input.employeeAccessWhere, operationalDate, status: "PENDIENTE" },
      }),
    ]);

    return observedShifts + observedPunches + inactivityIncidents;
  },

  // Etapa 14C.2: antes, las 5 queries de abajo corrían dentro de un único
  // `prisma.$transaction(async (tx) => {...}, { timeout: 15_000 })`. Al ser
  // read-only (sin ningún create/update/delete), no necesitan atomicidad de
  // escritura — pero una transacción interactiva usa una única conexión, así
  // que el `Promise.all` de `tx.*` no lograba concurrencia real (el driver
  // serializa los round-trips sobre esa conexión). Medido en 6447ms en el
  // journey real (ver docs/decisions/TIME_ENTRIES_PERFORMANCE_14C2.md).
  // Sacar el `$transaction` y usar el cliente `prisma` global (pool de
  // conexiones) para los mismos dos `Promise.all` sí da concurrencia real —
  // mismo patrón ya aplicado en `employees.summary()` (Etapa 14C.1) y en
  // `dashboard.service.ts`. El pequeño riesgo de consistencia entre-queries
  // (aceptado con el mismo criterio que esos dos casos) es irrelevante para
  // una grilla operativa ya cacheada 20s.
  async findPeriodEmployees(query: TimeEntriesPeriodEmployeesQuery, employeeAccessWhere: Prisma.EmployeeWhereInput) {
    const where = buildPeriodEmployeeWhere(query, employeeAccessWhere);
    const skip = (query.page - 1) * query.take;
    const { start, end } = periodRange(query.period);

    const [employees, total] = await Promise.all([
      prisma.employee.findMany({
        where,
        select: periodEmployeeSelect,
        orderBy: resolveOrderBy(query, employeeRowOrderBy, employeeRowDefaultOrderBy, { id: "asc" }),
        skip,
        take: query.take,
      }),
      prisma.employee.count({ where }),
    ]);

    const employeeIds = employees.map((employee) => employee.id);
    const [entries, breakdowns, novelties, dayOffs, coverage, incidentShifts, rotationRestKeys] = await Promise.all([
      employeeIds.length
        ? prisma.timeEntry.findMany({
            where: {
              period: query.period,
              employeeId: { in: employeeIds },
            },
            select: {
              ...accountingBaseEntrySelect,
              status: true,
              hourConcept: { select: { systemRole: true } },
              workShift: { select: { status: true } },
              // Etapa 11A: nombre de la/las regla(s) ganadora(s) para el
              // indicador de la grilla — sólo existe para entradas del
              // fichador (timeSegmentId no nulo); una carga manual queda
              // con appliedMultiplier correcto pero sin este detalle (ver
              // docs/decisions/HOURS_GRID_REVIEW_SPECIAL_HOURS_AUDIT_11A.md).
              timeSegment: {
                select: {
                  specialHourRuleApplications: {
                    where: { isWinner: true },
                    select: { wasConflicting: true, doubleHourRule: { select: { name: true } } },
                  },
                },
              },
            },
          })
        : Promise.resolve([]),
      // Conceptos (MANUAL o AUTOMATIC, sin RECHAZADO — criterio vigente
      // desde 6M). Si suman o no al total lo decide workTreatment dentro de
      // workedTimeAccounting, no este repositorio.
      employeeIds.length
        ? prisma.hourConceptBreakdown.findMany({
            where: {
              period: query.period,
              employeeId: { in: employeeIds },
              status: countedBreakdownStatusWhere,
            },
            select: accountingBreakdownSelect,
          })
        : Promise.resolve([]),
      employeeIds.length
        ? prisma.novelty.findMany({
            where: {
              employeeId: { in: employeeIds },
              status: { not: "RECHAZADO" },
              // toDate nulo es un único día (NOVELTY_COVERAGE_ENGINE.md §6.3).
              ...noveltyOverlapsRangeWhere(start, end),
            },
            select: {
              employeeId: true,
              fromDate: true,
              toDate: true,
              noveltyType: { select: { id: true, name: true, uiColor: true } },
            },
          })
        : Promise.resolve([]),
      // Francos (docs/decisions/EMPLOYEE_DAY_OFF.md §7): 1 consulta si no hay ninguno.
      loadDayOffAccounting({ employeeIds, from: start, to: end }),
      // Cobertura de novedades (NOVELTY_COVERAGE_ENGINE.md §12): 1 consulta
      // para toda la página, por (employeeId, period).
      loadNoveltyCoverageForAccounting({ period: query.period, employeeIds }),
      // Jornadas con incidencia que empezaron en el período (día Argentina) y
      // que no tienen NINGUNA TimeEntry vinculada, en ningún período. Una
      // jornada FALTA_SALIDA puede no tener fila propia: el vencimiento y el
      // rollover no crean la fila de 0 h si la fecha de inicio ya tenía Horas
      // base (MANUAL_HOURS_VS_CLOCK_PUNCH.md, revisión del fix I1). Una jornada
      // con filas (aunque estén en otro mes) ya se cuenta por esas filas, en su
      // período: contarla acá también la sumaría en dos meses. No cambian horas
      // ni observaciones. 1 consulta por página.
      employeeIds.length
        ? prisma.workShift.findMany({
            where: {
              employeeId: { in: employeeIds },
              status: { in: [...INCIDENT_SHIFT_STATUSES] },
              timeEntries: { none: {} },
              startAt: { gte: argentinaDayRange(calendarDateKey(start)).startAt, lt: argentinaDayRange(calendarDateKey(end)).startAt },
            },
            select: { id: true, employeeId: true },
          })
        : Promise.resolve([]),
      // Francos de rotación: sólo marca en la grilla (sus horas computan).
      loadRotationRestDayKeys({ employeeIds, fromKey: calendarDateKey(start), toKey: previousCalendarDateKey(calendarDateKey(end)) }),
    ]);

    // docs/decisions/WORKED_TIME_ACCOUNTING_MODEL.md: Horas base = TimeEntry
    // NORMAL_BASE APROBADO/EN_REVISION (criterio vigente desde 6M; un
    // TimeEntry no-Normal legacy previo a 6L queda fuera). Todo lo demás
    // (residual, total, equivalencia) lo deriva workedTimeAccounting.
    const isCountedBase = (entry: (typeof entries)[number]) =>
      entry.hourConcept.systemRole === "NORMAL_BASE"
      && (entry.status === ApprovalStatus.APROBADO || entry.status === ApprovalStatus.EN_REVISION);
    const countedBaseEntries = entries.filter(isCountedBase);
    const accountingByEmployee = accountEmployeePeriods(countedBaseEntries.map(toAccountingBaseEntry), breakdowns.map(toAccountingBreakdown), dayOffs, coverage.coverages);
    const dayOffsByEmployeeDay = new Map(dayOffMarksWithin(dayOffs, rotationRestKeys, start, end).map((item) => [`${item.employeeId}:${Number(item.dateKey.slice(8, 10))}`, item]));

    const metaByEmployee = new Map<string, { incidents: number; statuses: string[] }>();
    // Nombre de la/las regla(s) ganadora(s) por día (sólo fichador: una carga
    // manual tiene appliedMultiplier pero no TimeSegment) — sólo para el
    // indicador de la grilla, nunca para calcular.
    const rulesByEmployeeDay = new Map<string, Map<number, { names: string[]; conflict: boolean }>>();
    for (const entry of entries) {
      const meta = metaByEmployee.get(entry.employeeId) || { incidents: 0, statuses: [] };
      if (entry.workShift && (INCIDENT_SHIFT_STATUSES as readonly string[]).includes(entry.workShift.status)) meta.incidents += 1;
      meta.statuses.push(entry.status);
      metaByEmployee.set(entry.employeeId, meta);
      if (!isCountedBase(entry) || Number(entry.appliedMultiplier ?? 1) <= 1) continue;
      const dayMap = rulesByEmployeeDay.get(entry.employeeId) || new Map<number, { names: string[]; conflict: boolean }>();
      const dayRules = dayMap.get(entry.day) || { names: [], conflict: false };
      for (const application of entry.timeSegment?.specialHourRuleApplications ?? []) {
        if (!dayRules.names.includes(application.doubleHourRule.name)) dayRules.names.push(application.doubleHourRule.name);
        if (application.wasConflicting) dayRules.conflict = true;
      }
      dayMap.set(entry.day, dayRules);
      rulesByEmployeeDay.set(entry.employeeId, dayMap);
    }

    // Incidencias sin ninguna fila (ver la consulta de arriba): se suman al
    // conteo por fila de siempre; las que tienen fila ya se contaron por ella.
    for (const shift of incidentShifts) {
      const meta = metaByEmployee.get(shift.employeeId) || { incidents: 0, statuses: [] };
      meta.incidents += 1;
      metaByEmployee.set(shift.employeeId, meta);
    }

    const noveltiesByEmployee = new Map<string, typeof novelties>();
    for (const novelty of novelties) {
      const list = noveltiesByEmployee.get(novelty.employeeId) || [];
      list.push(novelty);
      noveltiesByEmployee.set(novelty.employeeId, list);
    }
    const dayCount = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 0)).getUTCDate();

    return {
      items: employees.map((employee) => {
        const accounting = accountingByEmployee.get(employee.id) ?? emptyPeriodAccounting();
        const meta = metaByEmployee.get(employee.id);
        const dayRules = rulesByEmployeeDay.get(employee.id);
        const employeeNovelties = noveltiesByEmployee.get(employee.id) || [];
        // Por día: novedad, franco e indicador de Hora Especial. Las horas del
        // día viven en `accounting.days[day]` (una sola fuente, sin duplicarlas).
        const dailyBreakdown: Array<{
          day: number;
          novelty: ReturnType<typeof dayNoveltyMark> | null;
          // Franco ACTIVO (EMPLOYEE_DAY_OFF.md §15): `activityMinutes` es lo que
          // registró el fichador esa fecha operativa; lo que computa, la contabilidad.
          // `source`: MANUAL (histórico) o ROTATION (descanso; sus horas computan).
          dayOff: { source: "MANUAL" | "INDIVIDUAL" | "ROTATION"; notes: string | null; activityShifts: number; activityMinutes: number } | null;
          specialHourRuleNames: string[];
          specialHourConflict: boolean;
          // NOVELTY_COVERAGE_ENGINE.md §12 (aditivo): trabajo real, cobertura
          // que cuenta, total computable y cada novedad del día con su estado.
          // Las cifras salen de accounting.days[day].
          totalWorkedMinutes: number;
          noveltyCoveredMinutes: number;
          computableMinutes: number;
          novelties: NoveltyDayItemView[];
        }> = [];
        for (let day = 1; day <= dayCount; day++) {
          const dayDate = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), day));
          const coveringNovelties = employeeNovelties.filter((novelty) => noveltyCoversDay(novelty, dayDate));
          const dayOff = dayOffsByEmployeeDay.get(`${employee.id}:${day}`);
          const dayAccounting = accounting.days[String(day)];
          if (!dayAccounting && !coveringNovelties.length && !dayOff) continue;
          dailyBreakdown.push({
            day,
            novelty: coveringNovelties.length ? dayNoveltyMark(coveringNovelties) : null,
            dayOff: dayOff ? { source: dayOff.source, notes: dayOff.notes, activityShifts: dayOff.activityShifts, activityMinutes: dayOff.activityMinutes } : null,
            specialHourRuleNames: dayRules?.get(day)?.names ?? [],
            specialHourConflict: dayRules?.get(day)?.conflict ?? false,
            totalWorkedMinutes: dayAccounting?.totalWorkedMinutes ?? 0,
            noveltyCoveredMinutes: dayAccounting?.noveltyCoveredMinutes ?? 0,
            computableMinutes: dayAccounting?.computableMinutes ?? 0,
            novelties: noveltyDayItemsView(dayAccounting?.novelty.items ?? [], coverage.types),
          });
        }
        return {
          employee,
          summary: {
            incidents: meta?.incidents || 0,
            status: resolvePeriodStatus(meta?.statuses || []),
            accounting,
            dailyBreakdown,
          },
        };
      }),
      total,
    };
  },

  findForExport(query: TimeEntriesExportQuery, employeeAccessWhere: Prisma.EmployeeWhereInput) {
    return prisma.timeEntry.findMany({
      where: {
        employee: employeeAccessWhere,
        period: query.period,
        ...(query.employeeId ? { employeeId: query.employeeId } : {}),
        status: query.includeInReview ? { in: ["APROBADO", "EN_REVISION"] } : "APROBADO",
      },
      include: {
        employee: { include: exportEmployeeInclude },
        hourConcept: true,
        // Etapa 8F: appliedMultiplier ya viene por default (sin select
        // restrictivo acá), pero el nombre de la regla que lo generó sólo
        // sale de acá — es lo único que permite mostrar "equivalente
        // liquidable" y "regla aplicada" en el export sin volver a inflar
        // hours/totalMinutes (que desde esta etapa son siempre reales).
        // Etapa 11B: se agrega `where: { isWinner: true }` — antes faltaba
        // (a diferencia de findPeriodEmployees, que ya lo filtraba desde
        // 11A) y el export podía listar reglas que NO ganaron el conflicto
        // junto a la ganadora en "Reglas de horas especiales aplicadas".
        // `wasConflicting` se agrega para poder señalarlo en esa misma columna.
        timeSegment: {
          select: {
            specialHourRuleApplications: {
              where: { isWinner: true },
              select: { wasConflicting: true, doubleHourRule: { select: { name: true } } },
            },
          },
        },
      },
      orderBy: [{ employee: { lastName: "asc" } }, { employee: { firstName: "asc" } }, { date: "asc" }],
      take: 5000,
    });
  },

  // Etapa 15E.2 (docs/decisions/TIME_EXPORT_CLOSURE_GATE_15E2.md): estado de
  // MonthlyTimeClosure de cada empleado que va a aparecer en el export, para
  // exigir APROBADO antes de la exportación definitiva. employeeIds ya llega
  // scopeado (sale de findForExport, que ya aplicó employeeAccessWhere), así
  // que no repite el scope acá.
  findClosuresForExport(employeeIds: string[], period: string) {
    if (!employeeIds.length) return Promise.resolve([]);
    return prisma.monthlyTimeClosure.findMany({
      where: { employeeId: { in: employeeIds }, period },
      select: { employeeId: true, status: true },
    });
  },

  // Conceptos del período para el export (MANUAL o AUTOMATIC, sin
  // RECHAZADO — criterio vigente desde 6M). Se scopea por employeeAccessWhere
  // y no por los empleados de findForExport: una persona con sólo horas
  // adicionales (p. ej. Colectivo sin fichada ese mes) también trabajó y
  // debe exportarse (docs/decisions/WORKED_TIME_ACCOUNTING_MODEL.md).
  findBreakdownsForExport(query: TimeEntriesExportQuery, employeeAccessWhere: Prisma.EmployeeWhereInput) {
    return prisma.hourConceptBreakdown.findMany({
      where: {
        employee: employeeAccessWhere,
        period: query.period,
        ...(query.employeeId ? { employeeId: query.employeeId } : {}),
        status: countedBreakdownStatusWhere,
      },
      select: {
        ...accountingBreakdownSelect,
        status: true,
        hourConcept: { select: { workTreatment: true, name: true, code: true } },
      },
    });
  },

  // Datos de legajo de quienes sólo tienen conceptos en el período (sin
  // ningún TimeEntry exportable) — mismo include que findForExport.
  findEmployeesForExport(employeeIds: string[]) {
    if (!employeeIds.length) return Promise.resolve([]);
    return prisma.employee.findMany({ where: { id: { in: employeeIds } }, include: exportEmployeeInclude });
  },

  findById(id: string, employeeAccessWhere: Prisma.EmployeeWhereInput = {}) {
    return prisma.timeEntry.findFirst({
      where: { id, employee: employeeAccessWhere },
      include: timeEntryInclude,
    });
  },

  // Etapa 14I.4: mismo criterio que `homeCounts`/`attendanceObservedCount`
  // arriba — 2 lecturas independientes sin ninguna escritura, sin necesidad
  // de atomicidad transaccional (ver docs/decisions/
  // ATTENDANCE_SUMMARY_READONLY_TRANSACTION_14I4.md).
  async attendanceSummary(input: { startAt: Date; endAt: Date; employeeAccessWhere: Prisma.EmployeeWhereInput }) {
    const employeeSelect = {
      id: true,
      legajo: true,
      dni: true,
      firstName: true,
      lastName: true,
      status: true,
      position: { select: { id: true, name: true, code: true } },
    } satisfies Prisma.EmployeeSelect;

    const [workShifts, observedPunches] = await Promise.all([
      prisma.workShift.findMany({
        where: {
          employee: input.employeeAccessWhere,
          startAt: { lt: input.endAt },
          OR: [{ endAt: null }, { endAt: { gte: input.startAt } }],
        },
        select: {
          id: true,
          employeeId: true,
          source: true,
          status: true,
          startAt: true,
          endAt: true,
          totalMinutes: true,
          crossesMidnight: true,
          observation: true,
          reviewStatus: true,
          shiftTemplateId: true,
          scheduledStartAt: true,
          templateRulesSnapshot: true,
          shiftTemplate: {
            select: {
              id: true,
              code: true,
              name: true,
              startTime: true,
              endTime: true,
              crossesMidnight: true,
              entryToleranceBeforeMinutes: true,
              entryToleranceAfterMinutes: true,
              exitToleranceBeforeMinutes: true,
              exitToleranceAfterMinutes: true,
              minimumMinutesForCompliance: true,
              maximumInformativeMinutes: true,
              missingOutAlertAfterMinutes: true,
              absoluteOpenShiftLimitMinutes: true,
            },
          },
          employee: { select: employeeSelect },
          startPunch: {
            select: {
              id: true,
              timestamp: true,
              source: true,
              status: true,
              observation: true,
              photoStoragePath: true,
              photoFileId: true,
              thumbnailFileId: true,
              photoUrl: true,
              faceDetected: true,
              faceValidationStatus: true,
              faceDetectionScore: true,
              device: attendancePunchDevice,
            },
          },
          endPunch: {
            select: {
              id: true,
              timestamp: true,
              source: true,
              status: true,
              observation: true,
              photoStoragePath: true,
              photoFileId: true,
              thumbnailFileId: true,
              photoUrl: true,
              faceDetected: true,
              faceValidationStatus: true,
              faceDetectionScore: true,
              device: attendancePunchDevice,
            },
          },
          timeSegments: {
            select: attendanceTimeSegmentSelect,
            orderBy: { fromDateTime: "asc" },
          },
          timeEntries: {
            select: attendanceTimeEntrySelect,
            orderBy: { date: "asc" },
          },
        },
        orderBy: [{ status: "asc" }, { startAt: "desc" }],
      }),
      prisma.attendancePunch.findMany({
        where: {
          employee: input.employeeAccessWhere,
          status: "OBSERVADA",
          reviewStatus: "PENDIENTE",
          startWorkShifts: { none: {} },
          endWorkShifts: { none: {} },
          timestamp: { gte: input.startAt, lt: input.endAt },
        },
        select: {
          id: true,
          employeeId: true,
          type: true,
          timestamp: true,
          source: true,
          status: true,
          observation: true,
          photoStoragePath: true,
          photoFileId: true,
          thumbnailFileId: true,
          photoUrl: true,
          faceDetected: true,
          faceValidationStatus: true,
          faceDetectionScore: true,
          device: attendancePunchDevice,
          employee: { select: employeeSelect },
        },
        orderBy: { timestamp: "desc" },
      }),
    ]);

    return { workShifts, observedPunches };
  },

  async attendanceObservations(input: {
    startAt?: Date;
    endAt?: Date;
    before?: Date;
    search?: string;
    operationalDate?: Date;
    type: "ALL" | "SHIFT" | "PUNCH" | "INACTIVITY";
    reviewStatus: "PENDIENTE" | "RESUELTA" | "DESCARTADA" | "ALL";
    take: number;
    employeeAccessWhere: Prisma.EmployeeWhereInput;
  }) {
    const employeeWhere: Prisma.EmployeeWhereInput = {
      AND: [
        input.employeeAccessWhere,
        ...(input.search ? [{ OR: [
          { firstName: { contains: input.search, mode: "insensitive" as const } },
          { lastName: { contains: input.search, mode: "insensitive" as const } },
          { legajo: { contains: input.search, mode: "insensitive" as const } },
          { dni: { contains: input.search, mode: "insensitive" as const } },
          // A7: puesto actual (M2 retiró el sector anterior del legajo).
          { position: { name: { contains: input.search, mode: "insensitive" as const } } },
        ] }] : []),
      ],
    };
    const reviewWhere = input.reviewStatus === "ALL" ? {} : { reviewStatus: input.reviewStatus };
    const employeeSelect = {
      id: true, legajo: true, dni: true, firstName: true, lastName: true, status: true,
      position: { select: { id: true, name: true, code: true } },
    } satisfies Prisma.EmployeeSelect;
    const shiftTotalWhere: Prisma.WorkShiftWhereInput = {
      employee: employeeWhere,
      status: { in: ["OBSERVADO", "FALTA_SALIDA", "FALTA_INGRESO", "INVALIDO"] },
      ...reviewWhere,
      ...(input.startAt && input.endAt ? { startAt: { gte: input.startAt, lt: input.endAt } } : {}),
    };
    const shiftWhere: Prisma.WorkShiftWhereInput = {
      ...shiftTotalWhere,
      ...(input.before ? { startAt: { ...(input.startAt ? { gte: input.startAt } : {}), lt: input.before } } : {}),
    };
    const punchTotalWhere: Prisma.AttendancePunchWhereInput = {
      employee: employeeWhere,
      status: { in: ["OBSERVADA", "RECHAZADA"] },
      startWorkShifts: { none: {} },
      endWorkShifts: { none: {} },
      ...reviewWhere,
      ...(input.startAt && input.endAt ? { timestamp: { gte: input.startAt, lt: input.endAt } } : {}),
    };
    const punchWhere: Prisma.AttendancePunchWhereInput = {
      ...punchTotalWhere,
      ...(input.before ? { timestamp: { ...(input.startAt ? { gte: input.startAt } : {}), lt: input.before } } : {}),
    };
    const includeShifts = input.type !== "PUNCH";
    const includePunches = input.type !== "SHIFT" && input.type !== "INACTIVITY";
    const includeActualShifts = includeShifts && input.type !== "INACTIVITY";
    const includeInactivity = input.type === "ALL" || input.type === "INACTIVITY";
    const inactivityWhere: Prisma.AttendanceInactivityIncidentWhereInput = {
      employee: employeeWhere,
      ...(input.reviewStatus === "ALL" ? {} : { status: input.reviewStatus }),
      ...(input.operationalDate ? { operationalDate: input.operationalDate } : {}),
      ...(input.before ? { detectedAt: { lt: input.before } } : {}),
    };
    const inactivityTotalWhere = { ...inactivityWhere, ...(input.before ? { detectedAt: undefined } : {}) };
    // Etapa 14G.3: antes, las 6 queries de abajo corrían dentro de un
    // `prisma.$transaction([...])` (forma array) — mismo antipatrón ya
    // corregido en 14C.2/14G.2 (una transacción interactiva serializa cada
    // round-trip sobre una única conexión, sin ninguna ganancia real para 6
    // lecturas independientes). Medido en 4681ms en el journey real (ver
    // docs/decisions/WORKFORCE_MANAGEMENT_ATTENDANCE_OBSERVATIONS_PERFORMANCE_14G3.md).
    //
    // Además, cuando `type` filtra a una sola categoría, antes se seguían
    // disparando las 4 queries "dummy" (`where: { id: "__none__" }`) de las
    // categorías excluidas — sólo para mantener el mismo tipo/forma dentro
    // del array de la transacción. Cada una era un round-trip real a Neon
    // que siempre devolvía vacío/0. Ahora se saltean del todo cuando la
    // categoría no aplica (`Promise.resolve([]/0)` local, sin ir a la
    // base) — el resultado es idéntico (antes: dummy query → []/0; ahora:
    // []/0 sin ida y vuelta), pero con menos round-trips cuando `type` no
    // es "ALL".
    const findShifts = () => prisma.workShift.findMany({
      where: shiftWhere,
      include: {
        employee: { select: employeeSelect },
        startPunch: { include: { device: attendancePunchDevice } },
        endPunch: { include: { device: attendancePunchDevice } },
        timeSegments: { select: attendanceTimeSegmentSelect, orderBy: { fromDateTime: "asc" } },
        timeEntries: { select: attendanceTimeEntrySelect, orderBy: { date: "asc" } },
      },
      orderBy: [{ startAt: "desc" }, { id: "desc" }],
      take: input.take + 1,
    });
    const findPunches = () => prisma.attendancePunch.findMany({
      where: punchWhere,
      include: { employee: { select: employeeSelect }, device: attendancePunchDevice },
      orderBy: [{ timestamp: "desc" }, { id: "desc" }],
      take: input.take + 1,
    });
    const findInactivity = () => prisma.attendanceInactivityIncident.findMany({
      where: inactivityWhere,
      include: { employee: { select: employeeSelect } },
      orderBy: [{ detectedAt: "desc" }, { id: "desc" }],
      take: input.take + 1,
    });

    const [shifts, punches, inactivity, shiftTotal, punchTotal, inactivityTotal] = await Promise.all([
      includeActualShifts ? findShifts() : Promise.resolve([] as Awaited<ReturnType<typeof findShifts>>),
      includePunches ? findPunches() : Promise.resolve([] as Awaited<ReturnType<typeof findPunches>>),
      includeInactivity ? findInactivity() : Promise.resolve([] as Awaited<ReturnType<typeof findInactivity>>),
      includeActualShifts ? prisma.workShift.count({ where: shiftTotalWhere }) : Promise.resolve(0),
      includePunches ? prisma.attendancePunch.count({ where: punchTotalWhere }) : Promise.resolve(0),
      includeInactivity ? prisma.attendanceInactivityIncident.count({ where: inactivityTotalWhere }) : Promise.resolve(0),
    ]);
    const items = [
      ...shifts.map((shift) => ({ kind: "SHIFT" as const, occurredAt: shift.startAt, shift })),
      ...punches.map((punch) => ({ kind: "PUNCH" as const, occurredAt: punch.timestamp, punch })),
      ...inactivity.map((incident) => ({ kind: "INACTIVITY" as const, occurredAt: incident.detectedAt, incident })),
    ].sort((left, right) => right.occurredAt.getTime() - left.occurredAt.getTime()).slice(0, input.take);
    return {
      items,
      total: shiftTotal + punchTotal + inactivityTotal,
      hasMore: shifts.length + punches.length + inactivity.length > items.length,
      nextBefore: items.length ? items[items.length - 1]!.occurredAt : null,
    };
  },

  resolveAttendanceObservation(kind: "SHIFT" | "PUNCH" | "INACTIVITY", id: string, resolution: "RESUELTA" | "DESCARTADA", reason: string, userId: string, db: PrismaTransactionClient = prisma) {
    const data = { reviewStatus: resolution, reviewNote: reason, reviewedAt: new Date(), reviewedByUserId: userId };
    if (kind === "SHIFT") return db.workShift.update({ where: { id }, data });
    if (kind === "PUNCH") return db.attendancePunch.update({ where: { id }, data });
    return db.attendanceInactivityIncident.update({ where: { id }, data: { status: resolution, reviewNote: reason, reviewedAt: new Date(), reviewedByUserId: userId } });
  },

  findAttendanceObservation(kind: "SHIFT" | "PUNCH" | "INACTIVITY", id: string, employeeAccessWhere: Prisma.EmployeeWhereInput, db: PrismaTransactionClient = prisma) {
    if (kind === "SHIFT") return db.workShift.findFirst({ where: { id, employee: employeeAccessWhere } });
    if (kind === "PUNCH") return db.attendancePunch.findFirst({ where: { id, employee: employeeAccessWhere } });
    return db.attendanceInactivityIncident.findFirst({ where: { id, employee: employeeAccessWhere } });
  },

  findWorkShiftForAdmin(id: string, employeeAccessWhere: Prisma.EmployeeWhereInput) {
    return prisma.workShift.findFirst({
      where: { id, employee: employeeAccessWhere },
      include: {
        employee: { select: { id: true, legajo: true, dni: true, firstName: true, lastName: true, status: true } },
        timeEntries: { select: { id: true, status: true } },
      },
    });
  },

  findAttendancePunchEvidence(id: string, employeeAccessWhere: Prisma.EmployeeWhereInput) {
    return prisma.attendancePunch.findFirst({
      where: { id, employee: employeeAccessWhere },
      select: {
        id: true,
        employeeId: true,
        type: true,
        timestamp: true,
        source: true,
        photoUrl: true,
        photoStoragePath: true,
        photoFileId: true,
        thumbnailFileId: true,
        photoFile: {
          select: { id: true, storageProvider: true, storageKey: true, mimeType: true, driveWebViewLink: true, metadata: true },
        },
        employee: { select: { legajo: true, firstName: true, lastName: true } },
      },
    });
  },

  observeWorkShift(id: string, reason: string) {
    return prisma.workShift.update({
      where: { id },
      data: {
        status: "OBSERVADO",
        observation: reason,
      },
      include: { employee: { select: { id: true, legajo: true, firstName: true, lastName: true } } },
    });
  },

  markMissingOut(id: string, reason: string) {
    return prisma.workShift.update({
      where: { id },
      data: {
        status: "FALTA_SALIDA",
        observation: reason,
      },
      include: { employee: { select: { id: true, legajo: true, firstName: true, lastName: true } } },
    });
  },

  findEmployeeForShift(input: { employeeId?: string; dni?: string }, employeeAccessWhere: Prisma.EmployeeWhereInput) {
    return prisma.employee.findFirst({
      where: {
        AND: [
          employeeAccessWhere,
          input.employeeId ? { id: input.employeeId } : { dni: input.dni },
        ],
      },
      select: {
        id: true,
        legajo: true,
        dni: true,
        cuil: true,
        firstName: true,
        lastName: true,
        status: true,
      },
    });
  },

  // Fichador: nombre, apellido, "nombre apellido" (en cualquier orden) o DNI.
  // Nunca por legajo; sólo ACTIVO; máximo 12, por apellido y nombre.
  //
  // DNI: `Employee.dni` es texto libre (sin normalizar al guardar; puede estar
  // como "32.401.118"). Un término numérico se compara contra el DNI SIN
  // separadores, sin modificar el dato guardado, así "324", "32401" o
  // "32.401.118" encuentran "32.401.118" y "32401118" por igual. Prisma no
  // expresa `regexp_replace`, por eso esta rama es SQL parametrizado (los
  // dígitos van como parámetro; no pueden traer comodines de LIKE). Rendimiento:
  // `LIKE '%…%'` no usa índices B-tree, igual que el `contains` de nombre y
  // apellido; ambos recorren los ACTIVO (ver FICHADOR_STANDALONE_PWA_PLAN.md §32).
  async searchEmployeesForClock(search: string): Promise<Array<{ id: string; dni: string; firstName: string; lastName: string; status: EmployeeStatus }>> {
    const dniDigits = clockDniSearchDigits(search);
    if (dniDigits) {
      return prisma.$queryRaw<Array<{ id: string; dni: string; firstName: string; lastName: string; status: EmployeeStatus }>>(Prisma.sql`
        SELECT "id", "dni", "firstName", "lastName", "status"
        FROM "Employee"
        WHERE "status" = 'ACTIVO'::"EmployeeStatus"
          AND regexp_replace("dni", '[^0-9]', '', 'g') LIKE ${`%${dniDigits}%`}
        ORDER BY "lastName" ASC, "firstName" ASC
        LIMIT ${CLOCK_SEARCH_LIMIT}
      `);
    }
    const words = search.split(/\s+/).filter(Boolean);
    return prisma.employee.findMany({
      where: {
        status: "ACTIVO",
        OR: [
          { firstName: { contains: search, mode: "insensitive" } },
          { lastName: { contains: search, mode: "insensitive" } },
          ...(words.length >= 2
            ? [
                {
                  AND: words.map((word) => ({
                    OR: [
                      { firstName: { contains: word, mode: "insensitive" as const } },
                      { lastName: { contains: word, mode: "insensitive" as const } },
                    ],
                  })),
                },
              ]
            : []),
        ],
      },
      select: {
        id: true,
        dni: true,
        firstName: true,
        lastName: true,
        status: true,
      },
      orderBy: [{ lastName: "asc" }, { firstName: "asc" }],
      take: CLOCK_SEARCH_LIMIT,
    });
  },

  // PERF-5B: con `cooldownSince`, la misma consulta trae la última fichada
  // relevante desde ese instante (chequeo PRELIMINAR del cooldown, el mismo
  // criterio que findLatestClockPunchSince); sin él, esa relación viene vacía.
  // La decisión con autoridad sigue siendo guardClockPunchCooldown en la tx.
  findClockValidationContext(employeeId: string, cooldownSince?: Date | null, rotationRange?: { from: Date; to: Date }) {
    return prisma.employee.findUnique({
      where: { id: employeeId },
      select: {
        id: true,
        legajo: true,
        dni: true,
        cuil: true,
        firstName: true,
        lastName: true,
        status: true,
        workShifts: {
          where: { status: WorkShiftStatus.ABIERTO, endAt: null },
          orderBy: { startAt: "desc" },
          take: 1,
          include: { hourConcept: true },
        },
        hourConcepts: {
          // countsAsWorked: legacy del modelo exclusivo anterior (Etapa 6R).
          // Ningún endpoint permite crear/editar un HourConcept con
          // countsAsWorked=false (createHourConceptSchema/updateHourConceptSchema
          // no lo aceptan), así que este filtro es hoy un no-op para todo
          // concepto creado vía API. Se conserva el filtro (en vez de
          // quitarlo) por si existen registros legacy con el valor en false
          // cargados antes de esa restricción; confirmar contra la base
          // antes de eliminarlo.
          where: { hourConcept: { status: "ACTIVO", countsAsWorked: true } },
          include: { hourConcept: true },
        },
        attendancePunches: {
          where: cooldownSince ? cooldownRelevantPunchWhere(employeeId, cooldownSince) : { id: { in: [] } },
          orderBy: { timestamp: "desc" },
          take: 1,
          select: { timestamp: true },
        },
        // R4.4: ¿es miembro de una rotación en D−1..D+1? Conteo filtrado en la
        // MISMA sentencia (subconsulta), sin consultas nuevas para no miembros.
        ...(rotationRange
          ? { _count: { select: { shiftRotationMemberships: { where: { effectiveFrom: { lte: rotationRange.to }, OR: [{ effectiveTo: null }, { effectiveTo: { gte: rotationRange.from } }] } } } } }
          : {}),
      },
    });
  },

  async expireOpenWorkShifts(now: Date) {
    // NT4: sólo las columnas que usa el cierre (antes, la fila completa de cada
    // jornada abierta y el concepto completo en cada tick de 60 s).
    const candidates = await prisma.workShift.findMany({
      where: { status: WorkShiftStatus.ABIERTO, endAt: null, startAt: { lt: now } },
      orderBy: { startAt: "asc" },
      take: 100,
      select: { id: true, employeeId: true, startAt: true, maxAllowedMinutes: true, source: true, hourConcept: { select: { id: true, name: true } } },
    });
    const overLimit = candidates.filter((shift) => now.getTime() - shift.startAt.getTime() > shift.maxAllowedMinutes * 60_000);

    // Régimen laboral ALERT_ONLY (política de rollover por régimen): una
    // jornada abierta excedida de un empleado en ese régimen nunca se cierra
    // automáticamente acá — se marca para revisión de RRHH con una alerta
    // crítica. Sin régimen vigente o con ROLLOVER, sigue exactamente el
    // comportamiento histórico (cierre automático como FALTA_SALIDA, abajo).
    // NT4: una consulta para todos (mismo `now` → misma fecha de referencia y
    // mismo desempate que resolveActiveWorkRegime), no una por jornada.
    const regimes = overLimit.length
      ? await resolveActiveWorkRegimesForDate(argentinaCalendarDate(argentinaDateKey(now)), [...new Set(overLimit.map((shift) => shift.employeeId))])
      : new Map<string, ActiveWorkRegime>();
    const alertOnly = overLimit.filter((shift) => regimes.get(shift.employeeId)?.openShiftOverflowAction === "ALERT_ONLY");
    // NT4: las ya marcadas se leen juntas; flagOpenShiftOverflowForReview
    // sigue verificando y creando de a una para las demás.
    const alreadyFlagged = alertOnly.length
      ? new Set((await prisma.shiftAlert.findMany({ where: { type: "POSIBLE_OLVIDO_SALIDA", workShiftId: { in: alertOnly.map((shift) => shift.id) } }, select: { workShiftId: true } })).map((alert) => alert.workShiftId))
      : new Set<string>();
    const expired: typeof overLimit = [];
    for (const shift of overLimit) {
      if (regimes.get(shift.employeeId)?.openShiftOverflowAction === "ALERT_ONLY") {
        if (alreadyFlagged.has(shift.id)) continue;
        const minutesOpen = Math.round((now.getTime() - shift.startAt.getTime()) / 60_000);
        await flagOpenShiftOverflowForReview(shift.employeeId, shift.id, minutesOpen, now);
      } else {
        expired.push(shift);
      }
    }

    // NT4: concepto NORMAL de respaldo en una consulta para todas las jornadas
    // sin concepto; el primero por empleado, como el findFirst anterior.
    const withoutConcept = [...new Set(expired.filter((shift) => !shift.hourConcept).map((shift) => shift.employeeId))];
    const fallbackConcepts = new Map<string, { id: string; name: string }>();
    if (withoutConcept.length) {
      const rows = await prisma.employeeHourConcept.findMany({
        where: { employeeId: { in: withoutConcept }, hourConcept: { kind: "NORMAL", status: "ACTIVO" } },
        select: { employeeId: true, hourConcept: { select: { id: true, name: true } } },
      });
      for (const row of rows) if (!fallbackConcepts.has(row.employeeId)) fallbackConcepts.set(row.employeeId, row.hourConcept);
    }
    const resolvedConcepts = expired.map((shift) => shift.hourConcept ?? fallbackConcepts.get(shift.employeeId) ?? null);

    const observation = "0 h — Falta registrar la salida. La jornada venció y requiere revisión del encargado.";
    let count = 0;
    const items: Array<{ employeeId: string; workShiftId: string; startAt: Date }> = [];

    // Una sola transacción toma un lock persona+día por jornada, de a uno: se
    // recorren en el orden de las claves de lockEmployeeDays (persona, fecha de
    // inicio Argentina), no por startAt, para no cruzarse con otra transacción
    // que tome varios de esos locks a la vez (deadlock). El sort es estable:
    // dentro de la misma persona+día se conserva el orden por startAt.
    const ordered = expired
      .map((shift, index) => ({ shift, concept: resolvedConcepts[index], lockDay: { employeeId: shift.employeeId, dateKey: argentinaDateKey(shift.startAt) } }))
      .sort((a, b) => compareEmployeeDays(a.lockDay, b.lockDay));

    await prisma.$transaction(async (tx) => {
      for (const { shift, concept, lockDay } of ordered) {
        if (!concept) continue;
        // D-5: una tarea automática nunca escribe en un período protegido.
        const shiftPeriod = { employeeId: shift.employeeId, period: periodFromInstant(shift.startAt) };
        const isProtected = (await findProtectedClosurePeriods(tx, [shiftPeriod])).size > 0;
        const updated = await tx.workShift.updateMany({
          where: { id: shift.id, status: WorkShiftStatus.ABIERTO, endAt: null },
          data: { status: WorkShiftStatus.FALTA_SALIDA, totalMinutes: 0, hourConceptId: concept.id, hourConceptName: concept.name, observation: isProtected ? `${observation} ${CLOSED_PERIOD_SHIFT_NOTE}` : observation, closedAt: now },
        });
        if (updated.count !== 1) continue;
        // Mismo lock persona+día que la carga manual (repository.create) y la
        // salida (closeOpenWorkShift), tomado en ESTA transacción antes de
        // leer: la comprobación y la creación de la fila de 0 h quedan
        // serializadas con una carga concurrente de la misma fecha.
        if (!isProtected) await lockEmployeeDays(tx, [lockDay]);
        if (isProtected || await hasNormalEntryOnStartDate(tx, { employeeId: shift.employeeId, hourConceptId: concept.id, startAt: shift.startAt })) {
          count += 1;
          items.push({ employeeId: shift.employeeId, workShiftId: shift.id, startAt: shift.startAt });
          continue;
        }
        await tx.timeEntry.create({
          data: {
            employeeId: shift.employeeId,
            hourConceptId: concept.id,
            workShiftId: shift.id,
            // Marca del incidente en la fecha de INICIO (día Argentina), no una
            // imputación de horas: las horas reales se cargan a mano en cada
            // fecha trabajada (docs/decisions/MANUAL_HOURS_VS_CLOCK_PUNCH.md, "Fecha de las filas de 0 h").
            ...argentinaCalendarDayOfInstant(shift.startAt),
            hours: 0,
            totalMinutes: 0,
            status: "APROBADO",
            source: shift.source,
            segmentStartAt: shift.startAt,
            observation,
            accumulationTrackedAt: new Date(),
          },
        });
        count += 1;
        items.push({ employeeId: shift.employeeId, workShiftId: shift.id, startAt: shift.startAt });
      }
    });

    // Etapa 10B: la jornada que recién se auto-cerró en 0h puede tener una
    // alerta POSIBLE_OLVIDO_SALIDA previa (creada por el chequeo de riesgo
    // periódico, ver openShiftMonitor.service.ts) — se resuelve acá para que
    // no quede "pendiente" indefinidamente en /turnos/alertas (ver 10A §11.2).
    // Best-effort: un fallo puntual no debe impedir que el resto del batch de
    // cierre automático se reporte como exitoso.
    for (const item of items) {
      try {
        await resolveOpenShiftOverflowAlert(item.workShiftId, "Resuelta automáticamente: la jornada venció y se cerró sin salida registrada (revisión disponible en Asistencia).");
      } catch (error) {
        console.error("CLOCK_WORK_SHIFT_ALERT_RESOLVE_FAILED", {
          severity: "warning",
          workShiftId: item.workShiftId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    return { count, items };
  },

  async createOpenWorkShift(input: { employeeId: string; hourConceptId?: string; hourConceptName?: string; source: WorkShiftSource; startAt: Date; adoption?: WorkShiftBlockAdoption; punchEvidence?: PunchEvidenceInput; prepareEvidence?: ClockPunchEvidenceWriter; cooldown?: ClockPunchCooldownGuard; audit?: ClockPunchTransactionWriter; completeAttempt?: ClockPunchTransactionWriter; postProcess?: ClockPunchPostProcessWriter; timingRequestId?: string }) {
    const startedAt = performance.now();
    let callbackStartedAt = startedAt;
    const timings: ClockPunchTransactionTimings = { auditMs: 0, attemptCompletionMs: 0 };
    const result = await prisma.$transaction(async (tx) => {
      callbackStartedAt = performance.now();
      markClockPunchQueryPhase("tx");
      if (input.cooldown) await guardClockPunchCooldown(tx, input.employeeId, input.cooldown);
      const punchId = randomUUID();
      const evidence = input.prepareEvidence ? await input.prepareEvidence(tx, punchId) : input.punchEvidence;
      const punch = await tx.attendancePunch.create({
        data: {
          id: punchId,
          employeeId: input.employeeId,
          type: "INGRESO",
          timestamp: input.startAt,
          source: input.source,
          ...punchEvidenceData(evidence),
        },
      });
      if (!input.prepareEvidence) await linkPunchEvidence(tx, punch.id, evidence);

      const workShift = await tx.workShift.create({
        data: {
          employeeId: input.employeeId,
          hourConceptId: input.hourConceptId,
          hourConceptName: input.hourConceptName,
          startPunchId: punch.id,
          source: input.source,
          status: WorkShiftStatus.ABIERTO,
          startAt: input.startAt,
          maxAllowedMinutes: 20 * 60,
          ...(input.adoption ?? {}),
        },
      });
      if (input.postProcess) await input.postProcess(tx, { attendancePunchId: punch.id, workShift });
      if (input.audit) await (input.timingRequestId ? input.audit(tx, workShift, timings) : input.audit(tx, workShift));
      if (input.completeAttempt) await (input.timingRequestId ? input.completeAttempt(tx, workShift, timings) : input.completeAttempt(tx, workShift));
      return workShift;
    });
    markClockPunchQueryPhase("post");
    if (input.timingRequestId) {
      clockPunchMetric({ requestId: input.timingRequestId, phase: "transaction_acquire", durationMs: callbackStartedAt - startedAt });
      clockPunchMetric({ requestId: input.timingRequestId, phase: "audit", durationMs: timings.auditMs });
      clockPunchMetric({ requestId: input.timingRequestId, phase: "attempt_completion", durationMs: timings.attemptCompletionMs });
      clockPunchMetric({ requestId: input.timingRequestId, phase: "transaction_core", durationMs: performance.now() - callbackStartedAt, result: "success" });
    }
    return result;
  },

  async rolloverExpiredOpenWorkShift(input: { openWorkShiftId: string; employeeId: string; hourConceptId?: string; hourConceptName?: string; source: WorkShiftSource; startAt: Date; missingOutObservation: string; entryObservation?: string; adoption?: WorkShiftBlockAdoption; punchEvidence?: PunchEvidenceInput; prepareEvidence?: ClockPunchEvidenceWriter; cooldown?: ClockPunchCooldownGuard; audit?: ClockPunchTransactionWriter; completeAttempt?: ClockPunchTransactionWriter; postProcess?: ClockPunchPostProcessWriter; timingRequestId?: string }) {
    const startedAt = performance.now();
    let callbackStartedAt = startedAt;
    const timings: ClockPunchTransactionTimings = { auditMs: 0, attemptCompletionMs: 0 };
    const newShift = await prisma.$transaction(async (tx) => {
      callbackStartedAt = performance.now();
      markClockPunchQueryPhase("tx");
      if (input.cooldown) await guardClockPunchCooldown(tx, input.employeeId, input.cooldown);
      const punchId = randomUUID();
      const evidence = input.prepareEvidence ? await input.prepareEvidence(tx, punchId) : input.punchEvidence;
      const previous = await tx.workShift.findFirst({
        where: { id: input.openWorkShiftId, employeeId: input.employeeId, status: WorkShiftStatus.ABIERTO, endAt: null },
        include: { hourConcept: true },
      });
      const previousConcept = previous?.hourConcept || (await tx.employeeHourConcept.findFirst({
        where: { employeeId: input.employeeId, hourConcept: { kind: "NORMAL", status: "ACTIVO" } },
        include: { hourConcept: true },
      }))?.hourConcept;
      // D-5: la jornada anterior cae en un período protegido → sin carga automática.
      const previousProtected = previous ? (await findProtectedClosurePeriods(tx, [{ employeeId: input.employeeId, period: periodFromInstant(previous.startAt) }])).size > 0 : false;
      const claimed = await tx.workShift.updateMany({
        where: { id: input.openWorkShiftId, employeeId: input.employeeId, status: WorkShiftStatus.ABIERTO, endAt: null },
        data: {
          status: WorkShiftStatus.FALTA_SALIDA,
          observation: previousProtected ? `${input.missingOutObservation} ${CLOSED_PERIOD_SHIFT_NOTE}` : input.missingOutObservation,
        },
      });
      if (claimed.count !== 1) throw new Error("WORK_SHIFT_ALREADY_CLOSED");
      // Lock persona+día de la fecha de inicio (mismo que la carga manual) en
      // esta transacción antes de leer: comprobación y creación serializadas.
      if (previous && previousConcept && !previousProtected) await lockEmployeeDays(tx, [{ employeeId: input.employeeId, dateKey: argentinaDateKey(previous.startAt) }]);
      if (previous && previousConcept && !previousProtected && !await hasNormalEntryOnStartDate(tx, { employeeId: input.employeeId, hourConceptId: previousConcept.id, startAt: previous.startAt })) {
        await tx.timeEntry.create({
          data: {
            employeeId: input.employeeId,
            hourConceptId: previousConcept.id,
            workShiftId: previous.id,
            // Misma marca que el vencimiento: fecha de inicio en día Argentina.
            ...argentinaCalendarDayOfInstant(previous.startAt),
            hours: 0,
            totalMinutes: 0,
            status: "APROBADO",
            // F7.1: las horas (0 h) de la jornada vieja conservan SU source;
            // la fichada y la jornada nuevas usan el canal de esta request.
            source: previous.source,
            segmentStartAt: previous.startAt,
            observation: `0 h — ${input.missingOutObservation}`,
            accumulationTrackedAt: new Date(),
          },
        });
      }

      const punch = await tx.attendancePunch.create({
        data: {
          id: punchId,
          employeeId: input.employeeId,
          type: "INGRESO",
          timestamp: input.startAt,
          source: input.source,
          observation: input.entryObservation ?? "Ingreso habilitado luego de marcar automaticamente la jornada anterior como olvido de salida.",
          ...punchEvidenceData(evidence),
        },
      });
      if (!input.prepareEvidence) await linkPunchEvidence(tx, punch.id, evidence);

      const workShift = await tx.workShift.create({
        data: {
          employeeId: input.employeeId,
          hourConceptId: input.hourConceptId,
          hourConceptName: input.hourConceptName,
          startPunchId: punch.id,
          source: input.source,
          status: WorkShiftStatus.ABIERTO,
          startAt: input.startAt,
          maxAllowedMinutes: 20 * 60,
          ...(input.adoption ?? {}),
        },
      });
      if (input.postProcess) await input.postProcess(tx, { attendancePunchId: punch.id, workShift });
      if (input.audit) await (input.timingRequestId ? input.audit(tx, workShift, timings) : input.audit(tx, workShift));
      if (input.completeAttempt) await (input.timingRequestId ? input.completeAttempt(tx, workShift, timings) : input.completeAttempt(tx, workShift));
      return workShift;
    });
    markClockPunchQueryPhase("post");
    if (input.timingRequestId) {
      clockPunchMetric({ requestId: input.timingRequestId, phase: "transaction_acquire", durationMs: callbackStartedAt - startedAt });
      clockPunchMetric({ requestId: input.timingRequestId, phase: "audit", durationMs: timings.auditMs });
      clockPunchMetric({ requestId: input.timingRequestId, phase: "attempt_completion", durationMs: timings.attemptCompletionMs });
      clockPunchMetric({ requestId: input.timingRequestId, phase: "transaction_core", durationMs: performance.now() - callbackStartedAt, result: "success" });
    }

    // Etapa 10B: mismo fix que expireOpenWorkShifts — este camino también
    // cierra la jornada vieja como FALTA_SALIDA sin pasar por
    // evaluateShiftExit, así que una alerta POSIBLE_OLVIDO_SALIDA previa
    // quedaría huérfana si no se resuelve acá explícitamente. PERF-5D: con
    // post-proceso durable lo resuelve su job (paso `overflow-resolution`).
    if (!input.postProcess) {
      try {
        await resolveOpenShiftOverflowAlert(input.openWorkShiftId, ROLLOVER_OVERFLOW_RESOLUTION_NOTE);
      } catch (error) {
        console.error("CLOCK_WORK_SHIFT_ALERT_RESOLVE_FAILED", {
          severity: "warning",
          workShiftId: input.openWorkShiftId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    return newShift;
  },

  countEmployeeInScope(employeeId: string, employeeAccessWhere: Prisma.EmployeeWhereInput) {
    return prisma.employee.count({ where: { AND: [{ id: employeeId }, employeeAccessWhere] } });
  },

  async findDefaultHourConcept(employeeId: string, hourConceptId?: string) {
    if (hourConceptId) {
      return prisma.employeeHourConcept.findUnique({
        where: { employeeId_hourConceptId: { employeeId, hourConceptId } },
        include: { hourConcept: true },
      });
    }
    // Etapa 6K: Hora normal es la base universal, no un concepto adicional
    // habilitado por legajo — se resuelve directo por systemRole (único en
    // toda la tabla), igual que ya hace la grilla aditiva (ver
    // employees.repository.ts findTimeGrid), sin exigir un vínculo
    // EmployeeHourConcept por empleado. kind = "NORMAL" es la etiqueta
    // legacy que este lookup reemplaza; podía desalinearse o no alcanzar
    // para identificar la base de forma única.
    const hourConcept = await prisma.hourConcept.findFirst({
      where: { systemRole: "NORMAL_BASE", status: "ACTIVO" },
    });
    return hourConcept ? { hourConcept } : null;
  },

  findEnabledHourConcept(employeeId: string, hourConceptId: string) {
    return prisma.employeeHourConcept.findUnique({
      where: { employeeId_hourConceptId: { employeeId, hourConceptId } },
      include: { hourConcept: true },
    });
  },

  // Carga manual (grilla): Hora normal (systemRole NORMAL_BASE) es la base
  // universal del sistema y nunca vive en EmployeeHourConcept, así que su
  // habilitación no puede resolverse con findEnabledHourConcept — se
  // necesita el concepto en sí para distinguirla de un adicional.
  findHourConceptById(hourConceptId: string) {
    return prisma.hourConcept.findUnique({ where: { id: hourConceptId } });
  },

  findDuplicate(employeeId: string, hourConceptId: string, date: Date, exceptId?: string) {
    return prisma.timeEntry.findFirst({
      where: {
        employeeId,
        hourConceptId,
        date,
        ...(exceptId ? { id: { not: exceptId } } : {}),
      },
      select: { id: true, source: true },
    });
  },

  findLockedTimeEntry(employeeId: string, hourConceptId: string, date: Date) {
    return prisma.timeEntry.findFirst({
      // Una fichada automática APROBADA puede recibir otro tramo del mismo día.
      // Sólo el cierre mensual impide que el fichador modifique el total.
      where: { employeeId, hourConceptId, date, status: ApprovalStatus.CERRADO },
      select: { id: true, status: true },
    });
  },

  // Etapa 15G.1 (docs/decisions/NOVELTIES_AS_ADMINISTRATIVE_JUSTIFICATION_15G1.md):
  // antes bloqueaba con cualquier novedad `!= RECHAZADO`, incluida una
  // todavía PENDIENTE de aprobación — una novedad sin aprobar no debe poder
  // impedir la carga horaria operativa. Sólo `APROBADO` bloquea. Esto es
  // sólo bloqueo preventivo de carga NUEVA — Novedades nunca modifica un
  // TimeEntry existente (ver el documento citado).
  // Etapa 15L.2C (docs/decisions/NOVELTY_TYPE_CONSUMER_MIGRATION_15L2C.md):
  // migrado a leer únicamente timeEntryBehavior -- antes comparaba un OR
  // entre blocksTimeEntry/setsWorkedHoursToZero/timeImpact=BLOQUEA_CARGA_DIA
  // (los 3 campos legacy, siempre sincronizados en conjunto por
  // noveltyTypes.sync.ts desde la Etapa 15L.2A). timeEntryBehavior es ahora
  // la única fuente de verdad productiva de este bloqueo.
  // Etapa 3 de cobertura (docs/decisions/NOVELTY_COVERAGE_ENGINE.md §6.3): un
  // `toDate` nulo es siempre un único día (`fromDate`), para cualquier tipo —
  // nunca un rango abierto. Antes bloqueaba todos los días posteriores a
  // `fromDate`.
  findBlockingNovelty(employeeId: string, date: Date) {
    return prisma.novelty.findFirst({
      where: {
        employeeId,
        status: "APROBADO",
        fromDate: { lte: date },
        OR: [{ toDate: { gte: date } }, { toDate: null, fromDate: date }],
        noveltyType: { timeEntryBehavior: "BLOQUEA_NUEVA_CARGA" },
      },
      include: { noveltyType: { select: { code: true, name: true } } },
    });
  },

  findOverlappingWorkShift(employeeId: string, startAt: Date, endAt: Date) {
    return findOverlappingWorkShiftWithin(prisma, employeeId, startAt, endAt);
  },

  // autoApprovedByUserId != null => quien carga (RRHH, Etapa 6L.3) aplica la
  // hora directo en APROBADO, sin pasar por BORRADOR/EN_REVISION.
  async create(input: CreateTimeEntryInput, createdByUserId?: string | null, autoApprovedByUserId?: string | null) {
    // Etapa 11A: antes de esta etapa, la carga manual nunca consultaba
    // DoubleHourRule — un feriado/domingo x2 configurado no tenía ningún
    // efecto si la hora se cargaba a mano en vez de por fichador. hours/
    // totalMinutes siguen siendo siempre minutos reales (nunca se inflan);
    // sólo appliedMultiplier queda correcto para que el equivalente
    // liquidable se derive bien en grilla/export, igual que ya pasaba con el
    // fichador desde la Etapa 8F.
    const appliedMultiplier = await resolveDoubleHourMultiplierForManualEntry(input.employeeId, input.date);
    // D-5: verificación del cierre DENTRO de la transacción de escritura (un
    // alta nunca entra en un período enviado/aprobado, sin excepción de rol).
    return prisma.$transaction(async (tx) => {
      await assertClosurePeriodsWritable(tx, [{ employeeId: input.employeeId, period: periodFromCalendarDate(input.date) }], {
        message: "El período ya fue enviado a cierre. No se pueden cargar horas nuevas — pedile a RRHH que reabra el cierre si hace falta agregar algo.",
      });
      // MANUAL_HOURS_VS_CLOCK_PUNCH.md: el mismo lock persona+día que toma la
      // salida del fichador. La verificación de duplicado del servicio corre
      // antes y sin lock; acá se repite serializada, así una salida
      // concurrente nunca deja dos filas ni suma la carga a la fichada.
      await lockEmployeeDays(tx, [{ employeeId: input.employeeId, dateKey: calendarDateKey(input.date) }]);
      const duplicate = await tx.timeEntry.findFirst({
        where: { employeeId: input.employeeId, hourConceptId: input.hourConceptId, date: input.date },
        select: { id: true, source: true },
      });
      if (duplicate) throw duplicateTimeEntryError(duplicate.source);
      const correctedAt = new Date();
      const created = await tx.timeEntry.create({
      data: {
        employeeId: input.employeeId,
        hourConceptId: input.hourConceptId,
        date: input.date,
        period: periodFromCalendarDate(input.date),
        day: dayOfMonthFromCalendarDate(input.date),
        hours: input.hours,
        // HORAS_ESPECIALES_8F.md: actualMinutes es alias exacto de
        // totalMinutes (minutos reales). Una carga manual también lo cumple.
        totalMinutes: input.minutes ?? minutesFromHours(input.hours),
        actualMinutes: input.minutes ?? minutesFromHours(input.hours),
        appliedMultiplier,
        status: autoApprovedByUserId ? "APROBADO" : "BORRADOR",
        observation: input.observation || null,
        createdByUserId: createdByUserId || null,
        ...(autoApprovedByUserId ? { approvedByUserId: autoApprovedByUserId, approvedAt: new Date() } : {}),
        accumulationTrackedAt: correctedAt,
      },
      include: timeEntryInclude,
    });
      // MANUAL_BREAKDOWN_PRECEDENCE.md: cargar las Horas base de una fecha fija
      // su total (corrección): las jornadas que ya hay ese día —con tramos o
      // abiertas— quedan contempladas; las posteriores se acumulan encima. Un
      // concepto adicional cargado como TimeEntry no acumula jornadas.
      if (created.hourConcept.systemRole === "NORMAL_BASE") {
        await recordManualCorrection(tx, { timeEntryId: created.id }, {
          employeeId: input.employeeId, dateKey: calendarDateKey(input.date), baselineMinutes: created.totalMinutes, now: correctedAt,
        });
      }
      return created;
    });
  },

  createFromWorkShift(input: {
    employeeId: string;
    // Etapa 6L: ya no es "el concepto elegido para la jornada" — es la Hora
    // normal canónica (systemRole NORMAL_BASE), resuelta por el servicio
    // (resolveShiftConcept sin id). El clasificador legacy sigue partiendo
    // `segments` por HourConceptRule/priority para TimeSegment (evidencia
    // técnica), pero el TimeEntry que representa el trabajo real siempre usa
    // este valor, nunca segment.hourConceptId.
    normalHourConceptId: string;
    normalHourConceptName: string;
    source: WorkShiftSource;
    startAt: Date;
    endAt: Date;
    totalMinutes: number;
    observation?: string | null;
    segments: Array<ClassifiedSegmentForPersistence>;
    createdByUserId?: string | null;
  }) {
    return prisma.$transaction(async (tx) => {
      // D-5: jornada manual de administración — nunca escribe en un período protegido.
      await assertClosurePeriodsWritable(tx, input.segments.map((segment) => ({ employeeId: input.employeeId, period: periodFromCalendarDate(segment.date) })));
      const startPunch = await tx.attendancePunch.create({
        data: {
          employeeId: input.employeeId,
          type: "INGRESO",
          timestamp: input.startAt,
          source: input.source,
          observation: input.observation || "Fichada manual registrada por administración.",
        },
      });

      const endPunch = await tx.attendancePunch.create({
        data: {
          employeeId: input.employeeId,
          type: "SALIDA",
          timestamp: input.endAt,
          source: input.source,
          observation: input.observation || "Fichada manual registrada por administración.",
        },
      });

      let workShift = await tx.workShift.create({
        data: {
          employeeId: input.employeeId,
          startPunchId: startPunch.id,
          endPunchId: endPunch.id,
          source: input.source,
          status: "PROCESADO",
          startAt: input.startAt,
          endAt: input.endAt,
          totalMinutes: input.totalMinutes,
          crossesMidnight: new Set(input.segments.map((segment) => segment.date.getTime())).size > 1,
          maxAllowedMinutes: 20 * 60,
          observation: input.observation || null,
          createdByUserId: input.createdByUserId || null,
          closedAt: input.endAt,
        },
      });

      // MANUAL_BREAKDOWN_PRECEDENCE.md: una jornada cargada a mano ACUMULA horas
      // como una del fichador —también sobre otra jornada cargada a mano o
      // después de una corrección— y sigue la MISMA regla que la salida del
      // fichador, bajo el mismo lock persona+día. Sólo una fila fijada a mano
      // antes de la regla (sin punto de corte) va a la revisión existente:
      // la jornada y sus tramos quedan como evidencia, sin Horas base, con la
      // alerta ACTIVIDAD_SOBRE_CARGA_MANUAL.
      const segmentDateKeys = [...new Set(input.segments.map((segment) => calendarDateKey(segment.date)))];
      const candidateKeys = candidateDateKeys(segmentDateKeys);
      await lockEmployeeDays(tx, candidateKeys.map((dateKey) => ({ employeeId: input.employeeId, dateKey })));
      const existingEntries = await tx.timeEntry.findMany({
        where: { employeeId: input.employeeId, hourConceptId: input.normalHourConceptId, date: { in: calendarDatesOf(candidateKeys) } },
        select: { date: true, source: true, accumulationTrackedAt: true, ...manualCorrectionSelect },
      });
      const legacyManualEntries = existingEntries.filter(isLegacyManualBaseRow);
      const operationalDateKey = needsOperationalDate(legacyManualEntries, segmentDateKeys) ? await operationalDateKeyForShift(tx, workShift) : null;
      const heldForManualHours = manualHoursDateKeys(legacyManualEntries, segmentDateKeys, operationalDateKey).length > 0;
      if (heldForManualHours) {
        workShift = await tx.workShift.update({
          where: { id: workShift.id },
          data: { status: "OBSERVADO", observation: [workShift.observation, MANUAL_HOURS_SHIFT_NOTE].filter(Boolean).join(" · ") },
        });
        await createShiftAlert({ employeeId: input.employeeId, workShiftId: workShift.id, type: MANUAL_HOURS_CONFLICT_ALERT_TYPE, actualAt: input.endAt, notify: false, db: tx });
      }

      const entries = [];
      const timeSegments = [];
      // Motor único de Hora Especial (alcance + FERIADO/convocatoria), por fecha de tramo.
      const specialHours = await resolveSpecialHourRulesByDate(input.employeeId, input.segments.map((segment) => segment.date), tx);
      const nightHourConcepts = await tx.hourConcept.findMany({
        where: { id: { in: [...new Set(input.segments.map((segment) => segment.hourConceptId))] } },
        select: { id: true, kind: true },
      });
      const nightHourConceptIds = new Set(nightHourConcepts.filter((concept) => NIGHT_HOUR_CONCEPT_KINDS.has(concept.kind)).map((concept) => concept.id));
      for (const segment of input.segments) {
        const { matchedRules, winners, multiplier, conflicting } = specialHours.get(calendarDateKey(segment.date))!;
        const timeSegment = await tx.timeSegment.create({
          data: {
            workShiftId: workShift.id,
            employeeId: input.employeeId,
            date: segment.date,
            fromDateTime: segment.startAt,
            toDateTime: segment.endAt,
            minutes: segment.minutes,
            hourConceptId: segment.hourConceptId,
            hourConceptName: segment.hourConceptName,
            hourConceptRuleId: segment.hourConceptRuleId || null,
            ...(segment.conceptStatus ? { conceptStatus: segment.conceptStatus } : {}),
            isSpecial: matchedRules.length > 0,
            isNight: nightHourConceptIds.has(segment.hourConceptId),
            observation: input.observation || null,
          },
        });
        timeSegments.push(timeSegment);

        for (const data of specialHourApplicationRows(timeSegment.id, { matchedRules, winners, conflicting })) {
          await tx.specialHourRuleApplication.create({ data });
        }

        // En revisión: el tramo queda como evidencia, sin Horas base.
        if (heldForManualHours) continue;

        const existing = await tx.timeEntry.findFirst({
          where: {
            employeeId: input.employeeId,
            hourConceptId: input.normalHourConceptId,
            date: segment.date,
          },
          include: { ...timeEntryInclude, ...manualCorrectionSelect },
        });
        // Una jornada nueva nunca está contemplada por una corrección (se
        // crea en esta transacción); se mantiene la misma regla que la salida.
        if (existing && baseAccumulation(existing, workShift.id) === "CONTEMPLATED") continue;

        // Las cargas son efectivas al guardar (APROBADO) y no bloquean sumar el
        // tramo, igual que en el fichador; el mes CERRADO lo protege su guard.
        if (existing && existing.status !== "APROBADO" && !editableStatuses.includes(existing.status)) {
          throw new Error(`TIME_ENTRY_LOCKED:${existing.id}`);
        }

        if (existing) {
          const nextRealMinutes = currentBaseMinutes(existing) + segment.minutes;
          const currentObservation = existing.observation ? `${existing.observation}\n` : "";
          entries.push(await tx.timeEntry.update({
            where: { id: existing.id },
            data: {
              workShiftId: workShift.id,
              timeSegmentId: timeSegment.id,
              hours: nextRealMinutes / 60,
              totalMinutes: nextRealMinutes,
              actualMinutes: nextRealMinutes,
              appliedMultiplier: multiplier,
              source: input.source,
              segmentStartAt: segment.startAt,
              segmentEndAt: segment.endAt,
              accumulationTrackedAt: new Date(),
              // Texto de negocio, nunca el id de la jornada (antes
              // "Marcación <workShift.id>: ..."): el vínculo técnico ya queda
              // en workShiftId/timeSegmentId.
              observation: `${currentObservation}${input.observation || FICHADA_ORIGIN_NOTE}`,
            },
            include: timeEntryInclude,
          }));
        } else {
          entries.push(await tx.timeEntry.create({
            data: {
              employeeId: input.employeeId,
              hourConceptId: input.normalHourConceptId,
              workShiftId: workShift.id,
              timeSegmentId: timeSegment.id,
              date: segment.date,
              period: periodFromCalendarDate(segment.date),
              day: dayOfMonthFromCalendarDate(segment.date),
              hours: segment.minutes / 60,
              totalMinutes: segment.minutes,
              actualMinutes: segment.minutes,
              appliedMultiplier: multiplier,
              status: "BORRADOR",
              segmentStartAt: segment.startAt,
              segmentEndAt: segment.endAt,
              source: input.source,
              observation: input.observation || "Generado por marcación de entrada/salida.",
              createdByUserId: input.createdByUserId || null,
              accumulationTrackedAt: new Date(),
            },
            include: timeEntryInclude,
          }));
        }
      }

      return { workShift, entries, timeSegments };
    }, { timeout: 20_000, maxWait: 5_000 });
  },

  // Etapa 13F (docs/decisions/CLOCK_PHOTO_PUNCH_EXIT_TRANSACTION_13F.md):
  // causa raíz del 503 "Transaction already closed" en la salida del
  // fichador con foto — esta transacción hacía TODA la resolución de Horas
  // Especiales (scope del empleado, reglas activas, conceptos nocturnos) con
  // `tx`, sumando 3 queries de sólo lectura al presupuesto de 5000ms del
  // timeout por defecto de Prisma, más una `tx.timeEntry.findFirst` por
  // segmento dentro del loop (1 round-trip evitable por tramo). Ninguna de
  // esas 3 lecturas necesita el lock/aislamiento de esta transacción: son
  // exactamente las mismas queries que ya corren fuera de cualquier tx en
  // `resolveDoubleHourMultiplierForManualEntry` (carga manual, más arriba en
  // este archivo) — mismo criterio de scope, mismo riesgo ya aceptado de que
  // el scope del empleado pueda cambiar en el margen de milisegundos entre
  // la lectura y el commit. Se resuelven acá con `prisma` (no `tx`) antes de
  // abrir la transacción; el `tx.timeEntry.findFirst` por segmento se
  // reemplaza por un único `tx.timeEntry.findMany` (cada segmento tiene una
  // fecha calendario distinta por diseño de `buildShiftSegments`, así que
  // agruparlos en una sola consulta no cambia ningún resultado, sólo el
  // número de round-trips). Dentro de la transacción sólo queda lo
  // indispensable para que la salida quede confirmada de forma atómica:
  // reclamar el WorkShift, crear el AttendancePunch de salida, y crear/
  // actualizar TimeEntry+TimeSegment+SpecialHourRuleApplication (el registro
  // real de horas trabajadas, no un efecto secundario diferible).
  async closeOpenWorkShift(input: {
    workShiftId: string;
    employeeId: string;
    // Etapa 6L: igual que en createFromWorkShift — Hora normal canónica,
    // usada tanto para la etiqueta del WorkShift como para cada TimeEntry
    // generado. El clasificador legacy sigue pudiendo partir `segments` por
    // HourConceptRule/priority para TimeSegment; eso ya no llega a TimeEntry.
    normalHourConceptId: string;
    normalHourConceptName: string;
    source: WorkShiftSource;
    endAt: Date;
    totalMinutes: number;
    segments: Array<ClassifiedSegmentForPersistence>;
    observation?: string | null;
    punchEvidence?: PunchEvidenceInput;
    prepareEvidence?: ClockPunchEvidenceWriter;
    // F7: sólo la salida del fichador; el cierre manual de RRHH no lo pasa.
    cooldown?: ClockPunchCooldownGuard;
    // F11/F11.1: sólo la salida del fichador (el cierre manual audita aparte
    // y no tiene intento de fichada).
    audit?: ClockPunchTransactionWriter;
    completeAttempt?: ClockPunchTransactionWriter;
    // PERF-5D: sólo la salida del fichador; el cierre manual de RRHH evalúa en línea.
    postProcess?: ClockPunchPostProcessWriter;
    timingRequestId?: string;
    // PERF-5B: resolución de Horas Especiales ya calculada por el fichador (en
    // paralelo con el upload de la foto) para las fechas de estos tramos. Sin
    // ella se resuelve acá, igual que antes.
    specialHours?: Map<string, SpecialHourResolution>;
    // PERF-5A: el fichador no usa los TimeEntry devueltos; con `false` no se
    // relee cada uno con su include después de escribirlo. El cierre manual de
    // RRHH (default) los sigue devolviendo para su respuesta y su auditoría.
    returnEntries?: boolean;
    // R4.4: sólo la salida de una jornada con bloque de rotación. Dentro de la
    // transacción: ninguna otra jornada CON horas (endAt) del empleado puede
    // superponerse con [inicio, salida) — misma regla que WORK_SHIFT_OVERLAP de
    // la carga manual (findOverlappingWorkShift). Las jornadas sin endAt
    // (FALTA_SALIDA) no tienen horas y no cuentan.
    overlapGuard?: boolean;
  }) {
    // Fuera de la transacción: sólo lecturas de configuración de sistema
    // (Horas Especiales activas + su alcance, conceptos nocturnos) que no
    // dependen de nada que esta transacción vaya a escribir.
    // Motor único de Hora Especial (alcance + FERIADO/convocatoria), por fecha de tramo.
    // PERF-5A: si quien clasificó ya trae el kind de cada tramo, no se vuelve a leer HourConcept.
    const knownKinds = input.segments.every((segment) => segment.hourConceptKind)
      ? input.segments.map((segment) => ({ id: segment.hourConceptId, kind: segment.hourConceptKind! }))
      : null;
    const [specialHours, nightHourConcepts] = await Promise.all([
      input.specialHours ?? resolveSpecialHourRulesByDate(input.employeeId, input.segments.map((segment) => segment.date)),
      knownKinds ?? prisma.hourConcept.findMany({
        where: { id: { in: [...new Set(input.segments.map((segment) => segment.hourConceptId))] } },
        select: { id: true, kind: true },
      }),
    ]);
    const nightHourConceptIds = new Set(nightHourConcepts.filter((concept) => NIGHT_HOUR_CONCEPT_KINDS.has(concept.kind)).map((concept) => concept.id));
    // Cada segmento tiene una fecha calendario distinta (buildShiftSegments
    // parte por medianoche, nunca dos tramos con la misma fecha) — el Map
    // sólo deduplica por las dudas, no cambia el conjunto real de fechas.
    const uniqueDates = [...new Map(input.segments.map((segment) => [segment.date.getTime(), segment.date])).values()];

    const startedAt = performance.now();
    let callbackStartedAt = startedAt;
    const timings: ClockPunchTransactionTimings = { auditMs: 0, attemptCompletionMs: 0 };
    const result = await prisma.$transaction(async (tx) => {
      callbackStartedAt = performance.now();
      markClockPunchQueryPhase("tx");
      if (input.cooldown) await guardClockPunchCooldown(tx, input.employeeId, input.cooldown);
      const endPunchId = randomUUID();
      const evidence = input.prepareEvidence ? await input.prepareEvidence(tx, endPunchId) : input.punchEvidence;
      // D-5: la salida se registra siempre, pero nunca carga horas en un
      // período enviado/aprobado: esas fechas quedan observadas para RRHH.
      const protectedPeriods = await findProtectedClosurePeriods(tx, uniqueDates.map((date) => ({ employeeId: input.employeeId, period: periodFromCalendarDate(date) })));
      const isProtectedDate = (date: Date) => protectedPeriods.has(employeePeriodKey({ employeeId: input.employeeId, period: periodFromCalendarDate(date) }));
      const touchesProtected = uniqueDates.some(isProtectedDate);
      // PERF-5C: la salida se inserta primero y el claim de la jornada
      // (sólo si sigue ABIERTA) le asigna endPunchId y devuelve la fila en la
      // misma sentencia. Si otro cierre ganó, no hay fila: se lanza y la
      // transacción revierte también la salida recién insertada. Con dos
      // cierres concurrentes, el segundo espera el lock de fila del primero y
      // re-evalúa la condición ya con la jornada cerrada.
      const endPunch = await tx.attendancePunch.create({
        data: {
          id: endPunchId,
          employeeId: input.employeeId,
          type: "SALIDA",
          timestamp: input.endAt,
          source: input.source,
          observation: input.observation || null,
          ...punchEvidenceData(evidence),
        },
      });
      if (!input.prepareEvidence) await linkPunchEvidence(tx, endPunch.id, evidence);

      let [workShift] = await tx.workShift.updateManyAndReturn({
        where: {
          id: input.workShiftId,
          employeeId: input.employeeId,
          status: "ABIERTO",
          endAt: null,
        },
        data: {
          status: touchesProtected ? "OBSERVADO" : "PROCESADO",
          hourConceptId: input.normalHourConceptId,
          hourConceptName: input.normalHourConceptName,
          endAt: input.endAt,
          totalMinutes: input.totalMinutes,
          crossesMidnight: new Set(input.segments.map((segment) => segment.date.getTime())).size > 1,
          closedAt: input.endAt,
          observation: touchesProtected ? [input.observation, CLOSED_PERIOD_SHIFT_NOTE].filter(Boolean).join(" · ") : input.observation || undefined,
          endPunchId: endPunch.id,
        },
      });
      if (!workShift) {
        throw new Error("WORK_SHIFT_ALREADY_CLOSED");
      }
      if (input.overlapGuard && await findOverlappingWorkShiftWithin(tx, input.employeeId, workShift.startAt, input.endAt, workShift.id)) {
        throw new Error("WORK_SHIFT_OVERLAP");
      }
      // F7.1 (FICHADOR_STANDALONE_PWA_PLAN.md §26.12): la salida
      // (AttendancePunch) guarda el canal de ESTA request (`input.source`),
      // pero las horas pertenecen a la jornada: el TimeEntry toma el source
      // persistido del WorkShift, que nunca se reescribe. Es la misma regla de
      // expireOpenWorkShifts, del rollover y de la reparación de horas
      // normales. Una jornada abierta por el alias legacy y cerrada por
      // /api/clock (o cerrada a mano por RRHH) conserva su origen.
      const shiftSource = workShift.source;

      // Una sola consulta agrupando todas las fechas de la jornada en vez de
      // un findFirst por segmento -- mismo resultado (cada fecha es de un
      // único segmento), menos round-trips dentro del tx crítico.
      // Etapa 15M.3: `orderBy: createdAt asc` + construir el Map en ese orden
      // hace que, ante un duplicado histórico real (mismo employeeId+date+
      // hourConceptId, posible por el bug corregido en esta etapa — no hay
      // constraint único, sólo índice), la fila más RECIENTE quede como
      // "existing" de forma determinística (la última en pisar el Map),
      // en vez de depender del orden no garantizado que devuelve Postgres
      // sin ORDER BY. No fusiona ni borra el duplicado — sólo hace
      // predecible cuál de las filas sigue acumulando hacia adelante.
      // PERF-5A: sólo los campos que usa el acumulado de abajo.
      // MANUAL_HOURS_VS_CLOCK_PUNCH.md: esta salida y una carga manual de las
      // mismas fechas se serializan por persona+día (el lock de francos), así
      // una carga concurrente nunca termina sumada a la fichada ni duplicada.
      // Se leen también las fechas vecinas: la fecha operativa puede no tener
      // tramos.
      const segmentDateKeys = uniqueDates.map(calendarDateKey);
      const candidateKeys = candidateDateKeys(segmentDateKeys);
      await lockEmployeeDays(tx, candidateKeys.map((dateKey) => ({ employeeId: input.employeeId, dateKey })));
      const existingEntries = await tx.timeEntry.findMany({
        where: { employeeId: input.employeeId, hourConceptId: input.normalHourConceptId, date: { in: calendarDatesOf(candidateKeys) } },
        select: { id: true, date: true, status: true, source: true, actualMinutes: true, totalMinutes: true, observation: true, accumulationTrackedAt: true, ...manualCorrectionSelect },
        orderBy: { createdAt: "asc" },
      });
      const existingByDate = new Map(existingEntries.map((entry) => [entry.date.getTime(), entry]));
      // MANUAL_BREAKDOWN_PRECEDENCE.md: una jornada se acumula sobre las Horas
      // base de su fecha, también después de una corrección manual (salvo que
      // esa corrección ya la contemple: `baseAccumulation`). Sólo una fila
      // fijada a mano ANTES de la regla —sin punto de corte— lleva a la
      // revisión existente: la salida se registra igual, no carga horas en
      // ninguna de sus fechas (una nocturna es un solo conflicto) y queda
      // observada con su alerta (la notificación sale del post-proceso).
      const legacyManualEntries = existingEntries.filter(isLegacyManualBaseRow);
      const operationalDateKey = needsOperationalDate(legacyManualEntries, segmentDateKeys) ? await operationalDateKeyForShift(tx, workShift) : null;
      const heldForManualHours = manualHoursDateKeys(legacyManualEntries, segmentDateKeys, operationalDateKey).length > 0;
      if (heldForManualHours) {
        workShift = await tx.workShift.update({
          where: { id: workShift.id },
          data: { status: "OBSERVADO", observation: [workShift.observation, MANUAL_HOURS_SHIFT_NOTE].filter(Boolean).join(" · ") },
        });
        await createShiftAlert({ employeeId: input.employeeId, workShiftId: workShift.id, type: MANUAL_HOURS_CONFLICT_ALERT_TYPE, actualAt: input.endAt, notify: false, db: tx });
      }

      const timeSegments = [];
      const pendingRuleApplications: Prisma.SpecialHourRuleApplicationCreateManyInput[] = [];
      // Etapa 15M.3 (docs/decisions/ATTENDANCE_TIME_GRID_REAL_DATA_FIX_15M3.md):
      // Hora normal representa el total físico completo de la jornada, sin
      // importar en cuántos TimeSegment se haya partido por concepto —
      // Motor A (el clasificador legacy) puede dividir un mismo WorkShift en
      // varios tramos de la MISMA fecha calendario cuando hay un concepto
      // adicional AUTOMATIC/BOTH con una regla horaria que sólo cubre parte
      // del turno (ej. "Prueba" 09:00-11:00 dentro de un turno 07:50-11:59).
      // Antes de esta etapa, cada tramo escribía su propio TimeEntry.update
      // leyendo `existingByDate` (fijado UNA sola vez antes de este loop,
      // Etapa 13F) sin refrescarlo entre tramos: el segundo/tercer tramo de
      // la misma fecha recalculaba `existing.actualMinutes` desde el mismo
      // valor stale de antes del loop, sobreescribiendo por completo lo que
      // el tramo anterior acababa de guardar — la última iteración ganaba y
      // los minutos de los tramos intermedios se perdían en silencio. Acá se
      // acumulan los minutos de TODOS los tramos de esta jornada agrupados
      // por fecha, y recién después de crear los TimeSegment se escribe
      // exactamente un TimeEntry por fecha calendario (nunca uno por tramo).
      const dailyNormalMinutes = new Map<number, number>();
      const lastSegmentByDate = new Map<number, { id: string; startAt: Date; endAt: Date }>();
      const dailyMultiplier = new Map<number, { multiplier: number; rulesNote: string }>();

      for (const segment of input.segments) {
        const { matchedRules, winners, multiplier, conflicting } = specialHours.get(calendarDateKey(segment.date))!;
        const timeSegment = await tx.timeSegment.create({
          data: {
            workShiftId: workShift.id,
            employeeId: input.employeeId,
            date: segment.date,
            fromDateTime: segment.startAt,
            toDateTime: segment.endAt,
            minutes: segment.minutes,
            hourConceptId: segment.hourConceptId,
            hourConceptName: segment.hourConceptName,
            hourConceptRuleId: segment.hourConceptRuleId || null,
            ...(segment.conceptStatus ? { conceptStatus: segment.conceptStatus } : {}),
            isSpecial: matchedRules.length > 0,
            isNight: nightHourConceptIds.has(segment.hourConceptId),
          },
        });
        timeSegments.push(timeSegment);

        // Acumulado, no escrito acá -- un solo createMany después del loop
        // (ver más abajo) en vez de 1 round-trip por regla por segmento.
        pendingRuleApplications.push(...specialHourApplicationRows(timeSegment.id, { matchedRules, winners, conflicting }));

        // DoubleHourRule matchea por fecha calendario completa, nunca por
        // franja horaria (ver docs/decisions/HOURS_GRID_SPECIAL_HOURS_LIQUIDABLE_11A1.md
        // §3.9) — todos los tramos de una misma fecha comparten exactamente
        // el mismo `multiplier`/`matchedRules`, así que sobreescribir acá es
        // seguro y equivalente a calcularlo una sola vez por fecha.
        const rulesNote = specialHoursRulesNote(matchedRules, multiplier, segment.minutes);
        const dateKey = segment.date.getTime();
        dailyNormalMinutes.set(dateKey, (dailyNormalMinutes.get(dateKey) ?? 0) + segment.minutes);
        lastSegmentByDate.set(dateKey, { id: timeSegment.id, startAt: segment.startAt, endAt: segment.endAt });
        dailyMultiplier.set(dateKey, { multiplier, rulesNote });
      }

      const entries = [];
      for (const [dateKey, minutes] of dailyNormalMinutes) {
        if (heldForManualHours || isProtectedDate(new Date(dateKey))) continue;
        const existing = existingByDate.get(dateKey) ?? null;
        // Una corrección ya contempla esta jornada (estaba abierta al
        // corregir): queda como evidencia, la fila no cambia.
        if (existing && baseAccumulation(existing, workShift.id) === "CONTEMPLATED") continue;

        if (existing && existing.status !== "APROBADO" && !editableStatuses.includes(existing.status)) {
          throw new Error(`TIME_ENTRY_LOCKED:${existing.id}`);
        }

        const lastSegment = lastSegmentByDate.get(dateKey)!;
        const { multiplier, rulesNote } = dailyMultiplier.get(dateKey)!;

        const target: ClockNormalEntryTarget = {
          employeeId: input.employeeId,
          normalHourConceptId: input.normalHourConceptId,
          workShiftId: workShift.id,
          source: shiftSource,
          date: new Date(dateKey),
          minutes,
          lastSegment,
          multiplier,
          rulesNote,
        };
        if (existing) {
          const update = { where: { id: existing.id }, data: clockNormalEntryUpdateData(existing, target, "MERGE") };
          if (input.returnEntries === false) await tx.timeEntry.update({ ...update, select: { id: true } });
          else entries.push(await tx.timeEntry.update({ ...update, include: timeEntryInclude }));
        } else {
          const create = { data: clockNormalEntryCreateData(target) };
          if (input.returnEntries === false) await tx.timeEntry.create({ ...create, select: { id: true } });
          else entries.push(await tx.timeEntry.create({ ...create, include: timeEntryInclude }));
        }
      }

      if (pendingRuleApplications.length) {
        await tx.specialHourRuleApplication.createMany({ data: pendingRuleApplications });
      }

      if (input.postProcess) await input.postProcess(tx, { attendancePunchId: endPunchId, workShift });
      if (input.audit) await (input.timingRequestId ? input.audit(tx, workShift, timings) : input.audit(tx, workShift));
      if (input.completeAttempt) await (input.timingRequestId ? input.completeAttempt(tx, workShift, timings) : input.completeAttempt(tx, workShift));
      return { workShift, entries, timeSegments };
      // maxWait: cuánto puede esperar para conseguir una conexión del pool
      // (default 2000ms, mismo valor -- no era el problema real). timeout:
      // presupuesto de ejecución una vez iniciada, subido de 5000ms (default
      // de Prisma, nunca configurado explícitamente en este proyecto) a
      // 10000ms como defensa en profundidad -- secundaria a la reducción de
      // trabajo de arriba, no la solución principal (ver
      // docs/decisions/CLOCK_PHOTO_PUNCH_EXIT_TRANSACTION_13F.md §6/§10).
    }, { timeout: 10_000 });
    markClockPunchQueryPhase("post");
    if (input.timingRequestId) {
      clockPunchMetric({ requestId: input.timingRequestId, phase: "transaction_acquire", durationMs: callbackStartedAt - startedAt });
      clockPunchMetric({ requestId: input.timingRequestId, phase: "audit", durationMs: timings.auditMs });
      clockPunchMetric({ requestId: input.timingRequestId, phase: "attempt_completion", durationMs: timings.attemptCompletionMs });
      clockPunchMetric({ requestId: input.timingRequestId, phase: "transaction_core", durationMs: performance.now() - callbackStartedAt, result: "success" });
    }
    return result;
  },

  // autoApprovedByUserId != null => la edición la hizo RRHH (Etapa 6L.3):
  // aplica/aprueba directo sin importar el status anterior (BORRADOR,
  // EN_REVISION, DEVUELTO o ya APROBADO). Nivel 2/3 no mandan este
  // parámetro, así que el status queda intacto, igual que antes de 6L.3.
  async update(id: string, before: { employeeId: string; hourConceptId: string; date: Date }, input: UpdateTimeEntryInput, autoApprovedByUserId?: string | null) {
    const date = input.date || before.date;
    const hours = input.hours;
    const minutes = hours === undefined ? undefined : input.minutes ?? minutesFromHours(hours);
    // Etapa 11A: se re-resuelve el multiplicador contra la fecha efectiva en
    // cada edición manual (mismo criterio "se corrige al tocar la fila" ya
    // usado por el fichador desde 8F, no un recálculo retroactivo masivo) —
    // así una corrección de una carga manual ya existente también queda
    // alineada con las reglas de Horas Especiales vigentes hoy.
    const appliedMultiplier = await resolveDoubleHourMultiplierForManualEntry(before.employeeId, date);
    // D-5: un período protegido rechaza la edición para todos los niveles
    // (`explicitCorrection: false`): hay que reabrirlo antes de corregir.
    return prisma.$transaction(async (tx) => {
      await assertClosurePeriodsWritable(tx, [
        { employeeId: before.employeeId, period: periodFromCalendarDate(before.date) },
        { employeeId: before.employeeId, period: periodFromCalendarDate(date) },
      ], { explicitCorrection: false, message: "El período está cerrado. Reabrilo antes de modificar horas." });
      // MANUAL_HOURS_VS_CLOCK_PUNCH.md: el mismo lock persona+día que la carga,
      // la salida del fichador y el alta manual de jornadas, para la fecha
      // anterior y la nueva. Una salida concurrente ve la corrección ya
      // escrita (y queda en revisión) o la corrección espera a la salida.
      await lockEmployeeDays(tx, [
        { employeeId: before.employeeId, dateKey: calendarDateKey(before.date) },
        { employeeId: before.employeeId, dateKey: calendarDateKey(date) },
      ]);
      const correctedAt = new Date();
      const changesHours = hours !== undefined && minutes !== undefined;
      const movesRow = (input.date !== undefined && calendarDateKey(date) !== calendarDateKey(before.date))
        || (input.hourConceptId !== undefined && input.hourConceptId !== before.hourConceptId);
      const updated = await tx.timeEntry.update({
      where: { id },
      data: {
        ...(input.hourConceptId !== undefined ? { hourConceptId: input.hourConceptId } : {}),
        ...(input.date !== undefined ? { date, period: periodFromCalendarDate(date), day: dayOfMonthFromCalendarDate(date) } : {}),
        // `source` = canal que fijó el valor vigente de las horas: una persona
        // que corrige las horas las vuelve ADMIN (reconocidas), aunque la fila
        // haya nacido de una fichada. Así un franco distingue horas
        // automáticas de reconocidas (docs/decisions/EMPLOYEE_DAY_OFF.md §7.1);
        // workShiftId/timeSegmentId conservan el vínculo con la evidencia.
        // actualMinutes acompaña a totalMinutes (alias de minutos reales,
        // HORAS_ESPECIALES_8F.md): antes quedaba con el valor de la fichada y
        // el alta manual de jornadas sumaba desde ahí, descartando la corrección.
        ...(hours !== undefined && minutes !== undefined ? { hours, totalMinutes: minutes, actualMinutes: minutes, source: "ADMIN" as const } : {}),
        appliedMultiplier,
        ...(input.observation !== undefined ? { observation: input.observation || null } : {}),
        ...(autoApprovedByUserId ? { status: "APROBADO", approvedByUserId: autoApprovedByUserId, approvedAt: new Date(), rejectedAt: null } : {}),
        ...(changesHours || movesRow ? { accumulationTrackedAt: correctedAt } : {}),
      },
      include: timeEntryInclude,
    });
      // MANUAL_BREAKDOWN_PRECEDENCE.md: corregir las Horas base (o mover la
      // fila a otra fecha) fija el total de esa fecha hasta ahora; renueva el
      // punto de corte. Editar sólo la observación o la novedad no es una
      // corrección. Una fila que deja de ser Horas base pierde su corte.
      if (changesHours || movesRow) {
        if (updated.hourConcept.systemRole === "NORMAL_BASE") {
          await recordManualCorrection(tx, { timeEntryId: id }, {
            employeeId: before.employeeId, dateKey: calendarDateKey(date), baselineMinutes: updated.totalMinutes, now: correctedAt, resetCoverage: movesRow,
          });
        } else {
          await tx.manualHoursCorrection.deleteMany({ where: { timeEntryId: id } });
        }
      }
      return updated;
    });
  },

};
