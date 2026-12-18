import { AppError } from "../../shared/errors/AppError";
import { lockAutomaticBreakdowns } from "./automaticHourConceptBreakdowns.repository";
import { conceptEditRevision, conceptEditSelect } from "./manualBreakdownRevision";
import { ApprovalStatus, EmployeeStatus, Prisma, type LaborMovementType } from "@prisma/client";
import { employeeStructureWhere, workLocationNotEndedWhere, workLocationOnDateWhere } from "../../shared/prisma/employeeStructureWhere";
import { prisma, type PrismaTransactionClient } from "../../shared/prisma/client";
import { assertClosurePeriodsWritable } from "../../shared/monthlyClosure/closurePeriodGuard";
import { resolveOrderBy, type SortOrderByMap } from "../../shared/validation/listSort";
import { argentinaCalendarDate, calendarDateKey, nextCalendarDateKey, periodCalendarBounds, todayArgentinaDateKey } from "../../shared/datetime/argentinaTime";
import { lockEmployeeDays } from "../employee-day-offs/employeeDayLock";
import { contemplatedShiftIds, contemplatedShiftIdsByDate, recordManualCorrection } from "../time-entries/manualHoursCorrections";
import { employeeReferenceSelect } from "../../shared/audit/employeeReference";
import { withoutEffectiveTimeResponsibleWhere } from "./employeeAccess";
import type {
  CreateEmployeeDocumentInput,
  CreateEmployeeInput,
  CreateEmployeeBlockHistoryInput,
  CreateLaborMovementInput,
  CreateEmployeeFieldHistoryInput,
  EmployeeAssignmentInput,
  EmployeeTimeGridQuery,
  ListEmployeeHistoryQuery,
  ListEmployeeOrgChartQuery,
  ListEmployeeOptionsQuery,
  ListEmployeesQuery,
  UpdateEmployeeContactInput,
  UpdateEmployeeInput,
  UpsertEmployeeAddressInput,
  UpsertEmployeeTransportInput,
} from "./employees.schemas";
import type { employeeListSortKeys } from "./employees.schemas";
import { breakdownPrecedenceSelect, countedBreakdownStatusWhere, isDayOffExcludedBreakdown, prismaBreakdownPrecedenceView, resolveEffectiveBreakdowns, toAccountingBreakdown } from "../time-entries/workedTimeAccounting";
import { loadDayOffAccounting } from "../employee-day-offs/employeeDayOffAccounting";
import { noveltyOverlapsRangeWhere } from "../novelties/novelties.dateRange";

const employeeOptionSelect = {
  id: true,
  legajo: true,
  legajoFinnegans: true,
  cuil: true,
  dni: true,
  firstName: true,
  lastName: true,
  status: true,
} satisfies Prisma.EmployeeSelect;

// Etapa 14C.1: recortado a exactamente lo que el listado necesita — ver
// docs/decisions/EMPLOYEE_PERFORMANCE_14C1.md §1.5-1.6. La pantalla de
// Legajos (`EmployeesPage.tsx`) sólo renderiza Legajo/CUIL/Apellido/Nombre/
// Centro de costo/Estado/Acción (contrato explícito en
// docs/PROJECT_CONTEXT.md → "Legajos / Personas"), confirmado por lectura
// completa del componente antes de recortar este select. `sector`/`position`/
// `companies` no se muestran en ningún lado del listado y se sacaron (cada
// uno era una relación extra, un round-trip extra hacia la base). `dni`/
// `birthDate`/`gender`/`civilStatus`/`nationality`/`createdAt`/`updatedAt`
// tampoco se usan acá — son escalares del mismo query, su remoción no ahorra
// round-trips pero sí reduce payload. `costCenter` se mantiene (se muestra en
// la tabla) y `laborMovements` (take:5) también se mantiene a propósito: el
// Estado de la tabla se calcula desde movimientos laborales
// (`mapEmployeeFromApi`, regla de negocio explícita en
// docs/PROJECT_CONTEXT.md: "Employee status is calculated from labor
// movements") — sacarlo haría que el listado mostrara la columna cruda
// `Employee.status` en vez del valor calculado.
const employeeListSelect = {
  id: true,
  legajo: true,
  legajoFinnegans: true,
  cuil: true,
  firstName: true,
  lastName: true,
  status: true,
  costCenter: { select: { id: true, name: true, code: true } },
  // A7: puesto (con cantidad de alcances, para marcar "pendiente de recarga")
  // y zonas vigentes. Dos relaciones batch por página, no por fila.
  position: { select: { id: true, name: true, _count: { select: { orgScopes: true } } } },
  laborMovements: {
    select: {
      id: true,
      employeeId: true,
      type: true,
      effectiveFrom: true,
      reason: true,
      observation: true,
      createdAt: true,
      createdByUserId: true,
      createdBy: { select: { id: true, name: true } },
    },
    orderBy: { effectiveFrom: "desc" as const },
    take: 5,
  },
} satisfies Prisma.EmployeeSelect;

// Etapa 6L.1: única fuente de verdad para el shape de EmployeeHourConcept que
// se expone al frontend. Antes de esta etapa, employeeOverviewSelect definía
// su propio `hourConcepts: { select: { hourConcept: { select: { id, code,
// name } } } }` sin loadMode/systemRole ni el where de asignabilidad — como
// mapEmployeeFromApi filtra por `Boolean(hourConcept.loadMode)`, la pantalla
// de Legajo (que lee por /overview-details, no por /employees/:id) mostraba
// SIEMPRE cero conceptos adicionales asignados, sin importar lo que hubiera
// en la tabla. Cualquier select de Employee que necesite reflejar
// habilitaciones debe reusar este fragmento en vez de redeclarar el suyo.
const assignableHourConceptsSelect = {
  where: {
    hourConcept: { systemRole: null, status: "ACTIVO", loadMode: { not: null } },
  },
  select: {
    hourConceptId: true,
    hourConcept: {
      select: { id: true, code: true, name: true, kind: true, loadMode: true, status: true, systemRole: true },
    },
  },
} satisfies Prisma.Employee$hourConceptsArgs;

const employeeDetailSelect = {
  id: true,
  legajo: true,
  legajoFinnegans: true,
  cuil: true,
  dni: true,
  firstName: true,
  lastName: true,
  birthDate: true,
  gender: true,
  civilStatus: true,
  nationality: true,
  email: true,
  phone: true,
  mobile: true,
  emergencyContact: true,
  emergencyRelation: true,
  emergencyPhone: true,
  status: true,
  healthInsurance: true,
  agreement: true,
  receiptCategory: true,
  internalCategory: true,
  createdAt: true,
  updatedAt: true,
  createdByUserId: true,
  address: true,
  transport: true,
  costCenter: { select: { id: true, name: true, code: true } },
  position: {
    select: {
      id: true,
      code: true,
      name: true,
      status: true,
      mission: true,
      description: true,
      lastUpdatedAt: true,
      responsibilities: true,
      internalRelations: true,
      externalRelations: true,
      competencies: true,
      workConditions: true,
      performanceIndicators: true,
      evaluationCriteria: true,
      sectorId: true,
      createdAt: true,
      updatedAt: true,
      // Cadena real (sectorId -> area -> establishment -> businessUnit), unica
      // fuente de verdad para getPositionValidation desde el saneamiento de
      // Puestos (2026-08-18).
      sector: {
        select: {
          id: true,
          name: true,
          area: {
            select: {
              id: true,
              name: true,
              establishment: {
                select: {
                  id: true,
                  name: true,
                  businessUnit: { select: { id: true, name: true } },
                },
              },
            },
          },
        },
      },
      salaryCategories: {
        select: { salaryCategory: { select: { id: true, name: true, order: true } } },
      },
    },
  },
  companies: {
    select: {
      isPrimary: true,
      company: { select: { id: true, name: true, code: true } },
    },
  },
  // Historial laboral completo, sin `take`: el estado laboral vigente
  // (resolveLaborStatus / LaborMovementPanel) se calcula sobre esta lista y la
  // pestaña la presenta como historial completo — un tope de 50 cortaba en
  // silencio los movimientos más antiguos. Acotado por empleado (altas, bajas
  // y cambios de su propia trayectoria), no crece con headcount.
  laborMovements: {
    include: { createdBy: { select: { id: true, name: true } } },
    orderBy: { effectiveFrom: "desc" as const },
  },
  assignments: { take: 100, include: { user: { select: { id: true, name: true, employeeId: true } } } },
  hourConcepts: assignableHourConceptsSelect,
  novelties: { include: { noveltyType: true }, orderBy: { fromDate: "desc" as const }, take: 20 },
  documents: { include: { category: true }, orderBy: { createdAt: "desc" as const }, take: 20 },
} satisfies Prisma.EmployeeSelect;

// Snapshot mínimo pero completo para auditar PATCH /employees/:id.
// Incluye todo lo que updateEmployeeSchema puede modificar y evita cargar
// colecciones ajenas a este guardado (documentos, novedades, movimientos,
// asignaciones y conceptos horarios).
const employeeUpdateAuditSelect = {
  id: true,
  legajo: true,
  legajoFinnegans: true,
  cuil: true,
  dni: true,
  firstName: true,
  lastName: true,
  birthDate: true,
  gender: true,
  civilStatus: true,
  nationality: true,
  email: true,
  phone: true,
  mobile: true,
  emergencyContact: true,
  emergencyRelation: true,
  emergencyPhone: true,
  status: true,
  positionId: true,
  costCenterId: true,
  healthInsurance: true,
  agreement: true,
  receiptCategory: true,
  internalCategory: true,
  address: true,
  companies: {
    select: {
      companyId: true,
      isPrimary: true,
    },
  },
} satisfies Prisma.EmployeeSelect;

const employeeUpdateWriteSelect = {
  id: true,
  legajo: true,
  legajoFinnegans: true,
  cuil: true,
  dni: true,
  firstName: true,
  lastName: true,
  birthDate: true,
  gender: true,
  civilStatus: true,
  nationality: true,
  email: true,
  phone: true,
  mobile: true,
  emergencyContact: true,
  emergencyRelation: true,
  emergencyPhone: true,
  status: true,
  positionId: true,
  costCenterId: true,
  healthInsurance: true,
  agreement: true,
  receiptCategory: true,
  internalCategory: true,
} satisfies Prisma.EmployeeSelect;

