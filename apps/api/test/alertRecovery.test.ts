/**
 * Self-clearing alerts: integration tests against a REAL temp SQLite DB (migrations
 * applied) and a REAL local SMTP sink that counts messages. Nothing touches prod.
 *
 *   cd apps/api && npm test        (Node >= 22.19)
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { createServer as createNetServer, type Server as NetServer } from "node:net";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "alert-recovery-"));
process.env.DATABASE_URL = `file:${join(dir, "test.db")}`;
process.env.SSH_KEY_MASTER_SECRET = "test-secret-test-secret-test-secret";
process.env.CHECK_INTERVAL_SECONDS = "1";

// ---- fake SMTP sink ----
const mails: string[] = []; // subjects
let smtp: NetServer;
async function startSmtp(): Promise<number> {
  smtp = createNetServer((sock) => {
    let inData = false;
    let buf = "";
    sock.write("220 test ESMTP\r\n");
    sock.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      for (;;) {
        if (inData) {
          const end = buf.indexOf("\r\n.\r\n");
          if (end === -1) return;
          const msg = buf.slice(0, end);
          buf = buf.slice(end + 5);
          inData = false;
          const m = /^Subject: (.*)$/im.exec(msg);
          mails.push(m ? m[1]! : "(none)");
          sock.write("250 OK\r\n");
          continue;
        }
        const nl = buf.indexOf("\r\n");
        if (nl === -1) return;
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 2);
        const cmd = line.slice(0, 4).toUpperCase();
        if (cmd === "EHLO" || cmd === "HELO") sock.write("250 test\r\n");
        else if (cmd === "DATA") { inData = true; sock.write("354 go\r\n"); }
        else if (cmd === "QUIT") { sock.write("221 bye\r\n"); sock.end(); }
        else sock.write("250 OK\r\n");
      }
    });
    sock.on("error", () => {});
  });
  await new Promise<void>((r) => smtp.listen(0, "127.0.0.1", r));
  return (smtp.address() as { port: number }).port;
}
const recoveryMails = () => mails.filter((s) => s.startsWith("RESOLVED"));
const downMails = () => mails.filter((s) => !s.startsWith("RESOLVED"));

type Mods = {
  prisma: typeof import("../src/db.js").prisma;
  env: import("../src/env.js").Env;
  rec: typeof import("../src/services/alertRecovery.js");
  sched: typeof import("../src/serverAlertScheduler.js");
  backfill: typeof import("../src/services/alertBackfill.js");
};
let M: Mods;

before(async () => {
  execSync("npx prisma migrate deploy", { cwd: join(import.meta.dirname, ".."), env: process.env, stdio: "pipe" });
  const port = await startSmtp();
  const { prisma } = await import("../src/db.js");
  const { getEnv } = await import("../src/env.js");
  M = {
    prisma,
    env: getEnv(),
    rec: await import("../src/services/alertRecovery.js"),
    sched: await import("../src/serverAlertScheduler.js"),
    backfill: await import("../src/services/alertBackfill.js")
  };
  const user = await prisma.user.create({ data: { email: "ops@example.test", passwordHash: "x", fullName: "Ops", role: "admin" } });
  await prisma.alertRecipient.create({ data: { userId: user.id, email: "ops@example.test", method: "email" } });
  await prisma.smtpSettings.create({ data: { host: "127.0.0.1", port, secure: false, fromEmail: "mon@example.test" } });
  M.rec.setBackfillState("complete");
});

after(async () => {
  await M.prisma.$disconnect();
  smtp?.close();
  rmSync(dir, { recursive: true, force: true });
});

const T0 = new Date("2026-01-01T00:00:00Z");
const at = (min: number) => new Date(T0.getTime() + min * 60_000);
let n = 0;
async function mkServer(opts: { lastSeenAt?: Date | null; alerting?: boolean } = {}) {
  n += 1;
  return M.prisma.server.create({
    data: {
      name: `srv-${n}`,
      lastSeenAt: opts.lastSeenAt === undefined ? new Date() : opts.lastSeenAt,
      ...(opts.alerting === false ? {} : { alertConfig: { create: { alertingEnabled: true, cpuDurationMin: 1, cpuThresholdPct: 90 } } })
    }
  });
}
async function mkAlert(serverId: string, over: Record<string, unknown> = {}) {
  return M.prisma.serverAlert.create({
    data: { serverId, type: "offline", status: "active", triggeredAt: at(-600), lastNotifiedAt: at(-599), notificationCount: 1, ...over }
  });
}
// Stamp leftovers from earlier tests so a later flush only sees this test's rows.
async function quiesce() {
  await M.prisma.serverAlert.updateMany({ where: { recoveryNotifiedAt: null, resolvedReason: "auto_recovered" }, data: { recoveryNotifiedAt: new Date() } });
  await M.prisma.webAppIncident.updateMany({ where: { recoveryNotifiedAt: null, resolvedReason: "auto_recovered" }, data: { recoveryNotifiedAt: new Date() } });
}
const flushServer = (now: Date, env = M.env) => M.rec.sendPendingRecoveryEmails(M.prisma, env, "server", now);
const min = (base: Date, m: number) => new Date(base.getTime() + m * 60_000);
const settle = () => new Promise((r) => setTimeout(r, 150));

test("N=2: one healthy cycle keeps it active (streak 1), second resolves and emails once", async () => {
  mails.length = 0;
  const s = await mkServer();
  const a = await mkAlert(s.id);
  const r1 = await M.rec.recordHealthyCycle(M.prisma, M.env, { kind: "server", id: a.id }, 2);
  assert.equal(r1.outcome, "streak");
  let row = await M.prisma.serverAlert.findUniqueOrThrow({ where: { id: a.id } });
  assert.equal(row.status, "active");
  assert.equal(row.healthyStreak, 1);
  assert.equal(recoveryMails().length, 0);
  const r2 = await M.rec.recordHealthyCycle(M.prisma, M.env, { kind: "server", id: a.id }, 2);
  assert.equal(r2.outcome, "resolved");
  row = await M.prisma.serverAlert.findUniqueOrThrow({ where: { id: a.id } });
  assert.equal(row.status, "resolved");
  assert.equal(row.resolvedReason, "auto_recovered");
  assert.equal(row.recoveryNotifiedAt, null, "email is deferred past the re-open window");
  assert.equal(recoveryMails().length, 0);
  await flushServer(new Date(Date.now() + 20 * 60_000));
  assert.equal(recoveryMails().length, 1);
});

test("alternating healthy/unhealthy forever never resolves and never emails", async () => {
  mails.length = 0;
  const s = await mkServer();
  const a = await mkAlert(s.id);
  for (let i = 0; i < 40; i++) {
    if (i % 2 === 0) await M.rec.recordHealthyCycle(M.prisma, M.env, { kind: "server", id: a.id }, 2);
    else await M.rec.recordNonHealthyCycle(M.prisma, { kind: "server", id: a.id });
  }
  const row = await M.prisma.serverAlert.findUniqueOrThrow({ where: { id: a.id } });
  assert.equal(row.status, "active");
  assert.equal(recoveryMails().length, 0);
});

test("idempotency: sequential + concurrent resolve => one flip, one email, one stamp", async () => {
  mails.length = 0;
  const s = await mkServer();
  const a = await mkAlert(s.id);
  const results = await Promise.all(
    Array.from({ length: 12 }, () => M.rec.resolveIncident(M.prisma, M.env, { kind: "server", id: a.id }, { reason: "auto_recovered" }))
  );
  assert.equal(results.filter((r) => r.transitioned).length, 1);
  const again = await M.rec.resolveIncident(M.prisma, M.env, { kind: "server", id: a.id }, { reason: "auto_recovered" });
  assert.equal(again.transitioned, false);
  const later = new Date(Date.now() + 20 * 60_000);
  await Promise.all(Array.from({ length: 8 }, () => flushServer(later))); // concurrent sweeps
  await flushServer(later);
  assert.equal(recoveryMails().length, 1);
  assert.ok((await M.prisma.serverAlert.findUniqueOrThrow({ where: { id: a.id } })).recoveryNotifiedAt);
});

test("no email: lastNotifiedAt null, auto_backfill, manual, kill switch", async () => {
  mails.length = 0;
  const s = await mkServer();
  const never = await mkAlert(s.id, { lastNotifiedAt: null });
  const backfill = await mkAlert(s.id);
  const manual = await mkAlert(s.id);
  const killed = await mkAlert(s.id);
  const R = (id: string, reason: "auto_recovered" | "manual" | "auto_backfill", env = M.env) =>
    M.rec.resolveIncident(M.prisma, env, { kind: "server", id }, { reason, resolvedById: null });
  await R(never.id, "auto_recovered");
  await R(backfill.id, "auto_backfill");
  const u = await M.prisma.user.findFirstOrThrow();
  await M.rec.resolveIncident(M.prisma, M.env, { kind: "server", id: manual.id }, { reason: "manual", resolvedById: u.id });
  await R(killed.id, "auto_recovered", { ...M.env, RECOVERY_EMAILS_ENABLED: false });
  assert.equal(mails.length, 0);
  for (const id of [never.id, backfill.id, manual.id, killed.id]) {
    assert.equal((await M.prisma.serverAlert.findUniqueOrThrow({ where: { id } })).status, "resolved");
  }
  const m = await M.prisma.serverAlert.findUniqueOrThrow({ where: { id: manual.id } });
  assert.equal(m.resolvedReason, "manual");
  assert.equal(m.resolvedById, u.id);
});

test("FLAP: CPU hovering at threshold => ONE row, ONE down email, ONE recovery email", async () => {
  mails.length = 0;
  const s = await mkServer();
  const server = () => M.prisma.server.findUniqueOrThrow({ where: { id: s.id }, include: { alertConfig: true, alerts: { where: { status: "active" } } } });
  // high, low, low, high, low, low, ... (period 3 cycles, 1 minute apart)
  const pattern = [95, 50, 50];
  for (let i = 0; i < 30; i++) {
    const now = at(i);
    await M.prisma.serverMetricMinute.deleteMany({ where: { serverId: s.id } });
    await M.prisma.serverMetricMinute.create({ data: { serverId: s.id, minuteStart: now, cpuLoadSum: pattern[i % 3]!, memUsedPctSum: 50, samples: 1 } });
    await M.prisma.server.update({ where: { id: s.id }, data: { lastSeenAt: now } });
    const sv = await server();
    await M.sched.checkAlertType(M.prisma, M.env, sv as never, { cpuThresholdPct: 90, cpuDurationMin: 1, ramThresholdPct: 90, ramDurationMin: 1, offlineTimeoutMin: 3 }, "cpu", now);
  }
  const rows = await M.prisma.serverAlert.findMany({ where: { serverId: s.id, type: "cpu" } });
  assert.equal(rows.length, 1, "one incident row for the whole flap");
  assert.equal(downMails().length, 1, "one down email");
  assert.equal(recoveryMails().length, 0, "no recovery email while still inside the re-open window");
  await flushServer(new Date(Date.now() + 20 * 60_000));
  assert.equal(recoveryMails().length, 1, "exactly one recovery email for the whole flap");

  // a REAL new outage after the re-open window is a new row + new down email
  const later = at(30 + 60);
  await M.prisma.serverMetricMinute.deleteMany({ where: { serverId: s.id } });
  await M.prisma.serverMetricMinute.create({ data: { serverId: s.id, minuteStart: later, cpuLoadSum: 50, memUsedPctSum: 50, samples: 1 } });
  await M.prisma.server.update({ where: { id: s.id }, data: { lastSeenAt: later } });
  const settings = { cpuThresholdPct: 90, cpuDurationMin: 1, ramThresholdPct: 90, ramDurationMin: 1, offlineTimeoutMin: 3 };
  // settle the (possibly active) row first with two healthy cycles
  for (let k = 0; k < 2; k++) await M.sched.checkAlertType(M.prisma, M.env, (await server()) as never, settings, "cpu", at(30 + 60 + k));
  const t2 = at(30 + 60 + 40);
  await M.prisma.serverMetricMinute.deleteMany({ where: { serverId: s.id } });
  await M.prisma.serverMetricMinute.create({ data: { serverId: s.id, minuteStart: t2, cpuLoadSum: 99, memUsedPctSum: 50, samples: 1 } });
  await M.prisma.server.update({ where: { id: s.id }, data: { lastSeenAt: t2 } });
  await M.sched.checkAlertType(M.prisma, M.env, (await server()) as never, settings, "cpu", t2);
  assert.equal((await M.prisma.serverAlert.count({ where: { serverId: s.id, type: "cpu" } })), 2);
  assert.equal(downMails().length, 2);
});

test("deferred (a): resolve -> past window -> exactly one recovery email; none inside window", async () => {
  mails.length = 0; await quiesce();
  const base = new Date();
  const s = await mkServer();
  const a = await mkAlert(s.id);
  await M.rec.resolveIncident(M.prisma, M.env, { kind: "server", id: a.id }, { reason: "auto_recovered", now: base });
  assert.equal((await M.prisma.serverAlert.findUniqueOrThrow({ where: { id: a.id } })).status, "resolved", "UI clears immediately");
  await flushServer(min(base, 5));
  assert.equal(recoveryMails().length, 0);
  await flushServer(min(base, 12));
  await flushServer(min(base, 13));
  assert.equal(recoveryMails().length, 1);
});

test("deferred (b): resolve -> reopen inside window -> zero recovery emails, row active", async () => {
  mails.length = 0; await quiesce();
  const base = new Date();
  const s = await mkServer();
  const a = await mkAlert(s.id, { type: "cpu" });
  await M.rec.resolveIncident(M.prisma, M.env, { kind: "server", id: a.id }, { reason: "auto_recovered", now: base });
  const o = await M.rec.openOrReopenServerAlert(M.prisma, { serverId: s.id, type: "cpu", thresholdValue: 90, actualValue: 97, reopenWindowMin: 10, now: min(base, 3) });
  assert.equal(o.kind, "reopened");
  assert.equal(o.row.id, a.id);
  const row = await M.prisma.serverAlert.findUniqueOrThrow({ where: { id: a.id } });
  assert.equal(row.status, "active");
  assert.equal(row.recoveryNotifiedAt, null);
  await flushServer(min(base, 60));
  assert.equal(mails.length, 0);
});

test("deferred (c): resolve -> reopen -> resolve => exactly one recovery email, for the final recovery", async () => {
  mails.length = 0; await quiesce();
  const base = new Date();
  const s = await mkServer();
  const a = await mkAlert(s.id, { type: "ram" });
  const id = { kind: "server", id: a.id } as const;
  await M.rec.resolveIncident(M.prisma, M.env, id, { reason: "auto_recovered", now: base });
  await M.rec.openOrReopenServerAlert(M.prisma, { serverId: s.id, type: "ram", thresholdValue: 90, actualValue: 95, reopenWindowMin: 10, now: min(base, 3) });
  await M.rec.resolveIncident(M.prisma, M.env, id, { reason: "auto_recovered", now: min(base, 5) });
  await flushServer(min(base, 10)); // inside the NEW window (resolved at +5)
  assert.equal(mails.length, 0);
  await Promise.all([flushServer(min(base, 20)), flushServer(min(base, 20))]);
  await flushServer(min(base, 25));
  assert.equal(recoveryMails().length, 1);
  assert.equal(downMails().length, 0);
});

test("deferred (d): window=0 sends immediately and the sweep never double-sends", async () => {
  mails.length = 0; await quiesce();
  const env0 = { ...M.env, ALERT_REOPEN_WINDOW_MIN: 0 };
  const s = await mkServer();
  const a = await mkAlert(s.id);
  await M.rec.resolveIncident(M.prisma, env0, { kind: "server", id: a.id }, { reason: "auto_recovered" });
  assert.equal(recoveryMails().length, 1);
  await flushServer(new Date(Date.now() + 3_600_000), env0);
  assert.equal(recoveryMails().length, 1);
});

test("deferred: still sent when alerting was disabled after recovery; web app deferred too", async () => {
  mails.length = 0; await quiesce();
  const base = new Date();
  const s = await mkServer();
  const a = await mkAlert(s.id);
  await M.rec.resolveIncident(M.prisma, M.env, { kind: "server", id: a.id }, { reason: "auto_recovered", now: base });
  await M.prisma.serverAlertConfig.update({ where: { serverId: s.id }, data: { alertingEnabled: false } });
  const app = await M.prisma.webApp.create({ data: { name: "def", url: "http://d.test", enabled: false } });
  const inc = await M.prisma.webAppIncident.create({ data: { webAppId: app.id, status: "open", triggeredAt: min(base, -30), lastNotifiedAt: min(base, -30) } });
  await M.rec.resolveIncident(M.prisma, M.env, { kind: "webapp", id: inc.id }, { reason: "auto_recovered", now: base });
  assert.equal(mails.length, 0);
  await flushServer(min(base, 15));
  await M.rec.sendPendingRecoveryEmails(M.prisma, M.env, "webapp", min(base, 15));
  assert.equal(recoveryMails().length, 2);
});

test("UNREACHABLE != HEALTHY: stale host never resolves (cpu low metrics, offline alert)", async () => {
  mails.length = 0;
  const stale = at(-120);
  const s = await mkServer({ lastSeenAt: stale });
  const cpu = await mkAlert(s.id, { type: "cpu" });
  const off = await mkAlert(s.id, { type: "offline" });
  const now = at(0);
  await M.prisma.serverMetricMinute.create({ data: { serverId: s.id, minuteStart: at(-0.5), cpuLoadSum: 1, memUsedPctSum: 90, samples: 1 } });
  const settings = { cpuThresholdPct: 90, cpuDurationMin: 1, ramThresholdPct: 90, ramDurationMin: 1, offlineTimeoutMin: 3 };
  for (let i = 0; i < 6; i++) {
    const sv = await M.prisma.server.findUniqueOrThrow({ where: { id: s.id }, include: { alertConfig: true, alerts: { where: { status: "active" } } } });
    for (const t of ["cpu", "offline"] as const) await M.sched.checkAlertType(M.prisma, M.env, sv as never, settings, t, now);
  }
  for (const id of [cpu.id, off.id]) assert.equal((await M.prisma.serverAlert.findUniqueOrThrow({ where: { id } })).status, "active");
  assert.equal(mails.length, 0);
});

test("web app: at most one open incident under concurrency; resolve emails once", async () => {
  mails.length = 0;
  const app = await M.prisma.webApp.create({ data: { name: "shop", url: "http://example.test" } });
  const outs = await Promise.all(
    Array.from({ length: 10 }, () => M.rec.openOrReopenWebAppIncident(M.prisma, { webAppId: app.id, httpStatus: 503, error: "x", reopenWindowMin: 10 }).catch(() => null))
  );
  assert.ok(outs.some((o) => o?.kind === "created"));
  assert.equal(await M.prisma.webAppIncident.count({ where: { webAppId: app.id, status: "open" } }), 1);
  assert.equal(outs.filter((o) => o?.kind === "created").length, 1);
});

test("uptime scheduler e2e: up -> down -> up gives open incident, 1 down email, 1 recovery email", async () => {
  mails.length = 0;
  let code = 200;
  const http: HttpServer = createHttpServer((_q, res) => { res.statusCode = code; res.end("x"); });
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
  const port = (http.address() as { port: number }).port;
  const app = await M.prisma.webApp.create({ data: { name: "e2e", url: `http://127.0.0.1:${port}/` } });
  const { startUptimeScheduler } = await import("../src/scheduler.js");
  startUptimeScheduler(M.prisma, { ...M.env, ALERT_REOPEN_WINDOW_MIN: 0 });
  const until = async (fn: () => Promise<boolean>, ms = 15000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (await fn()) return; await new Promise((r) => setTimeout(r, 200)); }
    assert.fail("timeout");
  };
  const checks = () => M.prisma.uptimeCheckResult.count({ where: { webAppId: app.id } });
  await until(async () => (await checks()) >= 1);
  code = 503;
  await until(async () => (await M.prisma.webAppIncident.count({ where: { webAppId: app.id, status: "open" } })) === 1);
  code = 200;
  await until(async () => (await M.prisma.webAppIncident.count({ where: { webAppId: app.id, status: "resolved" } })) === 1);
  await settle();
  const inc = await M.prisma.webAppIncident.findFirstOrThrow({ where: { webAppId: app.id } });
  assert.equal(inc.resolvedReason, "auto_recovered");
  assert.equal(downMails().length, 1);
  assert.equal(recoveryMails().length, 1);
  assert.equal(await M.prisma.webAppIncident.count({ where: { webAppId: app.id } }), 1);
  await M.prisma.webApp.update({ where: { id: app.id }, data: { enabled: false } }); // stop probing
  http.close();
});

test("backfill: 0 emails, idempotent, unhealthy stay active, nothing deleted, runs before schedulers", async () => {
  mails.length = 0;
  const disabled = await mkServer({ alerting: false });
  const healthy = await mkServer({ lastSeenAt: new Date() });
  const down = await mkServer({ lastSeenAt: at(-100000) });
  const young = await mkServer({ lastSeenAt: new Date() });
  const ids: string[] = [];
  for (let i = 0; i < 120; i++) ids.push((await mkAlert(disabled.id, { type: i % 2 ? "cpu" : "ram" })).id);
  for (let i = 0; i < 90; i++) ids.push((await mkAlert(healthy.id, { type: "offline" })).id);
  const stillDown = await mkAlert(down.id, { type: "offline" });
  const youngAlert = await mkAlert(young.id, { type: "offline", triggeredAt: new Date() });
  const before = await M.prisma.serverAlert.count();

  // ordering proof: while the gate is "pending" the scheduler must not tick at all
  M.rec.setBackfillState("pending");
  M.sched.startServerAlertScheduler(M.prisma, M.env);
  await settle();
  assert.equal(await M.prisma.serverAlert.count({ where: { id: { in: ids }, status: "resolved" } }), 0);
  assert.equal(mails.length, 0);

  const rep = await M.backfill.runAlertBackfill(M.prisma, M.env, { info: () => {}, error: () => {} });
  M.rec.setBackfillState("complete");
  assert.ok(rep.resolved >= 210, "includes leftovers from earlier tests");
  assert.equal(mails.length, 0, "backfill is email-silent");
  assert.equal(await M.prisma.serverAlert.count({ where: { id: { in: ids }, resolvedReason: "auto_backfill" } }), 210);
  assert.equal((await M.prisma.serverAlert.findUniqueOrThrow({ where: { id: stillDown.id } })).status, "active");
  assert.equal((await M.prisma.serverAlert.findUniqueOrThrow({ where: { id: youngAlert.id } })).status, "active");
  assert.equal(await M.prisma.serverAlert.count(), before, "no rows deleted");

  const rep2 = await M.backfill.runAlertBackfill(M.prisma, M.env, { info: () => {}, error: () => {} });
  assert.equal(rep2.resolved, 0, "second boot changes nothing");
  assert.equal(mails.length, 0);
});

test("incidents API: contract, guard, cross-source pagination, count, manual resolve", async () => {
  const Fastify = (await import("fastify")).default;
  const sensible = (await import("@fastify/sensible")).default;
  const { routeGuardPlugin } = await import("../src/plugins/routeGuard.js");
  const { incidentsRoutes } = await import("../src/routes/incidents.js");
  const { serverAlertsRoutes } = await import("../src/routes/serverAlerts.js");
  const { createSession } = await import("../src/services/userAuth.js");
  const app = Fastify();
  await app.register(sensible);
  await app.register(routeGuardPlugin);
  await app.register(incidentsRoutes);
  await app.register(serverAlertsRoutes);
  await app.ready();

  // clean slate of active rows so counts are exact
  await M.prisma.serverAlert.deleteMany({});
  await M.prisma.webAppIncident.deleteMany({});
  const s = await mkServer({ alerting: false });
  const w = await M.prisma.webApp.create({ data: { name: "api-w", url: "http://x.test" } });
  const hs = await M.prisma.sharedHostingServer.create({ data: { name: "cp-1", type: "cyberpanel" } });
  const mk = (i: number) => new Date(T0.getTime() + i * 1000);
  for (let i = 0; i < 7; i++) await M.prisma.serverAlert.create({ data: { serverId: s.id, type: "cpu", status: "active", triggeredAt: mk(i * 3), actualValue: 93, thresholdValue: 90 } });
  for (let i = 0; i < 7; i++) await M.prisma.webAppIncident.create({ data: { webAppId: w.id, status: i === 0 ? "open" : "resolved", triggeredAt: mk(i * 3 + 1), httpStatus: 503 } });
  for (let i = 0; i < 7; i++) await M.prisma.sharedHostingAlert.create({ data: { serverId: hs.id, type: "lsws", status: i === 6 ? "pending" : "active", triggeredAt: mk(i * 3 + 2) } });

  assert.equal((await app.inject({ method: "GET", url: "/incidents" })).statusCode, 401);

  const user = await M.prisma.user.findFirstOrThrow();
  const { token } = (await createSession(user.id)) as { token: string };
  const headers = { authorization: `Bearer ${token}` };
  const get = async (q: string) => (await app.inject({ method: "GET", url: `/incidents${q}`, headers })).json();

  // status=all, pages of 5: 7 + 7 + 6(active hosting; pending excluded... plus resolved none) => total 20
  const seen: string[] = [];
  let total = -1;
  for (let p = 1; p <= 6; p++) {
    const r = await get(`?status=all&limit=5&page=${p}`);
    total = r.pagination.total;
    for (const it of r.items) seen.push(it.triggeredAt + it.id);
  }
  assert.equal(total, 20);
  assert.equal(seen.length, 20);
  assert.equal(new Set(seen).size, 20);
  assert.deepEqual([...seen].sort().reverse(), seen, "globally ordered newest first across pages");

  const first = (await get("?status=active&limit=100")).items;
  const sample = first.find((i: { source: string }) => i.source === "webapp");
  assert.deepEqual(
    Object.keys(sample).sort(),
    ["actualValue","detail","durationMs","error","httpStatus","id","notificationCount","resolvedAt","resolvedByName","resolvedReason","severity","source","status","targetId","targetName","thresholdValue","triggeredAt","type"].sort()
  );
  assert.equal(sample.status, "active");
  assert.equal(sample.detail, "HTTP 503");
  const host = first.find((i: { source: string }) => i.source === "hosting");
  assert.equal(host.targetId, hs.id);
  assert.equal(host.detail, "LSWS inactive");
  assert.equal(first.filter((i: { source: string }) => i.source === "hosting").length, 6, "pending excluded");

  const c = await app.inject({ method: "GET", url: "/incidents/count", headers });
  assert.deepEqual(c.json(), { total: 7 + 1 + 6, bySource: { server: 7, webapp: 1, hosting: 6 }, byType: { cpu: 7, down: 1, lsws: 6 } });

  const open = await M.prisma.webAppIncident.findFirstOrThrow({ where: { status: "open" } });
  const r1 = await app.inject({ method: "POST", url: `/incidents/${open.id}/resolve`, headers, payload: {} });
  assert.equal(r1.statusCode, 200);
  const r2 = await app.inject({ method: "POST", url: `/incidents/${open.id}/resolve`, headers, payload: {} });
  assert.equal(r2.json().message, "already-resolved");
  const row = await M.prisma.webAppIncident.findUniqueOrThrow({ where: { id: open.id } });
  assert.equal(row.resolvedReason, "manual");
  assert.equal(row.resolvedById, user.id);

  const alert = await M.prisma.serverAlert.findFirstOrThrow({ where: { status: "active" } });
  const r3 = await app.inject({ method: "POST", url: `/alerts/${alert.id}/resolve`, headers, payload: {} });
  assert.equal(r3.json().ok, true);
  const a2 = await M.prisma.serverAlert.findUniqueOrThrow({ where: { id: alert.id } });
  assert.equal(a2.resolvedReason, "manual");
  assert.equal(a2.resolvedById, user.id);
  await app.close();
});
