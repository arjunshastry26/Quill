import "fake-indexeddb/auto";
import { DEFAULT_SETTINGS } from "@charviz/shared";
import type { CharacterTraits, PipelineState } from "@charviz/shared";
import { beforeEach, describe, expect, it } from "vitest";
import { createLaneRunner, dedupAutoSaveTarget } from "../apps/extension/src/background/lanes";
import { saveResult } from "../apps/extension/src/background/pipeline";
import { getCharactersByNovel } from "../apps/extension/src/db/charvizDb";

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const traits = (patch: Partial<CharacterTraits> = {}): CharacterTraits => ({
  hair: "unspecified",
  eyes: "unspecified",
  outfit: "unspecified",
  build: "unspecified",
  accessories: "unspecified",
  extra: "unspecified",
  ...patch,
});

function makeDoneState(novelKey: string, name: string, seed: number, runTraits: CharacterTraits): PipelineState {
  return {
    runId: crypto.randomUUID(),
    status: "done",
    steps: {
      filter: "done",
      gate: "done",
      embed: "done",
      extract: "done",
      render: "done",
    },
    input: {
      text: `${name} stepped into the light with seed ${seed}.`,
      context: "",
      url: `https://a.test/${novelKey}/1`,
      chapter: "Chapter 1",
      novelKey,
      mode: "auto",
    },
    result: {
      mode: "new",
      matchedCharacterId: null,
      matchedName: null,
      name,
      traits: runTraits,
      imagePrompt: `Portrait of ${name}`,
      artStyle: DEFAULT_SETTINGS.artStyle,
      embedding: [1, 0, 0, 0],
      imageDataUrl: `data:image/png;base64,${btoa(`img-${seed}`)}`,
      seed,
      isEdit: false,
      savedCharacterId: null,
      savedSeed: null,
    },
    skip: null,
    error: null,
  };
}

let novelSeq = 0;
beforeEach(() => {
  novelSeq += 1;
});

