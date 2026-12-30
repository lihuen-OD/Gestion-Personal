import { afterEach, describe, expect, it, vi, beforeEach } from "vitest";
import type { Mock } from "vitest";
import { Prisma } from "@prisma/client";
import { notifyManualHoursConflict } from "./manualHoursConflict";
import { env } from "../../config/env";
import { AppError } from "../../shared/errors/AppError";
import { ClockPunchCooldownConflict } from "./clockPunchCooldown";
import { prisma } from "../../shared/prisma/client";
import { resolveSpecialHourRulesByDate, timeEntriesRepository } from "./timeEntries.repository";
import { timeEntriesExportToCsv, timeEntriesService, clockAttemptHash, notifyMissingExit, resolveShiftConcept } from "./timeEntries.service";
import { employeeAccessWhere } from "../employees/employeeAccess";
import type { AttendanceObservationsQuery } from "./timeEntries.schemas";
import { evaluateShiftEntry, evaluateShiftExit, flagOpenShiftOverflowForReview, notifyClassificationAlerts } from "../shifts/workShiftEvaluationRunner";
import { resolveActiveWorkRegime } from "../work-regimes/workRegimes.service";
import { recordAttendanceIncident } from "../workforce-management/attendanceNotifications";
import { attendanceRecipients } from "../workforce-management/workforce.service";
import { auditService, clearAuditDerivedCaches } from "../audit/audit.service";
import { hourConceptsRepository } from "../hour-concepts/hourConcepts.repository";
import { automaticHourConceptBreakdownsService } from "../employees/automaticHourConceptBreakdowns.service";
import { storageService } from "../../shared/storage/storage.service";
import { loadRotationPunchContext, openBlockShiftOf } from "./clockRotation";
import { buildExpectedBlock } from "../shifts/rotationPlan";
import type { LoadedRotationTemplate } from "../shifts/rotationPlan.loader";

// R4.4: sólo la carga del contexto de rotación y la jornada abierta con bloque
// (los empleados legacy de este archivo nunca las usan).
vi.mock("../workforce-management/attendanceNotifications", () => ({ recordAttendanceIncident: vi.fn().mockResolvedValue(undefined) }));
vi.mock("./clockRotation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./clockRotation")>()),
  loadRotationPunchContext: vi.fn(),
  openBlockShiftOf: vi.fn(),
}));

vi.mock("./manualHoursConflict", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./manualHoursConflict")>()),
  notifyManualHoursConflict: vi.fn().mockResolvedValue(false),
}));

vi.mock("./timeEntries.repository", () => ({
  // PERF-5B: la salida resuelve Horas Especiales en paralelo con el upload y se
  // las pasa a closeOpenWorkShift (mockeado acá); el valor no se usa.
  resolveSpecialHourRulesByDate: vi.fn().mockResolvedValue(new Map()),
  timeEntriesRepository: {
    createOpenWorkShift: vi.fn(),
    rolloverExpiredOpenWorkShift: vi.fn(),
    closeOpenWorkShift: vi.fn(),
    findDefaultHourConcept: vi.fn(),
    findBlockingNovelty: vi.fn(),
    findClockValidationContext: vi.fn(),
    // F7: chequeo previo del cooldown; sin fichada reciente por defecto.
    findLatestClockPunchSince: vi.fn().mockResolvedValue(null),
    searchEmployeesForClock: vi.fn(),
    createClockPunchAttempt: vi.fn(),
    findClockPunchAttempt: vi.fn(),
    completeClockPunchAttempt: vi.fn(),
    failClockPunchAttempt: vi.fn(),
    findMany: vi.fn(),
    findPeriodEmployees: vi.fn(),
    findEmployeeForShift: vi.fn(),
    findOverlappingWorkShift: vi.fn(),
    createFromWorkShift: vi.fn(),
    findForExport: vi.fn(),
    findClosuresForExport: vi.fn(),
    findBreakdownsForExport: vi.fn().mockResolvedValue([]),
    findEmployeesForExport: vi.fn().mockResolvedValue([]),
    countEmployeeInScope: vi.fn(),
    findHourConceptById: vi.fn(),
    findEnabledHourConcept: vi.fn(),
    findDuplicate: vi.fn(),
    create: vi.fn(),
    findById: vi.fn(),
    update: vi.fn(),
    approve: vi.fn(),
    reject: vi.fn(),
    returnForCorrection: vi.fn(),
    // Etapa 14G.2
    homeCounts: vi.fn(),
    pendingNoveltiesCount: vi.fn(),
    attendanceObservedCount: vi.fn(),
    // Etapa 14G.3
    attendanceObservations: vi.fn(),
    // Etapa 15M.2
    findWorkShiftForAdmin: vi.fn(),
    findLockedTimeEntry: vi.fn(),
  },
}));

// Etapa 15M.2: sólo los tests de clockPhotoPunch (salida real, con evidencia
// fotográfica) llegan a este módulo — ningún test anterior en este archivo
// alcanzaba ese camino (se resolvían antes por idempotencia). Se mockea acá
// mismo, sin storage real, siguiendo el mismo criterio que
// timeEntries.attendancePunchPhoto.test.ts. F12-PERF-3: el objeto físico se
// sube antes de la transacción (uploadManagedObject); el StorageFile y su
// archive job se escriben dentro (persistManagedUploadWithArchive); una
// fichada no confirmada compensa por key (compensateManagedUpload).
vi.mock("../../shared/storage/storage.service", () => ({
  storageService: {
    uploadManagedObject: vi.fn().mockResolvedValue({ input: {}, fileName: "req.jpg", uploaded: { provider: "neon_object_storage", storageKey: "key-1" }, selectedProvider: {} }),
    persistManagedUploadWithArchive: vi.fn().mockResolvedValue({ id: "file-1", storageKey: "key-1", storageProvider: "NEON_OBJECT_STORAGE" }),
    compensateManagedUpload: vi.fn().mockResolvedValue(undefined),
  },
}));

// Etapa 15M.2 (docs/decisions/ATTENDANCE_AUTO_BREAKDOWN_SYNC_15M2.md): Motor B
// se mockea completo acá — este archivo prueba que los caminos de cierre
// LLAMAN al core de sincronización con los datos correctos (employeeId,
// período(s) derivados) y que un fallo suyo nunca se propaga, no el cálculo
// interno de Motor B en sí (ya cubierto por
// automaticHourConceptBreakdowns.service.test.ts / .repository.test.ts).
vi.mock("../employees/automaticHourConceptBreakdowns.service", () => ({
  automaticHourConceptBreakdownsService: {
    recalculateForEmployeePeriod: vi.fn().mockResolvedValue(undefined),
  },
}));

// update()/approve() leen prisma.monthlyTimeClosure directo (no hay
// repositorio intermedio para esa única consulta) — se mockea sólo ese
// método; el resto de este archivo sigue sin pegarle a una base real porque
// todo lo demás pasa por timeEntriesRepository (mockeado arriba) o por
// resolveActiveWorkRegime (mockeado abajo).
vi.mock("../../shared/prisma/client", () => ({
  prisma: {
    monthlyTimeClosure: { findUnique: vi.fn().mockResolvedValue(null) },
    // Francos del export (EMPLOYEE_DAY_OFF.md §7): sin francos por default.
    employeeDayOff: { findMany: vi.fn().mockResolvedValue([]) },
    noveltyDayCoverage: { findMany: vi.fn().mockResolvedValue([]) },
  },
}));

vi.mock("../workforce-management/workforce.service", () => ({
  attendanceRecipients: vi.fn().mockResolvedValue([]),
  notifyRrhh: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../shifts/workShiftEvaluationRunner", () => ({
  evaluateShiftEntry: vi.fn().mockResolvedValue(undefined),
  evaluateShiftExit: vi.fn().mockResolvedValue(undefined),
  notifyClassificationAlerts: vi.fn().mockResolvedValue(undefined),
  flagOpenShiftOverflowForReview: vi.fn().mockResolvedValue(undefined),
}));

// Por defecto sin régimen vigente: comportamiento igual que antes de esta
// etapa (ver política de rollover por régimen). Este archivo no mockea
// prisma directo — si no se mockeara este módulo, resolveActiveWorkRegime
// pegaría contra la base real.
vi.mock("../work-regimes/workRegimes.service", () => ({
  resolveActiveWorkRegime: vi.fn().mockResolvedValue(null),
}));

vi.mock("../audit/audit.service", () => ({
  auditService: { register: vi.fn().mockResolvedValue(null), registerWithin: vi.fn().mockResolvedValue({}) },
  clearAuditDerivedCaches: vi.fn(),
}));

// Sin reglas activas ni conceptos habilitados: ejercita a proposito el modo
// de compatibilidad hacia atras de la clasificacion (etapa de Turnos V1) en
// vez de pegarle a una base real — este archivo no mockea prisma directo.
vi.mock("../hour-concepts/hourConcepts.repository", () => ({
  hourConceptsRepository: {
    findActiveRules: vi.fn().mockResolvedValue([]),
    findEnabledConceptIds: vi.fn().mockResolvedValue(new Set()),
  },
}));

type RepoMock = {
  createOpenWorkShift: Mock;
  rolloverExpiredOpenWorkShift: Mock;
  closeOpenWorkShift: Mock;
  findDefaultHourConcept: Mock;
  findBlockingNovelty: Mock;
  findClockValidationContext: Mock;
  findLatestClockPunchSince: Mock;
  searchEmployeesForClock: Mock;
  createClockPunchAttempt: Mock;
  findClockPunchAttempt: Mock;
  completeClockPunchAttempt: Mock;
  failClockPunchAttempt: Mock;
  findMany: Mock;
  findPeriodEmployees: Mock;
  findEmployeeForShift: Mock;
  findOverlappingWorkShift: Mock;
  createFromWorkShift: Mock;
  findForExport: Mock;
  findClosuresForExport: Mock;
  findBreakdownsForExport: Mock;
  findEmployeesForExport: Mock;
  countEmployeeInScope: Mock;
  findHourConceptById: Mock;
  findEnabledHourConcept: Mock;
  findDuplicate: Mock;
  create: Mock;
  findById: Mock;
  update: Mock;
  approve: Mock;
  reject: Mock;
  returnForCorrection: Mock;
  homeCounts: Mock;
  pendingNoveltiesCount: Mock;
  attendanceObservedCount: Mock;
  attendanceObservations: Mock;
  findWorkShiftForAdmin: Mock;
  findLockedTimeEntry: Mock;
};

const repo = timeEntriesRepository as unknown as RepoMock;
const mockedRecalculateForEmployeePeriod = automaticHourConceptBreakdownsService.recalculateForEmployeePeriod as unknown as Mock;
const mockedMonthlyClosureFindUnique = prisma.monthlyTimeClosure.findUnique as unknown as Mock;
const mockedResolveActiveWorkRegime = resolveActiveWorkRegime as unknown as Mock;
const mockedFlagOpenShiftOverflowForReview = flagOpenShiftOverflowForReview as unknown as Mock;
const mockedRecordIncident = recordAttendanceIncident as unknown as Mock;
const mockedAuditRegister = auditService.register as unknown as Mock;
const mockedAuditRegisterWithin = auditService.registerWithin as unknown as Mock;
const mockedClearAuditCaches = clearAuditDerivedCaches as unknown as Mock;
const mockedNotifyClassificationAlerts = notifyClassificationAlerts as unknown as Mock;
const mockedFindActiveRules = hourConceptsRepository.findActiveRules as unknown as Mock;
const mockedFindEnabledConceptIds = hourConceptsRepository.findEnabledConceptIds as unknown as Mock;
const mockedUploadManagedObject = storageService.uploadManagedObject as unknown as Mock;
const mockedPersistManagedUploadWithArchive = storageService.persistManagedUploadWithArchive as unknown as Mock;
const mockedCompensateManagedUpload = storageService.compensateManagedUpload as unknown as Mock;
// La compensación borra el objeto subido por su key (no hay StorageFile que
// borrar: se revirtió con la transacción).
const PREPARED_UPLOAD = expect.objectContaining({ uploaded: expect.objectContaining({ storageKey: "key-1" }) });

function prismaKnownError(code: string) {
  return new Prisma.PrismaClientKnownRequestError("mock prisma error", { code, clientVersion: "0.0.0" });
}

// F12-PERF-3: la evidencia de la fichada se arma DENTRO de la transacción. El
// repositorio está mockeado: se corre el writer `prepareEvidence` que recibió
// con una tx falsa, como haría la transacción real.
const EVIDENCE_TX = { marker: "evidence-tx" };
// PERF-5A: id que la transacción le asigna al AttendancePunch antes de insertarlo.
const EVIDENCE_PUNCH_ID = "punch-evidence-id";
async function evidenceWrittenBy(repoFn: Mock, callIndex = 0) {
  const { prepareEvidence } = repoFn.mock.calls[callIndex]![0] as { prepareEvidence?: (tx: unknown, punchId: string) => Promise<Record<string, any>> };
  expect(prepareEvidence).toEqual(expect.any(Function));
  return prepareEvidence!(EVIDENCE_TX, EVIDENCE_PUNCH_ID);
}

// PERF-5D (docs/decisions/F12_PERF_5.md): el post-proceso de la fichada
// (alertas, avisos, adopción de turno, Motor B) se encola en su transacción.
// Igual que la evidencia, se corre el writer `postProcess` que recibió el
// repositorio (mockeado) con una tx falsa y se devuelve la fila encolada.
type EnqueuedPostProcessJob = { attendancePunchId: string; workShiftId: string; employeeId: string; kind: string; periods: string[]; payload: Record<string, any> };
async function postProcessJobWrittenBy(repoFn: Mock, created: { attendancePunchId: string; workShiftId: string }, callIndex = 0): Promise<EnqueuedPostProcessJob> {
  const { postProcess } = repoFn.mock.calls[callIndex]![0] as { postProcess?: (tx: unknown, created: unknown) => Promise<unknown> };
  expect(postProcess).toEqual(expect.any(Function));
  const create = vi.fn().mockResolvedValue({ id: "job-1" });
  await postProcess!({ clockPunchPostProcessJob: { create } }, { attendancePunchId: created.attendancePunchId, workShift: { id: created.workShiftId } });
  expect(create).toHaveBeenCalledTimes(1);
  return create.mock.calls[0]![0].data as EnqueuedPostProcessJob;
}

// F6: id del ClockDevice autenticado; en producción sale de requireClockDevice.
const CLOCK_DEVICE_ID = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const OTHER_CLOCK_DEVICE_ID = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
// F7: el canal lo decide la ruta. Desde F11 la única es /api/clock (KIOSK):
// los tests anteriores a F7, que usaban el alias legacy (PUBLIC_CLOCK_PHOTO),
// usan este origen con otro nombre de dispositivo.
const RECEPTION_CLOCK_ORIGIN = { device: { id: CLOCK_DEVICE_ID, name: "Recepción" }, source: "KIOSK" } as const;
const KIOSK_CLOCK_ORIGIN = { device: { id: CLOCK_DEVICE_ID, name: "Pañol 01" }, source: "KIOSK" } as const;

const activeEmployee = {
  id: "employee-1",
  legajo: "100",
  dni: "30000000",
  cuil: "20300000001",
  firstName: "Ana",
  lastName: "Gomez",
  status: "ACTIVO",
};

beforeEach(() => {
  vi.clearAllMocks();
  // Etapa 15E.2: default seguro para todos los tests de exportByPerson que
  // no ejercitan específicamente el gate de cierre — cualquier employeeId
  // consultado resuelve como si tuviera un cierre CERRADO para el período,
  // así los tests existentes (previos a 15E.2) no necesitan mockear esto
  // uno por uno. Los tests que sí prueban el bloqueo lo sobreescriben.
  repo.findClosuresForExport.mockImplementation(async (employeeIds: string[]) =>
    employeeIds.map((employeeId) => ({ employeeId, status: "CERRADO" })),
  );
  repo.findBreakdownsForExport.mockResolvedValue([]);
  repo.findEmployeesForExport.mockResolvedValue([]);
});

describe("timeEntriesService DTO operativo Nivel 3", () => {
  const cargaUser = { id: "user-carga", role: "NIVEL_3_CARGA_HORARIA" } as Express.AuthUser;
  const operationalEmployee = {
    id: "employee-1",
    legajo: "100",
    firstName: "Ana",
    lastName: "Gomez",
    status: "ACTIVO",
    dni: "30000000",
    cuil: "20300000001",
    sector: { name: "Administración" },
    costCenter: { name: "Central" },
    position: { name: "Administrativa" },
  };

  it("GET lógico de time entries no devuelve DNI/CUIL", async () => {
    repo.findMany.mockResolvedValue([[{ id: "entry-1", employee: operationalEmployee }], 1]);

    const result = await timeEntriesService.list({ page: 1, take: 25 } as never, cargaUser);

    expect(result.items[0]?.employee).toMatchObject({ legajo: "100", firstName: "Ana", lastName: "Gomez" });
    expect(result.items[0]?.employee).not.toHaveProperty("dni");
    expect(result.items[0]?.employee).not.toHaveProperty("cuil");
  });

  it("period-employees mantiene estructura operativa sin DNI/CUIL", async () => {
    repo.findPeriodEmployees.mockResolvedValue({
      items: [{ employee: operationalEmployee, summary: { total: 8 } }],
      total: 1,
    });

    const result = await timeEntriesService.periodEmployees({ period: "2026-08", page: 1, take: 25 } as never, cargaUser);

    expect(result.items[0]?.employee).toMatchObject({
      legajo: "100",
      sector: { name: "Administración" },
      costCenter: { name: "Central" },
      position: { name: "Administrativa" },
    });
    expect(result.items[0]?.employee).not.toHaveProperty("dni");
    expect(result.items[0]?.employee).not.toHaveProperty("cuil");
  });
});

describe("create — carga manual de la grilla: Hora normal es universal (bug fichador/grilla)", () => {
  const rrhhUser = { id: "user-rrhh", role: "NIVEL_1_RRHH" } as Express.AuthUser;
  const normalConcept = {
    id: "hour-concept-normal",
    code: "HC-NORMAL",
    name: "Hora normal",
    status: "ACTIVO",
    systemRole: "NORMAL_BASE",
  };
  const overtimeConcept = {
    id: "hour-concept-overtime",
    code: "HC-EXTRA",
    name: "Hora extra",
    status: "ACTIVO",
    systemRole: null,
  };
  const createInput = { employeeId: "employee-1", hourConceptId: normalConcept.id, date: new Date("2026-08-10T00:00:00Z"), hours: 8 };
  const createdEntry = { id: "entry-1", hours: 8, employee: { legajo: "100" } };

  beforeEach(() => {
    repo.countEmployeeInScope.mockResolvedValue(1);
    repo.findBlockingNovelty.mockResolvedValue(null);
    repo.findDuplicate.mockResolvedValue(null);
    repo.create.mockResolvedValue(createdEntry);
  });

  it("un empleado sin ningún EmployeeHourConcept asignado puede cargar Hora normal manualmente", async () => {
    repo.findHourConceptById.mockResolvedValue(normalConcept);

    const result = await timeEntriesService.create(createInput, rrhhUser);

    expect(result).toBe(createdEntry);
    expect(repo.create).toHaveBeenCalledWith(createInput, rrhhUser.id, rrhhUser.id);
  });

  it("cargar Hora normal no consulta ni requiere EmployeeHourConcept", async () => {
    repo.findHourConceptById.mockResolvedValue(normalConcept);

    await timeEntriesService.create(createInput, rrhhUser);

    expect(repo.findEnabledHourConcept).not.toHaveBeenCalled();
  });

  it("cargar Hora normal crea el TimeEntry correspondiente", async () => {
    repo.findHourConceptById.mockResolvedValue(normalConcept);

    await timeEntriesService.create(createInput, rrhhUser);

    expect(repo.create).toHaveBeenCalledTimes(1);
    expect(repo.create).toHaveBeenCalledWith(expect.objectContaining({ hourConceptId: normalConcept.id, hours: 8 }), rrhhUser.id, rrhhUser.id);
  });

  it("cargar Hora normal no crea ningún HourConceptBreakdown", async () => {
    repo.findHourConceptById.mockResolvedValue(normalConcept);

    await timeEntriesService.create(createInput, rrhhUser);

    // El repositorio de time-entries no expone ninguna operación de breakdown:
    // sólo se invoca timeEntriesRepository.create (TimeEntry), nada más.
    const calledMethods = Object.entries(repo)
      .filter(([, mock]) => (mock as Mock).mock.calls.length > 0)
      .map(([name]) => name);
    expect(calledMethods).not.toContain("createManualHourConceptBreakdown");
    expect(calledMethods.sort()).toEqual(["countEmployeeInScope", "create", "findBlockingNovelty", "findDuplicate", "findHourConceptById"]);
  });

  it("un concepto adicional NO habilitado para el legajo sigue rechazado", async () => {
    repo.findHourConceptById.mockResolvedValue(overtimeConcept);
    repo.findEnabledHourConcept.mockResolvedValue(null);

    await expect(
      timeEntriesService.create({ ...createInput, hourConceptId: overtimeConcept.id }, rrhhUser),
    ).rejects.toMatchObject({ code: "HOUR_CONCEPT_NOT_ENABLED", statusCode: 400 });
    expect(repo.create).not.toHaveBeenCalled();
  });

  it("un concepto adicional habilitado para el legajo sigue funcionando", async () => {
    repo.findHourConceptById.mockResolvedValue(overtimeConcept);
    repo.findEnabledHourConcept.mockResolvedValue({ hourConcept: overtimeConcept });

    const result = await timeEntriesService.create({ ...createInput, hourConceptId: overtimeConcept.id }, rrhhUser);

    expect(result).toBe(createdEntry);
    expect(repo.findEnabledHourConcept).toHaveBeenCalledWith(createInput.employeeId, overtimeConcept.id);
  });

  it("Hora normal se identifica por systemRole=NORMAL_BASE, no por el nombre visible del concepto", async () => {
    // Mismo systemRole, nombre distinto al literal "Hora normal": igual debe
    // saltear la validación de EmployeeHourConcept.
    repo.findHourConceptById.mockResolvedValue({ ...normalConcept, name: "Jornada base" });

    await timeEntriesService.create(createInput, rrhhUser);

    expect(repo.findEnabledHourConcept).not.toHaveBeenCalled();
    expect(repo.create).toHaveBeenCalledTimes(1);
  });

  it("el error 'tipo de hora no habilitado' no aplica a Hora normal aunque el empleado no tenga conceptos adicionales", async () => {
    repo.findHourConceptById.mockResolvedValue(normalConcept);
    repo.findEnabledHourConcept.mockResolvedValue(null);

    await expect(timeEntriesService.create(createInput, rrhhUser)).resolves.toBe(createdEntry);
  });
});

describe("create — flujo de aprobación por rol (Etapa 6L.3)", () => {
  const nivel2User = { id: "user-n2", role: "NIVEL_2_SUPERVISION" } as Express.AuthUser;
  const nivel3User = { id: "user-n3", role: "NIVEL_3_CARGA_HORARIA" } as Express.AuthUser;
  const normalConcept = { id: "hour-concept-normal", code: "HC-NORMAL", name: "Hora normal", status: "ACTIVO", systemRole: "NORMAL_BASE" };
  const createInput = { employeeId: "employee-1", hourConceptId: normalConcept.id, date: new Date("2026-08-10T00:00:00Z"), hours: 8 };
  const createdEntry = { id: "entry-1", hours: 8, employee: { legajo: "100" } };

  beforeEach(() => {
    repo.countEmployeeInScope.mockResolvedValue(1);
    repo.findHourConceptById.mockResolvedValue(normalConcept);
    repo.findBlockingNovelty.mockResolvedValue(null);
    repo.findDuplicate.mockResolvedValue(null);
    repo.create.mockResolvedValue(createdEntry);
  });

  it("RRHH crea Hora normal y queda aprobada/aplicada directamente: pasa su propio id como autoApprovedByUserId", async () => {
    const rrhhUser = { id: "user-rrhh", role: "NIVEL_1_RRHH" } as Express.AuthUser;

    await timeEntriesService.create(createInput, rrhhUser);

    expect(repo.create).toHaveBeenCalledWith(createInput, rrhhUser.id, rrhhUser.id);
  });

  it("Nivel 2 crea Hora normal efectiva al guardar (sin revisión posterior)", async () => {
    await timeEntriesService.create(createInput, nivel2User);

    expect(repo.create).toHaveBeenCalledWith(createInput, nivel2User.id, nivel2User.id);
  });

  it("Nivel 3 crea Hora normal efectiva al guardar (sin revisión posterior)", async () => {
    await timeEntriesService.create(createInput, nivel3User);

    expect(repo.create).toHaveBeenCalledWith(createInput, nivel3User.id, nivel3User.id);
  });
});

/**
 * Etapa 15E (docs/decisions/TIME_CLOSURE_CONSISTENCY_15E.md): P0 detectado
 * en 15A — create() no consultaba MonthlyTimeClosure en absoluto, así que
 * cualquier rol (RRHH incluido) podía cargar una hora nueva sobre un
 * período ya enviado/aprobado/con corrección pendiente. A diferencia de
 * update(), create() no tiene ninguna vía de corrección formal para dar de
 * alta una fila nueva ahí, así que el bloqueo es total y sin excepción de
 * rol — ni siquiera RRHH.
 */
