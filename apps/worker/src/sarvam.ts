import {
  CHAT_MODEL,
  EMBED_PREFIXES,
  EMBEDDING_MODEL,
  EXTRACTION_JSON_SCHEMA,
  EXTRACTION_SYSTEM_PROMPT,
  MAX_COMPLETION_TOKENS,
  MAX_PROMPT_CHARS,
  MAX_TEXT_CHARS,
  PRISM_MODEL,
  PRISM_QUESTIONS,
  SARVAM_CHAT_URL,
  SARVAM_EMBEDDINGS_URL,
  SARVAM_PRISM_URL,
  TIMEOUTS_MS,
  TRAIT_KEYS,
  UNSPECIFIED,
  estimateTokens,
} from "@charviz/shared";
import type {
  CharacterExtraction,
  EmbedPrefixMode,
  EmbedResponse,
  ExtractRequest,
  ExtractResponse,
  GateResponse,
} from "@charviz/shared";
import type { z } from "zod";
import type { WorkerEnv } from "./env";
import {
  MAX_TRAIT_CHARS,
  chatResponseSchema,
  embeddingResponseSchema,
  extractionSchema,
  prismResponseSchema,
} from "./schemas";
import { ApiError, retryWithBackoff, withTimeout } from "./utils";

/** Marks failures where the request never got an HTTP answer. */
class NetworkError extends Error {}

function describeUpstreamError(raw: string): { message: string; code: string } {
  try {
    const parsed = JSON.parse(raw) as {
      error?: { message?: unknown; code?: unknown };
      message?: unknown;
    };
    const message = parsed.error?.message ?? parsed.message;
    return {
      message: typeof message === "string" ? message.slice(0, 300) : "",
      code: typeof parsed.error?.code === "string" ? parsed.error.code : "",
    };
  } catch {
    return { message: "", code: "" };
  }
}

function toApiError(label: string, status: number, raw: string): ApiError {
  const { message, code } = describeUpstreamError(raw);
  const detail = message ? `: ${message}` : ".";
  if (status === 403) {
    return new ApiError(
      403,
      "INVALID_SARVAM_KEY",
      "Sarvam rejected the API key (403). Check the SARVAM_API_KEY secret on the Worker.",
      { upstreamStatus: status },
    );
  }
  if (status === 429) {
    const outOfCredit = code.includes("insufficient_quota");
    return new ApiError(
      429,
      outOfCredit ? "SARVAM_QUOTA_EXCEEDED" : "SARVAM_RATE_LIMITED",
      outOfCredit
        ? "The Sarvam account is out of credits."
        : `Sarvam rate limit reached for ${label}. Wait a moment and try again.`,
      { retryable: !outOfCredit, upstreamStatus: status },
    );
  }
  if (status >= 500) {
    return new ApiError(
      status === 503 ? 503 : 502,
      "UPSTREAM_UNAVAILABLE",
      `${label} is temporarily unavailable${detail}`,
      { retryable: true, upstreamStatus: status },
    );
  }
  return new ApiError(502, "UPSTREAM_REJECTED", `${label} rejected the request${detail}`, {
    upstreamStatus: status,
  });
}

async function callSarvam<T>(
  env: WorkerEnv,
  label: string,
  url: string,
  timeoutMs: number,
  payload: unknown,
  schema: z.ZodType<T>,
): Promise<T> {
  const apiKey = env.SARVAM_API_KEY;
  if (!apiKey) {
    throw new ApiError(
      500,
      "MISSING_SARVAM_KEY",
      "The Worker has no SARVAM_API_KEY secret. Set it with `wrangler secret put SARVAM_API_KEY`.",
    );
  }
  const body = JSON.stringify(payload);

  const attempt = () =>
    withTimeout(label, timeoutMs, async (signal) => {
      let response: Response;
      let raw: string;
      try {
        response = await fetch(url, {
          method: "POST",
          headers: { "api-subscription-key": apiKey, "content-type": "application/json" },
          body,
          signal,
        });
        raw = await response.text();
      } catch (error) {
        throw new NetworkError(error instanceof Error ? error.message : String(error));
      }
      if (!response.ok) throw toApiError(label, response.status, raw);
      return raw;
    });

  let raw: string;
  try {
    raw = await retryWithBackoff(
      attempt,
      (error) =>
        error instanceof NetworkError ||
        (error instanceof ApiError &&
          error.retryable &&
          (error.upstreamStatus === 429 || error.upstreamStatus === 503)),
    );
  } catch (error) {
    if (error instanceof NetworkError) {
      throw new ApiError(502, "UPSTREAM_UNREACHABLE", `Could not reach ${label}.`, {
        retryable: true,
      });
    }
    throw error;
  }

  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    json = undefined;
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) {
    throw new ApiError(502, "UPSTREAM_BAD_RESPONSE", `${label} returned an unexpected response.`, {
      retryable: true,
    });
  }
  return parsed.data;
}

export async function prismGate(env: WorkerEnv, text: string): Promise<GateResponse> {
  const state = text.trim().slice(0, MAX_TEXT_CHARS);
  const result = await callSarvam(
    env,
    "Sarvam Prism",
    SARVAM_PRISM_URL,
    TIMEOUTS_MS.gate,
    { model: PRISM_MODEL, state, questions: PRISM_QUESTIONS },
    prismResponseSchema,
  );
  return {
    answers: result.answers,
    usage: result.usage ?? {
      input_tokens: estimateTokens(state + JSON.stringify(PRISM_QUESTIONS)),
      output_tokens: 0,
    },
  };
}

