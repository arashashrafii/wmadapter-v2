export class ProviderQueueFullError extends Error {
  readonly provider: string;
  readonly retryAfter: number;

  constructor(provider: string, retryAfter = 1) {
    super(`provider queue is full for ${provider}`);
    this.name = "ProviderQueueFullError";
    this.provider = provider;
    this.retryAfter = Math.max(1, Math.floor(retryAfter));
  }
}

export class ProviderQueueTimeoutError extends Error {
  readonly provider: string;
  readonly waitMs: number;

  constructor(provider: string, waitMs: number) {
    super(`provider queue wait timed out for ${provider} after ${waitMs}ms`);
    this.name = "ProviderQueueTimeoutError";
    this.provider = provider;
    this.waitMs = waitMs;
  }
}

export class ProviderSchedulerClosedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProviderSchedulerClosedError";
  }
}

interface QueueEntry<T> {
  operation: () => Promise<T>;
  deadline: number;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
  cancelled: boolean;
}

export class ProviderScheduler {
  readonly providerName: string;
  readonly queueCapacity: number;
  readonly queueWaitTimeoutMs: number;
  private readonly queue: QueueEntry<unknown>[] = [];
  private active = false;
  private closed = false;

  constructor(
    providerName: string,
    queueCapacity = 32,
    queueWaitTimeoutMs = 30_000,
  ) {
    this.providerName = providerName;
    this.queueCapacity = Math.max(1, queueCapacity);
    this.queueWaitTimeoutMs = Math.max(0, queueWaitTimeoutMs);
  }

  submit<T>(operation: () => Promise<T>): Promise<T> {
    if (this.closed) {
      return Promise.reject(
        new ProviderSchedulerClosedError(`provider scheduler for ${this.providerName} is stopped`),
      );
    }
    if (this.queue.length >= this.queueCapacity) {
      const retryAfter = Math.max(1, Math.floor(this.queueWaitTimeoutMs / 1000));
      return Promise.reject(new ProviderQueueFullError(this.providerName, retryAfter));
    }

    const deadline = Date.now() + this.queueWaitTimeoutMs;
    return new Promise<T>((resolve, reject) => {
      const entry: QueueEntry<T> = {
        operation,
        deadline,
        resolve,
        reject,
        cancelled: false,
      };
      this.queue.push(entry as QueueEntry<unknown>);
      this.drain();
    });
  }

  private drain(): void {
    if (this.active || this.closed) {
      return;
    }
    const next = this.queue.shift();
    if (!next) {
      return;
    }
    if (next.cancelled) {
      this.drain();
      return;
    }
    if (Date.now() > next.deadline) {
      next.reject(new ProviderQueueTimeoutError(this.providerName, this.queueWaitTimeoutMs));
      this.drain();
      return;
    }

    this.active = true;
    Promise.resolve()
      .then(() => next.operation())
      .then(
        (result) => {
          next.resolve(result);
        },
        (err) => {
          next.reject(err);
        },
      )
      .finally(() => {
        this.active = false;
        this.drain();
      });
  }

  schedulerStatus(): Record<string, unknown> {
    return {
      queue_depth: this.queue.length,
      queue_capacity: this.queueCapacity,
      queue_wait_timeout_ms: this.queueWaitTimeoutMs,
      active: this.active ? 1 : 0,
      worker_running: this.active || this.queue.length > 0,
    };
  }

  stop(): void {
    this.closed = true;
    while (this.queue.length > 0) {
      const entry = this.queue.shift();
      if (entry) {
        entry.cancelled = true;
        entry.reject(
          new ProviderSchedulerClosedError(`provider scheduler for ${this.providerName} is stopped`),
        );
      }
    }
  }
}
