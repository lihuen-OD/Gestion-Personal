-- Notificaciones de asistencia agrupadas por destinatario, legajo y jornada
-- operativa (docs/decisions/SMART_ATTENDANCE_NOTIFICATIONS.md). Aditiva: no
-- fusiona ni borra avisos existentes (quedan con "operationalDate" NULL).
BEGIN;

-- AlterTable
ALTER TABLE "SystemNotification" ADD COLUMN     "lastActivityAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
ADD COLUMN     "operationalDate" DATE,
ADD COLUMN     "revision" INTEGER NOT NULL DEFAULT 1;

-- Los avisos previos conservan su lugar: hasta hoy se ordenaban por "eventAt".
UPDATE "SystemNotification" SET "lastActivityAt" = "eventAt";

-- CreateTable
CREATE TABLE "SystemNotificationIncident" (
    "id" TEXT NOT NULL,
    "notificationId" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "priority" TEXT NOT NULL DEFAULT 'NORMAL',
    "title" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "entityType" TEXT NOT NULL,
    "entityId" TEXT NOT NULL,
    "link" TEXT,
    "eventAt" TIMESTAMPTZ(3) NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "SystemNotificationIncident_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "SystemNotificationIncident_entityType_entityId_idx" ON "SystemNotificationIncident"("entityType", "entityId");

-- CreateIndex
CREATE UNIQUE INDEX "SystemNotificationIncident_notificationId_entityType_entity_key" ON "SystemNotificationIncident"("notificationId", "entityType", "entityId");

-- CreateIndex
CREATE INDEX "SystemNotification_recipientUserId_status_lastActivityAt_idx" ON "SystemNotification"("recipientUserId", "status", "lastActivityAt");

-- CreateIndex
CREATE INDEX "SystemNotification_recipientUserId_lastActivityAt_idx" ON "SystemNotification"("recipientUserId", "lastActivityAt");

-- CreateIndex
CREATE UNIQUE INDEX "SystemNotification_recipientUserId_entityType_entityId_oper_key" ON "SystemNotification"("recipientUserId", "entityType", "entityId", "operationalDate");

-- AddForeignKey
ALTER TABLE "SystemNotificationIncident" ADD CONSTRAINT "SystemNotificationIncident_notificationId_fkey" FOREIGN KEY ("notificationId") REFERENCES "SystemNotification"("id") ON DELETE CASCADE ON UPDATE CASCADE;

COMMIT;
