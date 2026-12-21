// server.js routing, security headers, CSP and deployment files (CONTRACT.md "Page, headers, CSP").
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startStub } from './stub-claude.mjs';
import { startGithubStub } from './stub-github.mjs';
import { vercelJsonText } from '../scripts/csp.mjs';
import {
  startServer, stopAll, request, login, show, goodEnv, leaks, readRoot, sha256b64,
  FIRE_TOKEN, FIRE_PATH, GITHUB_TOKEN, SECRETS,
} from './helpers.mjs';

let claude, github, srv, cookie;
const html = readRoot('index.html');

before(async () => {
  claude = await startStub({ token: FIRE_TOKEN, path: FIRE_PATH });
  github = await startGithubStub({ token: GITHUB_TOKEN });
  srv = await startServer(goodEnv({ claude, github }));
  cookie = await login(srv);
});

after(async () => {
  stopAll();
  await claude?.close();
  await github?.close();
});

// Independent of scripts/csp.mjs: the text of every <tag>…</tag> in index.html.
const blocks = (tag) => [...html.matchAll(new RegExp(`<${tag}\\b([^>]*)>([\\s\\S]*?)</${tag}>`, 'gi'))];

test('GET / and /index.html → the page, no-cache', async () => {
  for (const path of ['/', '/index.html']) {
    const r = await request(srv, 'GET', path);
    assert.equal(r.status, 200, `${path}: ${show(r)}`);
    assert.match(r.headers.get('content-type') || '', /^text\/html/);
    assert.equal(r.headers.get('cache-control'), 'no-cache');
    assert.equal(r.text, html, 'serves index.html byte for byte');
  }
  const head = await fetch(srv.base + '/', { method: 'HEAD' });
  assert.equal(head.status, 200);
  const post = await request(srv, 'POST', '/', { body: {} });
  assert.equal(post.status, 405, show(post));
});

test('unknown paths → 404 JSON', async () => {
  for (const path of ['/nope', '/api', '/api/', '/api/unknown', '/index.htm', '/server.js', '/package.json',
    '/lib/auth.js', '/api/fire.js', '/.env', '/CONTRACT.md', '/api/login/', '/api/tasks/1/2']) {
    const r = await request(srv, 'GET', path);
    assert.equal(r.status, 404, `${path}: ${show(r)}`);
    assert.equal(r.json?.error, 'Not found', path);
    assert.match(r.headers.get('content-type') || '', /^application\/json/);
  }
});

const EXPECTED_HEADERS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
  'strict-transport-security': 'max-age=31536000',
};

test('security headers on every kind of response (page, API ok/error, 404, 413)', async () => {
  const responses = [
    await request(srv, 'GET', '/'),
    await request(srv, 'GET', '/api/tasks', { cookie }),
    await request(srv, 'GET', '/api/tasks'),
    await request(srv, 'GET', '/api/tasks/abc', { cookie }),
    await request(srv, 'GET', '/missing'),
    await request(srv, 'POST', '/api/logout'),
    await request(srv, 'POST', '/api/fire', { body: 'x'.repeat(25 * 1024), headers: { 'Content-Type': 'application/json' } }),
  ];
  for (const r of responses) {
    for (const [k, v] of Object.entries(EXPECTED_HEADERS)) assert.equal(r.headers.get(k), v, `${r.path} ${r.status}: ${k}`);
    assert.ok(r.headers.get('content-security-policy'), `${r.path}: CSP missing`);
    assert.ok(!r.headers.get('x-powered-by'));
  }
});

test('API responses are Cache-Control: no-store (success, 4xx, 413)', async () => {
  const responses = [
    await request(srv, 'GET', '/api/tasks', { cookie }),
    await request(srv, 'GET', '/api/tasks/42', { cookie }),
    await request(srv, 'GET', '/api/tasks'),
    await request(srv, 'GET', '/api/tasks/abc', { cookie }),
    await request(srv, 'GET', '/api/fire', { cookie }),
    await request(srv, 'POST', '/api/logout'),
    await request(srv, 'POST', '/api/login', { body: { passcode: '' } }),
    await request(srv, 'POST', '/api/fire', { body: 'x'.repeat(25 * 1024), headers: { 'Content-Type': 'application/json' } }),
    await request(srv, 'GET', '/nope'),
  ];
  for (const r of responses) assert.equal(r.headers.get('cache-control'), 'no-store', `${r.path} ${r.status}`);
});

