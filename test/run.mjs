// `npm test`: runs every test/*.test.mjs with node's built-in test runner (no dependencies).
// Works on Node 18+ (which has no glob support in `node --test`).
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const dir = fileURLToPath(new URL('.', import.meta.url));
const files = readdirSync(dir).filter((f) => f.endsWith('.test.mjs')).sort().map((f) => dir + f);
const only = process.argv.slice(2); // e.g. `npm test -- github` runs test/github.test.mjs only
const chosen = only.length ? files.filter((f) => only.some((o) => f.includes(o))) : files;

const r = spawnSync(process.execPath, ['--test', ...chosen], { stdio: 'inherit' });
process.exit(r.status ?? 1);
