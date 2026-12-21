# cloud-agent console (v2)

A small, mobile-first control app for a **Claude Code cloud agent**. Sign in with a passcode, see
the agent's tasks (GitHub issues titled `[claude] …`) with live status, questions, decisions,
reports, the linked PR, its checks and its CodeRabbit review, and send the agent messages:
approve a plan, answer a question, raise a PR, ask for status, stop, merge, or anything else.

- Messages go to Claude through the scheduled task's API trigger (`/api/fire`).
- Task data is read from GitHub with a **read-only** token that never leaves the server.
- No frameworks, no npm dependencies, Node 18+. Runs on **Render** (`server.js`); Vercel also works.

`CONTRACT.md` is the exact specification of every route, header and convention.

## Files

| File | What it does |
| --- | --- |
| `index.html` | The whole app: one inline `<style>`, one inline `<script>`, light and dark mode |
| `server.js` | `node:http` server for Render / local runs: page, API routing, security headers, CSP, 20 KB body cap |
| `lib/http.js` | Shared helpers (JSON responses, body/cookie parsing, secret scrubbing) |
| `lib/auth.js` | Login, logout, HMAC-signed session cookie, login rate limit, `requireSession` |
| `lib/github.js` | GitHub REST client (10 s cache) and the task list / detail handlers |
| `api/*.js`, `api/tasks/[n].js` | The same handlers as Vercel functions (`api/fire.js` holds the fire handler) |
| `scripts/csp.mjs` | Builds the CSP (sha256 of the inline script and style); `npm run csp` rewrites `vercel.json` |
| `vercel.json`, `.vercelignore` | Vercel headers (generated) and what Vercel must not deploy |
| `test/*.test.mjs` | Tests (`npm test`), run against `test/stub-claude.mjs` and `test/stub-github.mjs` |
| `test/dev.mjs` | Local playground with fake data (`npm run dev`) |
| `CONTRACT.md` | The API contract everything is built against |

## Environment variables

| Name | Required | Meaning |
| --- | --- | --- |
| `CONSOLE_PASSCODE` | yes | The passcode you type to sign in |
| `CONSOLE_SESSION_SECRET` | yes | Key that signs session cookies (32+ random characters) |
| `CLAUDE_FIRE_URL` | yes | The scheduled task's API trigger URL |
| `CLAUDE_FIRE_TOKEN` | yes | Bearer token for that trigger |
| `GITHUB_TOKEN` | yes | Fine-grained, **read-only** GitHub token (see below) |
| `GITHUB_REPO` | yes | `owner/name`, e.g. `PivotPath-Innovation/Go-Lanzar` |
| `GITHUB_API_URL` | no | GitHub API base; default `https://api.github.com` (tests point it at a stub) |
| `PORT` | no | Listen port for `server.js` (Render sets it; default 3000) |

Generate the two console secrets:

```sh
openssl rand -base64 24   # CONSOLE_PASSCODE (or a long passphrase you can type on a phone)
openssl rand -hex 32      # CONSOLE_SESSION_SECRET
```

If a required variable is missing, the routes that need it answer
`500 {"error":"Server not configured: set …"}` naming only the variable, never a value.
Changing `CONSOLE_SESSION_SECRET` signs everyone out.

## Create the read-only GitHub token

1. On github.com open your avatar → **Settings** → **Developer settings** →
   **Personal access tokens** → **Fine-grained tokens** → **Generate new token**.
