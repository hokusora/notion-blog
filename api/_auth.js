import crypto from "crypto";
import fs from "fs";
import path from "path";

const TOKEN_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours (in-memory session)
const TOKEN_PREFIX = "hokusol-upload:";

export function safeCompare(input, secret) {
  if (typeof input !== "string" || typeof secret !== "string") {
    return false;
  }
  const hashInput = crypto.createHash("sha256").update(input).digest();
  const hashSecret = crypto.createHash("sha256").update(secret).digest();
  return crypto.timingSafeEqual(hashInput, hashSecret);
}

export function getAppPassword() {
  if (process.env.APP_PASSWORD) {
    return process.env.APP_PASSWORD.trim();
  }
  try {
    const envPath = path.resolve(process.cwd(), ".env");
    if (fs.existsSync(envPath)) {
      const content = fs.readFileSync(envPath, "utf-8");
      const match = content.match(/^APP_PASSWORD=(.*)$/m);
      if (match && match[1]) {
        return match[1].trim();
      }
    }
  } catch {
    // Ignore read error
  }
  return "dev-pass_123";
}

function signExpiry(expiresAtMs, secret) {
  return crypto
    .createHmac("sha256", secret)
    .update(`${TOKEN_PREFIX}${expiresAtMs}`)
    .digest("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

export function createUploadToken() {
  const secret = getAppPassword();
  const expiresAt = Date.now() + TOKEN_TTL_MS;
  const sig = signExpiry(expiresAt, secret);
  return `${expiresAt}.${sig}`;
}

export function verifyUploadToken(token) {
  if (!token || typeof token !== "string") return false;
  const dotIdx = token.indexOf(".");
  if (dotIdx <= 0) return false;

  const expiresRaw = token.slice(0, dotIdx);
  const sig = token.slice(dotIdx + 1);
  if (!/^\d+$/.test(expiresRaw) || !sig) return false;

  const expiresAt = Number(expiresRaw);
  if (!Number.isFinite(expiresAt) || Date.now() > expiresAt) {
    return false;
  }

  const expected = signExpiry(expiresAt, getAppPassword());
  return safeCompare(sig, expected);
}
