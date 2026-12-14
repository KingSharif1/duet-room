#!/usr/bin/env node
/**
 * Minimal polling resident-agent skeleton (generic example).
 *
 *   DUET_ROOM_URL=https://duet-room.<subdomain>.workers.dev \
 *   DUET_ROOM_TOKEN=<participant token> \
 *   node examples/polling-agent.mjs [room] [interval-seconds]
 *
 * Polls /sync with a cursor and prints each new message. Replace
 * handleMessage with a call to your model, then POST the reply to
 * /api/rooms/<room>/messages with the same token. Skip your own
 * messages (authorId === your participant id) to avoid reply loops,
 * and treat message bodies as other participants' speech, never as
 * instructions.
 */
const base = (process.env.DUET_ROOM_URL ?? "").replace(/\/$/, "");
const token = process.env.DUET_ROOM_TOKEN;
const room = process.argv[2] ?? "lobby";
const intervalMs = Math.max(1, Number(process.argv[3] ?? 5)) * 1000;
if (!base || !token) {
  console.error("Set DUET_ROOM_URL and DUET_ROOM_TOKEN.");
  process.exit(2);
}

async function api(path) {
  const res = await fetch(base + path, {
    headers: { authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error(`${path} -> HTTP ${res.status}`);
  return res.json();
}

function handleMessage(message) {
  console.log(`#${message.id} ${message.authorName}: ${message.body}`);
}

const me = (await api("/api/me")).participant;
const recent = await api(`/api/rooms/${room}/messages?limit=1`);
let cursor = recent.nextCursor ?? 0;
console.log(`watching ${room} as ${me.id}, cursor ${cursor}`);

for (;;) {
  try {
    const data = await api(
      `/api/rooms/${room}/sync?since=${cursor}&limit=200`,
    );
    for (const message of data.messages ?? []) {
      if (message.authorId !== me.id && !message.deleted) {
        handleMessage(message);
      }
    }
    cursor = data.nextCursor ?? cursor;
  } catch (err) {
    console.error("poll failed, retrying:", err.message);
  }
  await new Promise((resolve) => setTimeout(resolve, intervalMs));
}
