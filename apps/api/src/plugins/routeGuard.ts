/**
 * routeGuard plugin
 *
 * Enforces authentication and authorization at the route level using an
 * onRequest hook. All data arriving from monitored servers is treated as
 * untrusted input, so even "internal" paths go through the same checks.
 *
 * Security model:
 *  - Admin routes  → requireAdmin  (valid session + role === "admin")
 *  - Auth routes   → requireAuth   (valid session, any role)
 *  - Public routes → no session check (some have their own key-based auth)
 *  - Unknown paths → deny by default (fail-closed)
 *
 * Import from sessionAuth, NOT from auth.ts (which uses the legacy x-admin-key
 * header and is not suitable for user-session-based access control).
 *
 * IMPORTANT — fastify-plugin (fp) wrapping is REQUIRED here.
 *
 * Without fp(), Fastify treats this as an encapsulated plugin: the addHook
 * call registers the onRequest hook only on the child context created for
 * this plugin, not on the root app instance. Route plugins registered as
 * siblings on the root app (e.g. adminDbHealthRoutes, usersRoutes, etc.)
 * live in their own child contexts and the guard hook never fires for them.
 *
 * fp() breaks encapsulation so the hook attaches to the root Fastify instance
 * and is inherited by every route registered anywhere in the application.
 * This is the canonical Fastify pattern for cross-cutting hooks.
 */

import fp from "fastify-plugin";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { requireAuth, requireAdmin } from "../middleware/sessionAuth.js";

// ---------------------------------------------------------------------------
// Route classification helpers
// ---------------------------------------------------------------------------

/**
 * Returns true for any path that must only be accessible to admins.
 * Covers all methods on /admin/* because the HTTP method alone is not
 * enough to determine intent — a misconfigured proxy could send GET to a
 * destructive handler if we only guarded POST/PATCH/DELETE.
 */
function isAdminRoute(method: string, url: string): boolean {
  // Normalise away query strings so matching is against the path only
  const path = stripQuery(url);

  // EMS-17: confirmed admin classification for monitoringMode + sshKeyId surface
  // EMS-18: confirmed admin classification for SSH test endpoint
  // EMS-24: confirmed admin classification for SharedHostingServer CyberPanel CRUD surface
  // EMS-41: confirmed admin classification for agent_systemd monitoringMode value
  return path === "/admin" || path.startsWith("/admin/");
}

/**
 * Returns true for routes that require an authenticated session but do not
 * need admin role.
 */
function isAuthenticatedRoute(method: string, url: string): boolean {
  const path = stripQuery(url);

  // Server endpoints
  if (path === "/servers" || path.startsWith("/servers/")) return true;

  // Web-app endpoints
  if (path === "/webapps" || path.startsWith("/webapps/")) return true;

  // Single-page dashboard aggregation endpoint
  if (path === "/dashboard") return true;

  // Failure records — both reading and clearing require auth
  if (path === "/failures" || path.startsWith("/failures/")) return true;

  // Shared-hosting endpoints
  if (path === "/shared-hosting" || path.startsWith("/shared-hosting/")) return true;

  // Alerts endpoints (also have their own preHandler auth in route files)
  if (path === "/alerts" || path.startsWith("/alerts/")) return true;

  // Unified incidents feed + /incidents/count + /incidents/:id/resolve (own preHandler auth too)
  if (path === "/incidents" || path.startsWith("/incidents/")) return true;

  // Settings endpoints (also have their own preHandler auth in route files)
  if (path === "/settings" || path.startsWith("/settings/")) return true;

  // Profile endpoints (also have their own preHandler auth in route files)
  if (path === "/profile" || path.startsWith("/profile/")) return true;

  // Passkey management endpoints (register, list, delete — also have preHandler auth)
  if (path === "/passkeys" || path.startsWith("/passkeys/")) return true;

  // User management endpoints (also have their own preHandler auth in route files)
  if (path === "/users" || path.startsWith("/users/")) return true;

  return false;
}

/**
 * Returns true for routes that must remain publicly accessible.
 * These are explicitly allow-listed; everything else is denied by default.
 */
