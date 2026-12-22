# CONTRACT — console v2

Every subagent builds against this file. Do not change it; report anything you can't follow.

General rules: no frameworks, no npm dependencies, Node 18+, ES modules (`"type": "module"`).
Keep files small and readable. Never commit secrets or `.env` files. Edit ONLY the files you own.
Do not run `git commit`; the lead commits.

## Files and owners

| File | Owner | Purpose |
| --- | --- | --- |
| `CONTRACT.md`, `lib/http.js` | lead | This file; shared HTTP helpers (read them, don't edit) |
| `lib/auth.js` | auth | Login, logout, sessions, rate limit, `requireSession` |
| `api/login.js`, `api/logout.js` | auth | Vercel wrappers: `export { loginHandler as default } from "../lib/auth.js"` etc. |
| `api/fire.js` | auth | `POST /api/fire` handler (now session-based) |
| `lib/github.js` | github | GitHub REST client, cache, task list + detail handlers |
| `api/tasks.js`, `api/tasks/[n].js` | github | Vercel wrappers re-exporting the handlers from `lib/github.js` |
| `index.html` | frontend | The whole app: one inline `<style>`, one inline `<script>` |
| `server.js`, `package.json`, `vercel.json`, `.vercelignore` | server+qa | Render server, routing, headers, CSP |
| `test/*`, `README.md` | server+qa | Tests with stub servers, docs |

## Handler convention

Every handler is `export async function xHandler(req, res)` on plain node `req`/`res`
(Vercel's are compatible). Use `lib/http.js`:

- `sendJson(res, status, obj, headers?)` — JSON, `Cache-Control: no-store`.
- `methodNotAllowed(res, "POST")` → 405 `{"error":"Use POST"}` + `Allow` header.
- `sendIfMissingEnv(res, [names])` → 500 `{"error":"Server not configured: set A, B"}`; returns true if sent.
- `isJson(req)`, `getBody(req)` (object, `{}` if empty, `null` if not a JSON object),
  `getCookie(req, name)`, `clientIp(req)`, `getParam(req, "n")`, `scrub(text)`.

`server.js` sets `req.body` to the raw body string (POST only, ≤ 20 KB, else 413 before any handler)
and `req.query = { n: "<digits-or-whatever>" }` for `/api/tasks/:n`. Vercel sets both itself.

All responses are JSON with an `error` string on failure. Errors never contain secrets
(`CONSOLE_PASSCODE`, `CONSOLE_SESSION_SECRET`, `CLAUDE_FIRE_TOKEN`, `GITHUB_TOKEN`) or the
`CLAUDE_FIRE_URL`; nothing logs them.

## Env vars

| Name | Required | Used by | Meaning |
| --- | --- | --- | --- |
| `CONSOLE_PASSCODE` | yes | auth | Passcode for `/api/login` |
| `CONSOLE_SESSION_SECRET` | yes | auth | HMAC key for session cookies (32+ random chars) |
| `CLAUDE_FIRE_URL` | yes | fire | The scheduled task's API trigger URL |
| `CLAUDE_FIRE_TOKEN` | yes | fire | Bearer token for that trigger |
| `GITHUB_TOKEN` | yes | github | Fine-grained, read-only token (never sent to the browser) |
| `GITHUB_REPO` | yes | github | `owner/name`, e.g. `PivotPath-Innovation/Go-Lanzar` |
| `GITHUB_API_URL` | no | github | API base, default `https://api.github.com` (tests point it at a stub) |
| `PORT` | no | server.js | Listen port, default 3000 |

## Sessions and auth (`lib/auth.js`)

Exports: `loginHandler`, `logoutHandler`, `requireSession(req, res) → boolean`,
`hasValidSession(req) → boolean`.

- Cookie name `console_session`, value `<expiresAtMs>.<sig>` where
  `sig = base64url(HMAC-SHA256(CONSOLE_SESSION_SECRET, "v1." + expiresAtMs))`.
  Verify with `crypto.timingSafeEqual`; reject if expired, malformed or bad signature.
- Set with `HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=43200` (12 h).
- `requireSession(req, res)`: returns `true` if valid. Otherwise it sends the error and returns
  `false`: 500 "Server not configured: set CONSOLE_SESSION_SECRET" if the secret is missing,
  else 401 `{"error":"Not signed in"}`. Every route except login/logout and the page uses it.

### `POST /api/login`

Request `{"passcode": "string"}`. Order: method (405) → env `CONSOLE_PASSCODE`,
`CONSOLE_SESSION_SECRET` (500) → rate limit (429) → content type (415) → body (400) → compare.

| Status | Body | When |
| --- | --- | --- |
| 200 | `{"ok": true, "expires_at": "<ISO>"}` + `Set-Cookie` | passcode matches (sha256 both sides, `timingSafeEqual`) |
| 400 | `{"error": "Enter the passcode"}` | body not a JSON object or passcode empty |
| 401 | `{"error": "Wrong passcode"}` | mismatch (counts as a failure) |
| 415 | `{"error": "Use Content-Type: application/json"}` | not JSON |
| 429 | `{"error": "Too many attempts. Try again in N min."}` + `Retry-After: <seconds>` | limit hit |

Rate limit (in memory): 5 failed attempts per IP (`clientIp`: the **last** `X-Forwarded-For`
entry, appended by the platform proxy, else the socket address) per 10 min window → 429 until the
window from the first failure passes. A success clears that IP. Backstop: 50 failures in total
per 10 min locks all logins (same 429). Keep the map bounded (drop expired entries).

### `POST /api/logout`

No session needed. 200 `{"ok": true}` and a `Set-Cookie` that clears the cookie
(`Max-Age=0`, same attributes). Other methods 405; non-JSON content type 415 (so a cross-site
form can't sign you out).

### `POST /api/fire`

Request `{"task": "123" | "", "message": "string"}` with a valid session cookie.
Order: method (405) → env `CLAUDE_FIRE_URL`, `CLAUDE_FIRE_TOKEN` (500) → session (401/500) →
content type (415) → body/validation (400) → call Claude.

| Status | Body | When |
| --- | --- | --- |
| 200 | `{"ok": true, "session_url": string \| null}` | Claude accepted the fire |
| 400 | `{"error": "..."}` | body not a JSON object; `message` not a string or (trimmed) not 1–4000 chars; `task` not a string/integer, or not empty or 1–7 digits |
| 401 | `{"error": "Not signed in"}` | no/invalid session |
| 415 | `{"error": "Use Content-Type: application/json"}` | not JSON |
| 502 | `{"error": "<Claude's error.message>"}` / `"Claude returned HTTP <s>"` / `"Couldn't reach Claude: <reason>"` | unchanged from v1 |

Claude request (unchanged from v1): `POST CLAUDE_FIRE_URL`, headers
`Authorization: Bearer <CLAUDE_FIRE_TOKEN>`, `anthropic-beta: experimental-cc-routine-2026-04-01`,
`anthropic-version: 2023-06-01`, `Content-Type: application/json`, body `{"text": "<text>"}`,
9 s timeout, `session_url` = `claude_code_session_url` or null. Text, lines joined with `\n`:

```
Source: web console
Task: #<task>            (or "Task: NEW" when task is empty)
Message:
<message, trimmed>
```

## Messages the frontend sends (`message` field)

| Action | Message |
| --- | --- |
| New task | the request text, with `task: ""` |
| Approve | `APPROVE` or `APPROVE\n<notes>` |
| Answer a question | `ANSWER (question <comment_id>)\n<answer>` |
| Raise PR | `Raise PR` |
| Status | `Status` |
| Stop | `Stop` |
| Merge | `Merge` (only after typing the task number to confirm) |
| Message Claude | the free text as typed |

## Task conventions (GitHub)

- A task is an **issue** (not a PR) whose title starts with `[claude]` (case-insensitive).
  The API returns the title with that prefix and following whitespace removed.
- Status = the one label named `claude:<status>`; `<status>` is one of
  `planning, awaiting-approval, working, pr-open, fixing-review, ready-to-merge, blocked, done`.
  No such label → `null`. If several, take the first in that list order.
- Comment markers (comment body, after leading whitespace, starts with):

  | Marker | `kind` |
  | --- | --- |
  | `<!-- claude-status -->` | `status` (one comment, edited in place; if several, the latest `updated_at` wins) |
  | `<!-- claude-decision -->` | `decision` |
  | `<!-- claude-question -->` | `question` |
  | `<!-- claude-report -->` | `report` (latest `updated_at` wins) |
  | no marker, body starts with `Status:` / `**Status:**` | `status` (plain; a marked status comment wins) |
  | anything else | `other` |

  Returned `body` has the marker (and the newline after it) removed.
- `status_said`: the status the agent wrote in the first line of its status comment
  (`**Status:** awaiting approval` → `awaiting-approval`; known phrases only, else `null`).
  It can also be `stopped` (not a label: the agent stopped on request and waits for a new
  instruction).
  Labels can lag behind this, so the frontend shows `status_said || status`.
- `activity_at`: the latest `updated_at` of the issue or any of its comments.
- A question is `answered: true` when its body contains `<!-- answered -->`, or any later comment
  (by `created_at`, any author) is not itself a question. The agent often posts as the same
  GitHub user as the person, so the author is not compared.
- Linked PR: from `GET /issues/{n}/timeline` `cross-referenced` events whose `source.issue` has
  `pull_request`, in the same repo; else a PR (from the list of recent PRs) whose body or title
  contains `#<n>` as a whole token (not `#<n>0`). Prefer an open PR, then the most recently
  updated.

## `GET /api/tasks`

Session required. Lists open tasks (sorted by `updated_at` desc), then the 20 most recently
updated closed tasks. For the list, the linked PR comes from one call to
`GET /repos/{repo}/pulls?state=all&sort=updated&direction=desc&per_page=100` matched by body/title
`#<n>` (no per-issue PR calls). For up to 20 open tasks it also reads `/issues/{n}/comments`
(optional: a failure leaves `status_said: null`) to fill `status_said` and `activity_at`;
closed tasks get `status_said: null` and `activity_at` = the issue's `updated_at`.

```json
{
  "repo": "owner/name",
  "fetched_at": "2026-12-21T10:00:00Z",
  "tasks": [
    {
      "number": 12,
      "title": "Add export button",
      "state": "open",
      "status": "working",
      "status_said": "pr-open",
      "updated_at": "2026-12-21T09:58:00Z",
      "activity_at": "2026-12-21T09:58:00Z",
      "url": "https://github.com/owner/name/issues/12",
      "pr": { "number": 15, "state": "open", "draft": false, "url": "https://github.com/owner/name/pull/15" }
    }
  ]
}
```

`pr` is `null` when none; `pr.state` is `"open" | "closed" | "merged"`.

## `GET /api/tasks/:n`

Session required. `:n` must match `^\d{1,7}$` else 400 `{"error":"Task number must be digits"}`.
404 `{"error":"Task not found"}` if the issue does not exist, is a PR, or its title lacks `[claude]`.

```json
{
  "number": 12,
  "title": "Add export button",
  "body": "issue body markdown",
  "state": "open",
  "status": "pr-open",
  "url": "https://github.com/owner/name/issues/12",
  "created_at": "…", "updated_at": "…", "fetched_at": "…",
  "status_text": "markdown of the status comment, or null",
  "status_updated_at": "… or null",
  "status_said": "pr-open or null",
  "activity_at": "…",
  "report": { "id": 5, "body": "markdown", "updated_at": "…", "url": "…" },
  "questions": [ { "id": 7, "body": "…", "author": "claude-bot", "created_at": "…", "answered": false, "url": "…" } ],
  "decisions": [ { "id": 6, "body": "…", "author": "claude-bot", "created_at": "…", "url": "…" } ],
  "timeline": [
    { "id": 5, "kind": "report", "body": "…", "author": "claude-bot", "created_at": "…", "updated_at": "…", "url": "…" }
  ],
  "pr": {
    "number": 15,
    "url": "https://github.com/owner/name/pull/15",
    "title": "…",
    "state": "open",
    "draft": false,
    "mergeable": true,
    "mergeable_state": "clean",
    "checks": {
      "summary": "passed",
      "passed": ["build", "lint"],
      "failed": [],
      "pending": []
    },
    "coderabbit": { "state": "approved", "open_comments": 0 }
  }
}
```

- `report` is `null` if none. `timeline` is every issue comment, oldest first (newest last),
  `kind` per the marker table, `author` = `user.login`.
- `pr` is `null` if none. `state`: `merged` if `merged_at`, else GitHub's `open`/`closed`.
  `mergeable`: GitHub's value (`true`/`false`/`null` while computing).
- `checks`: from `GET /commits/{head_sha}/check-runs` (name; `completed` + conclusion
  `success|neutral|skipped` → passed, other completed conclusions → failed, not completed →
  pending) plus `GET /commits/{head_sha}/status` statuses (`success` → passed,
  `failure|error` → failed, `pending` → pending; context as the name). `summary`:
  `failed` if any failed, else `pending` if any pending, else `passed` if any passed, else `none`.
- `coderabbit`: reviews (`GET /pulls/{p}/reviews`) by login `coderabbitai[bot]` (also accept
  `coderabbitai`); `state` from the latest one: `APPROVED` → `approved`,
  `CHANGES_REQUESTED` → `changes_requested`, `COMMENTED` → `commented`, none → `none`.
  `open_comments`: review comments (`GET /pulls/{p}/comments`) by CodeRabbit that are top-level
  (no `in_reply_to_id`) and not outdated (`position !== null`). (REST cannot see "resolved";
  this is the documented approximation.)

### GitHub client rules

- REST only (no GraphQL). Headers: `Authorization: Bearer <GITHUB_TOKEN>`,
  `Accept: application/vnd.github+json`, `X-GitHub-Api-Version: 2022-11-28`,
  `User-Agent: cloud-agent-console`. 8 s timeout per request.
- Cache successful GET responses in memory for 10 s, keyed by URL. Bound the cache size. After
  that, revalidate with `If-None-Match` + the stored ETag; a `304` reuses the stored data (GitHub
  doesn't count 304s against the rate limit).
- `GITHUB_REPO` is trimmed and must match `owner/name` (`[A-Za-z0-9_.-]`, no `..`), else 500
  `"Server not configured: GITHUB_REPO must be owner/name"`.
- Paginate comments (`per_page=100`, up to 10 pages) and open issues (up to 3 pages).
- The linked PR's own fetch is optional too: if it fails (other than a rate limit, which is a
  503), the detail returns `pr: null`. A timeline cross-reference without repository info is
  ignored.
- Errors → JSON: env missing → 500 (`sendIfMissingEnv(["GITHUB_TOKEN","GITHUB_REPO"])`, checked
  after the session); GitHub 401 → 502 `"GitHub rejected the token (401)"`; 403/429 with
  `x-ratelimit-remaining: 0` or a `retry-after` → 503 `"GitHub rate limit reached; try again after HH:MM UTC"`;
  other 403 → 502 `"GitHub denied access (403): check the token's repository permissions"`;
  404 on the issue → 404 above; other non-2xx → 502 `"GitHub returned HTTP <s>"`;
  network/timeout → 502 `"Couldn't reach GitHub: <reason>"`. Optional calls (checks, statuses,
  reviews, review comments, timeline) failing must not fail the whole detail: use empty values.
- Route order: method (only GET; else 405 "Use GET") → session → env → validation → GitHub.

## Status → colour mapping (badges)

| Status | Label | Colour (light / dark text-on-tint) |
| --- | --- | --- |
| `planning` | Planning | blue `#0b5cad` |
| `awaiting-approval` | Awaiting approval | amber `#7a5100` |
| `working` | Working | violet `#5b3fd1` |
| `pr-open` | PR open | teal `#0c6b77` |
| `fixing-review` | Fixing review | orange `#a83d0c` |
| `ready-to-merge` | Ready to merge | green `#137a52` |
| `blocked` | Blocked | red `#b42318` |
| `done` | Done | slate `#4b5563` |
| `null` | No status | slate `#5b6470` (outlined) |

Badges use a pale tint background of the colour with the colour as text (lighter shades in dark
mode); contrast ≥ 4.5:1.

## Action availability (frontend)

| Action | Enabled when |
| --- | --- |
| Approve | `status == awaiting-approval` (opens a dialog for optional notes) |
| Answer | at least one unanswered question |
| Raise PR | `status` in `working, blocked` and no open PR |
| Status | always |
| Stop | `status != done` and issue open |
| Merge | `status == ready-to-merge` and PR open |
| Message Claude | always |

## Page, headers, CSP (`server.js`)

- `GET /` and `/index.html` → `index.html`. Every other unknown path → 404 JSON.
- Routes: `POST /api/login`, `POST /api/logout`, `POST /api/fire`, `GET /api/tasks`,
  `GET /api/tasks/:n` (`:n` is the rest of the path segment; the handler validates it).
- Headers on every response: `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`,
  `X-Frame-Options: DENY`, `Strict-Transport-Security: max-age=31536000`, and
  `Content-Security-Policy: default-src 'self'; script-src 'sha256-<inline script>'; style-src 'sha256-<inline style>'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`.
  The hashes are computed by `server.js` from `index.html` at start-up. Therefore `index.html`
  has exactly one `<script>` and one `<style>` element, no inline event handlers (`onclick=`),
  no `style="…"` attributes, no external resources. (Setting `el.style.x` from JS is fine.)
- API responses: `Cache-Control: no-store` (from `sendJson`). Page: `Cache-Control: no-cache`.
- Body cap 20 KB → 413 `{"error":"Body too large"}`.
- `vercel.json` carries the same headers with the same hashes; `npm run csp` rewrites them and a
  test fails if they are stale.

## Progress and "needs you" (frontend)

Progress steps: Plan (`planning`) → Approve (`awaiting-approval`) → Build (`working`) →
Review (`pr-open`, `fixing-review`) → Merge (`ready-to-merge`) → Done (`done` or closed).
`blocked` shows no current step, in red. A task "needs you" when it is open and its status is
`awaiting-approval`, `ready-to-merge` or `blocked`; the detail page also counts unanswered
questions, and the matching action is highlighted in the action bar.

Honest state (frontend), all from the effective status `status_said || status`:
- A closed task whose effective status is not `done` is "Closed" (grey steps), not finished.
- An open task in `planning`, `working`, `pr-open` or `fixing-review` is **Active** when
  `activity_at` is under 20 minutes old, else **Quiet since …** with an "Ask for status" action.
- The "What Claude is doing" card parses the status comment: headline status, `Current step`,
  then the other `- Key: value` lines as tiles. The trailing "Generated by Claude Code" footer is
  hidden in all rendered markdown.
- When the label differs from `status_said`, a small "label: X" chip shows the lag.
- Messages sent from this browser are remembered in `localStorage` (`cc.sent.v1`: time, kind,
  session URL, answered question ids). Until the task shows newer activity (max 6 h) the
  next-step panel says "… sent, waiting for Claude", and an answered question shows
  "Answer sent …" instead of the answer form.

## Task page layout (frontend)

Built for progressive disclosure: the first screen answers "what's going on and do you need
to do anything"; everything else is one tap away.

- Header: back (phones), `#n · opened …`, Issue / PR / Session link chips, title, status badge,
  live pill, label-lag chip, progress steps (phones name only the current step).
- Next-step banner: amber when you're needed, quiet otherwise; one or two buttons.
- Tabs (WAI-ARIA tabs, manual activation; arrow keys move, Enter selects; sticky on phones):
  - **Overview**: open questions first (a long question shows its headline and the
    `**Question:**` paragraph; Claude's full note is folded), "What Claude is doing" (current
    step, `Next`, other fields folded), answered questions folded, a one-line PR summary.
  - **Plan** (while planning / awaiting approval) or **Details**: decisions as an accordion
    (headline + time; tap to read), feature report, original request.
  - **PR** (only when there is one; `!` when checks fail, changes are requested or it can't merge):
    facts, failing and running checks; passing checks folded.
  - **Activity**: all comments, newest first; long ones clamp with "Show more".
- Action bar: one row, `Actions` button + message box + send. `Actions` opens a sheet (bottom
  sheet on phones, dialog on desktop) listing every action with what it does, or why it is not
  available; the suggested one is highlighted and marked with a dot on the button.
- A status of `stopped` greys the steps, disables Approve and Stop, and the banner offers
  "Send an instruction".

