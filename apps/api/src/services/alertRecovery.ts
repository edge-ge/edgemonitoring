import type { PrismaClient, ServerAlert, WebAppIncident } from "@prisma/client";
import type { Env } from "../env.js";
import { sendServerAlertRecoveryNotification, sendWebAppRecoveryNotification } from "../alerts.js";
import type { RecoveryNotifyResult } from "../alerts.js";

/**
 * Shared recovery primitive: the SINGLE place an alert / incident transitions to
 * "resolved". The manual-resolve routes, the schedulers and the startup backfill
 * all go through resolveIncident().
 *
 * Idempotency model (the notifiers are deliberately dumb and dedupe nothing):
 *   1. The status transition is the lock: updateMany({ id, status: <open value> }).
 *      Only the caller that sees count === 1 proceeds.
 *   2. The email is claimed separately: updateMany({ id, recoveryNotifiedAt: null })
 *      and sent only on count === 1. The claim is NEVER released on send failure
 *      (at-most-once, no retry loop).
 */

// ---------------------------------------------------------------------------
// Status vocabularies. They differ ON PURPOSE; never assume one.
//   ServerAlert         active | resolved
//   WebAppIncident      open   | resolved
//   SharedHostingAlert  pending | active | resolved   ("pending" = debouncing, not yet real)
// ---------------------------------------------------------------------------

export type IncidentKind = "server" | "webapp" | "hosting";
export type ResolvedReason = "auto_recovered" | "manual" | "auto_backfill";
export type NormalizedStatus = "active" | "resolved";

export const STATUS_VOCAB = {
  server: { unresolved: ["active"], resolved: "resolved" },
  webapp: { unresolved: ["open"], resolved: "resolved" },
  // Hosting alerts are resolved by cyberpanelAlertEvaluator, never by this primitive.
  hosting: { unresolved: ["pending", "active"], resolved: "resolved" }
} as const;

/**
 * Raw per-table status -> normalized status. Returns null for rows that are not
 * (yet) real incidents (hosting "pending") or for unrecognised values, so callers
 * exclude them rather than guess.
 */
export function normalizeStatus(kind: IncidentKind, raw: string): NormalizedStatus | null {
  switch (kind) {
    case "server":
      return raw === "active" ? "active" : raw === "resolved" ? "resolved" : null;
    case "webapp":
      return raw === "open" ? "active" : raw === "resolved" ? "resolved" : null;
    case "hosting":
      return raw === "active" ? "active" : raw === "resolved" ? "resolved" : null; // "pending" -> null
  }
}

// ---------------------------------------------------------------------------
// Startup-ordering gate. The legacy backfill MUST finish before anything can
// auto-resolve + email; otherwise hundreds of ancient alerts would each send a
// "restored" email on the first tick.
//   pending  - boot in progress: schedulers must not tick, no recovery email.
//   complete - backfill finished: normal operation.
//   failed   - backfill threw: schedulers run (monitoring must stay up) but
//              recovery emails stay suppressed until restart (fail closed on mail).
// ---------------------------------------------------------------------------

export type BackfillState = "pending" | "complete" | "failed";
let backfillState: BackfillState = "pending";

export function setBackfillState(state: BackfillState): void {
  backfillState = state;
}
export function getBackfillState(): BackfillState {
  return backfillState;
}
/** Schedulers call this at the top of every tick. */
export function schedulersMayRun(): boolean {
  return backfillState !== "pending";
}

// ---------------------------------------------------------------------------
// resolveIncident
// ---------------------------------------------------------------------------

export type IncidentTarget = { kind: "server" | "webapp"; id: string };

export type ResolveOptions = {
  reason: ResolvedReason;
  /** Only meaningful for reason "manual". */
  resolvedById?: string | null;
  now?: Date;
};

export type ResolveResult = {
  /** True only for the single caller that flipped the status. */
  transitioned: boolean;
  /** True if a recovery email dispatch was attempted by this call. */
  emailAttempted: boolean;
  email?: RecoveryNotifyResult;
};

const NOT_TRANSITIONED: ResolveResult = { transitioned: false, emailAttempted: false };

