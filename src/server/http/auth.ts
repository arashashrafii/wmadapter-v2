import type { NextFunction, Request, Response } from "express";

import { verifySessionToken } from "../crypto";
import type { StoreRepository } from "../store";
import { HttpError } from "../../validation";

export const SESSION_COOKIE_NAME = "wmadapter_admin_session";

export function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  if (!cookieHeader) return {};
  const out: Record<string, string> = {};
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    out[key] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

function isHttps(req: Request): boolean {
  return req.secure || String(req.headers["x-forwarded-proto"] ?? "").includes("https");
}

export function setAdminCookie(req: Request, res: Response, token: string): void {
  const https = isHttps(req);
  res.cookie(SESSION_COOKIE_NAME, token, {
    httpOnly: true,
    secure: https,
    sameSite: https ? "none" : "lax",
    partitioned: https ? true : undefined,
    maxAge: 7 * 24 * 60 * 60 * 1000,
    path: "/",
  });
}

export function clearAdminCookie(req: Request, res: Response): void {
  const https = isHttps(req);
  res.clearCookie(SESSION_COOKIE_NAME, {
    httpOnly: true,
    secure: https,
    sameSite: https ? "none" : "lax",
    path: "/",
  });
}

export function extractAdminToken(req: Request): string | null {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === "string" && authHeader.startsWith("Bearer ")) {
    return authHeader.slice(7).trim();
  }
  const cookies = parseCookies(req.headers.cookie);
  return cookies[SESSION_COOKIE_NAME] ?? null;
}

export function isSameOriginOrUiRequest(req: Request): boolean {
  if (req.headers["x-requested-with"] === "WMAdapter-UI") return true;
  const origin = req.headers.origin;
  const host = req.headers["x-forwarded-host"] || req.headers.host;
  if (!origin || !host) return true;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

/**
 * Admin guard. Bound to a store instance so the middleware has no module-level
 * state (SOLID: dependency inversion instead of importing a singleton).
 */
export function createRequireAdmin(store: StoreRepository) {
  return function requireAdmin(req: Request, _res: Response, next: NextFunction): void {
    const data = store.get();
    const envPass = process.env.WMADAPTER_ADMIN_PASSWORD?.trim();
    if (!data.onboardingComplete && !envPass && !data.auth.adminPasswordHash) {
      next(new HttpError(401, "Initial onboarding setup required"));
      return;
    }
    if (!verifySessionToken(extractAdminToken(req))) {
      next(new HttpError(401, "Admin authentication required"));
      return;
    }
    // CSRF check when relying on cookie auth on mutations
    if (
      !req.headers.authorization &&
      ["POST", "PUT", "PATCH", "DELETE"].includes(req.method) &&
      !isSameOriginOrUiRequest(req)
    ) {
      next(new HttpError(403, "Origin verification failed"));
      return;
    }
    next();
  };
}

export function isLoopbackIp(ip: string | undefined): boolean {
  if (!ip) return false;
  return ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1";
}

/** `/v1/*` authorization: shared Bearer key, with an optional loopback bypass. */
export function authorizeGateway(store: StoreRepository, req: Request): void {
  const settings = store.get().settings;
  const forwardedFor = req.headers["x-forwarded-for"];
  const remoteIp = req.ip || req.socket.remoteAddress;
  if (settings.allowLocalhostBypass && isLoopbackIp(remoteIp) && !forwardedFor) {
    return;
  }
  const expectedKey = store.getGatewayApiKeyPlaintext();
  if (!expectedKey) return;
  const auth = req.headers.authorization;
  if (!auth || auth !== `Bearer ${expectedKey}`) {
    throw new HttpError(401, "Invalid or missing Bearer gateway API key", {
      "WWW-Authenticate": "Bearer",
    });
  }
}
