/**
 * Port OS client SDK.
 *
 * - `PortOS`: the common tasks (find endpoints, control and wait for the result, read attributes,
 *   subscriptions, simulators).
 * - Generated: models, `PortosApi` operation groups, capability builders (`power.turnOff()`),
 *   error codes, `CONTRACT_VERSION` and `SPEC_HASH`.
 * - Runtime: `Transport` (retries, throttle, timeouts, hooks, auth), `ApiError`, pagination.
 * - Auth: one `AuthProvider` interface; static token, token callback, `RefreshTokenAuth`,
 *   `ClientCredentialsAuth`; `OAuthClient` (PKCE, device code, revocation, discovery); `DPoP`.
 */
export * from './generated/index.ts';
export { PortOS, endpointQuery, isFinalStatus, parseResourceId } from './portos.ts';
export type { PortOSOptions, EndpointFilter, ControlTarget, ControlOptions, QueryOptions, ResourceIdParts, WaitOptions } from './portos.ts';
export { Transport, createTransport, parseRetryAfter, responseMeta, DEFAULT_RETRY } from './runtime/transport.ts';
export type { TransportOptions, RetryOptions, FetchLike, ResponseMeta } from './runtime/transport.ts';
export { Throttle } from './runtime/throttle.ts';
export type { ThrottleOptions } from './runtime/throttle.ts';
export { REDACTED_HEADERS, redactHeaders, requestIdOf } from './runtime/hooks.ts';
export type { Hooks, RequestEvent, ResponseEvent, ErrorEvent } from './runtime/hooks.ts';
export { ApiError, PortosTimeoutError } from './runtime/errors.ts';
export {
  staticToken,
  refreshTokenAuth,
  RefreshTokenAuth,
  clientCredentialsAuth,
  ClientCredentialsAuth,
  toAuthProvider,
} from './runtime/auth.ts';
export type {
  AuthProvider,
  Credential,
  TokenProvider,
  OAuthTokens,
  RefreshTokenAuthOptions,
  ClientCredentialsAuthOptions,
} from './runtime/auth.ts';
export {
  OAuthClient,
  OAuthError,
  DEFAULT_OAUTH_ENDPOINTS,
  parseAuthorizationResponse,
  parseTokenResponse,
  pkceChallenge,
} from './runtime/oauth.ts';
export type {
  OAuthClientOptions,
  OAuthEndpoints,
  ClientAuthMethod,
  TokenSet,
  AuthorizationRequest,
  AuthorizationResponse,
  DeviceAuthorization,
} from './runtime/oauth.ts';
export { DPoP, generateDPoPKey, dpopKeyFromCryptoKeyPair, jwkThumbprint, dpopHtu } from './runtime/dpop.ts';
export type { DPoPKey, CryptoKeyDPoPKey, DPoPPublicJwk, DPoPOptions, DPoPProofRequest } from './runtime/dpop.ts';
export { systemClock } from './runtime/clock.ts';
export type { Clock } from './runtime/clock.ts';
export { paginate, getPath, withPath } from './runtime/pagination.ts';
export { attribute, message } from './runtime/capability.ts';
export type { CapabilityMessage, CapabilityAttribute, AttributeLike, AttributeSource } from './runtime/capability.ts';
export { matchShape } from './runtime/shape.ts';
export type { UnknownVariant } from './runtime/shape.ts';
export type { RequestExecutor, RequestOptions, RequestSpec } from './runtime/request.ts';
export { SDK_VERSION, USER_AGENT } from './runtime/version.ts';
