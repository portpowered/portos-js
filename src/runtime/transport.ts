import { DEFAULT_BASE_URL } from '../generated/meta.ts';
import type { AuthProvider, TokenProvider } from './auth.ts';
import { toAuthProvider } from './auth.ts';
import type { Clock } from './clock.ts';
import { systemClock } from './clock.ts';
import { ApiError, PortosTimeoutError } from './errors.ts';
import type { RequestExecutor, RequestOptions, RequestSpec } from './request.ts';
import { USER_AGENT } from './version.ts';

/** The fetch signature the transport uses; inject a fake one in tests. */
export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export interface RetryOptions {
  /** Retries after the first attempt. Default 2. */
  maxRetries?: number;
  /** First backoff step. Default 500 ms; doubles per retry. */
  baseDelayMs?: number;
  /** Backoff cap. Default 8 000 ms. */
  maxDelayMs?: number;
  /** A Retry-After longer than this is not waited for; the error is returned. Default 60 000 ms. */
  maxRetryAfterMs?: number;
}

export interface TransportOptions {
  /** Default: the contract's first server, https://api.portoperatingsystem.com. */
  baseUrl?: string;
  /** An access token, a token callback, or an AuthProvider (e.g. RefreshTokenAuth). */
  auth?: string | TokenProvider | AuthProvider;
  /** Per-attempt timeout. Default 30 000 ms; 0 disables it. */
  timeoutMs?: number;
  retry?: RetryOptions;
  /** Headers added to every request. */
  headers?: { readonly [name: string]: string };
  /** Appended to the User-Agent / X-Portos-Client value, e.g. `my-app/1.2`. */
  userAgent?: string;
  fetch?: FetchLike;
  clock?: Clock;
  /** Jitter source in [0, 1). Default Math.random. */
  random?: () => number;
  /** Send a generated Idempotency-Key on writes (POST/PUT/PATCH/DELETE) that carry none. Default true. */
  autoIdempotencyKey?: boolean;
  /** Generates Idempotency-Key values. Default crypto.randomUUID. */
  newIdempotencyKey?: () => string;
}

/** Statuses an idempotent request is retried on. */
const RETRYABLE = new Set([408, 429, 500, 502, 503, 504]);

type Outcome = { ok: true; value: unknown } | { ok: false; status: number; statusText: string; text: string; retryAfter: string | null };

class NetworkError extends Error {}

/**
 * The HTTP transport: URL building, auth, timeouts, retries with backoff and Retry-After, and
 * error decoding. Retries: idempotent requests on network errors, timeouts and
 * 408/429/500/502/503/504; other requests only on 429, and on 503 with Retry-After.
 */
export class Transport implements RequestExecutor {
  readonly baseUrl: string;
  readonly #auth: AuthProvider | undefined;
  readonly #fetch: FetchLike;
  readonly #clock: Clock;
  readonly #random: () => number;
  readonly #timeoutMs: number;
  readonly #retry: Required<RetryOptions>;
  readonly #headers: { readonly [name: string]: string };
  readonly #client: string;
  readonly #autoKey: boolean;
  readonly #newKey: () => string;

  constructor(opts: TransportOptions = {}) {
    this.baseUrl = (opts.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.#auth = toAuthProvider(opts.auth);
    this.#fetch = opts.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.#clock = opts.clock ?? systemClock;
    this.#random = opts.random ?? Math.random;
    this.#timeoutMs = opts.timeoutMs ?? 30_000;
    this.#retry = {
      maxRetries: opts.retry?.maxRetries ?? 2,
      baseDelayMs: opts.retry?.baseDelayMs ?? 500,
      maxDelayMs: opts.retry?.maxDelayMs ?? 8_000,
      maxRetryAfterMs: opts.retry?.maxRetryAfterMs ?? 60_000,
    };
    this.#headers = opts.headers ?? {};
    this.#client = opts.userAgent ? `${USER_AGENT} ${opts.userAgent}` : USER_AGENT;
    this.#autoKey = opts.autoIdempotencyKey ?? true;
    this.#newKey = opts.newIdempotencyKey ?? (() => globalThis.crypto.randomUUID());
  }

