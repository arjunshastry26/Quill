import "fake-indexeddb/auto";
import type { SeenParagraphRecord } from "@charviz/shared";
import { openDB } from "idb";
import type { IDBPDatabase } from "idb";
import { describe, expect, it } from "vitest";
import { clearSeen, putSeen, seenKey } from "../apps/extension/src/db/charvizDb";

/** Reference implementation matching the original cursor-by-cursor delete. */
async function referenceClearSeen(
  db: IDBPDatabase,
  novelKey: string,
  characterId?: string,
): Promise<number> {
  const tx = db.transaction("seen_paragraphs", "readwrite");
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

function seenRow(novelKey: string, hash: string, characterId?: string): SeenParagraphRecord {
  return {
    key: seenKey(novelKey, hash),
    novelKey,
    outcome: characterId ? "duplicate" : "skipped_gate",
    createdAt: 1,
    ...(characterId ? { characterId } : {}),
  };
}

let seed = 12345;
const rand = (n: number): number => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n);
};
const HEX = "0123456789abcdef";
const hexHash = (): string => Array.from({ length: 64 }, () => HEX[rand(16)]).join("");
const PARTS = [":", ";", "!", "0", "9", "a", "f", "g", "x", " ", "2", "é", "\u{1F409}", ":a", ": Part 2", hexHash()];

describe("clearSeen", () => {
  it("returns 0 and leaves nothing stray on an empty store or missing novel", async () => {
    await clearSeen("warm-up");
    const db = await openDB("charviz_db");
    await db.clear("seen_paragraphs");

    expect(await clearSeen("missing")).toBe(0);
    expect(await clearSeen("missing", "char-1")).toBe(0);
    expect(await db.getAllKeys("seen_paragraphs")).toEqual([]);
  });

  it("never deletes prefix collisions or neighbouring novels and returns exact counts", async () => {
    await clearSeen("warm-up");
    const db = await openDB("charviz_db");
    await db.clear("seen_paragraphs");

    const rows: SeenParagraphRecord[] = [
      seenRow("novel1", "a".repeat(64)),
      seenRow("novel1", "b".repeat(64), "c1"),
      seenRow("novel10", "c".repeat(64)),
      seenRow("novel1:", "d".repeat(64)),
      seenRow("novel1:2", "e".repeat(64), "c1"),
      seenRow("novel1;", "f".repeat(64)),
    ];
    for (const row of rows) await putSeen(row);

    expect(await clearSeen("novel1", "c1")).toBe(1);
    expect(await db.getAllKeys("seen_paragraphs")).toEqual([
      seenKey("novel10", "c".repeat(64)),
      seenKey("novel1:2", "e".repeat(64)),
      seenKey("novel1:", "d".repeat(64)),
      seenKey("novel1", "a".repeat(64)),
      seenKey("novel1;", "f".repeat(64)),
    ]);

    expect(await clearSeen("novel1")).toBe(1);
    expect(await db.getAllKeys("seen_paragraphs")).toEqual([
      seenKey("novel10", "c".repeat(64)),
      seenKey("novel1:2", "e".repeat(64)),
      seenKey("novel1:", "d".repeat(64)),
      seenKey("novel1;", "f".repeat(64)),
    ]);

    // Clearing a novel with no colon neighbours takes the fast range-delete path and returns exact count.
    expect(await clearSeen("novel10")).toBe(1);
    expect(await clearSeen("novel1;")).toBe(1);
    expect(await db.getAllKeys("seen_paragraphs")).toEqual([
      seenKey("novel1:2", "e".repeat(64)),
      seenKey("novel1:", "d".repeat(64)),
    ]);
  });

  it("matches reference cursor deletion for hostile novel names and return counts", async () => {
    await clearSeen("warm-up");
    const db = await openDB("charviz_db");
    let neighbours = 0;
    for (let round = 0; round < 200; round += 1) {
      const base = ["novel", "a.test/n", "My Novel", ""][rand(4)] as string;
      const names = new Set([base]);
      while (names.size < 6) {
        const from = [...names][rand(names.size)] as string;
        names.add(from + PARTS[rand(PARTS.length)]);
      }
      const list = [...names];
      const rows = list.flatMap((novelKey) =>
        Array.from({ length: 1 + rand(5) }, () =>
          seenRow(novelKey, hexHash(), rand(2) ? `c${rand(3)}` : undefined),
        ),
      );
      const target = list[rand(list.length)] as string;
      const characterId = rand(3) ? undefined : `c${rand(3)}`;

      const run = async (clear: () => Promise<number>) => {
        await db.clear("seen_paragraphs");
        for (const row of rows) await putSeen(row);
        const removed = await clear();
        return { removed, left: await db.getAllKeys("seen_paragraphs") };
      };

      const expected = await run(() => referenceClearSeen(db, target, characterId));
      const actual = await run(() => clearSeen(target, characterId));
      expect(actual, JSON.stringify({ target, list, characterId })).toEqual(expected);
      if (list.some((name) => name.startsWith(`${target}:`))) neighbours += 1;
    }
    expect(neighbours).toBeGreaterThan(25);
  }, 60_000);
});
