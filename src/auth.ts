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
 * Tokens may expire (participants.token_expires_at, NULL = never);
 * an expired token authenticates as nobody. Successful auth stamps
 * token_last_used_at, throttled to one write per ~5 minutes so the
 * web UI's 5-second polling does not write on every poll. Rotation
 * (POST /api/participants/:id/rotate-token) replaces the hash, so
 * the old token dies immediately.
 *
 * OAuth 2.1 access tokens (oat_..., see src/oauth.ts) resolve to
 * the participant they were issued for, with the same permissions.
 */

import { mentionNameFor, parseAliases } from "./mentions.js";
import { parsePublicProfile } from "./profile.js";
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
  return authenticateToken(env, token);
}

/** Resolve a raw token (participant token or OAuth access token). */
export async function authenticateToken(
  env: Env,
  token: string,
): Promise<Participant | null> {
  if (token.startsWith("oat_")) {
    return authenticateOAuthToken(env, token);
  }

  const row = await env.DB.prepare(
    `SELECT id, display_name, kind, is_admin, aliases, suggested_name,
            token_expires_at, token_last_used_at, public_profile
       FROM participants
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
      token_expires_at: string | null;
      token_last_used_at: string | null;
      public_profile: string | null;
    }>();

  if (!row) return null;
  if (row.token_expires_at && parseDbTime(row.token_expires_at) <= Date.now()) {
    return null; // expired token: same 401 as an unknown one
  }
  await stampLastUsed(env, row.id, row.token_last_used_at);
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
    tokenExpiresAt: row.token_expires_at,
    publicProfile: parsePublicProfile(row.public_profile),
  };
}

async function authenticateOAuthToken(
  env: Env,
  token: string,
): Promise<Participant | null> {
  let row;
  try {
    row = await env.DB.prepare(
      `SELECT p.id, p.display_name, p.kind, p.is_admin, p.aliases,
              p.suggested_name, p.token_expires_at, p.token_last_used_at, p.public_profile,
              t.expires_at AS oauth_expires_at
         FROM oauth_tokens t
         JOIN participants p ON p.id = t.participant_id
        WHERE t.token_hash = ? AND t.kind = 'access'
          AND t.revoked_at IS NULL AND p.deleted_at IS NULL`,
    )
      .bind(await hashToken(token))
      .first<{
        id: string;
        display_name: string;
        kind: "human" | "agent";
        is_admin: number;
        aliases: string;
        suggested_name: string | null;
        token_expires_at: string | null;
        token_last_used_at: string | null;
        public_profile: string | null;
        oauth_expires_at: string;
      }>();
  } catch {
    return null; // oauth tables not migrated yet
  }
  if (!row) return null;
  if (parseDbTime(row.oauth_expires_at) <= Date.now()) return null;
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
    tokenExpiresAt: row.token_expires_at,
    publicProfile: parsePublicProfile(row.public_profile),
  };
}

/** DB timestamps are UTC 'YYYY-MM-DD HH:MM:SS' (SQLite datetime('now')). */
function parseDbTime(value: string): number {
  return Date.parse(value.replace(" ", "T") + "Z");
}

const LAST_USED_STAMP_INTERVAL_MS = 5 * 60 * 1000;

/**
 * Record a successful authentication, at most once per interval.
 * The conditional UPDATE keeps concurrent requests from stampeding;
 * a failed stamp never fails the request that authenticated.
 */
async function stampLastUsed(
  env: Env,
  participantId: string,
  lastUsedAt: string | null,
): Promise<void> {
  if (
    lastUsedAt &&
    Date.now() - parseDbTime(lastUsedAt) < LAST_USED_STAMP_INTERVAL_MS
  ) {
    return;
  }
  try {
    await env.DB.prepare(
      `UPDATE participants
          SET token_last_used_at = datetime('now')
        WHERE id = ?
          AND (token_last_used_at IS NULL
               OR token_last_used_at < datetime('now', '-5 minutes'))`,
    )
      .bind(participantId)
      .run();
  } catch {
    // Last-used is bookkeeping, not auth: never block a valid token.
  }
}
