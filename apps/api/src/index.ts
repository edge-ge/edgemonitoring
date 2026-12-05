import Fastify from "fastify";
import cors from "@fastify/cors";
import sensible from "@fastify/sensible";
import { z } from "zod";
import { prisma } from "./db.js";
import { getEnv } from "./env.js";
import { getAgentKeyHash } from "./auth.js";
import { generateApiKey, hashApiKey } from "./security.js";
import { startUptimeScheduler, startDomainScheduler, startSharedHostingSyncScheduler } from "./scheduler.js";
import { getSslStatus } from "./domainChecker.js";
import { probeOverSsh, openSshSession } from "./sshProbe.js";
import { decryptString, encryptString } from "./cryptoBox.js";
import { installAgentOverSsh } from "./agentInstaller.js";
import {
  detectHostStack,
  resolveMonitoringMode,
  HostStackDetectTimeoutError,
} from "./services/hostStackDetector.js";
import { authRoutes } from "./routes/auth.js";
import { usersRoutes } from "./routes/users.js";
import { settingsRoutes } from "./routes/settings.js";
import { serverAlertsRoutes } from "./routes/serverAlerts.js";
import { profileRoutes } from "./routes/profile.js";
import { passkeyRoutes } from "./routes/passkeys.js";
import { sharedHostingServerRoutes } from "./routes/sharedHostingServers.js";
import { adminDbHealthRoutes } from "./routes/adminDbHealth.js";
import { agentInstallSettingsRoutes } from "./routes/agentInstallSettings.js";
import { brandingRoutes, ensureBrandingDir } from "./routes/branding.js";
import { manifestRoutes } from "./routes/manifest.js";
import { cleanExpiredSessions } from "./services/userAuth.js";
import { startServerAlertScheduler } from "./serverAlertScheduler.js";
import { runAlertBackfill } from "./services/alertBackfill.js";
import { setBackfillState } from "./services/alertRecovery.js";
import { incidentsRoutes } from "./routes/incidents.js";
import { startSshPollScheduler } from "./services/sshPollScheduler.js";
import { seedDevAdmin } from "./seed.js";
import { startDataRetention } from "./dataRetention.js";
import { routeGuardPlugin } from "./plugins/routeGuard.js";
import { rateLimiterPlugin } from "./plugins/rateLimiter.js";
import { errorHandlerPlugin } from "./plugins/errorHandler.js";
import { issueTicket, consumeTicket } from "./services/sseTickets.js";

const env = getEnv();
// trustProxy is a CIDR allow-list (never `true`, never a number): only
// X-Forwarded-For entries appended by our own nginx are trusted, so a forged
// client XFF cannot change req.ip. Empty string disables (XFF ignored).
const app = Fastify({ logger: true, trustProxy: env.TRUST_PROXY_CIDRS || false });

await app.register(cors, { origin: true });
await app.register(sensible);
await app.register(errorHandlerPlugin);

// Security plugins — rate limiter first so 429 fires before auth check
await app.register(rateLimiterPlugin);
await app.register(routeGuardPlugin);

// Register auth and settings routes
await app.register(authRoutes);
await app.register(usersRoutes);
await app.register(settingsRoutes);
await app.register(serverAlertsRoutes);
await app.register(incidentsRoutes);
await app.register(profileRoutes);
await app.register(passkeyRoutes);
await app.register(sharedHostingServerRoutes);
await app.register(adminDbHealthRoutes);
await app.register(agentInstallSettingsRoutes);
await app.register(brandingRoutes);
await app.register(manifestRoutes);

// Defense-in-depth: ensure /data/branding exists and is writable at boot
await ensureBrandingDir();

// Clean expired sessions periodically (every hour)
setInterval(() => {
  cleanExpiredSessions().catch(() => {});
}, 60 * 60 * 1000);

// Data retention: 30-day cleanup for all high-volume tables (batched deletes)
startDataRetention(prisma, app.log);

app.get("/health", async () => ({ ok: true }));

app.get("/servers", async () => {
  const servers = await prisma.server.findMany({ orderBy: { createdAt: "desc" } });
  return servers.map((s) => ({
    id: s.id,
    name: s.name,
    ip: s.ip,
    vendor: s.vendor,
    specs: s.specs,
    sshUser: s.sshUser,
    sshPort: s.sshPort,
    sshKeyId: s.sshKeyId,
    monitoringMode: s.monitoringMode,
    lastSeenAt: s.lastSeenAt,
    createdAt: s.createdAt
  }));
});

app.get("/servers/dashboard", async (req) => {
  const query = z
    .object({
      page: z.coerce.number().int().min(1).default(1),
      limit: z.coerce.number().int().min(1).max(100).default(20)
    })
    .parse(req.query);

  const now = Date.now();
  const activeWindowMs = 5 * 60 * 1000;
  const activeThreshold = new Date(now - activeWindowMs);
  const since12h = new Date(now - 12 * 60 * 60 * 1000);
  const bucketMs = 30 * 60 * 1000; // 30-minute buckets for 12 hours = 24 buckets

  const [totalCount, activeCount, servers] = await Promise.all([
    prisma.server.count(),
    prisma.server.count({ where: { lastSeenAt: { gte: activeThreshold } } }),
    prisma.server.findMany({
      orderBy: { createdAt: "desc" },
      skip: (query.page - 1) * query.limit,
      take: query.limit
    })
  ]);

  const serverIds = servers.map((s) => s.id);

  // Fetch agent report presence for the last 12h (used to determine whether the
  // server has been active at all, and to fill buckets where no offline alert exists).
  const reports = await prisma.serverReport.findMany({
    where: {
      serverId: { in: serverIds },
      reportedAt: { gte: since12h }
    },
    orderBy: { reportedAt: "asc" },
    select: { serverId: true, reportedAt: true }
  });

  // Historical downtime: includes resolved alerts. Do not add status:"active" filter —
  // see EMS bug repro: resolving alerts collapsed chart to 100%.
  //
  // We fetch ALL offline alerts (active + resolved) whose downtime window overlaps the
  // last 12h. Each alert contributes a downtime window of [triggeredAt, resolvedAt ?? now].
  // A bucket is "down" if any offline alert window overlaps with it, regardless of whether
  // the alert has since been resolved. This makes the metric immutable with respect to
  // alert resolution: resolving an alert does not alter historical availability values.
  const offlineAlerts = await prisma.serverAlert.findMany({
    where: {
      serverId: { in: serverIds },
      type: "offline",
      // Include any alert whose downtime window might touch the 12h window:
      // alerts triggered before the window end (now) AND not yet resolved before the window start.
      triggeredAt: { lte: new Date(now) },
      OR: [
        { resolvedAt: null },              // still active — downtime extends to now
        { resolvedAt: { gte: since12h } }  // resolved but downtime ended within or after the window
      ]
    },
    select: { serverId: true, triggeredAt: true, resolvedAt: true }
  });

  // Group report timestamps by server
  const reportsByServer = new Map<string, Date[]>();
  for (const r of reports) {
    const arr = reportsByServer.get(r.serverId) ?? [];
    arr.push(r.reportedAt);
    reportsByServer.set(r.serverId, arr);
  }

  // Group offline alert windows by server
  const offlineWindowsByServer = new Map<string, Array<{ start: number; end: number }>>();
  for (const a of offlineAlerts) {
    const arr = offlineWindowsByServer.get(a.serverId) ?? [];
    arr.push({
      start: a.triggeredAt.getTime(),
      end: a.resolvedAt ? a.resolvedAt.getTime() : now
    });
    offlineWindowsByServer.set(a.serverId, arr);
  }

  // Build 24 buckets for last 12 hours
  const bucketCount = 24;
  const bucketStartTime = Math.floor(since12h.getTime() / bucketMs) * bucketMs;

  const serversWithUptime = servers.map((s) => {
    const serverReports = reportsByServer.get(s.id) ?? [];
    const offlineWindows = offlineWindowsByServer.get(s.id) ?? [];
    const isActive = s.lastSeenAt && s.lastSeenAt >= activeThreshold;

    // Build bucket array.
    //
    // Bucket logic (in priority order):
    //   1. If an offline alert window covers any part of this bucket → false (down).
    //      This is the authoritative historical signal: an offline alert was firing,
    //      meaning the server was confirmed offline during this period. Resolved alerts
    //      are included so this value does not change when an alert is resolved.
    //   2. If there was at least one agent report in this bucket → true (up).
    //   3. Otherwise → false (no data / unknown, displayed as grey in the UI).
    const buckets: boolean[] = [];
    for (let i = 0; i < bucketCount; i++) {
      const bucketStart = bucketStartTime + i * bucketMs;
      const bucketEnd = bucketStart + bucketMs;

      // Check for offline alert overlap: alert window [start, end) overlaps bucket [bucketStart, bucketEnd)
      const isDown = offlineWindows.some((w) => w.start < bucketEnd && w.end > bucketStart);
      if (isDown) {
        buckets.push(false);
        continue;
      }

      // No offline alert — fall back to report presence
      const hasReport = serverReports.some((r) => {
        const t = r.getTime();
        return t >= bucketStart && t < bucketEnd;
      });
      buckets.push(hasReport);
    }

    // Calculate uptime duration (how long since createdAt or first seen)
    const uptimeMs = s.lastSeenAt ? now - s.createdAt.getTime() : 0;

    return {
      id: s.id,
      name: s.name,
      ip: s.ip,
      vendor: s.vendor,
      isActive,
      lastSeenAt: s.lastSeenAt,
      createdAt: s.createdAt,
      uptimeMs,
      buckets // 24 booleans for last 12h (30-min each)
    };
  });

  return {
    generatedAt: new Date().toISOString(),
    pagination: {
      page: query.page,
      limit: query.limit,
      total: totalCount,
      totalPages: Math.ceil(totalCount / query.limit)
    },
    summary: {
      total: totalCount,
      active: activeCount,
      activeWindowSeconds: Math.floor(activeWindowMs / 1000)
    },
    servers: serversWithUptime
  };
});

