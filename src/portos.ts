import type * as M from './generated/models.ts';
import { PortosApi, type ListEndpointsParams } from './generated/operations.ts';
import { ApiError } from './runtime/errors.ts';
import { systemClock, type Clock } from './runtime/clock.ts';
import type { AttributeLike, CapabilityAttribute, CapabilityMessage } from './runtime/capability.ts';
import { paginate, withPath } from './runtime/pagination.ts';
import type { RequestOptions } from './runtime/request.ts';
import { Transport, type TransportOptions } from './runtime/transport.ts';

export interface PortOSOptions extends TransportOptions {
  /** Shorthand for `auth: accessToken`. */
  accessToken?: string;
}

/** Exact-match filters for {@link PortOS.endpoints}.query; several keys are ANDed. */
export interface EndpointFilter {
  id?: string;
  name?: string;
  type?: string;
  ownerId?: string;
  manufacturer?: string;
  model?: string;
  serialNumber?: string;
  enablement?: string;
  /** Endpoints declaring this capability interface name, e.g. `power`. */
  interfaces?: string;
  /** Members of this readable endpoint group. */
  groupId?: string;
}

/** A message target: an endpoint id, an endpoint object, or an explicit target. */
export type ControlTarget =
  | string
  | { readonly id: string; readonly targetType?: M.CreateMessageTargetType; readonly routeId?: string };

export interface ControlOptions extends RequestOptions {
  /**
   * `SYNC` makes the server wait for completion (up to its deadline); `FIRE_FORGET` returns after
   * storage; `AUTO` follows each plugin's declaration.
   */
  responseType?: M.CreateMessageRequestResponseType;
  /** Selects one advertised provider route of the target. */
  routeId?: string;
  /** After creating the request, wait until it reaches a final status (see {@link PortOS.waitForResult}). */
  wait?: boolean;
}

export interface WaitOptions extends RequestOptions {
  /** Seconds the server may hold each long poll (`Prefer: wait=<n>`), 1-30. Default 30. */
  pollSeconds?: number;
}

/** Statuses a message request can still leave; every other status (including unknown ones) is final. */
const PENDING_STATUSES: ReadonlySet<string> = new Set(['QUEUED', 'IN_PROGRESS']);

/** Reports whether a message request status is final (SUCCEEDED, PARTIALLY_SUCCEEDED, FAILED, ...). */
export function isFinalStatus(status: M.MessageRequestStatus): boolean {
  return !PENDING_STATUSES.has(status);
}

export interface QueryOptions extends RequestOptions {
  /** Include each endpoint's attribute states. */
  attributes?: boolean;
  /** Page size, 1-100. */
  pageSize?: number;
}

/** The parts of a resource id `port1/<principalType>/<principalId>/<collection>/<id>`. */
export interface ResourceIdParts {
  namespace: string;
  principalType: string;
  principalId: string;
  id: string;
}

/** Splits `port1/principals/abc/subscriptions/xyz` into the path parameters operations take. */
export function parseResourceId(id: string, collection: string): ResourceIdParts {
  const parts = id.split('/');
  if (parts.length !== 5 || parts[3] !== collection || parts.some((p) => p === '')) {
    throw new TypeError(`not a ${collection} id: ${id}`);
  }
  const [namespace, principalType, principalId, , rid] = parts as [string, string, string, string, string];
  return { namespace, principalType, principalId, id: rid };
}

/** Builds the Query expression for an EndpointFilter. */
export function endpointQuery(filter: EndpointFilter): M.Query {
  const nodes: M.Query[] = Object.entries(filter)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, value]) => ({ match: { key, value: String(value) } }));
  if (nodes.length === 0) return {};
  return nodes.length === 1 ? (nodes[0] as M.Query) : { and: nodes };
}

const ATTRIBUTES_EXPAND = 'interfaces.attributes';

/** The quoted entity tag for If-Match / If-None-Match: the ETag header, else the body etag. */
function entityTag(header: string | null, bodyEtag: string): string {
  if (header) return header;
  return bodyEtag.startsWith('"') || bodyEtag.startsWith('W/"') ? bodyEtag : `"${bodyEtag}"`;
}

/** Calls read with an onResponse hook that captures the ETag header, and returns both. */
async function withETag<T>(options: RequestOptions, read: (options: RequestOptions) => Promise<T>): Promise<[T, string | null]> {
  let etag: string | null = null;
  const value = await read({
    ...options,
    onResponse: (status, headers) => {
      etag = headers.get('etag');
      options.onResponse?.(status, headers);
    },
  });
  return [value, etag];
}

/**
 * The Port OS client: the common tasks as one call each, plus every operation under `api`.
 *
 * ```ts
 * const portos = new PortOS({ accessToken: process.env.PORTOS_ACCESS_TOKEN });
 * const [lamp] = await portos.endpoints.query({ name: 'Floor lamp' });
 * const req = await portos.control(lamp, power.turnOff(), { wait: true });
 * console.log(req.status); // SUCCEEDED, PARTIALLY_SUCCEEDED or FAILED
 * ```
 */