function describeError(err: unknown): string {
  return err instanceof Error ? `${err.name}: ${err.message}`.slice(0, 200) : "unknown";
}

/**
 * Email policy. A "restored" email is sent ONLY when ALL hold:
 *  - reason === "auto_recovered" (whitelist: manual clears and backfill NEVER email -
 *    a manual clear is not evidence the service recovered, and backfill is silent
 *    by contract),
 *  - the backfill gate is "complete",
 *  - the operator was actually told about the incident (lastNotifiedAt != null),
 *  - this call wins the recoveryNotifiedAt claim.
 */
function emailAllowed(reason: ResolvedReason, lastNotifiedAt: Date | null): boolean {
  return reason === "auto_recovered" && backfillState === "complete" && lastNotifiedAt !== null;
}

export async function resolveIncident(
  prisma: PrismaClient,
  env: Env,
  target: IncidentTarget,
  opts: ResolveOptions
): Promise<ResolveResult> {
  const now = opts.now ?? new Date();
  const resolvedById = opts.reason === "manual" ? (opts.resolvedById ?? null) : null;

  if (target.kind === "server") {
    const row = await prisma.serverAlert.findUnique({ where: { id: target.id } });
    if (!row) return NOT_TRANSITIONED;

    const flip = await prisma.serverAlert.updateMany({
      where: { id: row.id, status: { in: [...STATUS_VOCAB.server.unresolved] } },
      data: {
        status: STATUS_VOCAB.server.resolved,
        resolvedAt: now,
        resolvedReason: opts.reason,
        resolvedById,
        healthyStreak: 0
      }
    });
    if (flip.count !== 1) return NOT_TRANSITIONED;

    if (!emailAllowed(opts.reason, row.lastNotifiedAt)) return { transitioned: true, emailAttempted: false };
    // Deferred: with reopening enabled the email waits for the re-open window to
    // pass (sendPendingRecoveryEmails), so a flap can never send a false all-clear.
    if (env.ALERT_REOPEN_WINDOW_MIN > 0) return { transitioned: true, emailAttempted: false };
    return { transitioned: true, ...(await claimAndSendRecovery(prisma, env, target)) };
  }

  // webapp
  const row = await prisma.webAppIncident.findUnique({ where: { id: target.id } });
  if (!row) return NOT_TRANSITIONED;

  const flip = await prisma.webAppIncident.updateMany({
    where: { id: row.id, status: { in: [...STATUS_VOCAB.webapp.unresolved] } },
    data: {
      status: STATUS_VOCAB.webapp.resolved,
      resolvedAt: now,
      resolvedReason: opts.reason,
      resolvedById,
      healthyStreak: 0
    }
  });
  if (flip.count !== 1) return NOT_TRANSITIONED;

  if (!emailAllowed(opts.reason, row.lastNotifiedAt)) return { transitioned: true, emailAttempted: false };
  if (env.ALERT_REOPEN_WINDOW_MIN > 0) return { transitioned: true, emailAttempted: false };
  return { transitioned: true, ...(await claimAndSendRecovery(prisma, env, target)) };
}

/**
 * Claim + send the "restored" email for a row that is STILL resolved with reason
 * auto_recovered. The claim (recoveryNotifiedAt: null -> now) is the at-most-once
 * lock; it includes status/reason so a row that was reopened a moment ago can
 * never be claimed. The claim is never released on send failure.
 */
