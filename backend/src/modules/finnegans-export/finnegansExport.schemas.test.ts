import { describe, expect, it } from "vitest";
import { finnegansExportQuerySchema, finnegansExportRequestSchema } from "./finnegansExport.schemas";

// FN3 (docs/plans/FINNEGANS_NOVELTIES_INTEGRATION_PLAN.md §13).
const body = { period: "2026-09", format: "XLS", idempotencyKey: "4f9d4b7e-6c1a-4b8e-9d2f-0a1b2c3d4e5f" };
const hash = "a".repeat(64);

describe("finnegansExportRequestSchema — FN3", () => {
  it("acepta XLS con fecha de aplicación y hash confirmado", () => {
    expect(finnegansExportRequestSchema.parse({ ...body, applicationDate: "2026-09-30", confirmationFingerprint: hash })).toMatchObject({ format: "XLS", applicationDate: "2026-09-30", confirmationFingerprint: hash });
  });

  it("los formatos históricos siguen válidos, pero sin campos del formato de importación", () => {
    expect(finnegansExportRequestSchema.safeParse({ ...body, format: "XLSX" }).success).toBe(true);
    expect(finnegansExportRequestSchema.safeParse({ ...body, format: "CSV", applicationDate: "2026-09-30" }).success).toBe(false);
    expect(finnegansExportRequestSchema.safeParse({ ...body, format: "XLSX", confirmationFingerprint: hash }).success).toBe(false);
  });

  it.each(["30/09/2026", "2026-9-30", ""])("rechaza la fecha mal formada %j", (applicationDate) => {
    expect(finnegansExportRequestSchema.safeParse({ ...body, applicationDate }).success).toBe(false);
  });

  it.each(["A".repeat(64), "a".repeat(63), "g".repeat(64)])("rechaza un hash que no es SHA-256 hex en minúsculas", (confirmationFingerprint) => {
    expect(finnegansExportRequestSchema.safeParse({ ...body, confirmationFingerprint }).success).toBe(false);
  });
});

describe("finnegansExportQuerySchema — FN3", () => {
  it("la preview sin formato sigue igual; applicationDate sólo con XLS", () => {
    expect(finnegansExportQuerySchema.parse({ period: "2026-09" })).not.toHaveProperty("format");
    expect(finnegansExportQuerySchema.safeParse({ period: "2026-09", format: "XLS", applicationDate: "2026-10-01" }).success).toBe(true);
    expect(finnegansExportQuerySchema.safeParse({ period: "2026-09", applicationDate: "2026-10-01" }).success).toBe(false);
  });
});

describe("período — FN3 §17", () => {
  it.each([["2026-01", true], ["2026-12", true], ["2026-00", false], ["2026-13", false], ["2026-1", false], ["2026-99", false]])("%s → válido: %s", (period, valid) => {
    expect(finnegansExportQuerySchema.safeParse({ period }).success).toBe(valid);
    expect(finnegansExportRequestSchema.safeParse({ ...body, period }).success).toBe(valid);
  });
});