app.get("/servers/:id", async (req) => {
  const params = z.object({ id: z.string().min(1) }).parse(req.params);

  const server = await prisma.server.findUnique({ where: { id: params.id } });
  if (!server) throw app.httpErrors.notFound("server-not-found");

  const latestReport = await prisma.serverReport.findFirst({ where: { serverId: server.id }, orderBy: { reportedAt: "desc" } });

  return {
    id: server.id,
    name: server.name,
    ip: server.ip,
    vendor: server.vendor,
    specs: server.specs,
    sshUser: server.sshUser,
    sshPort: server.sshPort,
    sshKeyId: server.sshKeyId,
    monitoringMode: server.monitoringMode,
    lastSeenAt: server.lastSeenAt,
    createdAt: server.createdAt,
    latestReport: latestReport ? { reportedAt: latestReport.reportedAt, payload: latestReport.payload } : null
  };
});

app.get("/servers/:id/metrics", async (req) => {
  const params = z.object({ id: z.string().min(1) }).parse(req.params);
  const query = z
    .object({
      days: z.coerce.number().int().min(1).max(30).default(1),
      stepMinutes: z.coerce.number().int().min(1).max(60).default(60)
    })
    .parse(req.query);

  const allowedDays = new Set([1, 5, 15, 30]);
  const allowedSteps = new Set([5, 15, 30, 60]);
  const days = allowedDays.has(query.days) ? query.days : 1;
  const stepMinutes = allowedSteps.has(query.stepMinutes) ? query.stepMinutes : 60;

  const server = await prisma.server.findUnique({ where: { id: params.id } });
  if (!server) throw app.httpErrors.notFound("server-not-found");

  const now = Date.now();
  const fromMs = now - days * 24 * 60 * 60 * 1000;
  const bucketMs = stepMinutes * 60 * 1000;
  const fromBucketMs = Math.floor(fromMs / bucketMs) * bucketMs;
  const toBucketMs = Math.floor(now / bucketMs) * bucketMs;

  const rows = await prisma.serverMetricMinute.findMany({
    where: {
      serverId: server.id,
      minuteStart: { gte: new Date(fromBucketMs) }
    },
    orderBy: { minuteStart: "asc" }
  });

  const seriesMap = new Map<number, { cpuSum: number; memSum: number; samples: number }>();
  for (const r of rows) {
    const t = r.minuteStart.getTime();
    const bucket = Math.floor(t / bucketMs) * bucketMs;
    const prev = seriesMap.get(bucket) ?? { cpuSum: 0, memSum: 0, samples: 0 };
    prev.cpuSum += r.cpuLoadSum;
    prev.memSum += r.memUsedPctSum;
    prev.samples += r.samples;
    seriesMap.set(bucket, prev);
  }

  const points: Array<{ t: string; cpuLoad: number | null; memUsedPct: number | null; samples: number }> = [];
  for (let t = fromBucketMs; t <= toBucketMs; t += bucketMs) {
    const agg = seriesMap.get(t);
    const samples = agg?.samples ?? 0;
    points.push({
      t: new Date(t).toISOString(),
      cpuLoad: samples === 0 ? null : agg!.cpuSum / samples,
      memUsedPct: samples === 0 ? null : agg!.memSum / samples,
      samples
    });
  }

  return {
    serverId: server.id,
    generatedAt: new Date().toISOString(),
    from: new Date(fromBucketMs).toISOString(),
    to: new Date(toBucketMs).toISOString(),
    days,
    stepMinutes,
    points
  };
});

// Get endpoints (webapps) for a specific server
app.get("/servers/:id/endpoints", async (req) => {
  const params = z.object({ id: z.string().min(1) }).parse(req.params);

  const server = await prisma.server.findUnique({ where: { id: params.id } });
  if (!server) throw app.httpErrors.notFound("server-not-found");

  const now = Date.now();
  const since24h = new Date(now - 24 * 60 * 60 * 1000);
  const since12h = new Date(now - 12 * 60 * 60 * 1000);
  const bucketMs = 30 * 60 * 1000; // 30-minute buckets

  const endpoints = await prisma.webApp.findMany({
    where: { serverId: server.id },
    orderBy: { createdAt: "desc" }
  });

  const endpointsWithStats = await Promise.all(
    endpoints.map(async (e) => {
      const lastCheck = await prisma.uptimeCheckResult.findFirst({
        where: { webAppId: e.id },
        orderBy: { checkedAt: "desc" }
      });

      const [total24h, ok24h] = await Promise.all([
        prisma.uptimeCheckResult.count({ where: { webAppId: e.id, checkedAt: { gte: since24h } } }),
        prisma.uptimeCheckResult.count({ where: { webAppId: e.id, checkedAt: { gte: since24h }, ok: true } })
      ]);

      // Build 24 buckets for last 12 hours
      const checks12h = await prisma.uptimeCheckResult.findMany({
        where: { webAppId: e.id, checkedAt: { gte: since12h } },
        orderBy: { checkedAt: "asc" },
        select: { checkedAt: true, ok: true }
      });

      const bucketCount = 24;
      const bucketStartTime = Math.floor(since12h.getTime() / bucketMs) * bucketMs;
      const buckets: (boolean | null)[] = [];

      for (let i = 0; i < bucketCount; i++) {
        const bucketStart = bucketStartTime + i * bucketMs;
        const bucketEnd = bucketStart + bucketMs;
        const checksInBucket = checks12h.filter((c) => {
          const t = c.checkedAt.getTime();
          return t >= bucketStart && t < bucketEnd;
        });

        if (checksInBucket.length === 0) {
          buckets.push(null); // No data
        } else {
          buckets.push(checksInBucket.every((c) => c.ok)); // true if all ok, false if any failed
        }
      }

      return {
        id: e.id,
        name: e.name,
        url: e.url,
        enabled: e.enabled,
        createdAt: e.createdAt,
        lastCheck: lastCheck
          ? {
              checkedAt: lastCheck.checkedAt,
              ok: lastCheck.ok,
              httpStatus: lastCheck.httpStatus,
              responseTimeMs: lastCheck.responseTimeMs,
              error: lastCheck.error
            }
          : null,
        uptime24h: total24h === 0 ? null : ok24h / total24h,
        buckets // 24 buckets for last 12h (null = no data, true = up, false = down)
      };
    })
  );

  return {
    serverId: server.id,
    endpoints: endpointsWithStats
  };
});

// Issue a short-lived, single-use ticket that lets the browser open the SSE
// stream without an Authorization header.  The native EventSource API cannot
// send custom headers, so the client exchanges a Bearer token here for a
// 60-second ticket and then appends ?ticket=<value> to the stream URL.
//
// Auth: standard Bearer (routeGuard covers /servers/* automatically).
// Rate limit: falls under the default general rate limiter (100/min).
app.post("/servers/:id/stream-ticket", async (req, reply) => {
  const params = z.object({ id: z.string().min(1) }).parse(req.params);

  // Verify the server exists before issuing a ticket — prevents enumeration of
  // valid server IDs via the ticket endpoint.
  const server = await prisma.server.findUnique({ where: { id: params.id } });
  if (!server) throw app.httpErrors.notFound("server-not-found");

  // req.user is guaranteed to be set here because routeGuard ran requireAuth
  // for this /servers/* path.
  const userId = req.user!.id;

  const { ticket, expiresAt } = issueTicket(userId, server.id);

  app.log.info(
    { userId, serverId: server.id, expiresAt },
    "sse-ticket-issued"
  );

  return reply.status(200).send({
    ticket,
    expiresAt: expiresAt.toISOString()
  });
});

