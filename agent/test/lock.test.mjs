// The lock file of a watcher holds a process number, and that number is given out again: a program
// that started after the lock was written is not the watcher. Run: node test/lock.test.mjs
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { pidIn } from '../gateway.mjs';

let failures = 0;
const check = (name, ok) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`);
  if (!ok) failures++;
};

const DIR = mkdtempSync(join(tmpdir(), 'tegami-lock-'));
const lock = join(DIR, 'watch.pid');
const other = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
const written = (secondsAgo) => {
  writeFileSync(lock, String(other.pid));
  const at = new Date(Date.now() - secondsAgo * 1000);
  utimesSync(lock, at, at);
};
try {
  await new Promise((r) => setTimeout(r, 500));
  written(0);
  check('a lock written after its program started: running', pidIn(lock) === other.pid);
  const t = Date.now();
  for (let i = 0; i < 50; i++) pidIn(lock);
  check('asked again and again, it starts no program each time', Date.now() - t < 2000);
  written(30);
  check('a program that started after the lock was written is another one', pidIn(lock) === null);
  written(0);
  check('the lock written again counts again', pidIn(lock) === other.pid);
  // Two starts at once find the same stale lock: each takes a moment to see whose the number is.
  const child = join(DIR, 'take.mjs');
  writeFileSync(
    child,
    `import { createGateway } from ${JSON.stringify(pathToFileURL(join(import.meta.dirname, '../gateway.mjs')).href)};
console.log(createGateway({}).takeLock(process.argv[2]) ? 'took' : 'running');
setInterval(() => {}, 1000);
`,
  );
  for (const [what, stale] of [['a stale lock', true], ['no lock', false]]) {
    let took = 0;
    for (let round = 0; round < 5; round++) {
      if (stale) written(30);
      else rmSync(lock, { force: true });
      const children = [0, 1, 2, 3].map(() => spawn(process.execPath, [child, lock], { stdio: ['ignore', 'pipe', 'inherit'] }));
      const said = await Promise.all(children.map((c) => new Promise((r) => (c.stdout.once('data', (d) => r(String(d).trim())), c.once('exit', () => r('failed'))))));
      took = Math.max(took, said.filter((s) => s === 'took').length);
      if (said.some((s) => s === 'failed') || !said.includes('took')) took = 99;
      for (const c of children) c.kill();
      await Promise.all(children.map((c) => (c.exitCode !== null || c.signalCode !== null ? null : new Promise((r) => c.once('exit', r)))));
    }
    check(`${what}, four starts at once: only one takes it`, took === 1);
  }
  // Just made and not yet written: another start is taking it.
  writeFileSync(lock, '');
  const { createGateway } = await import('../gateway.mjs');
  check('a lock being written is not taken over', createGateway({}).takeLock(lock) === false);
  writeFileSync(lock, String(other.pid));

  other.kill();
  await new Promise((r) => other.once('exit', r));
  check('a program that ended: not running', pidIn(lock) === null);
} finally {
  other.kill();
  rmSync(DIR, { recursive: true, force: true });
}
console.log(failures ? `${failures} failed` : 'all passed');
process.exit(failures ? 1 : 0);