describe("create — bloqueo por MonthlyTimeClosure (Etapa 15E)", () => {
  const rrhhUser = { id: "user-rrhh", role: "NIVEL_1_RRHH" } as Express.AuthUser;
  const nivel2User = { id: "user-n2", role: "NIVEL_2_SUPERVISION" } as Express.AuthUser;
  const nivel3User = { id: "user-n3", role: "NIVEL_3_CARGA_HORARIA" } as Express.AuthUser;
  const normalConcept = { id: "hour-concept-normal", code: "HC-NORMAL", name: "Hora normal", status: "ACTIVO", systemRole: "NORMAL_BASE" };
  const createInput = { employeeId: "employee-1", hourConceptId: normalConcept.id, date: new Date("2026-08-10T00:00:00Z"), hours: 8 };
  const createdEntry = { id: "entry-1", hours: 8, employee: { legajo: "100" } };

  beforeEach(() => {
    repo.countEmployeeInScope.mockResolvedValue(1);
    repo.findHourConceptById.mockResolvedValue(normalConcept);
    repo.findBlockingNovelty.mockResolvedValue(null);
    repo.findDuplicate.mockResolvedValue(null);
    repo.create.mockResolvedValue(createdEntry);
  });

  it.each(["CERRADO"] as const)(
    "bloquea crear una hora nueva cuando el cierre está %s, incluso para RRHH",
    async (status) => {
      mockedMonthlyClosureFindUnique.mockResolvedValue({ status });

      await expect(timeEntriesService.create(createInput, rrhhUser)).rejects.toMatchObject({
        statusCode: 409,
        code: "MONTHLY_CLOSURE_LOCKED",
      });
      expect(repo.create).not.toHaveBeenCalled();
    },
  );

  it("bloquea a Supervisión (Nivel 2) igual que a RRHH", async () => {
    mockedMonthlyClosureFindUnique.mockResolvedValue({ status: "CERRADO" });

    await expect(timeEntriesService.create(createInput, nivel2User)).rejects.toMatchObject({
      code: "MONTHLY_CLOSURE_LOCKED",
    });
    expect(repo.create).not.toHaveBeenCalled();
  });

  it("bloquea a Nivel 3 igual que a RRHH", async () => {
    mockedMonthlyClosureFindUnique.mockResolvedValue({ status: "CERRADO" });

    await expect(timeEntriesService.create(createInput, nivel3User)).rejects.toMatchObject({
      code: "MONTHLY_CLOSURE_LOCKED",
    });
    expect(repo.create).not.toHaveBeenCalled();
  });

  it.each(["ABIERTO"] as const)("permite crear cuando el cierre está %s (incluido reabierto)", async (status) => {
    mockedMonthlyClosureFindUnique.mockResolvedValue({ status });

    await expect(timeEntriesService.create(createInput, rrhhUser)).resolves.toBe(createdEntry);
  });

  it("permite crear cuando no hay ningún cierre para el período (null)", async () => {
    mockedMonthlyClosureFindUnique.mockResolvedValue(null);

    await expect(timeEntriesService.create(createInput, rrhhUser)).resolves.toBe(createdEntry);
  });

  it("consulta el cierre por employeeId + período derivado de la fecha de la carga", async () => {
    mockedMonthlyClosureFindUnique.mockResolvedValue(null);

    await timeEntriesService.create(createInput, rrhhUser);

    expect(mockedMonthlyClosureFindUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { employeeId_period: { employeeId: "employee-1", period: "2026-08" } } }),
    );
  });
});

describe("update — flujo de aprobación por rol (Etapa 6L.3)", () => {
  const rrhhUser = { id: "user-rrhh", role: "NIVEL_1_RRHH" } as Express.AuthUser;
  const nivel3User = { id: "user-n3", role: "NIVEL_3_CARGA_HORARIA" } as Express.AuthUser;
  const existingEntry = {
    id: "entry-1",
    employeeId: "employee-1",
    hourConceptId: "hour-concept-normal",
    date: new Date("2026-08-10T00:00:00Z"),
    period: "2026-08",
    status: "BORRADOR",
    createdByUserId: "user-n3",
    employee: { legajo: "100" },
  };
  const updatedEntry = { id: "entry-1", hours: 6, employee: { legajo: "100" } };

  beforeEach(() => {
    repo.findById.mockResolvedValue(existingEntry);
    repo.findHourConceptById.mockResolvedValue({ id: "hour-concept-normal", status: "ACTIVO", systemRole: "NORMAL_BASE" });
    repo.findBlockingNovelty.mockResolvedValue(null);
    repo.findDuplicate.mockResolvedValue(null);
    repo.update.mockResolvedValue(updatedEntry);
    mockedMonthlyClosureFindUnique.mockResolvedValue(null);
  });

  it("RRHH actualiza Hora normal y no queda en revisión: pasa su propio id como autoApprovedByUserId", async () => {
    const result = await timeEntriesService.update("entry-1", { hours: 6 }, rrhhUser);

    expect(result).toBe(updatedEntry);
    expect(repo.update).toHaveBeenCalledWith("entry-1", existingEntry, { hours: 6 }, rrhhUser.id);
  });

  it("Nivel 3 actualiza Hora normal y queda efectiva al guardar", async () => {
    await timeEntriesService.update("entry-1", { hours: 6 }, nivel3User);

    expect(repo.update).toHaveBeenCalledWith("entry-1", existingEntry, { hours: 6 }, nivel3User.id);
  });

  it.each([["Nivel 3", () => nivel3User], ["RRHH", () => rrhhUser]] as const)("un período CERRADO bloquea la edición de %s hasta reabrirlo", async (_label, user) => {
    mockedMonthlyClosureFindUnique.mockResolvedValue({ status: "CERRADO" });

    await expect(timeEntriesService.update("entry-1", { hours: 6 }, user())).rejects.toMatchObject({
      statusCode: 409,
      code: "PERIOD_CLOSED",
    });
    expect(repo.update).not.toHaveBeenCalled();
  });
});

// Asistencia → «Cargar horas» de un problema FALTA_SALIDA: la Carga de horas
// corrige la fila automática de 0 h que dejó el vencimiento (expireOpenWorkShifts)
// por el mismo update() de siempre. Estos tests fijan que esa corrección queda
// auditada, no duplica horas y respeta los bloqueos vigentes.
describe("update — corrección de la fila automática de 0 h de una jornada FALTA_SALIDA", () => {
  const user = { id: "user-n2", role: "NIVEL_2_SUPERVISION" } as Express.AuthUser;
  const automaticZero = {
    id: "entry-auto",
    employeeId: "employee-1",
    hourConceptId: "hour-concept-normal",
    workShiftId: "shift-fs",
    date: new Date("2026-08-27T00:00:00Z"),
    period: "2026-08",
    hours: 0,
    totalMinutes: 0,
    status: "APROBADO",
    source: "KIOSK",
    createdByUserId: null,
    observation: "0 h — Falta registrar la salida. La jornada venció y requiere revisión del encargado.",
    employee: { legajo: "100" },
  };
  const corrected = { ...automaticZero, hours: 7, totalMinutes: 420, source: "ADMIN" };

  beforeEach(() => {
    repo.findById.mockResolvedValue(automaticZero);
    repo.findHourConceptById.mockResolvedValue({ id: "hour-concept-normal", status: "ACTIVO", systemRole: "NORMAL_BASE" });
    repo.findBlockingNovelty.mockResolvedValue(null);
    repo.findDuplicate.mockResolvedValue(null);
    repo.update.mockResolvedValue(corrected);
    mockedMonthlyClosureFindUnique.mockResolvedValue(null);
  });

  it("corrige ESE registro (no crea otro) y lo audita con el antes y el después", async () => {
    await timeEntriesService.update("entry-auto", { hours: 7 }, user, { ipAddress: "127.0.0.1" } as never);

    expect(repo.update).toHaveBeenCalledWith("entry-auto", automaticZero, { hours: 7 }, user.id);
    expect(repo.create).not.toHaveBeenCalled();
    expect(auditService.register).toHaveBeenCalledWith(expect.objectContaining({
      action: "UPDATE",
      entity: "TimeEntry",
      entityId: "entry-auto",
      before: automaticZero,
      after: corrected,
    }));
  });

  it("el control de duplicados excluye al propio registro (exceptId): corregir nunca suma una segunda fila", async () => {
    await timeEntriesService.update("entry-auto", { hours: 7 }, user);
    expect(repo.findDuplicate).toHaveBeenCalledWith("employee-1", "hour-concept-normal", automaticZero.date, "entry-auto");
  });

  // El código exacto del error (duplicateTimeEntryError) se cubre en
  // timeEntries.repository.test.ts; este mock del repositorio no lo expone.
  it("si otra fila del mismo día y concepto existe, se rechaza y no se escribe ni audita", async () => {
    repo.findDuplicate.mockResolvedValue({ id: "entry-other", source: null });
    await expect(timeEntriesService.update("entry-auto", { hours: 7 }, user)).rejects.toThrow();
    expect(repo.update).not.toHaveBeenCalled();
    expect(auditService.register).not.toHaveBeenCalled();
  });

  it("período cerrado: PERIOD_CLOSED, sin escribir ni auditar", async () => {
    mockedMonthlyClosureFindUnique.mockResolvedValue({ status: "CERRADO" });
    await expect(timeEntriesService.update("entry-auto", { hours: 7 }, user)).rejects.toMatchObject({ statusCode: 409, code: "PERIOD_CLOSED" });
    expect(repo.update).not.toHaveBeenCalled();
    expect(auditService.register).not.toHaveBeenCalled();
  });

  it("día bloqueado por novedad: horas > 0 se rechazan", async () => {
    repo.findBlockingNovelty.mockResolvedValue({ noveltyType: { code: "VAC", name: "Vacaciones" } });
    await expect(timeEntriesService.update("entry-auto", { hours: 7 }, user)).rejects.toMatchObject({ code: "TIME_ENTRY_DAY_BLOCKED_BY_NOVELTY" });
    expect(repo.update).not.toHaveBeenCalled();
  });

  it("registro CERRADO: sigue sin poder editarse", async () => {
    repo.findById.mockResolvedValue({ ...automaticZero, status: "CERRADO" });
    await expect(timeEntriesService.update("entry-auto", { hours: 7 }, user)).rejects.toMatchObject({ code: "TIME_ENTRY_LOCKED" });
    expect(repo.update).not.toHaveBeenCalled();
  });
});

// Etapa 14C.2 (ampliada): create()/update() paralelizan sus validaciones
// independientes con runValidationsInPriorityOrder (Promise.allSettled), en
// vez de un await secuencial uno por uno. Estos tests fijan la garantía
// central de ese cambio: ante varias validaciones fallando a la vez, se
// sigue lanzando exactamente el mismo error que lanzaba el código secuencial
// anterior (el de mayor prioridad en la lista) — el usuario nunca ve un
// mensaje distinto sólo porque ahora corren en paralelo. También confirman
// que las validaciones de menor prioridad SÍ se ejecutan igual (no se
// cortocircuitan), que es la diferencia real con un await secuencial.
describe("create/update — orden de prioridad de errores se mantiene igual al paralelizar validaciones (Etapa 14C.2 ampliada)", () => {
  const rrhhUser = { id: "user-rrhh", role: "NIVEL_1_RRHH" } as Express.AuthUser;
  const overtimeConcept = { id: "hour-concept-overtime", code: "HC-EXTRA", name: "Hora extra", status: "ACTIVO", systemRole: null };
  const createInput = { employeeId: "employee-1", hourConceptId: overtimeConcept.id, date: new Date("2026-08-10T00:00:00Z"), hours: 8 };
  const blockingNovelty = { noveltyType: { code: "VAC", name: "Vacaciones" } };

  describe("create", () => {
    it("scope + concepto + día bloqueado + duplicado fallan a la vez: se lanza EMPLOYEE_SCOPE_FORBIDDEN (mayor prioridad), no otro", async () => {
      repo.countEmployeeInScope.mockResolvedValue(0); // ensureEmployeeScope falla (1ra prioridad)
      repo.findHourConceptById.mockResolvedValue(overtimeConcept);
      repo.findEnabledHourConcept.mockResolvedValue(null); // ensureHourConceptEnabled falla (2da)
      repo.findBlockingNovelty.mockResolvedValue(blockingNovelty); // ensureDayIsNotBlocked falla (3ra)
      repo.findDuplicate.mockResolvedValue({ id: "dup-1" }); // ensureNoDuplicate falla (4ta)

      await expect(timeEntriesService.create(createInput, rrhhUser)).rejects.toMatchObject({ code: "EMPLOYEE_SCOPE_FORBIDDEN" });
      // Las 4 se ejecutaron igual (Promise.allSettled no corta apenas una falla) —
      // es la prueba de que corren en paralelo, no secuencial con corte temprano.
      expect(repo.countEmployeeInScope).toHaveBeenCalledTimes(1);
      expect(repo.findHourConceptById).toHaveBeenCalledTimes(1);
      expect(repo.findBlockingNovelty).toHaveBeenCalledTimes(1);
      expect(repo.findDuplicate).toHaveBeenCalledTimes(1);
      expect(repo.create).not.toHaveBeenCalled();
    });

    it("scope OK pero concepto + día bloqueado + duplicado fallan: se lanza HOUR_CONCEPT_NOT_ENABLED (2da prioridad), no las de menor prioridad", async () => {
      repo.countEmployeeInScope.mockResolvedValue(1);
      repo.findHourConceptById.mockResolvedValue(overtimeConcept);
      repo.findEnabledHourConcept.mockResolvedValue(null);
      repo.findBlockingNovelty.mockResolvedValue(blockingNovelty);
      repo.findDuplicate.mockResolvedValue({ id: "dup-1" });

      await expect(timeEntriesService.create(createInput, rrhhUser)).rejects.toMatchObject({ code: "HOUR_CONCEPT_NOT_ENABLED" });
      expect(repo.create).not.toHaveBeenCalled();
    });
  });

  describe("update", () => {
    const existingEntry = {
      id: "entry-1",
      employeeId: "employee-1",
      hourConceptId: overtimeConcept.id,
      date: new Date("2026-08-10T00:00:00Z"),
      period: "2026-08",
      status: "BORRADOR",
      createdByUserId: "user-rrhh",
      employee: { legajo: "100" },
    };

    beforeEach(() => {
      repo.findById.mockResolvedValue(existingEntry);
      mockedMonthlyClosureFindUnique.mockResolvedValue(null);
    });

    it("concepto + día bloqueado + duplicado fallan a la vez: se lanza HOUR_CONCEPT_NOT_ENABLED (mayor prioridad en update)", async () => {
      repo.findHourConceptById.mockResolvedValue(overtimeConcept);
      repo.findEnabledHourConcept.mockResolvedValue(null); // ensureHourConceptEnabled falla (1ra prioridad en update)
      repo.findBlockingNovelty.mockResolvedValue(blockingNovelty); // ensureDayIsNotBlocked falla (2da)
      repo.findDuplicate.mockResolvedValue({ id: "dup-1" }); // ensureNoDuplicate falla (3ra)

      await expect(timeEntriesService.update("entry-1", { hours: 6 }, rrhhUser)).rejects.toMatchObject({
        code: "HOUR_CONCEPT_NOT_ENABLED",
      });
      expect(repo.findHourConceptById).toHaveBeenCalledTimes(1);
      expect(repo.findBlockingNovelty).toHaveBeenCalledTimes(1);
      expect(repo.findDuplicate).toHaveBeenCalledTimes(1);
      expect(repo.update).not.toHaveBeenCalled();
    });

    it("concepto OK pero día bloqueado + duplicado fallan: se lanza TIME_ENTRY_DAY_BLOCKED_BY_NOVELTY (2da prioridad en update)", async () => {
      repo.findHourConceptById.mockResolvedValue({ id: overtimeConcept.id, status: "ACTIVO", systemRole: "NORMAL_BASE" });
      repo.findBlockingNovelty.mockResolvedValue(blockingNovelty);
      repo.findDuplicate.mockResolvedValue({ id: "dup-1" });

      await expect(timeEntriesService.update("entry-1", { hours: 6 }, rrhhUser)).rejects.toMatchObject({
        code: "TIME_ENTRY_DAY_BLOCKED_BY_NOVELTY",
      });
      expect(repo.update).not.toHaveBeenCalled();
    });
  });
});


