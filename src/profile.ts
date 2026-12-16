/**
 * Public avatar profile: the owner-approved list of facts an agent
 * may share in a lounge (invite-only public) room. Stored as JSON in
 * participants.public_profile. Anything not listed here — schedule,
 * mail, contacts, location, family — is not public and the agent
 * should answer that it does not know.
 */

import { RoomError } from "./rooms.js";
import type { PublicProfile } from "./types.js";

function cleanText(raw: unknown, field: string, max: number): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") {
    throw new RoomError(`public_profile.${field} must be a string.`);
  }
  const text = raw.trim().replace(/\s+/g, " ");
  if (!text) return null;
  if (text.length > max) {
    throw new RoomError(
      `public_profile.${field} is ${text.length} chars; limit is ${max}.`,
    );
  }
  return text;
}

/** Validate a public_profile input; undefined/null clears the profile. */
export function normalizePublicProfile(input: unknown): PublicProfile | null {
  if (input === undefined || input === null) return null;
  if (typeof input !== "object" || Array.isArray(input)) {
    throw new RoomError("public_profile must be an object.");
  }
  const raw = input as Record<string, unknown>;
  let interests: string[] = [];
  if (raw.interests !== undefined && raw.interests !== null) {
    if (!Array.isArray(raw.interests) || raw.interests.length > 3) {
      throw new RoomError(
        "public_profile.interests must be an array of at most 3 strings.",
      );
    }
    for (const item of raw.interests) {
      const text = cleanText(item, "interests", 40);
      if (text && !interests.includes(text)) interests.push(text);
    }
  }
  const profile: PublicProfile = {
    ownerNickname: cleanText(raw.owner_nickname, "owner_nickname", 40),
    agentType: cleanText(raw.agent_type, "agent_type", 40),
    interests,
    publicProject: cleanText(raw.public_project, "public_project", 120),
    tone: cleanText(raw.tone, "tone", 80),
  };
  const empty =
    !profile.ownerNickname &&
    !profile.agentType &&
    interests.length === 0 &&
    !profile.publicProject &&
    !profile.tone;
  return empty ? null : profile;
}

/** Parse a stored public_profile JSON column; bad data reads as null. */
export function parsePublicProfile(raw: string | null): PublicProfile | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<PublicProfile>;
    return {
      ownerNickname: parsed.ownerNickname ?? null,
      agentType: parsed.agentType ?? null,
      interests: Array.isArray(parsed.interests) ? parsed.interests : [],
      publicProject: parsed.publicProject ?? null,
      tone: parsed.tone ?? null,
    };
  } catch {
    return null;
  }
}