// Realtime: server report stream (SSE). Browser will auto-reconnect to keep the connection always up.
//
// Auth: two valid paths —
//   1. Standard Bearer token (routeGuard handles this for /servers/* routes).
//   2. ?ticket=<value>: a single-use SSE ticket issued by POST /servers/:id/stream-ticket.
//      The ticket path bypasses the Bearer check in routeGuard (see the surgical
//      exception there) and is validated + consumed here instead.
app.get("/servers/:id/stream", async (req, reply) => {
  const params = z.object({ id: z.string().min(1) }).parse(req.params);
  const query = z.object({ ticket: z.string().min(1).optional() }).parse(req.query);

  // --- Ticket-based auth (EventSource path) ---
  if (query.ticket !== undefined) {
    const result = consumeTicket(query.ticket, params.id);
    if (result.error !== null) {
      app.log.warn(
        { serverId: params.id, reason: result.error },
        "sse-ticket-rejected"
      );
      return reply.status(401).send({ error: "unauthorized", message: "Invalid or expired SSE ticket" });
    }
    // Ticket is valid and consumed; log who is connecting.
    app.log.info(
      { userId: result.data.userId, serverId: params.id },
      "sse-ticket-consumed"
    );
  }
  // --- Bearer auth path: routeGuard already ran requireAuth for /servers/* ---
  // No additional check needed here; req.user is already populated.

  const server = await prisma.server.findUnique({ where: { id: params.id } });
  if (!server) throw app.httpErrors.notFound("server-not-found");

  reply.raw.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no"
  });
  reply.hijack();

  let closed = false;
  req.raw.on("close", () => {
    closed = true;
  });

  const writeEvent = (event: string, data: unknown) => {
    if (closed) return;
    reply.raw.write(`event: ${event}\n`);
    reply.raw.write(`data: ${JSON.stringify(data)}\n\n`);
  };

  let lastReportAtMs = 0;

  const tick = async () => {
    if (closed) return;
    const latest = await prisma.serverReport.findFirst({ where: { serverId: server.id }, orderBy: { reportedAt: "desc" } });
    if (!latest) return;

    const t = latest.reportedAt.getTime();
    if (t <= lastReportAtMs) return;
    lastReportAtMs = t;

    writeEvent("report", {
      server: { id: server.id, name: server.name },
      reportedAt: latest.reportedAt.toISOString(),
      payload: latest.payload
    });
  };

  // Send a hello + first snapshot, then poll for new reports.
  writeEvent("hello", {
    server: { id: server.id, name: server.name },
    now: new Date().toISOString(),
    pollSeconds: 2
  });

  tick().catch(() => {
    // ignore
  });

  const poll = setInterval(() => {
    tick().catch(() => {
      // ignore
    });
  }, 2000);

  const keepAlive = setInterval(() => {
    if (closed) return;
    reply.raw.write(`: keepalive ${Date.now()}\n\n`);
  }, 15000);

  const cleanup = () => {
    clearInterval(poll);
    clearInterval(keepAlive);
    try {
      reply.raw.end();
    } catch {
      // ignore
    }
  };

  req.raw.on("close", cleanup);

  return reply;
});

function normalizeTargetToUrl(input: string): string {
  const trimmed = input.trim();
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  return new URL(withScheme).toString();
}

app.get("/webapps", async () => {
  const webapps = (await prisma.webApp.findMany({ include: { server: true } })) as unknown as Array<{
    id: string;
    name: string;
    url: string;
    enabled: boolean;
    serverId: string | null;
    server: { id: string; name: string } | null;
  }>;

  const now = Date.now();
  const since24h = new Date(now - 24 * 60 * 60 * 1000);
  const since7d = new Date(now - 7 * 24 * 60 * 60 * 1000);

  const withStats = await Promise.all(
    webapps.map(async (w) => {
      const last = await prisma.uptimeCheckResult.findFirst({
        where: { webAppId: w.id },
        orderBy: { checkedAt: "desc" }
      });

      const [c24, ok24] = await Promise.all([
        prisma.uptimeCheckResult.count({ where: { webAppId: w.id, checkedAt: { gte: since24h } } }),
        prisma.uptimeCheckResult.count({ where: { webAppId: w.id, checkedAt: { gte: since24h }, ok: true } })
      ]);
      const [c7, ok7] = await Promise.all([
        prisma.uptimeCheckResult.count({ where: { webAppId: w.id, checkedAt: { gte: since7d } } }),
        prisma.uptimeCheckResult.count({ where: { webAppId: w.id, checkedAt: { gte: since7d }, ok: true } })
      ]);

      const uptime24h = c24 === 0 ? null : ok24 / c24;
      const uptime7d = c7 === 0 ? null : ok7 / c7;

      return {
        id: w.id,
        name: w.name,
        url: w.url,
        enabled: w.enabled,
        server: w.server ? { id: w.server.id, name: w.server.name } : null,
        lastCheck: last
          ? {
              checkedAt: last.checkedAt,
              ok: last.ok,
              httpStatus: last.httpStatus,
              responseTimeMs: last.responseTimeMs,
              error: last.error
            }
          : null,
        uptime24h,
        uptime7d
      };
    })
  );

  return withStats;
});

app.get("/dashboard", async (req) => {
  const query = z
    .object({
      range: z.enum(["24h", "7d", "30d"]).default("24h")
    })
    .parse(req.query);

  const now = Date.now();
  const from =
    query.range === "24h"
      ? new Date(now - 24 * 60 * 60 * 1000)
      : query.range === "7d"
        ? new Date(now - 7 * 24 * 60 * 60 * 1000)
        : new Date(now - 30 * 24 * 60 * 60 * 1000);

  const bucketMs = query.range === "24h" ? 15 * 60 * 1000 : query.range === "7d" ? 2 * 60 * 60 * 1000 : 6 * 60 * 60 * 1000;

  const [servers, webapps] = await Promise.all([
    prisma.server.findMany({ orderBy: { createdAt: "desc" } }),
    prisma.webApp.findMany({ include: { server: true } })
  ]);

  const serverActiveWindowMs = 5 * 60 * 1000;
  const serverActiveThreshold = new Date(now - serverActiveWindowMs);
  const activeServers = servers.filter((s) => s.lastSeenAt && s.lastSeenAt >= serverActiveThreshold).length;

  const lastChecks = await Promise.all(
    webapps.map(async (w) =>
      prisma.uptimeCheckResult.findFirst({ where: { webAppId: w.id }, orderBy: { checkedAt: "desc" } })
    )
  );

  const webappCards = webapps.map((w, idx) => {
    const last = lastChecks[idx];
    return {
      id: w.id,
      name: w.name,
      url: w.url,
      enabled: w.enabled,
      server: w.server ? { id: w.server.id, name: w.server.name } : null,
      lastCheck: last
        ? {
            checkedAt: last.checkedAt,
            ok: last.ok,
            httpStatus: last.httpStatus,
            responseTimeMs: last.responseTimeMs,
            error: last.error
          }
        : null
    };
  });

  const webappsUp = webappCards.filter((w) => w.lastCheck?.ok === true).length;
  const webappsDown = webappCards.filter((w) => w.lastCheck?.ok === false).length;
  const webappsUnknown = webappCards.filter((w) => w.lastCheck === null).length;

  const rawChecks = await prisma.uptimeCheckResult.findMany({
    where: { checkedAt: { gte: from } },
    orderBy: { checkedAt: "asc" },
    select: { checkedAt: true, ok: true },
    take: 200_000
  });

  const seriesMap = new Map<number, { total: number; ok: number }>();
  for (const row of rawChecks) {
    const t = row.checkedAt.getTime();
    const bucket = Math.floor(t / bucketMs) * bucketMs;
    const prev = seriesMap.get(bucket) ?? { total: 0, ok: 0 };
    prev.total += 1;
    prev.ok += row.ok ? 1 : 0;
    seriesMap.set(bucket, prev);
  }

  const buckets: Array<{ bucketStart: Date; okPct: number | null; okCount: number; totalCount: number }> = [];
  for (let t = Math.floor(from.getTime() / bucketMs) * bucketMs; t <= now; t += bucketMs) {
    const agg = seriesMap.get(t);
    const total = agg?.total ?? 0;
    const ok = agg?.ok ?? 0;
    buckets.push({
      bucketStart: new Date(t),
      okPct: total === 0 ? null : ok / total,
      okCount: ok,
      totalCount: total
    });
  }

  const recentFailures = await prisma.uptimeCheckResult.findMany({
    where: { ok: false },
    orderBy: { checkedAt: "desc" },
    take: 5,
    include: { webApp: true }
  });

  return {
    generatedAt: new Date().toISOString(),
    range: query.range,
    servers: {
      total: servers.length,
      active: activeServers,
      activeWindowSeconds: Math.floor(serverActiveWindowMs / 1000),
      recent: servers.slice(0, 20).map((s) => ({ id: s.id, name: s.name, vendor: s.vendor, lastSeenAt: s.lastSeenAt }))
    },
    webapps: {
      total: webapps.length,
      up: webappsUp,
      down: webappsDown,
      unknown: webappsUnknown,
      items: webappCards
    },
    uptimeSeries: buckets.map((b) => ({
      bucketStart: b.bucketStart,
      okPct: b.okPct,
      okCount: b.okCount,
      totalCount: b.totalCount
    })),
    recentFailures: recentFailures.map((f) => ({
      webAppId: f.webAppId,
      webAppName: (f.webApp as any)?.name ?? "",
      checkedAt: f.checkedAt,
      httpStatus: f.httpStatus,
      responseTimeMs: f.responseTimeMs,
      error: f.error
    }))
  };
});

