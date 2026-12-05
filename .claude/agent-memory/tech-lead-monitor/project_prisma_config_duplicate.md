---
name: prod-prisma-config-duplicate
description: apps/api/prisma/prisma.config.ts looks like a stale duplicate but is what production actually boots with — do not delete it
metadata:
  type: project
---

There are two Prisma config files: `apps/api/prisma.config.ts` (used by local CLI work) and `apps/api/prisma/prisma.config.ts`. The second looks like a stale duplicate (it carries `earlyAccess: true` and a non-null-asserted `DATABASE_URL`) and has already been recommended for deletion once by a specialist as dead code.

**It is not dead.** `docker-compose.prod.yml:30` and `docker-compose.yml:29` both invoke `prisma migrate deploy --config prisma/prisma.config.ts` and `prisma db push --config prisma/prisma.config.ts`. Deleting it breaks container startup's schema step in production.

**Why:** the local-vs-container config split is invisible unless you read the compose command; a grep for usages from inside `apps/api` finds nothing, which is what makes it look safe to remove.

**How to apply:** treat it as load-bearing. If the duplication is ever cleaned up, change the compose command in the same commit and verify a container boot. Reject any "delete unused prisma config" suggestion that does not touch compose. See [[prod-migration-state-p3009]].