2. **Token name**: e.g. `cloud-agent console (read-only)`. **Expiration**: 90 days (or the
   shortest you're happy to rotate; set a reminder).
3. **Resource owner**: `PivotPath-Innovation`. If the organisation requires approval for
   fine-grained tokens, the token stays *pending* until an org owner approves it
   (Organisation → Settings → Personal access tokens → Pending requests).
4. **Repository access**: **Only select repositories** → `Go-Lanzar`.
5. **Repository permissions** — set each to **Read-only**, leave everything else at *No access*:
   - Issues
   - Pull requests
   - Checks
   - Commit statuses
   - Metadata (mandatory, read-only automatically)
6. **Generate token**, copy it once and paste it into `GITHUB_TOKEN` on Render. Don't store it
   anywhere else.

The console only ever calls `GET` endpoints of the GitHub REST API, so a read-only token is all
it needs. It cannot comment, merge or push; every action goes through Claude.

## Deploy on Render

1. **New → Web Service**, connect this repository, branch `main`.
2. Runtime **Node**. Build command `npm install` (nothing is installed; Render requires one).
   Start command `npm start`.
3. **Environment**: add `CONSOLE_PASSCODE`, `CONSOLE_SESSION_SECRET`, `CLAUDE_FIRE_URL`,
   `CLAUDE_FIRE_TOKEN`, `GITHUB_TOKEN`, `GITHUB_REPO`. `PORT` is provided by Render.
4. **Health check path**: `/` (returns the page with 200).
5. Deploy, open the `onrender.com` URL on your phone, sign in.

Render serves over HTTPS, which the `Secure` session cookie requires. On the free tier the
service sleeps after inactivity, so the first request after a while can take about a minute,
and a restart clears the login rate limit and the GitHub cache (sessions survive: they are
signed cookies).

## Vercel (optional)

Import the repository with framework preset **Other** and set the same environment variables.
Vercel serves `index.html` statically and `api/**` as functions; `vercel.json` carries the same
security headers and CSP as `server.js`. Caveats: the login rate limit and the GitHub cache are
in memory **per function instance**, so on Vercel they are weaker (an attacker hitting several
cold instances gets more tries). After editing `index.html`, run `npm run csp` and commit the
updated `vercel.json` (a test fails if you forget).

## How tasks work (conventions the agent follows)

- A task is a GitHub **issue** whose title starts with `[claude]`. New tasks are created by the
  agent when you send a message with no task selected (`Task: NEW`).
- Status is one label: `claude:planning`, `claude:awaiting-approval`, `claude:working`,
  `claude:pr-open`, `claude:fixing-review`, `claude:ready-to-merge`, `claude:blocked`,
  `claude:done`.
- Comments are classified by an HTML marker at the start of the body:
  `<!-- claude-status -->` (one status comment, edited in place),
  `<!-- claude-decision -->`, `<!-- claude-question -->` (answered once any later non-question
  comment exists, or it contains `<!-- answered -->`), and `<!-- claude-report -->`.
  An unmarked comment starting with `Status:` also counts as a status update.
- The console trusts the agent's own `**Status:** …` line over the label when they differ, and
  marks an active task "Quiet" after 20 minutes without any issue or comment activity.
- The linked PR comes from the issue timeline (cross-references) or a PR whose title/body
  mentions `#<issue>`.
- Messages to Claude look like:

  ```
  Source: web console
  Task: #42
  Message:
  Raise PR
  ```

  Buttons send `APPROVE` (plus notes), `ANSWER (question <id>)` + answer, `Raise PR`, `Status`,
  `Stop`, `Merge` (after typing the task number), or your free text.

## Run locally

With fake data (no real Claude or GitHub is contacted):

```sh
npm run dev            # stubs + server; open http://localhost:3000, passcode "dev-passcode"
GITHUB_MODE=ratelimit npm run dev   # try the error screens (also: forbidden, error500)
```

Messages you send are printed in the terminal. Browsers accept the `Secure` cookie on
`http://localhost`, but not on other plain-HTTP hosts (e.g. your LAN IP).

Against the real services: set the six variables and run `npm start`.

## Tests

```sh
npm test               # all tests (node:test, no dependencies, no network)
npm test -- github     # only test/github.test.mjs
```

Each test file starts `server.js` as a child process with fake secrets, pointed at local stub
servers for Claude and the GitHub API. They cover: login (cookie attributes, wrong / empty /
415 / 405), the rate limit (429 + `Retry-After`, per IP, cleared by a success), tampered,
expired and forged cookies, logout, 401 on every protected route, the exact text sent to
Claude, fire validation and 502 mappings, task list and detail parsing (labels, markers,
questions, decisions, report, PR linking, checks, CodeRabbit, pagination, 10 s cache), GitHub
errors (401/403/rate limit/500/unreachable), routing, security headers, CSP hashes,
`vercel.json` freshness, and that no secret ever appears in a response, header, server output
or shipped file.

## Security notes

- **Session**: a successful login sets `console_session`, an HMAC-SHA256-signed expiry
  (`HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=43200`, i.e. 12 h). JavaScript can't
  read it and other sites can't send it; every POST also requires `Content-Type:
  application/json`, which a cross-site form can't send. Logout clears the cookie; to sign out
  every device, rotate `CONSOLE_SESSION_SECRET`.
- **GitHub rate limit**: responses are cached 10 s and then revalidated with ETags; GitHub
  doesn't count `304 Not Modified` replies, so an open tab polling every 10 s stays well inside
  the 5,000 requests/hour of the token.
- **Rate limit**: 5 wrong passcodes per IP per 10 minutes, and 50 in total, then `429`. The IP
  is the **last** `X-Forwarded-For` entry, the one the platform's proxy appends, so a client
  can't dodge the limit by sending its own header. If Render's edge puts a shared proxy address
  there, the per-IP limit becomes coarser, and the global 50-per-10-minutes limit is the
  backstop. Trade-off: someone hammering the login can lock *you* out for up to 10 minutes.
  The limit lives in memory, so a restart resets it. Use a long passcode.
- **CSP**: `default-src 'self'`, the inline script and style allowed only by their sha256
  hashes, no external resources, `frame-ancestors 'none'`. Plus `nosniff`, `no-referrer`,
  `X-Frame-Options: DENY` and HSTS on every response; API responses are `no-store`.
- **Secrets** stay on the server. They are never sent to the browser, returned in errors or
  logged; error text from Claude or GitHub is scrubbed of them.
- **GitHub token** is read-only and limited to one repository. Anyone who signs in can make
  Claude act (including merge), so treat the passcode like a password.
- **Rotation**: if the passcode, session secret, fire token or GitHub token leaks, replace it
  (regenerate the trigger token / GitHub token), update the env var on Render and redeploy.
  Rotate the GitHub token before it expires.
