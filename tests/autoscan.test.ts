import type { ContentMessage } from "@charviz/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AutoScanner } from "../apps/extension/src/content/autoscan";

const unit = vi.hoisted(() => ({
  text: "Ethan had disheveled brown hair and wore a faded band t-shirt with cargo shorts.",
  pieces: [{ node: { isConnected: true } }],
}));
vi.mock("../apps/extension/src/content/extractor", () => ({
  readPage: () => ({ units: [unit], hasHiddenParts: false }),
  guessChapter: () => "",
  isOnScreen: () => true,
  keepPlaces: () => undefined,
  Lookout: class {
    begin() {}
    mayShow() {
      return true;
    }
  },
  unitContext: () => "",
}));

const DWELL = 2_000;
let answers: ((value: unknown) => void)[];
let scanned: number[];

beforeEach(() => {
  answers = [];
  scanned = [];
  vi.useFakeTimers();
  const nothing = () => undefined;
  vi.stubGlobal("window", {
    setInterval: globalThis.setInterval,
    addEventListener: nothing,
    removeEventListener: nothing,
  });
  vi.stubGlobal("document", {
    hidden: false,
    body: {},
    documentElement: {},
    addEventListener: nothing,
    removeEventListener: nothing,
  });
  vi.stubGlobal(
    "MutationObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("chrome", {
    runtime: {
      id: "charviz",
      sendMessage: async (message: ContentMessage) => {
        if (message.type === "SCAN_STATS") scanned.push(message.scanned);
        if (message.type !== "AUTOSCAN_PARAGRAPH") return undefined;
        return new Promise((resolve) => answers.push(resolve));
      },
    },
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("keeps scanning when a reply from before a restart says to stop", async () => {
  const mark = vi.fn();
  const scanner = new AutoScanner(mark);
  scanner.start();
  await vi.advanceTimersByTimeAsync(DWELL);
  expect(answers).toHaveLength(1);

  scanner.stop();
  scanner.start();
  await vi.advanceTimersByTimeAsync(DWELL);
  expect(answers).toHaveLength(2);

  answers[0]?.({ ok: true, value: { skipped: false, stop: true, mark: {} } });
  await vi.advanceTimersByTimeAsync(DWELL);
  expect(mark).toHaveBeenCalledTimes(1);
  expect(scanned.at(-1)).toBe(0);
  expect(vi.getTimerCount()).toBe(1);

  answers[1]?.({ ok: true, value: { skipped: true, stop: false } });
  await vi.advanceTimersByTimeAsync(0);
  expect(scanned.at(-1)).toBe(1);
  scanner.stop();
  expect(vi.getTimerCount()).toBe(0);
});
