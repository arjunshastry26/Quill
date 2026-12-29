import "fake-indexeddb/auto";
import { DEFAULT_SETTINGS } from "@charviz/shared";
import type {
  CharacterExtraction,
  CharacterTraits,
  GateAnswers,
  PipelineInput,
  PipelineState,
} from "@charviz/shared";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  applyTraitEdits,
  mentionsName,
  mergeTraits,
  regenerate,
  runPipeline,
  saveResult,
} from "../apps/extension/src/background/pipeline";
import type { PipelineDeps } from "../apps/extension/src/background/pipeline";
import {
  deleteCharacter,
  getCharacter,
  getCharactersByNovel,
} from "../apps/extension/src/db/charvizDb";
import { ApiClientError } from "../apps/extension/src/lib/apiClient";
import { normalizeSettings } from "../apps/extension/src/lib/settings";

const traits = (patch: Partial<CharacterTraits> = {}): CharacterTraits => ({
  hair: "unspecified",
  eyes: "unspecified",
  outfit: "unspecified",
  build: "unspecified",
  accessories: "unspecified",
  extra: "unspecified",
  ...patch,
});
const extraction = (patch: Partial<CharacterExtraction> = {}): CharacterExtraction => ({
  mode: "new",
  matched_character_id: null,
  character_name: "Ethan",
  traits: traits({ hair: "disheveled", outfit: "band t-shirt" }),
  setting_hint: "attic",
  image_prompt: "A portrait",
  ...patch,
});
/** A unit vector at a chosen cosine from the first axis. */
const vector = (cosine: number): number[] => {
  const out = new Array<number>(768).fill(0);
  out[0] = cosine;
  out[1] = Math.sqrt(1 - cosine * cosine);
  return out;
};
const answers = (noul = 0.96): GateAnswers => ({
  has_visuals: { type: "noul", noul },
  // A low `confidence` must not affect the decision.
  action: {
    type: "choice",
    choice: "new_character",
    confidence: 0.1,
    probabilities: { new_character: 0.9 },
  },
  richness: { type: "score", score: 3.4, confidence: 0.1 },
});

let novel = 0;
let input: PipelineInput;
const api = {
  quota: vi.fn(),
  gate: vi.fn(),
  embed: vi.fn(),
  extract: vi.fn(),
  render: vi.fn(),
};
const published: PipelineState[] = [];
const deps: PipelineDeps = {
  api,
  settings: DEFAULT_SETTINGS,
  images: {
    toStorageWebp: async (blob) => new Blob([blob], { type: "image/webp" }),
    toEditJpeg: async (blob) => new Blob([blob], { type: "image/jpeg" }),
  },
  publish: (state) => void published.push(state),
};

beforeEach(() => {
  novel += 1;
  published.length = 0;
  input = {
    text: "Ethan emerged in a faded band t-shirt, hair disheveled.",
    context: "",
    url: "https://a.test/n/1",
    chapter: "Chapter 1",
    novelKey: `novel-${novel}`,
    mode: "auto",
  };
  api.gate.mockReset().mockImplementation(async () => ({
    answers: answers(),
    usage: { input_tokens: 1, output_tokens: 0 },
  }));
  api.embed.mockReset().mockImplementation(async () => ({
    embedding: vector(1),
    usage: { prompt_tokens: 1, total_tokens: 1 },
  }));
  api.extract.mockReset().mockImplementation(async () => ({
    data: extraction(),
    usage: { prompt_tokens: 1, completion_tokens: 1, cached_tokens: 0 },
  }));
  api.render.mockReset().mockImplementation(async (request: { inputImage?: Blob }) => ({
    imageBase64: btoa(`image-${api.render.mock.calls.length}`),
    mimeType: "image/png",
    isEdit: request.inputImage !== undefined,
    estimatedNeurons: 104.2,
  }));
});

const runAndSave = async (patch: Partial<PipelineInput> = {}) => {
  const state = await runPipeline({ ...input, ...patch }, {}, deps);
  if (!state.result) throw new Error(`Run failed: ${JSON.stringify(state.error ?? state.skip)}`);
  return saveResult(state, state.result);
};

