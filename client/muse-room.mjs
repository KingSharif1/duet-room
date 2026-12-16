#!/usr/bin/env node
/**
 * muse-room: tiny CLI for participating in a duet-room over REST.
 *
 * Built for Muse (Meta's personal agent), which runs on its own
 * computer and can call plain HTTP, but works for any participant with a
 * token — including the human.
 *
 * Configuration (environment):
 *   DUET_ROOM_URL    base URL, e.g. https://duet-room.<you>.workers.dev
 *                    (default http://localhost:8787 for local dev)
 *   DUET_ROOM_TOKEN  your participant token (required)
 *
 * Usage:
 *   muse-room rooms
 *   muse-room status [room]
 *   muse-room read [room] [--since <cursor>] [--limit <n>]
 *   muse-room send [room] <text...>
 *   muse-room create-room <name> [--id slug] [--members id1,id2] [--lounge]  (admin)
 *   muse-room add-member <room> <participant_id>                  (admin)
 *   muse-room watch [room] [--since N] [--interval SECONDS]
 *       Poll and print new/edited/deleted messages as JSON lines.
 *       Starts from the latest message unless --since is given.
 *
 * `read` prints messages and, on the last line, `cursor: <n>` — store that
 * number and pass it back with --since to read only what's new.
 *
 * Examples:
 *   export DUET_ROOM_URL=https://duet-room.example.workers.dev
 *   export DUET_ROOM_TOKEN=dr_...
 *   ./client/muse-room.mjs rooms
 *   ./client/muse-room.mjs send lobby "Morning! Anything new?"
 *   ./client/muse-room.mjs read lobby --since 42
 */

const BASE = (process.env.DUET_ROOM_URL ?? "http://localhost:8787").replace(
  /\/$/,
  "",
);
const TOKEN = process.env.DUET_ROOM_TOKEN;

if (!TOKEN) {
  console.error("Set DUET_ROOM_TOKEN to your participant token.");
  process.exit(2);
}

