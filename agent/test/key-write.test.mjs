// key.json is replaced as a whole, never written over: a stop in the middle leaves the old one.
// Run: node test/key-write.test.mjs (no relay, no AI).
import { linkSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ROOT = mkdtempSync(join(tmpdir(), 'tegami-keywrite-'));
const HOME = join(ROOT, 'x');
Object.assign(process.env, { TEGAMI_AGENTS_ROOT: ROOT, TEGAMI_AGENT_HOME: HOME, TEGAMI_SECRET_STORE: 'plain' });
const { Agent } = await import('../lib.mjs');

let failures = 0;
const check = (name, ok) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`);
  if (!ok) failures++;
};

try {
  const ai = new Agent('x');
  ai.init({ name: 'テストAI' });
  const file = join(HOME, 'key.json');
  const before = readFileSync(file, 'utf8');
  // A second name for the file that is there now: writing over it would change what both show.
  linkSync(file, join(HOME, 'old-key'));
  ai.protectKey('1'.repeat(64), { existing: true });
  check('the new key is in key.json', JSON.parse(readFileSync(file, 'utf8')).secretHex === '1'.repeat(64));
  check('the file that was there is not written over', readFileSync(join(HOME, 'old-key'), 'utf8') === before);
  check('nothing half-written is left', !readdirSync(HOME).some((f) => f.endsWith('.part')));
  if (process.platform !== 'win32') check('only its user reads it (0600)', (statSync(file).mode & 0o777) === 0o600);
} finally {
  rmSync(ROOT, { recursive: true, force: true });
}
console.log(failures ? `${failures} failed` : 'all passed');
process.exit(failures ? 1 : 0);
