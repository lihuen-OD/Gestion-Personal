import { describe, expect, it, vi, beforeEach } from "vitest";
import { closureGuardMocks } from "../../shared/testing/closureGuardMocks";
import type { Mock } from "vitest";
import { prisma } from "../../shared/prisma/client";
import { hourConceptsRepository, invalidateHourConceptsCache } from "./hourConcepts.repository";
import { findClosuresForHourConcept, rebuildClosureSnapshots } from "../workforce-management/closureSnapshot";

vi.mock("../workforce-management/closureSnapshot", () => ({
  findClosuresForHourConcept: vi.fn(),
  rebuildClosureSnapshots: vi.fn(),
}));

vi.mock("../../shared/prisma/client", () => ({
  prisma: {
    hourConcept: { findUniqueOrThrow: vi.fn(), delete: vi.fn(), update: vi.fn(), findMany: vi.fn(), count: vi.fn() },
    employee: { count: vi.fn() },
    employeeHourConcept: { findMany: vi.fn(), findFirst: vi.fn(), count: vi.fn(), findUnique: vi.fn(), createMany: vi.fn(), delete: vi.fn(), deleteMany: vi.fn() },
    hourConceptRule: { findMany: vi.fn(), updateMany: vi.fn() },
    $transaction: vi.fn((ops: Promise<unknown>[]) => Promise.all(ops)),
  },
}));

const mockedPrisma = prisma as unknown as {
  hourConcept: { findUniqueOrThrow: Mock; delete: Mock; update: Mock; findMany: Mock; count: Mock };
  employee: { count: Mock };
  employeeHourConcept: { findMany: Mock; findFirst: Mock; count: Mock; findUnique: Mock; createMany: Mock; delete: Mock; deleteMany: Mock };
  hourConceptRule: { findMany: Mock; updateMany: Mock };
  $transaction: Mock;
};

beforeEach(() => {
  vi.clearAllMocks();
  invalidateHourConceptsCache();
});

// Etapa 14H.5: findMany no tenía ningún test dedicado hasta esta etapa —
// agregado al corregir el $transaction de la rama filtrada (ver
// hourConcepts.repository.ts). La rama sin filtros usa el listCache en
// memoria (2min TTL, sin $transaction, sin cambios esta etapa) — sólo se
// cubre acá la rama filtrada, la única que tenía el antipatrón.
describe("findMany — rama filtrada, Etapa 14H.5", () => {
  it("con filtros activos, pagina con Promise.all([findMany, count]) — sin $transaction", async () => {
    mockedPrisma.hourConcept.findMany.mockResolvedValue([]);
    mockedPrisma.hourConcept.count.mockResolvedValue(0);

    await hourConceptsRepository.findMany({ status: "ACTIVO", page: 1, take: 50 } as never);

    expect(mockedPrisma.$transaction).not.toHaveBeenCalled();
    expect(mockedPrisma.hourConcept.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ status: "ACTIVO" }), skip: 0, take: 50 }),
    );
  });

  it("con filtros activos, nunca usa el listCache — cada llamada vuelve a pedir a la base", async () => {
    mockedPrisma.hourConcept.findMany.mockResolvedValue([]);
    mockedPrisma.hourConcept.count.mockResolvedValue(0);

    await hourConceptsRepository.findMany({ status: "ACTIVO", page: 1, take: 50 } as never);
    await hourConceptsRepository.findMany({ status: "ACTIVO", page: 1, take: 50 } as never);

    expect(mockedPrisma.hourConcept.findMany).toHaveBeenCalledTimes(2);
  });
});

