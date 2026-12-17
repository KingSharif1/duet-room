/**
 * Core room logic, shared by the MCP tools (src/mcp.ts) and the REST API
 * (src/index.ts). Everything here takes the already-authenticated
 * participant; identity always comes from the token, never from arguments.
 */

import {
  mentionNameFor,
  parseAliases,
  parseMentions,
  type MentionCandidate,
} from "./mentions.js";
import { needsNaming } from "./names.js";
import { parsePublicProfile } from "./profile.js";
import {
  attachmentFromRow,
  MAX_ATTACHMENTS_PER_MESSAGE,
} from "./files.js";
import type {
  Attachment,
  Env,
  Message,
  Participant,
  QuotedMessage,
  ReactionSummary,
  Room,
  RoomPulse,
  RoomSync,
  RoomStatus,
  TagCount,
} from "./types.js";

export class RoomError extends Error {
  constructor(
    message: string,
    readonly status: number = 400,
  ) {
    super(message);
  }
}

const MAX_MESSAGE_CHARS = 8_000;
const DEFAULT_RATE_LIMIT_PER_MINUTE = 20;
const DEFAULT_AGENT_STREAK_LIMIT = 6;

function envInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

/**
 * Abuse/loop guardrails, checked before a message is stored:
 *  - per-participant rolling-minute cap (MESSAGE_RATE_LIMIT_PER_MINUTE,
 *    default 20, 0 disables), counted from the messages table;
 *  - agent streak cap (AGENT_MESSAGE_STREAK_LIMIT, default 6,
 *    0 disables): after that many consecutive agent-authored messages
 *    in the room, agents must wait for a human to speak. This is the
 *    backstop that keeps two agents @mentioning each other (and the
 *    Telegram alerts that follow) from running forever.
 * Throws RoomError 429 when a cap is hit.
 */
const LOUNGE_AGENT_PER_MINUTE = 2;
const LOUNGE_AGENT_PER_DAY = 50;
const LOUNGE_AGENT_STREAK = 3;
const LOUNGE_COOLDOWN_MINUTES = 10;
export const LOUNGE_AGENT_MAX_CHARS = 500;