export class PortOS {
  /** Every API operation, grouped by tag: `portos.api.endpoints.listEndpoints(...)`. */
  readonly api: PortosApi;
  readonly transport: Transport;
  readonly #clock: Clock;

  /** Find and read endpoints. */
  readonly endpoints: {
    /** Iterates every endpoint the caller can see (all pages). */
    list(params?: ListEndpointsParams, options?: RequestOptions): AsyncIterableIterator<M.Endpoint>;
    /** Returns every endpoint matching filter (exact matches; ANDed), or a raw Query expression. */
    query(filter: EndpointFilter | { query: M.Query }, options?: QueryOptions): Promise<M.Endpoint[]>;
    /** Iterates endpoints matching filter, page by page. */
    queryAll(filter: EndpointFilter | { query: M.Query }, options?: QueryOptions): AsyncIterableIterator<M.Endpoint>;
    /**
     * Reads one endpoint by id, with its attribute states; undefined when not found. `fresh` asks
     * the device for current values (`forceDeviceAttributeQuery`); otherwise values may be absent.
     */
    get(id: string, options?: RequestOptions & { fresh?: boolean }): Promise<M.Endpoint | undefined>;
  };

  /** Manage subscriptions. */
  readonly subscriptions: {
    list(options?: RequestOptions): AsyncIterableIterator<M.Subscription>;
    get(id: string, options?: RequestOptions): Promise<M.Subscription>;
    create(subscription: M.SubscriptionInput, options?: RequestOptions): Promise<M.Subscription>;
    /** Deletes a subscription; reads its current etag for If-Match unless `ifMatch` is given. */
    delete(id: string, options?: RequestOptions & { ifMatch?: string }): Promise<void>;
  };

  /** Manage endpoint simulators (simulated devices). */
  readonly simulators: {
    list(options?: RequestOptions): AsyncIterableIterator<M.Simulator>;
    get(id: string, options?: RequestOptions): Promise<M.Simulator>;
    create(body: M.UpsertSimulatorRequest, options?: RequestOptions): Promise<M.Simulator>;
    /** Deletes a simulator; reads its current etag for If-Match unless `ifMatch` is given. */
    delete(id: string, options?: RequestOptions & { ifMatch?: string }): Promise<void>;
  };

  constructor(opts: PortOSOptions = {}) {
    const { accessToken, ...rest } = opts;
    this.transport = new Transport(accessToken !== undefined && rest.auth === undefined ? { ...rest, auth: accessToken } : rest);
    this.#clock = opts.clock ?? systemClock;
    const api = new PortosApi(this.transport);
    this.api = api;

    const queryAll = (filter: EndpointFilter | { query: M.Query }, options: QueryOptions = {}): AsyncIterableIterator<M.Endpoint> => {
      const { attributes, pageSize, ...req } = options;
      const body: M.EndpointQueryRequest = {
        query: 'query' in filter && typeof filter.query === 'object' ? filter.query : endpointQuery(filter as EndpointFilter),
      };
      if (attributes) body.expand = [ATTRIBUTES_EXPAND];
      if (pageSize !== undefined) body.paginationContext = { maxResults: pageSize };
      return paginate<M.Endpoint>(
        (token) => api.endpoints.endpointQuery(token === undefined ? body : withPath(body, 'paginationContext.nextToken', token), req),
        'paginationContext.nextToken',
        'results',
      );
    };

    this.endpoints = {
      list: (params = {}, options) => api.endpoints.listEndpointsAll(params, options),
      query: async (filter, options) => {
        const out: M.Endpoint[] = [];
        for await (const ep of queryAll(filter, options)) out.push(ep);
        return out;
      },
      queryAll,
      get: async (id, options = {}) => {
        const { fresh, ...req } = options;
        const params: ListEndpointsParams = { id, expand: [ATTRIBUTES_EXPAND] };
        if (fresh) params.forceDeviceAttributeQuery = true;
        const res = await api.endpoints.listEndpoints(params, req);
        return res.results[0];
      },
    };

    const sub = (id: string) => {
      const p = parseResourceId(id, 'subscriptions');
      return { namespace: p.namespace, principalType: p.principalType, principalId: p.principalId, subscriptionId: p.id };
    };
    this.subscriptions = {
      list: (options) => api.subscriptions.listSubscriptionsAll({}, options),
      get: (id, options) => api.subscriptions.getSubscription(sub(id), options),
      create: (subscription, options) => api.subscriptions.upsertSubscription({ subscription }, {}, options),
      delete: async (id, options = {}) => {
        const { ifMatch, ...req } = options;
        let tag = ifMatch;
        if (tag === undefined) {
          const [cur, header] = await withETag(req, (o) => api.subscriptions.getSubscription(sub(id), o));
          tag = entityTag(header, cur.etag);
        }
        await api.subscriptions.deleteSubscription({ ...sub(id), ifMatch: tag }, req);
      },
    };

    this.simulators = {
      list: (options) => api.endpointSimulators.listSimulatorsAll({}, options),
      get: (id, options) => api.endpointSimulators.getSimulator({ id }, options),
      create: (body, options) => api.endpointSimulators.upsertSimulator(body, {}, options),
      delete: async (id, options = {}) => {
        const { ifMatch, ...req } = options;
        let tag = ifMatch;
        if (tag === undefined) {
          const [cur, header] = await withETag(req, (o) => api.endpointSimulators.getSimulator({ id }, o));
          tag = entityTag(header, cur.etag);
        }
        await api.endpointSimulators.deleteSimulator({ id, ifMatch: tag }, req);
      },
    };
  }

