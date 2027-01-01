import { readFileSync } from "node:fs";
import { SAMPLE_PASSAGE } from "@charviz/shared";
import { describe, expect, it } from "vitest";
import {
  deriveNovelKey,
  normalizeText,
  resolveNovelKey,
  sha256Hex,
  shouldSkipParagraph,
} from "../apps/extension/src/lib/filter";

const skipped = (text: string) => shouldSkipParagraph(text).skip;

describe("normalizeText", () => {
  it("collapses all whitespace", () => {
    expect(normalizeText("  a\n\t b\u00a0 c ")).toBe("a b c");
  });
});

describe("sha256Hex", () => {
  it("is deterministic and matches a known digest", async () => {
    const digest = await sha256Hex("abc");
    expect(digest).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(await sha256Hex("abc")).toBe(digest);
    expect(await sha256Hex("abd")).not.toBe(digest);
  });
});

describe("shouldSkipParagraph", () => {
  it("enforces word and length bounds", () => {
    expect(skipped("He wore a coat")).toBe(true);
    expect(skipped("He wore a red coat")).toBe(false);
    expect(skipped("word ".repeat(500).trim())).toBe(false);
    expect(skipped("word ".repeat(501))).toBe(true);
  });
  it("skips pure dialogue", () => {
    expect(skipped('"Wait, did you hear that?"')).toBe(true);
    expect(skipped('"Not a clue," he muttered.')).toBe(true);
    expect(skipped("“I really do not think we should go in there tonight.”")).toBe(true);
    expect(skipped("“This speech carries on into the next paragraph without closing")).toBe(true);
  });
  it("keeps dialogue that carries description", () => {
    expect(skipped('"Hello," said the tall woman in the emerald cloak, silver hair loose.')).toBe(
      false,
    );
    expect(
      skipped(
        `"${"I will not go back there again. ".repeat(12)}" She pushed her silver spectacles up her nose.`,
      ),
    ).toBe(false);
  });
  it.each([
    "Next Chapter | Patreon and more links",
    "Please return to the Table of Contents page",
    "Support me on Ko-fi if you like this",
    "Translator's note: this name is a pun",
    "Chapter 12 The Long Road Back Home",
  ])("skips boilerplate: %s", (text) => {
    expect(skipped(text)).toBe(true);
  });
  it("sorts every fixture paragraph as intended", () => {
    const html = readFileSync(new URL("../fixtures/sample-chapter.html", import.meta.url), "utf8");
    const paragraphs = Array.from(html.matchAll(/<p>(.*?)<\/p>/gs), (match) => match[1] as string);
    expect(paragraphs[0]).toBe(SAMPLE_PASSAGE);
    expect(paragraphs.map(skipped)).toEqual([false, true, true, false, false, false, false, true]);
  });
});

describe("novel keys", () => {
  it.each([
    ["https://royalroad.com/fiction/12345/my-novel/chapter/4", "royalroad.com/fiction/12345"],
    ["https://www.royalroad.com/fiction/12345", "royalroad.com/fiction/12345"],
    ["https://site.com/my-novel/chapter-4", "site.com/my-novel"],
    ["https://site.com/my-novel/chapter-5/", "site.com/my-novel"],
    ["https://site.com/my-novel-chapter-4", "site.com/my-novel"],
    ["https://site.com/novel/my-novel-chapter-5-the-duel.html", "site.com/novel/my-novel"],
    ["https://site.com/novel/my-novel-volume-2-chapter-5", "site.com/novel/my-novel"],
    ["https://site.com/my-novel/98765-chapter-4", "site.com/my-novel"],
    ["https://site.com/chapter-4/", "site.com"],
    ["https://www.wattpad.com/1234567-my-novel-chapter-4", "wattpad.com/my-novel"],
    ["https://site.com/100-days-chapter-4", "site.com/100-days"],
    ["https://site.com/novel/2346355-revenge", "site.com/novel/2346355-revenge"],
    ["https://site.com/the-last-chapter", "site.com/the-last-chapter"],
    ["https://blog.com/2024/05/novel-a-chapter-4", "blog.com/novel-a"],
    ["https://blog.com/2024/06/12/novel-a-chapter-5/", "blog.com/novel-a"],
    ["https://blog.com/2024/05/novel-b-chapter-9", "blog.com/novel-b"],
    ["https://blog.com/2024/05/about-me", "blog.com/2024/05"],
    ["https://site.com/", "site.com"],
    ["not a url", "unknown"],
  ])("%s -> %s", (url, key) => {
    expect(deriveNovelKey(url)).toBe(key);
  });
  it("applies overrides to every chapter", () => {
    const overrides = { "site.com/my-novel": "My Novel" };
    expect(resolveNovelKey("https://site.com/my-novel/chapter-9", overrides)).toBe("My Novel");
    expect(resolveNovelKey("https://site.com/constructor", {})).toBe("site.com/constructor");
  });
});
