import { apiRequest } from "./apiClient";
import { collectAllPages } from "./listQuery";
import { orgStructureApiService } from "./orgStructureApiService";
import type { Role, User, UserShiftGroup, UserSupervisionPerson } from "../../types";

export type ApiRole = "NIVEL_1_RRHH" | "NIVEL_2_SUPERVISION" | "NIVEL_3_CARGA_HORARIA";
type ApiStatus = "ACTIVO" | "INACTIVO";

type ApiSupervisionPerson = { id: string; name: string; email: string; role: ApiRole; status: ApiStatus };
type ApiShiftGroup = { id: string; code: string; name: string; status: ApiStatus };

type ApiUser = {
  id: string;
  name: string;
  email: string;
  role: ApiRole;
  status: ApiStatus;
  companyId?: string | null;
  employeeId?: string | null;
  company?: { id: string; name: string; code: string } | null;
  employee?: { id: string; legajo: string; firstName: string; lastName: string } | null;
  supervisedUsers?: ApiSupervisionPerson[];
  supervisorUsers?: ApiSupervisionPerson[];
  shiftGroups?: ApiShiftGroup[];
  shiftGroupScopeRestricted?: boolean;
  inheritedShiftGroups?: Array<{ group: ApiShiftGroup; viaSupervisors: Array<{ id: string; name: string; email: string }> }>;
};

type ApiListResponse = { data: ApiUser[] };
type ApiItemResponse = { data: ApiUser };

export const roleFromApi: Record<ApiRole, Role> = {
  NIVEL_1_RRHH: "Nivel 1 - RRHH",
  NIVEL_2_SUPERVISION: "Nivel 2 - Supervisión / Gestión",
  NIVEL_3_CARGA_HORARIA: "Nivel 3 - Administrativo de Carga Horaria",
};

const roleToApi: Record<Role, ApiRole> = {
  "Nivel 1 - RRHH": "NIVEL_1_RRHH",
  "Nivel 2 - Supervisión / Gestión": "NIVEL_2_SUPERVISION",
  "Nivel 3 - Administrativo de Carga Horaria": "NIVEL_3_CARGA_HORARIA",
};

function statusFromApi(status: ApiStatus): User["status"] {
  return status === "INACTIVO" ? "Inactivo" : "Activo";
}

function statusToApi(status: User["status"]): ApiStatus {
  return status === "Inactivo" ? "INACTIVO" : "ACTIVO";
}

function mapSupervisionPerson(person: ApiSupervisionPerson): UserSupervisionPerson {
  return { id: person.id, name: person.name, email: person.email, status: statusFromApi(person.status) };
}

function mapShiftGroup(group: ApiShiftGroup): UserShiftGroup {
  return { id: group.id, code: group.code, name: group.name, status: statusFromApi(group.status) };
}

const SUPERVISION_ROLE: Role = "Nivel 2 - Supervisión / Gestión";
const CARGA_ROLE: Role = "Nivel 3 - Administrativo de Carga Horaria";

/**
 * R8: grupos de turnos de un Nivel 2. Sólo se envían si la pantalla los
 * modificó (`shiftGroupIds` definido): omitirlos conserva los actuales y así
 * editar otro dato (o activar/inactivar) nunca pisa una asignación. Para otro
 * rol no se envían: el backend quita los grupos de quien deja de ser Nivel 2.
 */
function shiftGroupsPayload(user: Omit<User, "id"> | User) {
  if (user.role === CARGA_ROLE) {
    // Nivel 3: la restricción viaja sólo si la pantalla la cambió (`undefined` =
    // conservarla: un formulario viejo nunca pisa permisos); los grupos, sólo si
    // se tocaron y la restricción no se está quitando.
    return {
      ...(user.shiftGroupScopeRestricted !== undefined ? { shiftGroupScopeRestricted: user.shiftGroupScopeRestricted } : {}),
      ...(user.shiftGroupScopeRestricted !== false && user.shiftGroupIds !== undefined ? { shiftGroupIds: user.shiftGroupIds } : {}),
    };
  }
  return user.role === SUPERVISION_ROLE && user.shiftGroupIds !== undefined ? { shiftGroupIds: user.shiftGroupIds } : {};
}

