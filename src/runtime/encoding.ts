// Byte helpers on WebCrypto and TextEncoder only, so they run unchanged in browsers and Node 20+.

/** The platform WebCrypto (`globalThis.crypto`). */
export function webCrypto(): Crypto {
  const c = (globalThis as { crypto?: Crypto }).crypto;
  if (!c?.subtle) throw new Error('WebCrypto (globalThis.crypto.subtle) is not available; use Node 20+ or a browser on a secure origin');
  return c;
}

export function utf8(text: string): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(text) as Uint8Array<ArrayBuffer>;
}

/** Unpadded base64url (RFC 4648 section 5). */
export function base64url(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function base64urlDecode(text: string): Uint8Array<ArrayBuffer> {
  const b64 = text.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** n cryptographically random bytes. */
export function randomBytes(n: number): Uint8Array<ArrayBuffer> {
  return webCrypto().getRandomValues(new Uint8Array(n));
}

export async function sha256(data: string | Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  const bytes = typeof data === 'string' ? utf8(data) : data;
  return new Uint8Array(await webCrypto().subtle.digest('SHA-256', bytes));
}

/** RFC 4648 base64 of `user:pass`-style text (UTF-8). */
export function base64(text: string): string {
  let bin = '';
  for (const b of utf8(text)) bin += String.fromCharCode(b);
  return btoa(bin);
}
