import type { ParagraphMark } from "@charviz/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const page = vi.hoisted(() => ({
  texts: [] as string[],
  reads: 0,
  marked: [] as [string, string][],
}));
vi.mock("../apps/extension/src/content/extractor", () => ({
  findUnits: () => {
    page.reads += 1;
    return page.texts.map((text, index) => ({ text, id: `${index}` }));
  },
}));
vi.mock("../apps/extension/src/content/marks", () => ({
  characterAt: () => null,
  markUnit: (unit: { id: string }, mark: ParagraphMark) =>
    page.marked.push([unit.id, mark.characterId]),
}));
vi.mock("../apps/extension/src/content/pill", () => ({
  mountPill: () => () => undefined,
  readSelection: () => null,
}));

let deliver: (message: unknown) => void;

/** Loads the content script on a page that the background has these marks for. */
async function load(marks: ParagraphMark[]): Promise<void> {
  vi.stubGlobal("chrome", {
    runtime: {
      id: "charviz",
      sendMessage: async () => ({ ok: true, value: { autoScan: false, marks } }),
      onMessage: {
        addListener: (listener: (message: unknown, sender: unknown, respond: () => void) => void) => {
          deliver = (message) => listener(message, {}, () => undefined);
        },
      },
    },
  });
  await import("../apps/extension/src/content/index");
  await new Promise((resolve) => setTimeout(resolve, 0));
}

const mark = (text: string, characterId: string): ParagraphMark => ({
  text,
  characterId,
  name: "",
});

beforeEach(() => {
  vi.resetModules();
  Object.assign(page, { texts: [], reads: 0, marked: [] });
  const target = { addEventListener: () => undefined, removeEventListener: () => undefined };
  vi.stubGlobal("window", target);
  vi.stubGlobal("document", target);
  vi.stubGlobal("charvizInstance", undefined);
});
afterEach(() => vi.unstubAllGlobals());

it("reads the page once to restore ten marks", async () => {
  page.texts = Array.from({ length: 30 }, (_, index) => `Paragraph <${index}>.`);
  await load(Array.from({ length: 10 }, (_, i) => mark(`Paragraph  <${i * 3}>.`, `c${i}`)));
  expect(page.reads).toBe(1);
  expect(page.marked).toEqual(Array.from({ length: 10 }, (_, i) => [`${i * 3}`, `c${i}`]));
});

it("marks the first match, in order, and passes over text that is gone", async () => {
  page.texts = ["Intro.", "Same words.", "Same words.", "Last."];
  await load([mark("Last.", "a"), mark("Gone.", "b"), mark("Same words.", "c"), mark("words.", "d")]);
  expect(page.marked).toEqual([["3", "a"], ["1", "c"], ["1", "d"]]);
});

it("does not read a page that has no marks", async () => {
  await load([]);
  expect(page.reads).toBe(0);
});

it("reads the page again for a mark that arrives later", async () => {
  page.texts = ["Old first.", "Old second."];
  await load([mark("Old first.", "a")]);
  page.texts = ["Inserted.", "Old first.", "New text."];
  deliver({ type: "MARK_PARAGRAPH", mark: mark("New text.", "b") });
  expect(page.reads).toBe(2);
  expect(page.marked).toEqual([["0", "a"], ["2", "b"]]);
});
