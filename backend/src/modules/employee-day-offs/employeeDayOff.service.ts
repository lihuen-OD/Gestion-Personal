import { randomUUID } from "node:crypto";
import { Prisma, type EmployeeDayOffKind, type EmployeeDayOffStatus } from "@prisma/client";
import { formatEmployeeReference, loadEmployeeReferences } from "../../shared/audit/employeeReference";
import { argentinaCalendarDate, calendarDateKey, formatArgentinaDate, nextCalendarDateKey, periodCalendarBounds, periodFromCalendarDate, previousCalendarDateKey } from "../../shared/datetime/argentinaTime";
import { AppError } from "../../shared/errors/AppError";
import { isMonthlyClosureLocked } from "../../shared/monthlyClosure/closureLock";
import { assertPeriodsNotClosed } from "../../shared/monthlyClosure/protectedPeriodCorrection";
import { prisma, type PrismaTransactionClient } from "../../shared/prisma/client";
import type { AuditContext, RegisterAuditInput } from "../audit/audit.service";
import { auditService } from "../audit/audit.service";
import { employeeAccessWhere } from "../employees/employeeAccess";
import { lockEmployeeCoverage } from "../novelties/noveltyCoverage.service";
import { auditNoveltyCoverageRecalculation, recalculateNoveltyCoverage, type NoveltyCoverageRecalculation } from "../novelties/noveltyCoverageRecalculation";
import { effectiveBlocksAround, resolveRotationObligations, type RotationObligation } from "../shifts/rotationObligation.service";
import { loadHolidayObligations } from "../shifts/holidayObligation";
import { templateSchedule } from "../shifts/rotationPlan";
import { auditClosureRecalculations } from "../workforce-management/closureRecalculationAudit";
import { findClosuresForEmployeePeriods, rebuildClosureSnapshots, type RebuiltClosureSnapshot } from "../workforce-management/closureSnapshot";
import { lockEmployeeDays } from "./employeeDayLock";
import { ensureDayOffActivityAlert, findClockWorkShiftsForOperationalDate, resolveDayOffActivityAlerts } from "./employeeDayOffActivity";
import { employeeDayOffRepository, type EmployeeDayOffRow } from "./employeeDayOff.repository";
import type { EmployeeDayOffsByDateQuery, ListEmployeeDayOffsQuery, SaveEmployeeDayOffsInput, TransferEmployeeDayOffInput } from "./employeeDayOff.schemas";

/**
 * Gestión individual de francos (docs/decisions/EMPLOYEE_DAY_OFF.md §20).
 * Una fila por persona + fecha, nunca borrada:
 *   - DAY_OFF ACTIVO: franco de la persona (sus horas trabajadas computan; las
 *     filas históricas con `excludesAutomaticHours` conservan §1–§19).
 *   - WORKDAY ACTIVO: quita el Descanso de su rotación (con 0..N turnos).
 *   - CANCELADO: rige la rotación / el turno fijo.
 * Las excepciones prevalecen sobre la rotación y sólo afectan a esa persona.
 */

// Mismo presupuesto que la convocatoria a feriado: alertas, incidentes,
// cobertura y snapshots se recalculan dentro de la transacción del guardado.
const DAY_OFF_TRANSACTION_OPTIONS = { timeout: 30_000 };

type Tx = PrismaTransactionClient;
type ChangeKind = "CREATE" | "ACTIVATE" | "DEACTIVATE" | "UPDATE";
type RowState = { status: EmployeeDayOffStatus; kind: EmployeeDayOffKind; templateIds: string[]; notes: string | null; excludesAutomaticHours: boolean };
type Request = { employeeId: string; dateKey: string; dayOff: boolean; templateIds: string[]; notes?: string | null };
type Transfer = { id: string; fromDate: string; toDate: string };

