import "server-only";
import crypto from "node:crypto";
import { promisify } from "node:util";
import * as config from "./config";
import { getSecret } from "./dataDir";

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const KEYLEN = 64;
const SESSION_DAYS = 30;

export function isOpen(): boolean {
  return config.get().passwordHash === null;
}

const scrypt = promisify(crypto.scrypt) as (
  password: string, salt: string, keylen: number, options: crypto.ScryptOptions,
) => Promise<Buffer>;

export async function setPassword(password: string) {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = (await scrypt(password, salt, KEYLEN, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P })).toString("hex");
  config.patch({ passwordHash: `scrypt:${SCRYPT_N}:${SCRYPT_R}:${SCRYPT_P}:${salt}:${hash}` });
}

export function clearPassword() {
  config.patch({ passwordHash: null });
}

/** Async scrypt so a burst of attempts can't stall the event loop. */
export async function verifyPassword(password: string): Promise<boolean> {
  const stored = config.get().passwordHash;
  if (stored === null) return true;
  const [scheme, n, r, p, salt, hash] = stored.split(":");
  if (scheme !== "scrypt" || !n || !r || !p || !salt || !hash) return false;
  const candidate = await scrypt(password, salt, KEYLEN, { N: Number(n), r: Number(r), p: Number(p) });
  const expected = Buffer.from(hash, "hex");
  return candidate.length === expected.length && crypto.timingSafeEqual(candidate, expected);
}

const FAILURE_DELAY_MS = 1000;
const MAX_QUEUED = 10;
const globalForAuth = globalThis as typeof globalThis & {
  refrLoginGate?: { tail: Promise<unknown>; queued: number };
};
const loginGate = globalForAuth.refrLoginGate ??= { tail: Promise.resolve(), queued: 0 };

/** Login check: attempts run one at a time and a failure holds the gate for
 *  FAILURE_DELAY_MS, capping guessing at ~1/s process-wide (no per-IP state:
 *  forwarded-for headers are spoofable). Returns null when too many attempts
 *  are already waiting (caller answers 429). */
export function checkLogin(password: string): Promise<boolean> | null {
  if (loginGate.queued >= MAX_QUEUED) return null;
  loginGate.queued++;
  const run = loginGate.tail.then(async () => {
    try {
      const ok = await verifyPassword(password);
      if (!ok) await new Promise((resolve) => setTimeout(resolve, FAILURE_DELAY_MS));
      return ok;
    } finally {
      loginGate.queued--;
    }
  });
  loginGate.tail = run.catch(() => undefined);
  return run;
}

function hmac(value: string, passwordHash = config.get().passwordHash ?? ""): string {
  // bind to the current password hash so changing/clearing the password
  // invalidates previously issued session cookies
  return crypto
    .createHmac("sha256", getSecret())
    .update(value)
    .update("\0")
    .update(passwordHash)
    .digest("hex");
}

/** Cookie value: `<expiryTs>.<hmac>` */
export function createSession(): { value: string; expires: Date } {
  const expires = new Date(Date.now() + SESSION_DAYS * 86400_000);
  const ts = String(Math.floor(expires.getTime() / 1000));
  return { value: `${ts}.${hmac(ts)}`, expires };
}

export function verifySession(value: string | undefined): boolean {
  const passwordHash = config.get().passwordHash;
  if (passwordHash === null) return true;
  if (!value) return false;
  const dot = value.indexOf(".");
  if (dot < 0) return false;
  const ts = value.slice(0, dot);
  const sig = value.slice(dot + 1);
  if (!/^\d+$/.test(ts) || !/^[0-9a-f]{64}$/.test(sig)) return false;
  const expected = hmac(ts, passwordHash);
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;
  return Number(ts) * 1000 > Date.now();
}

export const SESSION_COOKIE = "refr_session";