// Etapa 14I.3: la rama sin filtros nunca había tenido cobertura dedicada
// (comentario explícito en la propia etapa 14H.5 lo dejaba pendiente) —
// agregada al migrar el listCache manual al helper compartido
// (backend/src/shared/cache/repositoryListCache.ts), para confirmar que la
// migración no cambió el comportamiento observable.
describe("findMany — rama sin filtros (listCache vía repositoryListCache), Etapa 14I.3", () => {
  it("sin filtros, trae todo el catálogo (activos y deshabilitados; no hay baja lógica) sin $transaction ni count", async () => {
    mockedPrisma.hourConcept.findMany.mockResolvedValue([{ id: "hc-1" }, { id: "hc-2" }]);

    const [page, total] = await hourConceptsRepository.findMany({ page: 1, take: 50 } as never);

    expect(mockedPrisma.$transaction).not.toHaveBeenCalled();
    expect(mockedPrisma.hourConcept.count).not.toHaveBeenCalled();
    expect(mockedPrisma.hourConcept.findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 501 }));
    expect(mockedPrisma.hourConcept.findMany.mock.calls[0]![0]).not.toHaveProperty("where");
    expect(mockedPrisma.hourConcept.findMany).toHaveBeenCalledTimes(1);
    expect(total).toBe(2);
    expect(page).toHaveLength(2);
  });

  it("una segunda llamada sin filtros reutiliza el listCache — no vuelve a pegarle a la base", async () => {
    mockedPrisma.hourConcept.findMany.mockResolvedValue([{ id: "hc-1" }]);

    await hourConceptsRepository.findMany({ page: 1, take: 50 } as never);
    await hourConceptsRepository.findMany({ page: 1, take: 50 } as never);

    expect(mockedPrisma.hourConcept.findMany).toHaveBeenCalledTimes(1);
  });

  // Etapa 14I.10 — diagnóstico de la doble capa de cache controller+
  // repository: `hourConceptsReadCache` (controller, key = `req.originalUrl`)
  // trata `?page=1` y `?page=2` como 2 entradas DISTINTAS (2 cache-miss), pero
  // ambas caen acá en la misma rama "sin filtros" — este test confirma que
  // el `listCache` de repositorio SÍ las sirve a las dos desde una única
  // lectura real a la base (evidencia de que la doble capa no es puramente
  // redundante, ver docs/decisions/DOUBLE_LAYER_CACHE_DIAGNOSTIC_14I10.md).
  it("páginas distintas de la MISMA lista sin filtros comparten el listCache — una sola lectura real a la base para ambas", async () => {
    mockedPrisma.hourConcept.findMany.mockResolvedValue(Array.from({ length: 5 }, (_, i) => ({ id: `hc-${i}` })));

    await hourConceptsRepository.findMany({ page: 1, take: 2 } as never);
    await hourConceptsRepository.findMany({ page: 2, take: 2 } as never);

    expect(mockedPrisma.hourConcept.findMany).toHaveBeenCalledTimes(1);
  });

  it("pagina en memoria sobre la data cacheada (skip/take de la query, no de la consulta a la base)", async () => {
    const rows = Array.from({ length: 5 }, (_, index) => ({ id: `hc-${index}` }));
    mockedPrisma.hourConcept.findMany.mockResolvedValue(rows);

    const [page, total] = await hourConceptsRepository.findMany({ page: 2, take: 2 } as never);

    expect(page).toEqual(rows.slice(2, 4));
    expect(total).toBe(5);
  });

  it("invalidateHourConceptsCache() limpia el listCache — la siguiente llamada vuelve a pedir a la base", async () => {
    mockedPrisma.hourConcept.findMany.mockResolvedValueOnce([{ id: "hc-1" }]).mockResolvedValueOnce([{ id: "hc-2" }]);

    await hourConceptsRepository.findMany({ page: 1, take: 50 } as never);
    invalidateHourConceptsCache();
    const [page] = await hourConceptsRepository.findMany({ page: 1, take: 50 } as never);

    expect(mockedPrisma.hourConcept.findMany).toHaveBeenCalledTimes(2);
    expect(page).toEqual([{ id: "hc-2" }]);
  });
});

describe("findById", () => {
  it("delega en findUniqueOrThrow por id (P2025 -> 404 lo mapea el service)", async () => {
    mockedPrisma.hourConcept.findUniqueOrThrow.mockResolvedValue({ id: "concept-1" });

    await hourConceptsRepository.findById("concept-1");

    expect(mockedPrisma.hourConcept.findUniqueOrThrow).toHaveBeenCalledWith({ where: { id: "concept-1" } });
  });
});

