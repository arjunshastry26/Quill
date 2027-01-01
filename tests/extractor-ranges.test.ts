import { afterEach, describe, expect, it, vi } from "vitest";
import { isOnScreen, withUnitRange } from "../apps/extension/src/content/extractor";
import type { TextUnit } from "../apps/extension/src/content/extractor";
import { markUnit } from "../apps/extension/src/content/marks";

interface Rect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

const rect = (left: number, top: number, right: number, bottom: number): Rect => ({
  left,
  top,
  right,
  bottom,
  width: right - left,
  height: bottom - top,
});

function createFakeRange(doc: FakeDocument) {
  const range = {
    startContainer: doc as unknown as Node,
    startOffset: 0,
    endContainer: doc as unknown as Node,
    endOffset: 0,
    collapsed: true,
    setStart(node: Node, offset: number) {
      this.startContainer = node;
      this.startOffset = offset;
      this.collapsed = this.startContainer === this.endContainer && this.startOffset === this.endOffset;
    },
    setEnd(node: Node, offset: number) {
      this.endContainer = node;
      this.endOffset = offset;
      this.collapsed = this.startContainer === this.endContainer && this.startOffset === this.endOffset;
    },
    collapse(toStart?: boolean) {
      if (toStart) {
        this.endContainer = this.startContainer;
        this.endOffset = this.startOffset;
      } else {
        this.startContainer = this.endContainer;
        this.startOffset = this.endOffset;
      }
      this.collapsed = true;
    },
    getClientRects() {
      const node = this.startContainer as unknown as FakeText;
      return node.rects ?? [];
    },
    toString() {
      const node = this.startContainer as unknown as FakeText;
      return (node.data ?? "").slice(this.startOffset, this.endOffset);
    },
  };
  return range;
}

type FakeRange = ReturnType<typeof createFakeRange>;

interface FakeDocument {
  body: Record<string, never>;
  documentElement: Record<string, never>;
  head: { append: (el: unknown) => void };
  defaultView: { getComputedStyle: (el: unknown) => { overflow: string } };
  createRange: () => FakeRange;
  getElementById: (id: string) => unknown;
  createElement: (tag: string) => { id: string; textContent: string };
}

interface FakeText {
  data: string;
  length: number;
  isConnected: boolean;
  ownerDocument: FakeDocument;
  rects: Rect[];
}

function makeFakeDoc() {
  const created: FakeRange[] = [];
  const doc: FakeDocument = {
    body: {},
    documentElement: {},
    head: { append: vi.fn() },
    defaultView: { getComputedStyle: () => ({ overflow: "visible" }) },
    createRange: vi.fn(() => {
      const r = createFakeRange(doc);
      created.push(r);
      return r;
    }),
    getElementById: () => null,
    createElement: () => ({ id: "", textContent: "" }),
  };
  return { doc, created };
}

function makeUnit(doc: FakeDocument, text: string, rects: Rect[], options?: {
  connected?: boolean;
  blockText?: string;
  start?: number;
  end?: number;
}): { unit: TextUnit; attrs: Map<string, string> } {
  const attrs = new Map<string, string>();
  const textNode: FakeText = {
    data: options?.blockText ?? text,
    length: (options?.blockText ?? text).length,
    isConnected: options?.connected ?? true,
    ownerDocument: doc,
    rects,
  };
  const block = {
    textContent: options?.blockText ?? text,
    ownerDocument: doc,
    parentNode: doc.body,
    assignedSlot: null,
    getRootNode: () => doc,
    setAttribute: (name: string, value: string) => attrs.set(name, value),
    getBoundingClientRect: () => rect(0, 0, 800, 600),
  };
  return {
    unit: {
      text,
      block: block as unknown as HTMLElement,
      pieces: [
        {
          node: textNode as unknown as Text,
          start: options?.start ?? 0,
          end: options?.end ?? text.length,
        },
      ],
      frames: [],
      inContainer: true,
    },
    attrs,
  };
}

