/**
 * Cargador EN LOTE de la configuración de rotaciones — R4.3b
 * (docs/decisions/SHIFT_ROTATION_AUDIT_PLAN.md §25.5), acotado en NT3
 * (docs/performance/NETWORK_TRANSFER_NT3.md).
 *
 * Traduce las tablas de R4.1/R4.1A al snapshot puro de rotationPlan.ts. No
 * decide nada: REST, MISSING, CONFLICT y SHIFTS los decide
 * `resolveRotationDayPlan` (núcleo de R4.2), que siguen llamando los
 * consumidores — no hay un resolver paralelo.
 *
 * Contrato: la configuración devuelta resuelve EXACTAMENTE igual que la completa
 * para cualquier empleado cargado y cualquier fecha de [fromKey, toKey]. Para
 * eso trae sólo lo que el resolver puede leer en ese rango.
 *
 * Consultas constantes por lote, nunca por empleado ni por día:
 *   1. membresías vigentes en el rango (si no hay, termina: camino legacy
 *      sin más consultas — con las tablas vacías éste es el único costo);
 *   2. las rotaciones de los equipos de esas membresías, con equipos y versiones
 *      del rango (`join`); la rotación de cada membresía sale de esos equipos;
 *   3. sólo los días (con bloques) de las celdas (versión, equipo, semana del
 *      ciclo, día de semana) alcanzables desde el rango — ver `reachableDayCells`;
 *   4. las plantillas de esos bloques, UNA vez por id (compartidas entre bloques).
 */
import { argentinaCalendarDate, calendarDateKey, calendarWeekdayOfKey, nextCalendarDateKey } from "../../shared/datetime/argentinaTime";
import type { PrismaTransactionClient } from "../../shared/prisma/client";
import { cycleWeeksForCrew, isMondayKey, isValidCycleLength, rotationWeekIndex, type RotationConfiguration, type RotationTemplateRef } from "./rotationPlan";
import type { ShiftTemplateRef } from "./workShiftEvaluation.service";
import type { TemplateAsOf } from "./shiftTemplateAsOf";
import { withTransferScope } from "../../shared/observability/networkTransferMetrics";

/** Plantilla cargada: lo que necesita el núcleo (RotationTemplateRef) + tolerancias/umbrales de la jornada. */
export type LoadedRotationTemplate = ShiftTemplateRef & RotationTemplateRef;

export type RotationLoaderReader = Pick<PrismaTransactionClient, "shiftRotationCrewMember" | "shiftRotation" | "shiftRotationDay" | "shiftTemplate">;

export const EMPTY_ROTATION_CONFIGURATION: RotationConfiguration<LoadedRotationTemplate> = Object.freeze({ memberships: [], rotations: [] }) as RotationConfiguration<LoadedRotationTemplate>;

const rotationTemplateSelect = {
  id: true,
  code: true,
  startTime: true,
  endTime: true,
  crossesMidnight: true,
  status: true,
  entryToleranceBeforeMinutes: true,
  entryToleranceAfterMinutes: true,
  exitToleranceBeforeMinutes: true,
  exitToleranceAfterMinutes: true,
  minimumMinutesForCompliance: true,
  maximumInformativeMinutes: true,
  missingOutAlertAfterMinutes: true,
  absoluteOpenShiftLimitMinutes: true,
} as const;

const toKey = (date: Date | null) => (date ? calendarDateKey(date) : null);

export function loadRotationConfiguration(
  db: RotationLoaderReader,
  input: { fromKey: string; toKey: string; employeeIds?: string[]; activeEmployeesOnly?: boolean; templatesAsOf?: TemplateAsOf | null },
): Promise<RotationConfiguration<LoadedRotationTemplate>> {
  // NT1: alcance de medición propio (prioridad de NT2/NT3); no-op apagada.
  return withTransferScope("rotation.loadConfiguration", () => loadRotationConfigurationUnscoped(db, input));
}

