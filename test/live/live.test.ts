// Live tests against production. Skipped unless PORTOS_ACCESS_TOKEN is set. Never print the token.
// Writes touch only a simulator this test creates (sdk-test-ts-<random>) and deletes in `finally`.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PortOS, isFinalStatus, power } from '../../src/index.ts';

const accessToken = process.env['PORTOS_ACCESS_TOKEN'];
const skip = accessToken ? false : 'PORTOS_ACCESS_TOKEN not set';
const portos = new PortOS({ auth: () => accessToken, userAgent: 'portos-js-live-test' });

test('live: sign-in check (listEndpoints)', { skip }, async () => {
  const res = await portos.api.endpoints.listEndpoints({ maxResults: 1 });
  assert.ok(Array.isArray(res.results));
});

test('live: paginated list follows nextToken', { skip }, async () => {
  let n = 0;
  for await (const ep of portos.endpoints.list({ maxResults: 2 })) {
    assert.equal(typeof ep.id, 'string');
    if (++n === 5) break;
  }
  console.log(`listed ${n} endpoint(s) in pages of 2`);
});

test('live: endpoint query', { skip }, async () => {
  let n = 0;
  for await (const ep of portos.endpoints.queryAll({ type: 'LIGHT' }, { pageSize: 5 })) {
    assert.equal(ep.type, 'LIGHT');
    if (++n === 5) break;
  }
  console.log(`query matched ${n} light(s) (first 5 max)`);
});

test('live: simulator create -> control -> delete', { skip }, async () => {
  const name = `sdk-test-ts-${Math.random().toString(36).slice(2, 10)}`;
  const sim = await portos.simulators.create({ name: { type: 'PLAIN', value: name }, device_type: 'LIGHT' });
  try {
    assert.equal(sim.name.value, name);
    const endpointId = sim.associatedEndpointId ?? (await portos.endpoints.query({ name }))[0]?.id;
    assert.ok(endpointId, 'simulator endpoint id');
    for (const msg of [power.turnOn(), power.turnOff()]) {
      const req = await portos.control(endpointId, msg, { responseType: 'FIRE_FORGET', wait: true });
      assert.ok(isFinalStatus(req.status));
      console.log(`${msg.header.name}: ${req.status}, ${req.results.length} result(s), ${req.errors.length} error(s)`);
    }
    const state = await portos.readAttribute(endpointId, power.ATTRIBUTES.power);
    console.log(`power attribute after turn-off: ${JSON.stringify(state)}`);
  } finally {
    await portos.simulators.delete(sim.id);
    console.log('deleted the test simulator');
  }
});
