// DEV-ONLY mock of GET /incidents and the manual-resolve routes.
//
// Enabled by building/running the web app with VITE_MOCK_INCIDENTS set
// (see api.incidents / api.resolveIncident). It is loaded through a dynamic
// import, so it is not part of the bundle when the variable is unset.
//
//   VITE_MOCK_INCIDENTS=true    populated data (7 active, 47 history, legacy null reasons, hostile strings)
//   VITE_MOCK_INCIDENTS=empty   no incidents at all (verifies the "all clear" state)
//   VITE_MOCK_INCIDENTS=error   every request rejects (verifies the load-error state)
//   (or set localStorage.mockIncidentsMode to any of those at runtime)
//
// In "true" mode one active server alert ("auto-heal-demo") auto-recovers
// AUTO_RESOLVE_AFTER_MS after the first request, so the live-disappearance
// behaviour of the 30s refresh can be watched without a backend.
import type { IncidentInfo, IncidentResolvedReason, IncidentSource, IncidentsParams, IncidentsResponse } from "./api";

const AUTO_RESOLVE_AFTER_MS = 40_000;
const LATENCY_MS = 200;
const startedAt = Date.now();
const MIN = 60_000;
const HOUR = 60 * MIN;

type Seed = Omit<IncidentInfo, "triggeredAt" | "resolvedAt" | "durationMs"> & {
  triggeredAgoMs: number;
  durationMs?: number;
};

const LONG_ERROR =
  "connect ETIMEDOUT 203.0.113.17:443 - upstream gateway did not respond within 30000ms; retrying with backoff; " +
  "last response headers: x-powered-by: PHP/8.1; server: nginx; via: 1.1 varnish; " +
  "body: <html><head><title>504 Gateway Time-out</title></head><body>The server did not respond in time.</body></html> ".repeat(2);

const base = {
  resolvedByName: null,
  thresholdValue: null,
  actualValue: null,
  httpStatus: null,
  error: null,
  notificationCount: 1,
  resolvedReason: null
} satisfies Partial<Seed>;

function activeSeeds(): Seed[] {
  return [
    { ...base, id: "a1", source: "server", targetId: "srv-1", targetName: "db-prod-01.edge.ge", type: "offline", status: "active", triggeredAgoMs: 47 * MIN, thresholdValue: 5, notificationCount: 3 },
    { ...base, id: "a2", source: "webapp", targetId: "web-1", targetName: "erp.edge.ge", type: "down", status: "active", triggeredAgoMs: 12 * MIN, httpStatus: 503, error: "Service Unavailable", notificationCount: 2 },
    {
      ...base, id: "a3", source: "webapp", targetId: "web-2",
      targetName: "<img src=x onerror=alert(1)> customer-portal-with-an-extremely-long-name-that-should-never-break-the-layout.example.com",
      type: "down", status: "active", triggeredAgoMs: 3 * HOUR, error: `<script>alert("xss")</script> ${LONG_ERROR}`
    },
    { ...base, id: "a4", source: "hosting", targetId: "host-1", targetName: "cyberpanel-eu-02", type: "lsws", status: "active", triggeredAgoMs: 9 * MIN, notificationCount: 1 },
    { ...base, id: "a5", source: "hosting", targetId: "host-1", targetName: "cyberpanel-eu-02", type: "mariadb", status: "active", triggeredAgoMs: 9 * MIN },
    { ...base, id: "a6", source: "server", targetId: "srv-2", targetName: "app-prod-03.edge.ge", type: "cpu", status: "active", triggeredAgoMs: 26 * MIN, thresholdValue: 90, actualValue: 96, notificationCount: 2 },
    { ...base, id: "auto-heal-demo", source: "server", targetId: "srv-3", targetName: "auto-heal-demo.edge.ge", type: "ram", status: "active", triggeredAgoMs: 4 * MIN, thresholdValue: 90, actualValue: 93 }
  ];
}

const REASONS: Array<IncidentResolvedReason | null> = ["auto_recovered", "auto_recovered", "manual", "auto_backfill", null];
const TARGETS: Array<{ source: IncidentSource; id: string; name: string; types: string[] }> = [
  { source: "server", id: "srv-1", name: "db-prod-01.edge.ge", types: ["cpu", "ram", "offline"] },
  { source: "server", id: "srv-2", name: "app-prod-03.edge.ge", types: ["cpu", "ram"] },
  { source: "webapp", id: "web-1", name: "erp.edge.ge", types: ["down"] },
  { source: "hosting", id: "host-1", name: "cyberpanel-eu-02", types: ["lscpd", "lsws", "mariadb"] }
];

