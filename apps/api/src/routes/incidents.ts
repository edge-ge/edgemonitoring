import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { prisma } from "../db.js";
import { getEnv } from "../env.js";
import { requireAuth } from "../middleware/sessionAuth.js";
import { normalizeStatus, resolveIncident, STATUS_VOCAB } from "../services/alertRecovery.js";

/**
 * Unified incidents feed across ServerAlert + WebAppIncident + SharedHostingAlert.
 *
 * Pagination (exact, no "paginate one table and pretend"): every source is
 * ordered by (triggeredAt desc, id desc), the same total order used for the
 * merge. To serve page P of size L we need merged ranks [(P-1)L, P*L), and the
 * top P*L of the merged list can only contain rows from the top P*L of each
 * source. So: count each source (same filter), fetch the top P*L of each,
 * k-way merge in memory, slice. `total` is the sum of the per-source counts.
 * Cost is O(P*L) per source, so P*L is capped (MAX_WINDOW) to bound memory/DB
 * work; the UI pages shallowly (newest first).
 */

const MAX_WINDOW = 5000;

type Source = "server" | "webapp" | "hosting";
type Severity = "critical" | "warning";

export type IncidentItem = {
  id: string;
  source: Source;
  targetId: string;
  targetName: string;
  type: string;
  severity: Severity;
  detail: string | null;
  status: "active" | "resolved";
  triggeredAt: string;
  resolvedAt: string | null;
  durationMs: number;
  resolvedReason: "auto_recovered" | "manual" | "auto_backfill" | null;
  resolvedByName: string | null;
  thresholdValue: number | null;
  actualValue: number | null;
  httpStatus: number | null;
  error: string | null;
  notificationCount: number;
};

const SERVICE_LABEL: Record<string, string> = { lscpd: "LSCPD", lsws: "LSWS", mariadb: "MariaDB" };

/** cpu/ram degrade performance; everything that means "unavailable" is critical. */
export function severityFor(type: string): Severity {
  return type === "cpu" || type === "ram" ? "warning" : "critical";
}

/** Strip control chars and cap: error text originates from remote hosts (untrusted). */
function clean(value: string, max: number): string {
  // eslint-disable-next-line no-control-regex
  const v = value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  return v.length > max ? `${v.slice(0, max - 1)}…` : v;
}

function asReason(v: string | null): IncidentItem["resolvedReason"] {
  return v === "auto_recovered" || v === "manual" || v === "auto_backfill" ? v : null;
}

function duration(triggeredAt: Date, resolvedAt: Date | null, active: boolean, now: number): number {
  const end = active ? now : (resolvedAt?.getTime() ?? now);
  return Math.max(0, end - triggeredAt.getTime());
}

type StatusFilter = "active" | "resolved" | "all";

/** Raw per-table status values for a requested normalized filter. "pending" is never included. */
function rawStatuses(source: Source, filter: StatusFilter): string[] {
  const active = source === "webapp" ? "open" : "active";
  const resolved = STATUS_VOCAB[source].resolved;
  if (filter === "active") return [active];
  if (filter === "resolved") return [resolved];
  return [active, resolved];
}

const ORDER = [{ triggeredAt: "desc" as const }, { id: "desc" as const }];

function compare(a: IncidentItem, b: IncidentItem): number {
  if (a.triggeredAt !== b.triggeredAt) return a.triggeredAt < b.triggeredAt ? 1 : -1; // ISO strings sort lexically
  return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
}

