import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Mock } from "vitest";
import { prisma } from "../../shared/prisma/client";
import { employeesRepository, resolveLaborStatus } from "./employees.repository";
import { EmployeeStatus } from "@prisma/client";
import { createEmployeeSchema, updateEmployeeSchema } from "./employees.schemas";

/**
 * Regresion de la simplificacion de jerarquia organizacional (2026-08-14):
 * findById resuelve el legajo -> sector -> area -> establecimiento -> unidad
 * de negocio usando unicamente el FK legado anidado (nunca las tablas M:N
 * eliminadas). Esta cadena no se tocó durante la migración; el test confirma
 * que sigue pidiendo y devolviendo exactamente esa forma.
 */
vi.mock("../../shared/prisma/client", () => ({
  prisma: {
    employee: { findFirst: vi.fn(), findMany: vi.fn(), findUniqueOrThrow: vi.fn(), groupBy: vi.fn(), count: vi.fn() },
    hourConcept: { findMany: vi.fn(), findFirst: vi.fn() },
    employeeCompany: { findMany: vi.fn() },
    laborMovement: { findMany: vi.fn() },
    employeeAssignment: { deleteMany: vi.fn(), createMany: vi.fn(), findMany: vi.fn() },
    employeeHourConcept: { deleteMany: vi.fn(), createMany: vi.fn(), findMany: vi.fn() },
    novelty: { findMany: vi.fn() },
    // Etapa 14I.9: findTimeGrid (rama `includeDetails`) usa además
    // noveltyType.findMany/hourConcept.findMany (getTimeGridCatalogs),
    // timeEntry.findMany, workShift.count, attendancePunch.count y
    // hourConceptBreakdown.findMany — se agregan sólo para ese describe
    // block nuevo, sin tocar ningún mock ya usado por otros tests de este
    // archivo (claves nuevas o extendidas, ninguna eliminada/renombrada).
    noveltyType: { findMany: vi.fn() },
    workShift: { count: vi.fn(), findMany: vi.fn().mockResolvedValue([]) },
    timeSegment: { findMany: vi.fn().mockResolvedValue([]) },
    attendancePunch: { count: vi.fn() },
    hourConceptBreakdown: { findMany: vi.fn() },
    employeeDocument: { create: vi.fn(), findMany: vi.fn() },
    employeeFieldHistory: { findMany: vi.fn(), create: vi.fn() },
    employeeBlockHistory: { findMany: vi.fn(), create: vi.fn() },
    position: { findUnique: vi.fn() },
    sector: { findUnique: vi.fn() },
    timeEntry: { groupBy: vi.fn(), findMany: vi.fn() },
    $transaction: vi.fn(),
  },
}));

// Etapa 14C.2 (ampliada): findById y los 7 endpoints de guardado de Legajos
// que devuelven el legajo completo (updateContact, upsertAddress,
// upsertTransport, replaceAssignments, replaceHourConcepts,
// createLaborMovement, createDocument) ahora arman la respuesta con
// `findEmployeeDetailById`/`findEmployeeDetailByIdOrThrow`: el core (findFirst
// / findUniqueOrThrow) más `attachEmployeeDetailRelations` (6 findMany en
// paralelo). Este helper deja esas 6 en `[]` por default para no repetir el
// mock en cada describe block que ejercita alguno de esos 8 call sites.
function mockEmptyDetailRelations() {
  (prisma.employeeCompany.findMany as Mock).mockResolvedValue([]);
  (prisma.laborMovement.findMany as Mock).mockResolvedValue([]);
  (prisma.employeeAssignment.findMany as Mock).mockResolvedValue([]);
  (prisma.employeeHourConcept.findMany as Mock).mockResolvedValue([]);
  (prisma.novelty.findMany as Mock).mockResolvedValue([]);
  (prisma.employeeDocument.findMany as Mock).mockResolvedValue([]);
}
const emptyDetailRelations = { companies: [], laborMovements: [], assignments: [], hourConcepts: [], novelties: [], documents: [] };

describe("employeesRepository.findById", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockEmptyDetailRelations();
  });

  it("resuelve la cadena sector -> area -> establecimiento -> unidad de negocio via FK anidado", async () => {
    const resolvedChain = {
      id: "emp-1",
      sector: {
        id: "sec-1",
        name: "Sector 1",
        code: "SEC-1",
        area: {
          id: "area-1",
          name: "Area 1",
          establishment: {
            id: "est-1",
            name: "Establecimiento 1",
            businessUnit: { id: "bu-1", name: "Unidad 1" },
          },
        },
      },
    };
    (prisma.employee.findFirst as Mock).mockResolvedValue(resolvedChain);

    const result = await employeesRepository.findById("emp-1");

    // Etapa 14C.2 (ampliada): el core (findFirst) trae la cadena sector/etc.
    // igual que antes; companies/laborMovements/assignments/hourConcepts/
    // novelties/documents se agregan aparte, vía attachEmployeeDetailRelations.
    expect(result).toEqual({ ...resolvedChain, ...emptyDetailRelations });
    const findFirstMock = prisma.employee.findFirst as Mock;
    expect(findFirstMock).toHaveBeenCalledWith(expect.objectContaining({ where: { AND: [{ id: "emp-1" }, {}] } }));
    const call = findFirstMock.mock.calls.at(0)?.[0];
    // M2: el legajo ya no tiene sector; el detalle no pide su cadena.
    expect(call?.select).not.toHaveProperty("sector");
    expect(call?.select).not.toHaveProperty("sectorId");
    // hourConcepts ya no viaja anidado en el core (ver comentario arriba de
    // employeeDetailCoreSelect) — se resuelve como employeeHourConcept.findMany
    // propio, reusando el mismo where/select que findOverviewDetailsById.
    expect(call?.select?.hourConcepts).toBeUndefined();
    expect(prisma.employeeHourConcept.findMany).toHaveBeenCalledWith({
      where: { employeeId: "emp-1", hourConcept: { systemRole: null, status: "ACTIVO", loadMode: { not: null } } },
      select: {
        hourConceptId: true,
        hourConcept: { select: { id: true, code: true, name: true, kind: true, loadMode: true, status: true, systemRole: true } },
      },
    });
  });

  it("respeta el accessWhere adicional sin alterar la forma de la cadena", async () => {
    (prisma.employee.findFirst as Mock).mockResolvedValue(null);

    const result = await employeesRepository.findById("emp-2", { costCenterId: { in: ["sec-1"] } });

    expect(prisma.employee.findFirst as Mock).toHaveBeenCalledWith(
      expect.objectContaining({ where: { AND: [{ id: "emp-2" }, { costCenterId: { in: ["sec-1"] } }] } }),
    );
    // No accesible/no existe: nunca dispara las 6 consultas hijas.
    expect(result).toBeNull();
    expect(prisma.employeeCompany.findMany).not.toHaveBeenCalled();
  });
});