async function claimAndSendRecovery(
  prisma: PrismaClient,
  env: Env,
  target: IncidentTarget
): Promise<{ emailAttempted: boolean; email?: RecoveryNotifyResult }> {
  const stamp = new Date();
  try {
    if (target.kind === "server") {
      const claim = await prisma.serverAlert.updateMany({
        where: { id: target.id, status: "resolved", resolvedReason: "auto_recovered", recoveryNotifiedAt: null, lastNotifiedAt: { not: null } },
        data: { recoveryNotifiedAt: stamp }
      });
      if (claim.count !== 1) return { emailAttempted: false };
      const row = await prisma.serverAlert.findUniqueOrThrow({ where: { id: target.id } });
      // Deliberately independent of whether the server is still monitored: the operator
      // was told it was down, so the recovery is still true. A deleted server cascades
      // its alerts away, so no row exists then.
      const server = await prisma.server.findUnique({ where: { id: row.serverId }, select: { name: true } });
      const email = await sendServerAlertRecoveryNotification(prisma, env, {
        alertId: row.id,
        serverName: server?.name ?? "Unknown server",
        alertType: row.type as "cpu" | "ram" | "offline",
        triggeredAt: row.triggeredAt,
        resolvedAt: row.resolvedAt ?? stamp,
        thresholdValue: row.thresholdValue,
        actualValue: row.actualValue
      });
      return { emailAttempted: true, email };
    }
    const claim = await prisma.webAppIncident.updateMany({
      where: { id: target.id, status: "resolved", resolvedReason: "auto_recovered", recoveryNotifiedAt: null, lastNotifiedAt: { not: null } },
      data: { recoveryNotifiedAt: stamp }
    });
    if (claim.count !== 1) return { emailAttempted: false };
    const row = await prisma.webAppIncident.findUniqueOrThrow({ where: { id: target.id } });
    const app = await prisma.webApp.findUnique({ where: { id: row.webAppId }, select: { name: true, url: true } });
    const email = await sendWebAppRecoveryNotification(prisma, env, {
      incidentId: row.id,
      webAppName: app?.name ?? "Unknown web app",
      url: app?.url ?? "-",
      triggeredAt: row.triggeredAt,
      resolvedAt: row.resolvedAt ?? stamp,
      httpStatus: row.httpStatus,
      error: row.error
    });
    return { emailAttempted: true, email };
  } catch (err) {
    console.error("[alert-recovery] recovery email failed", { kind: target.kind, id: target.id, error: describeError(err) });
    return { emailAttempted: true };
  }
}

/** Rows older than this are never mailed by the deferred pass (e.g. after a long outage of this service). */
const PENDING_MAX_AGE_MS = 24 * 3_600_000;
/** Grace beyond the window so the deferred pass can never race a still-eligible reopen. */
const PENDING_GRACE_MS = 60_000;

/**
 * Deferred recovery emails. Sends the "restored" email for rows that were
 * auto-resolved at least ALERT_REOPEN_WINDOW_MIN (+grace) ago and are STILL
 * resolved/auto_recovered (a reopened row is active again, so it never matches).
 * Called from each scheduler tick; independent of whether the target is still
 * monitored. Never throws.
 */
export async function sendPendingRecoveryEmails(
  prisma: PrismaClient,
  env: Env,
  kind: "server" | "webapp",
  now: Date = new Date()
): Promise<number> {
  if (backfillState !== "complete") return 0;
  let sent = 0;
  try {
    const windowMs = env.ALERT_REOPEN_WINDOW_MIN * 60_000;
    const where = {
      status: "resolved",
      resolvedReason: "auto_recovered",
      recoveryNotifiedAt: null,
      lastNotifiedAt: { not: null },
      resolvedAt: {
        gte: new Date(now.getTime() - PENDING_MAX_AGE_MS),
        lte: new Date(now.getTime() - (windowMs > 0 ? windowMs + PENDING_GRACE_MS : 0))
      }
    };
    const rows =
      kind === "server"
        ? await prisma.serverAlert.findMany({ where, select: { id: true }, take: 200 })
        : await prisma.webAppIncident.findMany({ where, select: { id: true }, take: 200 });
    for (const r of rows) {
      const res = await claimAndSendRecovery(prisma, env, { kind, id: r.id });
      if (res.emailAttempted) sent += 1;
    }
  } catch (err) {
    console.error("[alert-recovery] pending recovery sweep failed", { kind, error: describeError(err) });
  }
  return sent;
}

// ---------------------------------------------------------------------------
// Streak handling (debounce)
// ---------------------------------------------------------------------------

export type CycleOutcome =
  | { outcome: "noop" } // row not unresolved any more (someone else resolved it)
  | { outcome: "streak"; streak: number }
  | { outcome: "resolved"; result: ResolveResult };

