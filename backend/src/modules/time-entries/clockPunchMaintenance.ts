import { env } from "../../config/env";
import { errorCode } from "../../shared/errors/errorCode";
import { timeEntriesRepository } from "./timeEntries.repository";
import { notifyMissingExit } from "./timeEntries.service";
import { storageFilesRepository } from "../../shared/storage/storageFiles.repository";
import { runAttendanceInactivityCatchUp } from "./attendanceInactivityScheduler";
import { checkMissingExpectedEntries } from "./missingEntry.service";
import { runMissingEntryCatchUp } from "./missingEntryScheduler";
import { runFlexibleShadowEvaluations, runFlexibleShiftEvaluations } from "../shifts/flexibleShiftEvaluation.service";
import { checkMissingOutRisk } from "../shifts/openShiftMonitor.service";
import { clockDevicesService } from "../clock-devices/clockDevices.service";
import { processStorageArchiveBatch } from "../../shared/storage/storageArchive.worker";
import { withRootTransferScope, withTransferScope } from "../../shared/observability/networkTransferMetrics";

let running = false;
let lastOrphanCount: number | undefined;

export async function maintainClockPunchAttempts() {
  if (running) return;
  running = true;
  // NT1: alcance de medición del tick (no-op con la medición apagada).
  await withRootTransferScope("maintenance", runMaintenanceTick);
}