const employeeOverviewCoreSelect = {
  id: true,
  legajo: true,
  legajoFinnegans: true,
  cuil: true,
  dni: true,
  firstName: true,
  lastName: true,
  birthDate: true,
  gender: true,
  civilStatus: true,
  nationality: true,
  email: true,
  phone: true,
  mobile: true,
  emergencyContact: true,
  emergencyRelation: true,
  emergencyPhone: true,
  status: true,
  healthInsurance: true,
  agreement: true,
  receiptCategory: true,
  internalCategory: true,
  createdAt: true,
  updatedAt: true,
  createdByUserId: true,
} satisfies Prisma.EmployeeSelect;

// Etapa 14C.2 (ampliada): mismo split ya probado en `employeeOverviewCoreSelect`
// / `findOverviewDetailsById` (14C.1), aplicado ahora al detalle completo del
// Legajo. `employeeDetailSelect` (arriba) queda como el único select "todo
// anidado" — se sigue usando SOLO en `create()`, donde esas relaciones se
// están creando en la misma llamada (partirlo ahí no evita ningún round-trip,
// las filas no existen todavía). Los otros 7 call sites de `employeeDetailSelect`
// (findById, updateContact, upsertAddress, upsertTransport, replaceAssignments,
// replaceHourConcepts, createLaborMovement, createDocument) leían/escribían y
// releían con esas mismas ~9 relaciones anidadas — sin `relationJoins`, Prisma
// las resuelve como round-trips separados y SERIALIZADOS. Este core (escalares
// + relaciones to-one, igual que employeeDetailSelect en esa parte) más
// `attachEmployeeDetailRelations` (6 `findMany` en paralelo real vía
// Promise.all) devuelven EXACTAMENTE el mismo shape, sólo más rápido.
const employeeDetailCoreSelect = {
  ...employeeOverviewCoreSelect,
  address: true,
  transport: true,
  costCenter: { select: { id: true, name: true, code: true } },
  position: {
    select: {
      id: true,
      code: true,
      name: true,
      status: true,
      mission: true,
      description: true,
      lastUpdatedAt: true,
      responsibilities: true,
      internalRelations: true,
      externalRelations: true,
      competencies: true,
      workConditions: true,
      performanceIndicators: true,
      evaluationCriteria: true,
      sectorId: true,
      createdAt: true,
      updatedAt: true,
      sector: {
        select: {
          id: true,
          name: true,
          area: {
            select: {
              id: true,
              name: true,
              establishment: {
                select: {
                  id: true,
                  name: true,
                  businessUnit: { select: { id: true, name: true } },
                },
              },
            },
          },
        },
      },
      salaryCategories: {
        select: { salaryCategory: { select: { id: true, name: true, order: true } } },
      },
    },
  },
} satisfies Prisma.EmployeeSelect;

async function attachEmployeeDetailRelations(employeeId: string) {
  const [companies, laborMovements, assignments, hourConcepts, novelties, documents] = await Promise.all([
    prisma.employeeCompany.findMany({
      where: { employeeId },
      select: { isPrimary: true, company: { select: { id: true, name: true, code: true } } },
    }),
    prisma.laborMovement.findMany({
      where: { employeeId },
      include: { createdBy: { select: { id: true, name: true } } },
      orderBy: { effectiveFrom: "desc" },
    }),
    prisma.employeeAssignment.findMany({
      where: { employeeId },
      take: 100,
      include: { user: { select: { id: true, name: true, employeeId: true } } },
    }),
    prisma.employeeHourConcept.findMany({
      where: { employeeId, ...assignableHourConceptsSelect.where },
      select: assignableHourConceptsSelect.select,
    }),
    prisma.novelty.findMany({
      where: { employeeId },
      include: { noveltyType: true },
      orderBy: { fromDate: "desc" },
      take: 20,
    }),
    prisma.employeeDocument.findMany({
      where: { employeeId },
      include: { category: true },
      orderBy: { createdAt: "desc" },
      take: 20,
    }),
  ]);
  return { companies, laborMovements, assignments, hourConcepts, novelties, documents };
}

async function findEmployeeDetailById(id: string, accessWhere: Prisma.EmployeeWhereInput = {}) {
  const core = await prisma.employee.findFirst({ where: { AND: [{ id }, accessWhere] }, select: employeeDetailCoreSelect });
  if (!core) return null;
  return { ...core, ...(await attachEmployeeDetailRelations(id)) };
}

async function findEmployeeDetailByIdOrThrow(id: string) {
  const core = await prisma.employee.findUniqueOrThrow({ where: { id }, select: employeeDetailCoreSelect });
  return { ...core, ...(await attachEmployeeDetailRelations(id)) };
}

// Etapa 14C.3: causa raíz real de los tiempos reportados en `block-history`
// (Employee.findFirst 2994-3508ms, más EmployeeDocument/LaborMovement/
// EmployeeCompany/Novelty.findMany innecesarios). `listFieldHistory`/
// `listBlockHistory`/`createFieldHistory`/`createBlockHistory`
// (`employees.service.ts`) sólo necesitan confirmar que el legajo existe y
// está dentro del alcance del usuario — antes usaban `employeesService.getById`,
// que trae el detalle COMPLETO (`findEmployeeDetailById`: núcleo con cadena
// sector/position de 4 niveles + 6 `findMany` de relaciones) y descartaba el
// resultado. Este check no trae ninguna relación — mismo `where`
// (`AND: [{id}, accessWhere]`) que `findEmployeeDetailById`, mismo criterio de
// acceso, sin pagar ninguno de esos 7 round-trips extra.
async function existsWithAccess(id: string, accessWhere: Prisma.EmployeeWhereInput = {}) {
  const row = await prisma.employee.findFirst({ where: { AND: [{ id }, accessWhere] }, select: { id: true } });
  return Boolean(row);
}

// Etapa 14D.2: mismo diagnóstico que el de `existsWithAccess` en 14C.3,
// aplicado a `GET /employees/:id/position-validation` (12825ms máx/9978ms
// promedio medidos en el journey de 14D.1 — el endpoint más lento detectado
// hasta ahora en Legajos). `getPositionValidation` (`employees.service.ts`)
// usaba `employeesService.getById` → `findEmployeeDetailById` (núcleo con
// cadena sector/position de 4 niveles + 6 `findMany` de companies/
// laborMovements/assignments/hourConcepts/novelties/documents) para leer
// apenas 3 cosas: `internalCategory` (escalar), `sector` (cadena hasta
// businessUnit) y `position` (su propia cadena de sector + salaryCategories).
// Confirmado leyendo `getPositionValidation` completo — NINGÚN otro campo del
// legajo se usa ahí. Este select no trae ninguna de las 6 relaciones batch (0
// round-trips extra) y ni siquiera pide `address`/`transport`/`costCenter`
// (que sí necesita `employeeDetailCoreSelect`, pero acá no hacen falta) —
// más liviano incluso que el núcleo genérico de detalle.
// M2 (A8 §12): el legajo ya no tiene sector y los puestos sin alcance del
// modelo anterior salen del catálogo activo en la limpieza: la validación
// compara sólo la categoría contra el rango del puesto.
const positionValidationPositionSelect = {
  // A6: un puesto sin alcance A5 queda pendiente de recarga.
  _count: { select: { orgScopes: true } },
  salaryCategories: {
    select: { salaryCategory: { select: { id: true, name: true, order: true } } },
  },
} satisfies Prisma.PositionSelect;

const employeePositionValidationSelect = {
  internalCategory: true,
  position: { select: positionValidationPositionSelect },
} satisfies Prisma.EmployeeSelect;

// Etapa 14D.2.1: cuando el frontend ya conoce el `positionId` (siempre lo
// conoce — viene de `overview-details`, ya cargado antes de que esta
// pestaña se monte), la cadena del empleado y la del puesto son 2 lecturas
// genuinamente independientes que se pueden resolver en `Promise.all` en
// vez de en un único `findFirst` con las 2 cadenas anidadas (que, sin
// `previewFeatures=["relationJoins"]`, Prisma resuelve como round-trips en
// serie — mismo diagnóstico ya documentado para `overview-details` en
// 14C.1). Nunca se confía ciegamente en el `positionId` del cliente: si no
// coincide con el `positionId` real del empleado (leído en la misma
// consulta), se vuelve a pedir el puesto correcto — un round-trip extra
// sólo en ese caso borde, nunca un resultado incorrecto.
// Etapa 14D.7: `relationLoadStrategy: "join"` en las 3 llamadas de esta
// función — mismas 3 queries medidas y aprobadas en 14D.6 (mejora ~83-84%,
// shape idéntico, `where`/`select`/`accessWhere` sin cambios). Ver
// docs/decisions/PRISMA_RELATION_JOINS_LIMITED_ROLLOUT_14D7.md.
async function findPositionValidationByIdParallel(
  id: string,
  accessWhere: Prisma.EmployeeWhereInput,
  hintedPositionId: string,
) {
  const [employeeCore, hintedPosition] = await Promise.all([
    prisma.employee.findFirst({
      where: { AND: [{ id }, accessWhere] },
      select: { internalCategory: true, positionId: true },
      relationLoadStrategy: "join",
    }),
    prisma.position.findUnique({
      where: { id: hintedPositionId },
      select: positionValidationPositionSelect,
      relationLoadStrategy: "join",
    }),
  ]);
  if (!employeeCore) return null;
  const position =
    employeeCore.positionId === hintedPositionId
      ? hintedPosition
      : employeeCore.positionId
        ? await prisma.position.findUnique({ where: { id: employeeCore.positionId }, select: positionValidationPositionSelect, relationLoadStrategy: "join" })
        : null;
  return { internalCategory: employeeCore.internalCategory, position };
}

function findPositionValidationById(id: string, accessWhere: Prisma.EmployeeWhereInput = {}, positionId?: string) {
  if (positionId) {
    return findPositionValidationByIdParallel(id, accessWhere, positionId);
  }
  return prisma.employee.findFirst({ where: { AND: [{ id }, accessWhere] }, select: employeePositionValidationSelect });
}