async function loadRotationConfigurationUnscoped(
  db: RotationLoaderReader,
  input: { fromKey: string; toKey: string; employeeIds?: string[]; activeEmployeesOnly?: boolean; templatesAsOf?: TemplateAsOf | null },
): Promise<RotationConfiguration<LoadedRotationTemplate>> {
  const employeeIds = input.employeeIds ? [...new Set(input.employeeIds)] : undefined;
  if (employeeIds && !employeeIds.length) return EMPTY_ROTATION_CONFIGURATION;
  const from = argentinaCalendarDate(input.fromKey);
  const to = argentinaCalendarDate(input.toKey);
  const inRange = { effectiveFrom: { lte: to }, OR: [{ effectiveTo: null }, { effectiveTo: { gte: from } }] };

  const memberships = await db.shiftRotationCrewMember.findMany({
    where: {
      ...inRange,
      ...(employeeIds ? { employeeId: { in: employeeIds } } : {}),
      ...(input.activeEmployeesOnly ? { employee: { status: "ACTIVO" } } : {}),
    },
    // NT4: sin la relación `crew` (un JSON por fila más el id implícito): la
    // rotación de cada equipo sale de `crews` de la consulta siguiente.
    select: { employeeId: true, crewId: true, effectiveFrom: true, effectiveTo: true },
  });
  if (!memberships.length) return EMPTY_ROTATION_CONFIGURATION;

  const memberCrewIds = [...new Set(memberships.map((membership) => membership.crewId))];
  const rotations = await db.shiftRotation.findMany({
    relationLoadStrategy: "join",
    where: { crews: { some: { id: { in: memberCrewIds } } } },
    select: {
      id: true,
      code: true,
      status: true,
      crews: { select: { id: true, code: true, status: true } },
      versions: {
        where: inRange,
        select: { id: true, rotationId: true, cycleLengthWeeks: true, crewCycleWeeks: true, anchorWeekStart: true, effectiveFrom: true, effectiveTo: true },
      },
    },
  });
  // Cada equipo pertenece a una sola rotación (FK obligatoria `ShiftRotationCrew.rotationId`).
  const rotationOfCrew = new Map(rotations.flatMap((rotation) => rotation.crews.map((crew) => [crew.id, rotation.id] as const)));
  const rotationIdOf = (crewId: string) => {
    const rotationId = rotationOfCrew.get(crewId);
    if (!rotationId) throw new Error(`loadRotationConfiguration: equipo ${crewId} de una membresía sin rotación.`);
    return rotationId;
  };
  const crewsByRotation = new Map<string, Set<string>>();
  for (const membership of memberships) {
    const rotationId = rotationIdOf(membership.crewId);
    crewsByRotation.set(rotationId, (crewsByRotation.get(rotationId) ?? new Set<string>()).add(membership.crewId));
  }

  const snapshots = rotations.map((rotation) => ({
    id: rotation.id,
    code: rotation.code,
    status: rotation.status,
    crews: rotation.crews,
    versions: rotation.versions.map((version) => ({
      id: version.id,
      rotationId: version.rotationId,
      cycleLengthWeeks: version.cycleLengthWeeks,
      crewCycleWeeks: version.crewCycleWeeks,
      anchorWeekStart: calendarDateKey(version.anchorWeekStart),
      effectiveFrom: calendarDateKey(version.effectiveFrom),
      effectiveTo: toKey(version.effectiveTo),
    })),
  }));

  const cells = reachableDayCells(snapshots, crewsByRotation, input.fromKey, input.toKey);
  const days = cells.length
    ? await db.shiftRotationDay.findMany({
        relationLoadStrategy: "join",
        where: { OR: cells },
        select: { id: true, versionId: true, crewId: true, cycleWeekIndex: true, weekday: true, kind: true, blocks: { select: { blockIndex: true, shiftTemplateId: true } } },
      })
    : [];
  const templateIds = [...new Set(days.flatMap((day) => day.blocks.map((block) => block.shiftTemplateId)))];
  const templates = new Map(
    (templateIds.length ? await db.shiftTemplate.findMany({ where: { id: { in: templateIds } }, select: rotationTemplateSelect }) : []).map((template) => [template.id, input.templatesAsOf?.(template) ?? template]),
  );
  const templateOf = (id: string) => {
    const template = templates.get(id);
    // FK con Restrict: un bloque siempre apunta a una plantilla existente.
    if (!template) throw new Error(`loadRotationConfiguration: plantilla ${id} referida por un bloque no encontrada.`);
    return template;
  };
  const daysByVersion = groupByVersion(days);

  return {
    memberships: memberships.map((membership) => ({
      employeeId: membership.employeeId,
      rotationId: rotationIdOf(membership.crewId),
      crewId: membership.crewId,
      effectiveFrom: calendarDateKey(membership.effectiveFrom),
      effectiveTo: toKey(membership.effectiveTo),
    })),
    rotations: snapshots.map((rotation) => ({
      ...rotation,
      versions: rotation.versions.map((version) => ({
        ...version,
        days: (daysByVersion.get(version.id) ?? []).map((day) => ({
          id: day.id,
          crewId: day.crewId,
          cycleWeekIndex: day.cycleWeekIndex,
          weekday: day.weekday,
          kind: day.kind,
          blocks: day.blocks.map((block) => ({ blockIndex: block.blockIndex, template: templateOf(block.shiftTemplateId) })),
        })),
      })),
    })),
  };
}

