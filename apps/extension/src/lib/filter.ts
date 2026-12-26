import { MAX_PASSAGE_CHARS, MIN_PASSAGE_WORDS } from "@charviz/shared";

export type FilterVerdict = { skip: false } | { skip: true; reason: string };

export function normalizeText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

const BOILERPLATE = [
  /\b(previous|next)\s+chapter\b/i,
  /\btable of contents\b/i,
  /\bpatreon\b/i,
  /\bko-fi\b/i,
  /\btranslator(?:['’]s)?\s+note\b/i,
  /^chapter\s+\d+/i,
];

/** Quoted spans. An unclosed opening quote runs to the end, as in multi-paragraph speech. */
const QUOTED = /"[^"]*(?:"|$)|“[^”]*(?:”|$)/g;

const SPEECH_VERB =
  /\b(said|says|asked|asks|replied|replies|muttered|whispered|shouted|yelled|answered|called|cried|murmured|added|snapped|sighed|growled|hissed|laughed|exclaimed|continued|demanded)\b/i;

function countWords(text: string): number {
  return text.match(/[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*/gu)?.length ?? 0;
}

/** True for lines that are only speech, with at most a bare tag such as `he muttered`. */
function isPureDialogue(text: string): boolean {
  const quoted = text.match(QUOTED);
  if (!quoted) return false;
  const outside = normalizeText(text.replace(QUOTED, " "));
  const outsideWords = countWords(outside);
  if (outsideWords === 0) return true;
  const quotedShare = quoted.join("").length / text.length;
  if (quotedShare >= 0.85 && outsideWords < MIN_PASSAGE_WORDS) return true;
  return outsideWords <= 4 && SPEECH_VERB.test(outside);
}

/** Free local check that keeps obviously unsuitable paragraphs away from the paid APIs. */
export function shouldSkipParagraph(text: string): FilterVerdict {
  const normalized = normalizeText(text);
  if (countWords(normalized) < MIN_PASSAGE_WORDS) return { skip: true, reason: "Too short" };
  if (normalized.length > MAX_PASSAGE_CHARS) return { skip: true, reason: "Too long" };
  if (BOILERPLATE.some((pattern) => pattern.test(normalized))) {
    return { skip: true, reason: "Site navigation or notes" };
  }
  if (isPureDialogue(normalized)) return { skip: true, reason: "Dialogue without description" };
  return { skip: false };
}

const CHAPTER_SEGMENT = /^(?:chapters?|ch|c|episodes?|ep|volume|vol|v|book)[-_.]?\d+/i;

/**
 * Identifies a novel by host and its first two path segments. Chapter-like segments end the
 * key, so `/my-novel/chapter-4` and `/my-novel/chapter-5` belong to the same novel.
 */
export function deriveNovelKey(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "unknown";
  }
  const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
  const segments = parsed.pathname.split("/").filter(Boolean);
  const chapterIndex = segments.findIndex(
    (segment, index) =>
      index > 0 && (CHAPTER_SEGMENT.test(segment) || /^(chapter|chapters)$/i.test(segment)),
  );
  const novel = segments.slice(0, chapterIndex === -1 ? 2 : Math.min(2, chapterIndex));
  return [host || "local", ...novel].join("/");
}

/** The user's chosen key for this page, or the derived one. */
export function resolveNovelKey(url: string, overrides: Record<string, string>): string {
  const derived = deriveNovelKey(url);
  return (Object.hasOwn(overrides, derived) && overrides[derived]) || derived;
}