// Etapa 14C.1: antes, `findOverviewDetailsById` pedía esto MÁS `companies`/
// `laborMovements`/`assignments`/`hourConcepts` en un único `findFirst`
// anidado (~10 relaciones/niveles distintos, cada uno un round-trip propio
// sin `relationJoins` — ver docs/decisions/EMPLOYEE_PERFORMANCE_14C1.md
// §1.9-1.15). Ese select gigante quedó reemplazado por este (sólo escalares +
// relaciones to-one, ya el máximo que puede resolverse en un solo
// `findFirst`) más 4 `findMany` independientes ejecutados en paralelo — ver
// `findOverviewDetailsById` más abajo. El shape final que recibe el
// frontend es idéntico al de antes (mismo merge de campos), sólo cambió
// cómo se arma.
// Etapa 14D.3: dos recortes sobre el shape ya optimizado en 14C.1.
// 1) `position: true` traía el registro COMPLETO de Position (mission,
//    responsibilities, competencies, workConditions, performanceIndicators,
//    evaluationCriteria, etc. — varios campos de texto/JSON potencialmente
//    grandes) para que el frontend sólo use `.id`/`.name`
//    (`mapEmployeeFromApi`, `employeeApiService.ts` — confirmado leyendo el
//    mapper completo, ningún otro campo de Position se lee de acá). Recortado
//    a esos 2 escalares — menos payload, sin ningún cambio de shape para lo
//    que el frontend sí consume.
// 2) M2 retiró el sector anterior del legajo: este núcleo ya no lo pide ni
//    lanza la consulta paralela de su cadena.
const employeeOverviewDetailsCoreSelect = {
  ...employeeOverviewCoreSelect,
  address: true,
  transport: true,
  costCenter: { select: { id: true, name: true, code: true } },
  position: { select: { id: true, name: true } },
} satisfies Prisma.EmployeeSelect;

// Concepto tal como lo muestra la grilla por legajo: workTreatment decide si
// la fila es "Dentro de la jornada" o "Horas adicionales"
// (docs/decisions/WORKED_TIME_ACCOUNTING_MODEL.md).
const timeGridConceptSelect = {
  id: true,
  code: true,
  name: true,
  kind: true,
  loadMode: true,
  status: true,
  systemRole: true,
  workTreatment: true,
} satisfies Prisma.HourConceptSelect;

const timeGridEmployeeSelect = {
  id: true,
  legajo: true,
  legajoFinnegans: true,
  cuil: true,
  dni: true,
  firstName: true,
  lastName: true,
  status: true,
  costCenter: { select: { id: true, name: true, code: true } },
  position: { select: { id: true, name: true, code: true } },
  companies: {
    select: {
      isPrimary: true,
      company: { select: { id: true, name: true, code: true } },
    },
  },
  hourConcepts: {
    where: { hourConcept: { systemRole: null, status: "ACTIVO", loadMode: { not: null } } },
    select: { hourConcept: { select: timeGridConceptSelect } },
  },
} satisfies Prisma.EmployeeSelect;

const timeGridCoreEmployeeSelect = {
  id: true,
  legajo: true,
  legajoFinnegans: true,
  cuil: true,
  dni: true,
  firstName: true,
  lastName: true,
  status: true,
  hourConcepts: {
    where: { hourConcept: { systemRole: null, status: "ACTIVO", loadMode: { not: null } } },
    select: { hourConcept: { select: timeGridConceptSelect } },
  },
} satisfies Prisma.EmployeeSelect;

const timeGridTimeEntryInclude = {
  employee: { select: { id: true, legajo: true, cuil: true, firstName: true, lastName: true, status: true } },
  hourConcept: { select: timeGridConceptSelect },
  // Etapa 11B: nombre de la/las regla(s) ganadora(s) de Hora Especial para el
  // detalle por legajo — mismo patrón ya usado en findPeriodEmployees (11A) y
  // findForExport (8F). `include` (no `select`) ya trae appliedMultiplier por
  // default (es un escalar de TimeEntry), sólo falta esta relación anidada.
  timeSegment: {
    select: {
      specialHourRuleApplications: {
        where: { isWinner: true },
        select: { wasConflicting: true, doubleHourRule: { select: { name: true } } },
      },
    },
  },
} satisfies Prisma.TimeEntryInclude;

const timeGridNoveltyInclude = {
  employee: { select: { id: true, legajo: true, firstName: true, lastName: true } },
  noveltyType: {
    select: {
      id: true,
      code: true,
      name: true,
      exportsToFinnegans: true,
      allowsHours: true,
      timeEntryBehavior: true,
      allowsDateRange: true,
      finnegansRequiresValidity: true,
      finnegansCode: true,
      finnegansName: true,
    },
  },
  targetHourConcept: { select: { id: true, name: true } },
  documents: { select: { fileName: true }, orderBy: { createdAt: "desc" as const }, take: 1 },
} satisfies Prisma.NoveltyInclude;

function periodRange(period: string) {
  const year = Number(period.slice(0, 4));
  const month = Number(period.slice(5, 7));
  return {
    start: new Date(Date.UTC(year, month - 1, 1)),
    end: new Date(Date.UTC(year, month, 1)),
  };
}

type TimeGridCatalogs = {
  noveltyTypes: Awaited<ReturnType<typeof prisma.noveltyType.findMany>>;
  hourConcepts: Awaited<ReturnType<typeof prisma.hourConcept.findMany>>;
};
let timeGridCatalogCache: { data: TimeGridCatalogs; expiresAt: number } | null = null;
const TIME_GRID_CATALOG_CACHE_MS = 120_000;

// Lo llama hourConcepts.controller al editar/eliminar un concepto: el
// catálogo embebido lleva workTreatment y no debe sobrevivir a un cambio.
export function invalidateTimeGridCatalogCache() {
  timeGridCatalogCache = null;
}

async function getTimeGridCatalogs() {
  if (timeGridCatalogCache && Date.now() < timeGridCatalogCache.expiresAt) return timeGridCatalogCache.data;
  const [noveltyTypes, hourConcepts] = await Promise.all([
    prisma.noveltyType.findMany({
      where: { status: "ACTIVO" },
      orderBy: [{ status: "asc" }, { name: "asc" }],
      take: 500,
    }),
    prisma.hourConcept.findMany({
      where: { status: "ACTIVO" },
      orderBy: [{ kind: "asc" }, { name: "asc" }],
      take: 100,
    }),
  ]);
  const data = { noveltyTypes, hourConcepts };
  timeGridCatalogCache = { data, expiresAt: Date.now() + TIME_GRID_CATALOG_CACHE_MS };
  return data;
}

const employeeLaborAuditSelect = {
  id: true,
  legajo: true,
  status: true,
  laborMovements: {
    select: {
      id: true,
      type: true,
      effectiveFrom: true,
      reason: true,
      observation: true,
    },
    orderBy: { effectiveFrom: "desc" as const },
    take: 20,
  },
} satisfies Prisma.EmployeeSelect;

const employeeOrgChartSelect = {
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
  // A7: contexto organizacional del puesto (sólo consulta; la relación del
  // organigrama sigue siendo el encargado directo).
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
  // A7: el responsable puede estar asignado sólo por usuario (userId); se
  // expone únicamente su nombre visible, nunca email ni otros datos.
  assignments: { select: { type: true, personName: true, user: { select: { id: true, name: true, employeeId: true } } } },
} satisfies Prisma.EmployeeSelect;

// A7: contexto de ubicación de listado/organigrama: ubicaciones vigentes hoy
// y cantidad de vigentes o futuras (mismo criterio de "pendiente de recarga"
// que el filtro, ver shared/prisma/employeeStructureWhere.ts).
function workLocationContextSelect(todayKey: string) {
  return {
    workLocations: currentWorkLocationsSelect(todayKey),
    _count: { select: { workLocations: { where: workLocationNotEndedWhere(todayKey) } } },
  } satisfies Prisma.EmployeeSelect;
}

// A7: ubicaciones vigentes a un día calendario (por defecto hoy, Argentina).
function currentWorkLocationsSelect(dateKey: string) {
  return {
    where: workLocationOnDateWhere(dateKey),
    select: {
      zone: { select: { id: true, name: true, province: { select: { id: true, name: true } } } },
      establishments: {
        select: {
          coverage: true,
          establishment: { select: { id: true, name: true } },
          units: { select: { unit: { select: { id: true, name: true } } }, orderBy: { unit: { name: "asc" as const } } },
        },
      },
    },
    orderBy: { zone: { name: "asc" as const } },
  } satisfies Prisma.Employee$workLocationsArgs;
}

export function resolveLaborStatus(
  movements: Array<{ type: "ALTA" | "BAJA"; effectiveFrom: Date }>,
  reference: Date = new Date(),
): EmployeeStatus {
  const today = argentinaCalendarDate(todayArgentinaDateKey(reference));
  const sorted = [...movements].sort((a, b) => a.effectiveFrom.getTime() - b.effectiveFrom.getTime());
  const effective = sorted.filter((movement) => movement.effectiveFrom <= today);
  const current = effective[effective.length - 1];
  const scheduledStart = sorted.find((movement) => movement.type === "ALTA" && movement.effectiveFrom > today);
  if (!current && scheduledStart) return EmployeeStatus.INACTIVO;
  return current?.type === "BAJA" ? EmployeeStatus.INACTIVO : EmployeeStatus.ACTIVO;
}

function laborStatusMovements(movements: Array<{ type: "ALTA" | "BAJA"; effectiveFrom: Date }>) {
  return movements.map((movement) => ({ effectiveFrom: movement.effectiveFrom, type: movement.type }));
}

function resolveEmployeeStatus(employee: { status: EmployeeStatus; laborMovements: Array<{ type: "ALTA" | "BAJA"; effectiveFrom: Date }> }) {
  if (!employee.laborMovements.length) return employee.status;
  return resolveLaborStatus(laborStatusMovements(employee.laborMovements));
}

const employeeListOrderBy: SortOrderByMap<(typeof employeeListSortKeys)[number], Prisma.EmployeeOrderByWithRelationInput> = {
  legajo: (order) => [{ legajo: order }],
  cuil: (order) => [{ cuil: order }],
  lastName: (order) => [{ lastName: order }, { firstName: order }],
  firstName: (order) => [{ firstName: order }, { lastName: order }],
  status: (order) => [{ status: order }, { lastName: "asc" }, { firstName: "asc" }],
};

function buildWhere(query: ListEmployeesQuery): Prisma.EmployeeWhereInput {
  const search = query.search?.trim();
  return {
    ...(query.costCenterId ? { costCenterId: query.costCenterId } : {}),
    ...(query.companyId ? { companies: { some: { companyId: query.companyId } } } : {}),
    ...(search
      ? {
          OR: [
            { legajo: { contains: search, mode: "insensitive" } },
            { legajoFinnegans: { contains: search, mode: "insensitive" } },
            { cuil: { contains: search, mode: "insensitive" } },
            { dni: { contains: search, mode: "insensitive" } },
            { firstName: { contains: search, mode: "insensitive" } },
            { lastName: { contains: search, mode: "insensitive" } },
          ],
        }
      : {}),
  };
}

