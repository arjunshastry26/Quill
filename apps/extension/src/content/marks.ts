import type { ParagraphMark } from "@charviz/shared";
import { rangeOf, withUnitRange } from "./extractor";
import type { TextUnit } from "./extractor";

export const MARK_ATTRIBUTE = "data-charviz-id";
const HIGHLIGHT = "charviz-mark";
const STYLE_ID = "charviz-marks";

/** Marks on paragraphs that share their element with other text. */
const ranges = new Map<string, { range: Range; characterId: string }>();

function addStyles(): void {
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement("style");
  style.id = STYLE_ID;
  // Neither style takes any space, so marking never shifts the text.
  style.textContent = `
    [${MARK_ATTRIBUTE}] { box-shadow: -10px 0 0 -7px #e7b35a; cursor: pointer; }
    ::highlight(${HIGHLIGHT}) { text-decoration: underline 2px #e7b35a; }`;
  document.head.append(style);
}

/** Marks a paragraph so that clicking it opens the character. */
export function markUnit(unit: TextUnit, mark: ParagraphMark): void {
  // Frames and shadow roots do not receive this document's styles or clicks.
  if (unit.block.getRootNode() !== document) return;
  const ownsBlock = withUnitRange(
    unit,
    (range) => range.toString().trim() === (unit.block.textContent ?? "").trim(),
  );
  if (ownsBlock === undefined) return;
  addStyles();
  if (ownsBlock) {
    unit.block.setAttribute(MARK_ATTRIBUTE, mark.characterId);
    return;
  }
  const range = rangeOf(unit);
  if (!range) return;
  ranges.set(unit.text, { range, characterId: mark.characterId });
  CSS.highlights.set(HIGHLIGHT, new Highlight(...Array.from(ranges.values(), (entry) => entry.range)));
}

/** The character marked at the position of a click, if any. */
export function characterAt(event: MouseEvent): string | null {
  const marked = (event.target as Element).closest(`[${MARK_ATTRIBUTE}]`);
  if (marked) return marked.getAttribute(MARK_ATTRIBUTE);
  const { clientX: x, clientY: y } = event;
  // Compared by position, because some sites lay a transparent cover over the text.
  for (const { range, characterId } of ranges.values()) {
    const hit = Array.from(range.getClientRects()).some(
      (rect) => x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom,
    );
    if (hit) return characterId;
  }
  return null;
}
