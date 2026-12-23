// A stop.json that is there but cannot be read, or is not what this program writes, means stopped.
// Run: node test/stop-file.test.mjs (no relay, no AI).
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ROOT = mkdtempSync(join(tmpdir(), 'tegami-stopfile-'));
Object.assign(process.env, { TEGAMI_AGENTS_ROOT: ROOT, TEGAMI_AGENT_HOME: join(ROOT, 'x'), TEGAMI_SECRET_STORE: 'plain' });
const { Agent } = await import('../lib.mjs');

let failures = 0;
const check = (name, ok) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`);
  if (!ok) failures++;
};
const now = () => Math.floor(Date.now() / 1000);

try {
  const ai = new Agent('x');
  ai.init({ name: 'テストAI' });
  const file = join(process.env.TEGAMI_AGENT_HOME, 'stop.json');
  check('no stop.json: not stopped', !ai.stopped && !ai.stopUnreadable);
  for (const [what, text] of [['empty', ''], ['cut off', '{"stopped":true,"ap'], ['null', 'null'], ['another shape', '[1]'], ['an empty object', '{}'], ['a side that is not a record', '{"app":1}']]) {
    writeFileSync(file, text);
    utimesSync(file, now() - 100, now() - 100);
    check(`${what}: stopped, as the app's stop, and it says why`, ai.stopped && ai.stoppedByApp && ai.stopUnreadable && ai.wasStopped(now()));
    ai.setStopped(false, now(), 'this computer');
    check(`${what}: this computer's resume does not end it`, ai.stopped);
    ai.setStopped(false, now() - 500);
    check(`${what}: nor does an old resume of the app delivered again`, ai.stopped && ai.stopUnreadable);
    ai.setStopped(false, now());
    const kept = JSON.parse(readFileSync(file, 'utf8'));
    check(`${what}: the app's resume ends it and writes a good file`, !ai.stopped && !ai.stopUnreadable && kept.app.stopped === false);
    rmSync(file);
  }
  mkdirSync(file);
  check('a stop.json that cannot be opened: stopped', ai.stopped && ai.stopUnreadable);
  rmSync(file, { recursive: true });
  writeFileSync(file, JSON.stringify({ stopped: false, at: 5, by: 'owner' }));
  check('an older good file is still read', !ai.stopped && !ai.stopUnreadable);
} finally {
  rmSync(ROOT, { recursive: true, force: true });
}
console.log(failures ? `${failures} failed` : 'all passed');
process.exit(failures ? 1 : 0);