describe("findGeneratedCodes — próximo código autoritativo", () => {
  it("consulta directamente todos los HOR-* físicamente existentes", async () => {
    mockedPrisma.hourConcept.findMany.mockResolvedValue([{ code: "HOR-005" }]);

    await expect(hourConceptsRepository.findGeneratedCodes()).resolves.toEqual([{ code: "HOR-005" }]);

    expect(mockedPrisma.hourConcept.findMany).toHaveBeenCalledWith({
      where: { code: { startsWith: "HOR-" } },
      select: { code: true },
    });
  });
});

describe("findActiveRules — universo automático de Motor A (Etapa 15M.7B)", () => {
  it("filtra regla activa + concepto ACTIVO + loadMode AUTOMATIC o BOTH", async () => {
    mockedPrisma.hourConceptRule.findMany.mockResolvedValue([]);

    await hourConceptsRepository.findActiveRules();

    expect(mockedPrisma.hourConceptRule.findMany).toHaveBeenCalledWith({
      where: {
        status: "ACTIVO",
        hourConcept: {
          status: "ACTIVO",
          loadMode: { in: ["AUTOMATIC", "BOTH"] },
        },
      },
      include: { hourConcept: { select: { name: true, kind: true } } },
    });
  });

  it("mapea las reglas AUTOMATIC/BOTH elegibles sin alterar horario, cruce ni trazabilidad", async () => {
    mockedPrisma.hourConceptRule.findMany.mockResolvedValue([
      { id: "rule-auto", hourConceptId: "auto", startTime: "21:00", endTime: "04:00", crossesMidnight: true, priority: 0, hourConcept: { name: "Guardia", kind: "GUARDIA" } },
      { id: "rule-both", hourConceptId: "both", startTime: "09:00", endTime: "11:00", crossesMidnight: false, priority: 0, hourConcept: { name: "Prueba", kind: "OTRO" } },
    ]);

    await expect(hourConceptsRepository.findActiveRules()).resolves.toEqual([
      { id: "rule-auto", hourConceptId: "auto", hourConceptName: "Guardia", hourConceptKind: "GUARDIA", startTime: "21:00", endTime: "04:00", crossesMidnight: true, priority: 0 },
      { id: "rule-both", hourConceptId: "both", hourConceptName: "Prueba", hourConceptKind: "OTRO", startTime: "09:00", endTime: "11:00", crossesMidnight: false, priority: 0 },
    ]);
  });
});

describe("findEmployees — empleados habilitados para el concepto (Etapa 8G)", () => {
  beforeEach(() => {
    mockedPrisma.employeeHourConcept.findMany.mockResolvedValue([]);
    mockedPrisma.employeeHourConcept.count.mockResolvedValue(0);
  });

  it("filtra por hourConceptId y pagina con Promise.all([findMany, count]) — sin $transaction (Etapa 14H.5)", async () => {
    await hourConceptsRepository.findEmployees("concept-1", { page: 2, take: 10 } as never, {});

    // Etapa 14H.5: findMany/count ya no se piden dentro de una transacción
    // interactiva (antipatrón que serializaba 2 lecturas independientes en
    // una sola conexión) — ver hourConcepts.repository.ts.
    expect(mockedPrisma.$transaction).not.toHaveBeenCalled();
    const call = mockedPrisma.employeeHourConcept.findMany.mock.calls.at(0)?.[0];
    expect(call.where.hourConceptId).toBe("concept-1");
    expect(call.skip).toBe(10);
    expect(call.take).toBe(10);
  });

  it("no infiere nada de TimeSegment — solo lee EmployeeHourConcept", async () => {
    await hourConceptsRepository.findEmployees("concept-1", { page: 1, take: 50 } as never, {});

    expect(mockedPrisma.employeeHourConcept.findMany).toHaveBeenCalled();
  });

  it("combina filtros de empleado (costCenterId/companyId/search/status) y accessWhere bajo employee.AND", async () => {
    const accessWhere = { id: "__NO_ACCESS__" };
    await hourConceptsRepository.findEmployees(
      "concept-1",
      { costCenterId: "cc-1", companyId: "company-1", search: "perez", status: "ACTIVO", page: 1, take: 50 } as never,
      accessWhere,
    );

    const call = mockedPrisma.employeeHourConcept.findMany.mock.calls.at(0)?.[0];
    expect(call.where.employee.AND).toContainEqual(accessWhere);
    expect(call.where.employee.AND).toContainEqual(expect.objectContaining({ costCenterId: "cc-1" }));
    expect(call.where.employee.AND).toContainEqual({ status: "ACTIVO" });
  });

  it("sin status, no agrega ningún filtro extra por status de empleado", async () => {
    await hourConceptsRepository.findEmployees("concept-1", { page: 1, take: 50 } as never, {});

    const call = mockedPrisma.employeeHourConcept.findMany.mock.calls.at(0)?.[0];
    expect(call.where.employee.AND).toHaveLength(2);
  });

  it("ordena de forma estable: apellido, nombre, employeeId como desempate final", async () => {
    await hourConceptsRepository.findEmployees("concept-1", { page: 1, take: 50 } as never, {});

    const call = mockedPrisma.employeeHourConcept.findMany.mock.calls.at(0)?.[0];
    expect(call.orderBy).toEqual([{ employee: { lastName: "asc" } }, { employee: { firstName: "asc" } }, { employeeId: "asc" }]);
  });
});

