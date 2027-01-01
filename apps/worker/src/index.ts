import { MAX_INPUT_IMAGE_BYTES } from "@charviz/shared";
import type { HealthResponse } from "@charviz/shared";
import type { z } from "zod";
import type { WorkerEnv } from "./env";
import { countCheck, readQuota, requireQuota, withPortrait } from "./quota";
import type { WaitUntil } from "./quota";
import { renderPortrait } from "./render";
import {
  embedRequestSchema,
  extractRequestSchema,
  gateRequestSchema,
  renderRequestSchema,
} from "./schemas";
import { embedText, extractCharacter, prismGate } from "./sarvam";
import { ApiError, errorResponse, jsonResponse, safeEqual } from "./utils";

const MAX_JSON_BYTES = 64 * 1024;
const MAX_FORM_BYTES = MAX_INPUT_IMAGE_BYTES + 64 * 1024;

export { QuotaCounter } from "./quota";

type Handler = (request: Request, env: WorkerEnv, waitUntil: WaitUntil) => Promise<unknown>;

/** The value for Access-Control-Allow-Origin, or null when the origin is not allowed. */
function allowedOrigin(request: Request, env: WorkerEnv): string | null {
  const configured = env.ALLOWED_ORIGIN?.trim() || "*";
  if (configured === "*") return "*";
  const origin = request.headers.get("origin");
  const list = configured.split(",").map((entry) => entry.trim().replace(/\/$/, ""));
  return origin !== null && list.includes(origin) ? origin : null;
}

function withCors(response: Response, origin: string | null, id: string): Response {
  const headers = new Headers(response.headers);
  if (origin !== null) headers.set("access-control-allow-origin", origin);
  headers.set("access-control-allow-methods", "GET, POST, OPTIONS");
  headers.set("access-control-allow-headers", "authorization, content-type");
  headers.set("access-control-expose-headers", "x-request-id");
  headers.set("access-control-max-age", "86400");
  headers.set("vary", "Origin");
  headers.set("x-request-id", id);
  return new Response(response.body, { status: response.status, headers });
}

function requireAuth(request: Request, env: WorkerEnv): void {
  if (!env.PROXY_TOKEN) return;
  const token = /^Bearer\s+(.+)$/i.exec(request.headers.get("authorization") ?? "")?.[1] ?? "";
  if (!safeEqual(token.trim(), env.PROXY_TOKEN)) {
    throw new ApiError(
      401,
      "UNAUTHORIZED",
      "Missing or incorrect proxy token. Set it in the CharViz settings.",
    );
  }
}

