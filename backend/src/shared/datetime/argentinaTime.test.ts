import { describe, expect, it } from "vitest";
import {
  argentinaCalendarDayOfInstant,
  argentinaCalendarDate,
  argentinaDateRangeBounds,
  argentinaDateKey,
  argentinaDayRange,
  calendarDateKey,
  calendarDaysBetweenKeys,
  calendarDaysInclusive,
  calendarWeekdayOfKey,
  mondayOfCalendarDateKey,
  dayOfMonthFromCalendarDate,
  dayOfMonthFromInstant,
  formatArgentinaDate,
  formatArgentinaTime,
  humanizePeriodEs,
  nextArgentinaMidnightUtc,
  nextCalendarDateKey,
  periodFromCalendarDate,
  previousCalendarDateKey,
  periodFromInstant,
  scheduledInstantForShiftTime,
} from "./argentinaTime";

describe("argentinaDateKey", () => {
  it("atribuye una fichada de las 23:30 hora Argentina al día Argentina correcto, no al día UTC siguiente", () => {
    // 2026-08-14 23:30 ART (UTC-3) = 2026-08-15 02:30 UTC.
    const instant = new Date("2026-08-15T02:30:00.000Z");
    expect(argentinaDateKey(instant)).toBe("2026-08-14");
  });

  it("no cambia nada para un instante bien entrado el día (sin ambigüedad de huso)", () => {
    // 2026-08-14 15:00 ART = 2026-08-14 18:00 UTC.
    const instant = new Date("2026-08-14T18:00:00.000Z");
    expect(argentinaDateKey(instant)).toBe("2026-08-14");
  });
});

describe("periodFromInstant / dayOfMonthFromInstant (el bug real: fichada 21:00-23:59 ART cruzando fin de mes)", () => {
  it("atribuye una jornada que arranca el 31/08 a las 22:00 ART al período de agosto, no septiembre", () => {
    // 2026-08-31 22:00 ART = 2026-09-01 01:00 UTC — con getters UTC crudos esto caía en septiembre/día 1.
    const shiftStartAt = new Date("2026-09-01T01:00:00.000Z");
    expect(periodFromInstant(shiftStartAt)).toBe("2026-08");
    expect(dayOfMonthFromInstant(shiftStartAt)).toBe(31);
  });

  it("cubre todo el rango 21:00-23:59 ART como el mismo día calendario Argentina", () => {
    const at2100 = new Date("2026-08-15T00:00:00.000Z"); // 2026-08-14 21:00 ART
    const at2359 = new Date("2026-08-15T02:59:00.000Z"); // 2026-08-14 23:59 ART
    expect(argentinaDateKey(at2100)).toBe("2026-08-14");
    expect(argentinaDateKey(at2359)).toBe("2026-08-14");
    expect(dayOfMonthFromInstant(at2100)).toBe(14);
    expect(dayOfMonthFromInstant(at2359)).toBe(14);
  });
});

describe("periodFromCalendarDate / dayOfMonthFromCalendarDate", () => {
  it("no aplica corrimiento de huso horario sobre una fecha-calendario ya normalizada", () => {
    const calendarDate = argentinaCalendarDate("2026-08-31");
    expect(periodFromCalendarDate(calendarDate)).toBe("2026-08");
    expect(dayOfMonthFromCalendarDate(calendarDate)).toBe(31);
  });

  it("demuestra por qué periodFromInstant y periodFromCalendarDate deben ser funciones distintas", () => {
    // Si se le aplicara corrección de huso a un valor ya normalizado a medianoche UTC,
    // el día se correría uno para atrás — este es exactamente el bug inverso a evitar.
    const calendarDate = argentinaCalendarDate("2026-08-01");
    expect(periodFromCalendarDate(calendarDate)).toBe("2026-08");
    expect(periodFromInstant(calendarDate)).toBe("2026-07");
    expect(dayOfMonthFromCalendarDate(calendarDate)).toBe(1);
    expect(dayOfMonthFromInstant(calendarDate)).toBe(31);
  });
});

