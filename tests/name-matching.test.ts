import type { CharacterRecord } from "@charviz/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { rankCandidates } from "../apps/extension/src/background/pipeline";
import { normalizeText } from "../apps/extension/src/lib/filter";

/** No similarity reaches 2, so only a character who is named in the text comes back. */
function mentionsName(text: string, name: string): boolean {
  return rankCandidates(text, zeroEmbedding, [makeCharacter("x", name)], 2).length === 1;
}

/** Reference implementation matching the original regex-only behavior. */
function referenceMentionsName(text: string, name: string): boolean {
  const trimmed = normalizeText(name);
  if (!trimmed) return false;
  const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, "iu").test(text);
}

const zeroEmbedding = new Float32Array(4);

function makeCharacter(id: string, name: string): CharacterRecord {
  return {
    id,
    novelKey: "novel-1",
    name,
    traits: {
      hair: "unspecified",
      eyes: "unspecified",
      outfit: "unspecified",
      build: "unspecified",
      accessories: "unspecified",
      extra: "unspecified",
    },
    embedding: zeroEmbedding,
    imageBlob: new Blob([], { type: "image/webp" }),
    previousBlobs: [],
    sourceQuote: "",
    chapter: "Chapter 1",
    sourceUrl: "https://a.test/n/1",
    artStyle: "painterly",
    createdAt: 0,
    updatedAt: 0,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("fast case-folded name matching", () => {
  it("matches the original regex on normal, Unicode, punctuation, and whitespace edge cases", () => {
    const cases: [string, string, boolean][] = [
      // Normal words and boundaries
      ["Then ETHAN's coat swept past.", "Ethan", true],
      ["The method was flawed.", "Eth", false],
      ["Ethaniel arrived late.", "Ethan", false],
      ["Mary Jane smiled.", "Mary Jane", true],
      ["Mary  Jane smiled.", "Mary   Jane", false],
      // Empty and whitespace
      ["", "Ethan", false],
      ["Ethan smiled.", "", false],
      ["Ethan smiled.", "   \t\n  ", false],
      ["\u00a0Ethan\u00a0", "Ethan", true],
      // Diacritics (precomposed and decomposed)
      ["Élodie smiled.", "élodie", true],
      ["ÉLODIE smiled.", "Élodie", true],
      ["E\u0301lodie smiled.", "e\u0301lodie", true],
      ["E\u0301lodie smiled.", "Élodie", false],
      // Greek sigmas
      ["Σίσυφος pushed the stone.", "σίσυφος", true],
      ["ΣΊΣΥΦΟΣ pushed the stone.", "Σίσυφος", true],
      ["Odysseus is ΟΔΥΣΣΕΥΣ.", "οδυσσευς", true],
      ["The word ends with ς.", "σ", true],
      ["The word ends with ς.", "Σ", true],
      // German sharp s
      ["Die straße war leer.", "Straße", true],
      ["Die STRASSE war leer.", "straße", false],
      ["Großẞ", "ß", false],
      ["Ein ß.", "ẞ", true],
      // Turkish dotted / dotless i
      ["İstanbul grew.", "i\u0307stanbul", false],
      ["İstanbul grew.", "istanbul", false],
      ["ısparta", "I", false],
      // Special Unicode case-fold pairs
      ["\u212Aelvin arrived.", "k", false],
      ["\u212A entered.", "k", true],
      ["\u212Bngstrom", "å", false],
      ["A \u212B mark.", "Å", true],
      ["A ſign.", "s", false],
      ["A ſ.", "s", true],
      ["ﬁnished", "fi", false],
      ["A ǅ and a ǆ.", "ǆ", true],
      // Punctuation and regex metacharacters
      ["Dr. Watson nodded.", "Dr.", true],
      ["O'Neil spoke.", "O'Neil", true],
      ["O’Neil spoke.", "O'Neil", false],
      ["Look at (x) and a+b and [z].", "(x)", true],
      ["Look at (x) and a+b and [z].", "a+b", true],
      ["Look at (x) and a+b and [z].", "[z]", true],
      ["Literal \\d and $ sign.", "\\d", true],
      ["Literal \\d and $ sign.", "$", true],
      // Non-Latin scripts, digits, astral plane, lone surrogate
      ["李雷 walked home.", "李雷", true],
      ["Chapter ٣ began.", "٣", true],
      ["A \u{1F409} roared.", "\u{1F409}", true],
      ["\u{10400} met \u{10428}.", "\u{10428}", true],
      ["\u{10400} met someone.", "\u{10428}", true],
      ["Broken \uD800 surrogate.", "\uD800", true],
    ];

    for (const [text, name, expected] of cases) {
      expect(referenceMentionsName(text, name), `ref: ${JSON.stringify([text, name])}`).toBe(
        expected,
      );
      expect(mentionsName(text, name), `fast: ${JSON.stringify([text, name])}`).toBe(expected);
    }
  });

  it("matches the original regex on 500 deterministic hostile Unicode pairs", () => {
    let seed = 42;
    const rand = (n: number) => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n);
    };
    const pick = <T,>(items: readonly T[]) => items[rand(items.length)] as T;
    const bits = [
      "Ethan",
      "ETHAN",
      "ethan",
      "Élodie",
      "ÉLODIE",
      "E\u0301lodie",
      "Σίσυφος",
      "ΣΊΣΥΦΟΣ",
      "ς",
      "σ",
      "Σ",
      "ß",
      "ẞ",
      "ss",
      "SS",
      "İ",
      "I",
      "ı",
      "i",
      "i\u0307",
      "K",
      "\u212A",
      "k",
      "ſ",
      "s",
      "Å",
      "\u212B",
      "ﬁ",
      "fi",
      "ǅ",
      "ǆ",
      "Dr.",
      "O’Neil",
      "O'Neil",
      "(x)",
      "a+b",
      "[z]",
      "\\d",
      "$",
      "-",
      "—",
      "“",
      "”",
      "1",
      "٣",
      "李",
      "雷",
      "\u{1F409}",
      "\u{10400}",
      "\u{10428}",
      "\uD800",
      " ",
      "  ",
      "\n",
      "\u00a0",
      ".",
      ",",
      "’s",
    ];

    let hits = 0;
    for (let i = 0; i < 500; i += 1) {
      const name = Array.from({ length: 1 + rand(3) }, () => pick(bits)).join(rand(2) ? " " : "");
      const text = Array.from({ length: rand(8) }, () => pick(bits))
        .concat(rand(2) ? [rand(2) ? name : name.toUpperCase()] : [])
        .concat(Array.from({ length: rand(4) }, () => pick(bits)))
        .join(rand(3) ? " " : "");
      const expected = referenceMentionsName(text, name);
      if (expected) hits += 1;
      expect(mentionsName(text, name), JSON.stringify([text, name])).toBe(expected);
    }
    expect(hits).toBeGreaterThan(100);
  });

  it("avoids compiling RegExp when names cannot match after case folding", () => {
    const RealRegExp = globalThis.RegExp;
    const regexCalls: string[] = [];
    const SpyRegExp = function (pattern: string | RegExp, flags?: string) {
      if (typeof pattern === "string" && flags === "iu") {
        regexCalls.push(pattern);
      }
      return new RealRegExp(pattern, flags);
    } as unknown as RegExpConstructor;
    Object.defineProperty(SpyRegExp, "prototype", { value: RealRegExp.prototype });
    vi.stubGlobal("RegExp", SpyRegExp);

    const text = "The rain hammered against the library window while Kael read silently.";
    const absentNames = Array.from({ length: 50 }, (_, i) => `CharacterName${i}`);
    for (const name of absentNames) {
      expect(mentionsName(text, name)).toBe(false);
    }
    expect(regexCalls).toHaveLength(0);

    // rankCandidates with empty text skips both folding and regex completely
    const characters = absentNames.map((name, i) => makeCharacter(String(i), name));
    rankCandidates("", zeroEmbedding, characters, -1);
    expect(regexCalls).toHaveLength(0);

    // rankCandidates with non-empty text skips regex for all absent names
    rankCandidates(text, zeroEmbedding, characters, 0.99);
    expect(regexCalls).toHaveLength(0);

    // Partial-word hit passes pre-filter and compiles regex once to reject the boundary
    expect(mentionsName(text, "lib")).toBe(false);
    expect(regexCalls).toHaveLength(1);

    // Exact match compiles regex once and returns true
    expect(mentionsName(text, "kael")).toBe(true);
    expect(regexCalls).toHaveLength(2);
  });

  it("folds passage text once per rankCandidates call rather than once per character", () => {
    const text = "A quiet passage about a wandering scholar in a grey cloak.";
    const originalToLowerCase = String.prototype.toLowerCase;
    let textFoldCalls = 0;
    vi.spyOn(String.prototype, "toLowerCase").mockImplementation(function (this: string) {
      if (this === text) textFoldCalls += 1;
      return originalToLowerCase.call(this);
    });

    const characters = Array.from({ length: 10 }, (_, i) =>
      makeCharacter(String(i), `AbsentHero${i}`),
    );
    rankCandidates(text, zeroEmbedding, characters, 0.99);
    expect(textFoldCalls).toBe(1);

    // Empty text skips folding completely
    textFoldCalls = 0;
    rankCandidates("", zeroEmbedding, characters, -1);
    expect(textFoldCalls).toBe(0);
  });
});