function mapPrismaError(error: unknown): never {
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    if (error.code === "P2003") throw new AppError("Empleado, turno o usuario relacionado inexistente", 400, "RELATION_CONSTRAINT");
    // El advisory lock por empleado + fecha ya serializa los guardados; esto
    // sólo traduce la garantía final del @@unique si algo la alcanzara.
    if (error.code === "P2002") throw new AppError("El franco de esa persona para esa fecha se guardó en paralelo. Volvé a intentar.", 409, "DAY_OFF_CONCURRENT_UPDATE");
  }
  throw error;
}

const isActiveDayOff = (state: Pick<RowState, "status" | "kind"> | null | undefined) => state?.status === "ACTIVO" && state.kind === "DAY_OFF";
const isActiveWorkday = (state: Pick<RowState, "status" | "kind"> | null | undefined) => state?.status === "ACTIVO" && state.kind === "WORKDAY";
/** ¿Es franco ese día? Excepción DAY_OFF, o Descanso efectivo de la rotación sin excepción WORKDAY. */
const isFranco = (state: Pick<RowState, "status" | "kind"> | null | undefined, rotationRest: boolean) => isActiveDayOff(state) || (rotationRest && !isActiveWorkday(state));

function stateOf(row: EmployeeDayOffRow): RowState {
  return { status: row.status, kind: row.kind, templateIds: row.blocks.map((block) => block.shiftTemplate.id), notes: row.notes, excludesAutomaticHours: row.excludesAutomaticHours };
}

function sameState(left: RowState, right: RowState) {
  return left.status === right.status && left.kind === right.kind && (left.notes ?? null) === (right.notes ?? null) && left.templateIds.join(",") === right.templateIds.join(",");
}

const blocksRejected = () => new AppError("Sólo se elige horario al quitar un franco de la rotación: un franco no tiene turnos.", 422, "DAY_OFF_BLOCKS_NOT_ALLOWED");

/** Estado siguiente de la fila (null = no hace falta escribir nada). */
function nextState(existing: RowState | null, rotationRest: boolean, request: Request): RowState | null {
  const notes = request.notes === undefined ? existing?.notes ?? null : request.notes?.trim() || null;
  const fresh = (status: EmployeeDayOffStatus, kind: EmployeeDayOffKind, templateIds: string[] = []): RowState => ({ status, kind, templateIds, notes, excludesAutomaticHours: false });
  if (request.dayOff) {
    if (request.templateIds.length) throw blocksRejected();
    // Un franco ya activo sólo puede cambiar su nota; conserva su contabilidad (histórica o nueva).
    if (isActiveDayOff(existing)) return { ...existing!, notes };
    if (rotationRest) return isActiveWorkday(existing) ? fresh("CANCELADO", "WORKDAY") : null;
    return fresh("ACTIVO", "DAY_OFF");
  }
  if (isActiveDayOff(existing)) {
    if (rotationRest) return fresh("ACTIVO", "WORKDAY", request.templateIds);
    if (request.templateIds.length) throw blocksRejected();
    return { ...existing!, status: "CANCELADO", notes };
  }
  if (rotationRest || isActiveWorkday(existing)) return fresh("ACTIVO", "WORKDAY", request.templateIds);
  if (request.templateIds.length) throw blocksRejected();
  return null;
}

function scheduleText(row: EmployeeDayOffRow) {
  if (!row.blocks.length) return "sin horario programado";
  return `con ${row.blocks.map((block) => `${block.shiftTemplate.code} (${block.shiftTemplate.startTime}–${block.shiftTemplate.endTime})`).join(" + ")}`;
}

