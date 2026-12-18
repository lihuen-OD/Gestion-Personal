/**
 * Punto único de cálculo de fecha/hora Argentina para todo el backend.
 *
 * Argentina no tiene horario de verano: el offset respecto de UTC es
 * constante (-180 minutos) todo el año. Por eso este módulo puede resolver
 * "qué día es esto en Argentina" con aritmética simple, sin depender de la
 * zona horaria del proceso Node (`setHours`/`getDate`/`Date` local) ni de
 * ninguna variable de entorno — el resultado es el mismo sin importar en qué
 * host/contenedor corra el proceso.
 *
 * Reemplaza las implementaciones equivalentes que existían por separado en
 * timeEntries.service.ts, timeEntries.repository.ts,
 * workShiftEvaluation.service.ts, attendanceInactivity.service.ts y
 * novelties.repository.ts.
 */

export const ARGENTINA_TIME_ZONE = "America/Argentina/Cordoba";

/** Argentina = UTC - 3, constante todo el año (sin horario de verano). */
export const ARGENTINA_OFFSET_MINUTES = -180;

function offsetMs(): number {
  return ARGENTINA_OFFSET_MINUTES * 60_000;
}

export interface ArgentinaDateParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  /** "YYYY-MM-DD" */
  key: string;
}

/**
 * Descompone un instante real en año/mes/día/hora/minuto calendario de Argentina.
 * Úsese SOLO con instantes reales (ej. una fichada, `WorkShift.startAt`).
 * No usar sobre valores que ya son una fecha-calendario normalizada (ver
 * `periodFromCalendarDate`/`dayOfMonthFromCalendarDate` para esos casos):
 * aplicar este corrimiento a un valor ya normalizado a medianoche UTC lo
 * corre un día para atrás.
 */
export function argentinaDateParts(instant: Date): ArgentinaDateParts {
  const shifted = new Date(instant.getTime() + offsetMs());
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
    hour: shifted.getUTCHours(),
    minute: shifted.getUTCMinutes(),
    key: shifted.toISOString().slice(0, 10),
  };
}

/** "YYYY-MM-DD" del día calendario Argentina en el que cae `instant`. */
export function argentinaDateKey(instant: Date): string {
  return argentinaDateParts(instant).key;
}

export function todayArgentinaDateKey(reference: Date = new Date()): string {
  return argentinaDateKey(reference);
}

/** Convierte una clave "YYYY-MM-DD" a un `Date` a medianoche UTC, para columnas de fecha calendario. */
export function argentinaCalendarDate(dateKey: string): Date {
  return new Date(`${dateKey}T00:00:00.000Z`);
}

/** Próxima medianoche Argentina (como instante UTC real) posterior a `instant`. Para partir turnos por día. */
export function nextArgentinaMidnightUtc(instant: Date): Date {
  const parts = argentinaDateParts(instant);
  return new Date(Date.UTC(parts.year, parts.month - 1, parts.day + 1) - offsetMs());
}

/** Rango [00:00, 24:00) Argentina del día `dateKey`, como instantes UTC reales — para filtrar por rango en Prisma. */
export function argentinaDayRange(dateKey: string): { startAt: Date; endAt: Date } {
  const startAt = new Date(`${dateKey}T00:00:00.000-03:00`);
  const endAt = new Date(startAt.getTime() + 24 * 60 * 60 * 1000);
  return { startAt, endAt };
}

/**
 * Filtro Desde/Hasta por días calendario Argentina, inclusive en ambos
 * extremos: desde las 00:00 de `dateFrom` hasta antes de las 00:00 del día
 * siguiente a `dateTo`. Sin fechas devuelve `undefined` (no filtra). Se usa
 * como condición Prisma sobre un instante real (`{ eventAt: bounds }`).
 */
export function argentinaDateRangeBounds(dateFrom?: string, dateTo?: string): { gte?: Date; lt?: Date } | undefined {
  if (!dateFrom && !dateTo) return undefined;
  return {
    ...(dateFrom ? { gte: argentinaDayRange(dateFrom).startAt } : {}),
    ...(dateTo ? { lt: argentinaDayRange(dateTo).endAt } : {}),
  };
}

export function isSameArgentinaDay(a: Date, b: Date): boolean {
  return argentinaDateKey(a) === argentinaDateKey(b);
}

