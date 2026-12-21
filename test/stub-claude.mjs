// Local stand-in for the Claude Code scheduled-task fire endpoint.
// Usage: import { startStub } from './stub-claude.mjs'
//   or:  node test/stub-claude.mjs   (listens on PORT or a free port and prints its URL)
// It accepts any path, so tests can use a URL with a secret-looking path and check it never leaks.
import http from 'node:http';
import { pathToFileURL } from 'node:url';

export const SESSION_URL = 'https://claude.ai/code/session_test';

const EXPECTED = {
  'anthropic-beta': 'experimental-cc-routine-2026-04-01',
  'anthropic-version': '2023-06-01',
};

function send(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

const fail = (res, status, message) => send(res, status, { error: { message } });

export function startStub({ port = 0, token = 'tok_SMOKE_secret_123', path = '/fire' } = {}) {
  const requests = []; // { method, path, headers, body } for each request received
  // 'ok' | 'fail' (500 with message) | 'text500' (non-JSON 500) | 'echo' (500 echoing the token)
  // | 'nourl' (200 without claude_code_session_url) | 'slow' (never answers in time)
  let mode = 'ok';

  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      let body = null;
      try { body = JSON.parse(raw); } catch {}
      requests.push({ method: req.method, path: req.url, headers: req.headers, body });

      if (req.method !== 'POST') return fail(res, 405, 'Use POST');
      if (req.headers.authorization !== `Bearer ${token}`) return fail(res, 401, 'Bad token');
      for (const [name, value] of Object.entries(EXPECTED)) {
        if (req.headers[name] !== value) return fail(res, 400, `Bad ${name} header`);
      }
      if (!String(req.headers['content-type'] || '').startsWith('application/json')) {
        return fail(res, 400, 'Bad content-type header');
      }
      if (!body || typeof body.text !== 'string') return fail(res, 400, 'Body needs string "text"');
      if (mode === 'fail') return fail(res, 500, 'stub failure');
      if (mode === 'echo') return fail(res, 500, `bad token ${token}`);
      if (mode === 'text500') { res.writeHead(500, { 'Content-Type': 'text/plain' }); return res.end('oops'); }
      if (mode === 'nourl') return send(res, 200, { type: 'routine_fire' });
      if (mode === 'slow') return; // left hanging; the console times out
      send(res, 200, { type: 'routine_fire', claude_code_session_url: SESSION_URL });
    });
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      const url = `http://127.0.0.1:${server.address().port}${path}`;
      resolve({
        url,
        requests,
        setMode: (m) => { mode = m; },
        close: () => new Promise((r) => { server.close(() => r()); server.closeAllConnections?.(); }),
      });
    });
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const stub = await startStub({
    port: Number(process.env.PORT) || 0,
    token: process.env.CLAUDE_FIRE_TOKEN || 'tok_SMOKE_secret_123',
  });
  console.log(`Stub Claude fire endpoint listening at ${stub.url}`);
}