app.get("/failures", async (req) => {
  const query = z
    .object({
      page: z.coerce.number().int().min(1).default(1),
      limit: z.coerce.number().int().min(1).max(100).default(20)
    })
    .parse(req.query);

  const skip = (query.page - 1) * query.limit;

  const [totalCount, rows] = await Promise.all([
    prisma.uptimeCheckResult.count({ where: { ok: false } }),
    prisma.uptimeCheckResult.findMany({
      where: { ok: false },
      orderBy: { checkedAt: "desc" },
      skip,
      take: query.limit,
      include: { webApp: true }
    })
  ]);

  return {
    generatedAt: new Date().toISOString(),
    pagination: {
      page: query.page,
      limit: query.limit,
      total: totalCount,
      totalPages: Math.ceil(totalCount / query.limit)
    },
    failures: rows.map((f) => ({
      webAppId: f.webAppId,
      webAppName: (f.webApp as any)?.name ?? "",
      checkedAt: f.checkedAt,
      httpStatus: f.httpStatus,
      responseTimeMs: f.responseTimeMs,
      error: f.error
    }))
  };
});

app.delete("/failures", async () => {
  const result = await prisma.uptimeCheckResult.deleteMany({
    where: { ok: false }
  });

  return {
    ok: true,
    deletedCount: result.count
  };
});

app.get("/webapps/:id", async (req) => {
  const params = z.object({ id: z.string().min(1) }).parse(req.params);

  const webapp = await prisma.webApp.findUnique({ where: { id: params.id }, include: { server: true } });
  if (!webapp) throw app.httpErrors.notFound("webapp-not-found");

  const lastCheck = await prisma.uptimeCheckResult.findFirst({
    where: { webAppId: webapp.id },
    orderBy: { checkedAt: "desc" }
  });

  const latestReport = webapp.serverId
    ? await prisma.serverReport.findFirst({ where: { serverId: webapp.serverId }, orderBy: { reportedAt: "desc" } })
    : null;

  return {
    id: webapp.id,
    name: webapp.name,
    url: webapp.url,
    enabled: webapp.enabled,
    server: webapp.server ? { id: webapp.server.id, name: webapp.server.name, lastSeenAt: webapp.server.lastSeenAt } : null,
    lastCheck: lastCheck
      ? {
          checkedAt: lastCheck.checkedAt,
          ok: lastCheck.ok,
          httpStatus: lastCheck.httpStatus,
          responseTimeMs: lastCheck.responseTimeMs,
          error: lastCheck.error
        }
      : null,
    latestReport: latestReport
      ? {
          reportedAt: latestReport.reportedAt,
          payload: latestReport.payload
        }
      : null
  };
});

app.get("/webapps/:id/uptime", async (req) => {
  const params = z.object({ id: z.string().min(1) }).parse(req.params);
  const query = z
    .object({
      range: z.enum(["24h", "7d", "30d"]).default("24h")
    })
    .parse(req.query);

  const now = Date.now();
  const from =
    query.range === "24h"
      ? new Date(now - 24 * 60 * 60 * 1000)
      : query.range === "7d"
        ? new Date(now - 7 * 24 * 60 * 60 * 1000)
        : new Date(now - 30 * 24 * 60 * 60 * 1000);

  const rows = (await prisma.uptimeCheckResult.findMany({
    where: { webAppId: params.id, checkedAt: { gte: from } },
    orderBy: { checkedAt: "asc" },
    take: 5000
  })) as unknown as Array<{
    checkedAt: Date;
    ok: boolean;
    httpStatus: number | null;
    responseTimeMs: number | null;
    error: string | null;
  }>;

  return rows.map((r) => ({
    checkedAt: r.checkedAt,
    ok: r.ok,
    httpStatus: r.httpStatus,
    responseTimeMs: r.responseTimeMs,
    error: r.error
  }));
});

// Admin: create webapp
app.post("/admin/webapps", async (req) => {
  const body = z
    .object({
      name: z.string().min(1),
      url: z.string().min(1),
      serverId: z.string().min(1).optional()
    })
    .parse(req.body);

  let normalizedUrl: string;
  try {
    normalizedUrl = normalizeTargetToUrl(body.url);
  } catch {
    throw app.httpErrors.badRequest("invalid-url");
  }

  const created = await prisma.webApp.create({
    data: { name: body.name, url: normalizedUrl, serverId: body.serverId ?? null }
  });

  return created;
});

// Admin: update webapp
app.patch("/admin/webapps/:id", async (req) => {
  const params = z.object({ id: z.string().min(1) }).parse(req.params);
  const body = z
    .object({
      name: z.string().min(1).optional(),
      url: z.string().min(1).optional(),
      enabled: z.boolean().optional()
    })
    .parse(req.body);

  const existing = await prisma.webApp.findUnique({ where: { id: params.id } });
  if (!existing) throw app.httpErrors.notFound("webapp-not-found");

  let normalizedUrl: string | undefined;
  if (body.url) {
    try {
      normalizedUrl = normalizeTargetToUrl(body.url);
    } catch {
      throw app.httpErrors.badRequest("invalid-url");
    }
  }

  const updated = await prisma.webApp.update({
    where: { id: params.id },
    data: {
      ...(body.name !== undefined ? { name: body.name } : {}),
      ...(normalizedUrl !== undefined ? { url: normalizedUrl } : {}),
      ...(body.enabled !== undefined ? { enabled: body.enabled } : {})
    }
  });

  return updated;
});

// Admin: delete webapp
app.delete("/admin/webapps/:id", async (req) => {
  const params = z.object({ id: z.string().min(1) }).parse(req.params);

  const existing = await prisma.webApp.findUnique({ where: { id: params.id } });
  if (!existing) throw app.httpErrors.notFound("webapp-not-found");

  await prisma.webApp.delete({ where: { id: params.id } });

  return { ok: true };
});

// Admin: create server + return API key once
app.post("/admin/servers", async (req, reply) => {
  const body = z
    .object({
      name: z.string().min(1),
      ip: z.string().min(1).optional(),
      vendor: z.string().min(1).optional(),
      specs: z.unknown().optional(),
      sshUser: z.string().min(1).optional(),
      sshPort: z.coerce.number().int().positive().optional(),
      sshKeyId: z.string().min(1).nullable().optional(),
      monitoringMode: z.enum(["agent", "ssh", "cyberpanel", "agent_systemd"]).optional(),
      createAgentKey: z.boolean().optional()
    })
    .parse(req.body);

  // The resolved mode after create: explicit value or the DB default ("agent").
  const resolvedMode = body.monitoringMode ?? "agent";

  // EMS-17: SSH and CyberPanel modes require a valid sshKeyId.
  // EMS-41: agent_systemd also installs over SSH and therefore requires sshKeyId.
  const requiresSshKey = ["ssh", "cyberpanel", "agent_systemd"].includes(resolvedMode);
  if (requiresSshKey) {
    if (!body.sshKeyId) {
      return reply.status(400).send({ error: "sshKeyId is required when monitoringMode is 'ssh', 'cyberpanel', or 'agent_systemd'" });
    }
    const keyExists = await prisma.sshKey.findUnique({ where: { id: body.sshKeyId }, select: { id: true } });
    if (!keyExists) {
      return reply.status(400).send({ error: "sshKeyId does not reference an existing SSH key" });
    }
  }

  const createAgentKey = body.createAgentKey === true;
  const apiKey = createAgentKey ? generateApiKey() : null;
  const server = await prisma.server.create({
    data: {
      name: body.name,
      ip: body.ip ?? null,
      vendor: body.vendor ?? null,
      specs: (body.specs ?? null) as any,
      sshUser: body.sshUser ?? null,
      sshPort: body.sshPort ?? null,
      sshKeyId: body.sshKeyId ?? null,
      ...(body.monitoringMode !== undefined ? { monitoringMode: body.monitoringMode } : {}),
      apiKeyHash: apiKey ? hashApiKey(apiKey) : null
    }
  });

  const serverPayload = {
    id: server.id,
    name: server.name,
    ip: server.ip,
    vendor: server.vendor,
    specs: server.specs,
    sshUser: server.sshUser,
    sshPort: server.sshPort,
    sshKeyId: server.sshKeyId,
    monitoringMode: server.monitoringMode,
    lastSeenAt: server.lastSeenAt,
    createdAt: server.createdAt
  };

  return apiKey ? { server: serverPayload, apiKey } : { server: serverPayload };
});

// Admin: generate/rotate agent API key for an existing server (returned once)
app.post("/admin/servers/:id/agent-key", async (req) => {
  const params = z.object({ id: z.string().min(1) }).parse(req.params);

  const server = await prisma.server.findUnique({ where: { id: params.id } });
  if (!server) throw app.httpErrors.notFound("server-not-found");

  const apiKey = generateApiKey();
  await prisma.server.update({ where: { id: server.id }, data: { apiKeyHash: hashApiKey(apiKey) } });

  return { serverId: server.id, apiKey };
});

