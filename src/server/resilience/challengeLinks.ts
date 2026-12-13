import {
  isValidPublicBaseUrl,
  signChallengeToken,
  verifyChallengeToken,
  verifyPassword,
} from "../crypto";
import type { BrowserDriverMode } from "../browserDriver";
import type { StoreRepository } from "../store";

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
  purpose?: "cookie_validation";
  validationCandidate?: string;
  validationProfileDir?: string;
  validationResult?: string;
  validationState?: "pending" | "validating" | "finishing" | "succeeded" | "failed" | "cancelled" | "expired";
  validationExpiryTimer?: ReturnType<typeof setTimeout>;
  validationCleanup?: () => Promise<void> | void;
}

export interface PublicChallengeInfo {
  providerId: string;
  providerName: string;
  challengeType: string;
  driverMode: BrowserDriverMode;
  expiresInSeconds: number;
  pinRequired: boolean;
  status: ChallengeSessionStatus;
}

export class ChallengeHoldExpiredError extends Error {
  readonly challengeUrl: string;
  readonly providerId: string;
  readonly httpStatus: 429 | 503;

  constructor(providerId: string, challengeUrl: string, httpStatus: 429 | 503, message?: string) {
    super(
      message ??
        `[WMAdapter] Human verification required on ${providerId}. Open ${challengeUrl} to solve and resume.`,
    );
    this.name = "ChallengeHoldExpiredError";
    this.providerId = providerId;
    this.challengeUrl = challengeUrl;
    this.httpStatus = httpStatus;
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
    purpose?: "cookie_validation";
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
          await session.validationCleanup?.();
          this.consumedJtis.add(session.jti);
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

  completeCookieValidation(token: string, result: string): boolean {
    const claims = verifyChallengeToken(token);
    const sess = claims ? this.sessions.get(claims.jti) : undefined;
    if (!sess || sess.purpose !== "cookie_validation" || sess.validationState !== "finishing") return false;
    sess.validationResult = result;
    sess.validationState = "succeeded";
    sess.validationCandidate = undefined;
    if (sess.validationExpiryTimer) clearTimeout(sess.validationExpiryTimer);
    sess.validationCleanup?.();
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
    await sess.validationCleanup?.();
    return true;
  }

  cookieValidationStatus(jti: string): { status: string; challengeUrl?: string; result?: string } | null {
    const sess = this.sessions.get(jti);
    if (!sess || sess.purpose !== "cookie_validation") return null;
    if (["pending", "validating", "finishing"].includes(sess.validationState ?? "") && sess.expiresAtMs <= Date.now()) {
      sess.status = "expired";
      sess.validationState = "expired";
      sess.validationCandidate = undefined;
      void sess.validationCleanup?.();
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
    await sess.validationCleanup?.();
    this.consumedJtis.add(jti);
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
    const claims = verifyChallengeToken(token);
    if (!claims) return null;
    const sess = this.sessions.get(claims.jti);
    const settings = this.store.get().settings;
    const pinRequired = Boolean(settings.challengePinEnabled && settings.challengePinHash);
    const now = Date.now();

    if (this.consumedJtis.has(claims.jti)) {
      return {
        providerId: claims.providerId,
        providerName: sess?.providerName ?? claims.providerId,
        challengeType: sess?.challengeType ?? "captcha",
        driverMode: sess?.driverMode ?? "simulated",
        expiresInSeconds: 0,
        pinRequired,
        status: sess?.status ?? "resolved",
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
      };
    }

    const wp = this.store.get().webProviders[
      claims.providerId as keyof ReturnType<StoreRepository["get"]>["webProviders"]
    ];

    return {
      providerId: claims.providerId,
      providerName: sess?.providerName ?? wp?.name ?? claims.providerId,
      challengeType: sess?.challengeType ?? "cloudflare",
      driverMode: sess?.driverMode ?? "simulated",
      expiresInSeconds,
      pinRequired,
      status: sess?.status ?? "pending",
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

    this.consumedJtis.add(claims.jti);
    const sess = this.sessions.get(claims.jti);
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
    if (sess.status === "resolved") {
      return Promise.resolve("resolved");
    }
    if (sess.status === "cancelled") {
      return Promise.resolve("cancelled");
    }

    return new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        if (sess.status === "pending") {
          sess.status = "expired";
        }
        resolve("timeout");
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
      if (sess.jobId === jobId && sess.status === "pending") {
        sess.status = "cancelled";
        this.consumedJtis.add(sess.jti);
        const waiters = [...sess.waiters];
        sess.waiters = [];
        for (const w of waiters) w("cancelled");
      }
    }
  }

  listActiveHolds(): Array<{
    providerId: string;
    providerName: string;
    jobId: string;
    challengeUrl: string;
    expiresInSeconds: number;
  }> {
    const now = Date.now();
    const out: Array<{
      providerId: string;
      providerName: string;
      jobId: string;
      challengeUrl: string;
      expiresInSeconds: number;
    }> = [];
    for (const s of this.sessions.values()) {
      if (s.status === "pending" && s.expiresAtMs > now) {
        out.push({
          providerId: s.providerId,
          providerName: s.providerName,
          jobId: s.jobId,
          challengeUrl: s.challengeUrl,
          expiresInSeconds: Math.ceil((s.expiresAtMs - now) / 1000),
        });
      }
    }
    return out;
  }
}