describe("employeesRepository.findOverviewDetailsById — Etapa 6L.1 / 14C.1 / 14D.3", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (prisma.employeeCompany.findMany as Mock).mockResolvedValue([]);
    (prisma.laborMovement.findMany as Mock).mockResolvedValue([]);
    (prisma.employeeAssignment.findMany as Mock).mockResolvedValue([]);
    (prisma.employeeHourConcept.findMany as Mock).mockResolvedValue([]);
    (prisma.sector.findUnique as Mock).mockResolvedValue(null);
  });

  // Regresión de la Etapa 6L.1, reubicada: antes de esa etapa, /overview-details
  // seleccionaba `hourConcepts` sin loadMode/systemRole ni el where de
  // asignabilidad, y mapEmployeeFromApi (que filtra por
  // `Boolean(hourConcept.loadMode)`) mostraba siempre cero conceptos
  // adicionales asignados. Desde la Etapa 14C.1, `hourConcepts` ya no viaja
  // anidado dentro del `findFirst` de Employee — es un `employeeHourConcept.
  // findMany` propio, pero reusa el MISMO `assignableHourConceptsSelect` que
  // `findById` (fuente de verdad compartida) — este test confirma que ese
  // where/select nunca diverge, ahora en su nueva ubicación.
  it("selecciona hourConcepts con exactamente el mismo where/select que findById (misma fuente de verdad)", async () => {
    (prisma.employee.findFirst as Mock).mockResolvedValue({ id: "emp-1" });

    await employeesRepository.findOverviewDetailsById("emp-1");

    const call = (prisma.employeeHourConcept.findMany as Mock).mock.calls.at(0)?.[0];
    expect(call).toEqual({
      where: {
        employeeId: "emp-1",
        hourConcept: { systemRole: null, status: "ACTIVO", loadMode: { not: null } },
      },
      select: {
        hourConceptId: true,
        hourConcept: { select: { id: true, code: true, name: true, kind: true, loadMode: true, status: true, systemRole: true } },
      },
    });
  });

  it("Etapa 14C.1: resuelve companies/laborMovements/assignments/hourConcepts en paralelo (Promise.all), no dentro del findFirst", async () => {
    (prisma.employee.findFirst as Mock).mockResolvedValue({ id: "emp-1", legajo: "100" });
    (prisma.employeeCompany.findMany as Mock).mockResolvedValue([{ isPrimary: true, company: { id: "c1", name: "OD", code: "OD" } }]);
    (prisma.laborMovement.findMany as Mock).mockResolvedValue([{ id: "mov-1", type: "ALTA" }]);
    (prisma.employeeAssignment.findMany as Mock).mockResolvedValue([{ id: "asg-1", type: "DIRECT_MANAGER" }]);
    (prisma.employeeHourConcept.findMany as Mock).mockResolvedValue([{ hourConceptId: "hc-1" }]);

    const result = await employeesRepository.findOverviewDetailsById("emp-1");

    // El findFirst del núcleo (escalares + relaciones to-one) ya NO pide
    // companies/laborMovements/assignments/hourConcepts — confirma que el
    // select gigante anterior quedó desarmado.
    const coreCall = (prisma.employee.findFirst as Mock).mock.calls.at(0)?.[0];
    expect(coreCall?.select?.companies).toBeUndefined();
    expect(coreCall?.select?.laborMovements).toBeUndefined();
    expect(coreCall?.select?.assignments).toBeUndefined();
    expect(coreCall?.select?.hourConcepts).toBeUndefined();
    // Pero el core sigue trayendo las relaciones to-one que la cabecera del
    // legajo necesita.
    expect(coreCall?.select?.costCenter).toBeDefined();
    // Etapa 14D.3: `sector` (con su cadena de 4 niveles) ya NO viaja anidado
    // dentro del core — se pide sólo `sectorId` (escalar liviano) y la
    // cadena se resuelve aparte, en paralelo con las 4 consultas hijas.
    // `position` se recortó de "todo el registro" a sólo id/name (únicos
    // campos que el frontend consume — mapEmployeeFromApi).
    expect(coreCall?.select?.sector).toBeUndefined();
    expect(coreCall?.select?.sectorId).toBeUndefined();
    expect(coreCall?.select?.position).toEqual({ select: { id: true, name: true } });

    // Las 4 consultas hijas filtran únicamente por employeeId (el control de
    // acceso ya se validó en el core).
    expect(prisma.employeeCompany.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { employeeId: "emp-1" } }));
    expect(prisma.laborMovement.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { employeeId: "emp-1" } }));
    // Historial laboral completo: sin tope (antes take: 50 cortaba en silencio
    // movimientos viejos sobre los que se calcula el estado laboral).
    expect((prisma.laborMovement.findMany as Mock).mock.calls[0]?.[0]).not.toHaveProperty("take");
    expect(prisma.employeeAssignment.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { employeeId: "emp-1" }, take: 100 }));
    // M2: sin sector del legajo no hay consulta paralela de su cadena.
    expect(prisma.sector.findUnique).not.toHaveBeenCalled();

    expect(result).toEqual({
      id: "emp-1",
      legajo: "100",
      companies: [{ isPrimary: true, company: { id: "c1", name: "OD", code: "OD" } }],
      laborMovements: [{ id: "mov-1", type: "ALTA" }],
      assignments: [{ id: "asg-1", type: "DIRECT_MANAGER" }],
      hourConcepts: [{ hourConceptId: "hc-1" }],
    });
  });

  // M2: el legajo ya no tiene sector; el detalle nunca consulta la cadena del sector.
  it("el detalle no pide ningún sector ni devuelve `sector` (Employee.sectorId retirado)", async () => {
    (prisma.employee.findFirst as Mock).mockResolvedValue({ id: "emp-1" });

    const result = await employeesRepository.findOverviewDetailsById("emp-1");

    expect(prisma.sector.findUnique).not.toHaveBeenCalled();
    expect(result).not.toHaveProperty("sector");
  });

  // Parte 6, ítem 8 del pedido: companies/laborMovements/assignments/
  // hourConcepts vacíos no rompen el shape — quedan como arrays vacíos, no
  // `undefined`/`null`, igual que antes de esta etapa.
  it("con companies/laborMovements/assignments/hourConcepts vacíos, el shape final mantiene arrays vacíos (no undefined/null)", async () => {
    (prisma.employee.findFirst as Mock).mockResolvedValue({ id: "emp-1" });

    const result = await employeesRepository.findOverviewDetailsById("emp-1");

    expect(result).toEqual({ id: "emp-1", companies: [], laborMovements: [], assignments: [], hourConcepts: [] });
  });

  it("Etapa 14C.1 — permisos: si el core no existe/no es accesible, nunca dispara las 4 consultas hijas ni la del sector", async () => {
    (prisma.employee.findFirst as Mock).mockResolvedValue(null);

    const result = await employeesRepository.findOverviewDetailsById("emp-2", { costCenterId: { in: ["sec-ajeno"] } });

    expect(result).toBeNull();
    expect(prisma.employeeCompany.findMany).not.toHaveBeenCalled();
    expect(prisma.laborMovement.findMany).not.toHaveBeenCalled();
    expect(prisma.employeeAssignment.findMany).not.toHaveBeenCalled();
    expect(prisma.employeeHourConcept.findMany).not.toHaveBeenCalled();
    expect(prisma.sector.findUnique).not.toHaveBeenCalled();
    expect((prisma.employee.findFirst as Mock).mock.calls.at(0)?.[0]).toEqual(
      expect.objectContaining({ where: { AND: [{ id: "emp-2" }, { costCenterId: { in: ["sec-ajeno"] } }] } }),
    );
  });
});

