import type { Prisma, WorkShiftStatus } from "@prisma/client";
import { argentinaCalendarDate, argentinaDayRange, calendarDateKey, nextCalendarDateKey, periodCalendarBounds, previousCalendarDateKey } from "../../shared/datetime/argentinaTime";
import { prisma, type PrismaTransactionClient } from "../../shared/prisma/client";
import { workShiftOperationalDateKey } from "../shifts/workShiftEvaluation.service";
import { ACTIVE_DAY_OFF } from "./dayOffFilters";
import {
  accountingBaseEntrySelect,
  accountingBreakdownSelect,
  applyDayOffExclusions,
  CLOCK_TIME_ENTRY_SOURCES,
  countedBreakdownStatusWhere,
  dayOffKey,
  resolveEffectiveBreakdowns,
  toAccountingBaseEntry,
  toAccountingBreakdown,
  type DayOffAccountingIndex,
} from "../time-entries/workedTimeAccounting";

/**
 * Índice de francos que consume la contabilidad única
 * (docs/decisions/EMPLOYEE_DAY_OFF.md §7.2). Sólo los francos históricos
 * (`excludesAutomaticHours`) excluyen horas; los individuales nuevos (§20)
 * computan normalmente y sólo aportan su marca y la evidencia de actividad. Sin francos activos en el rango
 * hace UNA consulta; con francos, una más para las jornadas de esas fechas.
 * Nunca escribe: la exclusión de horas automáticas se deriva al leer.
 */

type Db = Pick<PrismaTransactionClient, "employeeDayOff" | "workShift" | "manualHoursCorrectionShift">;

const DAY_MS = 86_400_000;

// Jornadas cuyos tramos cargaron Horas base (closeOpenWorkShift). OBSERVADO
// incluye las observadas por RRHH, que conservan sus horas.
const LOADED_SHIFT_STATUSES: ReadonlySet<WorkShiftStatus> = new Set(["PROCESADO", "OBSERVADO"]);

export type DayOffAccountingScope = {
  employeeIds?: string[];
  employeeWhere?: Prisma.EmployeeWhereInput;
  // Rango calendario [from, to) de las filas a contabilizar; sin rango, todos
  // los francos activos del alcance (vista "Por persona" sin período).
  from?: Date;
  to?: Date;
};

export type DayOffActivity = {
  id: string;
  employeeId: string;
  dateKey: string;
  notes: string | null;
  /** Franco histórico (§1–§19): sus horas del fichador no computan. */
  excludesAutomaticHours: boolean;
  // Jornadas del fichador de esa fecha operativa y sus minutos registrados
  // (evidencia; lo que computa lo dice la contabilidad).
  activityShifts: number;
  activityMinutes: number;
};

export type DayOffAccounting = DayOffAccountingIndex & { dayOffs: DayOffActivity[] };

export const emptyDayOffAccounting = (): DayOffAccounting => ({ excludedBaseMinutes: new Map(), excludedWorkShiftIds: new Set(), dayOffDates: new Set(), dayOffs: [] });

