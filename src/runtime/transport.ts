import { DEFAULT_BASE_URL } from '../generated/meta.ts';
import type { AuthProvider, Credential, TokenProvider } from './auth.ts';
import { toAuthProvider } from './auth.ts';
import type { Clock } from './clock.ts';
import { systemClock } from './clock.ts';
import type { DPoP } from './dpop.ts';
import { isUseDPoPNonce } from './dpop.ts';
import { ApiError, PortosTimeoutError } from './errors.ts';
import type { Hooks } from './hooks.ts';
import { observe, requestIdOf } from './hooks.ts';
import type { FetchLike, RequestExecutor, RequestOptions, RequestSpec } from './request.ts';
import { Throttle, type ThrottleOptions } from './throttle.ts';
import { isBrowser, USER_AGENT } from './version.ts';

export type { FetchLike } from './request.ts';

/** When and how long to wait before retrying. */
export interface RetryOptions {
  /** Attempts in total, the first included. Default 3. */
  maxAttempts?: number;
  /** Retries after the first attempt (`maxAttempts - 1`); wins over maxAttempts when both are set. */
  maxRetries?: number;
  /** First backoff step. Default 500 ms. */
  initialDelayMs?: number;
  /** @deprecated Use initialDelayMs. */
  baseDelayMs?: number;
  /** Backoff cap. Default 8 000 ms. */
  maxDelayMs?: number;
  /** Backoff growth per retry. Default 2. */
  multiplier?: number;
  /** Equal jitter (half the step plus a random half). Default true; false waits the full step. */
  jitter?: boolean;
  /** Statuses that are retried. Default 429, 502, 503, 504. */
  retryableStatuses?: readonly number[];
  /** Wait what `Retry-After` asks for instead of the backoff. Default true. */
  respectRetryAfter?: boolean;
  /** A Retry-After longer than this is not waited for; the error is returned. Default 60 000 ms. */
  maxRetryAfterMs?: number;
}

/** The documented retry defaults. */
export const DEFAULT_RETRY: Readonly<Required<Omit<RetryOptions, 'maxRetries' | 'baseDelayMs'>>> = Object.freeze({
  maxAttempts: 3,
  initialDelayMs: 500,
  maxDelayMs: 8_000,
  multiplier: 2,
  jitter: true,
  retryableStatuses: Object.freeze([429, 502, 503, 504]),
  respectRetryAfter: true,
  maxRetryAfterMs: 60_000,
});

/** Status, headers and request id of the response a returned object was decoded from (see {@link responseMeta}). */
export interface ResponseMeta {
  status: number;
  headers: Headers;
  requestId: string | undefined;
}

const META: unique symbol = Symbol.for('portos.response');

/** The response a returned object came from, when it is an object decoded by the SDK. */
export function responseMeta(value: unknown): ResponseMeta | undefined {
  return typeof value === 'object' && value !== null ? (value as { [META]?: ResponseMeta })[META] : undefined;
}

export interface TransportOptions {
  /** Default: the contract's first server, https://api.portoperatingsystem.com. */
  baseUrl?: string;
  /** An access token, a token callback, or an AuthProvider (e.g. RefreshTokenAuth). */
  auth?: string | TokenProvider | AuthProvider;
  /** Per-attempt timeout. Default 30 000 ms; 0 disables it. */
  timeoutMs?: number;
  retry?: RetryOptions;
  /** Client-side limits: max concurrent requests and a requests-per-second token bucket. Default off. */
  throttle?: ThrottleOptions;
  /** Request/response observers for logging and metrics (credential headers redacted). */
  hooks?: Hooks;
  /** Signs DPoP proofs for DPoP-scheme credentials that carry no key of their own (e.g. a static DPoP token). */
  dpop?: DPoP;
  /** Default headers added to every request. */
  headers?: { readonly [name: string]: string };
  /** Appended to the User-Agent / X-Portos-Client value, e.g. `my-app/1.2`. */
  userAgent?: string;
  /**
   * Send `X-Portos-Client` (and `User-Agent`). Default: true outside browsers; false in browsers, where the API's
   * CORS policy does not allow the header.
   */
  clientHeader?: boolean;
  fetch?: FetchLike;
  clock?: Clock;
  /** Jitter source in [0, 1). Default Math.random. */
  random?: () => number;
  /** Send a generated Idempotency-Key on writes (POST/PUT/PATCH/DELETE) that carry none. Default true. */
  autoIdempotencyKey?: boolean;
  /** Generates Idempotency-Key values. Default crypto.randomUUID. */
  newIdempotencyKey?: () => string;
}

type Outcome = { ok: true; value: unknown } | { ok: false; status: number; statusText: string; text: string; headers: Headers };

