import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ApiError, OAUTH, RefreshTokenAuth, type OAuthTokens } from '../../src/index.ts';
import { fakeClock, fakeFetch, json } from './fakes.ts';

test('refresh-token grant: one in-flight refresh, caches until expiry, rotates the refresh token', async () => {
  const clock = fakeClock();
  let issued = 0;
  const f = fakeFetch(() => json({ access_token: `a${++issued}`, refresh_token: `r${issued + 1}`, expires_in: 3600, token_type: 'Bearer' }));
  const saved: OAuthTokens[] = [];
  const auth = new RefreshTokenAuth({ refreshToken: 'r1', clientId: 'cli', fetch: f.fetch, clock, onTokens: (t) => void saved.push(t) });

  const [x, y] = await Promise.all([auth.getToken(), auth.getToken()]);
  assert.deepEqual([x, y], ['a1', 'a1']);
  assert.equal(f.calls.length, 1);
  const c = f.calls[0]!;
  assert.equal(c.url, OAUTH.tokenUrl);
  assert.equal(c.headers.get('content-type'), 'application/x-www-form-urlencoded');
  assert.deepEqual(Object.fromEntries(new URLSearchParams(c.body)), { grant_type: 'refresh_token', refresh_token: 'r1', client_id: 'cli' });

  clock.t += 3_000_000; // still more than 60 s before expiry
  assert.equal(await auth.getToken(), 'a1');
  clock.t += 600_000; // inside the refresh skew
  assert.equal(await auth.getToken(), 'a2');
  assert.equal(new URLSearchParams(f.calls[1]!.body).get('refresh_token'), 'r2');
  assert.equal(saved.at(-1)?.refreshToken, 'r3');

  auth.invalidate('a2');
  assert.equal(await auth.getToken(), 'a3');
});

test('a failed refresh surfaces the OAuth error as ApiError', async () => {
  const f = fakeFetch(() => json({ error: 'invalid_grant', error_description: 'refresh token revoked' }, 400));
  const auth = new RefreshTokenAuth({ refreshToken: 'r', clientId: 'cli', fetch: f.fetch, clock: fakeClock() });
  await assert.rejects(auth.getToken(), (e: unknown) => e instanceof ApiError && e.code === 'invalid_grant' && e.message === 'refresh token revoked');
});