describe("employeesRepository.findMany (listado de Legajos) — Etapa 14C.1 / 14C.3", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (prisma.employee.findMany as Mock).mockResolvedValue([]);
    (prisma.employee.count as Mock).mockResolvedValue(0);
  });

  // Etapa 14C.3: `$transaction([findMany, count])` -> `Promise.all([...])`
  // (mismo patrón ya corregido en `summary()` durante 14C.1) — la forma-array
  // de `$transaction` serializaba las dos lecturas de cada página sobre una
  // única conexión, en vez de correrlas en paralelo real.
  it("usa Promise.all (no $transaction) — findMany y count son independientes entre sí", async () => {
    const [items, total] = await employeesRepository.findMany({ page: 1, take: 25 } as never, {});

    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(prisma.employee.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.employee.count).toHaveBeenCalledTimes(1);
    expect(items).toEqual([]);
    expect(total).toBe(0);
  });

  it("no carga sector/companies; A7 agrega sólo puesto liviano y ubicaciones vigentes", async () => {
    (prisma.employee.findMany as Mock).mockReturnValue(Promise.resolve([]));
    (prisma.employee.count as Mock).mockReturnValue(Promise.resolve(0));

    await employeesRepository.findMany({ page: 1, take: 25 } as never, {});

    const call = (prisma.employee.findMany as Mock).mock.calls.at(0)?.[0];
    expect(call.select.sector).toBeUndefined();
    expect(call.select.position).toEqual({ select: { id: true, name: true, _count: { select: { orgScopes: true } } } });
    expect(call.select.workLocations.where.effectiveFrom.lte).toBeInstanceOf(Date);
    expect(call.select.companies).toBeUndefined();
    expect(call.select.dni).toBeUndefined();
    expect(call.select.birthDate).toBeUndefined();
    // Pero sí mantiene lo que la tabla/Estado (calculado desde movimientos) necesitan.
    expect(call.select.id).toBe(true);
    expect(call.select.legajo).toBe(true);
    expect(call.select.legajoFinnegans).toBe(true);
    expect(call.select.cuil).toBe(true);
    expect(call.select.firstName).toBe(true);
    expect(call.select.lastName).toBe(true);
    expect(call.select.status).toBe(true);
    expect(call.select.costCenter).toBeDefined();
    expect(call.select.laborMovements).toBeDefined();
    expect(call.select.laborMovements.take).toBe(5);
  });

  it("respeta paginación (skip/take) y accessWhere sin cambios", async () => {
    (prisma.employee.findMany as Mock).mockReturnValue(Promise.resolve([]));
    (prisma.employee.count as Mock).mockReturnValue(Promise.resolve(0));

    await employeesRepository.findMany({ page: 3, take: 10 } as never, { costCenterId: { in: ["sec-1"] } });

    const call = (prisma.employee.findMany as Mock).mock.calls.at(0)?.[0];
    expect(call.skip).toBe(20);
    expect(call.take).toBe(10);
    expect(call.where.AND).toContainEqual({ costCenterId: { in: ["sec-1"] } });
  });
});

describe("employeesRepository.findOrgChart / findOptions — Etapa 14C.3", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (prisma.employee.findMany as Mock).mockResolvedValue([]);
    (prisma.employee.count as Mock).mockResolvedValue(0);
  });

  it("findOrgChart usa Promise.all (no $transaction)", async () => {
    const [items, total] = await employeesRepository.findOrgChart({ page: 1, take: 25 } as never, {});

    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(prisma.employee.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.employee.count).toHaveBeenCalledTimes(1);
    expect(items).toEqual([]);
    expect(total).toBe(0);
  });

  it("findOptions usa Promise.all (no $transaction)", async () => {
    const [items, total] = await employeesRepository.findOptions({ page: 1, take: 25 } as never, {});

    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(prisma.employee.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.employee.count).toHaveBeenCalledTimes(1);
    expect(items).toEqual([]);
    expect(total).toBe(0);
  });

  // Etapa 14I.5 (diagnóstico de over-fetch de `employeeOrgChartSelect`, ver
  // docs/decisions/EMPLOYEE_ORG_CHART_OVERFETCH_DIAGNOSTIC_14I5.md): este test
  // no existía — nada protegía el select de `findOrgChart` contra un cambio
  // de campos silencioso. Se agrega como regresión pura (fija el select ya
  // confirmado consumido campo por campo por `EmployeeOrgPopover.tsx`/
  // `organizationChartMockService.ts`/`employeeApiService.ts`), sin modificar
  // el select en sí — 14I.5 es diagnóstico, no optimización.
  it("findOrgChart pide exactamente el select confirmado en uso (M2: sin la cadena del sector del legajo)", async () => {
    await employeesRepository.findOrgChart({ page: 1, take: 25 } as never, {});

    const call = (prisma.employee.findMany as Mock).mock.calls[0]![0] as { select: Record<string, unknown> };
    expect(call.select).toEqual({
      id: true,
      legajo: true,
      legajoFinnegans: true,
      cuil: true,
      dni: true,
      firstName: true,
      lastName: true,
      status: true,
      receiptCategory: true,
      internalCategory: true,
      companies: { include: { company: { select: { id: true, name: true, code: true } } } },
      costCenter: { select: { id: true, name: true, code: true } },
      position: {
        select: {
          id: true,
          name: true,
          code: true,
          orgScopes: {
            select: {
              level: true,
              company: { select: { id: true, name: true } },
              businessUnit: { select: { id: true, name: true } },
              sector: { select: { id: true, name: true } },
              area: { select: { id: true, name: true } },
            },
            orderBy: { createdAt: "asc" },
          },
        },
      },
      assignments: { select: { type: true, personName: true, user: { select: { id: true, name: true, employeeId: true } } } },
      workLocations: expect.objectContaining({
        select: {
          zone: { select: { id: true, name: true, province: { select: { id: true, name: true } } } },
          establishments: { select: { coverage: true, establishment: { select: { id: true, name: true } }, units: { select: { unit: { select: { id: true, name: true } } }, orderBy: { unit: { name: "asc" } } } } },
        },
      }),
      _count: { select: { workLocations: { where: { OR: [{ effectiveTo: null }, { effectiveTo: { gte: expect.any(Date) } }] } } } },
    });
  });
});

