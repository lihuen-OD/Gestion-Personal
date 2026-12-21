import { describe, expect, it, vi } from "vitest";
import { groupByVersion, loadRotationConfiguration, type RotationLoaderReader } from "./rotationPlan.loader";

/** R4.3b (§25.5): cargador en lote — consultas constantes, nunca por empleado ni por día. */
const day = (key: string) => new Date(`${key}T00:00:00.000Z`);

function reader(memberships: unknown[], rotations: unknown[] = []) {
  return {
    shiftRotationCrewMember: { findMany: vi.fn().mockResolvedValue(memberships) },
    shiftRotation: { findMany: vi.fn().mockResolvedValue(rotations) },
  };
}

describe("loadRotationConfiguration", () => {
  it("sin membresías: una sola consulta y configuración vacía (camino legacy)", async () => {
    const db = reader([]);
    const config = await loadRotationConfiguration(db as unknown as RotationLoaderReader, { fromKey: "2026-11-01", toKey: "2026-11-30" });
    expect(config).toEqual({ memberships: [], rotations: [] });
    expect(db.shiftRotationCrewMember.findMany).toHaveBeenCalledTimes(1);
    expect(db.shiftRotation.findMany).not.toHaveBeenCalled();
  });

  it("lista de empleados vacía: ninguna consulta", async () => {
    const db = reader([]);
    await loadRotationConfiguration(db as unknown as RotationLoaderReader, { fromKey: "2026-11-01", toKey: "2026-11-01", employeeIds: [] });
    expect(db.shiftRotationCrewMember.findMany).not.toHaveBeenCalled();
  });

  it("filtra vigencia, empleados y estado en la consulta; consultas constantes; sólo los días alcanzables; plantillas una vez por id", async () => {
    const template = { id: "t1", code: "PLANTA-07-15", startTime: "07:00", endTime: "15:00", crossesMidnight: false, status: "ACTIVO" };
    const memberships = [
      { employeeId: "e1", crewId: "c1", effectiveFrom: day("2026-11-02"), effectiveTo: null, crew: { rotationId: "r1" } },
      { employeeId: "e2", crewId: "c1", effectiveFrom: day("2026-11-02"), effectiveTo: day("2026-12-31"), crew: { rotationId: "r1" } },
    ];
    const rotation = {
      id: "r1",
      code: "PLANTA",
      status: "ACTIVO",
      crews: [{ id: "c1", code: "JOSE", status: "ACTIVO" }],
      versions: [{ id: "v1", rotationId: "r1", cycleLengthWeeks: 2, crewCycleWeeks: null, anchorWeekStart: day("2026-11-02"), effectiveFrom: day("2026-11-02"), effectiveTo: null }],
    };
    const days = [
      { id: "d1", versionId: "v1", crewId: "c1", cycleWeekIndex: 0, weekday: 4, kind: "SHIFT", blocks: [{ blockIndex: 0, shiftTemplateId: "t1" }, { blockIndex: 1, shiftTemplateId: "t1" }] },
    ];
    const db = {
      ...reader(memberships, [rotation]),
      shiftRotationDay: { findMany: vi.fn().mockResolvedValue(days) },
      shiftTemplate: { findMany: vi.fn().mockResolvedValue([template]) },
    };
    // 2026-11-05 (jueves) .. 2026-11-07 (sábado): semana 0 del ciclo, días 4, 5 y 6.
    const config = await loadRotationConfiguration(db as unknown as RotationLoaderReader, { fromKey: "2026-11-05", toKey: "2026-11-07", employeeIds: ["e1", "e2", "e1"], activeEmployeesOnly: true });

    const memberArgs = db.shiftRotationCrewMember.findMany.mock.calls[0]![0];
    expect(memberArgs.where).toEqual({
      effectiveFrom: { lte: day("2026-11-07") },
      OR: [{ effectiveTo: null }, { effectiveTo: { gte: day("2026-11-05") } }],
      employeeId: { in: ["e1", "e2"] },
      employee: { status: "ACTIVO" },
    });
    const rotationArgs = db.shiftRotation.findMany.mock.calls[0]![0];
    expect(rotationArgs.relationLoadStrategy).toBe("join");
    expect(rotationArgs.where).toEqual({ crews: { some: { id: { in: ["c1"] } } } });
    // NT4: la membresía no trae la relación `crew`; la rotación sale de `crews`.
    expect(memberArgs.select).toEqual({ employeeId: true, crewId: true, effectiveFrom: true, effectiveTo: true });
    expect(rotationArgs.select.versions.where).toEqual({ effectiveFrom: { lte: day("2026-11-07") }, OR: [{ effectiveTo: null }, { effectiveTo: { gte: day("2026-11-05") } }] });
    expect(rotationArgs.select.versions.select.days).toBeUndefined();
    expect(db.shiftRotationDay.findMany.mock.calls[0]![0].where).toEqual({ OR: [{ versionId: "v1", crewId: "c1", cycleWeekIndex: 0, weekday: { in: [4, 5, 6] } }] });
    expect(db.shiftTemplate.findMany.mock.calls[0]![0].where).toEqual({ id: { in: ["t1"] } });

    expect(config.memberships).toEqual([
      { employeeId: "e1", rotationId: "r1", crewId: "c1", effectiveFrom: "2026-11-02", effectiveTo: null },
      { employeeId: "e2", rotationId: "r1", crewId: "c1", effectiveFrom: "2026-11-02", effectiveTo: "2026-12-31" },
    ]);
    expect(config.rotations[0]!.versions[0]).toMatchObject({ anchorWeekStart: "2026-11-02", effectiveFrom: "2026-11-02", effectiveTo: null, crewCycleWeeks: null });
    const blocks = config.rotations[0]!.versions[0]!.days[0]!.blocks;
    expect(blocks).toEqual([{ blockIndex: 0, template }, { blockIndex: 1, template }]);
    expect(blocks[0]!.template).toBe(blocks[1]!.template);
    for (const delegate of [db.shiftRotationCrewMember, db.shiftRotation, db.shiftRotationDay, db.shiftTemplate]) expect(delegate.findMany).toHaveBeenCalledTimes(1);
  });

  it("rotación INACTIVA: igual trae sus días (la vista previa la simula ACTIVA sobre esta configuración)", async () => {
    const db = {
      ...reader([{ employeeId: "e1", crewId: "c1", effectiveFrom: day("2026-11-02"), effectiveTo: null, crew: { rotationId: "r1" } }], [
        { id: "r1", code: "R", status: "INACTIVO", crews: [{ id: "c1", code: "A", status: "INACTIVO" }], versions: [{ id: "v1", rotationId: "r1", cycleLengthWeeks: 1, crewCycleWeeks: null, anchorWeekStart: day("2026-11-02"), effectiveFrom: day("2026-11-02"), effectiveTo: null }] },
      ]),
      shiftRotationDay: { findMany: vi.fn().mockResolvedValue([]) },
      shiftTemplate: { findMany: vi.fn() },
    };
    await loadRotationConfiguration(db as unknown as RotationLoaderReader, { fromKey: "2026-11-05", toKey: "2026-11-05" });
    expect(db.shiftRotationDay.findMany.mock.calls[0]![0].where).toEqual({ OR: [{ versionId: "v1", crewId: "c1", cycleWeekIndex: 0, weekday: { in: [4] } }] });
    expect(db.shiftTemplate.findMany).not.toHaveBeenCalled();
  });

  it("versión fuera del rango o sin miembros: no consulta días ni plantillas", async () => {
    const db = {
      ...reader([{ employeeId: "e1", crewId: "c1", effectiveFrom: day("2026-11-02"), effectiveTo: null, crew: { rotationId: "r1" } }], [
        { id: "r1", code: "R", status: "ACTIVO", crews: [{ id: "c1", code: "A", status: "ACTIVO" }], versions: [] },
      ]),
      shiftRotationDay: { findMany: vi.fn() },
      shiftTemplate: { findMany: vi.fn() },
    };
    const config = await loadRotationConfiguration(db as unknown as RotationLoaderReader, { fromKey: "2026-11-05", toKey: "2026-11-05" });
    expect(config.rotations[0]!.versions).toEqual([]);
    expect(db.shiftRotationDay.findMany).not.toHaveBeenCalled();
    expect(db.shiftTemplate.findMany).not.toHaveBeenCalled();
  });
});

describe("groupByVersion — agrupación lineal de días (NT3)", () => {
  it("agrupa por versión conservando el orden y la identidad de cada fila", () => {
    const rows = [{ versionId: "v1", id: 1 }, { versionId: "v2", id: 2 }, { versionId: "v1", id: 3 }];
    const grouped = groupByVersion(rows);
    expect([...grouped.keys()]).toEqual(["v1", "v2"]);
    expect(grouped.get("v1")).toEqual([rows[0], rows[2]]);
    expect(grouped.get("v1")![1]).toBe(rows[2]);
    expect(groupByVersion([])).toEqual(new Map());
  });

  it("es O(N): 100.000 días de una sola versión se agrupan sin copias acumuladas", () => {
    // La versión cuadrática (spread por fila) haría ~5·10⁹ copias: varios segundos. La lineal, milisegundos.
    const rows = Array.from({ length: 100_000 }, (_, index) => ({ versionId: "v1", id: index }));
    const started = performance.now();
    const grouped = groupByVersion(rows);
    expect(performance.now() - started).toBeLessThan(250);
    expect(grouped.get("v1")).toHaveLength(100_000);
    expect(grouped.get("v1")![99_999]).toBe(rows[99_999]);
  });
});
