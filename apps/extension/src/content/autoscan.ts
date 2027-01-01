import type { ParagraphMark, ScanReply } from "@charviz/shared";
import { shouldSkipParagraph } from "../lib/filter";
import { findUnits, guessChapter, isOnScreen, unitContext } from "./extractor";
import type { TextUnit } from "./extractor";
import { send } from "./messaging";

const DWELL_MS = 1200;
const VISIBLE_RATIO = 0.6;
const TICK_MS = 400;
/** Text inside frames and shadow roots changes without notice, so the page is also re-read. */
const REREAD_MS = 5000;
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
  private stale = true;
  private readAt = 0;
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
    this.mutations.observe(document.body, { childList: true, subtree: true, characterData: true });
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
    this.visibleSince.clear();
    this.units = [];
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
    const detached = this.units.some((unit) => !unit.pieces[0]?.node.isConnected);
    const due = sinceRead >= REREAD_MS || (this.stale && sinceRead >= TICK_MS * 2);
    if (due || detached || this.units.length === 0) {
      this.units = findUnits();
      this.stale = false;
      this.readAt = now;
      this.checkReadable(now);
    }
    this.units.forEach((unit, index) => {
      if (this.handled.has(unit.text)) return;
      if (!isOnScreen(unit, VISIBLE_RATIO)) {
        this.visibleSince.delete(unit.text);
        return;
      }
      const since = this.visibleSince.get(unit.text);
      if (since === undefined) this.visibleSince.set(unit.text, now);
      else if (now - since >= DWELL_MS) this.accept(unit, index);
    });
  }

  private checkReadable(now: number): void {
    const length = this.units
      .filter((unit) => !shouldSkipParagraph(unit.text).skip)
      .reduce((sum, unit) => sum + unit.text.length, 0);
    const readable = length >= MIN_READABLE_CHARS || now - this.startedAt < READABLE_GRACE_MS;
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