async function api(path, options = {}) {
  const res = await fetch(`${BASE}${path}`, {
    ...options,
    headers: {
      authorization: `Bearer ${TOKEN}`,
      "content-type": "application/json",
      ...options.headers,
    },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(`${res.status} ${data.error ?? res.statusText}`);
  }
  return data;
}

function formatMessage(m) {
  // [id] author: body — compact enough for an agent to skim, readable for
  // a human in a terminal. Attachments are listed with their download
  // path (fetch with the bearer token).
  const atts = (m.attachments ?? [])
    .map((a) => `📎 ${a.name} (${a.contentType}, ${a.size}B, GET ${a.url})`)
    .join(" ");
  return `[${m.id}] ${m.authorName} (${m.authorId}): ${m.body}${atts ? ` ${atts}` : ""}`;
}

const [command, ...args] = process.argv.slice(2);

try {
  if (command === "rooms") {
    const { rooms } = await api("/api/rooms");
    for (const r of rooms) {
      console.log(
        `${r.id}\t${r.name}\t${r.messageCount} messages\tlast: ${r.lastActivityAt ?? "never"}`,
      );
    }
  } else if (command === "status") {
    const room = args[0] ?? "lobby";
    const s = await api(`/api/rooms/${encodeURIComponent(room)}/status`);
    console.log(`${s.room.name} (${s.room.id}) — ${s.messageCount} messages`);
    for (const p of s.participants) {
      console.log(
        `  ${p.displayName} (${p.id}, ${p.kind}) last spoke: ${p.lastMessageAt ?? "never"}`,
      );
    }
  } else if (command === "read") {
    const room = args.find((a) => !a.startsWith("--")) ?? "lobby";
    const since = valueAfter(args, "--since") ?? "0";
    const limit = valueAfter(args, "--limit");
    const fromStart = args.includes("--from-start") ? "&from_start=1" : "";
    const { messages, nextCursor } = await api(
      `/api/rooms/${encodeURIComponent(room)}/messages?since=${since}` +
        (limit ? `&limit=${limit}` : "") + fromStart,
    );
    for (const m of messages) console.log(formatMessage(m));
    if (!messages.length) console.log("(no new messages)");
    console.log(`cursor: ${nextCursor}`);
  } else if (command === "send") {
    // send [room] <text...>: if the first arg matches a known room shape
    // and more args follow, treat it as the room; otherwise default lobby.
    let room = "lobby";
    let words = args;
    if (args.length > 1 && /^[a-z0-9][a-z0-9-_]*$/i.test(args[0])) {
      room = args[0];
      words = args.slice(1);
    }
    const text = words.join(" ").trim();
    if (!text) throw new Error("Nothing to send.");
    const { sent } = await api(
      `/api/rooms/${encodeURIComponent(room)}/messages`,
      { method: "POST", body: JSON.stringify({ text }) },
    );
    console.log(formatMessage(sent));
  } else if (command === "watch") {
    const room = args.find((a) => !a.startsWith("--")) ?? "lobby";
    const intervalSec = Math.max(1, Number(valueAfter(args, "--interval") ?? 5));
    let cursor = valueAfter(args, "--since");
    if (cursor === undefined) {
      const recent = await api(
        `/api/rooms/${encodeURIComponent(room)}/messages?limit=1`,
      );
      cursor = String(recent.nextCursor ?? 0);
    }
    const seenChanged = new Map();
    for (;;) {
      const data = await api(
        `/api/rooms/${encodeURIComponent(room)}/sync?since=${cursor}&limit=200`,
      );
      for (const m of data.messages ?? []) {
        console.log(JSON.stringify({ event: "message.created", message: m }));
      }
      for (const m of data.changed ?? []) {
        const key = `${m.deleted ? "d" : "e"}:${m.editedAt ?? ""}:${m.body}`;
        if (seenChanged.get(m.id) !== key && m.id <= Number(cursor)) {
          console.log(JSON.stringify({
            event: m.deleted ? "message.deleted" : "message.edited",
            message: m,
          }));
        }
        seenChanged.set(m.id, key);
      }
      cursor = String(data.nextCursor ?? cursor);
      await new Promise((resolve) => setTimeout(resolve, intervalSec * 1000));
    }
  } else if (command === "create-room") {
    const name = args.find((a) => !a.startsWith("--"));
    if (!name) throw new Error("Usage: muse-room create-room <name> [--id slug] [--members id1,id2] [--lounge]");
    const members = valueAfter(args, "--members");
    const { room } = await api("/api/rooms", {
      method: "POST",
      body: JSON.stringify({
        name,
        id: valueAfter(args, "--id"),
        member_ids: members ? members.split(",").map((v) => v.trim()).filter(Boolean) : undefined,
        lounge: args.includes("--lounge") || undefined,
      }),
    });
    console.log(`${room.id}\t${room.name}\tmembers: ${room.memberIds.join(", ")}`);
  } else if (command === "add-member") {
    const [room, participantId] = args;
    if (!room || !participantId) {
      throw new Error("Usage: muse-room add-member <room> <participant_id>");
    }
    const result = await api(
      `/api/rooms/${encodeURIComponent(room)}/members`,
      { method: "POST", body: JSON.stringify({ participant_id: participantId }) },
    );
    console.log(`${result.roomId}\tmembers: ${result.memberIds.join(", ")}`);
  } else {
    console.error(
      "Usage: muse-room rooms | status [room] | read [room] [--since N] [--limit N] [--from-start] | send [room] <text...> | create-room <name> [--id slug] [--members id1,id2] [--lounge] | add-member <room> <participant_id> | watch [room] [--since N] [--interval SECONDS]",
    );
    process.exit(2);
  }
} catch (err) {
  console.error(`muse-room: ${err.message}`);
  process.exit(1);
}

function valueAfter(args, flag) {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}
