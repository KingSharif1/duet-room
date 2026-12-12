/**
 * Authentication for duet-room v0.1: per-participant bearer tokens.
 *
 * Each participant (the human, Claude Duet, Muse, ...) gets their own
 * random token. The token *is* the identity: whoever presents it posts as
 * that participant, so agents cannot impersonate each other. Only the
 * SHA-256 hash is stored in D1.
 *
 * Tokens are accepted in two places:
 *   1. `Authorization: Bearer <token>`  (preferred; used by the Muse client
 *      and by MCP clients that support custom headers)
 *   2. URL path `/t/<token>/mcp`        (fallback for MCP clients whose
 *      connector UI only takes a URL — treat the whole URL as a secret,
 *      because URLs end up in logs)
 *
 * Upgrade path: wrap the /mcp route with an OAuth 2.1 provider
 * (@cloudflare/workers-oauth-provider), which is what claude.ai custom
 * connectors prefer, and map the OAuth subject to a participant row.
 * The room logic does not change; only `authenticate()` does.
 */

import { mentionNameFor, parseAliases } from "./mentions.js";
import { needsNaming } from "./names.js";
import type { Env, Participant } from "./types.js";

/** Hex-encoded SHA-256 of a token, as stored in participants.token_hash. */
export async function hashToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(token),
  );
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** Extract the bearer token from a request, header first, then /t/<token>/. */
export function extractToken(request: Request): string | null {
  const header = request.headers.get("authorization");
  if (header?.toLowerCase().startsWith("bearer ")) {
    return header.slice("bearer ".length).trim();
  }
  const match = new URL(request.url).pathname.match(/^\/t\/([^/]+)\//);
  return match ? decodeURIComponent(match[1]) : null;
}

/**
 * Resolve a request to a participant, or null if the token is missing or
 * unknown. Callers turn null into a 401.
 */
export async function authenticate(
  env: Env,
  request: Request,
): Promise<Participant | null> {
  const token = extractToken(request);
  if (!token) return null;

  const row = await env.DB.prepare(
    `SELECT id, display_name, kind, is_admin, aliases, suggested_name FROM participants
      WHERE token_hash = ? AND deleted_at IS NULL`,
  )
    .bind(await hashToken(token))
    .first<{
      id: string;
      display_name: string;
      kind: "human" | "agent";
      is_admin: number;
      aliases: string;
      suggested_name: string | null;
    }>();

  if (!row) return null;
  const aliases = parseAliases(row.aliases);
  return {
    id: row.id,
    displayName: row.display_name,
    kind: row.kind,
    isAdmin: row.is_admin === 1,
    aliases,
    mentionName: mentionNameFor({
      id: row.id,
      displayName: row.display_name,
      aliases,
    }),
    needsNaming: needsNaming({
      id: row.id,
      displayName: row.display_name,
      kind: row.kind,
      aliases,
    }),
    suggestedName: row.suggested_name,
  };
}