function buildOrgChartWhere(query: ListEmployeeOrgChartQuery): Prisma.EmployeeWhereInput {
  const search = query.search?.trim();
  return {
    status: query.status,
    ...(query.costCenterId ? { costCenterId: query.costCenterId } : {}),
    ...(query.positionId ? { positionId: query.positionId } : {}),
    ...(query.companyId ? { companies: { some: { companyId: query.companyId } } } : {}),
    ...(search
      ? {
          OR: [
            { legajo: { contains: search, mode: "insensitive" } },
            { legajoFinnegans: { contains: search, mode: "insensitive" } },
            { cuil: { contains: search, mode: "insensitive" } },
            { dni: { contains: search, mode: "insensitive" } },
            { firstName: { contains: search, mode: "insensitive" } },
            { lastName: { contains: search, mode: "insensitive" } },
            { position: { name: { contains: search, mode: "insensitive" } } },
          ],
        }
      : {}),
  };
}

function buildOptionsWhere(query: ListEmployeeOptionsQuery): Prisma.EmployeeWhereInput {
  const search = query.search?.trim();
  return {
    ...(query.status ? { status: query.status } : {}),
    ...(query.companyId ? { companies: { some: { companyId: query.companyId } } } : {}),
    ...(search
      ? {
          OR: [
            { legajo: { contains: search, mode: "insensitive" } },
            { legajoFinnegans: { contains: search, mode: "insensitive" } },
            { cuil: { contains: search, mode: "insensitive" } },
            { dni: { contains: search, mode: "insensitive" } },
            { firstName: { contains: search, mode: "insensitive" } },
            { lastName: { contains: search, mode: "insensitive" } },
          ],
        }
      : {}),
  };
}

function createEmployeeData(input: CreateEmployeeInput) {
  return {
    legajo: input.legajo,
    legajoFinnegans: input.legajoFinnegans || null,
    cuil: input.cuil || null,
    dni: input.dni,
    firstName: input.firstName,
    lastName: input.lastName,
    birthDate: input.birthDate || null,
    gender: input.gender || null,
    civilStatus: input.civilStatus || null,
    nationality: input.nationality || null,
    email: input.email || null,
    phone: input.phone || null,
    mobile: input.mobile || null,
    emergencyContact: input.emergencyContact || null,
    emergencyRelation: input.emergencyRelation || null,
    emergencyPhone: input.emergencyPhone || null,
    status: input.status,
    positionId: input.positionId || null,
    costCenterId: input.costCenterId || null,
    healthInsurance: input.healthInsurance || null,
    agreement: input.agreement || null,
    receiptCategory: input.receiptCategory || null,
    internalCategory: input.internalCategory || null,
  };
}

function updateEmployeeData(input: UpdateEmployeeInput) {
  return {
    ...(input.legajo !== undefined ? { legajo: input.legajo } : {}),
    ...(input.legajoFinnegans !== undefined ? { legajoFinnegans: input.legajoFinnegans || null } : {}),
    ...(input.cuil !== undefined ? { cuil: input.cuil || null } : {}),
    ...(input.dni !== undefined ? { dni: input.dni } : {}),
    ...(input.firstName !== undefined ? { firstName: input.firstName } : {}),
    ...(input.lastName !== undefined ? { lastName: input.lastName } : {}),
    ...(input.birthDate !== undefined ? { birthDate: input.birthDate || null } : {}),
    ...(input.gender !== undefined ? { gender: input.gender || null } : {}),
    ...(input.civilStatus !== undefined ? { civilStatus: input.civilStatus || null } : {}),
    ...(input.nationality !== undefined ? { nationality: input.nationality || null } : {}),
    ...(input.email !== undefined ? { email: input.email || null } : {}),
    ...(input.phone !== undefined ? { phone: input.phone || null } : {}),
    ...(input.mobile !== undefined ? { mobile: input.mobile || null } : {}),
    ...(input.emergencyContact !== undefined ? { emergencyContact: input.emergencyContact || null } : {}),
    ...(input.emergencyRelation !== undefined ? { emergencyRelation: input.emergencyRelation || null } : {}),
    ...(input.emergencyPhone !== undefined ? { emergencyPhone: input.emergencyPhone || null } : {}),
    ...(input.status !== undefined ? { status: input.status } : {}),
    ...(input.positionId !== undefined ? { positionId: input.positionId || null } : {}),
    ...(input.costCenterId !== undefined ? { costCenterId: input.costCenterId || null } : {}),
    ...(input.healthInsurance !== undefined ? { healthInsurance: input.healthInsurance || null } : {}),
    ...(input.agreement !== undefined ? { agreement: input.agreement || null } : {}),
    ...(input.receiptCategory !== undefined ? { receiptCategory: input.receiptCategory || null } : {}),
    ...(input.internalCategory !== undefined ? { internalCategory: input.internalCategory || null } : {}),
  };
}

function hasAddressData(address: CreateEmployeeInput["address"]): address is NonNullable<CreateEmployeeInput["address"]> {
  if (!address) return false;
  return Object.values(address).some((value) => (typeof value === "string" ? value.trim() !== "" : value !== null && value !== undefined));
}

function companyLinks(companyIds: string[], primaryCompanyId?: string | null) {
  const uniqueIds = Array.from(new Set(companyIds.filter(Boolean)));
  return uniqueIds.map((companyId, index) => ({
    companyId,
    isPrimary: primaryCompanyId ? companyId === primaryCompanyId : index === 0,
  }));
}

async function fetchSyncBatch(cursor: string | undefined): Promise<Array<{ id: string; currentStatus: EmployeeStatus; nextStatus: EmployeeStatus }>> {
  const rows = await prisma.employee.findMany({
    take: 100,
    skip: cursor ? 1 : 0,
    cursor: cursor ? { id: cursor } : undefined,
    orderBy: { id: "asc" },
    select: {
      id: true,
      status: true,
      laborMovements: { select: { type: true, effectiveFrom: true }, orderBy: { effectiveFrom: "desc" }, take: 5 },
    },
  });
  return rows.map((emp) => ({
    id: emp.id,
    currentStatus: emp.status as EmployeeStatus,
    nextStatus: resolveLaborStatus(emp.laborMovements.map((m) => ({ effectiveFrom: m.effectiveFrom, type: m.type as "ALTA" | "BAJA" }))),
  }));
}

