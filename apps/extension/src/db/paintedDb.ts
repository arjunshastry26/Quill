import { RECIPE_VERSION } from "@charviz/shared";
import type { PipelineState } from "@charviz/shared";
import { openDB } from "idb";
import type { DBSchema, IDBPDatabase } from "idb";
import { normalizeText, sha256Hex } from "../lib/filter";
import { blobToDataUrl, dataUrlToBlob } from "../lib/image";
import type { NovelOf } from "./charvizDb";

/*
 * The last portraits that were painted but not bookmarked, so that coming back to a passage does
 * not pay for them again. This is only ever a shortcut: nothing here rejects, and without it
 * everything is painted as usual. It is a separate database so bookmarks are never at risk.
 */

export const MAX_PAINTED = 30;
/** A database that is stuck must not keep the reader waiting. */
const GIVE_UP_MS = 1000;

interface PaintedRecord {
  key: string;
  version: number;
  paintedAt: number;
  /** Without the portrait, which is kept as an image instead of text. */
  run: PipelineState;
  image: Blob;
}

interface PaintedSchema extends DBSchema {
  runs: { key: string; value: PaintedRecord; indexes: { by_painted: number } };
}

type PaintedDb = IDBPDatabase<PaintedSchema>;

let connection: Promise<PaintedDb> | null = null;
/** How many jobs did not finish in time. Until they do, lookups do not wait for the database. */
let overdue = 0;
/** Changes run in order, and a lookup sees every change made before it. */
let changes: Promise<unknown> = Promise.resolve();

function db(): Promise<PaintedDb> {
  connection ??= openDB<PaintedSchema>("charviz_painted", 1, {
    upgrade(database) {
      const runs = database.createObjectStore("runs", { keyPath: "key" });
      runs.createIndex("by_painted", "paintedAt");
    },
    terminated() {
      connection = null;
    },
  }).catch((error: unknown) => {
    connection = null;
    throw error;
  });
  return connection;
}

async function keyOf(novelKey: string, text: string): Promise<string> {
  return `${novelKey}:${await sha256Hex(normalizeText(text))}`;
}

/** What `job` gives, or `undefined` if the database fails or does not answer in time. */
function inTime<T>(job: Promise<T>): Promise<T | undefined> {
  let late = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const giveUp = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => {
      late = true;
      overdue += 1;
      resolve(undefined);
    }, GIVE_UP_MS);
  });
  const answer = job
    .catch((error: unknown) => {
      console.warn("Remembered portraits are unavailable", error);
      return undefined;
    })
    .finally(() => {
      clearTimeout(timer);
      if (late) overdue -= 1;
    });
  return Promise.race([answer, giveUp]);
}

/** Every change is made in the end, however slow the database is. Only the caller stops waiting. */
function change(work: () => Promise<void>): Promise<void> {
  const job = changes.then(work);
  changes = job.catch(() => undefined);
  return inTime(job);
}

/** Keeps a finished portrait that is not bookmarked. Drops the oldest ones over the limit. */
export function rememberPainted(state: PipelineState): Promise<void> {
  const { result, input } = state;
  // Nothing read in a private window may stay on the device after it closes.
  if (state.status !== "done" || input.incognito) return Promise.resolve();
  if (!result?.imageDataUrl || result.savedCharacterId !== null) return Promise.resolve();
  const { imageDataUrl } = result;
  return change(async () => {
    const key = await keyOf(input.novelKey, input.text);
    const database = await db();
    try {
      const tx = database.transaction("runs", "readwrite");
      const write = async () => {
        await tx.store.put({
          key,
          version: RECIPE_VERSION,
          paintedAt: Date.now(),
          run: { ...state, result: { ...result, imageDataUrl: null } },
          image: dataUrlToBlob(imageDataUrl),
        });
        const oldestFirst = await tx.store.index("by_painted").getAllKeys();
        const extra = oldestFirst.slice(0, Math.max(0, oldestFirst.length - MAX_PAINTED));
        await Promise.all(extra.map((old) => tx.store.delete(old)));
      };
      await Promise.all([write(), tx.done]);
    } catch (error) {
      // An earlier portrait of this passage must not come back in place of this one.
      await database.delete("runs", key);
      throw error;
    }
  });
}

/** The remembered portrait of a passage, if it was made the way portraits are made now. */
export async function recallPainted(
  novelKey: string,
  text: string,
): Promise<PipelineState | undefined> {
  const lookUp = async () => {
    await changes;
    const record = await (await db()).get("runs", await keyOf(novelKey, text));
    if (record?.version !== RECIPE_VERSION || !record.run.result) return undefined;
    const imageDataUrl = await blobToDataUrl(record.image);
    return { ...record.run, result: { ...record.run.result, imageDataUrl } };
  };
  return overdue > 0 ? undefined : inTime(lookUp());
}

/** Forgets the portrait of a passage, because the passage is bookmarked now. */
export function forgetPassage(novelKey: string, text: string): Promise<void> {
  return change(async () => {
    await (await db()).delete("runs", await keyOf(novelKey, text));
  });
}

/** Moves portraits to the novel `novelOf` gives. The newer one of the same passage stays. */
export function movePainted(novelOf: NovelOf): Promise<void> {
  return change(async () => {
    const tx = (await db()).transaction("runs", "readwrite");
    const move = async () => {
      let cursor = await tx.store.openCursor();
      for (; cursor; cursor = await cursor.continue()) {
        const record = cursor.value;
        const { input } = record.run;
        const novelKey = novelOf(input.novelKey, input.url);
        if (novelKey === input.novelKey) continue;
        const key = `${novelKey}:${record.key.slice(input.novelKey.length + 1)}`;
        const other = await tx.store.get(key);
        await tx.store.delete(record.key);
        if (other && other.paintedAt >= record.paintedAt) continue;
        await tx.store.put({ ...record, key, run: { ...record.run, input: { ...input, novelKey } } });
      }
    };
    await Promise.all([move(), tx.done]);
  });
}

/** Forgets every portrait. The reader asked for this, so unlike the rest it reports a failure. */
export async function forgetAll(): Promise<void> {
  let done = false;
  await change(async () => {
    await (await db()).clear("runs");
    done = true;
  });
  if (!done) throw new Error("The portraits could not be cleared. Restart Chrome and try again.");
}

/** Forgets portraits that update a character who no longer exists. */
export function forgetCharacter(id: string): Promise<void> {
  return change(async () => {
    const tx = (await db()).transaction("runs", "readwrite");
    const stale = (await tx.store.getAll()).filter(
      ({ run }) => run.result?.matchedCharacterId === id,
    );
    await Promise.all([...stale.map(({ key }) => tx.store.delete(key)), tx.done]);
  });
}
