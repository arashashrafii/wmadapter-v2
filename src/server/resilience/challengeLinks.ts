import {
  isValidPublicBaseUrl,
  signChallengeToken,
  verifyChallengeToken,
  verifyPassword,
} from "../crypto";
import type { BrowserDriverMode } from "../browserDriver";
import type { StoreRepository } from "../store";
import {
  toManualVerificationState,
  type ManualVerificationPurpose,
  type ManualVerificationState,
  type ManualVerificationStatusInfo,
} from "./manualVerification";

export type ChallengeSessionStatus = "pending" | "resolved" | "expired" | "cancelled";

export interface ChallengeSessionRecord {
  jti: string;
  providerId: string;
  providerName: string;
  jobId: string;
  challengeType: string;
  driverMode: BrowserDriverMode;
  createdAtMs: number;
  expiresAtMs: number;
  status: ChallengeSessionStatus;
  challengeUrl: string;
  path: string;
  waiters: Array<(outcome: "resolved" | "timeout" | "cancelled") => void>;
  purpose?: ManualVerificationPurpose;
  /** Generic (#24) diagnostics outcome, recorded once by the resuming continuation. */
  manualVerificationResult?: string;
  manualVerificationError?: string;
  manualVerificationResumeClaimed?: boolean;
  validationCandidate?: string;
  validationProfileDir?: string;
  validationResult?: string;
  validationState?: "pending" | "validating" | "finishing" | "succeeded" | "failed" | "cancelled" | "expired";
  validationExpiryTimer?: ReturnType<typeof setTimeout>;
  validationCleanup?: () => Promise<void> | void;
  /** Closes the interactive browser currently attached to this attempt. */
  validationSessionClose?: () => Promise<void> | void;
  validationRestored?: boolean;
}

export interface PublicChallengeInfo {
  providerId: string;
  providerName: string;
  challengeType: string;
  driverMode: BrowserDriverMode;
  expiresInSeconds: number;
  pinRequired: boolean;
  status: ChallengeSessionStatus;
  /** User-facing #24 state: waiting | resolved | expired | cancelled. */
  state: ManualVerificationState;
  /** Session jti; doubles as the admin attempt id for status/cancel calls. */
  attemptId: string;
  purpose?: ManualVerificationPurpose;
}

export class ChallengeHoldExpiredError extends Error {
  readonly challengeUrl: string;
  readonly providerId: string;
  readonly httpStatus: 429 | 503;
  /** How a streaming hold ended without resolution (undefined for non-streaming). */
  readonly holdOutcome?: "timeout" | "cancelled";

  constructor(
    providerId: string,
    challengeUrl: string,
    httpStatus: 429 | 503,
    message?: string,
    holdOutcome?: "timeout" | "cancelled",
  ) {
    super(
      message ??
        `[WMAdapter] Human verification required on ${providerId}. Open ${challengeUrl} to solve and resume.`,
    );
    this.name = "ChallengeHoldExpiredError";
    this.providerId = providerId;
    this.challengeUrl = challengeUrl;
    this.httpStatus = httpStatus;
    this.holdOutcome = holdOutcome;
  }
}

export class ChallengeLinkManager {
  private readonly store: StoreRepository;
  private readonly sessions = new Map<string, ChallengeSessionRecord>();
  private readonly consumedJtis = new Set<string>();

  constructor(store: StoreRepository) {
    this.store = store;
  }

  private resolveBaseUrl(originBaseUrl?: string): string {
    const configured = this.store.get().settings.publicBaseUrl?.trim();
    if (configured && isValidPublicBaseUrl(configured)) {
      return configured.replace(/\/$/, "");
    }
    if (originBaseUrl && isValidPublicBaseUrl(originBaseUrl)) {
      return originBaseUrl.replace(/\/$/, "");
    }
    return "http://127.0.0.1:3000";
  }

  private pruneExpired(): void {
    const now = Date.now();
    for (const [jti, sess] of this.sessions.entries()) {
      if (sess.expiresAtMs + 60_000 < now) {
        this.sessions.delete(jti);
      }
    }
    if (this.consumedJtis.size > 1000) {
      const iter = this.consumedJtis.values();
      for (let i = 0; i < 200; i++) {
        const next = iter.next();
        if (next.done) break;
        this.consumedJtis.delete(next.value);
      }
    }
  }

