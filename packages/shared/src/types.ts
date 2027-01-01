/* ---------- Codex ---------- */

export interface CharacterTraits {
  hair: string;
  eyes: string;
  outfit: string;
  build: string;
  accessories: string;
  extra: string;
}

export type TraitKey = keyof CharacterTraits;

export interface CharacterRecord {
  id: string;
  novelKey: string;
  name: string;
  traits: CharacterTraits;
  embedding: Float32Array;
  /** Compressed WebP portrait. */
  imageBlob: Blob;
  /** Earlier portraits, newest first, at most two. */
  previousBlobs: Blob[];
  sourceQuote: string;
  chapter: string;
  sourceUrl: string;
  artStyle: string;
  createdAt: number;
  updatedAt: number;
}

export type SeenOutcome = "skipped_gate" | "duplicate" | "visualized" | "skipped_extract";

export interface SeenParagraphRecord {
  key: string;
  novelKey: string;
  outcome: SeenOutcome;
  characterId?: string;
  createdAt: number;
  /** The `RECIPE_VERSION` it was decided with. Missing on records from before versions. */
  version?: number;
}

/* ---------- Worker API ---------- */

export type GateAction = "new_character" | "trait_update" | "ignore";

export interface GateAnswers {
  has_visuals: { type: "noul"; noul: number };
  action: {
    type: "choice";
    choice: GateAction;
    confidence?: number | undefined;
    probabilities: Partial<Record<GateAction, number>>;
  };
  richness: {
    type: "score";
    score: number;
    confidence?: number | undefined;
    legend?: Record<string, string> | undefined;
    probabilities?: Record<string, number> | undefined;
  };
}

export interface GateResponse {
  answers: GateAnswers;
  usage: { input_tokens: number; output_tokens: number };
}

export type EmbedPrefixMode = "similarity" | "document" | "query";

export interface EmbedResponse {
  embedding: number[];
  usage: { prompt_tokens: number; total_tokens: number };
}

export interface MatchedProfile {
  id: string;
  name: string;
  traits: CharacterTraits;
}

export interface ExtractRequest {
  passage: string;
  context?: string | undefined;
  artStyle: string;
  matchedProfiles: MatchedProfile[];
  forceNew?: boolean | undefined;
}

export type ExtractionMode = "new" | "update" | "skip";

export interface CharacterExtraction {
  mode: ExtractionMode;
  matched_character_id: string | null;
  character_name: string;
  traits: CharacterTraits;
  setting_hint: string;
  image_prompt: string;
}

export interface ChatUsage {
  prompt_tokens: number;
  completion_tokens: number;
  cached_tokens: number;
}

export interface ExtractResponse {
  data: CharacterExtraction;
  usage: ChatUsage;
}

/** Fields of the multipart `/render` request. */
export interface RenderRequest {
  prompt: string;
  seed?: number | undefined;
  guidance?: number | undefined;
  width?: number | undefined;
  height?: number | undefined;
  inputImage?: Blob | undefined;
}

export interface RenderResponse {
  imageBase64: string;
  mimeType: string;
  isEdit: boolean;
  estimatedNeurons: number;
}

/** One person's portraits for the current UTC day. */
export interface PortraitQuota {
  used: number;
  limit: number;
  /** Can be lower than `limit - used` when everyone together is close to the daily total. */
  left: number;
  /** Milliseconds since the epoch. */
  resetsAt: number;
}

export interface HealthResponse {
  ok: boolean;
  service: string;
  hasSarvamKey: boolean;
  hasAI: boolean;
  authRequired: boolean;
}

export interface ApiErrorBody {
  error: string;
  code: string;
  retryable: boolean;
  upstreamStatus?: number | undefined;
  requestId: string;
}

/* ---------- Settings ---------- */

export type ArtStyleId =
  | "illustrated_fantasy"
  | "anime_manhwa"
  | "digital_painting"
  | "comic_ink"
  | "charcoal_sketch";

export interface GateThresholds {
  prismNoulMin: number;
  prismChoiceMin: number;
  prismRichnessMin: number;
}

export interface Thresholds extends GateThresholds {
  dedupSimThreshold: number;
  matchSimThreshold: number;
}

export interface Settings extends Thresholds {
  proxyUrl: string;
  proxyToken: string;
  artStyle: ArtStyleId;
  autoSave: boolean;
  theme: "dark" | "light";
  /** Maps an automatically derived novel key to the user's preferred key. */
  novelOverrides: Record<string, string>;
}

/* ---------- Pipeline state ---------- */

export type PipelineStep = "filter" | "gate" | "embed" | "extract" | "render";
export type StepStatus = "pending" | "running" | "done" | "bypassed" | "skipped" | "error";
export type RunMode = "manual" | "auto";

