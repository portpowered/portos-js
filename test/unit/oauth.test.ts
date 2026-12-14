import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { ClientCredentialsAuth, OAuthClient, OAuthError, PortOS, RefreshTokenAuth, type TokenSet } from '../../src/index.ts';
import { decodeJwt, fakeClock, fakeFetch, json } from './fakes.ts';

const TOKEN_URL = 'https://auth.test/auth/token';
const endpoints = {
  issuer: 'https://auth.test',
  authorizationUrl: 'https://auth.test/oauth/authorize',
  tokenUrl: TOKEN_URL,
  deviceAuthorizationUrl: 'https://auth.test/auth/device-authorization',
  revocationUrl: 'https://auth.test/auth/revoke',
};
const form = (body: string | undefined) => Object.fromEntries(new URLSearchParams(body));

test('PKCE: the challenge is S256(verifier); the state is checked before the code exchange', async () => {
  const clock = fakeClock();
  const f = fakeFetch(() => json({ access_token: 'at', refresh_token: 'rt', token_type: 'Bearer', expires_in: '3600' }));
  const oauth = new OAuthClient({ clientId: 'web-app', ...endpoints, fetch: f.fetch, clock });
  const req = await oauth.createAuthorizationRequest({ redirectUri: 'https://app.test/cb', scope: 'endpoint:read' });

  const q = new URL(req.url).searchParams;
  assert.equal(req.codeVerifier.length, 43);
  assert.equal(q.get('code_challenge'), createHash('sha256').update(req.codeVerifier).digest('base64url'));
  assert.deepEqual(
    [q.get('response_type'), q.get('client_id'), q.get('redirect_uri'), q.get('code_challenge_method'), q.get('state'), q.get('scope')],
    ['code', 'web-app', 'https://app.test/cb', 'S256', req.state, 'endpoint:read'],
  );

  await assert.rejects(oauth.completeAuthorization('https://app.test/cb?code=c1&state=forged', req), (e: unknown) => e instanceof OAuthError && e.error === 'state_mismatch');
  assert.equal(f.calls.length, 0);

  const tokens = await oauth.completeAuthorization(`https://app.test/cb?code=c1&state=${req.state}&iss=https%3A%2F%2Fauth.test`, req);
  assert.deepEqual(tokens, { accessToken: 'at', refreshToken: 'rt', tokenType: 'Bearer', expiresAt: clock.t + 3_600_000, scope: undefined });
  assert.equal(f.calls[0]!.url, TOKEN_URL);
  assert.equal(f.calls[0]!.headers.get('authorization'), null); // a public client sends no secret
  assert.deepEqual(form(f.calls[0]!.body), {
    grant_type: 'authorization_code',
    code: 'c1',
    redirect_uri: 'https://app.test/cb',
    code_verifier: req.codeVerifier,
    client_id: 'web-app',
  });
});

test('client credentials: Basic by default (form-urlencoded id and secret), or in the body', async () => {
  const f = fakeFetch(() => json({ access_token: 'cc', token_type: 'Bearer', expires_in: 3600 }));
  const basic = new ClientCredentialsAuth({ clientId: 'port1/x/oauth-clients/a b', clientSecret: 's&cret', scope: 'endpoint:read', ...endpoints, fetch: f.fetch, clock: fakeClock() });
  assert.equal(await basic.getToken(), 'cc');
  assert.equal(f.calls[0]!.headers.get('authorization'), `Basic ${btoa('port1%2Fx%2Foauth-clients%2Fa+b:s%26cret')}`);
  assert.deepEqual(form(f.calls[0]!.body), { grant_type: 'client_credentials', scope: 'endpoint:read' });

  const post = new ClientCredentialsAuth({ clientId: 'c', clientSecret: 's', clientAuthMethod: 'client_secret_post', ...endpoints, fetch: f.fetch, clock: fakeClock() });
  await post.getToken();
  assert.equal(f.calls[1]!.headers.get('authorization'), null);
  assert.deepEqual(form(f.calls[1]!.body), { grant_type: 'client_credentials', client_id: 'c', client_secret: 's' });
});

test('the client injected fetch carries the token requests of an OAuth provider too', async () => {
  const f = fakeFetch(
    () => json({ access_token: 'cc1', token_type: 'Bearer', expires_in: 3600 }),
    () => json({ results: [] }),
  );
  const auth = new ClientCredentialsAuth({ clientId: 'c', clientSecret: 's', ...endpoints });
  const portos = new PortOS({ baseUrl: 'https://api.test', auth, fetch: f.fetch, clock: fakeClock(), timeoutMs: 0 });
  await portos.api.endpoints.listEndpoints();
  assert.deepEqual(f.calls.map((c) => c.url), [TOKEN_URL, 'https://api.test/endpoints']);
  assert.equal(f.calls[1]!.headers.get('authorization'), 'Bearer cc1');
});