// Etapa 14I.9 — cierra el bug encontrado en 14I.8: `employeeTimeGridQuerySchema`
// coercionaba `?includeDetails=false` a `true` (Boolean("false") es truthy en
// JS), así que la rama `query.includeDetails ? ... : Promise.resolve(...)`
// de `findTimeGrid` (novedades del período + `getTimeGridCatalogs()`) SIEMPRE
// corría, sin importar lo que pidiera el caller. El fix vive en el schema
// (`employees.schemas.test.ts` fija esa parte); estos tests confirman que,
// una vez que `query.includeDetails` llega como un booleano real, el
// repositorio ya se comportaba bien (nunca fue el bug real).
//
// Nota de orden: `getTimeGridCatalogs()` cachea en una variable de módulo
// (`timeGridCatalogCache`, sin exportar, sin `clear()` público — mismo caso
// ya documentado en 14I.8) compartida por todo este archivo de test. El test
// de `includeDetails: true` corre primero a propósito para observar el
// cache-miss real; los de `includeDetails: false` nunca tocan esa cache (la
// rama se salta antes de llamarla), así que son seguros en cualquier orden.
describe("employeesRepository.findTimeGrid — includeDetails (Etapa 14I.9)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (prisma.employee.findFirst as Mock).mockResolvedValue({ id: "emp-1" });
    (prisma.timeEntry.findMany as Mock).mockResolvedValue([]);
    (prisma.workShift.count as Mock).mockResolvedValue(0);
    (prisma.attendancePunch.count as Mock).mockResolvedValue(0);
    (prisma.hourConcept.findFirst as Mock).mockResolvedValue(null);
    (prisma.hourConceptBreakdown.findMany as Mock).mockResolvedValue([]);
  });

  it("includeDetails=true: trae novedades del período y el catálogo global (noveltyTypes/hourConcepts no vacíos)", async () => {
    (prisma.novelty.findMany as Mock).mockResolvedValue([{ id: "nov-1" }]);
    (prisma.noveltyType.findMany as Mock).mockResolvedValue([{ id: "type-1", status: "ACTIVO" }]);
    (prisma.hourConcept.findMany as Mock).mockResolvedValue([{ id: "concept-1", status: "ACTIVO" }]);

    const result = await employeesRepository.findTimeGrid("emp-1", { period: "2026-09", includeDetails: true } as never, {});

    expect(prisma.novelty.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.noveltyType.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.hourConcept.findMany).toHaveBeenCalledTimes(1);
    expect(result?.novelties).toEqual([{ id: "nov-1" }]);
    expect(result?.noveltyTypes).toEqual([{ id: "type-1", status: "ACTIVO" }]);
    expect(result?.hourConcepts).toEqual([{ id: "concept-1", status: "ACTIVO" }]);
  });

  it("includeDetails=false: NO trae novedades del período ni el catálogo global — devuelve arrays vacíos sin pegarle a la base (Etapa 14I.9: antes del fix del schema, el bug hacía que esta rama nunca se ejercitara realmente desde HTTP)", async () => {
    const result = await employeesRepository.findTimeGrid("emp-1", { period: "2026-09", includeDetails: false } as never, {});

    expect(prisma.novelty.findMany).not.toHaveBeenCalled();
    expect(prisma.noveltyType.findMany).not.toHaveBeenCalled();
    expect(prisma.hourConcept.findMany).not.toHaveBeenCalled();
    expect(result?.novelties).toEqual([]);
    expect(result?.noveltyTypes).toEqual([]);
    expect(result?.hourConcepts).toEqual([]);
  });

  it("includeDetails=false en llamadas sucesivas: sigue sin pedir novedades/catálogo — no es una cuestión de cache, directamente no se piden", async () => {
    await employeesRepository.findTimeGrid("emp-1", { period: "2026-09", includeDetails: false } as never, {});
    await employeesRepository.findTimeGrid("emp-1", { period: "2026-10", includeDetails: false } as never, {});

    expect(prisma.novelty.findMany).not.toHaveBeenCalled();
    expect(prisma.noveltyType.findMany).not.toHaveBeenCalled();
    expect(prisma.hourConcept.findMany).not.toHaveBeenCalled();
  });
});

describe("employeesRepository.existsWithAccess — Etapa 14C.3", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // Causa raíz real de block-history/field-history reportada en 14C.3:
  // `listFieldHistory`/`listBlockHistory` sólo necesitan confirmar
  // existencia + alcance del legajo, no su detalle completo. Este check no
  // debe traer NINGUNA relación (a diferencia de `findById`/
  // `findEmployeeDetailById`, que trae 6 relaciones más el núcleo con la
  // cadena sector/position de 4 niveles).
  it("consulta sólo { id: true }, sin relaciones, con el mismo where que findById", async () => {
    (prisma.employee.findFirst as Mock).mockResolvedValue({ id: "emp-1" });

    const result = await employeesRepository.existsWithAccess("emp-1", { costCenterId: { in: ["sec-1"] } });

    expect(result).toBe(true);
    expect(prisma.employee.findFirst).toHaveBeenCalledWith({
      where: { AND: [{ id: "emp-1" }, { costCenterId: { in: ["sec-1"] } }] },
      select: { id: true },
    });
    expect(prisma.employeeCompany.findMany).not.toHaveBeenCalled();
    expect(prisma.laborMovement.findMany).not.toHaveBeenCalled();
    expect(prisma.employeeAssignment.findMany).not.toHaveBeenCalled();
    expect(prisma.novelty.findMany).not.toHaveBeenCalled();
    expect(prisma.employeeDocument.findMany).not.toHaveBeenCalled();
  });

  it("devuelve false si el legajo no existe o está fuera del alcance (accessWhere no matchea)", async () => {
    (prisma.employee.findFirst as Mock).mockResolvedValue(null);

    const result = await employeesRepository.existsWithAccess("emp-2", { id: "__NO_ACCESS__" });

    expect(result).toBe(false);
  });
});

