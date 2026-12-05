-- Additive only: one index, no table rewrite, no data change.
-- Supports the resolved-alert retention rule in dataRetention.ts
-- (status = 'resolved' AND resolvedAt < cutoff) on SharedHostingAlert.

-- CreateIndex
CREATE INDEX "SharedHostingAlert_status_resolvedAt_idx" ON "SharedHostingAlert"("status", "resolvedAt");
