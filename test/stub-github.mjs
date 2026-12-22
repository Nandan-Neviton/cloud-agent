// Local stand-in for the GitHub REST API with realistic fixtures for repo acme/widgets.
// Usage: import { startGithubStub, REPO } from './stub-github.mjs'
//   or:  node test/stub-github.mjs   (listens on PORT or a free port and prints its URL)
//
// Fixture summary (see the tests for the exact expectations):
//   #42 open  claude:pr-open      every comment marker, PR #45 via timeline cross-reference
//   #39 open  no claude label     130 plain comments (pagination)
//   #40 open  awaiting-approval   question marked <!-- answered -->, no PR
//   #41 open  working + blocked   PR #46 found only by "#41" in a PR body (#47 says "#410")
//   #43 open  not a [claude] issue
//   #44       a PR whose title starts with [claude] (must be skipped)
//   #30 closed done  PR #31 merged;  #29 closed, no status;  #1–#25 closed filler tasks
import http from 'node:http';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';

export const REPO = 'acme/widgets';
const WEB = `https://github.com/${REPO}`;
export const CODERABBIT = 'coderabbitai[bot]';
export const BOT = 'claude-bot';
export const HUMAN = 'nandan';

const user = (login) => ({ login, type: login.endsWith('[bot]') ? 'Bot' : 'User' });
const label = (name) => ({ name, color: 'ededed' });

function issue(number, title, { state = 'open', labels = [], updated, created, body = '', pr = false } = {}) {
  const o = {
    number,
    id: 100000 + number,
    title,
    body,
    state,
    labels: labels.map(label),
    user: user(HUMAN),
    created_at: created || updated,
    updated_at: updated,
    closed_at: state === 'closed' ? updated : null,
    html_url: `${WEB}/${pr ? 'pull' : 'issues'}/${number}`,
    comments: 0,
  };
  if (pr) o.pull_request = { url: `x/pulls/${number}`, html_url: `${WEB}/pull/${number}`, merged_at: updated };
  return o;
}

function comment(issueNumber, id, login, body, created, updated = created) {
  return {
    id,
    user: user(login),
    body,
    created_at: created,
    updated_at: updated,
    html_url: `${WEB}/issues/${issueNumber}#issuecomment-${id}`,
  };
}

function pull(number, { title, body = '', state = 'open', draft = false, merged = false, updated, sha, mergeable = true, mergeable_state = 'clean' }) {
  return {
    number,
    id: 200000 + number,
    title,
    body,
    state,
    draft,
    merged_at: merged ? updated : null,
    updated_at: updated,
    created_at: updated,
    html_url: `${WEB}/pull/${number}`,
    head: { sha, ref: `claude/pr-${number}` },
    base: { ref: 'main' },
    user: user(BOT),
    mergeable,
    mergeable_state,
  };
}

