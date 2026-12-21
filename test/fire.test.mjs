// POST /api/fire with a session (CONTRACT.md "POST /api/fire").
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startStub, SESSION_URL } from './stub-claude.mjs';
import {
  startServer, stopAll, request, login, forgeCookie, show, goodEnv, leaks, freePort,
  PASSCODE, SESSION_SECRET, FIRE_TOKEN, FIRE_PATH, callHandler,
} from './helpers.mjs';

let claude, srv, cookie;
const fire = (s, body, opts = {}) => request(s, 'POST', '/api/fire', { body, cookie, ...opts });

before(async () => {
  claude = await startStub({ token: FIRE_TOKEN, path: FIRE_PATH });
  srv = await startServer(goodEnv({ claude }));
  cookie = await login(srv);
});

after(async () => {
  stopAll();
  await claude?.close();
});

test('GET /api/fire → 405 Use POST', async () => {
  const r = await request(srv, 'GET', '/api/fire', { cookie });
  assert.equal(r.status, 405, show(r));
  assert.equal(r.json?.error, 'Use POST');
});

test('invalid requests → 400/415 and never reach Claude', async () => {
  const before = claude.requests.length;
  const cases = [
    [{ task: '', message: '' }, 400, 'empty message'],
    [{ task: '', message: '   ' }, 400, 'blank message'],
    [{ task: '', message: 'x'.repeat(4001) }, 400, '4001 chars'],
    [{ task: 'abc', message: 'hi' }, 400, 'task abc'],
    [{ task: '12345678', message: 'hi' }, 400, 'task with 8 digits'],
    [{ task: '-1', message: 'hi' }, 400, 'negative task'],
    ['{nope', 400, 'invalid JSON'],
    ['[1]', 400, 'JSON array'],
    [{ task: ['40'], message: 'hi' }, 400, 'task as array'],
    [{ task: '40', message: { a: 1 } }, 400, 'message as object'],
  ];
  for (const [body, status, name] of cases) {
    const r = await fire(srv, body, { headers: { 'Content-Type': 'application/json' } });
    assert.equal(r.status, status, `${name}: ${show(r)}`);
    assert.equal(typeof r.json?.error, 'string', name);
  }
  const r = await fire(srv, JSON.stringify({ task: '', message: 'hi' }), { headers: { 'Content-Type': 'text/plain' } });
  assert.equal(r.status, 415, show(r));
  assert.equal(r.json?.error, 'Use Content-Type: application/json');
  assert.equal(claude.requests.length, before, 'Claude was called for an invalid request');
});

test('4000-char message is accepted', async () => {
  const r = await fire(srv, { task: '', message: 'y'.repeat(4000) });
  assert.equal(r.status, 200, show(r));
});

test('task 42 → exact text, headers and token sent to Claude, session_url returned', async () => {
  const r = await fire(srv, { task: '42', message: 'Raise PR' });
  assert.equal(r.status, 200, show(r));
  assert.deepEqual(r.json, { ok: true, session_url: SESSION_URL });
  const sent = claude.requests.at(-1);
  assert.equal(sent.body?.text, 'Source: web console\nTask: #42\nMessage:\nRaise PR');
  assert.equal(sent.path, FIRE_PATH);
  assert.equal(sent.headers.authorization, `Bearer ${FIRE_TOKEN}`);
  assert.equal(sent.headers['anthropic-beta'], 'experimental-cc-routine-2026-04-01');
  assert.equal(sent.headers['anthropic-version'], '2023-06-01');
  assert.deepEqual(Object.keys(sent.body), ['text']);
});

test('empty task → "Task: NEW", message trimmed, multi-line kept', async () => {
  let r = await fire(srv, { task: '', message: '  Status  ' });
  assert.equal(r.status, 200, show(r));
  assert.equal(claude.requests.at(-1).body?.text, 'Source: web console\nTask: NEW\nMessage:\nStatus');
  r = await fire(srv, { task: '7', message: 'APPROVE\nship it' });
  assert.equal(r.status, 200, show(r));
  assert.equal(claude.requests.at(-1).body?.text, 'Source: web console\nTask: #7\nMessage:\nAPPROVE\nship it');
  r = await fire(srv, { message: 'no task field' });
  assert.equal(r.status, 200, show(r));
  assert.equal(claude.requests.at(-1).body?.text, 'Source: web console\nTask: NEW\nMessage:\nno task field');
});