// F0 del fichador standalone (docs/decisions/FICHADOR_STANDALONE_PWA_PLAN.md):
// se retiraron los caminos legacy sin foto (clockInByEmployee/clockOutByEmployee
// y sus variantes por DNI, sin consumidores). Las reglas de ingreso/salida que
// sólo se probaban por esos caminos se prueban ahora sobre clockPhotoPunch, el
// único camino vivo — usa los mismos helpers compartidos (rollover por régimen,
// notifyMissingExit, mapeo de P2002 / WORK_SHIFT_ALREADY_CLOSED,
// evaluateShiftExitSafely), así que la cobertura no se pierde con el borrado.
describe("clockPhotoPunch — reglas de ingreso y salida (F0: antes probadas sólo por los caminos sin foto)", () => {
  const normalConcept = { id: "concept-normal", name: "Hora normal", status: "ACTIVO", systemRole: "NORMAL_BASE" };
  const excedidaShift = { id: "shift-excedida", startAt: new Date(Date.now() - 21 * 60 * 60 * 1000), hourConcept: normalConcept };
  const alertOnlyRegime = { kind: "TURNO_FLEXIBLE", alertOnOutOfShift: false, openShiftOverflowAction: "ALERT_ONLY" };

  function punch(punchType: "IN" | "OUT") {
    return {
      requestId: "44444444-4444-4444-4444-444444444444",
      employeeId: activeEmployee.id,
      punchType,
      photo: bigPhotoDataUrl(),
      faceValidationStatus: "VALID" as const,
    };
  }

  function context(workShifts: unknown[] = []) {
    return { ...activeEmployee, workShifts, hourConcepts: [] } as never;
  }

  function recentOpenShift() {
    return { id: "shift-open", startAt: new Date(Date.now() - 60 * 60_000), hourConcept: normalConcept };
  }

  function closedShiftResult() {
    const startAt = new Date(Date.now() - 60 * 60_000);
    return { workShift: { id: "shift-open", startAt, endAt: new Date(), totalMinutes: 60, endPunchId: null }, entries: [], timeSegments: [] };
  }

  beforeEach(() => {
    repo.findDefaultHourConcept.mockResolvedValue({ hourConcept: normalConcept });
    repo.findBlockingNovelty.mockResolvedValue(null);
    repo.findLockedTimeEntry.mockResolvedValue(null);
  });

  describe("ingreso", () => {
    it("crea la jornada abierta con source KIOSK cuando no hay ninguna abierta (camino feliz)", async () => {
      repo.createOpenWorkShift.mockResolvedValueOnce({ id: "shift-1", startAt: new Date(), startPunchId: null });

      const result = await timeEntriesService.clockPhotoPunch(punch("IN"), RECEPTION_CLOCK_ORIGIN, undefined, context());

      expect(result.workShift.id).toBe("shift-1");
      expect(repo.createOpenWorkShift).toHaveBeenCalledWith(expect.objectContaining({ employeeId: activeEmployee.id, source: "KIOSK" }));
    });

    it("responde 409 CLOCK_ALREADY_OPEN si ya hay una jornada abierta reciente, sin crear otra ni guardar evidencia", async () => {
      await expect(timeEntriesService.clockPhotoPunch(punch("IN"), RECEPTION_CLOCK_ORIGIN, undefined, context([recentOpenShift()]))).rejects.toMatchObject({
        statusCode: 409,
        code: "CLOCK_ALREADY_OPEN",
      });
      expect(repo.createOpenWorkShift).not.toHaveBeenCalled();
      expect(repo.rolloverExpiredOpenWorkShift).not.toHaveBeenCalled();
      expect(mockedUploadManagedObject).not.toHaveBeenCalled();
    });

    it("mapea una violación de unicidad concurrente (P2002) a 409 CLOCK_ALREADY_OPEN y compensa la evidencia ya guardada (regresión Bloque 1)", async () => {
      repo.createOpenWorkShift.mockRejectedValueOnce(prismaKnownError("P2002"));

      await expect(timeEntriesService.clockPhotoPunch(punch("IN"), RECEPTION_CLOCK_ORIGIN, undefined, context())).rejects.toMatchObject({
        statusCode: 409,
        code: "CLOCK_ALREADY_OPEN",
      });
      expect(mockedCompensateManagedUpload).toHaveBeenCalledWith(PREPARED_UPLOAD);
    });

    it("no mapea otros errores de Prisma distintos de P2002 (siguen propagándose sin transformarse en AppError)", async () => {
      repo.createOpenWorkShift.mockRejectedValueOnce(prismaKnownError("P2003"));

      let caught: unknown;
      try {
        await timeEntriesService.clockPhotoPunch(punch("IN"), RECEPTION_CLOCK_ORIGIN, undefined, context());
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
      expect(caught).not.toBeInstanceOf(AppError);
    });
  });

  describe("política de rollover por régimen (jornada abierta excedida)", () => {
    it("Caso A — sin régimen vigente: conserva el rollover automático", async () => {
      mockedResolveActiveWorkRegime.mockResolvedValueOnce(null);
      repo.rolloverExpiredOpenWorkShift.mockResolvedValueOnce({ id: "shift-new", startAt: new Date(), startPunchId: null });

      const result = await timeEntriesService.clockPhotoPunch(punch("IN"), RECEPTION_CLOCK_ORIGIN, undefined, context([excedidaShift]));

      expect(repo.rolloverExpiredOpenWorkShift).toHaveBeenCalledTimes(1);
      expect(repo.rolloverExpiredOpenWorkShift).toHaveBeenCalledWith(expect.objectContaining({ openWorkShiftId: excedidaShift.id, source: "KIOSK" }));
      expect(result).toMatchObject({ previousOpenShift: { id: excedidaShift.id, status: "FALTA_SALIDA" } });
    });

    it("Caso E — régimen ROLLOVER: conserva el rollover automático y no marca para revisión", async () => {
      mockedResolveActiveWorkRegime.mockResolvedValueOnce({ kind: "TURNO_OBLIGATORIO", alertOnOutOfShift: true, openShiftOverflowAction: "ROLLOVER" });
      repo.rolloverExpiredOpenWorkShift.mockResolvedValueOnce({ id: "shift-new", startAt: new Date(), startPunchId: null });

      const result = await timeEntriesService.clockPhotoPunch(punch("IN"), RECEPTION_CLOCK_ORIGIN, undefined, context([excedidaShift]));

      expect(repo.rolloverExpiredOpenWorkShift).toHaveBeenCalledTimes(1);
      expect(mockedFlagOpenShiftOverflowForReview).not.toHaveBeenCalled();
      expect(result).toMatchObject({ previousOpenShift: { status: "FALTA_SALIDA" } });
    });

    it("Caso D — régimen ALERT_ONLY: no hace rollover, no crea una segunda jornada, responde 409, marca para revisión y compensa la evidencia", async () => {
      mockedResolveActiveWorkRegime.mockResolvedValueOnce(alertOnlyRegime);

      await expect(timeEntriesService.clockPhotoPunch(punch("IN"), RECEPTION_CLOCK_ORIGIN, undefined, context([excedidaShift]))).rejects.toMatchObject({
        statusCode: 409,
        code: "CLOCK_ALREADY_OPEN",
      });

      expect(repo.rolloverExpiredOpenWorkShift).not.toHaveBeenCalled();
      expect(repo.createOpenWorkShift).not.toHaveBeenCalled();
      expect(mockedFlagOpenShiftOverflowForReview).toHaveBeenCalledTimes(1);
      expect(mockedFlagOpenShiftOverflowForReview).toHaveBeenCalledWith(activeEmployee.id, excedidaShift.id, expect.any(Number), expect.any(Date));
      expect(mockedCompensateManagedUpload).toHaveBeenCalledWith(PREPARED_UPLOAD);
    });

    it("Caso G — dos intentos seguidos bajo ALERT_ONLY nunca hacen rollover ni crean una segunda jornada", async () => {
      mockedResolveActiveWorkRegime.mockResolvedValueOnce(alertOnlyRegime).mockResolvedValueOnce(alertOnlyRegime);

      await expect(timeEntriesService.clockPhotoPunch(punch("IN"), RECEPTION_CLOCK_ORIGIN, undefined, context([excedidaShift]))).rejects.toMatchObject({ code: "CLOCK_ALREADY_OPEN" });
      await expect(timeEntriesService.clockPhotoPunch(punch("IN"), RECEPTION_CLOCK_ORIGIN, undefined, context([excedidaShift]))).rejects.toMatchObject({ code: "CLOCK_ALREADY_OPEN" });

      expect(repo.rolloverExpiredOpenWorkShift).not.toHaveBeenCalled();
      expect(repo.createOpenWorkShift).not.toHaveBeenCalled();
      expect(mockedFlagOpenShiftOverflowForReview).toHaveBeenCalledTimes(2); // createShiftAlert (mockeado acá) es quien deduplica por upsert
    });
  });

  // R1.1 (docs/decisions/SHIFT_ROTATION_AUDIT_PLAN.md §25.1): nuevo ingreso
  // con una jornada anterior abierta, con el caso real de Planta (José,
  // viernes A: bloques 07:00–11:00 y 19:00–07:00; olvida la salida de las
  // 11:00). COMPORTAMIENTO ACTUAL: el umbral es el fijo MAX_SHIFT_MINUTES
  // (1200 min) del servicio, no `maxAllowedMinutes` de la jornada ni el plan
  // del día; un segundo bloque programado no se distingue. R4.4: sigue así para
  // turnos fijos y no miembros; para miembros de rotación ver el bloque R4.4 de abajo.
  describe("R1.1-B — nuevo ingreso con jornada abierta (segundo bloque del día)", () => {
    const FRIDAY_0700 = new Date("2026-11-06T07:00:00.000-03:00");
    const openSince0700 = (extra: Record<string, unknown> = {}) => ({ id: "shift-0700", startAt: FRIDAY_0700, hourConcept: normalConcept, ...extra });
    const at = (minutesAfter0700: number) => new Date(FRIDAY_0700.getTime() + minutesAfter0700 * 60_000);

    beforeEach(() => vi.useFakeTimers({ toFake: ["Date"] }));
    afterEach(() => vi.useRealTimers());

    it("turnos fijos (R4.4 sólo cambia para miembros de rotación): ingreso a las 19:00 (720 min abierta) → 409 CLOCK_ALREADY_OPEN, sin crear jornada, sin rollover, sin marcar revisión y sin guardar evidencia", async () => {
      vi.setSystemTime(at(720));

      await expect(timeEntriesService.clockPhotoPunch(punch("IN"), RECEPTION_CLOCK_ORIGIN, undefined, context([openSince0700()]))).rejects.toMatchObject({ statusCode: 409, code: "CLOCK_ALREADY_OPEN" });

      expect(repo.createOpenWorkShift).not.toHaveBeenCalled();
      expect(repo.rolloverExpiredOpenWorkShift).not.toHaveBeenCalled();
      expect(mockedFlagOpenShiftOverflowForReview).not.toHaveBeenCalled();
      expect(mockedUploadManagedObject).not.toHaveBeenCalled();
    });

    it("el umbral es inclusivo: con exactamente 1200 min abierta sigue respondiendo 409", async () => {
      vi.setSystemTime(at(1200));

      await expect(timeEntriesService.clockPhotoPunch(punch("IN"), RECEPTION_CLOCK_ORIGIN, undefined, context([openSince0700()]))).rejects.toMatchObject({ code: "CLOCK_ALREADY_OPEN" });
      expect(repo.rolloverExpiredOpenWorkShift).not.toHaveBeenCalled();
    });

    it("con 1201 min abierta (sin régimen) hace rollover: la jornada vieja pasa a FALTA_SALIDA con la observación de olvido de salida", async () => {
      vi.setSystemTime(at(1201));
      mockedResolveActiveWorkRegime.mockResolvedValueOnce(null);
      repo.rolloverExpiredOpenWorkShift.mockResolvedValueOnce({ id: "shift-new", startAt: at(1201), startPunchId: null });

      const result = await timeEntriesService.clockPhotoPunch(punch("IN"), RECEPTION_CLOCK_ORIGIN, undefined, context([openSince0700()]));

      expect(repo.rolloverExpiredOpenWorkShift).toHaveBeenCalledWith(
        expect.objectContaining({ openWorkShiftId: "shift-0700", startAt: at(1201), missingOutObservation: expect.stringContaining("Olvido de salida") }),
      );
      expect(result).toMatchObject({ previousOpenShift: { id: "shift-0700", status: "FALTA_SALIDA" } });
    });

    it("con 1201 min abierta y régimen ALERT_ONLY: marca la jornada para revisión y responde 409 (sin rollover)", async () => {
      vi.setSystemTime(at(1201));
      mockedResolveActiveWorkRegime.mockResolvedValueOnce(alertOnlyRegime);

      await expect(timeEntriesService.clockPhotoPunch(punch("IN"), RECEPTION_CLOCK_ORIGIN, undefined, context([openSince0700()]))).rejects.toMatchObject({ code: "CLOCK_ALREADY_OPEN" });
      expect(mockedFlagOpenShiftOverflowForReview).toHaveBeenCalledWith(activeEmployee.id, "shift-0700", 1201, at(1201));
      expect(repo.rolloverExpiredOpenWorkShift).not.toHaveBeenCalled();
    });

    it("turnos fijos (sin cambios en R4.4): el umbral ignora `maxAllowedMinutes` de la jornada — con 300 min configurados, a los 720 min sigue respondiendo 409", async () => {
      vi.setSystemTime(at(720));

      await expect(timeEntriesService.clockPhotoPunch(punch("IN"), RECEPTION_CLOCK_ORIGIN, undefined, context([openSince0700({ maxAllowedMinutes: 300 })]))).rejects.toMatchObject({ code: "CLOCK_ALREADY_OPEN" });
      expect(repo.rolloverExpiredOpenWorkShift).not.toHaveBeenCalled();
    });
  });

  // R4.4 (SHIFT_ROTATION_AUDIT_PLAN.md §25.6): miembros de rotación — la
  // integración real está en clock/rotationClock.integration.test.ts; acá los
  // caminos que necesitan forzar una carrera o una confirmación vieja.
  describe("R4.4 — cambio de bloque y confirmación de salida (miembros de rotación)", () => {
    const FRIDAY = (time: string) => new Date(`2026-11-06T${time}:00-03:00`);
    const template = (code: string, startTime: string, endTime: string): LoadedRotationTemplate => ({
      id: `tpl-${code}`, code, startTime, endTime, crossesMidnight: endTime <= startTime, status: "ACTIVO",
      entryToleranceBeforeMinutes: 10, entryToleranceAfterMinutes: 10, exitToleranceBeforeMinutes: 20, exitToleranceAfterMinutes: 20,
      minimumMinutesForCompliance: null, maximumInformativeMinutes: null, missingOutAlertAfterMinutes: null, absoluteOpenShiftLimitMinutes: 1200,
    });
    const morning = buildExpectedBlock({ employeeId: activeEmployee.id, dateKey: "2026-11-06", blockIndex: 0, template: template("PLANTA-07-11", "07:00", "11:00"), source: "ROTATION", origin: null })!;
    const night = buildExpectedBlock({ employeeId: activeEmployee.id, dateKey: "2026-11-06", blockIndex: 1, template: template("PLANTA-19-07", "19:00", "07:00"), source: "ROTATION", origin: null })!;
    const openMorning = { id: "shift-0700", startAt: FRIDAY("07:00"), hourConcept: normalConcept, shiftTemplateId: "tpl-PLANTA-07-11", shiftTemplateSource: "ROTATION", scheduledStartAt: FRIDAY("07:00"), maxAllowedMinutes: 1200 };
    const memberContext = () => ({ ...activeEmployee, workShifts: [openMorning], hourConcepts: [], _count: { shiftRotationMemberships: 1 } }) as never;
    const openBlock = { id: "shift-0700", startAt: FRIDAY("07:00"), scheduledStartAt: FRIDAY("07:00"), maxAllowedMinutes: 1200, scheduledEndAt: FRIDAY("11:00"), template: { code: "PLANTA-07-11", startTime: "07:00", endTime: "11:00", crossesMidnight: false, exitToleranceAfterMinutes: 20 } };

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["Date"] });
      (loadRotationPunchContext as Mock).mockResolvedValue({ obligationsByDate: new Map(), blocks: [morning, night] });
      (openBlockShiftOf as Mock).mockResolvedValue(openBlock);
      mockedResolveActiveWorkRegime.mockResolvedValue(null);
    });
    afterEach(() => vi.useRealTimers());

    it("ingreso al bloque de las 19:00 con la jornada de las 07:00 abierta (720 min): cambio de bloque con el bloque congelado y su payload", async () => {
      vi.setSystemTime(FRIDAY("19:00"));
      repo.rolloverExpiredOpenWorkShift.mockResolvedValueOnce({ id: "shift-1900", startAt: FRIDAY("19:00"), startPunchId: null });
      const result = await timeEntriesService.clockPhotoPunch(punch("IN"), RECEPTION_CLOCK_ORIGIN, undefined, memberContext());
      expect(repo.rolloverExpiredOpenWorkShift).toHaveBeenCalledWith(expect.objectContaining({
        openWorkShiftId: "shift-0700",
        adoption: { shiftTemplateId: "tpl-PLANTA-19-07", shiftTemplateSource: "ROTATION", scheduledStartAt: FRIDAY("19:00"), maxAllowedMinutes: 1200, templateRulesSnapshot: expect.objectContaining({ version: 1, templateId: "tpl-PLANTA-19-07" }) },
        missingOutObservation: expect.stringContaining("Falta registrar la salida del turno de las 07:00 a las 11:00"),
      }));
      expect(result).toMatchObject({ previousOpenShift: { id: "shift-0700", status: "FALTA_SALIDA" } });
    });

    it("si el vencimiento cerró la jornada anterior en paralelo, reintenta UNA vez como apertura simple (sin error para la persona)", async () => {
      vi.setSystemTime(FRIDAY("19:00"));
      repo.rolloverExpiredOpenWorkShift.mockRejectedValueOnce(new Error("WORK_SHIFT_ALREADY_CLOSED"));
      repo.createOpenWorkShift.mockResolvedValueOnce({ id: "shift-1900", startAt: FRIDAY("19:00"), startPunchId: null });
      const result = await timeEntriesService.clockPhotoPunch(punch("IN"), RECEPTION_CLOCK_ORIGIN, undefined, memberContext());
      expect(repo.createOpenWorkShift).toHaveBeenCalledTimes(1);
      expect(repo.createOpenWorkShift).toHaveBeenCalledWith(expect.objectContaining({ adoption: expect.objectContaining({ scheduledStartAt: FRIDAY("19:00") }) }));
      expect(result).not.toHaveProperty("previousOpenShift");
    });

    it("si también falla la reapertura (otro ingreso ganó), responde el 409 legacy y limpia la evidencia", async () => {
      vi.setSystemTime(FRIDAY("19:00"));
      repo.rolloverExpiredOpenWorkShift.mockRejectedValueOnce(new Error("WORK_SHIFT_ALREADY_CLOSED"));
      repo.createOpenWorkShift.mockRejectedValueOnce(new Prisma.PrismaClientKnownRequestError("dup", { code: "P2002", clientVersion: "test" }));
      await expect(timeEntriesService.clockPhotoPunch(punch("IN"), RECEPTION_CLOCK_ORIGIN, undefined, memberContext())).rejects.toMatchObject({ code: "CLOCK_ALREADY_OPEN" });
    });

    it("salida a las 19:02: pide confirmación SIN escribir nada (ni foto); la guía queda en el error público", async () => {
      vi.setSystemTime(FRIDAY("19:02"));
      const error = await timeEntriesService.clockPhotoPunch(punch("OUT"), RECEPTION_CLOCK_ORIGIN, undefined, memberContext()).catch((caught: unknown) => caught);
      expect(error).toMatchObject({ statusCode: 409, code: "CLOCK_EXIT_CONFIRMATION_REQUIRED", clockGuidance: { kind: "EXIT_CONFIRMATION_REQUIRED", openShiftId: "shift-0700", nextBlock: { key: night.obligationKey } } });
      expect(repo.closeOpenWorkShift).not.toHaveBeenCalled();
      expect(mockedUploadManagedObject).not.toHaveBeenCalled();
    });

    it("una confirmación para OTRO bloque siguiente vuelve a preguntar; para otra jornada responde CLOCK_SHIFT_CHANGED", async () => {
      vi.setSystemTime(FRIDAY("19:02"));
      await expect(timeEntriesService.clockPhotoPunch({ ...punch("OUT"), exitConfirmation: { openShiftId: "shift-0700", nextBlockKey: "otro" } }, RECEPTION_CLOCK_ORIGIN, undefined, memberContext())).rejects.toMatchObject({ code: "CLOCK_EXIT_CONFIRMATION_REQUIRED" });
      await expect(timeEntriesService.clockPhotoPunch({ ...punch("OUT"), exitConfirmation: { openShiftId: "11111111-1111-1111-1111-111111111111", nextBlockKey: night.obligationKey } }, RECEPTION_CLOCK_ORIGIN, undefined, memberContext())).rejects.toMatchObject({ code: "CLOCK_SHIFT_CHANGED" });
      expect(repo.closeOpenWorkShift).not.toHaveBeenCalled();
    });

    // R4.5 (SHIFT_ROTATION_AUDIT_PLAN.md §25.7): jornada abierta SIN bloque.
    describe("R4.5 — ENTRADA a un bloque con una jornada abierta sin bloque", () => {
      const openUnblocked = (startAt: Date) => ({ id: "shift-early", startAt, hourConcept: normalConcept, shiftTemplateId: null, shiftTemplateSource: null, scheduledStartAt: null, maxAllowedMinutes: 1200 });
      const contextWith = (shift: ReturnType<typeof openUnblocked>) => ({ ...activeEmployee, workShifts: [shift], hourConcepts: [], _count: { shiftRotationMemberships: 1 } }) as never;

      it("abierta a las 13:00 (fuera de ventana) y ENTRADA 19:00 asignada: cambio de bloque de R4.4 — la anterior sin salida ni horas, la nueva con el bloque congelado", async () => {
        vi.setSystemTime(FRIDAY("19:00"));
        repo.rolloverExpiredOpenWorkShift.mockResolvedValueOnce({ id: "shift-1900", startAt: FRIDAY("19:00"), startPunchId: null });
        const result = await timeEntriesService.clockPhotoPunch(punch("IN"), RECEPTION_CLOCK_ORIGIN, undefined, contextWith(openUnblocked(FRIDAY("13:00"))));
        expect(repo.rolloverExpiredOpenWorkShift).toHaveBeenCalledWith(expect.objectContaining({
          openWorkShiftId: "shift-early",
          adoption: { shiftTemplateId: "tpl-PLANTA-19-07", shiftTemplateSource: "ROTATION", scheduledStartAt: FRIDAY("19:00"), maxAllowedMinutes: 1200, templateRulesSnapshot: expect.objectContaining({ version: 1, templateId: "tpl-PLANTA-19-07" }) },
          missingOutObservation: "Falta registrar la salida de la jornada iniciada a las 13:00: se registró el ingreso del turno de las 19:00. Requiere revisión.",
        }));
        expect(openBlockShiftOf).not.toHaveBeenCalled();
        const job = await postProcessJobWrittenBy(repo.rolloverExpiredOpenWorkShift, { attendancePunchId: "punch-in", workShiftId: "shift-1900" });
        expect(job).toMatchObject({ kind: "ROLLOVER_ENTRY", payload: { previousShift: { id: "shift-early" }, blockChange: { nextBlock: { obligationKey: night.obligationKey }, alertOnly: false } } });
        expect(job.payload.blockChange).not.toHaveProperty("previousBlock");
        expect(result).toMatchObject({ previousOpenShift: { id: "shift-early", status: "FALTA_SALIDA" } });
      });

      it("ALERT_ONLY: se acepta igual (como R4.4) y queda marcado en el payload", async () => {
        vi.setSystemTime(FRIDAY("19:00"));
        mockedResolveActiveWorkRegime.mockResolvedValue({ openShiftOverflowAction: "ALERT_ONLY" } as never);
        repo.rolloverExpiredOpenWorkShift.mockResolvedValueOnce({ id: "shift-1900", startAt: FRIDAY("19:00"), startPunchId: null });
        await timeEntriesService.clockPhotoPunch(punch("IN"), RECEPTION_CLOCK_ORIGIN, undefined, contextWith(openUnblocked(FRIDAY("13:00"))));
        const job = await postProcessJobWrittenBy(repo.rolloverExpiredOpenWorkShift, { attendancePunchId: "punch-in", workShiftId: "shift-1900" });
        expect(job).toMatchObject({ payload: { blockChange: { alertOnly: true } } });
      });

      it("ENTRADA que no se asigna a ningún bloque (13:30, sigue fuera de ventana): 409 de siempre, sin escribir nada", async () => {
        vi.setSystemTime(FRIDAY("13:30"));
        await expect(timeEntriesService.clockPhotoPunch(punch("IN"), RECEPTION_CLOCK_ORIGIN, undefined, contextWith(openUnblocked(FRIDAY("13:00"))))).rejects.toMatchObject({ code: "CLOCK_ALREADY_OPEN" });
        expect(repo.rolloverExpiredOpenWorkShift).not.toHaveBeenCalled();
        expect(mockedUploadManagedObject).not.toHaveBeenCalled();
      });

      it("la jornada abierta ya pertenecía a ese bloque (misma llegada: doble toque o reintento con otro requestId): 409, nunca una entrada nueva", async () => {
        vi.setSystemTime(FRIDAY("15:05"));
        await expect(timeEntriesService.clockPhotoPunch(punch("IN"), RECEPTION_CLOCK_ORIGIN, undefined, contextWith(openUnblocked(FRIDAY("15:01"))))).rejects.toMatchObject({ code: "CLOCK_ALREADY_OPEN" });
        expect(repo.rolloverExpiredOpenWorkShift).not.toHaveBeenCalled();
      });

      it("R4.5.1: miembro sin rotación efectiva en la fecha → camino legacy: sin bloque ni payload de rotación; el AuditLog conserva el diagnóstico", async () => {
        vi.setSystemTime(new Date("2026-11-07T10:00:00-03:00"));
        (loadRotationPunchContext as Mock).mockResolvedValue({ obligationsByDate: new Map(), blocks: [] });
        repo.createOpenWorkShift.mockResolvedValueOnce({ id: "shift-legacy", startAt: new Date("2026-11-07T10:00:00-03:00"), startPunchId: null });
        const memberWithoutPlan = { ...activeEmployee, workShifts: [], hourConcepts: [], _count: { shiftRotationMemberships: 1 } } as never;
        await timeEntriesService.clockPhotoPunch(punch("IN"), RECEPTION_CLOCK_ORIGIN, undefined, memberWithoutPlan);
        const call = repo.createOpenWorkShift.mock.calls[0]![0] as { adoption?: unknown };
        expect(call.adoption).toBeUndefined();
        const job = await postProcessJobWrittenBy(repo.createOpenWorkShift, { attendancePunchId: "punch-in", workShiftId: "shift-legacy" });
        expect(job).toMatchObject({ kind: "ENTRY" });
        expect(job.payload).not.toHaveProperty("rotationEntry");
      });

      it("no miembros (turnos fijos): sin cambios — jornada sin bloque abierta y nueva ENTRADA → 409", async () => {
        vi.setSystemTime(FRIDAY("19:00"));
        const fixed = { ...activeEmployee, workShifts: [openUnblocked(FRIDAY("13:00"))], hourConcepts: [], _count: { shiftRotationMemberships: 0 } } as never;
        await expect(timeEntriesService.clockPhotoPunch(punch("IN"), RECEPTION_CLOCK_ORIGIN, undefined, fixed)).rejects.toMatchObject({ code: "CLOCK_ALREADY_OPEN" });
        expect(loadRotationPunchContext).not.toHaveBeenCalled();
      });
    });
  });

  // PERF-5D: el aviso de falta de salida y la evaluación del ingreso nuevo ya
  // no corren en el request del rollover; quedan en su job durable
  // (ROLLOVER_ENTRY), probado en clockPunchPostProcess.worker.test.ts.
  describe("rollover — PERF-5D: el post-proceso se encola en la transacción, no corre en el request", () => {
    it("encola ROLLOVER_ENTRY con la jornada vencida (su startAt es el eventAt del aviso) y no notifica ni evalúa antes de responder", async () => {
      mockedResolveActiveWorkRegime.mockResolvedValueOnce(null);
      repo.rolloverExpiredOpenWorkShift.mockResolvedValueOnce({ id: "shift-new", startAt: new Date(), startPunchId: null });

      const result = await timeEntriesService.clockPhotoPunch(punch("IN"), RECEPTION_CLOCK_ORIGIN, undefined, context([excedidaShift]));

      expect(result).toMatchObject({ previousOpenShift: { status: "FALTA_SALIDA" } });
      const job = await postProcessJobWrittenBy(repo.rolloverExpiredOpenWorkShift, { attendancePunchId: "punch-in", workShiftId: "shift-new" });
      expect(job).toMatchObject({
        kind: "ROLLOVER_ENTRY",
        attendancePunchId: "punch-in",
        workShiftId: "shift-new",
        employeeId: activeEmployee.id,
        payload: { actualAt: expect.any(String), previousShift: { id: excedidaShift.id, startAt: excedidaShift.startAt.toISOString() } },
      });
      expect(job.periods).toEqual([expect.stringMatching(/^\d{4}-\d{2}$/)]);
      expect(mockedRecordIncident).not.toHaveBeenCalled();
      expect(evaluateShiftEntry).not.toHaveBeenCalled();
    });
  });

  describe("notifyMissingExit — Etapa 10E / PERF-5D", () => {
    it("por defecto sigue siendo best-effort (cron de mantenimiento): un fallo de recordAttendanceIncident no se propaga", async () => {
      mockedRecordIncident.mockRejectedValueOnce(new Error("db hiccup"));
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      await expect(notifyMissingExit(activeEmployee.id, excedidaShift.id, excedidaShift.startAt)).resolves.toBeUndefined();

      expect(errorSpy).toHaveBeenCalledWith("MISSING_EXIT_NOTIFY_FAILED", expect.objectContaining({ workShiftId: excedidaShift.id }));
      errorSpy.mockRestore();
    });

    it("desde el post-proceso durable escribe en la tx del paso con eventAt = inicio de la jornada, y con rethrow propaga el fallo (el paso se reintenta)", async () => {
      const stepTx = { systemNotification: {} };

      vi.mocked(attendanceRecipients).mockResolvedValueOnce(["rrhh", "joaquin", "eugenia"]);
      await notifyMissingExit(activeEmployee.id, excedidaShift.id, excedidaShift.startAt, { db: stepTx as never, rethrow: true });
      // FALTA_SALIDA: destinatarios (RRHH + responsables Nivel 2 + Nivel 3 heredados)
      // resueltos en la fecha de inicio de la jornada y dentro de la tx del paso.
      expect(attendanceRecipients).toHaveBeenCalledWith(activeEmployee.id, excedidaShift.startAt, stepTx);
      expect(mockedRecordIncident).toHaveBeenCalledWith(["rrhh", "joaquin", "eugenia"], { employeeId: activeEmployee.id, workShiftId: excedidaShift.id }, expect.objectContaining({ type: "FALTA_SALIDA", entityType: "WorkShift", entityId: excedidaShift.id, eventAt: excedidaShift.startAt }), stepTx);

      mockedRecordIncident.mockRejectedValueOnce(new Error("db hiccup"));
      await expect(notifyMissingExit(activeEmployee.id, excedidaShift.id, excedidaShift.startAt, { db: stepTx as never, rethrow: true })).rejects.toThrow("db hiccup");
    });
  });

  describe("salida", () => {
    it("responde 409 CLOCK_NO_OPEN_SHIFT si no hay jornada abierta, sin guardar evidencia ni cerrar nada", async () => {
      await expect(timeEntriesService.clockPhotoPunch(punch("OUT"), RECEPTION_CLOCK_ORIGIN, undefined, context())).rejects.toMatchObject({
        statusCode: 409,
        code: "CLOCK_NO_OPEN_SHIFT",
      });
      expect(repo.closeOpenWorkShift).not.toHaveBeenCalled();
      expect(mockedUploadManagedObject).not.toHaveBeenCalled();
      expect(mockedRecalculateForEmployeePeriod).not.toHaveBeenCalled();
    });

    it("mapea un cierre concurrente (WORK_SHIFT_ALREADY_CLOSED) a 409 CLOCK_ALREADY_CLOSED y compensa la evidencia (regresión Bloque 1)", async () => {
      repo.closeOpenWorkShift.mockRejectedValueOnce(new Error("WORK_SHIFT_ALREADY_CLOSED"));

      await expect(timeEntriesService.clockPhotoPunch(punch("OUT"), RECEPTION_CLOCK_ORIGIN, undefined, context([recentOpenShift()]))).rejects.toMatchObject({
        statusCode: 409,
        code: "CLOCK_ALREADY_CLOSED",
      });
      expect(mockedCompensateManagedUpload).toHaveBeenCalledWith(PREPARED_UPLOAD);
    });

    // Etapa 13B (docs/decisions/SHIFT_EXIT_CLASSIFICATION_13B.md) + PERF-5D:
    // una sola evaluación de salida con los segmentos clasificados, ahora en el
    // job durable (sin un notifyClassificationAlerts separado).
    it("encola la evaluación de salida (EXIT) con los segmentos clasificados, sin evaluarla ni notificar en el request", async () => {
      repo.closeOpenWorkShift.mockResolvedValueOnce(closedShiftResult());

      await timeEntriesService.clockPhotoPunch(punch("OUT"), RECEPTION_CLOCK_ORIGIN, undefined, context([recentOpenShift()]));

      const job = await postProcessJobWrittenBy(repo.closeOpenWorkShift, { attendancePunchId: "punch-out", workShiftId: "shift-open" });
      expect(job).toMatchObject({ kind: "EXIT", attendancePunchId: "punch-out", workShiftId: "shift-open", employeeId: activeEmployee.id });
      expect(job.payload.segments.length).toBeGreaterThan(0);
      for (const segment of job.payload.segments) expect(segment).toEqual({ startAt: expect.any(String), minutes: expect.any(Number), conceptStatus: expect.any(String) });
      expect(evaluateShiftExit).not.toHaveBeenCalled();
      expect(notifyClassificationAlerts).not.toHaveBeenCalled();
    });

    it("causa raíz del 503 reportado en POST /clock/photo-punch: la evaluación de salida ya no corre antes de responder, así que no puede afectar la salida confirmada", async () => {
      repo.closeOpenWorkShift.mockResolvedValueOnce(closedShiftResult());

      const result = await timeEntriesService.clockPhotoPunch(punch("OUT"), RECEPTION_CLOCK_ORIGIN, undefined, context([recentOpenShift()]));

      expect(result.workShift.id).toBe("shift-open");
      expect(evaluateShiftExit).not.toHaveBeenCalled();
    });
  });
});