function validate<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  const detail = parsed.error.issues
    .slice(0, 3)
    .map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`)
    .join("; ");
  throw new ApiError(400, "INVALID_REQUEST", `Invalid request. ${detail}`);
}

/** `min` is a standard option the runtime supports, but its published types leave it out. */
interface FillingReader {
  read(
    view: Uint8Array<ArrayBuffer>,
    options: { min: number },
  ): Promise<{ done: boolean; value?: Uint8Array<ArrayBuffer> }>;
  cancel(): Promise<void>;
}

/**
 * Reads the body, enforcing the limit even when Content-Length is absent or wrong. The runtime fills
 * one buffer, because a plain read enters JavaScript once per 4 KB. The buffer has room for a single
 * byte too many, so an oversized body is refused without holding more of it than that.
 */
async function readBody(request: Request, limit: number): Promise<Uint8Array<ArrayBuffer>> {
  const tooLarge = () =>
    new ApiError(413, "PAYLOAD_TOO_LARGE", `Request body exceeds ${Math.floor(limit / 1024)} KB.`);
  const stated = Number(request.headers.get("content-length") ?? 0);
  if (stated > limit) throw tooLarge();
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader({ mode: "byob" }) as FillingReader;
  let body = new Uint8Array((stated > 0 ? stated : limit) + 1);
  let size = 0;
  while (true) {
    const free = body.subarray(size);
    const { done, value } = await reader.read(free, { min: free.byteLength });
    if (value) {
      // Reading hands the buffer over and returns it inside `value`.
      body = new Uint8Array(value.buffer);
      size += value.byteLength;
    }
    if (size > limit) {
      await reader.cancel();
      throw tooLarge();
    }
    if (done) return body.subarray(0, size);
    if (size === body.byteLength) {
      // Longer than Content-Length said, but still within the limit.
      const larger = new Uint8Array(limit + 1);
      larger.set(body);
      body = larger;
    }
  }
}

async function readJson(request: Request): Promise<unknown> {
  const body = await readBody(request, MAX_JSON_BYTES);
  try {
    return JSON.parse(new TextDecoder().decode(body));
  } catch {
    throw new ApiError(400, "INVALID_JSON", "Request body is not valid JSON.");
  }
}

async function readForm(request: Request): Promise<Record<string, unknown>> {
  const contentType = request.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().startsWith("multipart/form-data")) {
    throw new ApiError(415, "UNSUPPORTED_MEDIA_TYPE", "Expected multipart/form-data.");
  }
  const body = await readBody(request, MAX_FORM_BYTES);
  let form: FormData;
  try {
    form = await new Response(body, { headers: { "content-type": contentType } }).formData();
  } catch {
    throw new ApiError(400, "INVALID_FORM", "Request body is not valid multipart form data.");
  }
  const fields: Record<string, unknown> = {};
  form.forEach((value, key) => {
    fields[key] = value;
  });
  return fields;
}

const POST_ROUTES: Record<string, Handler> = {
  "/gate": async (request, env) => {
    const { text } = validate(gateRequestSchema, await readJson(request));
    await countCheck(request, env);
    return prismGate(env, text);
  },
  "/embed": async (request, env) => {
    const { text, prefixMode } = validate(embedRequestSchema, await readJson(request));
    // Every portrait starts here, so stop before the costlier steps when none are left.
    await Promise.all([requireQuota(request, env), countCheck(request, env)]);
    return embedText(env, text, prefixMode);
  },
  "/extract": async (request, env) => {
    const body = validate(extractRequestSchema, await readJson(request));
    await countCheck(request, env);
    return extractCharacter(env, body);
  },
  "/render": async (request, env, waitUntil) => {
    const body = validate(renderRequestSchema, await readForm(request));
    return withPortrait(request, env, () => renderPortrait(env, body), waitUntil);
  },
};

function health(env: WorkerEnv): HealthResponse {
  return {
    ok: true,
    service: "charviz-proxy",
    hasSarvamKey: Boolean(env.SARVAM_API_KEY),
    hasAI: Boolean(env.AI),
    authRequired: Boolean(env.PROXY_TOKEN),
  };
}

async function route(
  request: Request,
  env: WorkerEnv,
  origin: string | null,
  waitUntil: WaitUntil,
): Promise<Response> {
  const path = new URL(request.url).pathname.replace(/\/+$/, "") || "/";
  if (request.method === "GET" && path === "/health") return jsonResponse(health(env));

  // CORS only hides responses from a page; refuse outright so it cannot spend credits either.
  if (origin === null && request.headers.has("origin")) {
    throw new ApiError(403, "ORIGIN_NOT_ALLOWED", "This origin is not in ALLOWED_ORIGIN.");
  }
  requireAuth(request, env);
  if (request.method === "GET" && path === "/quota") {
    return jsonResponse(await readQuota(request, env));
  }

  const handler = Object.hasOwn(POST_ROUTES, path) ? POST_ROUTES[path] : undefined;
  if (!handler) throw new ApiError(404, "NOT_FOUND", "Unknown route.");
  if (request.method !== "POST") {
    throw new ApiError(405, "METHOD_NOT_ALLOWED", "Use POST for this route.");
  }
  return jsonResponse(await handler(request, env, waitUntil));
}

export default {
  async fetch(
    request: Request,
    env: WorkerEnv,
    ctx?: { waitUntil: WaitUntil },
  ): Promise<Response> {
    const waitUntil: WaitUntil = (work) => ctx?.waitUntil(work);
    const id = crypto.randomUUID();
    const origin = allowedOrigin(request, env);
    if (request.method === "OPTIONS") {
      return withCors(new Response(null, { status: 204 }), origin, id);
    }
    try {
      return withCors(await route(request, env, origin, waitUntil), origin, id);
    } catch (error) {
      if (error instanceof ApiError) return withCors(errorResponse(error, id), origin, id);
      console.error(`[${id}]`, error);
      const internal = new ApiError(500, "INTERNAL_ERROR", "Unexpected error in the CharViz proxy.");
      return withCors(errorResponse(internal, id), origin, id);
    }
  },
};
