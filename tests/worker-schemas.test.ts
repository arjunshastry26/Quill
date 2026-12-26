import { describe, expect, it } from "vitest";
import {
  embedRequestSchema,
  extractRequestSchema,
  gateRequestSchema,
  renderRequestSchema,
} from "../apps/worker/src/schemas";

const traits = { hair: "", eyes: "", outfit: "", build: "", accessories: "", extra: "" };
const profile = { id: "1", name: "Ethan", traits };
const extract = { passage: "text", artStyle: "ink", matchedProfiles: [profile] };
const image = (type: string, size = 10) => new Blob([new Uint8Array(size)], { type });
const accepts = (schema: { safeParse(v: unknown): { success: boolean } }, value: unknown) =>
  schema.safeParse(value).success;

describe("gate and embed", () => {
  it("bounds the text", () => {
    expect(accepts(gateRequestSchema, { text: "a".repeat(4000) })).toBe(true);
    expect(accepts(gateRequestSchema, { text: "a".repeat(4001) })).toBe(false);
    expect(accepts(gateRequestSchema, { text: "  " })).toBe(false);
    expect(accepts(gateRequestSchema, {})).toBe(false);
  });
  it("rejects extra fields", () => {
    expect(accepts(gateRequestSchema, { text: "a", temperature: 1 })).toBe(false);
    expect(accepts(embedRequestSchema, { text: "a", dimensions: 256 })).toBe(false);
  });
  it("defaults and checks the prefix mode", () => {
    expect(embedRequestSchema.parse({ text: "a" }).prefixMode).toBe("similarity");
    expect(accepts(embedRequestSchema, { text: "a", prefixMode: "other" })).toBe(false);
  });
});

describe("extract", () => {
  it("accepts a valid request", () => {
    expect(accepts(extractRequestSchema, { ...extract, context: "c", forceNew: true })).toBe(true);
  });
  it.each([
    ["three profiles", { ...extract, matchedProfiles: [profile, profile, profile] }],
    ["embedding in profile", { ...extract, matchedProfiles: [{ ...profile, embedding: [1] }] }],
    ["long context", { ...extract, context: "c".repeat(2001) }],
    ["long art style", { ...extract, artStyle: "c".repeat(301) }],
    ["long passage", { ...extract, passage: "c".repeat(4001) }],
  ])("rejects %s", (_, value) => {
    expect(accepts(extractRequestSchema, value)).toBe(false);
  });
});

describe("render", () => {
  it("defaults to 1024x1024 and clamps dimensions", () => {
    expect(renderRequestSchema.parse({ prompt: "p" })).toMatchObject({ width: 1024, height: 1024 });
    expect(renderRequestSchema.parse({ prompt: "p", width: "9999", height: "1" })).toMatchObject({
      width: 1920,
      height: 256,
    });
  });
  it("parses numeric strings", () => {
    expect(renderRequestSchema.parse({ prompt: "p", seed: "42", guidance: "3.5" })).toMatchObject({
      seed: 42,
      guidance: 3.5,
    });
    expect(accepts(renderRequestSchema, { prompt: "p", seed: "1.5" })).toBe(false);
    expect(accepts(renderRequestSchema, { prompt: "p", width: "abc" })).toBe(false);
  });
  it("validates the image", () => {
    const limit = 4 * 1024 * 1024;
    const render = (input_image_0: unknown) =>
      accepts(renderRequestSchema, { prompt: "p", input_image_0 });
    expect(render(image("image/jpeg"))).toBe(true);
    expect(render(image("image/png", limit))).toBe(true);
    expect(render(image("image/png", limit + 1))).toBe(false);
    expect(render(image("image/webp"))).toBe(false);
    expect(render("not a file")).toBe(false);
  });
  it("rejects steps and long prompts", () => {
    expect(accepts(renderRequestSchema, { prompt: "p", steps: "4" })).toBe(false);
    expect(accepts(renderRequestSchema, { prompt: "p".repeat(1501) })).toBe(false);
  });
});
