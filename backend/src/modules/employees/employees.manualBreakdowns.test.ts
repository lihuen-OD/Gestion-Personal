import { describe, expect, it, vi } from "vitest";
import { closureGuardMocks } from "../../shared/testing/closureGuardMocks";
import { manualCorrectionMocks } from "../../shared/testing/manualCorrectionMocks";
import type { Mock } from "vitest";
import { readFileSync } from "node:fs";
import { prisma } from "../../shared/prisma/client";
import { employeesRepository } from "./employees.repository";
import { upsertManualHourConceptBreakdownSchema } from "./employees.schemas";

vi.mock("../../shared/prisma/client", () => ({
  prisma: {
    $transaction: vi.fn(),
    hourConceptBreakdown: { deleteMany: vi.fn(), findFirst: vi.fn(), update: vi.fn(), findMany: vi.fn() },
    timeEntry: { aggregate: vi.fn() },
  },
}));

const mockedPrisma = prisma as unknown as { hourConceptBreakdown: { findFirst: Mock; update: Mock; findMany: Mock }; timeEntry: { aggregate: Mock } };

const base = {
  employeeId: "employee-1",
  hourConceptId: "11111111-1111-4111-8111-111111111111",
  date: new Date("2026-08-12T00:00:00.000Z"),
  period: "2026-08",
  day: 12,
  minutes: 120,
  appliedMultiplier: 2,
  observation: "Traslado",
  createdByUserId: "user-1",
};