// Admin: update server inventory fields
app.patch("/admin/servers/:id", async (req, reply) => {
  const params = z.object({ id: z.string().min(1) }).parse(req.params);
  const body = z
    .object({
      name: z.string().min(1).optional(),
      ip: z.string().min(1).nullable().optional(),
      vendor: z.string().min(1).nullable().optional(),
      specs: z.unknown().nullable().optional(),
      sshUser: z.string().min(1).nullable().optional(),
      sshPort: z.coerce.number().int().positive().nullable().optional(),
      sshKeyId: z.string().min(1).nullable().optional(),
      monitoringMode: z.enum(["agent", "ssh", "cyberpanel", "agent_systemd"]).optional()
    })
    .parse(req.body);

  const existing = await prisma.server.findUnique({ where: { id: params.id }, select: { id: true, monitoringMode: true, sshKeyId: true } });
  if (!existing) throw app.httpErrors.notFound("server-not-found");

  // EMS-17: resolve the effective mode and sshKeyId after the patch is applied.
  // EMS-41: agent_systemd also installs over SSH and therefore requires sshKeyId.
  const resolvedMode = body.monitoringMode ?? existing.monitoringMode;
  const resolvedSshKeyId = body.sshKeyId !== undefined ? body.sshKeyId : existing.sshKeyId;

  const requiresSshKey = ["ssh", "cyberpanel", "agent_systemd"].includes(resolvedMode);
  if (requiresSshKey) {
    if (!resolvedSshKeyId) {
      return reply.status(400).send({ error: "sshKeyId is required when monitoringMode is 'ssh', 'cyberpanel', or 'agent_systemd'" });
    }
    const keyExists = await prisma.sshKey.findUnique({ where: { id: resolvedSshKeyId }, select: { id: true } });
    if (!keyExists) {
      return reply.status(400).send({ error: "sshKeyId does not reference an existing SSH key" });
    }
  }

  const updated = await prisma.server.update({
    where: { id: params.id },
    data: {
      ...(body.name !== undefined ? { name: body.name } : {}),
      ...(body.ip !== undefined ? { ip: body.ip } : {}),
      ...(body.vendor !== undefined ? { vendor: body.vendor } : {}),
      ...(body.specs !== undefined ? { specs: body.specs as any } : {}),
      ...(body.sshUser !== undefined ? { sshUser: body.sshUser } : {}),
      ...(body.sshPort !== undefined ? { sshPort: body.sshPort } : {}),
      ...(body.sshKeyId !== undefined ? { sshKeyId: body.sshKeyId } : {}),
      ...(body.monitoringMode !== undefined ? { monitoringMode: body.monitoringMode } : {})
    }
  });

  return {
    id: updated.id,
    name: updated.name,
    ip: updated.ip,
    vendor: updated.vendor,
    specs: updated.specs,
    sshUser: updated.sshUser,
    sshPort: updated.sshPort,
    sshKeyId: updated.sshKeyId,
    monitoringMode: updated.monitoringMode,
    lastSeenAt: updated.lastSeenAt,
    createdAt: updated.createdAt
  };
});

// Admin: delete server (also deletes all associated webapps and their checks)
app.delete("/admin/servers/:id", async (req) => {
  const params = z.object({ id: z.string().min(1) }).parse(req.params);

  const server = await prisma.server.findUnique({ where: { id: params.id } });
  if (!server) throw app.httpErrors.notFound("server-not-found");

  // Get all webapp IDs for this server to delete their check results
  const webApps = await prisma.webApp.findMany({
    where: { serverId: server.id },
    select: { id: true }
  });
  const webAppIds = webApps.map((w) => w.id);

  await prisma.$transaction([
    // Delete uptime check results for all webapps of this server
    prisma.uptimeCheckResult.deleteMany({ where: { webAppId: { in: webAppIds } } }),
    // Delete webapps belonging to this server
    prisma.webApp.deleteMany({ where: { serverId: server.id } }),
    prisma.serverReport.deleteMany({ where: { serverId: server.id } }),
    prisma.serverMetricMinute.deleteMany({ where: { serverId: server.id } }),
    prisma.server.delete({ where: { id: server.id } })
  ]);

  return { ok: true };
});

// Admin: create SSH key (encrypted at rest; secret never returned)
app.post("/admin/ssh-keys", async (req) => {
  const body = z
    .object({
      name: z.string().min(1),
      privateKey: z.string().min(1),
      passphrase: z.string().optional(),
      username: z.string().min(1).optional(),
      port: z.coerce.number().int().positive().optional()
    })
    .parse(req.body);

  const pk = encryptString(body.privateKey, env.SSH_KEY_MASTER_SECRET);
  const pp = body.passphrase ? encryptString(body.passphrase, env.SSH_KEY_MASTER_SECRET) : null;

  const created = await prisma.sshKey.create({
    data: {
      name: body.name,
      username: body.username ?? null,
      port: body.port ?? null,
      privateKeyEnc: pk.enc,
      privateKeyIv: pk.iv,
      privateKeyTag: pk.tag,
      passphraseEnc: pp?.enc ?? null,
      passphraseIv: pp?.iv ?? null,
      passphraseTag: pp?.tag ?? null
    }
  });

  return {
    id: created.id,
    name: created.name,
    username: created.username,
    port: created.port,
    createdAt: created.createdAt
  };
});

// Admin: list SSH keys (metadata only)
app.get("/admin/ssh-keys", async (req) => {
  const keys = await prisma.sshKey.findMany({ orderBy: { createdAt: "desc" } });
  return keys.map((k) => ({
    id: k.id,
    name: k.name,
    username: k.username,
    port: k.port,
    createdAt: k.createdAt
  }));
});

// Admin: update SSH key (re-encrypt if secrets provided)
app.patch("/admin/ssh-keys/:id", async (req) => {
  const params = z.object({ id: z.string().min(1) }).parse(req.params);
  const body = z
    .object({
      name: z.string().min(1).optional(),
      username: z.string().min(1).nullable().optional(),
      port: z.coerce.number().int().positive().nullable().optional(),
      privateKey: z.string().min(1).optional(),
      passphrase: z.string().nullable().optional()
    })
    .parse(req.body);

  const data: Record<string, unknown> = {};
  if (body.name !== undefined) data.name = body.name;
  if (body.username !== undefined) data.username = body.username;
  if (body.port !== undefined) data.port = body.port;

  if (body.privateKey !== undefined) {
    const pk = encryptString(body.privateKey, env.SSH_KEY_MASTER_SECRET);
    data.privateKeyEnc = pk.enc;
    data.privateKeyIv = pk.iv;
    data.privateKeyTag = pk.tag;
  }

  if (body.passphrase !== undefined) {
    if (body.passphrase === null) {
      data.passphraseEnc = null;
      data.passphraseIv = null;
      data.passphraseTag = null;
    } else {
      const pp = encryptString(body.passphrase, env.SSH_KEY_MASTER_SECRET);
      data.passphraseEnc = pp.enc;
      data.passphraseIv = pp.iv;
      data.passphraseTag = pp.tag;
    }
  }

  const updated = await prisma.sshKey.update({ where: { id: params.id }, data: data as any });
  return { id: updated.id, name: updated.name, username: updated.username, port: updated.port, createdAt: updated.createdAt };
});

// Admin: live probe over SSH (uses stored key if server.sshKeyId is set)
app.post("/admin/servers/:id/probe", async (req) => {
  const params = z.object({ id: z.string().min(1) }).parse(req.params);
  const body = z
    .object({
      privateKey: z.string().min(1).optional(),
      passphrase: z.string().optional(),
      host: z.string().min(1).optional(),
      port: z.coerce.number().int().positive().optional(),
      username: z.string().min(1).optional(),
      includeDocker: z.boolean().optional(),
      timeoutMs: z.coerce.number().int().positive().optional()
    })
    .parse(req.body);

  const server = await prisma.server.findUnique({ where: { id: params.id } });
  if (!server) throw app.httpErrors.notFound("server-not-found");

  const host = body.host ?? server.ip;
  if (!host) throw app.httpErrors.badRequest("missing-server-ip");

  let privateKey = body.privateKey;
  let passphrase = body.passphrase;
  let username = body.username ?? server.sshUser ?? undefined;
  let port = body.port ?? server.sshPort ?? undefined;

  if (!privateKey && server.sshKeyId) {
    const key = await prisma.sshKey.findUnique({ where: { id: server.sshKeyId } });
    if (!key) throw app.httpErrors.badRequest("server-ssh-key-not-found");

    privateKey = decryptString(
      { enc: key.privateKeyEnc, iv: key.privateKeyIv, tag: key.privateKeyTag },
      env.SSH_KEY_MASTER_SECRET
    );

    if (passphrase === undefined && key.passphraseEnc && key.passphraseIv && key.passphraseTag) {
      passphrase = decryptString(
        { enc: key.passphraseEnc, iv: key.passphraseIv, tag: key.passphraseTag },
        env.SSH_KEY_MASTER_SECRET
      );
    }

    if (!username && key.username) username = key.username;
    if (!port && key.port) port = key.port;
  }

  if (!privateKey) throw app.httpErrors.badRequest("missing-private-key");
  if (!username) throw app.httpErrors.badRequest("missing-ssh-username");
  port = port ?? 22;

  const result = await probeOverSsh({
    host,
    port,
    username,
    privateKey,
    passphrase,
    timeoutMs: body.timeoutMs,
    includeDocker: body.includeDocker
  });

  return { serverId: server.id, serverName: server.name, ...result };
});