interface ResolvedRetry {
  maxRetries: number;
  initialDelayMs: number;
  maxDelayMs: number;
  multiplier: number;
  jitter: boolean;
  retryable: ReadonlySet<number>;
  respectRetryAfter: boolean;
  maxRetryAfterMs: number;
}

class NetworkError extends Error {}

/**
 * The HTTP transport: URL building, auth (Bearer and DPoP), timeouts, retries with backoff and Retry-After,
 * throttling, hooks and error decoding. Only idempotent requests and requests carrying an Idempotency-Key are
 * retried: on network errors, timeouts and the retryable statuses (default 429, 502, 503, 504).
 */
export class Transport implements RequestExecutor {
  readonly baseUrl: string;
  readonly #auth: AuthProvider | undefined;
  readonly #fetch: FetchLike;
  readonly #clock: Clock;
  readonly #random: () => number;
  readonly #timeoutMs: number;
  readonly #retry: ResolvedRetry;
  readonly #headers: { readonly [name: string]: string };
  readonly #client: string;
  readonly #clientHeader: boolean;
  readonly #throttle: Throttle | undefined;
  readonly #hooks: Hooks | undefined;
  readonly #dpop: DPoP | undefined;
  readonly #autoKey: boolean;
  readonly #newKey: () => string;

  constructor(opts: TransportOptions = {}) {
    this.baseUrl = (opts.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.#auth = toAuthProvider(opts.auth);
    this.#fetch = opts.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.#clock = opts.clock ?? systemClock;
    this.#random = opts.random ?? Math.random;
    this.#timeoutMs = opts.timeoutMs ?? 30_000;
    const r = opts.retry ?? {};
    this.#retry = {
      maxRetries: r.maxRetries ?? (r.maxAttempts ?? DEFAULT_RETRY.maxAttempts) - 1,
      initialDelayMs: r.initialDelayMs ?? r.baseDelayMs ?? DEFAULT_RETRY.initialDelayMs,
      maxDelayMs: r.maxDelayMs ?? DEFAULT_RETRY.maxDelayMs,
      multiplier: r.multiplier ?? DEFAULT_RETRY.multiplier,
      jitter: r.jitter ?? DEFAULT_RETRY.jitter,
      retryable: new Set(r.retryableStatuses ?? DEFAULT_RETRY.retryableStatuses),
      respectRetryAfter: r.respectRetryAfter ?? DEFAULT_RETRY.respectRetryAfter,
      maxRetryAfterMs: r.maxRetryAfterMs ?? DEFAULT_RETRY.maxRetryAfterMs,
    };
    this.#headers = opts.headers ?? {};
    this.#client = opts.userAgent ? `${USER_AGENT} ${opts.userAgent}` : USER_AGENT;
    this.#clientHeader = opts.clientHeader ?? !isBrowser();
    this.#throttle = opts.throttle && (opts.throttle.maxConcurrent !== undefined || opts.throttle.requestsPerSecond !== undefined) ? new Throttle(opts.throttle, this.#clock) : undefined;
    this.#hooks = opts.hooks;
    this.#dpop = opts.dpop;
    // Token requests of OAuth providers go through this transport's fetch, clock and hooks unless they have their own.
    this.#auth?.attach?.({ fetch: opts.fetch, clock: opts.clock, hooks: opts.hooks });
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
    const retryable = spec.idempotent || idempotencyKey !== undefined || this.#hasIdempotencyKey(spec, options);
    let reauthorized = false;
    let renonced = false;
    for (let attempt = 0; ; attempt++) {
      options.signal?.throwIfAborted();
      const credential = spec.auth === 'bearer' ? await this.#credential(options.signal) : undefined;
      let outcome: Outcome;
      const release = await this.#throttle?.acquire(options.signal);
      try {
        outcome = await this.#attempt(url, spec, credential, idempotencyKey, options, attempt);
      } catch (err) {
        release?.();
        if (options.signal?.aborted) throw err;
        const transient = err instanceof NetworkError || err instanceof PortosTimeoutError;
        if (transient && retryable && attempt < maxRetries) {
          await this.#clock.sleep(this.#backoff(attempt), options.signal);
          continue;
        }
        throw err instanceof NetworkError ? (err.cause ?? err) : err;
      }
      release?.();
      if (outcome.ok) return outcome.value as T;
      if (outcome.status === 401 && credential?.scheme === 'DPoP' && !renonced && isUseDPoPNonce(outcome.headers)) {
        renonced = true; // the nonce was stored from the response; one more try is not a retry
        attempt--;
        continue;
      }
      if (outcome.status === 401 && credential !== undefined && !reauthorized && this.#auth?.invalidate) {
        reauthorized = true;
        this.#auth.invalidate(credential.token);
        attempt--; // a re-authorization is not a retry
        continue;
      }
      if (retryable && attempt < maxRetries) {
        const delay = this.#retryDelay(outcome.status, outcome.headers.get('Retry-After'), attempt);
        if (delay !== undefined) {
          await this.#clock.sleep(delay, options.signal);
          continue;
        }
      }
      throw ApiError.from(outcome.status, outcome.statusText, outcome.text, spec.operationId, outcome.headers);
    }
  }

