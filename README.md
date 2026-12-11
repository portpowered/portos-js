# @portpowered/portos

TypeScript SDK for the [Port OS](https://portoperatingsystem.com) API.

- ESM only, strict TypeScript types, zero runtime dependencies.
- Built on `fetch`: Node 20+, Bun, Deno and browsers.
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

## Auth

Pick one:

- `accessToken: 'eyJ...'` sends a static bearer token.
- `auth: async (signal) => getTokenSomehow()` calls a token provider on every request.
- `auth: refreshTokenAuth({ refreshToken, clientId, onTokens })` runs the OAuth refresh-token grant against
  `OAUTH.tokenUrl`:
  - it caches the access token until 60 s before it expires;
  - it refreshes only once when concurrent calls need a new token;
  - it calls `onTokens` with the rotated refresh token so you can store it.

A 401 makes the client invalidate the token and retry once with a fresh one.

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
- `operationId` and the raw `body`.

`ERROR_CODES` and `ERROR_FAMILIES` list the known values. Both fields are open strings, so a new server code
still type-checks.

A timed-out attempt throws `PortosTimeoutError`. The default timeout is 30 s per attempt.

## Retries

The default is 2 retries with equal-jitter exponential backoff (500 ms base, 8 s cap).

- Operations the contract marks idempotent retry on network errors, timeouts, 408, 429, 500, 502, 503 and
  504. This includes the writes that take an `Idempotency-Key`.
- Other operations retry only on 429, or on 503 with `Retry-After`.
- `Retry-After` is honored. A value above `retry.maxRetryAfterMs` (60 s) is not waited out.

Writes (POST, PUT, PATCH, DELETE) get a generated `Idempotency-Key` (a random UUID). The same key is kept
across that call's retries, so a retried `control` attaches to the same request and never resends the
command. The generated parameter types mark `idempotencyKey` optional for this reason. To control the key
yourself:

- set your own key with `RequestOptions.idempotencyKey`;
- turn the generated keys off with `autoIdempotencyKey: false`.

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

## Other options

- `fetch` and `clock` can be injected (tests use fakes).
- `baseUrl` defaults to `https://api.portoperatingsystem.com`.
- `userAgent` is appended to `X-Portos-Client: portos-js/<version> contract/<version>`. The same value is sent
  as `User-Agent` outside browsers.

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
