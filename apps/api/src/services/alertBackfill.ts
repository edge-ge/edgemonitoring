import type { PrismaClient } from "@prisma/client";
import type { Env } from "../env.js";
import { resolveIncident } from "./alertRecovery.js";
import {
  evaluateServerHealth,
  getOrCreateGlobalSettings,
  resolveEffectiveSettings,
  type AlertType
} from "./serverHealth.js";

/**
 * One-shot, idempotent, EMAIL-SILENT cleanup of legacy stale active alerts.
 *
 * Runs at startup BEFORE any scheduler is started (see index.ts) and flips the
 * recovery gate (setBackfillState) when done. Everything it resolves goes
 * through resolveIncident() with reason "auto_backfill", which structurally
 * never reaches the email notifier (whitelist on "auto_recovered").
 *
 * Resolves active alerts whose target is:
 *   - orphaned (server row missing),
 *   - not monitored any more (no alertConfig / alertingEnabled=false)  <- bug #2,
 *   - currently, positively healthy.
 * Never deletes rows. Alerts that are still unhealthy / unknown stay active.
 *
 * Alerts that are very young or already mid-recovery (healthyStreak > 0) belong
 * to the live path and are left alone, so a restart during a real recovery does
 * not swallow that incident's "restored" email.
 */

export const BACKFILL_MIN_AGE_MS = 60 * 60_000;
const PAGE = 500;

export type BackfillLogger = { info(msg: string): void; error(msg: string): void };

export type BackfillReport = {
  scanned: number;
  wouldResolve: { orphaned: number; alertingDisabled: number; healthy: number; webappDisabled: number };
  resolved: number;
  leftActive: number;
};

type Decision = { kind: "server" | "webapp"; id: string; why: "orphaned" | "alertingDisabled" | "healthy" | "webappDisabled" };

export async function runAlertBackfill(
  prisma: PrismaClient,
  env: Env,
  log: BackfillLogger = { info: (m) => console.log(m), error: (m) => console.error(m) },
  now: Date = new Date()
): Promise<BackfillReport> {
  const report: BackfillReport = {
    scanned: 0,
    wouldResolve: { orphaned: 0, alertingDisabled: 0, healthy: 0, webappDisabled: 0 },
    resolved: 0,
    leftActive: 0
  };
  const decisions: Decision[] = [];
  const globalSettings = await getOrCreateGlobalSettings(prisma);
  const youngCutoff = new Date(now.getTime() - BACKFILL_MIN_AGE_MS);

  // ---- Phase 1: read-only evaluation (the dry run) ----
  let cursor: string | undefined;
  for (;;) {
    const page = await prisma.serverAlert.findMany({
      where: { status: "active" },
      orderBy: { id: "asc" },
      take: PAGE,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      select: { id: true, serverId: true, type: true, triggeredAt: true, healthyStreak: true }
    });
    if (page.length === 0) break;
    cursor = page[page.length - 1]!.id;

    const serverIds = [...new Set(page.map((a) => a.serverId))];
    const servers = await prisma.server.findMany({
      where: { id: { in: serverIds } },
      select: { id: true, lastSeenAt: true, alertConfig: true }
    });
    const byId = new Map(servers.map((s) => [s.id, s]));

    for (const alert of page) {
      report.scanned += 1;
      if (alert.healthyStreak > 0 || alert.triggeredAt > youngCutoff) {
        report.leftActive += 1;
        continue;
      }
      const server = byId.get(alert.serverId);
      if (!server) {
        decisions.push({ kind: "server", id: alert.id, why: "orphaned" });
        report.wouldResolve.orphaned += 1;
        continue;
      }
      if (!server.alertConfig || !server.alertConfig.alertingEnabled) {
        decisions.push({ kind: "server", id: alert.id, why: "alertingDisabled" });
        report.wouldResolve.alertingDisabled += 1;
        continue;
      }
      if (alert.type !== "cpu" && alert.type !== "ram" && alert.type !== "offline") {
        report.leftActive += 1; // unknown type: never guess
        continue;
      }
      const settings = resolveEffectiveSettings(server.alertConfig, globalSettings);
      const health = await evaluateServerHealth(prisma, server, alert.type as AlertType, settings, now);
      if (health.state === "healthy") {
        decisions.push({ kind: "server", id: alert.id, why: "healthy" });
        report.wouldResolve.healthy += 1;
      } else {
        report.leftActive += 1; // unhealthy OR unknown (unreachable != healthy)
      }
    }
    if (page.length < PAGE) break;
  }

  // Web-app incidents (none exist on first boot; covers later boots): only those
  // whose app is no longer monitored. A merely-healthy open incident is mid-recovery
  // for the live path and keeps its restored email.
  const disabledIncidents = await prisma.webAppIncident.findMany({
    where: { status: "open", webApp: { enabled: false } },
    select: { id: true }
  });
  const openTotal = await prisma.webAppIncident.count({ where: { status: "open" } });
  report.scanned += openTotal;
  report.leftActive += openTotal - disabledIncidents.length;
  for (const i of disabledIncidents) {
    decisions.push({ kind: "webapp", id: i.id, why: "webappDisabled" });
    report.wouldResolve.webappDisabled += 1;
  }

  log.info(
    `[alert-backfill] dry-run: scanned=${report.scanned} would-resolve orphaned=${report.wouldResolve.orphaned} ` +
      `alerting-disabled=${report.wouldResolve.alertingDisabled} healthy=${report.wouldResolve.healthy} ` +
      `webapp-disabled=${report.wouldResolve.webappDisabled} left-active=${report.leftActive}`
  );

  // ---- Phase 2: apply. Each flip is guarded by the primitive's status lock. ----
  for (const d of decisions) {
    try {
      const r = await resolveIncident(prisma, env, { kind: d.kind, id: d.id }, { reason: "auto_backfill", now });
      if (r.transitioned) report.resolved += 1;
      else report.leftActive += 1; // lost a race: someone else resolved it
    } catch (err) {
      report.leftActive += 1;
      log.error(`[alert-backfill] failed to resolve ${d.kind} ${d.id}: ${err instanceof Error ? err.message.slice(0, 200) : "unknown"}`);
    }
  }

  log.info(`[alert-backfill] done: scanned=${report.scanned} resolved=${report.resolved} left-active=${report.leftActive}`);
  return report;
}
