import type { Clock } from '../../src/index.ts';

export interface Call {
  url: string;
  method: string;
  headers: Headers;
  body: string | undefined;
}

export type Handler = (call: Call, signal: AbortSignal | undefined) => Response | Promise<Response>;

/** A fetch that records calls and answers from a queue of handlers (the last one repeats). */
export function fakeFetch(...handlers: Handler[]) {
  const calls: Call[] = [];
  const fetch = async (input: string, init: RequestInit): Promise<Response> => {
    const call: Call = {
      url: input,
      method: init.method ?? 'GET',
      headers: new Headers(init.headers),
      body: typeof init.body === 'string' ? init.body : undefined,
    };
    calls.push(call);
    const h = handlers[Math.min(calls.length - 1, handlers.length - 1)];
    if (!h) throw new Error('no handler');
    return h(call, init.signal ?? undefined);
  };
  return { fetch, calls };
}

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
}

export function apiError(status: number, code: string, family: string, message: string, headers: Record<string, string> = {}): Response {
  return json({ code, family, message }, status, headers);
}

/** A clock whose sleeps return at once and are recorded. */
export function fakeClock(start = 1_700_000_000_000): Clock & { sleeps: number[]; t: number } {
  const c = {
    t: start,
    sleeps: [] as number[],
    now: () => c.t,
    sleep: async (ms: number, signal?: AbortSignal) => {
      signal?.throwIfAborted();
      c.sleeps.push(ms);
      c.t += ms;
    },
  };
  return c;
}

/** Splits a JWT into its decoded header and claims, the signing input and the signature bytes (no verification). */
export function decodeJwt(jwt: string): { header: Record<string, unknown>; claims: Record<string, unknown>; input: string; signature: Buffer } {
  const [h, c, s] = jwt.split('.') as [string, string, string];
  const b64 = (x: string) => Buffer.from(x, 'base64url');
  return { header: JSON.parse(b64(h).toString()), claims: JSON.parse(b64(c).toString()), input: `${h}.${c}`, signature: b64(s) };
}
