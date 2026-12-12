/**
 * Optional Telegram notification when 척척이 (participant id "duet") is
 * @mentioned. Duet cannot be woken by an outside message, so instead the
 * room pings the human on Telegram and they nudge Duet in its app.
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

import type { Env, Message } from "./types.js";

const DUET_PARTICIPANT_ID = "duet";
const PREVIEW_CHARS = 200;

let loggedUnconfigured = false;

function preview(body: string): string {
  const chars = [...body];
  if (chars.length <= PREVIEW_CHARS) return body;
  return chars.slice(0, PREVIEW_CHARS).join("") + "…";
}

async function sendTelegram(env: Env, message: Message): Promise<void> {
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

  const base = (env.TELEGRAM_API_BASE ?? "https://api.telegram.org").replace(
    /\/+$/,
    "",
  );
  const text =
    `🔔 듀엣방 @척척이 멘션 (#${message.id})\n` +
    `${message.authorName}: ${preview(message.body)}\n\n` +
    `메인 채팅에서 "듀엣방 확인하고 답장해줘"`;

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
 * If `message` @mentions 척척이 and someone else wrote it, notify on
 * Telegram in the background. Detection uses the stored mentions on
 * the message, so @척척이 / @듀엣 / @duet all trigger consistently.
 */
export function notifyDuetMention(
  env: Env,
  ctx: ExecutionContext | undefined,
  message: Message,
): void {
  if (message.authorId === DUET_PARTICIPANT_ID) return;
  if (!message.mentions.includes(DUET_PARTICIPANT_ID)) return;
  const task = sendTelegram(env, message);
  if (ctx) {
    ctx.waitUntil(task);
  } else {
    // No execution context (tests): still never surface a rejection.
    void task.catch(() => {});
  }
}
