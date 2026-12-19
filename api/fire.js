// POST /api/fire: starts the Claude Code scheduled task via its API trigger.
// Vercel serverless function; server.js reuses it for Render. See CONTRACT.md.
import crypto from "node:crypto";

const REQUIRED_VARS = ["CONSOLE_PASSCODE", "CLAUDE_FIRE_URL", "CLAUDE_FIRE_TOKEN"];
const TIMEOUT_MS = 9000; // under Vercel's shortest function limit (10s)

const str = (v) => (v == null ? "" : String(v));

// Hash both sides so lengths always match (no length leak), then compare in constant time.
function passcodeMatches(given, expected) {
  const a = crypto.createHash("sha256").update(given).digest();
  const b = crypto.createHash("sha256").update(expected).digest();
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function parseBody(body) {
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

// Remove any secret that might have slipped into an error string.
// Very short secrets are skipped so they don't mangle ordinary words.
function scrub(text) {
  let out = str(text);
  for (const name of ["CLAUDE_FIRE_TOKEN", "CONSOLE_PASSCODE"]) {
    const secret = process.env[name];
    if (secret && secret.length >= 8) out = out.split(secret).join("[redacted]");
  }
  return out;
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "Use POST" });
  }

  const missing = REQUIRED_VARS.filter((name) => !process.env[name]);
  if (missing.length) {
    return res.status(500).json({ error: `Server not configured: set ${missing.join(", ")}` });
  }

  // Vercel's req.body getter throws on malformed JSON; treat that like an empty body.
  let raw;
  try {
    raw = req.body;
  } catch {
    raw = null;
  }
  // Unparseable bodies carry no passcode, so they fall through to 401 (contract order).
  const body = parseBody(raw) || {};

  if (!passcodeMatches(str(body.passcode), process.env.CONSOLE_PASSCODE)) {
    return res.status(401).json({ error: "Wrong passcode" });
  }

  const task = str(body.task).trim();
  const message = str(body.message).trim();
  if (task && !/^\d{1,7}$/.test(task)) {
    return res.status(400).json({ error: "Task must be empty or a number (1–7 digits)" });
  }
  if (message.length < 1 || message.length > 4000) {
    return res.status(400).json({ error: "Message must be 1–4000 characters" });
  }

  const text = ["Source: web console", task ? `Task: #${task}` : "Task: NEW", "Message:", message].join("\n");

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  let response;
  try {
    response = await fetch(process.env.CLAUDE_FIRE_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${process.env.CLAUDE_FIRE_TOKEN}`,
        "anthropic-beta": "experimental-cc-routine-2026-04-01",
        "anthropic-version": "2023-06-01",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ text }),
      signal: controller.signal,
    });
  } catch (err) {
    clearTimeout(timer);
    // Never echo err.message from fetch: for a bad URL it contains CLAUDE_FIRE_URL.
    const reason =
      err?.name === "AbortError"
        ? `timed out after ${TIMEOUT_MS / 1000}s`
        : err?.cause?.code === "ERR_INVALID_URL"
          ? "invalid CLAUDE_FIRE_URL"
          : err?.cause?.code || err?.cause?.errors?.[0]?.code || "network error";
    return res.status(502).json({ error: scrub(`Couldn't reach Claude: ${reason}`) });
  }

  let data = null;
  try {
    data = await response.json();
  } catch {
    // Non-JSON body: handled below.
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok) {
    const m = data?.error?.message;
    const msg = typeof m === "string" && m ? m : `Claude returned HTTP ${response.status}`;
    return res.status(502).json({ error: scrub(msg) });
  }

  return res.status(200).json({ ok: true, session_url: data?.claude_code_session_url ?? null });
}
