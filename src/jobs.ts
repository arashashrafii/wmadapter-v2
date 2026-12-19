export class JobIdempotencyConflict extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JobIdempotencyConflict";
  }
}

interface ChallengeNotice {
  providerName: string;
  challengeUrl: string;
}

export class InferenceJob<T = unknown> {
  readonly jobId: string;
  readonly model: string;
  readonly createdAt: number;
  readonly fingerprint: string;
  result: T | undefined;
  error: unknown = undefined;
  done = false;
  updatedAt: number;
  private promise: Promise<T>;
  private challengeNotice?: ChallengeNotice;
  private readonly challengeListeners = new Set<(notice: ChallengeNotice) => void>();

  publishChallengeNotice(notice: ChallengeNotice): void {
    this.challengeNotice = notice;
    for (const listener of this.challengeListeners) listener(notice);
  }

  clearChallengeNotice(): void {
    this.challengeNotice = undefined;
  }

  subscribeToChallengeNotices(listener: (notice: ChallengeNotice) => void): () => void {
    if (this.done) return () => {};
    this.challengeListeners.add(listener);
    if (this.challengeNotice) listener(this.challengeNotice);
    return () => { this.challengeListeners.delete(listener); };
  }

  constructor(
    jobId: string,
    model: string,
    fingerprint: string,
    factory: (job: InferenceJob<T>) => Promise<T>,
  ) {
    this.jobId = jobId;
    this.model = model;
    this.createdAt = Date.now() / 1000;
    this.updatedAt = this.createdAt;
    this.fingerprint = fingerprint;
    this.promise = this.run(factory);
  }

  get status(): "failed" | "completed" | "in_progress" {
    if (this.error !== undefined) return "failed";
    if (this.done) return "completed";
    return "in_progress";
  }

  private async run(factory: (job: InferenceJob<T>) => Promise<T>): Promise<T> {
    try {
      const value = await factory(this);
      this.result = value;
      return value;
    } catch (err) {
      this.error = err;
      throw err;
    } finally {
      this.clearChallengeNotice();
      this.challengeListeners.clear();
      this.done = true;
      this.updatedAt = Date.now() / 1000;
    }
  }

  async wait(): Promise<T> {
    return this.promise;
  }
}

export class InferenceJobStore {
  private readonly retentionSeconds: number;
  private readonly jobs = new Map<string, InferenceJob<unknown>>();
  private readonly idempotency = new Map<string, string>();

  constructor(retentionSeconds = 3600) {
    this.retentionSeconds = Math.max(0, retentionSeconds);
  }

  private purge(): void {
    const cutoff = Date.now() / 1000 - this.retentionSeconds;
    for (const [jobId, job] of this.jobs.entries()) {
      if (job.done && job.updatedAt < cutoff) {
        this.jobs.delete(jobId);
        for (const [key, mappedId] of this.idempotency.entries()) {
          if (mappedId === jobId) {
            this.idempotency.delete(key);
          }
        }
      }
    }
  }

  create<T>(
    jobId: string,
    model: string,
    fingerprint: string,
    factory: (job: InferenceJob<T>) => Promise<T>,
    idempotencyKey?: string | null,
  ): { job: InferenceJob<T>; created: boolean } {
    this.purge();
    if (idempotencyKey) {
      const existingId = this.idempotency.get(idempotencyKey);
      if (existingId) {
        const existing = this.jobs.get(existingId) as InferenceJob<T> | undefined;
        if (existing) {
          if (existing.fingerprint !== fingerprint) {
            throw new JobIdempotencyConflict(
              "Idempotency-Key was already used for a different request",
            );
          }
          return { job: existing, created: false };
        }
        this.idempotency.delete(idempotencyKey);
      }
    }

    const job = new InferenceJob(jobId, model, fingerprint, factory);
    // Prevent unhandled rejection crashes if caller disconnects or polls later
    job.wait().catch(() => {});
    this.jobs.set(jobId, job as InferenceJob<unknown>);
    if (idempotencyKey) {
      this.idempotency.set(idempotencyKey, jobId);
    }
    return { job, created: true };
  }

  get(jobId: string): InferenceJob<unknown> | undefined {
    this.purge();
    return this.jobs.get(jobId);
  }

  clear(): void {
    this.jobs.clear();
    this.idempotency.clear();
  }
}
