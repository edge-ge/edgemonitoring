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
  PUBLIC_API_URL: z.string().url().default("https://monitoring.edge.ge/api")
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
