/**
 * Shared manual-verification recovery contract (issue #24).
 *
 * One flow for every browser-backed provider, used by chat streams
 * (`POST /v1/chat/completions` streaming, playground streams) and by admin
 * diagnostics (provider test-chat, doctor probe). Cookie validation (#23)
 * keeps its own purpose-specific lifecycle on top of the same one-time
 * links; nothing here re-implements browser-tab ownership (#22).
 *
 * Contract summary:
 * - Classification: the browser driver classifies what it saw on the page
 *   (`challengeType` on the thrown error, mirrored to
 *   `PlaywrightDriver.failedChallenge`). `classifyChallengeFailure` only
 *   extracts that already-made classification; it never inspects pages.
 * - Link: `ChallengeLinkManager.createChallengeSession` mints a signed,
 *   single-use token (`signChallengeToken`) bound to provider + job; the
 *   clickable URL is `<publicBaseUrl>/challenge/<token>`. Consumption
 *   (`resolveToken`, REST verify or the `/ws/challenge-auth` finish) burns
 *   the token exactly once and wakes the held operation.
 * - Hold/resume: the caller awaits `waitForResolution`, then claims the
 *   single resume with `claimManualVerificationResume` before re-running
 *   the original operation once. Expiry/cancel clean up via the manager.
 * - State shown to users: `waiting` (link issued, operation held),
 *   `resolved` (verified, operation resumed), `expired`, `cancelled`.
 */

export type ChallengeKind = "cloudflare" | "captcha" | "login_wall" | "abuse_banner";

export const CHALLENGE_KINDS: readonly ChallengeKind[] = [
  "cloudflare",
  "captcha",
  "login_wall",
  "abuse_banner",
];

/** Why a verification session exists. Cookie validation stays opt-in/special. */
export type ManualVerificationPurpose = "chat_stream" | "provider_test_chat" | "cookie_validation";

/** User-facing state of a held operation. */
export type ManualVerificationState = "waiting" | "resolved" | "expired" | "cancelled";

/** Internal session status stored by ChallengeLinkManager. */
export type ChallengeSessionStatusName = ManualVerificationState | "pending";

export function toManualVerificationState(status: ChallengeSessionStatusName): ManualVerificationState {
  switch (status) {
    case "pending":
      return "waiting";
    case "resolved":
      return "resolved";
    case "expired":
      return "expired";
    case "cancelled":
      return "cancelled";
    default:
      return "waiting";
  }
}

export interface ClassifiedChallenge {
  type: ChallengeKind;
  detail: string;
}

function asChallengeKind(value: unknown): ChallengeKind | null {
  return typeof value === "string" && (CHALLENGE_KINDS as readonly string[]).includes(value)
    ? (value as ChallengeKind)
    : null;
}

/**
 * Extracts the browser driver's challenge classification from a failed turn.
 * Recognizes, in order: a `failedChallenge` snapshot ({ type, detail }), a
 * `challengeType` property on the error (including ChallengeFrozenError),
 * and nothing else — unclassified failures return null so callers keep
 * their existing non-challenge handling (blocked page, DOM drift, ...).
 */
export function classifyChallengeFailure(
  error: unknown,
  failedChallenge?: { type?: unknown; detail?: unknown } | null,
): ClassifiedChallenge | null {
  const fromSnapshot = failedChallenge ? asChallengeKind(failedChallenge.type) : null;
  if (fromSnapshot) {
    return {
      type: fromSnapshot,
      detail: typeof failedChallenge?.detail === "string" && failedChallenge.detail
        ? failedChallenge.detail
        : "Challenge detected",
    };
  }
  if (error && typeof error === "object") {
    const type = asChallengeKind((error as { challengeType?: unknown }).challengeType);
    if (type) {
      return {
        type,
        detail: error instanceof Error && error.message ? error.message : "Challenge detected",
      };
    }
  }
  return null;
}

/** Payload emitted to a streaming/diagnostic client when an operation is held. */
export interface ManualVerificationHoldInfo {
  /** `attemptId` (session jti) for status polling and cancellation. */
  attemptId: string;
  state: ManualVerificationState;
  providerId: string;
  providerName: string;
  challengeType: string;
  /** Clickable one-time verification link. */
  challengeUrl: string;
  expiresAtMs: number;
  expiresInSeconds: number;
  purpose: ManualVerificationPurpose;
}

/** Status payload for `GET /admin/manual-verification/:attemptId`. */
export interface ManualVerificationStatusInfo extends ManualVerificationHoldInfo {
  /** Present after a resolved diagnostics attempt re-ran its operation. */
  result?: string;
  /** Present when the single resumed operation failed. */
  error?: string;
}
