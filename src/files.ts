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
      "파일 저장소(KV)가 아직 연결되지 않았어요. 관리자에게 알려주세요.",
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
      `'.${ext || "?"}' 파일은 올릴 수 없어요. 이미지(png/jpg/gif/webp), ` +
        "pdf, txt/md/csv/json, zip, mp3/wav/mp4, docx/xlsx/pptx만 가능해요. " +
        "(실행 파일·스크립트·html·svg는 보안상 막혀 있어요.)",
      415,
    );
  }
  if (file.size === 0) {
    throw new RoomError("빈 파일은 올릴 수 없어요.", 400);
  }
  if (file.size > MAX_FILE_BYTES) {
    throw new RoomError(
      `파일이 너무 커요. 최대 10MB까지 올릴 수 있어요. (지금 ${(file.size / 1024 / 1024).toFixed(1)}MB)`,
      413,
    );
  }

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
  if (!row) throw new RoomError("파일을 찾을 수 없어요.", 404);
  // Membership in the file's room is the ACL (404-style, no leak).
  await requireMembership(env, participant, row.room_id);
  const kv = requireFiles(env);

  const bytes = await kv.get(row.id, "arrayBuffer");
  if (!bytes) throw new RoomError("파일 내용을 찾을 수 없어요.", 404);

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
