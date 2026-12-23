// macOS and Linux: the shell of a command can die first and leave what it started seconds later. On
// Linux that is told by a mark in its environment, never by the group's number alone.
// Run: node test/leftover-group.test.mjs  (the run with real programs needs Linux)
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as backends from '../backends.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const check = (name, ok) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`);
  if (!ok) failures++;
};
const DIR = mkdtempSync(join(tmpdir(), 'tegami-group-'));

// The process that asks the AI and is then killed.
if (process.argv[2] === 'ask') {
  await backends.makeResponder({ dir: process.argv[3], config: { type: 'command' }, command: 'sleep 4; sleep 61 & wait', system: 'S', draftSystem: 'D' })('x', { draft: true });
  process.exit(0);
}

try {
  const proc = join(DIR, 'proc');
  mkdirSync(join(proc, '7'), { recursive: true });
  writeFileSync(join(proc, '7', 'environ'), 'A=1\0TEGAMI_RUN=12:ai\0B=2\0');
  const carries = (pid, mark) => !!backends.carries?.(pid, mark, proc);
  check('the mark is read from the environment', carries(7, '12:ai'));
  check('another mark, or an environment that cannot be read: not ours', !carries(7, '1:ai') && !carries(7, '12:a') && !carries(8, '12:ai'));

  if (process.platform === 'linux') {
    const stat = (pid) => {
      try {
        const f = readFileSync(`/proc/${pid}/stat`, 'utf8').split(')').pop().trim().split(' ');
        return { state: f[0], group: Number(f[2]) };
      } catch {
        return null;
      }
    };
    // Read once: the program can end between two readings.
    const running = (pid) => (stat(pid)?.state ?? 'Z') !== 'Z';
    const members = (group) => readdirSync('/proc').map(Number).filter((p) => {
      const s = p && p !== group ? stat(p) : null;
      return s?.group === group && s.state !== 'Z';
    });
    const until = async (pred) => {
      for (let i = 0; i < 100 && !pred(); i++) await sleep(100);
    };
    const notes = (dir) => readdirSync(dir).map((f) => Number(/^running\.(\d+)\.pid$/.exec(f)?.[1])).filter(Boolean);
    const commandLine = (p) => readFileSync(`/proc/${p}/cmdline`, 'utf8').split('\0').join(' ').trim();

    // Ours: the shell dies with the watcher, what it started 4 seconds later goes on.
    const friend = join(DIR, 'ai');
    mkdirSync(friend);
    const watcher = spawn(process.execPath, [process.argv[1], 'ask', friend], { stdio: 'ignore' });
    await until(() => notes(friend).length === 1);
    const [shell] = notes(friend);
    await until(() => members(shell).some((p) => commandLine(p) === 'sleep 61'));
    const late = members(shell).find((p) => commandLine(p) === 'sleep 61');
    watcher.kill('SIGKILL');
    await new Promise((r) => watcher.once('exit', r));
    process.kill(shell, 'SIGKILL');
    await until(() => !running(shell));
    backends.stopLeftovers(friend);
    await until(() => !running(late));
    check('what the dead shell had started later is stopped', !!late && !running(late));
    if (late && running(late)) process.kill(late, 'SIGKILL');

    // Not ours: a group with the noted number, started after the note, without the mark.
    const other = spawn('sleep 62 & wait', { shell: true, detached: true, stdio: 'ignore' });
    await until(() => members(other.pid).length === 1);
    const [stranger] = members(other.pid);
    other.kill('SIGKILL');
    await new Promise((r) => other.once('exit', r));
    const note = join(friend, `running.${other.pid}.pid`);
    writeFileSync(note, String(watcher.pid));
    const before = new Date(Date.now() - 30_000);
    utimesSync(note, before, before);
    backends.stopLeftovers(friend);
    await sleep(500);
    check('a later group with the same number, not marked, goes on', running(stranger));
    if (running(stranger)) process.kill(stranger, 'SIGKILL');
  }
} finally {
  rmSync(DIR, { recursive: true, force: true });
}
console.log(failures ? `${failures} failed` : 'all passed');
process.exit(failures ? 1 : 0);
