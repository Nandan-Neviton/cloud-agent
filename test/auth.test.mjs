// Login, logout, sessions and the login rate limit (CONTRACT.md "Sessions and auth").
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startStub } from './stub-claude.mjs';
import { startGithubStub } from './stub-github.mjs';
import {
  startServer, stopAll, request, login, forgeCookie, show, goodEnv, leaks,
  PASSCODE, SESSION_SECRET, FIRE_TOKEN, GITHUB_TOKEN, FIRE_PATH,
} from './helpers.mjs';

let claude, github, srv;

before(async () => {
  claude = await startStub({ token: FIRE_TOKEN, path: FIRE_PATH });
  github = await startGithubStub({ token: GITHUB_TOKEN });
  srv = await startServer(goodEnv({ claude, github }));
});

after(async () => {
  stopAll();
  await claude?.close();
  await github?.close();
});

test('login with the right passcode → 200, expires_at and a 12 h secure session cookie', async () => {
  const before = Date.now();
  const r = await request(srv, 'POST', '/api/login', { body: { passcode: PASSCODE } });
  assert.equal(r.status, 200, show(r));
  assert.equal(r.json?.ok, true);
  const exp = Date.parse(r.json?.expires_at);
  assert.ok(exp > before + 11.9 * 3600e3 && exp < Date.now() + 12.1 * 3600e3, `expires_at ${r.json?.expires_at}`);
  assert.equal(r.headers.get('cache-control'), 'no-store');

  const cookie = r.headers.get('set-cookie') || '';
  assert.match(cookie, /^console_session=\d+\.[A-Za-z0-9_-]+(;|$)/, cookie);
  const attrs = cookie.split(';').map((s) => s.trim().toLowerCase());
  for (const a of ['httponly', 'secure', 'samesite=strict', 'path=/', 'max-age=43200']) {
    assert.ok(attrs.includes(a), `cookie missing ${a}: ${cookie}`);
  }
  assert.ok(!cookie.includes(PASSCODE) && !cookie.includes(SESSION_SECRET));
});

test('the session cookie format matches CONTRACT.md (v1.<expiresAtMs> HMAC)', async () => {
  const cookie = await login(srv);
  const [exp, sig] = cookie.split('=')[1].split('.');
  assert.equal(`console_session=${exp}.${sig}`, forgeCookie(Number(exp)));
});

test('a session cookie opens the API', async () => {
  const cookie = await login(srv);
  const r = await request(srv, 'GET', '/api/tasks', { cookie });
  assert.equal(r.status, 200, show(r));
});

test('wrong passcode → 401 "Wrong passcode", no cookie', async () => {
  const r = await request(srv, 'POST', '/api/login', { body: { passcode: 'nope' }, ip: '10.1.0.1' });
  assert.equal(r.status, 401, show(r));
  assert.equal(r.json?.error, 'Wrong passcode');
  assert.ok(!/console_session=\d/.test(r.headers.get('set-cookie') || ''));
});

test('empty passcode / missing passcode / non-object body → 400 "Enter the passcode"', async () => {
  for (const body of [{ passcode: '' }, {}, '[1,2]', '{nope', '']) {
    const r = await request(srv, 'POST', '/api/login', {
      body, ip: '10.1.0.2', headers: { 'Content-Type': 'application/json' },
    });
    assert.equal(r.status, 400, `${JSON.stringify(body)}: ${show(r)}`);
    assert.equal(r.json?.error, 'Enter the passcode');
  }
});

test('login without JSON content type → 415', async () => {
  const r = await request(srv, 'POST', '/api/login', {
    body: JSON.stringify({ passcode: PASSCODE }), headers: { 'Content-Type': 'text/plain' }, ip: '10.1.0.3',
  });
  assert.equal(r.status, 415, show(r));
  assert.equal(r.json?.error, 'Use Content-Type: application/json');
});

test('GET /api/login → 405 Use POST', async () => {
  const r = await request(srv, 'GET', '/api/login');
  assert.equal(r.status, 405, show(r));
  assert.equal(r.json?.error, 'Use POST');
  assert.equal(r.headers.get('allow'), 'POST');
});

test('tampered, expired, wrongly signed or malformed cookies → 401 "Not signed in"', async () => {
  const good = await login(srv);
  const lastChar = good.at(-1) === 'A' ? 'B' : 'A';
  const future = Date.now() + 3600e3;
  const cookies = {
    tampered: good.slice(0, -1) + lastChar,
    'longer expiry, old signature': good.replace(/=(\d+)\./, (_, e) => `=${Number(e) + 1000}.`),
    expired: forgeCookie(Date.now() - 1000),
    'other secret': forgeCookie(future, 'some-other-secret-that-is-long-enough'),
    'no signature': `console_session=${future}`,
    'empty': 'console_session=',
    garbage: 'console_session=%%%',
  };
  for (const [name, cookie] of Object.entries(cookies)) {
    const r = await request(srv, 'GET', '/api/tasks', { cookie });
    assert.equal(r.status, 401, `${name}: ${show(r)}`);
    assert.equal(r.json?.error, 'Not signed in', name);
  }
  const ok = await request(srv, 'GET', '/api/tasks', { cookie: forgeCookie(future) });
  assert.equal(ok.status, 200, `valid forged cookie: ${show(ok)}`);
});