/**
 * Lista completa de Nivel 3 supervisados: sólo la manda un Nivel 2 (el backend
 * reemplaza la anterior). Para otro rol no se envía: el backend limpia las
 * relaciones de quien deja de ser Nivel 2.
 */
function supervisionPayload(user: Omit<User, "id"> | User) {
  return user.role === SUPERVISION_ROLE ? { supervisedUserIds: user.supervisedUserIds ?? [] } : {};
}

function mapFromApi(item: ApiUser): User {
  const supervisedUsers = (item.supervisedUsers ?? []).map(mapSupervisionPerson);
  return {
    id: item.id,
    name: item.name,
    email: item.email,
    password: "",
    role: roleFromApi[item.role],
    status: statusFromApi(item.status),
    company: item.company?.name || "",
    sector: "",
    employeeId: item.employeeId || item.employee?.id || "",
    employeeName: item.employee ? `${item.employee.firstName} ${item.employee.lastName}` : "",
    supervisedUserIds: supervisedUsers.map((person) => person.id),
    supervisedUsers,
    supervisorUsers: (item.supervisorUsers ?? []).map(mapSupervisionPerson),
    shiftGroups: (item.shiftGroups ?? []).map(mapShiftGroup),
    shiftGroupScopeRestricted: item.shiftGroupScopeRestricted ?? false,
    inheritedShiftGroups: (item.inheritedShiftGroups ?? []).map((entry) => ({ group: mapShiftGroup(entry.group), viaSupervisors: entry.viaSupervisors })),
  };
}

async function resolveScope(user: Omit<User, "id"> | User) {
  const catalog = await orgStructureApiService.getCatalog().catch(() => null);
  return {
    companyId: user.company ? catalog?.companies.find((item) => item.name === user.company)?.id || null : null,
  };
}

export const userApiService = {
  // Listado completo explícito: la pantalla de Usuarios y la resolución de
  // responsables por nombre (employeeApiService) necesitan todos los usuarios;
  // antes GET /users sin take cortaba en silencio en el default 100.
  async getAll() {
    const rows = await collectAllPages("/users?take=200", (path) => apiRequest<ApiListResponse>(path));
    return rows.map(mapFromApi);
  },

  async getById(id: string) {
    const response = await apiRequest<ApiItemResponse>(`/users/${id}`);
    return mapFromApi(response.data);
  },

  async create(user: Omit<User, "id">) {
    const scope = await resolveScope(user);
    const response = await apiRequest<ApiItemResponse>("/users", {
      method: "POST",
      body: {
        name: user.name,
        email: user.email,
        password: user.password,
        role: roleToApi[user.role],
        status: statusToApi(user.status),
        companyId: scope.companyId,
        employeeId: user.employeeId || null,
        ...supervisionPayload(user),
        ...shiftGroupsPayload(user),
      },
      // El modal muestra el error en contexto: sin aviso global duplicado.
      silentErrors: true,
    });
    return mapFromApi(response.data);
  },

  /**
   * Sólo cambia el estado: no reenvía rol, supervisión, grupos ni restricción,
   * así una fila vieja de la lista nunca pisa permisos editados por otro.
   */
  async updateStatus(id: string, status: User["status"]) {
    const response = await apiRequest<ApiItemResponse>(`/users/${id}`, {
      method: "PATCH",
      body: { status: statusToApi(status) },
      silentErrors: true,
    });
    return mapFromApi(response.data);
  },

  async update(user: User) {
    const scope = await resolveScope(user);
    const response = await apiRequest<ApiItemResponse>(`/users/${user.id}`, {
      method: "PATCH",
      body: {
        name: user.name,
        email: user.email,
        role: roleToApi[user.role],
        status: statusToApi(user.status),
        companyId: scope.companyId,
        employeeId: user.employeeId || null,
        ...supervisionPayload(user),
        ...shiftGroupsPayload(user),
      },
      silentErrors: true,
    });
    return mapFromApi(response.data);
  },

  async resetPassword(id: string, password: string) {
    const response = await apiRequest<ApiItemResponse>(`/users/${id}/reset-password`, {
      method: "POST",
      body: { password },
      silentErrors: true,
    });
    return mapFromApi(response.data);
  },
};