// Build all fixtures. `apiBase` is the stub's own URL (used for repository_url fields).
export function fixtures(apiBase = 'https://api.github.com') {
  const issues = [
    issue(42, '[claude] Add export button', { labels: ['enhancement', 'claude:pr-open'], created: '2026-12-20T09:00:00Z', updated: '2026-12-21T09:58:00Z', body: 'Users want to **export** the table as CSV.' }),
    issue(39, '[claude] New idea', { updated: '2026-12-21T09:00:00Z', body: 'Just an idea.' }),
    issue(40, '[Claude]   Fix login redirect', { labels: ['claude:awaiting-approval'], updated: '2026-12-21T08:00:00Z', body: 'After login we land on /404.' }),
    issue(41, '[CLAUDE] Dark mode', { labels: ['claude:blocked', 'bug', 'claude:working'], updated: '2026-12-20T12:00:00Z' }),
    issue(43, 'Regular bug report', { labels: ['bug'], updated: '2026-12-21T09:59:00Z' }),
    issue(44, '[claude] Old PR item', { state: 'closed', updated: '2026-12-21T09:57:00Z', pr: true }),
    issue(45, 'Add export button', { updated: '2026-12-21T09:55:00Z', pr: true }),
    issue(30, '[claude] Old task done', { state: 'closed', labels: ['claude:done'], updated: '2026-12-19T10:00:00Z' }),
    issue(29, '[claude] Abandoned', { state: 'closed', updated: '2026-12-19T09:00:00Z' }),
  ];
  for (let n = 1; n <= 25; n++) {
    const day = String(n).padStart(2, '0');
    issues.push(issue(n, `[claude] Closed task ${n}`, { state: 'closed', labels: ['claude:done'], updated: `2026-11-${day}T12:00:00Z` }));
  }

  const comments = {
    42: [
      comment(42, 2000, BOT, '<!-- claude-status -->\nPlanning the export.', '2026-12-20T09:05:00Z'),
      comment(42, 2001, BOT, '<!-- claude-status -->\n**Working**: PR #45 open, waiting for CI.', '2026-12-20T09:10:00Z', '2026-12-21T09:50:00Z'),
      comment(42, 2002, BOT, '\n  <!-- claude-decision -->\nUse CSV, not XLSX.', '2026-12-20T10:05:00Z'),
      comment(42, 2003, BOT, '<!-- claude-question -->\nWhich columns should be exported?', '2026-12-20T10:10:00Z'),
      comment(42, 2004, HUMAN, 'All of them, please.', '2026-12-20T11:00:00Z'),
      comment(42, 2005, BOT, '<!-- claude-decision -->\nPut the button in the toolbar.', '2026-12-20T11:30:00Z'),
      comment(42, 2007, BOT, '<!-- claude-report -->\n## Report\n- Added `ExportButton`\n- Tests: 12 passed', '2026-12-21T09:00:00Z', '2026-12-21T09:30:00Z'),
      comment(42, 2008, BOT, '<!-- claude-question -->\nShould archived rows be included?', '2026-12-21T09:40:00Z'),
    ],
    40: [
      comment(40, 3001, BOT, '<!-- claude-status -->\nPlan ready, awaiting approval.', '2026-12-21T07:00:00Z'),
      comment(40, 3002, BOT, '<!-- claude-question -->\nKeep the old route? <!-- answered -->', '2026-12-21T07:30:00Z'),
    ],
    41: [comment(41, 4001, BOT, 'Picked this up.', '2026-12-20T11:00:00Z')],
    39: Array.from({ length: 130 }, (_, i) =>
      comment(39, 5000 + i, i % 2 ? HUMAN : BOT, `Comment ${i + 1}`, new Date(Date.UTC(2026, 11, 20, 0, i)).toISOString().replace('.000', ''))),
    30: [comment(30, 6001, BOT, '<!-- claude-report -->\nDone.', '2026-12-19T10:00:00Z')],
    29: [],
  };
  for (let n = 1; n <= 25; n++) comments[n] = [];
  for (const i of issues) i.comments = (comments[i.number] || []).length;

  const repoRef = { full_name: REPO, url: `${apiBase}/repos/${REPO}`, html_url: WEB };
  const crossRef = (number, isPr, repo = repoRef, html = `${WEB}/${isPr ? 'pull' : 'issues'}/${number}`) => ({
    event: 'cross-referenced',
    created_at: '2026-12-20T12:00:00Z',
    actor: user(BOT),
    source: {
      type: 'issue',
      issue: {
        number,
        title: `ref ${number}`,
        state: 'open',
        html_url: html,
        repository_url: repo.url,
        repository: repo,
        ...(isPr ? { pull_request: { url: `${repo.url}/pulls/${number}`, html_url: html } } : {}),
      },
    },
  });
  const otherRepo = { full_name: 'other/repo', url: `${apiBase}/repos/other/repo`, html_url: 'https://github.com/other/repo' };
  const timeline = {
    42: [
      { event: 'labeled', label: label('claude:pr-open'), created_at: '2026-12-20T09:00:00Z', actor: user(BOT) },
      ...comments[42].map((c) => ({ event: 'commented', ...c, actor: c.user })),
      crossRef(7, true, otherRepo, 'https://github.com/other/repo/pull/7'), // other repo: ignore
      crossRef(43, false), // an issue, not a PR: ignore
      crossRef(45, true),
    ],
    40: [{ event: 'labeled', label: label('claude:awaiting-approval'), created_at: '2026-12-21T07:00:00Z' }],
    41: [],
    39: [],
    30: [crossRef(31, true)],
    29: [],
  };

  const pulls = [
    pull(48, { title: 'Earlier attempt', body: 'Attempt for #42', state: 'closed', updated: '2026-12-21T09:59:00Z', sha: 'sha48' }),
    pull(45, { title: 'Add export button', body: 'Closes #42\n\nAdds the export button.', updated: '2026-12-21T09:55:00Z', sha: 'sha45' }),
    pull(44, { title: '[claude] Old PR item', body: 'no refs', state: 'closed', merged: true, updated: '2026-12-21T09:57:00Z', sha: 'sha44' }),
    pull(46, { title: 'Dark mode WIP', body: 'Refs #41', draft: true, updated: '2026-12-20T11:00:00Z', sha: 'sha46', mergeable: null, mergeable_state: 'unknown' }),
    pull(47, { title: 'Tweak #410 spacing', body: 'See #4100 too', updated: '2026-12-20T11:30:00Z', sha: 'sha47' }), // newer than #46, must not match #41
    pull(31, { title: 'Finish old task', body: 'Fixes #30', state: 'closed', merged: true, updated: '2026-12-19T09:30:00Z', sha: 'sha31' }),
  ];

  const run = (name, status, conclusion = null) => ({ id: name.length * 7, name, status, conclusion });
  const checkRuns = {
    sha45: [
      run('build', 'completed', 'success'),
      run('lint', 'completed', 'success'),
      run('docs', 'completed', 'skipped'),
      run('test', 'completed', 'failure'),
      run('e2e', 'in_progress'),
    ],
    sha46: [run('build', 'completed', 'success')],
    sha31: [run('build', 'completed', 'success')],
  };
  const statuses = {
    sha45: [
      { context: 'security/scan', state: 'success' },
      { context: 'ci/preview', state: 'pending' },
      { context: 'ci/legacy', state: 'error' },
    ],
  };

  const review = (id, login, state, submitted) => ({ id, user: user(login), state, submitted_at: submitted, body: '' });
  const reviews = {
    45: [
      review(1, CODERABBIT, 'COMMENTED', '2026-12-21T09:00:00Z'),
      review(2, HUMAN, 'APPROVED', '2026-12-21T09:10:00Z'),
      review(3, CODERABBIT, 'CHANGES_REQUESTED', '2026-12-21T09:20:00Z'),
      review(4, HUMAN, 'COMMENTED', '2026-12-21T09:30:00Z'),
    ],
    31: [review(5, 'coderabbitai', 'APPROVED', '2026-12-19T09:00:00Z')],
  };
  const rc = (id, login, position, extra = {}) => ({ id, user: user(login), position, original_position: 3, body: `rc ${id}`, path: 'src/a.js', ...extra });
  const reviewComments = {
    45: [
      rc(11, CODERABBIT, 5), // open
      rc(12, CODERABBIT, 12), // open
      rc(13, CODERABBIT, null), // outdated
      rc(14, CODERABBIT, 5, { in_reply_to_id: 11 }), // reply
      rc(15, HUMAN, 7), // not CodeRabbit
      rc(16, BOT, 5, { in_reply_to_id: 12 }),
    ],
  };

  return { issues, comments, timeline, pulls, checkRuns, statuses, reviews, reviewComments };
}