export const employeesRepository = {
  // Etapa 14C.3: `$transaction([...])` -> `Promise.all([...])`. Mismo
  // antipatrón ya corregido en `summary()` (14C.1), `audit.repository.findMany`
  // y `findOverviewDetailsById` (14C.2 ampliada) — la forma-array de
  // `$transaction` ejecuta sus queries secuencialmente sobre una única
  // conexión en vez de en paralelo. `findMany`/`count` son dos lecturas
  // independientes (listado + conteo para paginar), sin ninguna escritura
  // entre medio — no necesitan una foto transaccional consistente entre sí,
  // el mismo criterio ya aplicado a las otras 3 correcciones de este patrón.
  async findMany(query: ListEmployeesQuery, accessWhere: Prisma.EmployeeWhereInput) {
    const where = { AND: [buildWhere(query), ...employeeStructureWhere(query), accessWhere, ...(query.status ? [{ status: query.status }] : [])] };
    const skip = (query.page - 1) * query.take;
    // WHERE + ORDER BY + OFFSET/LIMIT en la misma consulta: el orden se
    // aplica sobre todo el dataset filtrado, nunca sobre la página ya cortada.
    return Promise.all([
      prisma.employee.findMany({
        where,
        select: { ...employeeListSelect, ...workLocationContextSelect(todayArgentinaDateKey()) },
        orderBy: resolveOrderBy(query, employeeListOrderBy, [{ status: "asc" }, { lastName: "asc" }, { firstName: "asc" }], { id: "asc" }),
        skip,
        take: query.take,
      }),
      prisma.employee.count({ where }),
    ]);
  },

  // Etapa 14C.1: `$transaction([...])` -> `Promise.all([...])`. Estas 3
  // queries son contadores agregados de resumen (tarjetas de Legajos), no un
  // guardado — misma categoría de dato que `dashboard.service.ts:
  // calculateMetrics` (15 queries en un único Promise.all, sin transacción,
  // ver docs/PERFORMANCE_STANDARDS.md §2.E). La forma-array de `$transaction`
  // ejecuta las queries secuencialmente dentro de la misma transacción en
  // Postgres — no en paralelo — lo que explicaba buena parte de los 1521ms
  // medidos en el journey real de 14B.3. `Promise.all` sí garantiza
  // concurrencia real. No requieren una foto transaccional consistente entre
  // sí (son 3 conteos independientes para 3 tarjetas separadas).
  async summary(accessWhere: Prisma.EmployeeWhereInput) {
    const [statusGroups, pendingTimeEmployeeGroups, missingTimeResponsible] = await Promise.all([
      prisma.employee.groupBy({
        by: ["status"],
        where: accessWhere,
        _count: { _all: true },
      }),
      prisma.timeEntry.groupBy({
        by: ["employeeId"],
        orderBy: { employeeId: "asc" },
        where: {
          employee: accessWhere,
          status: { in: [ApprovalStatus.PENDIENTE, ApprovalStatus.EN_REVISION] },
        },
      }),
      prisma.employee.count({
        // AND (no spread): la clave `assignments` pisaría el alcance N2/N3.
        where: { AND: [accessWhere, { status: EmployeeStatus.ACTIVO }, withoutEffectiveTimeResponsibleWhere()] },
      }),
    ]);
    const active = statusGroups.find((group) => group.status === EmployeeStatus.ACTIVO)?._count._all || 0;
    const total = statusGroups.reduce((sum, group) => sum + group._count._all, 0);
    const inactive = total - active;

    return {
      total,
      active,
      inactive,
      missingTimeResponsible,
      pendingTimeLoads: pendingTimeEmployeeGroups.length,
    };
  },

  // Etapa 14C.3: mismo cambio que `findMany` arriba — `$transaction([...])`
  // -> `Promise.all([...])`, misma justificación (dos lecturas independientes
  // para paginar un catálogo, sin escritura entre medio).
  findOrgChart(query: ListEmployeeOrgChartQuery, accessWhere: Prisma.EmployeeWhereInput) {
    const where = { AND: [buildOrgChartWhere(query), ...employeeStructureWhere(query), accessWhere] };
    const skip = (query.page - 1) * query.take;
    return Promise.all([
      prisma.employee.findMany({
        where,
        select: { ...employeeOrgChartSelect, ...workLocationContextSelect(todayArgentinaDateKey()) },
        orderBy: [{ internalCategory: "asc" }, { lastName: "asc" }, { firstName: "asc" }],
        skip,
        take: query.take,
      }),
      prisma.employee.count({ where }),
    ]);
  },

  async findOrgChartManagerContext(items: Array<{ id: string; assignments: Array<{ type: string; user: null | { employeeId: string | null } }> }>, accessWhere: Prisma.EmployeeWhereInput) {
    const resultIds = new Set(items.map((item) => item.id));
    const managerEmployeeIds = [...new Set(items.flatMap((item) => item.assignments
      .filter((assignment) => assignment.type === "DIRECT_MANAGER")
      .map((assignment) => assignment.user?.employeeId)
      .filter((id): id is string => Boolean(id))))].filter((id) => !resultIds.has(id));
    if (!managerEmployeeIds.length) return [];
    return prisma.employee.findMany({
      where: { AND: [{ id: { in: managerEmployeeIds } }, accessWhere] },
      select: { ...employeeOrgChartSelect, ...workLocationContextSelect(todayArgentinaDateKey()) },
      orderBy: [{ lastName: "asc" }, { firstName: "asc" }],
    });
  },

  // Etapa 14C.3: mismo cambio, misma justificación que `findMany`/`findOrgChart`.
  findOptions(query: ListEmployeeOptionsQuery, accessWhere: Prisma.EmployeeWhereInput) {
    const where = { AND: [buildOptionsWhere(query), ...employeeStructureWhere(query), accessWhere] };
    const skip = (query.page - 1) * query.take;
    return Promise.all([
      prisma.employee.findMany({
        where,
        select: employeeOptionSelect,
        orderBy: [{ status: "asc" }, { lastName: "asc" }, { firstName: "asc" }],
        skip,
        take: query.take,
      }),
      prisma.employee.count({ where }),
    ]);
  },

  findById(id: string, accessWhere: Prisma.EmployeeWhereInput = {}) {
    return findEmployeeDetailById(id, accessWhere);
  },

  existsWithAccess(id: string, accessWhere: Prisma.EmployeeWhereInput = {}) {
    return existsWithAccess(id, accessWhere);
  },

  findPositionValidationById(id: string, accessWhere: Prisma.EmployeeWhereInput = {}, positionId?: string) {
    return findPositionValidationById(id, accessWhere, positionId);
  },

  // A6: requisitos para asignar un puesto NUEVO a un legajo (activo y con
  // alcance organizacional A5).
  findPositionForAssignment(positionId: string) {
    return prisma.position.findUnique({
      where: { id: positionId },
      // A8 §12.4: `archivedAt` alimenta el rechazo de asignación a un puesto archivado.
      select: { id: true, name: true, status: true, archivedAt: true, _count: { select: { orgScopes: true } } },
    });
  },

  /**
   * Revalidación autoritativa del puesto DENTRO de la transacción del legajo.
   * `FOR SHARE` bloquea la fila del puesto hasta el commit: una inactivación,
   * un archivo o un cambio de alcance concurrentes esperan (o la transacción
   * Serializable falla por conflicto) en lugar de colarse entre la
   * comprobación y el guardado.
   */
  async findPositionForAssignmentWithin(db: PrismaTransactionClient, positionId: string) {
    await db.$queryRaw`SELECT "id" FROM "Position" WHERE "id" = ${positionId} FOR SHARE`;
    return db.position.findUnique({
      where: { id: positionId },
      select: { id: true, name: true, status: true, archivedAt: true, _count: { select: { orgScopes: true } } },
    });
  },

  /**
   * Versión AUTORITATIVA dentro de la transacción del legajo: bloquea las
   * empresas (`FOR SHARE`) antes de leer su archivo, así el `UPDATE` de
   * archivo de la limpieza espera al commit (o la transacción Serializable
   * falla) en lugar de colarse entre la comprobación y el guardado.
   */
  async findArchivedCompanyNamesWithin(db: PrismaTransactionClient, companyIds: string[]) {
    if (!companyIds.length) return [];
    await db.$queryRaw`SELECT "id" FROM "Company" WHERE "id" = ANY(${companyIds}::text[]) FOR SHARE`;
    const rows = await db.company.findMany({ where: { id: { in: companyIds }, archivedAt: { not: null } }, select: { name: true } });
    return rows.map((row) => row.name);
  },

  /** Nombres de empresas ARCHIVADAS entre los IDs dados (A8 §12.4). */
  // Eliminación controlada: el centro de costo archivado no recibe asignaciones nuevas.
  findCostCenterForAssignment(costCenterId: string, db: PrismaTransactionClient = prisma) {
    return db.costCenter.findUnique({ where: { id: costCenterId }, select: { name: true, archivedAt: true } });
  },

  findArchivedCompanyNames(companyIds: string[]) {
    if (!companyIds.length) return Promise.resolve<string[]>([]);
    return prisma.company
      .findMany({ where: { id: { in: companyIds }, archivedAt: { not: null } }, select: { name: true } })
      .then((rows) => rows.map((row) => row.name));
  },

  findUpdateAuditSnapshot(id: string, db: PrismaTransactionClient = prisma) {
    return db.employee.findUnique({ where: { id }, select: employeeUpdateAuditSelect });
  },

  /**
   * D-5 (ORG_LOCATION_REORGANIZATION.md §19): alta y edición de legajos
   * escriben la columna vigente, la historia temporal, el historial visible y
   * la auditoría en una sola transacción Serializable. Timeout amplio: son
   * ~20 consultas cortas y Neon tiene latencia alta (ver Etapa 6Q).
   */
  transaction<T>(operation: (tx: PrismaTransactionClient) => Promise<T>) {
    return prisma.$transaction(operation, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 30_000, maxWait: 10_000 });
  },

  /** Nombres de negocio para historial visible y auditoría (nunca ids técnicos). */
  async findLaborNamesWithin(db: PrismaTransactionClient, ids: { positionIds: string[]; costCenterIds: string[]; companyIds: string[] }) {
    const [positions, costCenters, companies] = await Promise.all([
      ids.positionIds.length ? db.position.findMany({ where: { id: { in: ids.positionIds } }, select: { id: true, name: true } }) : [],
      ids.costCenterIds.length ? db.costCenter.findMany({ where: { id: { in: ids.costCenterIds } }, select: { id: true, name: true } }) : [],
      ids.companyIds.length ? db.company.findMany({ where: { id: { in: ids.companyIds } }, select: { id: true, name: true } }) : [],
    ]);
    return {
      positions: new Map(positions.map((item) => [item.id, item.name])),
      costCenters: new Map(costCenters.map((item) => [item.id, item.name])),
      companies: new Map(companies.map((item) => [item.id, item.name])),
    };
  },

  createFieldHistoryWithin(db: PrismaTransactionClient, employeeId: string, entry: { field: string; fieldLabel: string; oldValue: string | null; newValue: string; effectiveFrom: string; reason: string }, createdByUserId?: string | null) {
    return db.employeeFieldHistory.create({
      data: {
        employeeId,
        section: "DATOS_LABORALES",
        field: entry.field,
        fieldLabel: entry.fieldLabel,
        oldValue: entry.oldValue,
        newValue: entry.newValue,
        effectiveFrom: argentinaCalendarDate(entry.effectiveFrom),
        reason: entry.reason,
        createdByUserId: createdByUserId || null,
      },
      select: { id: true },
    });
  },

  findAssignmentsAuditSnapshot(id: string) {
    return prisma.employee.findUniqueOrThrow({
      where: { id },
      select: {
        id: true,
        legajo: true,
        assignments: { take: 100, include: { user: { select: { id: true, name: true, employeeId: true } } } },
      },
    });
  },

  findContactAuditSnapshot(id: string) {
    return prisma.employee.findUniqueOrThrow({
      where: { id },
      select: {
        id: true,
        legajo: true,
        email: true,
        phone: true,
        mobile: true,
        emergencyContact: true,
        emergencyRelation: true,
        emergencyPhone: true,
      },
    });
  },

  findAddressAuditSnapshot(id: string) {
    return prisma.employee.findUniqueOrThrow({
      where: { id },
      select: { id: true, legajo: true, address: true },
    });
  },

  findTransportAuditSnapshot(id: string) {
    return prisma.employee.findUniqueOrThrow({
      where: { id },
      select: { id: true, legajo: true, transport: true },
    });
  },

  findHourConceptsAuditSnapshot(id: string) {
    return prisma.employee.findUniqueOrThrow({
      where: { id },
      select: {
        id: true,
        legajo: true,
        hourConcepts: { select: { hourConcept: { select: { id: true, code: true, name: true } } } },
      },
    });
  },

  findOverviewById(id: string, accessWhere: Prisma.EmployeeWhereInput = {}) {
    return prisma.employee.findFirst({ where: { AND: [{ id }, accessWhere] }, select: employeeOverviewCoreSelect });
  },

  // Etapa 14C.1: antes era un único `findFirst` con `companies`/
  // `laborMovements`/`assignments`/`hourConcepts` anidados (~10 round-trips
  // secuenciales/no garantizadamente paralelos sin relationJoins, medido en
  // 6021-6441ms en el journey real de 14B.3 — ver
  // docs/decisions/EMPLOYEE_PERFORMANCE_14C1.md). El core (escalares +
  // relaciones to-one) se resuelve primero para poder aplicar `accessWhere`
  // (control de acceso por rol) — si no existe o no es accesible, se corta
  // acá y nunca se disparan las 4 consultas hijas. Esas 4 sólo filtran por
  // `employeeId` (ya validado vía el core), en paralelo real con
  // `Promise.all` — mismo patrón ya usado en `dashboard.service.ts` y en la
  // Etapa 13F. `hourConcepts` reusa `assignableHourConceptsSelect` tal cual
  // (única fuente de verdad del where/select de habilitación, compartida con
  // `findById` — ver el comentario en su definición) para no reintroducir el
  // bug de la Etapa 6L.1. El objeto final devuelto tiene EXACTAMENTE el mismo
  // shape que antes de esta etapa — el frontend no necesita ningún cambio.
  async findOverviewDetailsById(id: string, accessWhere: Prisma.EmployeeWhereInput = {}) {
    const core = await prisma.employee.findFirst({
      where: { AND: [{ id }, accessWhere] },
      select: employeeOverviewDetailsCoreSelect,
    });
    if (!core) return null;
    const [companies, laborMovements, assignments, hourConcepts] = await Promise.all([
      prisma.employeeCompany.findMany({
        where: { employeeId: id },
        select: { isPrimary: true, company: { select: { id: true, name: true, code: true } } },
      }),
      prisma.laborMovement.findMany({
        where: { employeeId: id },
        include: { createdBy: { select: { id: true, name: true } } },
        orderBy: { effectiveFrom: "desc" },
      }),
      prisma.employeeAssignment.findMany({
        where: { employeeId: id },
        take: 100,
        include: { user: { select: { id: true, name: true, employeeId: true } } },
      }),
      prisma.employeeHourConcept.findMany({
        where: { employeeId: id, ...assignableHourConceptsSelect.where },
        select: assignableHourConceptsSelect.select,
      }),
    ]);

    return { ...core, companies, laborMovements, assignments, hourConcepts };
  },

  async findTimeGrid(id: string, query: EmployeeTimeGridQuery, accessWhere: Prisma.EmployeeWhereInput) {
    const { start, end } = periodRange(query.period);
    const calendarBounds = periodCalendarBounds(query.period);
    const [employee, entries, novelties, catalogs, observedShifts, observedPunches, normalConcept, breakdowns, contemplatedByDate] = await Promise.all([
      prisma.employee.findFirst({
        where: { AND: [{ id }, accessWhere] },
        select: query.includeDetails ? timeGridEmployeeSelect : timeGridCoreEmployeeSelect,
      }),
      prisma.timeEntry.findMany({
        where: { employeeId: id, period: query.period },
        include: timeGridTimeEntryInclude,
        orderBy: [{ date: "asc" }, { hourConcept: { name: "asc" } }],
      }),
      query.includeDetails
        ? prisma.novelty.findMany({
            where: {
              employeeId: id,
              // toDate nulo es un único día (NOVELTY_COVERAGE_ENGINE.md §6.3).
              ...noveltyOverlapsRangeWhere(start, end),
            },
            include: timeGridNoveltyInclude,
            orderBy: [{ fromDate: "asc" }, { createdAt: "desc" }],
            take: 200,
          })
        : Promise.resolve([]),
      query.includeDetails ? getTimeGridCatalogs() : Promise.resolve(null),
      prisma.workShift.count({
        where: {
          employeeId: id,
          startAt: { gte: start, lt: end },
          status: { in: ["FALTA_SALIDA", "FALTA_INGRESO", "OBSERVADO", "INVALIDO"] },
          reviewStatus: "PENDIENTE",
        },
      }),
      prisma.attendancePunch.count({
        where: {
          employeeId: id,
          timestamp: { gte: start, lt: end },
          status: { in: ["OBSERVADA", "RECHAZADA"] },
          reviewStatus: "PENDIENTE",
          startWorkShifts: { none: {} },
          endWorkShifts: { none: {} },
        },
      }),
      prisma.hourConcept.findFirst({
        where: { systemRole: "NORMAL_BASE", status: "ACTIVO" },
        select: timeGridConceptSelect,
      }),
      prisma.hourConceptBreakdown.findMany({
        where: {
          employeeId: id,
          period: query.period,
          status: countedBreakdownStatusWhere,
        },
        // El concepto viaja completo para poder mostrar también conceptos
        // con horas en el período que hoy ya no están habilitados (si no, la
        // grilla no sumaría lo mismo que el total).
        select: { ...conceptEditSelect, hourConcept: { select: timeGridConceptSelect } },
        orderBy: [{ date: "asc" }, { createdAt: "asc" }],
      }),
      contemplatedShiftIdsByDate(prisma, id, calendarDateKey(calendarBounds.start), calendarDateKey(calendarBounds.end)),
    ]);
    if (!employee) return null;

    return {
      employee,
      entries,
      novelties,
      noveltyTypes: catalogs?.noveltyTypes ?? [],
      hourConcepts: catalogs?.hourConcepts ?? [],
      normalConcept,
      breakdowns,
      contemplatedByDate,
      attendanceIssues: observedShifts + observedPunches,
    };
  },

  findEmployeeForManualBreakdown(id: string, accessWhere: Prisma.EmployeeWhereInput, db: Pick<PrismaTransactionClient, "employee"> = prisma) {
    return db.employee.findFirst({ where: { AND: [{ id }, accessWhere] }, select: { id: true, ...employeeReferenceSelect } });
  },

  findHourConceptForManualBreakdown(id: string, db: Pick<PrismaTransactionClient, "hourConcept"> = prisma) {
    return db.hourConcept.findUnique({
      where: { id },
      select: { id: true, code: true, name: true, status: true, loadMode: true, systemRole: true, workTreatment: true },
    });
  },

  // Contexto de un día para validar un desglose manual WITHIN_BASE
  // (docs/decisions/WORKED_TIME_ACCOUNTING_MODEL.md): Horas base registradas
  // (NORMAL_BASE sin RECHAZADO — incluye la base de fichada en BORRADOR) y los
  // demás conceptos dentro de la jornada de ese día. Se excluyen TODAS las
  // filas del concepto que se está guardando: la corrección MANUAL reemplaza
  // a su propia MANUAL anterior y desplaza a sus AUTOMATIC
  // (docs/decisions/MANUAL_BREAKDOWN_PRECEDENCE.md). Entre los demás conceptos
  // se aplica la misma precedencia. Al revocar, se proyecta el estado sin
  // la fila manual de ese concepto y se incluyen sus filas automáticas.
  // Con `db` = la transacción del guardado (después del lock persona+día):
  // dos guardados simultáneos validan contra el estado ya serializado.
  async findWithinBaseDayContext(employeeId: string, date: Date, replacingHourConceptId: string, db: Pick<PrismaTransactionClient, "timeEntry" | "hourConceptBreakdown"> = prisma, restoringAutomatic = false) {
    const [base, others] = await Promise.all([
      db.timeEntry.aggregate({
        where: { employeeId, date, status: { not: ApprovalStatus.RECHAZADO }, hourConcept: { systemRole: "NORMAL_BASE" } },
        _sum: { hours: true },
      }),
      db.hourConceptBreakdown.findMany({
        where: {
          employeeId,
          date,
          status: countedBreakdownStatusWhere,
          hourConcept: { workTreatment: "WITHIN_BASE" },
          ...(restoringAutomatic
            ? { NOT: { hourConceptId: replacingHourConceptId, source: "MANUAL" as const } }
            : { hourConceptId: { not: replacingHourConceptId } }),
        },
        select: { ...breakdownPrecedenceSelect, minutes: true, startAt: true, endAt: true },
      }),
    ]);
    return {
      baseMinutes: Math.round(Number(base._sum.hours ?? 0) * 60),
      withinBaseBreakdowns: resolveEffectiveBreakdowns(others, prismaBreakdownPrecedenceView).effective,
    };
  },

  // Valor efectivo hoy de persona+fecha+concepto con la misma regla que la
  // celda de la grilla (precedencia con punto de corte + francos): permite
  // rechazar un guardado hecho sobre una grilla desactualizada.
  async findConceptEditState(db: PrismaTransactionClient, employeeId: string, date: Date, hourConceptId: string, shiftIds?: string[]) {
    const dateKey = calendarDateKey(date);
    const [rows, dayOffs, currentShiftIds] = await Promise.all([
      db.hourConceptBreakdown.findMany({ where: { employeeId, date, hourConceptId, status: countedBreakdownStatusWhere }, select: conceptEditSelect }),
      loadDayOffAccounting({ employeeIds: [employeeId], from: date, to: argentinaCalendarDate(nextCalendarDateKey(dateKey)) }, db),
      shiftIds ?? contemplatedShiftIds(db, { employeeId, dateKey, now: new Date() }),
    ]);
    const minutes = resolveEffectiveBreakdowns(rows.map(toAccountingBreakdown)).effective
      .filter((breakdown) => !isDayOffExcludedBreakdown(breakdown, dayOffs))
      .reduce((sum, breakdown) => sum + breakdown.minutes, 0);
    return { minutes, revision: conceptEditRevision(rows, dayOffs, currentShiftIds) };
  },

  // Retiene la configuración con la que se valida una carga manual hasta el
  // commit: un cambio de tratamiento, modo, estado o habilitación espera, o ya
  // se ve al releer. Siempre concepto antes que habilitación.
  // Devuelve la habilitación que retuvo: la fila bloqueada ya es la lectura
  // vigente hasta el commit, no hace falta volver a consultarla.
  async lockManualBreakdownConcept(tx: PrismaTransactionClient, employeeId: string, hourConceptId: string) {
    await tx.$queryRaw`SELECT id FROM "HourConcept" WHERE id = ${hourConceptId} FOR SHARE`;
    const enabled = await tx.$queryRaw<Array<{ employeeId: string }>>`SELECT "employeeId" FROM "EmployeeHourConcept" WHERE "hourConceptId" = ${hourConceptId} AND "employeeId" = ${employeeId} FOR SHARE`;
    return { enabled: enabled.length > 0 };
  },

  async isHourConceptEnabled(employeeId: string, hourConceptId: string, db: Pick<PrismaTransactionClient, "employeeHourConcept"> = prisma) {
    return Boolean(await db.employeeHourConcept.findUnique({
      where: { employeeId_hourConceptId: { employeeId, hourConceptId } },
      select: { employeeId: true },
    }));
  },

  findMonthlyClosure(employeeId: string, period: string) {
    return prisma.monthlyTimeClosure.findUnique({
      where: { employeeId_period: { employeeId, period } },
      select: { id: true, status: true },
    });
  },

  // Corrección manual de un concepto (docs/decisions/MANUAL_BREAKDOWN_PRECEDENCE.md):
  // fija el total de persona+fecha+concepto hasta este momento y queda APROBADO
  // al guardarse (simplificación operativa: sin circuito de aprobación). Registra
  // su punto de corte: las jornadas que ese total contempla no vuelven a
  // computar; las posteriores se acumulan encima. Una corrección a 0 minutos es
  // un CERO EXPLÍCITO; volver al cálculo automático es una acción aparte
  // (`revokeManualHourConceptBreakdown`).
  // Toma el lock persona+día (el mismo de la carga de Horas base, la salida del
  // fichador y los francos) y serializa las escrituras del Motor B por período.
  saveManualHourConceptBreakdown(input: {
    employeeId: string;
    hourConceptId: string;
    date: Date;
    period: string;
    day: number;
    minutes: number;
    appliedMultiplier: number;
    observation?: string | null;
    createdByUserId?: string | null;
    approvedByUserId?: string | null;
    // Validaciones que dependen del estado del día: corren con el lock tomado
    // (y otra vez en el reintento), nunca antes de la transacción.
    validate?: (tx: PrismaTransactionClient, shiftIds: string[]) => Promise<void>;
    // Permiso y configuración vigentes del concepto: se releen y retienen
    // después de los locks del día, antes de cualquier otra validación.
    prepare?: PrepareManualBreakdown;
  }) {
    return prisma.$transaction(async (tx) => {
      await lockManualBreakdownDay(tx, input);
      const prepared = await input.prepare?.(tx);
      if (prepared?.requiresAutomaticBreakdowns) await assertAutomaticBreakdownsReady(tx, input);
      const dateKey = calendarDateKey(input.date);
      const approvedAt = new Date();
      const shiftIds = await contemplatedShiftIds(tx, { employeeId: input.employeeId, dateKey, now: approvedAt });
      await input.validate?.(tx, shiftIds);
      const where = { employeeId: input.employeeId, hourConceptId: input.hourConceptId, date: input.date, source: "MANUAL" as const };
      const status = "APROBADO";
      const existing = await tx.hourConceptBreakdown.findFirst({ where, orderBy: { createdAt: "asc" } });
      if (existing) {
        const item = await tx.hourConceptBreakdown.update({
          where: { id: existing.id },
          data: {
            minutes: input.minutes,
            appliedMultiplier: input.appliedMultiplier,
            observation: input.observation || null,
            period: input.period,
            day: input.day,
            status,
            approvedByUserId: input.approvedByUserId || null,
            approvedAt,
          },
        });
        await tx.hourConceptBreakdown.deleteMany({ where: { ...where, id: { not: existing.id } } });
        const cutoff = await recordManualCorrection(tx, { breakdownId: item.id }, { employeeId: input.employeeId, dateKey, baselineMinutes: null, now: approvedAt, shiftIds });
        return { item, before: existing, operation: "UPDATE" as const, coveredShiftIds: cutoff.coveredShiftIds };
      }
      const item = await tx.hourConceptBreakdown.create({
        data: {
          employeeId: input.employeeId,
          hourConceptId: input.hourConceptId,
          date: input.date,
          period: input.period,
          day: input.day,
          minutes: input.minutes,
          appliedMultiplier: input.appliedMultiplier,
          observation: input.observation || null,
          source: "MANUAL",
          status,
          createdByUserId: input.createdByUserId || null,
          ...(input.approvedByUserId ? { approvedByUserId: input.approvedByUserId, approvedAt } : {}),
        },
      });
      const cutoff = await recordManualCorrection(tx, { breakdownId: item.id }, { employeeId: input.employeeId, dateKey, baselineMinutes: null, now: approvedAt, shiftIds });
      return { item, before: null, operation: "CREATE" as const, coveredShiftIds: cutoff.coveredShiftIds };
    }, MANUAL_BREAKDOWN_TRANSACTION_OPTIONS);
  },

  // Restaurar el cálculo automático (MANUAL_BREAKDOWN_PRECEDENCE.md): borra la
  // corrección MANUAL de persona+fecha+concepto y, en cascada, su punto de
  // corte. Las filas AUTOMATIC (evidencia) no se tocan y vuelven a computar
  // todas, una sola vez cada una. Idempotente: sin corrección no escribe
  // nada (`removed: []`). Mismas garantías que el guardado: cierre, lock
  // persona+día y exclusión mutua con el Motor B.
  revokeManualHourConceptBreakdown(input: { employeeId: string; hourConceptId: string; date: Date; period: string; validate?: (tx: PrismaTransactionClient) => Promise<void>; prepare?: PrepareManualBreakdown }) {
    return prisma.$transaction(async (tx) => {
      await lockManualBreakdownDay(tx, input);
      const prepared = await input.prepare?.(tx);
      const where = { employeeId: input.employeeId, hourConceptId: input.hourConceptId, date: input.date, source: "MANUAL" as const };
      const removed = await tx.hourConceptBreakdown.findMany({ where, orderBy: { createdAt: "asc" } });
      if (removed.length) {
        if (prepared?.requiresAutomaticBreakdowns) await assertAutomaticBreakdownsReady(tx, input);
        await input.validate?.(tx);
        await tx.hourConceptBreakdown.deleteMany({ where: { id: { in: removed.map((row) => row.id) } } });
      }
      return { removed };
    }, MANUAL_BREAKDOWN_TRANSACTION_OPTIONS);
  },

  findLaborAuditSnapshot(id: string) {
    return prisma.employee.findUniqueOrThrow({ where: { id }, select: employeeLaborAuditSelect });
  },

  // El CUIL es opcional: sólo participa cuando viene informado. Un
  // `{ cuil: undefined }` sería un filtro vacío (coincide con todos) y un
  // `{ cuil: null }` trataría a todos los legajos sin CUIL como duplicados.
  findByUniqueFields(input: Pick<CreateEmployeeInput, "legajo" | "legajoFinnegans" | "cuil" | "dni">) {
    const uniqueFields: Prisma.EmployeeWhereInput[] = [
      { legajo: input.legajo },
      { dni: input.dni },
    ];
    if (input.cuil) uniqueFields.push({ cuil: input.cuil });
    if (input.legajoFinnegans) uniqueFields.push({ legajoFinnegans: input.legajoFinnegans });
    return prisma.employee.findFirst({
      where: { OR: uniqueFields },
      select: { id: true, legajo: true, legajoFinnegans: true, cuil: true, dni: true },
    });
  },

  findConflictingUniqueFields(id: string, input: UpdateEmployeeInput) {
    const uniqueFields: Prisma.EmployeeWhereInput[] = [];
    if (input.legajo !== undefined) uniqueFields.push({ legajo: input.legajo });
    if (input.legajoFinnegans) uniqueFields.push({ legajoFinnegans: input.legajoFinnegans });
    if (input.cuil) uniqueFields.push({ cuil: input.cuil });
    if (input.dni !== undefined) uniqueFields.push({ dni: input.dni });
    if (!uniqueFields.length) return null;
    return prisma.employee.findFirst({
      where: { id: { not: id }, OR: uniqueFields },
      select: { id: true, legajo: true, legajoFinnegans: true, cuil: true, dni: true },
    });
  },

  async syncLaborStatuses() {
    let cursor: string | undefined = undefined;
    let totalScanned = 0;
    let totalUpdated = 0;

    while (true) {
      const batch = await fetchSyncBatch(cursor);

      if (batch.length === 0) break;

      cursor = batch[batch.length - 1]!.id;
      totalScanned += batch.length;

      const changes = batch
        .filter((emp) => emp.currentStatus !== emp.nextStatus);

      for (const change of changes) {
        await prisma.employee.update({
          where: { id: change.id },
          data: { status: change.nextStatus },
        });
        totalUpdated++;
      }
    }

    return { scanned: totalScanned, updated: totalUpdated };
  },

  create(input: CreateEmployeeInput, createdByUserId?: string | null, db: PrismaTransactionClient = prisma) {
    const companies = companyLinks(input.companyIds, input.primaryCompanyId);
    const hourConceptIds = Array.from(new Set((input.hourConceptIds || []).filter(Boolean)));
    const initialMovements = input.initialLaborMovement
      ? [{
          type: input.initialLaborMovement.type,
          effectiveFrom: input.initialLaborMovement.effectiveFrom,
          reason: input.initialLaborMovement.reason,
          observation: input.initialLaborMovement.observation || null,
          createdByUserId: createdByUserId || null,
        }]
      : [];
    return db.employee.create({
      data: {
        ...createEmployeeData(input),
        ...(initialMovements.length ? { status: resolveLaborStatus(initialMovements) } : {}),
        createdByUserId: createdByUserId || null,
        ...(companies.length ? { companies: { createMany: { data: companies } } } : {}),
        // Un domicilio sin ningún dato no se crea: el alta mínima no deja una
        // fila EmployeeAddress vacía.
        ...(hasAddressData(input.address) ? { address: { create: input.address } } : {}),
        ...(hourConceptIds.length
          ? { hourConcepts: { createMany: { data: hourConceptIds.map((hourConceptId) => ({ hourConceptId })) } } }
          : {}),
        ...(initialMovements.length ? { laborMovements: { createMany: { data: initialMovements } } } : {}),
      },
      select: employeeDetailSelect,
    });
  },

  update(id: string, input: UpdateEmployeeInput, db: PrismaTransactionClient = prisma) {
    const shouldReplaceCompanies = input.companyIds !== undefined || input.primaryCompanyId !== undefined;
    const companies = companyLinks(input.companyIds || [], input.primaryCompanyId);

    return db.employee.update({
      where: { id },
      data: {
        ...updateEmployeeData(input),
        ...(shouldReplaceCompanies
          ? {
              companies: {
                deleteMany: {},
                ...(companies.length ? { createMany: { data: companies } } : {}),
              },
            }
          : {}),
        ...(input.address
          ? {
              address: {
                upsert: {
                  create: input.address,
                  update: input.address,
                },
              },
            }
          : {}),
      },
      // La respuesta confirma los escalares escritos. Domicilio y empresas ya
      // están disponibles en el snapshot previo y el payload validado, por lo
      // que no hace falta volver a consultarlos para construir la auditoría.
      select: employeeUpdateWriteSelect,
    });
  },

  async updateContact(employeeId: string, input: UpdateEmployeeContactInput) {
    await prisma.employee.update({
      where: { id: employeeId },
      data: {
        ...(input.email !== undefined ? { email: input.email || null } : {}),
        ...(input.phone !== undefined ? { phone: input.phone || null } : {}),
        ...(input.mobile !== undefined ? { mobile: input.mobile || null } : {}),
        ...(input.emergencyContact !== undefined ? { emergencyContact: input.emergencyContact || null } : {}),
        ...(input.emergencyRelation !== undefined ? { emergencyRelation: input.emergencyRelation || null } : {}),
        ...(input.emergencyPhone !== undefined ? { emergencyPhone: input.emergencyPhone || null } : {}),
      },
      select: { id: true },
    });
    return findEmployeeDetailByIdOrThrow(employeeId);
  },

  async upsertAddress(employeeId: string, input: UpsertEmployeeAddressInput) {
    await prisma.employee.update({
      where: { id: employeeId },
      data: {
        address: {
          upsert: {
            create: input,
            update: input,
          },
        },
      },
      select: { id: true },
    });
    return findEmployeeDetailByIdOrThrow(employeeId);
  },

  async upsertTransport(employeeId: string, input: UpsertEmployeeTransportInput) {
    await prisma.employee.update({
      where: { id: employeeId },
      data: {
        transport: {
          upsert: {
            create: input,
            update: input,
          },
        },
      },
      select: { id: true },
    });
    return findEmployeeDetailByIdOrThrow(employeeId);
  },

  /** Subconjunto de `userIds` que hoy son Nivel 2 ACTIVO (únicos responsables de carga válidos). */
  async findActiveSupervisionUserIds(userIds: string[]) {
    if (!userIds.length) return new Set<string>();
    const users = await prisma.user.findMany({
      where: { id: { in: userIds }, role: "NIVEL_2_SUPERVISION", status: "ACTIVO" },
      select: { id: true },
    });
    return new Set(users.map((user) => user.id));
  },

  async replaceAssignments(employeeId: string, assignments: EmployeeAssignmentInput[]) {
    // Etapa 6Q: el re-fetch (relaciones anidadas pesadas, ver
    // findEmployeeDetailByIdOrThrow) se saca de la transacción interactiva —
    // es sólo lectura para dar forma a la respuesta, no hace falta que sea
    // atómico con el delete+create, y mantenerlo afuera evita expirar el
    // timeout de 5s de Prisma bajo latencia alta de Neon (visto en QA de
    // Etapa 6Q).
    await prisma.$transaction(async (tx) => {
      await tx.employeeAssignment.deleteMany({ where: { employeeId } });
      if (assignments.length) {
        await tx.employeeAssignment.createMany({
          data: assignments.map((assignment) => ({
            employeeId,
            type: assignment.type,
            userId: assignment.userId || null,
            personName: assignment.personName || null,
            role: assignment.role || null,
            effectiveFrom: assignment.effectiveFrom || null,
            effectiveTo: assignment.effectiveTo || null,
            status: assignment.status || null,
            notes: assignment.notes || null,
          })),
        });
      }
    });
    return findEmployeeDetailByIdOrThrow(employeeId);
  },

  // Borra sólo lo que se quita y agrega sólo lo nuevo: una habilitación que
  // sigue no se recrea, así que nada que dependa de ella la ve desaparecer.
  // `onRemoved` corre en la misma transacción (HOUR_CONCEPT_RESPONSIBLES.md §3).
  async replaceHourConcepts(employeeId: string, hourConceptIds: string[], onRemoved: (tx: PrismaTransactionClient, keptIds: string[]) => Promise<void>) {
    // Etapa 6Q: mismo criterio que replaceAssignments — el re-fetch pesado
    // se hace fuera de la transacción interactiva.
    const uniqueIds = Array.from(new Set(hourConceptIds.filter(Boolean)));
    await prisma.$transaction(async (tx) => {
      await tx.employeeHourConcept.deleteMany({ where: { employeeId, hourConceptId: { notIn: uniqueIds } } });
      if (uniqueIds.length) {
        await tx.employeeHourConcept.createMany({
          data: uniqueIds.map((hourConceptId) => ({ employeeId, hourConceptId })),
          skipDuplicates: true,
        });
      }
      await onRemoved(tx, uniqueIds);
    });
    return findEmployeeDetailByIdOrThrow(employeeId);
  },

  findAssignableHourConceptIds(hourConceptIds: string[]) {
    return prisma.hourConcept.findMany({
      where: {
        id: { in: hourConceptIds },
        systemRole: null,
        status: "ACTIVO",
        loadMode: { not: null },
      },
      select: { id: true },
    });
  },

  // Etapa 7A: mismo criterio que replaceAssignments/replaceHourConcepts (6Q).
  // El create + recálculo de estado sí necesitan ser atómicos y quedan dentro
  // de la transacción; el re-fetch (relaciones anidadas pesadas, ver
  // findEmployeeDetailByIdOrThrow) es sólo lectura para dar forma a la
  // respuesta y se hace después de que la transacción cerró, para no
  // arriesgar el timeout de 5s de Prisma bajo latencia alta de Neon.
  // Etapa 5 (NOVELTY_COVERAGE_ENGINE.md §13.2): `hooks.beforeWrite` toma los
  // locks de cobertura antes de escribir y `hooks.afterWrite` recalcula la
  // cobertura del legajo en la misma transacción, con los movimientos previos.
  async createLaborMovement<R = undefined>(
    employeeId: string,
    input: CreateLaborMovementInput,
    createdByUserId?: string | null,
    hooks: { beforeWrite?: (tx: PrismaTransactionClient) => Promise<void>; afterWrite?: (tx: PrismaTransactionClient, previous: Array<{ type: LaborMovementType; effectiveFrom: Date }>) => Promise<R> } = {},
  ) {
    const { movement, after } = await prisma.$transaction(async (tx) => {
      await hooks.beforeWrite?.(tx);
      const previous = hooks.afterWrite ? await tx.laborMovement.findMany({ where: { employeeId }, select: { type: true, effectiveFrom: true } }) : [];
      const created = await tx.laborMovement.create({
        data: {
          employeeId,
          type: input.type,
          effectiveFrom: input.effectiveFrom,
          reason: input.reason,
          observation: input.observation || null,
          createdByUserId: createdByUserId || null,
        },
      });

      const movements = await tx.laborMovement.findMany({
        where: { employeeId },
        select: { type: true, effectiveFrom: true },
      });

      await tx.employee.update({
        where: { id: employeeId },
        data: { status: resolveLaborStatus(movements) },
      });

      const after = hooks.afterWrite ? await hooks.afterWrite(tx, previous) : undefined;
      return { movement: created, after };
    }, { timeout: 30_000 });

    const employee = await findEmployeeDetailByIdOrThrow(employeeId);
    return { employee, movement, after };
  },

  findDocumentCategory(categoryId: string) {
    return prisma.documentCategory.findUnique({
      where: { id: categoryId },
      // uploadRoles (Etapa 15D.4): necesario para autorizar el upload por
      // categoría antes de subir el archivo al storage. kind: carpeta del
      // documento en Drive (storagePathBuilder.documentDriveFolder).
      select: { id: true, code: true, name: true, kind: true, uploadRoles: true },
    });
  },

  async createDocument(
    employeeId: string,
    input: Omit<CreateEmployeeDocumentInput, "storageKey"> & { storageKey: string; storageFileId?: string | null },
    uploadedByUserId?: string | null,
  ) {
    // Etapa 7A: mismo criterio que 6Q — el re-fetch (findEmployeeDetailByIdOrThrow)
    // se hace fuera de la transacción. Acá además la transacción sólo envolvía
    // ese create (que ya es atómico por sí mismo) más la lectura pesada, así
    // que sacarla no pierde ninguna garantía.
    await prisma.employeeDocument.create({
      data: {
        employeeId,
        categoryId: input.categoryId,
        noveltyId: input.noveltyId || null,
        fileName: input.fileName,
        fileMimeType: input.fileMimeType,
        fileSizeBytes: input.fileSizeBytes,
        storageKey: input.storageKey,
        storageFileId: input.storageFileId || null,
        status: input.status,
        notes: input.notes || null,
        issuedAt: input.issuedAt || null,
        expiresAt: input.expiresAt || null,
        uploadedByUserId: uploadedByUserId || null,
      },
    });

    return findEmployeeDetailByIdOrThrow(employeeId);
  },

  findFieldHistory(employeeId: string, query: ListEmployeeHistoryQuery) {
    return prisma.employeeFieldHistory.findMany({
      where: {
        employeeId,
        ...(query.section ? { section: query.section } : {}),
        ...(query.field ? { field: query.field } : {}),
      },
      include: { createdBy: { select: { id: true, name: true } } },
      orderBy: [{ effectiveFrom: "desc" }, { createdAt: "desc" }],
      take: query.take,
    });
  },

  createFieldHistory(employeeId: string, input: CreateEmployeeFieldHistoryInput, createdByUserId?: string | null) {
    return prisma.employeeFieldHistory.create({
      data: {
        employeeId,
        section: input.section,
        field: input.field,
        fieldLabel: input.fieldLabel,
        oldValue: input.oldValue || null,
        newValue: input.newValue,
        effectiveFrom: input.effectiveFrom,
        reason: input.reason,
        createdByUserId: createdByUserId || null,
      },
      include: { createdBy: { select: { id: true, name: true } } },
    });
  },

  findBlockHistory(employeeId: string, query: ListEmployeeHistoryQuery) {
    return prisma.employeeBlockHistory.findMany({
      where: {
        employeeId,
        ...(query.section ? { section: query.section } : {}),
        ...(query.block ? { block: query.block } : {}),
      },
      include: { createdBy: { select: { id: true, name: true } } },
      orderBy: [{ effectiveFrom: "desc" }, { createdAt: "desc" }],
      take: query.take,
    });
  },

  createBlockHistory(employeeId: string, input: CreateEmployeeBlockHistoryInput, createdByUserId?: string | null) {
    return prisma.employeeBlockHistory.create({
      data: {
        employeeId,
        section: input.section,
        block: input.block,
        blockLabel: input.blockLabel,
        oldValue: input.oldValue || null,
        newValue: input.newValue,
        effectiveFrom: input.effectiveFrom,
        reason: input.reason,
        createdByUserId: createdByUserId || null,
      },
      include: { createdBy: { select: { id: true, name: true } } },
    });
  },
};

