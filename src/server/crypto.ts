import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const MASTER_KEY_LEN = 32;
let cachedMasterKey: Buffer | null = null;
let cachedSessionSecret: string | null = null;

export function getDataDir(): string {
  const configured = process.env.WMADAPTER_DATA_DIR?.trim() || "data";
  const resolved = path.resolve(process.cwd(), configured);
  if (!fs.existsSync(resolved)) {
    fs.mkdirSync(resolved, { recursive: true, mode: 0o700 });
  }
  return resolved;
}

export function getProfilesDir(): string {
  const configured = process.env.WMADAPTER_PROFILES_DIR?.trim() || "profiles";
  const resolved = path.resolve(process.cwd(), configured);
  if (!fs.existsSync(resolved)) {
    fs.mkdirSync(resolved, { recursive: true, mode: 0o700 });
  }
  return resolved;
}

function getMasterKey(): Buffer {
  if (cachedMasterKey) return cachedMasterKey;

  const envSecret = process.env.WMADAPTER_MASTER_KEY?.trim();
  if (envSecret) {
    cachedMasterKey = crypto.scryptSync(envSecret, "wmadapter-v2-master-salt", MASTER_KEY_LEN);
    return cachedMasterKey;
  }

  const keyFile = path.join(getDataDir(), ".master.key");
  if (fs.existsSync(keyFile)) {
    try {
      const hex = fs.readFileSync(keyFile, "utf-8").trim();
      const buf = Buffer.from(hex, "hex");
      if (buf.length === MASTER_KEY_LEN) {
        cachedMasterKey = buf;
        return cachedMasterKey;
      }
    } catch {
      // Regenerate below if unreadable
    }
  }

  const generated = crypto.randomBytes(MASTER_KEY_LEN);
  try {
    fs.writeFileSync(keyFile, generated.toString("hex"), { encoding: "utf-8", mode: 0o600 });
  } catch {
    // Ephemeral fallback if filesystem is read-only
  }
  cachedMasterKey = generated;
  return cachedMasterKey;
}

export function getSessionSigningSecret(): string {
  if (cachedSessionSecret) return cachedSessionSecret;
  const fromEnv = process.env.WMADAPTER_SESSION_SECRET?.trim();
  if (fromEnv) {
    cachedSessionSecret = fromEnv;
    return cachedSessionSecret;
  }
  cachedSessionSecret = crypto
    .createHmac("sha256", getMasterKey())
    .update("wmadapter-v2-session-key")
    .digest("hex");
  return cachedSessionSecret;
}

export function encryptSecret(plaintext: string): string {
  if (!plaintext) return "";
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", getMasterKey(), iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v2:${iv.toString("base64")}:${tag.toString("base64")}:${encrypted.toString("base64")}`;
}

export function decryptSecret(payload: string | null | undefined): string {
  if (!payload) return "";
  if (!payload.startsWith("v2:")) return payload;
  const parts = payload.split(":");
  if (parts.length !== 4) return "";
  try {
    const iv = Buffer.from(parts[1], "base64");
    const tag = Buffer.from(parts[2], "base64");
    const data = Buffer.from(parts[3], "base64");
    const decipher = crypto.createDecipheriv("aes-256-gcm", getMasterKey(), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
  } catch {
    return "";
  }
}

export function maskSecret(secret: string): string {
  if (!secret) return "";
  if (secret.length <= 8) return "****";
  return `${secret.slice(0, 6)}...${secret.slice(-4)}`;
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = crypto.scryptSync(password, salt, 64).toString("hex");
  return `scrypt:${salt}:${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const parts = storedHash.split(":");
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  const [, salt, hashHex] = parts;
  const derived = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(hashHex, "hex");
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

export function generateGatewayApiKey(): string {
  return `wm_live_${crypto.randomBytes(24).toString("hex")}`;
}

export interface SessionClaims {
  sub: "admin";
  iat: number;
  exp: number;
}

export function signSessionToken(ttlSeconds = 60 * 60 * 24 * 7): string {
  const now = Math.floor(Date.now() / 1000);
  const claims: SessionClaims = {
    sub: "admin",
    iat: now,
    exp: now + ttlSeconds,
  };
  const payload = Buffer.from(JSON.stringify(claims), "utf8").toString("base64url");
  const sig = crypto
    .createHmac("sha256", getSessionSigningSecret())
    .update(payload)
    .digest("base64url");
  return `${payload}.${sig}`;
}

export function verifySessionToken(token: string | null | undefined): SessionClaims | null {
  if (!token || !token.includes(".")) return null;
  const [payload, sig] = token.split(".", 2);
  if (!payload || !sig) return null;
  const expected = crypto
    .createHmac("sha256", getSessionSigningSecret())
    .update(payload)
    .digest("base64url");
  const sigBuf = Buffer.from(sig, "utf8");
  const expBuf = Buffer.from(expected, "utf8");
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }
  try {
    const parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as SessionClaims;
    if (parsed.sub !== "admin" || typeof parsed.exp !== "number") return null;
    if (parsed.exp < Math.floor(Date.now() / 1000)) return null;
    return parsed;
  } catch {
    return null;
  }
}

export interface ChallengeTokenClaims {
  purpose: "challenge_verify";
  jti: string;
  providerId: string;
  jobId: string;
  iat: number;
  exp: number;
}

export function signChallengeToken(
  providerId: string,
  jobId: string,
  ttlSeconds = 600,
): { token: string; jti: string; exp: number } {
  const now = Math.floor(Date.now() / 1000);
  const exp = now + Math.max(30, ttlSeconds);
  const jti = crypto.randomBytes(16).toString("hex");
  const claims: ChallengeTokenClaims = {
    purpose: "challenge_verify",
    jti,
    providerId,
    jobId,
    iat: now,
    exp,
  };
  const payload = Buffer.from(JSON.stringify(claims), "utf8").toString("base64url");
  const sig = crypto
    .createHmac("sha256", getSessionSigningSecret())
    .update(`challenge:${payload}`)
    .digest("base64url");
  return { token: `${payload}.${sig}`, jti, exp };
}

export function verifyChallengeToken(token: string | null | undefined): ChallengeTokenClaims | null {
  if (!token || !token.includes(".")) return null;
  const [payload, sig] = token.split(".", 2);
  if (!payload || !sig) return null;
  const expected = crypto
    .createHmac("sha256", getSessionSigningSecret())
    .update(`challenge:${payload}`)
    .digest("base64url");
  const sigBuf = Buffer.from(sig, "utf8");
  const expBuf = Buffer.from(expected, "utf8");
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }
  try {
    const parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as ChallengeTokenClaims;
    if (
      parsed.purpose !== "challenge_verify" ||
      !parsed.jti ||
      !parsed.providerId ||
      !parsed.jobId ||
      typeof parsed.exp !== "number"
    ) {
      return null;
    }
    if (parsed.exp < Math.floor(Date.now() / 1000)) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function isValidOutboundEndpoint(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    // Block cloud metadata link-local endpoint
    if (host === "169.254.169.254" || host === "metadata.google.internal") {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function isValidPublicBaseUrl(rawUrl: string): boolean {
  if (!rawUrl.trim()) return true;
  try {
    const parsed = new URL(rawUrl.trim());
    return (parsed.protocol === "http:" || parsed.protocol === "https:") && Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

