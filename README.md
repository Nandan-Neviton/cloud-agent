# cloud-agent console

A tiny phone-friendly page that starts a **Claude Code cloud scheduled task** through its API
trigger. You type a passcode, an optional GitHub issue number and a message; the server checks
the passcode and fires the task with your message. No frameworks, no npm dependencies, Node 18+.

## Files

| File | What it does |
| --- | --- |
| `index.html` | The page (inline CSS/JS, light and dark mode, `noindex`) |
| `api/fire.js` | `POST /api/fire` handler — a Vercel function, also used by `server.js` |
| `server.js` | Plain `node:http` server for Render / local runs |
| `test/smoke.mjs` | End-to-end smoke test (`npm test`) |
| `test/stub-claude.mjs` | Local fake of Claude's fire endpoint used by the tests |
| `CONTRACT.md` | The API contract everything is built against |
| `vercel.json`, `.vercelignore` | Security headers on Vercel; keeps `server.js`, tests and docs out of the deployment |

## Environment variables

| Name | Required | Meaning |
| --- | --- | --- |
| `CONSOLE_PASSCODE` | yes | Passcode the page must send |
| `CLAUDE_FIRE_URL` | yes | The scheduled task's API trigger URL |
| `CLAUDE_FIRE_TOKEN` | yes | Bearer token for that trigger |
| `PORT` | no | Listen port for `server.js` (Render sets it; default 3000) |

If any required variable is missing, `/api/fire` answers `500 Server not configured: set …`.

## Deploy on Vercel (preferred)

1. In Vercel, **Add New → Project** and import this repository.
2. Framework preset: **Other**. Leave build and output settings empty.
3. Under **Environment Variables**, set `CONSOLE_PASSCODE`, `CLAUDE_FIRE_URL`, `CLAUDE_FIRE_TOKEN`.
4. Deploy. If you add or change variables later, **redeploy** so they take effect.

Vercel serves `index.html` as the page and `api/fire.js` as the function. The call to Claude
times out after 9 s, so it fits even a 10 s function limit.

## Deploy on Render

1. **New → Web Service**, connect this repository.
2. Runtime: **Node**. Build command: `npm install` (there is nothing to install, but Render asks for one).
3. Start command: `npm start`.
4. Set `CONSOLE_PASSCODE`, `CLAUDE_FIRE_URL`, `CLAUDE_FIRE_TOKEN`. `PORT` is provided by Render.

On the free tier the service sleeps after inactivity, so the first request after a while can
take about a minute.

## Run locally

```sh
CONSOLE_PASSCODE=... CLAUDE_FIRE_URL=... CLAUDE_FIRE_TOKEN=... npm start
# open http://localhost:3000
```

## Tests

```sh
npm test
```

This starts a stub Claude endpoint and `server.js` with fake secrets, then checks every status
code in `CONTRACT.md` (200, 400, 401, 405, 500, 502), the exact text sent to Claude, and that no
response or log line contains the token or passcode. No network access needed.

## Security notes

- Use a long random passcode, e.g. `openssl rand -base64 24`. There is **no rate limiting or
  lockout**, so the passcode's length is the only protection against guessing.
- Anyone with the URL **and** the passcode can start Claude work in your repo. Treat the
  passcode like a password.
- `CLAUDE_FIRE_TOKEN` stays server-side only; it is never sent to the browser or logged.
- If the passcode or token leaks, rotate it (change the env var / regenerate the trigger token)
  and redeploy.
- The page is marked `noindex`, but its URL is not a secret. It refuses to be framed
  (`X-Frame-Options: DENY`) on both Vercel and Render.