  createChallengeSession(params: {
    providerId: string;
    providerName: string;
    jobId: string;
    challengeType: string;
    driverMode: BrowserDriverMode;
    originBaseUrl?: string;
    ttlSeconds?: number;
    purpose?: ManualVerificationPurpose;
    validationCandidate?: string;
    validationProfileDir?: string;
  }): {
    token: string;
    jti: string;
    challengeUrl: string;
    path: string;
    ttlSeconds: number;
    expiresAtMs: number;
  } {
    this.pruneExpired();
    const ttlSeconds = Math.max(60, params.ttlSeconds ?? 600);
    const { token, jti, exp } = signChallengeToken(params.providerId, params.jobId, ttlSeconds);
    const baseUrl = this.resolveBaseUrl(params.originBaseUrl);
    const relPath = `/challenge/${token}`;
    const challengeUrl = `${baseUrl}${relPath}`;
    const expiresAtMs = exp * 1000;

    const session: ChallengeSessionRecord = {
      jti,
      providerId: params.providerId,
      providerName: params.providerName,
      jobId: params.jobId,
      challengeType: params.challengeType,
      driverMode: params.driverMode,
      createdAtMs: Date.now(),
      expiresAtMs,
      status: "pending",
      challengeUrl,
      path: relPath,
      waiters: [],
      purpose: params.purpose,
      validationCandidate: params.validationCandidate,
      validationProfileDir: params.validationProfileDir,
      validationState: params.purpose === "cookie_validation" ? "pending" : undefined,
    };
    if (session.purpose === "cookie_validation") {
      session.validationExpiryTimer = setTimeout(async () => {
        if (["pending", "validating", "finishing"].includes(session.validationState ?? "")) {
          session.validationState = "expired";
          session.status = "expired";
          session.validationCandidate = undefined;
          this.consumedJtis.add(session.jti);
          await this.releaseCookieValidationResources(session);
        }
      }, Math.max(0, expiresAtMs - Date.now()));
      session.validationExpiryTimer.unref?.();
    }
    this.sessions.set(jti, session);

    this.store.appendLog(
      "antibot_challenge",
      params.providerId,
      "challenge_link_issued",
      `Issued 1-time verification link for job ${params.jobId} (TTL ${ttlSeconds}s)`,
    );

    return { token, jti, challengeUrl, path: relPath, ttlSeconds, expiresAtMs };
  }

  getCookieValidationCandidate(token: string): string | null {
    const claims = verifyChallengeToken(token);
    const sess = claims ? this.sessions.get(claims.jti) : undefined;
    return sess?.purpose === "cookie_validation" && sess.status === "pending"
      ? sess.validationCandidate ?? null
      : null;
  }

  getCookieValidationProfileDir(token: string): string | null {
    const claims = verifyChallengeToken(token);
    const sess = claims ? this.sessions.get(claims.jti) : undefined;
    return sess?.purpose === "cookie_validation" ? sess.validationProfileDir ?? null : null;
  }

  claimCookieValidation(token: string): string | null {
    const claims = verifyChallengeToken(token);
    const sess = claims ? this.sessions.get(claims.jti) : undefined;
    if (!sess || sess.purpose !== "cookie_validation" || sess.validationState !== "pending") return null;
    sess.validationState = "validating";
    return sess.validationCandidate ?? null;
  }

  isCookieValidationToken(token: string): boolean {
    const claims = verifyChallengeToken(token);
    return Boolean(claims && this.sessions.get(claims.jti)?.purpose === "cookie_validation");
  }

  bindCookieValidationCleanup(token: string, cleanup: () => Promise<void> | void): boolean {
    const claims = verifyChallengeToken(token);
    const sess = claims ? this.sessions.get(claims.jti) : undefined;
    if (!sess || sess.purpose !== "cookie_validation" || !["pending", "validating", "finishing"].includes(sess.validationState ?? "")) return false;
    const previous = sess.validationCleanup;
    sess.validationCleanup = async () => {
      await cleanup();
      await previous?.();
    };
    return true;
  }

  private cookieValidationSession(token: string): ChallengeSessionRecord | null {
    const claims = verifyChallengeToken(token);
    const sess = claims ? this.sessions.get(claims.jti) : undefined;
    return sess?.purpose === "cookie_validation" ? sess : null;
  }

  /** The browser is closed before the profile directory is removed. */
  private async releaseCookieValidationResources(sess: ChallengeSessionRecord): Promise<void> {
    const close = sess.validationSessionClose;
    sess.validationSessionClose = undefined;
    await Promise.resolve(close?.()).catch(() => {});
    await Promise.resolve(sess.validationCleanup?.()).catch(() => {});
  }