describe("nextArgentinaMidnightUtc (turnos que cruzan medianoche)", () => {
  it("un turno que arranca 23:30 ART corta en la medianoche Argentina, no en la medianoche UTC", () => {
    const startAt = new Date("2026-08-15T02:30:00.000Z"); // 2026-08-14 23:30 ART
    const midnight = nextArgentinaMidnightUtc(startAt);
    // 2026-08-15 00:00 ART = 2026-08-15 03:00 UTC.
    expect(midnight.toISOString()).toBe("2026-08-15T03:00:00.000Z");
  });
});

describe("scheduledInstantForShiftTime (independiente de la zona horaria del proceso Node)", () => {
  it("construye el instante UTC correcto para una hora de turno en Argentina, sin usar Date local", () => {
    // 2026-08-14 09:00 ART = 2026-08-14 12:00 UTC.
    const reference = new Date("2026-08-14T12:00:00.000Z");
    const scheduled = scheduledInstantForShiftTime(reference, "09:00");
    expect(scheduled.toISOString()).toBe("2026-08-14T12:00:00.000Z");
  });

  it("suma un día cuando el turno cruza medianoche (addDay)", () => {
    const reference = new Date("2026-08-14T12:00:00.000Z"); // 2026-08-14 09:00 ART
    const scheduled = scheduledInstantForShiftTime(reference, "06:00", true);
    // 2026-08-15 06:00 ART = 2026-08-15 09:00 UTC.
    expect(scheduled.toISOString()).toBe("2026-08-15T09:00:00.000Z");
  });

  it("da el mismo resultado sin importar la zona horaria del proceso, porque no usa Date.setHours/getDate ni Intl con timeZone implícito", () => {
    // La implementación se construye enteramente con Date.UTC(...) y una constante de offset
    // explícita — nunca lee la hora local del proceso. Por eso comparar por .toISOString()
    // (siempre en UTC, sin importar la TZ de quien ejecuta el test) alcanza para probar que
    // el resultado es determinístico. El scheduledDateFor anterior fallaba esta misma prueba
    // conceptual: dependía de `Date.prototype.setHours`, que sí varía según la TZ del proceso.
    // 2026-01-01 00:00 UTC es todavía 2025-12-31 21:00 en Argentina (UTC-3) — el resultado
    // debe usar el día calendario ARGENTINA de la referencia (31/12), no el día UTC (01/01).
    const reference = new Date("2026-01-01T00:00:00.000Z");
    const first = scheduledInstantForShiftTime(reference, "14:45").getTime();
    const second = scheduledInstantForShiftTime(new Date(reference.getTime()), "14:45").getTime();
    expect(first).toBe(second);
    expect(new Date(first).toISOString()).toBe("2025-12-31T17:45:00.000Z");
  });
});

describe("calendarDaysInclusive — Etapa 15L.5 (docs/decisions/NOVELTY_QUANTITY_SEMANTICS_15L5.md)", () => {
  it("sin toDate: 1 día", () => {
    expect(calendarDaysInclusive(argentinaCalendarDate("2026-07-15"), null)).toBe(1);
  });

  it("toDate igual a fromDate: 1 día", () => {
    expect(calendarDaysInclusive(argentinaCalendarDate("2026-07-15"), argentinaCalendarDate("2026-07-15"))).toBe(1);
  });

  it("30/07 → 02/08: 4 días (cruza de mes, sin recortar al mes de fromDate)", () => {
    expect(calendarDaysInclusive(argentinaCalendarDate("2026-07-30"), argentinaCalendarDate("2026-08-02"))).toBe(4);
  });

  it("31/12 → 02/01 del año siguiente: 3 días (cruza de año)", () => {
    expect(calendarDaysInclusive(argentinaCalendarDate("2026-12-31"), argentinaCalendarDate("2027-01-02"))).toBe(3);
  });

  it("28/02 → 01/03 en año bisiesto (2028): 3 días (incluye el 29/02)", () => {
    expect(calendarDaysInclusive(argentinaCalendarDate("2028-02-28"), argentinaCalendarDate("2028-03-01"))).toBe(3);
  });

  it("28/02 → 01/03 en año NO bisiesto (2026): 2 días", () => {
    expect(calendarDaysInclusive(argentinaCalendarDate("2026-02-28"), argentinaCalendarDate("2026-03-01"))).toBe(2);
  });

  it("toDate anterior a fromDate: lanza en vez de devolver un número negativo/engañoso", () => {
    expect(() => calendarDaysInclusive(argentinaCalendarDate("2026-08-02"), argentinaCalendarDate("2026-07-30"))).toThrow(RangeError);
  });

  it("la hora-de-día del Date no altera el resultado (se normaliza a medianoche UTC en ambos extremos)", () => {
    const fromWithTime = new Date("2026-07-30T23:59:59.999Z");
    const toWithTime = new Date("2026-08-02T00:00:00.001Z");
    expect(calendarDaysInclusive(fromWithTime, toWithTime)).toBe(4);
  });

  it("rango largo dentro del mismo mes: cuenta todos los días, no sólo hasta fin de mes", () => {
    expect(calendarDaysInclusive(argentinaCalendarDate("2026-07-01"), argentinaCalendarDate("2026-07-31"))).toBe(31);
  });
});

