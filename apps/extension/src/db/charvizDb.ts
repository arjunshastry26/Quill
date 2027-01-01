import type { CharacterRecord, SeenParagraphRecord } from "@charviz/shared";
import { openDB } from "idb";
import type { DBSchema, IDBPDatabase } from "idb";
import { changeListed } from "./pages";

interface CharvizSchema extends DBSchema {
  seen_paragraphs: {
    key: string;
    value: SeenParagraphRecord;
    indexes: { by_novel: string };
  };
  characters: {
    key: string;
    value: CharacterRecord;
    indexes: { by_novel: string; by_updated: number };
  };
}

const SOURCES_PER_READ = 100;

let connection: Promise<IDBPDatabase<CharvizSchema>> | null = null;

function db(): Promise<IDBPDatabase<CharvizSchema>> {
  connection ??= openDB<CharvizSchema>("charviz_db", 1, {
    upgrade(database) {
      const seen = database.createObjectStore("seen_paragraphs", { keyPath: "key" });
      seen.createIndex("by_novel", "novelKey");
      const characters = database.createObjectStore("characters", { keyPath: "id" });
      characters.createIndex("by_novel", "novelKey");
      characters.createIndex("by_updated", "updatedAt");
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

export function seenKey(novelKey: string, hash: string): string {
  return `${novelKey}:${hash}`;
}

export async function getSeen(key: string): Promise<SeenParagraphRecord | undefined> {
  return (await db()).get("seen_paragraphs", key);
}

export async function putSeen(record: SeenParagraphRecord): Promise<void> {
  await (await db()).put("seen_paragraphs", record);
}

/**
 * Removes a novel's cache entries, or only those that point at `characterId`. Works on the primary
 * keys themselves, because Chrome's secondary index still steps over every tombstone from earlier deletes.
 */
export async function clearSeen(novelKey: string, characterId?: string): Promise<number> {
  const tx = (await db()).transaction("seen_paragraphs", "readwrite");
  // Keys are `${novelKey}:${hash}`, and `;` immediately follows `:` in UTF-16 code-unit order.
  const range = IDBKeyRange.bound(`${novelKey}:`, `${novelKey};`, false, true);
  // Another novel named `${novelKey}:...` has keys inside this same range and appears in `by_novel`.
  const shared = (await tx.store.index("by_novel").getKey(range)) !== undefined;
  let removed: number;
  if (characterId === undefined && !shared) {
    removed = await tx.store.count(range);
    await tx.store.delete(range);
  } else {
    const stale = (await tx.store.getAll(range)).filter(
      (entry) =>
        entry.novelKey === novelKey &&
        (characterId === undefined || entry.characterId === characterId),
    );
    removed = stale.length;
    await Promise.all(stale.map((entry) => tx.store.delete(entry.key)));
  }
  await tx.done;
  return removed;
}

export async function getCharacter(id: string): Promise<CharacterRecord | undefined> {
  return (await db()).get("characters", id);
}

export async function getCharactersByNovel(novelKey: string): Promise<CharacterRecord[]> {
  return (await db()).getAllFromIndex("characters", "by_novel", novelKey);
}

/** All characters, most recently updated first. */
export async function getAllCharacters(): Promise<CharacterRecord[]> {
  return (await (await db()).getAllFromIndex("characters", "by_updated")).reverse();
}

/** Changes whenever a character is added, updated or deleted. Reads no characters. */
export async function getCharactersStamp(): Promise<string> {
  const { store } = (await db()).transaction("characters");
  const newest = store.index("by_updated").openKeyCursor(null, "prev");
  const [count, cursor] = await Promise.all([store.count(), newest]);
  return `${count}:${cursor?.key ?? 0}`;
}

/** Where every character was found. Read in parts, so that a page waiting for its marks gets a turn. */
export async function getCharacterSources(): Promise<{ id: string; sourceUrl: string }[]> {
  const sources: { id: string; sourceUrl: string }[] = [];
  const database = await db();
  let part = await database.getAll("characters", null, SOURCES_PER_READ);
  while (part.length > 0) {
    for (const { id, sourceUrl } of part) sources.push({ id, sourceUrl });
    const last = part[part.length - 1]?.id;
    part = await database.getAll("characters", IDBKeyRange.lowerBound(last, true), SOURCES_PER_READ);
  }
  return sources;
}

export async function putCharacter(character: CharacterRecord): Promise<void> {
  const { id, sourceUrl } = character;
  const from = (await getCharacter(id))?.sourceUrl;
  const write = async () => void (await (await db()).put("characters", character));
  await changeListed({ id, from, to: sourceUrl }, write, getCharactersStamp);
}

/** The novel that something found at `url` belongs to, given the one it is stored under. */
export type NovelOf = (novelKey: string, url: string) => string;

/**
 * Moves characters to the novel `novelOf` gives, and the cache entries of their novel with them.
 * Their `updatedAt` and page stay, so the list of pages still fits.
 */
export async function moveCharacters(novelOf: NovelOf): Promise<void> {
  const tx = (await db()).transaction(["characters", "seen_paragraphs"], "readwrite");
  const seen = tx.objectStore("seen_paragraphs");
  const moved = new Map<string, string>();
  const targets = new Map<string, Set<string>>();
  let cursor = await tx.objectStore("characters").openCursor();
  for (; cursor; cursor = await cursor.continue()) {
    const character = cursor.value;
    const { id, novelKey, sourceUrl } = character;
    const to = novelOf(novelKey, sourceUrl);
    targets.set(novelKey, (targets.get(novelKey) ?? new Set()).add(to));
    if (to !== novelKey) {
      moved.set(id, to);
      await cursor.update({ ...character, novelKey: to });
    }
  }
  for (const [from, [only, ...others]] of targets) {
    if (only === from && others.length === 0) continue;
    // Entries without a character can only follow if the whole novel went to one place.
    const rest = others.length === 0 ? only : undefined;
    for (const entry of await seen.index("by_novel").getAll(from)) {
      const to = moved.get(entry.characterId ?? "") ?? rest;
      if (to === undefined) continue;
      const key = seenKey(to, entry.key.slice(seenKey(from, "").length));
      await seen.delete(entry.key);
      await seen.put({ ...entry, key, novelKey: to });
    }
  }
  await tx.done;
}

/** Starts a novel's cache over once it holds more than `max` entries, so it cannot grow forever. */
export async function trimSeen(novelKey: string, max: number): Promise<void> {
  const range = IDBKeyRange.bound(`${novelKey}:`, `${novelKey};`, false, true);
  if ((await (await db()).count("seen_paragraphs", range)) > max) await clearSeen(novelKey);
}

/** Deletes a character and the cache entries that refer to it. */
export async function deleteCharacter(id: string): Promise<void> {
  const character = await getCharacter(id);
  if (!character) return;
  const write = async () => (await db()).delete("characters", id);
  await changeListed({ id, from: character.sourceUrl, to: undefined }, write, getCharactersStamp);
  await clearSeen(character.novelKey, id);
}