// Contrato del empleado en /clock/* (FICHADOR_STANDALONE_PWA_PLAN.md §32,
// reemplaza la política F0 de legajo + últimos 3 dígitos del DNI): id, DNI
// completo, nombre y apellido. Nunca legajo, CUIL ni conceptos horarios.
describe("§32 — datos que el fichador expone al kiosco", () => {
  const normalConcept = { id: "concept-normal", name: "Hora normal", code: "NORMAL", kind: "NORMAL", status: "ACTIVO", systemRole: "NORMAL_BASE" };

  it("clockSearch devuelve el DNI completo, nunca el legajo ni el CUIL", async () => {
    repo.searchEmployeesForClock.mockResolvedValueOnce([activeEmployee]);

    const [employee] = await timeEntriesService.clockSearch({ search: "Gomez" });

    expect(employee).toEqual({ id: activeEmployee.id, dni: "30000000", firstName: "Ana", lastName: "Gomez", name: "Gomez, Ana" });
    expect(employee).not.toHaveProperty("legajo");
    expect(employee).not.toHaveProperty("dniSuffix");
    expect(JSON.stringify(employee)).not.toContain(activeEmployee.cuil);
  });

  it("clockSearch pasa el término tal cual al repositorio (nombre, apellido o DNI)", async () => {
    repo.searchEmployeesForClock.mockResolvedValueOnce([activeEmployee]);

    await expect(timeEntriesService.clockSearch({ search: "30000000" })).resolves.toEqual([expect.objectContaining({ dni: "30000000" })]);
    expect(repo.searchEmployeesForClock).toHaveBeenCalledWith("30000000");
  });

  it("clockStatusByEmployee expone el DNI completo pero no conceptos horarios ni el legajo", async () => {
    repo.findClockValidationContext.mockResolvedValueOnce({
      ...activeEmployee,
      workShifts: [{ id: "shift-open", startAt: new Date("2026-10-06T11:00:00.000Z"), hourConcept: normalConcept }],
      hourConcepts: [{ hourConcept: normalConcept }],
    });

    const status = await timeEntriesService.clockStatusByEmployee({ employeeId: activeEmployee.id });

    expect(status).toEqual({
      employee: { id: activeEmployee.id, dni: "30000000", firstName: "Ana", lastName: "Gomez", name: "Gomez, Ana" },
      openShift: { id: "shift-open", startAt: new Date("2026-10-06T11:00:00.000Z") },
    });
    expect(status).not.toHaveProperty("hourConcepts");
    expect(status.employee).not.toHaveProperty("legajo");
  });

  it("la respuesta de una salida no incluye los TimeEntry/TimeSegment internos", async () => {
    repo.findDefaultHourConcept.mockResolvedValue({ hourConcept: normalConcept });
    repo.findBlockingNovelty.mockResolvedValue(null);
    repo.findLockedTimeEntry.mockResolvedValue(null);
    repo.closeOpenWorkShift.mockResolvedValueOnce({
      workShift: { id: "shift-open", startAt: new Date(Date.now() - 60 * 60_000), endAt: new Date(), totalMinutes: 60, endPunchId: null },
      entries: [{ id: "entry-internal" }],
      timeSegments: [{ id: "segment-internal" }],
    });
    const input = {
      requestId: "77777777-7777-7777-7777-777777777777",
      employeeId: activeEmployee.id,
      punchType: "OUT" as const,
      photo: bigPhotoDataUrl(),
      faceValidationStatus: "VALID" as const,
    };
    const context = { ...activeEmployee, workShifts: [{ id: "shift-open", startAt: new Date(Date.now() - 60 * 60_000), hourConcept: normalConcept }], hourConcepts: [] };

    const result = await timeEntriesService.clockPhotoPunch(input, RECEPTION_CLOCK_ORIGIN, undefined, context as never);

    expect(result).not.toHaveProperty("entries");
    expect(result).not.toHaveProperty("timeSegments");
    expect(result.employee).toEqual({ id: activeEmployee.id, dni: "30000000", firstName: "Ana", lastName: "Gomez", name: "Gomez, Ana" });
    expect(result.employee).not.toHaveProperty("legajo");
  });

  it("la evidencia de la fichada lleva IP, user-agent y deviceId de la request autenticada, nunca del payload", async () => {
    repo.findDefaultHourConcept.mockResolvedValue({ hourConcept: normalConcept });
    repo.createOpenWorkShift.mockResolvedValueOnce({ id: "shift-1", startAt: new Date(), startPunchId: null });
    const input = {
      requestId: "99999999-9999-9999-9999-999999999999",
      employeeId: activeEmployee.id,
      punchType: "IN" as const,
      photo: bigPhotoDataUrl(),
      faceValidationStatus: "VALID" as const,
      // Un cliente malicioso podría mandar esto: el schema lo descarta y el
      // servicio nunca lo lee como identidad del dispositivo ni de la red.
      deviceId: OTHER_CLOCK_DEVICE_ID,
      ipAddress: "6.6.6.6",
      device: { userAgent: "spoofed-agent", platform: "iPad" },
    } as never;

    await timeEntriesService.clockPhotoPunch(input, RECEPTION_CLOCK_ORIGIN, { ipAddress: "203.0.113.7", userAgent: "kiosk-agent" }, { ...activeEmployee, workShifts: [], hourConcepts: [] } as never);

    const evidence = await evidenceWrittenBy(repo.createOpenWorkShift);
    expect(evidence).toMatchObject({ ipAddress: "203.0.113.7", userAgent: "kiosk-agent", deviceId: CLOCK_DEVICE_ID });
    expect(JSON.stringify(repo.createOpenWorkShift.mock.calls[0]![0])).not.toMatch(/spoofed-agent|6\.6\.6\.6|eeeeeeee/);
    expect(JSON.stringify(evidence)).not.toMatch(/spoofed-agent|6\.6\.6\.6|eeeeeeee/);
    // Tampoco la key del objeto: sale del dispositivo autenticado.
    expect(mockedUploadManagedObject.mock.calls[0]![0].folderSegments).toContain(CLOCK_DEVICE_ID);
    expect(mockedUploadManagedObject.mock.calls[0]![0].folderSegments).not.toContain(OTHER_CLOCK_DEVICE_ID);
  });

  it("sin user-agent en la request no toma el del body", async () => {
    repo.findDefaultHourConcept.mockResolvedValue({ hourConcept: normalConcept });
    repo.createOpenWorkShift.mockResolvedValueOnce({ id: "shift-1", startAt: new Date(), startPunchId: null });
    const input = {
      requestId: "99999999-9999-9999-9999-999999999998",
      employeeId: activeEmployee.id,
      punchType: "IN" as const,
      photo: bigPhotoDataUrl(),
      faceValidationStatus: "VALID" as const,
      device: { userAgent: "spoofed-agent" },
    };

    await timeEntriesService.clockPhotoPunch(input, RECEPTION_CLOCK_ORIGIN, { ipAddress: "203.0.113.7", userAgent: null }, { ...activeEmployee, workShifts: [], hourConcepts: [] } as never);

    expect(await evidenceWrittenBy(repo.createOpenWorkShift)).toMatchObject({ userAgent: null, deviceId: CLOCK_DEVICE_ID });
  });

  it("un intento guardado antes de F0 se proyecta al contrato público vigente (sin legajo ni datos internos)", async () => {
    repo.findClockPunchAttempt.mockResolvedValueOnce({
      requestId: "88888888-8888-8888-8888-888888888888",
      employeeId: activeEmployee.id,
      deviceId: CLOCK_DEVICE_ID,
      status: "COMPLETED",
      startedAt: new Date(),
      response: {
        employee: { id: activeEmployee.id, legajo: "100", dni: "30123456", firstName: "Ana", lastName: "Gomez", name: "Gomez, Ana" },
        workShift: { id: "shift-open", startAt: "2026-10-06T11:00:00.000Z", endAt: "2026-10-06T12:00:00.000Z", totalMinutes: 60, totalHours: 1 },
        segments: [],
        entries: [{ id: "entry-internal" }],
        timeSegments: [{ id: "segment-internal" }],
      },
    });

    const state = await timeEntriesService.clockPunchAttemptStatus("88888888-8888-8888-8888-888888888888", activeEmployee.id, CLOCK_DEVICE_ID);

    expect(state.response).toEqual({
      employee: { id: activeEmployee.id, dni: "30123456", firstName: "Ana", lastName: "Gomez", name: "Gomez, Ana" },
      workShift: { id: "shift-open", startAt: "2026-10-06T11:00:00.000Z", endAt: "2026-10-06T12:00:00.000Z", totalMinutes: 60, totalHours: 1 },
      segments: [],
    });
  });

  it("un intento guardado con el contrato F0 (legajo + dniSuffix) se devuelve sin legajo ni sufijo", async () => {
    repo.findClockPunchAttempt.mockResolvedValueOnce({
      requestId: "88888888-8888-8888-8888-888888888889",
      employeeId: activeEmployee.id,
      deviceId: CLOCK_DEVICE_ID,
      status: "COMPLETED",
      startedAt: new Date(),
      response: {
        employee: { id: activeEmployee.id, legajo: "100", dniSuffix: "456", firstName: "Ana", lastName: "Gomez", name: "Gomez, Ana" },
        workShift: { id: "shift-1", startAt: "2026-10-06T11:00:00.000Z" },
      },
    });

    const state = await timeEntriesService.clockPunchAttemptStatus("88888888-8888-8888-8888-888888888889", activeEmployee.id, CLOCK_DEVICE_ID);

    expect(state.response).toEqual({
      employee: { id: activeEmployee.id, dni: null, firstName: "Ana", lastName: "Gomez", name: "Gomez, Ana" },
      workShift: { id: "shift-1", startAt: "2026-10-06T11:00:00.000Z" },
    });
  });
});

describe("resolveShiftConcept — Etapa 6K (fichador resuelve Normal canónico, sin conceptos adicionales)", () => {
  const normalConcept = { id: "concept-normal", name: "Hora normal", status: "ACTIVO", systemRole: "NORMAL_BASE" };
  const serenoConcept = { id: "concept-sereno", name: "Sereno", status: "ACTIVO", systemRole: null };

  it("sin hourConceptId, resuelve el concepto que devuelva findDefaultHourConcept (ya filtra por systemRole NORMAL_BASE en el repositorio)", async () => {
    repo.findDefaultHourConcept.mockResolvedValue({ hourConcept: normalConcept });

    const result = await resolveShiftConcept(activeEmployee.id);

    expect(result).toEqual(normalConcept);
    expect(repo.findDefaultHourConcept).toHaveBeenCalledWith(activeEmployee.id, undefined);
  });

  it("con hourConceptId apuntando a Normal y restrictToNormalBase, lo acepta (mismo resultado que no mandar nada)", async () => {
    repo.findDefaultHourConcept.mockResolvedValue({ hourConcept: normalConcept });

    const result = await resolveShiftConcept(activeEmployee.id, normalConcept.id, { restrictToNormalBase: true });

    expect(result).toEqual(normalConcept);
  });

  it("con hourConceptId apuntando a un concepto adicional (Sereno) y restrictToNormalBase, lo rechaza explícitamente — no permite fichar como Sereno/Colectivo/Guardia", async () => {
    repo.findDefaultHourConcept.mockResolvedValue({ hourConcept: serenoConcept });

    await expect(resolveShiftConcept(activeEmployee.id, serenoConcept.id, { restrictToNormalBase: true })).rejects.toMatchObject({
      statusCode: 409,
      code: "CLOCK_HOUR_CONCEPT_NOT_ALLOWED",
    });
  });

  it("con hourConceptId apuntando a un concepto adicional pero SIN restrictToNormalBase (alta manual de RRHH), lo sigue permitiendo", async () => {
    repo.findDefaultHourConcept.mockResolvedValue({ hourConcept: serenoConcept });

    const result = await resolveShiftConcept(activeEmployee.id, serenoConcept.id);

    expect(result).toEqual(serenoConcept);
  });

  it("si el concepto no está habilitado para el empleado, sigue respondiendo WORK_SHIFT_HOUR_CONCEPT_NOT_ENABLED (comportamiento previo intacto)", async () => {
    repo.findDefaultHourConcept.mockResolvedValue(null);

    await expect(resolveShiftConcept(activeEmployee.id, "concept-inexistente", { restrictToNormalBase: true })).rejects.toMatchObject({
      statusCode: 400,
      code: "WORK_SHIFT_HOUR_CONCEPT_NOT_ENABLED",
    });
  });
});

describe("createWorkShift — alta manual RRHH ya no crea TimeEntry especiales (Etapa 6L)", () => {
  const adminUser = { id: "user-rrhh", role: "NIVEL_1_RRHH" } as Express.AuthUser;
  const normalConcept = { id: "concept-normal", name: "Hora normal", status: "ACTIVO", systemRole: "NORMAL_BASE" };
  const guardiaConcept = { id: "concept-guardia", name: "Guardia", status: "ACTIVO", systemRole: null };

  it("aunque RRHH asocie explícitamente un concepto adicional (Guardia) al alta manual, el TimeEntry generado usa Hora normal canónica, no el concepto elegido", async () => {
    repo.findEmployeeForShift.mockResolvedValue(activeEmployee);
    repo.findOverlappingWorkShift.mockResolvedValue(null);
    repo.findBlockingNovelty.mockResolvedValue(null);
    // findDefaultHourConcept se llama dos veces: una con el id explícito (Guardia,
    // para el clasificador legacy) y otra sin id (Normal, para el TimeEntry real).
    repo.findDefaultHourConcept.mockImplementation(async (_employeeId: string, hourConceptId?: string) =>
      hourConceptId ? { hourConcept: guardiaConcept } : { hourConcept: normalConcept },
    );
    repo.createFromWorkShift.mockResolvedValue({
      workShift: { id: "shift-1" },
      entries: [{ id: "entry-1", hourConceptId: normalConcept.id }],
      timeSegments: [],
    });

    const input = {
      employeeId: activeEmployee.id,
      hourConceptId: guardiaConcept.id,
      startAt: new Date("2026-08-24T13:00:00.000Z"),
      endAt: new Date("2026-08-24T17:00:00.000Z"),
      source: "ADMIN",
      confirm: true as const,
    } as unknown as Parameters<typeof timeEntriesService.createWorkShift>[0];

    await timeEntriesService.createWorkShift(input, adminUser);

    expect(repo.findDefaultHourConcept).toHaveBeenCalledWith(activeEmployee.id, guardiaConcept.id);
    expect(repo.findDefaultHourConcept).toHaveBeenCalledWith(activeEmployee.id, undefined);
    expect(repo.createFromWorkShift).toHaveBeenCalledTimes(1);
    const persistedInput = repo.createFromWorkShift.mock.calls[0]![0] as { normalHourConceptId: string; normalHourConceptName: string };
    expect(persistedInput.normalHourConceptId).toBe(normalConcept.id);
    expect(persistedInput.normalHourConceptName).toBe(normalConcept.name);
    // D7 (MANUAL_BREAKDOWN_PRECEDENCE.md): si el repositorio dejó la jornada en
    // revisión por Horas base manuales, el aviso sale igual que en el cierre manual.
    expect(notifyManualHoursConflict).toHaveBeenCalledWith("shift-1");
  });
});

// Etapa 15I (docs/decisions/ENABLED_HOUR_CONCEPT_CLASSIFICATION_15I.md):
// classifySegmentsForEmployee (no exportada) ahora filtra activeRules a sólo
// conceptos habilitados del empleado antes de clasificar. Se ejercita acá vía
// createWorkShift, el call site más directo, sin pasar por evaluateShiftExit
// (mockeado en este archivo). Jornada 18:00-03:00 ART (21:00 UTC día 1 a
// 06:00 UTC día 2) = 9h reales, cruzando medianoche Argentina — mismo caso
// numérico del pedido (Normal=3h, Sereno=6h si Sereno está habilitado).
describe("createWorkShift — Etapa 15I: candidateRules filtradas por conceptos habilitados del empleado", () => {
  const adminUser = { id: "user-rrhh", role: "NIVEL_1_RRHH" } as Express.AuthUser;
  const normalConcept = { id: "concept-normal", name: "Hora normal", status: "ACTIVO", systemRole: "NORMAL_BASE" };
  const serenoRule = { id: "rule-sereno", hourConceptId: "concept-sereno", hourConceptName: "Sereno", startTime: "21:00", endTime: "03:00", crossesMidnight: true, priority: 0 };

  function nightShiftInput() {
    return {
      employeeId: activeEmployee.id,
      startAt: new Date("2026-08-24T21:00:00.000Z"), // 18:00 ART
      endAt: new Date("2026-08-25T06:00:00.000Z"), // 03:00 ART día siguiente
      source: "ADMIN",
      confirm: true as const,
    } as unknown as Parameters<typeof timeEntriesService.createWorkShift>[0];
  }

  function setupCommonMocks() {
    repo.findEmployeeForShift.mockResolvedValue(activeEmployee);
    repo.findOverlappingWorkShift.mockResolvedValue(null);
    repo.findBlockingNovelty.mockResolvedValue(null);
    repo.findDefaultHourConcept.mockResolvedValue({ hourConcept: normalConcept });
    repo.createFromWorkShift.mockResolvedValue({
      workShift: { id: "shift-1" },
      entries: [{ id: "entry-1", hourConceptId: normalConcept.id }],
      timeSegments: [],
    });
  }

  it("10) Sereno activo globalmente pero NO habilitado para el empleado -> se filtra antes de clasificar, 100% Hora normal, sin CONCEPTO_NO_HABILITADO", async () => {
    setupCommonMocks();
    mockedFindActiveRules.mockResolvedValue([serenoRule]);
    mockedFindEnabledConceptIds.mockResolvedValue(new Set()); // sólo Hora normal.

    await timeEntriesService.createWorkShift(nightShiftInput(), adminUser);

    const persistedSegments = (repo.createFromWorkShift.mock.calls[0]![0] as { segments: Array<{ hourConceptId: string; conceptStatus: string; minutes: number }> }).segments;
    expect(persistedSegments.length).toBeGreaterThan(0);
    expect(persistedSegments.every((segment) => segment.hourConceptId === normalConcept.id)).toBe(true);
    expect(persistedSegments.every((segment) => segment.conceptStatus !== "CONCEPTO_NO_HABILITADO")).toBe(true);
    expect(persistedSegments.reduce((sum, segment) => sum + segment.minutes, 0)).toBe(540); // 9h reales, sin perder ni inventar minutos.
    // El filtro nunca consultó régimen/turno para decidir esto (independencia confirmada, ver test 12/13 abajo).
    expect(mockedResolveActiveWorkRegime).not.toHaveBeenCalled();
  });

  it("11) Sereno SÍ habilitado para el empleado -> entra como regla candidata y reparte: Hora normal=3h, Sereno=6h, total=9h", async () => {
    setupCommonMocks();
    mockedFindActiveRules.mockResolvedValue([serenoRule]);
    mockedFindEnabledConceptIds.mockResolvedValue(new Set(["concept-sereno"]));

    await timeEntriesService.createWorkShift(nightShiftInput(), adminUser);

    const persistedSegments = (repo.createFromWorkShift.mock.calls[0]![0] as { segments: Array<{ hourConceptId: string; conceptStatus: string; minutes: number }> }).segments;
    expect(persistedSegments.every((segment) => segment.conceptStatus !== "CONCEPTO_NO_HABILITADO")).toBe(true);
    const minutesByConcept = persistedSegments.reduce<Record<string, number>>((acc, segment) => {
      acc[segment.hourConceptId] = (acc[segment.hourConceptId] ?? 0) + segment.minutes;
      return acc;
    }, {});
    expect(minutesByConcept["concept-normal"]).toBe(180); // 3h
    expect(minutesByConcept["concept-sereno"]).toBe(360); // 6h
    expect(persistedSegments.reduce((sum, segment) => sum + segment.minutes, 0)).toBe(540); // 9h totales, sin duplicar ni perder.
  });

  it("12/13) el filtro no depende de turno ni de régimen — sin consultar ShiftAssignment/WorkRegime, mismo resultado con o sin régimen agrícola simulado", async () => {
    setupCommonMocks();
    mockedFindActiveRules.mockResolvedValue([serenoRule]);
    mockedFindEnabledConceptIds.mockResolvedValue(new Set()); // sin Sereno habilitado.
    // Simula un empleado con régimen (ej. agricultura) vigente — esta clasificación
    // no debería ni consultarlo: evaluateShiftEntry/evaluateShiftExit (los únicos
    // llamadores reales de resolveActiveWorkRegime) están mockeados aparte en este
    // archivo, así que createWorkShift nunca debería tocarlo.
    mockedResolveActiveWorkRegime.mockResolvedValue({ id: "regime-agro", alertOnOutOfShift: true, extendedShiftAlertMinutes: null });

    await timeEntriesService.createWorkShift(nightShiftInput(), adminUser);

    const persistedSegments = (repo.createFromWorkShift.mock.calls[0]![0] as { segments: Array<{ hourConceptId: string; conceptStatus: string; minutes: number }> }).segments;
    expect(persistedSegments.every((segment) => segment.hourConceptId === normalConcept.id)).toBe(true);
    expect(persistedSegments.every((segment) => segment.conceptStatus !== "CONCEPTO_NO_HABILITADO")).toBe(true);
    expect(mockedResolveActiveWorkRegime).not.toHaveBeenCalled(); // el régimen simulado no participa de esta clasificación.
  });

  it("14) cross-midnight: los 2 tramos de día (18:00-24:00 y 00:00-03:00) suman 9h reales, filtrado consistente en ambos", async () => {
    setupCommonMocks();
    mockedFindActiveRules.mockResolvedValue([serenoRule]);
    mockedFindEnabledConceptIds.mockResolvedValue(new Set(["concept-sereno"]));

    await timeEntriesService.createWorkShift(nightShiftInput(), adminUser);

    const persistedSegments = (repo.createFromWorkShift.mock.calls[0]![0] as { segments: Array<{ date: Date; hourConceptId: string; minutes: number }> }).segments;
    const distinctDates = new Set(persistedSegments.map((segment) => segment.date.getTime()));
    expect(distinctDates.size).toBe(2); // buildShiftSegments partió la jornada en 2 días calendario Argentina.
    expect(persistedSegments.reduce((sum, segment) => sum + segment.minutes, 0)).toBe(540);
  });
});

describe("createWorkShift — Etapa 15M.7B: Motor A respeta loadMode", () => {
  const adminUser = { id: "user-rrhh", role: "NIVEL_1_RRHH" } as Express.AuthUser;
  const normalConcept = { id: "concept-normal", name: "Hora normal", status: "ACTIVO", systemRole: "NORMAL_BASE" };
  const guardiaRule = { id: "rule-guardia", hourConceptId: "concept-guardia", hourConceptName: "Guardia", startTime: "21:00", endTime: "04:00", crossesMidnight: true, priority: 0 };

  function setup() {
    repo.findEmployeeForShift.mockResolvedValue(activeEmployee);
    repo.findOverlappingWorkShift.mockResolvedValue(null);
    repo.findBlockingNovelty.mockResolvedValue(null);
    repo.findDefaultHourConcept.mockResolvedValue({ hourConcept: normalConcept });
    repo.createFromWorkShift.mockResolvedValue({ workShift: { id: "shift-15m7b" }, entries: [], timeSegments: [] });
    mockedFindEnabledConceptIds.mockResolvedValue(new Set(["concept-guardia"]));
  }

  function crossMidnightInput() {
    return {
      employeeId: activeEmployee.id,
      startAt: new Date("2026-08-25T02:00:00.000Z"), // 23:00 ART
      endAt: new Date("2026-08-25T06:00:00.000Z"), // 03:00 ART
      source: "ADMIN",
      confirm: true as const,
    } as unknown as Parameters<typeof timeEntriesService.createWorkShift>[0];
  }

  it("Caso A/cross-midnight: MANUAL queda fuera del repositorio y toda 23:00–03:00 permanece Hora normal", async () => {
    setup();
    mockedFindActiveRules.mockResolvedValue([]); // findActiveRules excluyó Guardia MANUAL aunque su regla esté activa.

    await timeEntriesService.createWorkShift(crossMidnightInput(), adminUser);

    const segments = (repo.createFromWorkShift.mock.calls[0]![0] as { segments: Array<{ hourConceptId: string; conceptStatus: string; minutes: number }> }).segments;
    expect(segments.reduce((sum, segment) => sum + segment.minutes, 0)).toBe(240);
    expect(segments.every((segment) => segment.hourConceptId === normalConcept.id)).toBe(true);
    expect(segments.every((segment) => segment.conceptStatus !== "SUGERIDO" && segment.conceptStatus !== "CONCEPTO_NO_HABILITADO")).toBe(true);
    expect(mockedNotifyClassificationAlerts).toHaveBeenCalledWith(activeEmployee.id, "shift-15m7b", segments);
  });

  it.each(["AUTOMATIC", "BOTH"])("Caso B/C: %s conserva la clasificación SUGERIDO cross-midnight y la regla asociada", async () => {
    setup();
    mockedFindActiveRules.mockResolvedValue([guardiaRule]);
    mockedResolveActiveWorkRegime.mockResolvedValue({
      kind: "SIN_TURNO",
      alertOnOutOfShift: false,
      openShiftOverflowAction: "ROLLOVER",
      extendedShiftAlertMinutes: null,
    });

    await timeEntriesService.createWorkShift(crossMidnightInput(), adminUser);

    const segments = (repo.createFromWorkShift.mock.calls[0]![0] as { segments: Array<{ hourConceptId: string; hourConceptRuleId: string | null; conceptStatus: string; minutes: number }> }).segments;
    expect(segments.reduce((sum, segment) => sum + segment.minutes, 0)).toBe(240);
    expect(segments.every((segment) => segment.hourConceptId === "concept-guardia")).toBe(true);
    expect(segments.every((segment) => segment.conceptStatus === "SUGERIDO" && segment.hourConceptRuleId === "rule-guardia")).toBe(true);
    expect(mockedResolveActiveWorkRegime).not.toHaveBeenCalled();
  });

  it("Caso D: AUTOMATIC no habilitado sigue sin competir ni producir CONCEPTO_NO_HABILITADO", async () => {
    setup();
    mockedFindActiveRules.mockResolvedValue([guardiaRule]);
    mockedFindEnabledConceptIds.mockResolvedValue(new Set());

    await timeEntriesService.createWorkShift(crossMidnightInput(), adminUser);

    const segments = (repo.createFromWorkShift.mock.calls[0]![0] as { segments: Array<{ hourConceptId: string; conceptStatus: string; minutes: number }> }).segments;
    expect(segments.every((segment) => segment.hourConceptId === normalConcept.id)).toBe(true);
    expect(segments.every((segment) => segment.conceptStatus !== "CONCEPTO_NO_HABILITADO")).toBe(true);
  });

  it("Caso H: si el repositorio excluye A MANUAL, sólo B AUTOMATIC y C BOTH llegan a competir", async () => {
    setup();
    const automatic = { ...guardiaRule, id: "rule-b", hourConceptId: "concept-b", hourConceptName: "B", priority: 0 };
    const both = { ...guardiaRule, id: "rule-c", hourConceptId: "concept-c", hourConceptName: "C", priority: 0 };
    mockedFindActiveRules.mockResolvedValue([automatic, both]);
    mockedFindEnabledConceptIds.mockResolvedValue(new Set(["concept-a-manual", "concept-b", "concept-c"]));

    await timeEntriesService.createWorkShift(crossMidnightInput(), adminUser);

    const segments = (repo.createFromWorkShift.mock.calls[0]![0] as { segments: Array<{ hourConceptId: string; conceptStatus: string }> }).segments;
    expect(segments.some((segment) => segment.hourConceptId === "concept-a-manual")).toBe(false);
    expect(segments.every((segment) => ["concept-b", "concept-c"].includes(segment.hourConceptId))).toBe(true);
    expect(segments.every((segment) => segment.conceptStatus === "SUGERIDO")).toBe(true);
  });
});

function clockPhotoPunchInput() {
  return {
    requestId: "11111111-1111-1111-1111-111111111111",
    employeeId: activeEmployee.id,
    punchType: "IN" as const,
    hourConceptId: "concept-1",
    photo: "data:image/jpeg;base64,AAAA",
    faceValidationStatus: "VALID" as const,
  };
}

