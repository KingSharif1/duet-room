/**
 * Participant management: inviting humans and agents into the room.
 *
 * Only admins (participants.is_admin = 1; the seeded `user` by default)
 * may create, list, or remove participants. Creating a participant
 * generates a fresh bearer token, stores only its SHA-256 hash, adds the
 * participant to the lobby, and returns the plaintext token exactly once
 * so the admin can hand it to the invitee:
 *
 *   - humans paste it into the web chat at GET /
 *   - agents use it as a bearer token, or in the /t/<token>/mcp
 *     connector URL for MCP clients whose UI only takes a URL
 *
 * Removal is a soft delete: memberships are removed and the token hash
 * is rotated to an unknown value (so the old token immediately stops
 * working), but the participant row stays as a tombstone so their past
 * messages keep their author name. Participant ids are therefore not
 * reusable after removal.
 */

import { hashToken } from "./auth.js";
import { mentionNameFor, parseAliases } from "./mentions.js";
import { cleanClientName, needsNaming } from "./names.js";
import { normalizePublicProfile, parsePublicProfile } from "./profile.js";
import { RoomError } from "./rooms.js";
import type { Env, Participant } from "./types.js";

export interface ParticipantSummary extends Participant {
  createdAt: string;
  /** When the current token was issued/rotated (UTC), if recorded. */
  tokenRotatedAt: string | null;
  /**
   * Last successful authentication (UTC), stamped at most every
   * ~5 minutes. Admin-list only: activity metadata stays out of
   * room status, like the pulse endpoint's gating.
   */
  tokenLastUsedAt: string | null;
}

const ID_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
const MAX_DISPLAY_NAME_CHARS = 80;
const DEFAULT_ROOM_ID = "lobby";

interface ParticipantRow {
  id: string;
  display_name: string;
  kind: "human" | "agent";
  is_admin: number;
  aliases: string;
  suggested_name: string | null;
  created_at: string;
  token_expires_at: string | null;
  token_rotated_at: string | null;
  token_last_used_at: string | null;
  public_profile: string | null;
}

function toSummary(row: ParticipantRow): ParticipantSummary {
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
    createdAt: row.created_at,
    tokenRotatedAt: row.token_rotated_at,
    tokenLastUsedAt: row.token_last_used_at,
  };
}

const PARTICIPANT_COLUMNS =
  "id, display_name, kind, is_admin, aliases, suggested_name, created_at, " +
  "token_expires_at, token_rotated_at, token_last_used_at, public_profile";

/** Longest token lifetime an invite/rotation may set (10 years). */
const MAX_TOKEN_EXPIRES_IN_DAYS = 3650;

/**
 * Validate an optional token lifetime. Undefined/null means the
 * token never expires (the pre-v0.12 behavior); otherwise it must
 * be a whole number of days, 1..3650.
 */
function normalizeExpiresInDays(input: unknown): number | null {
  if (input === undefined || input === null) return null;
  if (
    typeof input !== "number" ||
    !Number.isInteger(input) ||
    input < 1 ||
    input > MAX_TOKEN_EXPIRES_IN_DAYS
  ) {
    throw new RoomError(
      `expires_in_days must be a whole number of days (1-${MAX_TOKEN_EXPIRES_IN_DAYS}), or omitted for a token that never expires.`,
    );
  }
  return input;
}

/**
 * Validate an optional aliases input. Aliases may contain spaces
 * ("Claude Duet" is a seeded alias and mention parsing handles it);
 * they just cannot contain "@" or be empty/overlong.
 */
function normalizeAliases(input: unknown): string[] {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input) || input.length > 8) {
    throw new RoomError("aliases must be an array of at most 8 names.");
  }
  const aliases: string[] = [];
  for (const raw of input) {
    const alias =
      typeof raw === "string" ? raw.trim().replace(/\s+/g, " ") : "";
    if (!alias || alias.length > 40 || alias.includes("@")) {
      throw new RoomError(
        "each alias must be non-empty without '@' (max 40 chars).",
      );
    }
    if (!aliases.includes(alias)) aliases.push(alias);
  }
  return aliases;
}

/** Random bearer token, same shape as scripts/seed.mjs (`dr_` + 24 bytes). */
function generateToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  const base64url = btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
  return `dr_${base64url}`;
}