type ManualBreakdownDay = { employeeId: string; period: string; date: Date };

/**
 * Guardado y restauración de una carga manual de concepto. La transacción
 * encadena 15-20 sentencias secuenciales (locks, relectura del permiso y del
 * concepto, validaciones contables y escrituras) y cada una es un viaje a la
 * base, o dos si la conexión todavía no la tiene preparada. Con ~350 ms por
 * viaje (Neon lejos) dura 7-12 s: los 5 s por defecto de Prisma la cerraban y
 * la sentencia siguiente fallaba con P2028. Mismo límite que las demás
 * transacciones largas de este archivo; acota cuánto se retienen los locks
 * persona+día (manualBreakdownLatency.integration.test.ts).
 */
export const MANUAL_BREAKDOWN_TRANSACTION_OPTIONS = {
  isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
  timeout: 30_000,
  maxWait: 10_000,
} as const;

type PrepareManualBreakdown = (tx: PrismaTransactionClient) => Promise<{ requiresAutomaticBreakdowns: boolean }>;

async function lockManualBreakdownDay(tx: PrismaTransactionClient, input: ManualBreakdownDay) {
  await assertClosurePeriodsWritable(tx, [{ employeeId: input.employeeId, period: input.period }], {
    message: "El período está cerrado. Reabrilo antes de modificar conceptos horarios.",
  });
  await lockEmployeeDays(tx, [{ employeeId: input.employeeId, dateKey: calendarDateKey(input.date) }]);
  // Compartido con el reemplazo del Motor B. ReadCommitted relee el estado
  // después de esperar los locks, incluidos los pasos ya confirmados.
  await lockAutomaticBreakdowns(tx, input.employeeId, input.period);
}

async function assertAutomaticBreakdownsReady(tx: PrismaTransactionClient, { employeeId, period, date }: ManualBreakdownDay) {
  const pending = await tx.clockPunchPostProcessJob.findFirst({
    where: {
      employeeId,
      kind: "EXIT",
      periods: { has: period },
      NOT: { stepsCompleted: { has: `breakdowns:${period}` } },
      workShift: { timeSegments: { some: { date } } },
    },
    select: { id: true },
  });
  if (pending) {
    throw new AppError("Todavía se está procesando el cálculo automático de esa fecha. Actualizá la grilla cuando termine.", 409, "MANUAL_BREAKDOWN_AUTOMATIC_PENDING");
  }
}
