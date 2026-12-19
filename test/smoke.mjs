// Smoke test: runs server.js against the stub Claude endpoint and checks CONTRACT.md behaviour.
// Run with `npm test` (or `node test/smoke.mjs`). Exits non-zero on any failure.
import { spawn } from 'node:child_process';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { startStub, SESSION_URL } from './stub-claude.mjs';
import handler from '../api/fire.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const TOKEN = 'tok_SMOKE_secret_123';
const PASSCODE = 'pass-SMOKE-456';

const children = [];
const bodies = []; // every response body, checked for leaked secrets at the end
let failures = 0;

function check(name, ok, detail = '') {
  if (ok) console.log(`✓ ${name}`);
  else { failures++; console.log(`✗ ${name}${detail ? `\n    ${detail}` : ''}`); }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

// Start server.js with only the env vars we choose (the real ones are stripped).
async function startServer(vars) {
  const port = await freePort();
  const env = { ...process.env };
  for (const k of ['CONSOLE_PASSCODE', 'CLAUDE_FIRE_URL', 'CLAUDE_FIRE_TOKEN']) delete env[k];
  Object.assign(env, vars, { PORT: String(port) });
  const child = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const srv = { base: `http://127.0.0.1:${port}`, child, output: '' };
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

async function request(srv, method, path, payload) {
  const opts = { method, headers: {} };
  if (payload !== undefined) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(payload);
  }
  const res = await fetch(srv.base + path, opts);
  const text = await res.text();
  bodies.push(text);
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, type: res.headers.get('content-type') || '', text, json };
}

const fire = (srv, body) => request(srv, 'POST', '/api/fire', body);
const show = (r) => `got ${r.status} ${r.text.slice(0, 200)}`;