test('every protected route → 401 without a session, and nothing reaches the stubs', async () => {
  const claudeBefore = claude.requests.length;
  const githubBefore = github.requests.length;
  const routes = [
    ['POST', '/api/fire', { task: '42', message: 'Status' }],
    ['GET', '/api/tasks'],
    ['GET', '/api/tasks/1'],
    ['GET', '/api/tasks/42'],
    ['GET', '/api/tasks/abc'],
  ];
  for (const [method, path, body] of routes) {
    const r = await request(srv, method, path, { body });
    assert.equal(r.status, 401, `${method} ${path}: ${show(r)}`);
    assert.equal(r.json?.error, 'Not signed in', `${method} ${path}`);
  }
  assert.equal(claude.requests.length, claudeBefore, 'Claude was called without a session');
  assert.equal(github.requests.length, githubBefore, 'GitHub was called without a session');
});

test('logout → 200 and clears the cookie (Max-Age=0, same attributes); non-JSON → 415; GET → 405', async () => {
  const plain = await request(srv, 'POST', '/api/logout');
  assert.equal(plain.status, 415, `logout without JSON content type: ${show(plain)}`);
  const r = await request(srv, 'POST', '/api/logout', { body: {} });
  assert.equal(r.status, 200, show(r));
  assert.equal(r.json?.ok, true);
  const cookie = r.headers.get('set-cookie') || '';
  assert.match(cookie, /^console_session=;/, cookie);
  const attrs = cookie.split(';').map((s) => s.trim().toLowerCase());
  for (const a of ['httponly', 'secure', 'samesite=strict', 'path=/', 'max-age=0']) {
    assert.ok(attrs.includes(a), `logout cookie missing ${a}: ${cookie}`);
  }
  const g = await request(srv, 'GET', '/api/logout');
  assert.equal(g.status, 405, show(g));
});

test('rate limit: 5 failures per IP → 429 with Retry-After, even for the right passcode; other IPs unaffected', async () => {
  const fresh = await startServer(goodEnv({ claude, github }));
  const ip = '203.0.113.9';
  for (let i = 1; i <= 5; i++) {
    const r = await request(fresh, 'POST', '/api/login', { body: { passcode: `wrong-${i}` }, ip });
    assert.equal(r.status, 401, `attempt ${i}: ${show(r)}`);
  }
  for (const passcode of ['wrong-6', PASSCODE]) {
    const r = await request(fresh, 'POST', '/api/login', { body: { passcode }, ip });
    assert.equal(r.status, 429, `${passcode === PASSCODE ? 'right' : 'wrong'} passcode after 5 failures: ${show(r)}`);
    assert.match(r.json?.error || '', /^Too many attempts\. Try again in \d+ min\.$/);
    const retry = Number(r.headers.get('retry-after'));
    assert.ok(Number.isInteger(retry) && retry > 0 && retry <= 600, `Retry-After ${r.headers.get('retry-after')}`);
    assert.ok(!/console_session=\d/.test(r.headers.get('set-cookie') || ''));
  }
  const other = await request(fresh, 'POST', '/api/login', { body: { passcode: PASSCODE }, ip: '203.0.113.10' });
  assert.equal(other.status, 200, `another IP: ${show(other)}`);
});

test('rate limit: a client-supplied X-Forwarded-For entry cannot dodge the per-IP limit', async () => {
  const fresh = await startServer(goodEnv({ claude, github }));
  const proxyAdded = '192.0.2.44'; // the platform proxy appends the real client IP last
  for (let i = 1; i <= 5; i++) {
    await request(fresh, 'POST', '/api/login', { body: { passcode: 'x' }, ip: `10.0.0.${i}, ${proxyAdded}` });
  }
  const r = await request(fresh, 'POST', '/api/login', { body: { passcode: PASSCODE }, ip: `10.9.9.9, ${proxyAdded}` });
  assert.equal(r.status, 429, show(r));
});

test('rate limit: a success clears the IP\'s failures', async () => {
  const fresh = await startServer(goodEnv({ claude, github }));
  const ip = '198.51.100.7';
  for (let i = 0; i < 4; i++) await request(fresh, 'POST', '/api/login', { body: { passcode: 'x' }, ip });
  await login(fresh, PASSCODE, ip);
  for (let i = 0; i < 4; i++) {
    const r = await request(fresh, 'POST', '/api/login', { body: { passcode: 'x' }, ip });
    assert.equal(r.status, 401, `failure ${i + 1} after a success: ${show(r)}`);
  }
});

test('missing CONSOLE_SESSION_SECRET → login and protected routes say "Server not configured"', async () => {
  const bare = await startServer({ CONSOLE_PASSCODE: PASSCODE });
  let r = await request(bare, 'POST', '/api/login', { body: { passcode: PASSCODE } });
  assert.equal(r.status, 500, show(r));
  assert.equal(r.json?.error, 'Server not configured: set CONSOLE_SESSION_SECRET');
  r = await request(bare, 'GET', '/api/tasks', { cookie: forgeCookie(Date.now() + 3600e3) });
  assert.equal(r.status, 500, show(r));
  assert.match(r.json?.error || '', /^Server not configured: set .*CONSOLE_SESSION_SECRET/);
  const none = await startServer({});
  r = await request(none, 'POST', '/api/login', { body: { passcode: PASSCODE } });
  assert.equal(r.json?.error, 'Server not configured: set CONSOLE_PASSCODE, CONSOLE_SESSION_SECRET', show(r));
});

test('no secret appears in any response or server output', () => {
  assert.deepEqual(leaks(), []);
});