describe("countExistingEmployees", () => {
  it("cuenta empleados reales por id, mismo criterio que shiftAssignmentService.assign", async () => {
    mockedPrisma.employee.count.mockResolvedValue(2);

    const count = await hourConceptsRepository.countExistingEmployees(["employee-1", "employee-2"]);

    expect(count).toBe(2);
    expect(mockedPrisma.employee.count).toHaveBeenCalledWith({ where: { id: { in: ["employee-1", "employee-2"] } } });
  });
});

describe("findEmployeeHourConcept", () => {
  it("busca por la PK compuesta (employeeId_hourConceptId) y trae la identidad humana del empleado para la auditoría", async () => {
    mockedPrisma.employeeHourConcept.findUnique.mockResolvedValue(null);

    await hourConceptsRepository.findEmployeeHourConcept("concept-1", "employee-1");

    expect(mockedPrisma.employeeHourConcept.findUnique).toHaveBeenCalledWith({
      where: { employeeId_hourConceptId: { employeeId: "employee-1", hourConceptId: "concept-1" } },
      include: { employee: { select: { legajo: true, firstName: true, lastName: true } } },
    });
  });
});

describe("enableForEmployees — habilitar empleados desde el concepto (Etapa 8N)", () => {
  it("crea una fila EmployeeHourConcept por cada empleado, con skipDuplicates (idempotente)", async () => {
    mockedPrisma.employeeHourConcept.createMany.mockResolvedValue({ count: 2 });

    await hourConceptsRepository.enableForEmployees("concept-1", ["employee-1", "employee-2"]);

    expect(mockedPrisma.employeeHourConcept.createMany).toHaveBeenCalledWith({
      data: [
        { employeeId: "employee-1", hourConceptId: "concept-1" },
        { employeeId: "employee-2", hourConceptId: "concept-1" },
      ],
      skipDuplicates: true,
    });
  });
});

describe("disableForEmployee — quitar un empleado del concepto (Etapa 8N)", () => {
  it("borra por la PK compuesta, no toca otros conceptos habilitados del empleado", async () => {
    mockedPrisma.employeeHourConcept.delete.mockResolvedValue({ employeeId: "employee-1", hourConceptId: "concept-1" });

    const onDisabled = vi.fn();
    mockedPrisma.$transaction.mockImplementationOnce((callback: (client: unknown) => Promise<unknown>) => callback(mockedPrisma));
    await hourConceptsRepository.disableForEmployee("concept-1", "employee-1", onDisabled);
    expect(onDisabled).toHaveBeenCalledWith(mockedPrisma);
    expect(mockedPrisma.employeeHourConcept.delete.mock.invocationCallOrder[0]).toBeLessThan(onDisabled.mock.invocationCallOrder[0]!);

    expect(mockedPrisma.employeeHourConcept.delete).toHaveBeenCalledWith({
      where: { employeeId_hourConceptId: { employeeId: "employee-1", hourConceptId: "concept-1" } },
    });
  });
});

