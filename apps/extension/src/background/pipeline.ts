import {
  ART_STYLES,
  MAX_CONTEXT_CHARS,
  MAX_MATCHED_PROFILES,
  MAX_PASSAGE_CHARS,
  MAX_PREVIOUS_PORTRAITS,
  MAX_PROMPT_CHARS,
  MIN_SELECTION_CHARS,
  RECIPE_VERSION,
  TRAIT_KEYS,
  UNSPECIFIED,
  cosineSimilarity,
  evaluateGate,
  toEmbedding,
} from "@charviz/shared";
import type {
  CharacterRecord,
  CharacterTraits,
  PipelineInput,
  PipelineResult,
  PipelineSkip,
  PipelineState,
  PipelineStep,
  SeenOutcome,
  SeenParagraphRecord,
  Settings,
  StepStatus,
} from "@charviz/shared";
import {
  getCharacter,
  getCharactersByNovel,
  getSeen,
  putCharacter,
  putSeen,
  seenKey,
} from "../db/charvizDb";
import { ApiClientError } from "../lib/apiClient";
import type { CharvizApi } from "../lib/apiClient";
import { normalizeText, sha256Hex, shouldSkipParagraph } from "../lib/filter";
import { base64ToBlob, blobToDataUrl, dataUrlToBlob } from "../lib/image";

export interface PipelineDeps {
  api: CharvizApi;
  settings: Settings;
  images: {
    toStorageWebp(blob: Blob): Promise<Blob>;
    toEditJpeg(blob: Blob): Promise<Blob>;
  };
  /** Called with a new immutable state after every step. */
  publish(state: PipelineState): void;
}

export interface RunOptions {
  /** The run that is already on screen for this request. */
  runId?: string;
  /** Skips the local filter, seen cache, Prism gate and duplicate check. */
  bypassChecks?: boolean;
  /** Ignores matching characters and requires a new one. */
  forceNew?: boolean;
  /** A character whose portrait must be used as the edit reference. */
  referenceId?: string | null;
  /** When Auto-Scan was switched on here. Older verdicts only count if they still hold. */
  switchedOnAt?: number | undefined;
}

const EDIT_LEAD =
  "Keeping the same character face, hair, and build from the reference portrait, update their appearance so they are now";

/** Ends a run early with an explanation. */
class SkipRun extends Error {
  readonly skip: PipelineSkip;
  constructor(skip: PipelineSkip) {
    super(skip.message);
    this.skip = skip;
  }
}

/** Holds the evolving state of one run and publishes each change. */
class Run {
  state: PipelineState;
  private readonly deps: PipelineDeps;
  private active: PipelineStep = "filter";

  constructor(state: PipelineState, deps: PipelineDeps) {
    this.state = state;
    this.deps = deps;
  }

  update(patch: Partial<PipelineState>): void {
    this.state = { ...this.state, ...patch };
    this.deps.publish(this.state);
  }

  step(step: PipelineStep, status: StepStatus): void {
    if (status === "running") this.active = step;
    this.update({ steps: { ...this.state.steps, [step]: status } });
  }

  finish(error?: unknown): PipelineState {
    if (error === undefined) {
      this.update({ status: "done" });
    } else if (error instanceof SkipRun) {
      this.step(this.active, "skipped");
      this.update({ status: "skipped", skip: error.skip });
    } else {
      const known = error instanceof ApiClientError;
      this.step(this.active, "error");
      this.update({
        status: "error",
        error: {
          message: error instanceof Error ? error.message : String(error),
          code: known ? error.code : "PIPELINE_FAILED",
          retryable: known ? error.retryable : true,
          step: this.active,
        },
      });
    }
    return this.state;
  }
}

export function initialState(
  input: PipelineInput,
  runId: string = crypto.randomUUID(),
): PipelineState {
  return {
    runId,
    status: "running",
    steps: {
      filter: "pending",
      gate: "pending",
      embed: "pending",
      extract: "pending",
      render: "pending",
    },
    input,
    result: null,
    skip: null,
    error: null,
  };
}

export function randomSeed(): number {
  return crypto.getRandomValues(new Uint32Array(1))[0] as number;
}

/** Makes letters equal that a case-insensitive Unicode regex treats as equal. */
function foldCase(text: string): string {
  return text.toLowerCase().toUpperCase();
}

function matchesName(text: string, foldedText: string, name: string): boolean {
  const trimmed = normalizeText(name);
  if (!trimmed) return false;
  // Compiling the Unicode pattern takes ~1 ms, so rule out names absent after case folding first.
  if (!foldedText.includes(foldCase(trimmed))) return false;
  const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, "iu").test(text);
}

