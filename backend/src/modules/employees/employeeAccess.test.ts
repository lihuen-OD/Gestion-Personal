import { describe, expect, it } from "vitest";
import { roles } from "../../shared/security/roles";
import { activeTimeResponsibleWhere, employeeAccessWhere, employeeRotationAccessWhere, withoutEffectiveTimeResponsibleWhere } from "./employeeAccess";

// Auditoria 2026-08-24 (critico): employeeAccessWhere es el unico filtro de
// alcance por rol usado por employees/time-entries/novelties/positions y no
// tenia ningun test — es el punto que decide entre "el supervisor ve solo su
// equipo" y "el supervisor ve a todos" o "no ve a nadie". No se cambia el
// modelo de EmployeeAssignment.status a enum en esta etapa (queda propuesto
// como etapa posterior); estos tests fijan el comportamiento actual, doble
// casing incluido, para que una regresion futura no pase desapercibida.

function user(role: string, id = "user-1") {
  return { id, role } as unknown as Express.AuthUser;
}

describe("employeeAccessWhere", () => {
  it("RRHH ve lo que corresponde: sin ninguna restriccion (where vacio)", () => {
    expect(employeeAccessWhere(user(roles.rrhh))).toEqual({});
  });

  type AssignmentFilter = { assignments: { some: { type: string; AND: Array<Record<string, unknown>> } } };
  const responsibleClause = (where: unknown) =>
    (where as AssignmentFilter).assignments.some.AND.find((clause) => "userId" in clause || "user" in clause);

  it("Nivel 2 ve solo sus TIME_RESPONSIBLE directos (userId propio)", () => {
    const where = employeeAccessWhere(user(roles.supervision, "sup-42")) as AssignmentFilter;
    expect(where.assignments.some.type).toBe("TIME_RESPONSIBLE");
    expect(responsibleClause(where)).toEqual({ userId: "sup-42" });
    expect(JSON.stringify(where)).not.toContain("supervisions");
  });

  it("Nivel 3 hereda los TIME_RESPONSIBLE de sus Nivel 2 ACTIVOS (por relación, sin copiar ni usar filas propias)", () => {
    const where = employeeAccessWhere(user(roles.cargaHoraria, "carga-7")) as AssignmentFilter;
    expect(where.assignments.some.type).toBe("TIME_RESPONSIBLE");
    expect(responsibleClause(where)).toEqual({
      user: { role: roles.supervision, status: "ACTIVO", supervisionsAsSupervisor: { some: { supervisedUserId: "carga-7" } } },
    });
    // Una fila TIME_RESPONSIBLE a nombre del propio Nivel 3 no abre alcance.
    expect(JSON.stringify(where)).not.toContain('"userId":"carga-7"');
  });

  it("status ACTIVO/Activo estan cubiertos: el filtro acepta ambas variantes ademas de status nulo", () => {
    const where = employeeAccessWhere(user(roles.supervision)) as {
      assignments: { some: { AND: Array<{ OR?: Array<{ status?: string | null }> }> } };
    };
    const statusClause = where.assignments.some.AND.find((clause) => clause.OR?.some((option) => "status" in option));
    expect(statusClause?.OR).toEqual([{ status: null }, { status: "ACTIVO" }, { status: "Activo" }]);
  });

  it("status invalido no abre acceso accidental: el filtro no acepta ninguna otra variante (ej. minuscula o INACTIVO)", () => {
    const where = employeeAccessWhere(user(roles.supervision)) as {
      assignments: { some: { AND: Array<{ OR?: Array<{ status?: string | null }> }> } };
    };
    const statusClause = where.assignments.some.AND.find((clause) => clause.OR?.some((option) => "status" in option));
    const acceptedValues = statusClause!.OR!.map((option) => option.status);
    expect(acceptedValues).not.toContain("activo");
    expect(acceptedValues).not.toContain("INACTIVO");
    expect(acceptedValues).not.toContain("Inactivo");
    expect(acceptedValues).toHaveLength(3);
  });

  it("tambien respeta la vigencia (effectiveFrom/effectiveTo) al mismo tiempo que el status", () => {
    const where = employeeAccessWhere(user(roles.cargaHoraria)) as {
      assignments: { some: { AND: unknown[] } };
    };
    // status + effectiveFrom + effectiveTo + responsable.
    expect(where.assignments.some.AND).toHaveLength(4);
  });

  it("evalúa la vigencia con el día calendario Argentina cerca del cambio de día UTC", () => {
    const reference = new Date("2026-08-15T01:30:00.000Z"); // 14/08 22:30 en Argentina
    const where = employeeAccessWhere(user(roles.supervision), reference) as {
      assignments: { some: { AND: Array<{ OR?: Array<{ effectiveFrom?: { lte: Date }; effectiveTo?: { gte: Date } | null }> }> } };
    };
    const effectiveFrom = where.assignments.some.AND.find((clause) => clause.OR?.some((option) => "effectiveFrom" in option));
    const effectiveTo = where.assignments.some.AND.find((clause) => clause.OR?.some((option) => "effectiveTo" in option));

    expect(effectiveFrom?.OR?.find((option) => option.effectiveFrom)?.effectiveFrom?.lte.toISOString()).toBe("2026-08-14T00:00:00.000Z");
    expect(effectiveTo?.OR?.find((option) => option.effectiveTo)?.effectiveTo?.gte.toISOString()).toBe("2026-08-14T00:00:00.000Z");
  });

  it("roles desconocidos deniegan por defecto (deny-by-default): where imposible de cumplir, no un where vacio", () => {
    const where = employeeAccessWhere(user("ROL_INEXISTENTE"));
    expect(where).toEqual({ id: "__NO_ACCESS__" });
    expect(where).not.toEqual({});
  });
});

