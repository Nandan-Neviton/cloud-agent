// GET /api/tasks and /api/tasks/:n against the GitHub stub (CONTRACT.md "Task conventions").
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startGithubStub, REPO, BOT, HUMAN } from './stub-github.mjs';
import {
  startServer, stopAll, request, login, show, goodEnv, leaks, freePort, callHandler, forgeCookie,
  GITHUB_TOKEN,
} from './helpers.mjs';

const WEB = `https://github.com/${REPO}`;
const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/;
let github, srv, cookie;
const get = (s, path, c = cookie) => request(s, 'GET', path, { cookie: c });
const sorted = (a) => [...(a || [])].sort();

before(async () => {
  github = await startGithubStub({ token: GITHUB_TOKEN });
  srv = await startServer(goodEnv({ github }));
  cookie = await login(srv);
});

after(async () => {
  stopAll();
  await github?.close();
});

let list;
test('GET /api/tasks → repo, fetched_at and tasks', async () => {
  const r = await get(srv, '/api/tasks');
  assert.equal(r.status, 200, show(r));
  assert.equal(r.headers.get('cache-control'), 'no-store');
  assert.equal(r.json.repo, REPO);
  assert.match(r.json.fetched_at, ISO);
  assert.ok(Array.isArray(r.json.tasks));
  list = r.json.tasks;
});

test('list: only [claude] issues; PRs and other issues skipped; open first, then 20 closed', () => {
  const numbers = list.map((t) => t.number);
  assert.deepEqual(numbers.slice(0, 4), [42, 39, 40, 41], 'open tasks by updated_at desc');
  const closed = [30, 29, ...Array.from({ length: 18 }, (_, i) => 25 - i)];
  assert.deepEqual(numbers.slice(4), closed, 'the 20 most recently updated closed tasks');
  for (const n of [43, 44, 45]) assert.ok(!numbers.includes(n), `#${n} must be skipped`);
});

test('list: titles stripped of [claude], status from labels, urls and states', () => {
  const by = Object.fromEntries(list.map((t) => [t.number, t]));
  const { status_said, activity_at, ...rest42 } = by[42];
  assert.deepEqual(rest42, {
    number: 42, title: 'Add export button', state: 'open', status: 'pr-open',
    updated_at: '2026-12-21T09:58:00Z', url: `${WEB}/issues/42`,
    pr: { number: 45, state: 'open', draft: false, url: `${WEB}/pull/45` },
  });
  assert.match(activity_at, ISO, 'activity_at is a timestamp');
  assert.ok(activity_at >= by[42].updated_at, 'activity_at is the latest of issue and comments');
  assert.equal(by[30].status_said, null, 'closed tasks: comments not read');
  assert.equal(by[40].title, 'Fix login redirect', '"[Claude]   " prefix, case-insensitive');
  assert.equal(by[41].title, 'Dark mode');
  assert.equal(by[39].status, null, 'no claude:* label → null');
  assert.equal(by[40].status, 'awaiting-approval');
  assert.equal(by[41].status, 'working', 'several labels → first in contract order');
  assert.equal(by[30].status, 'done');
  assert.equal(by[30].state, 'closed');
  assert.equal(by[29].status, null);
});

test('list: PR linking by "#<n>" token, preferring open PRs', () => {
  const by = Object.fromEntries(list.map((t) => [t.number, t]));
  assert.equal(by[42].pr?.number, 45, 'open #45 preferred over newer closed #48');
  assert.deepEqual(by[41].pr, { number: 46, state: 'open', draft: true, url: `${WEB}/pull/46` },
    '#47 mentions #410/#4100 and must not match #41');
  assert.deepEqual(by[30].pr, { number: 31, state: 'merged', draft: false, url: `${WEB}/pull/31` });
  assert.equal(by[40].pr, null);
  assert.equal(by[39].pr, null);
  assert.equal(by[29].pr, null);
});

test('list: one pulls call; per-issue calls only for open tasks\' comments', () => {
  const paths = github.requests.map((q) => q.path);
  assert.ok(paths.includes(`/repos/${REPO}/pulls`), 'pulls list not fetched');
  const perIssue = paths.filter((p) => /\/issues\/\d+/.test(p) || /\/pulls\/\d+/.test(p));
  assert.ok(perIssue.every((p) => /^\/repos\/[^/]+\/[^/]+\/issues\/\d+\/comments$/.test(p)), `unexpected: ${perIssue.join(', ')}`);
  const numbers = new Set(perIssue.map((p) => Number(p.split('/')[5])));
  const open = list.filter((t) => t.state === 'open').map((t) => t.number);
  assert.deepEqual([...numbers].sort(), [...open].sort(), 'comments read for exactly the open tasks');
  const pulls = github.requests.find((q) => q.path === `/repos/${REPO}/pulls`);
  assert.equal(pulls.query.state, 'all');
});