/**
 * "YYYY-MM" del período Argentina de un INSTANTE real (ej. `WorkShift.startAt`).
 * Reemplaza al `periodFromDate` que existía duplicado en timeEntries.repository.ts
 * y novelties.repository.ts, que no corregía por huso horario.
 */
export function periodFromInstant(instant: Date): string {
  const { year, month } = argentinaDateParts(instant);
  return `${year}-${String(month).padStart(2, "0")}`;
}

/** Día del mes (hora Argentina) de un INSTANTE real. Reemplaza al `dayFromDate` duplicado. */
export function dayOfMonthFromInstant(instant: Date): number {
  return argentinaDateParts(instant).day;
}

/**
 * Día calendario Argentina de un INSTANTE real, en las tres formas que persiste
 * una fila diaria: `date` (`@db.Date`, medianoche UTC de ese día), `period` y
 * `day`. Las tres salen de la misma clave, así que nunca divergen.
 *
 * Nunca escribir el instante directamente en una columna `@db.Date`: Prisma
 * guarda el día UTC, que para un ingreso entre las 21:00 y las 23:59 ART es el
 * día siguiente (hallazgo I1 en el vencimiento sin salida y el rollover).
 */
export function argentinaCalendarDayOfInstant(instant: Date): { date: Date; period: string; day: number } {
  const parts = argentinaDateParts(instant);
  return { date: argentinaCalendarDate(parts.key), period: parts.key.slice(0, 7), day: parts.day };
}

/**
 * "YYYY-MM" de una FECHA CALENDARIO ya normalizada (ej. `TimeEntry.date` cargado
 * a mano, o un `segment.date` ya resuelto por `nextArgentinaMidnightUtc`).
 * A propósito NO aplica corrimiento de huso horario: el valor ya representa
 * un día sin hora asociada, y corregirlo lo movería un día para atrás.
 */
export function periodFromCalendarDate(dateOnly: Date): string {
  const year = dateOnly.getUTCFullYear();
  const month = String(dateOnly.getUTCMonth() + 1).padStart(2, "0");
  return `${year}-${month}`;
}

/** Día del mes de una FECHA CALENDARIO ya normalizada. Ver nota de `periodFromCalendarDate`. */
export function dayOfMonthFromCalendarDate(dateOnly: Date): number {
  return dateOnly.getUTCDate();
}

/**
 * "YYYY-MM-DD" de una FECHA CALENDARIO ya normalizada (ver nota de
 * `periodFromCalendarDate` — mismo criterio: sin corrimiento de huso
 * horario). Inversa de `argentinaCalendarDate`. Etapa 15M.19A: usado por el
 * watermark de `JobCheckpoint` para volver a una clave de fecha desde el
 * `@db.Date` persistido.
 */