function sortByUpdated(list, direction) {
  const s = [...list].sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at));
  return direction === 'asc' ? s.reverse() : s;
}

// Rate-limit reset used in 'ratelimit' mode: 2026-12-21T10:47:00Z → "10:47 UTC".
export const RATE_LIMIT_RESET = Date.UTC(2026, 11, 21, 10, 47) / 1000;

// live: dev playground only. Shifts every fixture time so the newest is a few minutes ago and
// gives #42 a status update in the agent's real format, so "Active now" shows up.
function makeLive(data) {
  const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/;
  const shift = Date.now() - 3 * 60 * 1000 - Date.parse('2026-12-21T09:59:00Z');
  const walk = (v) => {
    if (typeof v === 'string' && ISO.test(v)) return new Date(Date.parse(v) + shift).toISOString().replace(/\.\d{3}Z$/, 'Z');
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') { for (const k of Object.keys(v)) v[k] = walk(v[k]); }
    return v;
  };
  walk(data);
  const status = (data.comments[42] || []).find((c) => c.id === 2001);
  if (status) {
    status.body = '<!-- claude-status -->\n**Status:** PR open\n- Current step: Waiting for CI on PR #45, then addressing review comments\n' +
      '- Subagents: frontend (done), tests (running)\n- Last test result: 12 passed, 0 failed\n- Base: `main`\n- Next step: Mark ready to merge once checks are green\n\n---\n_Generated by [Claude Code](https://claude.ai/code)_';
  }
  // #40: a plan awaiting approval with a long open question and several decisions (made-up text).
  const t40 = (m) => new Date(Date.now() - m * 60000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const FOOT = '\n\n---\n_Generated by [Claude Code](https://claude.ai/code)_';
  data.comments[40] = [
    comment(40, 3001, BOT, '<!-- claude-status -->\n**Status:** awaiting approval\n- Current step: plan written, waiting for approval and one answer\n' +
      '- Subagents: none running\n- Last test result: 48 passed on `main` before changes\n- Base: `main`\n- Next step: build the redirect fix once approved' + FOOT, t40(50), t40(31)),
    comment(40, 3002, BOT, '<!-- claude-question -->\nKeep the old route? <!-- answered -->', t40(48)),
    comment(40, 3003, HUMAN, 'No, drop it.', t40(45)),
    comment(40, 3004, BOT, '<!-- claude-decision -->\n**Base branch: `main`.** The login flow only exists there; the release branch still uses the old session code, so a fix there would not apply cleanly.' + FOOT, t40(40)),
    comment(40, 3005, BOT, '<!-- claude-decision -->\n**Keep the `next` parameter, but only for same-site paths.** An absolute URL in `next` is dropped and the user lands on the dashboard, so the redirect cannot be used to send people to another site.' + FOOT, t40(38)),
    comment(40, 3006, BOT, '<!-- claude-question -->\n**Is the 404 after login reproducible for everyone? Partly, and I need one detail.**\n\n' +
      'I traced the three ways a user reaches the login page:\n1. The **Sign in** button in the header (`Header.tsx` → `/login`)\n2. A deep link that needs a session (`requireSession()` → `/login?next=…`)\n3. The password reset email (`reset.ts` → `/login?reset=1`)\n\n' +
      'Only path 2 can end on /404: when `next` holds an encoded path, it is decoded twice, so `/reports%2F2026` becomes `/reports/2026`, which does not exist. Paths 1 and 3 always land on the dashboard.\n\n' +
      '**Question:** which page did you start from when you saw the 404? A link or the exact URL would let me write a test that fails first.\n\n' +
      '**Proposed fix (whatever the answer):**\n- Decode `next` once, in `requireSession()` only.\n- Accept only same-site paths in `next`; anything else goes to the dashboard.\n- Add tests for all three entry points in `login.test.ts`.\n\nReply here (or "go ahead") and I will continue on `claude/issue-40-login-redirect`.' + FOOT, t40(31)),
  ];
  const i40 = data.issues.find((i) => i.number === 40);
  if (i40) { i40.updated_at = t40(31); i40.comments = data.comments[40].length; }
  // #41: stopped on request while its labels still say working/blocked.
  data.comments[41] = [comment(41, 4001, BOT, '<!-- claude-status -->\n**Status: stopped** (on request)\n\n- Current step: work stopped on request from the web console ("Stop").\n' +
    '- Subagents: none running.\n- Next step: none. Send a new instruction to resume.' + FOOT, t40(400))];
  return data;
}

export function startGithubStub({ port = 0, token = 'ghp_STUB_token_789', live = false } = {}) {
  const requests = []; // { method, path, query, headers }
  // 'ok' | 'ratelimit' (403 + x-ratelimit-remaining: 0) | 'retryafter' (429 + retry-after)
  // | 'forbidden' (plain 403) | 'error500'
  let mode = 'ok';
  let failPattern = null; // paths matching this regex get a 500 (to test optional calls)
  let data;

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://stub');
    const q = Object.fromEntries(url.searchParams);
    requests.push({ method: req.method, path: url.pathname, query: q, headers: req.headers });
    const send = (status, body, headers = {}) => {
      const text = JSON.stringify(body);
      const base = { 'Content-Type': 'application/json; charset=utf-8', 'x-ratelimit-remaining': '4999' };
      if (status === 200) {
        // ETags like GitHub's; a matching If-None-Match gets an empty 304.
        const etag = `"${crypto.createHash('sha1').update(text).digest('hex')}"`;
        base.ETag = etag;
        if (req.headers['if-none-match'] === etag) {
          res.writeHead(304, { ...base, ...headers });
          return res.end();
        }
      }
      res.writeHead(status, { ...base, ...headers });
      res.end(text);
    };
    const notFound = () => send(404, { message: 'Not Found', documentation_url: 'https://docs.github.com/rest' });

    if (req.headers.authorization !== `Bearer ${token}`) return send(401, { message: 'Bad credentials' });
    if (mode === 'ratelimit') {
      return send(403, { message: 'API rate limit exceeded' }, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(RATE_LIMIT_RESET) });
    }
    if (mode === 'retryafter') return send(429, { message: 'secondary rate limit' }, { 'retry-after': '60' });
    if (mode === 'forbidden') return send(403, { message: 'Resource not accessible by personal access token' });
    if (mode === 'error500') return send(500, { message: 'boom' });
    if (failPattern && failPattern.test(url.pathname)) return send(500, { message: 'partial failure' });
    if (req.method !== 'GET') return send(404, { message: 'Not Found' });

    const prefix = `/repos/${REPO}`;
    if (!url.pathname.startsWith(prefix + '/')) return notFound();
    const parts = url.pathname.slice(prefix.length + 1).split('/');
    const perPage = Math.min(Number(q.per_page) || 30, 100);
    const page = Math.max(Number(q.page) || 1, 1);

    // Send one page of `list` with a GitHub-style Link header.
    const paged = (list) => {
      const last = Math.max(1, Math.ceil(list.length / perPage));
      const links = [];
      const link = (p, rel) => {
        const u = new URL(url);
        u.searchParams.set('page', String(p));
        u.searchParams.set('per_page', String(perPage));
        links.push(`<http://${req.headers.host}${u.pathname}${u.search}>; rel="${rel}"`);
      };
      if (page < last) { link(page + 1, 'next'); link(last, 'last'); }
      if (page > 1) { link(1, 'first'); link(page - 1, 'prev'); }
      send(200, list.slice((page - 1) * perPage, page * perPage), links.length ? { Link: links.join(', ') } : {});
    };

    const findIssue = (n) => data.issues.find((i) => i.number === Number(n));
    const findPull = (n) => data.pulls.find((p) => p.number === Number(n));

    // GET /issues
    if (parts[0] === 'issues' && parts.length === 1) {
      let list = data.issues;
      const state = q.state || 'open';
      if (state !== 'all') list = list.filter((i) => i.state === state);
      if (q.labels) {
        const want = q.labels.split(',');
        list = list.filter((i) => want.every((w) => i.labels.some((l) => l.name === w)));
      }
      if (q.since) list = list.filter((i) => Date.parse(i.updated_at) >= Date.parse(q.since));
      const sort = q.sort || 'created';
      list = sort === 'updated'
        ? sortByUpdated(list, q.direction || 'desc')
        : [...list].sort((a, b) => (q.direction === 'asc' ? 1 : -1) * (Date.parse(a.created_at) - Date.parse(b.created_at)));
      return paged(list);
    }
    if (parts[0] === 'issues' && parts.length >= 2) {
      const it = findIssue(parts[1]);
      if (!it) return notFound();
      if (parts.length === 2) return send(200, it);
      if (parts[2] === 'comments' && parts.length === 3) return paged(data.comments[it.number] || []);
      if (parts[2] === 'timeline' && parts.length === 3) return paged(data.timeline[it.number] || []);
      return notFound();
    }
    if (parts[0] === 'pulls' && parts.length === 1) {
      let list = data.pulls;
      const state = q.state || 'open';
      if (state !== 'all') list = list.filter((p) => p.state === state);
      list = q.sort === 'updated' ? sortByUpdated(list, q.direction || 'desc') : list;
      // The list endpoint omits mergeable fields, like GitHub.
      const strip = list.map(({ mergeable, mergeable_state, ...rest }) => rest);
      return paged(strip);
    }
    if (parts[0] === 'pulls' && parts.length >= 2) {
      const p = findPull(parts[1]);
      if (!p) return notFound();
      if (parts.length === 2) return send(200, p);
      if (parts[2] === 'reviews' && parts.length === 3) return paged(data.reviews[p.number] || []);
      if (parts[2] === 'comments' && parts.length === 3) return paged(data.reviewComments[p.number] || []);
      return notFound();
    }
    if (parts[0] === 'commits' && parts.length === 3) {
      const sha = parts[1];
      if (!data.pulls.some((p) => p.head.sha === sha)) return send(422, { message: 'No commit found for SHA' });
      if (parts[2] === 'check-runs') {
        const runs = data.checkRuns[sha] || [];
        return send(200, { total_count: runs.length, check_runs: runs });
      }
      if (parts[2] === 'status') {
        const list = data.statuses[sha] || [];
        const state = list.some((s) => s.state === 'failure' || s.state === 'error') ? 'failure'
          : list.some((s) => s.state === 'pending') ? 'pending' : 'success';
        return send(200, { state, sha, total_count: list.length, statuses: list });
      }
    }
    return notFound();
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      const url = `http://127.0.0.1:${server.address().port}`;
      data = live ? makeLive(fixtures(url)) : fixtures(url);
      resolve({
        url,
        requests,
        data,
        setMode: (m) => { mode = m; },
        setFail: (re) => { failPattern = re; },
        close: () => new Promise((r) => { server.close(() => r()); server.closeAllConnections?.(); }),
      });
    });
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const stub = await startGithubStub({
    port: Number(process.env.PORT) || 0,
    token: process.env.GITHUB_TOKEN || 'ghp_STUB_token_789',
  });
  console.log(`Stub GitHub API listening at ${stub.url} (repo ${REPO})`);
}
