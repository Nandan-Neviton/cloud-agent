// GitHub REST client and the task list / task detail handlers.
// Owner: github subagent. See CONTRACT.md ("Task conventions", "GET /api/tasks",
// "GET /api/tasks/:n", "GitHub client rules"). The token never leaves this file.

import { sendJson, methodNotAllowed, sendIfMissingEnv, getParam, scrub } from "./http.js";
import { requireSession } from "./auth.js";

// ---------------------------------------------------------------------------
// Pure helpers (exported for tests)
// ---------------------------------------------------------------------------

export const STATUSES = [
  "planning",
  "awaiting-approval",
  "working",
  "pr-open",
  "fixing-review",
  "ready-to-merge",
  "blocked",
  "done",
];

const MARKERS = [
  ["<!-- claude-status -->", "status"],
  ["<!-- claude-decision -->", "decision"],
  ["<!-- claude-question -->", "question"],
  ["<!-- claude-report -->", "report"],
];

const ANSWERED_MARK = "<!-- answered -->";
const TITLE_PREFIX = /^\s*\[claude\]\s*/i;
const CODERABBIT_LOGINS = new Set(["coderabbitai[bot]", "coderabbitai"]);

// True when an issue title marks a task.
export function isTaskTitle(title) {
  return TITLE_PREFIX.test(String(title ?? ""));
}

// Title with the "[claude]" prefix and the whitespace after it removed.
export function stripTitle(title) {
  return String(title ?? "").replace(TITLE_PREFIX, "");
}

// The status from a list of labels (strings or {name}); first match in STATUSES order, else null.
export function statusFromLabels(labels) {
  const names = new Set(
    (labels || []).map((l) => (typeof l === "string" ? l : l?.name)).filter(Boolean)
  );
  return STATUSES.find((s) => names.has(`claude:${s}`)) ?? null;
}

// { kind, body } for a comment body: the marker (and the newline after it) is removed.
export function classifyComment(body) {
  const text = String(body ?? "");
  const trimmed = text.replace(/^\s+/, "");
  for (const [marker, kind] of MARKERS) {
    if (trimmed.startsWith(marker)) {
      return { kind, body: trimmed.slice(marker.length).replace(/^[ \t]*\r?\n/, "") };
    }
  }
  // No marker, but the agent wrote a plain "Status: …" update: a status comment too (weaker).
  if (PLAIN_STATUS_RE.test(trimmed)) return { kind: "status", body: trimmed, plain: true };
  return { kind: "other", body: text };
}

const PLAIN_STATUS_RE = /^(\*\*|__)?status(\*\*|__)?\s*:/i;