export function calendarDateKey(dateOnly: Date): string {
  const year = dateOnly.getUTCFullYear();
  const month = String(dateOnly.getUTCMonth() + 1).padStart(2, "0");
  const day = String(dateOnly.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

/**
 * [start, end) del período "YYYY-MM", como límites UTC puros (sin
 * corrimiento de huso horario) para filtrar columnas `@db.Date` ya
 * normalizadas (`TimeEntry.date`, `TimeSegment.date`) — mismo criterio que
 * `periodFromCalendarDate`: esas columnas representan un día calendario sin
 * hora asociada, así que corregir por Argentina las movería un día para
 * atrás. No confundir con `argentinaPeriodBounds`
 * (`automaticHourConceptBreakdowns.ts`), que sí corrige +3h porque filtra
 * `WorkShift.startAt`, un instante real (`TIMESTAMPTZ`).
 */
export function periodCalendarBounds(period: string): { start: Date; end: Date } {
  const year = Number(period.slice(0, 4));
  const month = Number(period.slice(5, 7));
  return {
    start: new Date(Date.UTC(year, month - 1, 1)),
    end: new Date(Date.UTC(year, month, 1)),
  };
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * Período "YYYY-MM" admitido por las APIs: mes 01–12 y año 1900–9998, de modo
 * que su fin exclusivo (`periodCalendarBounds(...).end`) siga siendo una fecha
 * "YYYY-MM-DD" de 4 dígitos (el año 10000 no se puede representar como clave).
 */
export const MIN_SUPPORTED_PERIOD_YEAR = 1900;
export const MAX_SUPPORTED_PERIOD_YEAR = 9998;
export function isSupportedPeriod(period: string): boolean {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) return false;
  const year = Number(period.slice(0, 4));
  return year >= MIN_SUPPORTED_PERIOD_YEAR && year <= MAX_SUPPORTED_PERIOD_YEAR;
}

/** ¿Es una fecha calendario "YYYY-MM-DD" real (vuelve igual al reconstruirla)? */
export function isCalendarDateKey(dateKey: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) return false;
  const date = argentinaCalendarDate(dateKey);
  return !Number.isNaN(date.getTime()) && calendarDateKey(date) === dateKey;
}

/**
 * Fechas calendario de `fromKey` a `toKey`, ambos inclusive. Iteración acotada:
 * rechaza (RangeError) claves inválidas o un rango de más de `maxDays` días, y
 * corta si una clave no avanza; nunca queda en un bucle. `fromKey > toKey` → [].
 */
export function calendarDateKeysBetween(fromKey: string, toKey: string, maxDays: number): string[] {
  if (!isCalendarDateKey(fromKey) || !isCalendarDateKey(toKey)) throw new RangeError(`Invalid calendar date range: ${fromKey}..${toKey}`);
  if (fromKey > toKey) return [];
  if (calendarDaysBetweenKeys(fromKey, toKey) + 1 > maxDays) throw new RangeError(`Calendar date range too long: ${fromKey}..${toKey} (max ${maxDays} days)`);
  const keys: string[] = [];
  for (let key = fromKey; ; ) {
    keys.push(key);
    if (key === toKey) break;
    const next = nextCalendarDateKey(key);
    // Defensa explícita: la iteración debe avanzar, no saltear `toKey` y no superar el tope.
    if (!(next > key) || next > toKey || keys.length >= maxDays) throw new RangeError(`Calendar date iteration did not advance after ${key}`);
    key = next;
  }
  return keys;
}

/** Día calendario siguiente a `dateKey` (ambos "YYYY-MM-DD"), sin corrimiento de huso horario. */
export function nextCalendarDateKey(dateKey: string): string {
  return calendarDateKey(new Date(argentinaCalendarDate(dateKey).getTime() + MS_PER_DAY));
}

/** Día calendario anterior a `dateKey` (ambos "YYYY-MM-DD"), sin corrimiento de huso horario. */
export function previousCalendarDateKey(dateKey: string): string {
  return calendarDateKey(new Date(argentinaCalendarDate(dateKey).getTime() - MS_PER_DAY));
}

/**
 * Rotaciones (R4.2, docs/decisions/SHIFT_ROTATION_AUDIT_PLAN.md §25.3):
 * diferencia CON SIGNO en días entre dos fechas calendario "YYYY-MM-DD"
 * (`toKey − fromKey`). Aritmética sobre medianoches UTC: sin huso ni DST.
 */
export function calendarDaysBetweenKeys(fromKey: string, toKey: string): number {
  return Math.round((argentinaCalendarDate(toKey).getTime() - argentinaCalendarDate(fromKey).getTime()) / MS_PER_DAY);
}

/** Día de la semana de una fecha calendario: 0 = domingo … 6 = sábado (convención de `weekdays`). */
export function calendarWeekdayOfKey(dateKey: string): number {
  return argentinaCalendarDate(dateKey).getUTCDay();
}

/** Lunes de la semana (lunes → domingo) que contiene la fecha: el domingo pertenece a la semana del lunes anterior. */
export function mondayOfCalendarDateKey(dateKey: string): string {
  const daysSinceMonday = (calendarWeekdayOfKey(dateKey) + 6) % 7;
  return calendarDateKey(new Date(argentinaCalendarDate(dateKey).getTime() - daysSinceMonday * MS_PER_DAY));
}

/**
 * Etapa 15L.5 (docs/decisions/NOVELTY_QUANTITY_SEMANTICS_15L5.md): cantidad
 * de días CALENDARIO, inclusive, entre dos FECHAS CALENDARIO ya normalizadas
 * (ver nota de `periodFromCalendarDate` — ej. `Novelty.fromDate`/`toDate`,
 * ambas `@db.Date`). Sin `toDate` (o `Novelty.allowsDateRange=false`, que ya
 * llega acá como `toDate=null`), la novedad es de un solo día → 1. Con
 * `toDate`, cuenta ambos extremos: `30/07 → 02/08` = 4 días (30, 31, 01, 02),
 * `31/12 → 02/01` = 3 días — funciona igual cruzando mes o año porque usa
 * `Date.UTC` normalizado a medianoche en ambos extremos, nunca la hora local
 * del proceso ni ninguna resta de milisegundos sobre un `Date` sin
 * normalizar. No recorta el rango a ningún mes: es el mismo helper que
 * `finnegans-export` usa indirectamente al leer `Novelty.quantityDays` ya
 * calculado por `novelties.service.ts` al crear la novedad.
 */
export function calendarDaysInclusive(fromDate: Date, toDate?: Date | null): number {
  if (!toDate) return 1;
  const from = Date.UTC(fromDate.getUTCFullYear(), fromDate.getUTCMonth(), fromDate.getUTCDate());
  const to = Date.UTC(toDate.getUTCFullYear(), toDate.getUTCMonth(), toDate.getUTCDate());
  if (to < from) {
    throw new RangeError("calendarDaysInclusive: toDate must be on or after fromDate");
  }
  return Math.round((to - from) / MS_PER_DAY) + 1;
}

/**
 * Formatea un instante como hora local Argentina "HH:MM" (24 horas). El
 * locale "es-AR" por default usa 12 horas con sufijo "a. m."/"p. m." en el
 * motor ICU de Node — `hour12: false` fuerza el formato 24 horas estándar.
 */
export function formatArgentinaTime(instant: Date): string {
  return new Intl.DateTimeFormat("es-AR", {
    timeZone: ARGENTINA_TIME_ZONE,
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(instant);
}

/**
 * Etapa 15M.21 (normalización global de fechas visibles): "DD/MM/AAAA" de una
 * FECHA CALENDARIO ya normalizada — acepta el `Date` `@db.Date` tal como lo
 * devuelve Prisma o su clave "YYYY-MM-DD" ya resuelta (ej. `dateKey` de un
 * incidente de inactividad). Mismo criterio que `periodFromCalendarDate`: NO
 * aplica corrimiento de huso horario, porque el valor ya representa el día
 * calendario correcto. Para texto de negocio (avisos de inactividad,
 * convocatorias a feriado, mensajes de error de vigencia, etc.) que hoy
 * interpola la fecha técnica directamente.
 */
export function formatArgentinaDate(value: Date | string): string {
  const key = typeof value === "string" ? value.slice(0, 10) : calendarDateKey(value);
  const [year, month, day] = key.split("-");
  return `${day}/${month}/${year}`;
}

/**
 * Etapa 15M.20 (docs/decisions/GLOBAL_USER_FACING_TEXT_POLICY_15M20.md):
 * "YYYY-MM" a texto humano ("septiembre de 2026") — para textos de negocio
 * (ej. `AuditLog.description`) que hoy interpolan el período técnico
 * directamente. No usar en contratos/exports/inputs, donde "YYYY-MM" sigue
 * siendo el formato correcto.
 */
export function humanizePeriodEs(period: string): string {
  const [year, month] = period.split("-").map(Number);
  if (!year || !month) return period;
  const label = new Intl.DateTimeFormat("es-AR", { month: "long", timeZone: "UTC" }).format(new Date(Date.UTC(year, month - 1, 1)));
  return `${label} de ${year}`;
}

/**
 * Instante real (UTC) correspondiente a "el día calendario Argentina de
 * `reference`, a las `time` (HH:MM) hora Argentina", opcionalmente +1 día.
 *
 * Reemplaza a `scheduledDateFor`, que usaba `Date.setHours()`/`getDate()` —
 * es decir, dependía de la zona horaria del PROCESO Node, no de Argentina
 * explícitamente. Esta versión da el mismo resultado sin importar en qué
 * huso horario corra el proceso.
 */
export function scheduledInstantForShiftTime(reference: Date, time: string, addDay = false): Date {
  const [rawHours, rawMinutes] = time.split(":").map(Number);
  const hours = rawHours || 0;
  const minutes = rawMinutes || 0;
  const parts = argentinaDateParts(reference);
  const day = parts.day + (addDay ? 1 : 0);
  return new Date(Date.UTC(parts.year, parts.month - 1, day, hours, minutes, 0, 0) - offsetMs());
}
