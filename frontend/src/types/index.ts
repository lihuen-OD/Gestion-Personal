export type Role = "Nivel 1 - RRHH" | "Nivel 2 - Supervisión / Gestión" | "Nivel 3 - Administrativo de Carga Horaria";
export type EmployeeStatus = "Activo" | "Inactivo";
export type TimeStatus = "Pendiente" | "Borrador" | "En revisión" | "Devuelto" | "Aprobado" | "Rechazado" | "Cerrado" | "Exportado";
export type ChangeSection = "INFORMACION_GENERAL" | "CONTACTO_DOMICILIO" | "DATOS_LABORALES" | "RESPONSABLES" | "TRANSPORTE" | "CONFIGURACION_HORARIA" | "NOVEDADES" | "DOCUMENTACION";
export type FieldHistorySection = "INFORMACION_GENERAL" | "CONTACTO_DOMICILIO" | "DATOS_LABORALES" | "RESPONSABLES_ASIGNACIONES" | "TRANSPORTE" | "CONFIGURACION_HORARIA_LIQUIDACION";
export type LaborMovementType = "ALTA" | "BAJA";

export interface User {
  id: string; name: string; email: string; password: string; role: Role; status: "Activo" | "Inactivo";
  company?: string; sector?: string; employeeId?: string; employeeName?: string;
  /** Nivel 2: ids de los Nivel 3 (responsables de carga) que supervisa. */
  supervisedUserIds?: string[];
  supervisedUsers?: UserSupervisionPerson[];
  /** Nivel 3: los Nivel 2 que lo supervisan. */
  supervisorUsers?: UserSupervisionPerson[];
  /**
   * R8: grupos de turnos a enviar (sólo Nivel 2). `undefined` = no se tocaron
   * y el backend los conserva; `[]` los quita todos. Nunca viene del backend.
   */
  shiftGroupIds?: string[];
  /** R8: grupos de turnos asignados (Nivel 2, o Nivel 3 restringido). */
  shiftGroups?: UserShiftGroup[];
  /**
   * Nivel 3: `true` = sólo ve los legajos de los grupos de `shiftGroups`
   * (vacío = ninguno); `false` = hereda todos los de sus Nivel 2. En el
   * borrador del formulario, `undefined` = no se tocó (el backend la conserva).
   */
  shiftGroupScopeRestricted?: boolean;
  /** R8: grupos heredados (Nivel 3), con los Nivel 2 activos de los que provienen. */
  inheritedShiftGroups?: UserInheritedShiftGroup[];
  /**
   * R8: alcance por grupo de turnos de la sesión (login y `/auth/me`). Sólo
   * sirve para mostrar u ocultar acciones: el backend decide siempre.
   */
  shiftGroupAccess?: ShiftGroupAccess;
}

export interface ShiftGroupAccess {
  all: boolean;
  groupIds: string[];
}

export interface UserShiftGroup {
  id: string; code: string; name: string; status: "Activo" | "Inactivo";
}

export interface UserInheritedShiftGroup {
  group: UserShiftGroup;
  viaSupervisors: Array<{ id: string; name: string; email: string }>;
}

export interface UserSupervisionPerson {
  id: string; name: string; email: string; status: "Activo" | "Inactivo";
}

export interface Employee {
  id: string; legajo: string; legajoInterno: string; legajoFinnegans?: string; lastName: string; firstName: string; dni: string; cuil: string; birthDate: string;
  gender: string; civilStatus: string; nationality: string; phone: string; mobile: string; email: string;
  address: string; addressStreet: string; addressNumber: string; city: string; department: string; province: string; zip: string; domicilio: EmployeeAddress; emergencyContact: string; emergencyRelation: string; emergencyPhone: string;
  company: string; companies?: string[]; businessUnit: string; establishment: string; costCenter: string; sector: string; position: string; positionId?: string; puestoId?: string; puestoNombre?: string;
  receiptCategory: string; internalCategory: string; agreement: string; healthInsurance: string; directManager: string; directManagers?: string[]; timeResponsible: string; timeResponsibles?: string[]; timeResponsibleUserIds?: string[];
  startDate: string; endDate?: string; exitReason?: string; transport: boolean; transportLocality?: string; transportRoute: string; transportNotes: string; enabledHours: string[];
  enabledHourConcepts?: Array<HourConcept & { enabled: true }>;
  status: EmployeeStatus;
  laborMovements?: LaborMovement[];
  createdAt?: string; updatedAt?: string;
  directManagerFrom: string; directManagerTo?: string; directManagerStatus: string; directManagerNotes: string;
  timeResponsibleRole: string; timeResponsibleFrom: string; timeResponsibleTo?: string; timeResponsibleStatus: string; timeResponsibleNotes: string;
  mapLocation: string; locationMap: EmployeeLocationMap; novelties: string[]; documents: string[]; historyEvents: EmployeeHistoryEvent[]; audit: string[]; routeHistory: string[];
  /** A7: sólo en listado/organigrama. Alcances del puesto (contexto, nunca dato propio del legajo). */
  positionScopeCount?: number;
  positionScopes?: Array<{ level: "COMPANY" | "BUSINESS_UNIT" | "SECTOR" | "AREA"; nodeId: string; name: string }>;
  /** A7: ubicaciones vigentes hoy (Argentina). `establishments` ya trae sus unidades específicas: "La Suiza (Lote Norte)". */
  currentWorkLocations?: Array<{ zoneId: string; zoneName: string; provinceName?: string; establishments: string[] }>;
  /** A7: cantidad de ubicaciones vigentes o futuras (no finalizadas). */
  openWorkLocationCount?: number;
}

