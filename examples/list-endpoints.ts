// List the endpoints (devices and services) your account can see.
//
//   npm run build
//   PORTOS_ACCESS_TOKEN=... node --experimental-strip-types examples/list-endpoints.ts
import { PortOS } from '@portpowered/portos';

const accessToken = process.env['PORTOS_ACCESS_TOKEN'];
if (!accessToken) {
  console.error('set PORTOS_ACCESS_TOKEN');
  process.exit(1);
}

const portos = new PortOS({ accessToken, userAgent: 'list-endpoints-example' });

let n = 0;
for await (const ep of portos.endpoints.list({ maxResults: 50 })) {
  console.log(`${ep.type.padEnd(16)} ${ep.name.value}`);
  if (++n === 20) break;
}
console.log(`${n} endpoint(s) shown`);
