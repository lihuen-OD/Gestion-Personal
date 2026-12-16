import { z } from "zod";
import { supportedPeriodSchema } from "../../shared/validation/period";
import { sortQueryShape } from "../../shared/validation/listSort";
import { employeeStructureQueryShape, refineEmployeeStructureQuery } from "../../shared/validation/employeeStructureQuery";

export const employeeStatusSchema = z.enum(["ACTIVO", "INACTIVO"]);

// "Centro de costo" no es ordenable server-side: es una relación opcional y
// Prisma no permite `nulls: "last"` sobre relaciones — en DESC los legajos
// sin centro de costo quedarían primero, rompiendo la regla de vacíos al final.
export const employeeListSortKeys = ["legajo", "cuil", "lastName", "firstName", "status"] as const;

// A7 (ORG_LOCATION_REORGANIZATION.md §16): `companyId` = empresa empleadora
// (EmployeeCompany); alcance/ubicación/recarga, con employeeStructureQueryShape.
// M2 retiró el sector anterior del legajo (`Employee.sectorId`).
export const listEmployeesQuerySchema = z.object({
  search: z.string().trim().optional(),
  status: employeeStatusSchema.optional(),
  companyId: z.string().uuid().optional(),
  costCenterId: z.string().uuid().optional(),
  ...employeeStructureQueryShape,
  page: z.coerce.number().int().positive().max(10000).default(1),
  take: z.coerce.number().int().positive().max(200).default(100),
  ...sortQueryShape(employeeListSortKeys),
}).superRefine(refineEmployeeStructureQuery);

export const listEmployeeOrgChartQuerySchema = z.object({
  search: z.string().trim().optional(),
  status: employeeStatusSchema.optional(),
  companyId: z.string().uuid().optional(),
  positionId: z.string().uuid().optional(),
  costCenterId: z.string().uuid().optional(),
  ...employeeStructureQueryShape,
  page: z.coerce.number().int().positive().max(10000).default(1),
  take: z.coerce.number().int().positive().max(1000).default(500),
}).superRefine(refineEmployeeStructureQuery);

export const listEmployeeOptionsQuerySchema = z.object({
  search: z.string().trim().optional(),
  status: employeeStatusSchema.optional(),
  companyId: z.string().uuid().optional(),
  ...employeeStructureQueryShape,
  page: z.coerce.number().int().positive().max(10000).default(1),
  take: z.coerce.number().int().positive().max(1000).default(250),
}).superRefine(refineEmployeeStructureQuery);

export const employeeAddressSchema = z.object({
  province: z.string().trim().max(120).optional().nullable(),
  department: z.string().trim().max(120).optional().nullable(),
  city: z.string().trim().max(120).optional().nullable(),
  street: z.string().trim().max(160).optional().nullable(),
  streetNumber: z.string().trim().max(40).optional().nullable(),
  postalCode: z.string().trim().max(40).optional().nullable(),
  latitude: z.number().optional().nullable(),
  longitude: z.number().optional().nullable(),
  mapLabel: z.string().trim().max(240).optional().nullable(),
});

const calendarDateKeySchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((value) => {
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}, "Fecha inválida");

export const laborMovementTypeSchema = z.enum(["ALTA", "BAJA"]);

const initialLaborMovementSchema = z.object({
  type: laborMovementTypeSchema.default("ALTA"),
  effectiveFrom: z.coerce.date(),
  reason: z.string().trim().min(2).max(180),
  observation: z.string().trim().max(600).optional().nullable(),
});

// Alta mínima: sólo legajo, DNI, nombre y apellido son obligatorios. CUIL,
// nacimiento, sexo y nacionalidad se completan después; si vienen informados
// conservan sus validaciones. `.nullable()` va por fuera de `z.coerce.date()`
// para que `null` quede null y no se convierta en 1970-01-01.
export const createEmployeeSchema = z.object({
  legajo: z.string().trim().min(1).max(40),
  legajoFinnegans: z.string().trim().max(40).optional().nullable(),
  cuil: z.string().trim().min(6).max(30).optional().nullable(),
  dni: z.string().trim().min(5).max(20),
  firstName: z.string().trim().min(2).max(100),
  lastName: z.string().trim().min(2).max(100),
  birthDate: z.coerce.date().optional().nullable(),
  gender: z.string().trim().min(1).max(40).optional().nullable(),
  civilStatus: z.string().trim().max(80).optional().nullable(),
  nationality: z.string().trim().min(1).max(80).optional().nullable(),
  email: z.string().trim().email().max(160).optional().nullable(),
  phone: z.string().trim().max(80).optional().nullable(),
  mobile: z.string().trim().max(80).optional().nullable(),
  emergencyContact: z.string().trim().max(160).optional().nullable(),
  emergencyRelation: z.string().trim().max(80).optional().nullable(),
  emergencyPhone: z.string().trim().max(80).optional().nullable(),
  status: employeeStatusSchema.default("ACTIVO"),
  positionId: z.string().uuid().optional().nullable(),
  costCenterId: z.string().uuid().optional().nullable(),
  healthInsurance: z.string().trim().max(120).optional().nullable(),
  agreement: z.string().trim().max(120).optional().nullable(),
  receiptCategory: z.string().trim().max(120).optional().nullable(),
  internalCategory: z.string().trim().max(120).optional().nullable(),
  companyIds: z.array(z.string().uuid()).default([]),
  primaryCompanyId: z.string().uuid().optional().nullable(),
  address: employeeAddressSchema.optional(),
  hourConceptIds: z.array(z.string().uuid()).max(50).optional(),
  initialLaborMovement: initialLaborMovementSchema.optional(),
});