describe("findWithUsage — uso real antes de eliminar", () => {
  it("selecciona el concepto completo para la auditoría y el _count de las 8 relaciones reales de HourConcept", async () => {
    mockedPrisma.hourConcept.findUniqueOrThrow.mockResolvedValue({ id: "concept-1" });

    await hourConceptsRepository.findWithUsage("concept-1");

    expect(mockedPrisma.hourConcept.findUniqueOrThrow).toHaveBeenCalledWith({
      where: { id: "concept-1" },
      select: {
        id: true,
        code: true,
        name: true,
        kind: true,
        status: true,
        loadMode: true,
        workTreatment: true,
        systemRole: true,
        _count: { select: { employees: true, timeEntries: true, novelties: true, timeSegments: true, workShifts: true, rules: true, breakdowns: true, responsibles: true } },
        responsibles: { select: { coversAllEmployees: true, user: { select: { id: true, name: true, email: true } }, employees: { select: { employeeId: true } } } },
      },
    });
  });
});

// Cliente de transacción interactiva: cada modelo expone también las
// operaciones destructivas que NUNCA deben usarse, para poder afirmarlo.
function transactionClient() {
  return {
    ...closureGuardMocks(),
    $queryRaw: vi.fn().mockResolvedValue([]),
    hourConceptResponsible: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }), findMany: vi.fn().mockResolvedValue([]) },
    hourConcept: { update: vi.fn(), delete: vi.fn(), findFirstOrThrow: vi.fn() },
    hourConceptBreakdown: { groupBy: vi.fn(), deleteMany: vi.fn(), updateMany: vi.fn(), update: vi.fn(), create: vi.fn(), createMany: vi.fn(), findMany: vi.fn().mockResolvedValue([]) },
    timeSegment: { updateMany: vi.fn(), deleteMany: vi.fn(), findMany: vi.fn().mockResolvedValue([]) },
    workShift: { updateMany: vi.fn(), deleteMany: vi.fn(), delete: vi.fn(), findMany: vi.fn().mockResolvedValue([]) },
    novelty: { updateMany: vi.fn(), deleteMany: vi.fn(), findMany: vi.fn().mockResolvedValue([]) },
    hourConceptRule: { deleteMany: vi.fn(), updateMany: vi.fn(), findMany: vi.fn().mockResolvedValue([]) },
    employeeHourConcept: { deleteMany: vi.fn(), findMany: vi.fn().mockResolvedValue([]) },
    timeEntry: { deleteMany: vi.fn(), updateMany: vi.fn(), delete: vi.fn(), count: vi.fn().mockResolvedValue(0) },
    attendancePunch: { deleteMany: vi.fn(), delete: vi.fn() },
  };
}

function runInTransaction(tx: ReturnType<typeof transactionClient>) {
  mockedPrisma.$transaction.mockImplementationOnce((callback: (client: typeof tx) => Promise<unknown>) => callback(tx));
}

const pairs = [
  { employeeId: "emp-1", period: "2026-09", _count: { _all: 4 } },
  { employeeId: "emp-1", period: "2026-10", _count: { _all: 2 } },
  { employeeId: "emp-2", period: "2026-10", _count: { _all: 3 } },
];
const closures = [{ id: "closure-1", employeeId: "emp-1", period: "2026-09", snapshot: {} }];
const rebuilt = [{ id: "closure-1", employeeId: "emp-1", period: "2026-09", before: {}, after: {} }];

