import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  CAPABILITIES,
  CONTRACT_VERSION,
  ErrorCode,
  PortOS,
  SDK_VERSION,
  SPEC_HASH,
  brightness,
  isPowerInterfaceTurnOffMessageEnvelope,
  isPowerInterfaceTurnOnMessageEnvelope,
  parseResourceId,
  power,
  withPath,
  type CapabilityRequestMessage,
  type Endpoint,
} from '../../src/index.ts';
import { fakeClock, fakeFetch, json } from './fakes.ts';

const opts = { baseUrl: 'https://api.test', accessToken: 'tok', timeoutMs: 0, random: () => 0 };

test('SDK_VERSION matches package.json; contract constants are generated', () => {
  const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string };
  assert.equal(SDK_VERSION, pkg.version);
  assert.match(CONTRACT_VERSION, /^\d+\.\d+\.\d+/);
  assert.match(SPEC_HASH, /^sha256:[0-9a-f]{64}$/);
});

test('capability builders carry namespace, name and version; guards tell envelopes apart', () => {
  const off = power.turnOff();
  assert.deepEqual(off, { header: { namespace: 'port1/systems/zero/capability-interfaces/power', name: 'turn-off', version: '1.0' }, body: {} });
  assert.deepEqual(brightness.setBrightness({ brightness: 40 }).body, { brightness: 40 });
  assert.equal(CAPABILITIES['power@1.0'], power);
  const m: CapabilityRequestMessage = off;
  assert.equal(isPowerInterfaceTurnOffMessageEnvelope(m), true);
  assert.equal(isPowerInterfaceTurnOnMessageEnvelope(m), false);
  // open enums: unknown values type-check and round-trip
  const code: ErrorCode = 'SOME_FUTURE_CODE';
  assert.equal(code, 'SOME_FUTURE_CODE');
  assert.equal(ErrorCode.NOT_FOUND, 'NOT_FOUND');
});

test('endpoints.list follows paginationContext.nextToken across pages', async () => {
  const f = fakeFetch(
    () => json({ results: [{ id: 'a' }, { id: 'b' }], paginationContext: { nextToken: 'p2' } }),
    () => json({ results: [], paginationContext: { nextToken: 'p3' } }),
    () => json({ results: [{ id: 'c' }] }),
  );
  const portos = new PortOS({ ...opts, fetch: f.fetch, clock: fakeClock() });
  const ids: string[] = [];
  for await (const ep of portos.endpoints.list({ maxResults: 2 })) ids.push(ep.id);
  assert.deepEqual(ids, ['a', 'b', 'c']);
  assert.deepEqual(f.calls.map((c) => new URL(c.url).search), ['?maxResults=2', '?nextToken=p2&maxResults=2', '?nextToken=p3&maxResults=2']);
});

test('endpoints.query builds an ANDed match query and pages through the body token', async () => {
  const f = fakeFetch(
    () => json({ results: [{ id: 'a' }], paginationContext: { nextToken: 'n' } }),
    () => json({ results: [{ id: 'b' }], paginationContext: { nextToken: 'n' } }), // a repeated token stops
  );
  const portos = new PortOS({ ...opts, fetch: f.fetch, clock: fakeClock() });
  const eps = await portos.endpoints.query({ type: 'LIGHT', name: 'Floor lamp' }, { attributes: true, pageSize: 10 });
  assert.deepEqual(eps.map((e) => e.id), ['a', 'b']);
  assert.deepEqual(JSON.parse(f.calls[0]!.body!), {
    query: { and: [{ match: { key: 'name', value: 'Floor lamp' } }, { match: { key: 'type', value: 'LIGHT' } }] },
    expand: ['interfaces.attributes'],
    paginationContext: { maxResults: 10 },
  });
  assert.equal(JSON.parse(f.calls[1]!.body!).paginationContext.nextToken, 'n');
  assert.equal(f.calls.length, 2);
});

