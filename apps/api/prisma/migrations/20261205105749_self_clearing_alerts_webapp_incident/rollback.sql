-- MANUAL ROLLBACK for 20261205105749_self_clearing_alerts_webapp_incident
-- NOT run by Prisma (only migration.sql is). Emergency/dev use only.
--
-- Normal rollback is "redeploy the previous API image": the old code never names the new columns,
-- and all of them are nullable or defaulted, so it boots and writes fine on the migrated schema.
-- Run this script only if the schema itself must be reverted. It DISCARDS all WebAppIncident rows and
-- the three new ServerAlert columns. Take a copy of the DB file first (sqlite3 .backup).
--
-- Requires SQLite >= 3.35 (ALTER TABLE ... DROP COLUMN). A column cannot be dropped while indexed,
-- so the index is dropped first.
--
--   sqlite3 /data/edge-monitoring.db < rollback.sql

BEGIN;

DROP INDEX IF EXISTS "ServerAlert_status_resolvedAt_idx";
ALTER TABLE "ServerAlert" DROP COLUMN "recoveryNotifiedAt";
ALTER TABLE "ServerAlert" DROP COLUMN "healthyStreak";
ALTER TABLE "ServerAlert" DROP COLUMN "resolvedReason";

DROP INDEX IF EXISTS "WebAppIncident_status_resolvedAt_idx";
DROP INDEX IF EXISTS "WebAppIncident_status_triggeredAt_idx";
DROP INDEX IF EXISTS "WebAppIncident_webAppId_status_idx";
DROP TABLE IF EXISTS "WebAppIncident";

-- Forget the migration so a later `prisma migrate deploy` re-applies it cleanly.
DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261205105749_self_clearing_alerts_webapp_incident';

COMMIT;