describe("manual HourConceptBreakdown persistence", () => {
  it("crea un registro MANUAL efectivo (APROBADO) con su autor", async () => {
    const tx = {
      ...closureGuardMocks(),
      ...manualCorrectionMocks(),
      hourConceptBreakdown: {
        findFirst: vi.fn().mockResolvedValue(null),
        create: vi.fn().mockResolvedValue({ id: "breakdown-1", source: "MANUAL", status: "APROBADO" }),
      },
    };
    (prisma.$transaction as unknown as Mock).mockImplementation(async (callback: (client: typeof tx) => unknown) => callback(tx));
    await expect(employeesRepository.saveManualHourConceptBreakdown({ ...base, approvedByUserId: "user-rrhh" })).resolves.toMatchObject({ operation: "CREATE" });
    expect(tx.hourConceptBreakdown.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ source: "MANUAL", status: "APROBADO", minutes: 120, approvedByUserId: "user-rrhh", approvedAt: expect.any(Date) }),
    });
  });

  it("actualiza el registro existente a APROBADO y conserva el autor", async () => {
    const tx = {
      ...closureGuardMocks(),
      ...manualCorrectionMocks(),
      hourConceptBreakdown: {
        findFirst: vi.fn().mockResolvedValue({ id: "breakdown-1" }),
        update: vi.fn().mockResolvedValue({ id: "breakdown-1", minutes: 120 }),
        deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
        create: vi.fn(),
      },
    };
    (prisma.$transaction as unknown as Mock).mockImplementation(async (callback: (client: typeof tx) => unknown) => callback(tx));

    const result = await employeesRepository.saveManualHourConceptBreakdown({ ...base, approvedByUserId: "user-rrhh" });
    expect(result.operation).toBe("UPDATE");
    expect(tx.hourConceptBreakdown.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "breakdown-1" },
      data: expect.objectContaining({ status: "APROBADO", minutes: 120, approvedByUserId: "user-rrhh", approvedAt: expect.any(Date) }),
    }));
  });

  // docs/decisions/MANUAL_BREAKDOWN_PRECEDENCE.md
  it("minutes cero persiste un cero explícito (no borra la corrección)", async () => {
    const tx = {
      ...closureGuardMocks(),
      ...manualCorrectionMocks(),
      hourConceptBreakdown: {
        findFirst: vi.fn().mockResolvedValue(null),
        create: vi.fn().mockResolvedValue({ id: "breakdown-1", minutes: 0, source: "MANUAL" }),
        deleteMany: vi.fn(),
      },
    };
    (prisma.$transaction as unknown as Mock).mockImplementation(async (callback: (client: typeof tx) => unknown) => callback(tx));
    await expect(employeesRepository.saveManualHourConceptBreakdown({ ...base, minutes: 0 })).resolves.toMatchObject({ item: { minutes: 0 }, before: null, operation: "CREATE" });
    expect(tx.hourConceptBreakdown.create).toHaveBeenCalledWith({ data: expect.objectContaining({ minutes: 0, source: "MANUAL" }) });
    expect(tx.hourConceptBreakdown.deleteMany).not.toHaveBeenCalled();
  });

  it("toma los locks de cierre, día y Motor B en orden y devuelve el valor anterior", async () => {
    const existing = { id: "breakdown-1", minutes: 540 };
    const tx = {
      ...closureGuardMocks(),
      ...manualCorrectionMocks(),
      hourConceptBreakdown: {
        findFirst: vi.fn().mockResolvedValue(existing),
        update: vi.fn().mockResolvedValue({ id: "breakdown-1", minutes: 556 }),
        deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
      },
    };
    (prisma.$transaction as unknown as Mock).mockImplementation(async (callback: (client: typeof tx) => unknown) => callback(tx));
    await expect(employeesRepository.saveManualHourConceptBreakdown({ ...base, minutes: 556 })).resolves.toMatchObject({ before: existing, operation: "UPDATE" });
    expect(tx.$executeRaw.mock.calls.map(([, key]) => key)).toEqual([
      ["closure:employee-1:2026-08"],
      ["employee-day:employee-1:2026-08-12"],
      "automatic-breakdowns:employee-1:2026-08",
    ]);
  });

  // MANUAL_BREAKDOWN_PRECEDENCE.md: punto de corte.
  it("registra el punto de corte: contempla las jornadas con tramos en la fecha y las abiertas al corregir", async () => {
    const cutoff = manualCorrectionMocks({ shiftsWithSegments: ["shift-closed"], openShifts: ["shift-open"] });
    const tx = {
      ...closureGuardMocks(),
      ...cutoff,
      hourConceptBreakdown: {
        findFirst: vi.fn().mockResolvedValue(null),
        create: vi.fn().mockResolvedValue({ id: "breakdown-1", minutes: 556, source: "MANUAL" }),
      },
    };
    (prisma.$transaction as unknown as Mock).mockImplementation(async (callback: (client: typeof tx) => unknown) => callback(tx));
    await expect(employeesRepository.saveManualHourConceptBreakdown({ ...base, minutes: 556 })).resolves.toMatchObject({ coveredShiftIds: ["shift-closed", "shift-open"] });
    expect(cutoff.manualHoursCorrection.upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { breakdownId: "breakdown-1" },
      create: expect.objectContaining({ breakdownId: "breakdown-1", baselineMinutes: null }),
    }));
    expect(cutoff.manualHoursCorrectionShift.createMany).toHaveBeenCalledWith({
      data: [{ correctionId: "correction-1", workShiftId: "shift-closed" }, { correctionId: "correction-1", workShiftId: "shift-open" }],
      skipDuplicates: true,
    });
    // Una corrección sucesiva agrega jornadas, nunca saca las ya contempladas.
    expect(cutoff.manualHoursCorrectionShift.deleteMany).not.toHaveBeenCalled();
    // Una sola consulta: con tramos en la fecha O abiertas (sin salida y
    // empezadas el día anterior o ese día, hasta ahora).
    expect(cutoff.workShift.findMany).toHaveBeenCalledTimes(1);
    expect(cutoff.workShift.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({
      OR: [expect.objectContaining({ timeSegments: expect.anything() }), expect.objectContaining({ endAt: null })],
    }) }));
  });

  it("revocar borra sólo las filas MANUAL de la clave (las AUTOMATIC quedan como evidencia) y es idempotente", async () => {
    const manual = [{ id: "breakdown-1", minutes: 0, source: "MANUAL" }];
    const tx = {
      ...closureGuardMocks(),
      ...manualCorrectionMocks(),
      hourConceptBreakdown: { findMany: vi.fn().mockResolvedValueOnce(manual).mockResolvedValueOnce([]), deleteMany: vi.fn().mockResolvedValue({ count: 1 }) },
    };
    (prisma.$transaction as unknown as Mock).mockImplementation(async (callback: (client: typeof tx) => unknown) => callback(tx));
    const input = { employeeId: "employee-1", hourConceptId: base.hourConceptId, date: base.date, period: "2026-08" };

    await expect(employeesRepository.revokeManualHourConceptBreakdown(input)).resolves.toEqual({ removed: manual });
    expect(tx.hourConceptBreakdown.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ source: "MANUAL", hourConceptId: base.hourConceptId, date: base.date }) }));
    expect(tx.hourConceptBreakdown.deleteMany).toHaveBeenCalledWith({ where: { id: { in: ["breakdown-1"] } } });

    await expect(employeesRepository.revokeManualHourConceptBreakdown(input)).resolves.toEqual({ removed: [] });
    expect(tx.hourConceptBreakdown.deleteMany).toHaveBeenCalledTimes(1);
  });

  it("revocar respeta el período protegido", async () => {
    const tx = { ...closureGuardMocks([{ employeeId: "employee-1", period: "2026-08", status: "CERRADO" }]), hourConceptBreakdown: { findMany: vi.fn(), deleteMany: vi.fn() } };
    (prisma.$transaction as unknown as Mock).mockImplementation(async (callback: (client: typeof tx) => unknown) => callback(tx));
    await expect(employeesRepository.revokeManualHourConceptBreakdown({ employeeId: "employee-1", hourConceptId: base.hourConceptId, date: base.date, period: "2026-08" })).rejects.toBeTruthy();
    expect(tx.hourConceptBreakdown.deleteMany).not.toHaveBeenCalled();
  });

  it("valida fecha real y límites de 0 a 1440 minutos", () => {
    expect(upsertManualHourConceptBreakdownSchema.safeParse({ date: "2026-02-30", hourConceptId: base.hourConceptId, minutes: 60 }).success).toBe(false);
    expect(upsertManualHourConceptBreakdownSchema.safeParse({ date: "2026-08-12", hourConceptId: base.hourConceptId, minutes: -1 }).success).toBe(false);
    expect(upsertManualHourConceptBreakdownSchema.safeParse({ date: "2026-08-12", hourConceptId: base.hourConceptId, minutes: 1441 }).success).toBe(false);
    expect(upsertManualHourConceptBreakdownSchema.safeParse({ date: "2026-08-12", hourConceptId: base.hourConceptId, minutes: 1440 }).success).toBe(true);
  });
});