  /** Registers the attached browser. Returns false if the attempt already ended. */
  attachCookieValidationSession(token: string, close: () => Promise<void> | void): boolean {
    const sess = this.cookieValidationSession(token);
    if (!sess || sess.validationState !== "validating") return false;
    sess.validationSessionClose = close;
    return true;
  }

  /** A disconnected verification page returns the attempt to "pending" so the link works again. */
  releaseCookieValidation(token: string): void {
    const sess = this.cookieValidationSession(token);
    if (!sess || sess.validationState !== "validating") return;
    sess.validationSessionClose = undefined;
    sess.validationState = "pending";
  }

  /** True until the candidate cookies have been loaded into the attempt's profile once. */
  needsCookieRestore(token: string): boolean {
    return this.cookieValidationSession(token)?.validationRestored !== true;
  }

  markCookiesRestored(token: string): void {
    const sess = this.cookieValidationSession(token);
    if (sess) sess.validationRestored = true;
  }

  completeCookieValidation(token: string, result: string): boolean {
    const claims = verifyChallengeToken(token);
    const sess = claims ? this.sessions.get(claims.jti) : undefined;
    if (!sess || sess.purpose !== "cookie_validation" || sess.validationState !== "finishing") return false;
    sess.validationResult = result;
    sess.validationState = "succeeded";
    sess.validationCandidate = undefined;
    if (sess.validationExpiryTimer) clearTimeout(sess.validationExpiryTimer);
    void this.releaseCookieValidationResources(sess);
    return Boolean(this.resolveToken(token));
  }

  beginCookieValidationFinish(token: string): boolean {
    const claims = verifyChallengeToken(token);
    const sess = claims ? this.sessions.get(claims.jti) : undefined;
    if (!sess || sess.purpose !== "cookie_validation" || sess.validationState !== "validating") return false;
    sess.validationState = "finishing";
    return true;
  }

  async failCookieValidation(token: string, result: string): Promise<boolean> {
    const claims = verifyChallengeToken(token);
    const sess = claims ? this.sessions.get(claims.jti) : undefined;
    if (!sess || sess.purpose !== "cookie_validation" || !["validating", "finishing"].includes(sess.validationState ?? "")) return false;
    sess.validationState = "failed";
    sess.validationResult = result;
    sess.validationCandidate = undefined;
    if (sess.validationExpiryTimer) clearTimeout(sess.validationExpiryTimer);
    await this.releaseCookieValidationResources(sess);
    return true;
  }

  cookieValidationStatus(jti: string): { status: string; challengeUrl?: string; result?: string } | null {
    const sess = this.sessions.get(jti);
    if (!sess || sess.purpose !== "cookie_validation") return null;
    if (["pending", "validating", "finishing"].includes(sess.validationState ?? "") && sess.expiresAtMs <= Date.now()) {
      sess.status = "expired";
      sess.validationState = "expired";
      sess.validationCandidate = undefined;
      void this.releaseCookieValidationResources(sess);
    }
    return { status: sess.validationState ?? sess.status, challengeUrl: sess.challengeUrl, result: sess.validationResult };
  }

  async cancelCookieValidation(jti: string): Promise<boolean> {
    const sess = this.sessions.get(jti);
    if (!sess || sess.purpose !== "cookie_validation" || !["pending", "validating", "finishing"].includes(sess.validationState ?? "")) return false;
    sess.status = "cancelled";
    sess.validationState = "cancelled";
    sess.validationCandidate = undefined;
    if (sess.validationExpiryTimer) clearTimeout(sess.validationExpiryTimer);
    this.consumedJtis.add(jti);
    await this.releaseCookieValidationResources(sess);
    return true;
  }

  validateTokenForProvider(token: string | null | undefined): {
    jti: string;
    providerId: string;
    jobId: string;
  } | null {
    const claims = verifyChallengeToken(token);
    if (!claims) return null;
    if (this.consumedJtis.has(claims.jti)) return null;
    const sess = this.sessions.get(claims.jti);
    if (sess && sess.status !== "pending") return null;
    return { jti: claims.jti, providerId: claims.providerId, jobId: claims.jobId };
  }

  getPublicChallengeInfo(token: string): PublicChallengeInfo | null {
    const info = this.readPublicChallengeInfo(token);
    if (!info) return null;
    const claims = verifyChallengeToken(token);
    const purpose = claims ? this.sessions.get(claims.jti)?.purpose : undefined;
    return purpose ? { ...info, purpose } : info;
  }