let stub;
try {
  stub = await startStub({ token: TOKEN });
  const good = { CONSOLE_PASSCODE: PASSCODE, CLAUDE_FIRE_URL: stub.url, CLAUDE_FIRE_TOKEN: TOKEN };
  const srv = await startServer(good);

  let r = await request(srv, 'GET', '/');
  check('GET / → 200 html', r.status === 200 && /html/i.test(r.type) && /<html/i.test(r.text), `got ${r.status} ${r.type}`);

  r = await request(srv, 'GET', '/api/fire');
  check('GET /api/fire → 405 Use POST', r.status === 405 && r.json?.error === 'Use POST', show(r));

  r = await fire(srv, { passcode: 'nope', task: '', message: 'hi' });
  check('wrong passcode → 401', r.status === 401 && r.json?.error === 'Wrong passcode', show(r));

  r = await fire(srv, { passcode: PASSCODE, task: '', message: '' });
  check('empty message → 400', r.status === 400 && typeof r.json?.error === 'string', show(r));

  r = await fire(srv, { passcode: PASSCODE, task: '', message: 'x'.repeat(4001) });
  check('4001-char message → 400', r.status === 400 && typeof r.json?.error === 'string', show(r));

  r = await fire(srv, { passcode: PASSCODE, task: 'abc', message: 'hi' });
  check('task "abc" → 400', r.status === 400 && typeof r.json?.error === 'string', show(r));

  r = await fire(srv, { passcode: PASSCODE, task: '12345678', message: 'hi' });
  check('task with 8 digits → 400', r.status === 400 && typeof r.json?.error === 'string', show(r));

  const before = stub.requests.length;
  check('rejected requests never reached Claude', before === 0, `stub saw ${before} request(s)`);

  stub.requests.length = 0;
  r = await fire(srv, { passcode: PASSCODE, task: '42', message: 'Raise PR' });
  check('valid request → 200 with session_url',
    r.status === 200 && r.json?.ok === true && r.json?.session_url === SESSION_URL, show(r));
  const sent = stub.requests.at(-1)?.body?.text;
  check('text sent for task 42', sent === 'Source: web console\nTask: #42\nMessage:\nRaise PR', `sent ${JSON.stringify(sent)}`);

  r = await fire(srv, { passcode: PASSCODE, task: '', message: '  Status  ' });
  const sentNew = stub.requests.at(-1)?.body?.text;
  check('empty task → 200 and "Task: NEW" (message trimmed)',
    r.status === 200 && sentNew === 'Source: web console\nTask: NEW\nMessage:\nStatus', `${show(r)}; sent ${JSON.stringify(sentNew)}`);

  r = await fetch(srv.base + '/api/fire', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{nope' })
    .then(async (x) => ({ status: x.status, text: await x.text() }));
  bodies.push(r.text);
  check('invalid JSON → 401 (passcode checked before validation)', r.status === 401, show(r));

  r = await fire(srv, { passcode: 'nope', task: 'abc', message: '' });
  check('wrong passcode + invalid fields → 401', r.status === 401, show(r));

  r = await fetch(srv.base + '/api/fire', { method: 'POST', body: 'x'.repeat(21 * 1024) })
    .then(async (x) => ({ status: x.status, text: await x.text() }));
  check('body over 20 KB → 413', r.status === 413, show(r));

  stub.setMode('nourl');
  r = await fire(srv, { passcode: PASSCODE, task: '', message: 'hi' });
  check('no claude_code_session_url → session_url null', r.status === 200 && r.json?.ok === true && r.json?.session_url === null, show(r));

  stub.setMode('text500');
  r = await fire(srv, { passcode: PASSCODE, task: '', message: 'hi' });
  check('non-JSON 500 → 502 "Claude returned HTTP 500"', r.status === 502 && r.json?.error === 'Claude returned HTTP 500', show(r));

  stub.setMode('echo');
  r = await fire(srv, { passcode: PASSCODE, task: '', message: 'hi' });
  check('token in Claude error is redacted', r.status === 502 && r.json?.error === 'bad token [redacted]', show(r));

  stub.setMode('fail');
  r = await fire(srv, { passcode: PASSCODE, task: '42', message: 'Merge' });
  check('Claude returns 500 → 502 with its message', r.status === 502 && r.json?.error === 'stub failure', show(r));
  stub.setMode('ok');

  const noToken = await startServer({ CONSOLE_PASSCODE: PASSCODE, CLAUDE_FIRE_URL: stub.url });
  r = await fire(noToken, { passcode: PASSCODE, task: '', message: 'hi' });
  check('missing CLAUDE_FIRE_TOKEN → 500 Server not configured',
    r.status === 500 && r.json?.error?.startsWith('Server not configured: set') && r.json.error.includes('CLAUDE_FIRE_TOKEN'), show(r));

  const bare = await startServer({ CONSOLE_PASSCODE: PASSCODE });
  r = await fire(bare, { passcode: PASSCODE, task: '', message: 'hi' });
  check('two vars missing → exact message',
    r.status === 500 && r.json?.error === 'Server not configured: set CLAUDE_FIRE_URL, CLAUDE_FIRE_TOKEN', show(r));
  r = await request(bare, 'GET', '/api/fire');
  check('GET with missing vars → 405 (method checked first)', r.status === 405, show(r));

  const badUrl = await startServer({ ...good, CLAUDE_FIRE_URL: 'not-a-url-SMOKE' });
  r = await fire(badUrl, { passcode: PASSCODE, task: '', message: 'hi' });
  check('malformed CLAUDE_FIRE_URL → 502 without echoing the URL',
    r.status === 502 && r.json?.error === "Couldn't reach Claude: invalid CLAUDE_FIRE_URL", show(r));

  // Vercel path: call the handler directly with string and Buffer bodies and a mock res.
  for (const [label, body] of [['string', JSON.stringify({ passcode: 'nope', message: 'hi' })], ['Buffer', Buffer.from('{"passcode":"nope"}')]]) {
    const out = {};
    const res = { setHeader() {}, status(c) { out.status = c; return res; }, json(o) { out.body = o; return res; } };
    const saved = { ...process.env };
    Object.assign(process.env, good);
    await handler({ method: 'POST', body }, res);
    process.env = saved;
    check(`handler with ${label} body → 401`, out.status === 401 && out.body?.error === 'Wrong passcode', JSON.stringify(out));
  }

  const unreachable = await startServer({ ...good, CLAUDE_FIRE_URL: `http://127.0.0.1:${await freePort()}/fire` });
  r = await fire(unreachable, { passcode: PASSCODE, task: '', message: 'hi' });
  check('unreachable Claude → 502 "Couldn\'t reach Claude: ..."',
    r.status === 502 && r.json?.error?.startsWith("Couldn't reach Claude:"), show(r));

  const leaked = bodies.filter((b) => b.includes(TOKEN) || b.includes(PASSCODE));
  check(`no response body contains token or passcode (${bodies.length} checked)`, leaked.length === 0, leaked[0]?.slice(0, 200));

  const logs = [srv, noToken, bare, badUrl, unreachable].map((s) => s.output).join('');
  check('server output never contains token or passcode', !logs.includes(TOKEN) && !logs.includes(PASSCODE));
} catch (err) {
  failures++;
  console.log(`✗ smoke test crashed: ${err.message}`);
} finally {
  for (const c of children) if (c.exitCode === null) c.kill();
  if (stub) await stub.close();
}

console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
process.exit(failures ? 1 : 0);
