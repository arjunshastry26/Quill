import type { CharacterRecord } from "@charviz/shared";
import { describe, expect, it } from "vitest";
import {
  computeRowWindow,
  filterIndexed,
  indexCharacters,
  keepUnchanged,
  normalizeSearch,
} from "../apps/extension/src/sidepanel/components/codexWindow";

function makeCharacter(
  id: string,
  name: string,
  novelKey: string,
  updatedAt: number,
  hair = "silver",
): CharacterRecord {
  return {
    id,
    novelKey,
    name,
    traits: {
      hair,
      eyes: "amber",
      outfit: "grey cloak",
      build: "tall",
      accessories: "",
      extra: "",
    },
    imageBlob: new Blob(),
    previousBlobs: [],
    embedding: new Float32Array(),
    sourceQuote: "",
    sourceUrl: "",
    chapter: "Chapter 1",
    artStyle: "painterly",
    createdAt: updatedAt,
    updatedAt,
  };
}

describe("keepUnchanged", () => {
  it("reuses objects whose id and updatedAt match, and replaces modified ones", () => {
    const a = makeCharacter("a", "Aria", "novel-1", 100);
    const b = makeCharacter("b", "Bram", "novel-1", 200);
    const nextA = makeCharacter("a", "Aria", "novel-1", 100);
    const nextB = makeCharacter("b", "Bram Edited", "novel-1", 201);
    const nextC = makeCharacter("c", "Cora", "novel-1", 300);

    const result = keepUnchanged([a, b], [nextA, nextB, nextC]);
    expect(result[0]).toBe(a);
    expect(result[1]).toBe(nextB);
    expect(result[2]).toBe(nextC);
  });

  it("handles initial null previous list", () => {
    const a = makeCharacter("a", "Aria", "novel-1", 100);
    expect(keepUnchanged(null, [a])).toEqual([a]);
  });
});

describe("computeRowWindow", () => {
  it("mounts only rows near the viewport out of 500 rows", () => {
    const win = computeRowWindow(500, 0, 800, 284, 600);
    expect(win.from).toBe(0);
    expect(win.to).toBe(5);
  });

  it("advances window when scrolled down and includes overscan above and below", () => {
    const win = computeRowWindow(500, -5680, 800, 284, 600);
    expect(win.from).toBe(17);
    expect(win.to).toBe(25);
  });

  it("clamps window when list shrinks while scrolled far down", () => {
    const win = computeRowWindow(1, -5680, 800, 284, 600);
    expect(win).toEqual({ from: 0, to: 1 });
  });

  it("returns empty window for zero rows", () => {
    expect(computeRowWindow(0, 0, 800, 284, 600)).toEqual({ from: 0, to: 0 });
  });
});

describe("search indexing and filtering", () => {
  const chars = [
    makeCharacter("1", "Aria Vance", "novel-a", 1, "silver"),
    makeCharacter("2", "Bram Stone", "novel-a", 2, "black"),
    makeCharacter("3", "Cora Silverhand", "novel-b", 3, "gold"),
  ];

  it("filters by novel and matches all query terms case-insensitively", () => {
    const indexed = indexCharacters(chars, "novel-a");
    expect(filterIndexed(indexed, normalizeSearch("")).map((c) => c.id)).toEqual(["1", "2"]);
    expect(filterIndexed(indexed, normalizeSearch("  SILVER  ")).map((c) => c.id)).toEqual(["1"]);
    expect(filterIndexed(indexed, normalizeSearch("aria cloak")).map((c) => c.id)).toEqual(["1"]);
    expect(filterIndexed(indexed, normalizeSearch("aria black"))).toEqual([]);
  });
});
