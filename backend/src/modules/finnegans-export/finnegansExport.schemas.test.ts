import { describe, expect, it } from "vitest";
import { finnegansExportQuerySchema, finnegansExportRequestSchema, finnegansSelectionReviewSchema } from "./finnegansExport.schemas";

// FN3 (docs/plans/FINNEGANS_NOVELTIES_INTEGRATION_PLAN.md §13) + FN6 (§24).
const hash = "a".repeat(64);
const novelty = "0b8f6a3e-2c1d-4e5f-8a9b-1c2d3e4f5a6b";
const body = { period: "2026-09", format: "XLS", idempotencyKey: "4f9d4b7e-6c1a-4b8e-9d2f-0a1b2c3d4e5f", noveltyIds: [novelty], confirmationFingerprint: hash };

describe("finnegansExportRequestSchema — FN3", () => {
  it("acepta XLS con fecha de aplicación y hash confirmado", () => {
    expect(finnegansExportRequestSchema.parse({ ...body, applicationDate: "2026-09-30", confirmationFingerprint: hash })).toMatchObject({ format: "XLS", applicationDate: "2026-09-30", confirmationFingerprint: hash });
  });

  it("los formatos históricos siguen válidos, pero sin fecha de aplicación", () => {
    expect(finnegansExportRequestSchema.safeParse({ ...body, format: "XLSX" }).success).toBe(true);
    expect(finnegansExportRequestSchema.safeParse({ ...body, format: "CSV", applicationDate: "2026-09-30" }).success).toBe(false);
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

describe("selección — FN6 (D18)", () => {
  it("exige noveltyIds y la huella de la revisión en todos los formatos", () => {
    for (const format of ["XLS", "XLSX", "CSV"]) {
      expect(finnegansExportRequestSchema.safeParse({ ...body, format }).success).toBe(true);
      expect(finnegansExportRequestSchema.safeParse({ ...body, format, confirmationFingerprint: undefined }).success).toBe(false);
      expect(finnegansExportRequestSchema.safeParse({ ...body, format, noveltyIds: undefined }).success).toBe(false);
    }
  });

  it("rechaza selecciones vacías, con repetidos, con ids que no son UUID o de más de 10.000", () => {
    const many = Array.from({ length: 10_001 }, (_, index) => `00000000-0000-4000-8000-${index.toString(16).padStart(12, "0")}`);
    for (const noveltyIds of [[], [novelty, novelty], ["abc"], many]) {
      expect(finnegansExportRequestSchema.safeParse({ ...body, noveltyIds }).success).toBe(false);
      expect(finnegansSelectionReviewSchema.safeParse({ period: "2026-09", format: "XLS", noveltyIds }).success).toBe(false);
    }
    expect(finnegansSelectionReviewSchema.safeParse({ period: "2026-09", format: "XLS", noveltyIds: many.slice(0, 10_000) }).success).toBe(true);
  });

  it("acknowledgePreviouslyExported es booleano y opcional", () => {
    expect(finnegansExportRequestSchema.parse({ ...body, acknowledgePreviouslyExported: true })).toMatchObject({ acknowledgePreviouslyExported: true });
    expect(finnegansExportRequestSchema.safeParse({ ...body, acknowledgePreviouslyExported: "yes" }).success).toBe(false);
  });

  it("la revisión acepta fecha de aplicación sólo con XLS", () => {
    expect(finnegansSelectionReviewSchema.safeParse({ period: "2026-09", format: "XLS", applicationDate: "2026-10-01", noveltyIds: [novelty] }).success).toBe(true);
    expect(finnegansSelectionReviewSchema.safeParse({ period: "2026-09", format: "XLSX", applicationDate: "2026-10-01", noveltyIds: [novelty] }).success).toBe(false);
  });
});
