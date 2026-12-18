import { apiRequest } from "./apiClient";
import { appendSortParams, collectAllPages } from "./listQuery";
import type { SortState } from "../../utils/sort";
import { establishmentUnitsLabel } from "../../utils/workLocationPath";
import { hourConceptApiService, mapHourConceptFromApi } from "./hourConceptApiService";
import { mapNoveltyFromApi } from "./noveltyApiService";
import { mapNoveltyTypeFromApi } from "./noveltyTypeApiService";
import { orgStructureApiService } from "./orgStructureApiService";
import { positionApiService } from "./positionApiService";
import { mapTimeEntryFromApi, type ApiTimeEntry } from "./timeEntryApiService";
import { cachePolicies, cachedData, invalidateCacheFamily, NOVELTY_COVERAGE_DERIVED_CACHE_FAMILIES } from "../cache";
import type { TimeGridDayOff } from "./employeeDayOffApiService";
import type { NoveltyCoverageItem, NoveltyCoverageState, NoveltyTypeAccounting, PeriodAccounting } from "../../types/workedTimeAccounting.types";
import { currentCacheScope } from "../cache/cacheKey";
import { calculateLaborStatus, resolveCurrentLaborPeriod } from "../employeeStatusService";
import type { Employee, EmployeeStatus, LaborMovement, Novelty, TimeEntry } from "../../types";
import type { HourConcept } from "../../types/hourConcept.types";
import type { NoveltyType } from "../../types/noveltyType.types";

// Etapa 5 (docs/decisions/NOVELTY_COVERAGE_ENGINE.md §13.7): este cambio puede reinterpretar la cobertura de novedades.
function invalidateNoveltyCoverageDerivedCaches(reason: string) {
  return Promise.all(NOVELTY_COVERAGE_DERIVED_CACHE_FAMILIES.map((family) => invalidateCacheFamily(family, reason)));
}

type ApiEmployeeStatus = "ACTIVO" | "INACTIVO";
type ApiNamedNode = { id: string; name: string };

type ApiEmployee = {
  id: string;
  legajo: string;
  legajoFinnegans?: string | null;
  cuil?: string;
  dni?: string;
  firstName: string;
  lastName: string;
  birthDate?: string | null;
  gender?: string | null;
  civilStatus?: string | null;
  nationality?: string | null;
  email?: string | null;
  phone?: string | null;
  mobile?: string | null;
  emergencyContact?: string | null;
  emergencyRelation?: string | null;
  emergencyPhone?: string | null;
  status: ApiEmployeeStatus;
  healthInsurance?: string | null;
  agreement?: string | null;
  receiptCategory?: string | null;
  internalCategory?: string | null;
  sector?: {
    id: string;
    name: string;
    area?: {
      name?: string | null;
      establishment?: { name?: string | null; businessUnit?: { name?: string | null } | null } | null;
    } | null;
  } | null;
  costCenter?: { id: string; name: string; code?: string | null } | null;
  position?: {
    id: string;
    name: string;
    code?: string | null;
    _count?: { orgScopes: number };
    orgScopes?: Array<{ level: "COMPANY" | "BUSINESS_UNIT" | "SECTOR" | "AREA"; company?: ApiNamedNode | null; businessUnit?: ApiNamedNode | null; sector?: ApiNamedNode | null; area?: ApiNamedNode | null }>;
  } | null;
  workLocations?: Array<{
    zone: ApiNamedNode & { province?: ApiNamedNode | null };
    establishments: Array<{ coverage?: "ESTABLISHMENT" | "UNITS"; establishment: ApiNamedNode; units?: Array<{ unit: ApiNamedNode }> }>;
  }>;
  _count?: { workLocations?: number };
  companies?: Array<{ isPrimary?: boolean; company: { id: string; name: string } }>;
  address?: {
    province?: string | null;
    department?: string | null;
    city?: string | null;
    street?: string | null;
    streetNumber?: string | null;
    postalCode?: string | null;
    latitude?: string | number | null;
    longitude?: string | number | null;
    mapLabel?: string | null;
  } | null;
  transport?: {
    usesCompanyTransport?: boolean;
    locality?: string | null;
    pickupAddress?: string | null;
    pickupReference?: string | null;
    busLine?: string | null;
    schedule?: string | null;
    observation?: string | null;
  } | null;
  assignments?: Array<{
    type: "DIRECT_MANAGER" | "TIME_RESPONSIBLE";
    userId?: string | null;
    personName?: string | null;
    user?: { id?: string; name?: string | null } | null;
    role?: string | null;
    effectiveFrom?: string | null;
    effectiveTo?: string | null;
    status?: string | null;
    notes?: string | null;
  }>;
  hourConcepts?: Array<{
    hourConceptId: string;
    hourConcept: Parameters<typeof mapHourConceptFromApi>[0];
  }>;
  laborMovements?: Array<{
    id: string;
    employeeId?: string;
    type: "ALTA" | "BAJA";
    effectiveFrom: string;
    reason: string;
    observation?: string | null;
    createdAt: string;
    createdByUserId?: string | null;
    createdBy?: { id: string; name: string } | null;
  }>;
  createdAt?: string;
  updatedAt?: string;
};

type ApiEmployeeListResponse = { data: ApiEmployee[] };
type ApiEmployeeItemResponse = { data: ApiEmployee };
type ApiLaborStatusSyncResponse = { data: { scanned: number; updated: number } };
type ApiListMeta = { total: number; page: number; pageSize: number; hasMore: boolean };
type ApiEmployeePaginatedResponse = ApiEmployeeListResponse & { meta: ApiListMeta };
type ApiEmployeeOrgChartResponse = ApiEmployeePaginatedResponse & { context?: ApiEmployee[] };
type ApiEmployeeSummaryResponse = {
  data: {
    total: number;
    active: number;
    inactive: number;
    missingTimeResponsible: number;
    pendingTimeLoads: number;
  };
};

