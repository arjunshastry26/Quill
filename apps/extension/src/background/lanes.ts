import type { CharacterTraits, PipelineState } from "@charviz/shared";
import { getCharactersByNovel } from "../db/charvizDb";
import { normalizeText } from "../lib/filter";
import { mergeTraits } from "./pipeline";

/** Work that must stay in order. What the reader asks for never waits for Auto-Scan. */
export type Lane = "reader" | "scan" | "save";

export interface LaneRunner {
  enqueue<T>(lane: Lane, job: () => Promise<T>): Promise<T>;
  /** True while a reader-lane job (manual highlight or regenerate) is queued or running. */
  isReaderActive(): boolean;
  /** Runs a reader-lane job that others can wait for by `key`: a run id or a passage. */
  enqueueFor<T>(key: string, job: () => Promise<T>): Promise<T>;
  /** Resolves once no reader-lane job is queued or running for `key`. */
  waitFor(key: string): Promise<void>;
}

const KEEP_ALIVE_MS = 20_000;

export function createLaneRunner(
  keepAlivePing: () => void = () => void chrome.runtime.getPlatformInfo(),
): LaneRunner {
  const lanes: Record<Lane, Promise<unknown>> = {
    reader: Promise.resolve(),
    scan: Promise.resolve(),
    save: Promise.resolve(),
  };
  let readerPending = 0;
  const inFlight = new Map<string, Promise<unknown>>();

  function enqueue<T>(lane: Lane, job: () => Promise<T>): Promise<T> {
    if (lane === "reader") readerPending += 1;
    const next = lanes[lane].then(async () => {
      const keepAlive = setInterval(keepAlivePing, KEEP_ALIVE_MS);
      try {
        return await job();
      } finally {
        clearInterval(keepAlive);
        if (lane === "reader") readerPending -= 1;
      }
    });
    lanes[lane] = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  function enqueueFor<T>(key: string, job: () => Promise<T>): Promise<T> {
    let tracked: Promise<void> | undefined;
    const next = enqueue("reader", async () => {
      try {
        return await job();
      } finally {
        if (inFlight.get(key) === tracked) inFlight.delete(key);
      }
    });
    tracked = next.then(
      () => undefined,
      () => undefined,
    );
    inFlight.set(key, tracked);
    return next;
  }

  async function waitFor(key: string): Promise<void> {
    while (inFlight.has(key)) {
      await inFlight.get(key);
    }
  }

  return {
    enqueue,
    isReaderActive: () => readerPending > 0,
    enqueueFor,
    waitFor,
  };
}

/**
 * When auto-save is on, a concurrent reader run and Auto-Scan run can both finish
 * extracting the same new character before either writes to the Codex. Call this
 * inside the save lane so the second save updates the first character card.
 */
export async function dedupAutoSaveTarget(
  state: PipelineState,
  edits: { name: string; traits: CharacterTraits },
  /** Only cards made since this moment count. Older ones were already offered to the model. */
  newSince: number,
): Promise<{ state: PipelineState; edits: { name: string; traits: CharacterTraits } }> {
  const { result, input } = state;
  if (!result || result.savedCharacterId !== null || result.matchedCharacterId !== null) {
    return { state, edits };
  }
  const targetName = normalizeText(edits.name || result.name).toLowerCase();
  if (!targetName) return { state, edits };
  const characters = await getCharactersByNovel(input.novelKey);
  const existing = characters.find(
    (character) =>
      character.createdAt >= newSince &&
      normalizeText(character.name).toLowerCase() === targetName,
  );
  if (!existing) return { state, edits };
  return {
    state: {
      ...state,
      result: {
        ...result,
        mode: "update",
        matchedCharacterId: existing.id,
        matchedName: existing.name,
      },
    },
    edits: {
      name: existing.name,
      traits: mergeTraits(existing.traits, edits.traits),
    },
  };
}
