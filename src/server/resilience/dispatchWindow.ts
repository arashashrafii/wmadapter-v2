import { HttpError } from "../../validation";

export const DISPATCH_WINDOW_MS = 60_000;

/** A web prompt was stopped before submission, so the provider never saw it. */
export class DispatchRefusedError extends HttpError {}

export class ProviderCapacityError extends DispatchRefusedError {
  readonly capacity: number;
  readonly used: number;

  constructor(providerId: string, limit: number, retryAfterSeconds: number, used?: number) {
    super(
      429,
      `${providerId} is at capacity (${used ?? limit}/${limit} requests per 60s used); retry after ${retryAfterSeconds}s`,
      { "Retry-After": String(retryAfterSeconds) },
    );
    this.name = "ProviderCapacityError";
    this.capacity = limit;
    this.used = used ?? limit;
  }
}

export class DispatchCancelledError extends DispatchRefusedError {
  constructor() {
    super(409, "Job cancelled by operator");
    this.name = "DispatchCancelledError";
  }
}

/**
 * Rolling 60-second cap on web prompt submissions, per provider.
 * A limit of 0 or undefined disables the cap. State is in memory only.
 */
export class RollingDispatchWindow {
  private readonly sent = new Map<string, number[]>();

  constructor(private readonly now: () => number = Date.now) {}

  /** Throws when one more dispatch would exceed the cap. Does not count. */
  assertCapacity(providerId: string, limit: number | undefined): void {
    const times = this.recent(providerId);
    if (!limit || limit <= 0 || times.length < limit) return;
    // The slot frees up when enough of the oldest dispatches leave the window.
    const freesAt = times[times.length - limit] + DISPATCH_WINDOW_MS;
    throw new ProviderCapacityError(providerId, limit, Math.max(1, Math.ceil((freesAt - this.now()) / 1000)), times.length);
  }

  /** Counts one dispatch, or throws without counting when the cap is reached. */
  reserve(providerId: string, limit: number | undefined): void {
    this.assertCapacity(providerId, limit);
    // Counted even without a cap, so a newly set cap sees the last 60 seconds.
    this.recent(providerId).push(this.now());
  }

  /** Dispatches counted for this provider in the current rolling window. */
  usage(providerId: string): number {
    return this.recent(providerId).length;
  }

  private recent(providerId: string): number[] {
    const cutoff = this.now() - DISPATCH_WINDOW_MS;
    const times = (this.sent.get(providerId) ?? []).filter((time) => time > cutoff);
    this.sent.set(providerId, times);
    return times;
  }
}
