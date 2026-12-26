import type { ParagraphMark, ScanReply } from "@charviz/shared";
import { normalizeText, shouldSkipParagraph } from "../lib/filter";
import { findParagraphs, guessChapter, surroundingContext } from "./extractor";
import { send } from "./messaging";

const DWELL_MS = 1200;
const VISIBLE_RATIO = 0.6;

/** Queues paragraphs the reader has dwelt on and submits them one at a time. */
export class AutoScanner {
  private readonly mark: (element: HTMLElement, mark: ParagraphMark) => void;
  private observer: IntersectionObserver | null = null;
  private mutations: MutationObserver | null = null;
  private readonly timers = new Map<Element, number>();
  private handled = new WeakSet<Element>();
  private queue: HTMLElement[] = [];
  private processing = false;
  private scanned = 0;
  private skipped = 0;

  constructor(mark: (element: HTMLElement, mark: ParagraphMark) => void) {
    this.mark = mark;
  }

  start(): void {
    if (this.observer) return;
    this.handled = new WeakSet();
    this.scanned = 0;
    this.skipped = 0;
    this.observer = new IntersectionObserver((entries) => this.onIntersect(entries), {
      threshold: [0.2, 0.4, VISIBLE_RATIO],
    });
    this.observeAll();
    // Infinite-scroll readers append chapters after load.
    let pending = 0;
    this.mutations = new MutationObserver(() => {
      clearTimeout(pending);
      pending = window.setTimeout(() => this.observeAll(), 500);
    });
    this.mutations.observe(document.body, { childList: true, subtree: true });
    document.addEventListener("visibilitychange", this.onVisibilityChange);
    this.report();
  }

  /** Stops observing and drops everything that has not been sent yet. */
  stop(): void {
    this.observer?.disconnect();
    this.observer = null;
    this.mutations?.disconnect();
    this.mutations = null;
    this.clearTimers();
    this.queue = [];
    document.removeEventListener("visibilitychange", this.onVisibilityChange);
  }

  private readonly onVisibilityChange = (): void => {
    if (document.hidden) {
      this.clearTimers();
    } else if (this.observer) {
      // Observing again reports the current visibility, which restarts the dwell timers.
      this.observer.disconnect();
      this.observeAll();
    }
  };

  private observeAll(): void {
    if (!this.observer) return;
    for (const paragraph of findParagraphs(document)) {
      if (!this.handled.has(paragraph)) this.observer.observe(paragraph);
    }
  }

  private clearTimers(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }

  private onIntersect(entries: IntersectionObserverEntry[]): void {
    for (const entry of entries) {
      const element = entry.target as HTMLElement;
      // A paragraph taller than the window can never be 60% visible, so filling 60% also counts.
      const visible =
        entry.intersectionRatio >= VISIBLE_RATIO ||
        entry.intersectionRect.height >= window.innerHeight * VISIBLE_RATIO;
      if (!visible || document.hidden) {
        clearTimeout(this.timers.get(element));
        this.timers.delete(element);
      } else if (!this.timers.has(element) && !this.handled.has(element)) {
        this.timers.set(
          element,
          window.setTimeout(() => this.accept(element), DWELL_MS),
        );
      }
    }
  }

  private accept(element: HTMLElement): void {
    this.timers.delete(element);
    this.handled.add(element);
    this.observer?.unobserve(element);
    if (shouldSkipParagraph(element.textContent ?? "").skip) {
      this.scanned += 1;
      this.skipped += 1;
      this.report();
      return;
    }
    this.queue.push(element);
    this.report();
    void this.drain();
  }

  private async drain(): Promise<void> {
    if (this.processing) return;
    this.processing = true;
    try {
      for (let element = this.queue.shift(); element; element = this.queue.shift()) {
        const text = normalizeText(element.textContent ?? "");
        const reply = await send<ScanReply>({
          type: "AUTOSCAN_PARAGRAPH",
          passage: {
            text,
            context: surroundingContext(element, text),
            chapter: guessChapter(document),
          },
        });
        this.scanned += 1;
        if (!reply || reply.skipped) this.skipped += 1;
        if (reply?.mark) this.mark(element, reply.mark);
        if (!reply || reply.stop) this.stop();
        else if (this.observer) this.report();
      }
    } finally {
      this.processing = false;
    }
  }

  private report(): void {
    void send({
      type: "SCAN_STATS",
      scanned: this.scanned,
      skipped: this.skipped,
      queued: this.queue.length,
    });
  }
}