function describe(input: { row: EmployeeDayOffRow; wasFranco: boolean; isFranco: boolean; dateLabel: string; transfer: Transfer | null }) {
  const reference = formatEmployeeReference(input.row.employee);
  const { row, dateLabel } = input;
  let text: string;
  if (!input.wasFranco && input.isFranco) text = row.kind === "WORKDAY" ? `Se restituyó el franco de rotación de ${reference} para el ${dateLabel}.` : `Se asignó franco a ${reference} para el ${dateLabel}.`;
  else if (input.wasFranco && !input.isFranco) text = row.kind === "WORKDAY" ? `Se quitó el franco de rotación de ${reference} para el ${dateLabel}; trabaja ${scheduleText(row)}.` : `Se quitó el franco de ${reference} para el ${dateLabel}.`;
  else text = row.kind === "WORKDAY" && row.status === "ACTIVO" ? `Se actualizó el horario de ${reference} para el ${dateLabel}: trabaja ${scheduleText(row)}.` : `Se actualizó la nota del franco de ${reference} para el ${dateLabel}.`;
  return input.transfer ? `${text} Traslado de franco del ${formatArgentinaDate(input.transfer.fromDate)} al ${formatArgentinaDate(input.transfer.toDate)}.` : text;
}

export function toItem(row: EmployeeDayOffRow) {
  return {
    id: row.id,
    employeeId: row.employeeId,
    date: row.date.toISOString().slice(0, 10),
    status: row.status,
    kind: row.kind,
    excludesAutomaticHours: row.excludesAutomaticHours,
    transferId: row.transferId,
    notes: row.notes,
    blocks: row.blocks.map((block) => ({ blockIndex: block.blockIndex, shiftTemplate: block.shiftTemplate })),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    employee: row.employee,
  };
}

/**
 * Descanso EFECTIVO de la rotación (mismo criterio que `isRotationRestDay`):
 * Descanso en la grilla que no reemplaza nada de mayor precedencia que las
 * excepciones individuales — feriado no convocado, convocatoria (con o sin
 * plantilla) o régimen SIN_TURNO. Esas reglas preceden al franco y al WORKDAY
 * en el resolver, así que se leen igual con o sin excepción guardada.
 */
function isEffectiveRest(obligation: Pick<RotationObligation, "plan" | "resolution"> | undefined, holidayWork: boolean) {
  if (obligation?.plan.kind !== "REST" || holidayWork) return false;
  const { reason, source } = obligation.resolution;
  return reason !== "HOLIDAY_NOT_CONVOKED" && reason !== "REGIME_SIN_TURNO" && source !== "HOLIDAY_CONVOCATION";
}

/** Descansos efectivos de cada (persona, fecha), en lote. Claves `employeeId|dateKey`. */
async function effectiveRestKeys(tx: Tx, requests: Request[]) {
  const employeeIds = [...new Set(requests.map((request) => request.employeeId))];
  const [obligations, holidayWork] = await Promise.all([
    resolveRotationObligations({ dateKeys: requests.map((request) => request.dateKey), employeeIds }, tx),
    employeeDayOffRepository.findActiveHolidayWork(tx, requests.map((request) => ({ employeeId: request.employeeId, date: argentinaCalendarDate(request.dateKey) }))),
  ]);
  const convoked = new Set(holidayWork.map((item) => `${item.employee.id}|${calendarDateKey(item.date)}`));
  return new Set(requests.map((request) => `${request.employeeId}|${request.dateKey}`).filter((key) => {
    const [employeeId, dateKey] = key.split("|") as [string, string];
    return isEffectiveRest(obligations.get(employeeId)?.get(dateKey), convoked.has(key));
  }));
}

/**
 * Los turnos de un día con horario no pueden superponerse entre sí ni con los
 * bloques efectivos vecinos (p. ej. el nocturno anterior). Se revisan los días
 * que ganan horario: WORKDAY con turnos y francos quitados (restituyen el turno
 * de la rotación). Los bloques efectivos se resuelven en una consulta por fecha.
 */
