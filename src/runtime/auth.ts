import type { Clock } from './clock.ts';
import type { DPoP } from './dpop.ts';
import type { ClientAuthMethod, OAuthClientOptions, OAuthEndpoints, TokenSet } from './oauth.ts';
import { OAuthClient } from './oauth.ts';
import type { Hooks } from './hooks.ts';
import type { FetchLike } from './request.ts';

/** What the client sends in `Authorization`: `<scheme> <token>`, plus a DPoP proof when the scheme is DPoP. */
export interface Credential {
  token: string;
  /** `Bearer`, or `DPoP` for a DPoP-bound access token. */
  scheme: 'Bearer' | 'DPoP';
  /** Signs the proof for a DPoP credential; falls back to the client's `dpop` option. */
  dpop?: DPoP | undefined;
}

/**
 * The one credential interface: the client asks it for a token before each request and tells it about a 401.
 * Implement `getToken` (Bearer); implement `getCredential` too for DPoP-bound tokens.
 */
export interface AuthProvider {
  /** Returns the access token to send, or undefined to send none. */
  getToken(signal?: AbortSignal): Promise<string | undefined>;
  /** The token with its scheme. When present the client uses it instead of `getToken`. */
  getCredential?(signal?: AbortSignal): Promise<Credential | undefined>;
  /** Called once when the server answers 401 to token; a refreshing provider drops it and refreshes. */
  invalidate?(token: string): void;
  /**
   * Called by the client once with its fetch, clock and hooks. OAuth providers send their token requests
   * through them unless they were given their own.
   */
  attach?(context: { fetch?: FetchLike | undefined; clock?: Clock | undefined; hooks?: Hooks | undefined }): void;
}

/** A callback returning the current access token (sync or async). */
export type TokenProvider = (signal?: AbortSignal) => string | undefined | Promise<string | undefined>;

/** Always sends the same access token. Pass `{ scheme: 'DPoP', dpop }` for a DPoP-bound token. */
export function staticToken(token: string, options: { scheme?: 'Bearer' | 'DPoP'; dpop?: DPoP } = {}): AuthProvider {
  const credential: Credential = { token, scheme: options.scheme ?? 'Bearer', dpop: options.dpop };
  return { getToken: async () => token, getCredential: async () => credential };
}

/** Normalizes the accepted auth forms: a token string, a callback, or a provider object. */
export function toAuthProvider(auth: string | TokenProvider | AuthProvider | undefined): AuthProvider | undefined {
  if (auth === undefined) return undefined;
  if (typeof auth === 'string') return staticToken(auth);
  if (typeof auth === 'function') return { getToken: async (signal) => auth(signal) };
  return auth;
}

/** Tokens after a refresh: the refresh token is always present (the rotated one when the server rotated it). */
export interface OAuthTokens extends TokenSet {
  refreshToken: string;
}

/** Options every OAuth-backed provider shares. */
interface OAuthProviderOptions extends Partial<OAuthEndpoints> {
  /** Use this OAuth client (its endpoints, client authentication, fetch, clock and DPoP key). */
  oauth?: OAuthClient;
  clientId?: string;
  clientSecret?: string;
  clientAuthMethod?: ClientAuthMethod;
  /** Bind tokens to this DPoP key: token requests carry proofs and DPoP tokens are used with proofs. */
  dpop?: DPoP;
  scope?: string;
  /** RFC 8707 resource indicator, when the grant was bound to one. */
  resource?: string;
  /** Renew this long before expiry. Default 60 000 ms. */
  refreshSkewMs?: number;
  fetch?: FetchLike;
  clock?: Clock;
}

function oauthClientOf(o: OAuthProviderOptions, who: string): OAuthClient {
  if (o.oauth) return o.oauth;
  if (!o.clientId) throw new TypeError(`${who} needs clientId (or an oauth client)`);
  const pick = ['clientSecret', 'clientAuthMethod', 'dpop', 'fetch', 'clock', 'issuer', 'authorizationUrl', 'tokenUrl', 'deviceAuthorizationUrl', 'revocationUrl', 'registrationUrl'] as const;
  const client: OAuthClientOptions = { clientId: o.clientId };
  for (const k of pick) if (o[k] !== undefined) (client as unknown as Record<string, unknown>)[k] = o[k];
  return new OAuthClient(client);
}

/** Caches an access token until shortly before expiry and renews it through one in-flight request. */
abstract class CachingTokenAuth implements AuthProvider {
  protected readonly oauth: OAuthClient;
  readonly #skew: number;
  readonly #dpop: DPoP | undefined;
  #accessToken: string | undefined;
  #tokenType: string | undefined;
  #expiresAt: number | undefined;
  #inflight: Promise<TokenSet> | undefined;

  protected constructor(oauth: OAuthClient, opts: { refreshSkewMs?: number | undefined; dpop?: DPoP | undefined; accessToken?: string | undefined; expiresAt?: number | undefined; tokenType?: string | undefined }) {
    this.oauth = oauth;
    this.#skew = opts.refreshSkewMs ?? 60_000;
    this.#dpop = opts.dpop;
    this.#accessToken = opts.accessToken;
    this.#expiresAt = opts.expiresAt;
    this.#tokenType = opts.tokenType;
  }

  /** Gets fresh tokens. Not cancellable per caller: concurrent callers share it. */
  protected abstract fetchTokens(): Promise<TokenSet>;