// D-5 (ORG_LOCATION_REORGANIZATION.md §19): cambiar puesto, centro de costo o
// el conjunto de empresas empleadoras exige la fecha desde la que rige y su
// motivo. Se registran, con la historia y la auditoría, en la misma
// transacción que el cambio. Sin cambios en esas dimensiones se ignora.
export const employeeLaborChangeSchema = z.object({
  effectiveFrom: calendarDateKeySchema,
  reason: z.string().trim().min(2).max(600),
});

export const updateEmployeeSchema = createEmployeeSchema.partial().extend({
  laborChange: employeeLaborChangeSchema.optional(),
});

export const updateEmployeeContactSchema = z.object({
  email: z.string().trim().email().max(160).optional().nullable(),
  phone: z.string().trim().max(80).optional().nullable(),
  mobile: z.string().trim().max(80).optional().nullable(),
  emergencyContact: z.string().trim().max(160).optional().nullable(),
  emergencyRelation: z.string().trim().max(80).optional().nullable(),
  emergencyPhone: z.string().trim().max(80).optional().nullable(),
});

export const upsertEmployeeAddressSchema = employeeAddressSchema.refine(
  (value) =>
    Boolean(
      value.province ||
        value.department ||
        value.city ||
        value.street ||
        value.streetNumber ||
        value.postalCode ||
        value.latitude ||
        value.longitude ||
        value.mapLabel,
    ),
  { message: "At least one address field is required" },
);

export const upsertEmployeeTransportSchema = z.object({
  usesCompanyTransport: z.boolean().default(false),
  locality: z.string().trim().max(120).optional().nullable(),
  pickupAddress: z.string().trim().max(180).optional().nullable(),
  pickupReference: z.string().trim().max(180).optional().nullable(),
  busLine: z.string().trim().max(120).optional().nullable(),
  schedule: z.string().trim().max(120).optional().nullable(),
  observation: z.string().trim().max(600).optional().nullable(),
});

export const assignmentTypeSchema = z.enum(["DIRECT_MANAGER", "TIME_RESPONSIBLE"]);

export const employeeAssignmentSchema = z.object({
  type: assignmentTypeSchema,
  userId: z.string().uuid().optional().nullable(),
  personName: z.string().trim().min(2).max(160).optional().nullable(),
  role: z.string().trim().max(120).optional().nullable(),
  effectiveFrom: z.coerce.date().optional().nullable(),
  effectiveTo: z.coerce.date().optional().nullable(),
  status: z.string().trim().max(80).optional().nullable(),
  notes: z.string().trim().max(600).optional().nullable(),
}).refine((value) => Boolean(value.userId || value.personName), {
  message: "userId or personName is required",
});

export const replaceEmployeeAssignmentsSchema = z.object({
  assignments: z.array(employeeAssignmentSchema).max(20),
});

export const replaceEmployeeHourConceptsSchema = z.object({
  hourConceptIds: z.array(z.string().uuid()).max(50),
});

export const createLaborMovementSchema = z.object({
  type: laborMovementTypeSchema,
  effectiveFrom: z.coerce.date(),
  reason: z.string().trim().min(2).max(180),
  observation: z.string().trim().max(600).optional().nullable(),
});

export const documentStatusSchema = z.enum(["PENDIENTE", "VIGENTE", "POR_VENCER", "VENCIDO", "RECHAZADO"]);

export const createEmployeeDocumentSchema = z.object({
  categoryId: z.string().uuid(),
  noveltyId: z.string().uuid().optional().nullable(),
  fileName: z.string().trim().min(1).max(240),
  fileMimeType: z.string().trim().min(3).max(120),
  fileSizeBytes: z.number().int().positive().max(25 * 1024 * 1024),
  fileBase64: z.string().trim().min(1).max(35 * 1024 * 1024),
  storageKey: z.never().optional(),
  status: documentStatusSchema.default("PENDIENTE"),
  notes: z.string().trim().max(1000).optional().nullable(),
  issuedAt: z.coerce.date().optional().nullable(),
  expiresAt: z.coerce.date().optional().nullable(),
});

