import { MAX_CONTEXT_CHARS } from "@charviz/shared";
import { normalizeText } from "../lib/filter";

const CONTAINERS = "article, main, .chapter-content, .entry-content";
const EXCLUDED = "nav, header, footer, aside";
const BLOCKS = "p, li, blockquote, h1, h2, h3, h4";

/** Never story text. Pruned with everything inside it. */
const IGNORED = `${EXCLUDED}, h1, h2, h3, h4, h5, h6, script, style, noscript, template, svg, canvas, button, select, textarea, input, form, a, [contenteditable="true"], #comments, .comments, .comment-list, #disqus_thread, charviz-pill`;
/** A paragraph longer than this is cut at the next sentence end. */
const LONG_PARAGRAPH = 1500;
const SENTENCE_END = /[.!?…]["”'’)]*\s*$/;
/** How often every paragraph is looked for, even if nothing near the window has moved. */
const SWEEP_MS = 2000;

interface TextPiece {
  node: Text;
  start: number;
  end: number;
}

/** One paragraph as the reader sees it, whatever tags the site builds it from. */
export interface TextUnit {
  text: string;
  /** The nearest block-level element. Several paragraphs can share one. */
  block: HTMLElement;
  pieces: TextPiece[];
  /** Same-origin frames that contain the text, innermost first. */
  frames: HTMLIFrameElement[];
  inContainer: boolean;
  /** Where the text was when it was last measured. */
  place?: Place;
}

class UnitBuilder {
  readonly units: TextUnit[] = [];
  hasHiddenParts = false;
  private pieces: TextPiece[] = [];
  private raw = "";
  private block: HTMLElement | null = null;
  private frames: HTMLIFrameElement[] = [];
  private breaks = 0;

  add(node: Text, block: HTMLElement, frames: HTMLIFrameElement[]): void {
    if (block !== this.block) {
      this.flush();
      this.block = block;
      this.frames = frames;
    }
    const { data } = node;
    if (data.trim()) {
      // One line break after a full sentence starts a paragraph; mid-sentence it is a wrapped line.
      if (this.breaks >= 2 || (this.breaks === 1 && SENTENCE_END.test(this.raw))) this.flush();
      this.breaks = 0;
    }
    let start = 0;
    for (const match of data.matchAll(/[.!?…]["”'’)]*\s+/g)) {
      const end = match.index + match[0].length;
      if (this.raw.length + end - start < LONG_PARAGRAPH) continue;
      this.push(node, start, end);
      this.flush();
      start = end;
    }
    this.push(node, start, data.length);
  }

  lineBreak(): void {
    this.breaks += 1;
    this.raw += " ";
  }

  flush(): void {
    const text = normalizeText(this.raw);
    if (text && this.block) {
      this.units.push({
        text,
        block: this.block,
        pieces: this.pieces,
        frames: this.frames,
        inContainer: this.block.closest(CONTAINERS) !== null,
      });
    }
    this.pieces = [];
    this.raw = "";
    this.breaks = 0;
  }

  private push(node: Text, start: number, end: number): void {
    if (end <= start) return;
    this.pieces.push({ node, start, end });
    this.raw += node.data.slice(start, end);
  }
}

function shadowRootOf(element: HTMLElement): ShadowRoot | null {
  if (element.shadowRoot) return element.shadowRoot;
  // Closed roots are only looked up on custom elements, which are the ones that use them.
  return element.localName.includes("-") ? chrome.dom.openOrClosedShadowRoot(element) : null;
}

function frameBody(frame: HTMLIFrameElement): HTMLElement | null {
  try {
    return frame.contentDocument?.body ?? null;
  } catch {
    return null;
  }
}

function collect(
  root: HTMLElement | ShadowRoot,
  frames: HTMLIFrameElement[],
  builder: UnitBuilder,
): void {
  const view = root.ownerDocument.defaultView;
  if (!view) return;
  const blocks = new Map<Node, HTMLElement>();
  const hidden = new Set<Node>();
  const host = root.nodeType === Node.ELEMENT_NODE ? root : (root as ShadowRoot).host;
  blocks.set(root, host as HTMLElement);

  const walker = root.ownerDocument.createTreeWalker(
    root,
    NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
    (node) => {
      if (node.nodeType === Node.TEXT_NODE) return NodeFilter.FILTER_ACCEPT;
      const element = node as HTMLElement;
      if (element.matches(IGNORED)) return NodeFilter.FILTER_REJECT;
      const { display, visibility } = view.getComputedStyle(element);
      if (display === "none") return NodeFilter.FILTER_REJECT;
      if (visibility !== "visible") hidden.add(element);
      const inline = display.startsWith("inline") || /^(contents|ruby)/.test(display);
      const parent = element.parentNode && blocks.get(element.parentNode);
      blocks.set(element, inline && parent ? parent : element);
      return NodeFilter.FILTER_ACCEPT;
    },
  );
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.nodeType === Node.TEXT_NODE) {
      const block = node.parentNode && blocks.get(node.parentNode);
      if (block && !hidden.has(node.parentNode as Node)) builder.add(node as Text, block, frames);
      continue;
    }
    const element = node as HTMLElement;
    if (element.localName === "br") {
      builder.lineBreak();
      continue;
    }
    const frame =
      element.localName === "iframe" ? (element as HTMLIFrameElement) : null;
    const inner = frame ? frameBody(frame) : shadowRootOf(element);
    if (!inner) continue;
    // Trackers add frames of a single pixel, which cannot show text.
    if (!frame || Math.min(frame.clientWidth, frame.clientHeight) > 1) builder.hasHiddenParts = true;
    builder.flush();
    collect(inner, frame ? [frame, ...frames] : frames, builder);
    builder.flush();
  }
}

interface PageReading {
  /** Story paragraphs on the page, in document order. */
  units: TextUnit[];
  /** Whether the page has frames or shadow roots, whose changes it does not report. */
  hasHiddenParts: boolean;
}

/** Reads the page itself rather than a selection, so it works where a site blocks selecting or copying. */
export function readPage(): PageReading {
  const builder = new UnitBuilder();
  collect(document.body, [], builder);
  builder.flush();
  const { units, hasHiddenParts } = builder;
  const length = (some: TextUnit[]) => some.reduce((sum, unit) => sum + unit.text.length, 0);
  const contained = units.filter((unit) => unit.inContainer);
  // Trust `article` or `main` only when most of the text is really in there.
  return { units: length(contained) * 2 >= length(units) ? contained : units, hasHiddenParts };
}

export function findUnits(): TextUnit[] {
  return readPage().units;
}

export function rangeOf(unit: TextUnit): Range | null {
  const first = unit.pieces[0];
  const last = unit.pieces[unit.pieces.length - 1];
  if (!first?.node.isConnected || !last?.node.isConnected) return null;
  // The page may have shortened its text since it was read.
  if (first.start > first.node.length || last.end > last.node.length) return null;
  const range = first.node.ownerDocument.createRange();
  range.setStart(first.node, first.start);
  range.setEnd(last.node, last.end);
  return range;
}

const probes = new WeakMap<Document, Range>();

/**
 * Reuses one Range per document for transient reads. Chrome updates every live
 * Range on each DOM removal, so creating one per paragraph slows down the page.
 */
export function withUnitRange<T>(unit: TextUnit, read: (range: Range) => T): T | undefined {
  const first = unit.pieces[0];
  const last = unit.pieces[unit.pieces.length - 1];
  if (!first?.node.isConnected || !last?.node.isConnected) return undefined;
  // The page may have shortened its text since it was read.
  if (first.start > first.node.length || last.end > last.node.length) return undefined;
  const doc = first.node.ownerDocument;
  let range = probes.get(doc);
  if (!range) {
    range = doc.createRange();
    probes.set(doc, range);
  }
  range.setStart(first.node, first.start);
  range.setEnd(last.node, last.end);
  try {
    return read(range);
  } finally {
    // Park the probe at the document start so it does not retain detached text nodes.
    range.setStart(doc, 0);
    range.collapse(true);
  }
}

interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

function intersect(a: Box, b: Box): Box {
  return {
    left: Math.max(a.left, b.left),
    top: Math.max(a.top, b.top),
    right: Math.min(a.right, b.right),
    bottom: Math.min(a.bottom, b.bottom),
  };
}

function area(box: Box): number {
  return Math.max(0, box.right - box.left) * Math.max(0, box.bottom - box.top);
}

/** The part of the unit's own frame that is on screen, in that frame's coordinates. */
function visibleBox(unit: TextUnit): Box {
  let box: Box = { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight };
  for (const frame of [...unit.frames].reverse()) {
    const { left, top } = frame.getBoundingClientRect();
    const x = left + frame.clientLeft;
    const y = top + frame.clientTop;
    box = intersect(
      { left: box.left - x, top: box.top - y, right: box.right - x, bottom: box.bottom - y },
      { left: 0, top: 0, right: frame.clientWidth, bottom: frame.clientHeight },
    );
  }
  return box;
}

/** Limits a box to the scrolling and page-turning containers around an element. */
function clipToScrollers(box: Box, element: Element): Box {
  const { body, documentElement, defaultView } = element.ownerDocument;
  let clipped = box;
  for (let node: Element | null = element; node && node !== body && node !== documentElement; ) {
    if (defaultView?.getComputedStyle(node).overflow !== "visible") {
      clipped = intersect(clipped, node.getBoundingClientRect());
    }
    const parent: Node | null = node.assignedSlot ?? node.parentNode;
    node = parent && "host" in parent ? (parent as ShadowRoot).host : (parent as Element | null);
  }
  return clipped;
}

/** True when at least `ratio` of the text, or of the window's height, is showing. */
export function isOnScreen(unit: TextUnit, ratio: number): boolean {
  const rects = withUnitRange(unit, (range) => Array.from(range.getClientRects()));
  if (!rects) return false;
  const total = rects.reduce((sum, rect) => sum + area(rect), 0);
  let box = visibleBox(unit);
  if (total === 0 || !rects.some((rect) => area(intersect(rect, box)) > 0)) return false;
  box = clipToScrollers(box, unit.block);
  const shown = rects.map((rect) => intersect(rect, box)).filter((rect) => area(rect) > 0);
  if (shown.reduce((sum, rect) => sum + area(rect), 0) >= total * ratio) return true;
  const top = Math.min(...shown.map((rect) => rect.top));
  const bottom = Math.max(...shown.map((rect) => rect.bottom));
  return bottom - top >= window.innerHeight * ratio;
}

interface Place {
  /** The text, relative to the element it starts in. */
  text: Box;
  /** What the element looked like then. While that is the same, the text has not moved inside it. */
  shape: number[];
  /** Whether the text was well outside the window at the last look. */
  away: boolean;
}

/** Equal to the pixel, as positions far down a page are rounded. */
const same = (a: number[], b: number[]) => a.every((value, i) => Math.abs(value - (b[i] ?? NaN)) < 1);

const touches = (a: Box, b: Box) =>
  a.right >= b.left && a.left <= b.right && a.bottom >= b.top && a.top <= b.bottom;

const moved = (box: Box, x: number, y: number): Box => ({
  left: box.left + x,
  top: box.top + y,
  right: box.right + x,
  bottom: box.bottom + y,
});

/** Carries what is known about paragraphs over to a new reading of the same page. */
export function keepPlaces(before: TextUnit[], after: TextUnit[]): void {
  const known = new Map(before.map((unit) => [unit.text, unit]));
  for (const unit of after) {
    const old = known.get(unit.text);
    const was = old?.pieces[0];
    const now = unit.pieces[0];
    if (was && was.node === now?.node && was.start === now.start) unit.place = old?.place;
  }
}

const elementOf = (unit: TextUnit): Element => unit.pieces[0]?.node.parentElement ?? unit.block;
const sides = (box: Box) => [box.left, box.top, box.right, box.bottom];

/**
 * Tells which paragraphs are worth measuring. Measuring text is slow, and every paragraph would
 * need it several times a second. Its place in its element is remembered instead, so that only
 * the element has to be found again.
 */
export class Lookout {
  /** The last paragraph of each element that holds several. It moves if any before it does. */
  private readonly last = new Map<Element, TextUnit>();
  /** Where those are at this look, relative to their element. */
  private readonly lastAt = new Map<Element, number[]>();
  /** What was in or near the window at the last look, and where. */
  private near: { unit: TextUnit; state: number[] }[] = [];
  private still = false;
  private sweptAt = 0;
  /** The element asked about last. Paragraphs that share one mostly follow each other. */
  private element: Element | null = null;
  private box: Box = { left: 0, top: 0, right: 0, bottom: 0 };
  /** Its size, and where its last paragraph is if it holds several. */
  private shape: number[] = [];
  private frames: HTMLIFrameElement[] | null = null;
  /** The window with half a screen around it. */
  private view: Box = this.box;
  private pageHeight = 0;

  constructor(units: TextUnit[]) {
    const met = new Set<Element>();
    for (const unit of units) {
      const element = elementOf(unit);
      if (met.has(element)) this.last.set(element, unit);
      met.add(element);
    }
  }

  /** Starts a look at the page. If nothing near the window has moved, the rest is left alone. */
  begin(now: number, scrolled: boolean): void {
    const before = this.near;
    this.near = [];
    this.element = null;
    this.frames = null;
    this.lastAt.clear();
    this.still =
      !scrolled &&
      before.length > 0 &&
      now - this.sweptAt < SWEEP_MS &&
      before.every(({ unit, state }) => same(this.stateOf(unit), state));
    if (!this.still) this.sweptAt = now;
  }

  /** False when the text cannot be on screen. Any doubt counts as true. */
  mayShow(unit: TextUnit): boolean {
    if (this.still && unit.place?.away) return false;
    this.turnTo(unit);
    if (!unit.place || !same(unit.place.shape, this.shape)) unit.place = this.measure(unit);
    const { place } = unit;
    if (place) {
      const shared = this.last.has(elementOf(unit));
      const text = moved(place.text, this.box.left, this.box.top);
      place.away = !touches(text, this.view) && (shared || !touches(this.box, this.view));
      if (place.away) return false;
    }
    this.near.push({ unit, state: this.stateOf(unit) });
    return true;
  }

  private turnTo(unit: TextUnit): void {
    const element = elementOf(unit);
    if (element !== this.element) {
      const { left, top, width, height } = element.getBoundingClientRect();
      this.element = element;
      this.box = { left, top, right: left + width, bottom: top + height };
      this.shape = [width, height, ...this.lastIn(element)];
    }
    if (unit.frames !== this.frames) {
      this.frames = unit.frames;
      const { left, top, right, bottom } = visibleBox(unit);
      const around = window.innerHeight / 2;
      this.view = {
        left: left - around,
        top: top - around,
        right: right + around,
        bottom: bottom + around,
      };
      this.pageHeight = unit.block.ownerDocument.documentElement.scrollHeight;
    }
  }

  /** Text can move inside an element that keeps its size, as when it scrolls or a picture loads. */
  private lastIn(element: Element): number[] {
    const last = this.last.get(element);
    let at = this.lastAt.get(element);
    if (last && !at) {
      const box = this.boxOf(last);
      at = box ? sides(box) : [NaN];
      this.lastAt.set(element, at);
    }
    return at ?? [];
  }

  /** Where the text is, relative to the element asked about last. */
  private boxOf(unit: TextUnit): Box | undefined {
    const rect = withUnitRange(unit, (range) => range.getBoundingClientRect());
    return rect && moved(rect, -this.box.left, -this.box.top);
  }

  private measure(unit: TextUnit): Place | undefined {
    // An element without a box, as with `display: contents`, does not tell where its text is.
    if (same(this.shape.slice(0, 2), [0, 0])) return undefined;
    const text = this.boxOf(unit);
    return text && { text, shape: this.shape, away: false };
  }

  private stateOf(unit: TextUnit): number[] {
    this.turnTo(unit);
    // Without a place there is no telling whether it has moved.
    if (!unit.place) return [NaN];
    // The height tells when something between this text and the rest opens or closes.
    return [...[this.box, this.view].flatMap(sides), this.pageHeight, ...this.shape];
  }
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
  return joinContext(before, after);
}

/** Context for one of the paragraphs found by `findUnits`. */
export function unitContext(units: TextUnit[], index: number): string {
  const texts = (from: number, to: number) => units.slice(from, to).map((unit) => unit.text);
  return joinContext(texts(Math.max(0, index - 2), index), texts(index + 1, index + 3));
}

function joinContext(before: string[], after: string[]): string {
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
