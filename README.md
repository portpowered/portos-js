# @portpowered/portos

[![npm](https://img.shields.io/npm/v/@portpowered/portos)](https://www.npmjs.com/package/@portpowered/portos)

TypeScript SDK for the [Port OS](https://portoperatingsystem.com) API.

- ESM only, strict TypeScript types, zero runtime dependencies.
- Built on `fetch` and WebCrypto: Node 20+, Bun, Deno and browsers.
- Generated from the Port OS contract by `portos-sdkgen`, with a small hand-written runtime and wrapper.

## Install

```sh
npm install @portpowered/portos
```

## First call

```ts
import { PortOS, power } from '@portpowered/portos';

const portos = new PortOS({ accessToken: process.env.PORTOS_ACCESS_TOKEN });

for await (const ep of portos.endpoints.list()) {
  console.log(ep.type, ep.name.value, ep.id);
}

const [lamp] = await portos.endpoints.query({ type: 'LIGHT', name: 'Floor lamp' });
if (lamp) {
  const req = await portos.control(lamp, power.turnOn(), { wait: true });
  console.log(req.status); // SUCCEEDED, PARTIALLY_SUCCEEDED or FAILED
  console.log(await portos.readAttribute(lamp.id, power.ATTRIBUTES.power)); // { value: 'ON' }
}
```

Every operation in the contract is also available on `portos.api.<group>.<operationId>(...)`, for example
`portos.api.endpoints.listEndpoints({ maxResults: 10 })`.

## Control

`control(target, message, options)` creates a durable message request (`upsertMessageRequest`,
`POST /message-requests`) and returns the `MessageRequest`:

- `responseType` can be `SYNC`, `FIRE_FORGET` or `AUTO`.
- `wait: true` returns only once the request is final (any status other than `QUEUED`/`IN_PROGRESS`).
- `waitForResult(requestOrId)` waits the same way for a request you already have.

Waiting uses the server's ETag long poll (`If-None-Match` plus `Prefer: wait=30` on `getMessageRequest`),
not client-side sleeps. The request's server deadline bounds the wait; pass a `signal` to stop earlier.
A final status says the delivery ran. Read device state separately, for example with `readAttribute`, which
asks the device for fresh values.

`portos.simulators` creates, lists and deletes simulated devices. `simulators.delete` and
`subscriptions.delete` read the resource's current ETag for `If-Match` unless you pass `ifMatch`.

## Authentication

Every client takes one `auth` value. The client asks it for a token before each request and tells it about a 401
(it then retries once with a fresh token). Token requests go through the same `fetch`, clock and hooks as the client.

| Flow | Use it for | Runs in |
| --- | --- | --- |
| Static token, token callback | scripts, tests, apps with their own token store | everywhere |
| `RefreshTokenAuth` | long-running apps holding a refresh token | everywhere |
| `ClientCredentialsAuth` | servers and automation | Node or another server runtime only |
| `OAuthClient` authorization code + PKCE | websites, desktop apps | everywhere (WebCrypto) |
| `OAuthClient` device code | TVs, headless devices | Node or another server runtime only |
| `DPoP` | binding tokens to a key | everywhere (WebCrypto) |

### Static token

```ts
import { PortOS } from '@portpowered/portos';

const portos = new PortOS({ accessToken: process.env.PORTOS_ACCESS_TOKEN }); // e.g. from `port auth token`
const fromStore = new PortOS({ auth: async () => myTokenStore.current() }); // a callback, called before every request
```

### Refresh token

```ts
import { PortOS, RefreshTokenAuth } from '@portpowered/portos';

const portos = new PortOS({
  auth: new RefreshTokenAuth({
    clientId: 'port1/systems/zero/oauth-clients/my-app',
    refreshToken: stored.refreshToken,
    onTokens: (tokens) => store.save(tokens.refreshToken), // refresh tokens rotate: save the new one every time
  }),
});
```

It caches the access token until 60 s before it expires (`refreshSkewMs`), refreshes once for any number of
concurrent calls, and refreshes again after a 401.

### Client credentials (servers only)

```ts
import { ClientCredentialsAuth, PortOS } from '@portpowered/portos';

// Node or another server runtime only: a browser must never hold a client secret.
const portos = new PortOS({
  auth: new ClientCredentialsAuth({
    clientId: process.env.PORTOS_CLIENT_ID!,
    clientSecret: process.env.PORTOS_CLIENT_SECRET!,
    scope: 'endpoint:read message:send',
  }),
});
```

The secret goes in an HTTP Basic header by default; `clientAuthMethod: 'client_secret_post'` sends it in the body.

### Authorization code + PKCE (websites)

```ts
import { OAuthClient, PortOS, RefreshTokenAuth } from '@portpowered/portos';

const oauth = new OAuthClient({ clientId: 'port1/systems/zero/oauth-clients/my-website' });

// "Sign in" button: create the request, keep it for the redirect, send the browser to Port OS.
const request = await oauth.createAuthorizationRequest({
  redirectUri: `${location.origin}/callback`,
  scope: 'endpoint:read message:send',
});
sessionStorage.setItem('portos-oauth', JSON.stringify(request));
location.assign(request.url);

// On /callback: check the state, exchange the code, then keep the tokens fresh.
const saved = JSON.parse(sessionStorage.getItem('portos-oauth')!);
sessionStorage.removeItem('portos-oauth');
const tokens = await oauth.completeAuthorization(location.href, saved);
const portos = new PortOS({ auth: RefreshTokenAuth.fromTokens(tokens, { oauth, onTokens: saveTokens }) });
```

- The PKCE verifier is 32 random bytes and the challenge is S256, both from WebCrypto. A website is a public client:
  it sends no secret.
- `completeAuthorization` checks `error`, `state` and `iss` before it exchanges the code. The lower-level call is
  `oauth.exchangeCode({ code, state, expectedState, codeVerifier, redirectUri })`.
- Register your redirect URI and your site's origin on the OAuth client. The token endpoint refuses other origins.

### Device code (TVs and headless devices)

```ts
import { OAuthClient, PortOS, RefreshTokenAuth } from '@portpowered/portos';

const oauth = new OAuthClient({ clientId: 'port1/systems/zero/oauth-clients/my-tv-app' });
const device = await oauth.startDeviceAuthorization({ scope: 'endpoint:read' });
console.log(`Open ${device.verificationUri} and enter ${device.userCode}`);
const tokens = await oauth.pollDeviceToken(device); // throws OAuthError on access_denied or expired_token
const portos = new PortOS({ auth: RefreshTokenAuth.fromTokens(tokens, { oauth, onTokens: saveTokens }) });
```

`pollDeviceToken` waits `interval` seconds between polls on the injected clock, and 5 s longer after each
`slow_down`. Port OS binds device sign-ins to a DPoP key. `startDeviceAuthorization` creates one when the client
has none, and refreshes through the same `oauth` client prove possession of it. To refresh after a restart, keep
the key yourself (see DPoP below).

### Sign out (revocation)

```ts
await oauth.revoke(refreshToken, { tokenTypeHint: 'refresh_token' });
```

### DPoP (proof of possession)

```ts
import { DPoP, OAuthClient, PortOS, RefreshTokenAuth, dpopKeyFromCryptoKeyPair, generateDPoPKey } from '@portpowered/portos';

const key = await generateDPoPKey(); // ES256, the private key is a non-extractable CryptoKey
await idb.put('dpop-key', key.keyPair); // CryptoKeys survive structured clone; later: dpopKeyFromCryptoKeyPair(pair)
const dpop = new DPoP({ key });
const oauth = new OAuthClient({ clientId: 'port1/systems/zero/oauth-clients/my-app', dpop }); // token requests carry proofs
const portos = new PortOS({ auth: new RefreshTokenAuth({ refreshToken, oauth, onTokens: saveTokens }) });
```

- Every token request carries a proof: a JWT with `typ: dpop+jwt`, `alg: ES256`, the public `jwk`, and the claims
  `htm`, `htu`, `iat` and `jti`. The server binds the tokens to the key.
- An access token issued with `token_type: DPoP` is sent as `Authorization: DPoP <token>` with a `DPoP` proof that
  also carries `ath`, the hash of the token. A `Bearer` token is sent as Bearer with no proof.
- `DPoP-Nonce` values are kept per server. A `use_dpop_nonce` answer from the token endpoint, or a 401 with
  `WWW-Authenticate: DPoP error="use_dpop_nonce"`, is retried once.
- Bring your own key (hardware, KMS) by implementing `DPoPKey` (`alg`, `publicJwk`, `sign`). For a static DPoP
  token, use `auth: staticToken(token, { scheme: 'DPoP' })` with `dpop` on the client.
- Today Port OS issues Bearer access tokens and binds refresh tokens to the key (always for device sign-ins).
  The API's CORS policy does not allow the `DPoP` header yet, so for now a browser app uses PKCE without DPoP.

### Your own provider

Anything with `getToken(signal)` works. Add `getCredential(signal)` (returning `{ token, scheme: 'Bearer' | 'DPoP' }`)
for DPoP tokens, and `invalidate(token)` to hear about 401s.

## Calls

Generated methods take their arguments in this order:

1. path, query and header parameters as one object; required parameters make the object required;
2. the request body;
3. `RequestOptions`: `{ signal, timeoutMs, headers, maxRetries, idempotencyKey, onResponse }`.
   `onResponse(status, headers)` exposes response headers such as `ETag`, for a later `If-Match`.

When the parameters are all optional, the object comes after the body.

Paginated operations also get an `<operationId>All(...)` async iterator that follows
`paginationContext.nextToken`.

## Errors

Non-2xx responses throw `ApiError`. It carries:

- `status`, `code`, `family`, `message`;
- `details` and `errors` from the Port OS `Error` schema;
- `operationId` and the raw `body`;
- the response `headers` and `requestId` (`X-Request-ID`), for support requests.

Token endpoint errors throw `OAuthError`, a subclass of `ApiError`, with the OAuth `error` code (for example
`invalid_grant`, `access_denied`, `expired_token`) and `errorDescription`.

`ERROR_CODES` and `ERROR_FAMILIES` list the known values. Both fields are open strings, so a new server code
still type-checks.

A timed-out attempt throws `PortosTimeoutError`. The default timeout is 30 s per attempt.

## Configuration

```ts
import { PortOS } from '@portpowered/portos';

const portos = new PortOS({
  accessToken,
  baseUrl: 'https://api.portoperatingsystem.com', // the default
  timeoutMs: 10_000, // per attempt; default 30 000, 0 turns it off
  retry: { maxAttempts: 5, initialDelayMs: 250, maxDelayMs: 4_000, retryableStatuses: [429, 500, 502, 503, 504] },
  throttle: { maxConcurrent: 4, requestsPerSecond: 10 },
  headers: { 'X-Team': 'automation' }, // default headers on every request
  userAgent: 'my-app/1.2', // appended to the SDK's User-Agent
  hooks: { onResponse: (e) => console.log(e.method, e.url, e.status, e.requestId, `${e.durationMs} ms`) },
});

// Per request: timeout, retries, headers, idempotency key, cancellation.
await portos.api.endpoints.listEndpoints({ maxResults: 10 }, { timeoutMs: 5_000, maxRetries: 0, headers: { 'X-Trace': 'abc' } });
```

### Retries

| Option | Default |
| --- | --- |
| `maxAttempts` (the first attempt included; `maxRetries` = attempts - 1 also works) | 3 |
| `initialDelayMs`, doubled (`multiplier`) per retry up to `maxDelayMs` | 500 ms, 2, 8 000 ms |
| `jitter`: half the step plus a random half; `false` waits the full step | true |
| `retryableStatuses` | 429, 502, 503, 504 |
| `respectRetryAfter`: wait what `Retry-After` asks, up to `maxRetryAfterMs` | true, 60 000 ms |

- Only requests that are safe to repeat are retried: operations the contract marks idempotent, and requests that
  carry an `Idempotency-Key`. They are also retried on network errors and timeouts.
- Writes (POST, PUT, PATCH, DELETE) get a generated `Idempotency-Key`, a random UUID. The same key is kept across
  that call's retries, so a retried `control` attaches to the same request and never resends the command.
  - Set your own key with `RequestOptions.idempotencyKey`.
  - Turn the generated keys off with `autoIdempotencyKey: false`. Unkeyed writes are then never retried.

### Throttling

`throttle` is off by default. `maxConcurrent` caps the requests in flight, retries included. `requestsPerSecond`
(with `burst`, default `max(1, requestsPerSecond)`) is a token bucket on request starts. Waits use the injected clock.

### Timeouts

`timeoutMs` bounds each attempt, and a timed-out attempt throws `PortosTimeoutError`. `fetch` has no separate
connect timeout. For one, inject a `fetch` whose dispatcher sets it, for example undici's
`Agent({ connect: { timeout } })`.

### Hooks and request ids

- `hooks.onRequest`, `onResponse` and `onError` see every attempt and every token request.
- Their header copies show `Authorization`, `DPoP`, `Cookie`, `Set-Cookie` and `Proxy-Authorization` as
  `<redacted>`. The SDK never logs tokens, secrets or proofs.
- The server's `X-Request-ID` appears in three places: `ApiError.requestId`, `ResponseEvent.requestId`, and
  `responseMeta(result)?.requestId` for any object a call returned.

### Injecting `fetch`

```ts
import { PortOS } from '@portpowered/portos';

// Any fetch-compatible function: a proxy-aware fetch, a fetch with a connect timeout, MSW, a test fake.
// Token requests made by the OAuth providers go through it as well.
const portos = new PortOS({ accessToken, fetch: (url, init) => myFetch(url, init) });
```

`clock` (`now` and `sleep`) is injectable as well: retries, backoff, throttling, timeouts, token expiry and device
polling all use it. Outside browsers the SDK sends `X-Portos-Client: portos-js/<version> contract/<version>` and the
same `User-Agent`. In browsers it sends neither, because the API's CORS policy does not allow them
(`clientHeader` overrides this).

## Testing your integration

Pass a fake `fetch` that asserts the request and returns a canned `Response`. Pass a fake clock to test retries
without waiting. This example is `test/unit/readme-example.test.ts` in this repository, so it always runs:

```ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PortOS, type Clock } from '@portpowered/portos';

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
```

[MSW](https://mswjs.io) works too. The SDK calls `globalThis.fetch` at request time, so `setupServer(...).listen()`
from `msw/node` intercepts its requests, token requests included.

## Capabilities

Capability helpers are generated per interface, with one builder for each message the interface accepts.

- `power.turnOff()` returns `{ header: { namespace, name: 'turn-off', version: '1.0' }, body: {} }`.
- `power.ATTRIBUTES.power` reads and decodes the `power` attribute from an endpoint:
  `await portos.readAttribute(endpoint, power.ATTRIBUTES.power)`.
- When an interface has several versions, the bare name points to the newest. Older versions are exported as
  `<name>V1_0`.
- `CAPABILITIES['power@1.0']` looks up a helper by name and version.

## Naming rules

- Schemas become interfaces. A schema name that is not an identifier is PascalCased:
  `Configuration-2` becomes `Configuration2`.
  - Open enums are written `type X = 'A' | 'B' | (string & {})`, plus a `const X` object of the known values.
  - Unions get an `UnknownVariant` fallback, and each object variant gets an `isX()` guard.
- A schema whose name clashes with a global type gets a `Model` suffix: `Error` becomes `ErrorModel`.
- Parameter names that are not identifiers are camelCased: `Idempotency-Key` becomes `idempotencyKey`.
- An identifier that is a reserved word gets a trailing `_`, as in `switch_`.

## Develop

```sh
npm install
npm run generate   # scripts/generate.sh: portos-sdkgen (needs Go and bash) from contract.json
npm run build      # tsc -> dist/ (.js + .d.ts)
npm test           # strict typecheck + unit tests (fake fetch and clock)
PORTOS_ACCESS_TOKEN=... npm run test:live   # skipped without a token
```

Do not edit `src/generated/`: [portos-sdkgen](https://github.com/portpowered/portos-sdkgen) writes it from the
`@portpowered/reference-data` release that [`contract.json`](contract.json) names, with the generator version it pins,
and CI fails if it differs. `PORTOS_SDKGEN=../portos-sdkgen npm run generate` uses a local generator checkout. A daily
workflow proposes newer contract releases; see [RELEASING.md](RELEASING.md).

The examples are in `examples/`. After `npm run build`, run one with
`node --experimental-strip-types examples/list-endpoints.ts`.

## License

Apache-2.0
