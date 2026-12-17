/**
 * Responsables de conceptos horarios (docs/decisions/HOUR_CONCEPT_RESPONSIBLES.md)
 * contra PostgreSQL REAL y por HTTP: administración, permiso efectivo,
 * seguridad del alcance, limpieza, auditoría y concurrencia.
 *
 * Opt-in: sólo corre con `HOUR_CONCEPT_RESPONSIBLES_API_IT_DATABASE_URL` →
 * `localhost`, base `clock_it*` PROPIA con las migraciones aplicadas. VACÍA la base.
 */
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { PrismaClient, type RoleName } from "@prisma/client";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { responsibleConceptWhere, responsibleEmployeeWhere } from "./hourConceptResponsibility";

const url = process.env.HOUR_CONCEPT_RESPONSIBLES_API_IT_DATABASE_URL;

vi.mock("../../shared/storage/neonObjectStorage.provider", async () => ({
  neonObjectStorageProvider: (await import("../../shared/testing/inMemoryObjectStorage")).inMemoryObjectStorage.provider,
}));

type AppUser = { id: string; email: string; role: RoleName };
type View = { user: { id: string }; coversAllEmployees: boolean; employees: Array<{ id: string }>; updatedAt: string };

describe.skipIf(!url)("Responsables de conceptos horarios contra PostgreSQL local", { timeout: 60_000 }, () => {
  let db: PrismaClient;
  let appPrisma: PrismaClient;
  let server: Server;
  let baseUrl: string;
  let secret: string;
  let rrhh: AppUser;
  let n2: AppUser;
  let n3: AppUser;
  let within: string;
  let additive: string;
  let automatic: string;
  let base: string;
  const e: Record<string, string> = {};

  async function api(user: AppUser, method: string, path: string, body?: unknown) {
    const token = jwt.sign({ sub: user.id, email: user.email, role: user.role }, secret, { expiresIn: "15m" });
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, json: await response.json().catch(() => null) as { data?: unknown; error?: { code: string } } | null };
  }
  const path = (concept: string, user?: AppUser) => `/hour-concepts/${concept}/responsibles${user ? `/${user.id}` : ""}`;
  const save = (concept: string, user: AppUser, employees: "ALL" | string[], expectedUpdatedAt: string | null = null) =>
    api(rrhh, "PUT", path(concept, user), { coversAllEmployees: employees === "ALL", employeeIds: employees === "ALL" ? [] : employees, expectedUpdatedAt });
  const view = async (concept: string, user: AppUser) =>
    (await api(rrhh, "GET", path(concept, user))).json!.data as View | undefined;
  const conceptsOf = async (user: AppUser) => (await db.hourConcept.findMany({ where: responsibleConceptWhere(user) })).map((item) => item.id).sort();
  const employeesOf = async (user: AppUser, concept: string) =>
    (await db.employee.findMany({ where: responsibleEmployeeWhere(user, concept), orderBy: { legajo: "asc" } })).map((item) => item.legajo);
  const audits = () => db.auditLog.findMany({ where: { entity: "HourConceptResponsible" }, orderBy: { createdAt: "asc" } });

  beforeAll(async () => {
    const parsed = new URL(url!);
    if (!["localhost", "127.0.0.1"].includes(parsed.hostname) || !parsed.pathname.slice(1).startsWith("clock_it")) {
      throw new Error("HOUR_CONCEPT_RESPONSIBLES_API_IT_DATABASE_URL debe ser localhost/clock_it*.");
    }
    process.env.DATABASE_URL = url;
    process.env.RATE_LIMIT_MAX = "100000";
    delete (globalThis as { prisma?: unknown }).prisma;
    const [{ createApp }, { env }, { prisma }] = await Promise.all([import("../../app"), import("../../config/env"), import("../../shared/prisma/client")]);
    appPrisma = prisma as unknown as PrismaClient;
    const [connected] = await appPrisma.$queryRawUnsafe<Array<{ db: string }>>("SELECT current_database() AS db");
    if (!connected?.db.startsWith("clock_it")) throw new Error(`La app quedó conectada a ${connected?.db}: se aborta sin escribir.`);
    db = new PrismaClient({ datasourceUrl: url });
    secret = env.JWT_ACCESS_SECRET;
    server = createApp().listen(0);
    await new Promise<void>((resolve) => server.once("listening", () => resolve()));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}${env.API_PREFIX}`;
  });

  beforeEach(async () => {
    const tables = await db.$queryRawUnsafe<Array<{ name: string }>>(`SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`);
    await db.$executeRawUnsafe(`TRUNCATE TABLE ${tables.map((table) => `"${table.name}"`).join(", ")}`);
    const user = async (name: string, role: RoleName): Promise<AppUser> => db.user.create({ data: { name, email: `${name}@hcr.local`, passwordHash: "x", role }, select: { id: true, email: true, role: true } });
    [rrhh, n2, n3] = [await user("rrhh", "NIVEL_1_RRHH"), await user("n2", "NIVEL_2_SUPERVISION"), await user("n3", "NIVEL_3_CARGA_HORARIA")];
    await db.userSupervisionAssignment.create({ data: { supervisorUserId: n2.id, supervisedUserId: n3.id } });
    base = (await db.hourConcept.create({ data: { code: "BASE", name: "Horas normales", kind: "NORMAL", systemRole: "NORMAL_BASE" } })).id;
    within = (await db.hourConcept.create({ data: { code: "W", name: "Dentro", kind: "OTRO", loadMode: "BOTH", workTreatment: "WITHIN_BASE" } })).id;
    additive = (await db.hourConcept.create({ data: { code: "A", name: "Adicional", kind: "OTRO", loadMode: "MANUAL", workTreatment: "ADDITIVE_TO_WORKED_TOTAL" } })).id;
    automatic = (await db.hourConcept.create({ data: { code: "AU", name: "Automático", kind: "OTRO", loadMode: "AUTOMATIC", workTreatment: "WITHIN_BASE" } })).id;
    for (const [index, legajo] of ["E1", "E2", "E3"].entries()) {
      e[legajo] = (await db.employee.create({ data: { legajo, dni: `99${index}`, firstName: "Prueba", lastName: legajo } })).id;
    }
    // E1 y E2 habilitados en los dos conceptos; E3 en ninguno. Nadie tiene alcance habitual.
    await db.employeeHourConcept.createMany({ data: ["E1", "E2"].flatMap((legajo) => [within, additive].map((hourConceptId) => ({ employeeId: e[legajo]!, hourConceptId }))) });
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server ? server.close(() => resolve()) : resolve());
    await appPrisma?.$disconnect();
    await db?.$disconnect();
    delete (globalThis as { prisma?: unknown }).prisma;
  });

  it("sólo Nivel 1 administra; Nivel 2, 3 y sin sesión reciben rechazo y no se escribe nada", async () => {
    for (const actor of [n2, n3]) {
      expect((await api(actor, "GET", path(within))).status).toBe(403);
      expect((await api(actor, "PUT", path(within, actor), { coversAllEmployees: true, expectedUpdatedAt: null })).status).toBe(403);
      expect((await api(actor, "DELETE", path(within, actor))).status).toBe(403);
    }
    expect((await fetch(`${baseUrl}${path(within)}`)).status).toBe(401);
    expect(await db.hourConceptResponsible.count()).toBe(0);
  });

  it("alta, modificación y revocación rigen de inmediato y quedan auditadas", async () => {
    expect((await save(within, n2, [e.E1!])).status).toBe(200);
    expect((await save(additive, n2, "ALL")).status).toBe(200);
    expect(await conceptsOf(n2)).toEqual([within, additive].sort());
    expect(await employeesOf(n2, within)).toEqual(["E1"]);
    expect(await employeesOf(n2, additive)).toEqual(["E1", "E2"]);

    const current = await view(within, n2);
    expect((await save(within, n2, [e.E2!], current!.updatedAt)).status).toBe(200);
    expect(await employeesOf(n2, within)).toEqual(["E2"]);

    expect((await api(rrhh, "DELETE", path(within, n2))).status).toBe(200);
    expect(await employeesOf(n2, within)).toEqual([]);
    expect(await conceptsOf(n2)).toEqual([additive]);
    expect((await api(rrhh, "DELETE", path(within, n2))).status).toBe(404);

    const rows = await audits();
    expect(rows.map((row) => row.action)).toEqual(["CREATE", "CREATE", "UPDATE", "DELETE"]);
    expect(rows.every((row) => row.userId === rrhh.id)).toBe(true);
    expect(rows[2]!.description).toBe("Responsable de carga de Dentro, n2 (n2@hcr.local): se agregó a E2, Prueba · Legajo E2; se quitó a E1, Prueba · Legajo E1.");
  });

  it("es personal: no se hereda en ningún sentido entre Nivel 2 y Nivel 3", async () => {
    await save(within, n2, "ALL");
    expect(await employeesOf(n3, within)).toEqual([]);
    await save(additive, n3, "ALL");
    expect(await employeesOf(n2, additive)).toEqual([]);
  });

  it("no amplía el alcance general: legajos, grilla, opciones, horas y carga habitual siguen cerrados", async () => {
    await save(within, n2, "ALL");
    await save(within, n3, "ALL");
    for (const actor of [n2, n3]) {
      expect((await api(actor, "GET", "/employees/options?take=50")).json!.data).toEqual([]);
      expect((await api(actor, "GET", `/employees/${e.E1}/time-grid?period=2026-12`)).status).toBe(404);
      expect((await api(actor, "GET", "/time-entries/period-employees?period=2026-12")).json!.data).toEqual([]);
      expect((await api(actor, "GET", `/hour-concepts/${within}/employees`)).json!.data).toEqual([]);
      expect((await api(actor, "PUT", `/employees/${e.E1}/hour-concept-breakdowns/manual`, { date: "2026-12-01", hourConceptId: within, minutes: 60 })).status).toBe(404);
      expect((await api(actor, "POST", "/time-entries", { employeeId: e.E1, hourConceptId: base, date: "2026-12-01", hours: 8 })).status).toBe(403);
    }
    expect((await api(n2, "GET", `/employees/${e.E1}`)).status).toBe(404);
    expect(await db.hourConceptBreakdown.count()).toBe(0);
  });

  it("rechaza conceptos, usuarios y empleados no válidos", async () => {
    for (const concept of [base, automatic]) expect((await save(concept, n2, "ALL")).json!.error!.code).toBe("HOUR_CONCEPT_RESPONSIBLE_NOT_ALLOWED");
    expect((await save(within, rrhh, "ALL")).json!.error!.code).toBe("HOUR_CONCEPT_RESPONSIBLE_ROLE_NOT_ALLOWED");
    expect((await save(within, n2, [e.E1!, e.E3!])).json!.error!.code).toBe("HOUR_CONCEPT_NOT_ENABLED");
    expect((await save(within, n2, [])).status).toBe(400);
    await db.user.update({ where: { id: n2.id }, data: { status: "INACTIVO" } });
    expect((await save(within, n2, "ALL")).json!.error!.code).toBe("HOUR_CONCEPT_RESPONSIBLE_USER_INACTIVE");
    expect(await db.hourConceptResponsible.count()).toBe(0);
    expect(await audits()).toEqual([]);
  });

  it("el permiso cae al instante por concepto, modo, usuario, rol, legajo o habilitación, aunque la sesión sea vieja", async () => {
    await save(within, n2, "ALL");
    const open = () => employeesOf(n2, within);
    const cases: Array<[() => Promise<unknown>, () => Promise<unknown>]> = [
      [() => db.hourConcept.update({ where: { id: within }, data: { status: "INACTIVO" } }), () => db.hourConcept.update({ where: { id: within }, data: { status: "ACTIVO" } })],
      [() => db.hourConcept.update({ where: { id: within }, data: { loadMode: "AUTOMATIC" } }), () => db.hourConcept.update({ where: { id: within }, data: { loadMode: "BOTH" } })],
      [() => db.user.update({ where: { id: n2.id }, data: { status: "INACTIVO" } }), () => db.user.update({ where: { id: n2.id }, data: { status: "ACTIVO" } })],
      [() => db.user.update({ where: { id: n2.id }, data: { role: "NIVEL_1_RRHH" } }), () => db.user.update({ where: { id: n2.id }, data: { role: "NIVEL_2_SUPERVISION" } })],
    ];
    for (const [close, reopen] of cases) {
      await close();
      expect(await open()).toEqual([]);
      await reopen();
      expect(await open()).toEqual(["E1", "E2"]);
    }
    await db.employee.update({ where: { id: e.E1 }, data: { status: "INACTIVO" } });
    expect(await open()).toEqual(["E2"]);
    // «Todos» incluye habilitaciones futuras y excluye las quitadas.
    await api(rrhh, "POST", `/hour-concepts/${within}/employees`, { employeeIds: [e.E3] });
    await api(rrhh, "DELETE", `/hour-concepts/${within}/employees/${e.E2}`);
    expect(await open()).toEqual(["E3"]);
  });

  it("editar las habilitaciones del legajo conserva lo válido y limpia sólo lo quitado, sin revivirlo", async () => {
    await save(within, n2, [e.E1!, e.E2!]);
    await save(additive, n2, [e.E1!]);
    const createdAt = (await db.hourConceptResponsibleEmployee.findFirstOrThrow({ where: { employeeId: e.E1, responsible: { hourConceptId: within } } })).createdAt;

    expect((await api(rrhh, "PUT", `/employees/${e.E1}/hour-concepts`, { hourConceptIds: [within, additive] })).status).toBe(200);
    expect(await db.hourConceptResponsibleEmployee.count()).toBe(3);

    expect((await api(rrhh, "PUT", `/employees/${e.E1}/hour-concepts`, { hourConceptIds: [within] })).status).toBe(200);
    expect(await employeesOf(n2, additive)).toEqual([]);
    expect(await employeesOf(n2, within)).toEqual(["E1", "E2"]);
    expect((await db.hourConceptResponsibleEmployee.findFirstOrThrow({ where: { employeeId: e.E1 } })).createdAt).toEqual(createdAt);

    await api(rrhh, "PUT", `/employees/${e.E1}/hour-concepts`, { hourConceptIds: [within, additive] });
    expect(await employeesOf(n2, additive)).toEqual([]);

    await api(rrhh, "DELETE", `/hour-concepts/${within}/employees/${e.E2}`);
    await api(rrhh, "POST", `/hour-concepts/${within}/employees`, { employeeIds: [e.E2] });
    expect(await employeesOf(n2, within)).toEqual(["E1"]);
    expect((await audits()).slice(2).map((row) => row.description)).toEqual([
      "Responsable de carga de Adicional, n2 (n2@hcr.local): se quitó a E1, Prueba · Legajo E1 porque ya no tiene el concepto habilitado.",
      "Responsable de carga de Dentro, n2 (n2@hcr.local): se quitó a E2, Prueba · Legajo E2 porque ya no tiene el concepto habilitado.",
    ]);
  });

  it.each(["el concepto", "el legajo"])("deshabilitar desde %s y rehabilitar deja obsoleta la edición abierta: no devuelve el permiso", async (from) => {
    const opened = (await save(additive, n2, [e.E1!, e.E2!])).json!.data as View;
    if (from === "el concepto") {
      expect((await api(rrhh, "DELETE", `/hour-concepts/${additive}/employees/${e.E1}`)).status).toBe(200);
      await api(rrhh, "POST", `/hour-concepts/${additive}/employees`, { employeeIds: [e.E1] });
    } else {
      await api(rrhh, "PUT", `/employees/${e.E1}/hour-concepts`, { hourConceptIds: [within] });
      await api(rrhh, "PUT", `/employees/${e.E1}/hour-concepts`, { hourConceptIds: [within, additive] });
    }
    expect(await db.employeeHourConcept.count({ where: { employeeId: e.E1, hourConceptId: additive } })).toBe(1);

    const stale = await save(additive, n2, [e.E1!, e.E2!], opened.updatedAt);
    expect([stale.status, stale.json!.error?.code]).toEqual([409, "HOUR_CONCEPT_RESPONSIBLE_STALE"]);
    expect(await employeesOf(n2, additive)).toEqual(["E2"]);
    // Con la versión vigente, volver a asignarlo es una decisión explícita.
    expect((await save(additive, n2, [e.E1!, e.E2!], (await view(additive, n2))!.updatedAt)).status).toBe(200);
    expect(await employeesOf(n2, additive)).toEqual(["E1", "E2"]);
  });

  describe("listado y candidatos paginados", () => {
    type Page<T> = { data: T[]; meta: { total: number; page: number; pageSize: number; hasMore: boolean } };
    const get = async <T>(suffix: string, user = rrhh) => (await api(user, "GET", `/hour-concepts/${within}/${suffix}`)).json as unknown as Page<T>;
    const users = (prefix: string, count: number, data: { role?: RoleName; status?: "ACTIVO" | "INACTIVO" } = {}) => db.user.createManyAndReturn({
      data: Array.from({ length: count }, (_, index) => ({ name: `${prefix} ${String(index).padStart(2, "0")}`, email: `${prefix}${index}@hcr.local`.toLowerCase(), passwordHash: "x", role: "NIVEL_3_CARGA_HORARIA" as RoleName, ...data })),
    });

    it("pagina en la base, resume el alcance y deja los empleados para el detalle, con consultas constantes", async () => {
      const people = await users("Resp", 23);
      await db.hourConceptResponsible.createMany({ data: people.map((person, index) => ({ hourConceptId: within, userId: person.id, coversAllEmployees: index === 0 })) });
      const rows = await db.hourConceptResponsible.findMany({ where: { coversAllEmployees: false } });
      await db.hourConceptResponsibleEmployee.createMany({ data: rows.flatMap((row) => [e.E1!, e.E2!].map((employeeId) => ({ responsibleId: row.id, employeeId }))) });

      const first = await get<Record<string, unknown>>("responsibles?take=10");
      expect(first.meta).toEqual({ total: 23, page: 1, pageSize: 10, hasMore: true });
      expect(first.data[0]).toEqual({ user: { id: people[0]!.id, name: "Resp 00", email: "resp0@hcr.local", role: "NIVEL_3_CARGA_HORARIA", status: "ACTIVO" }, coversAllEmployees: true, employeeCount: 0, updatedAt: expect.any(String) });
      expect(first.data[1]).toMatchObject({ coversAllEmployees: false, employeeCount: 2 });
      const last = await get<{ user: { name: string } }>("responsibles?take=10&page=3");
      expect([last.data.map((item) => item.user.name), last.meta.hasMore]).toEqual([["Resp 20", "Resp 21", "Resp 22"], false]);
      expect((await view(within, { ...people[1]!, role: "NIVEL_3_CARGA_HORARIA" }))!.employees.map((item) => item.id).sort()).toEqual([e.E1, e.E2].sort());

      // Mismas consultas con 1 o 20 filas: sin N+1 y sin leer empleados.
      const calls = async (take: number) => {
        const spies = [vi.spyOn(appPrisma.hourConceptResponsible, "findMany"), vi.spyOn(appPrisma.hourConceptResponsible, "count"), vi.spyOn(appPrisma.user, "findMany"), vi.spyOn(appPrisma.hourConceptResponsibleEmployee, "findMany")];
        await get(`responsibles?take=${take}`);
        const counts = spies.map((spy) => spy.mock.calls.length);
        spies.forEach((spy) => spy.mockRestore());
        return counts;
      };
      expect([await calls(1), await calls(20)]).toEqual([[1, 1, 0, 0], [1, 1, 0, 0]]);
      expect((await api(rrhh, "GET", `${path(within)}?take=51`)).status).toBe(400);
    });

    it("candidatos: sólo Nivel 2 y 3 activos sin asignar, con búsqueda y página resueltas en el servidor", async () => {
      await users("Inactivo", 2, { status: "INACTIVO" });
      await users("Jefatura", 2, { role: "NIVEL_1_RRHH" });
      await users("Carga", 12);
      await save(within, n2, "ALL");
      await save(additive, n3, "ALL");
      type Candidate = { id: string; name: string };
      const all = await get<Candidate>("responsible-candidates?take=10");
      expect(all.meta).toEqual({ total: 13, page: 1, pageSize: 10, hasMore: true });
      expect(Object.keys(all.data[0]!).sort()).toEqual(["email", "id", "name", "role"]);
      const names = [...all.data, ...(await get<Candidate>("responsible-candidates?take=10&page=2")).data].map((item) => item.name);
      // n3 es responsable de OTRO concepto: sigue disponible para éste.
      expect(names).toEqual([...Array.from({ length: 12 }, (_, index) => `Carga ${String(index).padStart(2, "0")}`), "n3"]);
      expect((await get<Candidate>("responsible-candidates?search=07%20carga")).data.map((item) => item.name)).toEqual(["Carga 07"]);
      expect((await get<Candidate>("responsible-candidates?search=n2@hcr")).meta.total).toBe(0);
    });

    it("sólo Nivel 1 puede consultar listado, detalle y candidatos", async () => {
      await save(within, n2, "ALL");
      for (const user of [n2, n3]) for (const suffix of ["responsibles", `responsibles/${n2.id}`, "responsible-candidates"]) {
        expect((await api(user, "GET", `/hour-concepts/${within}/${suffix}`)).status).toBe(403);
      }
      expect((await api(rrhh, "GET", path(within, n3))).status).toBe(404);
    });
  });

  it("cambiar a Nivel 1 revoca y audita; entre Nivel 2 y 3 conserva", async () => {
    await save(within, n3, "ALL");
    expect((await api(rrhh, "PATCH", `/users/${n3.id}`, { role: "NIVEL_2_SUPERVISION" })).status).toBe(200);
    expect(await db.hourConceptResponsible.count()).toBe(1);
    expect((await api(rrhh, "PATCH", `/users/${n3.id}`, { role: "NIVEL_1_RRHH" })).status).toBe(200);
    expect(await db.hourConceptResponsible.count()).toBe(0);
    expect((await audits()).at(-1)).toMatchObject({ action: "DELETE", userId: rrhh.id });
  });

  it("eliminar el concepto borra sus responsables y no toca los de otro", async () => {
    await save(within, n2, [e.E1!]);
    await save(additive, n2, "ALL");
    const preview = (await api(rrhh, "GET", `/hour-concepts/${within}/deletion-preview`)).json!.data as { token: string; confirmationText: string; groups: Array<{ key: string; count: number }> };
    expect(preview.groups).toContainEqual(expect.objectContaining({ key: "hourConcept.responsibles", count: 1 }));
    expect((await api(rrhh, "POST", `/hour-concepts/${within}/deletion`, { token: preview.token, confirmationText: preview.confirmationText })).status).toBe(200);
    expect(await conceptsOf(n2)).toEqual([additive]);
    expect((await api(rrhh, "DELETE", `/hour-concepts/${additive}`)).json!.data).toMatchObject({ deletedResponsibles: 1 });
    expect(await db.hourConceptResponsible.count()).toBe(0);
  });

  // Espera determinística: `count` transacciones de esta base frenadas por un lock.
  const waiting = async (count: number) => {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const [row] = await db.$queryRaw<Array<{ n: number }>>`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
      if (row!.n >= count) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error(`No se llegó a ${count} transacciones en espera.`);
  };

  describe("carga de horas del responsable", () => {
    const DATE = "2026-12-03";
    const day = new Date(`${DATE}T00:00:00.000Z`);
    type Item = { employee: Record<string, string>; periodClosed: boolean; totalMinutes: number } & Record<"minutesByDay" | "manualMinutesByDay" | "automaticMinutesByDay" | "accumulatedMinutesByDay", Record<string, number>> & { editRevisionByDay: Record<string, string> };
    const gridPath = (concept: string, query = "") => `/assigned-hour-concepts/${concept}/grid?period=2026-12${query}`;
    const hoursPath = (concept: string, employee: string) => `/assigned-hour-concepts/${concept}/employees/${employee}/hours`;
    const items = async (user: AppUser, concept: string, query = "") => ((await api(user, "GET", gridPath(concept, query))).json!.data as { items: Item[] }).items;
    const item = async (user: AppUser, concept: string, legajo: string) => (await items(user, concept)).find((row) => row.employee.legajo === legajo)!;
    const revision = async (user: AppUser, concept: string, legajo: string) => (await item(user, concept, legajo)).editRevisionByDay["3"]!;
    const load = async (user: AppUser, concept: string, legajo: string, minutes: number, expectedRevision?: string) =>
      api(user, "PUT", hoursPath(concept, e[legajo]!), { date: DATE, minutes, expectedRevision: expectedRevision ?? await revision(user, concept, legajo) });
    const baseHours = (legajo: string, minutes: number) => db.timeEntry.create({ data: { employeeId: e[legajo]!, hourConceptId: base, date: day, period: "2026-12", day: 3, hours: minutes / 60, totalMinutes: minutes } });
    const automaticRow = (legajo: string, minutes: number, workShiftId?: string) =>
      db.hourConceptBreakdown.create({ data: { employeeId: e[legajo]!, hourConceptId: within, date: day, period: "2026-12", day: 3, minutes, source: "AUTOMATIC", workShiftId } });
    const habitualRow = async (legajo: string, concept: string) =>
      ((await api(rrhh, "GET", `/employees/${e[legajo]}/time-grid?period=2026-12`)).json!.data as { rows: Array<{ concept: { id: string } } & Omit<Item, "employee">> }).rows.find((row) => row.concept.id === concept)!;

    it("lista y grilla: sólo lo asignado, con una lista cerrada de campos", async () => {
      await save(within, n2, [e.E1!]);
      await baseHours("E1", 480);
      expect((await api(n2, "GET", "/assigned-hour-concepts")).json!.data).toEqual([{ id: within, name: "Dentro", loadMode: "BOTH", workTreatment: "WITHIN_BASE" }]);
      expect((await api(n3, "GET", "/assigned-hour-concepts")).json!.data).toEqual([]);
      expect((await api(rrhh, "GET", "/assigned-hour-concepts")).status).toBe(403);
      expect((await fetch(`${baseUrl}/assigned-hour-concepts`)).status).toBe(401);

      const response = await api(n2, "GET", gridPath(within));
      const data = response.json!.data as { items: Item[] };
      expect(Object.keys(data).sort()).toEqual(["concept", "items", "period"]);
      expect(data.items).toHaveLength(1);
      expect(Object.keys(data.items[0]!).sort()).toEqual(["accumulatedMinutesByDay", "automaticMinutesByDay", "editRevisionByDay", "employee", "manualMinutesByDay", "minutesByDay", "periodClosed", "totalMinutes"]);
      expect(data.items[0]!.employee).toEqual({ id: e.E1, legajo: "E1", firstName: "Prueba", lastName: "E1" });
      expect(JSON.stringify(response.json)).not.toMatch(/:480[,}]|Horas normales|Adicional/);
    });

    it("busca por legajo y nombre, nunca por DNI, y pagina", async () => {
      await save(within, n2, "ALL");
      expect((await items(n2, within, "&search=prueba%20E2")).map((row) => row.employee.legajo)).toEqual(["E2"]);
      expect(await items(n2, within, "&search=990")).toEqual([]);
      const second = (await api(n2, "GET", gridPath(within, "&take=1&page=2"))).json as unknown as { data: { items: Item[] }; meta: unknown };
      expect(second.data.items.map((row) => row.employee.legajo)).toEqual(["E2"]);
      expect(second.meta).toEqual({ total: 2, page: 2, pageSize: 1, hasMore: false });
    });

    it("concepto ajeno, empleado ajeno e inexistentes responden exactamente lo mismo", async () => {
      await save(within, n2, [e.E1!]);
      const ghost = "00000000-0000-4000-8000-000000000000";
      const revisionE1 = await revision(n2, within, "E1");
      const responses = [
        await api(n2, "GET", gridPath(additive)),
        await api(n2, "GET", gridPath(ghost)),
        await api(n2, "PUT", hoursPath(additive, e.E1!), { date: DATE, minutes: 60, expectedRevision: revisionE1 }),
        await api(n2, "PUT", hoursPath(within, e.E2!), { date: DATE, minutes: 60, expectedRevision: revisionE1 }),
        await api(n2, "PUT", hoursPath(within, ghost), { date: DATE, minutes: 60, expectedRevision: revisionE1 }),
        await api(n2, "PUT", hoursPath(base, e.E1!), { date: DATE, minutes: 60, expectedRevision: revisionE1 }),
        await api(n2, "POST", `${hoursPath(within, e.E2!)}/revoke`, { date: DATE, expectedRevision: revisionE1 }),
        await api(n3, "PUT", hoursPath(within, e.E1!), { date: DATE, minutes: 60, expectedRevision: revisionE1 }),
      ];
      for (const response of responses) {
        expect(response.status).toBe(404);
        expect(response.json!.error).toEqual(responses[0]!.json!.error);
      }
      expect(await db.hourConceptBreakdown.count()).toBe(0);
    });

    it("carga, corrige, registra cero y restaura, con auditoría que indica el permiso usado", async () => {
      await save(additive, n3, "ALL");
      expect((await load(n3, additive, "E1", 90)).json!.data).toEqual({ saved: true });
      expect((await item(n3, additive, "E1")).minutesByDay).toEqual({ 3: 90 });
      expect((await load(n3, additive, "E1", 120)).status).toBe(200);
      expect((await load(n3, additive, "E1", 0)).status).toBe(200);
      expect((await item(n3, additive, "E1")).manualMinutesByDay).toEqual({ 3: 0 });
      expect(await db.hourConceptBreakdown.count()).toBe(1);
      const revoke = await api(n3, "POST", `${hoursPath(additive, e.E1!)}/revoke`, { date: DATE, expectedRevision: await revision(n3, additive, "E1") });
      expect(revoke.json!.data).toEqual({ revoked: true });
      expect(await db.hourConceptBreakdown.count()).toBe(0);
      const rows = await db.auditLog.findMany({ where: { entity: "HourConceptBreakdown" }, orderBy: { createdAt: "asc" } });
      expect(rows.map((row) => row.action)).toEqual(["CREATE", "UPDATE", "UPDATE", "DELETE"]);
      expect(rows.every((row) => row.userId === n3.id && row.description!.endsWith("Lo hizo como responsable de carga del concepto."))).toBe(true);
    });

    it("exige la revisión vigente y rechaza campos ajenos", async () => {
      await save(additive, n2, "ALL");
      const seen = await revision(n2, additive, "E1");
      expect((await api(n2, "PUT", hoursPath(additive, e.E1!), { date: DATE, minutes: 60 })).status).toBe(400);
      expect((await api(n2, "PUT", hoursPath(additive, e.E1!), { date: DATE, minutes: 60, expectedRevision: seen, hourConceptId: within })).status).toBe(400);
      expect((await load(n2, additive, "E1", 60, seen)).status).toBe(200);
      expect((await load(n2, additive, "E1", 90, seen)).json!.error!.code).toBe("MANUAL_BREAKDOWN_STALE");
      expect((await api(n2, "POST", `${hoursPath(additive, e.E1!)}/revoke`, { date: DATE, expectedRevision: seen })).json!.error!.code).toBe("MANUAL_BREAKDOWN_STALE");
      expect((await item(n2, additive, "E1")).minutesByDay).toEqual({ 3: 60 });
    });

    it("los rechazos contables son iguales entre sí, sin cifras; la carga habitual conserva los suyos", async () => {
      await save(within, n2, "ALL");
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        const missing = await load(n2, within, "E1", 60);
        await baseHours("E1", 480);
        const exceeded = await load(n2, within, "E1", 481);
        expect([missing.status, exceeded.status]).toEqual([409, 409]);
        expect(missing.json).toEqual(exceeded.json);
        expect(missing.json!.error).toEqual({ code: "ASSIGNED_HOURS_NOT_ALLOWED", message: "No se puede guardar esa cantidad de horas para este día. Verificala o consultá con RRHH." });
        const logged = warn.mock.calls.map((call) => String(call[0])).filter((line) => line.includes("ASSIGNED_HOURS_REJECTED"));
        expect(logged).toHaveLength(2);
        expect(Object.keys(JSON.parse(logged[0]!)).sort()).toEqual(["employeeId", "event", "hourConceptId", "level", "userId"]);
      } finally {
        warn.mockRestore();
      }
      expect((await load(n2, within, "E1", 480)).status).toBe(200);
      const habitual = await api(rrhh, "PUT", `/employees/${e.E1}/hour-concept-breakdowns/manual`, { date: DATE, hourConceptId: within, minutes: 481 });
      expect(habitual.json!.error).toMatchObject({ code: "WITHIN_BASE_EXCEEDS_BASE_HOURS", message: expect.stringContaining("8 h") });
    });

    it("período cerrado: la grilla lo avisa y no se guarda ni se restaura", async () => {
      await save(additive, n2, "ALL");
      await load(n2, additive, "E1", 60);
      const seen = await revision(n2, additive, "E1");
      await db.monthlyTimeClosure.create({ data: { employeeId: e.E1!, period: "2026-12", status: "CERRADO" } });
      expect((await items(n2, additive)).map((row) => row.periodClosed)).toEqual([true, false]);
      for (const response of [await load(n2, additive, "E1", 90, seen), await api(n2, "POST", `${hoursPath(additive, e.E1!)}/revoke`, { date: DATE, expectedRevision: seen })]) {
        expect(response.json!.error).toEqual({ code: "PERIOD_CLOSED", message: "El período está cerrado. Para modificarlo, consultá con RRHH." });
      }
    });

    it("las revisiones no permiten comparar celdas ni sirven para otro destino", async () => {
      await save(within, n2, "ALL");
      await save(additive, n2, "ALL");
      // Una jornada sólo el día 3: la revisión habitual de ese día difiere de la de los demás.
      const worked = await db.workShift.create({ data: { employeeId: e.E1!, source: "KIOSK", startAt: new Date("2026-12-03T11:00:00Z"), endAt: new Date("2026-12-03T15:00:00Z") } });
      await db.timeSegment.create({ data: { workShiftId: worked.id, employeeId: e.E1!, date: day, fromDateTime: worked.startAt, toDateTime: worked.endAt!, minutes: 240, hourConceptId: base, hourConceptName: "Horas normales" } });
      // Jornada ya calculada y con horas base: el guardado válido no queda bloqueado por otra causa.
      await automaticRow("E1", 100, worked.id);
      await baseHours("E1", 480);
      const habitual = (await habitualRow("E1", within)).editRevisionByDay;
      expect([habitual["3"] === habitual["4"], habitual["4"] === habitual["5"]]).toEqual([false, true]);

      const rows = await items(n2, within);
      const mine = rows.flatMap((row) => Object.values(row.editRevisionByDay));
      expect(mine).toHaveLength(62);
      expect(new Set(mine).size).toBe(62);
      expect(mine.filter((value) => Object.values(habitual).includes(value))).toEqual([]);
      expect(mine.every((value) => /^[a-f0-9]{64}$/.test(value))).toBe(true);
      expect(await items(n2, within)).toEqual(rows);

      // Revisiones vigentes de otras celdas, de otro concepto y de la grilla habitual.
      const foreignNow = async () => {
        const current = await items(n2, within);
        const of = (legajo: string) => current.find((row) => row.employee.legajo === legajo)!.editRevisionByDay;
        return { own: of("E1")["3"]!, foreign: [of("E1")["4"]!, of("E2")["3"]!, await revision(n2, additive, "E1"), (await habitualRow("E1", within)).editRevisionByDay["3"]!] };
      };
      const before = await foreignNow();
      for (const foreign of before.foreign) expect((await load(n2, within, "E1", 60, foreign)).json!.error!.code).toBe("MANUAL_BREAKDOWN_STALE");
      // La carga habitual no acepta la revisión del canal asignado.
      expect((await api(rrhh, "PUT", `/employees/${e.E1}/hour-concept-breakdowns/manual`, { date: DATE, hourConceptId: within, minutes: 60, expectedRevision: before.own })).json!.error!.code).toBe("MANUAL_BREAKDOWN_STALE");
      expect(await db.hourConceptBreakdown.count({ where: { source: "MANUAL" } })).toBe(0);
      expect((await load(n2, within, "E1", 60, before.own)).status).toBe(200);
      expect((await load(n2, within, "E1", 90, before.own)).json!.error!.code).toBe("MANUAL_BREAKDOWN_STALE");

      const after = await foreignNow();
      expect(after.own).not.toBe(before.own);
      for (const foreign of after.foreign) {
        expect((await api(n2, "POST", `${hoursPath(within, e.E1!)}/revoke`, { date: DATE, expectedRevision: foreign })).json!.error!.code).toBe("MANUAL_BREAKDOWN_STALE");
      }
      expect((await item(n2, within, "E1")).manualMinutesByDay).toEqual({ 3: 60 });
      expect((await api(n2, "POST", `${hoursPath(within, e.E1!)}/revoke`, { date: DATE, expectedRevision: after.own })).json!.data).toEqual({ revoked: true });
    });

    it("muestra y versiona lo mismo que la grilla habitual, y se corrige indistintamente desde las dos", async () => {
      await save(within, n2, "ALL");
      await baseHours("E1", 480);
      const shift = async (from: string, to: string | null) => db.workShift.create({ data: { employeeId: e.E1!, source: "KIOSK", startAt: new Date(from), endAt: to ? new Date(to) : null } });
      const segment = (row: { id: string; startAt: Date; endAt: Date | null }, minutes: number) =>
        db.timeSegment.create({ data: { workShiftId: row.id, employeeId: e.E1!, date: day, fromDateTime: row.startAt, toDateTime: row.endAt!, minutes, hourConceptId: base, hourConceptName: "Horas normales" } });
      const first = await shift("2026-12-03T11:00:00Z", "2026-12-03T15:00:00Z");
      await segment(first, 240);
      await automaticRow("E1", 100, first.id);
      await shift("2026-12-02T22:00:00Z", null);
      const same = async () => {
        const [mine, habitual] = [await item(n2, within, "E1"), await habitualRow("E1", within)];
        for (const key of ["minutesByDay", "manualMinutesByDay", "automaticMinutesByDay", "accumulatedMinutesByDay", "totalMinutes"] as const) expect(mine[key]).toEqual(habitual[key]);
        // Misma vigencia, pero una revisión propia del canal: nunca la habitual.
        expect(Object.values(mine.editRevisionByDay)).not.toContain(habitual.editRevisionByDay["3"]);
        return mine;
      };
      expect((await same()).minutesByDay).toEqual({ 3: 100 });
      expect((await load(n2, within, "E1", 150)).status).toBe(200);
      const late = await shift("2026-12-03T18:00:00Z", "2026-12-03T19:00:00Z");
      await segment(late, 60);
      await automaticRow("E1", 30, late.id);
      expect(await same()).toMatchObject({ minutesByDay: { 3: 180 }, automaticMinutesByDay: { 3: 130 }, accumulatedMinutesByDay: { 3: 30 } });

      const habitualSave = await api(rrhh, "PUT", `/employees/${e.E1}/hour-concept-breakdowns/manual`, { date: DATE, hourConceptId: within, minutes: 200, expectedRevision: (await habitualRow("E1", within)).editRevisionByDay["3"] });
      expect(habitualSave.status).toBe(200);
      expect((await same()).minutesByDay).toEqual({ 3: 200 });
      expect(await db.hourConceptBreakdown.count({ where: { source: "MANUAL" } })).toBe(1);
      expect((await api(n2, "POST", `${hoursPath(within, e.E1!)}/revoke`, { date: DATE, expectedRevision: await revision(n2, within, "E1") })).status).toBe(200);
      expect((await same()).minutesByDay).toEqual({ 3: 130 });
    });

    it("un franco que excluye horas no se delata en la evidencia, y se puede cargar igual", async () => {
      await save(within, n2, "ALL");
      await baseHours("E1", 480);
      const shift = await db.workShift.create({ data: { employeeId: e.E1!, source: "KIOSK", startAt: new Date("2026-12-03T11:00:00Z"), endAt: new Date("2026-12-03T15:00:00Z") } });
      await automaticRow("E1", 100, shift.id);
      await db.employeeDayOff.create({ data: { employeeId: e.E1!, date: day, excludesAutomaticHours: true } });
      const habitual = await habitualRow("E1", within);
      expect(habitual.automaticMinutesByDay).toEqual({ 3: 100 });
      expect(habitual.minutesByDay).toEqual({});
      expect(await item(n2, within, "E1")).toMatchObject({ minutesByDay: {}, automaticMinutesByDay: {} });
      expect(Object.values((await item(n2, within, "E1")).editRevisionByDay)).not.toContain(habitual.editRevisionByDay["3"]);
      expect((await load(n2, within, "E1", 60)).status).toBe(200);
    });

    it("la grilla hace la misma cantidad de consultas con 1 o con 40 empleados", async () => {
      await save(additive, n2, "ALL");
      await db.employee.createMany({ data: Array.from({ length: 40 }, (_, index) => ({ legajo: `M${index}`, dni: `88${index}`, firstName: "Masivo", lastName: `M${index}` })) });
      const extra = await db.employee.findMany({ where: { firstName: "Masivo" }, select: { id: true } });
      await db.employeeHourConcept.createMany({ data: extra.map((row) => ({ employeeId: row.id, hourConceptId: additive })) });
      const { assignedHourConceptsRepository } = await import("./assignedHourConcepts.repository");
      const reads = async (take: number) => {
        const spies = [appPrisma.employee, appPrisma.hourConceptBreakdown, appPrisma.employeeDayOff, appPrisma.workShift, appPrisma.timeSegment, appPrisma.monthlyTimeClosure].map((model) => vi.spyOn(model as { findMany: () => unknown }, "findMany"));
        const result = await assignedHourConceptsRepository.findGrid(n2 as Express.AuthUser, additive, { period: "2026-12", page: 1, take, sortOrder: "asc" });
        const calls = spies.map((spy) => spy.mock.calls.length);
        spies.forEach((spy) => spy.mockRestore());
        return { rows: result.employees.length, calls };
      };
      const [one, many] = [await reads(1), await reads(40)];
      expect([one.rows, many.rows]).toEqual([1, 40]);
      expect(many.calls).toEqual(one.calls);
      expect(many.calls).toEqual([1, 1, 1, 1, 1, 1]);
    });

    it("limita la frecuencia de escritura por usuario sin afectar a otro", async () => {
      const { ASSIGNED_HOURS_WRITE_MAX } = await import("./assignedHourConcepts.routes");
      await save(additive, n2, "ALL");
      await save(additive, n3, "ALL");
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        for (let index = 0; index < ASSIGNED_HOURS_WRITE_MAX; index += 1) await api(n2, "PUT", hoursPath(additive, e.E1!), {});
        expect((await load(n2, additive, "E1", 60)).json!.error!.code).toBe("ASSIGNED_HOURS_RATE_LIMITED");
      } finally {
        warn.mockRestore();
      }
      expect((await load(n3, additive, "E1", 60)).status).toBe(200);
    });

    describe("concurrencia", () => {
      // Retiene el día mientras `change` quita el permiso: el guardado ya pasó
      // la primera comprobación y sólo lo puede frenar la de la transacción.
      const duringSave = async (change: () => Promise<unknown>) => {
        const seen = await revision(n2, additive, "E1");
        return whileDayHeld(() => load(n2, additive, "E1", 60, seen), change);
      };
      const whileDayHeld = async (operation: () => ReturnType<typeof api>, change: () => Promise<unknown>) => {
        const pending = await db.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`employee-day:${e.E1}:${DATE}`}, 0))`;
          const saving = operation();
          await waiting(1);
          await change();
          return { saving };
        }, { timeout: 15_000 });
        return pending.saving;
      };

      it("perder el permiso con el guardado en curso lo rechaza: revocación, habilitación, usuario o concepto", async () => {
        const changes: Array<() => Promise<unknown>> = [
          () => api(rrhh, "DELETE", path(additive, n2)),
          () => api(rrhh, "DELETE", `/hour-concepts/${additive}/employees/${e.E1}`),
          () => db.user.update({ where: { id: n2.id }, data: { status: "INACTIVO" } }),
          () => db.hourConcept.update({ where: { id: additive }, data: { status: "INACTIVO" } }),
        ];
        for (const change of changes) {
          await db.hourConceptResponsible.deleteMany();
          await save(additive, n2, "ALL");
          const result = await duringSave(change);
          expect(result.status).toBe(404);
          expect(result.json!.error!.code).toBe("ASSIGNED_HOURS_NOT_FOUND");
          await db.employeeHourConcept.createMany({ data: [{ employeeId: e.E1!, hourConceptId: additive }], skipDuplicates: true });
          await db.user.update({ where: { id: n2.id }, data: { status: "ACTIVO" } });
          await db.hourConcept.update({ where: { id: additive }, data: { status: "ACTIVO" } });
        }
        expect(await db.hourConceptBreakdown.count()).toBe(0);
      });

      describe.each(["responsable", "habitual"] as const)("configuración del concepto cambiada durante la operación (%s)", (actor) => {
        const habitual = (suffix: string, method: string, body: object) => api(rrhh, method, `/employees/${e.E1}/hour-concept-breakdowns/manual${suffix}`, { date: DATE, hourConceptId: additive, ...body });
        const operations = {
          guardado: async () => {
            const seen = await revision(n2, additive, "E1");
            return () => actor === "responsable" ? load(n2, additive, "E1", 60, seen) : habitual("", "PUT", { minutes: 60 });
          },
          restauración: async () => {
            const seen = await revision(n2, additive, "E1");
            return () => actor === "responsable" ? api(n2, "POST", `${hoursPath(additive, e.E1!)}/revoke`, { date: DATE, expectedRevision: seen }) : habitual("/revoke", "POST", {});
          },
        };
        const row = (source: "MANUAL" | "AUTOMATIC", minutes: number) =>
          db.hourConceptBreakdown.create({ data: { employeeId: e.E1!, hourConceptId: additive, date: day, period: "2026-12", day: 3, minutes, source, status: "APROBADO" } });
        const snapshot = async () => (await db.hourConceptBreakdown.findMany({ orderBy: { minutes: "asc" } })).map((item) => [item.source, item.minutes]);

        it.each(["guardado", "restauración"] as const)("%s: de adicional a dentro de la jornada valida contra la base vigente", async (kind) => {
          await save(additive, n2, "ALL");
          // Al restaurar vuelven a computar 90 min automáticos, sin horas base que los cubran.
          if (kind === "restauración") await Promise.all([row("MANUAL", 0), row("AUTOMATIC", 90)]);
          const before = await snapshot();
          const result = await whileDayHeld(await operations[kind](), async () => {
            expect((await api(rrhh, "PATCH", `/hour-concepts/${additive}`, { workTreatment: "WITHIN_BASE" })).status).toBe(200);
          });
          expect([result.status, result.json!.error?.code]).toEqual([409, actor === "responsable" ? "ASSIGNED_HOURS_NOT_ALLOWED" : "WITHIN_BASE_REQUIRES_BASE_HOURS"]);
          expect(await snapshot()).toEqual(before);
        });

        it.each(["guardado", "restauración"] as const)("%s: de manual a manual y automático espera el cálculo pendiente", async (kind) => {
          await save(additive, n2, "ALL");
          if (kind === "restauración") await row("MANUAL", 30);
          const [startAt, endAt] = [new Date(`${DATE}T11:00:00.000Z`), new Date(`${DATE}T19:00:00.000Z`)];
          const shift = await db.workShift.create({ data: { employeeId: e.E1!, source: "KIOSK", startAt, endAt } });
          await db.timeSegment.create({ data: { workShiftId: shift.id, employeeId: e.E1!, date: day, fromDateTime: startAt, toDateTime: endAt, minutes: 480, hourConceptId: base, hourConceptName: "Horas normales" } });
          const punch = await db.attendancePunch.create({ data: { employeeId: e.E1!, type: "SALIDA", source: "KIOSK", timestamp: endAt } });
          await db.clockPunchPostProcessJob.create({ data: { attendancePunchId: punch.id, workShiftId: shift.id, employeeId: e.E1!, kind: "EXIT", status: "FAILED", periods: ["2026-12"], payload: {} } });
          const before = await snapshot();
          const result = await whileDayHeld(await operations[kind](), async () => {
            expect((await api(rrhh, "PATCH", `/hour-concepts/${additive}`, { loadMode: "BOTH" })).status).toBe(200);
          });
          expect([result.status, result.json!.error?.code]).toEqual([409, "MANUAL_BREAKDOWN_AUTOMATIC_PENDING"]);
          expect(await snapshot()).toEqual(before);
        });
      });

      it("la carga habitual también se rechaza si el concepto se inactiva o se deshabilita durante el guardado", async () => {
        const saving = () => api(rrhh, "PUT", `/employees/${e.E1}/hour-concept-breakdowns/manual`, { date: DATE, hourConceptId: additive, minutes: 60 });
        const disabled = await whileDayHeld(saving, () => api(rrhh, "DELETE", `/hour-concepts/${additive}/employees/${e.E1}`));
        expect(disabled.json!.error?.code).toBe("HOUR_CONCEPT_NOT_ENABLED");
        await db.employeeHourConcept.create({ data: { employeeId: e.E1!, hourConceptId: additive } });
        const inactive = await whileDayHeld(saving, () => db.hourConcept.update({ where: { id: additive }, data: { status: "INACTIVO" } }));
        expect(inactive.json!.error?.code).toBe("HOUR_CONCEPT_INACTIVE");
        expect(await db.hourConceptBreakdown.count()).toBe(0);
      });

      it("dos responsables sobre la misma celda: gana uno, el otro se entera y hay un solo registro", async () => {
        await save(additive, n2, "ALL");
        await save(additive, n3, "ALL");
        for (let round = 0; round < 12; round += 1) {
          const seen = await revision(n2, additive, "E1");
          const results = await Promise.all([load(n2, additive, "E1", 60 + round, seen), load(n3, additive, "E1", 600 + round, seen)]);
          expect(results.map((result) => result.status).sort()).toEqual([200, 409]);
          expect(results.find((result) => result.status === 409)!.json!.error!.code).toBe("MANUAL_BREAKDOWN_STALE");
          expect(await db.hourConceptBreakdown.count()).toBe(1);
        }
      });

      it("revocar mientras se carga: nunca hay deadlock ni errores internos", async () => {
        for (let round = 0; round < 12; round += 1) {
          await save(additive, n2, "ALL");
          const seen = await revision(n2, additive, "E1");
          const [loaded, revoked] = await Promise.all([load(n2, additive, "E1", 60 + round, seen), api(rrhh, "DELETE", path(additive, n2))]);
          expect([200, 404]).toContain(loaded.status);
          expect(revoked.status).toBe(200);
        }
      });

      // Quien llega primero al concepto termina: la eliminación incluye la carga
      // ya confirmada, y una carga posterior encuentra que no existe.
      it.each([["responsable", false], ["responsable", true], ["habitual", false], ["habitual", true]] as const)("eliminar el concepto mientras se carga (%s, corrección previa: %s): sin deadlock ni estado a medias", async (actor, existing) => {
        for (let round = 0; round < 12; round += 1) {
          const concept = (await db.hourConcept.create({ data: { code: `T${round}`, name: `Temporal ${round}`, kind: "OTRO", loadMode: "MANUAL", workTreatment: "ADDITIVE_TO_WORKED_TOTAL", employees: { create: { employeeId: e.E1! } } } })).id;
          await save(concept, n2, "ALL");
          if (existing) expect((await load(n2, concept, "E1", 30)).status).toBe(200);
          const seen = await revision(n2, concept, "E1");
          const loading = actor === "responsable"
            ? load(n2, concept, "E1", 60, seen)
            : api(rrhh, "PUT", `/employees/${e.E1}/hour-concept-breakdowns/manual`, { date: DATE, hourConceptId: concept, minutes: 60 });
          const [loaded, removed] = await Promise.all([loading, api(rrhh, "DELETE", `/hour-concepts/${concept}`)]);
          const left = { concept: await db.hourConcept.count({ where: { id: concept } }), hours: await db.hourConceptBreakdown.count({ where: { hourConceptId: concept } }), responsibles: await db.hourConceptResponsible.count({ where: { hourConceptId: concept } }) };
          // La carga habitual puede leer el concepto justo antes y la habilitación justo después de la eliminación.
          if (loaded.status === 409) expect([actor, loaded.json!.error?.code]).toEqual(["habitual", "HOUR_CONCEPT_NOT_ENABLED"]);
          else expect([200, 404]).toContain(loaded.status);
          expect([removed.status, left]).toEqual([200, { concept: 0, hours: 0, responsibles: 0 }]);
        }
      });
    });
  });

  describe("concurrencia", () => {
    const ROUNDS = 12;
    const statuses = (results: Array<{ status: number }>) => results.map((result) => result.status).sort();

    it("altas y ediciones simultáneas: gana una y la otra recibe 409", async () => {
      expect(statuses(await Promise.all([save(within, n2, "ALL"), save(within, n2, [e.E1!])]))).toEqual([200, 409]);
      const { updatedAt, coversAllEmployees } = (await view(within, n2))!;
      const next = coversAllEmployees ? [[e.E1!], [e.E2!]] : [[e.E2!], [e.E1!, e.E2!]];
      expect(statuses(await Promise.all(next.map((ids) => save(within, n2, ids, updatedAt))))).toEqual([200, 409]);
      expect(await db.hourConceptResponsible.count()).toBe(1);
    });

    it("guardar el legajo sin quitar el concepto nunca hace fallar una asignación simultánea", async () => {
      for (let round = 0; round < ROUNDS; round += 1) {
        const [assigned, replaced] = await Promise.all([save(within, n2, [e.E1!]), api(rrhh, "PUT", `/employees/${e.E1}/hour-concepts`, { hourConceptIds: [within, additive] })]);
        expect([assigned.status, replaced.status]).toEqual([200, 200]);
        await api(rrhh, "DELETE", path(within, n2));
      }
    });

    it("quitar la habilitación durante una asignación nunca deja una fila huérfana", async () => {
      for (let round = 0; round < ROUNDS; round += 1) {
        const [assigned, disabled] = await Promise.all([save(within, n2, [e.E1!]), api(rrhh, "DELETE", `/hour-concepts/${within}/employees/${e.E1}`)]);
        expect(disabled.status).toBe(200);
        expect([200, 409]).toContain(assigned.status);
        expect(await db.hourConceptResponsibleEmployee.count()).toBe(0);
        await db.hourConceptResponsible.deleteMany();
        await db.employeeHourConcept.create({ data: { employeeId: e.E1!, hourConceptId: within } });
      }
    });

    it("quitar a un empleado desde la asignación y desde la habilitación a la vez no se traba", async () => {
      for (let round = 0; round < ROUNDS; round += 1) {
        const { updatedAt } = (await save(within, n2, [e.E1!, e.E2!])).json!.data as View;
        const [edited, disabled, other] = await Promise.all([
          save(within, n2, [e.E2!], updatedAt),
          api(rrhh, "DELETE", `/hour-concepts/${within}/employees/${e.E1}`),
          api(rrhh, "PUT", `/employees/${e.E2}/hour-concepts`, { hourConceptIds: [additive] }),
        ]);
        expect([disabled.status, other.status]).toEqual([200, 200]);
        expect([200, 409]).toContain(edited.status);
        expect(await employeesOf(n2, within)).toEqual([]);
        await db.hourConceptResponsible.deleteMany();
        await db.employeeHourConcept.createMany({ data: [e.E1!, e.E2!].map((employeeId) => ({ employeeId, hourConceptId: within })) });
      }
    });

    it("editar el concepto con el tratamiento viejo no revierte el que otra persona acaba de cambiar", async () => {
      const pending = await db.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM "HourConcept" WHERE id = ${additive} FOR UPDATE`;
        const changed = api(rrhh, "PATCH", `/hour-concepts/${additive}`, { workTreatment: "WITHIN_BASE" });
        await waiting(1);
        const renamed = api(rrhh, "PATCH", `/hour-concepts/${additive}`, { name: "Renombrado", workTreatment: "ADDITIVE_TO_WORKED_TOTAL" });
        await waiting(2);
        return { changed, renamed };
      }, { timeout: 15_000 });
      expect([(await pending.changed).status, (await pending.renamed).status]).toEqual([200, 200]);
      expect(await db.hourConcept.findUniqueOrThrow({ where: { id: additive } })).toMatchObject({ name: "Renombrado", workTreatment: "WITHIN_BASE" });
    });

    it("pasar a Nivel 1 durante una asignación nunca deja responsabilidades", async () => {
      for (let round = 0; round < ROUNDS; round += 1) {
        const [assigned, changed] = await Promise.all([save(within, n2, "ALL"), api(rrhh, "PATCH", `/users/${n2.id}`, { role: "NIVEL_1_RRHH" })]);
        expect(changed.status).toBe(200);
        expect([200, 409]).toContain(assigned.status);
        expect(await db.hourConceptResponsible.count()).toBe(0);
        await db.user.update({ where: { id: n2.id }, data: { role: "NIVEL_2_SUPERVISION" } });
      }
    });

    it("eliminar el concepto durante una asignación: sin deadlock ni errores internos", async () => {
      for (let round = 0; round < ROUNDS; round += 1) {
        const concept = (await db.hourConcept.create({ data: { code: `T${round}`, name: `Temporal ${round}`, kind: "OTRO", loadMode: "MANUAL", workTreatment: "ADDITIVE_TO_WORKED_TOTAL", employees: { create: { employeeId: e.E1! } } } })).id;
        const [assigned, removed] = await Promise.all([save(concept, n2, [e.E1!]), api(rrhh, "DELETE", `/hour-concepts/${concept}`)]);
        expect([200, 404]).toContain(assigned.status);
        expect(removed.status).toBe(200);
        expect(await db.hourConceptResponsible.count()).toBe(0);
      }
    });

    it("orden de bloqueo: la asignación y la eliminación del concepto en el peor cruce no se traban", async () => {
      // Con el concepto retenido, la asignación queda primera en la cola y la
      // eliminación segunda. Si ésta ya tuviera tomadas las habilitaciones, al
      // soltar el concepto cada una esperaría a la otra.
      const pending = await db.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM "HourConcept" WHERE id = ${within} FOR UPDATE`;
        const assigned = save(within, n2, [e.E1!]);
        await waiting(1);
        const removed = api(rrhh, "DELETE", `/hour-concepts/${within}`);
        await waiting(2);
        return { assigned, removed };
      }, { timeout: 15_000 });
      expect((await pending.assigned).status).toBe(200);
      expect((await pending.removed).status).toBe(200);
      expect(await db.hourConceptResponsible.count()).toBe(0);
    });

    it("una revocación simultánea a una edición siempre termina revocada", async () => {
      for (let round = 0; round < ROUNDS; round += 1) {
        const created = (await save(within, n2, "ALL")).json!.data as View;
        const [edited, revoked] = await Promise.all([save(within, n2, [e.E1!], created.updatedAt), api(rrhh, "DELETE", path(within, n2))]);
        expect(revoked.status).toBe(200);
        expect([200, 409]).toContain(edited.status);
        expect(await employeesOf(n2, within)).toEqual([]);
      }
    });
  });
});
