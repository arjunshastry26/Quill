import type { ApiErrorBody } from "@charviz/shared";

/** An error that maps directly onto the public error envelope. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryable: boolean;
  readonly upstreamStatus: number | undefined;

  constructor(
    status: number,
    code: string,
    message: string,
    options: { retryable?: boolean; upstreamStatus?: number } = {},
  ) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.retryable = options.retryable ?? false;
    this.upstreamStatus = options.upstreamStatus;
  }
}

export function requestId(): string {
  return crypto.randomUUID();
}

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

export function errorResponse(error: ApiError, id: string): Response {
  const body: ApiErrorBody = {
    error: error.message,
    code: error.code,
    retryable: error.retryable,
    ...(error.upstreamStatus === undefined ? {} : { upstreamStatus: error.upstreamStatus }),
    requestId: id,
  };
  return jsonResponse(body, error.status);
}

/** Runs `operation`, repeating it at most once after 500-1200 ms if `shouldRetry` allows. */
export async function retryWithBackoff<T>(
  operation: () => Promise<T>,
  shouldRetry: (error: unknown) => boolean,
): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (!shouldRetry(error)) throw error;
    await new Promise((resolve) => setTimeout(resolve, 500 + Math.random() * 700));
    return operation();
  }
}

/** Runs `operation` with an abort signal and rejects with a 504 once `timeoutMs` has passed. */
export async function withTimeout<T>(
  label: string,
  timeoutMs: number,
  operation: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const timeoutError = new ApiError(
    504,
    "UPSTREAM_TIMEOUT",
    `${label} did not respond within ${timeoutMs / 1000} seconds.`,
    { retryable: true },
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(timeoutError);
      controller.abort();
    }, timeoutMs);
  });
  try {
    return await Promise.race([operation(controller.signal), deadline]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Compares two strings without leaking the position of the first difference. */
export function safeEqual(a: string, b: string): boolean {
  const encoder = new TextEncoder();
  const left = encoder.encode(a);
  const right = encoder.encode(b);
  let difference = left.length ^ right.length;
  for (let i = 0; i < right.length; i += 1) {
    difference |= (left[i] ?? 0) ^ (right[i] as number);
  }
  return difference === 0;
}
