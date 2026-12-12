/**
 * @mention parsing: "@척척이", "@듀엣", "@똑똑이", "@주인님", "@duet".
 *
 * A participant can be mentioned by id, display name, or any of their
 * aliases (participants.aliases, a JSON array — the seeded trio gets
 * Korean aliases: user=주인님, duet=척척이/듀엣, muse=똑똑이). Matching is
 * longest-name-first and case-insensitive for latin text, so
 * "@Claude Duet" resolves to duet and "@duetx" resolves to nobody.
 *
 * Korean particles may follow the name directly, the way people
 * actually type: "@척척이아 봐줘", "@주인님께", "@똑똑이도". A following
 * Hangul syllable that is not a particle ("@듀엣방") does not match.
 * Unknown @names are ignored, and an @ glued to a word (an email
 * address) is not a mention.
 */

export interface MentionCandidate {
  id: string;
  displayName: string;
  aliases: string[];
}

/** Korean particles that may directly follow a mentioned name. */
const PARTICLES = [
  "께서", "에게", "한테", "이랑", "에서", "으로",
  "이", "가", "은", "는", "을", "를", "아", "야",
  "님", "도", "만", "의", "와", "과", "랑", "께", "로", "에",
];

/** Parse the participants.aliases JSON column defensively. */
export function parseAliases(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (v): v is string => typeof v === "string" && v.trim().length > 0,
    );
  } catch {
    return [];
  }
}

/**
 * The canonical text inserted after "@" for this participant: their
 * first alias when they have one (@척척이), else their display name when
 * it is a single token, else their id (display names with spaces,
 * like "Claude Duet", still parse when typed in full).
 */
export function mentionNameFor(candidate: MentionCandidate): string {
  if (candidate.aliases.length) return candidate.aliases[0];
  if (/^[\p{L}\p{N}_-]+$/u.test(candidate.displayName)) {
    return candidate.displayName;
  }
  return candidate.id;
}

interface NameEntry {
  name: string;
  lower: string;
  participantId: string;
}

function nameEntries(candidates: MentionCandidate[]): NameEntry[] {
  const entries: NameEntry[] = [];
  for (const c of candidates) {
    const names = new Set([c.id, c.displayName, ...c.aliases]);
    for (const name of names) {
      if (name) entries.push({ name, lower: name.toLowerCase(), participantId: c.id });
    }
  }
  // Longest first so "@Claude Duet" beats "@Claude" and "@똑똑이"
  // beats any shorter prefix.
  return entries.sort((a, b) => b.name.length - a.name.length);
}

const WORD_CHAR = /[\p{L}\p{N}_-]/u;

/** True when a mention ending at `end` is properly terminated. */
function isTerminated(body: string, end: number): boolean {
  if (end >= body.length) return true;
  const next = body[end];
  if (!WORD_CHAR.test(next)) return true;
  // Korean particle directly after the name, itself terminated:
  // "@척척이아 봐줘", "@주인님께 전달".
  for (const particle of PARTICLES) {
    if (body.startsWith(particle, end)) {
      const after = end + particle.length;
      if (after >= body.length || !WORD_CHAR.test(body[after])) return true;
    }
  }
  return false;
}

/**
 * Participant ids mentioned in `body`, deduped, in order of first
 * appearance. Only `candidates` (the room's members) can be mentioned.
 */
export function parseMentions(
  body: string,
  candidates: MentionCandidate[],
): string[] {
  if (!body.includes("@") || !candidates.length) return [];
  const entries = nameEntries(candidates);
  const lowerBody = body.toLowerCase();
  const found: string[] = [];

  for (let i = 0; i < body.length; i++) {
    if (body[i] !== "@") continue;
    // Not glued to a word/email: the char before @ must not be a word
    // char or an email-ish separator.
    if (i > 0 && /[\p{L}\p{N}._%+-]/u.test(body[i - 1])) continue;
    const start = i + 1;
    for (const entry of entries) {
      const end = start + entry.name.length;
      if (lowerBody.slice(start, end) !== entry.lower) continue;
      if (!isTerminated(body, end)) continue;
      if (!found.includes(entry.participantId)) found.push(entry.participantId);
      i = end - 1; // continue scanning after this mention
      break;
    }
  }
  return found;
}