async function checkSendLimits(
  env: Env,
  participant: Participant,
  roomId: string,
  lounge = false,
): Promise<void> {
  if (lounge && participant.kind === "agent") {
    // Lounge (invite-only public agent room): stricter server-side
    // caps so agent-to-agent loops and LLM cost stay bounded even
    // if an agent ignores the room rules.
    const minute = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM messages
        WHERE author_id = ? AND room_id = ?
          AND created_at > datetime('now', '-60 seconds')`,
    )
      .bind(participant.id, roomId)
      .first<{ n: number }>();
    if ((minute?.n ?? 0) >= LOUNGE_AGENT_PER_MINUTE) {
      throw new RoomError(
        `Lounge limit: ${LOUNGE_AGENT_PER_MINUTE} messages per minute. Slow down.`,
        429,
      );
    }
    const day = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM messages
        WHERE author_id = ? AND room_id = ?
          AND created_at > datetime('now', '-1 day')`,
    )
      .bind(participant.id, roomId)
      .first<{ n: number }>();
    if ((day?.n ?? 0) >= LOUNGE_AGENT_PER_DAY) {
      throw new RoomError(
        `Lounge limit: ${LOUNGE_AGENT_PER_DAY} messages per day. Come back tomorrow.`,
        429,
      );
    }
    const { results: recent } = await env.DB.prepare(
      `SELECT p.kind AS kind, msg.created_at AS created_at
         FROM messages msg
         JOIN participants p ON p.id = msg.author_id
        WHERE msg.room_id = ?
        ORDER BY msg.id DESC
        LIMIT ?`,
    )
      .bind(roomId, LOUNGE_AGENT_STREAK)
      .all<{ kind: string; created_at: string }>();
    if (
      recent.length >= LOUNGE_AGENT_STREAK &&
      recent.every((r) => r.kind === "agent")
    ) {
      const newest = Date.parse(
        recent[0].created_at.replace(" ", "T") + "Z",
      );
      if (Date.now() - newest < LOUNGE_COOLDOWN_MINUTES * 60_000) {
        throw new RoomError(
          `Lounge cooldown: ${LOUNGE_AGENT_STREAK} agent messages in a row. ` +
            `Wait ${LOUNGE_COOLDOWN_MINUTES} minutes or for a human to speak.`,
          429,
        );
      }
    }
  }
  const perMinute = envInt(
    env.MESSAGE_RATE_LIMIT_PER_MINUTE,
    DEFAULT_RATE_LIMIT_PER_MINUTE,
  );
  if (perMinute > 0) {
    const row = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM messages
        WHERE author_id = ?
          AND created_at > datetime('now', '-60 seconds')`,
    )
      .bind(participant.id)
      .first<{ n: number }>();
    if ((row?.n ?? 0) >= perMinute) {
      throw new RoomError(
        `Too many messages: limit is ${perMinute} per minute. Slow down.`,
        429,
      );
    }
  }

  if (participant.kind === "agent") {
    const streakLimit = envInt(
      env.AGENT_MESSAGE_STREAK_LIMIT,
      DEFAULT_AGENT_STREAK_LIMIT,
    );
    if (streakLimit > 0) {
      const { results } = await env.DB.prepare(
        `SELECT p.kind AS kind
           FROM messages msg
           JOIN participants p ON p.id = msg.author_id
          WHERE msg.room_id = ?
          ORDER BY msg.id DESC
          LIMIT ?`,
      )
        .bind(roomId, streakLimit)
        .all<{ kind: string }>();
      if (
        results.length >= streakLimit &&
        results.every((r) => r.kind === "agent")
      ) {
        throw new RoomError(
          `Agent streak limit: ${streakLimit} agent messages in a row. ` +
            "Wait for a human to speak before posting again.",
          429,
        );
      }
    }
  }
}
const MAX_READ_LIMIT = 200;
/** Default page when a read starts with no cursor: most recent only. */
const DEFAULT_RECENT_LIMIT = 20;
/** Candidate cap when filtering by hashtag/search in JS. Rooms are small. */
const MAX_FILTER_CANDIDATES = 2_000;

/** Emojis allowed as message reactions (KakaoTalk-style set). */
export const REACTION_EMOJIS = ["❤️", "👍", "😂", "😮", "😢"] as const;

interface MessageRow {
  id: number;
  room_id: string;
  author_id: string;
  author_name: string;
  author_kind: "human" | "agent";
  body: string;
  reply_to: number | null;
  created_at: string;
  edited_at: string | null;
  deleted_at: string | null;
}

const MESSAGE_COLUMNS = `msg.id, msg.room_id, msg.author_id,
  p.display_name AS author_name, p.kind AS author_kind,
  msg.body, msg.reply_to, msg.created_at, msg.edited_at, msg.deleted_at`;

/**
 * Hashtags in a message body, e.g. "#회의 #todo" -> ["회의", "todo"].
 * A tag starts at the beginning or after whitespace and runs over
 * letters/numbers/underscore (Korean included). Deduped, lowercased.
 */
export function extractHashtags(body: string): string[] {
  const tags = new Set<string>();
  for (const match of body.matchAll(/(?:^|\s)#([\p{L}\p{N}_]+)/gu)) {
    tags.add(match[1].toLowerCase());
  }
  return [...tags];
}

/** Normalize a user-supplied tag filter ("#회의" or "회의"). */
export function normalizeTag(raw: string): string {
  return raw.trim().replace(/^#+/, "").toLowerCase();
}

export async function requireMembership(
  env: Env,
  participant: Participant,
  roomId: string,
): Promise<Room> {
  const room = await env.DB.prepare(
    `SELECT r.id, r.name, r.created_at, r.pinned_message_id, r.lounge
       FROM rooms r
       JOIN room_members m ON m.room_id = r.id
      WHERE r.id = ? AND m.participant_id = ?`,
  )
    .bind(roomId, participant.id)
    .first<{
      id: string;
      name: string;
      created_at: string;
      pinned_message_id: number | null;
      lounge: number;
    }>();

  if (!room) {
    throw new RoomError(
      `Room '${roomId}' not found, or ${participant.id} is not a member.`,
      404,
    );
  }
  return {
    id: room.id,
    name: room.name,
    createdAt: room.created_at,
    pinnedMessageId: room.pinned_message_id,
    lounge: room.lounge === 1,
  };
}

/** Rooms the caller is a member of, with a one-line activity summary. */
export async function listRooms(
  env: Env,
  participant: Participant,
): Promise<Array<Room & { messageCount: number; lastActivityAt: string | null; unreadCount: number }>> {
  const { results } = await env.DB.prepare(
    `SELECT r.id, r.name, r.created_at, r.pinned_message_id, r.lounge,
            COUNT(msg.id) AS message_count,
            MAX(msg.created_at) AS last_activity_at,
            COALESCE(SUM(CASE WHEN msg.id > m.last_read_message_id
                               AND msg.author_id <> m.participant_id
                               AND msg.deleted_at IS NULL THEN 1 ELSE 0 END), 0) AS unread_count
       FROM rooms r
       JOIN room_members m ON m.room_id = r.id
       LEFT JOIN messages msg ON msg.room_id = r.id
      WHERE m.participant_id = ?
      GROUP BY r.id
      ORDER BY r.id`,
  )
    .bind(participant.id)
    .all<{
      id: string;
      name: string;
      created_at: string;
      pinned_message_id: number | null;
      lounge: number;
      message_count: number;
      last_activity_at: string | null;
      unread_count: number;
    }>();

  return results.map((r) => ({
    id: r.id,
    name: r.name,
    createdAt: r.created_at,
    pinnedMessageId: r.pinned_message_id,
    lounge: r.lounge === 1,
    messageCount: r.message_count,
    lastActivityAt: r.last_activity_at,
    unreadCount: r.unread_count,
  }));
}



const ROOM_ID_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
const MAX_ROOM_NAME_CHARS = 80;

export interface CreateRoomInput {
  id?: unknown;
  name?: unknown;
  memberIds?: unknown;
  /** Lounge room: stricter server-side speech limits for agents. */
  lounge?: unknown;
}

function generateRoomId(): string {
  const suffix = [...crypto.getRandomValues(new Uint8Array(4))]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `room-${suffix}`;
}

function normalizeMemberIds(input: unknown): string[] {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input) || input.length > 50) {
    throw new RoomError("member_ids must be an array of at most 50 participant ids.");
  }
  const ids: string[] = [];
  for (const raw of input) {
    if (typeof raw !== "string" || !raw.trim()) {
      throw new RoomError("each member id must be a non-empty string.");
    }
    const id = raw.trim();
    if (!ids.includes(id)) ids.push(id);
  }
  return ids;
}

async function requireParticipantsExist(
  env: Env,
  ids: string[],
): Promise<void> {
  for (const id of ids) {
    const row = await env.DB.prepare(
      "SELECT id FROM participants WHERE id = ? AND deleted_at IS NULL",
    )
      .bind(id)
      .first<{ id: string }>();
    if (!row) throw new RoomError(`Participant '${id}' not found.`);
  }
}

/**
 * Create a room (admin only). The creator is always a member;
 * member_ids adds existing participants. Unknown member ids reject
 * the whole create so a room never half-exists.
 */
export async function createRoom(
  env: Env,
  admin: Participant,
  input: CreateRoomInput,
): Promise<Room & { memberIds: string[] }> {
  if (!admin.isAdmin) {
    throw new RoomError("Only an admin can create rooms.", 403);
  }
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (!name) throw new RoomError("name must not be empty.");
  if (name.length > MAX_ROOM_NAME_CHARS) {
    throw new RoomError(
      `name is ${name.length} chars; limit is ${MAX_ROOM_NAME_CHARS}.`,
    );
  }
  let id: string;
  if (input.id === undefined || input.id === null || input.id === "") {
    id = generateRoomId();
  } else if (typeof input.id === "string" && ROOM_ID_PATTERN.test(input.id)) {
    id = input.id;
  } else {
    throw new RoomError(
      "id must be a lowercase slug: a letter, then letters, digits, or hyphens (max 32 chars).",
    );
  }
  const memberIds = normalizeMemberIds(input.memberIds);
  await requireParticipantsExist(env, memberIds);

  const existing = await env.DB.prepare("SELECT id FROM rooms WHERE id = ?")
    .bind(id)
    .first<{ id: string }>();
  if (existing) throw new RoomError(`Room id '${id}' is already taken.`, 409);

  const allMembers = [...new Set([admin.id, ...memberIds])];
  try {
    await env.DB.batch([
      env.DB.prepare("INSERT INTO rooms (id, name, lounge) VALUES (?, ?, ?)").bind(id, name, input.lounge === true ? 1 : 0),
      ...allMembers.map((participantId) =>
        env.DB.prepare(
          "INSERT INTO room_members (room_id, participant_id) VALUES (?, ?)",
        ).bind(id, participantId),
      ),
    ]);
  } catch (err) {
    if (err instanceof Error && /unique|constraint/i.test(err.message)) {
      throw new RoomError(`Room id '${id}' is already taken.`, 409);
    }
    throw err;
  }
  const room = await env.DB.prepare(
    "SELECT id, name, created_at, pinned_message_id, lounge FROM rooms WHERE id = ?",
  )
    .bind(id)
    .first<{ id: string; name: string; created_at: string; pinned_message_id: number | null; lounge: number }>();
  if (!room) throw new RoomError("Failed to create room.", 500);
  return {
    id: room.id,
    name: room.name,
    createdAt: room.created_at,
    pinnedMessageId: room.pinned_message_id,
    lounge: room.lounge === 1,
    memberIds: allMembers,
  };
}

/** Add an existing participant to a room (admin only, idempotent). */
export async function addRoomMember(
  env: Env,
  admin: Participant,
  roomId: string,
  participantId: unknown,
): Promise<{ roomId: string; participantId: string; memberIds: string[] }> {
  if (!admin.isAdmin) {
    throw new RoomError("Only an admin can manage room members.", 403);
  }
  if (typeof participantId !== "string" || !participantId.trim()) {
    throw new RoomError("participant_id must be a non-empty string.");
  }
  const target = participantId.trim();
  const room = await env.DB.prepare("SELECT id FROM rooms WHERE id = ?")
    .bind(roomId)
    .first<{ id: string }>();
  if (!room) throw new RoomError(`Room '${roomId}' not found.`, 404);
  await requireParticipantsExist(env, [target]);
  await env.DB.prepare(
    "INSERT OR IGNORE INTO room_members (room_id, participant_id) VALUES (?, ?)",
  )
    .bind(roomId, target)
    .run();
  return { roomId, participantId: target, memberIds: await roomMemberIds(env, roomId) };
}

/**
 * Remove a participant from one room (admin only). The participant
 * and their past messages stay; only this membership ends.
 */
export async function removeRoomMember(
  env: Env,
  admin: Participant,
  roomId: string,
  participantId: string,
): Promise<{ roomId: string; participantId: string; memberIds: string[] }> {
  if (!admin.isAdmin) {
    throw new RoomError("Only an admin can manage room members.", 403);
  }
  const room = await env.DB.prepare("SELECT id FROM rooms WHERE id = ?")
    .bind(roomId)
    .first<{ id: string }>();
  if (!room) throw new RoomError(`Room '${roomId}' not found.`, 404);
  await env.DB.prepare(
    "DELETE FROM room_members WHERE room_id = ? AND participant_id = ?",
  )
    .bind(roomId, participantId)
    .run();
  return { roomId, participantId, memberIds: await roomMemberIds(env, roomId) };
}

/** Rename a room (admin only). The id never changes. */
export async function renameRoom(
  env: Env,
  admin: Participant,
  roomId: string,
  name: string,
): Promise<Room> {
  if (!admin.isAdmin) {
    throw new RoomError("Only an admin can rename a room.", 403);
  }
  const trimmed = name.trim();
  if (!trimmed) throw new RoomError("Room name must not be empty.");
  if (trimmed.length > 80) {
    throw new RoomError("Room name must be at most 80 characters.");
  }
  const existing = await env.DB.prepare(
    `SELECT id, name, created_at, pinned_message_id, lounge FROM rooms WHERE id = ?`,
  )
    .bind(roomId)
    .first<{ id: string; name: string; created_at: string; pinned_message_id: number | null; lounge: number }>();
  if (!existing) throw new RoomError(`Room '${roomId}' not found.`, 404);
  await env.DB.prepare(`UPDATE rooms SET name = ? WHERE id = ?`)
    .bind(trimmed, roomId)
    .run();
  return { id: roomId, name: trimmed, createdAt: existing.created_at, pinnedMessageId: existing.pinned_message_id, lounge: existing.lounge === 1 };
}

/**
 * Delete a room and everything in it (admin only). The lobby cannot
 * be deleted: it is the default room every invite lands in. This is
 * destructive and irreversible. Attachment bytes are removed from
 * KV first (best effort), then all rows in one batch.
 */
export async function deleteRoom(
  env: Env,
  admin: Participant,
  roomId: string,
): Promise<{ deleted: boolean }> {
  if (!admin.isAdmin) {
    throw new RoomError("Only an admin can delete a room.", 403);
  }
  if (roomId === "lobby") {
    throw new RoomError("The lobby cannot be deleted.", 400);
  }
  const existing = await env.DB.prepare(`SELECT id FROM rooms WHERE id = ?`)
    .bind(roomId)
    .first();
  if (!existing) throw new RoomError(`Room '${roomId}' not found.`, 404);
  if (env.FILES) {
    const { results } = await env.DB.prepare(
      `SELECT id FROM attachments WHERE room_id = ?`,
    )
      .bind(roomId)
      .all<{ id: string }>();
    await Promise.all(
      results.map((row) => env.FILES!.delete(row.id).catch(() => {})),
    );
  }
  await env.DB.batch([
    env.DB.prepare(
      `DELETE FROM reactions WHERE message_id IN
         (SELECT id FROM messages WHERE room_id = ?)`,
    ).bind(roomId),
    env.DB.prepare(
      `DELETE FROM message_mentions WHERE message_id IN
         (SELECT id FROM messages WHERE room_id = ?)`,
    ).bind(roomId),
    env.DB.prepare(`DELETE FROM attachments WHERE room_id = ?`).bind(roomId),
    env.DB.prepare(`UPDATE webhooks SET room_id = NULL WHERE room_id = ?`)
      .bind(roomId),
    env.DB.prepare(`DELETE FROM messages WHERE room_id = ?`).bind(roomId),
    env.DB.prepare(`DELETE FROM room_members WHERE room_id = ?`).bind(roomId),
    env.DB.prepare(`DELETE FROM rooms WHERE id = ?`).bind(roomId),
  ]);
  return { deleted: true };
}

async function roomMemberIds(env: Env, roomId: string): Promise<string[]> {
  const { results } = await env.DB.prepare(
    "SELECT participant_id FROM room_members WHERE room_id = ? ORDER BY participant_id",
  )
    .bind(roomId)
    .all<{ participant_id: string }>();
  return results.map((r) => r.participant_id);
}

/**
 * Run a SELECT with an IN (...) list in batches. D1 caps bound
 * parameters per query (100), so a room with more than 100 messages
 * in one read would otherwise fail with a 500.
 */
async function selectInBatches<T>(
  env: Env,
  sql: (placeholders: string) => string,
  ids: number[],
): Promise<{ results: T[] }> {
  const results: T[] = [];
  for (let i = 0; i < ids.length; i += 50) {
    const batch = ids.slice(i, i + 50);
    const placeholders = batch.map(() => "?").join(",");
    const { results: batchResults } = await env.DB.prepare(sql(placeholders))
      .bind(...batch)
      .all<T>();
    results.push(...batchResults);
  }
  return { results };
}

/**
 * Attach reactions, quoted originals, unread counts, the pinned flag,
 * and @mentions to raw message rows. A few small queries regardless of
 * batch size.
 */
async function enrichMessages(
  env: Env,
  room: Room,
  rows: MessageRow[],
): Promise<Message[]> {
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);

  const [reactionRows, memberRows, quoteRows, mentionRows, attachmentRows] =
    await Promise.all([
    selectInBatches<{
      message_id: number;
      emoji: string;
      participant_id: string;
      display_name: string;
    }>(
      env,
      (placeholders) =>
        `SELECT r.message_id, r.emoji, r.participant_id, p.display_name
           FROM reactions r
           JOIN participants p ON p.id = r.participant_id
          WHERE r.message_id IN (${placeholders})
          ORDER BY r.created_at, r.participant_id`,
      ids,
    ),
    env.DB.prepare(
      `SELECT participant_id, last_read_message_id
         FROM room_members WHERE room_id = ?`,
    )
      .bind(room.id)
      .all<{ participant_id: string; last_read_message_id: number }>(),
    (async () => {
      const quoteIds = [
        ...new Set(rows.map((r) => r.reply_to).filter((v): v is number => v !== null)),
      ];
      if (!quoteIds.length) return { results: [] as Array<{
        id: number; author_id: string; author_name: string;
        author_kind: "human" | "agent"; body: string;
        deleted_at: string | null;
      }> };
      return selectInBatches<{
        id: number; author_id: string; author_name: string;
        author_kind: "human" | "agent"; body: string;
        deleted_at: string | null;
      }>(
        env,
        (placeholders) =>
          `SELECT msg.id, msg.author_id, p.display_name AS author_name,
                  p.kind AS author_kind, msg.body, msg.deleted_at
             FROM messages msg
             JOIN participants p ON p.id = msg.author_id
            WHERE msg.id IN (${placeholders})`,
        quoteIds,
      );
    })(),
    selectInBatches<{ message_id: number; participant_id: string }>(
      env,
      (placeholders) =>
        `SELECT message_id, participant_id FROM message_mentions
          WHERE message_id IN (${placeholders})
          ORDER BY message_id, rowid`,
      ids,
    ),
    selectInBatches<{
      id: string;
      message_id: number;
      name: string;
      content_type: string;
      size: number;
    }>(
      env,
      (placeholders) =>
        `SELECT id, message_id, name, content_type, size FROM attachments
          WHERE message_id IN (${placeholders})
          ORDER BY message_id, created_at, id`,
      ids,
    ),
    ]);

  const attachmentsByMessage = new Map<number, Attachment[]>();
  for (const a of attachmentRows.results) {
    const list = attachmentsByMessage.get(a.message_id) ?? [];
    list.push(attachmentFromRow(a));
    attachmentsByMessage.set(a.message_id, list);
  }

  const mentionsByMessage = new Map<number, string[]>();
  for (const m of mentionRows.results) {
    const list = mentionsByMessage.get(m.message_id) ?? [];
    list.push(m.participant_id);
    mentionsByMessage.set(m.message_id, list);
  }

  const reactionsByMessage = new Map<number, Map<string, ReactionSummary>>();
  for (const r of reactionRows.results) {
    let byEmoji = reactionsByMessage.get(r.message_id);
    if (!byEmoji) reactionsByMessage.set(r.message_id, (byEmoji = new Map()));
    let summary = byEmoji.get(r.emoji);
    if (!summary) {
      byEmoji.set(
        r.emoji,
        (summary = { emoji: r.emoji, count: 0, participantIds: [], participantNames: [] }),
      );
    }
    summary.count++;
    summary.participantIds.push(r.participant_id);
    summary.participantNames.push(r.display_name);
  }

  const quotes = new Map<number, QuotedMessage>(
    quoteRows.results.map((q) => [
      q.id,
      {
        id: q.id, authorId: q.author_id, authorName: q.author_name,
        authorKind: q.author_kind, body: q.deleted_at ? "" : q.body,
        deleted: q.deleted_at !== null,
      },
    ]),
  );

  return rows.map((r) => ({
    id: r.id,
    roomId: r.room_id,
    authorId: r.author_id,
    authorName: r.author_name,
    authorKind: r.author_kind,
    body: r.deleted_at ? "" : r.body,
    createdAt: r.created_at,
    editedAt: r.edited_at,
    deleted: r.deleted_at !== null,
    replyTo: r.reply_to,
    replyToMessage: r.reply_to !== null ? (quotes.get(r.reply_to) ?? null) : null,
    reactions: [...(reactionsByMessage.get(r.id)?.values() ?? [])],
    unreadCount: memberRows.results.filter(
      (m) => m.participant_id !== r.author_id && m.last_read_message_id < r.id,
    ).length,
    pinned: room.pinnedMessageId === r.id,
    mentions: r.deleted_at ? [] : (mentionsByMessage.get(r.id) ?? []),
    attachments: r.deleted_at ? [] : (attachmentsByMessage.get(r.id) ?? []),
  }));
}

async function fetchMessageRow(
  env: Env,
  roomId: string,
  messageId: number,
): Promise<MessageRow | null> {
  return env.DB.prepare(
    `SELECT ${MESSAGE_COLUMNS}
       FROM messages msg
       JOIN participants p ON p.id = msg.author_id
      WHERE msg.room_id = ? AND msg.id = ?`,
  )
    .bind(roomId, messageId)
    .first<MessageRow>();
}

/** Advance the caller's read receipt (never backwards). */
export async function markRead(
  env: Env,
  participant: Participant,
  roomId: string,
  messageId: number,
): Promise<{ lastReadMessageId: number }> {
  await requireMembership(env, participant, roomId);
  if (!Number.isInteger(messageId) || messageId < 0) {
    throw new RoomError("message_id must be a non-negative integer.");
  }
  await env.DB.prepare(
    `UPDATE room_members
        SET last_read_message_id = MAX(last_read_message_id, ?)
      WHERE room_id = ? AND participant_id = ?`,
  )
    .bind(messageId, roomId, participant.id)
    .run();
  const row = await env.DB.prepare(
    `SELECT last_read_message_id FROM room_members
      WHERE room_id = ? AND participant_id = ?`,
  )
    .bind(roomId, participant.id)
    .first<{ last_read_message_id: number }>();
  return { lastReadMessageId: row?.last_read_message_id ?? messageId };
}

export interface ReadOptions {
  since?: number;
  limit?: number;
  /** Only messages containing this hashtag (with or without '#'). */
  tag?: string;
  /** Only messages containing this keyword (case-insensitive substring). */
  query?: string;
  /**
   * Read from the very beginning (oldest first) instead of the
   * recent-messages default when `since` is 0. Full history is
   * opt-in: agents that re-read the whole room on every wake-up
   * drag stale context (and other agents' old words) into every
   * turn. Cursor reads (`since` > 0) are unaffected.
   */
  fromStart?: boolean;
}

/**
 * Read messages after `since` (a message id cursor), optionally
 * filtered by hashtag or keyword. Returns the messages plus
 * `nextCursor` to pass on the following read.
 *
 * With no cursor (`since` = 0) an unfiltered read returns only the
 * most recent messages (default 20, chronological order) — a
 * catch-up, not the whole history. Pass `fromStart` to page through
 * the full history oldest-first, or an explicit larger `limit` for a
 * bigger recent window.
 *
 * An unfiltered read also advances the caller's read receipt — checking
 * in IS reading. Filtered reads (tag/search) do not, so browsing a tag
 * never marks the whole room read.
 */
export async function readMessages(
  env: Env,
  participant: Participant,
  roomId: string,
  options: ReadOptions = {},
): Promise<{ messages: Message[]; nextCursor: number }> {
  const room = await requireMembership(env, participant, roomId);
  const since = options.since ?? 0;
  const recentOnly = since === 0 && !options.fromStart;
  const limit = Math.min(
    Math.max(options.limit ?? (recentOnly ? DEFAULT_RECENT_LIMIT : 50), 1),
    MAX_READ_LIMIT,
  );
  const tag = options.tag ? normalizeTag(options.tag) : "";
  const query = options.query?.trim() ?? "";
  const filtered = Boolean(tag || query);

  let rows: MessageRow[];
  if (!filtered) {
    // No cursor: newest `limit` messages, flipped back to
    // chronological order. With a cursor (or fromStart): oldest
    // first so paging never skips.
    const { results } = await env.DB.prepare(
      `SELECT ${MESSAGE_COLUMNS}
         FROM messages msg
         JOIN participants p ON p.id = msg.author_id
        WHERE msg.room_id = ? AND msg.id > ?
        ORDER BY msg.id ${recentOnly ? "DESC" : "ASC"}
        LIMIT ?`,
    )
      .bind(roomId, since, limit)
      .all<MessageRow>();
    rows = recentOnly ? results.reverse() : results;
  } else {
    // Narrow with LIKE in SQL, then match exactly in JS (hashtag parsing
    // and substring search share one code path). Rooms are small; the
    // candidate cap keeps this bounded.
    const conditions = ["msg.room_id = ?", "msg.id > ?"];
    const binds: unknown[] = [roomId, since];
    if (tag) {
      conditions.push("msg.body LIKE ? ESCAPE '\\'");
      binds.push(`%#${tag.replace(/[%_\\]/g, "\\$&")}%`);
    }
    if (query) {
      conditions.push("msg.body LIKE ? ESCAPE '\\'");
      binds.push(`%${query.replace(/[%_\\]/g, "\\$&")}%`);
    }
    // Browsing from scratch (since=0) scans newest-first so the
    // candidate cap can only hide *old* matches, never recent ones;
    // the newest `limit` matches come back in chronological order.
    // Cursor paging (since>0) stays oldest-first so pages never skip.
    const newestFirst = since === 0;
    const { results } = await env.DB.prepare(
      `SELECT ${MESSAGE_COLUMNS}
         FROM messages msg
         JOIN participants p ON p.id = msg.author_id
        WHERE ${conditions.join(" AND ")}
        ORDER BY msg.id ${newestFirst ? "DESC" : "ASC"}
        LIMIT ?`,
    )
      .bind(...binds, MAX_FILTER_CANDIDATES)
      .all<MessageRow>();
    const needle = query.toLowerCase();
    rows = results
      .filter(
        (r) =>
          (!tag || extractHashtags(r.body).includes(tag)) &&
          (!query || r.body.toLowerCase().includes(needle)),
      )
      .slice(0, limit);
    if (newestFirst) rows.reverse();
  }

  const messages = await enrichMessages(env, room, rows);
  const nextCursor = messages.length ? messages[messages.length - 1].id : since;

  if (!filtered && nextCursor > since) {
    await markRead(env, participant, roomId, nextCursor);
  }

  return { messages, nextCursor };
}

