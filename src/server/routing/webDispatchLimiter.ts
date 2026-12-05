import { HttpError } from "../../validation";

export interface WebDispatchCapacity {
  allowed: boolean;
  capacity: number;
  used: number;
  retryAfterMs: number;
}

/** Per-provider rolling-window limiter for actual browser submissions. */
export class WebDispatchLimiter {
  private readonly dispatches = new Map<string, number[]>();
  constructor(private readonly now: () => number = Date.now, private readonly windowMs = 60_000) {}

  consume(providerId: string, capacity: number, cancelled: () => boolean): WebDispatchCapacity {
    if (cancelled()) throw new HttpError(409, "Job was cancelled before web provider dispatch.");
    const state = this.tryDispatch(providerId, capacity);
    if (!state.allowed) {
      throw new HttpError(429,
        `Web dispatch capacity exhausted for ${providerId}: ${state.used}/${state.capacity} submissions used in the rolling 60-second window.`,
        { "Retry-After": String(Math.ceil(state.retryAfterMs / 1000)) },
      );
    }
    return state;
  }

  tryDispatch(providerId: string, capacity: number): WebDispatchCapacity {
    const now = this.now();
    const limit = Math.max(1, Math.floor(capacity));
    const recent = (this.dispatches.get(providerId) ?? []).filter((time) => time > now - this.windowMs);
    if (recent.length >= limit) {
      this.dispatches.set(providerId, recent);
      return { allowed: false, capacity: limit, used: recent.length, retryAfterMs: Math.max(1, recent[0] + this.windowMs - now) };
    }
    recent.push(now);
    this.dispatches.set(providerId, recent);
    return { allowed: true, capacity: limit, used: recent.length, retryAfterMs: 0 };
  }

  async dispatch<T>(providerId: string, capacity: number, cancelled: () => boolean, submit: () => Promise<T>): Promise<T> {
    this.consume(providerId, capacity, cancelled);
    return submit();
  }

  usage(providerId: string): number {
    const cutoff = this.now() - this.windowMs;
    const recent = (this.dispatches.get(providerId) ?? []).filter((time) => time > cutoff);
    this.dispatches.set(providerId, recent);
    return recent.length;
  }
}
