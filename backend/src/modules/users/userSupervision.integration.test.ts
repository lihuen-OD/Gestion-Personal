/**
 * Alcance Nivel 2 → Nivel 3 (UserSupervisionAssignment) contra PostgreSQL REAL:
 * `employeeAccessWhere` ejecutado por consumidores reales (HTTP /employees,
 * /employees/options, /employees/:id y el resumen de legajos) y el módulo
 * Usuarios por HTTP (validaciones, transacción, auditoría, errores de negocio).
 *
 * Opt-in: sólo corre con `USER_SUPERVISION_IT_DATABASE_URL` → `localhost`, base
 * `clock_it*` PROPIA con el schema de este commit (migraciones aplicadas, nunca
 * `db push`). VACÍA la base al empezar. Nunca usa el DATABASE_URL del .env y
 * verifica `current_database()`.
 */
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { PrismaClient } from "@prisma/client";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const url = process.env.USER_SUPERVISION_IT_DATABASE_URL;

vi.mock("../../shared/storage/neonObjectStorage.provider", async () => ({
  neonObjectStorageProvider: (await import("../../shared/testing/inMemoryObjectStorage")).inMemoryObjectStorage.provider,
}));

type AppUser = { id: string; email: string; role: string; name: string };
type Modules = {
  env: typeof import("../../config/env").env;
  prisma: typeof import("../../shared/prisma/client").prisma;
  employees: typeof import("../employees/employees.service").employeesService;
};

