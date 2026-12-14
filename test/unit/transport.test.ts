import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ApiError, CONTRACT_VERSION, PortosApi, PortosTimeoutError, SDK_VERSION, Transport, type AuthProvider } from '../../src/index.ts';
import { apiError, fakeClock, fakeFetch, json } from './fakes.ts';

const base = { baseUrl: 'https://api.test/', timeoutMs: 0, random: () => 0 };
const query = { query: { match: { key: 'type', value: 'LIGHT' } } };
const turnOn = { target: { type: 'ENDPOINT', id: 'e1' }, message: { header: { namespace: 'n', name: 'turn-on', version: '1.0' }, body: {} } } as const;

test('builds the request: path, query, headers', async () => {
  const f = fakeFetch(() => json({ results: [] }), () => new Response(null, { status: 200 }));
  const api = new PortosApi(new Transport({ ...base, auth: 'tok', fetch: f.fetch, clock: fakeClock(), userAgent: 'app/1' }));
  await api.endpoints.listEndpoints({ type: 'LIGHT', expand: ['interfaces.attributes'], maxResults: 5 });
  const c = f.calls[0]!;
  assert.equal(c.url, 'https://api.test/endpoints?type=LIGHT&maxResults=5&expand=interfaces.attributes');
  assert.equal(c.method, 'GET');
  assert.equal(c.headers.get('authorization'), 'Bearer tok');
  assert.equal(c.headers.get('idempotency-key'), null);
  const client = `portos-js/${SDK_VERSION} contract/${CONTRACT_VERSION} app/1`;
  assert.equal(c.headers.get('x-portos-client'), client);
  assert.equal(c.headers.get('user-agent'), client);

  await api.subscriptions.deleteSubscription({ namespace: 'port1', principalType: 'principals', principalId: 'a b', subscriptionId: 's/1', ifMatch: '"v1"' });
  const d = f.calls[1]!;
  assert.equal(d.url, 'https://api.test/port1/principals/a%20b/subscriptions/s%2F1');
  assert.equal(d.method, 'DELETE');
  assert.equal(d.headers.get('if-match'), '"v1"');
});

test('sends JSON bodies and omits the token on auth:none operations', async () => {
  const f = fakeFetch(() => json({ id: 'r1', status: 'QUEUED' }), () => json({ keys: [] }));
  const api = new PortosApi(new Transport({ ...base, auth: 'tok', fetch: f.fetch, clock: fakeClock() }));
  const res = await api.messages.upsertMessageRequest(turnOn);
  assert.equal(res.id, 'r1');
  assert.equal(f.calls[0]!.headers.get('content-type'), 'application/json');
  assert.deepEqual(JSON.parse(f.calls[0]!.body!), turnOn);
  await api.oauthFlows.getJWKS();
  assert.equal(f.calls[1]!.headers.get('authorization'), null);
});

test('decodes the Error schema into ApiError and does not retry a non-idempotent 500', async () => {
  const f = fakeFetch(() => apiError(500, 'INTERNAL', 'INTERNAL_SERVER_ERROR', 'boom'));
  const api = new PortosApi(new Transport({ ...base, fetch: f.fetch, clock: fakeClock() }));
  const err = await api.endpoints.endpointQuery(query).catch((e: unknown) => e);
  assert.ok(err instanceof ApiError);
  assert.deepEqual([err.status, err.code, err.family, err.message, err.operationId], [500, 'INTERNAL', 'INTERNAL_SERVER_ERROR', 'boom', 'endpointQuery']);
  assert.equal(f.calls.length, 1);
});

test('retries idempotent requests on 503 honoring Retry-After, then succeeds', async () => {
  const clock = fakeClock();
  const f = fakeFetch(
    () => apiError(503, 'UNAVAILABLE', 'SERVICE_UNAVAILABLE', 'later', { 'Retry-After': '2' }),
    () => apiError(502, 'BAD_GATEWAY', 'BAD_GATEWAY', 'x'),
    () => json({ results: [{ id: 'e1' }] }),
  );
  const api = new PortosApi(new Transport({ ...base, fetch: f.fetch, clock }));
  const res = await api.endpoints.listEndpoints();
  assert.equal(res.results.length, 1);
  assert.deepEqual(clock.sleeps, [2000, 500]); // Retry-After, then backoff step 2 (1000 ms, jitter 0 -> half)
});

test('a request that is neither idempotent nor keyed is never retried; an auto-keyed write is', async () => {
  const unkeyed = { ...base, autoIdempotencyKey: false };
  const f = fakeFetch(() => apiError(429, 'RATE_LIMITED', 'RATE_LIMIT', 'slow'));
  const api = new PortosApi(new Transport({ ...unkeyed, fetch: f.fetch, clock: fakeClock() }));
  await assert.rejects(api.endpoints.endpointQuery(query), (e: unknown) => e instanceof ApiError && e.status === 429);
  assert.equal(f.calls.length, 1);

  const clock = fakeClock();
  const g = fakeFetch(() => apiError(503, 'U', 'SERVICE_UNAVAILABLE', 'down'), () => json({ results: [] }));
  const api2 = new PortosApi(new Transport({ ...base, fetch: g.fetch, clock }));
  await api2.endpoints.endpointQuery(query);
  assert.equal(g.calls.length, 2);
  assert.equal(g.calls[0]!.headers.get('idempotency-key'), g.calls[1]!.headers.get('idempotency-key'));
  assert.deepEqual(clock.sleeps, [250]);
});

