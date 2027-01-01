import type { ParagraphMark, ScanReply } from "@charviz/shared";
import { shouldSkipParagraph } from "../lib/filter";
import { guessChapter, isOnScreen, keepPlaces, Lookout, readPage, unitContext } from "./extractor";
import type { TextUnit } from "./extractor";
import { MARK_ATTRIBUTE } from "./marks";
import { send } from "./messaging";

const DWELL_MS = 1200;
const VISIBLE_RATIO = 0.6;
const TICK_MS = 400;
/** Text inside frames and shadow roots changes without notice, so the page is also re-read. */
const REREAD_MS = 5000;
/** Re-reads a page that reports no change, for text that only a style sheet or the pointer reveals. */
const QUIET_REREAD_MS = 30_000;
/** What can reveal text that is already on the page, besides any change of an attribute. */
const REVEALING_EVENTS = [
  "click",
  "resize",
  "hashchange",
  "toggle",
  "transitionend",
  "animationend",
];
/** Time for a page that fades out and in to finish turning. */
const SETTLE_MS = 800;
/** Less story text than this means the chapter is probably drawn as images. */
const MIN_READABLE_CHARS = 200;
const READABLE_GRACE_MS = 4000;

interface QueuedPassage {
  unit: TextUnit;
  context: string;
}

/** Queues paragraphs the reader has dwelt on and submits them one at a time. */
export class AutoScanner {
  private readonly mark: (unit: TextUnit, mark: ParagraphMark) => void;
  private timer = 0;
  private mutations: MutationObserver | null = null;
  private units: TextUnit[] = [];
  private lookout: Lookout | null = null;
  private stale = true;
  private readAt = 0;
  private styles: MutationObserver | null = null;
  /** Whether text may have appeared that was not reported as new. */
  private unsure = true;
  private changedAt = 0;
  private readonly onRestyle = () => {
    this.unsure = true;
    this.changedAt = performance.now();
    this.styles?.disconnect();
  };
  private scrolled = true;
  private readonly onScroll = () => {
    this.scrolled = true;
  };
  private startedAt = 0;
  /** When each paragraph came into view. Keyed by text, as sites often rebuild their elements. */
  private readonly visibleSince = new Map<string, number>();
  private handled = new Set<string>();
  private queue: QueuedPassage[] = [];
  private generation = 0;
  private activeDrain: number | null = null;
  private scanned = 0;
  private skipped = 0;
  private readable = true;

  constructor(mark: (unit: TextUnit, mark: ParagraphMark) => void) {
    this.mark = mark;
  }

  start(): void {
    if (this.timer) return;
    this.handled = new Set();
    this.visibleSince.clear();
    this.scanned = 0;
    this.skipped = 0;
    this.readable = true;
    this.stale = true;
    this.startedAt = performance.now();
    this.mutations = new MutationObserver(() => {
      this.stale = true;
    });
    this.styles = new MutationObserver((changes) => {
      // Quill's own mark changes nothing else.
      if (changes.some((change) => change.attributeName !== MARK_ATTRIBUTE)) this.onRestyle();
    });
    for (const type of REVEALING_EVENTS) window.addEventListener(type, this.onRestyle, true);
    window.addEventListener("scroll", this.onScroll, true);
    // Style sheets and pictures. Their events do not reach the window.
    document.addEventListener("load", this.onRestyle, true);
    this.timer = window.setInterval(() => this.tick(), TICK_MS);
    this.report();
    this.tick();
  }

  /** Stops watching and drops everything that has not been sent yet. */
  stop(): void {
    this.generation += 1;
    clearInterval(this.timer);
    this.timer = 0;
    this.mutations?.disconnect();
    this.mutations = null;
    this.styles?.disconnect();
    this.styles = null;
    for (const type of REVEALING_EVENTS) window.removeEventListener(type, this.onRestyle, true);
    window.removeEventListener("scroll", this.onScroll, true);
    document.removeEventListener("load", this.onRestyle, true);
    this.visibleSince.clear();
    this.units = [];
    this.lookout = null;
    this.queue = [];
  }

