export interface FetchRetryOptions {
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  retries?: number;
  retryDelayMs?: number;
  /** Retry on transient network errors even for POST when caller provides an Idempotency-Key. */
  retryIdempotentPost?: boolean;
  label?: string;
}

const TRANSIENT_ERROR_CODES = new Set([
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
  "ECONNRESET",
  "ETIMEDOUT",
  "EAI_AGAIN",
  "ENOTFOUND",
  "ECONNREFUSED",
  "EPIPE",
]);

const RETRYABLE_HTTP_STATUSES = new Set([502, 503, 504]);

export function isTransientNetworkError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (err.name === "TimeoutError" || err.name === "AbortError") return true;
  if (err.message.toLowerCase().includes("aborted due to timeout")) return true;
  if (err.message.toLowerCase().includes("fetch failed")) return true;
  const code = (err as Error & { code?: string; cause?: { code?: string } }).code
    ?? (err as Error & { cause?: { code?: string } }).cause?.code;
  return typeof code === "string" && TRANSIENT_ERROR_CODES.has(code);
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getHeader(headers: HeadersInit | undefined, name: string): string | null {
  if (!headers) return null;
  return new Headers(headers).get(name);
}

export async function withDeadline<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    if (typeof timer === "object" && "unref" in timer) {
      timer.unref();
    }
  });
  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function fetchWithTimeoutAndRetry(
  input: string | URL | Request,
  init: RequestInit = {},
  opts: FetchRetryOptions = {},
): Promise<Response> {
  const fetchImpl = opts.fetchFn ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 12_000;
  const maxRetries = Math.max(0, opts.retries ?? 2);
  const retryDelayMs = Math.max(0, opts.retryDelayMs ?? 350);
  const method = (init.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
  const hasIdempotencyKey = Boolean(getHeader(init.headers, "idempotency-key"));
  const canRetryMethod =
    method === "GET" ||
    method === "HEAD" ||
    method === "OPTIONS" ||
    (opts.retryIdempotentPost === true && hasIdempotencyKey);

  const urlText = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  const label = opts.label ?? urlText;

  let lastError: unknown;
  const totalAttempts = canRetryMethod ? maxRetries + 1 : 1;

  for (let attempt = 1; attempt <= totalAttempts; attempt++) {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = init.signal
      ? AbortSignal.any([init.signal, timeoutSignal])
      : timeoutSignal;

    try {
      const res = await fetchImpl(input, { ...init, signal });
      if (
        attempt < totalAttempts &&
        (method === "GET" || method === "HEAD") &&
        RETRYABLE_HTTP_STATUSES.has(res.status)
      ) {
        await res.body?.cancel().catch(() => {});
        await sleep(retryDelayMs * attempt);
        continue;
      }
      return res;
    } catch (err) {
      lastError = err;
      if (init.signal?.aborted) {
        throw err;
      }
      if (attempt < totalAttempts && isTransientNetworkError(err)) {
        await sleep(retryDelayMs * attempt);
        continue;
      }
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(
        `HTTP request failed for ${label} after ${attempt}/${totalAttempts} attempt(s): ${detail}`,
        { cause: err },
      );
    }
  }

  throw lastError instanceof Error ? lastError : new Error(`HTTP request failed for ${label}`);
}

export function createRetryingFetch(
  baseFetch: typeof fetch = fetch,
  opts: Omit<FetchRetryOptions, "fetchFn" | "label"> = {},
): typeof fetch {
  return (input: string | URL | Request, init?: RequestInit): Promise<Response> =>
    fetchWithTimeoutAndRetry(input, init ?? {}, {
      ...opts,
      fetchFn: baseFetch,
      retryIdempotentPost: opts.retryIdempotentPost ?? true,
    });
}