describe("calendarDateKey — Etapa 15M.19A (inversa de argentinaCalendarDate)", () => {
  it("es la inversa exacta de argentinaCalendarDate para cualquier clave", () => {
    expect(calendarDateKey(argentinaCalendarDate("2026-09-13"))).toBe("2026-09-13");
  });

  it("no aplica corrimiento de huso horario sobre una fecha-calendario ya normalizada (mismo criterio que periodFromCalendarDate)", () => {
    // Si aplicara el offset de -3h, medianoche UTC se correría al día anterior.
    expect(calendarDateKey(new Date("2026-09-01T00:00:00.000Z"))).toBe("2026-09-01");
  });
});

describe("nextCalendarDateKey — Etapa 15M.19A (catch-up de attendanceInactivityScheduler)", () => {
  it("suma un día calendario simple", () => {
    expect(nextCalendarDateKey("2026-09-12")).toBe("2026-09-13");
  });

  it("cruza fin de mes", () => {
    expect(nextCalendarDateKey("2026-09-30")).toBe("2026-10-01");
  });

  it("cruza fin de año", () => {
    expect(nextCalendarDateKey("2026-12-31")).toBe("2027-01-01");
  });

  it("respeta año bisiesto", () => {
    expect(nextCalendarDateKey("2028-02-28")).toBe("2028-02-29");
    expect(nextCalendarDateKey("2028-02-29")).toBe("2028-03-01");
  });

  it("año NO bisiesto salta directo de 28/02 a 01/03", () => {
    expect(nextCalendarDateKey("2026-02-28")).toBe("2026-03-01");
  });
});

describe("previousCalendarDateKey — A6 (cierre de una ubicación en D − 1)", () => {
  it("resta un día calendario cruzando mes, año y bisiesto, sin corrimiento de huso horario", () => {
    expect(previousCalendarDateKey("2026-10-07")).toBe("2026-10-06");
    expect(previousCalendarDateKey("2026-10-01")).toBe("2026-09-30");
    expect(previousCalendarDateKey("2027-01-01")).toBe("2026-12-31");
    expect(previousCalendarDateKey("2028-03-01")).toBe("2028-02-29");
    expect(previousCalendarDateKey("2026-03-01")).toBe("2026-02-28");
  });
});

describe("argentinaCalendarDate / argentinaDayRange", () => {
  it("argentinaCalendarDate produce medianoche UTC para la clave dada", () => {
    expect(argentinaCalendarDate("2026-08-14").toISOString()).toBe("2026-08-14T00:00:00.000Z");
  });

  it("argentinaDayRange da el rango [00:00, 24:00) en hora Argentina real, no UTC", () => {
    const { startAt, endAt } = argentinaDayRange("2026-08-14");
    // 2026-08-14 00:00 ART = 2026-08-14 03:00 UTC.
    expect(startAt.toISOString()).toBe("2026-08-14T03:00:00.000Z");
    expect(endAt.toISOString()).toBe("2026-08-15T03:00:00.000Z");
  });
});

