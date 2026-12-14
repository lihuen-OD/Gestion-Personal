import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import type { DayOffAccounting } from "../employee-day-offs/employeeDayOffAccounting";
import { accountingBreakdownSelect, isDayOffExcludedBreakdown, toAccountingBreakdown } from "../time-entries/workedTimeAccounting";

export const conceptEditSelect = {
  ...accountingBreakdownSelect,
  id: true,
  status: true,
  updatedAt: true,
} satisfies Prisma.HourConceptBreakdownSelect;

type ConceptEditRow = Parameters<typeof toAccountingBreakdown>[0] & {
  id?: string;
  status?: string;
  updatedAt?: Date;
};

export function conceptEditRevision(rows: ConceptEditRow[], dayOffs: DayOffAccounting, shiftIds: readonly string[]) {
  const composition = rows.map((row) => JSON.stringify([
    row.source,
    row.workShiftId,
    row.minutes,
    row.startAt,
    row.endAt,
    row.status,
    Number(row.appliedMultiplier ?? 1),
    isDayOffExcludedBreakdown(toAccountingBreakdown(row), dayOffs),
    // Motor B recrea sus filas aun cuando el cálculo sea idéntico.
    row.source === "MANUAL" ? [row.id, row.updatedAt, row.manualCorrection?.coveredShifts.map((shift) => shift.workShiftId).sort()] : null,
  ])).sort();
  return createHash("sha256").update(JSON.stringify([shiftIds, composition])).digest("hex");
}
