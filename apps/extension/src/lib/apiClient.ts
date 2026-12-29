import type {
  ApiErrorBody,
  EmbedResponse,
  ExtractRequest,
  ExtractResponse,
  GateResponse,
  HealthResponse,
  PortraitQuota,
  RenderRequest,
  RenderResponse,
} from "@charviz/shared";

export class ApiClientError extends Error {
  readonly code: string;
  readonly retryable: boolean;

  constructor(message: string, code: string, retryable: boolean) {
    super(message);
    this.name = "ApiClientError";
    this.code = code;
    this.retryable = retryable;
  }
}

export interface CharvizApi {
  health(): Promise<HealthResponse>;
  quota(): Promise<PortraitQuota>;
  gate(text: string): Promise<GateResponse>;
  embed(text: string): Promise<EmbedResponse>;
  extract(request: ExtractRequest): Promise<ExtractResponse>;
  render(request: RenderRequest): Promise<RenderResponse>;
}

/** The Worker may retry an upstream call once, so each limit covers two attempts and a pause. */
const CLIENT_TIMEOUTS_MS = {
  health: 10_000,
  quota: 10_000,
  gate: 35_000,
  embed: 35_000,
  extract: 65_000,
  render: 95_000,
};

/** What the reader sees, by error code. The Worker's own wording is for whoever runs it. */
const MESSAGES: Record<string, string> = {
  CONTENT_FLAGGED:
    "The image was blocked by a safety filter. Edit the image prompt below, or highlight a different part of the passage.",
  RENDER_BUSY: "CharViz is busy right now. Try again in a moment.",
  UPSTREAM_TIMEOUT: "This took too long. Try again.",
  INVALID_REQUEST: "CharViz could not read this passage. Try highlighting a different part.",
};

function readerMessage({ code, error }: ApiErrorBody): string {
  if (code.endsWith("_LIMIT_REACHED")) return error;
  return MESSAGES[code] ?? `Something went wrong. Try again in a moment. (${code})`;
}

function baseUrl(proxyUrl: string): string {
  const trimmed = proxyUrl.trim().replace(/\/+$/, "");
  if (!trimmed) {
    throw new ApiClientError(
      "Enter your Worker proxy URL in Settings first.",
      "PROXY_NOT_CONFIGURED",
      false,
    );
  }
  if (!/^https?:\/\/[^/\s]+/i.test(trimmed) || !URL.canParse(trimmed)) {
    throw new ApiClientError(
      "The Worker proxy URL must start with http:// or https://.",
      "PROXY_URL_INVALID",
      false,
    );
  }
  return trimmed;
}

function isErrorBody(value: unknown): value is ApiErrorBody {
  const body = value as Partial<ApiErrorBody> | null;
  return typeof body?.error === "string" && typeof body.code === "string";
}

export function createApiClient(config: {
  proxyUrl: string;
  proxyToken: string;
  clientId: string;
}): CharvizApi {
  async function call<T>(path: string, timeoutMs: number, init: RequestInit): Promise<T> {
    const url = `${baseUrl(config.proxyUrl)}${path}?client=${config.clientId}`;
    const headers = new Headers(init.headers);
    if (config.proxyToken) headers.set("authorization", `Bearer ${config.proxyToken}`);

    let response: Response;
    let raw: string;
    try {
      response = await fetch(url, { ...init, headers, signal: AbortSignal.timeout(timeoutMs) });
      raw = await response.text();
    } catch (error) {
      if (error instanceof DOMException && error.name === "TimeoutError") {
        throw new ApiClientError("This took too long. Try again.", "PROXY_TIMEOUT", true);
      }
      throw new ApiClientError(
        "Could not reach CharViz. Check your internet connection and try again.",
        "PROXY_UNREACHABLE",
        true,
      );
    }

    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      throw new ApiClientError(
        `CharViz is not working right now. Try again later. (HTTP ${response.status})`,
        "PROXY_BAD_RESPONSE",
        false,
      );
    }
    if (!response.ok) {
      if (isErrorBody(body)) {
        throw new ApiClientError(readerMessage(body), body.code, body.retryable === true);
      }
      throw new ApiClientError(
        `CharViz is not working right now. Try again later. (HTTP ${response.status})`,
        "PROXY_BAD_RESPONSE",
        response.status >= 500,
      );
    }
    return body as T;
  }

  function postJson<T>(path: string, timeoutMs: number, body: unknown): Promise<T> {
    return call<T>(path, timeoutMs, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  return {
    async health() {
      const health = await call<HealthResponse>("/health", CLIENT_TIMEOUTS_MS.health, {});
      if (health.service !== "charviz-proxy") {
        throw new ApiClientError(
          "This URL is not a CharViz Worker.",
          "PROXY_BAD_RESPONSE",
          false,
        );
      }
      return health;
    },
    quota: () => call("/quota", CLIENT_TIMEOUTS_MS.quota, {}),
    gate: (text) => postJson("/gate", CLIENT_TIMEOUTS_MS.gate, { text }),
    embed: (text) => postJson("/embed", CLIENT_TIMEOUTS_MS.embed, { text }),
    extract: (request) => postJson("/extract", CLIENT_TIMEOUTS_MS.extract, request),
    render(request) {
      const form = new FormData();
      form.append("prompt", request.prompt);
      if (request.seed !== undefined) form.append("seed", String(request.seed));
      if (request.guidance !== undefined) form.append("guidance", String(request.guidance));
      if (request.width !== undefined) form.append("width", String(request.width));
      if (request.height !== undefined) form.append("height", String(request.height));
      if (request.inputImage) form.append("input_image_0", request.inputImage, "reference.jpg");
      return call("/render", CLIENT_TIMEOUTS_MS.render, { method: "POST", body: form });
    },
  };
}
