// The note of a running program (running.<pid>.pid) may be held by another program and refuse to go:
// the reply still ends, and every program is still stopped. Run: node test/held-note.test.mjs
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { endPrograms, makeResponder } from '../backends.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const notes = (dir) => readdirSync(dir).filter((f) => /^running\.\d+\.pid$/.test(f));
// A folder in the note's place cannot be removed as a file is: what a held file does.
const hold = (dir, name) => {
  rmSync(join(dir, name));
  mkdirSync(join(dir, name));
};
const until = async (pred) => {
  for (let i = 0; i < 100 && !pred(); i++) await sleep(100);
};

// The process that runs endPrograms works in the folder it is given, so the test sees what it left.
const DIR = process.argv[3] ?? mkdtempSync(join(tmpdir(), 'tegami-held-'));
const script = join(DIR, 'ai.mjs');
writeFileSync(
  script,
  `import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(join(DIR, 'pids.txt'))}, process.pid + '\\n');
setTimeout(() => console.log('へんじ'), Number(process.argv[2]));
`,
);
const reply = (ms) => makeResponder({ dir: DIR, config: { type: 'command' }, command: `node "${script}" ${ms}`, system: 'S', draftSystem: 'D' })('x', { draft: true });
const pids = () => {
  try {
    return readFileSync(join(DIR, 'pids.txt'), 'utf8').split('\n').filter(Boolean).map(Number);
  } catch {
    return [];
  }
};

// endPrograms is for a process that is about to end, so it runs in one of its own.
if (process.argv[2] === 'end') {
  reply(30_000).catch(() => {});
  reply(30_000).catch(() => {});
  await until(() => pids().length === 2 && notes(DIR).length === 2);
  for (const n of notes(DIR)) hold(DIR, n);
  try {
    endPrograms();
  } catch (e) {
    console.log(`threw ${e.code}`);
    process.exit(2);
  }
  process.exit(0);
}

let failures = 0;
const check = (name, ok) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`);
  if (!ok) failures++;
};
process.on('uncaughtException', (e) => check(`nothing is thrown past the reply (${e.code})`, false));
try {
  const text = reply(1500);
  await until(() => notes(DIR).length === 1);
  hold(DIR, notes(DIR)[0]);
  const got = await Promise.race([text, sleep(8000).then(() => 'never')]);
  check('the reply ends although its note cannot be removed', got === 'へんじ');
  for (const n of notes(DIR)) rmSync(join(DIR, n), { recursive: true });
  rmSync(join(DIR, 'pids.txt'));

  const ends = join(DIR, 'ends');
  mkdirSync(ends);
  writeFileSync(join(ends, 'ai.mjs'), readFileSync(script, 'utf8').replaceAll(JSON.stringify(join(DIR, 'pids.txt')), JSON.stringify(join(ends, 'pids.txt'))));
  const child = spawn(process.execPath, [process.argv[1], 'end', ends], { stdio: ['ignore', 'pipe', 'inherit'] });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  const code = await new Promise((r) => child.once('exit', r));
  check('ending with notes that cannot be removed does not throw', code === 0 && !out);
  const started = readFileSync(join(ends, 'pids.txt'), 'utf8').split('\n').filter(Boolean).map(Number);
  await until(() => !started.some(alive));
  check('and every program is stopped', started.length === 2 && !started.some(alive));
  started.filter(alive).forEach((p) => process.kill(p));
} finally {
  rmSync(DIR, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
}
console.log(failures ? `${failures} failed` : 'all passed');
process.exit(failures ? 1 : 0);