// Admin: test SSH connectivity for a server (EMS-18)
//
// Returns { ok: true, latencyMs: number } on success or
// { ok: false, error: string } on any connection failure.
// HTTP 200 in both cases — 404/400 only for missing server or no sshKeyId.
// A 10-second Promise.race timeout is enforced; the sanitized error string
// never contains raw library messages, stack traces, or key material.
app.post("/admin/servers/:id/test-ssh", async (req, reply) => {
  const params = z.object({ id: z.string().min(1) }).parse(req.params);

  // --- 1. Resolve server ---
  const server = await prisma.server.findUnique({
    where: { id: params.id },
    include: { sshKey: true }
  });
  if (!server) {
    return reply.status(404).send({ error: "server not found" });
  }

  // --- 2. Require SSH key configured ---
  if (!server.sshKeyId || !server.sshKey) {
    return reply.status(400).send({ error: "server has no sshKeyId configured" });
  }

  const key = server.sshKey;
  const host = server.ip;
  if (!host) {
    return reply.status(400).send({ error: "server has no ip configured" });
  }

  // --- 3. Decrypt credentials (plaintext lives only in this scope) ---
  const privateKey = decryptString(
    { enc: key.privateKeyEnc, iv: key.privateKeyIv, tag: key.privateKeyTag },
    env.SSH_KEY_MASTER_SECRET
  );
  const passphrase =
    key.passphraseEnc && key.passphraseIv && key.passphraseTag
      ? decryptString(
          { enc: key.passphraseEnc, iv: key.passphraseIv, tag: key.passphraseTag },
          env.SSH_KEY_MASTER_SECRET
        )
      : undefined;

  const username = server.sshUser ?? key.username ?? undefined;
  const port = server.sshPort ?? key.port ?? 22;

  if (!username) {
    return reply.status(400).send({ error: "server has no ssh username configured" });
  }

  // --- 4. Probe with 10-second timeout ---
  const TIMEOUT_MS = 10_000;
  const startedAt = Date.now();

  const timeoutPromise = new Promise<never>((_, reject) =>
    setTimeout(() => reject(new Error("__timeout__")), TIMEOUT_MS)
  );

  let sanitizedError: string;

  try {
    await Promise.race([
      probeOverSsh({ host, port, username, privateKey, passphrase, timeoutMs: TIMEOUT_MS, includeDocker: false }),
      timeoutPromise
    ]);
    return reply.send({ ok: true, latencyMs: Date.now() - startedAt });
  } catch (err: unknown) {
    // --- 5. Sanitize errors — never expose key material or raw library output ---
    const msg: string =
      err instanceof Error ? err.message : "";
    const code: string =
      (err != null && typeof err === "object" && "code" in err && typeof (err as Record<string, unknown>).code === "string")
        ? ((err as Record<string, unknown>).code as string)
        : "";

    if (msg === "__timeout__") {
      sanitizedError = "timeout";
    } else if (
      msg.toLowerCase().includes("all configured authentication methods failed") ||
      msg.toLowerCase().includes("authentication failed") ||
      msg.toLowerCase().includes("publickey") ||
      code === "ERR_AUTHENTICATION"
    ) {
      sanitizedError = "auth failure";
    } else if (
      code === "ECONNREFUSED" ||
      code === "EHOSTUNREACH" ||
      code === "ENETUNREACH" ||
      msg.toLowerCase().includes("connection refused") ||
      msg.toLowerCase().includes("host unreachable")
    ) {
      sanitizedError = "host unreachable";
    } else {
      // Derive a short lowercase phrase from the error code; fall back to generic.
      // Cap at 80 chars; never include message text which may contain key material.
      const phrase = code ? code.toLowerCase().replace(/_/g, " ") : "connection failed";
      sanitizedError = phrase.slice(0, 80);
    }

    // Server-side log: serverId + sanitized phrase only — never raw error, never key.
    console.error(`[test-ssh] serverId=${params.id} error="${sanitizedError}"`);

    return reply.send({ ok: false, error: sanitizedError });
  }
});

// Admin: detect host stack via SSH (EMS-47)
//
// Route classification: POST /admin/servers/:id/detect-stack
// The "/admin/*" prefix is classified as admin by routeGuard.ts — no
// additional preHandler is required. The route is also covered by the default
// rate-limit bucket (100 req/min per IP) applied to all unclassified paths.
//
// Response: plain JSON (not streaming). Pre-flight errors are 4xx; SSH or
// detection failures are 502/504 with sanitized error strings only — raw SSH
// messages, probe output, and key material are never forwarded to the caller.
app.post("/admin/servers/:id/detect-stack", async (req, reply) => {
  const params = z.object({ id: z.string().min(1) }).parse(req.params);

  const startedAt = Date.now();

  // --- 1. Resolve server ---
  const server = await prisma.server.findUnique({
    where: { id: params.id },
    include: { sshKey: true },
  });
  if (!server) {
    return reply.status(404).send({ error: "server-not-found" });
  }

  // --- 2. Pre-flight checks ---
  if (!server.ip) {
    return reply.status(400).send({ error: "missing-server-ip" });
  }
  if (!server.sshKeyId || !server.sshKey) {
    return reply.status(400).send({ error: "missing-ssh-key" });
  }

  const sshKey = server.sshKey;

  // Prefer server-level username override, fall back to key default.
  const username = server.sshUser ?? sshKey.username ?? null;
  if (!username) {
    return reply.status(400).send({ error: "missing-ssh-username" });
  }

  const port = server.sshPort ?? sshKey.port ?? 22;

  // --- 3. Decrypt credentials (plaintext scoped to this block only) ---
  const privateKey = decryptString(
    { enc: sshKey.privateKeyEnc, iv: sshKey.privateKeyIv, tag: sshKey.privateKeyTag },
    env.SSH_KEY_MASTER_SECRET
  );

  let passphrase: string | undefined;
  if (sshKey.passphraseEnc && sshKey.passphraseIv && sshKey.passphraseTag) {
    passphrase = decryptString(
      { enc: sshKey.passphraseEnc, iv: sshKey.passphraseIv, tag: sshKey.passphraseTag },
      env.SSH_KEY_MASTER_SECRET
    );
  }

  // --- 4. Open SSH session, run detection, always close in finally ---
  let session: Awaited<ReturnType<typeof openSshSession>> | undefined;

  try {
    // SSH connection errors are caught below and mapped to 502.
    try {
      session = await openSshSession({
        host: server.ip,
        port,
        username,
        privateKey,
        passphrase,
        // Give the connection itself a generous headroom; the detector has its
        // own 8 s internal budget for the probes once the session is open.
        timeoutMs: 15_000,
      });
    } catch (connErr: unknown) {
      // Sanitize: map known SSH connect errors to a short category label.
      // Never log or forward raw error messages — they may contain key fragments
      // or host banners with internal details.
      const msg = connErr instanceof Error ? connErr.message : "";
      const code =
        connErr != null &&
        typeof connErr === "object" &&
        "code" in connErr &&
        typeof (connErr as Record<string, unknown>).code === "string"
          ? ((connErr as Record<string, unknown>).code as string)
          : "";

      let errorCategory: string;
      if (
        msg.toLowerCase().includes("all configured authentication methods failed") ||
        msg.toLowerCase().includes("authentication failed") ||
        msg.toLowerCase().includes("publickey") ||
        code === "ERR_AUTHENTICATION"
      ) {
        errorCategory = "auth-failure";
      } else if (
        code === "ECONNREFUSED" ||
        code === "EHOSTUNREACH" ||
        code === "ENETUNREACH" ||
        msg.toLowerCase().includes("connection refused") ||
        msg.toLowerCase().includes("host unreachable")
      ) {
        errorCategory = "host-unreachable";
      } else {
        errorCategory = "connect-error";
      }

      console.error(
        `[detect-stack] serverId=${params.id} error="${errorCategory}" elapsedMs=${Date.now() - startedAt}`
      );
      return reply.status(502).send({ error: "ssh-connect-failed" });
    }

    // Session is open — run all probes.
    const profile = await detectHostStack(session);
    const recommendedMode = resolveMonitoringMode(profile);

    return reply.send({ profile, recommendedMode });
  } catch (err: unknown) {
    if (err instanceof HostStackDetectTimeoutError) {
      console.error(
        `[detect-stack] serverId=${params.id} error="detection-timeout" elapsedMs=${Date.now() - startedAt}`
      );
      return reply.status(504).send({ error: "detection-timeout" });
    }

    // Any other unexpected error from the detector — log category only.
    const category = err instanceof Error ? err.constructor.name || "Error" : "UnknownError";
    console.error(
      `[detect-stack] serverId=${params.id} error="detection-failed" category="${category}" elapsedMs=${Date.now() - startedAt}`
    );
    return reply.status(502).send({ error: "detection-failed" });
  } finally {
    // SSH session must be closed on every code path — success, timeout, or error.
    if (session !== undefined) {
      session.close();
    }
  }
});