async function runMaintenanceTick() {
  try {
    const now = Date.now();
    const expiredShifts = await withTransferScope("expireOpenWorkShifts", () => timeEntriesRepository.expireOpenWorkShifts(new Date(now)));
    if (expiredShifts.count > 0) {
      console.warn("CLOCK_WORK_SHIFTS_MISSING_EXIT", {
        severity: "warning",
        count: expiredShifts.count,
        rule: "ZERO_HOURS_REQUIRES_REVIEW",
      });
      for (const item of expiredShifts.items) {
        try {
          await withTransferScope("notifyMissingExit", () => notifyMissingExit(item.employeeId, item.workShiftId, item.startAt));
        } catch (error) {
          console.error("CLOCK_WORK_SHIFT_NOTIFY_FAILED", {
            severity: "critical",
            workShiftId: item.workShiftId,
            code: errorCode(error),
          });
        }
      }
    }
    try {
      await withTransferScope("checkMissingOutRisk", () => checkMissingOutRisk(new Date(now)));
    } catch (error) {
      console.error("CLOCK_MISSING_OUT_RISK_CHECK_FAILED", {
        severity: "critical",
        code: errorCode(error),
      });
    }

    // Etapa 15M.19B: falta de ingreso intradía — reutiliza este mismo
    // scheduler de 60s (sin setInterval nuevo). No gatea por hora del día:
    // resolveWorkObligationCandidates/isToleranceExpired ya deciden por sí
    // solos si hay algo que hacer, y la idempotencia de
    // AttendanceInactivityIncident hace seguro reevaluar cada tick.
    let missingEntryChecked = false;
    try {
      const missingEntry = await withTransferScope("checkMissingExpectedEntries", () => checkMissingExpectedEntries(new Date(now)));
      if (missingEntry.created > 0 || missingEntry.resolved > 0) {
        console.info("MISSING_EXPECTED_ENTRY_CHECKED", missingEntry);
      }
      missingEntryChecked = true;
    } catch (error) {
      console.error("MISSING_EXPECTED_ENTRY_CHECK_FAILED", {
        severity: "critical",
        code: errorCode(error),
      });
    }

    // Evaluación diferida de los grupos flexibles
    // (SMART_ATTENDANCE_NOTIFICATIONS.md §B). Después de vencer jornadas abiertas.
    try {
      const flexible = await withTransferScope("flexibleShiftEvaluations", () => runFlexibleShiftEvaluations(new Date(now)));
      if (flexible.evaluated > 0 || flexible.failed > 0) console.info("FLEXIBLE_SHIFT_EVALUATED", flexible);
    } catch (error) {
      console.error("FLEXIBLE_SHIFT_EVALUATION_RUN_FAILED", {
        severity: "critical",
        code: errorCode(error),
      });
    }

    const expired = await withTransferScope("expireClockPunchAttempts", () => timeEntriesRepository.expireClockPunchAttempts(
      new Date(now - env.CLOCK_ATTEMPT_PROCESSING_TTL_MS),
    ));
    if (expired.count > 0) {
      console.error("CLOCK_ATTEMPTS_PROCESSING_EXPIRED", {
        severity: "critical",
        count: expired.count,
        processingTtlMs: env.CLOCK_ATTEMPT_PROCESSING_TTL_MS,
      });
    }

    const removed = await withTransferScope("deleteClockPunchAttempts", () => timeEntriesRepository.deleteClockPunchAttempts(
      new Date(now - env.CLOCK_ATTEMPT_RETENTION_DAYS * 24 * 60 * 60 * 1000),
    ));
    if (removed.count > 0) {
      console.info("CLOCK_ATTEMPTS_RETENTION_APPLIED", {
        count: removed.count,
        retentionDays: env.CLOCK_ATTEMPT_RETENTION_DAYS,
      });
    }

    // F9: solicitudes PENDING de dispositivos abandonadas (criterios en
    // clockDevicesService.cleanupStalePending). Un error acá no corta el tick.
    try {
      const pendingCleanup = await withTransferScope("cleanupStalePendingDevices", () => clockDevicesService.cleanupStalePending(new Date(now)));
      if (pendingCleanup.deleted > 0) console.info("CLOCK_DEVICE_STALE_PENDING_DELETED", pendingCleanup);
    } catch (error) {
      console.error("CLOCK_DEVICE_STALE_PENDING_CLEANUP_FAILED", {
        severity: "warning",
        error: error instanceof Error ? error.message : String(error),
      });
    }

    const orphanCount = await withTransferScope("countUnlinkedPunchEvidence", () => storageFilesRepository.countUnlinkedPunchEvidence(
      new Date(now - Math.max(env.CLOCK_ATTEMPT_PROCESSING_TTL_MS, 10 * 60 * 1000)),
    ));
    if (orphanCount > 0 && orphanCount !== lastOrphanCount) {
      console.error("CLOCK_STORAGE_ORPHAN_EVIDENCE_DETECTED", {
        severity: "critical",
        count: orphanCount,
      });
    }
    lastOrphanCount = orphanCount;

    try {
      const catchUp = await withTransferScope("attendanceInactivityCatchUp", () => runAttendanceInactivityCatchUp(new Date()));
      if (catchUp.detectedTotal > 0 || catchUp.ranDates.length > 0) {
        console.info("ATTENDANCE_INACTIVITY_DETECTED", catchUp);
      }
    } catch (error) {
      console.error("ATTENDANCE_INACTIVITY_CATCHUP_FAILED", {
        severity: "critical",
        code: errorCode(error),
      });
    }

    // Etapa 15M.19F: catch-up de falta de ingreso para días anteriores ya
    // elapsados — checkpoint propio, independiente del de inactividad diaria
    // de arriba (ver missingEntryScheduler.ts).
    try {
      const missingEntryCatchUp = await withTransferScope("missingEntryCatchUp", () => runMissingEntryCatchUp(new Date()));
      if (missingEntryCatchUp.detectedTotal > 0 || missingEntryCatchUp.ranDates.length > 0 || missingEntryCatchUp.bootstrapped) {
        console.info("MISSING_ENTRY_CATCHUP_CHECKED", missingEntryCatchUp);
      }
    } catch (error) {
      console.error("MISSING_ENTRY_CATCHUP_FAILED", {
        severity: "critical",
        code: errorCode(error),
      });
    }

    // Sombra: compara con lo que generaron los pasos de arriba, así que va
    // después de todos; ninguno la espera. Cada fecha exige además que los dos
    // catch-up la hayan terminado (sus puntos de control), en éste u otro tick.
    if (missingEntryChecked) await withTransferScope("flexibleShiftShadow", () => runFlexibleShadowEvaluations(new Date(now)));

    // F12-PERF-4: archivo a Google Drive al final del tick — sus uploads
    // (segundos cada uno) nunca demoran los chequeos de asistencia de arriba.
    try {
      await withTransferScope("storageArchiveBatch", () => processStorageArchiveBatch());
    } catch (error) {
      console.error("STORAGE_ARCHIVE_BATCH_FAILED", {
        severity: "critical",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  } catch (error) {
    console.error("CLOCK_ATTEMPT_MAINTENANCE_FAILED", {
      severity: "critical",
      error: error instanceof Error ? error.message : String(error),
    });
  } finally {
    running = false;
  }
}

export function startClockPunchMaintenance() {
  void maintainClockPunchAttempts();
  const timer = setInterval(() => void maintainClockPunchAttempts(), env.CLOCK_ATTEMPT_MAINTENANCE_INTERVAL_MS);
  timer.unref();
}
