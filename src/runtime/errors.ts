import { requestIdOf } from './hooks.ts';

/**
 * An API error response, decoded from the Port OS `Error` schema (`code`, `family`, `message`).
 * Branch on `code` or `family` (see the generated `ErrorCode` and `ErrorFamily` constants);
 * show `message`.
 */
export class ApiError extends Error {
  override readonly name: string = 'ApiError';
  /** HTTP status. */
  readonly status: number;
  /** The specific failure, e.g. `NOT_FOUND`; `HTTP_<status>` when the body was not a Port OS error. */
  readonly code: string;
  /** The broad class, e.g. `NOT_FOUND`, `AUTHENTICATION`; `UNKNOWN` when the body was not a Port OS error. */
  readonly family: string;
  /** Structured details, when the server sent them. */
  readonly details: { readonly [key: string]: unknown } | undefined;
  /** Per-item failures of an atomic batch request, when the server sent them. */
  readonly errors: readonly unknown[] | undefined;
  /** The operation that failed. */
  readonly operationId: string;
  /** The decoded body (JSON when possible, else text). */
  readonly body: unknown;
  /** The response headers, when there was a response. */
  readonly headers: Headers | undefined;
  /** The server's `X-Request-ID`: quote it in support requests. */
  readonly requestId: string | undefined;

  constructor(init: {
    status: number;
    code: string;
    family: string;
    message: string;
    operationId: string;
    details?: { readonly [key: string]: unknown } | undefined;
    errors?: readonly unknown[] | undefined;
    body?: unknown;
    headers?: Headers | undefined;
  }) {
    super(init.message);
    this.status = init.status;
    this.code = init.code;
    this.family = init.family;
    this.details = init.details;
    this.errors = init.errors;
    this.operationId = init.operationId;
    this.body = init.body;
    this.headers = init.headers;
    this.requestId = init.headers ? requestIdOf(init.headers) : undefined;
  }

  /** Decodes an error response body. Accepts the Port OS Error shape and OAuth `error` bodies. */
  static from(status: number, statusText: string, text: string, operationId: string, headers?: Headers): ApiError {
    let body: unknown = text;
    try {
      body = text === '' ? undefined : JSON.parse(text);
    } catch {
      // not JSON: keep the text
    }
    const o = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
    const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);
    const code = str(o['code']) ?? str(o['error']) ?? `HTTP_${status}`;
    const family = str(o['family']) ?? (str(o['error']) ? 'AUTHENTICATION' : 'UNKNOWN');
    const message =
      str(o['message']) ?? str(o['error_description']) ?? (`${status} ${statusText}`.trim() || `HTTP ${status}`);
    const details = typeof o['details'] === 'object' && o['details'] !== null ? (o['details'] as Record<string, unknown>) : undefined;
    const errors = Array.isArray(o['errors']) ? (o['errors'] as unknown[]) : undefined;
    return new ApiError({ status, code, family, message, operationId, details, errors, body, headers });
  }
}

/** A request attempt exceeded its timeout. */
export class PortosTimeoutError extends Error {
  override readonly name = 'PortosTimeoutError';
  readonly operationId: string;
  readonly timeoutMs: number;

  constructor(operationId: string, timeoutMs: number) {
    super(`${operationId}: no response within ${timeoutMs} ms`);
    this.operationId = operationId;
    this.timeoutMs = timeoutMs;
  }
}
