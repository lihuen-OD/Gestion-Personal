import { describe, expect, it } from "vitest";
import { evaluateFlexibleDay, nearestOccurrence, shiftOverBeforeExit, type ShiftOccurrence } from "./flexibleShiftSelection";

const DAY = "2027-01-12";
/** "07:00", o "+07:00" para el día siguiente. */
const at = (time: string) => new Date(+new Date(`${DAY}T${time.replace("+", "")}:00-03:00`) + (time.startsWith("+") ? 86_400_000 : 0));
const shift = (code: string, start: string, end: string): ShiftOccurrence => ({ templateId: code, code, startTime: start, endTime: end.replace("+", ""), startAt: at(start), endAt: at(end), entryToleranceAfterMinutes: 10, exitToleranceBeforeMinutes: 20, exitToleranceAfterMinutes: 20 });
const M = shift("M", "07:00", "15:00");
const T = shift("T", "15:00", "23:00");
const N = shift("N", "23:00", "+07:00");
const run = (worked: Array<[string, string | null]>, { scheduled = M, candidates = [M, T, N] } = {}) => {
  const result = evaluateFlexibleDay({ scheduled, candidates, sessions: worked.map(([from, to], index) => ({ id: `s${index}`, startAt: at(from), endAt: to ? at(to) : null })) });
  return [result.outcome, result.detected?.code ?? null, result.findings.map((finding) => [finding.type, finding.minutes])];
};

