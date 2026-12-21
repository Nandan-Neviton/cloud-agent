// Local playground: starts the Claude and GitHub stubs plus server.js wired to them.
// `npm run dev` then open http://localhost:3000 and sign in with passcode "dev-passcode".
// Messages you send are printed here instead of reaching Claude. Nothing real is contacted.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startStub } from './stub-claude.mjs';
import { startGithubStub } from './stub-github.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PORT = Number(process.env.PORT) || 3000;
const PASSCODE = process.env.DEV_PASSCODE || 'dev-passcode';
const FIRE_TOKEN = 'dev-fire-token';
const GITHUB_TOKEN = 'dev-github-token';

const claude = await startStub({ token: FIRE_TOKEN });
const github = await startGithubStub({ token: GITHUB_TOKEN, live: true });

// Print each message the console sends to "Claude".
let shown = 0;
setInterval(() => {
  while (shown < claude.requests.length) {
    const text = claude.requests[shown++].body?.text;
    console.log(`\n[stub Claude] received:\n${text}\n`);
  }
}, 300).unref();

const env = {
  ...process.env,
  PORT: String(PORT),
  CONSOLE_PASSCODE: PASSCODE,
  CONSOLE_SESSION_SECRET: 'dev-session-secret-not-for-production-use',
  CLAUDE_FIRE_URL: claude.url,
  CLAUDE_FIRE_TOKEN: FIRE_TOKEN,
  GITHUB_TOKEN,
  GITHUB_REPO: 'acme/widgets',
  GITHUB_API_URL: github.url,
};
const server = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: 'inherit' });

console.log(`Stub Claude: ${claude.url}\nStub GitHub: ${github.url} (repo acme/widgets)`);
console.log(`Open http://localhost:${PORT} and sign in with passcode "${PASSCODE}".`);
console.log('Note: the session cookie is Secure; browsers accept it on http://localhost but not on other http hosts.');
console.log('Stub modes: set GITHUB_MODE=ratelimit|forbidden|error500 to try error screens.');
if (process.env.GITHUB_MODE) github.setMode(process.env.GITHUB_MODE);

const stop = async () => {
  server.kill();
  await Promise.all([claude.close(), github.close()]);
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
server.on('exit', (code) => { console.log(`server.js exited (${code})`); stop(); });
