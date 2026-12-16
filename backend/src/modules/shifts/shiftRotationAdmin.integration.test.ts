/**
 * R4.6 (docs/decisions/SHIFT_ROTATION_AUDIT_PLAN.md §25.9) contra PostgreSQL REAL: la API de
 * administración de rotaciones por HTTP (createApp + JWT de RRHH), con la grilla REAL de Planta
 * (plantaRotation.fixture.ts), el resolver de obligaciones real y los constraints reales
 * (EXCLUDE, únicos, RESTRICT). El reloj del proceso (`Date`) se fija para ubicar "hoy".
 *
 * Opt-in: sólo corre con `ROTATION_ADMIN_IT_DATABASE_URL` → `localhost`, base `clock_it*` PROPIA con
 * el schema de este commit. VACÍA la base antes de cada caso. Nunca usa el DATABASE_URL del .env y
 * verifica `current_database()`.
 */
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { createHash } from "node:crypto";
import jwt from "jsonwebtoken";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PLANTA_ANCHOR, PLANTA_CREWS, PLANTA_EMPLOYEES, PLANTA_EXPECTED_TWO_WEEKS, PLANTA_TEMPLATES, plantaDays, plantaDaysWithContinuations } from "./plantaRotation.fixture";

const url = process.env.ROTATION_ADMIN_IT_DATABASE_URL;

const at = (dateKey: string, time: string) => new Date(`${dateKey}T${time}:00-03:00`);
const day = (dateKey: string) => new Date(`${dateKey}T00:00:00.000Z`);

// Semana A: lunes 02/11/2026; Semana B: lunes 09/11/2026.
const FRI_PREV = "2026-10-30";
const MON_A = "2026-11-02";
const WED_A = "2026-11-04";
const THU_A = "2026-11-05";
const FRI_A = "2026-11-06";
const SAT_A = "2026-11-07";
const MON_B = "2026-11-09";
const MON_A2 = "2026-11-16";

type Modules = {
  env: typeof import("../../config/env").env;
  prisma: typeof import("../../shared/prisma/client").prisma;
  obligations: typeof import("./rotationObligation.service");
  workObligation: typeof import("./workObligation.service");
  errors: typeof import("./shiftRotationErrors");
};
type Api = { status: number; data: any; context?: any; meta?: any; error: { code: string; message: string; details?: any } | undefined };