test('list: cached for 10 s (second call makes no GitHub requests)', async () => {
  const before = github.requests.length;
  const r = await get(srv, '/api/tasks');
  assert.equal(r.status, 200, show(r));
  assert.equal(github.requests.length, before);
});

let d42;
test('GET /api/tasks/42 → issue fields and status text', async () => {
  const r = await get(srv, '/api/tasks/42');
  assert.equal(r.status, 200, show(r));
  assert.equal(r.headers.get('cache-control'), 'no-store');
  d42 = r.json;
  assert.equal(d42.number, 42);
  assert.equal(d42.title, 'Add export button');
  assert.equal(d42.body, 'Users want to **export** the table as CSV.');
  assert.equal(d42.state, 'open');
  assert.equal(d42.status, 'pr-open');
  assert.equal(d42.url, `${WEB}/issues/42`);
  assert.equal(d42.created_at, '2026-12-20T09:00:00Z');
  assert.equal(d42.updated_at, '2026-12-21T09:58:00Z');
  assert.match(d42.fetched_at, ISO);
  assert.equal(d42.status_text, '**Working**: PR #45 open, waiting for CI.', 'latest edited status comment, marker stripped');
  assert.equal(d42.status_updated_at, '2026-12-21T09:50:00Z');
});

test('detail: timeline is every comment oldest first, classified, markers stripped', () => {
  const t = d42.timeline;
  assert.deepEqual(t.map((c) => c.id), [2000, 2001, 2002, 2003, 2004, 2005, 2007, 2008]);
  assert.deepEqual(t.map((c) => c.kind), ['status', 'status', 'decision', 'question', 'other', 'decision', 'report', 'question']);
  assert.deepEqual(t.map((c) => c.author), [BOT, BOT, BOT, BOT, HUMAN, BOT, BOT, BOT]);
  assert.equal(t[4].body, 'All of them, please.');
  assert.equal(t[3].body, 'Which columns should be exported?');
  assert.equal(t[2].body.trim(), 'Use CSV, not XLSX.', 'marker after leading whitespace');
  for (const c of t) {
    assert.ok(!c.body.includes('<!-- claude-'), `marker left in ${c.id}`);
    assert.match(c.created_at, ISO);
    assert.match(c.updated_at, ISO);
    assert.equal(c.url, `${WEB}/issues/42#issuecomment-${c.id}`);
  }
  assert.equal(t[1].updated_at, '2026-12-21T09:50:00Z');
});

test('detail: report, questions (answered flags) and decisions', () => {
  assert.deepEqual(d42.report, {
    id: 2007, body: '## Report\n- Added `ExportButton`\n- Tests: 12 passed',
    updated_at: '2026-12-21T09:30:00Z', url: `${WEB}/issues/42#issuecomment-2007`,
  });
  assert.deepEqual(d42.questions.map((q) => [q.id, q.answered]), [[2003, true], [2008, false]],
    '2003 answered by a later comment from another author; 2008 unanswered');
  const q = d42.questions[1];
  assert.equal(q.body, 'Should archived rows be included?');
  assert.equal(q.author, BOT);
  assert.equal(q.created_at, '2026-12-21T09:40:00Z');
  assert.equal(q.url, `${WEB}/issues/42#issuecomment-2008`);
  assert.deepEqual(d42.decisions.map((x) => [x.id, x.body.trim(), x.author]),
    [[2002, 'Use CSV, not XLSX.', BOT], [2005, 'Put the button in the toolbar.', BOT]]);
  assert.equal(d42.decisions[1].created_at, '2026-12-20T11:30:00Z');
});

test('detail: PR from the timeline cross-reference (same repo, PRs only)', () => {
  const pr = d42.pr;
  assert.ok(pr, 'pr missing');
  assert.equal(pr.number, 45, 'other-repo PR #7 and issue #43 must be ignored');
  assert.equal(pr.url, `${WEB}/pull/45`);
  assert.equal(pr.title, 'Add export button');
  assert.equal(pr.state, 'open');
  assert.equal(pr.draft, false);
  assert.equal(pr.mergeable, true);
  assert.equal(pr.mergeable_state, 'clean');
});

test('detail: checks from check-runs + commit statuses', () => {
  const c = d42.pr.checks;
  assert.equal(c.summary, 'failed');
  assert.deepEqual(sorted(c.passed), ['build', 'docs', 'lint', 'security/scan']);
  assert.deepEqual(sorted(c.failed), ['ci/legacy', 'test']);
  assert.deepEqual(sorted(c.pending), ['ci/preview', 'e2e']);
});