test('a passcode in the body is no longer enough (session required)', async () => {
  const r = await request(srv, 'POST', '/api/fire', { body: { passcode: PASSCODE, task: '', message: 'hi' } });
  assert.equal(r.status, 401, show(r));
});

test('body over 20 KB → 413 "Body too large" before any handler (even without a session)', async () => {
  for (const c of [cookie, undefined]) {
    const r = await fire(srv, JSON.stringify({ message: 'x'.repeat(21 * 1024) }), {
      cookie: c, headers: { 'Content-Type': 'application/json' },
    });
    assert.equal(r.status, 413, show(r));
    assert.equal(r.json?.error, 'Body too large');
  }
});

test('Claude responses map to 200/502 as in v1, with secrets redacted', async () => {
  const cases = [
    ['nourl', 200, (j) => j.ok === true && j.session_url === null],
    ['text500', 502, (j) => j.error === 'Claude returned HTTP 500'],
    ['echo', 502, (j) => j.error === 'bad token [redacted]'],
    ['fail', 502, (j) => j.error === 'stub failure'],
  ];
  try {
    for (const [mode, status, ok] of cases) {
      claude.setMode(mode);
      const r = await fire(srv, { task: '42', message: 'Merge' });
      assert.equal(r.status, status, `${mode}: ${show(r)}`);
      assert.ok(ok(r.json || {}), `${mode}: ${show(r)}`);
    }
  } finally {
    claude.setMode('ok');
  }
});

test('missing env → 500 "Server not configured" (checked before the session)', async () => {
  const noToken = await startServer({ ...goodEnv({ claude }), CLAUDE_FIRE_TOKEN: '' });
  let r = await fire(noToken, { task: '', message: 'hi' }, { cookie: undefined });
  assert.equal(r.status, 500, show(r));
  assert.equal(r.json?.error, 'Server not configured: set CLAUDE_FIRE_TOKEN');

  const bare = await startServer({ CONSOLE_PASSCODE: PASSCODE, CONSOLE_SESSION_SECRET: SESSION_SECRET });
  r = await fire(bare, { task: '', message: 'hi' }, { cookie: forgeCookie(Date.now() + 3600e3) });
  assert.equal(r.json?.error, 'Server not configured: set CLAUDE_FIRE_URL, CLAUDE_FIRE_TOKEN', show(r));
  r = await request(bare, 'GET', '/api/fire');
  assert.equal(r.status, 405, `method checked first: ${show(r)}`);
});

test('malformed CLAUDE_FIRE_URL → 502 without echoing the URL', async () => {
  const bad = await startServer({ ...goodEnv({ claude }), CLAUDE_FIRE_URL: 'not-a-url-trig_TESTSECRETPATH' });
  const c = await login(bad);
  const r = await fire(bad, { task: '', message: 'hi' }, { cookie: c });
  assert.equal(r.status, 502, show(r));
  assert.equal(r.json?.error, "Couldn't reach Claude: invalid CLAUDE_FIRE_URL");
});

test('unreachable Claude → 502 "Couldn\'t reach Claude: …"', async () => {
  const url = `http://127.0.0.1:${await freePort()}${FIRE_PATH}`;
  const down = await startServer({ ...goodEnv({ claude }), CLAUDE_FIRE_URL: url });
  const c = await login(down);
  const r = await fire(down, { task: '', message: 'hi' }, { cookie: c });
  assert.equal(r.status, 502, show(r));
  assert.match(r.json?.error || '', /^Couldn't reach Claude: /);
  assert.ok(!r.text.includes('127.0.0.1'), 'error echoes the URL');
});

test('Vercel path: api/fire.js handles string and Buffer bodies on plain req/res', async () => {
  const { default: handler } = await import('../api/fire.js');
  const saved = { ...process.env };
  Object.assign(process.env, goodEnv({ claude }));
  try {
    for (const [label, body] of [
      ['string', JSON.stringify({ task: 'abc', message: 'hi' })],
      ['Buffer', Buffer.from('{"task":"abc","message":"hi"}')],
      ['object', { task: 'abc', message: 'hi' }],
    ]) {
      const out = await callHandler(handler, {
        method: 'POST', body,
        headers: { 'content-type': 'application/json', cookie: forgeCookie(Date.now() + 3600e3) },
      });
      assert.equal(out.status, 400, `${label}: ${JSON.stringify(out)}`);
      assert.equal(typeof out.json?.error, 'string');
    }
  } finally {
    process.env = saved;
  }
});

test('no secret (passcode, session secret, fire token, fire URL path) in any response or output', () => {
  assert.deepEqual(leaks([claude.url]), []);
});
