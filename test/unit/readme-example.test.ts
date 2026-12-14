import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PortOS, type Clock } from '../../src/index.ts';

test('finds the lights: asserts the request and returns a canned response', async () => {
  const fetch = async (url: string, init: RequestInit): Promise<Response> => {
    assert.equal(init.method, 'POST');
    assert.equal(new URL(url).pathname, '/endpoint-query');
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer test-token');
    assert.deepEqual(JSON.parse(String(init.body)).query, { match: { key: 'type', value: 'LIGHT' } });
    return Response.json({ results: [{ id: 'e1', type: 'LIGHT', name: { type: 'PLAIN', value: 'Lamp' } }] });
  };
  const portos = new PortOS({ accessToken: 'test-token', fetch });
  const lights = await portos.endpoints.query({ type: 'LIGHT' });
  assert.deepEqual(lights.map((light) => light.name.value), ['Lamp']);
});

test('retries on a fake clock, so the test never waits', async () => {
  const slept: number[] = [];
  const clock: Clock = { now: () => 0, sleep: async (ms) => void slept.push(ms) };
  const answers = [new Response(null, { status: 503, headers: { 'Retry-After': '2' } }), Response.json({ results: [] })];
  const fetch = async (): Promise<Response> => answers.shift()!;
  const portos = new PortOS({ accessToken: 'test-token', fetch, clock, timeoutMs: 0 }); // timeouts run on the clock too
  await portos.api.endpoints.listEndpoints();
  assert.deepEqual(slept, [2000]); // waited exactly what Retry-After asked for
});