// Etapa 14D.2: causa real de los 12825ms máx/9978ms medidos en el journey de
// 14D.1 (`GET /employees/:id/position-validation`) — `getPositionValidation`
// usaba `findById`/`findEmployeeDetailById` (detalle completo: núcleo con
// cadena sector/position de 4 niveles + 6 `findMany` batch) para leer sólo
// `internalCategory`/`sector`/`position`. Este select no debe traer ninguna
// de esas 6 relaciones — mismo criterio ya usado para `existsWithAccess`.
describe("employeesRepository.findPositionValidationById — Etapa 14D.2", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("consulta sólo internalCategory/position (sin sector del legajo — M2 — ni companies/laborMovements/assignments/hourConcepts/novelties/documents)", async () => {
    (prisma.employee.findFirst as Mock).mockResolvedValue({ internalCategory: "Administrativo A", position: null });

    const result = await employeesRepository.findPositionValidationById("emp-1", { costCenterId: { in: ["sec-1"] } });

    expect(result).toEqual({ internalCategory: "Administrativo A", position: null });
    const call = (prisma.employee.findFirst as Mock).mock.calls.at(0)?.[0];
    expect(call.where).toEqual({ AND: [{ id: "emp-1" }, { costCenterId: { in: ["sec-1"] } }] });
    expect(call.select.internalCategory).toBe(true);
    expect(call.select.sector).toBeUndefined();
    expect(call.select.position).toBeDefined();
    // Ninguna de las 6 relaciones batch de employeeDetailSelect — la causa
    // real de los 12s medidos en 14D.1.
    expect(call.select.companies).toBeUndefined();
    expect(call.select.laborMovements).toBeUndefined();
    expect(call.select.assignments).toBeUndefined();
    expect(call.select.hourConcepts).toBeUndefined();
    expect(call.select.novelties).toBeUndefined();
    expect(call.select.documents).toBeUndefined();
    expect(call.select.address).toBeUndefined();
    expect(call.select.transport).toBeUndefined();
    expect(call.select.costCenter).toBeUndefined();
    expect(prisma.employeeCompany.findMany).not.toHaveBeenCalled();
    expect(prisma.laborMovement.findMany).not.toHaveBeenCalled();
    expect(prisma.employeeAssignment.findMany).not.toHaveBeenCalled();
    expect(prisma.novelty.findMany).not.toHaveBeenCalled();
    expect(prisma.employeeDocument.findMany).not.toHaveBeenCalled();
  });

  it("del puesto trae sólo cantidad de alcances y categorías salariales (M2: sin cadenas de sector)", async () => {
    (prisma.employee.findFirst as Mock).mockResolvedValue({ internalCategory: null, position: null });

    await employeesRepository.findPositionValidationById("emp-1", {});

    const call = (prisma.employee.findFirst as Mock).mock.calls.at(0)?.[0];
    expect(call.select.sector).toBeUndefined();
    expect(call.select.position.select.sector).toBeUndefined();
    expect(call.select.position.select._count).toEqual({ select: { orgScopes: true } });
    expect(call.select.position.select.salaryCategories).toBeDefined();
  });

  it("devuelve null si el legajo no existe o está fuera de alcance", async () => {
    (prisma.employee.findFirst as Mock).mockResolvedValue(null);

    const result = await employeesRepository.findPositionValidationById("emp-404", { id: "__NO_ACCESS__" });

    expect(result).toBeNull();
  });
});

// Etapa 14D.2.1: cuando el caller ya conoce el positionId (el frontend
// siempre lo conoce, viene de overview-details), se resuelve en 2 consultas
// de nivel superior independientes vía Promise.all en vez de 1 findFirst
// con 2 cadenas anidadas — mismo resultado final, menos tiempo en serie.
describe("employeesRepository.findPositionValidationById — camino paralelo con positionId (Etapa 14D.2.1)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("con positionId conocido: resuelve empleado y puesto en paralelo (Promise.all), no un único findFirst anidado", async () => {
    (prisma.employee.findFirst as Mock).mockResolvedValue({ internalCategory: "Administrativo A", positionId: "pos-1" });
    (prisma.position.findUnique as Mock).mockResolvedValue({ salaryCategories: [] });

    const result = await employeesRepository.findPositionValidationById("emp-1", { costCenterId: { in: ["sec-1"] } }, "pos-1");

    expect(result).toEqual({ internalCategory: "Administrativo A", position: { salaryCategories: [] } });
    // El select del empleado ya NO pide `position` anidado (eso se resuelve
    // en la consulta paralela aparte) — sólo lo mínimo: internalCategory,
    // positionId (para el chequeo de seguridad) y su propia cadena de sector.
    const employeeCall = (prisma.employee.findFirst as Mock).mock.calls.at(0)?.[0];
    expect(employeeCall.where).toEqual({ AND: [{ id: "emp-1" }, { costCenterId: { in: ["sec-1"] } }] });
    expect(employeeCall.select.position).toBeUndefined();
    expect(employeeCall.select.positionId).toBe(true);
    const positionCall = (prisma.position.findUnique as Mock).mock.calls.at(0)?.[0];
    expect(positionCall.where).toEqual({ id: "pos-1" });
  });

  // Seguridad: nunca confía ciegamente en el positionId del cliente — si no
  // coincide con el positionId REAL del empleado, vuelve a pedir el puesto
  // correcto en vez de devolver una validación contra el puesto equivocado.
  it("si el positionId del cliente está desactualizado (no coincide con el real), vuelve a pedir el puesto correcto", async () => {
    (prisma.employee.findFirst as Mock).mockResolvedValue({ internalCategory: "Administrativo A", positionId: "pos-REAL", sector: null });
    (prisma.position.findUnique as Mock)
      .mockResolvedValueOnce({ sector: null, salaryCategories: [], _tag: "puesto-viejo-del-cliente" } as never)
      .mockResolvedValueOnce({ sector: null, salaryCategories: [], _tag: "puesto-real" } as never);

    const result = await employeesRepository.findPositionValidationById("emp-1", {}, "pos-VIEJO-DEL-CLIENTE");

    expect(prisma.position.findUnique).toHaveBeenCalledTimes(2);
    expect((prisma.position.findUnique as Mock).mock.calls[1]![0].where).toEqual({ id: "pos-REAL" });
    expect((result as unknown as { position: { _tag: string } }).position._tag).toBe("puesto-real");
  });

  it("si el empleado no tiene puesto asignado (positionId null), no pide ningún puesto de más", async () => {
    (prisma.employee.findFirst as Mock).mockResolvedValue({ internalCategory: null, positionId: null });

    const result = await employeesRepository.findPositionValidationById("emp-1", {}, "pos-cliente-obsoleto");

    expect(result).toEqual({ internalCategory: null, position: null });
    // La consulta con el positionId del cliente sí se dispara en paralelo
    // (no hay forma de saber de antemano que está desactualizado), pero no
    // se hace una SEGUNDA consulta de más una vez confirmado que el
    // empleado no tiene puesto real.
    expect(prisma.position.findUnique).toHaveBeenCalledTimes(1);
  });

  it("devuelve null si el legajo no existe o está fuera de alcance (mismo comportamiento que el camino sin positionId)", async () => {
    (prisma.employee.findFirst as Mock).mockResolvedValue(null);
    (prisma.position.findUnique as Mock).mockResolvedValue({ sector: null, salaryCategories: [] });

    const result = await employeesRepository.findPositionValidationById("emp-404", { id: "__NO_ACCESS__" }, "pos-1");

    expect(result).toBeNull();
  });
});