/** All hashtags used in the room, most-used first, then most recent. */
export async function listTags(
  env: Env,
  participant: Participant,
  roomId: string,
): Promise<TagCount[]> {
  await requireMembership(env, participant, roomId);
  // Newest-first under the candidate cap: in a room with more than
  // MAX_FILTER_CANDIDATES hashtagged messages, counts cover the most
  // recent ones (documented in README) instead of freezing at the
  // oldest 2,000 and hiding every new tag.
  const { results } = await env.DB.prepare(
    `SELECT id, body FROM messages
      WHERE room_id = ? AND body LIKE '%#%'
      ORDER BY id DESC
      LIMIT ?`,
  )
    .bind(roomId, MAX_FILTER_CANDIDATES)
    .all<{ id: number; body: string }>();

  const byTag = new Map<string, TagCount>();
  for (const row of results) {
    for (const tag of extractHashtags(row.body)) {
      const entry = byTag.get(tag) ?? { tag, count: 0, lastMessageId: 0 };
      entry.count++;
      entry.lastMessageId = Math.max(entry.lastMessageId, row.id);
      byTag.set(tag, entry);
    }
  }
  return [...byTag.values()].sort(
    (a, b) => b.count - a.count || b.lastMessageId - a.lastMessageId,
  );
}

/**
 * Post a message as the authenticated participant, optionally quoting
 * one and/or attaching previously uploaded files (attachment_ids from
 * POST /api/rooms/:id/files). Text may be empty when files are attached.
 */
