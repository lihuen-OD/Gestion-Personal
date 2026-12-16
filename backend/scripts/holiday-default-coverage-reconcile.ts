/**
 * Transición de la cobertura de novedades a la convocatoria por defecto
 * (docs/decisions/HOLIDAY_DEFAULT_CONVOCATION.md §6). Dry-run salvo --apply.
 *
 *   npm run novelties:coverage:holiday-default
 *   npm run novelties:coverage:holiday-default -- --apply --backup=<archivo nuevo, fuera del repo>
 *   (base no local) -- --target=<host>/<base>
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { prisma } from "../src/shared/prisma/client";
import { assertTransitionTarget, findTransitionHolidays, readTransitionCoverage, resolveBackupPath, reconcileHolidayDefaultCoverage } from "../src/modules/novelties/holidayDefaultCoverageTransition";

const argument = (name: string) => process.argv.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);

async function main() {
  const target = assertTransitionTarget(process.env.DATABASE_URL, argument("target"));
  const apply = process.argv.includes("--apply");
  const requestedBackup = argument("backup");
  if (apply && !requestedBackup) throw new Error("--apply requiere --backup=<archivo.json>.");
  const backup = requestedBackup ? resolveBackupPath(requestedBackup, join(__dirname, "../..")) : undefined;
  const holidays = await findTransitionHolidays();
  if (apply) writeFileSync(backup!, JSON.stringify({ createdAt: new Date().toISOString(), target, holidays, rows: await readTransitionCoverage(holidays) }, null, 2), { mode: 0o600, flag: "wx" });
  const report = await reconcileHolidayDefaultCoverage(holidays, apply);
  console.log(JSON.stringify({ target, ...report, ...(apply ? { backup } : {}) }, null, 2));
  if (report.failures.length) process.exitCode = 1;
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