export const employeeHistorySectionSchema = z.enum([
  "INFORMACION_GENERAL",
  "CONTACTO_DOMICILIO",
  "DATOS_LABORALES",
  "RESPONSABLES_ASIGNACIONES",
  "TRANSPORTE",
  "CONFIGURACION_HORARIA_LIQUIDACION",
]);

export const listEmployeeHistoryQuerySchema = z.object({
  section: employeeHistorySectionSchema.optional(),
  field: z.string().trim().max(120).optional(),
  block: z.string().trim().max(120).optional(),
  take: z.coerce.number().int().positive().max(100).default(50),
});

// Etapa 14D.2.1: `positionId` es opcional, sólo compatibilidad hacia
// adelante — el frontend ya lo conoce (viene de `overview-details`) y
// pasarlo permite resolver la cadena del empleado y la del puesto en
// paralelo en vez de en serie. Sin el parámetro, el endpoint sigue
// funcionando exactamente igual que antes (comportamiento de respaldo).
export const positionValidationQuerySchema = z.object({
  positionId: z.string().trim().min(1).max(64).optional(),
});

export const employeeTimeGridQuerySchema = z.object({
  period: supportedPeriodSchema,
  // Etapa 14I.9: `z.coerce.boolean()` aplica `Boolean(valor)` de JS — como un
  // query param siempre llega como string, `Boolean("false")` da `true`
  // (cualquier string no vacío es truthy), así que `?includeDetails=false`
  // nunca desactivaba la rama pesada (novedades del período + catálogo de
  // employees.repository.ts::getTimeGridCatalogs). El preprocess mapea
  // exactamente el string `"false"` (el único valor que el único caller real,
  // EmployeeHoursPage.tsx vía `String(false)`, envía) a un booleano real
  // antes de que `coerce.boolean()` lo evalúe — ver docs/decisions/
  // TIME_GRID_CATALOG_CACHE_INVALIDATION_DIAGNOSTIC_14I8.md.
  includeDetails: z.preprocess((value) => (value === "false" ? false : value), z.coerce.boolean()).default(true),
});

// A6 (ORG_LOCATION_REORGANIZATION.md §3.3): ubicaciones de trabajo con
// vigencia. Fechas siempre como clave de calendario "YYYY-MM-DD" (nunca
// `z.coerce.date()`, que interpreta huso horario). La lista de
// establecimientos no se deduplica acá: un duplicado se rechaza en el servicio.
const workLocationReasonSchema = z.string().trim().min(2).max(600);
const workLocationNotesSchema = z.string().trim().max(600).optional().nullable();
// Cada establecimiento elegido declara su cobertura de forma explícita:
// ESTABLISHMENT = establecimiento completo (sin unidades); UNITS = sólo las
// unidades listadas (al menos una). La coherencia cobertura/unidades, la
// pertenencia y los estados se validan en employeeWorkLocations.rules.ts.
const workLocationEstablishmentSelectionSchema = z.object({
  establishmentId: z.string().uuid(),
  coverage: z.enum(["ESTABLISHMENT", "UNITS"]),
  unitIds: z.array(z.string().uuid()).max(200).default([]),
});
const workLocationEstablishmentsSchema = z.array(workLocationEstablishmentSelectionSchema).min(1).max(100);

export const createEmployeeWorkLocationSchema = z.object({
  zoneId: z.string().uuid(),
  establishments: workLocationEstablishmentsSchema,
  effectiveFrom: calendarDateKeySchema,
  effectiveTo: calendarDateKeySchema.optional().nullable(),
  reason: workLocationReasonSchema,
  notes: workLocationNotesSchema,
});

// Cambio con nueva vigencia: la ubicación indicada se cierra en D − 1 y la
// nueva arranca en D (`effectiveFrom`).
export const changeEmployeeWorkLocationSchema = createEmployeeWorkLocationSchema;

export const endEmployeeWorkLocationSchema = z.object({
  effectiveTo: calendarDateKeySchema,
  reason: workLocationReasonSchema,
});

// Corrección de un registro mal cargado: no crea vigencia nueva. Motivo de la
// corrección obligatorio; sólo se envían los datos a corregir.
export const correctEmployeeWorkLocationSchema = z.object({
  zoneId: z.string().uuid().optional(),
  establishments: workLocationEstablishmentsSchema.optional(),
  effectiveFrom: calendarDateKeySchema.optional(),
  effectiveTo: calendarDateKeySchema.optional().nullable(),
  reason: workLocationReasonSchema.optional(),
  notes: workLocationNotesSchema,
  correctionReason: workLocationReasonSchema,
});

