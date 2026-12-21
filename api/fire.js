// POST /api/fire: starts the Claude Code scheduled task via its API trigger.
// Needs a signed-in session. Vercel function; server.js reuses it for Render. See CONTRACT.md.
import { sendJson, methodNotAllowed, sendIfMissingEnv, isJson, getBody, scrub } from "../lib/http.js";
import { requireSession } from "../lib/auth.js";

const TIMEOUT_MS = 9000; // under Vercel's shortest function limit (10s)

const str = (v) => (v == null ? "" : String(v));

export default async function handler(req, res) {
  // Contract order: method → env → session → content type → body → Claude.
  if (req.method !== "POST") return methodNotAllowed(res, "POST");
  if (sendIfMissingEnv(res, ["CLAUDE_FIRE_URL", "CLAUDE_FIRE_TOKEN"])) return;
  if (!requireSession(req, res)) return;
  if (!isJson(req)) return sendJson(res, 415, { error: "Use Content-Type: application/json" });

  const body = getBody(req);
  if (!body) return sendJson(res, 400, { error: "Body must be a JSON object" });

  // Only strings (or a number for task): never send "[object Object]" to Claude.
  const okType = (v, numberOk) => v == null || typeof v === "string" || (numberOk && Number.isInteger(v));
  if (!okType(body.task, true) || !okType(body.message, false)) {
    return sendJson(res, 400, { error: "task and message must be strings" });
  }
  const task = str(body.task).trim();
  const message = str(body.message).trim();
  if (task && !/^\d{1,7}$/.test(task)) {
    return sendJson(res, 400, { error: "Task must be empty or a number (1–7 digits)" });
  }
  if (message.length < 1 || message.length > 4000) {
    return sendJson(res, 400, { error: "Message must be 1–4000 characters" });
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
    return sendJson(res, 502, { error: scrub(`Couldn't reach Claude: ${reason}`) });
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
    return sendJson(res, 502, { error: scrub(msg) });
  }

  return sendJson(res, 200, { ok: true, session_url: data?.claude_code_session_url ?? null });
}
