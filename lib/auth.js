// Login, logout, signed session cookies and the login rate limit. See CONTRACT.md
// ("Sessions and auth"). Owner: auth. No secrets are ever logged or returned.
import crypto from "node:crypto";
import { sendJson, methodNotAllowed, sendIfMissingEnv, isJson, getBody, getCookie, clientIp } from "./http.js";

const COOKIE = "console_session";
const SESSION_MS = 12 * 60 * 60 * 1000; // 12 h
const COOKIE_ATTRS = "HttpOnly; Secure; SameSite=Strict; Path=/";

const WINDOW_MS = 10 * 60 * 1000; // rate-limit window: 10 min from the first failure
const MAX_PER_IP = 5;
const MAX_GLOBAL = 50;
const MAX_TRACKED_IPS = 10000; // keeps the map bounded even under a spray of IPs

// ---- Cookie signing ---------------------------------------------------------

function sign(expiresAtMs) {
  return crypto
    .createHmac("sha256", process.env.CONSOLE_SESSION_SECRET)
    .update(`v1.${expiresAtMs}`)
    .digest("base64url");
}

// True when the request carries an unexpired, correctly signed session cookie.
export function hasValidSession(req) {
  if (!process.env.CONSOLE_SESSION_SECRET) return false;
  const value = getCookie(req, COOKIE);
  const m = /^(\d{1,16})\.([A-Za-z0-9_-]{43})$/.exec(value); // 43 chars = 32-byte HMAC
  if (!m) return false;
  const expiresAt = Number(m[1]);
  if (!(expiresAt > Date.now())) return false;
  const given = Buffer.from(m[2]);
  const expected = Buffer.from(sign(m[1]));
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

// Guard for protected routes: true if signed in, else sends 500/401 and returns false.
export function requireSession(req, res) {
  if (sendIfMissingEnv(res, ["CONSOLE_SESSION_SECRET"])) return false;
  if (hasValidSession(req)) return true;
  sendJson(res, 401, { error: "Not signed in" });
  return false;
}

// ---- Login rate limit (in memory, per process) -------------------------------

const failures = new Map(); // ip -> { count, start }
let globalFailures = { count: 0, start: 0 };

function prune(now) {
  for (const [ip, entry] of failures) {
    if (now - entry.start >= WINDOW_MS) failures.delete(ip);
  }
  if (now - globalFailures.start >= WINDOW_MS) globalFailures = { count: 0, start: 0 };
}

// Milliseconds until this IP may try again, or 0 if it isn't limited.
function lockedForMs(ip, now) {
  prune(now);
  const waits = [];
  const entry = failures.get(ip);
  if (entry && entry.count >= MAX_PER_IP) waits.push(entry.start + WINDOW_MS - now);
  if (globalFailures.count >= MAX_GLOBAL) waits.push(globalFailures.start + WINDOW_MS - now);
  return waits.length ? Math.max(...waits) : 0;
}

function recordFailure(ip, now) {
  prune(now);
  const entry = failures.get(ip);
  if (entry) entry.count++;
  else {
    // Map keeps insertion order, so the first key is the oldest window.
    if (failures.size >= MAX_TRACKED_IPS) failures.delete(failures.keys().next().value);
    failures.set(ip, { count: 1, start: now });
  }
  if (!globalFailures.count) globalFailures = { count: 0, start: now };
  globalFailures.count++;
}

// For tests: forget all failures.
export function resetRateLimit() {
  failures.clear();
  globalFailures = { count: 0, start: 0 };
}

// Hash both sides so lengths always match (no length leak), then compare in constant time.
function passcodeMatches(given, expected) {
  const a = crypto.createHash("sha256").update(given).digest();
  const b = crypto.createHash("sha256").update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

// ---- Handlers ---------------------------------------------------------------

// POST /api/login {"passcode": "..."}
export async function loginHandler(req, res) {
  if (req.method !== "POST") return methodNotAllowed(res, "POST");
  if (sendIfMissingEnv(res, ["CONSOLE_PASSCODE", "CONSOLE_SESSION_SECRET"])) return;

  const ip = clientIp(req);
  const now = Date.now();
  const waitMs = lockedForMs(ip, now);
  if (waitMs > 0) {
    const minutes = Math.max(1, Math.ceil(waitMs / 60000));
    return sendJson(
      res,
      429,
      { error: `Too many attempts. Try again in ${minutes} min.` },
      { "Retry-After": String(Math.max(1, Math.ceil(waitMs / 1000))) },
    );
  }

  if (!isJson(req)) return sendJson(res, 415, { error: "Use Content-Type: application/json" });

  const body = getBody(req);
  const passcode = body && typeof body.passcode === "string" ? body.passcode : "";
  if (!passcode) return sendJson(res, 400, { error: "Enter the passcode" });

  if (!passcodeMatches(passcode, process.env.CONSOLE_PASSCODE)) {
    recordFailure(ip, now);
    return sendJson(res, 401, { error: "Wrong passcode" });
  }

  failures.delete(ip);
  const expiresAt = now + SESSION_MS;
  const cookie = `${COOKIE}=${expiresAt}.${sign(String(expiresAt))}; ${COOKIE_ATTRS}; Max-Age=${SESSION_MS / 1000}`;
  sendJson(res, 200, { ok: true, expires_at: new Date(expiresAt).toISOString() }, { "Set-Cookie": cookie });
}

// POST /api/logout: always clears the cookie; no session needed.
export async function logoutHandler(req, res) {
  if (req.method !== "POST") return methodNotAllowed(res, "POST");
  // JSON only, like every other POST: a cross-site form can't sign the user out.
  if (!isJson(req)) return sendJson(res, 415, { error: "Use Content-Type: application/json" });
  sendJson(res, 200, { ok: true }, { "Set-Cookie": `${COOKIE}=; ${COOKIE_ATTRS}; Max-Age=0` });
}