export const upsertManualHourConceptBreakdownSchema = z.object({
  date: calendarDateKeySchema,
  hourConceptId: z.string().uuid(),
  minutes: z.number().int().min(0).max(1440),
  observation: z.string().trim().max(600).optional().nullable(),
  // Total efectivo que mostraba el editor al abrirse (opcional): si cambió,
  // 409 MANUAL_BREAKDOWN_STALE en vez de fijar un corte sobre horas no vistas.
  expectedMinutes: z.number().int().min(0).max(10080).optional().nullable(),
  expectedRevision: z.string().regex(/^[a-f0-9]{64}$/).optional(),
});

// Restaurar el cálculo automático de persona+fecha+concepto (borra la
// corrección MANUAL; docs/decisions/MANUAL_BREAKDOWN_PRECEDENCE.md).
export const revokeManualHourConceptBreakdownSchema = z.object({
  expectedRevision: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  date: calendarDateKeySchema,
  hourConceptId: z.string().uuid(),
  observation: z.string().trim().max(600).optional().nullable(),
});

export const recalculateAutomaticHourConceptBreakdownsSchema = z.object({
  period: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
});


export const createEmployeeFieldHistorySchema = z.object({
  section: employeeHistorySectionSchema,
  field: z.string().trim().min(1).max(120),
  fieldLabel: z.string().trim().min(1).max(160),
  oldValue: z.string().trim().max(2000).optional().nullable(),
  newValue: z.string().trim().min(1).max(2000),
  effectiveFrom: z.coerce.date(),
  reason: z.string().trim().min(2).max(600),
});

export const createEmployeeBlockHistorySchema = z.object({
  section: employeeHistorySectionSchema,
  block: z.string().trim().min(1).max(120),
  blockLabel: z.string().trim().min(1).max(160),
  oldValue: z.string().trim().max(2000).optional().nullable(),
  newValue: z.string().trim().min(1).max(2000),
  effectiveFrom: z.coerce.date(),
  reason: z.string().trim().min(2).max(600),
});

export type ListEmployeesQuery = z.infer<typeof listEmployeesQuerySchema>;
export type ListEmployeeOrgChartQuery = z.infer<typeof listEmployeeOrgChartQuerySchema>;
export type ListEmployeeOptionsQuery = z.infer<typeof listEmployeeOptionsQuerySchema>;
export type CreateEmployeeInput = z.infer<typeof createEmployeeSchema>;
export type UpdateEmployeeInput = z.infer<typeof updateEmployeeSchema>;
export type UpdateEmployeeContactInput = z.infer<typeof updateEmployeeContactSchema>;
export type UpsertEmployeeAddressInput = z.infer<typeof upsertEmployeeAddressSchema>;
export type UpsertEmployeeTransportInput = z.infer<typeof upsertEmployeeTransportSchema>;
export type EmployeeAssignmentInput = z.infer<typeof employeeAssignmentSchema>;
export type ReplaceEmployeeAssignmentsInput = z.infer<typeof replaceEmployeeAssignmentsSchema>;
export type ReplaceEmployeeHourConceptsInput = z.infer<typeof replaceEmployeeHourConceptsSchema>;
export type CreateLaborMovementInput = z.infer<typeof createLaborMovementSchema>;
export type CreateEmployeeDocumentInput = z.infer<typeof createEmployeeDocumentSchema>;
export type ListEmployeeHistoryQuery = z.infer<typeof listEmployeeHistoryQuerySchema>;
export type PositionValidationQuery = z.infer<typeof positionValidationQuerySchema>;
export type EmployeeTimeGridQuery = z.infer<typeof employeeTimeGridQuerySchema>;
export type UpsertManualHourConceptBreakdownInput = z.infer<typeof upsertManualHourConceptBreakdownSchema>;
export type RevokeManualHourConceptBreakdownInput = z.infer<typeof revokeManualHourConceptBreakdownSchema>;
export type WorkLocationEstablishmentSelection = z.infer<typeof workLocationEstablishmentSelectionSchema>;
export type CreateEmployeeWorkLocationInput = z.infer<typeof createEmployeeWorkLocationSchema>;
export type ChangeEmployeeWorkLocationInput = z.infer<typeof changeEmployeeWorkLocationSchema>;
export type EndEmployeeWorkLocationInput = z.infer<typeof endEmployeeWorkLocationSchema>;
export type CorrectEmployeeWorkLocationInput = z.infer<typeof correctEmployeeWorkLocationSchema>;
export type CreateEmployeeFieldHistoryInput =z.infer<typeof createEmployeeFieldHistorySchema>;
export type CreateEmployeeBlockHistoryInput = z.infer<typeof createEmployeeBlockHistorySchema>;
