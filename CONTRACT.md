# CONTRACT

Every subagent builds against this file. Do not change it; report anything you can't follow.

General rules: no frameworks, no npm dependencies, Node 18+, ES modules. Keep files small and
readable. Never commit secrets or `.env` files. Edit ONLY the files you own.

## Files and owners

| File | Owner |
| --- | --- |
| `index.html` | frontend subagent |
| `api/fire.js` | backend subagent |
| `server.js`, `package.json` | backend subagent |
| `README.md`, `test/smoke.mjs`, `test/stub-claude.mjs` | qa-docs subagent |

## API: `POST /api/fire`

Request JSON:

```json
{ "passcode": "string", "task": "string", "message": "string" }
```

Responses (all JSON, `Content-Type: application/json`):

| Status | Body | When |
| --- | --- | --- |
| 200 | `{"ok": true, "session_url": string \| null}` | Claude accepted the fire |
| 400 | `{"error": "..."}` | validation: `message` must be 1–4000 chars; `task` must be empty or 1–7 digits |
| 401 | `{"error": "Wrong passcode"}` | passcode does not match `CONSOLE_PASSCODE` |
| 405 | `{"error": "Use POST"}` | any method other than POST |
| 500 | `{"error": "Server not configured: set <VARS>"}` | one or more required env vars missing; `<VARS>` is the comma-separated list of missing names, e.g. `set CLAUDE_FIRE_URL, CLAUDE_FIRE_TOKEN` |
| 502 | `{"error": "<Claude's error message>"}` or `{"error": "Couldn't reach Claude: ..."}` | Claude returned non-2xx, or the request failed |

Order of checks: method (405) → env vars (500) → passcode (401) → validation (400) → call Claude.

`session_url` is the `claude_code_session_url` field from Claude's response, or `null` if absent.
For a non-2xx from Claude, use `error.message` from its JSON body if present, else
`Claude returned HTTP <status>`.

## Env vars

| Name | Used by | Meaning |
| --- | --- | --- |
| `CONSOLE_PASSCODE` | all | Passcode the page must send |
| `CLAUDE_FIRE_URL` | all | The scheduled task's API trigger URL |
| `CLAUDE_FIRE_TOKEN` | all | Bearer token for that trigger |
| `PORT` | Render only (`server.js`) | Listen port, default 3000 |

Secrets (`CONSOLE_PASSCODE`, `CLAUDE_FIRE_TOKEN`) are never logged and never appear in any response.

## Text sent to Claude

Exactly these lines, joined with `\n`:

```
Source: web console
Task: #<task> (or NEW)
Message:
<message>
```

`Task:` line is `Task: #123` when task is given, `Task: NEW` when task is empty.
`<message>` is the user's message as sent (trimmed of leading/trailing whitespace).

## Claude request

`POST CLAUDE_FIRE_URL` with headers:

```
Authorization: Bearer <CLAUDE_FIRE_TOKEN>
anthropic-beta: experimental-cc-routine-2026-04-01
anthropic-version: 2023-06-01
Content-Type: application/json
```

Body: `{"text": "<text>"}`. A successful response is JSON containing `claude_code_session_url`.
