import { OAUTH } from '../generated/meta.ts';
import type { Clock } from './clock.ts';
import { systemClock } from './clock.ts';
import { DPoP } from './dpop.ts';
import { base64, base64url, randomBytes, sha256 } from './encoding.ts';
import { ApiError } from './errors.ts';
import type { Hooks } from './hooks.ts';
import { observe } from './hooks.ts';
import type { FetchLike } from './request.ts';
import { isBrowser, USER_AGENT } from './version.ts';

/** How a confidential client authenticates at the token endpoint (RFC 6749 section 2.3.1). */
export type ClientAuthMethod = 'client_secret_basic' | 'client_secret_post' | 'none';

/** Authorization-server endpoints, as discovery (`/.well-known/oauth-authorization-server`) lists them. */
export interface OAuthEndpoints {
  issuer: string;
  authorizationUrl: string;
  tokenUrl: string;
  deviceAuthorizationUrl: string;
  revocationUrl: string;
  registrationUrl: string;
}

const DEFAULT_ISSUER = new URL(OAUTH.tokenUrl).origin;

/** The Port OS endpoints: the contract's authorization and token URLs plus the discovered paths. */
export const DEFAULT_OAUTH_ENDPOINTS: OAuthEndpoints = Object.freeze({
  issuer: DEFAULT_ISSUER,
  authorizationUrl: OAUTH.authorizationUrl,
  tokenUrl: OAUTH.tokenUrl,
  deviceAuthorizationUrl: `${DEFAULT_ISSUER}/auth/device-authorization`,
  revocationUrl: `${DEFAULT_ISSUER}/auth/revoke`,
  registrationUrl: `${DEFAULT_ISSUER}/oauth/register`,
});

/** Tokens from the token endpoint. */
export interface TokenSet {
  accessToken: string;
  /** `Bearer`, or `DPoP` when the access token is bound to the DPoP key. */
  tokenType: string;
  /** Epoch milliseconds, when the server sent expires_in. */
  expiresAt: number | undefined;
  refreshToken: string | undefined;
  scope: string | undefined;
}

/** An OAuth error response (`error`, `error_description`), or a failed client-side check such as a state mismatch. */
export class OAuthError extends ApiError {
  override readonly name = 'OAuthError';
  /** The OAuth error code, e.g. `invalid_grant`, `authorization_pending`, `state_mismatch`. */
  readonly error: string;
  readonly errorDescription: string | undefined;

  constructor(init: { status: number; error: string; errorDescription?: string | undefined; operationId: string; body?: unknown; headers?: Headers | undefined }) {
    super({
      status: init.status,
      code: init.error,
      family: 'AUTHENTICATION',
      message: init.errorDescription ?? init.error,
      operationId: init.operationId,
      body: init.body,
      headers: init.headers,
    });
    this.error = init.error;
    this.errorDescription = init.errorDescription;
  }
}

/** What `createAuthorizationRequest` returns. Keep it (e.g. in sessionStorage) until the redirect comes back. */
export interface AuthorizationRequest {
  /** Send the browser here. */
  url: string;
  state: string;
  codeVerifier: string;
  redirectUri: string;
}

/** The query parameters of the redirect back to your app. */
export interface AuthorizationResponse {
  code: string | undefined;
  state: string | undefined;
  /** RFC 9207 issuer, when the server sends it. */
  iss: string | undefined;
  error: string | undefined;
  errorDescription: string | undefined;
}

/** A pending device authorization (RFC 8628). Show `userCode` and `verificationUri` to the user. */
export interface DeviceAuthorization {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete: string | undefined;
  /** Seconds between polls. */
  interval: number;
  /** Epoch milliseconds after which the device code is dead. */
  expiresAt: number;
}

export interface OAuthClientOptions extends Partial<OAuthEndpoints> {
  /** The OAuth client id, e.g. `port1/systems/zero/oauth-clients/<id>`. */
  clientId: string;
  /** Only for confidential clients on a server. Never put a client secret in a browser or mobile app. */
  clientSecret?: string;
  /** Default `client_secret_basic` when there is a secret, else `none` (client_id in the body). */
  clientAuthMethod?: ClientAuthMethod;
  /** Send a DPoP proof with every token request so the server can bind the tokens to this key. */
  dpop?: DPoP;
  fetch?: FetchLike;
  clock?: Clock;
  /** Observes token requests (headers redacted). */
  hooks?: Hooks;
}

