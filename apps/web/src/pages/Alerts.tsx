import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { motion } from "framer-motion";
import {
  api,
  type IncidentInfo,
  type IncidentResolvedReason,
  type IncidentSource,
  type IncidentsResponse
} from "../lib/api";

type Tab = "active" | "history";
type SourceFilter = "all" | IncidentSource;

const PAGE_SIZE = 20;
const REFRESH_MS = 30_000;
/** Remote-supplied strings are clipped before render; CSS truncation is the second line of defence. */
const MAX_ERROR_CHARS = 160;
const MAX_NAME_CHARS = 120;

function formatDuration(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);

  if (days > 0) return `${days}d ${hours % 24}h`;
  if (hours > 0) return `${hours}h ${minutes % 60}m`;
  if (minutes > 0) return `${minutes}m`;
  return `${seconds}s`;
}

/** Collapse whitespace/control characters and clip. Output is only ever rendered as a React text node. */
function clip(value: string, max: number): string {
  // eslint-disable-next-line no-control-regex
  const flat = value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

function formatTime(iso: string | null): string {
  if (!iso) return "-";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "-" : d.toLocaleString();
}

// ---------------------------------------------------------------------------
// Presentation maps
// ---------------------------------------------------------------------------

const TYPE_STYLES: Record<string, { label: string; active: string }> = {
  cpu: { label: "CPU", active: "bg-neon-amber/10 text-neon-amber border-neon-amber/30" },
  ram: { label: "RAM", active: "bg-neon-violet/10 text-neon-violet border-neon-violet/30" },
  offline: { label: "Offline", active: "bg-slate-500/10 text-slate-400 border-slate-500/30" },
  down: { label: "Down", active: "bg-neon-rose/10 text-neon-rose border-neon-rose/30" },
  lscpd: { label: "LSCPD", active: "bg-neon-rose/10 text-neon-rose border-neon-rose/30" },
  lsws: { label: "LSWS", active: "bg-neon-rose/10 text-neon-rose border-neon-rose/30" },
  mariadb: { label: "MariaDB", active: "bg-neon-rose/10 text-neon-rose border-neon-rose/30" }
};
const TYPE_FALLBACK = "bg-slate-500/10 text-slate-400 border-slate-500/30";

/** Outages (service or host unreachable) are critical; resource pressure is a warning. */
const CRITICAL_TYPES = new Set(["offline", "down", "lscpd", "lsws", "mariadb"]);

const SOURCE_META: Record<IncidentSource, { label: string; short: string }> = {
  server: { label: "Server", short: "SRV" },
  webapp: { label: "Web app", short: "WEB" },
  hosting: { label: "Hosting", short: "HOST" }
};

function isCritical(i: IncidentInfo) {
  return CRITICAL_TYPES.has(i.type);
}

function incidentKey(i: IncidentInfo) {
  // ids are only guaranteed unique within a source
  return `${i.source}:${i.id}`;
}

function typeLabel(type: string): string {
  return TYPE_STYLES[type]?.label ?? clip(type, 16);
}

function resolutionLabel(reason: IncidentResolvedReason | null, by: string | null): string {
  switch (reason) {
    case "auto_recovered":
      return "Recovered automatically";
    case "manual":
      return by ? `Cleared by ${clip(by, 40)}` : "Cleared manually";
    case "auto_backfill":
      return "Auto-cleared (backfill)";
    default:
      return "Resolved";
  }
}

function detailText(i: IncidentInfo): { primary: string; secondary: string | null } {
  if (i.source === "webapp") {
    const primary = i.httpStatus !== null ? `HTTP ${i.httpStatus}` : "No response";
    return { primary, secondary: i.error ? clip(i.error, MAX_ERROR_CHARS) : null };
  }
  if (i.type === "cpu" || i.type === "ram") {
    const actual = i.actualValue !== null ? `${i.actualValue}%` : "-";
    const threshold = i.thresholdValue !== null ? ` / ${i.thresholdValue}%` : "";
    return { primary: `${actual}${threshold}`, secondary: null };
  }
  if (i.type === "offline") {
    return { primary: i.thresholdValue !== null ? `No data > ${i.thresholdValue} min` : "No data", secondary: null };
  }
  if (i.source === "hosting") {
    return { primary: "Service inactive", secondary: null };
  }
  return { primary: "-", secondary: null };
}

function targetLink(i: IncidentInfo): string | null {
  if (i.source === "server") return `/servers/${encodeURIComponent(i.targetId)}`;
  if (i.source === "hosting") return `/shared-hosting/${encodeURIComponent(i.targetId)}`;
  return null; // web apps have no standalone detail route
}

// ---------------------------------------------------------------------------
// Small components
// ---------------------------------------------------------------------------

function TypeBadge({ type, muted }: { type: string; muted?: boolean }) {
  const cls = muted
    ? "bg-transparent text-slate-500 border-slate-700/60"
    : (TYPE_STYLES[type]?.active ?? TYPE_FALLBACK);
  return (
    <span className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-medium ${cls}`}>
      {typeLabel(type)}
    </span>
  );
}

function SourceBadge({ source, muted }: { source: IncidentSource; muted?: boolean }) {
  const meta = SOURCE_META[source] ?? { label: clip(String(source), 12), short: "?" };
  return (
    <span
      title={meta.label}
      className={[
        "inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider",
        muted ? "border-slate-700/50 text-slate-600" : "border-slate-600/60 bg-obsidian-700/40 text-slate-300"
      ].join(" ")}
    >
      {meta.short}
      <span className="sr-only">{meta.label}</span>
    </span>
  );
}

function ActiveStatusBadge({ critical }: { critical: boolean }) {
  return (
    <span
      className={[
        "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium",
        critical
          ? "border-neon-rose/30 bg-neon-rose/10 text-neon-rose"
          : "border-neon-amber/30 bg-neon-amber/10 text-neon-amber"
      ].join(" ")}
    >
      <span className={`h-1.5 w-1.5 rounded-full ${critical ? "animate-pulse bg-neon-rose" : "bg-neon-amber"}`} />
      {critical ? "Critical" : "Warning"}
    </span>
  );
}

function ResolutionLabel({ incident }: { incident: IncidentInfo }) {
  const auto = incident.resolvedReason === "auto_recovered" || incident.resolvedReason === "auto_backfill";
  return (
    <span className={`text-xs ${auto ? "text-neon-emerald/70" : "text-slate-500"}`}>
      {resolutionLabel(incident.resolvedReason, incident.resolvedByName)}
    </span>
  );
}

function TargetName({ incident, muted }: { incident: IncidentInfo; muted?: boolean }) {
  const name = clip(incident.targetName, MAX_NAME_CHARS) || "(unnamed)";
  const to = targetLink(incident);
  const color = muted ? "text-slate-300" : "text-white";
  const cls = `block truncate font-medium ${color}`;
  return to ? (
    <Link to={to} title={name} className={`${cls} transition-colors hover:text-neon-cyan`}>
      {name}
    </Link>
  ) : (
    <span title={name} className={cls}>
      {name}
    </span>
  );
}

function ResolveButton({
  incident,
  busy,
  onResolve,
  mobile
}: {
  incident: IncidentInfo;
  busy: boolean;
  onResolve: (i: IncidentInfo) => void;
  mobile?: boolean;
}) {
  // Hosting alerts are not manually resolvable.
  if (incident.status !== "active" || incident.source === "hosting") return null;
  return (
    <button
      type="button"
      onClick={() => onResolve(incident)}
      disabled={busy}
      className={[
        "shrink-0 rounded-lg bg-neon-emerald/20 text-xs font-medium text-neon-emerald transition-all disabled:opacity-50",
        mobile ? "px-3.5 py-2 active:bg-neon-emerald/30" : "px-3 py-1.5 hover:bg-neon-emerald/30"
      ].join(" ")}
    >
      {busy ? "..." : "Resolve"}
    </button>
  );
}

function DetailCell({ incident }: { incident: IncidentInfo }) {
  const { primary, secondary } = detailText(incident);
  return (
    <div className="min-w-0">
      <div className="font-mono text-slate-300">{primary}</div>
      {secondary && (
        <div title={secondary} className="mt-0.5 max-w-[16rem] truncate text-xs text-slate-500">
          {secondary}
        </div>
      )}
    </div>
  );
}

function Pagination({
  page,
  totalPages,
  onChange
}: {
  page: number;
  totalPages: number;
  onChange: (p: number) => void;
}) {
  if (totalPages <= 1) return null;
  const btn =
    "rounded-lg border border-slate-700/50 bg-obsidian-800/60 px-4 py-2 text-sm font-medium text-slate-300 transition-all hover:bg-obsidian-700/50 hover:text-white disabled:cursor-not-allowed disabled:opacity-50";
  return (
    <div className="flex items-center justify-between border-t border-slate-700/50 bg-obsidian-800/60 px-4 py-4">
      <button type="button" onClick={() => onChange(Math.max(1, page - 1))} disabled={page === 1} className={btn}>
        Previous
      </button>
      <span className="text-sm text-slate-400">
        Page <span className="font-medium text-white">{page}</span> of{" "}
        <span className="font-medium text-white">{totalPages}</span>
      </span>
      <button
        type="button"
        onClick={() => onChange(Math.min(totalPages, page + 1))}
        disabled={page === totalPages}
        className={btn}
      >
        Next
      </button>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Row layouts (mobile cards + desktop table rows), per tab
// ---------------------------------------------------------------------------

type RowProps = {
  incident: IncidentInfo;
  resolvingKey: string | null;
  onResolve: (i: IncidentInfo) => void;
};

function ActiveCard({ incident, resolvingKey, onResolve }: RowProps) {
  const critical = isCritical(incident);
  return (
    <div className={`border-l-2 p-4 ${critical ? "border-l-neon-rose/70" : "border-l-neon-amber/50"}`}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="mb-1.5 flex items-center gap-2">
            <SourceBadge source={incident.source} />
            <TypeBadge type={incident.type} />
            <ActiveStatusBadge critical={critical} />
          </div>
          <TargetName incident={incident} />
        </div>
        <ResolveButton
          incident={incident}
          busy={resolvingKey === incidentKey(incident)}
          onResolve={onResolve}
          mobile
        />
      </div>
      <div className="mt-3 grid grid-cols-2 gap-x-4 gap-y-2 text-xs">
        <div className="col-span-2 min-w-0">
          <DetailCell incident={incident} />
        </div>
        <div>
          <span className="text-slate-500">Duration</span>
          <span className="ml-2 font-mono text-slate-300">{formatDuration(incident.durationMs)}</span>
        </div>
        <div>
          <span className="text-slate-500">Notifs</span>
          <span className="ml-2 font-mono text-slate-300">{incident.notificationCount}</span>
        </div>
      </div>
      <div className="mt-2 text-[11px] text-slate-500">Since {formatTime(incident.triggeredAt)}</div>
    </div>
  );
}

function HistoryCard({ incident }: { incident: IncidentInfo }) {
  return (
    <div className="p-4 opacity-90">
      <div className="flex items-center gap-2">
        <SourceBadge source={incident.source} muted />
        <TypeBadge type={incident.type} muted />
      </div>
      <div className="mt-1.5 text-sm">
        <TargetName incident={incident} muted />
      </div>
      <div className="mt-1">
        <ResolutionLabel incident={incident} />
      </div>
      <div className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1 text-[11px] text-slate-500">
        <div>Resolved {formatTime(incident.resolvedAt)}</div>
        <div>
          Down <span className="font-mono text-slate-400">{formatDuration(incident.durationMs)}</span>
        </div>
      </div>
    </div>
  );
}

const TH = "px-3 py-3";

function ActiveTable({ items, resolvingKey, onResolve }: { items: IncidentInfo[] } & Omit<RowProps, "incident">) {
  return (
    <table className="w-full text-sm">
      <thead className="border-b border-slate-700/50 bg-obsidian-800/60 text-left text-xs font-medium uppercase tracking-wider text-slate-400">
        <tr>
          <th className={TH}>Source</th>
          <th className={TH}>Target</th>
          <th className={TH}>Type</th>
          <th className={TH}>Detail</th>
          <th className={TH}>Duration</th>
          <th className={TH}>Triggered</th>
          <th className={TH}>Notifs</th>
          <th className={TH}></th>
        </tr>
      </thead>
      <tbody className="divide-y divide-slate-700/30">
        {items.map((i) => {
          const critical = isCritical(i);
          return (
            <tr key={incidentKey(i)} className="transition-colors hover:bg-obsidian-700/30">
              <td
                className={`border-l-2 px-3 py-3 ${critical ? "border-l-neon-rose/70" : "border-l-neon-amber/50"}`}
              >
                <span className="flex items-center gap-2">
                  <span
                    title={critical ? "Critical" : "Warning"}
                    className={`h-1.5 w-1.5 shrink-0 rounded-full ${critical ? "animate-pulse bg-neon-rose" : "bg-neon-amber"}`}
                  />
                  <SourceBadge source={i.source} />
                  <span className="sr-only">{critical ? "Critical" : "Warning"}</span>
                </span>
              </td>
              <td className="max-w-[14rem] px-3 py-3">
                <TargetName incident={i} />
              </td>
              <td className="px-3 py-3">
                <TypeBadge type={i.type} />
              </td>
              <td className="px-3 py-3">
                <DetailCell incident={i} />
              </td>
              <td className="px-3 py-3 font-mono text-slate-300">{formatDuration(i.durationMs)}</td>
              <td className="whitespace-nowrap px-3 py-3 text-xs text-slate-400">{formatTime(i.triggeredAt)}</td>
              <td className="px-3 py-3">
                <span className="rounded-full bg-obsidian-700/50 px-2 py-1 text-xs font-medium text-slate-300">
                  {i.notificationCount}
                </span>
              </td>
              <td className="px-3 py-3 text-right">
                <ResolveButton incident={i} busy={resolvingKey === incidentKey(i)} onResolve={onResolve} />
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function HistoryTable({ items }: { items: IncidentInfo[] }) {
  return (
    <table className="w-full text-sm">
      <thead className="border-b border-slate-700/40 bg-obsidian-800/40 text-left text-xs font-medium uppercase tracking-wider text-slate-500">
        <tr>
          <th className={TH}>Source</th>
          <th className={TH}>Target</th>
          <th className={TH}>Type</th>
          <th className={TH}>Resolution</th>
          <th className={TH}>Resolved</th>
          <th className={TH}>Downtime</th>
          <th className={TH}>Notifs</th>
        </tr>
      </thead>
      <tbody className="divide-y divide-slate-700/20 text-slate-400">
        {items.map((i) => (
          <tr key={incidentKey(i)} className="transition-colors hover:bg-obsidian-700/20">
            <td className="px-4 py-2.5">
              <SourceBadge source={i.source} muted />
            </td>
            <td className="max-w-[16rem] px-4 py-2.5">
              <TargetName incident={i} muted />
            </td>
            <td className="px-4 py-2.5">
              <TypeBadge type={i.type} muted />
            </td>
            <td className="px-4 py-2.5">
              <ResolutionLabel incident={i} />
            </td>
            <td className="whitespace-nowrap px-4 py-2.5 text-xs text-slate-500">{formatTime(i.resolvedAt)}</td>
            <td className="px-4 py-2.5 font-mono text-slate-400">{formatDuration(i.durationMs)}</td>
            <td className="px-4 py-2.5 text-slate-500">{i.notificationCount}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

// ---------------------------------------------------------------------------
// States
// ---------------------------------------------------------------------------

function AllClear({ lastUpdated, filtered }: { lastUpdated: Date | null; filtered: boolean }) {
  return (
    <div className="p-10 text-center" role="status">
      <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-neon-emerald/10">
        <svg
          xmlns="http://www.w3.org/2000/svg"
          className="h-6 w-6 text-neon-emerald"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14" />
          <polyline points="22 4 12 14.01 9 11.01" />
        </svg>
      </div>
      <p className="mt-3 text-sm font-medium text-white">All clear</p>
      <p className="mt-1 text-xs text-slate-400">
        {filtered ? "No active incidents for this source." : "No active incidents across servers, web apps or hosting."}
      </p>
      {lastUpdated && (
        <p className="mt-2 text-[11px] text-slate-500">Checked {lastUpdated.toLocaleTimeString()}</p>
      )}
    </div>
  );
}

function LoadError({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className="p-10 text-center" role="alert">
      <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-neon-rose/10 text-xl font-bold text-neon-rose">
        !
      </div>
      <p className="mt-3 text-sm font-medium text-white">Could not load incidents</p>
      <p className="mt-1 text-xs text-slate-400">
        This is a loading problem, not an all-clear. Current status is unknown.
      </p>
      <p className="mx-auto mt-2 max-w-md truncate text-[11px] text-slate-500" title={message}>
        {clip(message, 160)}
      </p>
      <button
        type="button"
        onClick={onRetry}
        className="mt-4 rounded-lg border border-slate-700/50 bg-obsidian-800/60 px-4 py-2 text-sm font-medium text-slate-300 transition-all hover:bg-obsidian-700/50 hover:text-white"
      >
        Retry
      </button>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

export default function Alerts() {
  const [tab, setTab] = useState<Tab>("active");
  const [source, setSource] = useState<SourceFilter>("all");
  const [page, setPage] = useState(1);

  const [data, setData] = useState<IncidentsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [actionError, setActionError] = useState("");
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null);
  const [resolvingKey, setResolvingKey] = useState<string | null>(null);
  /** Active count shown on the tab badge; refreshed even while the History tab is open. */
  const [activeTotal, setActiveTotal] = useState<number | null>(null);

  const requestSeq = useRef(0);

  const fetchData = useCallback(async () => {
    const seq = ++requestSeq.current;
    try {
      const res = await api.incidents({
        status: tab === "active" ? "active" : "resolved",
        source: source === "all" ? undefined : source,
        page,
        limit: PAGE_SIZE
      });
      if (seq !== requestSeq.current) return; // a newer request superseded this one
      // The last page can disappear when incidents clear; step back instead of showing an empty page.
      if (res.items.length === 0 && page > 1 && res.pagination.totalPages < page) {
        setPage(Math.max(1, res.pagination.totalPages));
        return;
      }
      setData(res);
      setLoadError("");
      setLastUpdated(new Date());
      if (tab === "active" && source === "all") setActiveTotal(res.pagination.total);
    } catch (err) {
      if (seq !== requestSeq.current) return;
      setLoadError(err instanceof Error ? err.message : "Failed to load incidents");
    } finally {
      if (seq === requestSeq.current) setLoading(false);
    }
  }, [tab, source, page]);

  // History is fetched only once its tab is open (this effect only runs for the current tab).
  useEffect(() => {
    setLoading(true);
    void fetchData();
    const id = setInterval(() => void fetchData(), REFRESH_MS);
    return () => {
      clearInterval(id);
      requestSeq.current++; // drop in-flight responses for a stale tab/page
    };
  }, [fetchData]);

  // Keep the Active badge honest while looking at History (cheap: limit=1).
  useEffect(() => {
    if (tab !== "history") return;
    let cancelled = false;
    const poll = async () => {
      try {
        const res = await api.incidents({ status: "active", page: 1, limit: 1 });
        if (!cancelled) setActiveTotal(res.pagination.total);
      } catch {
        /* badge simply stays at its last known value */
      }
    };
    void poll();
    const id = setInterval(() => void poll(), REFRESH_MS);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [tab]);

  const switchTab = (next: Tab) => {
    if (next === tab) return;
    setData(null);
    setLoadError("");
    setActionError("");
    setPage(1);
    setTab(next);
  };

  const switchSource = (next: SourceFilter) => {
    if (next === source) return;
    setData(null);
    setLoadError("");
    setPage(1);
    setSource(next);
  };

  const handleResolve = async (incident: IncidentInfo) => {
    setResolvingKey(incidentKey(incident));
    setActionError("");
    try {
      await api.resolveIncident({ source: incident.source, id: incident.id });
      await fetchData();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Failed to resolve incident");
    } finally {
      setResolvingKey(null);
    }
  };

  const items = data?.items ?? [];
  const totalPages = data?.pagination.totalPages ?? 1;
  const hasData = data !== null;
  const showInitialError = !hasData && loadError !== "";
  const tabBtn = (active: boolean) =>
    [
      "inline-flex items-center gap-2 rounded-md px-4 py-2 text-sm font-medium transition-all duration-200",
      active
        ? "bg-gradient-to-r from-neon-cyan to-neon-emerald text-obsidian-900 shadow-lg shadow-neon-cyan/20"
        : "text-slate-400 hover:bg-obsidian-700/50 hover:text-white"
    ].join(" ");

  return (
    <motion.div initial={{ opacity: 0, y: 20 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.3 }}>
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-2xl font-display font-bold text-white">Alerts</h1>
          <p className="mt-1 text-sm text-slate-400">
            Current incidents across servers, web apps and shared hosting
          </p>
        </div>
        <div role="tablist" aria-label="Incident view" className="flex gap-1 rounded-lg border border-slate-700/50 bg-obsidian-800/40 p-1">
          <button type="button" role="tab" aria-selected={tab === "active"} onClick={() => switchTab("active")} className={tabBtn(tab === "active")}>
            Active
            {activeTotal !== null && (
              <span
                className={[
                  "min-w-[1.25rem] rounded-full px-1.5 text-center text-xs font-semibold",
                  tab === "active"
                    ? "bg-obsidian-900/30 text-obsidian-900"
                    : activeTotal > 0
                      ? "bg-neon-rose/20 text-neon-rose"
                      : "bg-obsidian-700/60 text-slate-400"
                ].join(" ")}
                aria-label={`${activeTotal} active`}
              >
                {activeTotal}
              </span>
            )}
          </button>
          <button type="button" role="tab" aria-selected={tab === "history"} onClick={() => switchTab("history")} className={tabBtn(tab === "history")}>
            History
          </button>
        </div>
      </div>

      <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap gap-1.5" role="group" aria-label="Filter by source">
          {(["all", "server", "webapp", "hosting"] as SourceFilter[]).map((s) => (
            <button
              key={s}
              type="button"
              onClick={() => switchSource(s)}
              aria-pressed={source === s}
              className={[
                "rounded-full border px-3 py-1 text-xs font-medium transition-colors",
                source === s
                  ? "border-neon-cyan/40 bg-neon-cyan/10 text-neon-cyan"
                  : "border-slate-700/50 text-slate-400 hover:text-white"
              ].join(" ")}
            >
              {s === "all" ? "All sources" : SOURCE_META[s].label}
            </button>
          ))}
        </div>
        <div className="text-[11px] text-slate-500" aria-live="off">
          {lastUpdated ? `Updated ${lastUpdated.toLocaleTimeString()} · refreshes every 30s` : loadError ? "Not updated" : "Loading…"}
        </div>
      </div>

      {tab === "history" && (
        <p className="mt-3 text-xs text-slate-500">
          Resolved incidents, newest first. Items cleared by the system are marked as automatic.
        </p>
      )}

      {(actionError || (loadError && hasData)) && (
        <motion.div
          initial={{ opacity: 0, y: -10 }}
          animate={{ opacity: 1, y: 0 }}
          className="mt-4 rounded-lg border border-neon-rose/30 bg-neon-rose/10 px-4 py-3 text-sm text-neon-rose"
          role="alert"
        >
          {actionError || `Refresh failed - showing data from ${lastUpdated?.toLocaleTimeString() ?? "earlier"}. ${clip(loadError, 120)}`}
        </motion.div>
      )}

      <div className="mt-4 overflow-hidden rounded-xl border border-slate-700/50 bg-obsidian-800/40 shadow-xl backdrop-blur-sm">
        {showInitialError ? (
          <LoadError message={loadError} onRetry={() => { setLoading(true); void fetchData(); }} />
        ) : !hasData || (loading && items.length === 0 && !hasData) ? (
          <div className="p-8 text-center" role="status">
            <div className="mx-auto h-8 w-8 animate-spin rounded-full border-2 border-neon-cyan border-t-transparent" />
            <p className="mt-3 text-sm text-slate-400">
              {tab === "active" ? "Loading incidents..." : "Loading history..."}
            </p>
          </div>
        ) : items.length === 0 ? (
          tab === "active" ? (
            <AllClear lastUpdated={lastUpdated} filtered={source !== "all"} />
          ) : (
            <div className="p-10 text-center" role="status">
              <p className="text-sm font-medium text-slate-300">No resolved incidents</p>
              <p className="mt-1 text-xs text-slate-500">Incidents appear here once they have been resolved.</p>
            </div>
          )
        ) : (
          <>
            <div className="divide-y divide-slate-700/30 md:hidden">
              {items.map((i) =>
                tab === "active" ? (
                  <ActiveCard key={incidentKey(i)} incident={i} resolvingKey={resolvingKey} onResolve={handleResolve} />
                ) : (
                  <HistoryCard key={incidentKey(i)} incident={i} />
                )
              )}
            </div>
            <div className="hidden overflow-x-auto md:block">
              {tab === "active" ? (
                <ActiveTable items={items} resolvingKey={resolvingKey} onResolve={handleResolve} />
              ) : (
                <HistoryTable items={items} />
              )}
            </div>
          </>
        )}

        {hasData && <Pagination page={page} totalPages={totalPages} onChange={setPage} />}
      </div>
    </motion.div>
  );
}
