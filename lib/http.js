// Small shared HTTP helpers used by every handler (Render's server.js and Vercel's api/*).
// Owner: lead. See CONTRACT.md. Handlers take plain node (req, res); nothing here needs Vercel.

// Send a JSON response. API responses are never cached.
export function sendJson(res, status, obj, headers = {}) {
  if (res.headersSent) return;
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
  res.end(JSON.stringify(obj));
}

// 405 with an Allow header.
export function methodNotAllowed(res, allowed) {
  sendJson(res, 405, { error: `Use ${allowed}` }, { Allow: allowed });
}

// Names from `names` whose env var is empty or unset.
export function missingEnv(names) {
  return names.filter((name) => !process.env[name]);
}

// 500 "Server not configured: set A, B". Returns true if something was missing (and sent).
export function sendIfMissingEnv(res, names) {
  const missing = missingEnv(names);
  if (!missing.length) return false;
  sendJson(res, 500, { error: `Server not configured: set ${missing.join(", ")}` });
  return true;
}

// True when the request says its body is JSON.
export function isJson(req) {
  return /^application\/json\b/i.test(String(req.headers?.["content-type"] || ""));
}

// The parsed JSON object body, {} for an empty body, or null when it is not a JSON object.
// Works with req.body set by server.js (string) or by Vercel (object/string/Buffer; its getter
// throws on malformed JSON).
export function getBody(req) {
  let body;
  try {
    body = req.body;
  } catch {
    return null;
  }
  if (body == null || body === "") return {};
  if (Buffer.isBuffer(body)) body = body.toString("utf8");
  if (typeof body === "string") {
    try {
      body = JSON.parse(body);
    } catch {
      return null;
    }
  }
  return body && typeof body === "object" && !Array.isArray(body) ? body : null;
}

// Value of one cookie, or "" if absent.
export function getCookie(req, name) {
  const header = String(req.headers?.cookie || "");
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    if (part.slice(0, i).trim() === name) {
      try {
        return decodeURIComponent(part.slice(i + 1).trim());
      } catch {
        return "";
      }
    }
  }
  return "";
}

// Best-effort client IP: the LAST X-Forwarded-For entry (appended by the platform's own proxy,
// so a client can't forge it by sending its own header), else the socket address.
export function clientIp(req) {
  const xff = String(req.headers?.["x-forwarded-for"] || "").split(",").map((s) => s.trim()).filter(Boolean);
  return xff.at(-1) || req.socket?.remoteAddress || "unknown";
}

// Route parameter: server.js and Vercel both put it on req.query.
export function getParam(req, name) {
  const v = req.query?.[name];
  return Array.isArray(v) ? String(v[0] ?? "") : String(v ?? "");
}

// Replace every configured secret (8+ chars) that slipped into a string with [redacted].
export const SECRET_VARS = ["CONSOLE_PASSCODE", "CONSOLE_SESSION_SECRET", "CLAUDE_FIRE_TOKEN", "GITHUB_TOKEN"];
export function scrub(text) {
  let out = text == null ? "" : String(text);
  for (const name of SECRET_VARS) {
    const secret = process.env[name];
    if (secret && secret.length >= 8) out = out.split(secret).join("[redacted]");
  }
  return out;
}