// Etapa 14D.2 (Parte 5, ítems 5-7 del pedido): `findFieldHistory`/
// `findBlockHistory` no se modificaron esta etapa (ya filtraban
// correctamente desde antes, confirmado en el diagnóstico), pero no tenían
// tests directos a nivel repositorio — sólo cobertura indirecta vía
// `listFieldHistory`/`listBlockHistory` (14C.3). Se agregan acá para dejar
// documentado y protegido el comportamiento real: siempre filtra por
// `employeeId` (nunca trae historial de otro legajo) y aplica
// `section`/`field`/`block` sólo cuando vienen en la query.
describe("employeesRepository.findFieldHistory / findBlockHistory — filtros (Etapa 14D.2)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (prisma.employeeFieldHistory.findMany as Mock).mockResolvedValue([]);
    (prisma.employeeBlockHistory.findMany as Mock).mockResolvedValue([]);
  });

  it("findFieldHistory siempre filtra por employeeId y agrega section/field sólo si vienen en la query", async () => {
    await employeesRepository.findFieldHistory("emp-1", { section: "DATOS_LABORALES", field: "sector", take: 50 } as never);

    expect(prisma.employeeFieldHistory.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { employeeId: "emp-1", section: "DATOS_LABORALES", field: "sector" } }),
    );
  });

  it("findFieldHistory sin section/field: sólo filtra por employeeId (no trae historial de otro legajo, no filtra de más)", async () => {
    await employeesRepository.findFieldHistory("emp-1", { take: 50 } as never);

    expect(prisma.employeeFieldHistory.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { employeeId: "emp-1" } }),
    );
  });

  it("findBlockHistory siempre filtra por employeeId y agrega section/block sólo si vienen en la query", async () => {
    await employeesRepository.findBlockHistory("emp-2", { section: "TRANSPORTE", block: "TRANSPORTE", take: 50 } as never);

    expect(prisma.employeeBlockHistory.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { employeeId: "emp-2", section: "TRANSPORTE", block: "TRANSPORTE" } }),
    );
  });

  it("findBlockHistory con un employeeId distinto no reusa el where de otro legajo (cada llamada arma su propio where)", async () => {
    await employeesRepository.findBlockHistory("emp-a", { block: "RESPONSABLE_CARGA_HORARIA", take: 50 } as never);
    await employeesRepository.findBlockHistory("emp-b", { block: "RESPONSABLE_CARGA_HORARIA", take: 50 } as never);

    const calls = (prisma.employeeBlockHistory.findMany as Mock).mock.calls;
    expect(calls[0]![0].where.employeeId).toBe("emp-a");
    expect(calls[1]![0].where.employeeId).toBe("emp-b");
  });
});

describe("employeesRepository.summary — Etapa 14C.1", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (prisma.employee.groupBy as Mock).mockResolvedValue([{ status: EmployeeStatus.ACTIVO, _count: { _all: 5 } }]);
    (prisma.timeEntry.groupBy as Mock).mockResolvedValue([]);
    (prisma.employee.count as Mock).mockResolvedValue(0);
  });

  it("usa Promise.all (no $transaction) — las 3 queries son independientes entre sí", async () => {
    await employeesRepository.summary({});

    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(prisma.employee.groupBy).toHaveBeenCalledTimes(1);
    expect(prisma.timeEntry.groupBy).toHaveBeenCalledTimes(1);
    expect(prisma.employee.count).toHaveBeenCalledTimes(1);
  });

  it("mantiene el mismo cálculo de total/active/inactive/pendingTimeLoads/missingTimeResponsible", async () => {
    (prisma.employee.groupBy as Mock).mockResolvedValue([
      { status: EmployeeStatus.ACTIVO, _count: { _all: 8 } },
      { status: EmployeeStatus.INACTIVO, _count: { _all: 2 } },
    ]);
    (prisma.timeEntry.groupBy as Mock).mockResolvedValue([{ employeeId: "e1" }, { employeeId: "e2" }]);
    (prisma.employee.count as Mock).mockResolvedValue(3);

    const result = await employeesRepository.summary({});

    expect(result).toEqual({ total: 10, active: 8, inactive: 2, missingTimeResponsible: 3, pendingTimeLoads: 2 });
  });
});

describe("employeesRepository.findAssignableHourConceptIds", () => {
  it("filtra por identidad estable, estado y loadMode", async () => {
    (prisma.hourConcept.findMany as Mock).mockResolvedValue([{ id: "colectivo" }]);
    await employeesRepository.findAssignableHourConceptIds(["colectivo", "normal"]);
    expect(prisma.hourConcept.findMany).toHaveBeenCalledWith({
      where: {
        id: { in: ["colectivo", "normal"] },
        systemRole: null,
        status: "ACTIVO",
        loadMode: { not: null },
      },
      select: { id: true },
    });
  });
});

// Etapa 6Q (QA): replaceAssignments/replaceHourConcepts hacían el re-fetch con
// employeeDetailSelect (relaciones anidadas pesadas) DENTRO de la misma
// transacción interactiva que el delete+create. En vivo, contra Neon con
// latencia elevada, eso hizo expirar el timeout de 5s de Prisma (500
// INTERNAL_ERROR) aunque el delete+create en sí era liviano y rápido. El
// fix saca ese re-fetch de la transacción — sigue siendo la única lectura
// que da forma a la respuesta, pero ya no arriesga el timeout de la
// transacción. Estos tests fijan que el delete+create quede dentro de
// $transaction y el re-fetch pesado se haga después, sobre `prisma` directo.
describe("employeesRepository.replaceAssignments / replaceHourConcepts — Etapa 6Q", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockEmptyDetailRelations();
  });

  it("replaceAssignments: hace el delete+create dentro de $transaction y el re-fetch fuera", async () => {
    const tx = { employeeAssignment: { deleteMany: vi.fn(), createMany: vi.fn() } };
    (prisma.$transaction as Mock).mockImplementation(async (cb: (tx: unknown) => Promise<unknown>) => cb(tx));
    (prisma.employee.findUniqueOrThrow as Mock).mockResolvedValue({ id: "emp-1" });

    const result = await employeesRepository.replaceAssignments("emp-1", [
      { type: "TIME_RESPONSIBLE", userId: "user-1" },
    ]);

    expect(tx.employeeAssignment.deleteMany).toHaveBeenCalledWith({ where: { employeeId: "emp-1" } });
    expect(tx.employeeAssignment.createMany).toHaveBeenCalled();
    expect(prisma.employee.findUniqueOrThrow).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "emp-1" } }),
    );
    // el re-fetch corre sobre prisma, no sobre `tx` — es decir, después de que la transacción cerró
    expect((tx as Record<string, unknown>).employee).toBeUndefined();
    expect(result).toEqual({ id: "emp-1", ...emptyDetailRelations });
  });

  it("replaceHourConcepts: hace el delete+create dentro de $transaction y el re-fetch fuera", async () => {
    const tx = { employeeHourConcept: { deleteMany: vi.fn(), createMany: vi.fn() } };
    (prisma.$transaction as Mock).mockImplementation(async (cb: (tx: unknown) => Promise<unknown>) => cb(tx));
    (prisma.employee.findUniqueOrThrow as Mock).mockResolvedValue({ id: "emp-1" });

    const onRemoved = vi.fn();
    const result = await employeesRepository.replaceHourConcepts("emp-1", ["colectivo"], onRemoved);

    // Sólo se borra lo que se quita: una habilitación que sigue no se recrea.
    expect(tx.employeeHourConcept.deleteMany).toHaveBeenCalledWith({ where: { employeeId: "emp-1", hourConceptId: { notIn: ["colectivo"] } } });
    expect(tx.employeeHourConcept.createMany).toHaveBeenCalledWith({
      data: [{ employeeId: "emp-1", hourConceptId: "colectivo" }],
      skipDuplicates: true,
    });
    expect(onRemoved).toHaveBeenCalledWith(tx, ["colectivo"]);
    expect(prisma.employee.findUniqueOrThrow).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "emp-1" } }),
    );
    expect((tx as Record<string, unknown>).employee).toBeUndefined();
    expect(result).toEqual({ id: "emp-1", ...emptyDetailRelations });
  });
});