describe("argentinaDateRangeBounds (filtros Desde/Hasta por fecha del hecho)", () => {
  it("sin fechas no filtra", () => {
    expect(argentinaDateRangeBounds()).toBeUndefined();
    expect(argentinaDateRangeBounds(undefined, undefined)).toBeUndefined();
  });

  it("un día específico (Desde = Hasta) cubre [00:00, 24:00) Argentina de ese día", () => {
    expect(argentinaDateRangeBounds("2026-12-10", "2026-12-10")).toEqual({
      gte: new Date("2026-12-10T03:00:00.000Z"),
      lt: new Date("2026-12-11T03:00:00.000Z"),
    });
  });

  it("un rango incluye ambos extremos completos", () => {
    expect(argentinaDateRangeBounds("2026-12-01", "2026-12-15")).toEqual({
      gte: new Date("2026-12-01T03:00:00.000Z"),
      lt: new Date("2026-12-16T03:00:00.000Z"),
    });
  });

  it("sólo Desde o sólo Hasta dejan abierto el otro extremo", () => {
    expect(argentinaDateRangeBounds("2026-12-01")).toEqual({ gte: new Date("2026-12-01T03:00:00.000Z") });
    expect(argentinaDateRangeBounds(undefined, "2026-12-15")).toEqual({ lt: new Date("2026-12-16T03:00:00.000Z") });
  });

  it("23:59 Argentina del último día entra; 00:00 Argentina del día siguiente no (no usa días UTC)", () => {
    const bounds = argentinaDateRangeBounds("2026-12-10", "2026-12-10")!;
    const lastMinute = new Date("2026-12-11T02:59:59.999Z"); // 10/12 23:59:59.999 ART
    const nextMidnight = new Date("2026-12-11T03:00:00.000Z"); // 11/12 00:00 ART
    const previousNight = new Date("2026-12-10T02:59:59.999Z"); // 09/12 23:59:59.999 ART
    expect(lastMinute >= bounds.gte! && lastMinute < bounds.lt!).toBe(true);
    expect(nextMidnight < bounds.lt!).toBe(false);
    expect(previousNight >= bounds.gte!).toBe(false);
  });
});

// Etapa 15M.21 (normalización global de fechas visibles): estos tres helpers
// son los que traducen fecha/hora técnica a texto que ve RRHH — se cubren acá
// porque antes no tenían test propio y ya hubo un bug real (formatArgentinaTime
// devolvía "02:35 p. m." en vez de "14:35" por el default 12hs del locale
// "es-AR" en el motor ICU de Node).
describe("formatArgentinaDate", () => {
  it("formatea una clave 'YYYY-MM-DD' calendario sin corrimiento de huso horario", () => {
    expect(formatArgentinaDate("2026-09-21")).toBe("21/09/2026");
  });

  it("formatea un Date @db.Date (medianoche UTC) sin correrlo un día para atrás", () => {
    expect(formatArgentinaDate(argentinaCalendarDate("2026-09-21"))).toBe("21/09/2026");
  });

  it("no confunde un string con hora/offset: sólo toma los primeros 10 caracteres", () => {
    expect(formatArgentinaDate("2026-01-05T00:00:00.000Z")).toBe("05/01/2026");
  });
});

describe("formatArgentinaTime", () => {
  it("formatea en 24 horas ('HH:MM'), nunca en 12 horas con 'a. m.'/'p. m.'", () => {
    // 2026-09-21 17:35 UTC = 2026-09-21 14:35 ART.
    const instant = new Date("2026-09-21T17:35:00.000Z");
    expect(formatArgentinaTime(instant)).toBe("14:35");
  });

  it("resuelve la madrugada Argentina (antes de las 10) con cero a la izquierda", () => {
    // 2026-09-19 08:11 UTC = 2026-09-19 05:11 ART.
    const instant = new Date("2026-09-19T08:11:00.000Z");
    expect(formatArgentinaTime(instant)).toBe("05:11");
  });
});

