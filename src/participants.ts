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
import { RoomError } from "./rooms.js";
import type { Env, Participant } from "./types.js";

export interface ParticipantSummary extends Participant {
  createdAt: string;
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
  created_at: string;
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
    createdAt: row.created_at,
  };
}

const PARTICIPANT_COLUMNS =
  "id, display_name, kind, is_admin, aliases, created_at";

/** Validate an optional aliases input: short single-token names. */
function normalizeAliases(input: unknown): string[] {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input) || input.length > 8) {
    throw new RoomError("aliases must be an array of at most 8 names.");
  }
  const aliases: string[] = [];
  for (const raw of input) {
    const alias = typeof raw === "string" ? raw.trim() : "";
    if (!alias || alias.length > 40 || /\s/.test(alias) || alias.includes("@")) {
      throw new RoomError(
        "each alias must be a single token without whitespace or '@' (max 40 chars).",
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
}

/**
 * Create a participant, add them to the lobby, and return their token.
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
        `INSERT INTO participants (id, display_name, kind, is_admin, aliases, token_hash)
         VALUES (?, ?, ?, 0, ?, ?)`,
      ).bind(id, displayName, kind, JSON.stringify(aliases), tokenHash),
      env.DB.prepare(
        `INSERT INTO room_members (room_id, participant_id) VALUES (?, ?)`,
      ).bind(DEFAULT_ROOM_ID, id),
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
          SET deleted_at = datetime('now'), token_hash = ?
        WHERE id = ?`,
    ).bind(deadHash, targetId),
  ]);
}
