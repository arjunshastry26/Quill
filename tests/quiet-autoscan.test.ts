import type { ContentMessage } from "@charviz/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AutoScanner } from "../apps/extension/src/content/autoscan";
import type { TextUnit } from "../apps/extension/src/content/extractor";

/** A page that is only as real as Auto-Scan needs it to be: text with a height, in elements. */
const page = vi.hoisted(() => ({
  units: [] as unknown[],
  hasHiddenParts: false,
  reads: 0,
}));
vi.mock("../apps/extension/src/content/extractor", async (original) => {
  const read = () => {
    page.reads += 1;
    // Every reading makes new objects, as the real one does.
    return page.units.map((unit) => ({ ...(unit as object) }));
  };
  return {
    ...(await original<object>()),
    guessChapter: () => "",
    findUnits: read,
    readPage: () => ({ units: read(), hasHiddenParts: page.hasHiddenParts }),
  };
});

const TICK = 400;
const HEIGHT = 150;
const WINDOW = { innerWidth: 1000, innerHeight: 900 };

interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
}
const rectOf = ({ left, top, width, height }: Rect) => ({
  ...{ left, top, width, height },
  right: left + width,
  bottom: top + height,
});

let scrollY: number;
/** Times text was measured, and times an element was asked where it is. */
let measured: number;
let asked: number;
let accepted: string[];
let readable: boolean[];
let observers: Set<FakeObserver>;
let listeners: Map<string, Set<() => void>>;

class FakeObserver {
  kinds: string[] = [];
  constructor(readonly notify: (records: { attributeName?: string }[]) => void) {}
  observe(_node: unknown, options: object): void {
    this.kinds.push(...Object.keys(options));
    observers.add(this);
  }
  disconnect(): void {
    this.kinds = [];
    observers.delete(this);
  }
}

const change = (kind: "childList" | "attributes", attributeName = "class") => {
  for (const observer of [...observers]) {
    if (observer.kinds.includes(kind)) observer.notify([{ attributeName }]);
  }
};
const happens = (type: string) => {
  for (const listener of listeners.get(type) ?? []) listener();
};
const addEventListener = (type: string, listener: () => void) =>
  listeners.set(type, (listeners.get(type) ?? new Set()).add(listener));
const removeEventListener = (type: string, listener: () => void) =>
  listeners.get(type)?.delete(listener);

const doc = {
  addEventListener,
  removeEventListener,
  body: {},
  documentElement: { scrollHeight: 0 },
  hidden: false,
  defaultView: { getComputedStyle: () => ({ overflow: "visible" }) },
  createRange: () => {
    let node: { rect?: () => Rect } = {};
    const rect = () => {
      measured += 1;
      return rectOf(node.rect?.() ?? { left: 0, top: 0, width: 0, height: 0 });
    };
    return {
      setStart: (start: object) => (node = start),
      setEnd: () => undefined,
      collapse: () => undefined,
      getClientRects: () => [rect()],
      getBoundingClientRect: rect,
    };
  },
};

/** An element at a place on the page. */
function element(rect: () => Rect, more: object = {}) {
  return {
    ownerDocument: doc,
    parentNode: doc.body,
    ...{ scrollLeft: 0, scrollTop: 0, scrollWidth: 0, scrollHeight: 0 },
    ...more,
    getBoundingClientRect: () => {
      asked += 1;
      const { left, top, width, height } = rect();
      return rectOf({ left, top: top - scrollY, width, height });
    },
  };
}

function paragraph(name: string, rect: () => Rect, parent: object = element(rect)): TextUnit {
  const text = `${name} had long silver hair and wore a grey travelling cloak over a patched green tunic.`;
  const node = {
    ownerDocument: doc,
    isConnected: true,
    length: text.length,
    parentElement: parent,
    rect: () => ({ ...rect(), top: rect().top - scrollY }),
  };
  const unit = { text, block: parent, pieces: [{ node, start: 0, end: text.length }], frames: [], inContainer: true };
  return unit as unknown as TextUnit;
}

const column = (top: number, height = HEIGHT): Rect => ({ left: 100, top, width: 600, height });
const chapter = (count: number) =>
  Array.from({ length: count }, (_, i) => paragraph(`P${i}`, () => column(i * HEIGHT)));
