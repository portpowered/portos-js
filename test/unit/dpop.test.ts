import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { DPoP, OAuthClient, PortosApi, RefreshTokenAuth, Transport, generateDPoPKey, jwkThumbprint, staticToken } from '../../src/index.ts';
import { decodeJwt, fakeClock, fakeFetch, json } from './fakes.ts';


async function verifies(jwt: string): Promise<boolean> {
  const { header, input, signature } = decodeJwt(jwt);
  const key = await crypto.subtle.importKey('jwk', header['jwk'] as JsonWebKey, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  return crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, new Uint8Array(signature), new TextEncoder().encode(input));
}

test('a DPoP proof verifies with its public JWK and carries htm, htu without query, iat, jti and ath', async () => {
  const clock = fakeClock(1_700_000_000_500);
  const key = await generateDPoPKey();
  await assert.rejects(crypto.subtle.exportKey('jwk', key.keyPair.privateKey)); // non-extractable by default
  const dpop = new DPoP({ key, clock });
  const proof = await dpop.proof({ method: 'get', url: 'https://api.test/endpoints?maxResults=1#x', accessToken: 'tok' });
  const { header, claims } = decodeJwt(proof);
  assert.ok(await verifies(proof));
  assert.deepEqual(header, { typ: 'dpop+jwt', alg: 'ES256', jwk: key.publicJwk });
  assert.equal((header['jwk'] as Record<string, unknown>)['d'], undefined);
  assert.deepEqual(
    [claims['htm'], claims['htu'], claims['iat'], claims['ath']],
    ['GET', 'https://api.test/endpoints', 1_700_000_000, createHash('sha256').update('tok').digest('base64url')],
  );
  const again = decodeJwt(await dpop.proof({ method: 'GET', url: 'https://api.test/endpoints' })).claims;
  assert.notEqual(again['jti'], claims['jti']);
  assert.equal(again['ath'], undefined);
  assert.match(await jwkThumbprint(key.publicJwk), /^[A-Za-z0-9_-]{43}$/);
});

test('resource requests: DPoP scheme with a proof; a use_dpop_nonce 401 is retried once with the nonce', async () => {
  const dpop = new DPoP({ clock: fakeClock() });
  const f = fakeFetch(
    () => json({ error: 'use_dpop_nonce' }, 401, { 'WWW-Authenticate': 'DPoP error="use_dpop_nonce"', 'DPoP-Nonce': 'n1' }),
    () => json({ results: [] }),
  );
  const api = new PortosApi(new Transport({ baseUrl: 'https://api.test', auth: staticToken('tok', { scheme: 'DPoP' }), dpop, fetch: f.fetch, clock: fakeClock(), timeoutMs: 0 }));
  await api.endpoints.listEndpoints();
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[1]!.headers.get('authorization'), 'DPoP tok');
  const [first, second] = f.calls.map((c) => decodeJwt(c.headers.get('dpop')!).claims);
  assert.equal(first!['nonce'], undefined);
  assert.equal(second!['nonce'], 'n1');
  assert.equal(second!['htu'], 'https://api.test/endpoints');
});

test('token requests carry proofs and retry once on use_dpop_nonce; the token type picks the resource scheme', async () => {
  const clock = fakeClock();
  const dpop = new DPoP({ clock });
  const tokenUrl = 'https://auth.test/auth/token';
  let type = 'DPoP';
  const f = fakeFetch((call) => {
    if (call.url !== tokenUrl) return json({ results: [] });
    const proof = decodeJwt(call.headers.get('dpop')!).claims;
    if (proof['nonce'] === undefined) return json({ error: 'use_dpop_nonce' }, 400, { 'DPoP-Nonce': 'srv-1' });
    return json({ access_token: `at-${type}`, refresh_token: 'rt2', token_type: type, expires_in: 3600 });
  });
  const oauth = new OAuthClient({ clientId: 'app', tokenUrl, dpop });
  const auth = new RefreshTokenAuth({ refreshToken: 'rt1', oauth });
  const api = new PortosApi(new Transport({ baseUrl: 'https://api.test', auth, fetch: f.fetch, clock, timeoutMs: 0 }));

  await api.endpoints.listEndpoints();
  assert.deepEqual(f.calls.map((c) => c.url), [tokenUrl, tokenUrl, 'https://api.test/endpoints']);
  assert.equal(decodeJwt(f.calls[1]!.headers.get('dpop')!).claims['htu'], tokenUrl);
  const res = f.calls[2]!;
  assert.equal(res.headers.get('authorization'), 'DPoP at-DPoP');
  assert.equal(decodeJwt(res.headers.get('dpop')!).claims['ath'], createHash('sha256').update('at-DPoP').digest('base64url'));

  type = 'Bearer'; // a Bearer token is not bound: no proof on resource requests
  await auth.refresh();
  await api.endpoints.listEndpoints();
  const last = f.calls.at(-1)!;
  assert.equal(last.headers.get('authorization'), 'Bearer at-Bearer');
  assert.equal(last.headers.get('dpop'), null);
});