describe.skipIf(!url)("Supervisión Nivel 2 → Nivel 3 contra PostgreSQL local", () => {
  let m: Modules;
  let holder: PrismaClient;
  let server: Server;
  let baseUrl: string;
  const employee: Record<string, string> = {};
  let rrhh: AppUser;
  let cargaA: AppUser;
  let cargaB: AppUser;
  let cargaC: AppUser;
  let jefeB: AppUser;
  let jefeC: AppUser;
  let encargado: AppUser;

  const token = (user: AppUser) => jwt.sign({ sub: user.id, email: user.email, role: user.role }, m.env.JWT_ACCESS_SECRET, { expiresIn: "15m" });

  async function api(user: AppUser, method: string, path: string, body?: unknown) {
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { authorization: `Bearer ${token(user)}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const json = await response.json().catch(() => null) as { data?: unknown; error?: { code: string; message: string } } | null;
    return { status: response.status, json };
  }

  /**
   * Legajos visibles por un consumidor real: GET /employees (RRHH/Nivel 2) o
   * GET /employees/options (los tres roles; es lo que usa Nivel 3).
   */
  async function visibleLegajos(user: AppUser) {
    const path = user.role === "NIVEL_3_CARGA_HORARIA" ? "/employees/options?take=200" : "/employees?take=200";
    const { status, json } = await api(user, "GET", path);
    expect(status).toBe(200);
    return (json!.data as Array<{ legajo: string }>).map((item) => item.legajo).sort();
  }

  /**
   * Cambios hechos directo en la base (no por la API): se limpian las cachés
   * de lectura igual que lo haría el endpoint que escribe esos datos.
   */
  async function clearReadCaches() {
    (await import("../employees/employees.controller")).clearEmployeeReadCaches();
  }

  async function createUser(name: string, role: string) {
    const created = await holder.user.create({ data: { name, email: `${name.toLowerCase().replace(/\s+/g, ".")}@example.com`, passwordHash: "x", role: role as never } });
    return { id: created.id, email: created.email, role: created.role, name: created.name };
  }

  const assign = (legajo: string, user: AppUser, data: Record<string, unknown> = {}) =>
    holder.employeeAssignment.create({ data: { employeeId: employee[legajo]!, userId: user.id, type: "TIME_RESPONSIBLE", status: "ACTIVO", ...data } });

  const supervise = (supervisor: AppUser, supervised: AppUser) =>
    holder.userSupervisionAssignment.create({ data: { supervisorUserId: supervisor.id, supervisedUserId: supervised.id } });

  beforeAll(async () => {
    const parsed = new URL(url!);
    if (!["localhost", "127.0.0.1"].includes(parsed.hostname) || !parsed.pathname.slice(1).startsWith("clock_it")) {
      throw new Error("USER_SUPERVISION_IT_DATABASE_URL debe ser localhost/clock_it*.");
    }
    process.env.DATABASE_URL = url;
    delete (globalThis as { prisma?: unknown }).prisma;
    const [{ createApp }, { env }, { prisma }, { employeesService }] = await Promise.all([
      import("../../app"),
      import("../../config/env"),
      import("../../shared/prisma/client"),
      import("../employees/employees.service"),
    ]);
    m = { env, prisma, employees: employeesService };
    const [connected] = await prisma.$queryRawUnsafe<Array<{ db: string }>>("SELECT current_database() AS db");
    if (!connected?.db.startsWith("clock_it")) throw new Error(`La app quedó conectada a ${connected?.db}, no a clock_it*: se aborta sin escribir.`);
    holder = new PrismaClient({ datasourceUrl: url });

    const tables = await prisma.$queryRawUnsafe<Array<{ name: string }>>(`SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`);
    await prisma.$executeRawUnsafe(`TRUNCATE TABLE ${tables.map((table) => `"${table.name}"`).join(", ")}`);

    rrhh = await createUser("RRHH IT", "NIVEL_1_RRHH");
    cargaA = await createUser("CARGA PLANTA", "NIVEL_3_CARGA_HORARIA");
    cargaB = await createUser("CARGA PANOL", "NIVEL_3_CARGA_HORARIA");
    cargaC = await createUser("CARGA OFICINA", "NIVEL_3_CARGA_HORARIA");
    encargado = await createUser("ENCARGADO PLANTA", "NIVEL_2_SUPERVISION");
    jefeB = await createUser("ENCARGADO PANOL", "NIVEL_2_SUPERVISION");
    jefeC = await createUser("ENCARGADO OFICINA", "NIVEL_2_SUPERVISION");

    for (const [index, legajo] of ["A", "B", "C", "D", "E", "F", "G", "H", "X", "OLD"].entries()) {
      const created = await holder.employee.create({ data: { legajo, cuil: `20-8${index}`, dni: `8${index}`, firstName: "Prueba", lastName: `Alcance ${legajo}` } });
      employee[legajo] = created.id;
    }
    // Regla: N2 recibe legajos directos; N3 hereda los de sus N2 ACTIVOS.
    // ENCARGADO PLANTA: A, B, C. ENCARGADO PAÑOL: D, E y C (C está en los dos).
    for (const legajo of ["A", "B", "C"]) await assign(legajo, encargado);
    for (const legajo of ["D", "E", "C"]) await assign(legajo, jefeB);
    // ENCARGADO OFICINA (no supervisa a CARGA PLANTA): X.
    await assign("X", jefeC);
    // Fila directa histórica de un Nivel 3: H. Nunca abre alcance.
    await assign("H", cargaA);
    // Asignaciones de ENCARGADO PLANTA fuera de vigencia: nunca dan alcance.
    await assign("OLD", encargado, { effectiveTo: new Date("2020-01-31T00:00:00.000Z") });
    await assign("G", encargado, { status: "INACTIVO" });
    // CARGA PAÑOL supervisado por ENCARGADO PLANTA (relaciones HTTP más abajo).
    await supervise(encargado, cargaB);

    server = createApp().listen(0);
    await new Promise<void>((resolve) => server.once("listening", () => resolve()));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}${env.API_PREFIX}`;
  }, 60_000);

  afterAll(async () => {
    await new Promise<void>((resolve) => server?.close(() => resolve()));
    await m?.prisma.$disconnect();
    await holder?.$disconnect();
    delete (globalThis as { prisma?: unknown }).prisma;
  });

  describe("employeeAccessWhere en consumidores reales", () => {
    it("RRHH ve todos los legajos sin necesitar relaciones", async () => {
      expect(await visibleLegajos(rrhh)).toEqual(["A", "B", "C", "D", "E", "F", "G", "H", "OLD", "X"]);
    });

    it("Nivel 2 ve sólo sus asignaciones directas vigentes y no hereda de otros", async () => {
      expect(await visibleLegajos(encargado)).toEqual(["A", "B", "C"]);
      expect(await visibleLegajos(jefeC)).toEqual(["X"]);
    });

    it("Nivel 3 sin Nivel 2 que lo supervise no ve nada, aunque tenga una fila directa propia", async () => {
      expect(await visibleLegajos(cargaA)).toEqual([]);
    });

    it("Nivel 3 supervisado por un Nivel 2 hereda sus legajos (no su fila propia)", async () => {
      await supervise(encargado, cargaA);
      await clearReadCaches();
      expect(await visibleLegajos(cargaA)).toEqual(["A", "B", "C"]);
    });

    it("Nivel 3 con dos Nivel 2 ve la unión, con C una sola vez, y nada de un Nivel 2 que no lo supervisa", async () => {
      await supervise(jefeB, cargaA);
      await clearReadCaches();
      const legajos = await visibleLegajos(cargaA);
      expect(legajos).toEqual(["A", "B", "C", "D", "E"]);
      expect(legajos.filter((legajo) => legajo === "C")).toHaveLength(1);
      expect(legajos).not.toContain("X");
      expect(legajos).not.toContain("H");
      const summary = await m.employees.summary({ id: cargaA.id, role: cargaA.role } as Express.AuthUser);
      expect(summary.total).toBe(5);
    });

    it("el detalle de un legajo fuera de alcance responde 404, igual que uno inexistente", async () => {
      expect((await api(encargado, "GET", `/employees/${employee.A}`)).status).toBe(200);
      expect((await api(encargado, "GET", `/employees/${employee.X}`)).status).toBe(404);
    });

    it("es dinámico: agregar F al Nivel 2 lo suma al Nivel 3 y quitarlo lo saca, sin copiar asignaciones", async () => {
      const relationsBefore = await holder.userSupervisionAssignment.count({ where: { supervisedUserId: cargaA.id } });
      const added = await assign("F", encargado);
      await clearReadCaches();
      expect(await visibleLegajos(cargaA)).toContain("F");
      await holder.employeeAssignment.delete({ where: { id: added.id } });
      await clearReadCaches();
      expect(await visibleLegajos(cargaA)).not.toContain("F");
      // Inactivar una asignación del Nivel 2 también la saca del Nivel 3.
      await holder.employeeAssignment.updateMany({ where: { employeeId: employee.B, userId: encargado.id }, data: { status: "INACTIVO" } });
      await clearReadCaches();
      expect(await visibleLegajos(cargaA)).not.toContain("B");
      await holder.employeeAssignment.updateMany({ where: { employeeId: employee.B, userId: encargado.id }, data: { status: "ACTIVO" } });
      await clearReadCaches();
      expect(await holder.userSupervisionAssignment.count({ where: { supervisedUserId: cargaA.id } })).toBe(relationsBefore);
      // El Nivel 3 sigue sin filas propias nuevas (sólo la histórica H).
      expect(await holder.employeeAssignment.count({ where: { userId: cargaA.id } })).toBe(1);
    });

    it("una relación desfasada con un supervisor que ya no es Nivel 2 no transmite alcance", async () => {
      await holder.user.update({ where: { id: jefeB.id }, data: { role: "NIVEL_1_RRHH" } });
      await clearReadCaches();
      expect(await visibleLegajos(cargaA)).toEqual(["A", "B", "C"]);
      await holder.user.update({ where: { id: jefeB.id }, data: { role: "NIVEL_2_SUPERVISION" } });
      await clearReadCaches();
      expect(await visibleLegajos(cargaA)).toEqual(["A", "B", "C", "D", "E"]);
    });
  });

  describe("Usuarios: relaciones y errores de negocio por HTTP", () => {
    it("crea un Nivel 2 con varios Nivel 3, lo devuelve con sus supervisados y audita con nombres (alta válida, 20)", async () => {
      const created = await api(rrhh, "POST", "/users", {
        name: "ENCARGADO DEPOSITO", email: "deposito@example.com", password: "secreto123", role: "NIVEL_2_SUPERVISION", supervisedUserIds: [cargaA.id, cargaC.id],
      });
      expect(created.status).toBe(201);
      const data = created.json!.data as { id: string; supervisedUsers: Array<{ name: string }> };
      expect(data.supervisedUsers.map((user) => user.name)).toEqual(["CARGA OFICINA", "CARGA PLANTA"]);
      expect(JSON.stringify(created.json)).not.toContain("passwordHash");
      const audit = await holder.auditLog.findFirstOrThrow({ where: { entity: "UserSupervisionAssignment", entityId: data.id } });
      expect(audit.description).toContain("ENCARGADO DEPOSITO");
      expect(audit.description).toContain("CARGA PLANTA");
      expect(audit.description).not.toContain(cargaA.id);
      expect(JSON.stringify(await holder.auditLog.findMany({ where: { entityId: data.id } }))).not.toContain("secreto123");
    });

    it("editar quita uno y conserva el resto; la vista del Nivel 2 se actualiza", async () => {
      const deposito = await holder.user.findUniqueOrThrow({ where: { email: "deposito@example.com" } });
      const response = await api(rrhh, "PATCH", `/users/${deposito.id}`, { supervisedUserIds: [cargaA.id] });
      expect(response.status).toBe(200);
      expect(await holder.userSupervisionAssignment.findMany({ where: { supervisorUserId: deposito.id }, select: { supervisedUserId: true } })).toEqual([{ supervisedUserId: cargaA.id }]);
      const audit = await holder.auditLog.findFirstOrThrow({ where: { entity: "UserSupervisionAssignment", entityId: deposito.id, description: { contains: "se quitaron" } } });
      expect(audit.description).toContain("CARGA OFICINA");
    });

    it("un Nivel 3 nunca puede ser supervisor y un Nivel 2 no puede supervisar a otro Nivel 2 (11, 12)", async () => {
      const asCarga = await api(rrhh, "PATCH", `/users/${cargaC.id}`, { supervisedUserIds: [cargaA.id] });
      expect(asCarga).toMatchObject({ status: 400, json: { error: { code: "USER_SUPERVISION_REQUIRES_SUPERVISOR_ROLE" } } });
      const nivel2 = await api(rrhh, "PATCH", `/users/${encargado.id}`, { supervisedUserIds: [cargaA.id, (await holder.user.findUniqueOrThrow({ where: { email: "deposito@example.com" } })).id] });
      expect(nivel2).toMatchObject({ status: 400, json: { error: { code: "USER_SUPERVISION_INVALID_TARGET" } } });
      // Nada cambió: la validación corre antes de escribir.
      expect(await holder.userSupervisionAssignment.count({ where: { supervisorUserId: encargado.id } })).toBe(2);
    });

    it("relaciones duplicadas: la API las rechaza y la base las impide (14)", async () => {
      const duplicated = await api(rrhh, "PATCH", `/users/${encargado.id}`, { supervisedUserIds: [cargaA.id, cargaA.id] });
      expect(duplicated.status).toBe(400);
      await expect(supervise(encargado, cargaA)).rejects.toMatchObject({ code: "P2002" });
      await expect(holder.$executeRawUnsafe(`INSERT INTO "UserSupervisionAssignment" (id, "supervisorUserId", "supervisedUserId") VALUES ('self', '${encargado.id}', '${encargado.id}')`)).rejects.toThrow(/not_self_check/);
    });

    it("cambiar de rol no deja relaciones inválidas, en ambos sentidos (15)", async () => {
      const deposito = await holder.user.findUniqueOrThrow({ where: { email: "deposito@example.com" } });
      // Nivel 2 → Nivel 1: deja de supervisar.
      expect((await api(rrhh, "PATCH", `/users/${deposito.id}`, { role: "NIVEL_1_RRHH" })).status).toBe(200);
      expect(await holder.userSupervisionAssignment.count({ where: { supervisorUserId: deposito.id } })).toBe(0);
      // Nivel 3 supervisado → Nivel 2: deja de estar supervisado y no hereda nada; el Nivel 2 conserva lo suyo.
      expect((await api(rrhh, "PATCH", `/users/${cargaB.id}`, { role: "NIVEL_2_SUPERVISION" })).status).toBe(200);
      expect(await holder.userSupervisionAssignment.count({ where: { supervisedUserId: cargaB.id } })).toBe(0);
      expect(await visibleLegajos({ ...cargaB, role: "NIVEL_2_SUPERVISION" })).toEqual([]);
      expect(await visibleLegajos(encargado)).toEqual(["A", "B", "C"]);
      const audit = await holder.auditLog.findFirstOrThrow({ where: { entity: "UserSupervisionAssignment", entityId: encargado.id, description: { contains: "dejó de ser Nivel 3" } } });
      expect(audit.description).toContain("CARGA PANOL");
    });

    it("empleado ya vinculado: 409 EMPLOYEE_ALREADY_LINKED_TO_USER en alta y edición; mismo empleado o null son válidos (16, 17, 18)", async () => {
      expect((await api(rrhh, "PATCH", `/users/${cargaA.id}`, { employeeId: employee.A })).status).toBe(200);

      const duplicateCreate = await api(rrhh, "POST", "/users", { name: "Otra cuenta", email: "otra@example.com", password: "secreto123", role: "NIVEL_3_CARGA_HORARIA", employeeId: employee.A });
      expect(duplicateCreate).toMatchObject({ status: 409, json: { error: { code: "EMPLOYEE_ALREADY_LINKED_TO_USER", message: "Este empleado ya está vinculado a otro usuario." } } });
      expect(await holder.user.count({ where: { email: "otra@example.com" } })).toBe(0);

      const duplicateUpdate = await api(rrhh, "PATCH", `/users/${cargaC.id}`, { employeeId: employee.A });
      expect(duplicateUpdate).toMatchObject({ status: 409, json: { error: { code: "EMPLOYEE_ALREADY_LINKED_TO_USER" } } });

      expect((await api(rrhh, "PATCH", `/users/${cargaA.id}`, { name: "CARGA PLANTA", employeeId: employee.A })).status).toBe(200);
      expect((await api(rrhh, "PATCH", `/users/${cargaA.id}`, { employeeId: null })).status).toBe(200);
      expect((await holder.user.findUniqueOrThrow({ where: { id: cargaA.id } })).employeeId).toBeNull();
    });

    it("una edición sin contraseña no la exige ni la cambia (19)", async () => {
      const before = await holder.user.findUniqueOrThrow({ where: { id: cargaC.id } });
      const response = await api(rrhh, "PATCH", `/users/${cargaC.id}`, { name: "CARGA OFICINA", email: "carga.oficina@example.com", role: "NIVEL_3_CARGA_HORARIA", status: "ACTIVO", companyId: null, employeeId: null });
      expect(response.status).toBe(200);
      expect((await holder.user.findUniqueOrThrow({ where: { id: cargaC.id } })).passwordHash).toBe(before.passwordHash);
    });
  });

  describe("invalidación inmediata del alcance al cambiar TIME_RESPONSIBLE desde Legajos (sin esperar TTL)", () => {
    let cargaR: AppUser;
    let jefeR: AppUser;
    const legajo = (key: string) => employee[key]!;

    const putAssignments = (key: string, userIds: string[]) => api(rrhh, "PUT", `/employees/${legajo(key)}/assignments`, {
      assignments: userIds.map((userId) => ({ type: "TIME_RESPONSIBLE", userId, status: "ACTIVO" })),
    });
    const detailStatus = async (user: AppUser, key: string) => (await api(user, "GET", `/employees/${legajo(key)}`)).status;
    /**
     * Carga de horas → "Por persona" (GET /time-entries/period-employees):
     * consumidor cacheado por usuario de OTRO módulo, que antes de
     * invalidateEmployeeScopeCaches no se limpiaba al cambiar asignaciones.
     */
    const period = new Date().toISOString().slice(0, 7);
    const hoursLegajos = async (user: AppUser) => {
      const { status, json } = await api(user, "GET", `/time-entries/period-employees?period=${period}&take=100`);
      expect(status).toBe(200);
      return (json!.data as Array<{ employee: { legajo: string } }>).map((item) => item.employee.legajo).sort();
    };

    beforeAll(async () => {
      cargaR = await createUser("CARGA REVOCACION", "NIVEL_3_CARGA_HORARIA");
      jefeR = await createUser("JEFE REVOCACION", "NIVEL_2_SUPERVISION");
      await supervise(jefeR, cargaR);
      for (const [index, key] of ["REV", "ADD", "STALE"].entries()) {
        const created = await holder.employee.create({ data: { legajo: key, cuil: `20-7${index}`, dni: `7${index}`, firstName: "Prueba", lastName: `Cache ${key}` } });
        employee[key] = created.id;
      }
    });

    it("revocación: B (N2) tiene E y supervisa a A (N3); al quitar B→E desde Legajos, la siguiente consulta de ambos ya no lo ve", async () => {
      // B (Nivel 2) recibe E por el write path real.
      expect((await putAssignments("REV", [jefeR.id])).status).toBe(200);
      expect(await visibleLegajos(jefeR)).toEqual(["REV"]);
      expect(await detailStatus(jefeR, "REV")).toBe(200);
      expect(await hoursLegajos(jefeR)).toEqual(["REV"]);
      // A (Nivel 3 supervisado por B) lo hereda en consumidores cacheados.
      expect(await visibleLegajos(cargaR)).toEqual(["REV"]);
      expect(await hoursLegajos(cargaR)).toEqual(["REV"]);
      // Dashboard es sólo de Nivel 1 desde 2026-11-17: Nivel 2 no lo lee por API.
      expect((await api(jefeR, "GET", "/dashboard/metrics")).status).toBe(403);

      // Las respuestas están cacheadas: un cambio hecho directo en la base
      // (sin pasar por la API) todavía no se ve.
      await holder.employeeAssignment.create({ data: { employeeId: legajo("STALE"), userId: jefeR.id, type: "TIME_RESPONSIBLE", status: "ACTIVO" } });
      expect(await visibleLegajos(cargaR)).toEqual(["REV"]);
      expect(await hoursLegajos(cargaR)).toEqual(["REV"]);

      // Se quita B→E desde Legajos: sin esperar TTL ni dormir.
      expect((await putAssignments("REV", [])).status).toBe(200);
      expect(await visibleLegajos(cargaR)).toEqual(["STALE"]);
      expect(await hoursLegajos(cargaR)).toEqual(["STALE"]);
      expect(await visibleLegajos(jefeR)).toEqual(["STALE"]);
      expect(await detailStatus(jefeR, "REV")).toBe(404);
    });

    it("incorporación: B no tiene E; al agregar B→E desde Legajos, la siguiente consulta de A lo ve", async () => {
      expect(await visibleLegajos(cargaR)).toEqual(["STALE"]);
      expect(await detailStatus(jefeR, "ADD")).toBe(404);
      expect(await hoursLegajos(cargaR)).toEqual(["STALE"]);

      expect((await putAssignments("ADD", [jefeR.id])).status).toBe(200);

      expect(await visibleLegajos(cargaR)).toEqual(["ADD", "STALE"]);
      expect(await hoursLegajos(cargaR)).toEqual(["ADD", "STALE"]);
      expect(await detailStatus(jefeR, "ADD")).toBe(200);
      expect(await visibleLegajos(jefeR)).toEqual(["ADD", "STALE"]);
    });

    it("el responsable de carga debe ser un Nivel 2 activo: un Nivel 3 o un nombre suelto → 422 sin escribir", async () => {
      const before = await holder.employeeAssignment.count({ where: { employeeId: legajo("ADD") } });
      const asN3 = await putAssignments("ADD", [cargaR.id]);
      expect([asN3.status, asN3.json!.error!.code]).toEqual([422, "TIME_RESPONSIBLE_REQUIRES_N2_USER"]);
      const nameOnly = await api(rrhh, "PUT", `/employees/${legajo("ADD")}/assignments`, { assignments: [{ type: "TIME_RESPONSIBLE", personName: "Wicky Stefania" }] });
      expect([nameOnly.status, nameOnly.json!.error!.code]).toEqual([422, "TIME_RESPONSIBLE_REQUIRES_N2_USER"]);
      expect(await holder.employeeAssignment.count({ where: { employeeId: legajo("ADD") } })).toBe(before);
    });
  });
  describe("Nivel 2 inactivo: deja de transmitir alcance al Nivel 3, sin borrar la relación (invalidación inmediata por /users)", () => {
    let cargaI: AppUser;
    let jefeI: AppUser;
    const period = new Date().toISOString().slice(0, 7);
    const hoursLegajos = async (user: AppUser) => {
      const { status, json } = await api(user, "GET", `/time-entries/period-employees?period=${period}&take=100`);
      expect(status).toBe(200);
      return (json!.data as Array<{ employee: { legajo: string } }>).map((item) => item.employee.legajo).sort();
    };
    const setStatus = async (target: AppUser, status: "ACTIVO" | "INACTIVO") => expect((await api(rrhh, "PATCH", `/users/${target.id}`, { status })).status).toBe(200);

    beforeAll(async () => {
      cargaI = await createUser("CARGA INACTIVABLE", "NIVEL_3_CARGA_HORARIA");
      jefeI = await createUser("JEFE INACTIVABLE", "NIVEL_2_SUPERVISION");
      const created = await holder.employee.create({ data: { legajo: "INA", cuil: "20-60", dni: "60", firstName: "Prueba", lastName: "Inactivo INA" } });
      employee.INA = created.id;
      await assign("INA", jefeI);
      await supervise(jefeI, cargaI);
      await clearReadCaches();
    });

    it("ACTIVO → INACTIVO → ACTIVO: el Nivel 3 pierde y recupera los legajos heredados en la consulta siguiente; la relación se conserva", async () => {
      expect(await visibleLegajos(cargaI)).toEqual(["INA"]);
      expect(await hoursLegajos(cargaI)).toEqual(["INA"]);

      await setStatus(jefeI, "INACTIVO");
      expect(await visibleLegajos(cargaI)).toEqual([]);
      expect(await hoursLegajos(cargaI)).toEqual([]);
      expect(await holder.userSupervisionAssignment.count({ where: { supervisorUserId: jefeI.id, supervisedUserId: cargaI.id } })).toBe(1);
      expect(await visibleLegajos(rrhh)).toEqual(expect.arrayContaining(["INA"]));

      await setStatus(jefeI, "ACTIVO");
      expect(await visibleLegajos(cargaI)).toEqual(["INA"]);
      expect(await hoursLegajos(cargaI)).toEqual(["INA"]);
    });

    it("relación existente con un supervisor que ya no tiene rol Nivel 2 (aunque esté ACTIVO): no hereda", async () => {
      await holder.user.update({ where: { id: jefeI.id }, data: { role: "NIVEL_1_RRHH" } });
      await clearReadCaches();
      expect(await visibleLegajos(cargaI)).toEqual([]);
      await holder.user.update({ where: { id: jefeI.id }, data: { role: "NIVEL_2_SUPERVISION" } });
      await clearReadCaches();
      expect(await visibleLegajos(cargaI)).toEqual(["INA"]);
    });
  });

  describe("Nivel 3 restringido por grupos de turnos (UserShiftGroupScope + shiftGroupScopeRestricted)", () => {
    let eugenia: AppUser;
    let stefi: AppUser;
    let joaquin: AppUser;
    let julieta: AppUser;
    let legacy: AppUser;
    const group: Record<string, string> = {};
    const fixture: Record<string, string> = {};
    const period = new Date().toISOString().slice(0, 7);
    const hoursLegajos = async (user: AppUser) => {
      const { status, json } = await api(user, "GET", `/time-entries/period-employees?period=${period}&take=100`);
      expect(status).toBe(200);
      return (json!.data as Array<{ employee: { legajo: string } }>).map((item) => item.employee.legajo).sort();
    };
    // Carga de una jornada (grilla horaria, escritura): el legajo se resuelve con el alcance central.
    const shiftLoadCode = async (user: AppUser, legajo: string) => {
      const { json } = await api(user, "POST", "/time-entries/work-shifts/preview", {
        employeeId: employee[legajo], startAt: "2026-12-01T10:00:00.000Z", endAt: "2026-12-01T18:00:00.000Z",
      });
      return json?.error?.code ?? "OK";
    };
    const patchUser = (user: AppUser, body: Record<string, unknown>) => api(rrhh, "PATCH", `/users/${user.id}`, body);

    beforeAll(async () => {
      eugenia = await createUser("EUGENIA N3IT", "NIVEL_2_SUPERVISION");
      stefi = await createUser("STEFI N3IT", "NIVEL_2_SUPERVISION");
      joaquin = await createUser("JOAQUIN N3IT", "NIVEL_3_CARGA_HORARIA");
      julieta = await createUser("JULIETA N3IT", "NIVEL_3_CARGA_HORARIA");
      legacy = await createUser("LEGACY N3IT", "NIVEL_3_CARGA_HORARIA");
      for (const [key, sortOrder] of [["PLANTA", 10], ["TALLER", 20], ["FOREST", 50]] as const) {
        group[key] = (await holder.shiftGroup.create({ data: { code: `N3IT-${key}`, name: key, sortOrder } })).id;
      }
      // Eugenia: Planta, Taller, Forestación. Stefi: Planta.
      for (const key of ["PLANTA", "TALLER", "FOREST"]) await holder.userShiftGroupScope.create({ data: { userId: eugenia.id, shiftGroupId: group[key]! } });
      await holder.userShiftGroupScope.create({ data: { userId: stefi.id, shiftGroupId: group.PLANTA! } });
      const template = async (key: string) => (await holder.shiftTemplate.create({ data: { code: `N3IT-T-${key}`, name: `Turno ${key}`, startTime: "07:00", endTime: "15:00", shiftGroupId: group[key]! } })).id;
      const tPlanta = await template("PLANTA");
      fixture.tPlanta = tPlanta;
      const tTaller = await template("TALLER");
      const tForest = await template("FOREST");
      fixture.tForest = tForest;
      const since = new Date("2026-01-01T00:00:00.000Z");
      // Legajos: responsable y pertenencia a grupo hoy.
      for (const [index, legajo] of ["N3P", "N3T", "N3F", "N3S", "N3NONE", "N3OLD"].entries()) {
        employee[legajo] = (await holder.employee.create({ data: { legajo, cuil: `27-55${index}`, dni: `55${index}`, firstName: "Prueba", lastName: `Grupo ${legajo}` } })).id;
      }
      for (const legajo of ["N3P", "N3T", "N3F", "N3NONE", "N3OLD"]) await assign(legajo, eugenia);
      await assign("N3S", stefi);
      await holder.shiftAssignment.create({ data: { employeeId: employee.N3P!, shiftTemplateId: tPlanta, effectiveFrom: since } });
      await holder.shiftAssignment.create({ data: { employeeId: employee.N3T!, shiftTemplateId: tTaller, effectiveFrom: since } });
      // N3S: de Stefi, en Forestación (grupo que Stefi NO tiene; Eugenia sí, pero no es su responsable).
      await holder.shiftAssignment.create({ data: { employeeId: employee.N3S!, shiftTemplateId: tForest, effectiveFrom: since } });
      // N3OLD: estuvo en Planta, ya no (vencido); hoy sin turno.
      await holder.shiftAssignment.create({ data: { employeeId: employee.N3OLD!, shiftTemplateId: tPlanta, effectiveFrom: since, effectiveTo: new Date("2026-02-01T00:00:00.000Z") } });
      // N3F: Forestación por rotación vigente.
      const rotation = await holder.shiftRotation.create({ data: { code: "N3IT-ROT-F", name: "Rotación Forestación", shiftGroupId: group.FOREST! } });
      const crew = await holder.shiftRotationCrew.create({ data: { rotationId: rotation.id, code: "A", name: "Equipo A" } });
      fixture.rotation = rotation.id;
      fixture.member = (await holder.shiftRotationCrewMember.create({ data: { crewId: crew.id, employeeId: employee.N3F!, effectiveFrom: since } })).id;
      for (const n3 of [joaquin, julieta, legacy]) await supervise(eugenia, n3);
      await supervise(stefi, joaquin);
      await clearReadCaches();
    });

    it("sin configurar: herencia completa (compatibilidad)", async () => {
      expect(await visibleLegajos(legacy)).toEqual(["N3F", "N3NONE", "N3OLD", "N3P", "N3T"]);
      expect(await visibleLegajos(joaquin)).toEqual(["N3F", "N3NONE", "N3OLD", "N3P", "N3S", "N3T"]);
    });

    it("RRHH configura por /users; un grupo fuera de sus supervisores se rechaza sin escribir", async () => {
      const outside = await holder.shiftGroup.create({ data: { code: "N3IT-AJENO", name: "AJENO", sortOrder: 90 } });
      const rejected = await patchUser(julieta, { shiftGroupScopeRestricted: true, shiftGroupIds: [outside.id] });
      expect(rejected).toMatchObject({ status: 400, json: { error: { code: "USER_SHIFT_GROUP_OUTSIDE_SUPERVISOR_SCOPE" } } });
      expect((await holder.user.findUniqueOrThrow({ where: { id: julieta.id } })).shiftGroupScopeRestricted).toBe(false);

      expect((await patchUser(joaquin, { shiftGroupScopeRestricted: true, shiftGroupIds: [group.PLANTA, group.TALLER, group.FOREST] })).status).toBe(200);
      expect((await patchUser(julieta, { shiftGroupScopeRestricted: true, shiftGroupIds: [group.FOREST] })).status).toBe(200);
    });

    it("grilla horaria, opciones y detalle: sólo legajos del grupo autorizado, por turno fijo o rotación, sin mezclar supervisores", async () => {
      // Joaquín: P (Planta), T (Taller), F (Forestación por rotación). Nunca S (de Stefi, en un grupo que Stefi no tiene),
      // ni NONE/OLD (sin grupo vigente hoy).
      expect(await visibleLegajos(joaquin)).toEqual(["N3F", "N3P", "N3T"]);
      expect(await hoursLegajos(joaquin)).toEqual(["N3F", "N3P", "N3T"]);
      expect(await shiftLoadCode(joaquin, "N3S")).toBe("WORK_SHIFT_EMPLOYEE_NOT_FOUND");
      expect(await shiftLoadCode(joaquin, "N3NONE")).toBe("WORK_SHIFT_EMPLOYEE_NOT_FOUND");
      expect(await shiftLoadCode(joaquin, "N3P")).not.toBe("WORK_SHIFT_EMPLOYEE_NOT_FOUND");
      // Julieta: sólo Forestación.
      expect(await visibleLegajos(julieta)).toEqual(["N3F"]);
      expect(await hoursLegajos(julieta)).toEqual(["N3F"]);
      expect(await shiftLoadCode(julieta, "N3P")).toBe("WORK_SHIFT_EMPLOYEE_NOT_FOUND");
      expect(await shiftLoadCode(julieta, "N3F")).not.toBe("WORK_SHIFT_EMPLOYEE_NOT_FOUND");
      // Niveles 2 intactos.
      expect(await visibleLegajos(eugenia)).toEqual(["N3F", "N3NONE", "N3OLD", "N3P", "N3T"]);
      expect(await visibleLegajos(stefi)).toEqual(["N3S"]);
    });

    it("revocación: si el supervisor pierde un grupo, el Nivel 3 lo pierde en la request siguiente (sin esperar TTL)", async () => {
      expect((await api(rrhh, "PATCH", `/users/${eugenia.id}`, { shiftGroupIds: [group.PLANTA, group.TALLER] })).status).toBe(200);
      expect(await visibleLegajos(julieta)).toEqual([]);
      expect(await hoursLegajos(julieta)).toEqual([]);
      expect(await visibleLegajos(joaquin)).toEqual(["N3P", "N3T"]);
      expect((await api(rrhh, "PATCH", `/users/${eugenia.id}`, { shiftGroupIds: [group.PLANTA, group.TALLER, group.FOREST] })).status).toBe(200);
      expect(await visibleLegajos(julieta)).toEqual(["N3F"]);
    });

    it("restricción explícitamente vacía: ningún legajo (no vuelve a la herencia completa); quitarla la restaura", async () => {
      expect((await patchUser(legacy, { shiftGroupScopeRestricted: true, shiftGroupIds: [] })).status).toBe(200);
      expect(await visibleLegajos(legacy)).toEqual([]);
      expect(await hoursLegajos(legacy)).toEqual([]);
      expect((await patchUser(legacy, { name: "LEGACY N3IT RENOMBRADO" })).status).toBe(200);
      expect(await visibleLegajos(legacy)).toEqual([]);
      expect((await patchUser(legacy, { shiftGroupScopeRestricted: false })).status).toBe(200);
      expect(await visibleLegajos(legacy)).toEqual(["N3F", "N3NONE", "N3OLD", "N3P", "N3T"]);
    });

    it("concurrencia: PATCH de datos (nombre, estado) en paralelo con la restricción nunca restaura el acceso completo", async () => {
      for (let round = 0; round < 5; round += 1) {
        expect((await patchUser(legacy, { shiftGroupScopeRestricted: false })).status).toBe(200);
        const results = await Promise.all([
          patchUser(legacy, { shiftGroupScopeRestricted: true, shiftGroupIds: [group.FOREST] }),
          patchUser(legacy, { name: `LEGACY N3IT ${round}` }),
          patchUser(legacy, { status: "ACTIVO" }),
        ]);
        expect(results.map((result) => result.status)).toEqual([200, 200, 200]);
        const row = await holder.user.findUniqueOrThrow({ where: { id: legacy.id }, select: { shiftGroupScopeRestricted: true, shiftGroupScopes: { select: { shiftGroupId: true } } } });
        expect(row.shiftGroupScopeRestricted).toBe(true);
        expect(row.shiftGroupScopes.map((item) => item.shiftGroupId)).toEqual([group.FOREST]);
      }
      expect(await visibleLegajos(legacy)).toEqual(["N3F"]);
    });

    it("concurrencia: un PATCH sin rol no pisa la conversión simultánea de un Nivel 2 a Nivel 3 restringido", async () => {
      const convert = await createUser("CONVERTIDO N3IT", "NIVEL_2_SUPERVISION");
      await supervise(eugenia, convert).catch(() => undefined);
      const results = await Promise.all([
        patchUser(convert, { role: "NIVEL_3_CARGA_HORARIA", shiftGroupScopeRestricted: true }),
        patchUser(convert, { name: "CONVERTIDO N3IT 2" }),
      ]);
      expect(results.map((result) => result.status)).toEqual([200, 200]);
      const row = await holder.user.findUniqueOrThrow({ where: { id: convert.id } });
      expect(row).toMatchObject({ role: "NIVEL_3_CARGA_HORARIA", shiftGroupScopeRestricted: true });
    });

    it("cambios de turno fijo o de rotación por la API: el Nivel 3 restringido los ve en la request siguiente (cachés de alcance)", async () => {
      const { todayArgentinaDateKey } = await import("../../shared/datetime/argentinaTime");
      const today = todayArgentinaDateKey();
      // Lecturas cacheadas antes del cambio.
      expect(await visibleLegajos(julieta)).toEqual(["N3F"]);
      expect(await hoursLegajos(julieta)).toEqual(["N3F"]);

      // Turno fijo de Forestación para N3NONE (estaba sin grupo): entra.
      const assigned = await api(rrhh, "POST", "/shifts/assignments", { employeeIds: [employee.N3NONE], shiftTemplateId: fixture.tForest, effectiveFrom: today });
      expect(assigned.status, JSON.stringify(assigned.json)).toBeLessThan(300);
      expect(await visibleLegajos(julieta)).toEqual(["N3F", "N3NONE"]);
      expect(await hoursLegajos(julieta)).toEqual(["N3F", "N3NONE"]);

      // La rotación de N3F pasa a Planta (Julieta no la tiene): sale. Una membresía
      // nunca cambia hoy ni hacia atrás (ROTATION_DATE_TOO_EARLY): eso llega por fecha.
      const moved = await api(rrhh, "PATCH", `/shifts/rotations/${fixture.rotation}`, { shiftGroupId: group.PLANTA });
      expect(moved.status, JSON.stringify(moved.json)).toBeLessThan(300);
      expect(await visibleLegajos(julieta)).toEqual(["N3NONE"]);
      expect(await hoursLegajos(julieta)).toEqual(["N3NONE"]);
    });

    describe("administración de rotaciones de Nivel 3 restringido (miembros vigentes y futuros)", () => {
      let tomorrow: string;
      let dayAfter: string;
      const rot: Record<string, string> = {};
      const crewOf: Record<string, string> = {};
      const members = async (user: AppUser, rotationId: string) => {
        const { status, json } = await api(user, "GET", `/shifts/rotations/${rotationId}/members`);
        expect(status).toBe(200);
        const items = json!.data as Array<{ id: string; employeeId: string }>;
        const hidden = (json as unknown as { meta: { hiddenCount: number } }).meta.hiddenCount;
        return { ids: items.map((item) => item.employeeId).sort(), hidden, items };
      };
      const addMembers = (user: AppUser, key: string, crew: string, legajos: string[], from = tomorrow) =>
        api(user, "POST", `/shifts/rotations/${rot[key]}/crews/${crewOf[crew]}/members`, { employeeIds: legajos.map((legajo) => employee[legajo]), effectiveFrom: from });

      beforeAll(async () => {
        const { todayArgentinaDateKey, nextCalendarDateKey, mondayOfCalendarDateKey } = await import("../../shared/datetime/argentinaTime");
        tomorrow = nextCalendarDateKey(todayArgentinaDateKey());
        dayAfter = nextCalendarDateKey(tomorrow);
        // Legajos sin turno vigente: R1/R2/R3 de Eugenia, RS de Stefi.
        for (const [index, legajo] of ["N3R1", "N3R2", "N3R3", "N3RS"].entries()) {
          employee[legajo] = (await holder.employee.create({ data: { legajo, cuil: `27-56${index}`, dni: `56${index}`, firstName: "Prueba", lastName: `Rotación ${legajo}` } })).id;
        }
        for (const legajo of ["N3R1", "N3R2", "N3R3"]) await assign(legajo, eugenia);
        await assign("N3RS", stefi);
        // Estado conocido: Eugenia con Planta/Taller/Forestación; Joaquín restringido a los tres; Julieta a Forestación.
        expect((await api(rrhh, "PATCH", `/users/${eugenia.id}`, { shiftGroupIds: [group.PLANTA, group.TALLER, group.FOREST] })).status).toBe(200);
        expect((await patchUser(joaquin, { shiftGroupScopeRestricted: true, shiftGroupIds: [group.PLANTA, group.TALLER, group.FOREST] })).status).toBe(200);
        expect((await patchUser(julieta, { shiftGroupScopeRestricted: true, shiftGroupIds: [group.FOREST] })).status).toBe(200);
        for (const [key, groupKey] of [["planta", "PLANTA"], ["forest", "FOREST"]] as const) {
          const created = await api(rrhh, "POST", "/shifts/rotations", { code: `N3IT-ADM-${groupKey}`, name: `Admin ${groupKey}`, shiftGroupId: group[groupKey] });
          expect(created.status, JSON.stringify(created.json)).toBe(201);
          rot[key] = (created.json!.data as { id: string }).id;
          for (const code of ["A", "B"]) {
            const crew = await api(rrhh, "POST", `/shifts/rotations/${rot[key]}/crews`, { code, name: `Equipo ${code}` });
            expect(crew.status, JSON.stringify(crew.json)).toBe(201);
            crewOf[`${key}${code}`] = (crew.json!.data as { id: string }).id;
          }
          // Versión desde mañana con grilla para ambos equipos: las altas quedan cubiertas.
          const templateId = key === "planta" ? fixture.tPlanta : fixture.tForest;
          const days = [`${key}A`, `${key}B`].flatMap((crew) => [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ crewId: crewOf[crew], cycleWeekIndex: 0, weekday, kind: weekday === 0 || weekday === 6 ? "REST" : "SHIFT", blocks: weekday === 0 || weekday === 6 ? [] : [{ blockIndex: 0, shiftTemplateId: templateId }] })));
          const version = await api(rrhh, "POST", `/shifts/rotations/${rot[key]}/versions`, { effectiveFrom: tomorrow, cycleLengthWeeks: 1, anchorWeekStart: mondayOfCalendarDateKey(tomorrow), days });
          expect(version.status, JSON.stringify(version.json)).toBe(201);
        }
      });

      it("incorpora legajos sin turno vigente de un supervisor que tiene el grupo destino, y los ve como miembros futuros", async () => {
        const added = await addMembers(joaquin, "planta", "plantaA", ["N3R1", "N3R2"]);
        expect(added.status, JSON.stringify(added.json)).toBeLessThan(300);
        expect(await members(joaquin, rot.planta!)).toMatchObject({ ids: [employee.N3R1, employee.N3R2].sort(), hidden: 0 });
        // Carga de horas y legajos no cambian: hoy no pertenecen a ningún grupo.
        expect(await visibleLegajos(joaquin)).not.toContain("N3R1");
        expect(await hoursLegajos(joaquin)).not.toContain("N3R1");
      });

      it("rechaza sin escribir: legajo de un supervisor que no tiene el grupo destino (no se cruza con otro supervisor)", async () => {
        // N3RS es de Stefi, que no tiene Forestación; Eugenia sí, pero no es su responsable.
        const rejected = await addMembers(joaquin, "forest", "forestA", ["N3RS"]);
        expect([rejected.status, rejected.json?.error?.code]).toEqual([403, "EMPLOYEE_SCOPE_FORBIDDEN"]);
        const mixed = await addMembers(joaquin, "forest", "forestA", ["N3R3", "N3RS"]);
        expect([mixed.status, mixed.json?.error?.code]).toEqual([403, "EMPLOYEE_SCOPE_FORBIDDEN"]);
        expect(await holder.shiftRotationCrewMember.count({ where: { crewId: crewOf.forestA } })).toBe(0);
        // Stefi sí tiene Planta: su legajo entra a la rotación de Planta.
        const own = await addMembers(joaquin, "planta", "plantaB", ["N3RS"]);
        expect(own.status, JSON.stringify(own.json)).toBeLessThan(300);
      });

      it("grupo no autorizado al Nivel 3: la rotación no existe para él (404), aunque el supervisor lo tenga", async () => {
        const rejected = await addMembers(julieta, "planta", "plantaA", ["N3R3"]);
        expect(rejected.status).toBe(404);
        expect((await api(julieta, "GET", `/shifts/rotations/${rot.planta}/members`)).status).toBe(404);
        const forest = await addMembers(julieta, "forest", "forestA", ["N3R3"]);
        expect(forest.status, JSON.stringify(forest.json)).toBeLessThan(300);
        expect((await members(julieta, rot.forest!)).ids).toEqual([employee.N3R3]);
      });

      it("traslado entre equipos: origen y destino de la misma rotación de un grupo autorizado; ajeno → 404", async () => {
        const member = (await members(joaquin, rot.planta!)).items.find((item) => item.employeeId === employee.N3R1)!;
        const foreign = await api(julieta, "POST", `/shifts/rotations/${rot.planta}/members/${member.id}/move`, { toCrewId: crewOf.plantaB, effectiveFrom: dayAfter });
        expect(foreign.status).toBe(404);
        const otherRotationCrew = await api(joaquin, "POST", `/shifts/rotations/${rot.planta}/members/${member.id}/move`, { toCrewId: crewOf.forestB, effectiveFrom: dayAfter });
        expect(otherRotationCrew.status).toBe(404);
        const moved = await api(joaquin, "POST", `/shifts/rotations/${rot.planta}/members/${member.id}/move`, { toCrewId: crewOf.plantaB, effectiveFrom: dayAfter });
        expect(moved.status, JSON.stringify(moved.json)).toBeLessThan(300);
      });

      it("si el supervisor pierde el grupo, el Nivel 3 deja de ver y gestionar esos miembros", async () => {
        expect((await api(rrhh, "PATCH", `/users/${eugenia.id}`, { shiftGroupIds: [group.TALLER, group.FOREST] })).status).toBe(200);
        // Planta: queda sólo N3RS (Stefi tiene Planta); los de Eugenia pasan a ocultos.
        const view = await members(joaquin, rot.planta!);
        expect(view.ids).toEqual([employee.N3RS]);
        expect(view.hidden).toBeGreaterThan(0);
        const rejected = await addMembers(joaquin, "planta", "plantaA", ["N3R2"], dayAfter);
        expect([rejected.status, rejected.json?.error?.code]).toEqual([403, "EMPLOYEE_SCOPE_FORBIDDEN"]);
        expect((await api(rrhh, "PATCH", `/users/${eugenia.id}`, { shiftGroupIds: [group.PLANTA, group.TALLER, group.FOREST] })).status).toBe(200);
      });

      it("Nivel 2 intacto: Stefi sólo ve en Planta a su propio legajo", async () => {
        expect((await members(stefi, rot.planta!)).ids).toEqual([employee.N3RS]);
      });
    });
  });
});