const names = () => accepted.map((text) => text.split(" ")[0]);

/** Runs one tick and tells what it cost. */
async function tick(): Promise<{ measured: number; asked: number }> {
  measured = 0;
  asked = 0;
  await vi.advanceTimersByTimeAsync(TICK);
  return { measured, asked };
}
const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);

let scanner: AutoScanner;

beforeEach(() => {
  page.units = [];
  page.hasHiddenParts = false;
  page.reads = 0;
  scrollY = 0;
  measured = 0;
  asked = 0;
  accepted = [];
  readable = [];
  observers = new Set();
  listeners = new Map();
  doc.hidden = false;
  vi.useFakeTimers();
  vi.stubGlobal("window", {
    ...WINDOW,
    setInterval: globalThis.setInterval,
    addEventListener,
    removeEventListener,
  });
  vi.stubGlobal("document", doc);
  vi.stubGlobal("MutationObserver", FakeObserver);
  vi.stubGlobal("chrome", {
    runtime: {
      id: "charviz",
      sendMessage: async (message: ContentMessage) => {
        if (message.type === "AUTOSCAN_PARAGRAPH") accepted.push(message.passage.text);
        if (message.type === "SCAN_STATS") readable.push(message.readable);
        return { ok: true, value: { skipped: true, stop: false } };
      },
    },
  });
  doc.documentElement.scrollHeight = 0;
  scanner = new AutoScanner(() => undefined);
});
afterEach(() => {
  scanner.stop();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("measures only the paragraphs around the window", async () => {
  page.units = chapter(1000);
  scanner.start();
  await wait(2_400);
  expect(names()).toEqual(["P0", "P1", "P2", "P3", "P4", "P5"]);

  // At rest, most looks leave the far paragraphs alone altogether.
  const costs = [await tick(), await tick(), await tick(), await tick(), await tick(), await tick()];
  expect(Math.max(...costs.map((cost) => cost.measured))).toBeLessThanOrEqual(5);
  expect(costs.filter((cost) => cost.asked > 20).length).toBeLessThanOrEqual(2);

  // While scrolling every element is asked where it is, and still only the near text is measured.
  for (let step = 0; step < 10; step += 1) {
    scrollY += 240;
    expect((await tick()).measured).toBeLessThanOrEqual(14);
  }
});

it("measures only the near paragraphs of an element that holds them all", async () => {
  const story = element(() => column(0, 1000 * HEIGHT), { scrollHeight: 1000 * HEIGHT });
  page.units = Array.from({ length: 1000 }, (_, i) =>
    paragraph(`P${i}`, () => column(i * HEIGHT), story),
  );
  scanner.start();
  await wait(2_400);
  expect(names()).toEqual(["P0", "P1", "P2", "P3", "P4", "P5"]);
  for (let step = 0; step < 10; step += 1) {
    scrollY += 240;
    expect((await tick()).measured).toBeLessThanOrEqual(14);
  }
});

it("remembers where the text is when the page is read again", async () => {
  page.units = chapter(1000);
  scanner.start();
  await wait(2_400);
  page.reads = 0;
  change("childList");
  expect((await tick()).measured).toBeLessThanOrEqual(5);
  expect(page.reads).toBe(1);
});

it.each(["scrolls", "grows"])("sees text that moves because the element around it %s", async (cause) => {
  let scrolled = 0;
  let height = HEIGHT;
  const story = {
    ...element(() => column(0, cause === "grows" ? 100 * height : 900)),
    get scrollTop() {
      return scrolled;
    },
    scrollHeight: 100 * HEIGHT,
  };
  page.units = Array.from({ length: 100 }, (_, i) =>
    paragraph(`P${i}`, () => column(i * height - scrolled, height), story),
  );
  scanner.start();
  await wait(2_400);
  expect(names()).toEqual(["P0", "P1", "P2", "P3", "P4", "P5"]);
  accepted = [];
  if (cause === "scrolls") scrolled = 40 * HEIGHT;
  else {
    // Narrower lines make every paragraph longer, as when the window is made smaller.
    height = 450;
    scrollY = 40 * 450;
  }
  await wait(4 * TICK);
  expect(names()).toEqual(
    cause === "scrolls" ? ["P40", "P41", "P42", "P43", "P44", "P45"] : ["P40", "P41"],
  );
});

it("sees a jump to the end at the next look, without being told of it", async () => {
  page.units = chapter(1000);
  scanner.start();
  await wait(2_400);
  accepted = [];
  scrollY = 994 * HEIGHT;
  await wait(4 * TICK);
  expect(names()).toEqual(["P994", "P995", "P996", "P997", "P998", "P999"]);
});

it("sees text that comes into view because something above it closes", async () => {
  let gap = 5_000;
  page.units = [
    paragraph("First", () => column(0)),
    ...Array.from({ length: 50 }, (_, i) => paragraph(`P${i}`, () => column(HEIGHT * (i + 1) + gap))),
  ];
  doc.documentElement.scrollHeight = 12_650;
  scanner.start();
  await tick();
  gap = 0;
  doc.documentElement.scrollHeight = 7_650;
  await wait(4 * TICK);
  expect(names()).toEqual(["First", "P0", "P1", "P2", "P3", "P4"]);
});

it("keeps reading order when text and paragraphs alternate within one element", async () => {
  const story = element(() => column(0, 6 * HEIGHT));
  page.units = Array.from({ length: 6 }, (_, i) => {
    const rect = () => column(i * HEIGHT);
    return i % 2 ? paragraph(`Child${i}`, rect) : paragraph(`Loose${i}`, rect, story);
  });
  scanner.start();
  await wait(4 * TICK);
  expect(names()).toEqual(["Loose0", "Child1", "Loose2", "Child3", "Loose4", "Child5"]);
});

it("finds text that is not where its element is", async () => {
  const flat = (i: number) => element(() => column(i * HEIGHT, 0));
  const boxless = element(() => ({ left: 0, top: scrollY, width: 0, height: 0 }));
  const farAway = element(() => column(-50_000), { scrollHeight: 90_000 });
  const parents = [flat(20), boxless, farAway];
  page.units = [
    ...chapter(20),
    ...parents.map((parent, i) => paragraph(`Odd${i}`, () => column((20 + i) * HEIGHT), parent)),
  ];
  scanner.start();
  await wait(2_400);
  accepted = [];
  scrollY = 20 * HEIGHT;
  await wait(4 * TICK);
  expect(names()).toEqual(["Odd0", "Odd1", "Odd2"]);
});

it("looks again within 5 seconds when a style moved text in an element that stays the same", async () => {
  // A box of a fixed height, whose text runs far below it when the reader picks a larger font.
  let line = 20;
  const box = {
    ...element(() => column(0, 600)),
    get scrollHeight() {
      return 100 * line;
    },
  };
  page.units = Array.from({ length: 100 }, (_, i) =>
    paragraph(`P${i}`, () => column(i * line, line), box),
  );
  scanner.start();
  await wait(400);
  scrollY = 1_200;
  await wait(800);
  accepted = [];
  line = 60;
  change("attributes");
  await wait(5_000 + 4 * TICK);
  expect(names()).toContain("P25");
});

it("re-reads a page that does not change every 30 seconds, and a changing one as before", async () => {
  page.units = chapter(100);
  scanner.start();
  await wait(1_200);
  page.reads = 0;
  await wait(27_600);
  expect(page.reads).toBe(0);
  await wait(2_000);
  expect(page.reads).toBe(1);

  await wait(6_000);
  page.reads = 0;
  change("childList");
  await tick();
  expect(page.reads).toBe(1);

  // Text inside frames and shadow roots changes without notice.
  page.hasHiddenParts = true;
  change("childList");
  await wait(1_200);
  page.reads = 0;
  await wait(10_400);
  expect(page.reads).toBe(2);
});

it("reads again at once when text was replaced where the page does not report it", async () => {
  page.units = chapter(20);
  page.hasHiddenParts = true;
  scanner.start();
  await wait(1_200);
  page.reads = 0;
  const replaced = page.units[7] as { pieces: { node: { isConnected: boolean } }[] };
  for (const piece of replaced.pieces) piece.node.isConnected = false;
  page.units = chapter(20);
  await tick();
  expect(page.reads).toBe(1);
});

it.each(["class", "data-page", "click", "resize", "load", "animationend"])("looks for text that a %s revealed within 5 seconds", async (cause) => {
  page.units = chapter(3);
  scanner.start();
  await wait(1_200);
  page.units = [...page.units, paragraph("Spoiler", () => column(3 * HEIGHT))];
  if (cause === "class" || cause === "data-page") change("attributes", cause);
  else happens(cause);
  await wait(5_200);
  expect(names()).toContain("Spoiler");
});

it("does not read the page again for its own marks", async () => {
  page.units = chapter(3);
  scanner.start();
  await wait(1_200);
  page.reads = 0;
  change("attributes", "data-charviz-id");
  await wait(6_000);
  expect(page.reads).toBe(0);
});

it("waits for a page that fades out and in before reading it", async () => {
  page.units = chapter(3);
  scanner.start();
  await wait(6_000);
  change("attributes", "class");
  await wait(600);
  // Only now is the next page there.
  page.units = [paragraph("Next", () => column(0))];
  await wait(3 * TICK + 1_200);
  expect(names()).toContain("Next");
});

it("sees every stop between far apart paragraphs while a note stays on screen", async () => {
  // Mostly above the window, so it never counts as read.
  const note = paragraph("Note", () => column(scrollY - 120));
  const far = Array.from({ length: 8 }, (_, i) => paragraph(`P${i}`, () => column((i + 1) * 3_000)));
  page.units = [note, ...far];
  scanner.start();
  await wait(2_400);
  const goTo = async (top: number, ticks: number) => {
    scrollY = top;
    happens("scroll");
    await wait(ticks * TICK);
  };
  for (let stop = 1; stop <= 8; stop += 1) {
    // First an empty stretch, where only the note is near.
    await goTo(stop * 3_000 - 1_800, 1 + (stop % 4));
    await goTo(stop * 3_000 - 300, 4);
  }
  expect(names()).toEqual(far.map((_, i) => `P${i}`));
});

it("sees text that a picture pushed down inside an element that keeps its size", async () => {
  // Loose text in a column that is as tall as the longer column beside it.
  let picture = 0;
  const story = element(() => column(0, 40_000), { scrollHeight: 40_000 });
  page.units = Array.from({ length: 100 }, (_, i) =>
    paragraph(`P${i}`, () => column(i * HEIGHT + (i ? picture : 0)), story),
  );
  scanner.start();
  await wait(800);
  picture = 3_000;
  scrollY = 3_000 + 40 * HEIGHT;
  await wait(2_000 + 4 * TICK);
  expect(names()).toEqual(expect.arrayContaining(["P40", "P41", "P42", "P43", "P44", "P45"]));
});

it("sees text that scrolls up inside a box taller than the window", async () => {
  let scrolled = 0;
  const box = {
    ...element(() => column(0, 3_000)),
    get scrollTop() {
      return scrolled;
    },
    scrollHeight: 100 * HEIGHT,
  };
  page.units = Array.from({ length: 100 }, (_, i) => paragraph(`P${i}`, () => column(i * HEIGHT - scrolled), box));
  scanner.start();
  await wait(2_400);
  accepted = [];
  scrolled = 14 * HEIGHT;
  await wait(2_000 + 4 * TICK);
  expect(names()).toEqual(expect.arrayContaining(["P14", "P15", "P16", "P17", "P18", "P19"]));
});

it("says that a chapter has no readable text, and takes it back when the text arrives", async () => {
  page.units = chapter(1);
  scanner.start();
  await wait(4_800);
  expect(readable.at(-1)).toBe(true);
  await wait(800);
  expect(readable.at(-1)).toBe(false);

  page.units = chapter(20);
  await wait(5_200);
  expect(readable.at(-1)).toBe(true);

  page.units = [];
  change("childList");
  await wait(1_200);
  expect(readable.at(-1)).toBe(false);
});

it("leaves nothing behind when it stops, and starts again from scratch", async () => {
  page.units = chapter(10);
  for (let round = 0; round < 2; round += 1) {
    accepted = [];
    scanner.start();
    await wait(2_400);
    expect(names()).toEqual(["P0", "P1", "P2", "P3", "P4", "P5"]);
    expect(observers.size).toBeGreaterThan(0);

    scanner.stop();
    expect(observers.size).toBe(0);
    expect([...listeners.values()].every((some) => some.size === 0)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  }
});
