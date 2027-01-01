import type { CharacterRecord } from "@charviz/shared";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { Card } from "../apps/extension/src/sidepanel/components/CodexTab";

const unknown = "unspecified";

function cardText(name: string, chapter: string, hair: string): string {
  const character: CharacterRecord = {
    id: "ethan",
    novelKey: "novel.test/tale",
    name,
    traits: { hair, eyes: unknown, outfit: unknown, build: unknown, accessories: unknown, extra: unknown },
    embedding: new Float32Array(1),
    imageBlob: new Blob(),
    previousBlobs: [],
    sourceQuote: "",
    chapter,
    sourceUrl: "",
    artStyle: "illustrated_fantasy",
    createdAt: 1,
    updatedAt: 1,
  };
  const ignore = () => undefined;
  const html = renderToStaticMarkup(
    createElement(Card, { character, position: 1, total: 1, space: 0, onOpen: ignore, onFocus: ignore }),
  );
  return html.slice(html.indexOf("<span"));
}

it("gives every card the same lines of text, without a height that larger letters outgrow", () => {
  // Bookmarks places far-down cards by assuming that all rows have the same height.
  for (const [name, chapter] of [["Ethan", "Chapter 1"], ["Ethan", ""], ["", "Chapter 1"]] as const) {
    for (const hair of ["silver", unknown]) {
      const html = cardText(name, chapter, hair);
      expect(html).toContain("min-h-[1lh] truncate");
      const oneLine = html.match(/truncate|block h-\[1lh\]/g)?.length;
      const twoLines = html.match(/line-clamp-2 min-h-\[2lh\]/g)?.length;
      expect([oneLine, twoLines]).toEqual([2, 1]);
      expect(html).not.toMatch(/h-\[[\d.]+(rem|px)\]/);
    }
  }
});