export async function incidentsRoutes(app: FastifyInstance) {
  app.get("/incidents", { preHandler: requireAuth }, async (req) => {
    const query = z
      .object({
        page: z.coerce.number().int().min(1).default(1),
        limit: z.coerce.number().int().min(1).max(100).default(20),
        status: z.enum(["active", "resolved", "all"]).default("active"),
        source: z.enum(["server", "webapp", "hosting"]).optional()
      })
      .refine((q) => q.page * q.limit <= MAX_WINDOW, { message: "page-too-deep" })
      .parse(req.query);

    const window = query.page * query.limit;
    const want = (s: Source) => !query.source || query.source === s;
    const now = Date.now();

    const serverWhere = { status: { in: rawStatuses("server", query.status) } };
    const webWhere = { status: { in: rawStatuses("webapp", query.status) } };
    const hostWhere = { status: { in: rawStatuses("hosting", query.status) } };

    const [sCount, wCount, hCount, sRows, wRows, hRows] = await Promise.all([
      want("server") ? prisma.serverAlert.count({ where: serverWhere }) : 0,
      want("webapp") ? prisma.webAppIncident.count({ where: webWhere }) : 0,
      want("hosting") ? prisma.sharedHostingAlert.count({ where: hostWhere }) : 0,
      want("server")
        ? prisma.serverAlert.findMany({
            where: serverWhere,
            orderBy: ORDER,
            take: window,
            include: { server: { select: { id: true, name: true } }, resolvedBy: { select: { fullName: true } } }
          })
        : [],
      want("webapp")
        ? prisma.webAppIncident.findMany({
            where: webWhere,
            orderBy: ORDER,
            take: window,
            include: { webApp: { select: { id: true, name: true } }, resolvedBy: { select: { fullName: true } } }
          })
        : [],
      want("hosting")
        ? prisma.sharedHostingAlert.findMany({
            where: hostWhere,
            orderBy: ORDER,
            take: window,
            include: { server: { select: { id: true, name: true } } }
          })
        : []
    ]);

    const items: IncidentItem[] = [];

    for (const a of sRows) {
      const status = normalizeStatus("server", a.status);
      if (!status) continue;
      const detail =
        a.type === "offline"
          ? a.thresholdValue != null
            ? `No data > ${a.thresholdValue} min`
            : "No data"
          : a.actualValue != null && a.thresholdValue != null
            ? `${a.actualValue}% / ${a.thresholdValue}%`
            : null;
      items.push({
        id: a.id,
        source: "server",
        targetId: a.serverId,
        targetName: a.server.name,
        type: a.type,
        severity: severityFor(a.type),
        detail,
        status,
        triggeredAt: a.triggeredAt.toISOString(),
        resolvedAt: a.resolvedAt?.toISOString() ?? null,
        durationMs: duration(a.triggeredAt, a.resolvedAt, status === "active", now),
        resolvedReason: asReason(a.resolvedReason),
        resolvedByName: a.resolvedBy?.fullName ?? null,
        thresholdValue: a.thresholdValue,
        actualValue: a.actualValue,
        httpStatus: null,
        error: null,
        notificationCount: a.notificationCount
      });
    }

    for (const w of wRows) {
      const status = normalizeStatus("webapp", w.status); // "open" -> "active"
      if (!status) continue;
      const error = w.error ? clean(w.error, 500) : null;
      items.push({
        id: w.id,
        source: "webapp",
        targetId: w.webAppId,
        targetName: w.webApp.name,
        type: "down",
        severity: severityFor("down"),
        detail: w.httpStatus != null ? `HTTP ${w.httpStatus}` : error ? clean(error, 120) : "No response",
        status,
        triggeredAt: w.triggeredAt.toISOString(),
        resolvedAt: w.resolvedAt?.toISOString() ?? null,
        durationMs: duration(w.triggeredAt, w.resolvedAt, status === "active", now),
        resolvedReason: asReason(w.resolvedReason),
        resolvedByName: w.resolvedBy?.fullName ?? null,
        thresholdValue: null,
        actualValue: null,
        httpStatus: w.httpStatus,
        error,
        notificationCount: w.notificationCount
      });
    }

    for (const h of hRows) {
      const status = normalizeStatus("hosting", h.status); // "pending" -> null (also filtered in SQL)
      if (!status) continue;
      items.push({
        id: h.id,
        source: "hosting",
        targetId: h.serverId, // SharedHostingServer id
        targetName: h.server.name,
        type: h.type,
        severity: severityFor(h.type),
        detail: `${SERVICE_LABEL[h.type] ?? clean(h.type, 30)} inactive`,
        status,
        triggeredAt: h.triggeredAt.toISOString(),
        resolvedAt: h.resolvedAt?.toISOString() ?? null,
        durationMs: duration(h.triggeredAt, h.resolvedAt, status === "active", now),
        resolvedReason: null, // hosting alerts carry no reason column
        resolvedByName: null,
        thresholdValue: null,
        actualValue: null,
        httpStatus: null,
        error: null,
        notificationCount: h.notificationCount
      });
    }

    items.sort(compare);
    const total = sCount + wCount + hCount;
    const start = (query.page - 1) * query.limit;

    return {
      items: items.slice(start, start + query.limit),
      pagination: { page: query.page, limit: query.limit, total, totalPages: Math.ceil(total / query.limit) }
    };
  });

  // Active incidents across ALL sources (Dashboard + Alerts badge must agree).
  // GET /alerts/count intentionally remains ServerAlert-only and unchanged.
  app.get("/incidents/count", { preHandler: requireAuth }, async () => {
    const [serverByType, webapp, hostingByType] = await Promise.all([
      prisma.serverAlert.groupBy({ by: ["type"], where: { status: "active" }, _count: { _all: true } }),
      prisma.webAppIncident.count({ where: { status: "open" } }),
      prisma.sharedHostingAlert.groupBy({ by: ["type"], where: { status: "active" }, _count: { _all: true } })
    ]);

    const byType: Record<string, number> = {};
    let server = 0;
    let hosting = 0;
    for (const r of serverByType) {
      server += r._count._all;
      byType[r.type] = (byType[r.type] ?? 0) + r._count._all;
    }
    for (const r of hostingByType) {
      hosting += r._count._all;
      byType[r.type] = (byType[r.type] ?? 0) + r._count._all;
    }
    if (webapp > 0) byType.down = webapp;

    return { total: server + webapp + hosting, bySource: { server, webapp, hosting }, byType };
  });

  // Manual resolve for WEB APP incidents. Server alerts keep POST /alerts/:id/resolve;
  // hosting alerts are owned by the CyberPanel evaluator. This route can only CLOSE.
  app.post("/incidents/:id/resolve", { preHandler: requireAuth }, async (req) => {
    const params = z.object({ id: z.string().min(1).max(64) }).parse(req.params);

    const incident = await prisma.webAppIncident.findUnique({ where: { id: params.id }, select: { id: true } });
    if (!incident) throw app.httpErrors.notFound("incident-not-found");

    const result = await resolveIncident(
      prisma,
      getEnv(),
      { kind: "webapp", id: incident.id },
      { reason: "manual", resolvedById: req.user?.id ?? null }
    );
    if (!result.transitioned) return { ok: true, message: "already-resolved" };
    return { ok: true };
  });
}