/**
 * One HEALTHY evaluation cycle. Increments the streak atomically; when it reaches
 * `cycles`, resolves via the primitive (reason auto_recovered).
 *
 * Callers must only invoke this for a positively-healthy observation. An
 * unreachable host, probe failure, timeout or agent gap is NOT healthy: call
 * recordNonHealthyCycle() for those instead.
 */
export async function recordHealthyCycle(
  prisma: PrismaClient,
  env: Env,
  target: IncidentTarget,
  cycles: number,
  now: Date = new Date()
): Promise<CycleOutcome> {
  let streak: number;
  if (target.kind === "server") {
    const bumped = await prisma.serverAlert.updateMany({
      where: { id: target.id, status: { in: [...STATUS_VOCAB.server.unresolved] } },
      data: { healthyStreak: { increment: 1 } }
    });
    if (bumped.count !== 1) return { outcome: "noop" };
    const row = await prisma.serverAlert.findUnique({ where: { id: target.id }, select: { healthyStreak: true } });
    if (!row) return { outcome: "noop" };
    streak = row.healthyStreak;
  } else {
    const bumped = await prisma.webAppIncident.updateMany({
      where: { id: target.id, status: { in: [...STATUS_VOCAB.webapp.unresolved] } },
      data: { healthyStreak: { increment: 1 } }
    });
    if (bumped.count !== 1) return { outcome: "noop" };
    const row = await prisma.webAppIncident.findUnique({ where: { id: target.id }, select: { healthyStreak: true } });
    if (!row) return { outcome: "noop" };
    streak = row.healthyStreak;
  }

  if (streak < cycles) return { outcome: "streak", streak };

  const result = await resolveIncident(prisma, env, target, { reason: "auto_recovered", now });
  return result.transitioned ? { outcome: "resolved", result } : { outcome: "noop" };
}

/**
 * An unhealthy OR unknown cycle: breaks the consecutive-healthy run. Unknown
 * (unreachable / no data) deliberately resets too - "consecutive" means
 * consecutive positively-observed healthy cycles.
 */
export async function recordNonHealthyCycle(prisma: PrismaClient, target: IncidentTarget): Promise<void> {
  if (target.kind === "server") {
    await prisma.serverAlert.updateMany({
      where: { id: target.id, status: { in: [...STATUS_VOCAB.server.unresolved] }, healthyStreak: { gt: 0 } },
      data: { healthyStreak: 0 }
    });
  } else {
    await prisma.webAppIncident.updateMany({
      where: { id: target.id, status: { in: [...STATUS_VOCAB.webapp.unresolved] }, healthyStreak: { gt: 0 } },
      data: { healthyStreak: 0 }
    });
  }
}

// ---------------------------------------------------------------------------
// Open / reopen (flap suppression)
// ---------------------------------------------------------------------------

export type OpenOutcome<T> =
  | { kind: "created"; row: T } // brand-new incident: caller sends the DOWN notification
  | { kind: "reopened"; row: T } // flap: same row reused, NO new DOWN notification
  | { kind: "existing"; row: T }; // already open

async function withOneRetry<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (first) {
    // A concurrent writer can abort an interactive SQLite transaction (SQLITE_BUSY*).
    // The retry re-reads, so it will see the winner's row instead of creating a twin.
    try {
      return await fn();
    } catch {
      throw first;
    }
  }
}