export async function loadDayOffAccounting(scope: DayOffAccountingScope, db: Db = prisma): Promise<DayOffAccounting> {
  if (scope.employeeIds && !scope.employeeIds.length) return emptyDayOffAccounting();

  // Un día de margen a cada lado: una noche en franco del día anterior al
  // rango descuenta lo que cae el primer día, y un ingreso anticipado del
  // último día puede pertenecer a la fecha siguiente.
  const dateWhere = scope.from || scope.to
    ? { date: { ...(scope.from ? { gte: new Date(scope.from.getTime() - DAY_MS) } : {}), ...(scope.to ? { lt: new Date(scope.to.getTime() + DAY_MS) } : {}) } }
    : {};
  const rows = await db.employeeDayOff.findMany({
    where: {
      ...ACTIVE_DAY_OFF,
      ...(scope.employeeIds ? { employeeId: { in: scope.employeeIds } } : {}),
      ...(scope.employeeWhere ? { employee: scope.employeeWhere } : {}),
      ...dateWhere,
    },
    select: { id: true, employeeId: true, date: true, notes: true, excludesAutomaticHours: true },
  });
  if (!rows.length) return emptyDayOffAccounting();

  const dayOffs = new Map<string, DayOffActivity>(rows.map((row) => {
    const dateKey = calendarDateKey(row.date);
    return [dayOffKey(row.employeeId, dateKey), { id: row.id, employeeId: row.employeeId, dateKey, notes: row.notes, excludesAutomaticHours: row.excludesAutomaticHours, activityShifts: 0, activityMinutes: 0 }];
  }));
  const dateKeys = [...dayOffs.values()].map((item) => item.dateKey).sort();
  const shifts = await db.workShift.findMany({
    where: {
      employeeId: { in: [...new Set(rows.map((row) => row.employeeId))] },
      // Lo registrado a mano por un responsable nunca es "actividad automática".
      source: { not: "ADMIN" },
      startAt: { gte: argentinaDayRange(previousCalendarDateKey(dateKeys[0]!)).startAt, lt: argentinaDayRange(nextCalendarDateKey(dateKeys.at(-1)!)).endAt },
    },
    select: {
      id: true,
      employeeId: true,
      startAt: true,
      status: true,
      shiftTemplate: { select: { startTime: true, endTime: true, crossesMidnight: true } },
      scheduledStartAt: true,
      timeSegments: { select: { date: true, minutes: true } },
    },
  });

  // MANUAL_BREAKDOWN_PRECEDENCE.md: los tramos de una jornada que una
  // corrección de Horas base de esa fecha ya contempla están dentro del total
  // fijado por la persona (horas reconocidas): no se descuentan otra vez.
  // Sólo correcciones de Horas base (NORMAL_BASE): corregir un concepto nunca
  // reconoce Horas base de un franco.
  const contemplated = new Set<string>();
  if (shifts.length) {
    const coverage = await db.manualHoursCorrectionShift.findMany({
      where: { workShiftId: { in: shifts.map((shift) => shift.id) }, correction: { timeEntry: { is: { hourConcept: { systemRole: "NORMAL_BASE" } } } } },
      select: { workShiftId: true, correction: { select: { timeEntry: { select: { date: true } } } } },
    });
    for (const item of coverage) {
      if (item.correction.timeEntry) contemplated.add(`${item.workShiftId}|${calendarDateKey(item.correction.timeEntry.date)}`);
    }
  }

  const excludedBaseMinutes = new Map<string, number>();
  const excludedWorkShiftIds = new Set<string>();
  for (const shift of shifts) {
    const dayOff = dayOffs.get(dayOffKey(shift.employeeId, workShiftOperationalDateKey(shift.startAt, shift.shiftTemplate, shift.scheduledStartAt)));
    if (!dayOff) continue;
    const loaded = LOADED_SHIFT_STATUSES.has(shift.status);
    dayOff.activityShifts += 1;
    if (dayOff.excludesAutomaticHours) excludedWorkShiftIds.add(shift.id);
    for (const segment of shift.timeSegments) {
      dayOff.activityMinutes += segment.minutes;
      if (!dayOff.excludesAutomaticHours || !loaded || contemplated.has(`${shift.id}|${calendarDateKey(segment.date)}`)) continue;
      const key = dayOffKey(shift.employeeId, calendarDateKey(segment.date));
      excludedBaseMinutes.set(key, (excludedBaseMinutes.get(key) ?? 0) + segment.minutes);
    }
  }

  const legacyKeys = [...dayOffs.entries()].filter(([, item]) => item.excludesAutomaticHours).map(([key]) => key);
  return { excludedBaseMinutes, excludedWorkShiftIds, dayOffDates: new Set(legacyKeys), dayOffs: [...dayOffs.values()] };
}

/** Francos del índice que caen en [from, to) (los del margen sólo sirven para excluir). */
export function dayOffsWithin(accounting: DayOffAccounting, from: Date, to: Date) {
  const fromKey = calendarDateKey(from);
  const toKey = calendarDateKey(to);
  return accounting.dayOffs.filter((item) => item.dateKey >= fromKey && item.dateKey < toKey);
}

/**
 * Franco a mostrar en la grilla horaria. MANUAL: franco histórico (§1–§19),
 * conserva su contabilidad (§7). INDIVIDUAL: franco individual nuevo (§20) y
 * ROTATION: descanso de la rotación — ambos sólo marcan: sus horas computan
 * normalmente y nunca entran en el índice de exclusión.
 */
export type DayOffMark = Omit<DayOffActivity, "id" | "excludesAutomaticHours"> & { source: "MANUAL" | "INDIVIDUAL" | "ROTATION" };

/** Francos manuales del índice más los de rotación (`employeeId|dateKey`) en [from, to). Si coinciden, gana el manual. */
export function dayOffMarksWithin(accounting: DayOffAccounting, rotationRestKeys: ReadonlySet<string>, from: Date, to: Date): DayOffMark[] {
  const manual = dayOffsWithin(accounting, from, to);
  const marks: DayOffMark[] = manual.map(({ id: _id, excludesAutomaticHours, ...item }) => ({ ...item, source: excludesAutomaticHours ? "MANUAL" : "INDIVIDUAL" }));
  const manualKeys = new Set(manual.map((item) => dayOffKey(item.employeeId, item.dateKey)));
  const fromKey = calendarDateKey(from);
  const toKey = calendarDateKey(to);
  for (const key of rotationRestKeys) {
    if (manualKeys.has(key)) continue;
    const [employeeId, dateKey] = key.split("|") as [string, string];
    if (dateKey >= fromKey && dateKey < toKey) marks.push({ employeeId, dateKey, notes: null, activityShifts: 0, activityMinutes: 0, source: "ROTATION" });
  }
  return marks;
}