test('413 closes the connection', async () => {
  const r = await request(srv, 'POST', '/api/login', { body: 'x'.repeat(25 * 1024), headers: { 'Content-Type': 'application/json' } });
  assert.equal(r.status, 413, show(r));
  assert.equal(r.json?.error, 'Body too large');
  assert.equal((r.headers.get('connection') || '').toLowerCase(), 'close');
  // 3300 × "\u00e9" = 19 800 bytes of JSON but a 3300-char message: just under the cap.
  const raw = `{"task":"","message":"${'\\u00e9'.repeat(3300)}"}`;
  assert.ok(raw.length > 19_500 && raw.length < 20 * 1024);
  const ok = await request(srv, 'POST', '/api/fire', { cookie, body: raw, headers: { 'Content-Type': 'application/json' } });
  assert.equal(ok.status, 200, `a body just under 20 KB is fine: ${show(ok)}`);
});

test('index.html: exactly one inline <script> and one <style>, no inline handlers/styles, no external resources', () => {
  const scripts = blocks('script');
  const styles = blocks('style');
  assert.equal(scripts.length, 1, 'number of <script> elements');
  assert.equal(styles.length, 1, 'number of <style> elements');
  assert.ok(!/\ssrc\s*=/i.test(scripts[0][1]), '<script> must be inline');
  // Look only at markup outside the script/style bodies.
  const markup = html.replace(/<script\b[\s\S]*?<\/script>/gi, '').replace(/<style\b[\s\S]*?<\/style>/gi, '');
  assert.ok(!/<[^>]*\son[a-z]+\s*=/i.test(markup), 'inline event handler attribute (on…=) found');
  assert.ok(!/<[^>]*\sstyle\s*=/i.test(markup), 'style="…" attribute found');
  assert.ok(!/<(link|script|img|iframe|object|embed)\b[^>]*(href|src)\s*=\s*["']?(https?:)?\/\//i.test(markup), 'external resource');
  assert.ok(!/@import|url\(\s*["']?(https?:)?\/\//i.test(styles[0][2]), 'external resource in CSS');
});

test('CSP header matches the contract and the hashes of the inline script and style', async () => {
  const r = await request(srv, 'GET', '/');
  const csp = r.headers.get('content-security-policy');
  const script = `'sha256-${sha256b64(blocks('script')[0][2])}'`;
  const style = `'sha256-${sha256b64(blocks('style')[0][2])}'`;
  assert.equal(csp, `default-src 'self'; script-src ${script}; style-src ${style}; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`);
  const api = await request(srv, 'GET', '/api/tasks', { cookie });
  assert.equal(api.headers.get('content-security-policy'), csp, 'same CSP on API responses');
});

test('vercel.json is up to date (run `npm run csp` if this fails)', () => {
  assert.equal(readRoot('vercel.json'), vercelJsonText(html));
  const cfg = JSON.parse(readRoot('vercel.json'));
  const all = cfg.headers.find((h) => h.source === '/(.*)').headers;
  const get = (k) => all.find((h) => h.key.toLowerCase() === k)?.value;
  for (const [k, v] of Object.entries(EXPECTED_HEADERS)) assert.equal(get(k), v, k);
});

test('.vercelignore keeps server/test/docs out but deploys lib/ and api/', () => {
  const lines = readRoot('.vercelignore').split('\n').map((l) => l.trim()).filter(Boolean);
  for (const want of ['server.js', 'test', 'scripts', 'CONTRACT.md', 'README.md']) assert.ok(lines.includes(want), want);
  for (const keep of ['lib', 'lib/', 'api', 'api/', 'index.html']) assert.ok(!lines.includes(keep), keep);
});

test('package.json: ES modules, node >= 18, no dependencies, start/test/csp scripts', () => {
  const pkg = JSON.parse(readRoot('package.json'));
  assert.equal(pkg.type, 'module');
  assert.equal(pkg.engines?.node, '>=18');
  assert.ok(!pkg.dependencies && !pkg.devDependencies);
  assert.equal(pkg.scripts.start, 'node server.js');
  assert.ok(pkg.scripts.test && pkg.scripts.csp);
});

test('no secret in index.html or any shipped source file', () => {
  const files = ['index.html', 'server.js', 'lib/http.js', 'lib/auth.js', 'lib/github.js', 'api/fire.js', 'vercel.json', 'README.md'];
  for (const f of files) {
    let text = '';
    try { text = readRoot(f); } catch { continue; }
    for (const s of SECRETS) assert.ok(!text.includes(s), `${f} contains a test secret`);
    assert.ok(!/ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-ant-[A-Za-z0-9-]{10,}/.test(text), `${f} contains something like a real token`);
  }
  assert.ok(!/GITHUB_TOKEN|CLAUDE_FIRE_TOKEN|CONSOLE_SESSION_SECRET/.test(html), 'index.html mentions a secret env var');
});

test('server start-up output contains no secret or fire URL', () => {
  assert.match(srv.output, /Listening on port \d+/);
  assert.deepEqual(leaks([claude.url]), []);
});