/** Case-insensitive whole-word search that also works for non-ASCII names. */
export function mentionsName(text: string, name: string): boolean {
  return matchesName(text, foldCase(text), name);
}

export interface RankedCharacter {
  character: CharacterRecord;
  similarity: number;
  named: boolean;
}

/** Characters worth considering for a passage: those named in it, then the most similar. */
export function rankCandidates(
  text: string,
  embedding: Float32Array,
  characters: CharacterRecord[],
  matchThreshold: number,
): RankedCharacter[] {
  const foldedText = text ? foldCase(text) : "";
  return characters
    .map((character) => ({
      character,
      similarity:
        character.embedding.length === embedding.length
          ? cosineSimilarity(embedding, character.embedding)
          : 0,
      named: foldedText ? matchesName(text, foldedText, character.name) : false,
    }))
    .filter((entry) => entry.named || entry.similarity >= matchThreshold)
    .sort((a, b) => Number(b.named) - Number(a.named) || b.similarity - a.similarity)
    .slice(0, MAX_MATCHED_PROFILES);
}

/** Names the saved characters a passage could match, and changes when one of them does. */
export function candidateKey(ranked: RankedCharacter[]): string {
  return ranked.map(({ character }) => `${character.id}@${character.updatedAt}`).join(" ");
}

function isSpecified(value: string): boolean {
  const normalized = value.trim().toLowerCase();
  return normalized !== "" && normalized !== UNSPECIFIED;
}

/** Applies an update without letting an unspecified value erase something already known. */
export function mergeTraits(known: CharacterTraits, incoming: CharacterTraits): CharacterTraits {
  const merged = { ...known };
  for (const key of TRAIT_KEYS) {
    if (isSpecified(incoming[key])) merged[key] = incoming[key];
  }
  return merged;
}

/** Adds edited traits to a prompt, shortening the original text rather than the edits. */
export function applyTraitEdits(
  prompt: string,
  before: CharacterTraits,
  after: CharacterTraits,
): string {
  const changes = TRAIT_KEYS.filter(
    (key) => after[key].trim() !== before[key].trim() && isSpecified(after[key]),
  ).map((key) => `${key}: ${after[key].trim()}`);
  if (changes.length === 0) return prompt.trim().slice(0, MAX_PROMPT_CHARS);
  const suffix = ` Corrected details that override the above: ${changes.join("; ")}.`.slice(
    0,
    MAX_PROMPT_CHARS / 2,
  );
  return prompt.trim().slice(0, MAX_PROMPT_CHARS - suffix.length) + suffix;
}

async function renderInto(
  run: Run,
  deps: PipelineDeps,
  result: PipelineResult,
  useReference: boolean,
): Promise<void> {
  run.step("render", "running");
  let inputImage: Blob | undefined;
  if (useReference && result.matchedCharacterId) {
    const reference = await getCharacter(result.matchedCharacterId);
    if (reference) {
      // Once this update is saved, the look it started from is the previous portrait.
      const alreadySaved = result.savedCharacterId === reference.id;
      const source = (alreadySaved && reference.previousBlobs[0]) || reference.imageBlob;
      inputImage = await deps.images.toEditJpeg(source);
    }
  }
  const response = await deps.api.render({
    prompt: result.imagePrompt,
    seed: result.seed,
    inputImage,
  });
  const webp = await deps.images.toStorageWebp(
    base64ToBlob(response.imageBase64, response.mimeType),
  );
  run.update({
    result: { ...result, imageDataUrl: await blobToDataUrl(webp), isEdit: response.isEdit },
  });
  run.step("render", "done");
}

export async function markSeen(
  input: PipelineInput,
  outcome: SeenOutcome,
  characterId?: string,
): Promise<void> {
  await putSeen({
    key: seenKey(input.novelKey, await sha256Hex(input.text)),
    novelKey: input.novelKey,
    outcome,
    ...(characterId === undefined ? {} : { characterId }),
    createdAt: Date.now(),
    version: RECIPE_VERSION,
  });
}

const SEEN_MESSAGES: Record<SeenOutcome, string> = {
  skipped_gate: "This paragraph was scanned before and had no clear character description",
  skipped_extract: "This paragraph was scanned before and had too little visual detail",
  duplicate: "This paragraph was scanned before and repeats a known character",
  visualized: "This paragraph has already been visualized",
};

/**
 * Switching Auto-Scan on means "look at this page", so a paragraph whose portrait is gone is
 * painted again. "Nothing here" and a character who is still bookmarked need no second look.
 */