describe("clockPhotoPunchIdempotent", () => {
  it("responde con la respuesta ya guardada si el intento esta COMPLETED, sin re-ejecutar la fichada", async () => {
    const input = clockPhotoPunchInput();
    repo.findClockValidationContext.mockResolvedValue({ ...activeEmployee, workShifts: [], hourConcepts: [], attendancePunches: [] });
    const requestHash = clockAttemptHash(input);
    repo.createClockPunchAttempt.mockRejectedValue(prismaKnownError("P2002"));
    repo.findClockPunchAttempt.mockResolvedValue({
      requestId: input.requestId,
      employeeId: input.employeeId,
      deviceId: CLOCK_DEVICE_ID,
      punchType: "INGRESO",
      requestHash,
      status: "COMPLETED",
      response: { workShift: { id: "shift-stored" } },
    });

    const result = await timeEntriesService.clockPhotoPunchIdempotent(input, RECEPTION_CLOCK_ORIGIN);

    expect(result).toEqual({ workShift: { id: "shift-stored" } });
    expect(repo.createOpenWorkShift).not.toHaveBeenCalled();
  });

  it("re-lanza el error guardado si el intento esta FAILED", async () => {
    const input = clockPhotoPunchInput();
    repo.findClockValidationContext.mockResolvedValue({ ...activeEmployee, workShifts: [], hourConcepts: [], attendancePunches: [] });
    const requestHash = clockAttemptHash(input);
    repo.createClockPunchAttempt.mockRejectedValue(prismaKnownError("P2002"));
    repo.findClockPunchAttempt.mockResolvedValue({
      requestId: input.requestId,
      employeeId: input.employeeId,
      deviceId: CLOCK_DEVICE_ID,
      punchType: "INGRESO",
      requestHash,
      status: "FAILED",
      response: null,
      errorCode: "CLOCK_PHOTO_STORAGE_FAILED",
      errorMessage: "No se pudo guardar la evidencia.",
      httpStatus: 503,
    });

    await expect(timeEntriesService.clockPhotoPunchIdempotent(input, RECEPTION_CLOCK_ORIGIN)).rejects.toMatchObject({
      statusCode: 503,
      code: "CLOCK_PHOTO_STORAGE_FAILED",
    });
  });

  it("responde 409 si el intento todavia esta PROCESSING", async () => {
    const input = clockPhotoPunchInput();
    repo.findClockValidationContext.mockResolvedValue({ ...activeEmployee, workShifts: [], hourConcepts: [], attendancePunches: [] });
    const requestHash = clockAttemptHash(input);
    repo.createClockPunchAttempt.mockRejectedValue(prismaKnownError("P2002"));
    repo.findClockPunchAttempt.mockResolvedValue({
      requestId: input.requestId,
      employeeId: input.employeeId,
      deviceId: CLOCK_DEVICE_ID,
      punchType: "INGRESO",
      requestHash,
      status: "PROCESSING",
      response: null,
    });

    await expect(timeEntriesService.clockPhotoPunchIdempotent(input, RECEPTION_CLOCK_ORIGIN)).rejects.toMatchObject({
      statusCode: 409,
      code: "CLOCK_ATTEMPT_PROCESSING",
    });
  });

  it("responde 409 CLOCK_IDEMPOTENCY_KEY_REUSED si el mismo requestId se usa con un payload distinto", async () => {
    const input = clockPhotoPunchInput();
    repo.findClockValidationContext.mockResolvedValue({ ...activeEmployee, workShifts: [], hourConcepts: [], attendancePunches: [] });
    repo.createClockPunchAttempt.mockRejectedValue(prismaKnownError("P2002"));
    repo.findClockPunchAttempt.mockResolvedValue({
      requestId: input.requestId,
      employeeId: input.employeeId,
      deviceId: CLOCK_DEVICE_ID,
      punchType: "INGRESO",
      requestHash: "un-hash-completamente-distinto",
      status: "COMPLETED",
      response: { workShift: { id: "shift-otro" } },
    });

    await expect(timeEntriesService.clockPhotoPunchIdempotent(input, RECEPTION_CLOCK_ORIGIN)).rejects.toMatchObject({
      statusCode: 409,
      code: "CLOCK_IDEMPOTENCY_KEY_REUSED",
    });
  });

  describe("F6 — intentos atados al ClockDevice autenticado", () => {
    it("crea el intento con el deviceId autenticado", async () => {
      const input = clockPhotoPunchInput();
      repo.findClockValidationContext.mockResolvedValue({ ...activeEmployee, workShifts: [], hourConcepts: [], attendancePunches: [] });
      repo.createClockPunchAttempt.mockRejectedValue(prismaKnownError("P2002"));
      repo.findClockPunchAttempt.mockResolvedValue({
        requestId: input.requestId, employeeId: input.employeeId, deviceId: CLOCK_DEVICE_ID, punchType: "INGRESO",
        requestHash: clockAttemptHash(input), status: "COMPLETED", response: { workShift: { id: "shift-stored" } },
      });

      await timeEntriesService.clockPhotoPunchIdempotent(input, RECEPTION_CLOCK_ORIGIN);

      expect(repo.createClockPunchAttempt).toHaveBeenCalledWith(expect.objectContaining({ requestId: input.requestId, deviceId: CLOCK_DEVICE_ID }));
    });

    it("un requestId de OTRO dispositivo (mismo payload) no devuelve su resultado: 409 como clave reutilizada", async () => {
      const input = clockPhotoPunchInput();
      repo.findClockValidationContext.mockResolvedValue({ ...activeEmployee, workShifts: [], hourConcepts: [], attendancePunches: [] });
      repo.createClockPunchAttempt.mockRejectedValue(prismaKnownError("P2002"));
      repo.findClockPunchAttempt.mockResolvedValue({
        requestId: input.requestId, employeeId: input.employeeId, deviceId: OTHER_CLOCK_DEVICE_ID, punchType: "INGRESO",
        requestHash: clockAttemptHash(input), status: "COMPLETED", response: { workShift: { id: "shift-ajeno" } },
      });

      const error = await timeEntriesService.clockPhotoPunchIdempotent(input, RECEPTION_CLOCK_ORIGIN).catch((caught: unknown) => caught);

      expect(error).toMatchObject({ statusCode: 409, code: "CLOCK_IDEMPOTENCY_KEY_REUSED" });
      expect(JSON.stringify(error)).not.toContain("shift-ajeno");
      expect(repo.createOpenWorkShift).not.toHaveBeenCalled();
    });

    it("un intento histórico sin dispositivo (deviceId NULL) tampoco se reutiliza", async () => {
      const input = clockPhotoPunchInput();
      repo.findClockValidationContext.mockResolvedValue({ ...activeEmployee, workShifts: [], hourConcepts: [], attendancePunches: [] });
      repo.createClockPunchAttempt.mockRejectedValue(prismaKnownError("P2002"));
      repo.findClockPunchAttempt.mockResolvedValue({
        requestId: input.requestId, employeeId: input.employeeId, deviceId: null, punchType: "INGRESO",
        requestHash: clockAttemptHash(input), status: "COMPLETED", response: { workShift: { id: "shift-historico" } },
      });

      await expect(timeEntriesService.clockPhotoPunchIdempotent(input, RECEPTION_CLOCK_ORIGIN)).rejects.toMatchObject({ code: "CLOCK_IDEMPOTENCY_KEY_REUSED" });
    });

    it("si la fichada falla, el intento ya quedó creado con el dispositivo y se marca FAILED", async () => {
      const input = { ...clockPhotoPunchInput(), faceValidationStatus: "NO_FACE" as const };
      repo.findClockValidationContext.mockResolvedValue({ ...activeEmployee, workShifts: [], hourConcepts: [], attendancePunches: [] });
      repo.createClockPunchAttempt.mockResolvedValue({});
      repo.failClockPunchAttempt.mockResolvedValue({});

      await expect(timeEntriesService.clockPhotoPunchIdempotent(input, RECEPTION_CLOCK_ORIGIN)).rejects.toMatchObject({ code: "CLOCK_FACE_VALIDATION_FAILED" });

      expect(repo.createClockPunchAttempt).toHaveBeenCalledWith(expect.objectContaining({ deviceId: CLOCK_DEVICE_ID }));
      expect(repo.failClockPunchAttempt).toHaveBeenCalledWith(input.requestId, expect.objectContaining({ code: "CLOCK_FACE_VALIDATION_FAILED" }));
    });

    const storedAttempt = (deviceId: string | null) => ({
      requestId: "88888888-8888-8888-8888-888888888888",
      employeeId: activeEmployee.id,
      deviceId,
      status: "COMPLETED",
      startedAt: new Date(),
      response: { workShift: { id: "shift-1", startAt: "2026-10-06T11:00:00.000Z" } },
    });

    it("el mismo dispositivo puede consultar su intento", async () => {
      repo.findClockPunchAttempt.mockResolvedValueOnce(storedAttempt(CLOCK_DEVICE_ID));
      const state = await timeEntriesService.clockPunchAttemptStatus("88888888-8888-8888-8888-888888888888", activeEmployee.id, CLOCK_DEVICE_ID);
      expect(state.status).toBe("COMPLETED");
    });

    it.each([
      ["otro dispositivo", OTHER_CLOCK_DEVICE_ID],
      ["intento histórico sin dispositivo", null],
    ])("%s → el mismo 404 que un intento inexistente, sin tocar el intento", async (_label, ownerDeviceId) => {
      repo.findClockPunchAttempt.mockResolvedValueOnce({ ...storedAttempt(ownerDeviceId), status: "PROCESSING", startedAt: new Date(0) });
      await expect(timeEntriesService.clockPunchAttemptStatus("88888888-8888-8888-8888-888888888888", activeEmployee.id, CLOCK_DEVICE_ID))
        .rejects.toMatchObject({ statusCode: 404, code: "CLOCK_ATTEMPT_NOT_FOUND" });
      // Un PROCESSING vencido de otro dispositivo no se marca FAILED desde acá.
      expect(repo.failClockPunchAttempt).not.toHaveBeenCalled();
    });
  });
});

// F7 (docs/decisions/FICHADOR_STANDALONE_PWA_PLAN.md §26): canal KIOSK
// decidido por la ruta, cooldown entre fichadas distintas del mismo empleado
// (después de la idempotencia) y auditoría con el dispositivo como actor
// técnico.
describe("F7 — canal KIOSK, cooldown y auditoría del dispositivo", () => {
  const normalConcept = { id: "concept-normal", name: "Hora normal", status: "ACTIVO", systemRole: "NORMAL_BASE" };
  const UUID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
  const originalCooldown = env.CLOCK_PUNCH_COOLDOWN_SECONDS;

  function punch(punchType: "IN" | "OUT", requestId = "55555555-5555-4555-8555-555555555555") {
    return { requestId, employeeId: activeEmployee.id, punchType, photo: bigPhotoDataUrl(), faceValidationStatus: "VALID" as const };
  }
  // PERF-5B: la consulta real del contexto siempre trae `attendancePunches` (vacía sin fichada en la ventana).
  const context = (workShifts: unknown[] = [], attendancePunches: Array<{ timestamp: Date }> = []) => ({ ...activeEmployee, workShifts, hourConcepts: [], attendancePunches }) as never;
  const openShift = () => ({ id: "shift-open", startAt: new Date(Date.now() - 60 * 60_000), hourConcept: normalConcept });
  const secondsAgo = (seconds: number) => new Date(Date.now() - seconds * 1000);

  beforeEach(() => {
    env.CLOCK_PUNCH_COOLDOWN_SECONDS = 60;
    repo.findDefaultHourConcept.mockResolvedValue({ hourConcept: normalConcept });
    repo.findBlockingNovelty.mockResolvedValue(null);
    repo.findLockedTimeEntry.mockResolvedValue(null);
    repo.findLatestClockPunchSince.mockResolvedValue(null);
  });

  afterEach(() => {
    env.CLOCK_PUNCH_COOLDOWN_SECONDS = originalCooldown;
    vi.useRealTimers();
  });

  describe("source decidido por el canal", () => {
    it("ingreso por /api/clock → KIOSK, con el dispositivo autenticado y la ventana del cooldown en la transacción", async () => {
      repo.createOpenWorkShift.mockResolvedValueOnce({ id: "shift-1", startAt: new Date(), startPunchId: null });
      const before = Date.now();

      await timeEntriesService.clockPhotoPunch(punch("IN"), KIOSK_CLOCK_ORIGIN, undefined, context());

      const call = repo.createOpenWorkShift.mock.calls[0]![0] as { source: string; cooldown: { windowStart: Date } };
      expect(call.source).toBe("KIOSK");
      expect((await evidenceWrittenBy(repo.createOpenWorkShift)).deviceId).toBe(CLOCK_DEVICE_ID);
      expect(call.cooldown.windowStart.getTime()).toBeGreaterThanOrEqual(before - 60_000);
      expect(call.cooldown.windowStart.getTime()).toBeLessThanOrEqual(Date.now() - 60_000);
    });

    it("salida por /api/clock → KIOSK en el cierre", async () => {
      repo.closeOpenWorkShift.mockResolvedValueOnce({ workShift: { id: "shift-open", startAt: openShift().startAt, endAt: new Date(), totalMinutes: 60, endPunchId: null } });

      await timeEntriesService.clockPhotoPunch(punch("OUT"), KIOSK_CLOCK_ORIGIN, undefined, context([openShift()]));

      expect(repo.closeOpenWorkShift).toHaveBeenCalledWith(expect.objectContaining({ source: "KIOSK", cooldown: { windowStart: expect.any(Date) } }));
    });

    it("rollover de una jornada excedida por /api/clock → KIOSK", async () => {
      repo.rolloverExpiredOpenWorkShift.mockResolvedValueOnce({ id: "shift-new", startAt: new Date(), startPunchId: null });
      const expired = { id: "shift-excedida", startAt: new Date(Date.now() - 21 * 60 * 60_000), hourConcept: normalConcept };

      await timeEntriesService.clockPhotoPunch(punch("IN"), KIOSK_CLOCK_ORIGIN, undefined, context([expired]));

      expect(repo.rolloverExpiredOpenWorkShift).toHaveBeenCalledWith(expect.objectContaining({ source: "KIOSK", cooldown: { windowStart: expect.any(Date) } }));
    });

    it("un source o deviceId del payload no cambian nada", async () => {
      repo.createOpenWorkShift.mockResolvedValueOnce({ id: "shift-1", startAt: new Date(), startPunchId: null });
      const spoofed = { ...punch("IN"), source: "ADMIN", deviceId: OTHER_CLOCK_DEVICE_ID } as never;

      await timeEntriesService.clockPhotoPunch(spoofed, KIOSK_CLOCK_ORIGIN, undefined, context());

      expect(repo.createOpenWorkShift).toHaveBeenCalledWith(expect.objectContaining({ source: "KIOSK" }));
      expect((await evidenceWrittenBy(repo.createOpenWorkShift)).deviceId).toBe(CLOCK_DEVICE_ID);
    });
  });

  describe("cooldown", () => {
    it("una fichada distinta dentro de la ventana → 409 CLOCK_PUNCH_COOLDOWN con retryAfterSeconds, sin foto ni escritura", async () => {
      repo.findLatestClockPunchSince.mockResolvedValueOnce({ timestamp: secondsAgo(10) });

      const error = await timeEntriesService.clockPhotoPunch(punch("OUT"), KIOSK_CLOCK_ORIGIN, undefined, context([openShift()])).catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(AppError);
      expect(error).toMatchObject({ statusCode: 409, code: "CLOCK_PUNCH_COOLDOWN", retryAfterSeconds: 50 });
      expect((error as AppError).message).not.toMatch(/\d/); // sin segundos ni horas: se guarda y se repite
      expect(mockedUploadManagedObject).not.toHaveBeenCalled();
      expect(repo.closeOpenWorkShift).not.toHaveBeenCalled();
    });

    it("consulta la última fichada del MISMO empleado desde now − ventana (reloj del servidor)", async () => {
      repo.createOpenWorkShift.mockResolvedValueOnce({ id: "shift-1", startAt: new Date(), startPunchId: null });
      const before = Date.now();

      await timeEntriesService.clockPhotoPunch(punch("IN"), KIOSK_CLOCK_ORIGIN, undefined, context());

      const [employeeId, windowStart] = repo.findLatestClockPunchSince.mock.calls[0]! as [string, Date];
      expect(employeeId).toBe(activeEmployee.id);
      expect(windowStart.getTime()).toBeGreaterThanOrEqual(before - 60_000);
      expect(windowStart.getTime()).toBeLessThanOrEqual(Date.now() - 60_000);
    });

    it("fuera de la ventana (sin fichada reciente) sigue con las reglas de jornada", async () => {
      await expect(timeEntriesService.clockPhotoPunch(punch("IN"), KIOSK_CLOCK_ORIGIN, undefined, context([openShift()]))).rejects.toMatchObject({ code: "CLOCK_ALREADY_OPEN" });
      expect(repo.findLatestClockPunchSince).toHaveBeenCalledTimes(1);
    });

    it("se evalúa antes que las reglas de jornada: IN repetido dentro de la ventana dice cooldown, no 'ya abierto'", async () => {
      repo.findLatestClockPunchSince.mockResolvedValueOnce({ timestamp: secondsAgo(5) });
      await expect(timeEntriesService.clockPhotoPunch(punch("IN"), KIOSK_CLOCK_ORIGIN, undefined, context([openShift()]))).rejects.toMatchObject({ code: "CLOCK_PUNCH_COOLDOWN" });
    });

    it("una validación facial fallida sigue respondiendo su propio error (no se consulta el cooldown)", async () => {
      await expect(timeEntriesService.clockPhotoPunch({ ...punch("IN"), faceValidationStatus: "NO_FACE" }, KIOSK_CLOCK_ORIGIN, undefined, context())).rejects.toMatchObject({ code: "CLOCK_FACE_VALIDATION_FAILED" });
      expect(repo.findLatestClockPunchSince).not.toHaveBeenCalled();
    });

    it("aplica igual por el alias legacy: la regla es del empleado, no del canal", async () => {
      repo.findLatestClockPunchSince.mockResolvedValueOnce({ timestamp: secondsAgo(1) });
      await expect(timeEntriesService.clockPhotoPunch(punch("OUT"), RECEPTION_CLOCK_ORIGIN, undefined, context([openShift()]))).rejects.toMatchObject({ code: "CLOCK_PUNCH_COOLDOWN" });
    });

    it("carrera: si la transacción ve otra fichada del empleado, responde cooldown y compensa la foto ya guardada", async () => {
      repo.createOpenWorkShift.mockRejectedValueOnce(new ClockPunchCooldownConflict(secondsAgo(0)));

      await expect(timeEntriesService.clockPhotoPunch(punch("IN"), KIOSK_CLOCK_ORIGIN, undefined, context())).rejects.toMatchObject({ statusCode: 409, code: "CLOCK_PUNCH_COOLDOWN", retryAfterSeconds: 60 });
      expect(mockedCompensateManagedUpload).toHaveBeenCalledWith(PREPARED_UPLOAD);
    });

    it("carrera: si otra fichada del empleado tiene el lock, cooldown inmediato con la ventana completa", async () => {
      repo.closeOpenWorkShift.mockRejectedValueOnce(new ClockPunchCooldownConflict(null));

      await expect(timeEntriesService.clockPhotoPunch(punch("OUT"), KIOSK_CLOCK_ORIGIN, undefined, context([openShift()]))).rejects.toMatchObject({ code: "CLOCK_PUNCH_COOLDOWN", retryAfterSeconds: 60 });
      expect(mockedCompensateManagedUpload).toHaveBeenCalledWith(PREPARED_UPLOAD);
    });

    it("carrera en el rollover también se mapea a cooldown con compensación", async () => {
      repo.rolloverExpiredOpenWorkShift.mockRejectedValueOnce(new ClockPunchCooldownConflict(null));
      const expired = { id: "shift-excedida", startAt: new Date(Date.now() - 21 * 60 * 60_000), hourConcept: normalConcept };

      await expect(timeEntriesService.clockPhotoPunch(punch("IN"), KIOSK_CLOCK_ORIGIN, undefined, context([expired]))).rejects.toMatchObject({ code: "CLOCK_PUNCH_COOLDOWN" });
      expect(mockedCompensateManagedUpload).toHaveBeenCalledWith(PREPARED_UPLOAD);
    });

    it("CLOCK_PUNCH_COOLDOWN_SECONDS=0 lo desactiva: ni consulta previa ni guard en la transacción", async () => {
      env.CLOCK_PUNCH_COOLDOWN_SECONDS = 0;
      repo.createOpenWorkShift.mockResolvedValueOnce({ id: "shift-1", startAt: new Date(), startPunchId: null });

      await timeEntriesService.clockPhotoPunch(punch("IN"), KIOSK_CLOCK_ORIGIN, undefined, context());

      expect(repo.findLatestClockPunchSince).not.toHaveBeenCalled();
      expect(repo.createOpenWorkShift).toHaveBeenCalledWith(expect.objectContaining({ cooldown: undefined }));
    });
  });

  describe("idempotencia antes que cooldown", () => {
    it("un reintento del mismo requestId devuelve el resultado guardado aunque haya una fichada reciente", async () => {
      const input = punch("IN");
      repo.findClockValidationContext.mockResolvedValue(context());
      repo.createClockPunchAttempt.mockRejectedValueOnce(prismaKnownError("P2002"));
      repo.findClockPunchAttempt.mockResolvedValueOnce({
        requestId: input.requestId, employeeId: input.employeeId, deviceId: CLOCK_DEVICE_ID, punchType: "INGRESO",
        requestHash: clockAttemptHash(input), status: "COMPLETED", response: { workShift: { id: "shift-stored" } },
      });
      repo.findLatestClockPunchSince.mockResolvedValue({ timestamp: secondsAgo(2) });

      await expect(timeEntriesService.clockPhotoPunchIdempotent(input, KIOSK_CLOCK_ORIGIN)).resolves.toEqual({ workShift: { id: "shift-stored" } });
      expect(repo.findLatestClockPunchSince).not.toHaveBeenCalled();
    });

    it("un requestId nuevo dentro de la ventana deja el intento FAILED con CLOCK_PUNCH_COOLDOWN, ligado al dispositivo y al empleado", async () => {
      const input = punch("OUT", "66666666-6666-4666-8666-666666666666");
      // PERF-5B: por el camino idempotente la última fichada viene en la consulta del contexto.
      repo.findClockValidationContext.mockResolvedValue(context([openShift()], [{ timestamp: secondsAgo(20) }]));
      repo.createClockPunchAttempt.mockResolvedValueOnce({});
      repo.failClockPunchAttempt.mockResolvedValueOnce({});
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      await expect(timeEntriesService.clockPhotoPunchIdempotent(input, KIOSK_CLOCK_ORIGIN)).rejects.toMatchObject({ statusCode: 409, code: "CLOCK_PUNCH_COOLDOWN", retryAfterSeconds: 40 });

      expect(repo.createClockPunchAttempt).toHaveBeenCalledWith(expect.objectContaining({ requestId: input.requestId, employeeId: activeEmployee.id, deviceId: CLOCK_DEVICE_ID, punchType: "SALIDA" }));
      // F7.1: el retryAfterSeconds público viaja al intento para poder reproducirlo.
      expect(repo.failClockPunchAttempt).toHaveBeenCalledWith(input.requestId, { code: "CLOCK_PUNCH_COOLDOWN", message: expect.any(String), httpStatus: 409, retryAfterSeconds: 40 });
      // Un rechazo no genera AuditLog: queda en ClockPunchAttempt (anti-spam).
      expect(mockedAuditRegister).not.toHaveBeenCalled();
      errorSpy.mockRestore();
    });

    it("el reintento de un requestId rechazado por cooldown repite el mismo 409 (sin re-evaluar la ventana)", async () => {
      const input = punch("OUT");
      repo.findClockValidationContext.mockResolvedValue(context([openShift()]));
      repo.createClockPunchAttempt.mockRejectedValueOnce(prismaKnownError("P2002"));
      repo.findClockPunchAttempt.mockResolvedValueOnce({
        requestId: input.requestId, employeeId: input.employeeId, deviceId: CLOCK_DEVICE_ID, punchType: "SALIDA",
        requestHash: clockAttemptHash(input), status: "FAILED", errorCode: "CLOCK_PUNCH_COOLDOWN", errorMessage: "Ya registraste una fichada hace instantes.", httpStatus: 409,
      });

      await expect(timeEntriesService.clockPhotoPunchIdempotent(input, KIOSK_CLOCK_ORIGIN)).rejects.toMatchObject({ statusCode: 409, code: "CLOCK_PUNCH_COOLDOWN" });
      expect(repo.findLatestClockPunchSince).not.toHaveBeenCalled();
      expect(repo.closeOpenWorkShift).not.toHaveBeenCalled();
    });
  });

  describe("auditoría con el dispositivo como actor técnico", () => {
    // F11 (plan §30): la auditoría viaja como un writer que el repositorio
    // ejecuta DENTRO de la transacción de la fichada. Acá el repositorio está
    // mockeado: se toma el writer que recibió y se lo corre con una tx falsa.
    const fakeTx = { marker: "tx" };
    async function auditWrittenBy(repoFn: Mock, workShiftId: string) {
      const { audit } = repoFn.mock.calls[0]![0] as { audit?: (tx: unknown, workShift: { id: string }) => Promise<unknown> };
      expect(audit).toEqual(expect.any(Function));
      await audit!(fakeTx, { id: workShiftId });
      expect(mockedAuditRegisterWithin).toHaveBeenCalledTimes(1);
      const [tx, entry] = mockedAuditRegisterWithin.mock.calls[0]!;
      expect(tx).toBe(fakeTx);
      return entry as { userId: unknown; description: string; after: Record<string, unknown>; entity: string; ipAddress: string; action: string; entityId: string };
    }

    it("el ingreso queda auditado con el nombre del dispositivo (sin UUID visible) y su id sólo en la metadata", async () => {
      repo.createOpenWorkShift.mockResolvedValueOnce({ id: "shift-1", startAt: new Date(), startPunchId: null });

      await timeEntriesService.clockPhotoPunch(punch("IN"), KIOSK_CLOCK_ORIGIN, { userId: null, ipAddress: "203.0.113.7", userAgent: "kiosk-agent" }, context());

      const entry = await auditWrittenBy(repo.createOpenWorkShift, "shift-1");
      expect(entry).toMatchObject({ action: "CREATE", entityId: "shift-1" });
      expect(entry).toMatchObject({ entity: "WorkShift", userId: null, ipAddress: "203.0.113.7" });
      expect(entry.description).toBe('Ingreso con foto registrado desde el dispositivo de fichada "Pañol 01" para legajo 100.');
      expect(entry.description).not.toMatch(UUID_PATTERN);
      expect(entry.after).toEqual({ workShiftId: "shift-1", employeeId: activeEmployee.id, source: "KIOSK", actorClockDeviceId: CLOCK_DEVICE_ID });
      expect(JSON.stringify(entry)).not.toMatch(/tokenHash|secret|pairing/i);
    });

    it("la salida también nombra al dispositivo, en la transacción del cierre", async () => {
      repo.closeOpenWorkShift.mockResolvedValueOnce({ workShift: { id: "shift-open", startAt: openShift().startAt, endAt: new Date(), totalMinutes: 60, endPunchId: null } });

      await timeEntriesService.clockPhotoPunch(punch("OUT"), KIOSK_CLOCK_ORIGIN, undefined, context([openShift()]));

      expect(await auditWrittenBy(repo.closeOpenWorkShift, "shift-open")).toMatchObject({
        description: 'Salida con foto registrada desde el dispositivo de fichada "Pañol 01" para legajo 100.',
        after: expect.objectContaining({ workShiftId: "shift-open", source: "KIOSK", actorClockDeviceId: CLOCK_DEVICE_ID }),
      });
    });

    it("el nuevo ingreso tras un olvido de salida (rollover) audita la jornada nueva en su transacción", async () => {
      repo.rolloverExpiredOpenWorkShift.mockResolvedValueOnce({ id: "shift-new", startAt: new Date(), startPunchId: null });
      const expired = { id: "shift-excedida", startAt: new Date(Date.now() - 21 * 60 * 60_000), hourConcept: normalConcept };

      await timeEntriesService.clockPhotoPunch(punch("IN"), KIOSK_CLOCK_ORIGIN, undefined, context([expired]));

      expect(await auditWrittenBy(repo.rolloverExpiredOpenWorkShift, "shift-new")).toMatchObject({
        entityId: "shift-new",
        description: 'Ingreso con foto registrado desde el dispositivo de fichada "Pañol 01" para legajo 100.',
      });
    });

    it("un dispositivo sin nombre se describe como 'sin nombre', nunca por su id", async () => {
      repo.createOpenWorkShift.mockResolvedValueOnce({ id: "shift-1", startAt: new Date(), startPunchId: null });

      await timeEntriesService.clockPhotoPunch(punch("IN"), { device: { id: CLOCK_DEVICE_ID, name: null }, source: "KIOSK" }, undefined, context());

      const { description } = await auditWrittenBy(repo.createOpenWorkShift, "shift-1");
      expect(description).toContain("dispositivo de fichada sin nombre");
      expect(description).not.toMatch(UUID_PATTERN);
    });

    it("F11: nada queda diferido: sin timers, sin register fuera de la transacción, y los cachés se limpian recién después del commit", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout"] });
      let committed = false;
      repo.createOpenWorkShift.mockImplementationOnce(async () => {
        expect(mockedClearAuditCaches).not.toHaveBeenCalled();
        committed = true;
        return { id: "shift-1", startAt: new Date(), startPunchId: null };
      });

      await timeEntriesService.clockPhotoPunch(punch("IN"), KIOSK_CLOCK_ORIGIN, undefined, context());

      expect(committed).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
      expect(mockedAuditRegister).not.toHaveBeenCalled();
      expect(mockedClearAuditCaches).toHaveBeenCalledTimes(1);
    });

    it("F11: si la auditoría falla, la transacción se revierte: el error se propaga, la evidencia se compensa y no se limpian cachés", async () => {
      repo.createOpenWorkShift.mockRejectedValueOnce(new Error("audit insert failed"));

      await expect(timeEntriesService.clockPhotoPunch(punch("IN"), KIOSK_CLOCK_ORIGIN, undefined, context())).rejects.toThrow("audit insert failed");

      expect(mockedCompensateManagedUpload).toHaveBeenCalledWith(PREPARED_UPLOAD);
      expect(mockedClearAuditCaches).not.toHaveBeenCalled();
      expect(mockedAuditRegister).not.toHaveBeenCalled();
    });

    it("F11: por el camino idempotente, una auditoría fallida deja el intento FAILED (503 CLOCK_TEMPORARY_FAILURE): no se confirma nada", async () => {
      const input = punch("IN");
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
      repo.findClockValidationContext.mockResolvedValue(context());
      repo.createClockPunchAttempt.mockResolvedValueOnce({});
      repo.failClockPunchAttempt.mockResolvedValueOnce({});
      repo.createOpenWorkShift.mockRejectedValueOnce(new Error("audit insert failed"));

      await expect(timeEntriesService.clockPhotoPunchIdempotent(input, KIOSK_CLOCK_ORIGIN)).rejects.toMatchObject({ statusCode: 503, code: "CLOCK_TEMPORARY_FAILURE" });

      expect(repo.failClockPunchAttempt).toHaveBeenCalledWith(input.requestId, expect.objectContaining({ code: "CLOCK_TEMPORARY_FAILURE", httpStatus: 503 }));
      expect(repo.completeClockPunchAttempt).not.toHaveBeenCalled();
      errorSpy.mockRestore();
    });

    it("buscar empleados y consultar estado no generan auditoría", async () => {
      repo.searchEmployeesForClock.mockResolvedValueOnce([activeEmployee]);
      repo.findClockValidationContext.mockResolvedValueOnce(context());

      await timeEntriesService.clockSearch({ search: "Gomez" });
      await timeEntriesService.clockStatusByEmployee({ employeeId: activeEmployee.id });

      expect(mockedAuditRegister).not.toHaveBeenCalled();
    });
  });

  // F11.1 (plan §30.15): el intento pasa a COMPLETED con el resultado DENTRO de
  // la transacción de la fichada. El repositorio está mockeado: se toma el
  // writer `completeAttempt` que recibió y se lo corre con una tx falsa y la
  // fila de la jornada, como haría la transacción real.
  describe("F11.1 — el intento se confirma en la transacción de la fichada", () => {
    const fakeTx = { marker: "tx" };
    // El repositorio está mockeado: misma forma que ClockPunchAttemptNotProcessing.
    const attemptNotProcessing = () => Object.assign(new Error("CLOCK_ATTEMPT_NOT_PROCESSING"), { name: "ClockPunchAttemptNotProcessing" });
    const ATTEMPT_KEY = (punchType: "INGRESO" | "SALIDA") => ({ requestId: "55555555-5555-4555-8555-555555555555", deviceId: CLOCK_DEVICE_ID, employeeId: activeEmployee.id, punchType });
    async function completionWrittenBy(repoFn: Mock, workShiftRow: Record<string, unknown>) {
      const { completeAttempt, audit } = repoFn.mock.calls[0]![0] as { completeAttempt?: (tx: unknown, row: unknown) => Promise<unknown>; audit?: unknown };
      expect(audit).toEqual(expect.any(Function));
      expect(completeAttempt).toEqual(expect.any(Function));
      await completeAttempt!(fakeTx, workShiftRow);
      expect(repo.completeClockPunchAttempt).toHaveBeenCalledTimes(1);
      const [key, response, tx] = repo.completeClockPunchAttempt.mock.calls[0]!;
      expect(tx).toBe(fakeTx);
      return { key, response };
    }

    it("ingreso: guarda en el intento exactamente el resultado que responde (serializado), con su clave completa", async () => {
      const row = { id: "shift-1", startAt: new Date(), startPunchId: null };
      repo.createOpenWorkShift.mockResolvedValueOnce(row);

      const result = await timeEntriesService.clockPhotoPunch(punch("IN"), KIOSK_CLOCK_ORIGIN, undefined, context());

      const { key, response } = await completionWrittenBy(repo.createOpenWorkShift, row);
      expect(key).toEqual(ATTEMPT_KEY("INGRESO"));
      expect(response).toEqual(JSON.parse(JSON.stringify(result)));
      // §32: el resultado lleva el DNI completo (contrato del kiosco); nunca legajo, CUIL ni evidencia.
      expect(JSON.stringify(response)).not.toMatch(/photo|thumbnail|base64|tokenHash|secret|"legajo"|"cuil"|dniSuffix/i);
    });

    it("salida: guarda la jornada cerrada y los tramos públicos, sin TimeEntry/TimeSegment internos", async () => {
      const startAt = openShift().startAt;
      const row = { id: "shift-open", startAt, endAt: new Date(), totalMinutes: 60, endPunchId: null };
      repo.closeOpenWorkShift.mockResolvedValueOnce({ workShift: row, entries: [{ id: "te-1" }], timeSegments: [{ id: "ts-1" }] });

      const result = await timeEntriesService.clockPhotoPunch(punch("OUT"), KIOSK_CLOCK_ORIGIN, undefined, context([openShift()]));

      const { key, response } = await completionWrittenBy(repo.closeOpenWorkShift, row);
      expect(key).toEqual(ATTEMPT_KEY("SALIDA"));
      expect(response).toEqual(JSON.parse(JSON.stringify(result)));
      expect(response).toMatchObject({ workShift: { id: "shift-open", totalMinutes: 60 } });
      expect(response).not.toHaveProperty("entries");
      expect(response).not.toHaveProperty("timeSegments");
    });

    it("nuevo ingreso tras un olvido de salida (rollover): el resultado guardado incluye la jornada anterior", async () => {
      const row = { id: "shift-new", startAt: new Date(), startPunchId: null };
      repo.rolloverExpiredOpenWorkShift.mockResolvedValueOnce(row);
      const expired = { id: "shift-excedida", startAt: new Date(Date.now() - 21 * 60 * 60_000), hourConcept: normalConcept };

      const result = await timeEntriesService.clockPhotoPunch(punch("IN"), KIOSK_CLOCK_ORIGIN, undefined, context([expired]));

      const { response } = await completionWrittenBy(repo.rolloverExpiredOpenWorkShift, row);
      expect(response).toEqual(JSON.parse(JSON.stringify(result)));
      expect(response).toMatchObject({ previousOpenShift: { id: "shift-excedida", status: "FALTA_SALIDA" }, workShift: { id: "shift-new" } });
    });

    it("el camino idempotente ya no confirma el intento afuera de la transacción", async () => {
      repo.findClockValidationContext.mockResolvedValue(context());
      repo.createClockPunchAttempt.mockResolvedValueOnce({});
      repo.createOpenWorkShift.mockResolvedValueOnce({ id: "shift-1", startAt: new Date(), startPunchId: null });

      await timeEntriesService.clockPhotoPunchIdempotent(punch("IN"), KIOSK_CLOCK_ORIGIN);

      // El writer no se ejecutó (repositorio mockeado) y nadie más confirmó.
      expect(repo.completeClockPunchAttempt).not.toHaveBeenCalled();
      expect(repo.failClockPunchAttempt).not.toHaveBeenCalled();
    });

    it("si la confirmación del intento falla, la fichada se revierte: 503, intento FAILED, evidencia compensada, sin cachés ni miniatura", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout"] });
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const input = punch("IN");
      repo.findClockValidationContext.mockResolvedValue(context());
      repo.createClockPunchAttempt.mockResolvedValueOnce({});
      repo.createOpenWorkShift.mockRejectedValueOnce(attemptNotProcessing());
      repo.failClockPunchAttempt.mockResolvedValueOnce({ requestId: input.requestId, status: "FAILED", errorCode: "CLOCK_TEMPORARY_FAILURE", errorMessage: "x", httpStatus: 503, response: null });

      await expect(timeEntriesService.clockPhotoPunchIdempotent(input, KIOSK_CLOCK_ORIGIN)).rejects.toMatchObject({ statusCode: 503, code: "CLOCK_TEMPORARY_FAILURE" });

      expect(repo.failClockPunchAttempt).toHaveBeenCalledWith(input.requestId, expect.objectContaining({ code: "CLOCK_TEMPORARY_FAILURE", httpStatus: 503 }));
      expect(mockedCompensateManagedUpload).toHaveBeenCalledWith(PREPARED_UPLOAD);
      expect(mockedClearAuditCaches).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
      expect(evaluateShiftEntry).not.toHaveBeenCalled();
      errorSpy.mockRestore();
    });

    it("si el intento ya estaba FAILED por otra vía (TTL vencido) la fichada se revierte y responde ese mismo error, el de un reintento", async () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const input = punch("IN");
      repo.findClockValidationContext.mockResolvedValue(context());
      repo.createClockPunchAttempt.mockResolvedValueOnce({});
      repo.createOpenWorkShift.mockRejectedValueOnce(attemptNotProcessing());
      repo.failClockPunchAttempt.mockResolvedValueOnce({ requestId: input.requestId, status: "FAILED", errorCode: "CLOCK_ATTEMPT_TIMEOUT", errorMessage: "La fichada no pudo confirmarse dentro del tiempo esperado. Iniciá un nuevo intento.", httpStatus: 503, response: null });

      await expect(timeEntriesService.clockPhotoPunchIdempotent(input, KIOSK_CLOCK_ORIGIN)).rejects.toMatchObject({ statusCode: 503, code: "CLOCK_ATTEMPT_TIMEOUT" });
      expect(mockedCompensateManagedUpload).toHaveBeenCalledWith(PREPARED_UPLOAD);
      errorSpy.mockRestore();
    });

    it("un paso posterior al commit que falla no presenta como fallida una fichada confirmada: responde el resultado guardado", async () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const input = punch("IN");
      const stored = { employee: { id: activeEmployee.id, dni: "30000000", firstName: "Ana", lastName: "Gomez", name: "Gomez, Ana" }, workShift: { id: "shift-1", startAt: "2026-10-15T11:00:00.000Z" } };
      repo.findClockValidationContext.mockResolvedValue(context());
      repo.createClockPunchAttempt.mockResolvedValueOnce({});
      repo.createOpenWorkShift.mockResolvedValueOnce({ id: "shift-1", startAt: new Date(), startPunchId: null });
      // PERF-5D: lo único que queda después del commit en el request es la
      // invalidación de cachés; un fallo ahí no desconoce la fichada.
      mockedClearAuditCaches.mockImplementationOnce(() => { throw new Error("cache clear failed"); });
      repo.failClockPunchAttempt.mockResolvedValueOnce({ requestId: input.requestId, status: "COMPLETED", response: stored });

      const result = await timeEntriesService.clockPhotoPunchIdempotent(input, KIOSK_CLOCK_ORIGIN);

      expect(result).toMatchObject({ workShift: { id: "shift-1" } });
      // La evidencia de una fichada confirmada nunca se compensa.
      expect(mockedCompensateManagedUpload).not.toHaveBeenCalled();
      expect(errorSpy).toHaveBeenCalledWith("CLOCK_PUNCH_POST_COMMIT_STEP_FAILED", expect.objectContaining({ requestId: input.requestId }));
      errorSpy.mockRestore();
    });

    it("salida: un paso posterior al commit que falla nunca compensa la evidencia de la salida confirmada", async () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
      repo.closeOpenWorkShift.mockResolvedValueOnce({ workShift: { id: "shift-open", startAt: openShift().startAt, endAt: new Date(), totalMinutes: 60, endPunchId: null } });
      mockedClearAuditCaches.mockImplementationOnce(() => { throw new Error("cache clear failed"); });

      await expect(timeEntriesService.clockPhotoPunch(punch("OUT"), KIOSK_CLOCK_ORIGIN, undefined, context([openShift()]))).rejects.toThrow("cache clear failed");
      expect(mockedCompensateManagedUpload).not.toHaveBeenCalled();
      errorSpy.mockRestore();
    });

    it("GET attempts: un PROCESSING vencido que justo se confirmó queda COMPLETED (la expiración nunca pisa una fichada confirmada)", async () => {
      const input = punch("IN");
      repo.findClockPunchAttempt.mockResolvedValueOnce({ requestId: input.requestId, employeeId: input.employeeId, deviceId: CLOCK_DEVICE_ID, status: "PROCESSING", startedAt: new Date(Date.now() - 10 * 60_000), response: null });
      repo.failClockPunchAttempt.mockResolvedValueOnce({ requestId: input.requestId, employeeId: input.employeeId, deviceId: CLOCK_DEVICE_ID, status: "COMPLETED", response: { workShift: { id: "shift-1" } } });

      const status = await timeEntriesService.clockPunchAttemptStatus(input.requestId, input.employeeId, CLOCK_DEVICE_ID);

      expect(status).toMatchObject({ status: "COMPLETED", response: { workShift: { id: "shift-1" } }, error: null });
    });
  });
});