// Etapa 7A: los dos usos restantes del mismo antipatrón que arregló 6Q — el
// re-fetch con employeeDetailSelect (relaciones anidadas pesadas, varias
// colecciones con take 20/50/100) corría DENTRO de la transacción interactiva.
// En createLaborMovement el create + recálculo de estado sí necesitan
// atomicidad y quedan adentro; sólo sale la lectura. En createDocument la
// transacción envolvía un único create más esa lectura, así que se retira
// entera sin perder garantías.
describe("employeesRepository.createLaborMovement / createDocument — Etapa 7A", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockEmptyDetailRelations();
  });

  it("createLaborMovement: create + update de estado quedan dentro de $transaction y el re-fetch pesado fuera", async () => {
    const tx = {
      laborMovement: {
        create: vi.fn().mockResolvedValue({ id: "mov-1", type: "BAJA" }),
        findMany: vi.fn().mockResolvedValue([{ type: "ALTA", effectiveFrom: new Date("2026-01-01T00:00:00.000Z") }]),
      },
      employee: { update: vi.fn() },
    };
    (prisma.$transaction as Mock).mockImplementation(async (cb: (tx: unknown) => Promise<unknown>) => cb(tx));
    (prisma.employee.findUniqueOrThrow as Mock).mockResolvedValue({ id: "emp-1" });

    const result = await employeesRepository.createLaborMovement("emp-1", {
      type: "ALTA",
      effectiveFrom: new Date("2026-02-01T00:00:00.000Z"),
      reason: "Ingreso",
    } as Parameters<typeof employeesRepository.createLaborMovement>[1]);

    // lo que sí necesita ser atómico sigue adentro de la transacción
    expect(tx.laborMovement.create).toHaveBeenCalledTimes(1);
    expect(tx.employee.update).toHaveBeenCalledTimes(1);
    // el re-fetch pesado corre sobre `prisma`, no sobre `tx` — o sea, ya cerrada la transacción
    expect(tx.employee).not.toHaveProperty("findUniqueOrThrow");
    expect(prisma.employee.findUniqueOrThrow).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "emp-1" } }),
    );
    expect(result).toEqual({ employee: { id: "emp-1", ...emptyDetailRelations }, movement: { id: "mov-1", type: "BAJA" } });
  });

  it("createDocument: ya no abre transacción interactiva y devuelve el legajo leído fuera", async () => {
    (prisma.employeeDocument.create as Mock).mockResolvedValue({ id: "doc-1" });
    (prisma.employee.findUniqueOrThrow as Mock).mockResolvedValue({ id: "emp-1" });

    const result = await employeesRepository.createDocument("emp-1", {
      categoryId: "cat-1",
      fileName: "recibo.pdf",
      fileMimeType: "application/pdf",
      fileSizeBytes: 1024,
      storageKey: "employees/emp-1/recibo.pdf",
      status: "VIGENTE",
    } as Parameters<typeof employeesRepository.createDocument>[1]);

    expect(prisma.employeeDocument.create).toHaveBeenCalledTimes(1);
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(prisma.employee.findUniqueOrThrow).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "emp-1" } }),
    );
    expect(result).toEqual({ id: "emp-1", ...emptyDetailRelations });
  });
});

describe("resolveLaborStatus", () => {
  it("no adelanta una baja del día UTC siguiente mientras todavía es el día anterior en Argentina", () => {
    const reference = new Date("2026-08-15T01:30:00.000Z"); // 14/08 22:30 en Argentina
    const movements = [
      { type: "ALTA" as const, effectiveFrom: new Date("2026-01-01T00:00:00.000Z") },
      { type: "BAJA" as const, effectiveFrom: new Date("2026-08-15T00:00:00.000Z") },
    ];

    expect(resolveLaborStatus(movements, reference)).toBe(EmployeeStatus.ACTIVO);
  });

  it("mantiene inactiva un alta futura hasta que comienza el día calendario Argentina", () => {
    const reference = new Date("2026-08-15T01:30:00.000Z"); // 14/08 22:30 en Argentina
    const movements = [{ type: "ALTA" as const, effectiveFrom: new Date("2026-08-15T00:00:00.000Z") }];

    expect(resolveLaborStatus(movements, reference)).toBe(EmployeeStatus.INACTIVO);
  });
});

// A7 (ORG_LOCATION_REORGANIZATION.md §16): los filtros de estructura se
// suman al filtro de acceso; nunca lo reemplazan. El alcance del puesto no
// concede acceso a un legajo.
describe("employeesRepository — filtros de estructura combinados con el acceso (A7)", () => {
  const supervisionAccess = { assignments: { some: { type: "TIME_RESPONSIBLE", userId: "user-sup" } } };

  it.each([
    ["findMany", () => employeesRepository.findMany({ page: 1, take: 25, scopeLevel: "COMPANY", scopeNodeId: "c1", scopeMode: "COVERS", locationZoneId: "z1" } as never, supervisionAccess)],
    ["findOrgChart", () => employeesRepository.findOrgChart({ page: 1, take: 25, scopeLevel: "COMPANY", scopeNodeId: "c1", scopeMode: "COVERS", locationZoneId: "z1" } as never, supervisionAccess)],
    ["findOptions", () => employeesRepository.findOptions({ page: 1, take: 25, scopeLevel: "COMPANY", scopeNodeId: "c1", scopeMode: "COVERS", locationZoneId: "z1" } as never, supervisionAccess)],
  ])("%s conserva el filtro de acceso junto a alcance y ubicación (some, sin duplicar personas)", async (_name, run) => {
    (prisma.employee.findMany as Mock).mockReturnValue(Promise.resolve([]));
    (prisma.employee.count as Mock).mockReturnValue(Promise.resolve(0));

    await run();

    const where = (prisma.employee.findMany as Mock).mock.calls.at(-1)![0].where as { AND: unknown[] };
    expect(where.AND).toContainEqual(supervisionAccess);
    expect(where.AND).toContainEqual({ position: { orgScopes: { some: { OR: [{ companyId: "c1" }] } } } });
    expect(JSON.stringify(where.AND)).toContain('"workLocations":{"some"');
    expect((prisma.employee.count as Mock).mock.calls.at(-1)![0].where).toEqual(where);
  });
});

describe("employeesRepository.findPositionForAssignmentWithin — revalidación transaccional del puesto", () => {
  it("bloquea la fila del puesto (FOR SHARE) y lo lee con el cliente de la transacción, no con el global", async () => {
    const position = { id: "pos-1", name: "Encargado", status: "ACTIVO", archivedAt: null, _count: { orgScopes: 1 } };
    const tx = { $queryRaw: vi.fn().mockResolvedValue([{ id: "pos-1" }]), position: { findUnique: vi.fn().mockResolvedValue(position) } };

    const result = await employeesRepository.findPositionForAssignmentWithin(tx as never, "pos-1");

    expect(result).toBe(position);
    const [strings, ...values] = tx.$queryRaw.mock.calls[0]!;
    expect((strings as string[]).join("?")).toContain("FOR SHARE");
    expect(values).toEqual(["pos-1"]);
    expect(tx.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(tx.position.findUnique.mock.invocationCallOrder[0]!);
    expect(tx.position.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "pos-1" } }));
  });
});