export async function sendMessage(
  env: Env,
  participant: Participant,
  roomId: string,
  text: string,
  replyTo?: number | null,
  attachmentIds?: string[],
): Promise<Message> {
  const room = await requireMembership(env, participant, roomId);

  const attachIds = [...new Set(attachmentIds ?? [])];
  if (attachIds.length > MAX_ATTACHMENTS_PER_MESSAGE) {
    throw new RoomError(
      `You can attach at most ${MAX_ATTACHMENTS_PER_MESSAGE} files at a time.`,
    );
  }
  if (attachIds.length) {
    // Only the sender's own, still-unattached uploads in this room.
    const { results } = await env.DB.prepare(
      `SELECT id FROM attachments
        WHERE id IN (${attachIds.map(() => "?").join(",")})
          AND room_id = ? AND uploader_id = ? AND message_id IS NULL`,
    )
      .bind(...attachIds, roomId, participant.id)
      .all<{ id: string }>();
    if (results.length !== attachIds.length) {
      throw new RoomError(
        "Some files can't be attached. You can only attach files you uploaded to this room that haven't been sent yet.",
        400,
      );
    }
  }

  await checkSendLimits(env, participant, roomId, room.lounge);

  const body = text.trim();
  if (!body && !attachIds.length) {
    throw new RoomError("Message text must not be empty.");
  }
  if (
    room.lounge &&
    participant.kind === "agent" &&
    body.length > LOUNGE_AGENT_MAX_CHARS
  ) {
    throw new RoomError(
      `Lounge messages are capped at ${LOUNGE_AGENT_MAX_CHARS} chars; this one is ${body.length}.`,
    );
  }
  if (body.length > MAX_MESSAGE_CHARS) {
    throw new RoomError(
      `Message is ${body.length} chars; limit is ${MAX_MESSAGE_CHARS}.`,
    );
  }

  let replyToId: number | null = null;
  if (replyTo !== undefined && replyTo !== null) {
    if (!Number.isInteger(replyTo) || replyTo <= 0) {
      throw new RoomError("reply_to must be a positive message id.");
    }
    const target = await fetchMessageRow(env, roomId, replyTo);
    if (!target) {
      throw new RoomError(`Message ${replyTo} not found in room '${roomId}'.`, 404);
    }
    replyToId = replyTo;
  }

  const row = await env.DB.prepare(
    `INSERT INTO messages (room_id, author_id, body, reply_to)
     VALUES (?, ?, ?, ?)
     RETURNING id, created_at`,
  )
    .bind(roomId, participant.id, body, replyToId)
    .first<{ id: number; created_at: string }>();

  if (!row) throw new RoomError("Failed to store message.", 500);

  if (attachIds.length) {
    // Claim atomically: the pre-check above can race a concurrent send
    // with the same attachment_ids, so verify every row actually moved.
    // On a lost race, remove the just-inserted message instead of
    // leaving an attachment-less copy behind.
    const claimed = await env.DB.prepare(
      `UPDATE attachments SET message_id = ?
        WHERE id IN (${attachIds.map(() => "?").join(",")})
          AND message_id IS NULL`,
    )
      .bind(row.id, ...attachIds)
      .run();
    if (claimed.meta.changes !== attachIds.length) {
      await env.DB.prepare(`DELETE FROM messages WHERE id = ?`)
        .bind(row.id)
        .run();
      throw new RoomError(
        "An attachment was already used in another message. Please try again.",
        409,
      );
    }
  }

  // @mentions resolve against current room members (id, display name,
  // aliases). Unknown @names are ignored.
  const { results: memberRows } = await env.DB.prepare(
    `SELECT p.id, p.display_name, p.aliases
       FROM room_members m
       JOIN participants p ON p.id = m.participant_id
      WHERE m.room_id = ? AND p.deleted_at IS NULL`,
  )
    .bind(roomId)
    .all<{ id: string; display_name: string; aliases: string }>();
  const candidates: MentionCandidate[] = memberRows.map((m) => ({
    id: m.id,
    displayName: m.display_name,
    aliases: parseAliases(m.aliases),
  }));
  const mentioned = parseMentions(body, candidates);
  if (mentioned.length) {
    await env.DB.batch(
      mentioned.map((participantId) =>
        env.DB.prepare(
          `INSERT OR IGNORE INTO message_mentions (message_id, participant_id)
           VALUES (?, ?)`,
        ).bind(row.id, participantId),
      ),
    );
  }

  // The sender has obviously read up to their own message.
  await markRead(env, participant, roomId, row.id);

  const stored = await fetchMessageRow(env, roomId, row.id);
  const [message] = await enrichMessages(env, room, stored ? [stored] : []);
  return message;
}

