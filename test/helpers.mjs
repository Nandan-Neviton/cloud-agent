// Shared test helpers: start server.js as a child process against the stubs, make requests,
// sign in, and collect every response so tests can check no secret ever leaks.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import net from 'node:net';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const ROOT = fileURLToPath(new URL('..', import.meta.url));
export const readRoot = (file) => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');

// Fake secrets: long and distinctive so a leak is easy to spot.
export const PASSCODE = 'pass-TEST-4567-correct-horse';
export const SESSION_SECRET = 'sess-TEST-secret-0123456789abcdef0123456789';
export const FIRE_TOKEN = 'tok_TEST_fire_secret_123456';
export const GITHUB_TOKEN = 'ghp_TEST_github_token_987654';
export const FIRE_PATH = '/v1/claude_code/routines/trig_TESTSECRETPATH/fire';
export const SECRETS = [PASSCODE, SESSION_SECRET, FIRE_TOKEN, GITHUB_TOKEN, 'trig_TESTSECRETPATH'];

const ENV_NAMES = ['CONSOLE_PASSCODE', 'CONSOLE_SESSION_SECRET', 'CLAUDE_FIRE_URL', 'CLAUDE_FIRE_TOKEN',
  'GITHUB_TOKEN', 'GITHUB_REPO', 'GITHUB_API_URL'];

const children = [];
export const seen = { bodies: [], headers: [], outputs: [] };

export function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

// The full env for a server wired to the stubs.
export function goodEnv({ claude, github } = {}) {
  const env = { CONSOLE_PASSCODE: PASSCODE, CONSOLE_SESSION_SECRET: SESSION_SECRET };
  if (claude) Object.assign(env, { CLAUDE_FIRE_URL: claude.url, CLAUDE_FIRE_TOKEN: FIRE_TOKEN });
  if (github) Object.assign(env, { GITHUB_TOKEN, GITHUB_REPO: 'acme/widgets', GITHUB_API_URL: github.url });
  return env;
}

// Start server.js with only the env vars we choose (any real ones are stripped).
export async function startServer(vars) {
  const port = await freePort();
  const env = { ...process.env };
  for (const k of ENV_NAMES) delete env[k];
  Object.assign(env, vars, { PORT: String(port) });
  const child = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const srv = { base: `http://127.0.0.1:${port}`, child, output: '' };
  seen.outputs.push(srv);
  child.stdout.on('data', (d) => (srv.output += d));
  child.stderr.on('data', (d) => (srv.output += d));
  children.push(child);

  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`server.js exited early:\n${srv.output}`);
    try { await fetch(srv.base + '/'); return srv; } catch { await new Promise((r) => setTimeout(r, 100)); }
  }
  throw new Error(`server.js did not start within 10s:\n${srv.output}`);
}

export function stopAll() {
  for (const c of children) if (c.exitCode === null) c.kill();
}

// Make a request. `body` objects are sent as JSON; strings are sent as-is.
export async function request(srv, method, path, { body, cookie, headers = {}, ip } = {}) {
  const opts = { method, headers: { ...headers }, redirect: 'manual' };
  if (cookie) opts.headers.Cookie = cookie;
  if (ip) opts.headers['X-Forwarded-For'] = ip;
  if (body !== undefined) {
    if (typeof body === 'string' || Buffer.isBuffer(body)) opts.body = body;
    else {
      opts.body = JSON.stringify(body);
      if (!Object.keys(opts.headers).some((h) => h.toLowerCase() === 'content-type')) opts.headers['Content-Type'] = 'application/json';
    }
  }
  const res = await fetch(srv.base + path, opts);
  const text = await res.text();
  seen.bodies.push(text);
  const hdrs = Object.fromEntries(res.headers);
  seen.headers.push(JSON.stringify(hdrs) + JSON.stringify(res.headers.getSetCookie?.() || []));
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, headers: res.headers, text, json, path };
}

export const show = (r) => `got ${r.status} ${r.text.slice(0, 300)}`;

// Sign in and return the "console_session=..." cookie pair.
export async function login(srv, passcode = PASSCODE, ip) {
  const r = await request(srv, 'POST', '/api/login', { body: { passcode }, ip });
  const set = r.headers.get('set-cookie') || '';
  const m = /console_session=([^;]*)/.exec(set);
  if (r.status !== 200 || !m) throw new Error(`login failed: ${show(r)} set-cookie=${set}`);
  return `console_session=${m[1]}`;
}

// A cookie built per CONTRACT.md (to test expiry/tampering without waiting 12 h).
export function forgeCookie(expiresAtMs, secret = SESSION_SECRET) {
  const sig = crypto.createHmac('sha256', secret).update(`v1.${expiresAtMs}`).digest('base64url');
  return `console_session=${expiresAtMs}.${sig}`;
}

// Every secret absent from every response body, header and server output seen so far.
export function leaks(extra = []) {
  const found = [];
  const haystacks = [
    ...seen.bodies.map((b) => ['body', b]),
    ...seen.headers.map((h) => ['headers', h]),
    ...seen.outputs.map((s) => ['server output', s.output]),
  ];
  for (const secret of [...SECRETS, ...extra]) {
    for (const [where, text] of haystacks) {
      if (text.includes(secret)) { found.push(`${secret.slice(0, 8)}… in ${where}: ${text.slice(0, 200)}`); break; }
    }
  }
  return found;
}

export const sha256b64 = (text) => crypto.createHash('sha256').update(text, 'utf8').digest('base64');

// Call a handler with a minimal node-like res and collect what it sent.
export async function callHandler(handler, req) {
  const out = { headers: {} };
  const res = {
    statusCode: 200,
    headersSent: false,
    setHeader(k, v) { out.headers[k.toLowerCase()] = v; },
    getHeader(k) { return out.headers[k.toLowerCase()]; },
    status(c) { this.statusCode = c; return this; },
    json(o) { out.json = o; this.headersSent = true; out.status = this.statusCode; return this; },
    end(s) { this.headersSent = true; out.status = this.statusCode; if (s) { try { out.json = JSON.parse(s); } catch { out.text = String(s); } } },
  };
  await handler({ socket: { remoteAddress: '127.0.0.1' }, query: {}, ...req }, res);
  return out;
}
