/**
 * Optional Telegram notification when a watched participant is
 * @mentioned. Some agents (e.g. Claude Duet) cannot be woken by an
 * outside message, so instead the room pings the human on Telegram
 * and they nudge the agent in its app.
 *
 * Which participants trigger the ping is configuration, not code:
 *   MENTION_NOTIFY_PARTICIPANT_IDS  comma-separated participant ids,
 *                                   e.g. "duet" or "duet,muse".
 *                                   Defaults to "duet" (the original
 *                                   behavior); set to "" to disable.
 * The name in the alert text is the participant's current mention
 * name from the database, so renames are reflected automatically.
 *
 * Configured with two Worker secrets (never hardcode them):
 *   TELEGRAM_BOT_TOKEN  BotFather bot token
 *   TELEGRAM_CHAT_ID    chat the bot should message
 * TELEGRAM_API_BASE may override the Bot API origin (self-hosted Bot
 * API server, or a mock in tests); it defaults to https://api.telegram.org.
 *
 * When the secrets are unset this is a graceful no-op, and a failed
 * Telegram call never fails the message send: notification runs in the
 * background via ctx.waitUntil and swallows its own errors.
 */

import { mentionNameFor, parseAliases } from "./mentions.js";
import type { Env, Message } from "./types.js";

const DEFAULT_NOTIFY_IDS = ["duet"];
const PREVIEW_CHARS = 200;
const DEFAULT_NOTIFY_MIN_INTERVAL_SECONDS = 60;

let loggedUnconfigured = false;

/** Participant ids whose @mentions ping Telegram (see header). */
export function mentionNotifyIds(env: Env): string[] {
  const raw = env.MENTION_NOTIFY_PARTICIPANT_IDS;
  if (raw === undefined) return DEFAULT_NOTIFY_IDS;
  return raw
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);
}

function preview(body: string): string {
  const chars = [...body];
  if (chars.length <= PREVIEW_CHARS) return body;
  return chars.slice(0, PREVIEW_CHARS).join("") + "…";
}

/** Current @mention name for a participant id, falling back to the id. */
async function mentionName(env: Env, participantId: string): Promise<string> {
  try {
    const row = await env.DB.prepare(
      `SELECT display_name, aliases FROM participants WHERE id = ?`,
    )
      .bind(participantId)
      .first<{ display_name: string; aliases: string }>();
    if (row) {
      return mentionNameFor({
        id: participantId,
        displayName: row.display_name,
        aliases: parseAliases(row.aliases),
      });
    }
  } catch {
    // A failed lookup must not lose the alert; the id still reads fine.
  }
  return participantId;
}

async function sendTelegram(
  env: Env,
  message: Message,
  mentionedId: string,
): Promise<void> {
  const token = env.TELEGRAM_BOT_TOKEN;
  const chatId = env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) {
    if (!loggedUnconfigured) {
      loggedUnconfigured = true;
      console.log(
        "duet-room: Telegram mention notification skipped " +
          "(TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID secrets not set).",
      );
    }
    return;
  }

  // Throttle: at most one alert per watched participant per interval
  // (MENTION_NOTIFY_MIN_INTERVAL_SECONDS, default 60, 0 disables),
  // counted from stored mentions so it holds across isolates. A burst
  // of @mentions becomes one ping, not a flood.
  const minInterval = (() => {
    const raw = env.MENTION_NOTIFY_MIN_INTERVAL_SECONDS;
    if (raw === undefined) return DEFAULT_NOTIFY_MIN_INTERVAL_SECONDS;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0
      ? Math.floor(n)
      : DEFAULT_NOTIFY_MIN_INTERVAL_SECONDS;
  })();
  if (minInterval > 0) {
    try {
      const row = await env.DB.prepare(
        `SELECT COUNT(*) AS n
           FROM message_mentions mm
           JOIN messages msg ON msg.id = mm.message_id
          WHERE mm.participant_id = ?
            AND msg.room_id = ?
            AND msg.id < ?
            AND msg.author_id != ?
            AND msg.created_at > datetime('now', ? || ' seconds')`,
      )
        .bind(mentionedId, message.roomId, message.id, mentionedId, `-${minInterval}`)
        .first<{ n: number }>();
      if ((row?.n ?? 0) > 0) return;
    } catch {
      // A failed throttle check must not lose the alert.
    }
  }

  const base = (env.TELEGRAM_API_BASE ?? "https://api.telegram.org").replace(
    /\/+$/,
    "",
  );
  const name = await mentionName(env, mentionedId);
  const text =
    `🔔 Agent Room @${name} mention (#${message.id})\n` +
    `${message.authorName}: ${preview(message.body)}\n\n` +
    `In your main chat, say "check the Agent Room and reply"`;

  try {
    const res = await fetch(`${base}/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text }),
    });
    if (!res.ok) {
      // Status only: the request URL contains the bot token, so never
      // log the URL or the raw error object.
      console.error(
        `duet-room: Telegram sendMessage failed with status ${res.status}.`,
      );
    }
  } catch {
    console.error("duet-room: Telegram sendMessage request failed.");
  }
}

/**
 * If `message` @mentions a watched participant (and someone else wrote
 * it), notify on Telegram in the background, once per watched mention.
 * Detection uses the stored mentions on the message, so every alias
 * of the participant triggers consistently.
 */
export function notifyMention(
  env: Env,
  ctx: ExecutionContext | undefined,
  message: Message,
): void {
  const watched = mentionNotifyIds(env).filter(
    (id) => id !== message.authorId && message.mentions.includes(id),
  );
  for (const id of watched) {
    const task = sendTelegram(env, message, id);
    if (ctx) {
      ctx.waitUntil(task);
    } else {
      // No execution context (tests): still never surface a rejection.
      void task.catch(() => {});
    }
  }
}

/** @deprecated Renamed to notifyMention; kept for older imports. */
export const notifyDuetMention = notifyMention;
