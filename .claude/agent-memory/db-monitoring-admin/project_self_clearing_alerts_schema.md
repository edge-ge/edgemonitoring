---
name: self-clearing-alerts-schema
description: Migration 20261205105749 - ServerAlert recovery columns + WebAppIncident model; Prisma redefine-table trap and one-open-incident invariant
metadata:
  type: project
---

Migration `20261205105749_self_clearing_alerts_webapp_incident` adds ServerAlert.resolvedReason/healthyStreak/recoveryNotifiedAt + index [status,resolvedAt], and new WebAppIncident table (status "open"|"resolved").

**Why:** self-clearing alerts + "service restored" emails; prior auto-resolve had no debounce and uptime had no incident entity.

**How to apply:**
- `prisma migrate dev` emitted a DROP TABLE/RENAME redefine of ServerAlert for the NOT NULL DEFAULT column; the SQL was hand-rewritten to ALTER TABLE ADD COLUMN (prod data is sacred). Always inspect generated SQL for "RedefineTables" and rewrite; verify with `prisma migrate diff --from-config-datasource --to-schema ... --exit-code` that no drift remains.
- At most one open WebAppIncident per webAppId is app-enforced (no partial unique index in SQLite).
- Prisma is 7.10.1; the live config is apps/api/prisma.config.ts (apps/api/prisma/prisma.config.ts is a stale duplicate with earlyAccess).
- rollback.sql sits beside migration.sql (not run by Prisma); needs SQLite >= 3.35.