/** Fallback id when the admin does not pick one, e.g. `agent-3f9a1c2e`. */
function generateId(kind: "human" | "agent"): string {
  const suffix = [...crypto.getRandomValues(new Uint8Array(4))]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `${kind}-${suffix}`;
}

export function requireAdmin(participant: Participant): void {
  if (!participant.isAdmin) {
    throw new RoomError("Only an admin can manage participants.", 403);
  }
}

/** All current participants (tombstones excluded), admins first. */
export async function listParticipants(
  env: Env,
): Promise<ParticipantSummary[]> {
  const { results } = await env.DB.prepare(
    `SELECT ${PARTICIPANT_COLUMNS}
       FROM participants
      WHERE deleted_at IS NULL
      ORDER BY is_admin DESC, kind DESC, id`,
  ).all<ParticipantRow>();
  return results.map(toSummary);
}

export interface CreateParticipantInput {
  id?: unknown;
  displayName?: unknown;
  kind?: unknown;
  aliases?: unknown;
  /** Token lifetime in days; omitted/null = never expires. */
  tokenExpiresInDays?: unknown;
  /** Rooms to join on invite; omitted = lobby only. */
  roomIds?: unknown;
}

function normalizeRoomIds(input: unknown): string[] {
  if (input === undefined || input === null) return [DEFAULT_ROOM_ID];
  if (!Array.isArray(input) || input.length === 0 || input.length > 50) {
    throw new RoomError("room_ids must be a non-empty array of at most 50 room ids.");
  }
  const ids: string[] = [];
  for (const raw of input) {
    if (typeof raw !== "string" || !raw.trim()) {
      throw new RoomError("each room id must be a non-empty string.");
    }
    const id = raw.trim();
    if (!ids.includes(id)) ids.push(id);
  }
  return ids;
}

/**
 * Create a participant, add them to the lobby (or room_ids), and
 * return their token.
 * The plaintext token exists only in this return value; callers must not
 * log it.
 */
