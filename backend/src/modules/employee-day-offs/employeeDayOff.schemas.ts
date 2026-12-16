import { z } from "zod";

// Fecha calendario estricta "YYYY-MM-DD" (nunca un instante): el franco es de
// un día, igual que `EmployeeDayOff.date @db.Date`. zod sigue evaluando el
// refine aunque falle el regex: se valida todo junto para que un valor mal
// formado sea un 400, nunca un RangeError.
const DATE_KEY = /^\d{4}-\d{2}-\d{2}$/;
const dateKeySchema = z.string().refine((value) => {
  if (!DATE_KEY.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}, "Usá una fecha válida con formato AAAA-MM-DD");

export const employeeDayOffStatusSchema = z.enum(["ACTIVO", "CANCELADO"]);

export const listEmployeeDayOffsQuerySchema = z.object({
  period: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
  status: employeeDayOffStatusSchema.optional(),
  page: z.coerce.number().int().positive().max(10000).default(1),
  take: z.coerce.number().int().positive().max(500).default(200),
});

// Modal "Gestionar francos": personas activas del alcance para una fecha.
export const employeeDayOffsByDateQuerySchema = z.object({
  date: dateKeySchema,
  search: z.string().trim().max(100).optional(),
  employeeId: z.string().uuid().optional(),
  page: z.coerce.number().int().positive().max(10000).default(1),
  take: z.coerce.number().int().positive().max(200).default(50),
});

// Horario del día al quitar un franco de rotación: 0..N turnos en orden (sin
// turnos, trabaja sin horario programado). EMPLOYEE_DAY_OFF.md §20.
const blocksSchema = z.array(z.object({ shiftTemplateId: z.string().uuid() })).max(10).default([]);
const notesSchema = z.string().trim().max(500).nullable().optional();

// Estado deseado de (persona, fecha): `dayOff` true = franco, false = sin
// franco. Cada ítem es independiente; un ítem que ya está en ese estado no
// escribe ni audita. Sin `notes` se conserva la nota guardada.
const employeeDayOffItemSchema = z.object({
  employeeId: z.string().uuid(),
  dayOff: z.boolean(),
  blocks: blocksSchema,
  notes: notesSchema,
});

export const saveEmployeeDayOffsSchema = z.object({
  date: dateKeySchema,
  employees: z.array(employeeDayOffItemSchema).min(1).max(500),
});

// Traslado atómico: `fromDate` deja de ser franco (con horario opcional si era
// un descanso de rotación) y `toDate` pasa a ser franco.
export const transferEmployeeDayOffSchema = z
  .object({ employeeId: z.string().uuid(), fromDate: dateKeySchema, toDate: dateKeySchema, blocks: blocksSchema, notes: notesSchema })
  .refine((value) => value.fromDate !== value.toDate, { message: "El franco se traslada a otra fecha", path: ["toDate"] });

export type ListEmployeeDayOffsQuery = z.infer<typeof listEmployeeDayOffsQuerySchema>;
export type EmployeeDayOffsByDateQuery = z.infer<typeof employeeDayOffsByDateQuerySchema>;
export type SaveEmployeeDayOffsInput = z.infer<typeof saveEmployeeDayOffsSchema>;
export type TransferEmployeeDayOffInput = z.infer<typeof transferEmployeeDayOffSchema>;
