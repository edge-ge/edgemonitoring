-- CreateTable
CREATE TABLE "WebAppIncident" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "webAppId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'open',
    "triggeredAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolvedAt" DATETIME,
    "resolvedReason" TEXT,
    "resolvedById" TEXT,
    "healthyStreak" INTEGER NOT NULL DEFAULT 0,
    "httpStatus" INTEGER,
    "error" TEXT,
    "lastNotifiedAt" DATETIME,
    "notificationCount" INTEGER NOT NULL DEFAULT 0,
    "recoveryNotifiedAt" DATETIME,
    CONSTRAINT "WebAppIncident_webAppId_fkey" FOREIGN KEY ("webAppId") REFERENCES "WebApp" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "WebAppIncident_resolvedById_fkey" FOREIGN KEY ("resolvedById") REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- AlterTable: ServerAlert (additive ADD COLUMN only; every column is nullable or has a constant default,
-- so the previous API image can keep INSERTing without naming them).
ALTER TABLE "ServerAlert" ADD COLUMN "resolvedReason" TEXT;
ALTER TABLE "ServerAlert" ADD COLUMN "healthyStreak" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "ServerAlert" ADD COLUMN "recoveryNotifiedAt" DATETIME;

-- CreateIndex
CREATE INDEX "ServerAlert_status_resolvedAt_idx" ON "ServerAlert"("status", "resolvedAt");

-- CreateIndex
CREATE INDEX "WebAppIncident_webAppId_status_idx" ON "WebAppIncident"("webAppId", "status");

-- CreateIndex
CREATE INDEX "WebAppIncident_status_triggeredAt_idx" ON "WebAppIncident"("status", "triggeredAt");

-- CreateIndex
CREATE INDEX "WebAppIncident_status_resolvedAt_idx" ON "WebAppIncident"("status", "resolvedAt");