async function assertNoOverlappingBlocks(tx: Tx, written: EmployeeDayOffRow[], restored: EmployeeDayOffRow[]) {
  const withOwnBlocks = written.filter((item) => item.status === "ACTIVO" && item.kind === "WORKDAY" && item.blocks.length);
  for (const row of withOwnBlocks) {
    const dateKey = row.date.toISOString().slice(0, 10);
    // Entre los turnos elegidos (mismo inicio incluido: la obligación se identifica por su inicio).
    const own = row.blocks
      .map((block) => ({ code: block.shiftTemplate.code, schedule: templateSchedule(block.shiftTemplate) }))
      .filter((item): item is { code: string; schedule: NonNullable<ReturnType<typeof templateSchedule>> } => Boolean(item.schedule))
      .sort((left, right) => left.schedule.startMinute - right.schedule.startMinute);
    for (let index = 1; index < own.length; index += 1) {
      const previous = own[index - 1]!;
      if (own[index]!.schedule.startMinute < previous.schedule.startMinute + previous.schedule.durationMinutes) {
        throw new AppError(`Los turnos elegidos para el ${formatArgentinaDate(dateKey)} se superponen (${previous.code} y ${own[index]!.code}).`, 409, "DAY_OFF_BLOCKS_OVERLAP");
      }
    }
  }
  const byDate = new Map<string, Set<string>>();
  for (const row of [...withOwnBlocks, ...restored]) {
    const dateKey = row.date.toISOString().slice(0, 10);
    byDate.set(dateKey, (byDate.get(dateKey) ?? new Set()).add(row.employeeId));
  }
  for (const [dateKey, employeeIds] of byDate) {
    const { blocksByEmployee } = await effectiveBlocksAround([...employeeIds], [previousCalendarDateKey(dateKey), dateKey, nextCalendarDateKey(dateKey)], tx);
    for (const employeeId of employeeIds) {
      const blocks = blocksByEmployee.get(employeeId) ?? [];
      for (let index = 1; index < blocks.length; index += 1) {
        if (blocks[index]!.scheduledStartAt < blocks[index - 1]!.scheduledEndAt) {
          throw new AppError(
            `El horario del ${formatArgentinaDate(dateKey)} se superpone con otro turno de la persona (${blocks[index - 1]!.template.code} y ${blocks[index]!.template.code}).`,
            409,
            "DAY_OFF_BLOCKS_OVERLAP",
          );
        }
      }
    }
  }
}