export interface PipelineInput {
  text: string;
  context: string;
  url: string;
  chapter: string;
  novelKey: string;
  mode: RunMode;
  tabId?: number | undefined;
  /** Read in a private window, so it must not be remembered. */
  incognito?: boolean | undefined;
}

export interface PipelineSkip {
  kind: "filter" | "seen" | "gate" | "duplicate" | "extract";
  message: string;
  characterId?: string | undefined;
  /** False when re-running cannot help, such as an empty or oversized selection. */
  canOverride: boolean;
}

export interface PipelineResult {
  mode: "new" | "update";
  matchedCharacterId: string | null;
  matchedName: string | null;
  name: string;
  traits: CharacterTraits;
  imagePrompt: string;
  artStyle: ArtStyleId;
  embedding: number[];
  /** Null when extraction succeeded but rendering did not. */
  imageDataUrl: string | null;
  seed: number;
  isEdit: boolean;
  savedCharacterId: string | null;
  savedSeed: number | null;
  /** Which saved characters could have matched when this was extracted. Missing if the reader chose one. */
  candidates?: string | undefined;
}

export interface PipelineError {
  message: string;
  code: string;
  retryable: boolean;
  step: PipelineStep;
}

export interface PipelineState {
  runId: string;
  status: "running" | "done" | "skipped" | "error";
  steps: Record<PipelineStep, StepStatus>;
  input: PipelineInput;
  result: PipelineResult | null;
  skip: PipelineSkip | null;
  error: PipelineError | null;
}

export interface AutoScanStats {
  enabled: boolean;
  scanned: number;
  skipped: number;
  queued: number;
  /** False when the page has no text to read, such as a chapter shown as images. */
  readable: boolean;
  /** When the reader switched it on, and for which novel. */
  switchedOn?: { novelKey: string; at: number } | undefined;
}

export interface ExtensionSnapshot {
  current: PipelineState | null;
  /**
   * Runs that were replaced by a newer one, newest first: unsaved portraits, and what the reader
   * asked for that is not finished or has failed.
   */
  history: PipelineState[];
  /** `usedFor` is the passage of the request that is using it right now. */
  pinnedReference: { id: string; name: string; usedFor?: string } | null;
  autoScan: Record<string, AutoScanStats>;
  focusCharacterId: string | null;
  /** Bumped whenever stored characters change, so open panels can reload. */
  codexRevision: number;
}

/* ---------- Runtime messages ---------- */

export interface PassagePayload {
  text: string;
  context: string;
  chapter: string;
}

export type ContentMessage =
  | { type: "CONTENT_READY" }
  | { type: "VISUALIZE_SELECTION"; passage: PassagePayload }
  | { type: "AUTOSCAN_PARAGRAPH"; passage: PassagePayload }
  | { type: "SCAN_STATS"; scanned: number; skipped: number; queued: number; readable: boolean }
  | { type: "OPEN_CHARACTER"; characterId: string };

export type PanelMessage =
  | { type: "RUN_TEXT"; input: PipelineInput }
  | { type: "VISUALIZE_ANYWAY"; runId: string }
  | { type: "FORCE_NEW"; runId: string }
  | {
      type: "REGENERATE";
      runId: string;
      name: string;
      traits: CharacterTraits;
      imagePrompt: string;
      useReference: boolean;
    }
  | { type: "SAVE_RESULT"; runId: string; name: string; traits: CharacterTraits }
  | { type: "RESTORE_RUN"; runId: string }
  | { type: "TOGGLE_AUTOSCAN"; tabId: number; enabled: boolean }
  | { type: "SET_REFERENCE"; characterId: string | null }
  | { type: "CONSUME_FOCUS" }
  | { type: "DELETE_CHARACTER"; characterId: string }
  | { type: "RENAME_NOVEL"; url: string; name: string }
  | { type: "CLEAR_UNSAVED" };

export type BackgroundToContentMessage =
  | { type: "SET_AUTOSCAN"; enabled: boolean }
  | { type: "GET_SELECTION" }
  | { type: "MARK_PARAGRAPH"; mark: ParagraphMark };

export interface ParagraphMark {
  text: string;
  /** A character id, or `pending:<runId>` for a detected but unsaved character. */
  characterId: string;
  name: string;
}

export interface ContentReadyReply {
  autoScan: boolean;
  marks: ParagraphMark[];
}

export interface ScanReply {
  /** True when the paragraph did not lead to a character. */
  skipped: boolean;
  mark: ParagraphMark | null;
  /** True when a failure would repeat for every paragraph, so scanning must stop. */
  stop: boolean;
}

export type MessageReply<T = null> = { ok: true; value: T } | { ok: false; error: string };

/** In a snapshot, `imageDataUrl` is the portrait's session storage key. The panel loads each portrait once. */
export type PortMessage =
  | { type: "SNAPSHOT"; snapshot: ExtensionSnapshot }
  | { type: "SCAN"; autoScan: ExtensionSnapshot["autoScan"] };
