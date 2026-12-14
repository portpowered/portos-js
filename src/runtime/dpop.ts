import type { Clock } from './clock.ts';
import { systemClock } from './clock.ts';
import { base64url, randomBytes, sha256, utf8, webCrypto } from './encoding.ts';

/** The public half of a DPoP key as a JWK (EC P-256 for ES256). */
export interface DPoPPublicJwk {
  readonly kty: string;
  readonly crv?: string;
  readonly x?: string;
  readonly y?: string;
  readonly [member: string]: unknown;
}

/**
 * Signs DPoP proofs (RFC 9449). Implement it to keep the private key wherever you like: a non-extractable
 * WebCrypto key in IndexedDB, a hardware key, a KMS. The SDK only calls `sign`.
 */
export interface DPoPKey {
  /** JWS algorithm, `ES256`. */
  readonly alg: string;
  /** The public key, sent in every proof's `jwk` header. Never include private members. */
  readonly publicJwk: DPoPPublicJwk;
  /** Signs the JWS signing input and returns the JWS signature bytes (for ES256: raw r || s, 64 bytes). */
  sign(data: Uint8Array<ArrayBuffer>): Promise<Uint8Array>;
}

/** A DPoP key backed by a WebCrypto ECDSA P-256 key pair. */
export interface CryptoKeyDPoPKey extends DPoPKey {
  /** The key pair; store it in IndexedDB to keep the same key across page loads (CryptoKeys are cloneable). */
  readonly keyPair: CryptoKeyPair;
}

const ES256 = { name: 'ECDSA', namedCurve: 'P-256' } as const;

/**
 * Wraps an existing ECDSA P-256 key pair (for example one loaded from IndexedDB). The private key may be
 * non-extractable; only the public key is exported.
 */
export async function dpopKeyFromCryptoKeyPair(keyPair: CryptoKeyPair): Promise<CryptoKeyDPoPKey> {
  const jwk = await webCrypto().subtle.exportKey('jwk', keyPair.publicKey);
  if (jwk.kty !== 'EC' || jwk.crv !== 'P-256' || !jwk.x || !jwk.y) throw new TypeError('a DPoP key pair must be ECDSA P-256');
  const publicJwk: DPoPPublicJwk = Object.freeze({ kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y });
  return {
    alg: 'ES256',
    publicJwk,
    keyPair,
    sign: async (data) => new Uint8Array(await webCrypto().subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keyPair.privateKey, data)),
  };
}

/**
 * Generates an ES256 (P-256) DPoP key with WebCrypto. The private key is non-extractable unless you ask
 * otherwise, so script on the page can use it but never read it.
 */
export async function generateDPoPKey(options: { extractable?: boolean } = {}): Promise<CryptoKeyDPoPKey> {
  const pair = await webCrypto().subtle.generateKey(ES256, options.extractable ?? false, ['sign', 'verify']);
  return dpopKeyFromCryptoKeyPair(pair);
}

/** The RFC 7638 SHA-256 thumbprint of a public JWK (base64url), the `jkt` a server binds tokens to. */
export async function jwkThumbprint(jwk: DPoPPublicJwk): Promise<string> {
  let members: Record<string, unknown>;
  if (jwk.kty === 'EC') members = { crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y };
  else if (jwk.kty === 'OKP') members = { crv: jwk.crv, kty: jwk.kty, x: jwk.x };
  else if (jwk.kty === 'RSA') members = { e: jwk['e'], kty: jwk.kty, n: jwk['n'] };
  else throw new TypeError(`unsupported JWK kty ${jwk.kty}`);
  return base64url(await sha256(JSON.stringify(members)));
}

export interface DPoPOptions {
  /** The signing key, or a promise of it. Default: a fresh non-extractable P-256 key, generated on first use. */
  key?: DPoPKey | Promise<DPoPKey>;
  /** Supplies `iat`. Default: the system clock. */
  clock?: Clock;
  /** Generates `jti` values. Default: 16 random bytes, base64url. */
  newJti?: () => string;
}

export interface DPoPProofRequest {
  method: string;
  /** The full request URL; the query and fragment are dropped for `htu`. */
  url: string;
  /** Adds `ath` (base64url SHA-256 of the token): set it on resource requests. */
  accessToken?: string;
  /** Overrides the nonce remembered for the URL's origin. */
  nonce?: string;
}

/** `htu`: the request URL without query and fragment (RFC 9449 section 4.2). */
export function dpopHtu(url: string): string {
  const u = new URL(url);
  u.search = '';
  u.hash = '';
  return u.href;
}

/**
 * Makes DPoP proofs with one key and remembers each server's `DPoP-Nonce`. Pass the same instance to the
 * OAuth flows and the client so tokens are bound to, and used with, the same key.
 */
export class DPoP {
  readonly #clock: Clock;
  readonly #newJti: () => string;
  readonly #nonces = new Map<string, string>();
  #key: Promise<DPoPKey> | undefined;

  constructor(options: DPoPOptions = {}) {
    this.#clock = options.clock ?? systemClock;
    this.#newJti = options.newJti ?? (() => base64url(randomBytes(16)));
    if (options.key !== undefined) this.#key = Promise.resolve(options.key);
  }

  /** The signing key (generated on first use when none was given). */
  key(): Promise<DPoPKey> {
    this.#key ??= generateDPoPKey();
    return this.#key;
  }

  /** The key's RFC 7638 thumbprint. */
  async thumbprint(): Promise<string> {
    return jwkThumbprint((await this.key()).publicJwk);
  }

  /** The nonce last received from the URL's server, if any. */
  nonce(url: string): string | undefined {
    return this.#nonces.get(new URL(url).origin);
  }

  /** Remembers the `DPoP-Nonce` a response from `url` carried. Returns true when it changed. */
  rememberNonce(url: string, headers: Headers): boolean {
    const nonce = headers.get('dpop-nonce');
    if (!nonce) return false;
    const origin = new URL(url).origin;
    if (this.#nonces.get(origin) === nonce) return false;
    this.#nonces.set(origin, nonce);
    return true;
  }

  /** A signed proof JWT for one request. */
  async proof(req: DPoPProofRequest): Promise<string> {
    const key = await this.key();
    const header = { typ: 'dpop+jwt', alg: key.alg, jwk: key.publicJwk };
    const claims: Record<string, unknown> = {
      jti: this.#newJti(),
      htm: req.method.toUpperCase(),
      htu: dpopHtu(req.url),
      iat: Math.floor(this.#clock.now() / 1000),
    };
    if (req.accessToken !== undefined) claims['ath'] = base64url(await sha256(req.accessToken));
    const nonce = req.nonce ?? this.nonce(req.url);
    if (nonce !== undefined) claims['nonce'] = nonce;
    const input = `${base64url(utf8(JSON.stringify(header)))}.${base64url(utf8(JSON.stringify(claims)))}`;
    const signature = await key.sign(utf8(input));
    return `${input}.${base64url(signature)}`;
  }
}

/** True when a 401's WWW-Authenticate asks for a DPoP nonce (`DPoP error="use_dpop_nonce"`). */
export function isUseDPoPNonce(headers: Headers): boolean {
  const challenge = headers.get('www-authenticate') ?? '';
  return /\bdpop\b/i.test(challenge) && /error\s*=\s*"?use_dpop_nonce"?/i.test(challenge);
}