  async getToken(signal?: AbortSignal): Promise<string> {
    return (await this.getCredential(signal)).token;
  }

  async getCredential(signal?: AbortSignal): Promise<Credential> {
    let token = this.#accessToken;
    if (token === undefined || (this.#expiresAt !== undefined && this.oauth.clock.now() >= this.#expiresAt - this.#skew)) {
      signal?.throwIfAborted();
      token = (await this.#renew()).accessToken;
    }
    const dpop = this.#dpop ?? this.oauth.dpop;
    return { token, scheme: this.#tokenType?.toLowerCase() === 'dpop' ? 'DPoP' : 'Bearer', dpop };
  }

  invalidate(token: string): void {
    if (token === this.#accessToken) this.#accessToken = undefined;
  }

  attach(context: { fetch?: FetchLike | undefined; clock?: Clock | undefined; hooks?: Hooks | undefined }): void {
    this.oauth.attach(context);
  }

  /** Renews the access token now (deduplicated with any renewal already in flight). */
  async refresh(): Promise<string> {
    return (await this.#renew()).accessToken;
  }

  #renew(): Promise<TokenSet> {
    this.#inflight ??= this.fetchTokens()
      .then((t) => {
        this.#accessToken = t.accessToken;
        this.#expiresAt = t.expiresAt;
        this.#tokenType = t.tokenType;
        return t;
      })
      .finally(() => {
        this.#inflight = undefined;
      });
    return this.#inflight;
  }
}

export interface RefreshTokenAuthOptions extends OAuthProviderOptions {
  refreshToken: string;
  /** A current access token, if you have one, its expiry (epoch ms) and type. */
  accessToken?: string;
  expiresAt?: number;
  tokenType?: string;
  /** Called after every refresh: persist the (rotated) refresh token here. */
  onTokens?: (tokens: OAuthTokens) => void | Promise<void>;
}

/**
 * OAuth refresh-token grant. Caches the access token until 60 s before expiry, shares one in-flight refresh
 * between concurrent callers, stores rotated refresh tokens (and reports them to `onTokens`), and refreshes once
 * more when the API answers 401.
 */
export class RefreshTokenAuth extends CachingTokenAuth {
  readonly #opts: RefreshTokenAuthOptions;
  #refreshToken: string;

  constructor(opts: RefreshTokenAuthOptions) {
    super(oauthClientOf(opts, 'RefreshTokenAuth'), opts);
    this.#opts = opts;
    this.#refreshToken = opts.refreshToken;
  }

  /** Continues a sign-in: wraps the tokens `exchangeCode`, `completeAuthorization` or `pollDeviceToken` returned. */
  static fromTokens(tokens: TokenSet, opts: Omit<RefreshTokenAuthOptions, 'refreshToken' | 'accessToken' | 'expiresAt' | 'tokenType'> & { oauth: OAuthClient }): RefreshTokenAuth {
    if (!tokens.refreshToken) throw new TypeError('the token response has no refresh_token');
    const o: RefreshTokenAuthOptions = { ...opts, refreshToken: tokens.refreshToken, accessToken: tokens.accessToken, tokenType: tokens.tokenType };
    if (tokens.expiresAt !== undefined) o.expiresAt = tokens.expiresAt;
    return new RefreshTokenAuth(o);
  }

  protected async fetchTokens(): Promise<TokenSet> {
    const o = this.#opts;
    const params: { scope?: string; resource?: string } = {};
    if (o.scope) params.scope = o.scope;
    if (o.resource) params.resource = o.resource;
    const t = await this.oauth.refresh(this.#refreshToken, params);
    if (t.refreshToken) this.#refreshToken = t.refreshToken;
    await o.onTokens?.({ ...t, refreshToken: this.#refreshToken });
    return t;
  }
}

/** Shorthand for `new RefreshTokenAuth(opts)`. */
export function refreshTokenAuth(opts: RefreshTokenAuthOptions): RefreshTokenAuth {
  return new RefreshTokenAuth(opts);
}

export interface ClientCredentialsAuthOptions extends OAuthProviderOptions {
  clientId?: string;
  clientSecret?: string;
  /** Called after every new token. */
  onTokens?: (tokens: TokenSet) => void | Promise<void>;
}

/**
 * OAuth client-credentials grant for servers and automation (Node, never a browser: it holds the client secret).
 * Fetches a token on first use, renews it 60 s before expiry and after a 401, one request at a time.
 */
export class ClientCredentialsAuth extends CachingTokenAuth {
  readonly #opts: ClientCredentialsAuthOptions;

  constructor(opts: ClientCredentialsAuthOptions) {
    super(oauthClientOf(opts, 'ClientCredentialsAuth'), opts);
    this.#opts = opts;
  }

  protected async fetchTokens(): Promise<TokenSet> {
    const o = this.#opts;
    const params: { scope?: string; resource?: string } = {};
    if (o.scope) params.scope = o.scope;
    if (o.resource) params.resource = o.resource;
    const t = await this.oauth.clientCredentials(params);
    await o.onTokens?.(t);
    return t;
  }
}

/** Shorthand for `new ClientCredentialsAuth(opts)`. */
export function clientCredentialsAuth(opts: ClientCredentialsAuthOptions): ClientCredentialsAuth {
  return new ClientCredentialsAuth(opts);
}
