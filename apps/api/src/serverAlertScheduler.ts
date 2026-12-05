import type { PrismaClient, Server, ServerAlertConfig, ServerAlert } from "@prisma/client";
import type { Env } from "./env.js";
import { sendServerAlertNotification } from "./alerts.js";
import {
  getOrCreateGlobalSettings,
  resolveEffectiveSettings,
  evaluateServerHealth,
  type AlertType,
  type EffectiveSettings
} from "./services/serverHealth.js";
import {
  openOrReopenServerAlert,
  recordHealthyCycle,
  recordNonHealthyCycle,
  resolveIncident,
  schedulersMayRun,
  sendPendingRecoveryEmails
} from "./services/alertRecovery.js";

type ServerWithConfig = Server & {
  alertConfig: ServerAlertConfig | null;
  alerts: ServerAlert[];
};

async function createdAlertNotify(
  prisma: PrismaClient,
  env: Env,
  alert: ServerAlert,
  serverName: string,
  type: AlertType
): Promise<void> {
  // First DOWN notification, only for a genuinely new incident (never for a flap reopen).
  try {
    await sendServerAlertNotification(prisma, env, {
      alertId: alert.id,
      serverName,
      alertType: type,
      thresholdValue: alert.thresholdValue,
      actualValue: alert.actualValue,
      isRepeat: false
    });
  } catch {
    // Non-fatal
  }
}

/**
 * One evaluation of one alert type for one server.
 *
 *  unhealthy -> keep/open the incident (reopening a recently auto-resolved one
 *               instead of creating a new row + new email: flap suppression).
 *  healthy   -> count toward the N-consecutive-cycle recovery streak.
 *  unknown   -> (no data / unreachable host) NEVER healthy; breaks the streak.
 */
export async function checkAlertType(
  prisma: PrismaClient,
  env: Env,
  server: ServerWithConfig,
  settings: EffectiveSettings,
  type: AlertType,
  now: Date
): Promise<void> {
  const health = await evaluateServerHealth(prisma, server, type, settings, now);
  const existing = server.alerts.find((a) => a.type === type && a.status === "active");
  const target = existing ? ({ kind: "server", id: existing.id } as const) : null;

  if (health.state === "unhealthy") {
    if (target) {
      await recordNonHealthyCycle(prisma, target);
      return;
    }
    const opened = await openOrReopenServerAlert(prisma, {
      serverId: server.id,
      type,
      thresholdValue: health.thresholdValue,
      actualValue: health.actualValue,
      reopenWindowMin: env.ALERT_REOPEN_WINDOW_MIN,
      now
    });
    if (opened.kind === "created") await createdAlertNotify(prisma, env, opened.row, server.name, type);
    return;
  }

  if (!target) return;

  if (health.state === "healthy") {
    await recordHealthyCycle(prisma, env, target, env.ALERT_RECOVERY_CYCLES, now);
  } else {
    // unknown: unreachable != healthy
    await recordNonHealthyCycle(prisma, target);
  }
}

/**
 * Bug #2 fix: alerts on servers that are no longer evaluated (alerting disabled
 * or no config) used to stay "active" forever AND keep emitting 30-minute
 * repeat emails. Close them silently.
 */
async function sweepUnmonitoredAlerts(prisma: PrismaClient, env: Env, now: Date): Promise<void> {
  const stale = await prisma.serverAlert.findMany({
    where: {
      status: "active",
      server: { OR: [{ alertConfig: { is: null } }, { alertConfig: { is: { alertingEnabled: false } } }] }
    },
    select: { id: true }
  });
  for (const { id } of stale) {
    await resolveIncident(prisma, env, { kind: "server", id }, { reason: "auto_backfill", now });
  }
}

async function sendRepeatNotifications(prisma: PrismaClient, env: Env): Promise<void> {
  const repeatIntervalMs = 30 * 60 * 1000; // 30 minutes
  const repeatThreshold = new Date(Date.now() - repeatIntervalMs);

  const alertsNeedingRepeat = await prisma.serverAlert.findMany({
    where: {
      status: "active",
      lastNotifiedAt: { lt: repeatThreshold }
    },
    include: { server: true }
  });

  for (const alert of alertsNeedingRepeat) {
    try {
      await sendServerAlertNotification(prisma, env, {
        alertId: alert.id,
        serverName: alert.server.name,
        alertType: alert.type as "cpu" | "ram" | "offline",
        thresholdValue: alert.thresholdValue,
        actualValue: alert.actualValue,
        isRepeat: true
      });

      await prisma.serverAlert.update({
        where: { id: alert.id },
        data: {
          lastNotifiedAt: new Date(),
          notificationCount: { increment: 1 }
        }
      });
    } catch {
      // Non-fatal
    }
  }
}

export function startServerAlertScheduler(prisma: PrismaClient, env: Env): void {
  const intervalMs = 60 * 1000; // Check every minute
  let running = false; // ticks must not overlap (would race the streak counters)
  let warnedGate = false;

  const runOnce = async () => {
    if (!schedulersMayRun()) {
      // Startup backfill has not finished: a tick now could email about legacy alerts.
      if (!warnedGate) console.error("[server-alerts] tick skipped: startup backfill has not completed");
      warnedGate = true;
      return;
    }
    if (running) return;
    running = true;
    try {
      const now = new Date();
      const globalSettings = await getOrCreateGlobalSettings(prisma);

      try {
        await sweepUnmonitoredAlerts(prisma, env, now);
      } catch (err) {
        console.error("[server-alerts] unmonitored sweep failed", err instanceof Error ? err.message : "unknown");
      }

      const servers = (await prisma.server.findMany({
        where: { alertConfig: { alertingEnabled: true } },
        include: { alertConfig: true, alerts: { where: { status: "active" } } }
      })) as ServerWithConfig[];

      for (const server of servers) {
        const effectiveSettings = resolveEffectiveSettings(server.alertConfig, globalSettings);
        // Types are independent: one failing must not block the others.
        for (const type of ["cpu", "ram", "offline"] as const) {
          try {
            await checkAlertType(prisma, env, server, effectiveSettings, type, now);
          } catch (err) {
            console.error("[server-alerts] check failed", { serverId: server.id, type, error: err instanceof Error ? err.message : "unknown" });
          }
        }
      }

      await sendPendingRecoveryEmails(prisma, env, "server", new Date());

      try {
        await sendRepeatNotifications(prisma, env);
      } catch {
        // Non-fatal
      }
    } catch (err) {
      console.error("[server-alerts] tick failed", err instanceof Error ? err.message : "unknown");
    } finally {
      running = false;
    }
  };

  runOnce().catch(() => {});
  setInterval(() => {
    runOnce().catch(() => {});
  }, intervalMs).unref();
}
