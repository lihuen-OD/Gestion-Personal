import type { Prisma } from "@prisma/client";

/**
 * Filtros únicos de las excepciones individuales (EMPLOYEE_DAY_OFF.md §20).
 * Una fila WORKDAY ACTIVA quita un Descanso de rotación: nunca es un franco.
 * Todo lector de "¿tiene franco?" usa ACTIVE_DAY_OFF.
 */
export const ACTIVE_DAY_OFF = { status: "ACTIVO", kind: "DAY_OFF" } as const satisfies Prisma.EmployeeDayOffWhereInput;
export const ACTIVE_EXCEPTION = { status: "ACTIVO" } as const satisfies Prisma.EmployeeDayOffWhereInput;