type VersionWindow = { id: string; cycleLengthWeeks: number; crewCycleWeeks?: unknown; anchorWeekStart: string; effectiveFrom: string; effectiveTo: string | null };
type RotationWindow = { id: string; versions: VersionWindow[] };
export type RotationDayCell = { versionId: string; crewId: string; cycleWeekIndex?: number; weekday?: { in: number[] } };

/**
 * Celdas de día que `resolveRotationDayPlan` puede leer para alguna fecha de
 * [fromKey, toKey] y algún equipo con miembros cargados. Sólo recorta por datos
 * ESTRUCTURALES que ningún consumidor altera (equipos con miembros, vigencia de
 * la versión, ciclo y ancla: con ciclo o ancla inválidos el resolver no lee días).
 * NO recorta por estado de rotación ni de equipo: la vista previa de una rotación
 * INACTIVA la simula ACTIVA sobre esta misma configuración
 * (shiftExpectedPreview.service.ts `simulatedContext`).
 * Recorre a lo sumo un ciclo por (versión, equipo): si el rango cubre el ciclo
 * completo pide todas las celdas del equipo sin enumerarlas.
 */
export function reachableDayCells(rotations: RotationWindow[], crewsByRotation: Map<string, Set<string>>, fromKey: string, toKey: string): RotationDayCell[] {
  const cells: RotationDayCell[] = [];
  for (const rotation of rotations) {
    const crewIds = [...(crewsByRotation.get(rotation.id) ?? [])];
    for (const version of rotation.versions) {
      const start = version.effectiveFrom > fromKey ? version.effectiveFrom : fromKey;
      const end = version.effectiveTo !== null && version.effectiveTo < toKey ? version.effectiveTo : toKey;
      if (start > end || !isMondayKey(version.anchorWeekStart)) continue;
      for (const crewId of crewIds) {
        const cycleWeeks = cycleWeeksForCrew(version, crewId);
        if (!isValidCycleLength(cycleWeeks)) continue;
        const period = cycleWeeks * 7;
        const weekdaysByWeek = new Map<number, Set<number>>();
        let visited = 0;
        for (let key = start; visited < period && key <= end; key = nextCalendarDateKey(key), visited += 1) {
          const week = rotationWeekIndex(version.anchorWeekStart, cycleWeeks, key);
          weekdaysByWeek.set(week, (weekdaysByWeek.get(week) ?? new Set<number>()).add(calendarWeekdayOfKey(key)));
        }
        if (visited === period) cells.push({ versionId: version.id, crewId });
        else for (const [cycleWeekIndex, weekdays] of weekdaysByWeek) cells.push({ versionId: version.id, crewId, cycleWeekIndex, weekday: { in: [...weekdays].sort((left, right) => left - right) } });
      }
    }
  }
  return cells;
}

/** Agrupa filas por versión en O(N): un arreglo por versión y `push`, conservando el orden. */
export function groupByVersion<T extends { versionId: string }>(rows: T[]): Map<string, T[]> {
  const grouped = new Map<string, T[]>();
  for (const row of rows) {
    const list = grouped.get(row.versionId);
    if (list) list.push(row);
    else grouped.set(row.versionId, [row]);
  }
  return grouped;
}