describe("evaluateFlexibleDay — programado 07–15 en un grupo 07–15 / 15–23 / 23–07", () => {
  it.each<[string, Array<[string, string | null]>, unknown[]]>([
    ["07–15: programado", [["07:00", "15:00"]], ["TURNO_PROGRAMADO", "M", []]],
    ["07:10–14:40: dentro de las tolerancias", [["07:10", "14:40"]], ["TURNO_PROGRAMADO", "M", []]],
    ["08–15: tardanza confirmada", [["08:00", "15:00"]], ["PROGRAMADO_INCOMPLETO", "M", [["INGRESO_TARDE", 60]]]],
    ["07–12: salida anticipada confirmada", [["07:00", "12:00"]], ["PROGRAMADO_INCOMPLETO", "M", [["SALIDA_ANTICIPADA", 180]]]],
    ["15–23: tarde completo, sin aviso", [["15:00", "23:00"]], ["TURNO_ALTERNATIVO", "T", []]],
    ["16–23: posible tardanza", [["16:00", "23:00"]], ["ALTERNATIVO_INCOMPLETO", "T", [["POSIBLE_INGRESO_TARDE", 60]]]],
    ["15–22: posible salida anticipada", [["15:00", "22:00"]], ["ALTERNATIVO_INCOMPLETO", "T", [["POSIBLE_SALIDA_ANTICIPADA", 60]]]],
    ["16–22: ambas posibles", [["16:00", "22:00"]], ["ALTERNATIVO_INCOMPLETO", "T", [["POSIBLE_INGRESO_TARDE", 60], ["POSIBLE_SALIDA_ANTICIPADA", 60]]]],
    ["10–18: horario no identificado", [["10:00", "18:00"]], ["HORARIO_NO_IDENTIFICADO", null, [["HORARIO_NO_IDENTIFICADO", 480]]]],
    ["23–07: noche completa", [["23:00", "+07:00"]], ["TURNO_ALTERNATIVO", "N", []]],
    ["00:30–07 (+1): noche incompleta", [["+00:30", "+07:00"]], ["ALTERNATIVO_INCOMPLETO", "N", [["POSIBLE_INGRESO_TARDE", 90]]]],
    ["sin fichadas: posible ausencia", [], ["SIN_FICHADAS", null, [["POSIBLE_AUSENCIA", null]]]],
    ["06–16: adelanto y salida tardía no se informan", [["06:00", "16:00"]], ["TURNO_PROGRAMADO", "M", []]],
    ["07–11 y 12–15: dos tramos de un turno", [["07:00", "11:00"], ["12:00", "15:00"]], ["TURNO_PROGRAMADO", "M", []]],
    ["07–07:30 y 14:30–15: extremos en horario, casi nada trabajado", [["07:00", "07:30"], ["14:30", "15:00"]], ["HORARIO_NO_IDENTIFICADO", null, [["HORARIO_NO_IDENTIFICADO", 60]]]],
    ["07–07:10 y 14:50–15: ídem, 20 minutos", [["07:00", "07:10"], ["14:50", "15:00"]], ["HORARIO_NO_IDENTIFICADO", null, [["HORARIO_NO_IDENTIFICADO", 20]]]],
    ["tres tramos cortos: el hueco tampoco se tapa sumando tramos", [["07:00", "07:30"], ["11:00", "11:30"], ["14:30", "15:00"]], ["HORARIO_NO_IDENTIFICADO", null, [["HORARIO_NO_IDENTIFICADO", 90]]]],
    ["07–07:10 y 14–14:20: no se reduce a 40 min de salida anticipada", [["07:00", "07:10"], ["14:00", "14:20"]], ["HORARIO_NO_IDENTIFICADO", null, [["HORARIO_NO_IDENTIFICADO", 30]]]],
    ["tramos superpuestos: el mismo tiempo no cuenta dos veces", [["07:00", "08:00"], ["07:00", "08:00"], ["07:00", "08:00"], ["07:00", "08:00"], ["14:50", "15:00"]], ["HORARIO_NO_IDENTIFICADO", null, [["HORARIO_NO_IDENTIFICADO", 70]]]],
    ["07–09 y nada más: salida anticipada confirmada", [["07:00", "09:00"]], ["PROGRAMADO_INCOMPLETO", "M", [["SALIDA_ANTICIPADA", 360]]]],
    ["justo el umbral (4 h en dos tramos): programado", [["07:00", "09:00"], ["13:00", "15:00"]], ["TURNO_PROGRAMADO", "M", []]],
    ["un minuto por debajo del umbral", [["07:00", "09:00"], ["13:01", "15:00"]], ["HORARIO_NO_IDENTIFICADO", null, [["HORARIO_NO_IDENTIFICADO", 239]]]],
    ["15–15:10 y 22:50–23: tampoco reconoce un alternativo", [["15:00", "15:10"], ["22:50", "23:00"]], ["HORARIO_NO_IDENTIFICADO", null, [["HORARIO_NO_IDENTIFICADO", 20]]]],
    ["15:00 sin salida: turno tarde, sin tardanza", [["15:00", null]], ["SALIDA_FALTANTE", "T", []]],
    ["16:00 sin salida: nunca una tardanza confirmada", [["16:00", null]], ["SALIDA_FALTANTE", "T", [["POSIBLE_INGRESO_TARDE", 60]]]],
    ["08:00 sin salida: posible, no confirmada", [["08:00", null]], ["SALIDA_FALTANTE", "M", [["POSIBLE_INGRESO_TARDE", 60]]]],
    ["11:00 sin salida: no se infiere nada", [["11:00", null]], ["SALIDA_FALTANTE", null, []]],
    ["07–15 completo y otra jornada sin salida", [["07:00", "15:00"], ["23:00", null]], ["TURNO_PROGRAMADO", "M", []]],
  ])("%s", (_name, worked, expected) => expect(run(worked)).toEqual(expected));

  it("turnos superpuestos: 08–16 completo se reconoce aunque parezca una tardanza de 07–15", () => {
    const overlapping = shift("M8", "08:00", "16:00");
    expect(run([["08:00", "16:00"]], { candidates: [M, overlapping, T, N] })).toEqual(["TURNO_ALTERNATIVO", "M8", []]);
    // Sin ese turno vigente en la fecha, la misma jornada es una tardanza confirmada.
    expect(run([["08:00", "16:00"]])).toEqual(["PROGRAMADO_INCOMPLETO", "M", [["INGRESO_TARDE", 60]]]);
  });

  it("dos alternativos incompletos igual de cercanos: no identificado", () => {
    const a = shift("A", "15:00", "23:00");
    const b = shift("B", "15:15", "23:15");
    expect(run([["16:30", "22:00"]], { candidates: [M, a, b] })[0]).toBe("HORARIO_NO_IDENTIFICADO");
  });

  it("programado de noche y trabajado de mañana: mismo criterio", () => {
    expect(run([["07:00", "15:00"]], { scheduled: N })).toEqual(["TURNO_ALTERNATIVO", "M", []]);
    expect(run([["23:40", "+07:00"]], { scheduled: N })).toEqual(["PROGRAMADO_INCOMPLETO", "N", [["INGRESO_TARDE", 40]]]);
  });

  it("noche con hueco que cruza la medianoche: la cobertura manda igual", () => {
    expect(run([["23:00", "23:10"], ["+06:50", "+07:00"]], { scheduled: N })).toEqual(["HORARIO_NO_IDENTIFICADO", null, [["HORARIO_NO_IDENTIFICADO", 20]]]);
    expect(run([["23:00", "+01:30"], ["+05:00", "+07:00"]], { scheduled: N })).toEqual(["TURNO_PROGRAMADO", "N", []]);
  });

  it("ninguna combinación de tramos cerrados termina incompleta y sin hallazgos", () => {
    const times = ["06:50", "07:00", "07:10", "09:00", "11:00", "13:00", "14:50", "15:00", "15:10", "18:00", "22:50", "23:00", "+01:00", "+06:50", "+07:00"];
    for (let a = 0; a < times.length; a += 1) for (let b = a + 1; b < times.length; b += 1) for (let c = b; c < times.length; c += 1) for (let d = c + 1; d < times.length; d += 1) {
      for (const scheduled of [M, N]) {
        const [outcome, , findings] = run([[times[a]!, times[b]!], [times[c]!, times[d]!]], { scheduled });
        if (!["TURNO_PROGRAMADO", "TURNO_ALTERNATIVO"].includes(outcome as string)) expect({ worked: [a, b, c, d].map((i) => times[i]), findings }).not.toMatchObject({ findings: [] });
      }
    }
  });
});