test('detail: CodeRabbit state from latest review, open top-level non-outdated comments', () => {
  assert.deepEqual(d42.pr.coderabbit, { state: 'changes_requested', open_comments: 2 });
});

test('detail #40: question marked <!-- answered -->, no PR, no report', async () => {
  const r = await get(srv, '/api/tasks/40');
  assert.equal(r.status, 200, show(r));
  const d = r.json;
  assert.equal(d.title, 'Fix login redirect');
  assert.equal(d.status, 'awaiting-approval');
  assert.equal(d.status_text, 'Plan ready, awaiting approval.');
  assert.deepEqual(d.questions.map((q) => [q.id, q.answered]), [[3002, true]]);
  assert.equal(d.report, null);
  assert.deepEqual(d.decisions, []);
  assert.equal(d.pr, null);
});

test('detail #41: PR found from a PR body (draft, mergeable null), checks passed, no CodeRabbit', async () => {
  const r = await get(srv, '/api/tasks/41');
  assert.equal(r.status, 200, show(r));
  const pr = r.json.pr;
  assert.equal(r.json.status, 'working');
  assert.equal(pr?.number, 46);
  assert.equal(pr.draft, true);
  assert.equal(pr.mergeable, null);
  assert.deepEqual({ ...pr.checks, passed: sorted(pr.checks.passed) }, { summary: 'passed', passed: ['build'], failed: [], pending: [] });
  assert.deepEqual(pr.coderabbit, { state: 'none', open_comments: 0 });
});

test('detail #30: closed, merged PR, CodeRabbit login "coderabbitai" accepted', async () => {
  const r = await get(srv, '/api/tasks/30');
  assert.equal(r.status, 200, show(r));
  assert.equal(r.json.state, 'closed');
  assert.equal(r.json.status, 'done');
  assert.equal(r.json.report?.body, 'Done.');
  assert.equal(r.json.pr?.number, 31);
  assert.equal(r.json.pr.state, 'merged');
  assert.equal(r.json.pr.coderabbit.state, 'approved');
});

test('detail #39: comments paginated (130), no status', async () => {
  const r = await get(srv, '/api/tasks/39');
  assert.equal(r.status, 200, show(r));
  assert.equal(r.json.timeline.length, 130);
  assert.equal(r.json.timeline[0].id, 5000);
  assert.equal(r.json.timeline[129].id, 5129);
  assert.ok(r.json.timeline.every((c) => c.kind === 'other'));
  assert.equal(r.json.status, null);
  assert.equal(r.json.status_text, null);
  assert.equal(r.json.status_updated_at, null);
  assert.equal(r.json.pr, null);
  assert.deepEqual(r.json.questions, []);
});

test('detail validation: non-digits → 400, missing/PR/non-[claude] → 404', async () => {
  for (const n of ['abc', '1a', '12345678', '-1', '%20', '']) {
    const r = await get(srv, `/api/tasks/${n}`);
    assert.equal(r.status, 400, `"${n}": ${show(r)}`);
    assert.equal(r.json?.error, 'Task number must be digits');
  }
  for (const n of [999, 43, 44]) {
    const r = await get(srv, `/api/tasks/${n}`);
    assert.equal(r.status, 404, `#${n}: ${show(r)}`);
    assert.equal(r.json?.error, 'Task not found');
  }
  const deeper = await get(srv, '/api/tasks/42/comments');
  assert.equal(deeper.status, 404, show(deeper));
});

test('wrong method → 405 "Use GET"', async () => {
  for (const path of ['/api/tasks', '/api/tasks/42']) {
    const r = await request(srv, 'POST', path, { cookie, body: {} });
    assert.equal(r.status, 405, `${path}: ${show(r)}`);
    assert.equal(r.json?.error, 'Use GET');
  }
});

test('optional calls failing (timeline, checks, statuses, reviews) do not fail the detail', async () => {
  const fresh = await startServer(goodEnv({ github }));
  const c = await login(fresh);
  github.setFail(/timeline|check-runs|\/status$|reviews|\/pulls\/\d+\/comments/);
  try {
    const r = await get(fresh, '/api/tasks/42', c);
    assert.equal(r.status, 200, show(r));
    assert.equal(r.json.pr?.number, 45, 'falls back to the PR body match');
    assert.equal(r.json.pr.checks.summary, 'none');
    assert.deepEqual(r.json.pr.coderabbit, { state: 'none', open_comments: 0 });
    assert.equal(r.json.timeline.length, 8);
  } finally {
    github.setFail(null);
  }
});