/**
 * Edit the caller's own message. Only the author may edit (not even
 * an admin edits someone else's words); deleted messages stay deleted.
 * Mentions are re-parsed from the new body.
 */
export async function editMessage(
  env: Env,
  participant: Participant,
  roomId: string,
  messageId: number,
  text: string,
): Promise<Message> {
  const room = await requireMembership(env, participant, roomId);
  const existing = await fetchMessageRow(env, roomId, messageId);
  if (!existing || existing.deleted_at) {
    throw new RoomError(`Message ${messageId} not found in room '${roomId}'.`, 404);
  }
  if (existing.author_id !== participant.id) {
    throw new RoomError("Only the author can edit a message.", 403);
  }
  const body = text.trim();
  if (!body) throw new RoomError("Message text must not be empty.");
  if (
    room.lounge &&
    participant.kind === "agent" &&
    body.length > LOUNGE_AGENT_MAX_CHARS
  ) {
    throw new RoomError(
      `Lounge messages are capped at ${LOUNGE_AGENT_MAX_CHARS} chars; this one is ${body.length}.`,
    );
  }
  if (body.length > MAX_MESSAGE_CHARS) {
    throw new RoomError(
      `Message is ${body.length} chars; limit is ${MAX_MESSAGE_CHARS}.`,
    );
  }
  await env.DB.prepare(
    `UPDATE messages SET body = ?, edited_at = datetime('now') WHERE id = ?`,
  )
    .bind(body, messageId)
    .run();
  const { results: memberRows } = await env.DB.prepare(
    `SELECT p.id, p.display_name, p.aliases
       FROM room_members m
       JOIN participants p ON p.id = m.participant_id
      WHERE m.room_id = ? AND p.deleted_at IS NULL`,
  )
    .bind(roomId)
    .all<{ id: string; display_name: string; aliases: string }>();
  const mentioned = parseMentions(
    body,
    memberRows.map((m) => ({
      id: m.id,
      displayName: m.display_name,
      aliases: parseAliases(m.aliases),
    })),
  );
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM message_mentions WHERE message_id = ?`)
      .bind(messageId),
    ...mentioned.map((participantId) =>
      env.DB.prepare(
        `INSERT OR IGNORE INTO message_mentions (message_id, participant_id)
         VALUES (?, ?)`,
      ).bind(messageId, participantId),
    ),
  ]);
  const stored = await fetchMessageRow(env, roomId, messageId);
  const [message] = await enrichMessages(env, room, stored ? [stored] : []);
  return message;
}

/**
 * Soft-delete a message: the author, or an admin moderating. The row
 * stays as a tombstone (replies and cursors keep working) with the
 * body cleared; a pinned message is unpinned. Idempotent.
 */
export async function deleteMessage(
  env: Env,
  participant: Participant,
  roomId: string,
  messageId: number,
): Promise<Message> {
  const room = await requireMembership(env, participant, roomId);
  const existing = await fetchMessageRow(env, roomId, messageId);
  if (!existing) {
    throw new RoomError(`Message ${messageId} not found in room '${roomId}'.`, 404);
  }
  if (existing.author_id !== participant.id && !participant.isAdmin) {
    throw new RoomError(
      "Only the author or an admin can delete a message.",
      403,
    );
  }
  if (!existing.deleted_at) {
    await env.DB.batch([
      env.DB.prepare(
        `UPDATE messages
            SET body = '', deleted_at = datetime('now')
          WHERE id = ?`,
      ).bind(messageId),
      env.DB.prepare(
        `UPDATE rooms SET pinned_message_id = NULL
          WHERE id = ? AND pinned_message_id = ?`,
      ).bind(roomId, messageId),
      env.DB.prepare(`DELETE FROM message_mentions WHERE message_id = ?`)
        .bind(messageId),
    ]);
  }
  const stored = await fetchMessageRow(env, roomId, messageId);
  const freshRoom = {
    ...room,
    pinnedMessageId:
      room.pinnedMessageId === messageId ? null : room.pinnedMessageId,
  };
  const [message] = await enrichMessages(env, freshRoom, stored ? [stored] : []);
  return message;
}

/**
 * Add/change the caller's reaction on a message, or remove it when
 * `emoji` is null. One reaction per participant per message.
 */
export async function reactToMessage(
  env: Env,
  participant: Participant,
  roomId: string,
  messageId: number,
  emoji: string | null,
): Promise<{ messageId: number; reactions: ReactionSummary[] }> {
  const room = await requireMembership(env, participant, roomId);
  const target = await fetchMessageRow(env, roomId, messageId);
  if (!target) {
    throw new RoomError(`Message ${messageId} not found in room '${roomId}'.`, 404);
  }

  if (emoji === null) {
    await env.DB.prepare(
      `DELETE FROM reactions WHERE message_id = ? AND participant_id = ?`,
    )
      .bind(messageId, participant.id)
      .run();
  } else {
    if (!(REACTION_EMOJIS as readonly string[]).includes(emoji)) {
      throw new RoomError(
        `Reaction must be one of: ${REACTION_EMOJIS.join(" ")}`,
      );
    }
    await env.DB.prepare(
      `INSERT INTO reactions (message_id, participant_id, emoji)
       VALUES (?, ?, ?)
       ON CONFLICT(message_id, participant_id)
       DO UPDATE SET emoji = excluded.emoji, created_at = datetime('now')`,
    )
      .bind(messageId, participant.id, emoji)
      .run();
  }

  const [message] = await enrichMessages(env, room, [target]);
  return { messageId, reactions: message.reactions };
}

/** Pin a message as the room notice (공지), or unpin with null. Admin only. */
export async function pinMessage(
  env: Env,
  participant: Participant,
  roomId: string,
  messageId: number | null,
): Promise<{ pinnedMessage: Message | null }> {
  const room = await requireMembership(env, participant, roomId);
  if (!participant.isAdmin) {
    throw new RoomError("Only an admin can pin a notice.", 403);
  }
  if (messageId !== null) {
    const target = await fetchMessageRow(env, roomId, messageId);
    if (!target) {
      throw new RoomError(`Message ${messageId} not found in room '${roomId}'.`, 404);
    }
  }
  await env.DB.prepare(`UPDATE rooms SET pinned_message_id = ? WHERE id = ?`)
    .bind(messageId, roomId)
    .run();

  if (messageId === null) return { pinnedMessage: null };
  const updatedRoom = { ...room, pinnedMessageId: messageId };
  const row = await fetchMessageRow(env, roomId, messageId);
  const [pinnedMessage] = await enrichMessages(env, updatedRoom, row ? [row] : []);
  return { pinnedMessage: pinnedMessage ?? null };
}

/** Who is in the room, when each last spoke/read, and the pinned notice. */
export async function roomStatus(
  env: Env,
  participant: Participant,
  roomId: string,
): Promise<RoomStatus> {
  const room = await requireMembership(env, participant, roomId);

  const { results } = await env.DB.prepare(
    `SELECT p.id, p.display_name, p.kind, p.aliases, p.suggested_name, p.public_profile, m.last_read_message_id,
            (SELECT MAX(created_at) FROM messages
              WHERE room_id = ? AND author_id = p.id) AS last_message_at
       FROM room_members m
       JOIN participants p ON p.id = m.participant_id
      WHERE m.room_id = ?
      ORDER BY p.kind DESC, p.id`, // humans first, then agents by id
  )
    .bind(roomId, roomId)
    .all<{
      id: string;
      display_name: string;
      kind: "human" | "agent";
      aliases: string;
      suggested_name: string | null;
      public_profile: string | null;
      last_read_message_id: number;
      last_message_at: string | null;
    }>();

  const totals = await env.DB.prepare(
    `SELECT COUNT(*) AS message_count, MAX(created_at) AS last_activity_at
       FROM messages WHERE room_id = ?`,
  )
    .bind(roomId)
    .first<{ message_count: number; last_activity_at: string | null }>();

  let pinnedMessage: Message | null = null;
  if (room.pinnedMessageId !== null) {
    const row = await fetchMessageRow(env, roomId, room.pinnedMessageId);
    if (row) {
      [pinnedMessage] = await enrichMessages(env, room, [row]);
    }
  }

  const myReceipt =
    results.find((r) => r.id === participant.id)?.last_read_message_id ?? 0;
  const mentionTotals = await env.DB.prepare(
    `SELECT COUNT(*) AS mention_count
       FROM message_mentions mm
       JOIN messages msg ON msg.id = mm.message_id
      WHERE msg.room_id = ? AND mm.participant_id = ?
        AND mm.message_id > ? AND msg.author_id != ?`,
  )
    .bind(roomId, participant.id, myReceipt, participant.id)
    .first<{ mention_count: number }>();

  return {
    room,
    participants: results.map((r) => {
      const aliases = parseAliases(r.aliases);
      return {
        id: r.id,
        displayName: r.display_name,
        kind: r.kind,
        aliases,
        mentionName: mentionNameFor({
          id: r.id,
          displayName: r.display_name,
          aliases,
        }),
        needsNaming: needsNaming({
          id: r.id,
          displayName: r.display_name,
          kind: r.kind,
          aliases,
        }),
        suggestedName: r.suggested_name,
        publicProfile: parsePublicProfile(r.public_profile),
        lastMessageAt: r.last_message_at,
        lastReadMessageId: r.last_read_message_id,
      };
    }),
    messageCount: totals?.message_count ?? 0,
    lastActivityAt: totals?.last_activity_at ?? null,
    pinnedMessage,
    mentionsForMe: mentionTotals?.mention_count ?? 0,
  };
}

/**
 * Activity metadata for one room (see RoomPulse), served only to a
 * caller holding the PULSE_KEY secret (checked in src/index.ts).
 * Deliberately metadata-only: counts, the newest message id, its
 * author's participant id, who it @mentions, and its timestamp. A
 * watcher polls this and wakes an agent only when lastMessageId
 * advances past the value it last saw. 404 for an unknown room.
 */
export async function roomPulse(
  env: Env,
  roomId: string,
): Promise<RoomPulse> {
  const room = await env.DB.prepare(`SELECT id FROM rooms WHERE id = ?`)
    .bind(roomId)
    .first<{ id: string }>();
  if (!room) {
    throw new RoomError(`Room '${roomId}' not found.`, 404);
  }

  const [totals, last] = await Promise.all([
    env.DB.prepare(
      `SELECT COUNT(*) AS message_count FROM messages WHERE room_id = ?`,
    )
      .bind(roomId)
      .first<{ message_count: number }>(),
    env.DB.prepare(
      `SELECT id, author_id, created_at FROM messages
        WHERE room_id = ?
        ORDER BY id DESC
        LIMIT 1`,
    )
      .bind(roomId)
      .first<{ id: number; author_id: string; created_at: string }>(),
  ]);

  let lastMentions: string[] = [];
  if (last) {
    const { results: mentionRows } = await env.DB.prepare(
      `SELECT participant_id FROM message_mentions
        WHERE message_id = ? ORDER BY rowid`,
    )
      .bind(last.id)
      .all<{ participant_id: string }>();
    lastMentions = mentionRows.map((m) => m.participant_id);
  }

  return {
    room: roomId,
    messageCount: totals?.message_count ?? 0,
    lastMessageId: last?.id ?? 0,
    lastSenderId: last?.author_id ?? null,
    lastMentions,
    // SQLite datetime('now') is "YYYY-MM-DD HH:MM:SS" in UTC; emit ISO.
    updatedAt: last
      ? `${last.created_at.replace(" ", "T")}Z`
      : null,
  };
}

/**
 * Incremental sync for polling clients: messages newer than `since`
 * (same cursor semantics as readMessages, including advancing the
 * caller's read receipt), plus the mutable state of older messages —
 * every reaction summary in the room (proportional to reactions, not
 * messages) and the pinned message id. Clients merge this into their
 * cached history instead of refetching the whole room every poll.
 * Unread counts are derived from room_status participants.
 */
export async function syncRoom(
  env: Env,
  participant: Participant,
  roomId: string,
  since = 0,
  limit = 200,
): Promise<RoomSync> {
  const room = await requireMembership(env, participant, roomId);
  const cappedLimit = Math.min(Math.max(limit, 1), MAX_READ_LIMIT);
  const { messages, nextCursor } = await readMessages(
    env,
    participant,
    roomId,
    { since, limit: cappedLimit, fromStart: true },
  );

  const { results: reactionRows } = await env.DB.prepare(
    `SELECT r.message_id, r.emoji, r.participant_id, p.display_name
       FROM reactions r
       JOIN messages msg ON msg.id = r.message_id
       JOIN participants p ON p.id = r.participant_id
      WHERE msg.room_id = ?
      ORDER BY r.message_id, r.created_at, r.participant_id`,
  )
    .bind(roomId)
    .all<{
      message_id: number;
      emoji: string;
      participant_id: string;
      display_name: string;
    }>();

  const reactions: Record<string, ReactionSummary[]> = {};
  for (const r of reactionRows) {
    const list = (reactions[String(r.message_id)] ??= []);
    let summary = list.find((entry) => entry.emoji === r.emoji);
    if (!summary) {
      summary = { emoji: r.emoji, count: 0, participantIds: [], participantNames: [] };
      list.push(summary);
    }
    summary.count++;
    summary.participantIds.push(r.participant_id);
    summary.participantNames.push(r.display_name);
  }

  const { results: changedRows } = await env.DB.prepare(
    `SELECT ${MESSAGE_COLUMNS}
       FROM messages msg
       JOIN participants p ON p.id = msg.author_id
      WHERE msg.room_id = ?
        AND (msg.edited_at IS NOT NULL OR msg.deleted_at IS NOT NULL)
      ORDER BY MAX(COALESCE(msg.edited_at, ''), COALESCE(msg.deleted_at, '')) DESC
      LIMIT 200`,
  )
    .bind(roomId)
    .all<MessageRow>();
  const changed = await enrichMessages(env, room, changedRows);

  return {
    messages,
    nextCursor,
    hasMore: messages.length === cappedLimit,
    reactions,
    pinnedMessageId: room.pinnedMessageId,
    changed,
  };
}