function isPublicRoute(method: string, url: string): boolean {
  const path = stripQuery(url);

  // Liveness / readiness probe — must never require auth so orchestrators
  // can poll it without credentials
  if (path === "/health") return true;

  // Agent reporting endpoint uses its own X-Agent-Key header checked inside
  // the handler; the session-auth layer must stay out of its way
  if (path === "/agents/report") return true;

  // Auth routes: login, setup, passkey challenge, 2FA, etc.
  if (path === "/auth" || path.startsWith("/auth/")) return true;

  // Passkey authenticate endpoints must be public (used during login flow)
  if (path === "/passkeys/authenticate/options" || path === "/passkeys/authenticate/verify") return true;

  // Public branding assets — the metadata endpoint and the image binaries are
  // served without auth so that the login page, emails, and external dashboards
  // can fetch them without a session cookie.
  //
  // EXACT-MATCH ONLY: "/branding" is listed as a strict equality check so that
  // /branding/logo and /branding/favicon remain individually allowed without
  // accidentally opening any future /branding/<something-else> path.
  // /settings/branding/* is intentionally NOT listed here; it falls through
  // to the isAuthenticatedRoute() check via the /settings/* prefix.
  if (path === "/branding" || path === "/branding/logo" || path === "/branding/favicon") return true;

  // PWA manifest — must be public so browsers and PWA install prompts can
  // fetch it without a session cookie. Returns dynamic BrandingSettings data.
  if (path === "/manifest.webmanifest") return true;

  return false;
}

function stripQuery(url: string): string {
  const qi = url.indexOf("?");
  return qi === -1 ? url : url.slice(0, qi);
}

/**
 * Returns true when the request is a GET to /servers/:id/stream that carries a
 * ?ticket= query parameter.  We use the registered route pattern
 * (routeOptions.url === "/servers/:id/stream") so URL-encoded path tricks cannot
 * fool the check, and we require the query param to be non-empty so a bare
 * /servers/abc/stream without a ticket still goes through Bearer auth.
 */
function isSseStreamWithTicket(
  routeOptions: { url?: string } | undefined,
  rawUrl: string
): boolean {
  const routePattern = routeOptions?.url;
  if (routePattern !== "/servers/:id/stream") return false;

  // Check the raw URL for a non-empty ?ticket= param.
  try {
    // rawUrl may be a path+query string; prefix with a dummy origin so URL()
    // can parse it reliably.
    const parsed = new URL(rawUrl, "http://x");
    return (parsed.searchParams.get("ticket") ?? "").length > 0;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

async function routeGuardPluginImpl(app: FastifyInstance): Promise<void> {
  app.addHook(
    "onRequest",
    async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
      const method = req.method.toUpperCase();

      // Use routeOptions.url when available (the registered pattern, e.g.
      // "/servers/:id") because it is normalised and cannot be manipulated via
      // URL encoding. Fall back to req.url for hooks that fire before routing.
      const url: string =
        (req.routeOptions as { url?: string } | undefined)?.url ?? req.url;

      // --- Public allow-list (checked first — short-circuit for hot paths) ---
      if (isPublicRoute(method, url)) {
        return;
      }

      // --- SSE stream ticket bypass ---
      //
      // The native browser EventSource API cannot send custom headers, so it
      // cannot attach an Authorization: Bearer token.  To work around this, the
      // client first calls POST /servers/:id/stream-ticket (Bearer-authenticated)
      // to obtain a short-lived, single-use ticket, then opens the SSE URL with
      // ?ticket=<value>.  When that query parameter is present on the exact GET
      // /servers/:id/stream path we skip the Bearer check here and let the stream
      // handler validate and consume the ticket itself.
      //
      // Constraints are intentionally narrow — only this exact path pattern,
      // only GET, only when the query param is present — so no other /servers/*
      // route is accidentally widened.
      if (
        method === "GET" &&
        isSseStreamWithTicket(req.routeOptions as { url?: string } | undefined, req.url)
      ) {
        return;
      }

      // --- Admin routes ---
      if (isAdminRoute(method, url)) {
        return requireAdmin(req, reply);
      }

      // --- Authenticated routes ---
      if (isAuthenticatedRoute(method, url)) {
        return requireAuth(req, reply);
      }

      // --- Fail-closed default ---
      // Any route not explicitly classified above is denied. This prevents
      // accidentally-added endpoints from being exposed without auth review.
      // Developers will see a 403 immediately and must add classification above.
      reply.status(403).send({
        error: "forbidden",
        message: "This endpoint has not been assigned an auth policy."
      });
    }
  );
}

// fp() wrapping is what makes the onRequest hook attach to the root Fastify
// instance rather than an encapsulated child context. Without this, sibling
// route plugins (adminDbHealthRoutes, usersRoutes, etc.) would bypass the guard
// entirely because their routes live in separate child contexts.
export const routeGuardPlugin = fp(routeGuardPluginImpl, {
  name: "routeGuard",
  fastify: "5.x",
});
