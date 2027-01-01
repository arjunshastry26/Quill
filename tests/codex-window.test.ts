import type { CharacterRecord } from "@charviz/shared";
import { describe, expect, it } from "vitest";
import {
  computeRowWindow,
  filterIndexed,
  followPlace,
  indexCharacters,
  keepUnchanged,
  normalizeSearch,
  rowsToMount,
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

  it("replaces a character whose novel was renamed", () => {
    const old = makeCharacter("a", "Aria", "novel-1", 100);
    const moved = makeCharacter("a", "Aria", "My Novel", 100);
    expect(keepUnchanged([old], [moved])[0]).toBe(moved);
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

describe("rowsToMount", () => {
  it("adds the first and last row to the window, each once", () => {
    expect(rowsToMount(150, { from: 0, to: 3 }, null)).toEqual([0, 1, 2, 149]);
    expect(rowsToMount(150, { from: 70, to: 73 }, null)).toEqual([0, 70, 71, 72, 149]);
    expect(rowsToMount(1, { from: 0, to: 6 }, null)).toEqual([0]);
    expect(rowsToMount(0, { from: 0, to: 0 }, null)).toEqual([]);
  });

  it("keeps the focused row and its neighbours after scrolling far away", () => {
    expect(rowsToMount(150, { from: 70, to: 72 }, 10)).toEqual([0, 9, 10, 11, 70, 71, 149]);
    expect(rowsToMount(150, { from: 0, to: 2 }, 149)).toEqual([0, 1, 148, 149]);
  });

  it("always has the next card ready while Tab runs ahead of the window", () => {
    for (let row = 0; row < 150; row++) {
      const mounted = rowsToMount(150, { from: 0, to: 5 }, row);
      expect(mounted).toContain(Math.max(0, row - 1));
      expect(mounted).toContain(Math.min(149, row + 1));
    }
  });
});

describe("followPlace", () => {
  const line = 100;
  const at = (listTop: number, rowHeight: number, scrollY = 200 - listTop) => ({
    listTop,
    line,
    rowHeight,
    scrollY,
  });

  it("keeps the same row under the header when the row height changes", () => {
    const { place } = followPlace(null, at(line - 105.25 * 280, 280));
    expect(place.rowsPast).toBeCloseTo(105.25);
    for (const rowHeight of [320, 360, 240]) {
      const { listTop } = followPlace(place, at(line - 105.25 * 280, rowHeight));
      expect((line - listTop) / rowHeight).toBeCloseTo(105.25);
    }
  });

  it("does not drift over many resizes, even when the page scrolls in whole pixels", () => {
    let place = followPlace(null, at(line - 105.25 * 280, 280)).place;
    for (let step = 0; step < 200; step++) {
      const rowHeight = 280.5 + (step % 7) * 9.3;
      const next = followPlace(place, at(-5000, rowHeight));
      const scrollY = Math.round(200 - next.listTop);
      place = { ...next.place, scrollY };
      // The scroll event that the correction itself causes.
      place = followPlace(place, at(200 - scrollY, rowHeight, scrollY)).place;
    }
    expect(place.rowsPast).toBeCloseTo(105.25, 10);
  });

  it("ignores the half-drawn page between measuring a new height and drawing it", () => {
    const { place } = followPlace(null, at(line - 105.25 * 280, 280));
    const measured = followPlace(place, at(line - 105.25 * 280, 360)).place;
    // The browser moved the page by itself, while most of the list still has its old height.
    const again = followPlace(measured, at(line - 90 * 360, 360));
    expect(again.place.rowsPast).toBeCloseTo(105.25);
    expect(again.listTop).toBeCloseTo(line - 105.25 * 360);
    // Back to the old height before anything was drawn.
    expect(followPlace(again.place, at(-9000, 280)).listTop).toBeCloseTo(line - 105.25 * 280);
  });

  it("follows the reader's own scrolling without moving the list", () => {
    const { place } = followPlace(null, at(line - 280, 280));
    const next = followPlace(place, at(line - 2 * 280, 280));
    expect(next.listTop).toBe(line - 2 * 280);
    expect(next.place.rowsPast).toBe(2);
  });

  it("leaves the page alone while the top of the list is still visible", () => {
    const { place } = followPlace(null, at(248, 280));
    expect(place.rowsPast).toBe(0);
    expect(followPlace(place, at(260, 360)).listTop).toBe(260);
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
