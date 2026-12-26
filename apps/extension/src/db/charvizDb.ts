import type { CharacterRecord, SeenParagraphRecord } from "@charviz/shared";
import { openDB } from "idb";
import type { DBSchema, IDBPDatabase } from "idb";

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

/** Removes a novel's cache entries, or only those that point at `characterId`. */
export async function clearSeen(novelKey: string, characterId?: string): Promise<number> {
  const tx = (await db()).transaction("seen_paragraphs", "readwrite");
  let removed = 0;
  let cursor = await tx.store.index("by_novel").openCursor(novelKey);
  while (cursor) {
    if (characterId === undefined || cursor.value.characterId === characterId) {
      await cursor.delete();
      removed += 1;
    }
    cursor = await cursor.continue();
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

export async function putCharacter(character: CharacterRecord): Promise<void> {
  await (await db()).put("characters", character);
}

/** Deletes a character and the cache entries that refer to it. */
export async function deleteCharacter(id: string): Promise<void> {
  const character = await getCharacter(id);
  if (!character) return;
  await (await db()).delete("characters", id);
  await clearSeen(character.novelKey, id);
}
