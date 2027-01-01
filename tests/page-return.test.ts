import { afterEach, beforeEach, expect, it, vi } from "vitest";

const scanner = vi.hoisted(() => ({ calls: [] as string[] }));
vi.mock("../apps/extension/src/content/autoscan", () => ({
  AutoScanner: class {
    start = () => scanner.calls.push("start");
    stop = () => scanner.calls.push("stop");
  },
}));
vi.mock("../apps/extension/src/content/extractor", () => ({
  findUnits: () => [{ text: "Words." }],
}));
const marked = vi.hoisted(() => [] as string[]);
vi.mock("../apps/extension/src/content/marks", () => ({
  characterAt: () => null,
  markUnit: (_: unknown, mark: { characterId: string }) => marked.push(mark.characterId),
}));
vi.mock("../apps/extension/src/content/pill", () => ({
  mountPill: () => () => undefined,
  readSelection: () => null,
}));

let page: EventTarget;
/** What the background answers: whether this tab is scanning, and the marks on this page. */
let reply: { autoScan: boolean; marks: unknown[] };
let asked: number;

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
async function happens(type: string, persisted: boolean): Promise<void> {
  page.dispatchEvent(Object.assign(new Event(type), { persisted }));
  await settle();
}

beforeEach(async () => {
  vi.resetModules();
  scanner.calls = [];
  marked.length = 0;
  asked = 0;
  page = new EventTarget();
  reply = { autoScan: true, marks: [] };
  vi.stubGlobal("window", page);
  vi.stubGlobal("document", new EventTarget());
  vi.stubGlobal("location", { href: "https://novel.test/tale/chapter-1" });
  vi.stubGlobal("charvizInstance", undefined);
  vi.stubGlobal("chrome", {
    storage: { local: { get: async () => ({}) } },
    runtime: {
      id: "charviz",
      sendMessage: async () => {
        asked += 1;
        return { ok: true, value: reply };
      },
      onMessage: { addListener: () => undefined },
    },
  });
  await import("../apps/extension/src/content/index");
  await settle();
  // Chrome sends this after every ordinary load too.
  await happens("pageshow", false);
});
afterEach(() => vi.unstubAllGlobals());

it("asks once when a page loads", () => {
  expect(asked).toBe(1);
  expect(scanner.calls).toEqual(["start"]);
});

it("scans again after the Back button", async () => {
  await happens("pagehide", true);
  await happens("pageshow", true);
  expect(scanner.calls).toEqual(["start", "stop", "start"]);
});

it("stays off when Auto-Scan was switched off on the other page", async () => {
  await happens("pagehide", true);
  reply = { autoScan: false, marks: [] };
  await happens("pageshow", true);
  expect(scanner.calls).toEqual(["start", "stop"]);
});

it("marks what was bookmarked while the reader was away", async () => {
  await happens("pagehide", true);
  reply = { autoScan: false, marks: [{ text: "Words.", characterId: "a", name: "" }] };
  await happens("pageshow", true);
  expect(marked).toEqual(["a"]);
});

it("keeps scanning when a download link only seems to leave the page", async () => {
  await happens("beforeunload", false);
  expect(scanner.calls).toEqual(["start"]);
});
