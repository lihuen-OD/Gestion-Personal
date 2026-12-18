import type { Prisma, WorkShiftSource } from "@prisma/client";
import { argentinaCalendarDate, argentinaDateKey, argentinaDayRange, calendarDateKey, nextCalendarDateKey, previousCalendarDateKey } from "../../shared/datetime/argentinaTime";
import type { PrismaTransactionClient } from "../../shared/prisma/client";
import { isAutomaticTimeEntrySource } from "./workedTimeAccounting";

/**
 * Corrección manual con punto de corte (docs/decisions/MANUAL_BREAKDOWN_PRECEDENCE.md).
 *
 * Tres operaciones distintas:
 *  - una jornada del fichador y una jornada cargada a mano ACUMULAN horas;
 *  - una corrección manual (Horas base o concepto) FIJA el total de una
 *    persona+fecha+concepto hasta ese momento.
 *
 * La corrección guarda la identidad de las jornadas que ese total ya
 * contempla (`ManualHoursCorrectionShift`). Una jornada contemplada nunca
 * vuelve a computar —aunque se recalcule, se reprocese o cierre después—, y
 * cualquier otra jornada se acumula encima. La identidad es la jornada
 * (`WorkShift.id`), no una fecha ni los minutos: los tramos y desgloses
 * automáticos se regeneran con ids nuevos, la jornada no.
 */

export type ManualCorrectionTarget = { timeEntryId: string } | { breakdownId: string };

/** Lo que hace falta leer de una corrección para decidir (select de Prisma). */
export const manualCorrectionSelect = {
  manualCorrection: { select: { baselineMinutes: true, coveredShifts: { select: { workShiftId: true } } } },
} as const;

export type ManualCorrectionRead = { baselineMinutes: number | null; coveredShifts: Array<{ workShiftId: string }> } | null;

export function coveredShiftIds(correction: ManualCorrectionRead | undefined): ReadonlySet<string> | null {
  return correction ? new Set(correction.coveredShifts.map((item) => item.workShiftId)) : null;
}

/**
 * Jornadas que una corrección de `dateKey` contempla en este instante:
 *  - las que ya tienen tramos en esa fecha (cualquier estado: también las
 *    retenidas, que la persona ve en Asistencia), y
 *  - las abiertas sin salida (abiertas o vencidas por falta de salida) que
 *    empezaron ese día o el anterior (una nocturna): la corrección fija el
 *    total de ese día, también lo que esa jornada todavía no cargó. Si cierra
 *    después, sus minutos no se suman otra vez.
 * Una jornada que se registra después (otra fichada, una carga a mano o una
 * fichada que llega tarde) no está acá: se acumula.
 */
export async function contemplatedShiftIds(
  db: Pick<PrismaTransactionClient, "workShift">,
  input: { employeeId: string; dateKey: string; now: Date },
): Promise<string[]> {
  const date = argentinaCalendarDate(input.dateKey);
  // Una sola consulta (corre dentro de transacciones: cada consulta es un
  // viaje secuencial a la base): jornadas con tramos ese día u abiertas.
  const shifts = await db.workShift.findMany({
    where: {
      employeeId: input.employeeId,
      OR: [
        { timeSegments: { some: { date } } },
        { endAt: null, startAt: { gte: argentinaDayRange(previousCalendarDateKey(input.dateKey)).startAt, lt: argentinaDayRange(input.dateKey).endAt, lte: input.now } },
      ],
    },
    select: { id: true },
  });
  return shifts.map((shift) => shift.id).sort();
}

export async function contemplatedShiftIdsByDate(
  db: Pick<PrismaTransactionClient, "timeSegment" | "workShift">,
  employeeId: string,
  from: string,
  until: string,
  now = new Date(),
): Promise<Map<string, string[]>> {
  return (await contemplatedShiftIdsByEmployee(db, [employeeId], from, until, now)).get(employeeId) ?? new Map();
}

/** Igual que `contemplatedShiftIdsByDate`, para varios legajos en las mismas dos consultas. */
export async function contemplatedShiftIdsByEmployee(
  db: Pick<PrismaTransactionClient, "timeSegment" | "workShift">,
  employeeIds: string[],
  from: string,
  until: string,
  now = new Date(),
): Promise<Map<string, Map<string, string[]>>> {
  const employeeId = { in: employeeIds };
  const [segments, open] = await Promise.all([
    db.timeSegment.findMany({
      where: { employeeId, date: { gte: argentinaCalendarDate(from), lt: argentinaCalendarDate(until) } },
      select: { employeeId: true, date: true, workShiftId: true },
      distinct: ["employeeId", "date", "workShiftId"],
    }),
    db.workShift.findMany({
      where: {
        employeeId,
        endAt: null,
        startAt: { gte: argentinaDayRange(previousCalendarDateKey(from)).startAt, lt: argentinaDayRange(until).startAt, lte: now },
      },
      select: { id: true, employeeId: true, startAt: true },
    }),
  ]);
  const byEmployee = new Map<string, Map<string, Set<string>>>();
  function add(employeeId: string, dateKey: string, shiftId: string) {
    if (dateKey < from || dateKey >= until) return;
    const byDate = byEmployee.get(employeeId) ?? new Map<string, Set<string>>();
    const ids = byDate.get(dateKey) ?? new Set<string>();
    ids.add(shiftId);
    byDate.set(dateKey, ids);
    byEmployee.set(employeeId, byDate);
  }
  for (const segment of segments) add(segment.employeeId, calendarDateKey(segment.date), segment.workShiftId);
  for (const shift of open) {
    const dateKey = argentinaDateKey(shift.startAt);
    add(shift.employeeId, dateKey, shift.id);
    add(shift.employeeId, nextCalendarDateKey(dateKey), shift.id);
  }
  return new Map([...byEmployee].map(([employeeId, byDate]) => [employeeId, new Map([...byDate].map(([dateKey, ids]) => [dateKey, [...ids].sort()]))]));
}

