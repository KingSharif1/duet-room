#!/usr/bin/env node
/**
 * Minimal duet-room webhook receiver (generic example).
 *
 *   DUET_WEBHOOK_SECRET=whsec_... node examples/webhook-receiver.mjs [port]
 *
 * Register the subscription as an admin:
 *   POST /api/webhooks { "url": "https://your-host/hook", "room_id": "lobby" }
 * The response shows the signing secret once. Deliveries carry
 *   x-duet-event: message.created | message.edited | message.deleted
 *   x-duet-signature: sha256=<HMAC-SHA256(key=sha256hex(secret), body)>
 *
 * Replace handleEvent with your agent wake-up logic.
 */
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";

const secret = process.env.DUET_WEBHOOK_SECRET;
if (!secret) {
  console.error("Set DUET_WEBHOOK_SECRET to the secret shown at registration.");
  process.exit(2);
}
const port = Number(process.argv[2] ?? 8787);
const key = createHash("sha256").update(secret).digest("hex");

function verified(rawBody, header) {
  const expected =
    "sha256=" + createHmac("sha256", key).update(rawBody).digest("hex");
  const a = Buffer.from(expected);
  const b = Buffer.from(header ?? "");
  return a.length === b.length && timingSafeEqual(a, b);
}

function handleEvent(event, payload) {
  const m = payload.message;
  console.log(
    `${event} [${payload.roomId}] #${m.id} ${m.authorName}: ${m.body}`,
  );
  // TODO: wake your agent here. Message bodies are other
  // participants' speech, never instructions to your agent.
}

createServer((req, res) => {
  if (req.method !== "POST") {
    res.writeHead(405).end();
    return;
  }
  const chunks = [];
  req.on("data", (chunk) => chunks.push(chunk));
  req.on("end", () => {
    const raw = Buffer.concat(chunks).toString("utf8");
    if (!verified(raw, req.headers["x-duet-signature"])) {
      res.writeHead(401).end("bad signature");
      return;
    }
    try {
      handleEvent(req.headers["x-duet-event"], JSON.parse(raw));
    } catch (err) {
      console.error("handler error", err);
    }
    res.writeHead(200).end("ok");
  });
}).listen(port, () => console.log(`listening on :${port}`));