// docs/decisions/MANUAL_BREAKDOWN_PRECEDENCE.md: la corrección que se valida
// reemplaza a TODAS las filas de su concepto ese día (su MANUAL anterior y sus
// AUTOMATIC); entre los demás conceptos rige la misma precedencia.
describe("findWithinBaseDayContext — precedencia manual", () => {
  it("excluye todas las filas del concepto que se guarda y aplica la precedencia entre los demás", async () => {
    const date = new Date("2026-12-05T00:00:00.000Z");
    mockedPrisma.timeEntry.aggregate.mockResolvedValue({ _sum: { hours: 12 } });
    mockedPrisma.hourConceptBreakdown.findMany.mockResolvedValue([
      { employeeId: "employee-1", hourConceptId: "otro", day: 5, date, source: "AUTOMATIC", minutes: 120, startAt: new Date("2026-12-05T10:00:00.000Z"), endAt: new Date("2026-12-05T12:00:00.000Z") },
      { employeeId: "employee-1", hourConceptId: "otro", day: 5, date, source: "MANUAL", minutes: 30, startAt: null, endAt: null },
    ]);

    const context = await employeesRepository.findWithinBaseDayContext("employee-1", date, "sereno");

    expect(mockedPrisma.hourConceptBreakdown.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ employeeId: "employee-1", date, hourConceptId: { not: "sereno" } }),
    }));
    expect(context.baseMinutes).toBe(720);
    expect(context.withinBaseBreakdowns).toEqual([expect.objectContaining({ hourConceptId: "otro", source: "MANUAL", minutes: 30 })]);
  });
});

describe("manual breakdown partial unique migration", () => {
  const sql = readFileSync("prisma/migrations/20260824183000_manual_breakdown_unique_index/migration.sql", "utf8");

  it("sanea y restringe exclusivamente source MANUAL", () => {
    expect(sql).toContain('WHERE "source" = \'MANUAL\'');
    expect(sql).toContain('CREATE UNIQUE INDEX IF NOT EXISTS "HourConceptBreakdown_manual_unique"');
    expect(sql).toContain('ON "HourConceptBreakdown" ("employeeId", "date", "hourConceptId")');
  });

  it("no crea una constraint global que limite AUTOMATIC", () => {
    expect(sql).not.toMatch(/UNIQUE\s*\([^)]*"source"/i);
    expect(sql).not.toContain('WHERE "source" = \'AUTOMATIC\'');
  });
});
