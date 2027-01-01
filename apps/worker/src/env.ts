/**
 * Hand-written bindings, so the project type-checks without running `wrangler types` first.
 * `worker-configuration.d.ts` holds the generated equivalent.
 */
export interface AiBinding {
  run(
    model: string,
    input: { multipart: { body: ReadableStream; contentType: string } },
    options?: { signal?: AbortSignal },
  ): Promise<unknown>;
}

export interface QuotaNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(url: string, init: RequestInit): Promise<Response> };
}

export interface WorkerEnv {
  AI: AiBinding;
  QUOTA: QuotaNamespace;
  PORTRAITS_PER_USER?: string;
  PORTRAITS_PER_DAY?: string;
  CHECKS_PER_USER?: string;
  CHECKS_PER_DAY?: string;
  SARVAM_API_KEY?: string;
  PROXY_TOKEN?: string;
  ALLOWED_ORIGIN?: string;
  SARVAM_CHAT_URL?: string;
}