describe.skipIf(!url)("R4.6 — administración de rotaciones contra PostgreSQL local", () => {
  let m: Modules;
  let holder: PrismaClient;
  let server: Server;
  let baseUrl: string;
  let rrhh: { id: string; email: string; role: string };
  let supervision: { id: string; email: string; role: string };
  let groupId = "";
  let otherGroupId = "";
  const employee: Record<string, string> = {};
  const templateId: Record<string, string> = {};

  async function call(method: string, path: string, body?: unknown, user = rrhh): Promise<Api> {
    const token = jwt.sign({ sub: user.id, email: user.email, role: user.role }, m.env.JWT_ACCESS_SECRET, { expiresIn: "15m" });
    const response = await fetch(`${baseUrl}${path}`, { method, headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const json = (await response.json()) as { data?: unknown; context?: unknown; meta?: unknown; error?: Api["error"] };
    return { status: response.status, data: json.data, context: json.context, meta: json.meta, error: json.error };
  }
  const today = (dateKey: string, time = "09:00") => vi.setSystemTime(at(dateKey, time));

  /** Grilla de Planta en el formato de la API, con los ids reales de equipos y plantillas. */
  function plantaGrid(crewIds: Record<string, string>, days = plantaDays()) {
    return days.map((fixture) => ({
      crewId: crewIds[fixture.crewId]!,
      cycleWeekIndex: fixture.cycleWeekIndex,
      weekday: fixture.weekday,
      kind: fixture.kind,
      blocks: fixture.blocks.map((block) => ({ blockIndex: block.blockIndex, shiftTemplateId: templateId[block.template.id]! })),
    }));
  }

  /** Planta completa por la API: rotación INACTIVA → 5 equipos → versión → altas desde `from`. */
  async function setupPlanta(from = MON_A, options: { activate?: boolean } = {}) {
    const created = await call("POST", "/shifts/rotations", { code: "planta", name: "Planta Mañana/Tarde", shiftGroupId: groupId });
    expect(created.status).toBe(201);
    expect(created.data).toMatchObject({ code: "PLANTA", status: "INACTIVO", health: "OK" });
    const rotationId = created.data.id as string;
    const crewIds: Record<string, string> = {};
    for (const [index, [key, fixtureId]] of Object.entries(PLANTA_CREWS).entries()) {
      const crew = await call("POST", `/shifts/rotations/${rotationId}/crews`, { code: key.replace("_", "-"), name: key.replace("_", " + "), sortOrder: index });
      expect(crew.status).toBe(201);
      crewIds[fixtureId] = crew.data.id;
    }
    const version = await call("POST", `/shifts/rotations/${rotationId}/versions`, { effectiveFrom: PLANTA_ANCHOR, cycleLengthWeeks: 2, anchorWeekStart: PLANTA_ANCHOR, days: plantaGrid(crewIds) });
    expect(version.status, JSON.stringify(version.error)).toBe(201);
    const members: Array<[string, string]> = [
      [PLANTA_EMPLOYEES.ROBERTO, PLANTA_CREWS.ROBERTO_ARIEL],
      [PLANTA_EMPLOYEES.ARIEL, PLANTA_CREWS.ROBERTO_ARIEL],
      [PLANTA_EMPLOYEES.CARLOS, PLANTA_CREWS.CARLOS_WALTER],
      [PLANTA_EMPLOYEES.WALTER, PLANTA_CREWS.CARLOS_WALTER],
      [PLANTA_EMPLOYEES.JUANCHI, PLANTA_CREWS.JUANCHI],
      [PLANTA_EMPLOYEES.JOSE, PLANTA_CREWS.JOSE],
      [PLANTA_EMPLOYEES.JOHANNA, PLANTA_CREWS.JOHANNA],
    ];
    for (const [person, crew] of members) {
      const added = await call("POST", `/shifts/rotations/${rotationId}/crews/${crewIds[crew]}/members`, { employeeIds: [employee[person]], effectiveFrom: from });
      expect(added.status, JSON.stringify(added.error)).toBe(201);
    }
    if (options.activate !== false) {
      const activated = await call("POST", `/shifts/rotations/${rotationId}/activate`);
      expect(activated.status, JSON.stringify(activated.error)).toBe(200);
    }
    return { rotationId, crewIds, versionId: version.data.id as string };
  }

  /** Bloques efectivos (obligación real R4.3b) de una persona en una fecha: "HH:MM-HH:MM". */
  async function blocksOf(person: string, dateKey: string) {
    const result = await m.obligations.resolveRotationObligations({ dateKeys: [dateKey], employeeIds: [employee[person]!] });
    const obligation = result.get(employee[person]!)?.get(dateKey);
    if (!obligation) return null;
    return obligation.blocks.map((block) => `${block.template.startTime}-${block.template.endTime}`);
  }

  const hashRows = async (sql: string) => createHash("sha256").update(JSON.stringify(await holder.$queryRawUnsafe(sql))).digest("hex");

  async function seed() {
    const tables = await m.prisma.$queryRawUnsafe<Array<{ name: string }>>(`SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`);
    await m.prisma.$executeRawUnsafe(`TRUNCATE TABLE ${tables.map((table) => `"${table.name}"`).join(", ")}`);
    await holder.hourConcept.create({ data: { code: "HC-NORMAL", name: "Hora normal", kind: "NORMAL", systemRole: "NORMAL_BASE" } });
    const rrhhRow = await holder.user.create({ data: { name: "RRHH IT", email: "rrhh-r46@example.com", passwordHash: "x", role: "NIVEL_1_RRHH" } });
    const supRow = await holder.user.create({ data: { name: "Supervisión IT", email: "sup-r46@example.com", passwordHash: "x", role: "NIVEL_2_SUPERVISION" } });
    rrhh = { id: rrhhRow.id, email: rrhhRow.email, role: rrhhRow.role };
    supervision = { id: supRow.id, email: supRow.email, role: supRow.role };
    const plantaGroup = await call("POST", "/shifts/groups", { code: "PLANTA", name: "Planta" });
    const oficinaGroup = await call("POST", "/shifts/groups", { code: "OFICINA", name: "Oficina" });
    expect(plantaGroup.status, JSON.stringify(plantaGroup.error)).toBe(201);
    expect(oficinaGroup.status, JSON.stringify(oficinaGroup.error)).toBe(201);
    groupId = plantaGroup.data.id;
    otherGroupId = oficinaGroup.data.id;
    for (const [index, key] of Object.values(PLANTA_EMPLOYEES).entries()) {
      employee[key] = (await holder.employee.create({ data: { legajo: `R46-${index + 1}`, cuil: `20-8${index + 1}`, dni: `8${index + 1}`, firstName: "Prueba", lastName: key.replace("emp-", "") } })).id;
    }
    for (const template of Object.values(PLANTA_TEMPLATES)) {
      const created = await call("POST", "/workforce/shift-templates", {
        code: template.code,
        name: template.code,
        startTime: template.startTime,
        endTime: template.endTime,
        shiftGroupId: groupId,
        // R4.9C.1: sólo los 30 minutos previos son decisión operativa. Los
        // demás valores son datos técnicos de QA, no política aprobada.
        entryToleranceBeforeMinutes: 30,
        entryToleranceAfterMinutes: 10,
        exitToleranceBeforeMinutes: 20,
        exitToleranceAfterMinutes: 20,
        minimumMinutesForCompliance: null,
        maximumInformativeMinutes: null,
        missingOutAlertAfterMinutes: null,
        absoluteOpenShiftLimitMinutes: 1200,
      });
      expect(created.status, JSON.stringify(created.error)).toBe(201);
      templateId[template.id] = created.data.id;
    }
    templateId.OFICINA = (await holder.shiftTemplate.create({ data: { code: "OF-08-16", name: "Oficina", startTime: "08:00", endTime: "16:00", shiftGroupId: otherGroupId } })).id;
    // Juanjo: turno fijo L–V 07–15 (fuera de la rotación).
    const fixed = await call("POST", "/shifts/assignments", {
      employeeIds: [employee[PLANTA_EMPLOYEES.JUANJO]],
      shiftTemplateId: templateId[PLANTA_TEMPLATES.T0715.id],
      effectiveFrom: MON_A,
      weekdays: [1, 2, 3, 4, 5],
    });
    expect(fixed.status, JSON.stringify(fixed.error)).toBe(201);
  }

  beforeAll(async () => {
    const parsed = new URL(url!);
    if (!["localhost", "127.0.0.1"].includes(parsed.hostname) || !parsed.pathname.slice(1).startsWith("clock_it")) {
      throw new Error("ROTATION_ADMIN_IT_DATABASE_URL debe ser localhost/clock_it*.");
    }
    process.env.DATABASE_URL = url;
    // El reloj controlado vuelve a las mismas fechas en cada caso: el limitador global en memoria
    // acumularía cientos de llamadas de configuración en la misma ventana. Sólo en este proceso de prueba.
    process.env.RATE_LIMIT_MAX = "100000";
    delete (globalThis as { prisma?: unknown }).prisma;
    const [{ createApp }, { env }, { prisma }, obligations, workObligation, errors] = await Promise.all([
      import("../../app"),
      import("../../config/env"),
      import("../../shared/prisma/client"),
      import("./rotationObligation.service"),
      import("./workObligation.service"),
      import("./shiftRotationErrors"),
    ]);
    m = { env, prisma, obligations, workObligation, errors };
    const [connected] = await prisma.$queryRawUnsafe<Array<{ db: string }>>("SELECT current_database() AS db");
    if (!connected?.db.startsWith("clock_it")) throw new Error(`La app quedó conectada a ${connected?.db}, no a clock_it*: se aborta sin escribir.`);
    holder = new PrismaClient({ datasourceUrl: url });
    server = createApp().listen(0);
    await new Promise<void>((resolve) => server.once("listening", () => resolve()));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}${env.API_PREFIX}`;
    vi.useFakeTimers({ toFake: ["Date"] });
  }, 60_000);

  beforeEach(async () => {
    today(FRI_PREV);
    await seed();
  }, 60_000);

  afterAll(async () => {
    vi.useRealTimers();
    await new Promise<void>((resolve) => server?.close(() => resolve()));
    await m?.prisma.$disconnect();
    await holder?.$disconnect();
    delete (globalThis as { prisma?: unknown }).prisma;
  });

  // ── Preparación, activación y fechas (punto 2) ──────────────────────────────

  it("Planta se prepara INACTIVA, recibe membresías futuras, se activa antes del inicio y rige desde el primer día (la tabla de §25)", async () => {
    const { rotationId } = await setupPlanta(MON_A, { activate: false });
    // Inactiva: nada resuelve todavía (rige el legacy para todos).
    expect(await blocksOf(PLANTA_EMPLOYEES.JOSE, FRI_A)).toBeNull();
    // R8 (§26): sin alcance por grupo, la rotación no existe para Supervisión.
    expect((await call("GET", `/shifts/rotations/${rotationId}`, undefined, supervision)).status).toBe(404);
    await holder.userShiftGroupScope.create({ data: { userId: supervision.id, shiftGroupId: groupId } });
    const detail = await call("GET", `/shifts/rotations/${rotationId}`, undefined, supervision);
    expect(detail.status).toBe(200);
    expect(detail.data).toMatchObject({ status: "INACTIVO", hasRuled: false, health: "OK" });
    // Sin TIME_RESPONSIBLE vigentes: los 7 miembros existen pero no se nombran.
    expect(detail.data.members).toHaveLength(0);
    expect(detail.data.hiddenMemberCount).toBe(7);
    expect((await call("GET", `/shifts/rotations/${rotationId}`)).data.members).toHaveLength(7);

    expect((await call("POST", `/shifts/rotations/${rotationId}/activate`)).status).toBe(200);
    // Hoy (viernes 30/10) y el fin de semana siguen en el legacy; el lunes 02/11 rige la rotación.
    expect(await blocksOf(PLANTA_EMPLOYEES.ROBERTO, "2026-10-31")).toBeNull();
    expect(await blocksOf(PLANTA_EMPLOYEES.ROBERTO, MON_A)).toEqual(["07:00-17:00"]);
    expect(await blocksOf(PLANTA_EMPLOYEES.CARLOS, MON_A)).toEqual(["17:00-03:00"]);
    expect(await blocksOf(PLANTA_EMPLOYEES.JOSE, FRI_A)).toEqual(["07:00-11:00", "19:00-07:00"]);
    expect(await blocksOf(PLANTA_EMPLOYEES.JUANCHI, MON_A)).toEqual([]);
    expect(await blocksOf(PLANTA_EMPLOYEES.ROBERTO, MON_B)).toEqual(["17:00-03:00"]);
    expect(await blocksOf(PLANTA_EMPLOYEES.JUANCHI, MON_B)).toEqual(["07:00-15:00"]);
    expect(await blocksOf(PLANTA_EMPLOYEES.ROBERTO, MON_A2)).toEqual(["07:00-17:00"]);
    // Juanjo sigue en el camino legacy (no es miembro).
    expect(await blocksOf(PLANTA_EMPLOYEES.JUANJO, MON_A)).toBeNull();
    const audit = await holder.auditLog.findMany({ where: { entity: "ShiftRotation", entityId: rotationId }, orderBy: { createdAt: "asc" } });
    expect(audit.map((row) => row.action)).toEqual(["CREATE", "ACTIVATE"]);
    expect(audit[1]!.description).toContain("rige desde el 02/11/2026 para 7 persona(s)");
  });

  it("activar es rechazado si alguna membresía ya empezó (sin efecto retroactivo), con un mensaje claro", async () => {
    const { rotationId } = await setupPlanta(MON_A, { activate: false });
    today(MON_A);
    const response = await call("POST", `/shifts/rotations/${rotationId}/activate`);
    expect(response.status).toBe(409);
    expect(response.error?.code).toBe("ROTATION_ACTIVATION_RETROACTIVE");
    expect(response.error?.message).toContain("ya tendría efecto sobre fechas pasadas o de hoy");
    expect(response.error?.message).toContain("03/11/2026");
    expect((await holder.shiftRotation.findUniqueOrThrow({ where: { id: rotationId } })).status).toBe("INACTIVO");
    // En una rotación inactiva el alta nunca rigió: se cancela y se vuelve a dar desde mañana.
    const member = (await call("GET", `/shifts/rotations/${rotationId}/members`)).data[0];
    expect((await call("DELETE", `/shifts/rotations/${rotationId}/members/${member.id}`)).status).toBe(200);
  });

  it("validaciones de fecha: alta desde hoy rechazada; versión de una rotación ACTIVA desde hoy rechazada; versión que ya rigió bloqueada", async () => {
    const { rotationId, crewIds, versionId } = await setupPlanta();
    const crew = crewIds[PLANTA_CREWS.JOHANNA]!;
    const juanjo = employee[PLANTA_EMPLOYEES.JUANJO]!;
    const sameDay = await call("POST", `/shifts/rotations/${rotationId}/crews/${crew}/members`, { employeeIds: [juanjo], effectiveFrom: FRI_PREV });
    expect([sameDay.status, sameDay.error?.code]).toEqual([422, "ROTATION_DATE_TOO_EARLY"]);
    today(WED_A);
    const version = await call("POST", `/shifts/rotations/${rotationId}/versions`, { effectiveFrom: WED_A, cycleLengthWeeks: 2, anchorWeekStart: PLANTA_ANCHOR, days: plantaGrid(crewIds) });
    expect([version.status, version.error?.code]).toEqual([422, "ROTATION_DATE_TOO_EARLY"]);
    const locked = await call("PATCH", `/shifts/rotations/${rotationId}/versions/${versionId}`, { effectiveFrom: PLANTA_ANCHOR, cycleLengthWeeks: 2, anchorWeekStart: PLANTA_ANCHOR, days: plantaGrid(crewIds) });
    expect([locked.status, locked.error?.code]).toEqual([409, "ROTATION_VERSION_LOCKED"]);
    const deactivate = await call("POST", `/shifts/rotations/${rotationId}/deactivate`);
    expect([deactivate.status, deactivate.error?.code]).toEqual([409, "ROTATION_HAS_RULED"]);
  });

  it("persiste ciclos distintos por equipo y los usa en obligaciones y vista previa, con historia intacta", async () => {
    const { rotationId, crewIds, versionId } = await setupPlanta();
    const jose = crewIds[PLANTA_CREWS.JOSE]!;
    const johanna = crewIds[PLANTA_CREWS.JOHANNA]!;
    const crewCycleWeeks = { ...Object.fromEntries(Object.values(crewIds).map((id) => [id, 2])), [jose]: 1, [johanna]: 3 };
    const days = plantaGrid(crewIds).filter((cell) => cell.crewId !== jose || cell.cycleWeekIndex === 0);
    for (let weekday = 0; weekday < 7; weekday += 1) {
      days.push({ crewId: johanna, cycleWeekIndex: 2, weekday, kind: "REST", blocks: [] });
    }
    const path = `/shifts/rotations/${rotationId}/versions`;
    const { [johanna]: omitted, ...incompleteCycles } = crewCycleWeeks;
    expect(omitted).toBe(3);
    const body = { effectiveFrom: MON_A2, crewCycleWeeks, anchorWeekStart: PLANTA_ANCHOR, days };
    const invalid = await call("POST", path, { ...body, crewCycleWeeks: incompleteCycles });
    expect([invalid.status, invalid.error?.code]).toEqual([422, "ROTATION_GRID_INVALID"]);
    expect(invalid.error?.details.issues).toContainEqual(expect.objectContaining({ crewId: johanna, code: "INVALID_CYCLE_LENGTH" }));

    const created = await call("POST", path, body);
    expect(created.status, JSON.stringify(created.error)).toBe(201);
    const newPath = `${path}/${created.data.id}`;
    const saved = await call("GET", newPath);
    expect(saved.data).toMatchObject({ crewCycleWeeks, anchorWeekStart: PLANTA_ANCHOR, effectiveFrom: MON_A2 });
    expect(saved.data.days).toHaveLength(70);
    const legacyWrite = await call("PATCH", newPath, { ...body, crewCycleWeeks: undefined, cycleLengthWeeks: 2 });
    expect([legacyWrite.status, legacyWrite.error?.code]).toEqual([409, "ROTATION_CREW_CYCLES_REQUIRED"]);
    const updated = await call("PATCH", newPath, { ...body, expectedUpdatedAt: saved.data.updatedAt });
    expect(updated.status, JSON.stringify(updated.error)).toBe(200);
    expect(updated.data.crewCycleWeeks).toEqual(crewCycleWeeks);

    expect(await blocksOf(PLANTA_EMPLOYEES.JOSE, MON_B)).toEqual([]);
    expect(await blocksOf(PLANTA_EMPLOYEES.JOSE, "2026-11-23")).toEqual(["07:00-15:00"]);
    expect(await blocksOf(PLANTA_EMPLOYEES.JOHANNA, MON_A2)).toEqual([]);
    expect(await blocksOf(PLANTA_EMPLOYEES.JOHANNA, "2026-11-23")).toEqual(["07:00-15:00"]);
    const preview = await call("GET", `/shifts/expected?rotationId=${rotationId}&from=${MON_B}&to=2026-11-23`);
    expect(preview.status).toBe(200);
    const weeks = (person: string) => preview.data.find((row: { employee: { id: string } }) => row.employee.id === employee[person]).days;
    expect(weeks(PLANTA_EMPLOYEES.JOSE)[0].assignment).toMatchObject({ cycleWeekLabel: "B", version: { id: versionId } });
    expect(weeks(PLANTA_EMPLOYEES.JOSE)[7].assignment.cycleWeekLabel).toBe("A");
    expect(weeks(PLANTA_EMPLOYEES.JOHANNA)[7].assignment.cycleWeekLabel).toBe("C");
    expect(weeks(PLANTA_EMPLOYEES.JOHANNA)[14].assignment.cycleWeekLabel).toBe("A");
  });

  it("la grilla incompleta, con turnos de otro grupo o con un equipo sin grilla nunca se guarda", async () => {
    const { rotationId, crewIds } = await setupPlanta(MON_A, { activate: false });
    const incomplete = plantaGrid(crewIds).filter((row) => !(row.crewId === crewIds[PLANTA_CREWS.JOSE] && row.cycleWeekIndex === 1 && row.weekday === 3));
    const missing = await call("POST", `/shifts/rotations/${rotationId}/versions`, { effectiveFrom: MON_A2, cycleLengthWeeks: 2, anchorWeekStart: PLANTA_ANCHOR, days: incomplete });
    expect([missing.status, missing.error?.code]).toEqual([422, "ROTATION_GRID_INVALID"]);
    expect(missing.error?.details.issues.map((issue: { code: string }) => issue.code)).toContain("DAY_MISSING");
    const foreign = plantaGrid(crewIds).map((row, index) => (index === 0 && row.kind === "SHIFT" ? { ...row, blocks: [{ blockIndex: 0, shiftTemplateId: templateId.OFICINA }] } : row));
    const other = await call("POST", `/shifts/rotations/${rotationId}/versions`, { effectiveFrom: MON_A2, cycleLengthWeeks: 2, anchorWeekStart: PLANTA_ANCHOR, days: foreign });
    expect([other.status, other.error?.code]).toEqual([422, "ROTATION_TEMPLATE_OTHER_GROUP"]);
    // Equipo nuevo sin grilla en la versión: el alta deja una configuración incompleta → rechazada.
    const crew = await call("POST", `/shifts/rotations/${rotationId}/crews`, { code: "EXTRA", name: "Equipo extra" });
    const added = await call("POST", `/shifts/rotations/${rotationId}/crews/${crew.data.id}/members`, { employeeIds: [employee[PLANTA_EMPLOYEES.JUANJO]], effectiveFrom: MON_A, closeFixedAssignments: true });
    expect([added.status, added.error?.code]).toEqual([409, "ROTATION_CONFIGURATION_CONFLICT"]);
    expect(added.error?.details.issues.map((issue: { code: string }) => issue.code)).toContain("CREW_WITHOUT_GRID");
    expect(await holder.shiftRotationCrewMember.count({ where: { crewId: crew.data.id } })).toBe(0);
  });

  it("Continuación de jornada: se guarda por API, la vista previa la muestra sin franco y una continuación sin nocturno previo se rechaza", async () => {
    const { rotationId, crewIds } = await setupPlanta(MON_A, { activate: false });
    const saved = await call("POST", `/shifts/rotations/${rotationId}/versions`, { effectiveFrom: MON_A2, cycleLengthWeeks: 2, anchorWeekStart: PLANTA_ANCHOR, days: plantaGrid(crewIds, plantaDaysWithContinuations()) });
    expect(saved.status, JSON.stringify(saved.error)).toBe(201);
    expect(await holder.shiftRotationDay.count({ where: { versionId: saved.data.id, kind: "CONTINUATION" } })).toBe(4);
    const preview = await call("GET", `/shifts/expected?rotationId=${rotationId}&from=2026-11-16&to=2026-11-29&page=1&take=25`);
    expect(preview.status, JSON.stringify(preview.error)).toBe(200);
    const kinds = (person: string) => preview.data.find((row: { employee: { id: string } }) => row.employee.id === employee[person]).days.map((cell: { planning: { kind: string } }) => cell.planning.kind);
    expect(kinds(PLANTA_EMPLOYEES.CARLOS)[4]).toBe("CONTINUATION"); // viernes A 20/11
    expect(kinds(PLANTA_EMPLOYEES.JOSE)[7]).toBe("CONTINUATION"); // lunes B 23/11 (cambio de semana)
    expect(kinds(PLANTA_EMPLOYEES.JUANCHI)[0]).toBe("CONTINUATION"); // lunes A 16/11 (reinicio del ciclo)
    expect(kinds(PLANTA_EMPLOYEES.CARLOS)[5]).toBe("REST");

    const misplaced = plantaGrid(crewIds, plantaDaysWithContinuations()).map((row) =>
      row.crewId === crewIds[PLANTA_CREWS.JOHANNA] && row.cycleWeekIndex === 0 && row.weekday === 6 ? { ...row, kind: "CONTINUATION" as const } : row);
    const rejected = await call("POST", `/shifts/rotations/${rotationId}/versions`, { effectiveFrom: "2026-11-30", cycleLengthWeeks: 2, anchorWeekStart: PLANTA_ANCHOR, days: misplaced });
    expect([rejected.status, rejected.error?.code]).toEqual([422, "ROTATION_GRID_INVALID"]);
    expect(rejected.error?.details.issues.map((issue: { code: string }) => issue.code)).toEqual(["CONTINUATION_WITHOUT_PREVIOUS_NIGHT"]);
    const withBlocks = plantaGrid(crewIds, plantaDaysWithContinuations()).map((row) =>
      row.kind === "CONTINUATION" ? { ...row, blocks: [{ blockIndex: 0, shiftTemplateId: templateId[PLANTA_TEMPLATES.T0715.id]! }] } : row);
    const invalid = await call("POST", `/shifts/rotations/${rotationId}/versions`, { effectiveFrom: "2026-11-30", cycleLengthWeeks: 2, anchorWeekStart: PLANTA_ANCHOR, days: withBlocks });
    expect(invalid.status).toBe(400);
  });

  // ── Membresías: Opción C, SIN_TURNO, superposición y concurrencia ───────────

  it("Opción C: turno fijo superpuesto → 409; con closeFixedAssignments se cierra en X−1 en la misma transacción", async () => {
    const { rotationId, crewIds } = await setupPlanta();
    const juanjo = employee[PLANTA_EMPLOYEES.JUANJO]!;
    const crew = crewIds[PLANTA_CREWS.JOHANNA]!;
    const blocked = await call("POST", `/shifts/rotations/${rotationId}/crews/${crew}/members`, { employeeIds: [juanjo], effectiveFrom: MON_B });
    expect([blocked.status, blocked.error?.code]).toEqual([409, "ROTATION_FIXED_ASSIGNMENT_OVERLAP"]);
    const closed = await call("POST", `/shifts/rotations/${rotationId}/crews/${crew}/members`, { employeeIds: [juanjo], effectiveFrom: MON_B, closeFixedAssignments: true });
    expect(closed.status, JSON.stringify(closed.error)).toBe(201);
    const assignment = await holder.shiftAssignment.findFirstOrThrow({ where: { employeeId: juanjo } });
    expect(assignment.effectiveTo?.toISOString().slice(0, 10)).toBe("2026-11-08");
    expect(await blocksOf(PLANTA_EMPLOYEES.JUANJO, "2026-11-06")).toBeNull();
    expect(await blocksOf(PLANTA_EMPLOYEES.JUANJO, MON_B)).toEqual(["07:00-15:00"]);
  });

  it("SIN_TURNO y otra membresía superpuesta bloquean el alta; dos altas simultáneas de la misma persona: una sola gana", async () => {
    const { rotationId, crewIds } = await setupPlanta();
    const juanjo = employee[PLANTA_EMPLOYEES.JUANJO]!;
    await holder.shiftAssignment.updateMany({ where: { employeeId: juanjo }, data: { effectiveTo: day(FRI_PREV) } });
    const regime = await holder.workRegime.create({ data: { code: "SIN-TURNO", name: "Sin turno", kind: "SIN_TURNO" } });
    const sinTurno = await holder.employeeWorkRegime.create({ data: { employeeId: juanjo, workRegimeId: regime.id, effectiveFrom: day("2026-12-01") } });
    const blocked = await call("POST", `/shifts/rotations/${rotationId}/crews/${crewIds[PLANTA_CREWS.JOHANNA]}/members`, { employeeIds: [juanjo], effectiveFrom: MON_B });
    expect([blocked.status, blocked.error?.code]).toEqual([409, "ROTATION_SIN_TURNO_OVERLAP"]);
    await holder.employeeWorkRegime.delete({ where: { id: sinTurno.id } });
    const overlap = await call("POST", `/shifts/rotations/${rotationId}/crews/${crewIds[PLANTA_CREWS.JOHANNA]}/members`, { employeeIds: [employee[PLANTA_EMPLOYEES.JOSE]], effectiveFrom: MON_B });
    expect([overlap.status, overlap.error?.code]).toEqual([409, "ROTATION_MEMBERSHIP_OVERLAP"]);

    const [a, b] = await Promise.all([
      call("POST", `/shifts/rotations/${rotationId}/crews/${crewIds[PLANTA_CREWS.JOHANNA]}/members`, { employeeIds: [juanjo], effectiveFrom: MON_B }),
      call("POST", `/shifts/rotations/${rotationId}/crews/${crewIds[PLANTA_CREWS.JOSE]}/members`, { employeeIds: [juanjo], effectiveFrom: MON_B }),
    ]);
    expect([a.status, b.status].sort()).toEqual([201, 409]);
    expect(await holder.shiftRotationCrewMember.count({ where: { employeeId: juanjo } })).toBe(1);
  });

  it("T-R4-CONC: una decisión diaria humana bloquea el alta antes de cerrar el turno fijo y no expone el incidente", async () => {
    const { rotationId, crewIds } = await setupPlanta();
    const juanjo = employee[PLANTA_EMPLOYEES.JUANJO]!;
    const assignmentBefore = await holder.shiftAssignment.findFirstOrThrow({ where: { employeeId: juanjo } });
    const incident = await holder.attendanceInactivityIncident.create({
      data: {
        employeeId: juanjo,
        operationalDate: day(MON_B),
        status: "RESUELTA",
        observation: "Decisión histórica privada",
        reviewedAt: at(MON_B, "12:00"),
        reviewedByUserId: rrhh.id,
        reviewNote: "Contenido que no debe salir del dominio de asistencia",
      },
    });
    const incidentHash = await hashRows(`SELECT * FROM "AttendanceInactivityIncident" WHERE id = '${incident.id}'`);

    const response = await call("POST", `/shifts/rotations/${rotationId}/crews/${crewIds[PLANTA_CREWS.JOHANNA]}/members`, {
      employeeIds: [juanjo], effectiveFrom: MON_B, closeFixedAssignments: true,
    });

    expect([response.status, response.error?.code]).toEqual([409, "ROTATION_ATTENDANCE_HISTORY_CONFLICT"]);
    expect(response.error?.details).toMatchObject({ total: 1, conflicts: [{ employee: expect.any(String), operationalDate: MON_B }] });
    expect(JSON.stringify(response.error)).not.toContain(incident.id);
    expect(JSON.stringify(response.error)).not.toContain("Decisión histórica privada");
    expect(JSON.stringify(response.error)).not.toContain("Contenido que no debe salir");
    expect(await holder.shiftRotationCrewMember.count({ where: { employeeId: juanjo } })).toBe(0);
    expect(await holder.shiftAssignment.findUniqueOrThrow({ where: { id: assignmentBefore.id } })).toMatchObject({
      status: assignmentBefore.status, effectiveTo: assignmentBefore.effectiveTo,
    });
    expect(await hashRows(`SELECT * FROM "AttendanceInactivityIncident" WHERE id = '${incident.id}'`)).toBe(incidentHash);
  });

  it("T-R4-CONC: respeta vigencia; PENDIENTE y resolución automática no bloquean, DESCARTADA sí", async () => {
    const { rotationId, crewIds } = await setupPlanta();
    const allowed = await holder.employee.create({ data: { legajo: "R49-ALLOW", cuil: "20-490", dni: "490", firstName: "Caso", lastName: "Permitido" } });
    await holder.attendanceInactivityIncident.createMany({ data: [
      { employeeId: allowed.id, operationalDate: day(FRI_A), status: "RESUELTA", observation: "Anterior", reviewedByUserId: rrhh.id, reviewedAt: at(FRI_A, "12:00") },
      { employeeId: allowed.id, operationalDate: day(MON_B), status: "PENDIENTE", observation: "Pendiente sin intervención" },
      { employeeId: allowed.id, operationalDate: day(MON_A2), status: "RESUELTA", observation: "Resolución automática" },
      { employeeId: allowed.id, operationalDate: day("2026-11-17"), status: "DESCARTADA", observation: "Posterior" },
    ] });
    const added = await call("POST", `/shifts/rotations/${rotationId}/crews/${crewIds[PLANTA_CREWS.JOHANNA]}/members`, {
      employeeIds: [allowed.id], effectiveFrom: MON_B, effectiveTo: MON_A2,
    });
    expect(added.status, JSON.stringify(added.error)).toBe(201);

    const blocked = await holder.employee.create({ data: { legajo: "R49-BLOCK", cuil: "20-491", dni: "491", firstName: "Caso", lastName: "Bloqueado" } });
    await holder.attendanceInactivityIncident.create({
      data: { employeeId: blocked.id, operationalDate: day(MON_B), status: "DESCARTADA", observation: "Decisión humana legacy sin revisor importado" },
    });
    const rejected = await call("POST", `/shifts/rotations/${rotationId}/crews/${crewIds[PLANTA_CREWS.JOHANNA]}/members`, {
      employeeIds: [blocked.id], effectiveFrom: MON_B,
    });
    expect([rejected.status, rejected.error?.code]).toEqual([409, "ROTATION_ATTENDANCE_HISTORY_CONFLICT"]);
    expect(await holder.shiftRotationCrewMember.count({ where: { employeeId: blocked.id } })).toBe(0);
  });

  it("T-R4-CONC: activar relee y rechaza un conflicto incorporado después del alta, también en fecha nocturna/doble bloque", async () => {
    const { rotationId } = await setupPlanta(MON_A, { activate: false });
    const jose = employee[PLANTA_EMPLOYEES.JOSE]!;
    await holder.attendanceInactivityIncident.create({
      data: {
        employeeId: jose,
        operationalDate: day(FRI_A),
        status: "RESUELTA",
        observation: "Decisión diaria previa para la fecha con bloques 07–11 y 19–07",
        reviewedAt: at(FRI_A, "12:00"),
        reviewedByUserId: rrhh.id,
      },
    });

    const response = await call("POST", `/shifts/rotations/${rotationId}/activate`);

    expect([response.status, response.error?.code]).toEqual([409, "ROTATION_ATTENDANCE_HISTORY_CONFLICT"]);
    expect((await holder.shiftRotation.findUniqueOrThrow({ where: { id: rotationId } })).status).toBe("INACTIVO");
    expect(await holder.shiftRotationCrewMember.count({ where: { crew: { rotationId } } })).toBe(7);
    expect(await holder.auditLog.count({ where: { entity: "ShiftRotation", entityId: rotationId, action: "ACTIVATE" } })).toBe(0);
  });

  it("T-R4-CONC: alta concurrente vs. revisión diaria deja un solo resultado compatible y ninguna escritura parcial", async () => {
    const { rotationId, crewIds } = await setupPlanta();
    const person = await holder.employee.create({ data: { legajo: "R49-RACE", cuil: "20-492", dni: "492", firstName: "Carrera", lastName: "Real" } });
    const incident = await holder.attendanceInactivityIncident.create({
      data: { employeeId: person.id, operationalDate: day(MON_B), status: "PENDIENTE", observation: "Pendiente concurrente" },
    });

    const [membershipResponse, reviewResponse] = await Promise.all([
      call("POST", `/shifts/rotations/${rotationId}/crews/${crewIds[PLANTA_CREWS.JOHANNA]}/members`, { employeeIds: [person.id], effectiveFrom: MON_B }),
      call("POST", `/time-entries/attendance/observations/INACTIVITY/${incident.id}/resolve`, { resolution: "RESUELTA", reason: "Revisión concurrente válida" }),
    ]);

    expect([membershipResponse.status, reviewResponse.status].filter((status) => status === 409)).toHaveLength(1);
    expect([membershipResponse.status, reviewResponse.status].filter((status) => status === 200 || status === 201)).toHaveLength(1);
    expect([membershipResponse.error?.code, reviewResponse.error?.code].filter(Boolean)).toEqual([
      expect.stringMatching(/^(?:ROTATION_ATTENDANCE_HISTORY_CONFLICT|ATTENDANCE_DAILY_INCIDENT_ROTATION_CONFLICT)$/),
    ]);
    const [membershipCount, storedIncident] = await Promise.all([
      holder.shiftRotationCrewMember.count({ where: { employeeId: person.id } }),
      holder.attendanceInactivityIncident.findUniqueOrThrow({ where: { id: incident.id } }),
    ]);
    const humanDecisionPersisted = storedIncident.reviewedByUserId !== null;
    expect(membershipCount === 1).toBe(!humanDecisionPersisted);
    expect(membershipCount + Number(humanDecisionPersisted)).toBe(1);
    expect(await holder.auditLog.count({ where: { entityId: incident.id, action: "UPDATE" } })).toBe(Number(humanDecisionPersisted));
  });

  it("los constraints reales se traducen a errores de dominio (23P01 EXCLUDE, 23001 RESTRICT)", async () => {
    const { crewIds } = await setupPlanta();
    try {
      await m.prisma.shiftRotationCrewMember.create({ data: { crewId: crewIds[PLANTA_CREWS.JOHANNA]!, employeeId: employee[PLANTA_EMPLOYEES.JOHANNA]!, effectiveFrom: day(MON_B) } });
      expect.unreachable();
    } catch (error) {
      expect(m.errors.rotationPersistenceError(error)?.code).toBe("ROTATION_MEMBERSHIP_OVERLAP");
    }
    try {
      await m.prisma.shiftTemplate.delete({ where: { id: templateId[PLANTA_TEMPLATES.T1907.id]! } });
      expect.unreachable();
    } catch (error) {
      expect(m.errors.rotationPersistenceError(error)?.code).toBe("ROTATION_REFERENCE_CONFLICT");
    }
  });

  // ── Versiones: el pasado no cambia ──────────────────────────────────────────

  it("versión nueva desde X: antes de X todo queda idéntico; desde X rige la nueva; dos versiones simultáneas: una sola gana", async () => {
    const { rotationId, crewIds, versionId } = await setupPlanta();
    today(THU_A);
    const beforeOld = await blocksOf(PLANTA_EMPLOYEES.ROBERTO, MON_B);
    const oldVersionSql = `SELECT v.id, v."effectiveFrom", v."cycleLengthWeeks", v."anchorWeekStart", d."crewId", d."cycleWeekIndex", d.weekday, d.kind, b."blockIndex", b."shiftTemplateId" FROM "ShiftRotationVersion" v JOIN "ShiftRotationDay" d ON d."versionId" = v.id LEFT JOIN "ShiftRotationBlock" b ON b."dayId" = d.id WHERE v.id = '${versionId}' ORDER BY d."crewId", d."cycleWeekIndex", d.weekday, b."blockIndex"`;
    const historyHash = await hashRows(oldVersionSql);
    // Nueva grilla desde el lunes 16/11: Roberto + Ariel con 07–15 todos los días de la semana A.
    const grid = plantaGrid(crewIds).map((row) => (row.crewId === crewIds[PLANTA_CREWS.ROBERTO_ARIEL] && row.cycleWeekIndex === 0 ? { ...row, kind: "SHIFT" as const, blocks: [{ blockIndex: 0, shiftTemplateId: templateId[PLANTA_TEMPLATES.T0715.id]! }] } : row));
    const [first, second] = await Promise.all([
      call("POST", `/shifts/rotations/${rotationId}/versions`, { effectiveFrom: MON_A2, cycleLengthWeeks: 2, anchorWeekStart: PLANTA_ANCHOR, days: grid }),
      call("POST", `/shifts/rotations/${rotationId}/versions`, { effectiveFrom: MON_A2, cycleLengthWeeks: 2, anchorWeekStart: PLANTA_ANCHOR, days: grid }),
    ]);
    expect([first.status, second.status].sort()).toEqual([201, 409]);
    expect(await blocksOf(PLANTA_EMPLOYEES.ROBERTO, MON_B)).toEqual(beforeOld);
    expect(await blocksOf(PLANTA_EMPLOYEES.ROBERTO, MON_A)).toEqual(["07:00-17:00"]);
    expect(await blocksOf(PLANTA_EMPLOYEES.ROBERTO, MON_A2)).toEqual(["07:00-15:00"]);
    const old = await holder.shiftRotationVersion.findUniqueOrThrow({ where: { id: versionId } });
    expect(old.effectiveTo?.toISOString().slice(0, 10)).toBe("2026-11-15");
    // La versión que rigió conserva inicio, ciclo, ancla y grilla completa (sólo cambió su fin).
    expect(await hashRows(oldVersionSql)).toBe(historyHash);
  });

  // ── Garantía 2: finalización con bloques nocturnos ──────────────────────────

  it("finalizar con último día = viernes A de José conserva el bloque 19:00–07:00 y el sábado deja de regir", async () => {
    const { rotationId } = await setupPlanta();
    today(WED_A);
    const preview = await call("POST", `/shifts/rotations/${rotationId}/finalize/preview`, { lastDay: FRI_A });
    expect(preview.status, JSON.stringify(preview.error)).toBe(200);
    expect(preview.data.closeMembers).toHaveLength(7);
    expect(preview.data.transitionOverlaps).toEqual([]);
    const finalized = await call("POST", `/shifts/rotations/${rotationId}/finalize`, { lastDay: FRI_A, confirm: true, confirmationToken: preview.data.confirmationToken });
    expect(finalized.status, JSON.stringify(finalized.error)).toBe(200);
    expect(await blocksOf(PLANTA_EMPLOYEES.JOSE, FRI_A)).toEqual(["07:00-11:00", "19:00-07:00"]);
    expect(await blocksOf(PLANTA_EMPLOYEES.JOSE, SAT_A)).toBeNull();
    expect(finalized.data.rotation.finalized).toBe(false);
  });

  it("finalizar con un turno fijo desde el sábado 03:00 (superpuesto con el 19–07 del viernes) → 409; desde las 07:00 se toca y es válido", async () => {
    const { rotationId } = await setupPlanta();
    today(WED_A);
    const jose = employee[PLANTA_EMPLOYEES.JOSE]!;
    const fixed = await holder.shiftAssignment.create({ data: { employeeId: jose, shiftTemplateId: templateId[PLANTA_TEMPLATES.T0311.id]!, effectiveFrom: day(SAT_A) } });
    const preview = await call("POST", `/shifts/rotations/${rotationId}/finalize/preview`, { lastDay: FRI_A });
    expect(preview.data.transitionOverlaps).toHaveLength(1);
    expect(preview.data.transitionOverlaps[0].outgoing).toContain("19:00–07:00");
    const rejected = await call("POST", `/shifts/rotations/${rotationId}/finalize`, { lastDay: FRI_A, confirm: true, confirmationToken: preview.data.confirmationToken });
    expect([rejected.status, rejected.error?.code]).toEqual([409, "ROTATION_TRANSITION_OVERLAP"]);
    await holder.shiftAssignment.update({ where: { id: fixed.id }, data: { shiftTemplateId: templateId[PLANTA_TEMPLATES.T0715.id]! } });
    const preview2 = await call("POST", `/shifts/rotations/${rotationId}/finalize/preview`, { lastDay: FRI_A });
    expect(preview2.data.transitionOverlaps).toEqual([]);
    expect(preview2.data.restsAtTransition.find((rest: { employeeId: string }) => rest.employeeId === jose)?.restMinutes).toBe(0);
  });

  // ── Garantía 3: confirmación y conservación del historial ───────────────────

  it("finalizar con versión y alta futuras: la vista previa las lista, un cambio concurrente invalida el token y con el token vigente se borran con snapshot en el AuditLog", async () => {
    const { rotationId, crewIds, versionId } = await setupPlanta();
    today(WED_A);
    const future = await call("POST", `/shifts/rotations/${rotationId}/versions`, { effectiveFrom: MON_A2, cycleLengthWeeks: 2, anchorWeekStart: PLANTA_ANCHOR, days: plantaGrid(crewIds) });
    expect(future.status).toBe(201);
    await holder.shiftAssignment.updateMany({ where: { employeeId: employee[PLANTA_EMPLOYEES.JUANJO]! }, data: { effectiveTo: day(FRI_A) } });
    const futureMember = await call("POST", `/shifts/rotations/${rotationId}/crews/${crewIds[PLANTA_CREWS.JOHANNA]}/members`, { employeeIds: [employee[PLANTA_EMPLOYEES.JUANJO]], effectiveFrom: MON_A2 });
    expect(futureMember.status, JSON.stringify(futureMember.error)).toBe(201);
    const pastHash = await hashRows(`SELECT id, "effectiveFrom" FROM "ShiftRotationVersion" WHERE id = '${versionId}'`);

    const preview = await call("POST", `/shifts/rotations/${rotationId}/finalize/preview`, { lastDay: FRI_A });
    expect(preview.data.deleteVersions.map((row: { effectiveFrom: string }) => row.effectiveFrom)).toEqual([MON_A2]);
    expect(preview.data.cancelMembers.map((row: { employeeId: string }) => row.employeeId)).toEqual([employee[PLANTA_EMPLOYEES.JUANJO]]);
    const missingConfirm = await call("POST", `/shifts/rotations/${rotationId}/finalize`, { lastDay: FRI_A, confirmationToken: preview.data.confirmationToken });
    expect(missingConfirm.status).toBe(400);

    // Cambio concurrente entre la vista previa y la confirmación: baja de Johanna.
    const johanna = (await call("GET", `/shifts/rotations/${rotationId}/members`)).data.find((row: { employeeId: string }) => row.employeeId === employee[PLANTA_EMPLOYEES.JOHANNA]);
    expect((await call("POST", `/shifts/rotations/${rotationId}/members/${johanna.id}/close`, { lastDay: THU_A })).status).toBe(200);
    const stale = await call("POST", `/shifts/rotations/${rotationId}/finalize`, { lastDay: FRI_A, confirm: true, confirmationToken: preview.data.confirmationToken });
    expect([stale.status, stale.error?.code]).toEqual([409, "ROTATION_FINALIZE_STALE"]);
    expect(await holder.shiftRotationVersion.count({ where: { rotationId } })).toBe(2);

    const fresh = await call("POST", `/shifts/rotations/${rotationId}/finalize/preview`, { lastDay: FRI_A });
    const done = await call("POST", `/shifts/rotations/${rotationId}/finalize`, { lastDay: FRI_A, confirm: true, confirmationToken: fresh.data.confirmationToken });
    expect(done.status, JSON.stringify(done.error)).toBe(200);
    expect(await holder.shiftRotationVersion.count({ where: { rotationId } })).toBe(1);
    expect(await hashRows(`SELECT id, "effectiveFrom" FROM "ShiftRotationVersion" WHERE id = '${versionId}'`)).toBe(pastHash);
    const deletedVersion = await holder.auditLog.findFirstOrThrow({ where: { entity: "ShiftRotationVersion", action: "DELETE" } });
    expect((deletedVersion.before as { days: unknown[] }).days).toHaveLength(plantaDays().length);
    expect(deletedVersion.description).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/);
    const deletedMember = await holder.auditLog.findFirstOrThrow({ where: { entity: "ShiftRotationCrewMember", action: "DELETE" } });
    expect(deletedMember.before).toMatchObject({ employeeId: employee[PLANTA_EMPLOYEES.JUANJO], effectiveFrom: MON_A2 });
    // Las membresías que rigieron se cerraron (no se borraron).
    expect(await holder.shiftRotationCrewMember.count({ where: { crew: { rotationId } } })).toBe(7);
  });

  // ── Protecciones inversas y garantía 1 ────────────────────────────────────

  it("turnos fijos y SIN_TURNO no se pueden superponer; alta fija vs. membresía concurrente tiene un solo ganador", async () => {
    const { rotationId, crewIds } = await setupPlanta();
    const jose = employee[PLANTA_EMPLOYEES.JOSE]!;
    const fixed = await call("POST", "/shifts/assignments", {
      employeeIds: [jose],
      shiftTemplateId: templateId[PLANTA_TEMPLATES.T0715.id],
      effectiveFrom: MON_B,
      weekdays: [],
    });
    expect([fixed.status, fixed.error?.code]).toEqual([409, "SHIFT_ASSIGNMENT_OVERLAPS_ROTATION"]);

    const regime = await call("POST", "/work-regimes", { code: "SIN-R46", name: "Sin turno R4.6", kind: "SIN_TURNO" });
    expect(regime.status).toBe(201);
    const sinTurno = await call("POST", `/employees/${jose}/work-regimes`, { workRegimeId: regime.data.id, effectiveFrom: MON_B });
    expect([sinTurno.status, sinTurno.error?.code]).toEqual([409, "WORK_REGIME_OVERLAPS_ROTATION"]);

    const concurrent = await holder.employee.create({ data: { legajo: "R46-CONC", cuil: "20-999", dni: "999", firstName: "Con", lastName: "Currente" } });
    const [assignment, membership] = await Promise.all([
      call("POST", "/shifts/assignments", { employeeIds: [concurrent.id], shiftTemplateId: templateId[PLANTA_TEMPLATES.T0715.id], effectiveFrom: MON_B, weekdays: [] }),
      call("POST", `/shifts/rotations/${rotationId}/crews/${crewIds[PLANTA_CREWS.JOHANNA]}/members`, { employeeIds: [concurrent.id], effectiveFrom: MON_B }),
    ]);
    expect([assignment.status, membership.status].sort()).toEqual([201, 409]);
    expect(await holder.shiftAssignment.count({ where: { employeeId: concurrent.id, status: "HABILITADO" } }) + await holder.shiftRotationCrewMember.count({ where: { employeeId: concurrent.id } })).toBe(1);
  });

  it("protege grupos y plantillas de rotación aun antes de regir", async () => {
    await setupPlanta(MON_A, { activate: false });
    const group = await call("DELETE", `/shifts/groups/${groupId}`);
    expect([group.status, group.error?.code]).toEqual([409, "SHIFT_GROUP_IN_USE"]);
    const template = await call("DELETE", `/workforce/shift-templates/${templateId[PLANTA_TEMPLATES.T1907.id]}`);
    expect([template.status, template.error?.code]).toEqual([409, "SHIFT_TEMPLATE_IN_ROTATION"]);
  });

  it("una plantilla fija histórica sólo cambia de horario mediante preview + confirmación y conserva dependencias futuras", async () => {
    const person = await holder.employee.create({ data: { legajo: "R46-FIJO", cuil: "20-777", dni: "777", firstName: "Fija", lastName: "Histórica" } });
    const old = await holder.shiftTemplate.create({
      data: {
        code: "FIJO-OLD", name: "Fijo histórico", shiftGroupId: otherGroupId, startTime: "08:00", endTime: "16:00",
        entryToleranceBeforeMinutes: 11, entryToleranceAfterMinutes: 12, exitToleranceBeforeMinutes: 13, exitToleranceAfterMinutes: 14,
      },
    });
    await holder.shiftAssignment.create({ data: { employeeId: person.id, shiftTemplateId: old.id, effectiveFrom: day("2026-10-01"), weekdays: [1, 2, 3, 4, 5] } });
    await holder.holidayWorkAssignment.create({ data: { employeeId: person.id, shiftTemplateId: old.id, date: day("2026-12-08") } });

    for (const body of [{ startTime: "09:00" }, { status: "INACTIVO" }, { shiftGroupId: groupId }]) {
      const response = await call("PATCH", `/workforce/shift-templates/${old.id}`, body);
      expect(response.status).toBe(409);
      expect(response.error?.code).toMatch(/^SHIFT_TEMPLATE_(?:SCHEDULE|HISTORY)_LOCKED$/);
    }
    const removed = await call("DELETE", `/workforce/shift-templates/${old.id}`);
    expect([removed.status, removed.error?.code]).toEqual([409, "SHIFT_TEMPLATE_HISTORY_LOCKED"]);

    const body = { effectiveFrom: MON_B, startTime: "09:00", endTime: "17:00", code: "FIJO-NEW", name: "Fijo nuevo" };
    const preview = await call("POST", `/workforce/shift-templates/${old.id}/replace-schedule/preview`, body);
    expect(preview.status, JSON.stringify(preview.error)).toBe(200);
    expect(preview.data).toMatchObject({ complete: false, assignments: [expect.objectContaining({ action: "SPLIT" })] });
    expect(preview.data.pendingDependencies.holidayAssignments).toHaveLength(1);

    const noAck = await call("POST", `/workforce/shift-templates/${old.id}/replace-schedule`, { ...body, confirmationToken: preview.data.confirmationToken });
    expect([noAck.status, noAck.error?.code]).toEqual([409, "SHIFT_TEMPLATE_REPLACEMENT_DEPENDENCIES"]);
    const holidayHash = await hashRows(`SELECT id, date, "employeeId", "shiftTemplateId", status FROM "HolidayWorkAssignment" WHERE "shiftTemplateId" = '${old.id}'`);
    const replaced = await call("POST", `/workforce/shift-templates/${old.id}/replace-schedule`, {
      ...body,
      confirmationToken: preview.data.confirmationToken,
      acknowledgePendingDependencies: true,
    });
    expect(replaced.status, JSON.stringify(replaced.error)).toBe(201);
    expect(replaced.data).toMatchObject({ assignments: 1, complete: false, template: { code: "FIJO-NEW", startTime: "09:00", endTime: "17:00" } });
    expect(replaced.data.template).toMatchObject({ entryToleranceBeforeMinutes: 11, entryToleranceAfterMinutes: 12, exitToleranceBeforeMinutes: 13, exitToleranceAfterMinutes: 14 });
    expect(await hashRows(`SELECT id, date, "employeeId", "shiftTemplateId", status FROM "HolidayWorkAssignment" WHERE "shiftTemplateId" = '${old.id}'`)).toBe(holidayHash);
    const assignments = await holder.shiftAssignment.findMany({ where: { employeeId: person.id }, orderBy: { effectiveFrom: "asc" } });
    expect(assignments.map((row) => [row.shiftTemplateId, row.effectiveFrom.toISOString().slice(0, 10), row.effectiveTo?.toISOString().slice(0, 10) ?? null])).toEqual([
      [old.id, "2026-10-01", "2026-11-08"],
      [replaced.data.template.id, MON_B, null],
    ]);
    const listed = await call("GET", "/workforce/shift-templates");
    expect(listed.data.find((row: { id: string }) => row.id === old.id)).toMatchObject({ inUseFromTomorrow: true });
    expect(await holder.auditLog.count({ where: { entity: { in: ["ShiftTemplate", "ShiftAssignment"] }, description: { contains: "FIJO-NEW" } } })).toBe(2);
  });

  it("permisos: Supervisión lee pero no escribe", async () => {
    const created = await call("POST", "/shifts/rotations", { code: "X1", name: "Prueba", shiftGroupId: groupId }, supervision);
    expect(created.status).toBe(403);
    expect((await call("GET", "/shifts/rotations", undefined, supervision)).status).toBe(200);
  });

  it("T-R4-CONC: la revisión fuera del alcance del usuario responde 404 sin revelar el conflicto de rotación", async () => {
    await setupPlanta();
    const incident = await holder.attendanceInactivityIncident.create({
      data: { employeeId: employee[PLANTA_EMPLOYEES.JOSE]!, operationalDate: day(FRI_A), status: "PENDIENTE", observation: "Dato restringido" },
    });

    const response = await call(
      "POST",
      `/time-entries/attendance/observations/INACTIVITY/${incident.id}/resolve`,
      { resolution: "RESUELTA", reason: "Intento fuera de alcance" },
      supervision,
    );

    expect([response.status, response.error?.code]).toEqual([404, "ATTENDANCE_REVIEW_NOT_FOUND"]);
    expect(JSON.stringify(response.error)).not.toContain("rotación");
    expect(JSON.stringify(response.error)).not.toContain("Dato restringido");
    expect(await holder.attendanceInactivityIncident.findUniqueOrThrow({ where: { id: incident.id } })).toMatchObject({
      status: "PENDIENTE", reviewedByUserId: null, reviewNote: null,
    });
  });

  // ── R4.7: vista previa guardada, hipotética y de sólo lectura ───────────────

  it("preview INACTIVO: simula sin activar ni alterar obligaciones y conserva cada nocturno en su fecha operativa", async () => {
    const { rotationId } = await setupPlanta(MON_A, { activate: false });
    const statusBefore = await holder.shiftRotation.findUniqueOrThrow({ where: { id: rotationId }, select: { status: true, updatedAt: true } });
    expect(await blocksOf(PLANTA_EMPLOYEES.JOSE, FRI_A)).toBeNull();

    const preview = await call("GET", `/shifts/expected?rotationId=${rotationId}&from=${FRI_A}&to=${SAT_A}`);

    expect(preview.status, JSON.stringify(preview.error)).toBe(200);
    expect(preview.context).toMatchObject({ persistedStatus: "INACTIVO", readOnly: true, previewMode: "HYPOTHETICAL_INACTIVE", affectsRealObligations: false });
    expect(preview.meta).toMatchObject({ total: 7, page: 1, pageSize: 25, hasMore: false });
    const jose = preview.data.find((row: { employee: { id: string } }) => row.employee.id === employee[PLANTA_EMPLOYEES.JOSE]);
    expect(jose.days.map((cell: { date: string }) => cell.date)).toEqual([FRI_A, SAT_A]);
    expect(jose.days[0].planning.blocks.map((block: { operationalDate: string; template: { code: string }; scheduledStartAt: string; scheduledEndAt: string }) => ({
      operationalDate: block.operationalDate,
      code: block.template.code,
      start: block.scheduledStartAt,
      end: block.scheduledEndAt,
    }))).toEqual([
      { operationalDate: FRI_A, code: "PLANTA-07-11", start: "2026-11-06T10:00:00.000Z", end: "2026-11-06T14:00:00.000Z" },
      { operationalDate: FRI_A, code: "PLANTA-19-07", start: "2026-11-06T22:00:00.000Z", end: "2026-11-07T10:00:00.000Z" },
    ]);
    expect(jose.days[1].planning.blocks).toHaveLength(1);
    expect(jose.days[1].planning.blocks[0]).toMatchObject({ operationalDate: SAT_A, template: { code: "PLANTA-19-07" } });
    expect(await holder.shiftRotation.findUniqueOrThrow({ where: { id: rotationId }, select: { status: true, updatedAt: true } })).toEqual(statusBefore);
    expect(await blocksOf(PLANTA_EMPLOYEES.JOSE, FRI_A)).toBeNull();
    expect(await holder.auditLog.count({ where: { entityId: rotationId } })).toBe(1);
  });

  it("preview pagina empleados por membresía intersectante, incluye un cambio futuro de equipo y aplica employeeAccessWhere", async () => {
    const { rotationId, crewIds, versionId } = await setupPlanta(MON_A, { activate: false });
    const members = (await call("GET", `/shifts/rotations/${rotationId}/members?history=true`)).data;
    const joseMember = members.find((row: { employeeId: string }) => row.employeeId === employee[PLANTA_EMPLOYEES.JOSE]);
    const moved = await call("POST", `/shifts/rotations/${rotationId}/members/${joseMember.id}/move`, { toCrewId: crewIds[PLANTA_CREWS.JOHANNA], effectiveFrom: MON_B });
    expect(moved.status, JSON.stringify(moved.error)).toBe(200);
    const futureVersion = await call("POST", `/shifts/rotations/${rotationId}/versions`, { effectiveFrom: MON_A2, cycleLengthWeeks: 2, anchorWeekStart: PLANTA_ANCHOR, days: plantaGrid(crewIds) });
    expect(futureVersion.status, JSON.stringify(futureVersion.error)).toBe(201);

    const preview = await call("GET", `/shifts/expected?rotationId=${rotationId}&from=${MON_A}&to=${MON_B}&page=1&take=3`);
    expect(preview.status).toBe(200);
    expect(preview.meta).toMatchObject({ total: 7, page: 1, pageSize: 3, hasMore: true });
    const full = await call("GET", `/shifts/expected?rotationId=${rotationId}&from=${MON_A}&to=${MON_A2}&page=1&take=25`);
    const jose = full.data.find((row: { employee: { id: string } }) => row.employee.id === employee[PLANTA_EMPLOYEES.JOSE]);
    expect(jose.days).toHaveLength(15);
    expect(jose.days[0].assignment.crew.id).toBe(crewIds[PLANTA_CREWS.JOSE]);
    expect(jose.days[7].assignment.crew.id).toBe(crewIds[PLANTA_CREWS.JOHANNA]);
    expect(jose.days[7].assignment.version.id).toBe(versionId);
    expect(jose.days[14].assignment.version.id).toBe(futureVersion.data.id);
    expect(new Set(full.data.map((row: { employee: { id: string } }) => row.employee.id)).size).toBe(7);

    // Sin TIME_RESPONSIBLE vigentes para esta Supervisión: el endpoint no
    // filtra después de paginar ni expone los otros seis legajos. R8: primero
    // necesita el grupo de la rotación; sin él, 404.
    expect((await call("GET", `/shifts/expected?rotationId=${rotationId}&from=${MON_A}&to=${MON_B}`, undefined, supervision)).status).toBe(404);
    await holder.userShiftGroupScope.create({ data: { userId: supervision.id, shiftGroupId: groupId } });
    const scoped = await call("GET", `/shifts/expected?rotationId=${rotationId}&from=${MON_A}&to=${MON_B}`, undefined, supervision);
    expect(scoped.status).toBe(200);
    expect(scoped.data).toEqual([]);
    expect(scoped.meta.total).toBe(0);
  });

  it("R4.9C.1: carga Planta real por API, valida A/B completo e inactivo, Juanjo fijo y continuidad anual", async () => {
    const { rotationId } = await setupPlanta(MON_A, { activate: false });
    const detail = await call("GET", `/shifts/rotations/${rotationId}`);
    expect(detail.status, JSON.stringify(detail.error)).toBe(200);
    expect(detail.data).toMatchObject({ status: "INACTIVO", health: "OK", hasRuled: false });
    expect(detail.data.members).toHaveLength(7);

    const templates = await holder.shiftTemplate.findMany({ where: { id: { in: Object.values(templateId).filter((id) => id !== templateId.OFICINA) } } });
    expect(templates).toHaveLength(7);
    expect(templates.every((template) => template.entryToleranceBeforeMinutes === 30)).toBe(true);
    expect(templates.every((template) => template.minimumMinutesForCompliance === null && template.maximumInformativeMinutes === null)).toBe(true);

    const preview = await call("GET", `/shifts/expected?rotationId=${rotationId}&from=${MON_A}&to=${MON_A2}&page=1&take=25`);
    expect(preview.status, JSON.stringify(preview.error)).toBe(200);
    expect(preview.context).toMatchObject({ persistedStatus: "INACTIVO", previewMode: "HYPOTHETICAL_INACTIVE", affectsRealObligations: false, readOnly: true });
    expect(preview.meta).toMatchObject({ total: 7, page: 1, pageSize: 25, hasMore: false });
    expect(preview.data).toHaveLength(7);
    expect(preview.data.some((row: { employee: { id: string } }) => row.employee.id === employee[PLANTA_EMPLOYEES.JUANJO])).toBe(false);

    const summary = (cell: { planning: { kind: string; blocks: Array<{ template: { code: string } }> } }) =>
      cell.planning.kind === "REST" ? "REST" : cell.planning.blocks.map((block) => block.template.code.replace("PLANTA-", "")).join("+");
    for (const [person, expected] of Object.entries(PLANTA_EXPECTED_TWO_WEEKS)) {
      const row = preview.data.find((item: { employee: { id: string } }) => item.employee.id === employee[person]);
      expect(row, person).toBeTruthy();
      expect(row.days.slice(0, 14).map(summary), person).toEqual(expected);
      expect(summary(row.days[14]), `${person} reinicia A el 16/11`).toBe(expected[0]);
      expect(row.days.every((cell: { planning: { kind: string }; warnings: Array<{ code: string }>; transitionFromPrevious: { overlap: boolean } | null }) =>
        !["MISSING", "CONFLICT"].includes(cell.planning.kind)
        && cell.warnings.length === 0
        && cell.transitionFromPrevious?.overlap !== true,
      ), `${person} sin faltantes, conflictos ni superposiciones`).toBe(true);
    }

    const jose = preview.data.find((row: { employee: { id: string } }) => row.employee.id === employee[PLANTA_EMPLOYEES.JOSE]);
    expect(jose.days[4].planning.blocks.map((block: { operationalDate: string; scheduledEndAt: string }) => [block.operationalDate, block.scheduledEndAt])).toEqual([
      [FRI_A, "2026-11-06T14:00:00.000Z"],
      [FRI_A, "2026-11-07T10:00:00.000Z"],
    ]);
    expect(jose.days[6].planning.blocks[0]).toMatchObject({ operationalDate: "2026-11-08", scheduledEndAt: "2026-11-09T10:00:00.000Z" });
    expect(jose.days[7].planning.kind).toBe("REST");
    const roberto = preview.data.find((row: { employee: { id: string } }) => row.employee.id === employee[PLANTA_EMPLOYEES.ROBERTO]);
    expect(roberto.days[7].transitionFromPrevious).toMatchObject({ previousOperationalDate: "2026-11-08", overlap: false });

    const yearPreview = await call("GET", `/shifts/expected?rotationId=${rotationId}&from=2026-12-28&to=2027-01-10&page=1&take=25`);
    expect(yearPreview.status, JSON.stringify(yearPreview.error)).toBe(200);
    for (const [person, expected] of Object.entries(PLANTA_EXPECTED_TWO_WEEKS)) {
      const row = yearPreview.data.find((item: { employee: { id: string } }) => item.employee.id === employee[person]);
      expect(row.days.map(summary), `${person} sin reinicio anual`).toEqual(expected);
      expect(row.days[0].assignment.cycleWeekLabel).toBe("A");
      expect(row.days[7].assignment.cycleWeekLabel).toBe("B");
    }

    expect(await Promise.all(Object.keys(PLANTA_EXPECTED_TWO_WEEKS).map((person) => blocksOf(person, MON_A)))).toEqual(Array(7).fill(null));
    const realObligations = await m.workObligation.resolveWorkObligationCandidates(MON_A);
    expect(realObligations.candidates.map((candidate) => ({ employeeId: candidate.employeeId, schedule: `${candidate.template.startTime}-${candidate.template.endTime}` }))).toEqual([
      { employeeId: employee[PLANTA_EMPLOYEES.JUANJO], schedule: "07:00-15:00" },
    ]);
    expect(await holder.workShift.count()).toBe(0);
    expect(await holder.attendanceInactivityIncident.count()).toBe(0);
  });
});