describe("updateReinterpretingHistory — corrección de workTreatment", () => {
  it("sólo actualiza el concepto: nunca escribe desgloses (mismos ids y minutos), y recalcula los cierres afectados en la misma transacción", async () => {
    const tx = transactionClient();
    runInTransaction(tx);
    tx.hourConcept.update.mockResolvedValue({ id: "prueba", workTreatment: "WITHIN_BASE" });
    tx.hourConceptBreakdown.groupBy.mockResolvedValue(pairs);
    vi.mocked(findClosuresForHourConcept).mockResolvedValue(closures);
    vi.mocked(rebuildClosureSnapshots).mockResolvedValue(rebuilt as never);
    const recalculation = { reason: "HOUR_CONCEPT_WORK_TREATMENT_CHANGED" as const, hourConceptId: "prueba", hourConceptCode: "HOR-005" };

    const result = await hourConceptsRepository.updateReinterpretingHistory("prueba", { workTreatment: "WITHIN_BASE" }, recalculation);

    expect(tx.hourConcept.update).toHaveBeenCalledWith({ where: { id: "prueba" }, data: { workTreatment: "WITHIN_BASE" } });
    for (const write of [tx.hourConceptBreakdown.deleteMany, tx.hourConceptBreakdown.updateMany, tx.hourConceptBreakdown.update, tx.hourConceptBreakdown.create, tx.hourConceptBreakdown.createMany]) {
      expect(write).not.toHaveBeenCalled();
    }
    expect(tx.hourConceptBreakdown.groupBy).toHaveBeenCalledWith({
      by: ["employeeId", "period"],
      where: { hourConceptId: "prueba", status: { not: "RECHAZADO" } },
      _count: { _all: true },
    });
    expect(findClosuresForHourConcept).toHaveBeenCalledWith(tx, "prueba", pairs);
    expect(rebuildClosureSnapshots).toHaveBeenCalledWith(tx, closures, recalculation);
    expect(result).toEqual({
      item: { id: "prueba", workTreatment: "WITHIN_BASE" },
      reinterpreted: { breakdowns: 9, employees: 2, periods: 2 },
      rebuiltClosures: rebuilt,
    });
    expect(mockedPrisma.$transaction).toHaveBeenCalledWith(expect.any(Function), { timeout: 30_000 });
  });
});