describe("withoutEffectiveTimeResponsibleWhere (KPI «Sin responsable»)", () => {
  it("sólo cuenta como responsable un TIME_RESPONSIBLE vigente de un Nivel 2 ACTIVO", () => {
    const where = withoutEffectiveTimeResponsibleWhere(new Date("2026-11-26T15:00:00Z"));
    expect(where).toEqual({
      assignments: { none: { ...activeTimeResponsibleWhere("2026-11-26"), user: { role: roles.supervision, status: "ACTIVO" } } },
    });
  });
});

describe("employeeAccessWhere — Nivel 3 restringido por grupos de turnos", () => {
  const restricted = (supervisorUserIds: string[]) =>
    ({ id: "n3-joaquin", role: roles.cargaHoraria, shiftGroupRestriction: { supervisorUserIds } }) as unknown as Express.AuthUser;
  type Clause = Record<string, unknown>;
  const clauses = (where: unknown) => (where as { assignments: { some: { type: string; AND: Clause[] } } }).assignments.some;

  it("sin supervisores: ningún legajo (nunca vuelve a la herencia completa)", () => {
    expect(employeeAccessWhere(restricted([]))).toEqual({ id: "__NO_ACCESS__" });
  });

  it("correlaciona por supervisor: responsable y grupo del MISMO Nivel 2, y grupo propio del Nivel 3", () => {
    const some = clauses(employeeAccessWhere(restricted(["n2-eugenia", "n2-stefi"]), new Date("2026-12-15T12:00:00Z")));
    expect(some.type).toBe("TIME_RESPONSIBLE");
    expect(some.AND).toContainEqual({ user: { role: roles.supervision, status: "ACTIVO", supervisionsAsSupervisor: { some: { supervisedUserId: "n3-joaquin" } } } });
    const perSupervisor = (some.AND.find((clause) => "OR" in clause && Array.isArray(clause.OR) && (clause.OR as Clause[])[0]?.employee) as { OR: Clause[] }).OR;
    expect(perSupervisor.map((branch) => branch.userId)).toEqual(["n2-eugenia", "n2-stefi"]);
    const group = { AND: [{ userScopes: { some: { userId: "n2-eugenia" } } }, { userScopes: { some: { userId: "n3-joaquin" } } }] };
    const current = { effectiveFrom: { lte: expect.any(Date) }, OR: [{ effectiveTo: null }, { effectiveTo: { gte: expect.any(Date) } }] };
    expect(perSupervisor[0]!.employee).toEqual({
      OR: [
        { shiftAssignments: { some: { ...current, status: "HABILITADO", shiftTemplate: { shiftGroup: group } } } },
        { shiftRotationMemberships: { some: { ...current, crew: { rotation: { shiftGroup: group } } } } },
      ],
    });
  });

  it("mantiene la clave raíz `assignments` (se combina igual que el caso general)", () => {
    expect(Object.keys(employeeAccessWhere(restricted(["n2-eugenia"])))).toEqual(["assignments"]);
  });

  it("Nivel 3 sin restricción: comportamiento previo intacto", () => {
    expect(employeeAccessWhere({ id: "n3-x", role: roles.cargaHoraria } as unknown as Express.AuthUser))
      .toEqual(employeeAccessWhere({ id: "n3-x", role: roles.cargaHoraria, shiftGroupRestriction: undefined } as unknown as Express.AuthUser));
  });
});

describe("employeeRotationAccessWhere — administración de rotaciones", () => {
  const restricted = { id: "n3-joaquin", role: roles.cargaHoraria, shiftGroupRestriction: { supervisorUserIds: ["n2-eugenia"] } } as unknown as Express.AuthUser;

  it("Nivel 3 restringido: responsable vigente = Nivel 2 que lo supervisa y tiene el MISMO grupo, autorizado también al Nivel 3; sin exigir pertenencia de hoy", () => {
    const where = employeeRotationAccessWhere(restricted, "g-planta") as { assignments: { some: { type: string; AND: Array<Record<string, unknown>> } } };
    expect(where.assignments.some.type).toBe("TIME_RESPONSIBLE");
    expect(where.assignments.some.AND).toContainEqual({
      user: {
        role: roles.supervision, status: "ACTIVO", supervisionsAsSupervisor: { some: { supervisedUserId: "n3-joaquin" } },
        shiftGroupScopes: { some: { shiftGroupId: "g-planta", shiftGroup: { userScopes: { some: { userId: "n3-joaquin" } } } } },
      },
    });
    expect(JSON.stringify(where)).not.toContain("shiftAssignments");
    expect(JSON.stringify(where)).not.toContain("shiftRotationMemberships");
  });

  it("Nivel 1, Nivel 2 y Nivel 3 sin restricción: idéntico a employeeAccessWhere", () => {
    const at = new Date("2026-12-15T12:00:00Z");
    for (const user of [{ id: "a", role: roles.rrhh }, { id: "b", role: roles.supervision }, { id: "c", role: roles.cargaHoraria }] as unknown as Express.AuthUser[]) {
      expect(employeeRotationAccessWhere(user, "g-planta", at)).toEqual(employeeAccessWhere(user, at));
    }
  });
});
