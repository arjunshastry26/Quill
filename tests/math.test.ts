import {
  EMBEDDING_DIMENSIONS,
  cosineSimilarity,
  dotProduct,
  estimateTokens,
  normalizeVector,
  toEmbedding,
} from "@charviz/shared";
import { describe, expect, it } from "vitest";

describe("dotProduct", () => {
  it("multiplies and sums", () => {
    expect(dotProduct([1, 2, 3], [4, 5, 6])).toBe(32);
    expect(dotProduct([], [])).toBe(0);
  });
  it("rejects mismatched lengths", () => {
    expect(() => dotProduct([1], [1, 2])).toThrow(RangeError);
  });
});

describe("normalizeVector", () => {
  it("scales to unit length without changing the input", () => {
    const input = [3, 4];
    const unit = normalizeVector(input);
    expect(unit[0]).toBeCloseTo(0.6);
    expect(unit[1]).toBeCloseTo(0.8);
    expect(input).toEqual([3, 4]);
  });
  it("leaves zero and already-unit vectors alone", () => {
    expect(Array.from(normalizeVector([0, 0]))).toEqual([0, 0]);
    expect(Array.from(normalizeVector([1, 0]))).toEqual([1, 0]);
  });
});

describe("cosineSimilarity", () => {
  it("ignores magnitude", () => {
    expect(cosineSimilarity([1, 1], [5, 5])).toBeCloseTo(1);
    expect(cosineSimilarity([1, 0], [0, 3])).toBe(0);
    expect(cosineSimilarity([1, 0], [-2, 0])).toBe(-1);
  });
  it("returns 0 for zero vectors and rejects mismatched lengths", () => {
    expect(cosineSimilarity([0, 0], [1, 2])).toBe(0);
    expect(() => cosineSimilarity([1, 2], [1])).toThrow(RangeError);
  });
});

describe("toEmbedding", () => {
  it("requires 768 finite values and normalizes them", () => {
    const vector = new Array<number>(EMBEDDING_DIMENSIONS).fill(1);
    const embedding = toEmbedding(vector);
    expect(embedding.byteLength).toBe(3072);
    expect(dotProduct(embedding, embedding)).toBeCloseTo(1);
    expect(() => toEmbedding([1, 2])).toThrow(RangeError);
    vector[5] = Number.NaN;
    expect(() => toEmbedding(vector)).toThrow(RangeError);
  });
});

it("estimates tokens", () => {
  expect(estimateTokens("")).toBe(0);
  expect(estimateTokens("abcde")).toBe(2);
});
