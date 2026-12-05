import { z } from "zod";

const envSchema = z.object({
  PORT: z.coerce.number().default(4000),
  DATABASE_URL: z.string().min(1),
  SSH_KEY_MASTER_SECRET: z.string().min(16),
  CHECK_INTERVAL_SECONDS: z.coerce.number().int().positive().default(60),
  CHECK_TIMEOUT_MS: z.coerce.number().int().positive().default(10_000),
  RP_ID: z.string().optional(),
  ORIGIN: z.string().optional(),
  /**
   * Comma-separated CIDR list of reverse proxies whose X-Forwarded-For we
   * trust (Fastify `trustProxy`). req.ip is the first address, walking the
   * chain from the socket backwards, that is NOT in this list, so client-
   * forged XFF prefixes are never reached. Never `true`, and never a hop
   * count: this Fastify version treats numeric trustProxy as "trust nothing".
   * Default: in production "172.16.0.0/12" (docker bridge range; the API
   * publishes no port and is reachable only through the nginx container);
   * otherwise unset (XFF untrusted). Set to "" to disable.
   */
  TRUST_PROXY_CIDRS: z.string().optional(),
  /**
   * Public base URL of this API, used as --api-url when installing the agent
   * on a remote server. The agent must be able to reach this URL from the
   * internet (or from the server's network if you're on a private network).
   * Defaults to the production URL; set this in development so the installed
   * agent can reach your local instance.
   */
  PUBLIC_API_URL: z.string().url().default("https://monitoring.edge.ge/api"),
  /**
   * Kill switch for "service restored" emails. Defaults to enabled; set to
   * "false" (or "0") to suppress every recovery send without a redeploy of code.
   * NOTE: parsed from the string explicitly because z.coerce.boolean() would
   * treat the string "false" as true.
   */
  RECOVERY_EMAILS_ENABLED: z
    .enum(["true", "false", "1", "0"])
    .default("true")
    .transform((v) => v === "true" || v === "1"),
  /**
   * Debounce: an alert/incident auto-resolves only after this many CONSECUTIVE
   * healthy evaluation cycles. Any unhealthy or unknown cycle resets the streak.
   * Strict: z.coerce.number() would turn "" into 0 and "abc" into NaN silently,
   * so a regex gate runs first and 0 / negative / fractional values fail fast.
   */
  ALERT_RECOVERY_CYCLES: z
    .string()
    .regex(/^[0-9]+$/, "must be a positive integer")
    .default("2")
    .transform((v) => Number(v))
    .pipe(z.number().int().min(1).max(100)),
  /**
   * Flap suppression: if a target fails again within this many minutes of an
   * AUTO-resolve, the same incident row is reopened (silently) instead of a new
   * row + new "down" email being created. 0 disables reopening.
   */
  ALERT_REOPEN_WINDOW_MIN: z
    .string()
    .regex(/^[0-9]+$/, "must be a non-negative integer")
    .default("10")
    .transform((v) => Number(v))
    .pipe(z.number().int().min(0).max(1440)),
  /**
   * Retention window (days) for RESOLVED alert/incident rows: ServerAlert,
   * SharedHostingAlert and WebAppIncident, measured from resolvedAt. Active /
   * pending / open rows are never deleted regardless of this value.
   * Default 90 = historical behaviour. LOWERING IT PERMANENTLY DELETES HISTORY
   * on the next retention run (startup + every 6h).
   * Strict like its neighbours: a regex gate runs first so "", "abc", "14d",
   * "1.5" and negatives make startup fail instead of silently falling back.
   * Floor of 7 stops a typo such as "1" or "0" from wiping the history;
   * ceiling of 3650 (10y) catches unit mistakes.
   */
  RESOLVED_ALERT_RETENTION_DAYS: z
    .string()
    .regex(/^[0-9]+$/, "must be a positive integer (days)")
    .default("90")
    .transform((v) => Number(v))
    .pipe(z.number().int().min(7).max(3650))
});

export type Env = Omit<z.infer<typeof envSchema>, "TRUST_PROXY_CIDRS"> & { TRUST_PROXY_CIDRS: string };

export function getEnv(): Env {
  const parsed = envSchema.safeParse(process.env);
  if (!parsed.success) {
    // eslint-disable-next-line no-console
    console.error(parsed.error.flatten().fieldErrors);
    throw new Error("Invalid environment variables for API");
  }
  return {
    ...parsed.data,
    TRUST_PROXY_CIDRS: parsed.data.TRUST_PROXY_CIDRS ?? (process.env.NODE_ENV === "production" ? "172.16.0.0/12" : "")
  };
}
