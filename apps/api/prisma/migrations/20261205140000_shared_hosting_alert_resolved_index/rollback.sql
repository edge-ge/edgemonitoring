-- MANUAL ROLLBACK for 20261205140000_shared_hosting_alert_resolved_index
-- NOT run by Prisma (only migration.sql is). Drops the index only; no data is touched.
-- Safe at any time: the app works without the index (the retention query just gets slower).
--
--   sqlite3 /data/edge-monitoring.db < rollback.sql

DROP INDEX IF EXISTS "SharedHostingAlert_status_resolvedAt_idx";
