/**
 * Port OS client SDK.
 *
 * - `PortOS`: the common tasks (find endpoints, control and wait for the result, read attributes,
 *   subscriptions, simulators).
 * - Generated: models, `PortosApi` operation groups, capability builders (`power.turnOff()`),
 *   error codes, `CONTRACT_VERSION` and `SPEC_HASH`.
 * - Runtime: `Transport` (retries, timeouts, auth), `ApiError`, auth providers, pagination.
 */
export * from './generated/index.ts';
export { PortOS, endpointQuery, isFinalStatus, parseResourceId } from './portos.ts';
export type { PortOSOptions, EndpointFilter, ControlTarget, ControlOptions, QueryOptions, ResourceIdParts, WaitOptions } from './portos.ts';
export { Transport, createTransport, parseRetryAfter } from './runtime/transport.ts';
export type { TransportOptions, RetryOptions, FetchLike } from './runtime/transport.ts';
export { ApiError, PortosTimeoutError } from './runtime/errors.ts';
export { staticToken, refreshTokenAuth, RefreshTokenAuth, toAuthProvider } from './runtime/auth.ts';
export type { AuthProvider, TokenProvider, OAuthTokens, RefreshTokenAuthOptions } from './runtime/auth.ts';
export { systemClock } from './runtime/clock.ts';
export type { Clock } from './runtime/clock.ts';
export { paginate, getPath, withPath } from './runtime/pagination.ts';
export { attribute, message } from './runtime/capability.ts';
export type { CapabilityMessage, CapabilityAttribute, AttributeLike, AttributeSource } from './runtime/capability.ts';
export { matchShape } from './runtime/shape.ts';
export type { UnknownVariant } from './runtime/shape.ts';
export type { RequestExecutor, RequestOptions, RequestSpec } from './runtime/request.ts';
export { SDK_VERSION, USER_AGENT } from './runtime/version.ts';
