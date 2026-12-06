---
name: prod-migration-state-p3009
description: Prod DB has never had a Prisma migration applied; schema is maintained by `db push` fallback, and _prisma_migrations holds one failed _init row (P3009)
metadata:
  type: project
---

Production (`monitoring.edge.ge`, 46.224.152.2) has **never successfully applied a Prisma migration**. Verified read-only 2026-12-05: `_prisma_migrations` contains exactly ONE row — `20251213112833_init`, `finished_at` NULL, `applied_steps_count` 0 — so `prisma migrate deploy` fails with **P3009** on every container start and refuses to apply anything.

The schema is nonetheless current because `docker-compose.prod.yml` runs:
`npx prisma migrate deploy --config prisma/prisma.config.ts || npx prisma db push --config prisma/prisma.config.ts; node dist/index.js`
`db push` reconciles the schema declaratively each boot, which is why prod has looked healthy for months.

**Why:** the drift is total, not off-by-one — Prisma believes zero of the 25+ migrations are applied. So the fix is a **baseline** (`migrate resolve --applied` across the applied set), not just resolving `_init`. Resolving only `_init` would make Prisma try to replay migrations 2..N against a schema that already has those objects.

**How to apply:** never treat a green deploy as proof a migration ran — verify the actual columns/tables afterwards. Migration *files* do not execute on prod; only what a declarative diff of `schema.prisma` infers does, so never put a data backfill or custom SQL in a migration and expect it to run. Any P3009 cleanup is its own isolated change with a verified `.db` backup first, never folded into a feature deploy.

Two live landmines in that same command: it uses `;` not `&&` before `node`, so **the app boots even if both migrate and push fail** (it would then run against a stale schema); and a `db push` needing a destructive change refuses without `--accept-data-loss`, which is exactly the case that would silently boot against the wrong schema. Keep migrations purely additive. See [[prod-prisma-config-duplicate]].
