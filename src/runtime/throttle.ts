import type { Clock } from './clock.ts';

/** Client-side request limits. Both are off by default. */
export interface ThrottleOptions {
  /** At most this many requests in flight at once (retries included). */
  maxConcurrent?: number;
  /** Token bucket: on average at most this many request starts per second. */
  requestsPerSecond?: number;
  /** Bucket size: how many requests may start back to back. Default `max(1, requestsPerSecond)`. */
  burst?: number;
}

/** Limits concurrency and request rate. Waits use the injected clock, so tests never sleep. */
export class Throttle {
  readonly #max: number;
  readonly #rate: number;
  readonly #burst: number;
  readonly #clock: Clock;
  readonly #queue: (() => void)[] = [];
  #active = 0;
  #tokens: number;
  #refilledAt: number;

  constructor(options: ThrottleOptions, clock: Clock) {
    this.#max = options.maxConcurrent ?? Infinity;
    this.#rate = options.requestsPerSecond ?? 0;
    this.#burst = options.burst ?? Math.max(1, this.#rate);
    if (!(this.#max >= 1)) throw new RangeError('throttle.maxConcurrent must be at least 1');
    if (this.#rate < 0 || !(this.#burst >= 1)) throw new RangeError('throttle.requestsPerSecond must be >= 0 and burst >= 1');
    this.#clock = clock;
    this.#tokens = this.#burst;
    this.#refilledAt = clock.now();
  }

  /** Requests currently holding a slot. */
  get active(): number {
    return this.#active;
  }

  /** Waits for a slot (and a rate token); call the returned function when the attempt is done. */
  async acquire(signal?: AbortSignal): Promise<() => void> {
    if (this.#active >= this.#max) {
      await new Promise<void>((resolve, reject) => {
        const wake = (): void => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        };
        const onAbort = (): void => {
          const i = this.#queue.indexOf(wake);
          if (i >= 0) this.#queue.splice(i, 1);
          reject(signal?.reason);
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        this.#queue.push(wake);
      });
    } else {
      this.#active++;
    }
    try {
      if (this.#rate > 0) await this.#takeToken(signal);
    } catch (err) {
      this.#release();
      throw err;
    }
    let released = false;
    return () => {
      if (!released) {
        released = true;
        this.#release();
      }
    };
  }

  #release(): void {
    const next = this.#queue.shift();
    if (next) next(); // the slot passes straight to the next waiter
    else this.#active--;
  }

  async #takeToken(signal: AbortSignal | undefined): Promise<void> {
    for (;;) {
      const now = this.#clock.now();
      this.#tokens = Math.min(this.#burst, this.#tokens + ((now - this.#refilledAt) / 1000) * this.#rate);
      this.#refilledAt = now;
      if (this.#tokens >= 1) {
        this.#tokens -= 1;
        return;
      }
      await this.#clock.sleep(Math.ceil(((1 - this.#tokens) / this.#rate) * 1000), signal);
    }
  }
}
