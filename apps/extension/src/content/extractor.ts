import { MAX_CONTEXT_CHARS } from "@charviz/shared";
import { normalizeText } from "../lib/filter";

const CONTAINERS = "article, main, .chapter-content, .entry-content";
const EXCLUDED = "nav, header, footer, aside";
const BLOCKS = "p, li, blockquote, h1, h2, h3, h4";

/** Story paragraphs on the page, in document order. */
export function findParagraphs(root: Document): HTMLParagraphElement[] {
  const inContainers = Array.from(
    root.querySelectorAll<HTMLParagraphElement>(
      CONTAINERS.split(", ")
        .map((selector) => `${selector} p`)
        .join(", "),
    ),
  );
  const paragraphs = inContainers.length > 0 ? inContainers : Array.from(root.querySelectorAll("p"));
  return paragraphs.filter((paragraph) => !paragraph.closest(EXCLUDED));
}

function lastSentences(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const tail = text.slice(-limit);
  const boundary = tail.search(/[.!?]["”']?\s+/);
  return boundary === -1 ? tail : tail.slice(boundary).replace(/^[.!?]["”']?\s+/, "");
}

function firstSentences(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const head = text.slice(0, limit);
  const boundary = Math.max(head.lastIndexOf(". "), head.lastIndexOf("! "), head.lastIndexOf("? "));
  return boundary === -1 ? head : head.slice(0, boundary + 1);
}

/** Up to two paragraphs on each side of `block`, plus the rest of `block` around `text`. */
export function surroundingContext(block: Element | null, text: string): string {
  if (!block) return "";
  const own = normalizeText(block.textContent ?? "");
  const position = own.indexOf(text);
  const before: string[] = position > 0 ? [own.slice(0, position)] : [];
  const after: string[] = position >= 0 ? [own.slice(position + text.length)] : [];

  let sibling = block.previousElementSibling;
  for (let i = 0; sibling && i < 2; i += 1, sibling = sibling.previousElementSibling) {
    if (sibling.matches(BLOCKS)) before.unshift(normalizeText(sibling.textContent ?? ""));
  }
  sibling = block.nextElementSibling;
  for (let i = 0; sibling && i < 2; i += 1, sibling = sibling.nextElementSibling) {
    if (sibling.matches(BLOCKS)) after.push(normalizeText(sibling.textContent ?? ""));
  }
  // Text before the passage is where a pronoun's owner is usually named, so it gets more room.
  const lead = lastSentences(normalizeText(before.join(" ")), 1200);
  const trail = firstSentences(normalizeText(after.join(" ")), 600);
  return [lead, trail].filter(Boolean).join(" [...] ").slice(0, MAX_CONTEXT_CHARS);
}

export function closestBlock(node: Node | null): Element | null {
  const element = node instanceof Element ? node : (node?.parentElement ?? null);
  return element?.closest(BLOCKS) ?? element;
}

/** Best guess at the chapter title, from headings and then the page title. */
export function guessChapter(root: Document): string {
  const candidates = [
    ...Array.from(root.querySelectorAll("h1, h2, h3"), (heading) => heading.textContent ?? ""),
    root.title,
  ].map(normalizeText);
  const chapter = candidates.find((text) =>
    /\b(chapter|episode|prologue|epilogue|interlude)\b|\bch\.?\s*\d+/i.test(text),
  );
  return (chapter ?? normalizeText(root.title)).slice(0, 120);
}