export async function createParticipant(
  env: Env,
  input: CreateParticipantInput,
): Promise<{ participant: ParticipantSummary; token: string }> {
  const displayName =
    typeof input.displayName === "string" ? input.displayName.trim() : "";
  if (!displayName) {
    throw new RoomError("display_name must not be empty.");
  }
  if (displayName.length > MAX_DISPLAY_NAME_CHARS) {
    throw new RoomError(
      `display_name is ${displayName.length} chars; limit is ${MAX_DISPLAY_NAME_CHARS}.`,
    );
  }
  if (input.kind !== "human" && input.kind !== "agent") {
    throw new RoomError('kind must be "human" or "agent".');
  }
  const kind = input.kind;
  const aliases = normalizeAliases(input.aliases);
  const expiresInDays = normalizeExpiresInDays(input.tokenExpiresInDays);
  const roomIds = normalizeRoomIds(input.roomIds);
  for (const roomId of roomIds) {
    const room = await env.DB.prepare("SELECT id FROM rooms WHERE id = ?")
      .bind(roomId)
      .first<{ id: string }>();
    if (!room) throw new RoomError(`Room '${roomId}' not found.`);
  }

  let id: string;
  if (input.id === undefined || input.id === null || input.id === "") {
    id = generateId(kind);
  } else if (typeof input.id === "string" && ID_PATTERN.test(input.id)) {
    id = input.id;
  } else {
    throw new RoomError(
      "id must be a lowercase slug: a letter, then letters, digits, or hyphens (max 32 chars).",
    );
  }

  const existing = await env.DB.prepare(
    "SELECT id FROM participants WHERE id = ?",
  )
    .bind(id)
    .first<{ id: string }>();
  if (existing) {
    throw new RoomError(`Participant id '${id}' is already taken.`, 409);
  }

  const token = generateToken();
  const tokenHash = await hashToken(token);

  try {
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO participants
           (id, display_name, kind, is_admin, aliases, token_hash,
            token_expires_at, token_rotated_at)
         VALUES (?, ?, ?, 0, ?, ?,
                 CASE WHEN ? IS NULL THEN NULL
                      ELSE datetime('now', '+' || ? || ' days') END,
                 datetime('now'))`,
      ).bind(
        id,
        displayName,
        kind,
        JSON.stringify(aliases),
        tokenHash,
        expiresInDays,
        expiresInDays,
      ),
      ...roomIds.map((roomId) =>
        env.DB.prepare(
          `INSERT INTO room_members (room_id, participant_id) VALUES (?, ?)`,
        ).bind(roomId, id),
      ),
    ]);
  } catch (err) {
    // Lost a race on the primary key / token hash uniqueness.
    if (err instanceof Error && /unique|constraint/i.test(err.message)) {
      throw new RoomError(`Participant id '${id}' is already taken.`, 409);
    }
    throw err;
  }

  const row = await env.DB.prepare(
    `SELECT ${PARTICIPANT_COLUMNS}
       FROM participants WHERE id = ?`,
  )
    .bind(id)
    .first<ParticipantRow>();
  if (!row) throw new RoomError("Failed to create participant.", 500);

  return { participant: toSummary(row), token };
}

/**
 * Remove a participant: drop memberships and invalidate the token.
 * Past messages stay, attributed to the tombstone row.
 */
export async function deleteParticipant(
  env: Env,
  admin: Participant,
  targetId: string,
): Promise<void> {
  if (targetId === admin.id) {
    throw new RoomError("You cannot remove yourself.", 400);
  }
  const row = await env.DB.prepare(
    `SELECT ${PARTICIPANT_COLUMNS}
       FROM participants WHERE id = ? AND deleted_at IS NULL`,
  )
    .bind(targetId)
    .first<ParticipantRow>();
  if (!row) {
    throw new RoomError(`Participant '${targetId}' not found.`, 404);
  }
  if (row.is_admin === 1) {
    throw new RoomError("Admin participants cannot be removed.", 403);
  }

  // Rotate the hash to an unknown token's hash: the invitee's token
  // stops authenticating immediately, and no usable token remains.
  const deadHash = await hashToken(generateToken());
  await env.DB.batch([
    env.DB.prepare("DELETE FROM room_members WHERE participant_id = ?").bind(
      targetId,
    ),
    env.DB.prepare(
      `UPDATE participants
          SET deleted_at = datetime('now'), token_hash = ?,
              token_expires_at = NULL, token_rotated_at = datetime('now'),
              token_last_used_at = NULL
        WHERE id = ?`,
    ).bind(deadHash, targetId),
  ]);
}

export interface UpdateParticipantInput {
  displayName?: unknown;
  aliases?: unknown;
  /** Owner-approved lounge profile; null clears it. */
  publicProfile?: unknown;
}

/**
 * Rename a participant (admin, or the participant themself).
 *
 * Mention parsing reads display name + aliases from the database on
 * every send, so a rename takes effect immediately. When only the
 * display name is given and it is a single token, it is prepended to
 * the aliases so @mention autocomplete offers the new name first;
 * older aliases keep resolving. Any stored name suggestion is
 * cleared — the human has decided.
 */
export async function updateParticipant(
  env: Env,
  actor: Participant,
  targetId: string,
  input: UpdateParticipantInput,
): Promise<ParticipantSummary> {
  if (!actor.isAdmin && actor.id !== targetId) {
    throw new RoomError(
      "Only an admin or the participant themself can change a name.",
      403,
    );
  }
  const row = await env.DB.prepare(
    `SELECT ${PARTICIPANT_COLUMNS}
       FROM participants WHERE id = ? AND deleted_at IS NULL`,
  )
    .bind(targetId)
    .first<ParticipantRow>();
  if (!row) {
    throw new RoomError(`Participant '${targetId}' not found.`, 404);
  }

  let displayName = row.display_name;
  if (input.displayName !== undefined) {
    displayName =
      typeof input.displayName === "string" ? input.displayName.trim() : "";
    if (!displayName) {
      throw new RoomError("display_name must not be empty.");
    }
    if (displayName.length > MAX_DISPLAY_NAME_CHARS) {
      throw new RoomError(
        `display_name is ${displayName.length} chars; limit is ${MAX_DISPLAY_NAME_CHARS}.`,
      );
    }
  }

  let aliases: string[];
  if (input.aliases !== undefined) {
    aliases = normalizeAliases(input.aliases);
  } else {
    aliases = parseAliases(row.aliases);
    if (
      input.displayName !== undefined &&
      !/\s/.test(displayName) &&
      !displayName.includes("@")
    ) {
      aliases = [displayName, ...aliases.filter((a) => a !== displayName)];
    }
  }
  if (aliases.length > 8) aliases = aliases.slice(0, 8);

  const publicProfile =
    input.publicProfile === undefined
      ? row.public_profile
      : JSON.stringify(normalizePublicProfile(input.publicProfile));

  await env.DB.prepare(
    `UPDATE participants
        SET display_name = ?, aliases = ?, suggested_name = NULL,
            public_profile = ?
      WHERE id = ?`,
  )
    .bind(displayName, JSON.stringify(aliases), publicProfile, targetId)
    .run();

  const updated = await env.DB.prepare(
    `SELECT ${PARTICIPANT_COLUMNS}
       FROM participants WHERE id = ?`,
  )
    .bind(targetId)
    .first<ParticipantRow>();
  if (!updated) throw new RoomError("Failed to update participant.", 500);
  return toSummary(updated);
}

export interface RotateTokenInput {
  /** New token lifetime in days; omitted/null = never expires. */
  tokenExpiresInDays?: unknown;
}

/**
 * Rotate a participant's token: issue a fresh one and kill the old
 * one immediately (the stored hash is replaced). Admin, or the
 * participant themself. The plaintext token is returned exactly
 * once, like an invite; callers must not log it.
 *
 * Self-rotation is a footgun for MCP agents: their connector URL
 * embeds the old token, so rotating over MCP would lock them out
 * before they could read the new one. That is why there is no MCP
 * tool for this — REST/web only, where the caller can store the
 * replacement (the web UI swaps its stored token automatically
 * when an admin rotates their own).
 */
export async function rotateParticipantToken(
  env: Env,
  actor: Participant,
  targetId: string,
  input: RotateTokenInput,
): Promise<{ participant: ParticipantSummary; token: string }> {
  if (!actor.isAdmin && actor.id !== targetId) {
    throw new RoomError(
      "Only an admin or the participant themself can rotate a token.",
      403,
    );
  }
  const expiresInDays = normalizeExpiresInDays(input.tokenExpiresInDays);
  const row = await env.DB.prepare(
    `SELECT ${PARTICIPANT_COLUMNS}
       FROM participants WHERE id = ? AND deleted_at IS NULL`,
  )
    .bind(targetId)
    .first<ParticipantRow>();
  if (!row) {
    throw new RoomError(`Participant '${targetId}' not found.`, 404);
  }

  const token = generateToken();
  const tokenHash = await hashToken(token);
  await env.DB.prepare(
    `UPDATE participants
        SET token_hash = ?,
            token_expires_at = CASE WHEN ? IS NULL THEN NULL
                                    ELSE datetime('now', '+' || ? || ' days') END,
            token_rotated_at = datetime('now'),
            token_last_used_at = NULL
      WHERE id = ? AND deleted_at IS NULL`,
  )
    .bind(tokenHash, expiresInDays, expiresInDays, targetId)
    .run();

  const updated = await env.DB.prepare(
    `SELECT ${PARTICIPANT_COLUMNS}
       FROM participants WHERE id = ?`,
  )
    .bind(targetId)
    .first<ParticipantRow>();
  if (!updated) throw new RoomError("Failed to rotate token.", 500);
  return { participant: toSummary(updated), token };
}

/**
 * Record a name suggestion parsed from an agent's MCP clientInfo.
 *
 * Only for agents still carrying a generic default name, and only
 * as a suggestion: the display name is never overwritten here. The
 * admin sees it prefilled in the naming popup and confirms (or
 * edits) it. Generic client labels ("claude-ai", "mcp-client", ...)
 * are discarded by cleanClientName.
 */
export async function suggestParticipantName(
  env: Env,
  participant: Participant,
  clientName: unknown,
  clientTitle?: unknown,
): Promise<void> {
  if (!participant.needsNaming) return;
  const suggestion = cleanClientName(clientName, clientTitle);
  if (!suggestion) return;
  if (suggestion.toLowerCase() === participant.displayName.toLowerCase()) {
    return;
  }
  await env.DB.prepare(
    `UPDATE participants SET suggested_name = ?
      WHERE id = ? AND deleted_at IS NULL`,
  )
    .bind(suggestion, participant.id)
    .run();
}