// Indicador de Hora Especial por día (sólo presentación: punto y nombre de la
// regla). Las horas del día viven en `accounting.days[day]`.
export type ApiTimeGridSpecialHourDay = {
  multiplier: number;
  ruleNames: string[];
  conflict: boolean;
};

type ApiTimeGridResponse = {
  data: {
    employee: ApiEmployee;
    entries: ApiTimeEntry[];
    novelties: Parameters<typeof mapNoveltyFromApi>[0][];
    noveltyTypes: Parameters<typeof mapNoveltyTypeFromApi>[0][];
    hourConcepts: Parameters<typeof mapHourConceptFromApi>[0][];
    rows: Array<{
      concept: Parameters<typeof mapHourConceptFromApi>[0];
      role: "NORMAL_BASE" | "ADDITIONAL";
      enabled: boolean;
      minutesByDay: Record<string, number>;
      totalMinutes: number;
      manualMinutesByDay?: Record<string, number>;
      automaticMinutesByDay?: Record<string, number>;
      accumulatedMinutesByDay?: Record<string, number>;
      editRevisionByDay?: Record<string, string>;
    }>;
    accounting: PeriodAccounting;
    attendanceIssues: number;
    specialHoursByDay?: Record<string, ApiTimeGridSpecialHourDay>;
    dayOffsByDay?: Record<string, TimeGridDayOff>;
    totalWorkedMinutes: number;
    noveltyCoveredMinutes: number;
    computableMinutes: number;
    noveltyCoverageRows: NoveltyCoverageRow[];
    noveltiesByDay: Record<string, NoveltyCoverageItem[]>;
  };
};

export type NoveltyCoverageRow = {
  noveltyType: { id: string; code: string; name: string; uiColor: string };
  countsTowardTotal: boolean;
  minutesByDay: Record<string, number>;
  settlementMinutesByDay: Record<string, number>;
  stateByDay: Record<string, NoveltyCoverageState>;
  totals: NoveltyTypeAccounting;
};

// Filas de la grilla por legajo (docs/decisions/WORKED_TIME_ACCOUNTING_MODEL.md):
// NORMAL_BASE = Horas base registradas; ADDITIONAL = un concepto, cuyo
// `concept.workTreatment` indica si está dentro de la jornada o suma al total.
// `enabled: false` = concepto con horas en el período que hoy ya no está
// habilitado (sólo lectura).
export type EmployeeTimeGridRow = {
  concept: HourConcept;
  role: "NORMAL_BASE" | "ADDITIONAL";
  enabled: boolean;
  // Valor efectivo por día (la corrección manual reemplaza al cálculo
  // automático; docs/decisions/MANUAL_BREAKDOWN_PRECEDENCE.md).
  minutesByDay: Record<string, number>;
  totalMinutes: number;
  // Días con corrección manual vigente (incluye 0 explícito) y minutos que
  // calculó el sistema (evidencia, aunque no computen). Vacíos en Horas base.
  manualMinutesByDay: Record<string, number>;
  automaticMinutesByDay: Record<string, number>;
  // Días con corrección: lo calculado de jornadas registradas DESPUÉS de la
  // corrección, que se suma a ella (punto de corte). Vacío en Horas base.
  accumulatedMinutesByDay: Record<string, number>;
  editRevisionByDay?: Record<string, string>;
};

export type EmployeeTimeGrid = {
  employee: Employee;
  entries: TimeEntry[];
  novelties: Novelty[];
  noveltyTypes: NoveltyType[];
  hourConcepts: HourConcept[];
  rows: EmployeeTimeGridRow[];
  // Única fuente de base, Horas normales, total trabajado y equivalencia.
  accounting: PeriodAccounting;
  attendanceIssues: number;
  specialHoursByDay: Record<string, ApiTimeGridSpecialHourDay>;
  // Francos ACTIVOS por día (docs/decisions/EMPLOYEE_DAY_OFF.md §15).
  dayOffsByDay: Record<string, TimeGridDayOff>;
  totalWorkedMinutes: number;
  noveltyCoveredMinutes: number;
  computableMinutes: number;
  noveltyCoverageRows: NoveltyCoverageRow[];
  noveltiesByDay: Record<string, NoveltyCoverageItem[]>;
};

export type ManualHourConceptBreakdownInput = {
  date: string;
  hourConceptId: string;
  minutes: number;
  observation?: string | null;
  // Total que mostraba el editor (control de grilla desactualizada).
  expectedMinutes?: number;
  expectedRevision?: string;
};

export type RecalculateAutomaticHourConceptBreakdownsResult = {
  employeeId: string;
  period: string;
  processedShifts: number;
  eligibleConcepts: number;
  generated: number;
  removed: number;
};

export type EmployeeListFilters = {
  search?: string;
  companyId?: string;
  // El backend ya soporta estos dos con WHERE indexado (ver auditoría 8E) —
  // antes no estaban conectados acá, así que ningún filtro de sector/centro
  // de costo llegaba nunca a /employees.
  // A7: `sectorId` = sector ANTERIOR (consulta de legajos pendientes de recarga).
  sectorId?: string;
  costCenterId?: string;
  status?: "ACTIVO" | "INACTIVO";
  page?: number;
  take?: number;
  sort?: SortState<EmployeeListSortKey>;
  /** A7: alcance/ubicación/recarga ya armados por `structureFilterParams`. */
  structure?: Record<string, string>;
};

// Whitelist server-side de GET /employees (employees.schemas.ts::employeeListSortKeys).
export type EmployeeListSortKey = "legajo" | "cuil" | "lastName" | "firstName" | "status";

export type EmployeeSummary = ApiEmployeeSummaryResponse["data"];