test('device code: polls on the fake clock, slows down by 5 s, sends a fresh DPoP proof each time', async () => {
  const clock = fakeClock();
  const f = fakeFetch(
    () => json({ device_code: 'dc', user_code: 'ABCD-1234', verification_uri: 'https://x.test/verify', expires_in: 600, interval: 5 }),
    () => json({ error: 'authorization_pending' }, 400),
    () => json({ error: 'slow_down' }, 400),
    () => json({ access_token: 'at', refresh_token: 'rt', token_type: 'Bearer', expires_in: 86400 }),
  );
  const oauth = new OAuthClient({ clientId: 'tv', ...endpoints, fetch: f.fetch, clock });
  const device = await oauth.startDeviceAuthorization({ scope: 'endpoint:read' });
  assert.deepEqual([device.userCode, device.verificationUri, device.interval], ['ABCD-1234', 'https://x.test/verify', 5]);
  assert.deepEqual(form(f.calls[0]!.body), { scope: 'endpoint:read', client_id: 'tv' });

  const tokens = await oauth.pollDeviceToken(device);
  assert.equal(tokens.refreshToken, 'rt');
  assert.deepEqual(clock.sleeps, [5000, 5000, 10000]);
  assert.deepEqual(form(f.calls[1]!.body), { grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: 'dc', client_id: 'tv' });
  const proofs = f.calls.map((c) => decodeJwt(c.headers.get('dpop')!));
  assert.deepEqual(proofs.map((p) => p.claims['htu']), [endpoints.deviceAuthorizationUrl, TOKEN_URL, TOKEN_URL, TOKEN_URL]);
  assert.equal(new Set(proofs.map((p) => p.claims['jti'])).size, 4);
  assert.equal(new Set(proofs.map((p) => JSON.stringify(p.header['jwk']))).size, 1); // one key for the whole sign-in

  const denied = fakeFetch(() => json({ error: 'access_denied', error_description: 'no' }, 400));
  const o2 = new OAuthClient({ clientId: 'tv', ...endpoints, fetch: denied.fetch, clock });
  await assert.rejects(o2.pollDeviceToken({ ...device, expiresAt: clock.t + 60_000 }), (e: unknown) => e instanceof OAuthError && e.error === 'access_denied');
  await assert.rejects(o2.pollDeviceToken({ ...device, expiresAt: clock.t }), (e: unknown) => e instanceof OAuthError && e.error === 'expired_token');
});

test('refresh continues a sign-in: fromTokens refreshes with the stored token and reports the rotated one', async () => {
  const clock = fakeClock();
  const f = fakeFetch(() => json({ access_token: 'at2', refresh_token: 'rt2', token_type: 'Bearer', expires_in: 3600 }));
  const oauth = new OAuthClient({ clientId: 'web-app', ...endpoints, fetch: f.fetch, clock });
  const signedIn: TokenSet = { accessToken: 'at1', refreshToken: 'rt1', tokenType: 'Bearer', expiresAt: clock.t + 30_000, scope: undefined };
  const saved: string[] = [];
  const auth = RefreshTokenAuth.fromTokens(signedIn, { oauth, onTokens: (t) => void saved.push(t.refreshToken) });
  assert.equal(await auth.getToken(), 'at2'); // 30 s left is inside the 60 s skew
  assert.deepEqual(form(f.calls[0]!.body), { grant_type: 'refresh_token', refresh_token: 'rt1', client_id: 'web-app' });
  assert.deepEqual(saved, ['rt2']);
});

test('revoke posts the token to the revocation endpoint; discovery reads the endpoints through fetch', async () => {
  const f = fakeFetch(() => new Response(null, { status: 200 }));
  await new OAuthClient({ clientId: 'web-app', ...endpoints, fetch: f.fetch }).revoke('rt', { tokenTypeHint: 'refresh_token' });
  assert.equal(f.calls[0]!.url, endpoints.revocationUrl);
  assert.deepEqual(form(f.calls[0]!.body), { token: 'rt', token_type_hint: 'refresh_token', client_id: 'web-app' });

  const d = fakeFetch(() =>
    json({ issuer: 'https://id.test', token_endpoint: 'https://id.test/t', revocation_endpoint: 'https://id.test/r', device_authorization_endpoint: 'https://id.test/d' }),
  );
  const discovered = await OAuthClient.discover({ clientId: 'c', issuer: 'https://id.test/', fetch: d.fetch });
  assert.equal(d.calls[0]!.url, 'https://id.test/.well-known/oauth-authorization-server');
  assert.deepEqual(
    [discovered.endpoints.tokenUrl, discovered.endpoints.revocationUrl, discovered.endpoints.deviceAuthorizationUrl],
    ['https://id.test/t', 'https://id.test/r', 'https://id.test/d'],
  );
});