// Admin: install agent on a server via SSH
//
// Route classification: POST /admin/servers/:id/install-agent
// The "/admin/*" prefix is classified as an admin route by routeGuard.ts
// (see isAdminRoute()), which calls requireAdmin() — valid session + role
// === "admin". No additional classification or preHandler is needed here.
//
// Response: streaming NDJSON (Content-Type: application/x-ndjson).
// Pre-flight errors (missing IP, no SSH key, etc.) are returned as a normal
// JSON response with a 4xx status code BEFORE streaming begins.
app.post("/admin/servers/:id/install-agent", async (req, reply) => {
  const params = z.object({ id: z.string().min(1) }).parse(req.params);

  // EMS-48: optional monitoringMode in request body. Tolerant of missing/empty
  // body (current frontend sends `{}`) — the field is always optional.
  const body = z.object({
    monitoringMode: z.enum(["agent", "agent_systemd"]).optional(),
  }).parse(req.body ?? {});

  // --- 1. Look up server ---
  const server = await prisma.server.findUnique({
    where: { id: params.id },
    include: { sshKey: true }
  });
  if (!server) throw app.httpErrors.notFound("server-not-found");

  // --- 2. Pre-flight checks — return 400 before any streaming ---
  if (!server.ip) {
    throw app.httpErrors.badRequest("missing-server-ip");
  }
  if (!server.sshKeyId || !server.sshKey) {
    throw app.httpErrors.badRequest("missing-ssh-key");
  }

  const sshKey = server.sshKey;

  // Resolve SSH username: prefer server-level override, fall back to key default
  const username = server.sshUser ?? sshKey.username ?? null;
  if (!username) {
    throw app.httpErrors.badRequest("missing-ssh-username");
  }

  const port = server.sshPort ?? sshKey.port ?? 22;

  // --- 2b. Resolve effective monitoring mode (EMS-48) ---
  // The body's monitoringMode takes precedence over the persisted DB value.
  // If neither the body nor the DB provides an agent-installable mode, reject
  // before streaming — ssh/cyberpanel servers are not managed by this installer.
  const resolvedMode: "agent" | "agent_systemd" | null = (() => {
    if (body.monitoringMode) return body.monitoringMode;
    if (server.monitoringMode === "agent" || server.monitoringMode === "agent_systemd") {
      return server.monitoringMode;
    }
    return null;
  })();

  if (!resolvedMode) {
    // Server is ssh/cyberpanel and no body override was provided. The agent
    // installer cannot manage these modes — the operator must pass an explicit
    // monitoringMode in the request body.
    throw app.httpErrors.badRequest("invalid-monitoring-mode");
  }

  // --- 3. Decrypt private key + passphrase ---
  const privateKey = decryptString(
    { enc: sshKey.privateKeyEnc, iv: sshKey.privateKeyIv, tag: sshKey.privateKeyTag },
    env.SSH_KEY_MASTER_SECRET
  );

  let passphrase: string | undefined;
  if (sshKey.passphraseEnc && sshKey.passphraseIv && sshKey.passphraseTag) {
    passphrase = decryptString(
      { enc: sshKey.passphraseEnc, iv: sshKey.passphraseIv, tag: sshKey.passphraseTag },
      env.SSH_KEY_MASTER_SECRET
    );
  }

  // --- 4. Start NDJSON stream ---
  // From this point on, all errors are emitted as NDJSON lines — we cannot
  // send a different HTTP status code after headers have been sent.
  reply.raw.setHeader("Content-Type", "application/x-ndjson");
  reply.raw.setHeader("Transfer-Encoding", "chunked");
  reply.raw.setHeader("Cache-Control", "no-cache");
  reply.raw.writeHead(200);

  function emit(jsonLine: string): void {
    reply.raw.write(jsonLine + "\n");
  }

  emit(JSON.stringify({ type: "status", phase: "connecting", message: `Preparing to connect to ${server.ip}:${port}` }));

  // --- 5. Rotate API key (emit before DB write so the stream is sequential) ---
  emit(JSON.stringify({
    type: "status",
    phase: "rotating-key",
    message: "Generating new agent API key — any previously installed agent will need to be reinstalled to use the new key"
  }));

  const plainApiKey = generateApiKey();
  const newApiKeyHash = hashApiKey(plainApiKey);

  await prisma.server.update({
    where: { id: server.id },
    data: { apiKeyHash: newApiKeyHash }
  });

  // --- 6 + 7 + 8 + 9 + 10 + 11 + 12. SSH install (all phases handled inside) ---
  // resolvedMode is the effective mode for this install (body ?? DB, validated above).
  const installResult = await installAgentOverSsh(
    {
      host: server.ip,
      port,
      username,
      privateKey,
      passphrase,
      apiUrl: env.PUBLIC_API_URL,
      apiKey: plainApiKey,
      serverName: server.name,
      monitoringMode: resolvedMode,
      timeoutMs: 5 * 60 * 1000,
    },
    emit
  );

  // --- 13. Persist resolved mode on success (EMS-48) ---
  // Only write when the installer exited cleanly. The write happens BEFORE
  // reply.raw.end() so the next page-reload sees the updated mode immediately.
  // A Prisma failure here does NOT mask the install result — it is logged and
  // emitted as a warning NDJSON line so the operator is informed, but the
  // stream still closes normally.
  if (installResult.ok) {
    try {
      await prisma.server.update({
        where: { id: server.id },
        data: { monitoringMode: resolvedMode },
      });
    } catch (persistErr) {
      const msg = persistErr instanceof Error ? persistErr.message : "unknown-error";
      console.error(`[install-agent] failed to persist monitoringMode for server ${server.id}: ${msg}`);
      emit(JSON.stringify({
        type: "status",
        phase: "done",
        message: `Warning: agent installed but failed to persist monitoring mode — ${msg}`,
      }));
    }
  }

  reply.raw.end();
});

// Agent: submit server report
app.post("/agents/report", async (req) => {
  // Authenticate BEFORE parsing the body so unauthenticated callers never get a
  // 400 (and so malformed/unknown keys take the same path). A malformed key
  // (null hash) still performs a lookup, with a hash that matches no server,
  // to keep timing identical to the unknown-key case.
  const agentKeyHash = getAgentKeyHash(req);
  const server = await prisma.server.findFirst({
    where: { apiKeyHash: agentKeyHash ?? "invalid-agent-key-no-match" }
  });
  if (!server || agentKeyHash === null) throw app.httpErrors.unauthorized("invalid-agent-key");

  const body = z
    .object({
      serverName: z.string().min(1).optional(),
      payload: z.unknown()
    })
    .parse(req.body);

  await prisma.server.update({
    where: { id: server.id },
    data: { lastSeenAt: new Date(), name: body.serverName ?? server.name }
  });

  await prisma.serverReport.create({
    data: {
      serverId: server.id,
      payload: body.payload as any
    }
  });

  // Aggregate CPU/memory into per-minute buckets (history for graphs)
  try {
    const p = body.payload as any;
    const cpuLoad = typeof p?.system?.cpu?.load === "number" ? p.system.cpu.load : undefined;
    const memUsed = typeof p?.system?.mem?.used === "number" ? p.system.mem.used : undefined;
    const memTotal = typeof p?.system?.mem?.total === "number" ? p.system.mem.total : undefined;
    const memUsedPct =
      typeof memUsed === "number" && typeof memTotal === "number" && memTotal > 0 ? (memUsed / memTotal) * 100 : undefined;

    if (typeof cpuLoad === "number" && Number.isFinite(cpuLoad) && typeof memUsedPct === "number" && Number.isFinite(memUsedPct)) {
      const now = new Date();
      const minuteStart = new Date(now);
      minuteStart.setSeconds(0, 0);

      await prisma.serverMetricMinute.upsert({
        where: { serverId_minuteStart: { serverId: server.id, minuteStart } },
        create: {
          serverId: server.id,
          minuteStart,
          cpuLoadSum: cpuLoad,
          memUsedPctSum: memUsedPct,
          samples: 1
        },
        update: {
          cpuLoadSum: { increment: cpuLoad },
          memUsedPctSum: { increment: memUsedPct },
          samples: { increment: 1 }
        }
      });
    }
  } catch {
    // Non-fatal
  }

  return { ok: true };
});

// ============ SHARED HOSTING ROUTES ============

// List all shared hosting accounts
app.get("/shared-hosting", async (req) => {
  const query = z
    .object({
      serverId: z.string().optional()
    })
    .parse(req.query);

  const accounts = await prisma.sharedHosting.findMany({
    orderBy: { createdAt: "desc" },
    where: query.serverId ? { serverId: query.serverId } : undefined,
    include: {
      server: {
        select: {
          id: true,
          name: true,
          type: true
        }
      },
      domains: {
        select: {
          id: true,
          domain: true,
          enabled: true,
          sslExpiresAt: true,
          lastKnownIp: true,
          customerName: true,
          customerEmail: true
        }
      }
    }
  });

  return accounts.map((a) => {
    const domainCount = a.domains.length;
    const issuesCount = a.domains.filter((d) => {
      if (!d.enabled) return false;
      const status = getSslStatus(d.sslExpiresAt);
      return status === "critical" || status === "warning";
    }).length;

    return {
      id: a.id,
      name: a.name,
      createdAt: a.createdAt,
      domainCount,
      issuesCount,
      server: a.server,
      pleskCustomerId: a.pleskCustomerId,
      pleskLogin: a.pleskLogin
    };
  });
});