async function applyChanges(tx: Tx, requests: Request[], user: Express.AuthUser, transfer: Transfer | null) {
  const pairs = requests.map((request) => ({ employeeId: request.employeeId, dateKey: request.dateKey, date: argentinaCalendarDate(request.dateKey) }));
  const employeeIds = [...new Set(requests.map((request) => request.employeeId))];
  await lockEmployeeDays(tx, pairs);
  // Orden de locks (NOVELTY_COVERAGE_ENGINE.md §13.6): día → cobertura → cierres.
  await lockEmployeeCoverage(tx, employeeIds);

  const templateIds = [...new Set(requests.flatMap((request) => request.templateIds))];
  if ((await employeeDayOffRepository.findActiveTemplates(tx, templateIds)).length !== templateIds.length) {
    throw new AppError("Algún turno elegido no existe, está inactivo o no tiene horario fijo.", 422, "DAY_OFF_TEMPLATE_INVALID");
  }
  const existing = new Map((await employeeDayOffRepository.findOnDates(tx, pairs)).map((row) => [`${row.employeeId}|${row.date.toISOString().slice(0, 10)}`, row]));
  const rests = await effectiveRestKeys(tx, requests);

  const changes: Array<{ request: Request; row: EmployeeDayOffRow | null; next: RowState; wasFranco: boolean; isFranco: boolean }> = [];
  for (const request of requests) {
    const key = `${request.employeeId}|${request.dateKey}`;
    const row = existing.get(key) ?? null;
    const current = row ? stateOf(row) : null;
    const rotationRest = rests.has(key);
    const wasFranco = isFranco(current, rotationRest);
    if (transfer && request.dateKey === transfer.fromDate && !wasFranco) throw new AppError(`El ${formatArgentinaDate(request.dateKey)} no es franco: no hay nada para trasladar.`, 409, "DAY_OFF_TRANSFER_SOURCE_NOT_DAY_OFF");
    if (transfer && request.dateKey === transfer.toDate && wasFranco) throw new AppError(`El ${formatArgentinaDate(request.dateKey)} ya es franco.`, 409, "DAY_OFF_TRANSFER_TARGET_ALREADY_DAY_OFF");
    const next = nextState(current, rotationRest, request);
    if (!next || (current && sameState(current, next))) continue;
    changes.push({ request, row, next, wasFranco, isFranco: isFranco(next, rotationRest) });
  }
  if (!changes.length) return { saved: [] as EmployeeDayOffRow[], audits: [] as RegisterAuditInput[], rebuilt: [] as RebuiltClosureSnapshot[], coverage: [] as NoveltyCoverageRecalculation[], alerts: 0, resolvedAlerts: 0, resolvedIncidents: 0 };

  // Un franco cambia obligaciones, cobertura y cierres: un período CERRADO no se modifica.
  const periodsByDate = await affectedPeriodsByDate(tx, changes);
  await assertPeriodsNotClosed(tx, [...periodsByDate.values()].flat(), "El período está cerrado. Reabrilo antes de modificar francos.");

  // Feriado + convocatoria + franco es contradictorio: se bloquea acá (y en la convocatoria).
  const newDayOffs = changes.filter((change) => isActiveDayOff(change.next) && !isActiveDayOff(change.row ? stateOf(change.row) : null));
  const conflicts = await employeeDayOffRepository.findActiveHolidayWork(tx, newDayOffs.map((change) => ({ employeeId: change.request.employeeId, date: argentinaCalendarDate(change.request.dateKey) })));
  if (conflicts.length) {
    throw new AppError(
      `No se puede asignar franco: ${conflicts.map((conflict) => `${formatEmployeeReference(conflict.employee)} está convocado a trabajar el feriado del ${formatArgentinaDate(conflict.date)}`).join("; ")}. Cancelá la convocatoria primero.`,
      409,
      "DAY_OFF_CONFLICTS_HOLIDAY_WORK",
    );
  }

  // Escritura en lote (consultas acotadas, independientes del tamaño): mismo
  // presupuesto transaccional para 1 o 500 personas; auditoría por fila.
  // Un cambio fuera del traslado desvincula su `transferId` (sólo el traslado lo fija).
  const saved = await employeeDayOffRepository.writeMany(
    tx,
    changes.map((change) => ({ existingId: change.row?.id ?? null, employeeId: change.request.employeeId, date: argentinaCalendarDate(change.request.dateKey), ...change.next, transferId: transfer?.id ?? null })),
    user.id,
  );
  const audits: RegisterAuditInput[] = changes.map((change, index) => {
    const row = saved[index]!;
    const action: ChangeKind = !change.row ? "CREATE" : change.row.status !== row.status ? (row.status === "ACTIVO" ? "ACTIVATE" : "DEACTIVATE") : "UPDATE";
    return {
      action,
      entity: "EmployeeDayOff",
      entityId: row.id,
      description: describe({ row, wasFranco: change.wasFranco, isFranco: change.isFranco, dateLabel: formatArgentinaDate(change.request.dateKey), transfer }),
      ...(change.row ? { before: toItem(change.row) as unknown as Prisma.InputJsonValue } : {}),
      after: toItem(row) as unknown as Prisma.InputJsonValue,
    };
  });
  // El traslado anterior de una fila cambiada deja de valer: su contraparte también
  // se desvincula. La relación histórica queda en la auditoría (before/after).
  const obsoleteTransferIds = [...new Set(changes.flatMap((change) => (change.row?.transferId && change.row.transferId !== transfer?.id ? [change.row.transferId] : [])))];
  const counterparts = await employeeDayOffRepository.findTransferCounterparts(tx, obsoleteTransferIds, saved.map((row) => row.id));
  const unlinked = new Map((await employeeDayOffRepository.unlinkTransfers(tx, counterparts.map((row) => row.id), user.id)).map((row) => [row.id, row]));
  for (const before of counterparts) {
    const after = unlinked.get(before.id)!;
    audits.push({
      action: "UPDATE",
      entity: "EmployeeDayOff",
      entityId: before.id,
      description: `Se desvinculó el traslado de franco de ${formatEmployeeReference(before.employee)} del ${formatArgentinaDate(calendarDateKey(before.date))}: la otra fecha del traslado se modificó.`,
      before: toItem(before) as unknown as Prisma.InputJsonValue,
      after: toItem(after) as unknown as Prisma.InputJsonValue,
    });
  }
  await assertNoOverlappingBlocks(tx, saved, saved.filter((_, index) => changes[index]!.wasFranco && !changes[index]!.isFranco));

  let alerts = 0;
  let resolvedAlerts = 0;
  let resolvedIncidents = 0;
  const coverage: NoveltyCoverageRecalculation[] = [];
  const rebuilt: RebuiltClosureSnapshot[] = [];
  const reasonLabel = recalculationLabel(requests, transfer);
  for (const dateKey of [...new Set(changes.map((change) => change.request.dateKey))]) {
    const ofDate = changes.filter((change) => change.request.dateKey === dateKey);
    const date = argentinaCalendarDate(dateKey);
    const gained = ofDate.filter((change) => !change.wasFranco && change.isFranco).map((change) => change.request.employeeId);
    const lost = ofDate.filter((change) => change.wasFranco && !change.isFranco).map((change) => change.request.employeeId);
    // Franco asignado después de la fichada (§8): las jornadas de esa fecha
    // operativa quedan informadas (INFO, sus horas computan); al quitarlo, sus
    // alertas pendientes se resuelven.
    const shifts = await findClockWorkShiftsForOperationalDate(tx, [...gained, ...lost], dateKey);
    const gainedSet = new Set(gained);
    for (const shift of shifts.filter((item) => gainedSet.has(item.employeeId))) if (await ensureDayOffActivityAlert(tx, shift, false)) alerts += 1;
    resolvedAlerts += await resolveDayOffActivityAlerts(tx, shifts.filter((item) => !gainedSet.has(item.employeeId)).map((item) => item.id));
    resolvedIncidents += (await employeeDayOffRepository.resolvePendingInactivity(tx, date, gained)).count;
    // Siguen sin franco con otro horario (o sin horario): sólo se resuelven los
    // incidentes de inicios que dejaron de ser obligación.
    const rescheduled = ofDate.filter((change) => !change.isFranco).map((change) => change.request.employeeId);
    if (rescheduled.length) {
      const obligations = await resolveRotationObligations({ dateKeys: [dateKey], employeeIds: rescheduled }, tx);
      // Turnos fijos: en un feriado por defecto su falta también guarda el inicio programado.
      const fixedStarts = await loadHolidayObligations(tx, rescheduled.filter((employeeId) => !obligations.has(employeeId)), dateKey);
      const starts = new Map(rescheduled.map((employeeId) => [employeeId, obligations.get(employeeId)?.get(dateKey)?.blocks.map((block) => block.scheduledStartAt) ?? fixedStarts.get(employeeId) ?? []]));
      resolvedIncidents += (await employeeDayOffRepository.resolveStaleScheduledInactivity(tx, date, starts)).count;
    }

    // Cobertura de novedades de ese día; sus snapshots son los que se reconstruyen abajo.
    const changedIds = [...new Set(ofDate.map((change) => change.request.employeeId))];
    coverage.push(await recalculateNoveltyCoverage(tx, { employeeIds: changedIds, from: date, to: date }, { source: "EMPLOYEE_DAY_OFF_CHANGED", label: reasonLabel }, { rebuildSnapshots: false }));
    const closures = await findClosuresForEmployeePeriods(tx, periodsByDate.get(dateKey)!);
    rebuilt.push(...(await rebuildClosureSnapshots(tx, closures, { reason: "EMPLOYEE_DAY_OFF_CHANGED", date: dateKey })));
  }
  return { saved, audits, rebuilt, coverage, alerts, resolvedAlerts, resolvedIncidents };
}

