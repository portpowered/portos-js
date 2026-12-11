import { OAUTH } from '../generated/meta.ts';
import type { Clock } from './clock.ts';
import { systemClock } from './clock.ts';
import { ApiError } from './errors.ts';
import type { FetchLike } from './transport.ts';
import { USER_AGENT } from './version.ts';

/** Supplies the bearer token for each request. */
export interface AuthProvider {
  /** Returns the access token to send, or undefined to send none. */
  getToken(signal?: AbortSignal): Promise<string | undefined>;
  /** Called once when the server answers 401 to token; a refreshing provider drops it and refreshes. */
  invalidate?(token: string): void;
}

/** A callback returning the current access token (sync or async). */
export type TokenProvider = (signal?: AbortSignal) => string | undefined | Promise<string | undefined>;

/** Always sends the same access token. */
export function staticToken(token: string): AuthProvider {
  return { getToken: async () => token };
}

/** Normalizes the accepted auth forms: a token string, a callback, or a provider object. */
export function toAuthProvider(auth: string | TokenProvider | AuthProvider | undefined): AuthProvider | undefined {
  if (auth === undefined) return undefined;
  if (typeof auth === 'string') return staticToken(auth);
  if (typeof auth === 'function') return { getToken: async (signal) => auth(signal) };
  return auth;
}

/** Tokens from the OAuth token endpoint. */
export interface OAuthTokens {
  accessToken: string;
  refreshToken: string;
  /** Epoch milliseconds, when the server sent expires_in. */
  expiresAt: number | undefined;
  tokenType: string | undefined;
  scope: string | undefined;
}

export interface RefreshTokenAuthOptions {
  refreshToken: string;
  /** The OAuth client the refresh token was issued to. */
  clientId?: string;
  clientSecret?: string;
  /** Defaults to the contract's OAuth token URL. */
  tokenUrl?: string;
  scope?: string;
  /** RFC 8707 resource indicator, when the grant was bound to one. */
  resource?: string;
  /** A current access token, if you have one, and its expiry (epoch ms). */
  accessToken?: string;
  expiresAt?: number;
  /** Refresh this long before expiry. Default 60 000 ms. */
  refreshSkewMs?: number;
  /** Called after every refresh: persist the (rotated) refresh token here. */
  onTokens?: (tokens: OAuthTokens) => void | Promise<void>;
  fetch?: FetchLike;
  clock?: Clock;
}

/**
 * OAuth refresh-token grant against the contract's token URL. Concurrent callers share one
 * in-flight refresh; a 401 from the API invalidates the access token and triggers one refresh.
 */
export class RefreshTokenAuth implements AuthProvider {
  readonly #opts: RefreshTokenAuthOptions;
  readonly #fetch: FetchLike;
  readonly #clock: Clock;
  #refreshToken: string;
  #accessToken: string | undefined;
  #expiresAt: number | undefined;
  #inflight: Promise<string> | undefined;

  constructor(opts: RefreshTokenAuthOptions) {
    this.#opts = opts;
    this.#fetch = opts.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.#clock = opts.clock ?? systemClock;
    this.#refreshToken = opts.refreshToken;
    this.#accessToken = opts.accessToken;
    this.#expiresAt = opts.expiresAt;
  }

  async getToken(): Promise<string> {
    const skew = this.#opts.refreshSkewMs ?? 60_000;
    if (this.#accessToken !== undefined && (this.#expiresAt === undefined || this.#clock.now() < this.#expiresAt - skew)) {
      return this.#accessToken;
    }
    return this.refresh();
  }

  invalidate(token: string): void {
    if (token === this.#accessToken) this.#accessToken = undefined;
  }

  /** Runs the refresh-token grant now (deduplicated with any refresh already in flight). */
  refresh(): Promise<string> {
    this.#inflight ??= this.#doRefresh().finally(() => {
      this.#inflight = undefined;
    });
    return this.#inflight;
  }

  async #doRefresh(): Promise<string> {
    const o = this.#opts;
    const form = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: this.#refreshToken });
    if (o.clientId) form.set('client_id', o.clientId);
    if (o.clientSecret) form.set('client_secret', o.clientSecret);
    if (o.scope) form.set('scope', o.scope);
    if (o.resource) form.set('resource', o.resource);
    const headers: Record<string, string> = {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
      'X-Portos-Client': USER_AGENT,
    };
    const res = await this.#fetch(o.tokenUrl ?? OAUTH.tokenUrl, { method: 'POST', headers, body: form.toString() });
    const text = await res.text();
    if (!res.ok) throw ApiError.from(res.status, res.statusText, text, 'refreshToken');
    const body = JSON.parse(text) as Record<string, unknown>;
    const accessToken = body['access_token'];
    if (typeof accessToken !== 'string' || accessToken === '') {
      throw ApiError.from(res.status, 'token response without access_token', '', 'refreshToken');
    }
    const expiresIn = typeof body['expires_in'] === 'number' ? body['expires_in'] : undefined;
    this.#accessToken = accessToken;
    this.#expiresAt = expiresIn === undefined ? undefined : this.#clock.now() + expiresIn * 1000;
    if (typeof body['refresh_token'] === 'string' && body['refresh_token'] !== '') this.#refreshToken = body['refresh_token'];
    await o.onTokens?.({
      accessToken,
      refreshToken: this.#refreshToken,
      expiresAt: this.#expiresAt,
      tokenType: typeof body['token_type'] === 'string' ? body['token_type'] : undefined,
      scope: typeof body['scope'] === 'string' ? body['scope'] : undefined,
    });
    return accessToken;
  }
}

/** Shorthand for `new RefreshTokenAuth(opts)`. */
export function refreshTokenAuth(opts: RefreshTokenAuthOptions): RefreshTokenAuth {
  return new RefreshTokenAuth(opts);
}