function historySeeds(): Seed[] {
  const out: Seed[] = [];
  for (let i = 0; i < 47; i++) {
    const t = TARGETS[i % TARGETS.length];
    const type = t.types[i % t.types.length];
    const reason = REASONS[i % REASONS.length];
    const down = (5 + ((i * 37) % 180)) * MIN;
    const resolvedAgo = (i + 1) * 95 * MIN;
    out.push({
      ...base,
      id: `h${i}`,
      source: t.source,
      targetId: t.id,
      targetName: t.name,
      type,
      status: "resolved",
      triggeredAgoMs: resolvedAgo + down,
      durationMs: down,
      resolvedReason: reason,
      resolvedByName: reason === "manual" ? "Tornike" : null,
      thresholdValue: type === "cpu" || type === "ram" ? 90 : type === "offline" ? 5 : null,
      actualValue: type === "cpu" || type === "ram" ? 91 + (i % 8) : null,
      httpStatus: type === "down" ? 502 : null,
      error: type === "down" ? "Bad Gateway" : null,
      notificationCount: 1 + (i % 3)
    });
  }
  return out;
}

// Mutable state so manual resolves and the auto-heal demo persist across refreshes.
const resolvedNow = new Map<string, { at: number; reason: IncidentResolvedReason; by: string | null }>();

const keyOf = (source: string, id: string) => `${source}:${id}`;

function materialise(): IncidentInfo[] {
  const now = Date.now();
  const all: IncidentInfo[] = [];

  for (const s of activeSeeds()) {
    const { triggeredAgoMs, durationMs: _d, ...rest } = s;
    void _d;
    const triggeredMs = startedAt - triggeredAgoMs;
    let resolution = resolvedNow.get(keyOf(s.source, s.id));
    if (!resolution && s.id === "auto-heal-demo" && now - startedAt > AUTO_RESOLVE_AFTER_MS) {
      resolution = { at: startedAt + AUTO_RESOLVE_AFTER_MS, reason: "auto_recovered", by: null };
    }
    if (resolution) {
      all.push({
        ...rest,
        status: "resolved",
        triggeredAt: new Date(triggeredMs).toISOString(),
        resolvedAt: new Date(resolution.at).toISOString(),
        durationMs: resolution.at - triggeredMs,
        resolvedReason: resolution.reason,
        resolvedByName: resolution.by
      });
    } else {
      all.push({ ...rest, triggeredAt: new Date(triggeredMs).toISOString(), resolvedAt: null, durationMs: now - triggeredMs });
    }
  }

  for (const s of historySeeds()) {
    const { triggeredAgoMs, durationMs, ...rest } = s;
    const triggered = Date.now() - triggeredAgoMs;
    const dur = durationMs ?? 0;
    all.push({ ...rest, triggeredAt: new Date(triggered).toISOString(), resolvedAt: new Date(triggered + dur).toISOString(), durationMs: dur });
  }
  return all;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function currentMode(envMode: string): string {
  // localStorage.mockIncidentsMode ("true" | "empty" | "error") overrides the env value at runtime,
  // so all three states can be exercised from one dev server without restarting it.
  try {
    return localStorage.getItem("mockIncidentsMode") || envMode;
  } catch {
    return envMode;
  }
}

export async function mockIncidents(params: IncidentsParams, envMode: string): Promise<IncidentsResponse> {
  const mode = currentMode(envMode);
  await sleep(LATENCY_MS);
  if (mode === "error") throw new Error("Request failed: 500");

  const status = params.status ?? "active";
  const page = Math.max(1, params.page ?? 1);
  const limit = Math.max(1, params.limit ?? 20);

  let items = mode === "empty" ? [] : materialise();
  if (params.source) items = items.filter((i) => i.source === params.source);
  if (status !== "all") items = items.filter((i) => i.status === status);

  if (status === "resolved") {
    items.sort((a, b) => Date.parse(b.resolvedAt ?? "") - Date.parse(a.resolvedAt ?? ""));
  } else {
    items.sort((a, b) => Date.parse(b.triggeredAt) - Date.parse(a.triggeredAt));
  }

  const total = items.length;
  return {
    items: items.slice((page - 1) * limit, page * limit),
    pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) }
  };
}

export async function mockResolve(source: IncidentSource, id: string): Promise<{ ok: boolean }> {
  await sleep(LATENCY_MS);
  resolvedNow.set(keyOf(source, id), { at: Date.now(), reason: "manual", by: "Tornike" });
  return { ok: true };
}