async function stillHolds(seen: SeenParagraphRecord, switchedOnAt?: number): Promise<boolean> {
  if (switchedOnAt === undefined || seen.createdAt >= switchedOnAt) return true;
  if (seen.version !== RECIPE_VERSION) return false;
  if (seen.characterId) return (await getCharacter(seen.characterId)) !== undefined;
  return seen.outcome === "skipped_gate" || seen.outcome === "skipped_extract";
}

async function checkPassage(run: Run, options: RunOptions): Promise<void> {
  const { input } = run.state;
  run.step("filter", "running");
  if (input.text.length < MIN_SELECTION_CHARS || input.text.length > MAX_PASSAGE_CHARS) {
    throw new SkipRun({
      kind: "filter",
      message: `Select between ${MIN_SELECTION_CHARS} and ${MAX_PASSAGE_CHARS} characters`,
      canOverride: false,
    });
  }
  // A manual highlight is an explicit request, so only its length is checked.
  if (input.mode === "manual" || options.bypassChecks) {
    run.step("filter", "done");
    return;
  }
  const verdict = shouldSkipParagraph(input.text);
  if (verdict.skip) {
    throw new SkipRun({ kind: "filter", message: verdict.reason, canOverride: true });
  }
  const seen = await getSeen(seenKey(input.novelKey, await sha256Hex(input.text)));
  if (seen && (await stillHolds(seen, options.switchedOnAt))) {
    throw new SkipRun({
      kind: "seen",
      message: SEEN_MESSAGES[seen.outcome],
      characterId: seen.characterId,
      canOverride: true,
    });
  }
  run.step("filter", "done");
}

async function runGate(run: Run, deps: PipelineDeps, options: RunOptions): Promise<void> {
  const { input } = run.state;
  if (input.mode === "manual" || options.bypassChecks) {
    run.step("gate", "bypassed");
    return;
  }
  run.step("gate", "running");
  const gate = await deps.api.gate(input.text);
  const decision = evaluateGate(gate.answers, deps.settings);
  if (!decision.pass) {
    await markSeen(input, "skipped_gate");
    throw new SkipRun({ kind: "gate", message: decision.reason, canOverride: true });
  }
  run.step("gate", "done");
}

interface Matches {
  embedding: Float32Array;
  candidates: CharacterRecord[];
  /** See `PipelineResult.candidates`. */
  key: string | undefined;
}

async function findCandidates(
  run: Run,
  deps: PipelineDeps,
  options: RunOptions,
): Promise<Matches> {
  const { input } = run.state;
  run.step("embed", "running");
  const response = await deps.api.embed(input.text);
  const embedding = toEmbedding(response.embedding);
  const characters = await getCharactersByNovel(input.novelKey);

  if (input.mode === "auto" && !options.bypassChecks) {
    const closest = rankCandidates("", embedding, characters, -1)[0];
    if (closest && closest.similarity >= deps.settings.dedupSimThreshold) {
      await markSeen(input, "duplicate", closest.character.id);
      throw new SkipRun({
        kind: "duplicate",
        message: `Duplicate of ${closest.character.name} (sim ${closest.similarity.toFixed(2)})`,
        characterId: closest.character.id,
        canOverride: true,
      });
    }
  }

  const reference = options.referenceId ? await getCharacter(options.referenceId) : undefined;
  if (reference) {
    run.step("embed", "done");
    return { embedding, candidates: [reference], key: undefined };
  }
  const ranked = rankCandidates(
    input.text,
    embedding,
    characters,
    deps.settings.matchSimThreshold,
  );
  run.step("embed", "done");
  return {
    embedding,
    candidates: options.forceNew ? [] : ranked.map((entry) => entry.character),
    key: candidateKey(ranked),
  };
}

async function extract(
  run: Run,
  deps: PipelineDeps,
  options: RunOptions,
  { embedding, candidates, key }: Matches,
): Promise<PipelineResult> {
  const { input } = run.state;
  run.step("extract", "running");
  const { data } = await deps.api.extract({
    passage: input.text,
    context: input.context.slice(0, MAX_CONTEXT_CHARS),
    artStyle: ART_STYLES[deps.settings.artStyle].directive,
    matchedProfiles: candidates.map(({ id, name, traits }) => ({ id, name, traits })),
    forceNew: options.forceNew === true,
  });

  if (data.mode === "skip") {
    if (input.mode === "auto") await markSeen(input, "skipped_extract");
    throw new SkipRun({
      kind: "extract",
      message: "The passage has too little visual detail for a portrait",
      canOverride: true,
    });
  }

  let matched = candidates.find((candidate) => candidate.id === data.matched_character_id);
  let imagePrompt = data.image_prompt;
  if (!matched && options.referenceId && candidates[0]) {
    // The reader chose this reference explicitly, so it wins over the model's reading.
    matched = candidates[0];
    imagePrompt = `${EDIT_LEAD} as follows. ${imagePrompt}`.slice(0, MAX_PROMPT_CHARS);
  }
  const result: PipelineResult = {
    mode: matched ? "update" : "new",
    matchedCharacterId: matched?.id ?? null,
    matchedName: matched?.name ?? null,
    name: matched?.name ?? data.character_name,
    traits: matched ? mergeTraits(matched.traits, data.traits) : data.traits,
    imagePrompt,
    artStyle: deps.settings.artStyle,
    embedding: Array.from(embedding),
    imageDataUrl: null,
    seed: randomSeed(),
    isEdit: false,
    savedCharacterId: null,
    savedSeed: null,
    candidates: key,
  };
  run.update({ result });
  run.step("extract", "done");
  return result;
}

