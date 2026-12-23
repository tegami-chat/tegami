// The lock file of a watcher holds a process number, and that number is given out again: a program
// that started after the lock was written is not the watcher. Run: node test/lock.test.mjs
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
  other.kill();
  await new Promise((r) => other.once('exit', r));
  check('a program that ended: not running', pidIn(lock) === null);
} finally {
  other.kill();
  rmSync(DIR, { recursive: true, force: true });
}
console.log(failures ? `${failures} failed` : 'all passed');
process.exit(failures ? 1 : 0);
