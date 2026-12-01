// The old Task Scheduler registrations (old-tasks.js) with a stand-in for schtasks, taskkill and PowerShell.
// Run: node test/old-tasks.test.mjs
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { makeOldTasks, parseTasks } = createRequire(import.meta.url)('../old-tasks.js');

let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`ok   ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${name}\n     ${e.message}`);
  }
}
const assert = (c, m) => {
  if (!c) throw new Error(m);
};

await test('parseTasks: only "Tegami agent <id>" at the top, once each (other tasks and other folders are not named)', () => {
  const csv = [
    '"\\Tegami agent ichi","N/A","Ready"',
    '"\\Tegami agent ni-2","7/1/2026 9:00:00 AM","Running"',
    '"\\Tegami agent ichi","N/A","Ready"',
    '"\\Tegami agent Bad Name","N/A","Ready"',
    '"\\Microsoft\\Tegami agent x","N/A","Ready"',
    '"\\Other","N/A","Ready"',
    '',
  ].join('\r\n');
  const ids = parseTasks(csv);
  assert(JSON.stringify(ids) === '["ichi","ni-2"]', JSON.stringify(ids));
});

await test('not Windows: nothing is looked for', async () => {
  let ran = 0;
  const t = makeOldTasks({ run: async () => (ran++, { ok: true, out: '' }), agentsRoot: tmpdir(), platform: 'darwin' });
  assert((await t.list()).length === 0 && ran === 0, 'it asked schtasks');
});

await test('remove: ends and deletes each task, ends the old runner and watcher only when they are agent.mjs, and leaves the own watcher of the app', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tegami-old-'));
  try {
    for (const id of ['ichi', 'ni']) mkdirSync(join(root, id));
    writeFileSync(join(root, 'ichi', 'keep.pid'), '4001'); // the old runner
    writeFileSync(join(root, 'ichi', 'watch.pid'), '4002'); // an old watcher
    writeFileSync(join(root, 'ni', 'keep.pid'), '4003'); // a number that belongs to some other program now
    writeFileSync(join(root, 'ni', 'watch.pid'), '4004'); // the gateway of the app
    const calls = [];
    const gone = new Set();
    const run = async (file, args) => {
      calls.push([file, ...args].join(' '));
      if (file === 'schtasks' && args[0] === '/query') return { ok: true, out: '"\\Tegami agent ichi","N/A","Ready"\r\n"\\Tegami agent ni","N/A","Ready"\r\n' };
      if (file === 'powershell') return { ok: true, out: args.at(-1).includes('ProcessId=4003') ? 'C:\\Windows\\notepad.exe' : 'node.exe C:\\agent\\agent.mjs keep --agent x' };
      if (file === 'taskkill') gone.add(Number(args[1]));
      return { ok: true, out: '' };
    };
    const t = makeOldTasks({ run, agentsRoot: root, platform: 'win32', isOurs: (id) => id === 'ni', isAlive: (p) => !gone.has(p), wait: async () => {} });
    const r = await t.remove();
    assert(JSON.stringify(r) === '{"removed":["ichi","ni"],"failed":[]}', JSON.stringify(r));
    for (const c of ['schtasks /end /tn Tegami agent ichi', 'schtasks /delete /tn Tegami agent ichi /f', 'schtasks /delete /tn Tegami agent ni /f', 'taskkill /PID 4001 /T /F', 'taskkill /PID 4002 /T /F']) assert(calls.includes(c), `missing: ${c}`);
    assert(!calls.includes('taskkill /PID 4003 /T /F'), 'ended a process that is not agent.mjs');
    assert(!calls.includes('taskkill /PID 4004 /T /F'), 'ended the watcher of the app');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

await test('remove: a task that cannot be deleted is reported, and its watcher is left', async () => {
  const run = async (file, args) => (file === 'schtasks' && args[0] === '/query' ? { ok: true, out: '"\\Tegami agent ichi","N/A","Ready"\r\n' } : { ok: !(file === 'schtasks' && args[0] === '/delete'), out: '' });
  const t = makeOldTasks({ run, agentsRoot: tmpdir(), platform: 'win32', wait: async () => {} });
  const r = await t.remove();
  assert(JSON.stringify(r) === '{"removed":[],"failed":["ichi"]}', JSON.stringify(r));
});

console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exit(failed ? 1 : 0);
