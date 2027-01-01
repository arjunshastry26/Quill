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

/** Strict, because the first path segment is usually the novel itself. */
const NUMBERED_CHAPTER = /^(?:chapters?|ch|episodes?|ep)[-_.]?\d+/i;
/** `my-novel-chapter-4` and `my-novel-volume-2-chapter-4-the-duel`. Captures `my-novel`. */
const CHAPTER_IN_SLUG =
  /^(.+?)(?:[-_.]vol(?:ume)?[-_.]?\d+)?[-_.](?:chapters?|ch|episodes?|ep)[-_.]?\d+/i;
/** Sites such as Wattpad start the address of every chapter with its own id. */
const PART_ID = /^\d{6,}-/;

/** Blogs put the date first: `/2024/05/my-novel-chapter-4`. Other dated pages keep their date. */
function withoutDate(segments: string[]): string[] {
  const [year = "", month = "", day = ""] = segments;
  if (!/^(?:19|20)\d\d$/.test(year) || !/^\d{1,2}$/.test(month)) return segments;
  const rest = segments.slice(/^\d{1,2}$/.test(day) ? 3 : 2);
  const post = rest[0] ?? "";
  return NUMBERED_CHAPTER.test(post) || CHAPTER_IN_SLUG.test(post) ? rest : segments;
}

/**
 * Identifies a novel by host and its first two path segments, up to the chapter. So
 * `/my-novel/chapter-4`, `/my-novel/chapter-5` and `/my-novel-chapter-6` belong to one novel.
 */
export function deriveNovelKey(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "unknown";
  }
  const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
  const novel: string[] = [];
  const segments = withoutDate(parsed.pathname.split("/").filter(Boolean));
  for (const [index, segment] of segments.slice(0, 2).entries()) {
    const isChapter =
      index === 0
        ? NUMBERED_CHAPTER.test(segment)
        : CHAPTER_SEGMENT.test(segment) || /^chapters?$/i.test(segment);
    if (isChapter) break;
    const slug = CHAPTER_IN_SLUG.exec(segment)?.[1];
    if (slug === undefined) {
      novel.push(segment);
      continue;
    }
    // In `/my-novel/98765-chapter-4` the number belongs to the chapter.
    if (!/^\d+$/.test(slug)) novel.push(slug.replace(PART_ID, ""));
    break;
  }
  return [host || "local", ...novel].join("/");
}

/** The key from before chapter numbers inside a name were recognised. Only for moving old bookmarks. */
export function oldNovelKey(url: string): string {
  if (!URL.canParse(url)) return "unknown";
  const { hostname, pathname } = new URL(url);
  const segments = pathname.split("/").filter(Boolean);
  const chapterIndex = segments.findIndex(
    (segment, index) =>
      index > 0 && (CHAPTER_SEGMENT.test(segment) || /^chapters?$/i.test(segment)),
  );
  const novel = segments.slice(0, chapterIndex === -1 ? 2 : Math.min(2, chapterIndex));
  return [hostname.toLowerCase().replace(/^www\./, "") || "local", ...novel].join("/");
}

/** The user's chosen key for this page, or the derived one. */
export function resolveNovelKey(url: string, overrides: Record<string, string>): string {
  const derived = deriveNovelKey(url);
  return (Object.hasOwn(overrides, derived) && overrides[derived]) || derived;
}