export type EmployeePositionValidation = {
  tone: "success" | "warning" | "danger" | "neutral";
  title: string;
  categoryText: string;
  checks: Array<{ label: string; value: string; allowed: string[]; ok: boolean; missing: boolean }>;
  category: { status: string; value: string; range: string[] };
};

type ApiEmployeePositionValidationResponse = { data: EmployeePositionValidation };

const emptyMap = { lat: null, lng: null, source: "API" as const, label: "" };

function dateOnly(value?: string | null) {
  return value ? value.slice(0, 10) : "";
}

function toFrontendStatus(status: ApiEmployeeStatus): EmployeeStatus {
  return status === "INACTIVO" ? "Inactivo" : "Activo";
}

function toApiStatus(status: EmployeeStatus): ApiEmployeeStatus {
  return status === "Inactivo" ? "INACTIVO" : "ACTIVO";
}

function compact(values: Array<string | null | undefined>) {
  return Array.from(new Set(values.map((value) => value?.trim()).filter(Boolean))) as string[];
}

function asNumber(value: string | number | null | undefined) {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function mapLaborMovements(items: ApiEmployee["laborMovements"] = [], employeeId?: string): LaborMovement[] {
  return items.filter((item) => !item.employeeId || !employeeId || item.employeeId === employeeId).map((item) => ({
    id: item.id,
    type: item.type,
    effectiveFrom: dateOnly(item.effectiveFrom),
    reason: item.reason,
    observation: item.observation || "",
    createdAt: item.createdAt,
    createdByUserId: item.createdByUserId || item.createdBy?.id || "",
    createdByUserName: item.createdBy?.name || "Sistema",
  }));
}

export function mapEmployeeFromApi(item: ApiEmployee): Employee {
  const companies = compact((item.companies || []).map((link) => link.company?.name));
  const primaryCompany = item.companies?.find((link) => link.isPrimary)?.company.name || companies[0] || "";
  // A7: una asignación puede existir sólo por usuario (sin personName); en ese
  // caso se muestra el nombre del usuario vinculado.
  const assignmentName = (link: NonNullable<ApiEmployee["assignments"]>[number]) => link.personName || link.user?.name || "";
  const directManagers = compact((item.assignments || []).filter((link) => link.type === "DIRECT_MANAGER").map(assignmentName));
  const timeResponsibles = compact((item.assignments || []).filter((link) => link.type === "TIME_RESPONSIBLE").map(assignmentName));
  const timeResponsibleUserIds = compact((item.assignments || []).filter((link) => link.type === "TIME_RESPONSIBLE").map((link) => link.userId || ""));
  const directManagerAssignment = item.assignments?.find((link) => link.type === "DIRECT_MANAGER");
  const timeResponsibleAssignment = item.assignments?.find((link) => link.type === "TIME_RESPONSIBLE");
  const address = item.address;
  const mapLocation = {
    lat: asNumber(address?.latitude),
    lng: asNumber(address?.longitude),
    source: "API" as const,
    label: address?.mapLabel || [address?.street, address?.streetNumber, address?.city].filter(Boolean).join(" "),
  };
  const laborMovements = mapLaborMovements(item.laborMovements, item.id);
  const currentLaborPeriod = resolveCurrentLaborPeriod(laborMovements);
  const status = laborMovements.length ? calculateLaborStatus(laborMovements).status : toFrontendStatus(item.status);

  return {
    id: item.id,
    legajo: item.legajo,
    legajoInterno: item.legajo,
    legajoFinnegans: item.legajoFinnegans || "",
    firstName: item.firstName,
    lastName: item.lastName,
    dni: item.dni || "",
    cuil: item.cuil || "",
    birthDate: dateOnly(item.birthDate),
    gender: item.gender || "",
    civilStatus: item.civilStatus || "",
    // Sin nacionalidad informada queda vacía: un valor por defecto acá se
    // persistiría en el próximo guardado del legajo.
    nationality: item.nationality || "",
    phone: item.phone || "",
    mobile: item.mobile || "",
    email: item.email || "",
    address: address?.street || "",
    addressStreet: address?.street || "",
    addressNumber: address?.streetNumber || "",
    city: address?.city || "",
    department: address?.department || "",
    province: address?.province || "",
    zip: address?.postalCode || "",
    domicilio: {
      calle: address?.street || "",
      numero: address?.streetNumber || "",
      provinciaId: "",
      provinciaNombre: address?.province || "",
      departamentoId: "",
      departamentoNombre: address?.department || "",
      localidadId: "",
      localidadNombre: address?.city || "",
      codigoPostal: address?.postalCode || "",
      ubicacionMapa: mapLocation,
      direccionNormalizada: mapLocation.label,
      fuenteGeocoding: address?.mapLabel ? "MANUAL_MARKER" : undefined,
    },
    emergencyContact: item.emergencyContact || "",
    emergencyRelation: item.emergencyRelation || "",
    emergencyPhone: item.emergencyPhone || "",
    company: primaryCompany,
    companies,
    businessUnit: item.sector?.area?.establishment?.businessUnit?.name || "",
    establishment: item.sector?.area?.establishment?.name || "",
    costCenter: item.costCenter?.name || "",
    sector: item.sector?.name || "",
    position: item.position?.name || "",
    positionId: item.position?.id,
    puestoId: item.position?.id,
    puestoNombre: item.position?.name || "",
    ...structureContextFromApi(item),
    receiptCategory: item.receiptCategory || "",
    internalCategory: item.internalCategory || "",
    agreement: item.agreement || "",
    healthInsurance: item.healthInsurance || "",
    directManager: directManagers[0] || "",
    directManagers,
    timeResponsible: timeResponsibles[0] || "",
    timeResponsibles,
    timeResponsibleUserIds,
    startDate: currentLaborPeriod.startDate,
    endDate: currentLaborPeriod.endDate,
    exitReason: currentLaborPeriod.exitReason,
    transport: Boolean(item.transport?.usesCompanyTransport),
    transportLocality: item.transport?.locality || "",
    transportRoute: item.transport?.busLine || "",
    transportNotes: item.transport?.observation || item.transport?.pickupReference || "",
    enabledHours: (item.hourConcepts || [])
      .filter((link) => link.hourConcept.systemRole !== "NORMAL_BASE")
      .map((link) => link.hourConcept.name),
    enabledHourConcepts: (item.hourConcepts || [])
      .filter((link) => link.hourConcept.systemRole !== "NORMAL_BASE" && Boolean(link.hourConcept.loadMode))
      .map((link) => ({ ...mapHourConceptFromApi(link.hourConcept), enabled: true as const })),
    status,
    laborMovements,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    directManagerFrom: dateOnly(directManagerAssignment?.effectiveFrom),
    directManagerTo: dateOnly(directManagerAssignment?.effectiveTo),
    directManagerStatus: directManagerAssignment?.status || "",
    directManagerNotes: directManagerAssignment?.notes || "",
    timeResponsibleRole: timeResponsibleAssignment?.role || "",
    timeResponsibleFrom: dateOnly(timeResponsibleAssignment?.effectiveFrom),
    timeResponsibleTo: dateOnly(timeResponsibleAssignment?.effectiveTo),
    timeResponsibleStatus: timeResponsibleAssignment?.status || "",
    timeResponsibleNotes: timeResponsibleAssignment?.notes || "",
    mapLocation: mapLocation.label,
    locationMap: mapLocation,
    novelties: [],
    documents: [],
    historyEvents: [],
    audit: [],
    routeHistory: [],
  };
}

// A7: contexto de estructura que sólo traen listado y organigrama. Ausente
// en otros endpoints: los campos quedan `undefined` (desconocido), nunca 0.
function structureContextFromApi(item: ApiEmployee): Pick<Employee, "positionScopeCount" | "positionScopes" | "currentWorkLocations" | "openWorkLocationCount"> {
  const scopes = item.position?.orgScopes?.map((scope) => {
    const node = scope.company || scope.businessUnit || scope.sector || scope.area;
    return { level: scope.level, nodeId: node?.id || "", name: node?.name || "Nodo no disponible" };
  });
  return {
    ...(item.position?._count ? { positionScopeCount: item.position._count.orgScopes } : scopes ? { positionScopeCount: scopes.length } : {}),
    ...(scopes ? { positionScopes: scopes } : {}),
    ...(item._count?.workLocations !== undefined ? { openWorkLocationCount: item._count.workLocations } : {}),
    ...(item.workLocations ? {
      currentWorkLocations: item.workLocations.map((location) => ({
        zoneId: location.zone.id,
        zoneName: location.zone.name,
        ...(location.zone.province ? { provinceName: location.zone.province.name } : {}),
        establishments: location.establishments.map((link) => establishmentUnitsLabel(link.establishment.name, link.coverage, (link.units ?? []).map((item) => item.unit.name))),
      })),
    } : {}),
  };
}

export type EmployeeLaborChange = { effectiveFrom: string; reason: string };

async function resolveRelations(employee: Employee) {
  // Etapa 14D.4: sólo hace falta id/name para resolver positionId por
  // nombre (`puestoNombre`) al guardar — getOptions() (catálogo liviano)
  // en vez de getAll() (registro completo de Position).
  const [catalog, positions] = await Promise.all([
    orgStructureApiService.getCatalog().catch(() => null),
    positionApiService.getOptions().catch(() => []),
  ]);
  const companyNames = compact([...(employee.companies || []), employee.company]);
  const companyIds = compact(companyNames.map((name) => catalog?.companies.find((item) => item.name === name)?.id));
  // La empresa principal es `employee.company`; antes se tomaba la primera
  // del orden de la API y un guardado ajeno podía cambiarla en silencio.
  const primaryCompanyId = catalog?.companies.find((item) => item.name === employee.company && companyIds.includes(item.id))?.id || companyIds[0] || undefined;
  const costCenterId = catalog?.costCenters.find((item) => item.name === employee.costCenter || item.code === employee.costCenter)?.id;
  const positionId = employee.positionId || employee.puestoId || positions.find((item) => item.name === employee.puestoNombre || item.name === employee.position)?.id;
  return {
    companyIds,
    primaryCompanyId,
    costCenterId,
    positionId,
    companiesResolved: Boolean(catalog) && (!companyNames.length || companyIds.length === companyNames.length),
    costCenterResolved: Boolean(catalog) && (!employee.costCenter || Boolean(costCenterId)),
    positionResolved: Boolean(employee.positionId || employee.puestoId) || !(employee.puestoNombre || employee.position) || Boolean(positionId),
  };
}

async function mapEmployeeToApi(employee: Employee, mode: "create" | "update" = "create") {
  const relations = await resolveRelations(employee);
  const shouldSendAllRelations = mode === "create";
  const createHourConcepts = mode === "create" && employee.enabledHours?.length ? await hourConceptsPayload(employee) : { hourConceptIds: [] };
  const address = addressPayload(employee);
  // En el alta, un domicilio sin ningún dato no se envía (no se crea un
  // EmployeeAddress vacío). En la edición se envía siempre, como antes.
  const sendAddress = mode === "update" || Object.values(address).some((value) => value !== null);
  // Sin fecha de alta no hay movimiento inicial; con fecha, el motivo es el
  // elegido en el formulario (nunca uno por defecto).
  const startDate = employee.startDate?.trim();
  return {
    legajo: employee.legajoInterno || employee.legajo,
    legajoFinnegans: employee.legajoFinnegans || null,
    cuil: employee.cuil?.trim() || null,
    dni: employee.dni,
    firstName: employee.firstName,
    lastName: employee.lastName,
    birthDate: employee.birthDate || null,
    gender: employee.gender || null,
    civilStatus: employee.civilStatus || null,
    nationality: employee.nationality || null,
    email: employee.email || null,
    phone: employee.phone || null,
    mobile: employee.mobile || null,
    emergencyContact: employee.emergencyContact || null,
    emergencyRelation: employee.emergencyRelation || null,
    emergencyPhone: employee.emergencyPhone || null,
    status: toApiStatus(employee.status),
    ...(shouldSendAllRelations || relations.positionResolved ? { positionId: relations.positionId || null } : {}),
    // A6 (ORG_LOCATION_REORGANIZATION.md §3.3): el sector del legajo es del
    // modelo anterior y de sólo lectura; nunca se envía. Antes se resolvía por
    // nombre y podía reasignar en silencio un sector homónimo del árbol nuevo.
    ...(shouldSendAllRelations || relations.costCenterResolved ? { costCenterId: relations.costCenterId || null } : {}),
    healthInsurance: employee.healthInsurance || null,
    agreement: employee.agreement || null,
    receiptCategory: employee.receiptCategory || null,
    internalCategory: employee.internalCategory || null,
    ...(shouldSendAllRelations || relations.companiesResolved
      ? {
          companyIds: relations.companyIds,
          primaryCompanyId: relations.primaryCompanyId || null,
        }
      : {}),
    ...(sendAddress ? { address } : {}),
    ...(mode === "create" && createHourConcepts.hourConceptIds.length
      ? { hourConceptIds: createHourConcepts.hourConceptIds }
      : {}),
    ...(mode === "create" && startDate
      ? {
          initialLaborMovement: {
            type: "ALTA",
            effectiveFrom: startDate,
            reason: employee.laborMovements?.[0]?.reason,
            observation: employee.laborMovements?.[0]?.observation || null,
          },
        }
      : {}),
  };
}

function addressPayload(employee: Employee) {
  return {
    province: employee.province || employee.domicilio?.provinciaNombre || null,
    department: employee.department || employee.domicilio?.departamentoNombre || null,
    city: employee.city || employee.domicilio?.localidadNombre || null,
    street: employee.addressStreet || employee.domicilio?.calle || null,
    streetNumber: employee.addressNumber || employee.domicilio?.numero || null,
    postalCode: employee.zip || employee.domicilio?.codigoPostal || null,
    latitude: employee.domicilio?.ubicacionMapa?.lat ?? employee.locationMap?.lat ?? null,
    longitude: employee.domicilio?.ubicacionMapa?.lng ?? employee.locationMap?.lng ?? null,
    mapLabel: employee.domicilio?.ubicacionMapa?.label || employee.locationMap?.label || employee.mapLocation || null,
  };
}

function transportPayload(employee: Employee) {
  return {
    usesCompanyTransport: Boolean(employee.transport),
    locality: employee.transportLocality || employee.city || null,
    pickupAddress: employee.addressStreet || null,
    pickupReference: null,
    busLine: employee.transportRoute || null,
    schedule: null,
    observation: employee.transportNotes || null,
  };
}

// Responsables de carga: siempre por `userId` (usuarios Nivel 2 activos, lo
// valida el backend); nunca se resuelve un usuario por nombre.
function assignmentsPayload(employee: Employee) {
  const directManagerNames = employee.directManagers || (employee.directManager ? [employee.directManager] : []);
  const timeResponsibleUserIds = Array.from(new Set((employee.timeResponsibleUserIds || []).filter(Boolean)));
  const assignments = [
    ...directManagerNames.filter((personName) => personName?.trim()).map((personName) => ({
      type: "DIRECT_MANAGER" as const,
      personName,
      role: null,
      effectiveFrom: employee.directManagerFrom || null,
      effectiveTo: employee.directManagerTo || null,
      status: employee.directManagerStatus || null,
      notes: employee.directManagerNotes || null,
    })),
    ...timeResponsibleUserIds.map((userId) => ({
      type: "TIME_RESPONSIBLE" as const,
      userId,
      personName: null,
      role: null,
      effectiveFrom: employee.timeResponsibleFrom || null,
      effectiveTo: employee.timeResponsibleTo || null,
      status: employee.timeResponsibleStatus || null,
      notes: employee.timeResponsibleNotes || null,
    })),
  ];
  return { assignments };
}

async function hourConceptsPayload(employee: Employee) {
  if (employee.enabledHourConcepts) {
    return { hourConceptIds: Array.from(new Set(employee.enabledHourConcepts.map((concept) => concept.id))) };
  }
  const concepts = await hourConceptApiService.getAll().catch(() => []);
  const assignable = concepts.filter((item) => item.systemRole !== "NORMAL_BASE" && item.status === "ACTIVO" && Boolean(item.loadMode));
  const hourConceptIds = compact(employee.enabledHours.map((name) => assignable.find((item) => item.name === name)?.id));
  return { hourConceptIds };
}

async function syncEmployeeExtras(
  employeeId: string,
  employee: Employee,
  options: { createInitialMovement?: boolean; syncHourConcepts?: boolean } = {},
) {
  const requests: Promise<unknown>[] = [];

  if (employee.transport || employee.transportRoute || employee.transportNotes) {
    requests.push(
      apiRequest(`/employees/${employeeId}/transport`, {
        method: "PUT",
        body: transportPayload(employee),
      }),
    );
  }

  const { assignments } = assignmentsPayload(employee);
  if (assignments.length) {
    requests.push(
      apiRequest(`/employees/${employeeId}/assignments`, {
        method: "PUT",
        body: { assignments },
      }),
    );
  }

  if (options.syncHourConcepts !== false && employee.enabledHours?.length) {
    const { hourConceptIds } = await hourConceptsPayload(employee);
    if (hourConceptIds.length) {
      requests.push(
        apiRequest(`/employees/${employeeId}/hour-concepts`, {
          method: "PUT",
          body: { hourConceptIds },
        }),
      );
    }
  }

  if (options.createInitialMovement && employee.startDate) {
    requests.push(
      apiRequest(`/employees/${employeeId}/labor-movements`, {
        method: "POST",
        body: {
          type: "ALTA",
          effectiveFrom: employee.startDate,
          reason: employee.laborMovements?.[0]?.reason,
          observation: employee.laborMovements?.[0]?.observation || null,
        },
      }),
    );
  }

  await Promise.all(requests);
}

async function invalidateEmployeeDependentCaches(reason: string) {
  employeeListSnapshots.clear();
  await Promise.all([
    invalidateCacheFamily("employees", reason),
    invalidateCacheFamily("dashboard", reason),
    invalidateCacheFamily("positions", reason),
  ]);
}

// Etapa 11A: los 5 mutadores de HourConceptBreakdown manual/automático no
// invalidaban ningún cache de frontend — el backend ya limpiaba su propio
// cache de time-entries acá desde la Etapa 7A (clearTimeEntriesReadCaches en
// employees.controller.ts), pero esa es una capa independiente. Sin esto, la
// columna "Especiales" de la grilla de período (family "time-entries") podía
// quedar hasta 30s desactualizada tras guardar un desglose.
// docs/decisions/WORKED_TIME_ACCOUNTING_MODEL.md: un concepto de horas
// adicionales cambia el total trabajado, así que también el KPI "Horas
// cargadas" del dashboard.
export async function invalidateHourConceptBreakdownDependentCaches(reason: string) {
  await Promise.all([
    invalidateCacheFamily("time-entries", reason),
    invalidateCacheFamily("dashboard", reason),
  ]);
}

type EmployeeListResult = { items: Employee[]; meta: ApiListMeta };
export const ORG_CHART_EMPLOYEE_LIMIT = 1000;

export function orgChartReachedLimit(result: EmployeeListResult): boolean {
  return result.meta.hasMore || result.items.length >= ORG_CHART_EMPLOYEE_LIMIT;
}

const employeeListSnapshots = new Map<string, EmployeeListResult>();

export function employeeListRequest(filters: EmployeeListFilters = {}) {
  const params = new URLSearchParams();
  params.set("page", String(filters.page || 1));
  params.set("take", String(filters.take || 25));
  if (filters.search?.trim()) params.set("search", filters.search.trim());
  if (filters.companyId) params.set("companyId", filters.companyId);
  if (filters.sectorId) params.set("sectorId", filters.sectorId);
  if (filters.costCenterId) params.set("costCenterId", filters.costCenterId);
  if (filters.status) params.set("status", filters.status);
  for (const [key, value] of Object.entries(filters.structure || {}).sort(([a], [b]) => a.localeCompare(b))) params.set(key, value);
  appendSortParams(params, filters.sort);
  const path = `/employees?${params.toString()}`;
  return { path, snapshotKey: `${currentCacheScope()}:${path}` };
}

function isEmployeeOptionsResponse(value: { items: Employee[]; meta?: unknown }) {
  return Boolean(value && Array.isArray(value.items) && value.items.every((item) => typeof item.id === "string" && typeof item.firstName === "string" && typeof item.lastName === "string"));
}

function isEmployeeSummary(value: EmployeeSummary) {
  return Boolean(value && typeof value.total === "number" && typeof value.active === "number" && typeof value.inactive === "number");
}

// Etapa 14D.5: validador mínimo para overview/overview-details — mismo
// criterio que isEmployeeOptionsResponse, sólo que sobre un Employee único.
function isEmployeeDetail(value: Employee) {
  return Boolean(value && typeof value.id === "string" && typeof value.firstName === "string" && typeof value.lastName === "string");
}

export const employeeApiService = {
  async list(filters: EmployeeListFilters = {}) {
    const { path, snapshotKey } = employeeListRequest(filters);
    const result = await cachedData({
      requestKey: `GET:${path}`,
      policy: cachePolicies.employeesList,
      fetcher: () => apiRequest<ApiEmployeePaginatedResponse>(path, { apiCache: false }).then((response) => ({
        items: response.data.map(mapEmployeeFromApi),
        meta: response.meta,
      })),
      validate: isEmployeeOptionsResponse,
    });
    employeeListSnapshots.set(snapshotKey, result);
    return result;
  },
  peekList(filters: EmployeeListFilters = {}) {
    return employeeListSnapshots.get(employeeListRequest(filters).snapshotKey);
  },
  async getAll() {
    const response = await this.list({ take: 200 });
    return response.items;
  },
  async getOptions(filters: EmployeeListFilters = {}) {
    const params = new URLSearchParams();
    params.set("page", String(filters.page || 1));
    params.set("take", String(filters.take || 500));
    if (filters.search?.trim()) params.set("search", filters.search.trim());
    if (filters.companyId) params.set("companyId", filters.companyId);
    if (filters.status) params.set("status", filters.status);
    const key = `/employees/options?${params.toString()}`;
    return cachedData({
      requestKey: `GET:${key}`,
      policy: cachePolicies.employeesOptions,
      fetcher: () => apiRequest<ApiEmployeePaginatedResponse>(key, { apiCache: false }).then((response) => ({
        items: response.data.map(mapEmployeeFromApi),
        meta: response.meta,
      })),
      validate: isEmployeeOptionsResponse,
    });
  },
  // Opciones de TODOS los empleados visibles para el usuario (no una página):
  // Cierres mensuales arma una fila por empleado y el select de "empleado
  // vinculado" de Usuarios lista a todos. Antes `take: 1000` fijo cortaba en
  // silencio al empleado 1001; ahora se recorren las páginas del endpoint.
  async getAllOptions(filters: Omit<EmployeeListFilters, "page" | "take"> = {}) {
    const params = new URLSearchParams();
    params.set("take", "1000");
    if (filters.search?.trim()) params.set("search", filters.search.trim());
    if (filters.companyId) params.set("companyId", filters.companyId);
    if (filters.status) params.set("status", filters.status);
    const key = `/employees/options?${params.toString()}`;
    return cachedData({
      requestKey: `GET:${key}#all`,
      policy: cachePolicies.employeesOptions,
      fetcher: () => collectAllPages(key, (path) => apiRequest<ApiEmployeePaginatedResponse>(path, { apiCache: false })).then((rows) => rows.map(mapEmployeeFromApi)),
      validate: (value) => Array.isArray(value) && value.every((item) => typeof item.id === "string"),
    });
  },
  async getSummary() {
    return cachedData({
      requestKey: "GET:/employees/summary",
      policy: cachePolicies.employeesSummary,
      fetcher: () => apiRequest<ApiEmployeeSummaryResponse>("/employees/summary", { apiCache: false }).then((response) => response.data),
      validate: isEmployeeSummary,
    });
  },
  // A7: `structure` (alcance/ubicación/recarga) se resuelve en el backend,
  // única implementación de la semántica; el resto de filtros sigue local.
  async getOrgChart(structure: Record<string, string> = {}) {
    const params = new URLSearchParams({ take: String(ORG_CHART_EMPLOYEE_LIMIT) });
    for (const [key, value] of Object.entries(structure).sort(([a], [b]) => a.localeCompare(b))) params.set(key, value);
    const path = `/employees/org-chart?${params.toString()}`;
    return cachedData({
      requestKey: `GET:${path}`,
      policy: cachePolicies.employeesOrgChart,
      fetcher: () => apiRequest<ApiEmployeeOrgChartResponse>(path, { apiCache: false }).then((response) => ({
        items: response.data.map(mapEmployeeFromApi),
        contextItems: (response.context ?? []).map(mapEmployeeFromApi),
        meta: response.meta,
      })),
      validate: isEmployeeOptionsResponse,
    });
  },
  async getById(id: string) {
    const response = await apiRequest<ApiEmployeeItemResponse>(`/employees/${id}`);
    return mapEmployeeFromApi(response.data);
  },
  // Etapa 14D.5: antes era un fetch directo, sin dedupe in-flight — el
  // doble-montaje de React StrictMode en dev (y cualquier remount real)
  // disparaba 2 llamadas de red idénticas. `cachedData` comparte la misma
  // Promise entre invocaciones concurrentes y cachea 60s (familia
  // "employees", ya invalidada por los 8 mutadores existentes de legajo) —
  // ver docs/decisions/EMPLOYEE_DETAIL_LOAD_DEDUP_14D5.md.
  async getOverviewById(id: string) {
    return cachedData({
      requestKey: `GET:/employees/${id}/overview`,
      policy: cachePolicies.employeeDetailCore,
      fetcher: () => apiRequest<ApiEmployeeItemResponse>(`/employees/${id}/overview`, { apiCache: false }).then((response) => mapEmployeeFromApi(response.data)),
      validate: isEmployeeDetail,
    });
  },
  async getOverviewDetailsById(id: string) {
    return cachedData({
      requestKey: `GET:/employees/${id}/overview-details`,
      policy: cachePolicies.employeeDetailCore,
      fetcher: () => apiRequest<ApiEmployeeItemResponse>(`/employees/${id}/overview-details`, { apiCache: false }).then((response) => mapEmployeeFromApi(response.data)),
      validate: isEmployeeDetail,
    });
  },
  async getTimeGrid(id: string, period: string, options: { includeDetails?: boolean } = {}): Promise<EmployeeTimeGrid> {
    const params = new URLSearchParams({ period });
    if (options.includeDetails !== undefined) params.set("includeDetails", String(options.includeDetails));
    const response = await apiRequest<ApiTimeGridResponse>(`/employees/${id}/time-grid?${params.toString()}`);
    return {
      employee: mapEmployeeFromApi(response.data.employee),
      entries: response.data.entries.map(mapTimeEntryFromApi),
      novelties: response.data.novelties.map(mapNoveltyFromApi),
      noveltyTypes: response.data.noveltyTypes.map(mapNoveltyTypeFromApi),
      hourConcepts: response.data.hourConcepts.map(mapHourConceptFromApi),
      rows: response.data.rows.map((row) => ({ ...row, manualMinutesByDay: row.manualMinutesByDay ?? {}, automaticMinutesByDay: row.automaticMinutesByDay ?? {}, accumulatedMinutesByDay: row.accumulatedMinutesByDay ?? {}, concept: mapHourConceptFromApi(row.concept) })),
      accounting: response.data.accounting,
      attendanceIssues: response.data.attendanceIssues || 0,
      specialHoursByDay: response.data.specialHoursByDay || {},
      dayOffsByDay: response.data.dayOffsByDay || {},
      totalWorkedMinutes: response.data.totalWorkedMinutes,
      noveltyCoveredMinutes: response.data.noveltyCoveredMinutes,
      computableMinutes: response.data.computableMinutes,
      noveltyCoverageRows: response.data.noveltyCoverageRows || [],
      noveltiesByDay: response.data.noveltiesByDay || {},
    };
  },
  async saveManualHourConceptBreakdown(employeeId: string, input: ManualHourConceptBreakdownInput) {
    const response = await apiRequest<{ data: unknown }>(`/employees/${employeeId}/hour-concept-breakdowns/manual`, {
      method: "PUT",
      body: input,
    });
    await invalidateHourConceptBreakdownDependentCaches("manual hour concept breakdown saved");
    return response.data;
  },
  // Volver al cálculo automático: quita la corrección manual de esa
  // persona, fecha y concepto (acción auditada, distinta de guardar 0).
  async revokeManualHourConceptBreakdown(employeeId: string, input: { date: string; hourConceptId: string; observation?: string | null; expectedRevision?: string }) {
    const response = await apiRequest<{ data: { revoked: boolean } }>(`/employees/${employeeId}/hour-concept-breakdowns/manual/revoke`, {
      method: "POST",
      body: input,
    });
    await invalidateHourConceptBreakdownDependentCaches("manual hour concept breakdown revoked");
    return response.data;
  },
  async recalculateAutomaticHourConceptBreakdowns(employeeId: string, period: string) {
    const response = await apiRequest<{ data: RecalculateAutomaticHourConceptBreakdownsResult }>(
      `/employees/${employeeId}/hour-concept-breakdowns/recalculate-automatic`,
      { method: "POST", body: { period } },
    );
    await Promise.all([
      invalidateCacheFamily("time-entries", "automatic hour concept breakdowns recalculated"),
      invalidateCacheFamily("dashboard", "automatic hour concept breakdowns recalculated"),
    ]);
    return response.data;
  },
  // Etapa 14D.2.1: `positionId` se pasa al backend (habilita el camino
  // paralelo del repositorio, ver docs/decisions/
  // POSITION_VALIDATION_PERFORMANCE_14D2_1.md). `sector`/`internalCategory`
  // NO viajan al backend (que los vuelve a derivar de la fuente real) —
  // sólo entran en la clave de caché, para que un cambio en cualquiera de
  // las 4 dimensiones que afectan el resultado dispare un fetch nuevo en
  // vez de servir un resultado cacheado que ya no corresponde.
  async getPositionValidation(id: string, options: { positionId?: string; sector?: string; internalCategory?: string } = {}) {
    const { positionId, sector, internalCategory } = options;
    const params = new URLSearchParams();
    if (positionId) params.set("positionId", positionId);
    const query = params.toString();
    const path = `/employees/${id}/position-validation${query ? `?${query}` : ""}`;
    return cachedData({
      requestKey: `GET:${path}:${sector || ""}:${internalCategory || ""}`,
      policy: cachePolicies.employeePositionValidation,
      fetcher: () => apiRequest<ApiEmployeePositionValidationResponse>(path, { apiCache: false }).then((response) => response.data),
      validate: (value) => Boolean(value && typeof value.tone === "string" && typeof value.title === "string"),
    });
  },
  async create(employee: Employee) {
    const response = await apiRequest<ApiEmployeeItemResponse>("/employees", {
      method: "POST",
      body: await mapEmployeeToApi(employee, "create"),
    });
    await syncEmployeeExtras(response.data.id, employee, { createInitialMovement: false, syncHourConcepts: false });
    await invalidateEmployeeDependentCaches("employee created");
    return mapEmployeeFromApi(response.data);
  },
  // D-5 (ORG_LOCATION_REORGANIZATION.md §19): `laborChange` = fecha desde y
  // motivo de un cambio de puesto, centro de costo o empresas empleadoras. El
  // backend registra la vigencia, el historial visible y la auditoría en la
  // misma transacción; el cliente ya no escribe ese historial por separado.
  async update(employee: Employee, options: { laborChange?: EmployeeLaborChange } = {}) {
    await apiRequest(`/employees/${employee.id}`, {
      method: "PATCH",
      body: { ...(await mapEmployeeToApi(employee, "update")), ...(options.laborChange ? { laborChange: options.laborChange } : {}) },
    });
    // Un cambio de datos laborales desde una fecha puede reinterpretar la cobertura de novedades (alcance de reglas).
    await Promise.all([invalidateEmployeeDependentCaches("employee updated"), invalidateNoveltyCoverageDerivedCaches("employee updated")]);
    // El PATCH confirma y audita los campos modificables. La pantalla ya tiene
    // el overview completo; conservarlo evita pedir o reconstruir relaciones
    // que este guardado general no modifica.
    return employee;
  },
  async updateAddress(employee: Employee) {
    const response = await apiRequest<ApiEmployeeItemResponse>(`/employees/${employee.id}/address`, {
      method: "PUT",
      body: addressPayload(employee),
    });
    await invalidateEmployeeDependentCaches("employee address updated");
    return mapEmployeeFromApi(response.data);
  },
  async updateTransport(employee: Employee) {
    const response = await apiRequest<ApiEmployeeItemResponse>(`/employees/${employee.id}/transport`, {
      method: "PUT",
      body: transportPayload(employee),
    });
    await invalidateEmployeeDependentCaches("employee transport updated");
    return mapEmployeeFromApi(response.data);
  },
  async replaceAssignments(employee: Employee) {
    const response = await apiRequest<ApiEmployeeItemResponse>(`/employees/${employee.id}/assignments`, {
      method: "PUT",
      body: assignmentsPayload(employee),
    });
    await invalidateEmployeeDependentCaches("employee assignments updated");
    return mapEmployeeFromApi(response.data);
  },
  async replaceHourConcepts(employee: Employee) {
    const response = await apiRequest<ApiEmployeeItemResponse>(`/employees/${employee.id}/hour-concepts`, {
      method: "PUT",
      body: await hourConceptsPayload(employee),
    });
    await invalidateEmployeeDependentCaches("employee hour concepts updated");
    return mapEmployeeFromApi(response.data);
  },
  async createLaborMovement(
    employeeId: string,
    input: { type: "ALTA" | "BAJA"; effectiveFrom: string; reason: string; observation?: string | null },
  ) {
    const response = await apiRequest<ApiEmployeeItemResponse>(`/employees/${employeeId}/labor-movements`, {
      method: "POST",
      body: input,
    });
    await Promise.all([invalidateEmployeeDependentCaches("employee labor movement created"), invalidateNoveltyCoverageDerivedCaches("employee labor movement created")]);
    return mapEmployeeFromApi(response.data);
  },
  async syncLaborStatuses() {
    const response = await apiRequest<ApiLaborStatusSyncResponse>("/employees/sync-labor-statuses", {
      method: "POST",
    });
    await invalidateEmployeeDependentCaches("labor statuses synced");
    return response.data;
  },
};