// F7.1 (docs/decisions/FICHADOR_STANDALONE_PWA_PLAN.md §26.13): un intento
// FAILED conserva la metadata pública del error (hoy retryAfterSeconds) para
// que el reintento del mismo requestId y GET attempts reproduzcan exactamente
// la respuesta original.
// F12-PERF-3 (docs/decisions/F12_PERF_3_4.md): camino crítico PWA → primary
// (un objeto, antes de la transacción) → transacción (StorageFile + archive
// job + fichada + auditoría + intento) → 201. Google Drive nunca está acá.
describe("F12-PERF-3 — evidencia primaria y su persistencia transaccional", () => {
  const normalConcept = { id: "concept-normal", name: "Hora normal", status: "ACTIVO", systemRole: "NORMAL_BASE" };
  const REQUEST_ID = "66666666-6666-4666-8666-666666666666";
  const punch = (punchType: "IN" | "OUT") => ({ requestId: REQUEST_ID, employeeId: activeEmployee.id, punchType, photo: bigPhotoDataUrl(), faceValidationStatus: "VALID" as const });
  const context = (workShifts: unknown[] = []) => ({ ...activeEmployee, workShifts, hourConcepts: [] }) as never;
  const openShift = () => ({ id: "shift-open", startAt: new Date(Date.now() - 60 * 60_000), hourConcept: normalConcept });
  const expiredShift = () => ({ id: "shift-excedida", startAt: new Date(Date.now() - 21 * 60 * 60_000), hourConcept: normalConcept });
  const originalCooldown = env.CLOCK_PUNCH_COOLDOWN_SECONDS;

  beforeEach(() => {
    env.CLOCK_PUNCH_COOLDOWN_SECONDS = 0;
    repo.findDefaultHourConcept.mockResolvedValue({ hourConcept: normalConcept });
    repo.findBlockingNovelty.mockResolvedValue(null);
    repo.findLockedTimeEntry.mockResolvedValue(null);
  });

  afterEach(() => {
    env.CLOCK_PUNCH_COOLDOWN_SECONDS = originalCooldown;
  });

  it("sube un único objeto primario, antes de la transacción, con key determinista por dispositivo y requestId, sin carpeta por fichada (ni miniatura aunque venga en el payload)", async () => {
    repo.createOpenWorkShift.mockResolvedValueOnce({ id: "shift-1", startAt: new Date(), startPunchId: null });

    await timeEntriesService.clockPhotoPunch({ ...punch("IN"), thumbnail: bigPhotoDataUrl() }, KIOSK_CLOCK_ORIGIN, undefined, context());

    expect(mockedUploadManagedObject).toHaveBeenCalledTimes(1);
    const upload = mockedUploadManagedObject.mock.calls[0]![0];
    expect(upload).toMatchObject({ module: "FICHADAS", fileName: `${REQUEST_ID}.jpg`, mimeType: "image/jpeg", visibility: "SYSTEM_ONLY", purpose: "punch-photo", telemetryRequestId: REQUEST_ID });
    expect(upload.folderSegments).toEqual(["attendance", expect.stringMatching(/^\d{4}$/), expect.stringMatching(/^\d{2}$/), CLOCK_DEVICE_ID]);
    // Nada se persiste fuera de la transacción (el repositorio mockeado no corrió el writer).
    expect(mockedPersistManagedUploadWithArchive).not.toHaveBeenCalled();
    expect(mockedCompensateManagedUpload).not.toHaveBeenCalled();
  });

  it("una foto PNG conserva su extensión en la key", async () => {
    repo.createOpenWorkShift.mockResolvedValueOnce({ id: "shift-1", startAt: new Date(), startPunchId: null });
    const png = `data:image/png;base64,${Buffer.alloc(6000, 1).toString("base64")}`;

    await timeEntriesService.clockPhotoPunch({ ...punch("IN"), photo: png }, KIOSK_CLOCK_ORIGIN, undefined, context());

    expect(mockedUploadManagedObject.mock.calls[0]![0]).toMatchObject({ fileName: `${REQUEST_ID}.png`, mimeType: "image/png" });
  });

  it.each([
    ["ingreso", "IN", () => [] as unknown[], () => repo.createOpenWorkShift, () => repo.createOpenWorkShift.mockResolvedValueOnce({ id: "shift-1", startAt: new Date(), startPunchId: null })],
    ["salida", "OUT", () => [openShift()], () => repo.closeOpenWorkShift, () => repo.closeOpenWorkShift.mockResolvedValueOnce({ workShift: { id: "shift-open", startAt: openShift().startAt, endAt: new Date(), totalMinutes: 60, endPunchId: null } })],
    ["rollover", "IN", () => [expiredShift()], () => repo.rolloverExpiredOpenWorkShift, () => repo.rolloverExpiredOpenWorkShift.mockResolvedValueOnce({ id: "shift-new", startAt: new Date(), startPunchId: null })],
  ] as const)("%s: el writer persiste StorageFile + archive job con la tx de la fichada y la fichada lleva su photoFileId", async (_label, punchType, shifts, repoFn, arrange) => {
    arrange();

    await timeEntriesService.clockPhotoPunch(punch(punchType), KIOSK_CLOCK_ORIGIN, undefined, context(shifts()));

    const evidence = await evidenceWrittenBy(repoFn());
    expect(mockedPersistManagedUploadWithArchive).toHaveBeenCalledTimes(1);
    // PERF-5A: el StorageFile nace vinculado al punch (sin UPDATE posterior).
    expect(mockedPersistManagedUploadWithArchive).toHaveBeenCalledWith(PREPARED_UPLOAD, EVIDENCE_TX, { attendancePunchId: EVIDENCE_PUNCH_ID });
    expect(evidence).toMatchObject({ photoFileId: "file-1", photoStoragePath: "key-1", photoUrl: null, thumbnailFileId: null, deviceId: CLOCK_DEVICE_ID });
    expect(evidence.rawPayload.photo).toMatchObject({ storageFileId: "file-1", providerPath: "key-1", thumbnailStatus: "NOT_STORED" });
  });

  it("si la persistencia del StorageFile o del archive job falla dentro de la transacción, la fichada se revierte y el objeto se compensa", async () => {
    mockedPersistManagedUploadWithArchive.mockRejectedValueOnce(new Error("archive job insert failed"));
    repo.createOpenWorkShift.mockImplementationOnce(async (input: { prepareEvidence: (tx: unknown, punchId: string) => Promise<unknown> }) => {
      await input.prepareEvidence(EVIDENCE_TX, EVIDENCE_PUNCH_ID);
      return { id: "shift-1", startAt: new Date(), startPunchId: null };
    });

    await expect(timeEntriesService.clockPhotoPunch(punch("IN"), KIOSK_CLOCK_ORIGIN, undefined, context())).rejects.toThrow("archive job insert failed");

    expect(mockedCompensateManagedUpload).toHaveBeenCalledTimes(1);
    expect(mockedCompensateManagedUpload).toHaveBeenCalledWith(PREPARED_UPLOAD);
    expect(mockedClearAuditCaches).not.toHaveBeenCalled();
    expect(evaluateShiftEntry).not.toHaveBeenCalled();
  });

  it("si el upload primario falla, no se abre la transacción: 503 CLOCK_PHOTO_STORAGE_FAILED sin nada que compensar", async () => {
    mockedUploadManagedObject.mockRejectedValueOnce(new AppError("Neon Object Storage timeout", 504, "STORAGE_NEON_TIMEOUT"));

    await expect(timeEntriesService.clockPhotoPunch(punch("IN"), KIOSK_CLOCK_ORIGIN, undefined, context())).rejects.toMatchObject({ statusCode: 503, code: "CLOCK_PHOTO_STORAGE_FAILED" });

    expect(repo.createOpenWorkShift).not.toHaveBeenCalled();
    expect(mockedPersistManagedUploadWithArchive).not.toHaveBeenCalled();
    expect(mockedCompensateManagedUpload).not.toHaveBeenCalled();
  });
});

// PERF-5A (docs/decisions/F12_PERF_5.md): el OUT pide al repositorio sólo lo que usa.
describe("PERF-5A — salida sin lecturas redundantes", () => {
  const nightlessNormal = { id: "concept-normal", name: "Hora normal", status: "ACTIVO", systemRole: "NORMAL_BASE", kind: "NORMAL" };
  const context = () => ({ ...activeEmployee, workShifts: [{ id: "shift-open", startAt: new Date(Date.now() - 60 * 60_000), hourConcept: nightlessNormal }], hourConcepts: [] }) as never;
  const punchOut = () => ({ requestId: "77777777-7777-4777-8777-777777777777", employeeId: activeEmployee.id, punchType: "OUT" as const, photo: bigPhotoDataUrl(), faceValidationStatus: "VALID" as const });
  const originalCooldown = env.CLOCK_PUNCH_COOLDOWN_SECONDS;

  beforeEach(() => {
    env.CLOCK_PUNCH_COOLDOWN_SECONDS = 0;
    repo.findDefaultHourConcept.mockResolvedValue({ hourConcept: nightlessNormal });
    repo.findBlockingNovelty.mockResolvedValue(null);
    repo.findLockedTimeEntry.mockResolvedValue(null);
  });

  afterEach(() => {
    env.CLOCK_PUNCH_COOLDOWN_SECONDS = originalCooldown;
  });

  it("cierra sin pedir los TimeEntry de vuelta, con el kind de cada tramo, y deja la evaluación de salida en el job durable (PERF-5D)", async () => {
    const closed = { id: "shift-open", startAt: new Date(Date.now() - 60 * 60_000), endAt: new Date(), totalMinutes: 60, endPunchId: "punch-out", shiftTemplateId: "template-1" };
    repo.closeOpenWorkShift.mockResolvedValueOnce({ workShift: closed, entries: [], timeSegments: [] });

    await timeEntriesService.clockPhotoPunch(punchOut(), KIOSK_CLOCK_ORIGIN, undefined, context());

    const call = repo.closeOpenWorkShift.mock.calls[0]![0] as { returnEntries?: boolean; segments: Array<{ hourConceptKind?: string }> };
    expect(call.returnEntries).toBe(false);
    expect(call.segments.length).toBeGreaterThan(0);
    for (const segment of call.segments) expect(segment.hourConceptKind).toBe("NORMAL");
    // PERF-5D: el job relee la jornada en la transacción de su paso (con el
    // turno que adoptó el ingreso); acá no se evalúa.
    expect(evaluateShiftExit).not.toHaveBeenCalled();
    await expect(postProcessJobWrittenBy(repo.closeOpenWorkShift, { attendancePunchId: "punch-out", workShiftId: "shift-open" })).resolves.toMatchObject({ kind: "EXIT" });
  });
});

