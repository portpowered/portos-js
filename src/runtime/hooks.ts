import type { Clock } from './clock.ts';
import type { FetchLike } from './request.ts';

/** Headers whose values hooks never see. */
export const REDACTED_HEADERS: readonly string[] = ['authorization', 'dpop', 'cookie', 'set-cookie', 'proxy-authorization'];

/** One HTTP attempt, as hooks see it. Header values of credentials are replaced by `<redacted>`. */
export interface RequestEvent {
  /** The operation (`listEndpoints`) or OAuth step (`refreshToken`, `deviceToken`). */
  operationId: string;
  method: string;
  url: string;
  headers: Record<string, string>;
  /** 0 for the first attempt. */
  attempt: number;
}

export interface ResponseEvent extends RequestEvent {
  status: number;
  responseHeaders: Record<string, string>;
  /** The server's `X-Request-ID`, if sent. */
  requestId: string | undefined;
  durationMs: number;
}

export interface ErrorEvent extends RequestEvent {
  /** The network error, timeout or abort. */
  error: unknown;
  durationMs: number;
}

/**
 * Observers for logging and metrics. They run for every attempt (retries included) and for token requests.
 * An exception thrown by a hook is ignored.
 */
export interface Hooks {
  onRequest?(event: RequestEvent): void;
  onResponse?(event: ResponseEvent): void;
  onError?(event: ErrorEvent): void;
}

/** A plain-object copy of headers with credential values replaced by `<redacted>`. */
export function redactHeaders(headers: Headers | { readonly [name: string]: string }): Record<string, string> {
  const out: Record<string, string> = {};
  const entries = headers instanceof Headers ? [...headers.entries()] : Object.entries(headers);
  for (const [k, v] of entries) out[k.toLowerCase()] = REDACTED_HEADERS.includes(k.toLowerCase()) ? '<redacted>' : v;
  return out;
}

/** The request id a response carries (`X-Request-ID`), if any. */
export function requestIdOf(headers: Headers): string | undefined {
  return headers.get('x-request-id') ?? headers.get('x-amzn-requestid') ?? headers.get('x-correlation-id') ?? undefined;
}

function safely(f: () => void): void {
  try {
    f();
  } catch {
    // a hook must never break a request
  }
}

/** Runs one fetch, reporting it to the hooks. */
export async function observe(
  hooks: Hooks | undefined,
  fetch: FetchLike,
  clock: Clock,
  info: { operationId: string; method: string; url: string; headers: Headers | { readonly [name: string]: string }; attempt: number },
  init: RequestInit,
): Promise<Response> {
  if (!hooks) return fetch(info.url, init);
  const event: RequestEvent = { operationId: info.operationId, method: info.method, url: info.url, headers: redactHeaders(info.headers), attempt: info.attempt };
  if (hooks.onRequest) safely(() => hooks.onRequest?.(event));
  const start = clock.now();
  try {
    const res = await fetch(info.url, init);
    if (hooks.onResponse) {
      const response: ResponseEvent = {
        ...event,
        status: res.status,
        responseHeaders: redactHeaders(res.headers),
        requestId: requestIdOf(res.headers),
        durationMs: clock.now() - start,
      };
      safely(() => hooks.onResponse?.(response));
    }
    return res;
  } catch (error) {
    if (hooks.onError) safely(() => hooks.onError?.({ ...event, error, durationMs: clock.now() - start }));
    throw error;
  }
}
