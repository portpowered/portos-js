# Changelog

## 0.2.0

### Added

- Authentication:
  - `OAuthClient` covers authorization code + PKCE (`createAuthorizationRequest`, `completeAuthorization`,
    `exchangeCode`), refresh, client credentials, device code (`startDeviceAuthorization`, `pollDeviceToken`),
    revocation and discovery (`OAuthClient.discover`).
  - `ClientCredentialsAuth` gets and renews tokens for servers.
  - `RefreshTokenAuth.fromTokens` continues a sign-in.
  - `onTokens` reports rotated tokens.
- DPoP (RFC 9449) on WebCrypto:
  - ES256 proofs with `htm`, `htu`, `iat`, `jti`, `ath` and `nonce`.
  - `DPoP-Nonce` is kept per server, and `use_dpop_nonce` is retried once.
  - `generateDPoPKey()` makes a non-extractable `CryptoKey`; `DPoPKey` lets you bring your own key.
- Configuration:
  - `retry` takes `maxAttempts`, `initialDelayMs`, `maxDelayMs`, `multiplier`, `jitter`, `retryableStatuses`,
    `respectRetryAfter` and `maxRetryAfterMs`.
  - `throttle` takes `maxConcurrent`, `requestsPerSecond` and `burst`; it is off by default.
  - `hooks` (`onRequest`, `onResponse`, `onError`) see every request, with credentials redacted.
  - `clientHeader` controls the client headers.
- `ApiError.requestId` and `ApiError.headers`; `responseMeta(result)` gives a result's status, headers and request id.
- OAuth providers send token requests through the client's injected `fetch`, clock and hooks.
- README: Authentication, Configuration and "Testing your integration" sections. The testing example is a unit test.

### Changed (breaking at 0.x)

- 408 and 500 are no longer retried by default. The defaults are 429, 502, 503 and 504; `retryableStatuses` changes them.
- A request is retried only when it is idempotent or carries an `Idempotency-Key`. Writes still get a generated key
  by default. With `autoIdempotencyKey: false`, unkeyed writes are no longer retried on 429 or 503.
- `retry.maxRetries` still works and wins over `maxAttempts`. `baseDelayMs` is deprecated in favour of
  `initialDelayMs`, and the first wait is now 500 ms rather than the old 250 ms base.
- `RefreshTokenAuth` now requires `clientId` or `oauth`.
- With `clientSecret`, `RefreshTokenAuth` sends the secret in HTTP Basic by default.
  `clientAuthMethod: 'client_secret_post'` keeps it in the body.
- Browsers no longer get `X-Portos-Client` and `User-Agent`, because the API's CORS policy does not allow them.
  `clientHeader: true` turns them back on.
- `ApiError.name` is typed `string`, so subclasses such as `OAuthError` can set their own.

## 0.1.0

- First release: generated client for the Port OS contract, the `PortOS` wrapper (`endpoints`, `control`,
  `readAttribute`, `simulators`), retries, timeouts, static-token and refresh-token auth.