describe("employeesRepository.findArchivedCompanyNamesWithin — revalidación transaccional de empresas", () => {
  it("bloquea las empresas (FOR SHARE) y lee el archivo con el cliente de la transacción", async () => {
    const tx = { $queryRaw: vi.fn().mockResolvedValue([]), company: { findMany: vi.fn().mockResolvedValue([{ name: "Vieja" }]) } };

    expect(await employeesRepository.findArchivedCompanyNamesWithin(tx as never, ["c-1", "c-2"])).toEqual(["Vieja"]);
    const [strings, ...values] = tx.$queryRaw.mock.calls[0]!;
    expect((strings as string[]).join("?")).toContain("FOR SHARE");
    expect(values).toEqual([["c-1", "c-2"]]);
    expect(tx.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(tx.company.findMany.mock.invocationCallOrder[0]!);
    expect(tx.company.findMany).toHaveBeenCalledWith({ where: { id: { in: ["c-1", "c-2"] }, archivedAt: { not: null } }, select: { name: true } });
  });

  it("sin empresas nuevas no consulta ni bloquea", async () => {
    const tx = { $queryRaw: vi.fn(), company: { findMany: vi.fn() } };
    expect(await employeesRepository.findArchivedCompanyNamesWithin(tx as never, [])).toEqual([]);
    expect(tx.$queryRaw).not.toHaveBeenCalled();
  });
});

// Alta mínima de legajo: el CUIL es opcional. Un `{ cuil: undefined }` en el OR
// sería un filtro vacío (coincide con todos) y `{ cuil: null }` marcaría como
// duplicados a todos los legajos sin CUIL.
describe("employeesRepository — unicidad con CUIL opcional", () => {
  const minimal = createEmployeeSchema.parse({ legajo: "0001", dni: "12345678", firstName: "Juan", lastName: "Perez" });
  const orOf = () => (prisma.employee.findFirst as Mock).mock.calls.at(-1)?.[0].where.OR;

  beforeEach(() => {
    (prisma.employee.findFirst as Mock).mockReset().mockResolvedValue(null);
  });

  it("alta sin CUIL: busca duplicados sólo por legajo y DNI (sin cláusula de CUIL)", async () => {
    await employeesRepository.findByUniqueFields(minimal);
    expect(orOf()).toEqual([{ legajo: "0001" }, { dni: "12345678" }]);
  });

  it("alta con CUIL null o vacío: tampoco lo usa (varios legajos pueden no tener CUIL)", async () => {
    await employeesRepository.findByUniqueFields({ ...minimal, cuil: null });
    expect(orOf()).toEqual([{ legajo: "0001" }, { dni: "12345678" }]);
    await employeesRepository.findByUniqueFields({ ...minimal, cuil: "" });
    expect(orOf()).toEqual([{ legajo: "0001" }, { dni: "12345678" }]);
  });

  it("alta con CUIL real: lo sigue usando, junto con legajo, DNI y Legajo Finnegans", async () => {
    await employeesRepository.findByUniqueFields({ ...minimal, cuil: "20-12345678-9", legajoFinnegans: "F-1" });
    expect(orOf()).toEqual([{ legajo: "0001" }, { dni: "12345678" }, { cuil: "20-12345678-9" }, { legajoFinnegans: "F-1" }]);
  });

  it("edición con CUIL null: no busca conflictos por CUIL; con CUIL real, sí", async () => {
    await employeesRepository.findConflictingUniqueFields("emp-1", updateEmployeeSchema.parse({ cuil: null, dni: "12345678" }));
    expect(orOf()).toEqual([{ dni: "12345678" }]);
    expect((prisma.employee.findFirst as Mock).mock.calls.at(-1)?.[0].where.id).toEqual({ not: "emp-1" });

    await employeesRepository.findConflictingUniqueFields("emp-1", updateEmployeeSchema.parse({ cuil: "20-12345678-9" }));
    expect(orOf()).toEqual([{ cuil: "20-12345678-9" }]);
  });

  it("edición que sólo vacía el CUIL: no consulta (no hay campo único que comparar)", async () => {
    expect(await employeesRepository.findConflictingUniqueFields("emp-1", updateEmployeeSchema.parse({ cuil: null }))).toBeNull();
    expect(prisma.employee.findFirst).not.toHaveBeenCalled();
  });
});

describe("employeesRepository.create — alta mínima sin datos inventados", () => {
  const db = { employee: { create: vi.fn() } };
  const dataOf = () => db.employee.create.mock.calls.at(-1)?.[0].data;

  beforeEach(() => {
    db.employee.create.mockReset().mockResolvedValue({ id: "emp-new" });
  });

  it("sólo legajo, DNI, nombre y apellido: opcionales en null, ACTIVO, sin domicilio, empresas, conceptos ni movimiento laboral", async () => {
    await employeesRepository.create(createEmployeeSchema.parse({ legajo: "0001", dni: "12345678", firstName: "Juan", lastName: "Perez" }), "u1", db as never);
    const data = dataOf();
    expect(data).toMatchObject({
      legajo: "0001", dni: "12345678", firstName: "Juan", lastName: "Perez",
      cuil: null, birthDate: null, gender: null, nationality: null, positionId: null, costCenterId: null, status: "ACTIVO",
    });
    expect(data.address).toBeUndefined();
    expect(data.companies).toBeUndefined();
    expect(data.hourConcepts).toBeUndefined();
    expect(data.laborMovements).toBeUndefined();
  });

  it("un domicilio con todos los campos vacíos no crea EmployeeAddress; con algún dato real, sí", async () => {
    const minimal = { legajo: "0001", dni: "12345678", firstName: "Juan", lastName: "Perez" };
    await employeesRepository.create(createEmployeeSchema.parse({ ...minimal, address: { province: null, street: "", streetNumber: null, latitude: null } }), null, db as never);
    expect(dataOf().address).toBeUndefined();

    await employeesRepository.create(createEmployeeSchema.parse({ ...minimal, address: { city: "Luján", street: null } }), null, db as never);
    expect(dataOf().address).toEqual({ create: { city: "Luján", street: null } });
  });

  it("con fecha de alta: mantiene el movimiento ALTA inicial y el estado que resulta de él", async () => {
    await employeesRepository.create(
      createEmployeeSchema.parse({ legajo: "0002", dni: "22345678", firstName: "Ana", lastName: "Gómez", initialLaborMovement: { type: "ALTA", effectiveFrom: "2026-01-05", reason: "Reingreso" } }),
      "u1",
      db as never,
    );
    const data = dataOf();
    expect(data.status).toBe(EmployeeStatus.ACTIVO);
    expect(data.laborMovements).toEqual({
      createMany: { data: [{ type: "ALTA", effectiveFrom: new Date("2026-01-05"), reason: "Reingreso", observation: null, createdByUserId: "u1" }] },
    });
  });
});