  private readPublicChallengeInfo(token: string): PublicChallengeInfo | null {
    const claims = verifyChallengeToken(token);
    if (!claims) return null;
    const sess = this.sessions.get(claims.jti);
    const settings = this.store.get().settings;
    const pinRequired = Boolean(settings.challengePinEnabled && settings.challengePinHash);
    const now = Date.now();

    if (this.consumedJtis.has(claims.jti)) {
      const status = sess?.status ?? "resolved";
      return {
        providerId: claims.providerId,
        providerName: sess?.providerName ?? claims.providerId,
        challengeType: sess?.challengeType ?? "captcha",
        driverMode: sess?.driverMode ?? "simulated",
        expiresInSeconds: 0,
        pinRequired,
        status,
        state: toManualVerificationState(status),
        attemptId: claims.jti,
      };
    }

    const expiresInSeconds = Math.max(0, claims.exp - Math.floor(now / 1000));
    if (expiresInSeconds === 0) {
      return {
        providerId: claims.providerId,
        providerName: sess?.providerName ?? claims.providerId,
        challengeType: sess?.challengeType ?? "captcha",
        driverMode: sess?.driverMode ?? "simulated",
        expiresInSeconds: 0,
        pinRequired,
        status: "expired",
        state: "expired",
        attemptId: claims.jti,
      };
    }

    const wp = this.store.get().webProviders[
      claims.providerId as keyof ReturnType<StoreRepository["get"]>["webProviders"]
    ];

    const status = sess?.status ?? "pending";
    return {
      providerId: claims.providerId,
      providerName: sess?.providerName ?? wp?.name ?? claims.providerId,
      challengeType: sess?.challengeType ?? "cloudflare",
      driverMode: sess?.driverMode ?? "simulated",
      expiresInSeconds,
      pinRequired,
      status,
      state: toManualVerificationState(status),
      attemptId: claims.jti,
    };
  }

  verifyPinIfRequired(pin?: string): boolean {
    const settings = this.store.get().settings;
    if (!settings.challengePinEnabled || !settings.challengePinHash) {
      return true;
    }
    if (!pin || !pin.trim()) return false;
    return verifyPassword(pin.trim(), settings.challengePinHash);
  }

  resolveToken(token: string): { ok: boolean; providerId: string; jobId: string } | null {
    const claims = verifyChallengeToken(token);
    if (!claims) return null;
    if (this.consumedJtis.has(claims.jti)) return null;
    const sess = this.sessions.get(claims.jti);
    // A known session that already ended (cancelled/expired/resolved) can
    // never resolve again, even if its jti was pruned from consumedJtis.
    if (sess && sess.status !== "pending") return null;

    this.consumedJtis.add(claims.jti);
    if (sess) {
      sess.status = "resolved";
      const waiters = [...sess.waiters];
      sess.waiters = [];
      for (const resolveWaiter of waiters) {
        resolveWaiter("resolved");
      }
    }

    this.store.appendLog(
      "info",
      claims.providerId,
      "challenge_link_verified",
      `Human verification completed via 1-time link for job ${claims.jobId}`,
    );

    return { ok: true, providerId: claims.providerId, jobId: claims.jobId };
  }

