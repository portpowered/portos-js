// Create a simulated light, turn it on and off, read its power state, and delete it.
//
//   npm run build
//   PORTOS_ACCESS_TOKEN=... node --experimental-strip-types examples/control-simulator.ts
import { ApiError, PortOS, power } from '@portpowered/portos';

const accessToken = process.env['PORTOS_ACCESS_TOKEN'];
if (!accessToken) {
  console.error('set PORTOS_ACCESS_TOKEN');
  process.exit(1);
}

const portos = new PortOS({ accessToken, userAgent: 'control-simulator-example' });
const name = `sdk-test-ts-example-${Math.random().toString(36).slice(2, 8)}`;

const sim = await portos.simulators.create({ name: { type: 'PLAIN', value: name }, device_type: 'LIGHT' });
console.log(`created simulator ${name}`);
try {
  const endpointId = sim.associatedEndpointId ?? (await portos.endpoints.query({ name }))[0]?.id;
  if (!endpointId) throw new Error('the simulator has no endpoint yet');

  for (const msg of [power.turnOn(), power.turnOff()]) {
    // A durable message request; `wait` long-polls until it is final.
    const req = await portos.control(endpointId, msg, { wait: true });
    console.log(`${msg.header.name}: ${req.status}`);
    console.log('  power:', await portos.readAttribute(endpointId, power.ATTRIBUTES.power));
  }
} catch (err) {
  if (err instanceof ApiError) console.error(`${err.status} ${err.code}/${err.family}: ${err.message}`);
  throw err;
} finally {
  await portos.simulators.delete(sim.id); // reads the simulator's ETag for If-Match
  console.log(`deleted simulator ${name}`);
}