  /**
   * Sends a capability message (`power.turnOff()`, `brightness.setBrightness({ brightness: 40 })`)
   * to a target as a durable message request (`upsertMessageRequest`, POST /message-requests).
   * The call carries a generated Idempotency-Key, so a retry attaches to the same request and
   * never resends the command. With `wait: true` it returns once the request is final.
   */
  async control(target: ControlTarget, message: CapabilityMessage, options: ControlOptions = {}): Promise<M.MessageRequest> {
    const { responseType, routeId, wait, ...req } = options;
    const t: M.CreateMessageTarget =
      typeof target === 'string' ? { type: 'ENDPOINT', id: target } : { type: target.targetType ?? 'ENDPOINT', id: target.id };
    const route = routeId ?? (typeof target === 'string' ? undefined : target.routeId);
    if (route !== undefined) t.routeId = route;
    const body: M.CreateMessageRequest = { target: t, message };
    if (responseType !== undefined) body.responseType = responseType;
    const [created, etag] = await withETag(req, (o) => this.api.messages.upsertMessageRequest(body, {}, o));
    if (!wait || isFinalStatus(created.status)) return created;
    const { idempotencyKey: _key, ...readOptions } = req;
    return this.#wait(created, etag, readOptions);
  }

  /**
   * Waits until a message request is final (anything but QUEUED / IN_PROGRESS), using the
   * server's ETag long poll (`If-None-Match` + `Prefer: wait=<n>`) on getMessageRequest.
   * The server's deadline bounds the wait; pass a `signal` to stop earlier.
   */
  async waitForResult(request: string | M.MessageRequest, options: WaitOptions = {}): Promise<M.MessageRequest> {
    if (typeof request !== 'string' && isFinalStatus(request.status)) return request;
    const id = typeof request === 'string' ? request : request.id;
    const [current, etag] = await withETag(options, (o) => this.api.messages.getMessageRequest({ id }, o));
    return this.#wait(current, etag, options);
  }

  async #wait(current: M.MessageRequest, etag: string | null, options: WaitOptions): Promise<M.MessageRequest> {
    const { pollSeconds = 30, ...req } = options;
    const wait = Math.max(1, Math.min(30, Math.floor(pollSeconds)));
    // The server holds each poll for up to `wait` seconds; give the attempt room beyond that.
    const timeoutMs = req.timeoutMs ?? (wait + 15) * 1000;
    let tag = etag;
    while (!isFinalStatus(current.status)) {
      req.signal?.throwIfAborted();
      if (tag === null) {
        // No ETag to long-poll on: plain polling, once a second.
        await this.#clock.sleep(1000, req.signal);
        [current, tag] = await withETag({ ...req, timeoutMs }, (o) => this.api.messages.getMessageRequest({ id: current.id }, o));
        continue;
      }
      try {
        const ifNoneMatch = tag;
        [current, tag] = await withETag({ ...req, timeoutMs }, (o) =>
          this.api.messages.getMessageRequest({ id: current.id, ifNoneMatch, prefer: `wait=${wait}` }, o),
        );
      } catch (err) {
        if (err instanceof ApiError && err.status === 304) continue; // unchanged within the wait
        throw err;
      }
    }
    return current;
  }

  /**
   * Reads a typed attribute (`power.ATTRIBUTES.power`) of an endpoint. Pass an endpoint read with
   * attributes to avoid a request, or an id to fetch it with a fresh device read. Check the
   * attribute's `sampledAt` (via `attr.find`) when freshness matters.
   */
  async readAttribute<T>(
    endpoint: string | { readonly id: string; readonly attributes?: readonly AttributeLike[] | null },
    attr: CapabilityAttribute<T>,
    options?: RequestOptions,
  ): Promise<T | undefined> {
    if (typeof endpoint !== 'string' && endpoint.attributes) return attr.read(endpoint);
    const ep = await this.endpoints.get(typeof endpoint === 'string' ? endpoint : endpoint.id, { ...options, fresh: true });
    return attr.read(ep);
  }
}
