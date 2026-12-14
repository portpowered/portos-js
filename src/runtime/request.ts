/** The fetch signature the SDK uses (any `typeof fetch` fits); inject a fake one in tests. */
export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

/** How generated operations describe one HTTP request to the transport. */
export interface RequestSpec {
  operationId: string;
  method: string;
  /** Path template, e.g. `/{namespace}/{principalType}/{principalId}/subscriptions/{subscriptionId}`. */
  path: string;
  pathParams?: { readonly [name: string]: unknown };
  /** `[name, value, explode?]`; undefined and null values are skipped. */
  query?: readonly (readonly [string, unknown, boolean?])[];
  headers?: { readonly [name: string]: unknown };
  body?: unknown;
  bodyType?: 'json' | 'form';
  /** `none` operations never carry the Authorization header. */
  auth: 'bearer' | 'none';
  /** Idempotent requests are retried on network errors, timeouts and retryable statuses. */
  idempotent: boolean;
  response: 'json' | 'text' | 'blob' | 'none';
}

/** Per-call options every generated method accepts as its last argument. */
export interface RequestOptions {
  /** Cancels the call, including retries and backoff waits. */
  signal?: AbortSignal;
  /** Per-attempt timeout in milliseconds; overrides the client default. 0 disables it. */
  timeoutMs?: number;
  /** Extra headers for this call. */
  headers?: { readonly [name: string]: string };
  /** Overrides the client's retry count for this call. */
  maxRetries?: number;
  /**
   * Idempotency-Key for a write (POST/PUT/PATCH/DELETE). When unset, the transport sends a fresh UUID per call
   * (kept across that call's retries); Port OS requires the header on many writes.
   */
  idempotencyKey?: string;
  /** Receives the status and headers of the successful response (e.g. to read an ETag for If-Match). */
  onResponse?: (status: number, headers: Headers) => void;
}

/** What generated operation groups need from a transport. */
export interface RequestExecutor {
  request<T>(spec: RequestSpec, options?: RequestOptions): Promise<T>;
}