export async function embedText(
  env: WorkerEnv,
  text: string,
  prefixMode: EmbedPrefixMode,
): Promise<EmbedResponse> {
  // The limit applies to the whole string, prefix included.
  const input = (EMBED_PREFIXES[prefixMode] + text.trim()).slice(0, MAX_TEXT_CHARS - 1);
  const result = await callSarvam(
    env,
    "EmbeddingGemma",
    SARVAM_EMBEDDINGS_URL,
    TIMEOUTS_MS.embed,
    { model: EMBEDDING_MODEL, input },
    embeddingResponseSchema,
  );
  const tokens = estimateTokens(input);
  return {
    embedding: result.data[0]?.embedding ?? [],
    usage: result.usage ?? { prompt_tokens: tokens, total_tokens: tokens },
  };
}

function buildUserMessage(request: ExtractRequest): string {
  return [
    `ART_STYLE:\n${request.artStyle}`,
    `FORCE_NEW: ${request.forceNew === true}`,
    `MATCHED_PROFILES:\n${JSON.stringify(request.matchedProfiles)}`,
    `SURROUNDING_CONTEXT:\n${request.context?.trim() || "(none)"}`,
    `TARGET_PASSAGE:\n${request.passage}`,
  ].join("\n\n");
}

function parseExtraction(content: string): CharacterExtraction {
  const cleaned = content
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "");
  let json: unknown;
  try {
    json = JSON.parse(cleaned);
  } catch {
    json = undefined;
  }
  const parsed = extractionSchema.safeParse(json);
  if (!parsed.success) {
    throw new ApiError(
      502,
      "EXTRACT_INVALID_JSON",
      "The language model returned malformed character data. Try again.",
      { retryable: true },
    );
  }
  return parsed.data;
}

/** A plain portrait prompt, for when the model's own prompt does not fit the final mode. */
function promptFromTraits(extraction: CharacterExtraction, artStyle: string): string {
  const known = (value: string) => value.trim() !== "" && value.toLowerCase() !== UNSPECIFIED;
  const details = TRAIT_KEYS.filter((key) => known(extraction.traits[key])).map(
    (key) => `${key}: ${extraction.traits[key]}`,
  );
  const setting = known(extraction.setting_hint) ? ` Setting: ${extraction.setting_hint}.` : "";
  return `Medium shot portrait of a single character, framed from the waist up. ${details.join("; ")}.${setting} ${artStyle}`;
}

/** Enforces the invariants the caller relies on, whatever the model answered. */
function reconcile(extraction: CharacterExtraction, request: ExtractRequest): CharacterExtraction {
  const result = { ...extraction };

  if (result.mode === "update") {
    const name = result.character_name.trim().toLowerCase();
    const match =
      request.matchedProfiles.find((profile) => profile.id === result.matched_character_id) ??
      request.matchedProfiles.find((profile) => profile.name.trim().toLowerCase() === name);
    if (match) {
      result.matched_character_id = match.id;
    } else {
      // The prompt would refer to a reference portrait that does not exist.
      result.mode = "new";
      result.image_prompt = "";
    }
  }
  if (result.mode === "skip" && request.forceNew) result.mode = "new";
  if (result.mode !== "update") result.matched_character_id = null;
  if (result.mode === "skip") return result;

  const clampTrait = (value: string) => value.trim().slice(0, MAX_TRAIT_CHARS);
  result.traits = {
    hair: clampTrait(result.traits.hair),
    eyes: clampTrait(result.traits.eyes),
    outfit: clampTrait(result.traits.outfit),
    build: clampTrait(result.traits.build),
    accessories: clampTrait(result.traits.accessories),
    extra: clampTrait(result.traits.extra),
  };
  result.character_name = result.character_name.trim().slice(0, 200) || "Unnamed character";
  const prompt = result.image_prompt.trim() || promptFromTraits(result, request.artStyle);
  result.image_prompt = prompt.slice(0, MAX_PROMPT_CHARS);
  return result;
}

export async function extractCharacter(
  env: WorkerEnv,
  request: ExtractRequest,
): Promise<ExtractResponse> {
  const effective = request.forceNew ? { ...request, matchedProfiles: [] } : request;
  const result = await callSarvam(
    env,
    "Sarvam 105B",
    env.SARVAM_CHAT_URL || SARVAM_CHAT_URL,
    TIMEOUTS_MS.extract,
    {
      model: CHAT_MODEL,
      messages: [
        { role: "system", content: EXTRACTION_SYSTEM_PROMPT },
        { role: "user", content: buildUserMessage(effective) },
      ],
      max_tokens: MAX_COMPLETION_TOKENS,
      temperature: 0.2,
      stream: false,
      n: 1,
      response_format: {
        type: "json_schema",
        json_schema: {
          name: "character_extraction",
          strict: true,
          schema: EXTRACTION_JSON_SCHEMA,
        },
      },
    },
    chatResponseSchema,
  );
  const content = result.choices[0]?.message.content ?? "";
  return {
    data: reconcile(parseExtraction(content), effective),
    usage: {
      prompt_tokens: result.usage?.prompt_tokens ?? 0,
      completion_tokens: result.usage?.completion_tokens ?? 0,
      cached_tokens: result.usage?.prompt_tokens_details?.cached_tokens ?? 0,
    },
  };
}