/** Runs filter, gate, embed, match, extract and render for one passage. Never rejects. */
export async function runPipeline(
  rawInput: PipelineInput,
  options: RunOptions,
  deps: PipelineDeps,
): Promise<PipelineState> {
  const input = { ...rawInput, text: normalizeText(rawInput.text) };
  const run = new Run(initialState(input, options.runId), deps);
  try {
    await checkPassage(run, options);
    await runGate(run, deps, options);
    const matches = await findCandidates(run, deps, options);
    const result = await extract(run, deps, options, matches);
    await renderInto(run, deps, result, result.mode === "update");
    await markSeen(run.state.input, "visualized");
    return run.finish();
  } catch (error) {
    return run.finish(error);
  }
}

export interface RegenerateRequest {
  name: string;
  traits: CharacterTraits;
  imagePrompt: string;
  useReference: boolean;
}

/** Renders an existing extraction again with a new seed and the reader's edits. Never rejects. */
export async function regenerate(
  state: PipelineState,
  request: RegenerateRequest,
  deps: PipelineDeps,
): Promise<PipelineState> {
  const previous = state.result;
  if (!previous) throw new Error("There is no portrait to regenerate");
  const result: PipelineResult = {
    ...previous,
    name: request.name.trim() || previous.name,
    traits: request.traits,
    imagePrompt: applyTraitEdits(
      request.imagePrompt.trim() || previous.imagePrompt,
      previous.traits,
      request.traits,
    ),
    seed: randomSeed(),
  };
  const run = new Run({ ...state, status: "running", error: null, skip: null }, deps);
  try {
    await renderInto(run, deps, result, request.useReference);
    await markSeen(state.input, "visualized", result.savedCharacterId ?? undefined);
    return run.finish();
  } catch (error) {
    // Keep the last good portrait, with the edits that were just attempted.
    run.update({
      result: { ...result, seed: previous.seed, imageDataUrl: previous.imageDataUrl },
    });
    return run.finish(error);
  }
}

/** Stores a result in the Codex, creating a character or updating the matched one. */
export async function saveResult(
  state: PipelineState,
  edits: { name: string; traits: CharacterTraits },
): Promise<PipelineState> {
  const { result, input } = state;
  if (!result?.imageDataUrl) throw new Error("There is no portrait to save yet");
  const targetId = result.savedCharacterId ?? result.matchedCharacterId;
  const existing = targetId ? await getCharacter(targetId) : undefined;
  const now = Date.now();
  const sameImage = result.savedCharacterId !== null && result.savedSeed === result.seed;
  const name = edits.name.trim() || result.name;

  const character: CharacterRecord =
    existing && sameImage
      ? // Only renamed. The bookmark can have a newer portrait by now, which must stay.
        { ...existing, name, updatedAt: now }
      : {
          id: existing?.id ?? crypto.randomUUID(),
          novelKey: existing?.novelKey ?? input.novelKey,
          name,
          traits: edits.traits,
          embedding: Float32Array.from(result.embedding),
          imageBlob: dataUrlToBlob(result.imageDataUrl),
          previousBlobs: existing
            ? [existing.imageBlob, ...existing.previousBlobs].slice(0, MAX_PREVIOUS_PORTRAITS)
            : [],
          sourceQuote: input.text,
          chapter: input.chapter,
          sourceUrl: input.url,
          artStyle: result.artStyle,
          createdAt: existing?.createdAt ?? now,
          updatedAt: now,
        };
  await putCharacter(character);
  await markSeen(input, "visualized", character.id);
  return {
    ...state,
    result: {
      ...result,
      name: character.name,
      traits: character.traits,
      savedCharacterId: character.id,
      savedSeed: result.seed,
    },
  };
}
