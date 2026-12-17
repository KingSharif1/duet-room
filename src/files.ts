/**
 * File attachments: bytes in Workers KV (binding FILES), metadata rows
 * in D1 (attachments table). Upload first, then reference the returned
 * id as attachment_ids when sending a message.
 *
 * Safety model: extension allowlist with a canonical content type per
 * extension (the client-supplied type is never trusted). Executables,
 * scripts, HTML, and SVG are rejected outright — SVG can carry script,
 * and user HTML is never served inline. Downloads require auth and
 * room membership; tokens never appear in file URLs.
 */

import { requireMembership, RoomError } from "./rooms.js";
import type { Attachment, Env, Participant } from "./types.js";

export const MAX_FILE_BYTES = 10 * 1024 * 1024; // 10MB
export const MAX_ATTACHMENTS_PER_MESSAGE = 4;

/** Daily upload caps per participant (env-overridable, see types.ts). */
export const DEFAULT_UPLOAD_DAILY_LIMIT_COUNT = 100;
export const DEFAULT_UPLOAD_DAILY_LIMIT_BYTES = 200 * 1024 * 1024;
/** Hours an unattached upload survives before cleanup (env-overridable). */
export const DEFAULT_UNATTACHED_TTL_HOURS = 24;

function positiveInt(raw: string | undefined, fallback: number): number {
  const value = Number(raw);
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

export function uploadLimits(env: Env): { count: number; bytes: number } {
  return {
    count: positiveInt(
      env.UPLOAD_DAILY_LIMIT_COUNT,
      DEFAULT_UPLOAD_DAILY_LIMIT_COUNT,
    ),
    bytes: positiveInt(
      env.UPLOAD_DAILY_LIMIT_BYTES,
      DEFAULT_UPLOAD_DAILY_LIMIT_BYTES,
    ),
  };
}

export function unattachedTtlHours(env: Env): number {
  return positiveInt(
    env.UNATTACHED_FILE_TTL_HOURS,
    DEFAULT_UNATTACHED_TTL_HOURS,
  );
}

/** Allowed extension -> canonical content type served back. */
const ALLOWED_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  pdf: "application/pdf",
  txt: "text/plain; charset=utf-8",
  md: "text/markdown; charset=utf-8",
  csv: "text/csv; charset=utf-8",
  json: "application/json",
  zip: "application/zip",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  mp4: "video/mp4",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

/** Types safe to show inline in the browser; everything else downloads. */
const INLINE_PREFIXES = ["image/", "application/pdf", "text/"];

export function isInlineType(contentType: string): boolean {
  return INLINE_PREFIXES.some((prefix) => contentType.startsWith(prefix));
}

function extensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

/** Strip path separators/control chars, cap length, keep the extension. */
export function sanitizeFilename(raw: string): string {
  const base = raw.split(/[\\/]/).pop() ?? "";
  const cleaned = base
    .replace(/[\u0000-\u001f\u007f"]/g, "")
    .trim()
    .replace(/^\.+/, "");
  const name = cleaned || "file";
  if (name.length <= 120) return name;
  const ext = extensionOf(name);
  const stem = name.slice(0, 120 - (ext ? ext.length + 1 : 0));
  return ext ? `${stem}.${ext}` : stem;
}

function requireFiles(env: Env): KVNamespace {
  if (!env.FILES) {
    throw new RoomError(
      "File storage (KV) isn't connected yet. Please tell the admin.",
      503,
    );
  }
  return env.FILES;
}

interface AttachmentRow {
  id: string;
  room_id: string;
  uploader_id: string;
  message_id: number | null;
  name: string;
  content_type: string;
  size: number;
  created_at: string;
}

export function attachmentFromRow(row: {
  id: string;
  name: string;
  content_type: string;
  size: number;
}): Attachment {
  return {
    id: row.id,
    name: row.name,
    contentType: row.content_type,
    size: row.size,
    url: `/api/files/${row.id}`,
  };
}

/**
 * Store one uploaded file (multipart field "file") for a room member.
 * The file is unattached until a message references its id.
 */
export async function uploadFile(
  env: Env,
  participant: Participant,
  roomId: string,
  file: File,
): Promise<Attachment> {
  await requireMembership(env, participant, roomId);
  const kv = requireFiles(env);

  const name = sanitizeFilename(file.name || "file");
  const ext = extensionOf(name);
  const contentType = ALLOWED_TYPES[ext];
  if (!contentType) {
    throw new RoomError(
      `'.${ext || "?"}'  files can't be uploaded. Only images (png/jpg/gif/webp), ` +
        "pdf, txt/md/csv/json, zip, mp3/wav/mp4, docx/xlsx/pptx are allowed. " +
        "(Executables, scripts, html and svg are blocked for security.)",
      415,
    );
  }
  if (file.size === 0) {
    throw new RoomError("Empty files can't be uploaded.", 400);
  }
  if (file.size > MAX_FILE_BYTES) {
    throw new RoomError(
      `File is too large. Max upload is 10MB. (currently ${(file.size / 1024 / 1024).toFixed(1)}MB)`,
      413,
    );
  }

  // Daily quota (UTC day): bounds KV growth from a runaway client.
  // Counts every upload today, attached or not.
  const limits = uploadLimits(env);
  const usage = await env.DB.prepare(
    `SELECT COUNT(*) AS upload_count,
            COALESCE(SUM(size), 0) AS upload_bytes
       FROM attachments
      WHERE uploader_id = ?
        AND created_at >= datetime('now', 'start of day')`,
  )
    .bind(participant.id)
    .first<{ upload_count: number; upload_bytes: number }>();
  if (
    (usage?.upload_count ?? 0) >= limits.count ||
    (usage?.upload_bytes ?? 0) + file.size > limits.bytes
  ) {
    throw new RoomError(
      `You've hit today's upload limit. (max per day: ${limits.count} files, ` +
        `${Math.round(limits.bytes / 1024 / 1024)}MB) Please upload again tomorrow.`,
      429,
    );
  }

  // Opportunistic cleanup of expired unattached uploads, so orphans
  // do not accumulate even without the scheduled trigger. Best-effort:
  // a cleanup failure never blocks the upload itself.
  await cleanupUnattachedFiles(env).catch(() => {});

  const id = crypto.randomUUID();
  const bytes = await file.arrayBuffer();
  const createdAt = new Date().toISOString();
  await kv.put(id, bytes, {
    metadata: {
      name,
      contentType,
      size: file.size,
      uploader: participant.id,
      roomId,
      createdAt,
    },
  });
  await env.DB.prepare(
    `INSERT INTO attachments (id, room_id, uploader_id, message_id, name, content_type, size)
     VALUES (?, ?, ?, NULL, ?, ?, ?)`,
  )
    .bind(id, roomId, participant.id, name, contentType, file.size)
    .run();

  return { id, name, contentType, size: file.size, url: `/api/files/${id}` };
}

/**
 * Serve a file's bytes to a member of the file's room. Auth is the
 * caller's bearer token (checked before this runs); the URL itself
 * carries no secret.
 */
export async function downloadFile(
  env: Env,
  participant: Participant,
  fileId: string,
): Promise<Response> {
  const row = await env.DB.prepare(
    `SELECT id, room_id, uploader_id, message_id, name, content_type, size, created_at
       FROM attachments WHERE id = ?`,
  )
    .bind(fileId)
    .first<AttachmentRow>();
  if (!row) throw new RoomError("File not found.", 404);
  // Membership in the file's room is the ACL (404-style, no leak).
  await requireMembership(env, participant, row.room_id);
  const kv = requireFiles(env);

  const bytes = await kv.get(row.id, "arrayBuffer");
  if (!bytes) throw new RoomError("File contents not found.", 404);

  const disposition = isInlineType(row.content_type) ? "inline" : "attachment";
  const encodedName = encodeURIComponent(row.name);
  return new Response(bytes, {
    headers: {
      "content-type": row.content_type,
      "content-length": String(row.size),
      "content-disposition":
        `${disposition}; filename*=UTF-8''${encodedName}`,
      "cache-control": "private, max-age=3600",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
    },
  });
}

/**
 * Delete unattached uploads older than the TTL (default 24h): files
 * that were uploaded but never sent with a message. Removes both the
 * KV bytes and the metadata row. Attached files are never touched.
 * Runs opportunistically on upload, from the hourly scheduled
 * trigger, and via the admin cleanup endpoint. Returns how many
 * files were removed (one bounded batch per call).
 */
export async function cleanupUnattachedFiles(
  env: Env,
  batchLimit = 50,
): Promise<{ deleted: number }> {
  const kv = env.FILES;
  if (!kv) return { deleted: 0 };
  const ttl = unattachedTtlHours(env);
  const { results } = await env.DB.prepare(
    `SELECT id FROM attachments
      WHERE message_id IS NULL
        AND created_at < datetime('now', ?)
      ORDER BY created_at ASC
      LIMIT ?`,
  )
    .bind(`-${ttl} hours`, batchLimit)
    .all<{ id: string }>();

  let deleted = 0;
  for (const row of results) {
    // Re-check unattached at delete time: a send may have claimed the
    // file between the SELECT and now.
    const removed = await env.DB.prepare(
      `DELETE FROM attachments WHERE id = ? AND message_id IS NULL`,
    )
      .bind(row.id)
      .run();
    if (removed.meta.changes === 1) {
      await kv.delete(row.id).catch(() => {});
      deleted++;
    }
  }
  return { deleted };
}