describe("createLaneRunner", () => {
  it("runs reader and save lanes while scan is blocked, keeping each lane serial", async () => {
    const lanes = createLaneRunner(() => undefined);
    const events: string[] = [];
    const scanGate = deferred();

    const scan = lanes.enqueue("scan", async () => {
      events.push("scan:start");
      await scanGate.promise;
      events.push("scan:end");
    });

    await lanes.enqueue("reader", async () => {
      events.push("reader:1");
    });
    await lanes.enqueue("save", async () => {
      events.push("save:1");
    });

    expect(events).toEqual(["scan:start", "reader:1", "save:1"]);

    scanGate.resolve();
    await scan;
    expect(events).toEqual(["scan:start", "reader:1", "save:1", "scan:end"]);
  });

  it("recovers a lane after a job rejects", async () => {
    const lanes = createLaneRunner(() => undefined);
    await expect(
      lanes.enqueue("reader", async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(lanes.isReaderActive()).toBe(false);

    const value = await lanes.enqueue("reader", async () => "ok");
    expect(value).toBe("ok");
  });

  it("protects the screen by reader lane, including repainting an auto-scan run", async () => {
    const lanes = createLaneRunner(() => undefined);
    const repaintGate = deferred();
    const scanGate = deferred();

    expect(lanes.isReaderActive()).toBe(false);

    // An Auto-Scan job alone does not mark the reader lane active.
    const scan = lanes.enqueue("scan", async () => {
      await scanGate.promise;
    });
    expect(lanes.isReaderActive()).toBe(false);

    // Repainting an Auto-Scan portrait (input.mode === "auto") runs via enqueueFor on reader lane.
    const repaint = lanes.enqueueFor("auto-run-1", async () => {
      await repaintGate.promise;
    });
    expect(lanes.isReaderActive()).toBe(true);

    scanGate.resolve();
    await scan;
    expect(lanes.isReaderActive()).toBe(true);

    repaintGate.resolve();
    await repaint;
    expect(lanes.isReaderActive()).toBe(false);
  });

  it("makes save wait for an in-flight repaint of the same run, but not other runs", async () => {
    const lanes = createLaneRunner(() => undefined);
    const repaint1 = deferred();
    const repaint2 = deferred();
    const order: string[] = [];

    const firstJob = lanes.enqueueFor("run-a", async () => {
      order.push("repaint1:start");
      await repaint1.promise;
      order.push("repaint1:end");
    });

    // Waiting for an unrelated run completes immediately.
    await lanes.waitFor("run-b");
    order.push("save-b:ran");

    const waitA = lanes.waitFor("run-a").then(() => {
      order.push("save-a:ready");
    });

    // A second repaint queued for the same run keeps the save waiting.
    const secondJob = lanes.enqueueFor("run-a", async () => {
      order.push("repaint2:start");
      await repaint2.promise;
      order.push("repaint2:end");
    });

    await Promise.resolve();
    expect(order).toEqual(["repaint1:start", "save-b:ran"]);

    repaint1.resolve();
    await firstJob;
    await Promise.resolve();
    expect(order).not.toContain("save-a:ready");

    repaint2.resolve();
    await Promise.all([secondJob, waitA]);
    expect(order).toEqual([
      "repaint1:start",
      "save-b:ran",
      "repaint1:end",
      "repaint2:start",
      "repaint2:end",
      "save-a:ready",
    ]);
  });
});

describe("dedupAutoSaveTarget", () => {
  it("merges concurrent auto-saves with the same new character name into one card", async () => {
    const novelKey = `dedup-novel-${novelSeq}`;
    const lanes = createLaneRunner(() => undefined);
    const readerRun = makeDoneState(novelKey, "Lyra", 1, traits({ hair: "silver" }));
    const scanRun = makeDoneState(novelKey, "  lyra  ", 2, traits({ outfit: "grey cloak" }));

    const autoSave = (state: PipelineState) =>
      lanes.enqueue("save", async () => {
        const target = await dedupAutoSaveTarget(state, state.result as NonNullable<PipelineState["result"]>, 0);
        return saveResult(target.state, target.edits);
      });

    const [saved1, saved2] = await Promise.all([autoSave(readerRun), autoSave(scanRun)]);
    const characters = await getCharactersByNovel(novelKey);

    expect(characters).toHaveLength(1);
    expect(saved1.result?.savedCharacterId).toBe(characters[0]?.id);
    expect(saved2.result?.savedCharacterId).toBe(characters[0]?.id);
    expect(characters[0]?.traits).toMatchObject({ hair: "silver", outfit: "grey cloak" });
  });

  it("does not merge auto-saves across different novels", async () => {
    const novelA = `dedup-novel-a-${novelSeq}`;
    const novelB = `dedup-novel-b-${novelSeq}`;
    const lanes = createLaneRunner(() => undefined);

    const autoSave = (state: PipelineState) =>
      lanes.enqueue("save", async () => {
        const target = await dedupAutoSaveTarget(state, state.result as NonNullable<PipelineState["result"]>, 0);
        return saveResult(target.state, target.edits);
      });

    await Promise.all([
      autoSave(makeDoneState(novelA, "Lyra", 1, traits({ hair: "silver" }))),
      autoSave(makeDoneState(novelB, "Lyra", 2, traits({ hair: "black" }))),
    ]);

    expect(await getCharactersByNovel(novelA)).toHaveLength(1);
    expect(await getCharactersByNovel(novelB)).toHaveLength(1);
  });

  it("keeps two people apart when the older card was saved before this run started", async () => {
    const novelKey = `dedup-older-${novelSeq}`;
    const save = async (state: PipelineState, newSince: number) => {
      const target = await dedupAutoSaveTarget(state, state.result as NonNullable<PipelineState["result"]>, newSince);
      return saveResult(target.state, target.edits);
    };
    await save(makeDoneState(novelKey, "Hooded stranger", 1, traits({ hair: "silver" })), 0);
    await save(
      makeDoneState(novelKey, "Hooded stranger", 2, traits({ hair: "black" })),
      Date.now() + 1,
    );

    const characters = await getCharactersByNovel(novelKey);
    expect(characters.map((character) => character.traits.hair).sort()).toEqual(["black", "silver"]);
  });
});