/**
 * Períodos (persona, mes) que cambia cada fecha: el de la fecha y, si se quita
 * un franco histórico (excluía horas automáticas), los de los tramos de sus
 * jornadas de esa fecha operativa — un nocturno del último día vuelve a
 * computar tramos del mes siguiente (§7.2). Todos se protegen y se recalculan.
 */
async function affectedPeriodsByDate(tx: Tx, changes: Array<{ request: Request; row: EmployeeDayOffRow | null; next: RowState }>) {
  const result = new Map<string, Array<{ employeeId: string; period: string }>>();
  for (const dateKey of [...new Set(changes.map((change) => change.request.dateKey))]) {
    const ofDate = changes.filter((change) => change.request.dateKey === dateKey);
    const keys = new Set(ofDate.map((change) => `${change.request.employeeId}|${periodFromCalendarDate(argentinaCalendarDate(dateKey))}`));
    const legacyLost = ofDate
      .filter((change) => change.row?.excludesAutomaticHours && isActiveDayOff(stateOf(change.row)) && !isActiveDayOff(change.next))
      .map((change) => change.request.employeeId);
    const shifts = await findClockWorkShiftsForOperationalDate(tx, legacyLost, dateKey);
    if (shifts.length) {
      const segments = await tx.timeSegment.findMany({ where: { workShiftId: { in: shifts.map((shift) => shift.id) } }, select: { employeeId: true, date: true }, distinct: ["employeeId", "date"] });
      for (const segment of segments) keys.add(`${segment.employeeId}|${periodFromCalendarDate(segment.date)}`);
    }
    result.set(dateKey, [...keys].map((key) => {
      const [employeeId, period] = key.split("|") as [string, string];
      return { employeeId, period };
    }));
  }
  return result;
}