  /** Builds the absolute URL of a request. */
  url(spec: RequestSpec): string {
    const path = spec.path.replace(/\{([^}]+)\}/g, (_, name: string) => {
      const v = spec.pathParams?.[name];
      if (v === undefined || v === null || v === '') throw new TypeError(`${spec.operationId}: missing path parameter ${name}`);
      return encodeURIComponent(String(v));
    });
    const q = new URLSearchParams();
    for (const [name, value, explode] of spec.query ?? []) appendQuery(q, name, value, explode ?? false);
    const qs = q.toString();
    return this.baseUrl + path + (qs ? `?${qs}` : '');
  }

  async request<T>(spec: RequestSpec, options: RequestOptions = {}): Promise<T> {
    const url = this.url(spec);
    const maxRetries = options.maxRetries ?? this.#retry.maxRetries;
    const idempotencyKey = this.#idempotencyKey(spec, options);
    let reauthorized = false;
    for (let attempt = 0; ; attempt++) {
      options.signal?.throwIfAborted();
      const token = spec.auth === 'bearer' ? await this.#auth?.getToken(options.signal) : undefined;
      let outcome: Outcome;
      try {
        outcome = await this.#attempt(url, spec, token, idempotencyKey, options);
      } catch (err) {
        if (options.signal?.aborted) throw err;
        const transient = err instanceof NetworkError || err instanceof PortosTimeoutError;
        if (transient && spec.idempotent && attempt < maxRetries) {
          await this.#clock.sleep(this.#backoff(attempt), options.signal);
          continue;
        }
        throw err instanceof NetworkError ? (err.cause ?? err) : err;
      }
      if (outcome.ok) return outcome.value as T;
      if (outcome.status === 401 && token !== undefined && !reauthorized && this.#auth?.invalidate) {
        reauthorized = true;
        this.#auth.invalidate(token);
        attempt--; // a re-authorization is not a retry
        continue;
      }
      if (attempt < maxRetries) {
        const delay = this.#retryDelay(spec, outcome.status, outcome.retryAfter, attempt);
        if (delay !== undefined) {
          await this.#clock.sleep(delay, options.signal);
          continue;
        }
      }
      throw ApiError.from(outcome.status, outcome.statusText, outcome.text, spec.operationId);
    }
  }

  /** The Idempotency-Key to add to a write (POST/PUT/PATCH/DELETE) that has none, kept across its retries. */
  #idempotencyKey(spec: RequestSpec, options: RequestOptions): string | undefined {
    if (options.idempotencyKey !== undefined) return options.idempotencyKey;
    if (!this.#autoKey || spec.method === 'GET' || spec.method === 'HEAD') return undefined;
    const has = (h: { readonly [name: string]: unknown } | undefined): boolean =>
      Object.entries(h ?? {}).some(([k, v]) => k.toLowerCase() === 'idempotency-key' && v !== undefined && v !== null);
    if (has(spec.headers) || has(this.#headers) || has(options.headers)) return undefined;
    return this.#newKey();
  }

  /** The delay before retrying a response, or undefined when it must not be retried. */
  #retryDelay(spec: RequestSpec, status: number, retryAfter: string | null, attempt: number): number | undefined {
    const after = parseRetryAfter(retryAfter, this.#clock.now());
    const retryable = spec.idempotent ? RETRYABLE.has(status) : status === 429 || (status === 503 && after !== undefined);
    if (!retryable) return undefined;
    if (after === undefined) return this.#backoff(attempt);
    return after > this.#retry.maxRetryAfterMs ? undefined : after;
  }

  /** Exponential backoff with equal jitter: half the step plus a random half. */
  #backoff(attempt: number): number {
    const step = Math.min(this.#retry.maxDelayMs, this.#retry.baseDelayMs * 2 ** attempt);
    return Math.round(step / 2 + (this.#random() * step) / 2);
  }

  async #attempt(
    url: string,
    spec: RequestSpec,
    token: string | undefined,
    idempotencyKey: string | undefined,
    options: RequestOptions,
  ): Promise<Outcome> {
    const headers = new Headers();
    headers.set('Accept', spec.response === 'json' ? 'application/json' : '*/*');
    headers.set('X-Portos-Client', this.#client);
    // Browsers forbid setting User-Agent; everywhere else it carries the same product tokens.
    if (typeof (globalThis as { document?: unknown }).document === 'undefined') headers.set('User-Agent', this.#client);
    for (const [k, v] of Object.entries(this.#headers)) headers.set(k, v);
    for (const [k, v] of Object.entries(spec.headers ?? {})) {
      if (v !== undefined && v !== null) headers.set(k, String(v));
    }
    for (const [k, v] of Object.entries(options.headers ?? {})) headers.set(k, v);
    if (idempotencyKey !== undefined) headers.set('Idempotency-Key', idempotencyKey);
    if (token !== undefined) headers.set('Authorization', `Bearer ${token}`);
    let body: string | undefined;
    if (spec.body !== undefined) {
      if (spec.bodyType === 'form') {
        headers.set('Content-Type', 'application/x-www-form-urlencoded');
        body = formEncode(spec.body);
      } else {
        headers.set('Content-Type', 'application/json');
        body = JSON.stringify(spec.body);
      }
    }

    const ctrl = new AbortController();
    const onAbort = (): void => ctrl.abort(options.signal?.reason);
    options.signal?.addEventListener('abort', onAbort, { once: true });
    const timeoutMs = options.timeoutMs ?? this.#timeoutMs;
    const timer = new AbortController();
    let timedOut = false;
    if (timeoutMs > 0) {
      this.#clock.sleep(timeoutMs, timer.signal).then(
        () => {
          timedOut = true;
          ctrl.abort(new PortosTimeoutError(spec.operationId, timeoutMs));
        },
        () => {},
      );
    }
    try {
      let res: Response;
      try {
        const init: RequestInit = { method: spec.method, headers, signal: ctrl.signal };
        if (body !== undefined) init.body = body;
        res = await this.#fetch(url, init);
      } catch (err) {
        if (timedOut) throw new PortosTimeoutError(spec.operationId, timeoutMs);
        if (options.signal?.aborted) throw err;
        throw new NetworkError(`${spec.operationId}: request failed`, { cause: err });
      }
      if (!res.ok) {
        return { ok: false, status: res.status, statusText: res.statusText, text: await res.text(), retryAfter: res.headers.get('Retry-After') };
      }
      options.onResponse?.(res.status, res.headers);
      switch (spec.response) {
        case 'none':
          await res.body?.cancel();
          return { ok: true, value: undefined };
        case 'text':
          return { ok: true, value: await res.text() };
        case 'blob':
          return { ok: true, value: await res.blob() };
        default: {
          const text = await res.text();
          return { ok: true, value: text === '' ? undefined : JSON.parse(text) };
        }
      }
    } catch (err) {
      if (timedOut) throw new PortosTimeoutError(spec.operationId, timeoutMs);
      throw err;
    } finally {
      timer.abort();
      options.signal?.removeEventListener('abort', onAbort);
    }
  }
}

/** Shorthand for `new Transport(opts)`. */
export function createTransport(opts: TransportOptions = {}): Transport {
  return new Transport(opts);
}

/** Parses Retry-After (delta seconds or HTTP date) into milliseconds from now. */
export function parseRetryAfter(value: string | null, now: number): number | undefined {
  if (value === null || value.trim() === '') return undefined;
  const v = value.trim();
  if (/^\d+$/.test(v)) return Number(v) * 1000;
  const at = Date.parse(v);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}

function scalar(v: unknown): string {
  return typeof v === 'object' ? JSON.stringify(v) : String(v);
}

function appendQuery(q: URLSearchParams, name: string, value: unknown, explode: boolean): void {
  if (value === undefined || value === null) return;
  if (Array.isArray(value)) {
    const items = value.filter((x) => x !== undefined && x !== null);
    if (items.length === 0) return;
    if (explode) for (const x of items) q.append(name, scalar(x));
    else q.append(name, items.map(scalar).join(','));
    return;
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined && v !== null);
    if (explode) for (const [k, v] of entries) q.append(k, scalar(v));
    else q.append(name, entries.map(([k, v]) => `${k},${scalar(v)}`).join(','));
    return;
  }
  q.append(name, String(value));
}

function formEncode(body: unknown): string {
  const form = new URLSearchParams();
  for (const [k, v] of Object.entries(body as Record<string, unknown>)) {
    if (v === undefined || v === null) continue;
    if (Array.isArray(v)) for (const x of v) form.append(k, scalar(x));
    else form.append(k, scalar(v));
  }
  return form.toString();
}