  waitForResolution(jti: string, timeoutMs: number): Promise<"resolved" | "timeout" | "cancelled"> {
    const sess = this.sessions.get(jti);
    if (!sess) {
      return Promise.resolve("timeout");
    }
    this.expirePendingSessionIfDue(sess);
    if (sess.status === "resolved") {
      return Promise.resolve("resolved");
    }
    if (sess.status === "cancelled") {
      return Promise.resolve("cancelled");
    }
    if (sess.status === "expired") {
      return Promise.resolve("timeout");
    }

    return new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        // Hold timeout: expire the session, waking every waiter (this one
        // included) instead of leaving other holders hanging on their timers.
        this.expireSessionRecord(sess);
        if (!settled) {
          settled = true;
          resolve("timeout");
        }
      }, Math.max(1000, timeoutMs));

      sess.waiters.push((outcome) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(outcome);
      });
    });
  }

  cancelByJobId(jobId: string): void {
    for (const sess of this.sessions.values()) {
      // Cookie validation (#23) owns its lifecycle/cleanup; a chat job cancel
      // must never consume those attempts through this generic path.
      if (sess.jobId === jobId && sess.status === "pending" && sess.purpose !== "cookie_validation") {
        sess.status = "cancelled";
        this.consumedJtis.add(sess.jti);
        const waiters = [...sess.waiters];
        sess.waiters = [];
        for (const w of waiters) w("cancelled");
      }
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Generic manual-verification attempts (#24). Cookie validation keeps   */
  /* its own lifecycle above; these helpers deliberately refuse that       */
  /* purpose so #23 cleanup is never bypassed.                              */
  /* ---------------------------------------------------------------------- */

  /** Ends a pending session as expired and wakes every holder with a timeout. */
  private expireSessionRecord(sess: ChallengeSessionRecord): void {
    if (sess.status !== "pending") return;
    sess.status = "expired";
    this.consumedJtis.add(sess.jti);
    const waiters = [...sess.waiters];
    sess.waiters = [];
    for (const wake of waiters) wake("timeout");
  }

  private expirePendingSessionIfDue(sess: ChallengeSessionRecord): void {
    if (sess.status !== "pending" || sess.expiresAtMs > Date.now()) return;
    this.expireSessionRecord(sess);
  }

  private manualVerificationSession(jti: string): ChallengeSessionRecord | null {
    const sess = this.sessions.get(jti);
    return sess && sess.purpose !== "cookie_validation" ? sess : null;
  }

  /** Waiting/resolved/expired/cancelled view for admin polling; null if unknown or cookie-validation. */
  getManualVerificationStatus(jti: string): ManualVerificationStatusInfo | null {
    const sess = this.manualVerificationSession(jti);
    if (!sess) return null;
    this.expirePendingSessionIfDue(sess);
    const now = Date.now();
    return {
      attemptId: sess.jti,
      state: toManualVerificationState(sess.status),
      providerId: sess.providerId,
      providerName: sess.providerName,
      challengeType: sess.challengeType,
      challengeUrl: sess.challengeUrl,
      expiresAtMs: sess.expiresAtMs,
      expiresInSeconds: Math.max(0, Math.ceil((sess.expiresAtMs - now) / 1000)),
      purpose: sess.purpose ?? "chat_stream",
      result: sess.manualVerificationResult,
      error: sess.manualVerificationError,
    };
  }

  /** Cancels a waiting generic attempt and wakes its holder exactly once. */
  cancelManualVerification(jti: string): boolean {
    const sess = this.manualVerificationSession(jti);
    if (!sess || sess.status !== "pending") return false;
    this.expirePendingSessionIfDue(sess);
    if (sess.status !== "pending") return false;
    sess.status = "cancelled";
    this.consumedJtis.add(sess.jti);
    const waiters = [...sess.waiters];
    sess.waiters = [];
    for (const wake of waiters) wake("cancelled");
    return true;
  }

  /**
   * The single permitted resume of a resolved generic attempt. Returns true
   * only for the first caller after resolution; later calls return false.
   */
  claimManualVerificationResume(jti: string): boolean {
    const sess = this.manualVerificationSession(jti);
    if (!sess || sess.status !== "resolved" || sess.manualVerificationResumeClaimed) return false;
    sess.manualVerificationResumeClaimed = true;
    return true;
  }

  /** Records the resumed operation's outcome once (diagnostics polling reads it). */
  completeManualVerification(jti: string, outcome: { result?: string; error?: string }): boolean {
    const sess = this.manualVerificationSession(jti);
    if (!sess || sess.status !== "resolved") return false;
    if (sess.manualVerificationResult !== undefined || sess.manualVerificationError !== undefined) return false;
    sess.manualVerificationResult = outcome.result;
    sess.manualVerificationError = outcome.error;
    return true;
  }

  listActiveHolds(): Array<{
    providerId: string;
    providerName: string;
    jobId: string;
    challengeUrl: string;
    expiresInSeconds: number;
    attemptId: string;
    state: ManualVerificationState;
    challengeType: string;
    purpose?: ManualVerificationPurpose;
    expiresAtMs: number;
  }> {
    const now = Date.now();
    const out: Array<{
      providerId: string;
      providerName: string;
      jobId: string;
      challengeUrl: string;
      expiresInSeconds: number;
      attemptId: string;
      state: ManualVerificationState;
      challengeType: string;
      purpose?: ManualVerificationPurpose;
      expiresAtMs: number;
    }> = [];
    for (const s of this.sessions.values()) {
      if (s.status === "pending" && s.expiresAtMs > now) {
        out.push({
          providerId: s.providerId,
          providerName: s.providerName,
          jobId: s.jobId,
          challengeUrl: s.challengeUrl,
          expiresInSeconds: Math.ceil((s.expiresAtMs - now) / 1000),
          attemptId: s.jti,
          state: toManualVerificationState(s.status),
          challengeType: s.challengeType,
          purpose: s.purpose,
          expiresAtMs: s.expiresAtMs,
        });
      }
    }
    return out;
  }
}