test('gives up after maxRetries and when Retry-After exceeds the cap', async () => {
  const f = fakeFetch(() => apiError(503, 'U', 'SERVICE_UNAVAILABLE', 'down'));
  const api = new PortosApi(new Transport({ ...base, fetch: f.fetch, clock: fakeClock(), retry: { maxRetries: 1 } }));
  await assert.rejects(api.endpoints.listEndpoints(), (e: unknown) => e instanceof ApiError && e.status === 503);
  assert.equal(f.calls.length, 2);

  const g = fakeFetch(() => apiError(429, 'R', 'RATE_LIMIT', 'wait', { 'Retry-After': '3600' }));
  const api2 = new PortosApi(new Transport({ ...base, fetch: g.fetch, clock: fakeClock() }));
  await assert.rejects(api2.endpoints.listEndpoints(), ApiError);
  assert.equal(g.calls.length, 1);
});

test('retries network errors only for idempotent or keyed requests', async () => {
  const boom = () => Promise.reject(new TypeError('fetch failed'));
  const f = fakeFetch(boom, () => json({ results: [] }));
  const api = new PortosApi(new Transport({ ...base, fetch: f.fetch, clock: fakeClock() }));
  await api.endpoints.listEndpoints();
  assert.equal(f.calls.length, 2);

  const g = fakeFetch(boom);
  const api2 = new PortosApi(new Transport({ ...base, autoIdempotencyKey: false, fetch: g.fetch, clock: fakeClock() }));
  await assert.rejects(api2.endpoints.endpointQuery(query), TypeError);
  assert.equal(g.calls.length, 1);
});

test('times out an attempt with PortosTimeoutError', async () => {
  const hang = (_: unknown, signal: AbortSignal | undefined) =>
    new Promise<Response>((_, reject) => signal?.addEventListener('abort', () => reject(signal.reason)));
  const f = fakeFetch(hang);
  const api = new PortosApi(new Transport({ ...base, timeoutMs: 1000, retry: { maxRetries: 0 }, fetch: f.fetch, clock: fakeClock() }));
  await assert.rejects(api.endpoints.listEndpoints(), (e: unknown) => e instanceof PortosTimeoutError && e.timeoutMs === 1000);
});

test('a 401 invalidates the token once and retries with a fresh one', async () => {
  let n = 0;
  const invalidated: string[] = [];
  const auth: AuthProvider = { getToken: async () => `t${++n}`, invalidate: (t) => void invalidated.push(t) };
  const f = fakeFetch(() => apiError(401, 'UNAUTHORIZED', 'AUTHENTICATION', 'expired'), () => json({ results: [] }));
  const api = new PortosApi(new Transport({ ...base, auth, fetch: f.fetch, clock: fakeClock() }));
  await api.endpoints.listEndpoints();
  assert.deepEqual(invalidated, ['t1']);
  assert.equal(f.calls[1]!.headers.get('authorization'), 'Bearer t2');
});

test('an aborted signal stops the call', async () => {
  const f = fakeFetch(() => json({}));
  const api = new PortosApi(new Transport({ ...base, fetch: f.fetch, clock: fakeClock() }));
  const ctrl = new AbortController();
  ctrl.abort(new Error('stop'));
  await assert.rejects(api.endpoints.listEndpoints({}, { signal: ctrl.signal }), /stop/);
  assert.equal(f.calls.length, 0);
});

test('writes get one generated Idempotency-Key, kept across retries; explicit keys win; ETags are exposed', async () => {
  let n = 0;
  const newIdempotencyKey = () => `k${++n}`;
  const f = fakeFetch(
    () => apiError(503, 'U', 'SERVICE_UNAVAILABLE', 'down'),
    () => json({ id: 'r1', status: 'QUEUED' }, 200, { ETag: '"e1"' }),
    () => json({ id: 's', etag: 'x' }),
  );
  const api = new PortosApi(new Transport({ ...base, fetch: f.fetch, clock: fakeClock(), newIdempotencyKey }));
  let etag: string | null = null;
  await api.messages.upsertMessageRequest(turnOn, {}, { onResponse: (_s, h) => void (etag = h.get('etag')) });
  assert.deepEqual(f.calls.map((c) => c.headers.get('idempotency-key')), ['k1', 'k1']);
  assert.equal(etag, '"e1"');
  await api.endpointSimulators.upsertSimulator({ name: { type: 'PLAIN', value: 'x' }, device_type: 'LIGHT' }, { idempotencyKey: 'mine' });
  assert.equal(f.calls[2]!.headers.get('idempotency-key'), 'mine');
});
