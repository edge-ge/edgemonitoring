---
name: resolved-alert-retention
description: Resolved-alert retention is env-configurable (RESOLVED_ALERT_RETENTION_DAYS, default 90) and covers ServerAlert, SharedHostingAlert, WebAppIncident
metadata:
  type: project
---

`RESOLVED_ALERT_RETENTION_DAYS` (env.ts, strict regex, int 7-3650, default 90, startup fails on invalid) drives one shared `purgeResolved()` in dataRetention.ts for the three alert tables (status="resolved" AND resolvedAt < cutoff; count logged first; batches of 1000). Migration `20261205140000_shared_hosting_alert_resolved_index` adds `SharedHostingAlert(status, resolvedAt)`.

**Why:** user decision: do NOT shrink retention in this release (production data is sacred; 14d would delete 76 days of history on first run). They want to see the new Alerts UI first, then flip the env var.

**How to apply:** never lower the default in code. Lowering = env change only, and it permanently deletes history on next run. 30d/7d windows are untouched by this rule. See [[self-clearing-alerts-schema]].