  private tick(): void {
    if (document.hidden) {
      this.visibleSince.clear();
      return;
    }
    const now = performance.now();
    const sinceRead = now - this.readAt;
    // Some readers keep replacing their elements, which leaves the last reading pointing at nothing.
    // Removed text is reported before this runs, unless it was hidden or all of the page is new.
    const suspects = this.stale || this.unsure ? this.units : this.units.slice(0, 1);
    const detached = suspects.some((unit) => !unit.pieces[0]?.node.isConnected);
    const due =
      (this.unsure && sinceRead >= REREAD_MS && now - this.changedAt >= SETTLE_MS) ||
      sinceRead >= QUIET_REREAD_MS ||
      (this.stale && sinceRead >= TICK_MS * 2);
    if (due || detached || this.units.length === 0) this.read(now);
    this.lookout?.begin(now, this.scrolled);
    this.scrolled = false;
    this.units.forEach((unit, index) => {
      if (this.handled.has(unit.text)) return;
      if (!this.lookout?.mayShow(unit) || !isOnScreen(unit, VISIBLE_RATIO)) {
        this.visibleSince.delete(unit.text);
        return;
      }
      const since = this.visibleSince.get(unit.text);
      if (since === undefined) this.visibleSince.set(unit.text, now);
      else if (now - since >= DWELL_MS) this.accept(unit, index);
    });
  }

  private read(now: number): void {
    const { units, hasHiddenParts } = readPage();
    // A change of style can move text in ways its element does not show.
    if (!this.unsure && now - this.readAt < QUIET_REREAD_MS) keepPlaces(this.units, units);
    this.units = units;
    this.lookout = new Lookout(units);
    this.stale = false;
    this.readAt = now;
    // Observed again each time, as some sites replace the whole body to turn a page.
    this.mutations?.observe(document.body, { childList: true, subtree: true, characterData: true });
    this.styles?.observe(document.documentElement, { attributes: true, subtree: true });
    const enough = this.hasEnoughText();
    this.unsure = hasHiddenParts || !enough;
    this.checkReadable(enough, now);
  }

  private hasEnoughText(): boolean {
    let length = 0;
    return this.units.some((unit) => {
      if (!shouldSkipParagraph(unit.text).skip) length += unit.text.length;
      return length >= MIN_READABLE_CHARS;
    });
  }

  private checkReadable(enough: boolean, now: number): void {
    const readable = enough || now - this.startedAt < READABLE_GRACE_MS;
    if (readable === this.readable) return;
    this.readable = readable;
    this.report();
  }

  private accept(unit: TextUnit, index: number): void {
    this.visibleSince.delete(unit.text);
    this.handled.add(unit.text);
    if (shouldSkipParagraph(unit.text).skip) {
      this.scanned += 1;
      this.skipped += 1;
    } else {
      this.queue.push({ unit, context: unitContext(this.units, index) });
    }
    this.report();
    void this.drain();
  }

  private async drain(): Promise<void> {
    const gen = this.generation;
    if (this.activeDrain === gen) return;
    this.activeDrain = gen;
    try {
      for (let next = this.queue.shift(); next; next = this.queue.shift()) {
        if (gen !== this.generation) return;
        const { unit, context } = next;
        const reply = await send<ScanReply>({
          type: "AUTOSCAN_PARAGRAPH",
          passage: { text: unit.text, context, chapter: guessChapter(document) },
        });
        // A saved portrait is still marked, even if scanning stopped while it was being made.
        if (reply?.mark) this.mark(unit, reply.mark);
        if (gen !== this.generation) return;
        this.scanned += 1;
        if (!reply || reply.skipped) this.skipped += 1;
        if (!reply || reply.stop) {
          this.stop();
          return;
        }
        if (this.timer) this.report();
      }
    } finally {
      if (this.activeDrain === gen) this.activeDrain = null;
    }
  }

  private report(): void {
    void send({
      type: "SCAN_STATS",
      scanned: this.scanned,
      skipped: this.skipped,
      queued: this.queue.length,
      readable: this.readable,
    });
  }
}