export async function openOrReopenServerAlert(
  prisma: PrismaClient,
  params: {
    serverId: string;
    type: "cpu" | "ram" | "offline";
    thresholdValue: number | null;
    actualValue: number | null;
    reopenWindowMin: number;
    now?: Date;
  }
): Promise<OpenOutcome<ServerAlert>> {
  const now = params.now ?? new Date();
  return withOneRetry(() =>
    prisma.$transaction(async (tx): Promise<OpenOutcome<ServerAlert>> => {
      const active = await tx.serverAlert.findFirst({
        where: { serverId: params.serverId, type: params.type, status: "active" }
      });
      if (active) return { kind: "existing", row: active };

      if (params.reopenWindowMin > 0) {
        const cutoff = new Date(now.getTime() - params.reopenWindowMin * 60_000);
        // Only AUTO-recovered rows are reopenable: a manual clear is an explicit operator
        // decision, and backfilled rows are legacy.
        const recent = await tx.serverAlert.findFirst({
          where: {
            serverId: params.serverId,
            type: params.type,
            status: "resolved",
            resolvedReason: "auto_recovered",
            resolvedAt: { gte: cutoff }
          },
          orderBy: { resolvedAt: "desc" }
        });
        if (recent) {
          const flip = await tx.serverAlert.updateMany({
            where: { id: recent.id, status: "resolved", resolvedReason: "auto_recovered" },
            data: {
              status: "active",
              resolvedAt: null,
              resolvedReason: null,
              resolvedById: null,
              healthyStreak: 0,
              // The outage did not end: any recovery stamp is void so the genuine final
              // recovery can notify. (With deferral the stamp is normally still null here.)
              recoveryNotifiedAt: null,
              thresholdValue: params.thresholdValue,
              actualValue: params.actualValue
            }
          });
          if (flip.count === 1) {
            const row = await tx.serverAlert.findUniqueOrThrow({ where: { id: recent.id } });
            return { kind: "reopened", row };
          }
        }
      }

      const row = await tx.serverAlert.create({
        data: {
          serverId: params.serverId,
          type: params.type,
          thresholdValue: params.thresholdValue,
          actualValue: params.actualValue,
          status: "active",
          triggeredAt: now,
          lastNotifiedAt: now,
          notificationCount: 1
        }
      });
      return { kind: "created", row };
    })
  );
}

/**
 * Upholds "at most one open WebAppIncident per WebApp". SQLite cannot enforce
 * it, so this is the ONLY code path allowed to open one. If >1 open row is ever
 * found it keeps the oldest and closes the extras silently (auto_backfill).
 */
export async function openOrReopenWebAppIncident(
  prisma: PrismaClient,
  params: {
    webAppId: string;
    httpStatus: number | null;
    error: string | null;
    reopenWindowMin: number;
    now?: Date;
  }
): Promise<OpenOutcome<WebAppIncident>> {
  const now = params.now ?? new Date();
  return withOneRetry(() =>
    prisma.$transaction(async (tx): Promise<OpenOutcome<WebAppIncident>> => {
      const open = await tx.webAppIncident.findMany({
        where: { webAppId: params.webAppId, status: "open" },
        orderBy: { triggeredAt: "asc" }
      });
      if (open.length > 0) {
        const [keep, ...extras] = open;
        if (extras.length > 0) {
          console.error("[alert-recovery] multiple open incidents for one web app; closing extras", {
            webAppId: params.webAppId,
            extras: extras.length
          });
          await tx.webAppIncident.updateMany({
            where: { id: { in: extras.map((e) => e.id) }, status: "open" },
            data: { status: "resolved", resolvedAt: now, resolvedReason: "auto_backfill", healthyStreak: 0 }
          });
        }
        return { kind: "existing", row: keep! };
      }

      if (params.reopenWindowMin > 0) {
        const cutoff = new Date(now.getTime() - params.reopenWindowMin * 60_000);
        const recent = await tx.webAppIncident.findFirst({
          where: {
            webAppId: params.webAppId,
            status: "resolved",
            resolvedReason: "auto_recovered",
            resolvedAt: { gte: cutoff }
          },
          orderBy: { resolvedAt: "desc" }
        });
        if (recent) {
          const flip = await tx.webAppIncident.updateMany({
            where: { id: recent.id, status: "resolved", resolvedReason: "auto_recovered" },
            data: {
              status: "open",
              resolvedAt: null,
              resolvedReason: null,
              resolvedById: null,
              healthyStreak: 0,
              recoveryNotifiedAt: null,
              httpStatus: params.httpStatus,
              error: params.error
            }
          });
          if (flip.count === 1) {
            const row = await tx.webAppIncident.findUniqueOrThrow({ where: { id: recent.id } });
            return { kind: "reopened", row };
          }
        }
      }

      const row = await tx.webAppIncident.create({
        data: {
          webAppId: params.webAppId,
          status: "open",
          triggeredAt: now,
          httpStatus: params.httpStatus,
          error: params.error
        }
      });
      return { kind: "created", row };
    })
  );
}