test('control creates a message request on the target and readAttribute decodes the reply', async () => {
  const f = fakeFetch(() => json({ id: 'r1', status: 'SUCCEEDED', results: [], errors: [], deadline: '', syncDeadlineSeconds: 30 }));
  const portos = new PortOS({ ...opts, fetch: f.fetch, clock: fakeClock() });
  const lamp = { id: 'port1/principals/p/endpoints/lamp' };
  const req = await portos.control(lamp, power.turnOn(), { responseType: 'SYNC', wait: true });
  assert.equal(req.status, 'SUCCEEDED');
  assert.equal(f.calls.length, 1); // already final: no wait
  assert.equal(f.calls[0]!.url, 'https://api.test/message-requests');
  assert.ok(f.calls[0]!.headers.get('idempotency-key'));
  assert.deepEqual(JSON.parse(f.calls[0]!.body!), {
    target: { type: 'ENDPOINT', id: lamp.id },
    message: { header: { namespace: power.NAMESPACE, name: 'turn-on', version: '1.0' }, body: {} },
    responseType: 'SYNC',
  });

  const ep = { id: 'e', attributes: [{ namespace: power.NAMESPACE, name: 'power', value: { value: 'ON' } }] } as unknown as Endpoint;
  assert.deepEqual(await portos.readAttribute(ep, power.ATTRIBUTES.power), { value: 'ON' });
  assert.equal(f.calls.length, 1); // no request: the endpoint already had attributes
});

test('control with wait long-polls getMessageRequest with If-None-Match until the request is final', async () => {
  const pending = { id: 'r1', status: 'QUEUED', results: [], errors: [], deadline: '', syncDeadlineSeconds: 30 };
  const f = fakeFetch(
    () => json(pending, 200, { ETag: '"v1"' }),
    () => new Response(null, { status: 304 }),
    () => json({ ...pending, status: 'IN_PROGRESS' }, 200, { ETag: '"v2"' }),
    () => json({ ...pending, status: 'SUCCEEDED' }, 200, { ETag: '"v3"' }),
  );
  const clock = fakeClock();
  const portos = new PortOS({ ...opts, fetch: f.fetch, clock });
  const req = await portos.control('e1', power.turnOff(), { wait: true });
  assert.equal(req.status, 'SUCCEEDED');
  const polls = f.calls.slice(1);
  assert.deepEqual(polls.map((c) => [c.method, new URL(c.url).pathname, c.headers.get('if-none-match'), c.headers.get('prefer')]), [
    ['GET', '/message-requests/r1', '"v1"', 'wait=30'],
    ['GET', '/message-requests/r1', '"v1"', 'wait=30'],
    ['GET', '/message-requests/r1', '"v2"', 'wait=30'],
  ]);
  assert.ok(polls.every((c) => c.headers.get('idempotency-key') === null));
  // Long polls: no client-side poll sleeps; the only timers are each poll's 45 s timeout (wait + 15 s).
  assert.deepEqual(clock.sleeps, [45_000, 45_000, 45_000]);
});

test('simulators.delete reads the current ETag for If-Match', async () => {
  const f = fakeFetch(() => json({ id: 'sim1', etag: 'abc' }, 200, { ETag: '"abc"' }), () => new Response(null, { status: 200 }));
  const portos = new PortOS({ ...opts, fetch: f.fetch, clock: fakeClock() });
  await portos.simulators.delete('sim/1');
  assert.deepEqual(f.calls.map((c) => [c.method, new URL(c.url).pathname]), [['GET', '/endpoint-simulators/sim%2F1'], ['DELETE', '/endpoint-simulators/sim%2F1']]);
  assert.equal(f.calls[1]!.headers.get('if-match'), '"abc"');
  assert.ok(f.calls[1]!.headers.get('idempotency-key'));
});

test('subscriptions.delete maps the subscription id onto path parameters', async () => {
  const f = fakeFetch(() => new Response(null, { status: 204 }));
  const portos = new PortOS({ ...opts, fetch: f.fetch, clock: fakeClock() });
  await portos.subscriptions.delete('port1/principals/p1/subscriptions/s1', { ifMatch: '"t"' });
  assert.equal(f.calls[0]!.url, 'https://api.test/port1/principals/p1/subscriptions/s1');
  assert.equal(f.calls[0]!.headers.get('if-match'), '"t"');
  assert.throws(() => parseResourceId('port1/principals/p1/endpoints/e', 'subscriptions'), TypeError);
});

test('withPath copies instead of mutating', () => {
  const a = { q: 1, paginationContext: { maxResults: 5 } };
  const b = withPath(a, 'paginationContext.nextToken', 't');
  assert.deepEqual(b, { q: 1, paginationContext: { maxResults: 5, nextToken: 't' } });
  assert.deepEqual(a.paginationContext, { maxResults: 5 });
});