function recalculationLabel(requests: Request[], transfer: Transfer | null) {
  return transfer ? `traslado de franco del ${formatArgentinaDate(transfer.fromDate)} al ${formatArgentinaDate(transfer.toDate)}` : `cambio de francos del ${formatArgentinaDate(requests[0]!.dateKey)}`;
}

async function runAndAudit(requests: Request[], user: Express.AuthUser, audit: AuditContext | undefined, transfer: Transfer | null) {
  const outcome = await prisma.$transaction((tx) => applyChanges(tx, requests, user, transfer), DAY_OFF_TRANSACTION_OPTIONS).catch(mapPrismaError);
  // La auditoría se registra recién cuando la transacción confirmó.
  for (const entry of outcome.audits) await auditService.register({ ...audit, ...entry });
  await auditClosureRecalculations(outcome.rebuilt, recalculationLabel(requests, transfer), audit, (ids) => loadEmployeeReferences(prisma, ids));
  for (const recalculation of outcome.coverage) await auditNoveltyCoverageRecalculation(recalculation, audit);
  return {
    items: outcome.saved.map(toItem),
    summary: {
      changed: outcome.saved.length,
      unchanged: requests.length - outcome.saved.length,
      activityAlerts: outcome.alerts,
      resolvedActivityAlerts: outcome.resolvedAlerts,
      resolvedInactivityIncidents: outcome.resolvedIncidents,
    },
  };
}

async function assertInScope(employeeIds: string[], user: Express.AuthUser) {
  // El alcance se verifica para CADA persona antes de escribir: un UUID ajeno
  // nunca se guarda, aunque el resto del lote sea válido.
  const inScope = await employeeDayOffRepository.countEmployeesInScope(employeeIds, employeeAccessWhere(user));
  if (inScope !== employeeIds.length) throw new AppError("Employee not found or outside your scope", 403, "EMPLOYEE_SCOPE_FORBIDDEN");
}