  async #credential(signal: AbortSignal | undefined): Promise<Credential | undefined> {
    const auth = this.#auth;
    if (!auth) return undefined;
    if (auth.getCredential) return auth.getCredential(signal);
    const token = await auth.getToken(signal);
    return token === undefined ? undefined : { token, scheme: 'Bearer' };
  }

  #hasIdempotencyKey(spec: RequestSpec, options: RequestOptions): boolean {
    const has = (h: { readonly [name: string]: unknown } | undefined): boolean =>
      Object.entries(h ?? {}).some(([k, v]) => k.toLowerCase() === 'idempotency-key' && v !== undefined && v !== null);
    return has(spec.headers) || has(this.#headers) || has(options.headers);
  }

  /** The Idempotency-Key to add to a write (POST/PUT/PATCH/DELETE) that has none, kept across its retries. */
  #idempotencyKey(spec: RequestSpec, options: RequestOptions): string | undefined {
    if (options.idempotencyKey !== undefined) return options.idempotencyKey;
    if (!this.#autoKey || spec.method === 'GET' || spec.method === 'HEAD') return undefined;
    if (this.#hasIdempotencyKey(spec, options)) return undefined;
    return this.#newKey();
  }

  /** The delay before retrying a response, or undefined when it must not be retried. */
  #retryDelay(status: number, retryAfter: string | null, attempt: number): number | undefined {
    if (!this.#retry.retryable.has(status)) return undefined;
    const after = this.#retry.respectRetryAfter ? parseRetryAfter(retryAfter, this.#clock.now()) : undefined;
    if (after === undefined) return this.#backoff(attempt);
    return after > this.#retry.maxRetryAfterMs ? undefined : after;
  }

  /** Exponential backoff, capped; with jitter, half the step plus a random half. */
  #backoff(attempt: number): number {
    const r = this.#retry;
    const step = Math.min(r.maxDelayMs, r.initialDelayMs * r.multiplier ** attempt);
    return r.jitter ? Math.round(step / 2 + (this.#random() * step) / 2) : step;
  }

  async #attempt(
    url: string,
    spec: RequestSpec,
    credential: Credential | undefined,
    idempotencyKey: string | undefined,
    options: RequestOptions,
    attempt: number,
  ): Promise<Outcome> {
    const headers = new Headers();
    headers.set('Accept', spec.response === 'json' ? 'application/json' : '*/*');
    if (this.#clientHeader) {
      headers.set('X-Portos-Client', this.#client);
      headers.set('User-Agent', this.#client);
    }
    for (const [k, v] of Object.entries(this.#headers)) headers.set(k, v);
    for (const [k, v] of Object.entries(spec.headers ?? {})) {
      if (v !== undefined && v !== null) headers.set(k, String(v));
    }
    for (const [k, v] of Object.entries(options.headers ?? {})) headers.set(k, v);
    if (idempotencyKey !== undefined) headers.set('Idempotency-Key', idempotencyKey);
    let dpop: DPoP | undefined;
    if (credential !== undefined) {
      headers.set('Authorization', `${credential.scheme} ${credential.token}`);
      if (credential.scheme === 'DPoP') {
        dpop = credential.dpop ?? this.#dpop;
        if (!dpop) throw new TypeError('a DPoP credential needs a DPoP key: set the client dpop option');
        headers.set('DPoP', await dpop.proof({ method: spec.method, url, accessToken: credential.token }));
      }
    }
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
        res = await observe(this.#hooks, this.#fetch, this.#clock, { operationId: spec.operationId, method: spec.method, url, headers, attempt }, init);
      } catch (err) {
        if (timedOut) throw new PortosTimeoutError(spec.operationId, timeoutMs);
        if (options.signal?.aborted) throw err;
        throw new NetworkError(`${spec.operationId}: request failed`, { cause: err });
      }
      dpop?.rememberNonce(url, res.headers);
      if (!res.ok) {
        return { ok: false, status: res.status, statusText: res.statusText, text: await res.text(), headers: res.headers };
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
          const value: unknown = text === '' ? undefined : JSON.parse(text);
          if (typeof value === 'object' && value !== null) {
            const meta: ResponseMeta = { status: res.status, headers: res.headers, requestId: requestIdOf(res.headers) };
            Object.defineProperty(value, META, { value: meta, enumerable: false });
          }
          return { ok: true, value };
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
