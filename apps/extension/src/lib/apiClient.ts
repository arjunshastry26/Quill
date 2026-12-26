import type {
  ApiErrorBody,
  EmbedResponse,
  ExtractRequest,
  ExtractResponse,
  GateResponse,
  HealthResponse,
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
  gate(text: string): Promise<GateResponse>;
  embed(text: string): Promise<EmbedResponse>;
  extract(request: ExtractRequest): Promise<ExtractResponse>;
  render(request: RenderRequest): Promise<RenderResponse>;
}

/** The Worker may retry an upstream call once, so each limit covers two attempts and a pause. */
const CLIENT_TIMEOUTS_MS = {
  health: 10_000,
  gate: 35_000,
  embed: 35_000,
  extract: 65_000,
  render: 95_000,
};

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

export function createApiClient(config: { proxyUrl: string; proxyToken: string }): CharvizApi {
  async function call<T>(path: string, timeoutMs: number, init: RequestInit): Promise<T> {
    const url = baseUrl(config.proxyUrl) + path;
    const headers = new Headers(init.headers);
    if (config.proxyToken) headers.set("authorization", `Bearer ${config.proxyToken}`);

    let response: Response;
    let raw: string;
    try {
      response = await fetch(url, { ...init, headers, signal: AbortSignal.timeout(timeoutMs) });
      raw = await response.text();
    } catch (error) {
      if (error instanceof DOMException && error.name === "TimeoutError") {
        throw new ApiClientError("The Worker took too long to respond.", "PROXY_TIMEOUT", true);
      }
      throw new ApiClientError(
        `Could not reach the Worker at ${baseUrl(config.proxyUrl)}. Check the URL in Settings and that the Worker is running.`,
        "PROXY_UNREACHABLE",
        true,
      );
    }

    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      throw new ApiClientError(
        `The proxy URL answered with something other than CharViz data (HTTP ${response.status}). Check the URL in Settings.`,
        "PROXY_BAD_RESPONSE",
        false,
      );
    }
    if (!response.ok) {
      if (isErrorBody(body)) {
        throw new ApiClientError(body.error, body.code, body.retryable === true);
      }
      throw new ApiClientError(
        `The Worker returned HTTP ${response.status}.`,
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