export interface EmployeeLocationMap {
  lat: number | null; lng: number | null; source: "MOCK" | "MANUAL" | "API"; label: string;
}

export interface EmployeeAddress {
  calle: string; numero: string; provinciaId: string; provinciaNombre: string; departamentoId: string; departamentoNombre: string; localidadId: string; localidadNombre: string; codigoPostal: string; ubicacionMapa: EmployeeLocationMap;
  referencia?: string; direccionNormalizada?: string; fuenteGeocoding?: "GEOREF" | "LOCALITY_CENTER" | "MANUAL_MARKER" | "NOT_FOUND"; precisionGeocoding?: number;
}

export interface EmployeeHistoryEvent {
  id: string; date: string; type: string; description: string; user: string;
}

export interface LaborMovement {
  id: string; type: LaborMovementType; effectiveFrom: string; reason: string; observation?: string; createdAt: string; createdByUserId: string; createdByUserName: string;
}

export interface EmployeeFieldHistoryRecord {
  id: string; employeeId: string; section: FieldHistorySection; field: string; fieldLabel: string; oldValue: string | null; newValue: string;
  effectiveFrom: string; reason: string; createdAt: string; createdByUserId: string; createdByUserName: string;
}

export interface EmployeeBlockHistoryRecord {
  id: string; employeeId: string; section: FieldHistorySection; block: string; blockLabel: string; oldValue: string | null; newValue: string;
  effectiveFrom: string; reason: string; createdAt: string; createdByUserId: string; createdByUserName: string;
}

export interface TimeEntry {
  id: string; employeeId: string; period: string; day: number; type: string; hours: number; notes?: string; status: TimeStatus;
  date?: string; startTime?: string; endTime?: string; totalMinutes?: number; origin?: "MANUAL" | "BIOTIME" | "CORRECCION_MANUAL" | "NOVEDAD"; createdBy?: string; updatedBy?: string;
  // Canal que fijó las horas (WorkShiftSource; null = carga manual) y jornada
  // de origen: distinguen la fila automática de 0 h de un vencimiento sin salida.
  source?: string | null; workShiftId?: string | null;
  conceptId?: string; isSpecial?: boolean; finnegansCode?: string; exportToFinnegans?: boolean;
  employeeLegajo?: string; employeeName?: string;
  // Etapa 11B: Hora Especial (DoubleHourRule) — deliberadamente separado de
  // `isSpecial` (Conceptos Horarios, dominio distinto, ver 8A/11A).
  // specialHourMultiplier=1 o ausente significa "sin regla aplicada".
  specialHourMultiplier?: number;
  specialHourRuleNames?: string[];
  specialHourConflict?: boolean;
}

export interface Novelty {
  id: string; employeeId: string; type: string; noveltyTypeId?: string; from: string; to: string; quantity: string;
  status: string; createdBy: string; documentationFileName?: string; documentationNotes?: string;
  employeeLegajo?: string; employeeName?: string;
  hoursImpact?: number;
  targetHourConceptId?: string; targetHourConceptName?: string;
  exportsToFinnegans?: boolean; finnegansCode?: string; finnegansName?: string; valor1?: string; fechaAplicacion?: string;
  // Etapa 15L.2C: fuente de verdad del comportamiento en carga horaria.
  timeEntryBehavior?: "NO_BLOQUEA" | "BLOQUEA_NUEVA_CARGA";
}

export interface AuditEntry {
  id: string; date: string; time: string; user: string; role: string; action: string; entity: string; field?: string; previous: string; next: string; reason: string;
  changes?: Array<{ field: string; label: string; previous: string; next: string }>;
}

export interface DocumentMock {
  id: string; employeeId: string; category: string; fileName: string; uploadedAt: string; expiresAt?: string; status: string; categoryId?: string; notes?: string;
  employeeLegajo?: string; employeeName?: string;
}

export interface EmployeeChangeLog {
  id: string; employeeId: string; section: ChangeSection; field: string; fieldLabel: string; oldValue: string; newValue: string;
  action: "CREATE" | "UPDATE" | "STATUS_CHANGE" | "ASSIGNMENT_CHANGE" | "DOCUMENT_UPLOAD" | "NOVELTY_CREATE";
  category?: "ALTA" | "BAJA" | "CAMBIO_LABORAL"; description?: string; reason?: string; userId: string; userName: string; createdAt: string;
}
import type { HourConcept } from "./hourConcept.types";
