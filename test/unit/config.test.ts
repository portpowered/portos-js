import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ApiError, ClientCredentialsAuth, PortosApi, Transport, responseMeta, type RequestEvent, type ResponseEvent } from '../../src/index.ts';
import { apiError, fakeClock, fakeFetch, json } from './fakes.ts';

const base = { baseUrl: 'https://api.test', timeoutMs: 0 };

test('retry options: attempts, multiplier, no jitter, custom retryable statuses', async () => {
  const clock = fakeClock();
  const f = fakeFetch(() => apiError(500, 'INTERNAL', 'INTERNAL', 'boom'));
  const retry = { maxAttempts: 4, initialDelayMs: 100, multiplier: 3, maxDelayMs: 500, jitter: false, retryableStatuses: [500] };
  const api = new PortosApi(new Transport({ ...base, fetch: f.fetch, clock, retry }));
  await assert.rejects(api.endpoints.listEndpoints(), (e: unknown) => e instanceof ApiError && e.status === 500);
  assert.equal(f.calls.length, 4);
  assert.deepEqual(clock.sleeps, [100, 300, 500]);

  const g = fakeFetch(() => apiError(500, 'INTERNAL', 'INTERNAL', 'boom'));
  await assert.rejects(new PortosApi(new Transport({ ...base, fetch: g.fetch, clock })).endpoints.listEndpoints(), ApiError);
  assert.equal(g.calls.length, 1); // 500 is not retried by default
});

test('throttle: at most maxConcurrent in flight; the token bucket spaces request starts on the clock', async () => {
  const releases: (() => void)[] = [];
  let inFlight = 0;
  let peak = 0;
  const fetch = async () => {
    peak = Math.max(peak, ++inFlight);
    await new Promise<void>((resolve) => releases.push(resolve));
    inFlight--;
    return json({ results: [] });
  };
  const api = new PortosApi(new Transport({ ...base, fetch, clock: fakeClock(), throttle: { maxConcurrent: 2 } }));
  const calls = Promise.all(Array.from({ length: 5 }, () => api.endpoints.listEndpoints()));
  for (let released = 0; released < 5; ) {
    await new Promise((r) => setImmediate(r));
    for (const release of releases.splice(0)) {
      release();
      released++;
    }
  }
  await calls;
  assert.equal(peak, 2);

  const clock = fakeClock();
  const f = fakeFetch(() => json({ results: [] }));
  const rated = new PortosApi(new Transport({ ...base, fetch: f.fetch, clock, throttle: { requestsPerSecond: 2, burst: 1 } }));
  for (let i = 0; i < 3; i++) await rated.endpoints.listEndpoints();
  assert.deepEqual(clock.sleeps, [500, 500]);
});

test('hooks see every attempt and token request with credentials redacted; request ids reach results and errors', async () => {
  const seen: RequestEvent[] = [];
  const done: ResponseEvent[] = [];
  const hooks = { onRequest: (e: RequestEvent) => void seen.push(e), onResponse: (e: ResponseEvent) => void done.push(e) };
  const f = fakeFetch(
    () => json({ access_token: 'secret-at', token_type: 'Bearer', expires_in: 3600 }),
    () => json({ results: [] }, 200, { 'X-Request-ID': 'req-1' }),
    () => apiError(404, 'NOT_FOUND', 'NOT_FOUND', 'gone', { 'X-Request-ID': 'req-2' }),
  );
  const auth = new ClientCredentialsAuth({ clientId: 'c', clientSecret: 'secret', tokenUrl: 'https://auth.test/auth/token' });
  const api = new PortosApi(new Transport({ ...base, auth, fetch: f.fetch, clock: fakeClock(), hooks }));

  const page = await api.endpoints.listEndpoints();
  assert.equal(responseMeta(page)?.requestId, 'req-1');
  assert.deepEqual(Object.keys(page), ['results']); // the metadata is not an enumerable property
  const err = await api.endpoints.listEndpoints({ id: 'x' }).catch((e: unknown) => e);
  assert.ok(err instanceof ApiError && err.requestId === 'req-2');

  assert.deepEqual(seen.map((e) => e.operationId), ['clientCredentials', 'listEndpoints', 'listEndpoints']);
  assert.ok(seen.every((e) => e.headers['authorization'] === '<redacted>'));
  assert.ok(!JSON.stringify([seen, done]).includes('secret'));
  assert.deepEqual(done.map((e) => [e.status, e.requestId]), [[200, undefined], [200, 'req-1'], [404, 'req-2']]);
});

test('default headers, User-Agent suffix and per-request headers and timeouts; clientHeader off for browsers', async () => {
  const f = fakeFetch(() => json({ results: [] }));
  const t = new Transport({ ...base, fetch: f.fetch, clock: fakeClock(), headers: { 'X-Team': 'a' }, userAgent: 'my-app/1.0', clientHeader: false });
  await new PortosApi(t).endpoints.listEndpoints({}, { headers: { 'X-Trace': 't1' }, timeoutMs: 5000 });
  const h = f.calls[0]!.headers;
  assert.deepEqual([h.get('x-team'), h.get('x-trace'), h.get('x-portos-client'), h.get('user-agent')], ['a', 't1', null, null]);
});