// What a status comment's first line says, as a status name, or null.
// "**Status:** awaiting approval (blocked on questions)" → "awaiting-approval".
const SAID = [
  ["awaiting approval", "awaiting-approval"], ["awaiting-approval", "awaiting-approval"],
  ["ready to merge", "ready-to-merge"], ["ready-to-merge", "ready-to-merge"],
  ["fixing review", "fixing-review"], ["fixing-review", "fixing-review"],
  ["pr open", "pr-open"], ["pr-open", "pr-open"],
  ["planning", "planning"], ["working", "working"], ["in progress", "working"],
  ["blocked", "blocked"], ["done", "done"], ["merged", "done"], ["complete", "done"],
  // Not a label: the agent stopped on request ("Stop") and waits for a new instruction.
  ["stopped", "stopped"], ["cancelled", "stopped"], ["canceled", "stopped"],
];
export function statusSaid(text) {
  const first = String(text ?? "").replace(/^\s+/, "").split("\n")[0];
  const m = /^(?:\*\*|__)?status(?:\*\*|__)?\s*:\s*(?:\*\*|__)?\s*(.*)$/i.exec(first);
  if (!m) return null;
  const said = m[1].replace(/[*_`]/g, "").trim().toLowerCase();
  for (const [phrase, status] of SAID) if (said.startsWith(phrase)) return status;
  return null;
}

// Regex matching "#<n>" as a whole token (not "#<n>0", not "repo#<n>", not "&#<n>").
export function issueRefRegex(n) {
  return new RegExp(`(^|[^\\w&])#${Number(n)}(?!\\d)`);
}

export function mentionsIssue(pr, n) {
  const re = issueRefRegex(n);
  return re.test(String(pr?.title ?? "")) || re.test(String(pr?.body ?? ""));
}

// "open" | "closed" | "merged" from a PR object or an issue's pull_request field.
export function prState(pr) {
  if (pr?.merged_at || pr?.pull_request?.merged_at || pr?.merged === true) return "merged";
  return pr?.state === "open" ? "open" : "closed";
}

// Prefer an open PR, then the most recently updated one.
function pickPr(candidates) {
  const sorted = [...candidates].sort((a, b) => {
    const ao = a.state === "open" ? 1 : 0;
    const bo = b.state === "open" ? 1 : 0;
    if (ao !== bo) return bo - ao;
    return String(b.updated_at ?? "").localeCompare(String(a.updated_at ?? ""));
  });
  return sorted[0] ?? null;
}

function sameRepo(issue, repo) {
  const want = String(repo || "").toLowerCase();
  const fullName = issue?.repository?.full_name;
  if (fullName) return String(fullName).toLowerCase() === want;
  const repoUrl = issue?.repository_url;
  if (repoUrl) return String(repoUrl).toLowerCase().endsWith(`/repos/${want}`);
  return false; // unknown repo: don't risk loading another repo's PR number from this one
}

// The linked PR for issue n: { number, state, updated_at } or null.
// timeline: issue timeline events; pulls: recent PRs (list endpoint); repo: "owner/name".
export function findLinkedPr(n, { timeline = [], pulls = [], repo = "" } = {}) {
  const fromTimeline = new Map();
  for (const ev of timeline || []) {
    const src = ev?.event === "cross-referenced" ? ev?.source?.issue : null;
    if (!src || !src.pull_request || !Number.isInteger(src.number)) continue;
    if (!sameRepo(src, repo)) continue;
    fromTimeline.set(src.number, { number: src.number, state: src.state, updated_at: src.updated_at });
  }
  if (fromTimeline.size) return pickPr([...fromTimeline.values()]);
  const matching = (pulls || [])
    .filter((p) => Number.isInteger(p?.number) && mentionsIssue(p, n))
    .map((p) => ({ number: p.number, state: p.state, updated_at: p.updated_at }));
  return pickPr(matching);
}

// { summary, passed, failed, pending } from check runs and commit statuses.
export function summarizeChecks(checkRuns = [], statuses = []) {
  const passed = [];
  const failed = [];
  const pending = [];
  for (const run of checkRuns || []) {
    const name = String(run?.name ?? "check");
    if (run?.status !== "completed") pending.push(name);
    else if (["success", "neutral", "skipped"].includes(run?.conclusion)) passed.push(name);
    else failed.push(name);
  }
  for (const st of statuses || []) {
    const name = String(st?.context ?? "status");
    if (st?.state === "success") passed.push(name);
    else if (st?.state === "failure" || st?.state === "error") failed.push(name);
    else if (st?.state === "pending") pending.push(name);
  }
  const summary = failed.length
    ? "failed"
    : pending.length
      ? "pending"
      : passed.length
        ? "passed"
        : "none";
  return { summary, passed, failed, pending };
}

const REVIEW_STATES = { APPROVED: "approved", CHANGES_REQUESTED: "changes_requested", COMMENTED: "commented" };

// { state, open_comments } for CodeRabbit. Reviews in other states (PENDING, DISMISSED) are ignored.
export function coderabbitSummary(reviews = [], reviewComments = []) {
  const isRabbit = (x) => CODERABBIT_LOGINS.has(String(x?.user?.login ?? "").toLowerCase());
  const mine = (reviews || []).filter((r) => isRabbit(r) && REVIEW_STATES[r.state]);
  let latest = null;
  mine.forEach((r, i) => {
    const key = String(r.submitted_at ?? "");
    if (!latest || key > latest.key || (key === latest.key && i > latest.i)) latest = { r, key, i };
  });
  const open_comments = (reviewComments || []).filter(
    (c) => isRabbit(c) && c.in_reply_to_id == null && c.position !== null && c.position !== undefined
  ).length;
  return { state: latest ? REVIEW_STATES[latest.r.state] : "none", open_comments };
}

// Builds the comment-derived parts of the detail response.
export function buildTimeline(comments = []) {
  const sorted = [...(comments || [])].sort((a, b) =>
    String(a.created_at ?? "").localeCompare(String(b.created_at ?? ""))
  );
  const timeline = [];
  const questions = [];
  const decisions = [];
  let status = null;
  let plainStatus = null;
  let report = null;
  sorted.forEach((c, i) => {
    const { kind, body, plain } = classifyComment(c.body);
    const author = c.user?.login ?? null;
    const item = {
      id: c.id,
      kind,
      body,
      author,
      created_at: c.created_at ?? null,
      updated_at: c.updated_at ?? c.created_at ?? null,
      url: c.html_url ?? null,
    };
    timeline.push(item);
    if (kind === "status" && !plain && (!status || String(item.updated_at) >= String(status.updated_at))) status = item;
    if (kind === "status" && plain && (!plainStatus || String(item.updated_at) >= String(plainStatus.updated_at))) plainStatus = item;
    if (kind === "report" && (!report || String(item.updated_at) >= String(report.updated_at))) report = item;
    if (kind === "decision") {
      decisions.push({ id: item.id, body, author, created_at: item.created_at, url: item.url });
    }
    if (kind === "question") {
      // Answered: marked, or the conversation moved on (any later comment that isn't another
      // question). Authors aren't compared: the agent often posts as the same user as the owner.
      const answered =
        String(c.body ?? "").includes(ANSWERED_MARK) ||
        sorted.slice(i + 1).some(
          (later) =>
            String(later.created_at ?? "") > String(c.created_at ?? "") && classifyComment(later.body).kind !== "question"
        );
      questions.push({
        id: item.id,
        body: body.split(ANSWERED_MARK).join("").trim(),
        author,
        created_at: item.created_at,
        answered,
        url: item.url,
      });
    }
  });
  return {
    timeline,
    questions,
    decisions,
    status_text: (status || plainStatus) ? (status || plainStatus).body : null,
    status_updated_at: (status || plainStatus) ? (status || plainStatus).updated_at : null,
    status_said: statusSaid((status || plainStatus)?.body),
    activity_at: timeline.reduce((m, t) => (String(t.updated_at ?? "") > m ? String(t.updated_at) : m), ""),
    report: report ? { id: report.id, body: report.body, updated_at: report.updated_at, url: report.url } : null,
  };
}

// ---------------------------------------------------------------------------
// GitHub client
// ---------------------------------------------------------------------------

const TIMEOUT_MS = 8000;
const CACHE_TTL_MS = 10_000;
const CACHE_MAX = 200;
const cache = new Map(); // key -> { expires, data }
// Last ETag per URL, so expired entries are revalidated with If-None-Match. GitHub does not count
// 304 replies against the rate limit, which keeps 10 s polling cheap.
const ETAG_MAX = 500;
const etags = new Map(); // key -> { etag, data }

export function _clearCache() {
  cache.clear();
  etags.clear();
}

// Tests only: expire the 10 s cache but keep ETags, as if 10 s had passed.
export function _expireCache() {
  cache.clear();
}

export class GitHubError extends Error {
  constructor(httpStatus, message, githubStatus = null) {
    super(message);
    this.httpStatus = httpStatus; // what we send to the browser
    this.githubStatus = githubStatus; // what GitHub sent (null for network errors)
  }
}

function apiBase() {
  return String(process.env.GITHUB_API_URL || "https://api.github.com").replace(/\/+$/, "");
}

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

// GITHUB_REPO trimmed; "" when it is not a plain owner/name (also blocks path injection).
function repoName() {
  const repo = String(process.env.GITHUB_REPO || "").trim();
  return REPO_RE.test(repo) && !repo.includes("..") ? repo : "";
}

function repoPath() {
  return `/repos/${repoName()}`;
}

function hhmmUtc(date) {
  return date.toISOString().slice(11, 16);
}

function rateLimitTime(headers) {
  const retryAfter = Number(headers.get("retry-after"));
  if (Number.isFinite(retryAfter) && retryAfter >= 0 && headers.get("retry-after") !== null) {
    return new Date(Date.now() + retryAfter * 1000);
  }
  const reset = Number(headers.get("x-ratelimit-reset"));
  if (Number.isFinite(reset) && reset > 0) return new Date(reset * 1000);
  return new Date(Date.now() + 60_000);
}

function errorFor(status, headers) {
  if (status === 401) return new GitHubError(502, "GitHub rejected the token (401)", status);
  if (
    (status === 403 || status === 429) &&
    (headers.get("x-ratelimit-remaining") === "0" || headers.get("retry-after") !== null)
  ) {
    return new GitHubError(
      503,
      `GitHub rate limit reached; try again after ${hhmmUtc(rateLimitTime(headers))} UTC`,
      status
    );
  }
  if (status === 403) {
    return new GitHubError(502, "GitHub denied access (403): check the token's repository permissions", status);
  }
  return new GitHubError(502, `GitHub returned HTTP ${status}`, status);
}

// GET a path (starting with "/") and return parsed JSON. Cached for 10 s.
export async function ghGet(path) {
  const url = apiBase() + path;
  const hit = cache.get(url);
  if (hit && hit.expires > Date.now()) return hit.data;
  if (hit) cache.delete(url);

  const headers = {
    Authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "cloud-agent-console",
  };
  const known = etags.get(url);
  if (known) headers["If-None-Match"] = known.etag;

  let res;
  try {
    res = await fetch(url, {
      headers,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    const timedOut = err?.name === "TimeoutError" || err?.name === "AbortError";
    const reason = timedOut ? "timed out after 8 s" : err?.cause?.code || err?.cause?.message || err?.message || "network error";
    throw new GitHubError(502, scrub(`Couldn't reach GitHub: ${reason}`));
  }
  let data;
  if (res.status === 304 && known) {
    res.body?.cancel?.().catch(() => {});
    data = known.data;
  } else if (!res.ok) {
    res.body?.cancel?.().catch(() => {});
    throw errorFor(res.status, res.headers);
  } else {
    try {
      data = await res.json();
    } catch {
      throw new GitHubError(502, "GitHub returned an unreadable response");
    }
    const etag = res.headers.get("etag");
    if (etag) {
      etags.delete(url);
      while (etags.size >= ETAG_MAX) etags.delete(etags.keys().next().value);
      etags.set(url, { etag, data });
    }
  }

  for (const [k, v] of cache) if (v.expires <= Date.now()) cache.delete(k);
  while (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
  cache.set(url, { expires: Date.now() + CACHE_TTL_MS, data });
  return data;
}

// GET every page (per_page=100, up to maxPages) of a list endpoint.
async function ghGetAll(path, maxPages = 5) {
  const sep = path.includes("?") ? "&" : "?";
  const all = [];
  for (let page = 1; page <= maxPages; page++) {
    const data = await ghGet(`${path}${sep}per_page=100&page=${page}`);
    if (!Array.isArray(data)) break;
    all.push(...data);
    if (data.length < 100) break;
  }
  return all;
}

// Optional call: failures degrade to `fallback`.
async function optional(promise, fallback) {
  try {
    return await promise;
  } catch {
    return fallback;
  }
}

function sendGitHubError(res, err) {
  if (err instanceof GitHubError) return sendJson(res, err.httpStatus, { error: scrub(err.message) });
  return sendJson(res, 502, { error: "GitHub request failed" });
}

// Route prelude: method → session → env. Returns true when the request may continue.
function prelude(req, res) {
  if (req.method !== "GET") {
    methodNotAllowed(res, "GET");
    return false;
  }
  if (!requireSession(req, res)) return false;
  if (sendIfMissingEnv(res, ["GITHUB_TOKEN", "GITHUB_REPO"])) return false;
  if (!repoName()) {
    sendJson(res, 500, { error: "Server not configured: GITHUB_REPO must be owner/name" });
    return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// GET /api/tasks
// ---------------------------------------------------------------------------

const asArray = (x) => (Array.isArray(x) ? x : []);
const latest = (...xs) => xs.filter(Boolean).map(String).sort().at(-1) ?? null;
const LIST_STATUS_LOOKUPS = 20; // open tasks whose comments are read for the list (ETag-cached)
const isTaskIssue = (i) => i && !i.pull_request && isTaskTitle(i.title);

export async function listTasksHandler(req, res) {
  if (!prelude(req, res)) return;
  const repo = repoPath();
  try {
    const [open, closed, pulls] = await Promise.all([
      ghGetAll(`${repo}/issues?state=open&sort=updated&direction=desc`, 3),
      ghGet(`${repo}/issues?state=closed&sort=updated&direction=desc&per_page=100`),
      optional(ghGet(`${repo}/pulls?state=all&sort=updated&direction=desc&per_page=100`), []),
    ]);
    const byUpdated = (a, b) => String(b.updated_at ?? "").localeCompare(String(a.updated_at ?? ""));
    const openTasks = asArray(open).filter(isTaskIssue).sort(byUpdated);
    const closedTasks = asArray(closed).filter(isTaskIssue).sort(byUpdated).slice(0, 20);
    const pullList = asArray(pulls);
    // What each open task's status comment says, and its latest activity. Optional: on failure
    // the list still shows the label.
    const said = new Map(
      await Promise.all(
        openTasks.slice(0, LIST_STATUS_LOOKUPS).map(async (issue) => {
          const comments = await optional(ghGetAll(`${repo}/issues/${issue.number}/comments`, 10), null);
          if (!comments) return [issue.number, null];
          const parts = buildTimeline(asArray(comments));
          return [issue.number, { status_said: parts.status_said, activity_at: parts.activity_at }];
        })
      )
    );
    const tasks = [...openTasks, ...closedTasks].map((issue) => {
      const extra = said.get(issue.number);
      const linked = findLinkedPr(issue.number, { pulls: pullList });
      const pr = linked ? pullList.find((p) => p.number === linked.number) : null;
      return {
        number: issue.number,
        title: stripTitle(issue.title),
        state: issue.state === "open" ? "open" : "closed",
        status: statusFromLabels(issue.labels),
        updated_at: issue.updated_at ?? null,
        status_said: extra?.status_said ?? null,
        activity_at: latest(extra?.activity_at, issue.updated_at),
        url: issue.html_url ?? null,
        pr: pr ? { number: pr.number, state: prState(pr), draft: Boolean(pr.draft), url: pr.html_url ?? null } : null,
      };
    });
    sendJson(res, 200, {
      repo: repoName(),
      fetched_at: new Date().toISOString(),
      tasks,
    });
  } catch (err) {
    sendGitHubError(res, err);
  }
}

// ---------------------------------------------------------------------------
// GET /api/tasks/:n
// ---------------------------------------------------------------------------

async function loadPr(repo, number) {
  const pr = await ghGet(`${repo}/pulls/${number}`);
  const sha = pr?.head?.sha;
  const [checkRuns, combined, reviews, reviewComments] = await Promise.all([
    sha ? optional(ghGet(`${repo}/commits/${sha}/check-runs?per_page=100`), {}) : {},
    sha ? optional(ghGet(`${repo}/commits/${sha}/status?per_page=100`), {}) : {},
    optional(ghGetAll(`${repo}/pulls/${number}/reviews`), []),
    optional(ghGetAll(`${repo}/pulls/${number}/comments`), []),
  ]);
  return {
    number: pr.number ?? number,
    url: pr.html_url ?? null,
    title: pr.title ?? "",
    state: prState(pr),
    draft: Boolean(pr.draft),
    mergeable: typeof pr.mergeable === "boolean" ? pr.mergeable : null,
    mergeable_state: pr.mergeable_state ?? null,
    checks: summarizeChecks(asArray(checkRuns?.check_runs), asArray(combined?.statuses)),
    coderabbit: coderabbitSummary(asArray(reviews), asArray(reviewComments)),
  };
}

export async function taskDetailHandler(req, res) {
  if (!prelude(req, res)) return;
  const n = getParam(req, "n");
  if (!/^\d{1,7}$/.test(n)) return sendJson(res, 400, { error: "Task number must be digits" });
  const number = Number(n);
  const repo = repoPath();
  try {
    let issue;
    try {
      issue = await ghGet(`${repo}/issues/${number}`);
    } catch (err) {
      if (err instanceof GitHubError && (err.githubStatus === 404 || err.githubStatus === 410)) {
        return sendJson(res, 404, { error: "Task not found" });
      }
      throw err;
    }
    if (!isTaskIssue(issue)) return sendJson(res, 404, { error: "Task not found" });

    const [comments, timelineEvents] = await Promise.all([
      ghGetAll(`${repo}/issues/${number}/comments`, 10),
      optional(ghGetAll(`${repo}/issues/${number}/timeline`), []),
    ]);
    let linked = findLinkedPr(number, { timeline: timelineEvents, repo: repoName() });
    if (!linked) {
      const pulls = await optional(ghGet(`${repo}/pulls?state=all&sort=updated&direction=desc&per_page=100`), []);
      linked = findLinkedPr(number, { pulls: asArray(pulls) });
    }
    // The PR card is optional: a failing PR fetch must not hide the task, but a rate limit should.
    let pr = null;
    if (linked) {
      try {
        pr = await loadPr(repo, linked.number);
      } catch (err) {
        if (err instanceof GitHubError && err.httpStatus === 503) throw err;
      }
    }
    const parts = buildTimeline(asArray(comments));

    sendJson(res, 200, {
      number: issue.number,
      title: stripTitle(issue.title),
      body: issue.body ?? "",
      state: issue.state === "open" ? "open" : "closed",
      status: statusFromLabels(issue.labels),
      url: issue.html_url ?? null,
      created_at: issue.created_at ?? null,
      updated_at: issue.updated_at ?? null,
      fetched_at: new Date().toISOString(),
      status_text: parts.status_text,
      status_updated_at: parts.status_updated_at,
      status_said: parts.status_said,
      activity_at: latest(parts.activity_at, issue.updated_at),
      report: parts.report,
      questions: parts.questions,
      decisions: parts.decisions,
      timeline: parts.timeline,
      pr,
    });
  } catch (err) {
    sendGitHubError(res, err);
  }
}