export const employeeDayOffService = {
  async list(query: ListEmployeeDayOffsQuery, user: Express.AuthUser) {
    const [rows, total] = await employeeDayOffRepository.findForPeriod(query, periodCalendarBounds(query.period), employeeAccessWhere(user));
    return { items: rows.map(toItem), meta: { total, page: query.page, pageSize: query.take, hasMore: query.page * query.take < total } };
  },

  async byDate(query: EmployeeDayOffsByDateQuery, user: Express.AuthUser) {
    const date = argentinaCalendarDate(query.date);
    const period = periodFromCalendarDate(date);
    const [employees, total] = await employeeDayOffRepository.findCandidatesByDate(query, date, period, employeeAccessWhere(user));
    const obligations = await resolveRotationObligations({ dateKeys: [query.date], employeeIds: employees.map((employee) => employee.id) });
    const items = employees.map((employee) => {
      const row = employee.dayOffs[0] ?? null;
      const obligation = obligations.get(employee.id)?.get(query.date);
      const plan = obligation?.plan ?? null;
      const current = row ? stateOf(row) : null;
      // Descanso efectivo: un feriado no convocado, una convocatoria o SIN_TURNO lo reemplazan.
      const effectiveRest = isEffectiveRest(obligation, employee.holidayWorkAssignments.length > 0);
      const franco = isFranco(current, effectiveRest);
      return {
        employee: { id: employee.id, legajo: employee.legajo, firstName: employee.firstName, lastName: employee.lastName },
        dayOff: franco,
        // Quitar o trasladar el franco de este día deja un Descanso de la rotación: admite horario.
        effectiveRest,
        dayOffSource: !franco ? null : isActiveDayOff(current) ? (row!.excludesAutomaticHours ? "MANUAL" : "INDIVIDUAL") : "ROTATION",
        exception: row ? toItem(row) : null,
        // Lo que dice la grilla de la rotación (sin excepciones): sugiere el horario al quitar o trasladar.
        rotation: plan
          ? {
              planKind: plan.kind,
              blocks: plan.kind === "SHIFTS" ? plan.blocks.map((block) => ({ shiftTemplateId: block.template.id, code: block.template.code, startTime: block.template.startTime, endTime: block.template.endTime })) : [],
            }
          : null,
        holidayWork: employee.holidayWorkAssignments.length > 0,
        // Un período cerrado no admite cambios hasta reabrirlo.
        periodLocked: isMonthlyClosureLocked(employee.monthlyClosures[0] ?? null),
      };
    });
    return { date: query.date, items, meta: { total, page: query.page, pageSize: query.take, hasMore: query.page * query.take < total } };
  },

  /** Guardado en lote de una fecha: cada ítem fija el estado deseado (franco / sin franco). */
  async save(input: SaveEmployeeDayOffsInput, user: Express.AuthUser, audit?: AuditContext) {
    const employeeIds = input.employees.map((item) => item.employeeId);
    if (new Set(employeeIds).size !== employeeIds.length) throw new AppError("Una misma persona aparece más de una vez en el mismo guardado.", 400, "DAY_OFF_DUPLICATE_EMPLOYEE");
    await assertInScope(employeeIds, user);
    const requests = input.employees.map((item) => ({ employeeId: item.employeeId, dateKey: input.date, dayOff: item.dayOff, templateIds: item.blocks.map((block) => block.shiftTemplateId), notes: item.notes }));
    return { date: input.date, ...(await runAndAudit(requests, user, audit, null)) };
  },

  /** Traslado atómico: `fromDate` deja de ser franco y `toDate` pasa a serlo, con un mismo `transferId`. */
  async transfer(input: TransferEmployeeDayOffInput, user: Express.AuthUser, audit?: AuditContext) {
    await assertInScope([input.employeeId], user);
    const transfer = { id: randomUUID(), fromDate: input.fromDate, toDate: input.toDate };
    const requests: Request[] = [
      { employeeId: input.employeeId, dateKey: input.fromDate, dayOff: false, templateIds: input.blocks.map((block) => block.shiftTemplateId), notes: input.notes },
      { employeeId: input.employeeId, dateKey: input.toDate, dayOff: true, templateIds: [], notes: input.notes },
    ];
    return { transferId: transfer.id, ...(await runAndAudit(requests, user, audit, transfer)) };
  },
};