const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';

/**
 * The OAuth 2.0 client: authorization code + PKCE, refresh, client credentials, device code, revocation and
 * discovery, all through the injected `fetch`. Credential providers (`RefreshTokenAuth`,
 * `ClientCredentialsAuth`) use it to keep tokens fresh.
 */
export class OAuthClient {
  readonly clientId: string;
  readonly endpoints: OAuthEndpoints;
  readonly #secret: string | undefined;
  readonly #method: ClientAuthMethod;
  #fetch: FetchLike | undefined;
  #clock: Clock | undefined;
  #hooks: Hooks | undefined;
  #dpop: DPoP | undefined;

  constructor(options: OAuthClientOptions) {
    const { clientId, clientSecret, clientAuthMethod, dpop, fetch, clock, hooks, ...endpoints } = options;
    if (!clientId) throw new TypeError('clientId is required');
    this.clientId = clientId;
    this.#secret = clientSecret;
    this.#method = clientAuthMethod ?? (clientSecret ? 'client_secret_basic' : 'none');
    this.#fetch = fetch;
    this.#clock = clock;
    this.#hooks = hooks;
    this.#dpop = dpop;
    const defined = Object.fromEntries(Object.entries(endpoints).filter(([, v]) => v !== undefined));
    this.endpoints = Object.freeze({ ...DEFAULT_OAUTH_ENDPOINTS, ...defined });
  }

  /**
   * Reads the server's metadata from `<issuer>/.well-known/oauth-authorization-server` (through the injected
   * fetch) and returns a client using the endpoints it lists.
   */
  static async discover(options: OAuthClientOptions & { issuer?: string; signal?: AbortSignal }): Promise<OAuthClient> {
    const { signal, ...rest } = options;
    const issuer = (rest.issuer ?? DEFAULT_ISSUER).replace(/\/+$/, '');
    const fetch = rest.fetch ?? ((input: string, init: RequestInit) => globalThis.fetch(input, init));
    const url = `${issuer}/.well-known/oauth-authorization-server`;
    const init: RequestInit = { method: 'GET', headers: { Accept: 'application/json' } };
    if (signal) init.signal = signal;
    const res = await fetch(url, init);
    const text = await res.text();
    if (!res.ok) throw ApiError.from(res.status, res.statusText, text, 'discoverAuthorizationServer', res.headers);
    const m = JSON.parse(text) as Record<string, unknown>;
    const str = (k: string): string | undefined => (typeof m[k] === 'string' ? (m[k] as string) : undefined);
    return new OAuthClient({
      ...rest,
      issuer: str('issuer') ?? issuer,
      authorizationUrl: str('authorization_endpoint') ?? rest.authorizationUrl,
      tokenUrl: str('token_endpoint') ?? rest.tokenUrl,
      deviceAuthorizationUrl: str('device_authorization_endpoint') ?? rest.deviceAuthorizationUrl,
      revocationUrl: str('revocation_endpoint') ?? rest.revocationUrl,
      registrationUrl: str('registration_endpoint') ?? rest.registrationUrl,
    });
  }

  /** The DPoP prover token requests use, if any (the device flow creates one, because the server requires it). */
  get dpop(): DPoP | undefined {
    return this.#dpop;
  }

  get clock(): Clock {
    return this.#clock ?? systemClock;
  }

  /**
   * Fills in the fetch, clock and hooks this client was not given, so a client's injected transport also carries
   * its token requests. `Transport` calls it (through the auth provider); the first caller wins.
   */
  attach(context: { fetch?: FetchLike | undefined; clock?: Clock | undefined; hooks?: Hooks | undefined }): void {
    this.#fetch ??= context.fetch;
    this.#clock ??= context.clock;
    this.#hooks ??= context.hooks;
  }

  // -- authorization code + PKCE ----------------------------------------------------------------