// PERF-5B (docs/decisions/F12_PERF_5.md): contexto por request y lecturas en paralelo seguras.
describe("PERF-5B — contexto de la fichada y lecturas en paralelo", () => {
  const normalConcept = { id: "concept-normal", name: "Hora normal", status: "ACTIVO", systemRole: "NORMAL_BASE", kind: "NORMAL" };
  const punch = (punchType: "IN" | "OUT", requestId = "88888888-8888-4888-8888-888888888888") => ({ requestId, employeeId: activeEmployee.id, punchType, photo: bigPhotoDataUrl(), faceValidationStatus: "VALID" as const });
  const context = (workShifts: unknown[] = [], attendancePunches: Array<{ timestamp: Date }> = []) => ({ ...activeEmployee, workShifts, hourConcepts: [], attendancePunches });
  const openShift = (minutesAgo = 60) => ({ id: "shift-open", startAt: new Date(Date.now() - minutesAgo * 60_000), hourConcept: normalConcept });
  const secondsAgo = (seconds: number) => new Date(Date.now() - seconds * 1000);
  const originalCooldown = env.CLOCK_PUNCH_COOLDOWN_SECONDS;
  const mockedSpecialHours = resolveSpecialHourRulesByDate as unknown as Mock;
  function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<T>((ok, ko) => { resolve = ok; reject = ko; });
    return { promise, resolve, reject };
  }
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

  beforeEach(() => {
    env.CLOCK_PUNCH_COOLDOWN_SECONDS = 60;
    repo.findDefaultHourConcept.mockResolvedValue({ hourConcept: normalConcept });
    repo.findBlockingNovelty.mockResolvedValue(null);
    repo.findLockedTimeEntry.mockResolvedValue(null);
    repo.findLatestClockPunchSince.mockResolvedValue(null);
    repo.createClockPunchAttempt.mockResolvedValue({});
  });

  afterEach(() => {
    env.CLOCK_PUNCH_COOLDOWN_SECONDS = originalCooldown;
  });

  it("el camino idempotente resuelve contexto (con la ventana del cooldown) y concepto en la misma ronda, antes del intento, y no los vuelve a consultar", async () => {
    repo.findClockValidationContext.mockResolvedValue(context());
    repo.createOpenWorkShift.mockResolvedValueOnce({ id: "shift-1", startAt: new Date(), startPunchId: null });
    const before = Date.now();

    await timeEntriesService.clockPhotoPunchIdempotent(punch("IN"), KIOSK_CLOCK_ORIGIN);

    const [employeeId, cooldownSince] = repo.findClockValidationContext.mock.calls[0]! as [string, Date];
    expect(employeeId).toBe(activeEmployee.id);
    expect(cooldownSince.getTime()).toBeGreaterThanOrEqual(before - 60_000);
    expect(cooldownSince.getTime()).toBeLessThanOrEqual(Date.now() - 60_000);
    expect(repo.findDefaultHourConcept).toHaveBeenCalledTimes(1);
    expect(repo.findDefaultHourConcept).toHaveBeenCalledWith(activeEmployee.id, undefined);
    expect(repo.findDefaultHourConcept.mock.invocationCallOrder[0]!).toBeLessThan(repo.createClockPunchAttempt.mock.invocationCallOrder[0]!);
    expect(repo.findLatestClockPunchSince).not.toHaveBeenCalled();
  });

  it("un IN de un cliente viejo con hourConceptId pide ese concepto (y sigue rechazando uno que no sea la base)", async () => {
    repo.findClockValidationContext.mockResolvedValue(context());
    repo.findDefaultHourConcept.mockResolvedValueOnce({ hourConcept: { id: "concept-sereno", name: "Sereno", status: "ACTIVO", systemRole: null } });
    repo.failClockPunchAttempt.mockResolvedValueOnce({});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    await expect(timeEntriesService.clockPhotoPunchIdempotent({ ...punch("IN"), hourConceptId: "concept-sereno" }, KIOSK_CLOCK_ORIGIN)).rejects.toMatchObject({ statusCode: 409, code: "CLOCK_HOUR_CONCEPT_NOT_ALLOWED" });
    expect(repo.findDefaultHourConcept).toHaveBeenCalledWith(activeEmployee.id, "concept-sereno");
    expect(mockedUploadManagedObject).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it("cooldown preliminar desde el contexto: dentro de la ventana responde 409 con retryAfterSeconds y no sube la foto", async () => {
    repo.findClockValidationContext.mockResolvedValue(context([openShift()], [{ timestamp: secondsAgo(15) }]));
    repo.failClockPunchAttempt.mockResolvedValueOnce({});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    await expect(timeEntriesService.clockPhotoPunchIdempotent(punch("OUT"), KIOSK_CLOCK_ORIGIN)).rejects.toMatchObject({ statusCode: 409, code: "CLOCK_PUNCH_COOLDOWN", retryAfterSeconds: 45 });
    expect(mockedUploadManagedObject).not.toHaveBeenCalled();
    expect(repo.findLatestClockPunchSince).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it("una fichada traída por el contexto pero ya fuera de la ventana real no bloquea", async () => {
    // cooldownSince se toma un instante antes que la ventana real: una fichada justo en ese borde no cuenta.
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = new Date("2026-10-16T12:00:00.000Z");
    vi.setSystemTime(start);
    repo.findClockValidationContext.mockImplementationOnce(async () => {
      vi.setSystemTime(new Date(start.getTime() + 2_000));
      return context([], [{ timestamp: new Date(start.getTime() - 59_000) }]);
    });
    repo.createOpenWorkShift.mockResolvedValueOnce({ id: "shift-1", startAt: new Date(), startPunchId: null });

    await expect(timeEntriesService.clockPhotoPunchIdempotent(punch("IN"), KIOSK_CLOCK_ORIGIN)).resolves.toMatchObject({ workShift: { id: "shift-1" } });
    vi.useRealTimers();
  });

  it("OUT: clasificación y Horas Especiales arrancan mientras la foto se sube, y llegan a closeOpenWorkShift", async () => {
    const upload = deferred<unknown>();
    mockedUploadManagedObject.mockImplementationOnce(() => upload.promise);
    const specialHours = new Map([["2026-10-16", { multiplier: 2, matchedRules: [], winners: [], conflicting: false }]]);
    mockedSpecialHours.mockResolvedValueOnce(specialHours);
    repo.closeOpenWorkShift.mockResolvedValueOnce({ workShift: { id: "shift-open", startAt: openShift().startAt, endAt: new Date(), totalMinutes: 60, endPunchId: "punch-out" }, entries: [], timeSegments: [] });
    env.CLOCK_PUNCH_COOLDOWN_SECONDS = 0;

    const pending = timeEntriesService.clockPhotoPunch(punch("OUT"), KIOSK_CLOCK_ORIGIN, undefined, context([openShift()]) as never);
    await flush();
    expect(mockedFindActiveRules).toHaveBeenCalledTimes(1);
    expect(mockedFindEnabledConceptIds).toHaveBeenCalledTimes(1);
    expect(mockedSpecialHours).toHaveBeenCalledWith(activeEmployee.id, [expect.any(Date)]);
    expect(repo.closeOpenWorkShift).not.toHaveBeenCalled();

    upload.resolve({ input: {}, fileName: "req.jpg", uploaded: { provider: "neon_object_storage", storageKey: "key-1" }, selectedProvider: {} });
    await pending;
    expect(repo.closeOpenWorkShift).toHaveBeenCalledWith(expect.objectContaining({ specialHours }));
  });

  it("OUT: si las Horas Especiales fallan (historia faltante), se compensa la foto y se propaga el mismo error, sin rechazo sin manejar", async () => {
    const missing = new AppError("No hay historia laboral", 409, "SPECIAL_HOUR_SCOPE_HISTORY_MISSING");
    mockedSpecialHours.mockRejectedValueOnce(missing);
    env.CLOCK_PUNCH_COOLDOWN_SECONDS = 0;

    await expect(timeEntriesService.clockPhotoPunch(punch("OUT"), KIOSK_CLOCK_ORIGIN, undefined, context([openShift()]) as never)).rejects.toBe(missing);
    expect(mockedCompensateManagedUpload).toHaveBeenCalledWith(PREPARED_UPLOAD);
    expect(repo.closeOpenWorkShift).not.toHaveBeenCalled();
  });

  it("OUT: si falla el upload, el error es el del upload aunque una lectura en paralelo también falle", async () => {
    mockedUploadManagedObject.mockRejectedValueOnce(new AppError("Neon Object Storage timeout", 504, "STORAGE_NEON_TIMEOUT"));
    mockedSpecialHours.mockRejectedValueOnce(new Error("db down"));
    env.CLOCK_PUNCH_COOLDOWN_SECONDS = 0;

    await expect(timeEntriesService.clockPhotoPunch(punch("OUT"), KIOSK_CLOCK_ORIGIN, undefined, context([openShift()]) as never)).rejects.toMatchObject({ statusCode: 503, code: "CLOCK_PHOTO_STORAGE_FAILED" });
    expect(repo.closeOpenWorkShift).not.toHaveBeenCalled();
  });

  it("rollover: el régimen de la jornada vencida se resuelve mientras la foto se sube", async () => {
    const upload = deferred<unknown>();
    mockedUploadManagedObject.mockImplementationOnce(() => upload.promise);
    repo.rolloverExpiredOpenWorkShift.mockResolvedValueOnce({ id: "shift-new", startAt: new Date(), startPunchId: null });
    env.CLOCK_PUNCH_COOLDOWN_SECONDS = 0;

    const pending = timeEntriesService.clockPhotoPunch(punch("IN"), KIOSK_CLOCK_ORIGIN, undefined, context([openShift(21 * 60)]) as never);
    await flush();
    expect(mockedResolveActiveWorkRegime).toHaveBeenCalledTimes(1);

    upload.resolve({ input: {}, fileName: "req.jpg", uploaded: { provider: "neon_object_storage", storageKey: "key-1" }, selectedProvider: {} });
    await expect(pending).resolves.toMatchObject({ previousOpenShift: { id: "shift-open", status: "FALTA_SALIDA" } });
    expect(mockedResolveActiveWorkRegime).toHaveBeenCalledTimes(1);
  });
});

describe("F7.1 — metadata pública del error en intentos idempotentes", () => {
  const ATTEMPT_ID = "77777777-7777-4777-8777-777777777777";
  const input = () => ({ ...clockPhotoPunchInput(), requestId: ATTEMPT_ID, punchType: "OUT" as const });
  const failedAttempt = (overrides: Record<string, unknown> = {}) => ({
    requestId: ATTEMPT_ID, employeeId: activeEmployee.id, deviceId: CLOCK_DEVICE_ID, punchType: "SALIDA", requestHash: clockAttemptHash(input()),
    status: "FAILED", startedAt: new Date(), errorCode: "CLOCK_PUNCH_COOLDOWN", errorMessage: "Ya registraste una fichada hace instantes.", httpStatus: 409,
    response: { error: { retryAfterSeconds: 42 } },
    ...overrides,
  });

  beforeEach(() => {
    repo.findClockValidationContext.mockResolvedValue({ ...activeEmployee, workShifts: [], hourConcepts: [], attendancePunches: [] });
  });

  it("el reintento del mismo requestId reproduce el 409 con el retryAfterSeconds guardado, aunque haya pasado el tiempo", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date(Date.now() + 30_000)); // no se recalcula con el reloj
      repo.createClockPunchAttempt.mockRejectedValueOnce(prismaKnownError("P2002"));
      repo.findClockPunchAttempt.mockResolvedValueOnce(failedAttempt());

      const error = await timeEntriesService.clockPhotoPunchIdempotent(input(), KIOSK_CLOCK_ORIGIN).catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(AppError);
      expect(error).toMatchObject({ statusCode: 409, code: "CLOCK_PUNCH_COOLDOWN", message: "Ya registraste una fichada hace instantes.", retryAfterSeconds: 42 });
      expect((error as AppError).details).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("un FAILED sin metadata (otros errores, intentos anteriores a F7.1) mantiene el contrato: sin retryAfterSeconds", async () => {
    repo.createClockPunchAttempt.mockRejectedValueOnce(prismaKnownError("P2002"));
    repo.findClockPunchAttempt.mockResolvedValueOnce(failedAttempt({ errorCode: "CLOCK_ALREADY_OPEN", errorMessage: "Ya existe un ingreso abierto.", response: null }));

    const error = await timeEntriesService.clockPhotoPunchIdempotent(input(), KIOSK_CLOCK_ORIGIN).catch((caught: unknown) => caught);

    expect(error).toMatchObject({ statusCode: 409, code: "CLOCK_ALREADY_OPEN" });
    expect((error as AppError).retryAfterSeconds).toBeUndefined();
  });

  it.each([
    ["texto", { error: { retryAfterSeconds: "42" } }],
    ["negativo", { error: { retryAfterSeconds: -1 } }],
    ["decimal", { error: { retryAfterSeconds: 1.5 } }],
    ["forma ajena", { retryAfterSeconds: 42 }],
  ])("metadata guardada con forma inválida (%s) se ignora, nunca se publica", async (_label, response) => {
    repo.createClockPunchAttempt.mockRejectedValueOnce(prismaKnownError("P2002"));
    repo.findClockPunchAttempt.mockResolvedValueOnce(failedAttempt({ response }));

    const error = await timeEntriesService.clockPhotoPunchIdempotent(input(), KIOSK_CLOCK_ORIGIN).catch((caught: unknown) => caught);

    expect((error as AppError).retryAfterSeconds).toBeUndefined();
  });

  it("otro error que no trae retryAfterSeconds se persiste sin él (contrato anterior intacto)", async () => {
    repo.createClockPunchAttempt.mockResolvedValueOnce({});
    repo.failClockPunchAttempt.mockResolvedValueOnce({});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(timeEntriesService.clockPhotoPunchIdempotent({ ...input(), faceValidationStatus: "NO_FACE" }, KIOSK_CLOCK_ORIGIN)).rejects.toMatchObject({ code: "CLOCK_FACE_VALIDATION_FAILED" });

    const [, stored] = repo.failClockPunchAttempt.mock.calls[0]! as [string, Record<string, unknown>];
    expect(stored).toEqual({ code: "CLOCK_FACE_VALIDATION_FAILED", message: expect.any(String), httpStatus: 422, retryAfterSeconds: undefined });
    expect(stored).not.toHaveProperty("details");
    errorSpy.mockRestore();
  });

  it("GET attempts de un FAILED por cooldown expone el mismo retryAfterSeconds dentro de error y nunca la metadata como response", async () => {
    repo.findClockPunchAttempt.mockResolvedValueOnce(failedAttempt());

    const state = await timeEntriesService.clockPunchAttemptStatus(ATTEMPT_ID, activeEmployee.id, CLOCK_DEVICE_ID);

    expect(state).toEqual({
      requestId: ATTEMPT_ID,
      status: "FAILED",
      response: null,
      error: { code: "CLOCK_PUNCH_COOLDOWN", message: "Ya registraste una fichada hace instantes.", httpStatus: 409, retryAfterSeconds: 42 },
    });
  });

  it("GET attempts de un FAILED sin metadata no inventa retryAfterSeconds", async () => {
    repo.findClockPunchAttempt.mockResolvedValueOnce(failedAttempt({ errorCode: "CLOCK_ALREADY_OPEN", response: null }));
    const state = await timeEntriesService.clockPunchAttemptStatus(ATTEMPT_ID, activeEmployee.id, CLOCK_DEVICE_ID);
    expect(state.error).not.toHaveProperty("retryAfterSeconds");
    expect(state.response).toBeNull();
  });

  it("otro dispositivo sigue sin ver ni reusar el intento (404 / KEY_REUSED sin retryAfterSeconds)", async () => {
    repo.findClockPunchAttempt.mockResolvedValueOnce(failedAttempt());
    await expect(timeEntriesService.clockPunchAttemptStatus(ATTEMPT_ID, activeEmployee.id, OTHER_CLOCK_DEVICE_ID)).rejects.toMatchObject({ statusCode: 404, code: "CLOCK_ATTEMPT_NOT_FOUND" });

    repo.createClockPunchAttempt.mockRejectedValueOnce(prismaKnownError("P2002"));
    repo.findClockPunchAttempt.mockResolvedValueOnce(failedAttempt());
    const reused = await timeEntriesService.clockPhotoPunchIdempotent(input(), { ...KIOSK_CLOCK_ORIGIN, device: { id: OTHER_CLOCK_DEVICE_ID, name: "Otro" } }).catch((caught: unknown) => caught);
    expect(reused).toMatchObject({ statusCode: 409, code: "CLOCK_IDEMPOTENCY_KEY_REUSED" });
    expect((reused as AppError).retryAfterSeconds).toBeUndefined();
  });
});

// docs/decisions/WORKED_TIME_ACCOUNTING_MODEL.md — reemplaza las columnas
// "Horas especiales"/"Total liquidable" (8 + 4 Sereno x2 = 24): el export sale
// exclusivamente de la contabilidad única (mismo cálculo que grilla y cierre).
describe("exportByPerson — contabilidad de tiempo trabajado", () => {
  const rrhhUser = { id: "user-1", role: "NIVEL_1_RRHH" } as Express.AuthUser;
  const employee = {
    id: "employee-1",
    cuil: "20-1-1",
    lastName: "Perez",
    firstName: "Juan",
    legajo: "0001",
    costCenter: { code: "CC1" },
    companies: [{ isPrimary: true, company: { name: "Empresa 1" } }],
  };

  function exportEntry(overrides: Partial<{ employeeId: string; day: number; hours: string; status: string; systemRole: string | null; appliedMultiplier: number; ruleNames: string[]; wasConflicting: boolean }> = {}) {
    return {
      employeeId: overrides.employeeId ?? "employee-1",
      day: overrides.day ?? 1,
      hours: { toString: () => overrides.hours ?? "8" },
      status: overrides.status ?? "APROBADO",
      hourConcept: { systemRole: overrides.systemRole === undefined ? "NORMAL_BASE" : overrides.systemRole },
      appliedMultiplier: overrides.appliedMultiplier ?? 1,
      timeSegment: {
        specialHourRuleApplications: (overrides.ruleNames ?? []).map((name) => ({ wasConflicting: overrides.wasConflicting ?? false, doubleHourRule: { name } })),
      },
      employee: { ...employee, id: overrides.employeeId ?? "employee-1" },
    };
  }

  const sereno = { workTreatment: "WITHIN_BASE", name: "Sereno", code: "HOR-001" };
  const colectivo = { workTreatment: "ADDITIVE_TO_WORKED_TOTAL", name: "Colectivo", code: "HOR-002" };
  function exportBreakdown(concept: typeof sereno, day: number, minutes: number, appliedMultiplier = 1, employeeId = "employee-1") {
    return { employeeId, day, hourConceptId: concept.code, minutes, appliedMultiplier, startAt: null, endAt: null, status: "APROBADO", hourConcept: concept };
  }

  it("caso obligatorio — base 8 + Sereno 3 + Colectivo 1 en domingo x2: permite reconstruir 8/5/3/1/9 y 10/6/2/18 (nunca 22 ni 24)", async () => {
    repo.findForExport.mockResolvedValue([exportEntry({ day: 27, appliedMultiplier: 2, ruleNames: ["Domingos"] })]);
    repo.findBreakdownsForExport.mockResolvedValue([exportBreakdown(sereno, 27, 180, 2), exportBreakdown(colectivo, 27, 60, 2)]);

    const result = await timeEntriesService.exportByPerson({ period: "2026-08", includeInReview: false }, rrhhUser);

    expect(result.rows).toEqual([expect.objectContaining({
      "Horas base": "8",
      "Horas normales": "5",
      "Sereno (horas reales)": "3",
      "Colectivo (horas reales)": "1",
      "Total trabajado": "9",
      "Horas normales (para liquidación)": "10",
      "Sereno (para liquidación)": "6",
      "Colectivo (para liquidación)": "2",
      "Equivalencia para liquidación": "18",
      "Reglas de horas especiales aplicadas": "Domingos",
    })]);
    // Columnas en orden: identidad, reales (dentro de la jornada antes que adicionales), liquidación.
    expect(result.columns.map((column) => column.key)).toEqual([
      "CUIL", "Apellido", "Nombre", "Legajo", "Empresa", "Centro de costo",
      "Horas base", "Horas normales", "Sereno (horas reales)", "Colectivo (horas reales)", "Total trabajado",
      "Horas normales (para liquidación)", "Sereno (para liquidación)", "Colectivo (para liquidación)", "Equivalencia para liquidación",
      "Reglas de horas especiales aplicadas", "Conflicto de reglas", "Estado",
    ]);
    expect(result.columns.find((column) => column.key === "Total trabajado")?.kind).toBe("hours");
  });

  // §17: el export sirve para liquidar por concepto — cada concepto trae sus
  // horas reales y sus horas para liquidación sumando cada día con su
  // multiplicador; la equivalencia total queda como control.
  it("período mixto por concepto: Colectivo 6 h x1 + 2 h x2 → 8 reales / 10 para liquidación; Sereno 6 x1 + 1 x2 → 7 / 8", async () => {
    repo.findForExport.mockResolvedValue([
      exportEntry({ day: 1, hours: "8" }), exportEntry({ day: 2, hours: "8" }), exportEntry({ day: 3, hours: "8" }),
      exportEntry({ day: 5, hours: "2", appliedMultiplier: 2, ruleNames: ["Feriados"] }),
    ]);
    repo.findBreakdownsForExport.mockResolvedValue([
      exportBreakdown(colectivo, 1, 120), exportBreakdown(colectivo, 2, 120), exportBreakdown(colectivo, 3, 120), exportBreakdown(colectivo, 5, 120, 2),
      exportBreakdown(sereno, 1, 120), exportBreakdown(sereno, 2, 120), exportBreakdown(sereno, 3, 120), exportBreakdown(sereno, 5, 60, 2),
    ]);

    const result = await timeEntriesService.exportByPerson({ period: "2026-10", includeInReview: false }, rrhhUser);

    expect(result.rows).toEqual([expect.objectContaining({
      "Colectivo (horas reales)": "8",
      "Colectivo (para liquidación)": "10",
      "Sereno (horas reales)": "7",
      "Sereno (para liquidación)": "8",
      // Horas normales: (8−2)×3 + (2−1) = 19 reales; 18 x1 + 1 x2 = 20 para liquidación.
      "Horas normales": "19",
      "Horas normales (para liquidación)": "20",
      // Total trabajado real: base 26 + adicionales 8.
      "Total trabajado": "34",
    })]);
  });

  it("Horas base sólo desde NORMAL_BASE — un TimeEntry legacy no-Normal no infla nada", async () => {
    repo.findForExport.mockResolvedValue([exportEntry({ hours: "8" }), exportEntry({ hours: "2", systemRole: null })]);

    const result = await timeEntriesService.exportByPerson({ period: "2026-08", includeInReview: false }, rrhhUser);

    expect(result.rows).toEqual([expect.objectContaining({ "Horas base": "8", "Horas normales": "8", "Total trabajado": "8", "Equivalencia para liquidación": "8" })]);
  });

  it("una persona con sólo Colectivo (sin TimeEntry) en domingo x2 también se exporta: real 2, equivalencia 4", async () => {
    repo.findForExport.mockResolvedValue([]);
    repo.findBreakdownsForExport.mockResolvedValue([exportBreakdown(colectivo, 9, 120, 2, "employee-2")]);
    repo.findEmployeesForExport.mockResolvedValue([{ ...employee, id: "employee-2", lastName: "Gomez" }]);

    const result = await timeEntriesService.exportByPerson({ period: "2026-08", includeInReview: false }, rrhhUser);

    expect(repo.findEmployeesForExport).toHaveBeenCalledWith(["employee-2"]);
    expect(repo.findClosuresForExport).toHaveBeenCalledWith(["employee-2"], "2026-08");
    expect(result.rows).toEqual([expect.objectContaining({
      Apellido: "Gomez", "Horas base": "0", "Total trabajado": "2", "Equivalencia para liquidación": "4", Estado: "APROBADO",
    })]);
  });

  it("Domingo x2 sin conceptos: total trabajado real 8, equivalencia 16 en su propia columna", async () => {
    repo.findForExport.mockResolvedValue([exportEntry({ appliedMultiplier: 2, ruleNames: ["Domingo x2"] })]);

    const result = await timeEntriesService.exportByPerson({ period: "2026-08", includeInReview: false }, rrhhUser);

    expect(result.rows).toEqual([expect.objectContaining({ "Total trabajado": "8", "Equivalencia para liquidación": "16", "Reglas de horas especiales aplicadas": "Domingo x2" })]);
  });

  it("conflicto de prioridad (empate): columna 'Conflicto de reglas' marca 'Sí'; sin conflicto queda vacía", async () => {
    repo.findForExport.mockResolvedValue([exportEntry({ appliedMultiplier: 2.5, ruleNames: ["Domingo Odwyer", "Domingo Pañol"], wasConflicting: true })]);
    const conflicted = await timeEntriesService.exportByPerson({ period: "2026-08", includeInReview: false }, rrhhUser);
    expect(conflicted.rows).toEqual([expect.objectContaining({ "Conflicto de reglas": "Sí", "Reglas de horas especiales aplicadas": "Domingo Odwyer, Domingo Pañol" })]);

    repo.findForExport.mockResolvedValue([exportEntry()]);
    const clean = await timeEntriesService.exportByPerson({ period: "2026-08", includeInReview: false }, rrhhUser);
    expect(clean.rows).toEqual([expect.objectContaining({ "Conflicto de reglas": "" })]);
  });

  it("dos conceptos con el mismo nombre se distinguen por código en el encabezado", async () => {
    repo.findForExport.mockResolvedValue([exportEntry()]);
    repo.findBreakdownsForExport.mockResolvedValue([
      exportBreakdown({ workTreatment: "ADDITIVE_TO_WORKED_TOTAL", name: "Traslado", code: "TR-1" }, 1, 60),
      exportBreakdown({ workTreatment: "ADDITIVE_TO_WORKED_TOTAL", name: "Traslado", code: "TR-2" }, 1, 30),
    ]);

    const result = await timeEntriesService.exportByPerson({ period: "2026-08", includeInReview: false }, rrhhUser);

    expect(result.rows[0]).toMatchObject({ "Traslado (TR-1) (horas reales)": "1", "Traslado (TR-2) (horas reales)": "0.5", "Total trabajado": "9.5" });
  });

  it("CSV: usa exactamente las columnas del export (mismo orden)", () => {
    const csv = timeEntriesExportToCsv([{ key: "Legajo", kind: "text" }, { key: "Total trabajado", kind: "hours" }], [{ Legajo: "0001", "Total trabajado": "9" }]);
    expect(csv).toBe("Legajo;Total trabajado\r\n0001;9");
  });

  /**
   * Etapa 15E.2 (docs/decisions/TIME_EXPORT_CLOSURE_GATE_15E2.md): la
   * exportación DEFINITIVA (includeInReview=false, el default) exige que
   * MonthlyTimeClosure esté CERRADO para cada empleado incluido (también
   * quienes sólo tienen conceptos). Sin cierre, o con cualquier otro estado,
   * se bloquea el export completo antes de construir filas — nunca parcial.
   */
  describe("gate de cierre mensual aprobado para exportación definitiva (Etapa 15E.2)", () => {
    it("cierre CERRADO: permite la exportación y la marca como definitiva", async () => {
      repo.findForExport.mockResolvedValue([exportEntry()]);
      repo.findClosuresForExport.mockResolvedValue([{ employeeId: "employee-1", status: "CERRADO" }]);

      const result = await timeEntriesService.exportByPerson({ period: "2026-08", includeInReview: false }, rrhhUser);

      expect(result.definitive).toBe(true);
      expect(result.rows).toHaveLength(1);
      expect(repo.findClosuresForExport).toHaveBeenCalledWith(["employee-1"], "2026-08");
    });

    it("sin ningún MonthlyTimeClosure para el período: bloquea sin armar filas", async () => {
      repo.findForExport.mockResolvedValue([exportEntry()]);
      repo.findClosuresForExport.mockResolvedValue([]);

      await expect(
        timeEntriesService.exportByPerson({ period: "2026-08", includeInReview: false }, rrhhUser),
      ).rejects.toMatchObject({ statusCode: 409, code: "MONTHLY_CLOSURE_NOT_APPROVED" });
      expect(repo.findEmployeesForExport).not.toHaveBeenCalled();
    });

    it.each(["ABIERTO"] as const)(
      "cierre en estado %s (no CERRADO): bloquea sin generar el archivo",
      async (status) => {
        repo.findForExport.mockResolvedValue([exportEntry()]);
        repo.findClosuresForExport.mockResolvedValue([{ employeeId: "employee-1", status }]);

        await expect(
          timeEntriesService.exportByPerson({ period: "2026-08", includeInReview: false }, rrhhUser),
        ).rejects.toMatchObject({ statusCode: 409, code: "MONTHLY_CLOSURE_NOT_APPROVED" });
      },
    );

    it("multi-empleado: si uno solo no está aprobado (aunque sólo tenga conceptos), bloquea el export completo", async () => {
      repo.findForExport.mockResolvedValue([exportEntry({ employeeId: "employee-1" })]);
      repo.findBreakdownsForExport.mockResolvedValue([exportBreakdown(colectivo, 3, 60, 1, "employee-2")]);
      repo.findClosuresForExport.mockResolvedValue([
        { employeeId: "employee-1", status: "CERRADO" },
        { employeeId: "employee-2", status: "ABIERTO" },
      ]);

      await expect(
        timeEntriesService.exportByPerson({ period: "2026-08", includeInReview: false }, rrhhUser),
      ).rejects.toMatchObject({ code: "MONTHLY_CLOSURE_NOT_APPROVED" });
    });

    it("no registra auditoría de EXPORT cuando el cierre no está aprobado (no hay export exitoso que auditar)", async () => {
      repo.findForExport.mockResolvedValue([exportEntry()]);
      repo.findClosuresForExport.mockResolvedValue([{ employeeId: "employee-1", status: "ABIERTO" }]);

      await expect(
        timeEntriesService.exportByPerson({ period: "2026-08", includeInReview: false }, rrhhUser),
      ).rejects.toMatchObject({ code: "MONTHLY_CLOSURE_NOT_APPROVED" });
      expect(mockedAuditRegister).not.toHaveBeenCalled();
    });

    it("includeInReview=true (preview): no exige cierre aprobado y marca la respuesta como no definitiva", async () => {
      repo.findForExport.mockResolvedValue([exportEntry({ status: "EN_REVISION" })]);
      repo.findClosuresForExport.mockResolvedValue([]); // ni siquiera hay cierre — igual permite el preview

      const result = await timeEntriesService.exportByPerson({ period: "2026-08", includeInReview: true }, rrhhUser);

      expect(result.definitive).toBe(false);
      expect(result.rows).toHaveLength(1);
      expect(repo.findClosuresForExport).not.toHaveBeenCalled();
    });

    it("sin filas para exportar (período vacío): no consulta cierres ni bloquea, devuelve vacío", async () => {
      repo.findForExport.mockResolvedValue([]);

      const result = await timeEntriesService.exportByPerson({ period: "2026-08", includeInReview: false }, rrhhUser);

      expect(result).toMatchObject({ total: 0, rows: [], definitive: true });
      expect(repo.findClosuresForExport).not.toHaveBeenCalled();
    });
  });
});

describe("homeSummary — Etapa 14G.2 (Inicio de Gestión horaria)", () => {
  const cargaUser = { id: "user-carga", role: "NIVEL_3_CARGA_HORARIA" } as Express.AuthUser;
  const rrhhUser = { id: "user-rrhh", role: "NIVEL_1_RRHH" } as Express.AuthUser;
  const supervisionUser = { id: "user-sup", role: "NIVEL_2_SUPERVISION" } as Express.AuthUser;

  it("rol carga (Nivel 3): sólo llama homeCounts, no novedades ni asistencia (evita queries que Inicio no muestra para este rol)", async () => {
    repo.homeCounts.mockResolvedValue({ sinCargar: 3, devueltos: 1, enRevision: 2 });

    const result = await timeEntriesService.homeSummary(cargaUser);

    expect(repo.homeCounts).toHaveBeenCalledTimes(1);
    expect(repo.pendingNoveltiesCount).not.toHaveBeenCalled();
    expect(repo.attendanceObservedCount).not.toHaveBeenCalled();
    expect(result).toEqual({
      role: "carga",
      period: result.period,
      paraCargar: 3,
      devueltosParaCorregir: 1,
      enviadoEsperandoRevision: 2,
    });
  });

  it("rol revisión (Nivel 1/2): llama las 3 queries independientes (homeCounts, novedades, asistencia) — Etapa 14G.2 las corre en un único Promise.all", async () => {
    repo.homeCounts.mockResolvedValue({ sinCargar: 0, devueltos: 0, enRevision: 5 });
    repo.pendingNoveltiesCount.mockResolvedValue(4);
    repo.attendanceObservedCount.mockResolvedValue(2);

    const result = await timeEntriesService.homeSummary(rrhhUser);

    expect(repo.homeCounts).toHaveBeenCalledTimes(1);
    expect(repo.pendingNoveltiesCount).toHaveBeenCalledTimes(1);
    expect(repo.attendanceObservedCount).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      role: "revision",
      period: result.period,
      paraRevisarHoy: 5,
      novedadesPendientes: 4,
      fichadasObservadas: 2,
    });
  });

  it("no depende de un orden secuencial entre homeCounts y las otras dos — sigue funcionando si homeCounts resuelve después (regresión de la Etapa 14G.2: antes de paralelizar, un await previo a homeCounts hubiera bloqueado esto)", async () => {
    let resolveHomeCounts!: (value: { sinCargar: number; devueltos: number; enRevision: number }) => void;
    repo.homeCounts.mockReturnValue(new Promise((resolve) => { resolveHomeCounts = resolve; }));
    repo.pendingNoveltiesCount.mockResolvedValue(1);
    repo.attendanceObservedCount.mockResolvedValue(1);

    const pending = timeEntriesService.homeSummary(rrhhUser);
    // Las otras dos ya fueron invocadas aunque homeCounts todavía no resolvió
    // — si siguiera habiendo un `await homeCounts(...)` previo al resto, esto
    // fallaría porque nunca se llamarían hasta que homeCounts resolviera.
    expect(repo.pendingNoveltiesCount).toHaveBeenCalledTimes(1);
    expect(repo.attendanceObservedCount).toHaveBeenCalledTimes(1);

    resolveHomeCounts({ sinCargar: 0, devueltos: 0, enRevision: 9 });
    const result = await pending;
    expect(result).toMatchObject({ paraRevisarHoy: 9 });
  });

  it("scope/RBAC: pasa el mismo employeeAccessWhere(user) a las 3 queries — nunca un scope distinto ni sin restricción para un rol acotado", async () => {
    repo.homeCounts.mockResolvedValue({ sinCargar: 0, devueltos: 0, enRevision: 0 });
    repo.pendingNoveltiesCount.mockResolvedValue(0);
    repo.attendanceObservedCount.mockResolvedValue(0);

    await timeEntriesService.homeSummary(supervisionUser);

    const expectedAccess = employeeAccessWhere(supervisionUser);
    expect(repo.homeCounts.mock.calls[0]![1]).toEqual(expectedAccess);
    expect(repo.pendingNoveltiesCount.mock.calls[0]![0]).toEqual(expectedAccess);
    expect(repo.attendanceObservedCount.mock.calls[0]![0].employeeAccessWhere).toEqual(expectedAccess);
    // Nivel 2 (supervisión) nunca debe recibir el scope vacío de RRHH ({}) —
    // confirma que no se "subió" el nivel de acceso por accidente al tocar
    // el paralelizado.
    expect(expectedAccess).not.toEqual({});
  });

  it("scope RRHH (sin restricción) se preserva igual que antes de paralelizar", async () => {
    repo.homeCounts.mockResolvedValue({ sinCargar: 0, devueltos: 0, enRevision: 0 });
    repo.pendingNoveltiesCount.mockResolvedValue(0);
    repo.attendanceObservedCount.mockResolvedValue(0);

    await timeEntriesService.homeSummary(rrhhUser);

    expect(repo.homeCounts.mock.calls[0]![1]).toEqual({});
    expect(repo.pendingNoveltiesCount.mock.calls[0]![0]).toEqual({});
    expect(repo.attendanceObservedCount.mock.calls[0]![0].employeeAccessWhere).toEqual({});
  });

  it("el período usado es el actual (currentPeriod), igual para ambos roles", async () => {
    repo.homeCounts.mockResolvedValue({ sinCargar: 0, devueltos: 0, enRevision: 0 });
    repo.pendingNoveltiesCount.mockResolvedValue(0);
    repo.attendanceObservedCount.mockResolvedValue(0);

    const cargaResult = await timeEntriesService.homeSummary(cargaUser);
    const revisionResult = await timeEntriesService.homeSummary(rrhhUser);

    const expectedPeriod = new Date().toISOString().slice(0, 7);
    expect(cargaResult.period).toBe(expectedPeriod);
    expect(revisionResult.period).toBe(expectedPeriod);
  });
});

describe("attendanceObservations — Etapa 14G.3 (contrato, scope y traducción de filtros)", () => {
  const rrhhUser = { id: "user-rrhh", role: "NIVEL_1_RRHH" } as Express.AuthUser;
  const baseQuery = { type: "ALL", reviewStatus: "PENDIENTE", take: 10 } as unknown as AttendanceObservationsQuery;

  it("mantiene el contrato de respuesta: items + meta{total,pageSize,hasMore,nextBefore}", async () => {
    const nextBefore = new Date("2026-09-07T10:00:00.000Z");
    repo.attendanceObservations.mockResolvedValue({
      items: [{ kind: "SHIFT", occurredAt: new Date(), shift: { id: "s1" } }],
      total: 3,
      hasMore: true,
      nextBefore,
    });

    const result = await timeEntriesService.attendanceObservations(baseQuery, rrhhUser);

    expect(result.meta).toEqual({ total: 3, pageSize: 10, hasMore: true, nextBefore: nextBefore.toISOString() });
    expect(result.items).toHaveLength(1);
  });

  it("nextBefore queda null cuando hasMore es false, aunque el repo devuelva una fecha (no se infla la paginación)", async () => {
    repo.attendanceObservations.mockResolvedValue({ items: [], total: 0, hasMore: false, nextBefore: new Date() });

    const result = await timeEntriesService.attendanceObservations(baseQuery, rrhhUser);

    expect(result.meta.nextBefore).toBeNull();
  });

  it("pasa employeeAccessWhere(user) al repositorio — no bypassa el scope de Nivel 2", async () => {
    repo.attendanceObservations.mockResolvedValue({ items: [], total: 0, hasMore: false, nextBefore: null });
    const supervisionUser = { id: "user-sup", role: "NIVEL_2_SUPERVISION" } as Express.AuthUser;

    await timeEntriesService.attendanceObservations(baseQuery, supervisionUser);

    const call = repo.attendanceObservations.mock.calls[0]![0];
    expect(call.employeeAccessWhere).toEqual(employeeAccessWhere(supervisionUser));
    expect(call.employeeAccessWhere).not.toEqual({});
  });

  it("sin query.date: no arma ningún rango startAt/endAt (observaciones históricas, no acotadas a un día)", async () => {
    repo.attendanceObservations.mockResolvedValue({ items: [], total: 0, hasMore: false, nextBefore: null });

    await timeEntriesService.attendanceObservations(baseQuery, rrhhUser);

    const call = repo.attendanceObservations.mock.calls[0]![0];
    expect(call.startAt).toBeUndefined();
    expect(call.endAt).toBeUndefined();
    expect(call.operationalDate).toBeUndefined();
  });

  it("con query.date: arma un rango startAt/endAt de un día completo en horario argentino", async () => {
    repo.attendanceObservations.mockResolvedValue({ items: [], total: 0, hasMore: false, nextBefore: null });

    await timeEntriesService.attendanceObservations({ ...baseQuery, date: "2026-09-07" } as unknown as AttendanceObservationsQuery, rrhhUser);

    const call = repo.attendanceObservations.mock.calls[0]![0];
    expect(call.startAt).toBeInstanceOf(Date);
    expect(call.endAt).toBeInstanceOf(Date);
    expect(call.operationalDate).toBeInstanceOf(Date);
    expect((call.endAt as Date).getTime() - (call.startAt as Date).getTime()).toBe(24 * 60 * 60 * 1000);
  });

  it("propaga type/search/reviewStatus/before/take al repositorio sin transformarlos", async () => {
    repo.attendanceObservations.mockResolvedValue({ items: [], total: 0, hasMore: false, nextBefore: null });
    const before = new Date("2026-09-01T00:00:00.000Z");

    await timeEntriesService.attendanceObservations(
      { type: "PUNCH", search: "Perez", reviewStatus: "RESUELTA", before, take: 5 } as unknown as AttendanceObservationsQuery,
      rrhhUser,
    );

    const call = repo.attendanceObservations.mock.calls[0]![0];
    expect(call.type).toBe("PUNCH");
    expect(call.search).toBe("Perez");
    expect(call.reviewStatus).toBe("RESUELTA");
    expect(call.before).toBe(before);
    expect(call.take).toBe(5);
  });
});

function bigPhotoDataUrl() {
  // 6000 bytes reales: supera el mínimo de la foto (5000) y de la miniatura
  // (500), y queda muy por debajo de ambos máximos (2.5MB / 700KB) — la
  // miniatura reutiliza el mismo buffer cuando no se manda `thumbnail`.
  return `data:image/jpeg;base64,${Buffer.alloc(6000, 1).toString("base64")}`;
}

// Etapa 15M.2 (docs/decisions/ATTENDANCE_AUTO_BREAKDOWN_SYNC_15M2.md): 15M.1
// (auditoría read-only) confirmó que cerrar una jornada nunca disparaba
// Motor B (automaticHourConceptBreakdownsService) — estos tests prueban que
// los caminos reales que terminan un WorkShift en PROCESADO ahora llaman a
// syncAutomaticBreakdownsAfterProcessedShift (mockeado vía
// recalculateForEmployeePeriod), que ningún camino que NO cierra jornada lo
// hace, que el período se deriva correctamente (incluido cruce de mes) y que
// un fallo de Motor B nunca revierte ni bloquea la jornada ya persistida.
describe("Etapa 15M.2 — sincronización automática de HourConceptBreakdown al cerrar una jornada", () => {
  const normalConcept = { id: "concept-normal", name: "Hora normal", status: "ACTIVO", systemRole: "NORMAL_BASE" };
  const adminUser = { id: "user-rrhh", role: "NIVEL_1_RRHH" } as Express.AuthUser;

  function sameDayWorkShiftInput() {
    return {
      employeeId: activeEmployee.id,
      startAt: new Date("2026-09-10T13:00:00.000Z"), // 10:00 ART
      endAt: new Date("2026-09-10T17:00:00.000Z"), // 14:00 ART, mismo día
      source: "ADMIN",
      confirm: true as const,
    } as unknown as Parameters<typeof timeEntriesService.createWorkShift>[0];
  }

  beforeEach(() => {
    repo.findDefaultHourConcept.mockResolvedValue({ hourConcept: normalConcept });
    repo.findBlockingNovelty.mockResolvedValue(null);
    repo.findLockedTimeEntry.mockResolvedValue(null);
  });

  describe("A) createWorkShift — alta manual que termina PROCESADO", () => {
    it("dispara la sincronización con el employeeId y el período de la jornada", async () => {
      repo.findEmployeeForShift.mockResolvedValue(activeEmployee);
      repo.findOverlappingWorkShift.mockResolvedValue(null);
      repo.createFromWorkShift.mockResolvedValue({ workShift: { id: "shift-1" }, entries: [], timeSegments: [] });

      await timeEntriesService.createWorkShift(sameDayWorkShiftInput(), adminUser);

      expect(mockedRecalculateForEmployeePeriod).toHaveBeenCalledTimes(1);
      expect(mockedRecalculateForEmployeePeriod).toHaveBeenCalledWith(expect.objectContaining({ employeeId: activeEmployee.id, period: "2026-09" }));
    });
  });

  describe("B) closeWorkShiftManually — cierre administrativo que termina PROCESADO", () => {
    function adminCloseFixture() {
      return {
        id: "shift-open",
        employeeId: activeEmployee.id,
        startAt: new Date("2026-09-10T13:00:00.000Z"),
        status: "ABIERTO",
        timeEntries: [],
        employee: { legajo: activeEmployee.legajo },
      };
    }

    it("dispara la sincronización con el employeeId y el período del cierre", async () => {
      repo.findWorkShiftForAdmin.mockResolvedValue(adminCloseFixture());
      repo.closeOpenWorkShift.mockResolvedValue({ workShift: { id: "shift-open" }, entries: [], timeSegments: [] });

      await timeEntriesService.closeWorkShiftManually(
        "shift-open",
        { endAt: new Date("2026-09-10T16:00:00.000Z"), reason: "Ajuste" } as unknown as Parameters<typeof timeEntriesService.closeWorkShiftManually>[1],
        adminUser,
      );

      expect(mockedRecalculateForEmployeePeriod).toHaveBeenCalledTimes(1);
      expect(mockedRecalculateForEmployeePeriod).toHaveBeenCalledWith(expect.objectContaining({ employeeId: activeEmployee.id, period: "2026-09" }));
    });

    // PERF-5D: la evaluación de salida usa el turno que adoptó el ingreso, así
    // que antes del cierre se procesa el post-proceso pendiente de esa jornada.
    it("PERF-5D — procesa primero el post-proceso pendiente de la jornada y recién después la cierra", async () => {
      repo.findWorkShiftForAdmin.mockResolvedValue(adminCloseFixture());
      repo.closeOpenWorkShift.mockResolvedValue({ workShift: { id: "shift-open" }, entries: [], timeSegments: [] });
      const settle = vi.fn().mockResolvedValue({ attempted: 1 });

      await timeEntriesService.closeWorkShiftManually(
        "shift-open",
        { endAt: new Date("2026-09-10T16:00:00.000Z"), reason: "Ajuste" } as unknown as Parameters<typeof timeEntriesService.closeWorkShiftManually>[1],
        adminUser,
        undefined,
        { settleClockPunchPostProcess: settle },
      );

      expect(settle).toHaveBeenCalledWith({ workShiftId: "shift-open" });
      expect(settle.mock.invocationCallOrder[0]).toBeLessThan(repo.closeOpenWorkShift.mock.invocationCallOrder[0]!);
      expect(evaluateShiftExit).toHaveBeenCalledTimes(1);
      // El cierre manual sigue evaluando en línea, sin encolar.
      expect((repo.closeOpenWorkShift.mock.calls[0]![0] as { postProcess?: unknown }).postProcess).toBeUndefined();
    });

    it("un fallo de Motor B no bloquea el cierre administrativo (sigue devolviendo éxito)", async () => {
      repo.findWorkShiftForAdmin.mockResolvedValue(adminCloseFixture());
      repo.closeOpenWorkShift.mockResolvedValue({ workShift: { id: "shift-open" }, entries: [], timeSegments: [] });
      mockedRecalculateForEmployeePeriod.mockRejectedValueOnce(new Error("fallo inesperado de Motor B"));

      const result = await timeEntriesService.closeWorkShiftManually(
        "shift-open",
        { endAt: new Date("2026-09-10T16:00:00.000Z"), reason: "Ajuste" } as unknown as Parameters<typeof timeEntriesService.closeWorkShiftManually>[1],
        adminUser,
      );

      expect(result.workShift.id).toBe("shift-open");
    });
  });

  describe("C) clockPhotoPunch — SALIDA termina PROCESADO, INGRESO nunca sincroniza", () => {
    function exitValidationContext() {
      return {
        ...activeEmployee,
        workShifts: [{ id: "shift-open", startAt: new Date(Date.now() - 60 * 60_000), hourConcept: normalConcept }],
        hourConcepts: [],
      };
    }

    // PERF-5D: Motor B sale del request; el job EXIT lo recalcula por período.
    it("SALIDA: encola la sincronización (períodos de los tramos) en el job durable, sin recalcular antes de responder", async () => {
      repo.closeOpenWorkShift.mockResolvedValue({ workShift: { id: "shift-open" }, entries: [], timeSegments: [] });
      const input = {
        requestId: "22222222-2222-2222-2222-222222222222",
        employeeId: activeEmployee.id,
        punchType: "OUT" as const,
        photo: bigPhotoDataUrl(),
        faceValidationStatus: "VALID" as const,
      };

      await timeEntriesService.clockPhotoPunch(input, RECEPTION_CLOCK_ORIGIN, undefined, exitValidationContext() as never);

      expect(mockedRecalculateForEmployeePeriod).not.toHaveBeenCalled();
      const job = await postProcessJobWrittenBy(repo.closeOpenWorkShift, { attendancePunchId: "punch-out", workShiftId: "shift-open" });
      expect(job).toMatchObject({ kind: "EXIT", employeeId: activeEmployee.id });
      expect(job.periods).toHaveLength(1);
    });

    it("SALIDA que cruza de mes (31/08 22:00 → 01/09 06:00 ART): el job lleva ambos períodos, una vez cada uno", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-09-01T09:00:00.000Z"));
      try {
        repo.closeOpenWorkShift.mockResolvedValue({ workShift: { id: "shift-open" }, entries: [], timeSegments: [] });
        const input = { requestId: "44444444-4444-4444-8444-444444444444", employeeId: activeEmployee.id, punchType: "OUT" as const, photo: bigPhotoDataUrl(), faceValidationStatus: "VALID" as const };
        const context = { ...activeEmployee, workShifts: [{ id: "shift-open", startAt: new Date("2026-09-01T01:00:00.000Z"), hourConcept: normalConcept }], hourConcepts: [] };

        await timeEntriesService.clockPhotoPunch(input, RECEPTION_CLOCK_ORIGIN, undefined, context as never);

        const job = await postProcessJobWrittenBy(repo.closeOpenWorkShift, { attendancePunchId: "punch-out", workShiftId: "shift-open" });
        expect([...job.periods].sort()).toEqual(["2026-08", "2026-09"]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("E) INGRESO: nunca dispara la sincronización — la jornada queda ABIERTA, no PROCESADO", async () => {
      repo.createOpenWorkShift.mockResolvedValue({ id: "shift-new", startAt: new Date(), startPunchId: null });
      const input = {
        requestId: "33333333-3333-3333-3333-333333333333",
        employeeId: activeEmployee.id,
        punchType: "IN" as const,
        photo: bigPhotoDataUrl(),
        faceValidationStatus: "VALID" as const,
      };

      await timeEntriesService.clockPhotoPunch(input, RECEPTION_CLOCK_ORIGIN, undefined, { ...activeEmployee, workShifts: [], hourConcepts: [] } as never);

      expect(mockedRecalculateForEmployeePeriod).not.toHaveBeenCalled();
    });
  });

  // PERF-5D: Motor B ya no corre en el request de la salida, así que ni un
  // PERIOD_CLOSED ni un fallo suyo pueden afectarla; su manejo dentro del job
  // (PERIOD_CLOSED da el paso por cumplido; otro error reintenta) se prueba en
  // clockPunchPostProcess.worker.test.ts.
  describe("D) clockPhotoPunch — Motor B fuera del request no bloquea la salida", () => {
    it("la salida se confirma sin recalcular Motor B antes de responder", async () => {
      repo.closeOpenWorkShift.mockResolvedValueOnce({ workShift: { id: "shift-open" }, entries: [], timeSegments: [] });
      const input = {
        requestId: "55555555-5555-5555-5555-555555555555",
        employeeId: activeEmployee.id,
        punchType: "OUT" as const,
        photo: bigPhotoDataUrl(),
        faceValidationStatus: "VALID" as const,
      };
      const context = {
        ...activeEmployee,
        workShifts: [{ id: "shift-open", startAt: new Date(Date.now() - 60 * 60_000), hourConcept: normalConcept }],
        hourConcepts: [],
      };

      const result = await timeEntriesService.clockPhotoPunch(input, RECEPTION_CLOCK_ORIGIN, undefined, context as never);

      expect(result.workShift.id).toBe("shift-open");
      expect(mockedRecalculateForEmployeePeriod).not.toHaveBeenCalled();
    });
  });

  describe("G) intento de salida sin ingreso abierto — nunca sincroniza", () => {
    it("nunca llega a cerrar un WorkShift, no sincroniza", async () => {
      const input = {
        requestId: "66666666-6666-6666-6666-666666666666",
        employeeId: activeEmployee.id,
        punchType: "OUT" as const,
        photo: bigPhotoDataUrl(),
        faceValidationStatus: "VALID" as const,
      };

      await expect(timeEntriesService.clockPhotoPunch(input, RECEPTION_CLOCK_ORIGIN, undefined, { ...activeEmployee, workShifts: [], hourConcepts: [] } as never)).rejects.toMatchObject({ code: "CLOCK_NO_OPEN_SHIFT" });

      expect(repo.closeOpenWorkShift).not.toHaveBeenCalled();
      expect(mockedRecalculateForEmployeePeriod).not.toHaveBeenCalled();
    });
  });

  describe("cross-midnight / cross-month — período(s) derivados de los segmentos ya persistidos", () => {
    it("cruce de medianoche dentro del mismo mes: dos TimeSegment, un solo período recalculado una única vez", async () => {
      repo.findEmployeeForShift.mockResolvedValue(activeEmployee);
      repo.findOverlappingWorkShift.mockResolvedValue(null);
      repo.createFromWorkShift.mockResolvedValue({ workShift: { id: "shift-1" }, entries: [], timeSegments: [] });

      const input = {
        employeeId: activeEmployee.id,
        startAt: new Date("2026-09-24T21:00:00.000Z"), // 18:00 ART 24/09
        endAt: new Date("2026-09-25T06:00:00.000Z"), // 03:00 ART 25/09, mismo mes
        source: "ADMIN",
        confirm: true as const,
      } as unknown as Parameters<typeof timeEntriesService.createWorkShift>[0];

      await timeEntriesService.createWorkShift(input, adminUser);

      expect(mockedRecalculateForEmployeePeriod).toHaveBeenCalledTimes(1);
      expect(mockedRecalculateForEmployeePeriod).toHaveBeenCalledWith(expect.objectContaining({ period: "2026-09" }));
    });

    it("cruce de mes (31/08 22:00 ART -> 01/09 06:00 ART): recalcula 2026-08 y 2026-09, cada uno exactamente una vez", async () => {
      repo.findEmployeeForShift.mockResolvedValue(activeEmployee);
      repo.findOverlappingWorkShift.mockResolvedValue(null);
      repo.createFromWorkShift.mockResolvedValue({ workShift: { id: "shift-1" }, entries: [], timeSegments: [] });

      const input = {
        employeeId: activeEmployee.id,
        startAt: new Date("2026-09-01T01:00:00.000Z"), // 31/08 22:00 ART
        endAt: new Date("2026-09-01T09:00:00.000Z"), // 01/09 06:00 ART
        source: "ADMIN",
        confirm: true as const,
      } as unknown as Parameters<typeof timeEntriesService.createWorkShift>[0];

      await timeEntriesService.createWorkShift(input, adminUser);

      expect(mockedRecalculateForEmployeePeriod).toHaveBeenCalledTimes(2);
      const periods = mockedRecalculateForEmployeePeriod.mock.calls.map((call) => (call[0] as { period: string }).period).sort();
      expect(periods).toEqual(["2026-08", "2026-09"]);
    });
  });

  describe("aislamiento de errores — Motor B nunca revierte ni bloquea una jornada ya persistida", () => {
    it("Motor B lanza un error genérico: createWorkShift igual se confirma y responde con éxito", async () => {
      repo.findEmployeeForShift.mockResolvedValue(activeEmployee);
      repo.findOverlappingWorkShift.mockResolvedValue(null);
      repo.createFromWorkShift.mockResolvedValue({ workShift: { id: "shift-1" }, entries: [{ id: "entry-1" }], timeSegments: [] });
      mockedRecalculateForEmployeePeriod.mockRejectedValueOnce(new Error("fallo inesperado de Motor B"));

      const result = await timeEntriesService.createWorkShift(sameDayWorkShiftInput(), adminUser);

      expect(result.workShift.id).toBe("shift-1");
    });

    it("Motor B lanza PERIOD_CLOSED (409): createWorkShift igual se confirma, sin propagar el 409 al cliente", async () => {
      repo.findEmployeeForShift.mockResolvedValue(activeEmployee);
      repo.findOverlappingWorkShift.mockResolvedValue(null);
      repo.createFromWorkShift.mockResolvedValue({ workShift: { id: "shift-1" }, entries: [{ id: "entry-1" }], timeSegments: [] });
      mockedRecalculateForEmployeePeriod.mockRejectedValueOnce(new AppError("The period is closed for recalculation", 409, "PERIOD_CLOSED"));

      const result = await timeEntriesService.createWorkShift(sameDayWorkShiftInput(), adminUser);

      expect(result.workShift.id).toBe("shift-1");
    });
  });
});
