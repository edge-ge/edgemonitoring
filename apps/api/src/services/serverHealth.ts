import type { PrismaClient, ServerAlertConfig, ServerAlertSettings } from "@prisma/client";

/**
 * Shared, side-effect-free health evaluation for server alerts. Used by BOTH the
 * live scheduler and the startup backfill so "is this alert's target healthy?"
 * has exactly one definition.
 */

export type AlertType = "cpu" | "ram" | "offline";

export type EffectiveSettings = {
  cpuThresholdPct: number;
  cpuDurationMin: number;
  ramThresholdPct: number;
  ramDurationMin: number;
  offlineTimeoutMin: number;
};

/**
 * healthy   - positively observed to be within threshold from a reachable target.
 * unhealthy - positively observed to violate the threshold (or offline).
 * unknown   - no usable evidence (no metrics, or the host is unreachable/stale).
 *
 * UNREACHABLE != HEALTHY. "unknown" must never count toward a recovery streak
 * and must never resolve anything.
 */
export type HealthState = "healthy" | "unhealthy" | "unknown";

export type HealthReading = {
  state: HealthState;
  /** Measured value (cpu/ram used %), rounded to 0.1. null for offline / unknown. */
  actualValue: number | null;
  thresholdValue: number;
};

export async function getOrCreateGlobalSettings(prisma: PrismaClient): Promise<ServerAlertSettings> {
  let settings = await prisma.serverAlertSettings.findFirst();
  if (!settings) {
    settings = await prisma.serverAlertSettings.create({
      data: {
        cpuThresholdPct: 90,
        cpuDurationMin: 5,
        ramThresholdPct: 90,
        ramDurationMin: 5,
        offlineTimeoutMin: 3
      }
    });
  }
  return settings;
}

export function resolveEffectiveSettings(
  config: ServerAlertConfig | null,
  global: ServerAlertSettings
): EffectiveSettings {
  return {
    cpuThresholdPct: config?.cpuThresholdPct ?? global.cpuThresholdPct,
    cpuDurationMin: config?.cpuDurationMin ?? global.cpuDurationMin,
    ramThresholdPct: config?.ramThresholdPct ?? global.ramThresholdPct,
    ramDurationMin: config?.ramDurationMin ?? global.ramDurationMin,
    offlineTimeoutMin: config?.offlineTimeoutMin ?? global.offlineTimeoutMin
  };
}

export async function evaluateServerHealth(
  prisma: PrismaClient,
  server: { id: string; lastSeenAt: Date | null },
  type: AlertType,
  settings: EffectiveSettings,
  now: Date
): Promise<HealthReading> {
  const offlineCutoff = new Date(now.getTime() - settings.offlineTimeoutMin * 60_000);
  const reachable = server.lastSeenAt !== null && server.lastSeenAt >= offlineCutoff;

  if (type === "offline") {
    return {
      state: reachable ? "healthy" : "unhealthy",
      actualValue: null,
      thresholdValue: settings.offlineTimeoutMin
    };
  }

  const isCpu = type === "cpu";
  const durationMin = isCpu ? settings.cpuDurationMin : settings.ramDurationMin;
  const thresholdValue = isCpu ? settings.cpuThresholdPct : settings.ramThresholdPct;

  const metrics = await prisma.serverMetricMinute.findMany({
    where: { serverId: server.id, minuteStart: { gte: new Date(now.getTime() - durationMin * 60_000) } }
  });
  const totalSamples = metrics.reduce((sum, m) => sum + m.samples, 0);
  if (metrics.length === 0 || totalSamples === 0) {
    return { state: "unknown", actualValue: null, thresholdValue };
  }

  let avg: number;
  if (isCpu) {
    avg = metrics.reduce((sum, m) => sum + m.cpuLoadSum, 0) / totalSamples;
  } else {
    // memUsedPctSum stores AVAILABLE ram %, so used% = 100 - available.
    avg = 100 - metrics.reduce((sum, m) => sum + m.memUsedPctSum, 0) / totalSamples;
  }
  const actualValue = Math.round(avg * 10) / 10;

  if (avg >= thresholdValue) {
    // A violation is a violation even if the host has just gone quiet.
    return { state: "unhealthy", actualValue, thresholdValue };
  }

  // Looks fine, but the evidence is only trustworthy if the host is still reporting.
  // Buffered minute rows from a host that has since gone silent say nothing about
  // its current state, so they must not produce a "healthy" verdict.
  if (!reachable) return { state: "unknown", actualValue, thresholdValue };
  return { state: "healthy", actualValue, thresholdValue };
}
