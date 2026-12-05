import type { FastifyRequest } from "fastify";
import { hashApiKey } from "./security.js";

/**
 * Returns the SHA-256 hash of the X-Agent-Key header, or null when the header
 * is missing / malformed. Never throws: the caller must treat null exactly like
 * an unknown key (same 401, same body, same DB lookup) so a malformed key is
 * indistinguishable from an unknown one by status, body or timing.
 */
export function getAgentKeyHash(req: FastifyRequest): string | null {
  const provided = req.headers["x-agent-key"];
  if (typeof provided !== "string" || provided.length < 10) {
    return null;
  }
  return hashApiKey(provided);
}