/**
 * Registra (o renueva) el punto de corte de una corrección. Sólo para Horas
 * base (NORMAL_BASE) o filas MANUAL de conceptos: un TimeEntry de un concepto
 * adicional no acumula jornadas y no lleva punto de corte. Corre dentro de
 * la transacción de la corrección y con el lock persona+día tomado: una
 * salida del fichador concurrente o terminó antes (sus tramos ya están y
 * queda contemplada) o espera y se acumula. Las correcciones sucesivas
 * agregan jornadas a las ya contempladas (nunca sacan: una jornada que ya
 * computó dentro de un total no vuelve a sumarse); `resetCoverage` sólo al
 * mover una fila a otra fecha.
 */
export async function recordManualCorrection(
  tx: Pick<PrismaTransactionClient, "workShift" | "timeEntry" | "manualHoursCorrection" | "manualHoursCorrectionShift">,
  target: ManualCorrectionTarget,
  input: { employeeId: string; dateKey: string; baselineMinutes: number | null; now?: Date; resetCoverage?: boolean; shiftIds?: string[] },
) {
  const now = input.now ?? new Date();
  const shiftIds = input.shiftIds ?? await contemplatedShiftIds(tx, { employeeId: input.employeeId, dateKey: input.dateKey, now });
  const correction = await tx.manualHoursCorrection.upsert({
    where: target,
    create: { ...target, baselineMinutes: input.baselineMinutes, correctedAt: now },
    update: { baselineMinutes: input.baselineMinutes, correctedAt: now },
    select: { id: true },
  });
  // Invariante: una fila de Horas base con corrección queda marcada como
  // acumulativa (contabilidad de francos: `dayOffExcludable`), aunque la
  // corrección no cambie sus horas (decisión MANTENER de una revisión).
  if ("timeEntryId" in target) {
    await tx.timeEntry.updateMany({ where: { id: target.timeEntryId, accumulationTrackedAt: null }, data: { accumulationTrackedAt: now } });
  }
  if (input.resetCoverage) await tx.manualHoursCorrectionShift.deleteMany({ where: { correctionId: correction.id } });
  if (shiftIds.length) {
    await tx.manualHoursCorrectionShift.createMany({
      data: shiftIds.map((workShiftId) => ({ correctionId: correction.id, workShiftId })),
      skipDuplicates: true,
    });
  }
  return { correctionId: correction.id, coveredShiftIds: shiftIds };
}

/**
 * Filas de Horas base que la reconciliación 15M.4 analiza: las vinculadas a
 * una jornada y las que tienen corrección con punto de corte aunque no estén
 * vinculadas (una carga mientras la jornada estaba abierta: la jornada quedó
 * contemplada y la fila no se tocó). Una carga histórica sin vínculo ni corte
 * sigue afuera (la protege el guard de MISSING_TIME_ENTRY).
 */
export const reconcilableBaseRowWhere = {
  OR: [{ workShiftId: { not: null } }, { manualCorrection: { isNot: null } }],
} satisfies Prisma.TimeEntryWhereInput;

export type BaseRowForAccumulation = {
  source: WorkShiftSource | null;
  accumulationTrackedAt: Date | null;
  manualCorrection?: ManualCorrectionRead;
};

/**
 * Qué hace una jornada con la fila de Horas base existente de una fecha:
 *  - ADD: se acumula (jornadas del fichador, jornadas cargadas a mano y
 *    cualquier jornada nueva después de una corrección);
 *  - CONTEMPLATED: la corrección vigente ya la contempla; la jornada queda
 *    como evidencia y la fila no cambia;
 *  - LEGACY_REVIEW: fila fijada por una persona ANTES de esta regla (sin
 *    corrección registrada ni composición conocida): no se puede saber si la
 *    jornada ya estaba incluida, así que va a la revisión existente
 *    (MANUAL_HOURS_VS_CLOCK_PUNCH.md) en vez de sumarse a ciegas.
 */
export function baseAccumulation(row: BaseRowForAccumulation, workShiftId: string): "ADD" | "CONTEMPLATED" | "LEGACY_REVIEW" {
  const covered = coveredShiftIds(row.manualCorrection);
  if (covered) return covered.has(workShiftId) ? "CONTEMPLATED" : "ADD";
  if (isAutomaticTimeEntrySource(row.source) || row.accumulationTrackedAt) return "ADD";
  return "LEGACY_REVIEW";
}

/** Filas anteriores a la regla que una persona fijó a mano (ver `baseAccumulation`). */
export function isLegacyManualBaseRow(row: BaseRowForAccumulation) {
  return !row.manualCorrection && !row.accumulationTrackedAt && !isAutomaticTimeEntrySource(row.source);
}

/**
 * Horas base que corresponden a una fecha según la evidencia
 * (reconciliación 15M.4): sin corrección, la suma de los tramos de sus
 * jornadas; con corrección, el valor que fijó más los tramos de las jornadas
 * que no contempla. Así recalcular un día corregido nunca pierde la
 * corrección ni vuelve a sumar lo que ya contemplaba.
 */
export function expectedBaseMinutes(segments: Array<{ workShiftId: string; minutes: number }>, correction: ManualCorrectionRead | undefined) {
  const covered = coveredShiftIds(correction);
  const accumulated = segments.filter((segment) => !covered?.has(segment.workShiftId)).reduce((sum, segment) => sum + segment.minutes, 0);
  return (correction?.baselineMinutes ?? 0) + accumulated;
}