  /**
   * Starts an authorization code + PKCE (S256) sign-in. Redirect the browser to `url`, keep the rest until the
   * redirect comes back, then call `completeAuthorization` (or `exchangeCode`). Runs in browsers (WebCrypto).
   */
  async createAuthorizationRequest(params: {
    redirectUri: string;
    /** Space-separated scopes, e.g. `endpoint:read message:send`. */
    scope?: string;
    /** RFC 8707 resource indicator. */
    resource?: string;
    /** Default: 16 random bytes, base64url. */
    state?: string;
    /** Default: 32 random bytes, base64url (43 characters). */
    codeVerifier?: string;
    /** More query parameters for the authorization URL. */
    extraParams?: { readonly [name: string]: string };
  }): Promise<AuthorizationRequest> {
    const state = params.state ?? base64url(randomBytes(16));
    const codeVerifier = params.codeVerifier ?? base64url(randomBytes(32));
    const url = new URL(this.endpoints.authorizationUrl);
    const q = url.searchParams;
    q.set('response_type', 'code');
    q.set('client_id', this.clientId);
    q.set('redirect_uri', params.redirectUri);
    q.set('code_challenge', await pkceChallenge(codeVerifier));
    q.set('code_challenge_method', 'S256');
    q.set('state', state);
    if (params.scope) q.set('scope', params.scope);
    if (params.resource) q.set('resource', params.resource);
    for (const [k, v] of Object.entries(params.extraParams ?? {})) q.set(k, v);
    return { url: url.href, state, codeVerifier, redirectUri: params.redirectUri };
  }

  /**
   * Exchanges an authorization code for tokens. When `expectedState` is given (it should be: the state you
   * created), a different `state` fails with `OAuthError('state_mismatch')` before anything is sent.
   */
  async exchangeCode(params: {
    code: string;
    codeVerifier: string;
    redirectUri: string;
    state?: string | undefined;
    expectedState?: string | undefined;
    resource?: string;
    signal?: AbortSignal;
  }): Promise<TokenSet> {
    if ((params.expectedState !== undefined || params.state !== undefined) && params.state !== params.expectedState) {
      throw new OAuthError({ status: 0, error: 'state_mismatch', errorDescription: 'the state returned does not match the state sent', operationId: 'exchangeCode' });
    }
    const form = new URLSearchParams({
      grant_type: 'authorization_code',
      code: params.code,
      redirect_uri: params.redirectUri,
      code_verifier: params.codeVerifier,
    });
    if (params.resource) form.set('resource', params.resource);
    return this.#token(form, 'exchangeCode', params.signal);
  }

  /**
   * Handles the redirect back to your app: checks `error`, `state` and (RFC 9207) `iss`, then exchanges the code.
   * `callbackUrl` is the full URL the browser landed on (`location.href`).
   */
  async completeAuthorization(callbackUrl: string, request: AuthorizationRequest, options: { signal?: AbortSignal } = {}): Promise<TokenSet> {
    const r = parseAuthorizationResponse(callbackUrl);
    if (r.error !== undefined) throw new OAuthError({ status: 0, error: r.error, errorDescription: r.errorDescription, operationId: 'authorize' });
    if (r.iss !== undefined && r.iss.replace(/\/+$/, '') !== this.endpoints.issuer.replace(/\/+$/, '')) {
      throw new OAuthError({ status: 0, error: 'issuer_mismatch', errorDescription: `unexpected issuer ${r.iss}`, operationId: 'authorize' });
    }
    if (r.code === undefined) throw new OAuthError({ status: 0, error: 'invalid_request', errorDescription: 'the redirect carries no code', operationId: 'authorize' });
    const params: Parameters<OAuthClient['exchangeCode']>[0] = {
      code: r.code,
      state: r.state ?? '',
      expectedState: request.state,
      codeVerifier: request.codeVerifier,
      redirectUri: request.redirectUri,
    };
    if (options.signal) params.signal = options.signal;
    return this.exchangeCode(params);
  }

  // -- other grants ----------------------------------------------------------------------------

