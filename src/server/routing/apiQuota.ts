import type { StoredGeminiKey } from "../store";

/**
 * Local accounting for the configured per-key quota of the official API pools.
 * Windows are fixed (60 seconds and 24 hours from the first use). They are not
 * aligned with any provider's own reset time.
 */
const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

export function currentUsage(key: StoredGeminiKey, now = Date.now()): { rpmUsed: number; rpdUsed: number } {
  // A counter without a window start predates this accounting and is stale.
  const open = (startedAt: number | undefined, length: number) =>
    startedAt !== undefined && now - startedAt < length;
  return {
    rpmUsed: open(key.rpmWindowStartedAt, MINUTE_MS) ? key.rpmUsed : 0,
    rpdUsed: open(key.rpdWindowStartedAt, DAY_MS) ? key.rpdUsed : 0,
  };
}

export function hasQuota(key: StoredGeminiKey, now = Date.now()): boolean {
  const used = currentUsage(key, now);
  return used.rpmUsed < key.rpmLimit && used.rpdUsed < key.rpdLimit;
}

export function keyServesModel(key: StoredGeminiKey, modelId: string, now = Date.now()): boolean {
  return (
    key.status !== "DISABLED" &&
    (key.status !== "COOLDOWN" || key.cooldownUntilMs <= now) &&
    (key.assignedModels.length === 0 || key.assignedModels.includes(modelId))
  );
}

/** Count one dispatched request against the key, opening new windows as needed. */
export function reserveQuota(key: StoredGeminiKey, now = Date.now()): void {
  const used = currentUsage(key, now);
  if (used.rpmUsed === 0) key.rpmWindowStartedAt = now;
  if (used.rpdUsed === 0) key.rpdWindowStartedAt = now;
  key.rpmUsed = Math.min(key.rpmLimit, used.rpmUsed + 1);
  key.rpdUsed = used.rpdUsed + 1;
}