describe("live DOM Range reuse", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("reuses a single Range per document across many isOnScreen calls", () => {
    vi.stubGlobal("window", { innerWidth: 1024, innerHeight: 768 });
    const { doc, created } = makeFakeDoc();
    const visible = makeUnit(doc, "First visible paragraph.", [rect(10, 100, 500, 140)]).unit;
    const offscreen = makeUnit(doc, "Offscreen paragraph.", [rect(10, 2000, 500, 2040)]).unit;

    for (let tick = 0; tick < 5; tick += 1) {
      for (let i = 0; i < 50; i += 1) {
        expect(isOnScreen(visible, 0.6)).toBe(true);
        expect(isOnScreen(offscreen, 0.6)).toBe(false);
      }
    }

    expect(created).toHaveLength(1);
    const probe = created[0]!;
    expect(probe.collapsed).toBe(true);
    expect(probe.startContainer).toBe(doc);
    expect(probe.startOffset).toBe(0);
  });

  it("parks the probe Range even when the reader callback throws", () => {
    const { doc, created } = makeFakeDoc();
    const { unit } = makeUnit(doc, "Boom paragraph.", [rect(0, 0, 100, 20)]);

    expect(() =>
      withUnitRange(unit, () => {
        throw new Error("boom");
      }),
    ).toThrow("boom");

    expect(created).toHaveLength(1);
    expect(created[0]!.collapsed).toBe(true);
    expect(created[0]!.startContainer).toBe(doc);
    expect(created[0]!.startOffset).toBe(0);
  });

  it("returns false for disconnected or shortened text nodes without creating Ranges", () => {
    vi.stubGlobal("window", { innerWidth: 1024, innerHeight: 768 });
    const { doc, created } = makeFakeDoc();
    const detached = makeUnit(doc, "Gone.", [rect(0, 0, 100, 20)], { connected: false }).unit;
    const shortened = makeUnit(doc, "Longer text", [rect(0, 0, 100, 20)], {
      blockText: "Hi",
      start: 0,
      end: 10,
    }).unit;

    expect(isOnScreen(detached, 0.6)).toBe(false);
    expect(isOnScreen(shortened, 0.6)).toBe(false);
    expect(created).toHaveLength(0);
  });

  it("uses the shared probe for whole-block marks and only allocates a Range for partial-block marks", () => {
    const { doc, created } = makeFakeDoc();
    const highlights = new Map<string, unknown>();
    vi.stubGlobal("document", doc);
    vi.stubGlobal("CSS", { highlights: { set: (k: string, v: unknown) => highlights.set(k, v) } });
    vi.stubGlobal(
      "Highlight",
      class MockHighlight {
        ranges: Range[];
        constructor(...ranges: Range[]) {
          this.ranges = ranges;
        }
      },
    );

    const mark = { text: "Hello world.", characterId: "char-1", name: "Alice" };

    // Whole-block mark: reuses probe Range, sets attribute, adds no Highlight.
    const whole = makeUnit(doc, "Hello world.", [rect(0, 0, 100, 20)]);
    markUnit(whole.unit, mark);
    expect(whole.attrs.get("data-charviz-id")).toBe("char-1");
    expect(created).toHaveLength(1);
    expect(created[0]!.startContainer).toBe(doc);
    expect(highlights.size).toBe(0);

    // Partial-block mark: allocates a dedicated persistent Range for CSS.highlights.
    const partial = makeUnit(doc, "Hello world.", [rect(0, 0, 100, 20)], {
      blockText: "Before. Hello world. After.",
      start: 8,
      end: 20,
    });
    markUnit(partial.unit, mark);
    expect(partial.attrs.size).toBe(0);
    expect(created).toHaveLength(2);
    expect(highlights.has("charviz-mark")).toBe(true);
    expect(created[1]!.toString()).toBe("Hello world.");
    // The shared probe stays parked at document start.
    expect(created[0]!.startContainer).toBe(doc);
    expect(created[0]!.collapsed).toBe(true);
  });
});