describe("humanizePeriodEs", () => {
  it("convierte 'YYYY-MM' a 'mes de año' en español", () => {
    expect(humanizePeriodEs("2026-09")).toBe("septiembre de 2026");
  });

  it("devuelve el valor original si no matchea el formato esperado", () => {
    expect(humanizePeriodEs("no-period")).toBe("no-period");
  });
});

// R4.2 (docs/decisions/SHIFT_ROTATION_AUDIT_PLAN.md §25.3): helpers de semana
// para rotaciones, sobre fechas calendario (sin huso ni DST).
describe("calendarDaysBetweenKeys / calendarWeekdayOfKey / mondayOfCalendarDateKey", () => {
  it("diferencia con signo, cruzando meses, años y un 29 de febrero", () => {
    expect(calendarDaysBetweenKeys("2026-11-02", "2026-11-09")).toBe(7);
    expect(calendarDaysBetweenKeys("2026-11-09", "2026-11-02")).toBe(-7);
    expect(calendarDaysBetweenKeys("2026-11-30", "2026-12-01")).toBe(1);
    expect(calendarDaysBetweenKeys("2026-12-31", "2027-01-01")).toBe(1);
    expect(calendarDaysBetweenKeys("2028-02-28", "2028-03-01")).toBe(2);
    expect(calendarDaysBetweenKeys("2026-11-02", "2026-11-02")).toBe(0);
  });

  it("día de la semana: 0 = domingo … 6 = sábado", () => {
    expect(calendarWeekdayOfKey("2026-11-02")).toBe(1); // lunes
    expect(calendarWeekdayOfKey("2026-11-06")).toBe(5); // viernes
    expect(calendarWeekdayOfKey("2026-11-07")).toBe(6); // sábado
    expect(calendarWeekdayOfKey("2026-11-08")).toBe(0); // domingo
  });

  it("lunes de la semana lunes→domingo: el domingo pertenece a la semana del lunes anterior", () => {
    expect(mondayOfCalendarDateKey("2026-11-02")).toBe("2026-11-02");
    expect(mondayOfCalendarDateKey("2026-11-06")).toBe("2026-11-02");
    expect(mondayOfCalendarDateKey("2026-11-08")).toBe("2026-11-02");
    expect(mondayOfCalendarDateKey("2026-11-09")).toBe("2026-11-09");
    expect(mondayOfCalendarDateKey("2026-12-01")).toBe("2026-11-30");
    expect(mondayOfCalendarDateKey("2027-01-01")).toBe("2026-12-28");
  });
});

describe("argentinaCalendarDayOfInstant — I1 (fila de 0 h de una jornada sin salida)", () => {
  it.each([
    ["ingreso 23:15 ART: día de inicio, no el día UTC siguiente", "2026-08-15T02:15:00.000Z", "2026-08-14", "2026-08", 14],
    ["ingreso 21:00 ART exacto (00:00 UTC del día siguiente)", "2026-08-15T00:00:00.000Z", "2026-08-14", "2026-08", 14],
    ["ingreso 20:59 ART: mismo día en ambos husos", "2026-08-14T23:59:00.000Z", "2026-08-14", "2026-08", 14],
    ["ingreso 19:00 ART (sereno)", "2026-08-31T22:00:00.000Z", "2026-08-31", "2026-08", 31],
    ["cambio de mes: 31/08 23:15 ART queda en agosto", "2026-09-01T02:15:00.000Z", "2026-08-31", "2026-08", 31],
    ["cambio de año: 31/12 23:30 ART queda en diciembre", "2027-01-01T02:30:00.000Z", "2026-12-31", "2026-12", 31],
    ["ingreso 00:30 ART: ya es el día siguiente", "2026-09-01T03:30:00.000Z", "2026-09-01", "2026-09", 1],
  ])("%s", (_label, instant, dateKey, period, day) => {
    const result = argentinaCalendarDayOfInstant(new Date(instant));
    expect(result.date.toISOString()).toBe(`${dateKey}T00:00:00.000Z`);
    expect(result).toMatchObject({ period, day });
    // Invariante que la detección histórica verifica en la base: date == make_date(period, day).
    expect(`${result.period}-${String(result.day).padStart(2, "0")}`).toBe(dateKey);
  });
});