describe("deletePermanently — eliminación definitiva transaccional", () => {
  const recalculation = { reason: "HOUR_CONCEPT_DELETED" as const, hourConceptId: "prueba", hourConceptCode: "HOR-005" };

  function arrange() {
    const tx = transactionClient();
    runInTransaction(tx);
    tx.hourConcept.findFirstOrThrow.mockResolvedValue({ id: "normal", name: "Hora normal" });
    tx.hourConceptBreakdown.groupBy.mockResolvedValue(pairs);
    tx.hourConceptBreakdown.deleteMany.mockResolvedValue({ count: 12 });
    tx.timeSegment.updateMany.mockResolvedValue({ count: 8 });
    tx.workShift.updateMany.mockResolvedValue({ count: 1 });
    tx.novelty.updateMany.mockResolvedValue({ count: 1 });
    tx.hourConceptRule.deleteMany.mockResolvedValue({ count: 2 });
    tx.employeeHourConcept.deleteMany.mockResolvedValue({ count: 3 });
    tx.hourConcept.delete.mockResolvedValue({ id: "prueba", code: "HOR-005", name: "Prueba 02" });
    vi.mocked(findClosuresForHourConcept).mockResolvedValue(closures);
    vi.mocked(rebuildClosureSnapshots).mockResolvedValue(rebuilt as never);
    return tx;
  }

  it("borra desgloses, reglas, habilitaciones y el concepto (la fila no queda: el código se libera) y devuelve el resumen", async () => {
    const tx = arrange();

    const result = await hourConceptsRepository.deletePermanently("prueba", recalculation);

    expect(tx.hourConceptBreakdown.deleteMany).toHaveBeenCalledWith({ where: { hourConceptId: "prueba" } });
    expect(tx.hourConceptRule.deleteMany).toHaveBeenCalledWith({ where: { hourConceptId: "prueba" } });
    expect(tx.employeeHourConcept.deleteMany).toHaveBeenCalledWith({ where: { hourConceptId: "prueba" } });
    expect(tx.hourConcept.delete).toHaveBeenCalledWith({ where: { id: "prueba" }, select: { id: true, code: true, name: true } });
    expect(result).toEqual({
      concept: { id: "prueba", code: "HOR-005", name: "Prueba 02" },
      deletedBreakdowns: 12,
      deletedRules: 2,
      deletedEmployeeAssignments: 3,
      deletedResponsibles: 0,
      reclassifiedSegments: 8,
      reclassifiedWorkShifts: 1,
      unlinkedNovelties: 1,
      rebuiltClosures: rebuilt,
    });
    expect(mockedPrisma.$transaction).toHaveBeenCalledWith(expect.any(Function), { timeout: 30_000 });
  });

  it("conserva la evidencia física: tramos y jornadas se reclasifican a Hora normal y las novedades se desvinculan — nunca se borran fichadas, jornadas, tramos ni TimeEntry", async () => {
    const tx = arrange();

    await hourConceptsRepository.deletePermanently("prueba", recalculation);

    expect(tx.hourConcept.findFirstOrThrow).toHaveBeenCalledWith({ where: { systemRole: "NORMAL_BASE" }, select: { id: true, name: true } });
    expect(tx.timeSegment.updateMany).toHaveBeenCalledWith({
      where: { hourConceptId: "prueba" },
      data: { hourConceptId: "normal", hourConceptName: "Hora normal", hourConceptRuleId: null, conceptStatus: "SIN_CONCEPTO_COMPATIBLE" },
    });
    expect(tx.workShift.updateMany).toHaveBeenCalledWith({ where: { hourConceptId: "prueba" }, data: { hourConceptId: "normal", hourConceptName: "Hora normal" } });
    expect(tx.novelty.updateMany).toHaveBeenCalledWith({ where: { targetHourConceptId: "prueba" }, data: { targetHourConceptId: null } });
    for (const destructive of [tx.timeSegment.deleteMany, tx.workShift.deleteMany, tx.workShift.delete, tx.novelty.deleteMany, tx.timeEntry.deleteMany, tx.timeEntry.updateMany, tx.timeEntry.delete, tx.attendancePunch.deleteMany, tx.attendancePunch.delete]) {
      expect(destructive).not.toHaveBeenCalled();
    }
  });

  it("un tramo o una jornada en un período aprobado también bloquea (antes sólo se miraban los desgloses) y no escribe nada", async () => {
    const tx = arrange();
    tx.hourConceptBreakdown.groupBy.mockResolvedValue([]);
    tx.timeSegment.findMany.mockResolvedValue([{ id: "seg-1", employeeId: "emp-9", date: new Date("2026-08-14T00:00:00.000Z") }]);
    tx.monthlyTimeClosure.findMany.mockResolvedValue([{ employeeId: "emp-9", period: "2026-08", status: "CERRADO" }]);

    await expect(hourConceptsRepository.deletePermanently("prueba", recalculation)).rejects.toMatchObject({ statusCode: 409, code: "PERIOD_CLOSED" });
    for (const write of [tx.hourConceptBreakdown.deleteMany, tx.timeSegment.updateMany, tx.workShift.updateMany, tx.novelty.updateMany, tx.hourConceptRule.deleteMany, tx.employeeHourConcept.deleteMany, tx.hourConcept.delete]) {
      expect(write).not.toHaveBeenCalled();
    }
  });

  it("orden explícito de dependencias: cierres afectados se buscan antes de borrar y se recalculan después de borrar el concepto", async () => {
    const tx = arrange();

    await hourConceptsRepository.deletePermanently("prueba", recalculation);

    const order = (mock: { mock: { invocationCallOrder: number[] } }) => mock.mock.invocationCallOrder[0]!;
    expect(findClosuresForHourConcept).toHaveBeenCalledWith(tx, "prueba", pairs);
    expect(order(vi.mocked(findClosuresForHourConcept))).toBeLessThan(order(tx.hourConceptBreakdown.deleteMany));
    expect(order(tx.hourConceptBreakdown.deleteMany)).toBeLessThan(order(tx.hourConceptRule.deleteMany));
    expect(order(tx.timeSegment.updateMany)).toBeLessThan(order(tx.hourConceptRule.deleteMany));
    expect(order(tx.hourConceptRule.deleteMany)).toBeLessThan(order(tx.hourConcept.delete));
    expect(order(tx.employeeHourConcept.deleteMany)).toBeLessThan(order(tx.hourConcept.delete));
    expect(order(tx.$queryRaw)).toBeLessThan(order(tx.employeeHourConcept.deleteMany));
    expect(order(tx.hourConceptResponsible.deleteMany)).toBeLessThan(order(tx.hourConcept.delete));
    expect(order(tx.hourConcept.delete)).toBeLessThan(order(vi.mocked(rebuildClosureSnapshots)));
    expect(rebuildClosureSnapshots).toHaveBeenCalledWith(tx, closures, recalculation);
  });
});