test('GitHub errors map to clear 502/503 messages (not cached)', async () => {
  const fresh = await startServer(goodEnv({ github }));
  const c = await login(fresh);
  const cases = [
    ['ratelimit', 503, /^GitHub rate limit reached; try again after 10:47 UTC$/],
    ['retryafter', 503, /^GitHub rate limit reached; try again after \d\d:\d\d UTC$/],
    ['forbidden', 502, /^GitHub denied access \(403\): check the token's repository permissions$/],
    ['error500', 502, /^GitHub returned HTTP 500$/],
  ];
  try {
    for (const [mode, status, re] of cases) {
      github.setMode(mode);
      for (const path of ['/api/tasks', '/api/tasks/42']) {
        const r = await get(fresh, path, c);
        assert.equal(r.status, status, `${mode} ${path}: ${show(r)}`);
        assert.match(r.json?.error || '', re, `${mode} ${path}`);
      }
    }
  } finally {
    github.setMode('ok');
  }
  const r = await get(fresh, '/api/tasks', c);
  assert.equal(r.status, 200, `recovers after errors: ${show(r)}`);
});

test('wrong token → 502 "GitHub rejected the token (401)"', async () => {
  const bad = await startServer({ ...goodEnv({ github }), GITHUB_TOKEN: 'ghp_wrong_token_for_tests' });
  const c = await login(bad);
  const r = await get(bad, '/api/tasks', c);
  assert.equal(r.status, 502, show(r));
  assert.equal(r.json?.error, 'GitHub rejected the token (401)');
});

test('unreachable GitHub → 502 "Couldn\'t reach GitHub: …"', async () => {
  const down = await startServer({ ...goodEnv({ github }), GITHUB_API_URL: `http://127.0.0.1:${await freePort()}` });
  const c = await login(down);
  const r = await get(down, '/api/tasks/42', c);
  assert.equal(r.status, 502, show(r));
  assert.match(r.json?.error || '', /^Couldn't reach GitHub: /);
});

test('missing GITHUB_TOKEN/GITHUB_REPO → 500 after the session check', async () => {
  const bare = await startServer(goodEnv({}));
  let r = await get(bare, '/api/tasks', '');
  assert.equal(r.status, 401, `session first: ${show(r)}`);
  const c = await login(bare);
  r = await get(bare, '/api/tasks', c);
  assert.equal(r.status, 500, show(r));
  assert.equal(r.json?.error, 'Server not configured: set GITHUB_TOKEN, GITHUB_REPO');
  r = await get(bare, '/api/tasks/42', c);
  assert.equal(r.json?.error, 'Server not configured: set GITHUB_TOKEN, GITHUB_REPO', show(r));
});

test('Vercel wrappers: api/tasks.js and api/tasks/[n].js run on plain req/res', async () => {
  const saved = { ...process.env };
  Object.assign(process.env, goodEnv({ github }));
  try {
    const { default: list } = await import('../api/tasks.js');
    const { default: detail } = await import('../api/tasks/[n].js');
    assert.equal(typeof list, 'function');
    assert.equal(typeof detail, 'function');
    const headers = { cookie: forgeCookie(Date.now() + 3600e3) };
    let out = await callHandler(detail, { method: 'GET', headers, query: { n: 'abc' } });
    assert.equal(out.status, 400, JSON.stringify(out));
    out = await callHandler(detail, { method: 'GET', headers, query: { n: ['40'] } });
    assert.equal(out.status, 200, JSON.stringify(out).slice(0, 300));
    assert.equal(out.json?.number, 40);
    out = await callHandler(list, { method: 'GET', headers: {} });
    assert.equal(out.status, 401, JSON.stringify(out));
  } finally {
    process.env = saved;
  }
});

test('every GitHub request: REST only, GET only, Bearer token and required headers', () => {
  assert.ok(github.requests.length > 0);
  for (const q of github.requests) {
    assert.equal(q.method, 'GET', q.path);
    assert.ok(!/graphql/i.test(q.path), 'GraphQL used');
    assert.ok([`Bearer ${GITHUB_TOKEN}`, 'Bearer ghp_wrong_token_for_tests'].includes(q.headers.authorization), 'Bearer token');
    assert.equal(q.headers.accept, 'application/vnd.github+json');
    assert.equal(q.headers['x-github-api-version'], '2022-11-28');
    assert.equal(q.headers['user-agent'], 'cloud-agent-console');
  }
});

test('no secret (GitHub token etc.) in any response or server output', () => {
  assert.deepEqual(leaks(), []);
});

test('expired cache entries are revalidated with If-None-Match (304 reuses the data)', async () => {
  const gh = await import('../lib/github.js');
  const saved = { ...process.env };
  Object.assign(process.env, goodEnv({ github }));
  try {
    gh._clearCache();
    const path = `/repos/${REPO}/issues/42`;
    const first = await gh.ghGet(path);
    gh._expireCache();
    const before = github.requests.length;
    const second = await gh.ghGet(path);
    const req = github.requests.at(-1);
    assert.equal(github.requests.length, before + 1, 'revalidation makes one request');
    assert.ok(req.headers['if-none-match'], 'sent If-None-Match');
    assert.deepEqual(second, first);
  } finally {
    process.env = saved;
    gh._clearCache();
  }
});

test('a failing PR fetch leaves pr null instead of failing the detail', async () => {
  const fresh = await startServer(goodEnv({ github }));
  const c = await login(fresh);
  github.setFail(/\/pulls\/45$/);
  try {
    const r = await get(fresh, '/api/tasks/42', c);
    assert.equal(r.status, 200, show(r));
    assert.equal(r.json.pr, null);
    assert.equal(r.json.timeline.length, 8);
  } finally {
    github.setFail(null);
  }
});

test('GITHUB_REPO is trimmed and must be owner/name', async () => {
  const spaced = await startServer({ ...goodEnv({ github }), GITHUB_REPO: ' acme/widgets \n' });
  let c = await login(spaced);
  let r = await get(spaced, '/api/tasks/42', c);
  assert.equal(r.status, 200, show(r));
  assert.equal(r.json.pr?.number, 45, 'timeline cross-reference still matches');
  const bad = await startServer({ ...goodEnv({ github }), GITHUB_REPO: 'acme/widgets/../other' });
  c = await login(bad);
  r = await get(bad, '/api/tasks', c);
  assert.equal(r.status, 500, show(r));
  assert.equal(r.json?.error, 'Server not configured: GITHUB_REPO must be owner/name');
});

test('statusSaid reads the agent\'s own status line', async () => {
  const { statusSaid } = await import('../lib/github.js');
  assert.equal(statusSaid('**Status:** awaiting approval (blocked on questions)\n- Current step: x'), 'awaiting-approval');
  assert.equal(statusSaid('**Status:** planning'), 'planning');
  assert.equal(statusSaid('Status: ready to merge'), 'ready-to-merge');
  assert.equal(statusSaid('Status: PR open, waiting for CI'), 'pr-open');
  assert.equal(statusSaid('Status: work pushed to `x`, PR #74 opened'), null, 'unknown wording → null');
  assert.equal(statusSaid('Just a comment'), null);
  assert.equal(statusSaid('**Status: stopped** (2026-12-21 15:13 UTC)\n- Next step: none'), 'stopped', 'bold around the whole line');
});

test('plain "Status:" comments count as status when there is no marked one', async () => {
  const { buildTimeline } = await import('../lib/github.js');
  const c = (id, body, t) => ({ id, body, user: { login: 'same-user' }, created_at: t, updated_at: t });
  let r = buildTimeline([c(1, 'Status: work pushed, PR #74 opened.', '2026-01-01T00:00:00Z'), c(2, 'hello', '2026-01-01T01:00:00Z')]);
  assert.equal(r.status_text, 'Status: work pushed, PR #74 opened.');
  assert.equal(r.timeline[0].kind, 'status');
  assert.equal(r.activity_at, '2026-01-01T01:00:00Z');
  r = buildTimeline([c(1, '<!-- claude-status -->\n**Status:** working', '2026-01-01T00:00:00Z'), c(2, 'Status: newer plain', '2026-01-01T02:00:00Z')]);
  assert.equal(r.status_text, '**Status:** working', 'a marked status comment wins');
  assert.equal(r.status_said, 'working');
});

test('a question is answered once the conversation moves on, whoever posts', async () => {
  const { buildTimeline } = await import('../lib/github.js');
  const c = (id, body, t) => ({ id, body, user: { login: 'same-user' }, created_at: t, updated_at: t });
  const q = c(1, '<!-- claude-question -->\nWhich screen?', '2026-01-01T00:00:00Z');
  assert.equal(buildTimeline([q]).questions[0].answered, false);
  assert.equal(buildTimeline([q, c(2, '<!-- claude-question -->\nAnother?', '2026-01-01T01:00:00Z')]).questions[0].answered, false,
    'a second question is not an answer');
  assert.equal(buildTimeline([q, c(3, 'The Plants screen.', '2026-01-01T01:00:00Z')]).questions[0].answered, true,
    'same author still counts (the agent posts as the owner)');
});