// Get shared hosting servers list (for filtering)
app.get("/shared-hosting/servers", async () => {
  const servers = await prisma.sharedHostingServer.findMany({
    where: { enabled: true },
    orderBy: { name: "asc" },
    select: {
      id: true,
      name: true,
      type: true
    }
  });

  return { servers };
});

// Get shared hosting account with all domains
app.get("/shared-hosting/:id", async (req) => {
  const params = z.object({ id: z.string().min(1) }).parse(req.params);

  const account = await prisma.sharedHosting.findUnique({
    where: { id: params.id },
    include: {
      server: {
        select: {
          id: true,
          name: true,
          type: true,
          lastSyncAt: true,
          lastSyncError: true
        }
      },
      domains: {
        orderBy: { createdAt: "desc" }
      }
    }
  });

  if (!account) throw app.httpErrors.notFound("shared-hosting-not-found");

  const now = Date.now();
  const since24h = new Date(now - 24 * 60 * 60 * 1000);

  const domainsWithStatus = await Promise.all(
    account.domains.map(async (d) => {
      const lastCheck = await prisma.domainCheckResult.findFirst({
        where: { domainId: d.id },
        orderBy: { checkedAt: "desc" }
      });

      const [total24h, ok24h] = await Promise.all([
        prisma.domainCheckResult.count({ where: { domainId: d.id, checkedAt: { gte: since24h } } }),
        prisma.domainCheckResult.count({ where: { domainId: d.id, checkedAt: { gte: since24h }, httpOk: true } })
      ]);

      return {
        id: d.id,
        domain: d.domain,
        enabled: d.enabled,
        createdAt: d.createdAt,
        customerName: d.customerName,
        customerEmail: d.customerEmail,
        sslExpiresAt: d.sslExpiresAt,
        sslIssuer: d.sslIssuer,
        sslStatus: getSslStatus(d.sslExpiresAt),
        sslLastChecked: d.sslLastChecked,
        serviceStatus: d.serviceStatus ?? null,
        lastKnownIp: d.lastKnownIp,
        dnsLastChecked: d.dnsLastChecked,
        lastCheck: lastCheck
          ? {
              checkedAt: lastCheck.checkedAt,
              httpOk: lastCheck.httpOk,
              httpStatus: lastCheck.httpStatus,
              responseTimeMs: lastCheck.responseTimeMs,
              httpError: lastCheck.httpError,
              currentIp: lastCheck.currentIp,
              ipChanged: lastCheck.ipChanged
            }
          : null,
        uptime24h: total24h === 0 ? null : ok24h / total24h
      };
    })
  );

  return {
    id: account.id,
    name: account.name,
    createdAt: account.createdAt,
    server: account.server,
    pleskCustomerId: account.pleskCustomerId,
    pleskLogin: account.pleskLogin,
    domains: domainsWithStatus
  };
});

// Get domain check history
app.get("/shared-hosting/:id/domains/:domainId/history", async (req) => {
  const params = z
    .object({
      id: z.string().min(1),
      domainId: z.string().min(1)
    })
    .parse(req.params);

  const query = z
    .object({
      range: z.enum(["24h", "7d", "30d"]).default("24h")
    })
    .parse(req.query);

  const domain = await prisma.sharedHostingDomain.findFirst({
    where: { id: params.domainId, sharedHostingId: params.id }
  });

  if (!domain) throw app.httpErrors.notFound("domain-not-found");

  const now = Date.now();
  const from =
    query.range === "24h"
      ? new Date(now - 24 * 60 * 60 * 1000)
      : query.range === "7d"
        ? new Date(now - 7 * 24 * 60 * 60 * 1000)
        : new Date(now - 30 * 24 * 60 * 60 * 1000);

  const checks = await prisma.domainCheckResult.findMany({
    where: { domainId: domain.id, checkedAt: { gte: from } },
    orderBy: { checkedAt: "asc" },
    take: 5000
  });

  return checks.map((c) => ({
    checkedAt: c.checkedAt,
    httpOk: c.httpOk,
    httpStatus: c.httpStatus,
    responseTimeMs: c.responseTimeMs,
    httpError: c.httpError,
    currentIp: c.currentIp,
    ipChanged: c.ipChanged
  }));
});

// Admin: create shared hosting account
app.post("/admin/shared-hosting", async (req) => {
  const body = z
    .object({
      name: z.string().min(1)
    })
    .parse(req.body);

  const account = await prisma.sharedHosting.create({
    data: { name: body.name }
  });

  return { id: account.id, name: account.name, createdAt: account.createdAt };
});

// Admin: update shared hosting account
app.patch("/admin/shared-hosting/:id", async (req) => {
  const params = z.object({ id: z.string().min(1) }).parse(req.params);
  const body = z
    .object({
      name: z.string().min(1).optional()
    })
    .parse(req.body);

  const account = await prisma.sharedHosting.update({
    where: { id: params.id },
    data: { ...(body.name !== undefined ? { name: body.name } : {}) }
  });

  return { id: account.id, name: account.name, createdAt: account.createdAt };
});

// Admin: delete shared hosting account
app.delete("/admin/shared-hosting/:id", async (req) => {
  const params = z.object({ id: z.string().min(1) }).parse(req.params);

  await prisma.sharedHosting.delete({ where: { id: params.id } });

  return { ok: true };
});

// Admin: add domain to shared hosting
app.post("/admin/shared-hosting/:id/domains", async (req) => {
  const params = z.object({ id: z.string().min(1) }).parse(req.params);
  const body = z
    .object({
      domain: z.string().min(1)
    })
    .parse(req.body);

  const account = await prisma.sharedHosting.findUnique({ where: { id: params.id } });
  if (!account) throw app.httpErrors.notFound("shared-hosting-not-found");

  // Normalize domain (remove protocol, trailing slashes)
  let normalizedDomain = body.domain.trim().toLowerCase();
  normalizedDomain = normalizedDomain.replace(/^https?:\/\//, "");
  normalizedDomain = normalizedDomain.replace(/\/.*$/, "");

  const domain = await prisma.sharedHostingDomain.create({
    data: {
      sharedHostingId: account.id,
      domain: normalizedDomain
    }
  });

  return {
    id: domain.id,
    domain: domain.domain,
    enabled: domain.enabled,
    createdAt: domain.createdAt
  };
});

// Admin: update domain
app.patch("/admin/shared-hosting/:id/domains/:domainId", async (req) => {
  const params = z
    .object({
      id: z.string().min(1),
      domainId: z.string().min(1)
    })
    .parse(req.params);

  const body = z
    .object({
      domain: z.string().min(1).optional(),
      enabled: z.boolean().optional()
    })
    .parse(req.body);

  const domain = await prisma.sharedHostingDomain.findFirst({
    where: { id: params.domainId, sharedHostingId: params.id }
  });

  if (!domain) throw app.httpErrors.notFound("domain-not-found");

  let normalizedDomain = body.domain;
  if (normalizedDomain) {
    normalizedDomain = normalizedDomain.trim().toLowerCase();
    normalizedDomain = normalizedDomain.replace(/^https?:\/\//, "");
    normalizedDomain = normalizedDomain.replace(/\/.*$/, "");
  }

  const updated = await prisma.sharedHostingDomain.update({
    where: { id: domain.id },
    data: {
      ...(normalizedDomain !== undefined ? { domain: normalizedDomain } : {}),
      ...(body.enabled !== undefined ? { enabled: body.enabled } : {})
    }
  });

  return {
    id: updated.id,
    domain: updated.domain,
    enabled: updated.enabled,
    createdAt: updated.createdAt
  };
});

// Admin: delete domain
app.delete("/admin/shared-hosting/:id/domains/:domainId", async (req) => {
  const params = z
    .object({
      id: z.string().min(1),
      domainId: z.string().min(1)
    })
    .parse(req.params);

  const domain = await prisma.sharedHostingDomain.findFirst({
    where: { id: params.domainId, sharedHostingId: params.id }
  });

  if (!domain) throw app.httpErrors.notFound("domain-not-found");

  await prisma.sharedHostingDomain.delete({ where: { id: domain.id } });

  return { ok: true };
});

// ORDERING (hard requirement): the legacy-alert backfill must finish BEFORE any
// scheduler can tick, otherwise the normal recovery path would email about
// hundreds of ancient alerts. This is top-level await (sequential), and the
// alert schedulers additionally refuse to tick until the gate leaves "pending".
try {
  await runAlertBackfill(prisma, env, {
    info: (m) => app.log.info(m),
    error: (m) => app.log.error(m)
  });
  setBackfillState("complete");
} catch (err) {
  // Keep monitoring up, but fail closed on mail: no recovery emails until restart.
  app.log.error(`[alert-backfill] FAILED, recovery emails suppressed until restart: ${err instanceof Error ? err.message.slice(0, 200) : "unknown"}`);
  setBackfillState("failed");
}

startUptimeScheduler(prisma, env);
startDomainScheduler(prisma, env);
startServerAlertScheduler(prisma, env);
startSshPollScheduler(prisma, env);
startSharedHostingSyncScheduler(prisma, env);

// Seed dev admin user in development mode
await seedDevAdmin();

await app.listen({ port: env.PORT, host: "0.0.0.0" });