describe("nearestOccurrence — a qué fecha pertenece una entrada", () => {
  const yesterdayNight = { ...N, templateId: "N-1", startAt: new Date(+N.startAt - 86_400_000) };
  it.each([["06:50", "M"], ["10:00", "M"], ["14:50", "T"], ["22:45", "N"], ["+00:20", "N"], ["00:15", "N-1"], ["03:00", "N-1"], ["05:30", "M"]])("%s → %s", (time, expected) => {
    expect(nearestOccurrence(at(time), [yesterdayNight, M, T, N])!.templateId).toBe(expected);
  });
});

describe("shiftOverBeforeExit — programado 15–23, con el turno siguiente a las 07:00", () => {
  it.each<[string, string, string, [string, number] | null]>([
    ["noche completa: la salida es la de su turno", "22:50", "+07:00", null],
    ["noche, dentro de la tolerancia de salida", "23:00", "+07:20", null],
    ["noche, pasada la tolerancia", "23:00", "+07:21", ["N", 21]],
    ["noche con entrada tarde", "+00:30", "+07:00", null],
    ["tarde (el programado) hasta la mañana", "15:00", "+06:55", ["T", 475]],
    ["tarde en horario", "15:00", "23:10", null],
  ])("%s", (_name, from, to, expected) => {
    const over = shiftOverBeforeExit(at(from), at(to), T, [M, T, N]);
    expect(over && [over.code, over.minutesAfterEnd]).toEqual(expected);
  });

  it("el horario de la convocatoria manda sobre el de la plantilla", () => {
    const convoked = { ...T, endAt: at("+07:00") };
    expect(shiftOverBeforeExit(at("15:00"), at("+07:00"), convoked, [M, T, N])).toBeNull();
  });
});
