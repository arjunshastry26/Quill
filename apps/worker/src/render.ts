import {
  NEURONS_PER_INPUT_IMAGE,
  NEURONS_PER_OUTPUT_TILE,
  RENDER_MODEL,
  TIMEOUTS_MS,
} from "@charviz/shared";
import type { RenderResponse } from "@charviz/shared";
import type { WorkerEnv } from "./env";
import type { ParsedRenderRequest } from "./schemas";
import { ApiError, retryWithBackoff, withTimeout } from "./utils";

export function detectImageMime(base64: string): string {
  const head = atob(base64.slice(0, 24));
  if (head.startsWith("\x89PNG")) return "image/png";
  if (head.startsWith("\xff\xd8\xff")) return "image/jpeg";
  if (head.startsWith("RIFF") && head.slice(8, 12) === "WEBP") return "image/webp";
  return "image/png";
}

export function estimateNeurons(width: number, height: number, isEdit: boolean): number {
  const tiles = Math.ceil(width / 512) * Math.ceil(height / 512);
  const total = tiles * NEURONS_PER_OUTPUT_TILE + (isEdit ? NEURONS_PER_INPUT_IMAGE : 0);
  return Math.round(total * 100) / 100;
}

function buildForm(request: ParsedRenderRequest): FormData {
  const form = new FormData();
  form.append("prompt", request.prompt);
  // Always explicit: the model's default height is 768.
  form.append("width", String(request.width));
  form.append("height", String(request.height));
  if (request.seed !== undefined) form.append("seed", String(request.seed));
  if (request.guidance !== undefined) form.append("guidance", String(request.guidance));
  if (request.input_image_0) {
    const extension = request.input_image_0.type === "image/png" ? "png" : "jpg";
    form.append("input_image_0", request.input_image_0, `reference.${extension}`);
  }
  return form;
}

/** Maps a Workers AI exception to an API error, using the four-digit code Cloudflare embeds. */
function toRenderError(error: unknown): ApiError {
  if (error instanceof ApiError) return error;
  const message = error instanceof Error ? error.message : String(error);
  const rawCode = (error as { code?: unknown } | null)?.code;
  const code = Number(rawCode) || Number(/\b([345]\d{3})\b/.exec(message)?.[1] ?? 0);

  if (code === 3030 || /output has been flagged/i.test(message)) {
    return new ApiError(
      422,
      "CONTENT_FLAGGED",
      "Output was flagged by Cloudflare safety filter. Try editing the prompt wording or disabling reference image.",
    );
  }
  if (code === 4006 || code === 3036 || /daily free allocation/i.test(message)) {
    return new ApiError(
      429,
      "SERVICE_LIMIT_REACHED",
      "CharViz has painted all its portraits for today. They reset at 00:00 UTC.",
    );
  }
  if (code === 3040 || /capacity|rate limit|too many requests/i.test(message)) {
    return new ApiError(429, "RENDER_BUSY", "Workers AI is at capacity. Try again shortly.", {
      retryable: true,
      upstreamStatus: 429,
    });
  }
  return new ApiError(502, "RENDER_FAILED", `Image generation failed: ${message.slice(0, 300)}`, {
    retryable: code === 0 || code >= 5000,
  });
}

/**
 * Whether `text` is nothing but base64. Decoding is native, and about 18 times faster than matching
 * the 2.7 million characters of a 2 MB portrait. It also skips spaces and insists on padding, which
 * the pattern does not, so the pattern still decides whenever the decoded size is not exact.
 */
export function isBase64(text: string): boolean {
  const padding = text.endsWith("==") ? 2 : text.endsWith("=") ? 1 : 0;
  try {
    const exact = (text.length / 4) * 3 - padding;
    if (text.length % 4 === 0 && exact > 0 && atob(text).length === exact) return true;
  } catch {
    // Not decodable as it stands.
  }
  return /^[A-Za-z0-9+/]+={0,2}$/.test(text);
}

async function runModel(env: WorkerEnv, request: ParsedRenderRequest): Promise<string> {
  const result = await withTimeout("Workers AI", TIMEOUTS_MS.render, async (signal) => {
    // FormData does not expose its boundary, so a Response serializes it.
    const formResponse = new Response(buildForm(request));
    const contentType = formResponse.headers.get("content-type");
    if (!formResponse.body || !contentType) {
      throw new Error("Failed to serialize multipart form");
    }
    try {
      return (await env.AI.run(
        RENDER_MODEL,
        { multipart: { body: formResponse.body, contentType } },
        { signal },
      )) as { image?: unknown } | null;
    } catch (error) {
      throw toRenderError(error);
    }
  });

  const image =
    typeof result?.image === "string" ? result.image.replace(/^data:[^,]*,/, "").trim() : "";
  if (image.length < 24 || !isBase64(image)) {
    throw new ApiError(502, "RENDER_BAD_RESPONSE", "Workers AI returned no usable image.", {
      retryable: true,
    });
  }
  return image;
}

export async function renderPortrait(
  env: WorkerEnv,
  request: ParsedRenderRequest,
): Promise<RenderResponse> {
  const imageBase64 = await retryWithBackoff(
    () => runModel(env, request),
    (error) => error instanceof ApiError && error.code === "RENDER_BUSY",
  );
  const isEdit = request.input_image_0 !== undefined;
  return {
    imageBase64,
    mimeType: detectImageMime(imageBase64),
    isEdit,
    estimatedNeurons: estimateNeurons(request.width, request.height, isEdit),
  };
}
