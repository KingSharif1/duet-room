/**
 * Webhook subscriptions: push message events to an external URL so a
 * resident agent or automation does not have to poll.
 *
 * Admin-managed (POST/GET/DELETE /api/webhooks). Each subscription
 * gets a signing secret shown once; only its SHA-256 hash is stored,
 * and that hash hex is the HMAC key:
 *
 *   key       = sha256hex(secret)
 *   signature = HMAC-SHA256(key, rawBody) hex
 *   header    x-duet-signature: sha256=<signature>
 *
 * A receiver that knows the secret recomputes the same way (see
 * examples/webhook-receiver.mjs). Delivery is best-effort background
 * work via ctx.waitUntil: a slow or failing receiver never blocks or
 * fails the message send. Consecutive failures are counted and the
 * subscription is disabled after MAX_FAILURES.
 */

import { hashToken } from "./auth.js";
import { RoomError } from "./rooms.js";
import type { Env, Message, Participant } from "./types.js";

export const WEBHOOK_EVENTS = [
  "message.created",
  "message.edited",
  "message.deleted",
] as const;
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];

const MAX_FAILURES = 20;
const DELIVERY_TIMEOUT_MS = 5_000;

export interface WebhookSubscription {
  id: string;
  roomId: string | null;
  url: string;
  events: string[];
  createdBy: string;
  createdAt: string;
  disabledAt: string | null;
  lastStatus: number | null;
  lastError: string | null;
  failureCount: number;
}

interface WebhookRow {
  id: string;
  room_id: string | null;
  url: string;
  secret_hash: string;
  events: string;
  created_by: string;
  created_at: string;
  disabled_at: string | null;
  last_status: number | null;
  last_error: string | null;
  failure_count: number;
}

function toSubscription(row: WebhookRow): WebhookSubscription {
  return {
    id: row.id,
    roomId: row.room_id,
    url: row.url,
    events: row.events.split(",").filter(Boolean),
    createdBy: row.created_by,
    createdAt: row.created_at,
    disabledAt: row.disabled_at,
    lastStatus: row.last_status,
    lastError: row.last_error,
    failureCount: row.failure_count,
  };
}

function requireAdmin(participant: Participant): void {
  if (!participant.isAdmin) {
    throw new RoomError("Only an admin can manage webhooks.", 403);
  }
}

function validateUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new RoomError("Webhook url must be a valid URL.");
  }
  const local =
    url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !(local && url.protocol === "http:")) {
    throw new RoomError(
      "Webhook url must be https (http is allowed for localhost only).",
    );
  }
  return url.toString();
}

export async function createWebhook(
  env: Env,
  admin: Participant,
  input: { url: string; roomId?: string | null; events?: string[] },
): Promise<{ webhook: WebhookSubscription; secret: string }> {
  requireAdmin(admin);
  const url = validateUrl(input.url);
  const events = input.events?.length ? input.events : [...WEBHOOK_EVENTS];
  for (const event of events) {
    if (!(WEBHOOK_EVENTS as readonly string[]).includes(event)) {
      throw new RoomError(
        `Unknown webhook event '${event}'. Allowed: ${WEBHOOK_EVENTS.join(", ")}.`,
      );
    }
  }
  const roomId = input.roomId ?? null;
  if (roomId) {
    const room = await env.DB.prepare(`SELECT id FROM rooms WHERE id = ?`)
      .bind(roomId)
      .first();
    if (!room) throw new RoomError(`Room '${roomId}' not found.`, 404);
  }
  const id = `wh_${crypto.randomUUID().slice(0, 8)}`;
  const secret = `whsec_${crypto.randomUUID().replace(/-/g, "")}`;
  await env.DB.prepare(
    `INSERT INTO webhooks (id, room_id, url, secret_hash, events, created_by)
     VALUES (?, ?, ?, ?, ?, ?)`,
  )
    .bind(id, roomId, url, await hashToken(secret), events.join(","), admin.id)
    .run();
  const row = await env.DB.prepare(`SELECT * FROM webhooks WHERE id = ?`)
    .bind(id)
    .first<WebhookRow>();
  return { webhook: toSubscription(row!), secret };
}

export async function listWebhooks(
  env: Env,
  admin: Participant,
): Promise<WebhookSubscription[]> {
  requireAdmin(admin);
  const { results } = await env.DB.prepare(
    `SELECT * FROM webhooks ORDER BY created_at, id`,
  ).all<WebhookRow>();
  return results.map(toSubscription);
}

export async function deleteWebhook(
  env: Env,
  admin: Participant,
  id: string,
): Promise<{ deleted: boolean }> {
  requireAdmin(admin);
  const result = await env.DB.prepare(`DELETE FROM webhooks WHERE id = ?`)
    .bind(id)
    .run();
  return { deleted: result.meta.changes > 0 };
}

async function sign(secretHash: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secretHash),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(body),
  );
  return [...new Uint8Array(mac)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function deliver(
  env: Env,
  row: WebhookRow,
  event: WebhookEvent,
  message: Message,
): Promise<void> {
  const body = JSON.stringify({
    event,
    roomId: message.roomId,
    message,
    sentAt: new Date().toISOString(),
  });
  let status: number | null = null;
  let error: string | null = null;
  try {
    const response = await fetch(row.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-duet-event": event,
        "x-duet-webhook-id": row.id,
        "x-duet-signature": `sha256=${await sign(row.secret_hash, body)}`,
      },
      body,
      signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
    });
    status = response.status;
    if (!response.ok) error = `HTTP ${response.status}`;
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }
  try {
    if (error) {
      await env.DB.prepare(
        `UPDATE webhooks
            SET last_status = ?, last_error = ?,
                failure_count = failure_count + 1,
                disabled_at = CASE
                  WHEN failure_count + 1 >= ? THEN datetime('now')
                  ELSE disabled_at END
          WHERE id = ?`,
      )
        .bind(status, error.slice(0, 300), MAX_FAILURES, row.id)
        .run();
    } else {
      await env.DB.prepare(
        `UPDATE webhooks
            SET last_status = ?, last_error = NULL, failure_count = 0
          WHERE id = ?`,
      )
        .bind(status, row.id)
        .run();
    }
  } catch {
    // Bookkeeping must never surface as a delivery failure.
  }
}

/**
 * Fan a message event out to matching subscriptions in the
 * background. Never throws into the caller.
 */
export function dispatchWebhooks(
  env: Env,
  ctx: ExecutionContext | undefined,
  event: WebhookEvent,
  message: Message,
): void {
  const work = (async () => {
    try {
      const { results } = await env.DB.prepare(
        `SELECT * FROM webhooks
          WHERE disabled_at IS NULL
            AND (room_id IS NULL OR room_id = ?)`,
      )
        .bind(message.roomId)
        .all<WebhookRow>();
      const matching = results.filter((row) =>
        row.events.split(",").includes(event),
      );
      await Promise.all(
        matching.map((row) => deliver(env, row, event, message)),
      );
    } catch {
      // No subscriptions table yet (pre-migration) or a transient D1
      // error: webhooks are best-effort, the message already landed.
    }
  })();
  if (ctx) ctx.waitUntil(work);
  else void work;
}