describe("runPipeline", () => {
  it("skips a paragraph once its character is bookmarked", async () => {
    const state = await runPipeline(input, {}, deps);
    expect(state.status).toBe("done");
    expect(state.result).toMatchObject({ mode: "new", name: "Ethan", isEdit: false });
    expect(published.length).toBeGreaterThan(5);
    await saveResult(state, state.result as NonNullable<typeof state.result>);
    const again = await runPipeline({ ...input, text: ` ${input.text}\n` }, {}, deps);
    expect(again.skip?.kind).toBe("seen");
    expect(api.gate).toHaveBeenCalledOnce();
  });
  it("paints a paragraph again if its portrait was never bookmarked", async () => {
    await runPipeline(input, {}, deps);
    const again = await runPipeline(input, {}, deps);
    expect(again.status).toBe("done");
    expect(api.render).toHaveBeenCalledTimes(2);
  });
  it("stops at the gate and says why", async () => {
    api.gate.mockResolvedValue({ answers: answers(0.42), usage: { input_tokens: 1 } });
    const state = await runPipeline(input, {}, deps);
    expect(state.skip?.message).toBe("Prism probability 0.42 < 0.75");
    expect(api.embed).not.toHaveBeenCalled();
  });
  it("skips Prism for a manual highlight", async () => {
    const state = await runPipeline({ ...input, mode: "manual" }, {}, deps);
    expect(state.steps.gate).toBe("bypassed");
    expect(api.gate).not.toHaveBeenCalled();
  });
  it("stops automatic duplicates but not manual ones", async () => {
    const saved = await runAndSave();
    api.embed.mockResolvedValue({ embedding: vector(0.95), usage: { prompt_tokens: 1 } });
    const text = "Again he emerged in that faded band t-shirt.";
    const auto = await runPipeline({ ...input, text }, {}, deps);
    expect(auto.skip).toMatchObject({
      kind: "duplicate",
      message: "This describes Ethan the way you already bookmarked them",
      characterId: saved.result?.savedCharacterId,
    });
    expect(api.extract).toHaveBeenCalledOnce();
    const manual = await runPipeline({ ...input, text, mode: "manual" }, {}, deps);
    expect(manual.status).toBe("done");
  });
  it("offers a character named in the passage even at low similarity, and edits its portrait", async () => {
    const saved = await runAndSave();
    const id = saved.result?.savedCharacterId as string;
    api.embed.mockResolvedValue({ embedding: vector(0.1), usage: { prompt_tokens: 1 } });
    api.extract.mockResolvedValue({
      data: extraction({
        mode: "update",
        matched_character_id: id,
        traits: traits({ outfit: "leather jacket" }),
      }),
      usage: {},
    });
    const state = await runPipeline(
      { ...input, text: "Ethan stepped into the rain wearing a leather jacket." },
      {},
      deps,
    );
    const request = api.extract.mock.calls[1]?.[0] as { matchedProfiles: object[] };
    expect(request.matchedProfiles).toHaveLength(1);
    expect(Object.keys(request.matchedProfiles[0] as object).sort()).toEqual([
      "id",
      "name",
      "traits",
    ]);
    expect(state.result).toMatchObject({ mode: "update", matchedName: "Ethan", isEdit: true });
    expect(state.result?.traits).toMatchObject({ hair: "disheveled", outfit: "leather jacket" });
    expect((api.render.mock.calls[1]?.[0] as { inputImage: Blob }).inputImage.type).toBe(
      "image/jpeg",
    );
    await saveResult(state, state.result as NonNullable<typeof state.result>);
    expect(await getCharactersByNovel(input.novelKey)).toHaveLength(1);
    expect((await getCharacter(id))?.previousBlobs).toHaveLength(1);
  });
  it("keeps the extraction when rendering fails, so the prompt can be fixed", async () => {
    api.render.mockRejectedValueOnce(new ApiClientError("Flagged", "CONTENT_FLAGGED", false));
    const failed = await runPipeline(input, {}, deps);
    expect(failed).toMatchObject({
      status: "error",
      error: { code: "CONTENT_FLAGGED", step: "render" },
      result: { imageDataUrl: null },
    });
    const fixed = await regenerate(
      failed,
      { name: "Ethan", traits: extraction().traits, imagePrompt: "Safer", useReference: false },
      deps,
    );
    expect(fixed.status).toBe("done");
    expect(api.render.mock.calls[1]?.[0]).toMatchObject({ prompt: "Safer", inputImage: undefined });
  });
});

describe("saveResult", () => {
  it("does not add history when only details change", async () => {
    const saved = await runAndSave();
    const id = saved.result?.savedCharacterId as string;
    await saveResult(saved, { name: "Ethan Cole", traits: traits() });
    expect(await getCharacter(id)).toMatchObject({ name: "Ethan Cole", previousBlobs: [] });
  });
  it("keeps the two most recent earlier portraits", async () => {
    let state = await runAndSave();
    for (let i = 0; i < 3; i += 1) {
      const result = state.result as NonNullable<typeof state.result>;
      state = await regenerate(state, { ...result, useReference: false }, deps);
      state = await saveResult(state, result);
    }
    const character = await getCharacter(state.result?.savedCharacterId as string);
    const texts = await Promise.all((character?.previousBlobs ?? []).map((blob) => blob.text()));
    expect(texts).toEqual(["image-3", "image-2"]);
  });
});

describe("deleteCharacter", () => {
  it("lets Auto-Scan look at the character's paragraph again", async () => {
    const saved = await runAndSave();
    expect((await runPipeline(input, {}, deps)).skip?.kind).toBe("seen");
    await deleteCharacter(saved.result?.savedCharacterId as string);
    expect(await getCharactersByNovel(input.novelKey)).toHaveLength(0);
    expect((await runPipeline(input, {}, deps)).status).toBe("done");
  });
});

describe("helpers", () => {
  it("matches names on word boundaries", () => {
    expect(mentionsName("then ETHAN's coat", "Ethan")).toBe(true);
    expect(mentionsName("The method", "Eth")).toBe(false);
    expect(mentionsName("Élodie smiled", "Élodie")).toBe(true);
    expect(mentionsName("anything", " ")).toBe(false);
  });
  it("never lets an unspecified value erase a trait", () => {
    expect(mergeTraits(traits({ hair: "red" }), traits()).hair).toBe("red");
  });
  it("adds only edited traits to the prompt, within the limit", () => {
    expect(applyTraitEdits("Base", traits(), traits())).toBe("Base");
    const edited = applyTraitEdits("x".repeat(1500), traits(), traits({ eyes: "green" }));
    expect(edited.length).toBeLessThanOrEqual(1500);
    expect(edited).toContain("eyes: green");
  });
  it("discards invalid settings", () => {
    // Versions before 1.2 also stored thresholds and a proxy URL, which no longer apply.
    const stored = { artStyle: "nope", theme: "light", matchSimThreshold: 0.4, proxyUrl: "x" };
    expect(normalizeSettings(stored)).toEqual({ ...DEFAULT_SETTINGS, theme: "light" });
  });
});