  /** Runs the refresh-token grant. Port OS rotates refresh tokens: store the returned one. */
  async refresh(refreshToken: string, params: { scope?: string; resource?: string; signal?: AbortSignal } = {}): Promise<TokenSet> {
    const form = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken });
    if (params.scope) form.set('scope', params.scope);
    if (params.resource) form.set('resource', params.resource);
    return this.#token(form, 'refreshToken', params.signal);
  }

  /** Runs the client-credentials grant (servers only: it needs the client secret). */
  async clientCredentials(params: { scope?: string; resource?: string; signal?: AbortSignal } = {}): Promise<TokenSet> {
    const form = new URLSearchParams({ grant_type: 'client_credentials' });
    if (params.scope) form.set('scope', params.scope);
    if (params.resource) form.set('resource', params.resource);
    return this.#token(form, 'clientCredentials', params.signal);
  }

  /**
   * Starts the device authorization grant (RFC 8628) for TVs and headless devices. Port OS binds device
   * sign-ins to a DPoP key, so this creates one when the client has none.
   */
  async startDeviceAuthorization(params: { scope?: string; resource?: string; signal?: AbortSignal } = {}): Promise<DeviceAuthorization> {
    this.#dpop ??= new DPoP({ clock: this.clock });
    const form = new URLSearchParams();
    if (params.scope) form.set('scope', params.scope);
    if (params.resource) form.set('resource', params.resource);
    const body = await this.#post(this.endpoints.deviceAuthorizationUrl, form, 'deviceAuthorization', params.signal);
    const str = (k: string): string | undefined => (typeof body[k] === 'string' ? (body[k] as string) : undefined);
    const deviceCode = str('device_code');
    const userCode = str('user_code');
    const verificationUri = str('verification_uri');
    if (!deviceCode || !userCode || !verificationUri) {
      throw new OAuthError({ status: 200, error: 'invalid_response', errorDescription: 'device authorization response is incomplete', operationId: 'deviceAuthorization', body });
    }
    return {
      deviceCode,
      userCode,
      verificationUri,
      verificationUriComplete: str('verification_uri_complete'),
      interval: seconds(body['interval']) ?? 5,
      expiresAt: this.clock.now() + (seconds(body['expires_in']) ?? 1800) * 1000,
    };
  }

  /**
   * Polls the token endpoint until the user approves (returns the tokens), denies (`access_denied`) or the code
   * expires (`expired_token`). Waits `interval` between polls and 5 s more after each `slow_down`, on the
   * injected clock.
   */
  async pollDeviceToken(device: DeviceAuthorization, options: { signal?: AbortSignal } = {}): Promise<TokenSet> {
    let interval = device.interval;
    for (;;) {
      if (this.clock.now() >= device.expiresAt) {
        throw new OAuthError({ status: 400, error: 'expired_token', errorDescription: 'the device code expired', operationId: 'deviceToken' });
      }
      await this.clock.sleep(interval * 1000, options.signal);
      const form = new URLSearchParams({ grant_type: DEVICE_GRANT, device_code: device.deviceCode });
      try {
        return await this.#token(form, 'deviceToken', options.signal);
      } catch (err) {
        if (!(err instanceof OAuthError)) throw err;
        if (err.error === 'authorization_pending') continue;
        if (err.error === 'slow_down') {
          interval += 5;
          continue;
        }
        throw err;
      }
    }
  }

  /** Revokes a token (RFC 7009), e.g. the refresh token on sign-out. Unknown tokens succeed too. */
  async revoke(token: string, params: { tokenTypeHint?: 'refresh_token' | 'access_token'; signal?: AbortSignal } = {}): Promise<void> {
    const form = new URLSearchParams({ token });
    if (params.tokenTypeHint) form.set('token_type_hint', params.tokenTypeHint);
    await this.#post(this.endpoints.revocationUrl, form, 'revokeToken', params.signal, false);
  }

  // -- wire -------------------------------------------------------------------------------------

  async #token(form: URLSearchParams, operationId: string, signal: AbortSignal | undefined): Promise<TokenSet> {
    const body = await this.#post(this.endpoints.tokenUrl, form, operationId, signal);
    return parseTokenResponse(body, this.clock.now(), operationId);
  }

  /** POSTs a form with client authentication and a DPoP proof; retries once on `use_dpop_nonce`. */
  async #post(url: string, form: URLSearchParams, operationId: string, signal: AbortSignal | undefined, expectJson = true): Promise<Record<string, unknown>> {
    const headers: Record<string, string> = { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' };
    // Browsers refuse custom headers the server's CORS policy does not list; send the client id header elsewhere only.
    if (!isBrowser()) {
      headers['X-Portos-Client'] = USER_AGENT;
      headers['User-Agent'] = USER_AGENT;
    }
    const body = new URLSearchParams(form);
    if (this.#method === 'client_secret_basic' && this.#secret !== undefined) {
      headers['Authorization'] = `Basic ${base64(`${formEncode(this.clientId)}:${formEncode(this.#secret)}`)}`;
    } else {
      body.set('client_id', this.clientId);
      if (this.#method === 'client_secret_post' && this.#secret !== undefined) body.set('client_secret', this.#secret);
    }
    for (let attempt = 0; ; attempt++) {
      if (this.#dpop) headers['DPoP'] = await this.#dpop.proof({ method: 'POST', url });
      const init: RequestInit = { method: 'POST', headers, body: body.toString() };
      if (signal) init.signal = signal;
      const fetch: FetchLike = this.#fetch ?? ((input, init) => globalThis.fetch(input, init));
      const res = await observe(this.#hooks, fetch, this.clock, { operationId, method: 'POST', url, headers, attempt }, init);
      const nonceChanged = this.#dpop?.rememberNonce(url, res.headers) ?? false;
      const text = await res.text();
      if (res.ok) {
        if (!expectJson || text.trim() === '') return {};
        return JSON.parse(text) as Record<string, unknown>;
      }
      const err = oauthError(res, text, operationId);
      if (err.error === 'use_dpop_nonce' && this.#dpop && attempt === 0 && nonceChanged) continue;
      throw err;
    }
  }
}

/** Parses the redirect URL's query (`code`, `state`, `iss`, `error`, `error_description`). */
export function parseAuthorizationResponse(callbackUrl: string): AuthorizationResponse {
  const q = new URL(callbackUrl).searchParams;
  const get = (k: string): string | undefined => q.get(k) ?? undefined;
  return { code: get('code'), state: get('state'), iss: get('iss'), error: get('error'), errorDescription: get('error_description') };
}

/** The S256 code challenge of a PKCE verifier: base64url(SHA-256(verifier)). */
export async function pkceChallenge(codeVerifier: string): Promise<string> {
  return base64url(await sha256(codeVerifier));
}

/** Decodes a token endpoint success body. `expires_in` may be a number or a numeric string. */
export function parseTokenResponse(body: Record<string, unknown>, now: number, operationId = 'token'): TokenSet {
  const accessToken = body['access_token'];
  if (typeof accessToken !== 'string' || accessToken === '') {
    throw new OAuthError({ status: 200, error: 'invalid_response', errorDescription: 'token response without access_token', operationId });
  }
  const expiresIn = seconds(body['expires_in']);
  const str = (k: string): string | undefined => (typeof body[k] === 'string' && body[k] !== '' ? (body[k] as string) : undefined);
  return {
    accessToken,
    tokenType: str('token_type') ?? 'Bearer',
    expiresAt: expiresIn === undefined ? undefined : now + expiresIn * 1000,
    refreshToken: str('refresh_token'),
    scope: str('scope'),
  };
}

function seconds(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && /^\d+(\.\d+)?$/.test(v.trim())) return Number(v);
  return undefined;
}

/** application/x-www-form-urlencoded encoding of one value (RFC 6749 appendix B), for Basic credentials. */
function formEncode(value: string): string {
  return encodeURIComponent(value).replace(/%20/g, '+');
}

function oauthError(res: Response, text: string, operationId: string): OAuthError {
  let body: unknown = text;
  try {
    body = text === '' ? undefined : JSON.parse(text);
  } catch {
    // not JSON
  }
  const o = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
  const error = typeof o['error'] === 'string' ? o['error'] : typeof o['code'] === 'string' ? o['code'] : `HTTP_${res.status}`;
  const description =
    typeof o['error_description'] === 'string' ? o['error_description'] : typeof o['message'] === 'string' ? o['message'] : `${res.status} ${res.statusText}`.trim();
  return new OAuthError({ status: res.status, error, errorDescription: description, operationId, body, headers: res.headers });
}
