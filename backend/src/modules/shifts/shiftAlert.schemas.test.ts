import { describe, expect, it } from "vitest";
import { listShiftAlertsQuerySchema, shiftAlertTypeSchema } from "./shiftAlert.schemas";

// Etapa 10B (hallazgo 10A §11.4): CONCEPTO_NO_HABILITADO y
// SEGMENTO_SIN_CLASIFICAR ya existían en el enum de Prisma y se generaban en
// producción (workShiftEvaluationRunner.ts notifyClassificationAlerts), pero
// faltaban en este schema Zod — el filtro ?type=... de GET /shifts/alerts
// los rechazaba con 400.
describe("shiftAlertTypeSchema — Etapa 10B (enum drift corregido)", () => {
  it("acepta todos los tipos reales del enum de Prisma", () => {
    const allTypes = [
      "INGRESO_TARDE",
      "SALIDA_ANTICIPADA",
      "SALIDA_TARDIA",
      "TURNO_NO_IDENTIFICADO",
      "SHIFT_NOT_ENABLED_FOR_EMPLOYEE",
      "POSSIBLE_SHIFT_CONFIGURATION_MISSING",
      "JORNADA_INSUFICIENTE",
      "JORNADA_EXTENDIDA",
      "DESCANSO_INSUFICIENTE",
      "POSIBLE_OLVIDO_SALIDA",
      "CONCEPTO_NO_HABILITADO",
      "SEGMENTO_SIN_CLASIFICAR",
      "INGRESO_ANTICIPADO",
      "JORNADA_FUERA_DE_TURNO",
    ];
    for (const type of allTypes) {
      expect(shiftAlertTypeSchema.safeParse(type).success).toBe(true);
    }
  });

  it("Etapa 13A: acepta INGRESO_ANTICIPADO al filtrar el listado por type", () => {
    const result = listShiftAlertsQuerySchema.safeParse({ type: "INGRESO_ANTICIPADO" });
    expect(result.success).toBe(true);
  });

  it("CONCEPTO_NO_HABILITADO ya no es rechazado al filtrar el listado por type (antes devolvía 400)", () => {
    const result = listShiftAlertsQuerySchema.safeParse({ type: "CONCEPTO_NO_HABILITADO" });
    expect(result.success).toBe(true);
  });

  it("SEGMENTO_SIN_CLASIFICAR ya no es rechazado al filtrar el listado por type (antes devolvía 400)", () => {
    const result = listShiftAlertsQuerySchema.safeParse({ type: "SEGMENTO_SIN_CLASIFICAR" });
    expect(result.success).toBe(true);
  });

  it("sigue rechazando un tipo que no existe en el enum real", () => {
    expect(shiftAlertTypeSchema.safeParse("TIPO_INVENTADO").success).toBe(false);
  });
});

describe("listShiftAlertsQuerySchema — filtro Desde/Hasta", () => {
  it("sin fechas mantiene el comportamiento anterior (no agrega ningún rango)", () => {
    const parsed = listShiftAlertsQuerySchema.parse({});
    expect(parsed.dateFrom).toBeUndefined();
    expect(parsed.dateTo).toBeUndefined();
    expect(parsed.status).toBe("PENDIENTE");
    expect(parsed.take).toBe(20);
  });

  it("acepta un día específico, un rango y cada extremo por separado", () => {
    expect(listShiftAlertsQuerySchema.parse({ dateFrom: "2026-12-10", dateTo: "2026-12-10" })).toMatchObject({ dateFrom: "2026-12-10", dateTo: "2026-12-10" });
    expect(listShiftAlertsQuerySchema.parse({ dateFrom: "2026-12-01", dateTo: "2026-12-15" })).toMatchObject({ dateFrom: "2026-12-01", dateTo: "2026-12-15" });
    expect(listShiftAlertsQuerySchema.parse({ dateFrom: "2026-12-01" }).dateTo).toBeUndefined();
    expect(listShiftAlertsQuerySchema.parse({ dateTo: "2026-12-15" }).dateFrom).toBeUndefined();
  });

  it("rechaza Desde posterior a Hasta con un mensaje para el usuario", () => {
    const result = listShiftAlertsQuerySchema.safeParse({ dateFrom: "2026-12-16", dateTo: "2026-12-15" });
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.message).toBe("La fecha «Desde» no puede ser posterior a «Hasta».");
  });

  it("rechaza formatos y fechas inexistentes", () => {
    expect(listShiftAlertsQuerySchema.safeParse({ dateFrom: "10/12/2026" }).success).toBe(false);
    expect(listShiftAlertsQuerySchema.safeParse({ dateTo: "2026-02-30" }).success).toBe(false);
    expect(listShiftAlertsQuerySchema.safeParse({ dateFrom: "2026-12-10T00:00:00Z" }).success).toBe(false);
  });

  it("se combina con los filtros existentes sin alterarlos", () => {
    const parsed = listShiftAlertsQuerySchema.parse({ type: "INGRESO_TARDE", severity: "CRITICA", status: "ALL", search: " ana ", dateFrom: "2026-12-01", dateTo: "2026-12-15", take: "10" });
    expect(parsed).toMatchObject({ type: "INGRESO_TARDE", severity: "CRITICA", status: "ALL", search: "ana", dateFrom: "2026-12-01", dateTo: "2026-12-15", take: 10 });
  });
});