function employeesByDate(keys: Iterable<string>) {
  const byDate = new Map<string, string[]>();
  for (const key of keys) {
    const [employeeId, dateKey] = key.split("|") as [string, string];
    byDate.set(dateKey, [...(byDate.get(dateKey) ?? []), employeeId]);
  }
  return [...byDate.entries()].map(([dateKey, employeeIds]) => ({ date: argentinaCalendarDate(dateKey), employeeId: { in: employeeIds } }));
}

/**
 * Minutos que no computan por francos en un agregado SQL de período (resumen
 * de Carga de horas y "Horas cargadas" del dashboard), con el mismo criterio
 * de estado que esos agregados (base APROBADO/EN_REVISION, adicionales sin
 * RECHAZADO). Sin francos en el período: 1 consulta y cero. Con francos lee
 * sólo las filas automáticas de esas fechas/jornadas y aplica la MISMA regla
 * que la grilla (`applyDayOffExclusions`).
 */
export async function periodDayOffUncountedMinutes(period: string, employeeWhere: Prisma.EmployeeWhereInput, db: Db & Pick<PrismaTransactionClient, "timeEntry" | "hourConceptBreakdown"> = prisma) {
  const { start, end } = periodCalendarBounds(period);
  const dayOffs = await loadDayOffAccounting({ employeeWhere, from: start, to: end }, db);
  if (!dayOffs.excludedBaseMinutes.size && !dayOffs.dayOffDates.size) return { baseMinutes: 0, additiveMinutes: 0 };

  const baseScopes = employeesByDate(dayOffs.excludedBaseMinutes.keys());
  const breakdownScopes = [
    ...(dayOffs.excludedWorkShiftIds.size ? [{ workShiftId: { in: [...dayOffs.excludedWorkShiftIds] } }] : []),
    ...employeesByDate(dayOffs.dayOffDates).map((scope) => ({ ...scope, workShiftId: null })),
  ];
  const [entries, breakdowns] = await Promise.all([
    baseScopes.length
      ? db.timeEntry.findMany({
          // Mismas filas descontables que `toAccountingBaseEntry`
          // (dayOffExcludable): del fichador o escritas con la regla de
          // punto de corte, sin importar quién cargó la última jornada.
          where: {
            period, status: { in: ["APROBADO", "EN_REVISION"] }, hourConcept: { systemRole: "NORMAL_BASE" },
            AND: [{ OR: [{ source: { in: [...CLOCK_TIME_ENTRY_SOURCES] } }, { accumulationTrackedAt: { not: null } }] }, { OR: baseScopes }],
          },
          select: accountingBaseEntrySelect,
        })
      : Promise.resolve([]),
    db.hourConceptBreakdown.findMany({
      where: { period, source: "AUTOMATIC", status: countedBreakdownStatusWhere, hourConcept: { workTreatment: "ADDITIVE_TO_WORKED_TOTAL" }, OR: breakdownScopes },
      select: accountingBreakdownSelect,
    }),
  ]);
  const applied = applyDayOffExclusions(entries.map(toAccountingBaseEntry), breakdowns.map(toAccountingBreakdown), dayOffs);
  // Un AUTOMATIC desplazado por una corrección MANUAL del mismo concepto y
  // fecha ya no computa (MANUAL_BREAKDOWN_PRECEDENCE.md): no se descuenta otra
  // vez. 1 consulta más, sólo si el franco excluyó algún adicional.
  let excludedBreakdowns = applied.excludedBreakdowns;
  if (excludedBreakdowns.length) {
    const manual = await db.hourConceptBreakdown.findMany({
      where: {
        period,
        source: "MANUAL",
        status: countedBreakdownStatusWhere,
        hourConcept: { workTreatment: "ADDITIVE_TO_WORKED_TOTAL" },
        OR: employeesByDate(new Set(excludedBreakdowns.map((item) => dayOffKey(item.employeeId, item.dateKey!)))),
      },
      select: accountingBreakdownSelect,
    });
    excludedBreakdowns = resolveEffectiveBreakdowns([...manual.map(toAccountingBreakdown), ...excludedBreakdowns]).effective.filter((item) => item.automatic);
  }
  return {
    baseMinutes: applied.uncountedBase.reduce((sum, item) => sum + item.minutes, 0),
    additiveMinutes: excludedBreakdowns.reduce((sum, item) => sum + item.minutes, 0),
  };
}
