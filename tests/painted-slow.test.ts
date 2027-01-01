import { IDBFactory } from "fake-indexeddb";
import "fake-indexeddb/auto";
import type { PipelineState } from "@charviz/shared";
import { openDB } from "idb";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const NOVEL = "novel.test/tale";
let painted: typeof import("../apps/extension/src/db/paintedDb");

/** Chrome stopped the service worker and started it again. */
async function startWorker(): Promise<void> {
  vi.resetModules();
  painted = await import("../apps/extension/src/db/paintedDb");
}

const portrait = (text: string) =>
  ({
    runId: text,
    status: "done",
    input: { novelKey: NOVEL, text, incognito: false },
    result: { savedCharacterId: null, imageDataUrl: `data:image/webp;base64,${btoa(text)}` },
  }) as unknown as PipelineState;
const recall = async (text: string) => (await painted.recallPainted(NOVEL, text))?.runId;

/** Keeps the store busy, as a slow disk would, until the returned function is called. */
async function occupy(): Promise<() => Promise<void>> {
  const database = await openDB("charviz_painted");
  const tx = database.transaction("runs", "readwrite");
  let busy = true;
  const work = (async () => {
    while (busy) await tx.store.get("nothing");
  })();
  return async () => {
    busy = false;
    await work;
    await tx.done;
    database.close();
  };
}

beforeEach(async () => {
  vi.stubGlobal("indexedDB", new IDBFactory());
  await startWorker();
  await painted.rememberPainted(portrait("Ethan"));
});
afterEach(() => vi.unstubAllGlobals());

it("is used again once it has answered", async () => {
  const release = await occupy();
  expect(await recall("Ethan")).toBeUndefined();
  await release();
  await vi.waitFor(async () => expect(await recall("Ethan")).toBe("Ethan"));
});

it("keeps no second reader waiting while it is slow", async () => {
  const release = await occupy();
  await recall("Ethan");
  const timers = vi.spyOn(globalThis, "setTimeout");
  expect(await recall("Ethan")).toBeUndefined();
  expect(timers).not.toHaveBeenCalled();
  timers.mockRestore();
  await release();
});

it("still keeps a portrait that was painted while it was slow", async () => {
  const release = await occupy();
  await recall("Ethan");
  const remembered = painted.rememberPainted(portrait("Clara"));
  await release();
  await remembered;
  await vi.waitFor(async () => expect(await recall("Clara")).toBe("Clara"));
});

it("does not bring back a passage that was bookmarked while it was slow", async () => {
  const release = await occupy();
  await recall("Ethan");
  const forgotten = painted.forgetPassage(NOVEL, "Ethan");
  await release();
  await forgotten;
  await painted.rememberPainted(portrait("Clara"));
  await startWorker();
  expect(await recall("Ethan")).toBeUndefined();
});
