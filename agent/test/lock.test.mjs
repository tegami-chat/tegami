// The lock file of a watcher holds a process number, and that number is given out again: a program
// that started after the lock was written is not the watcher. Run: node test/lock.test.mjs
import { execFileSync, spawn } from 'node:child_process';
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { startedAt } from '../backends.mjs';
import * as gateway from '../gateway.mjs';

const { pidIn } = gateway;

let failures = 0;
const check = (name, ok) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`);
  if (!ok) failures++;
};

const DIR = mkdtempSync(join(tmpdir(), 'tegami-lock-'));
const lock = join(DIR, 'watch.pid');
const other = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 600000)'], { stdio: 'ignore' });
const spawned = Date.now();
// A time in the past counts from the program's start: a busy computer takes long to reach each check.
const written = (secondsAgo) => {
  writeFileSync(lock, String(other.pid));
  const at = new Date(secondsAgo ? spawned - secondsAgo * 1000 : Date.now());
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
      const children = [0, 1, 2, 3].map(() => spawn(process.execPath, [child, lock], { stdio: ['ignore', 'pipe', 'pipe'] }));
      const closed = children.map((c) => new Promise((r) => c.once('close', (code, signal) => r({ code, signal }))));
      const said = await Promise.all(
        children.map((c, i) => {
          let err = '';
          c.stderr.on('data', (d) => (err += d));
          return new Promise((r) => {
            c.stdout.once('data', (d) => r(String(d).trim()));
            // close: everything it wrote has arrived.
            closed[i].then(({ code, signal }) => r(`failed: exit ${code}, signal ${signal}, ${err}`));
          });
        }),
      );
      took = Math.max(took, said.filter((s) => s === 'took').length);
      for (const s of said) if (s.startsWith('failed')) console.log(s);
      if (said.some((s) => s.startsWith('failed')) || !said.includes('took')) took = 99;
      for (const c of children) c.kill();
      await Promise.all(closed);
    }
    check(`${what}, four starts at once: only one takes it`, took === 1);
  }
  // Just made and not yet written: another start is taking it.
  writeFileSync(lock, '');
  const { createGateway } = await import('../gateway.mjs');
  check('a lock being written is not taken over', createGateway({}).takeLock(lock) === false);
  writeFileSync(lock, String(other.pid));

  // The clock set forward looks like a boot after the file was written.
  const uptime = os.uptime;
  const jumped = (on) => {
    os.uptime = on ? () => 0 : uptime;
    syncBuiltinESMExports();
  };
  written(0);
  await new Promise((r) => setTimeout(r, 50));
  jumped(true);
  check('the clock set forward: the watcher that wrote the lock still runs', pidIn(lock) === other.pid);
  written(30);
  check('a left-over lock from before the boot, its number taken by a later program: not running', pidIn(lock) === null);

  // Linux moves the start times it reports with the clock: the boot and the start tick are noted beside the lock.
  const proc = join(DIR, 'proc');
  const fake = (boot, tick) => {
    mkdirSync(join(proc, String(other.pid)), { recursive: true });
    mkdirSync(join(proc, 'sys/kernel/random'), { recursive: true });
    writeFileSync(join(proc, 'sys/kernel/random/boot_id'), `${boot}\n`);
    writeFileSync(join(proc, String(other.pid), 'stat'), `${other.pid} (a ) name) S ${'0 '.repeat(18)}${tick} 0 0\n`);
  };
  fake('boot-a', 500);
  written(3600);
  gateway.noteStart?.(lock, other.pid, proc);
  const { mtime: at } = statSync(lock);
  if (gateway.noteStart) utimesSync(join(DIR, 'watch.start'), at, at);
  check('the same boot and start tick: the writer, whatever the clock says', pidIn(lock, proc) === other.pid);
  jumped(false);
  written(0);
  gateway.noteStart?.(lock, other.pid, proc);
  fake('boot-a', 900);
  check('another start tick: another program', pidIn(lock, proc) === null);
  fake('boot-b', 500);
  check('another boot: another program', pidIn(lock, proc) === null);
  const old = new Date(Date.now() - 60_000);
  if (gateway.noteStart) utimesSync(join(DIR, 'watch.start'), old, old);
  check('a note from another writing of the lock is not used', pidIn(lock, proc) === other.pid);
  rmSync(join(DIR, 'watch.start'), { force: true });
  check('no note (an older version): as before', pidIn(lock, proc) === other.pid);

  // A system program may not let Get-Process read when it started; the number must not count as the
  // watcher for ever.
  if (process.platform === 'win32') {
    const [pid, started] = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', "$p = Get-CimInstance Win32_Process -Filter \"Name='csrss.exe'\" | Select-Object -First 1; \"$($p.ProcessId) $([DateTimeOffset]::new($p.CreationDate.ToUniversalTime(),[TimeSpan]::Zero).ToUnixTimeMilliseconds())\""],
      { encoding: 'utf8' },
    ).trim().split(' ').map(Number);
    const at = startedAt(pid);
    check('a system program: when it started is read', at !== null && Math.abs(at - started) < 2000);
    writeFileSync(lock, String(pid));
    const before = new Date(started - 60_000);
    utimesSync(lock, before, before);
    os.uptime = () => 1e9;
    syncBuiltinESMExports();
    check('a system program that started after the lock was written: not running', pidIn(lock) === null);
    os.uptime = uptime;
    syncBuiltinESMExports();
  }

  // A start that was killed just now leaves its turn file behind: waited out, not "already running".
  rmSync(lock, { force: true });
  writeFileSync(`${lock}.claim`, '');
  check('a turn file left just now by a killed start: waited out, then taken', createGateway({}).takeLock(lock) === true);
  // A start that has its turn now and becomes the watcher.
  rmSync(lock, { force: true });
  writeFileSync(`${lock}.claim`, '');
  const winner = spawn(process.execPath, ['-e', `const fs = require('node:fs'); setTimeout(() => { fs.writeFileSync(${JSON.stringify(lock)}, '${other.pid}'); fs.rmSync(${JSON.stringify(`${lock}.claim`)}); }, 300)`], { stdio: 'ignore' });
  check('another start takes it while this one waits: refused', createGateway({}).takeLock(lock) === false && pidIn(lock) === other.pid);
  await new Promise((r) => (winner.exitCode === null ? winner.once('exit', r) : r()));
  writeFileSync(lock, String(other.pid));

  // Another program (Windows: a virus check, a backup) can have a left-over file open for a moment.
  if (process.platform === 'win32') {
    const hold = async (file, ms) => {
      const holder = spawn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', `$f=[IO.File]::Open('${file}','Open','Read','Read'); 'held'; Start-Sleep -Milliseconds ${ms}; $f.Close()`],
        { stdio: ['ignore', 'pipe', 'ignore'] },
      );
      await new Promise((r) => holder.stdout.once('data', r));
      return holder;
    };
    const take = () => {
      try {
        return createGateway({}).takeLock(lock);
      } catch (e) {
        return e.code;
      }
    };
    for (const [what, file] of [['claim', `${lock}.claim`], ['lock', lock]]) {
      // A busy computer keeps a file for a second: PowerShell itself adds 0.1 to 0.4 s to the time asked for.
      for (const [how, ms] of [['for a second', 800], ['for long', 8000]]) {
        rmSync(lock, { force: true });
        writeFileSync(file, '999999');
        const before = new Date(Date.now() - 30_000);
        utimesSync(file, before, before);
        const holder = await hold(file, ms);
        const got = take();
        if (ms < 1000) check(`a left-over ${what} held open ${how}: taken`, got === true);
        else check(`a left-over ${what} held open ${how}: an error, not "running"`, typeof got === 'string');
        holder.kill();
        await new Promise((r) => holder.once('exit', r));
        rmSync(lock, { force: true });
        rmSync(`${lock}.claim`, { force: true });
      }
    }

    // The turn has one time limit, not one for each thing done in it: the holder starts after this
    // start has looked at the lock, and keeps it 1.5 s of the turn from being read and 1.5 s more
    // from being removed.
    const waitThenTake = async (script) => {
      writeFileSync(lock, '999999');
      const before = new Date(Date.now() - 30_000);
      utimesSync(lock, before, before);
      const holder = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { stdio: ['ignore', 'pipe', 'ignore'] });
      await new Promise((r) => holder.stdout.once('data', r));
      writeFileSync(`${lock}.claim`, '');
      const nearlyOld = new Date(Date.now() - 2000);
      utimesSync(`${lock}.claim`, nearlyOld, nearlyOld);
      const got = take();
      if (holder.exitCode === null) await new Promise((r) => holder.once('exit', r));
      // Only now: the holder empties the lock for a moment before it writes its number.
      const left = existsSync(lock) ? readFileSync(lock, 'utf8') : null;
      rmSync(lock, { force: true });
      rmSync(`${lock}.claim`, { force: true });
      return { got, left };
    };
    const long = await waitThenTake(`'held'; Start-Sleep -Milliseconds 300; $a=[IO.File]::Open('${lock}','Open','Read','None'); Start-Sleep -Milliseconds 2200; $a.Close(); $b=[IO.File]::Open('${lock}','Open','Read','Read'); Start-Sleep -Milliseconds 1500; $b.Close()`);
    check('held for reading and then for removing, over 2 s together: an error', typeof long.got === 'string');
    // Another program writes the lock while the removal is tried again: it is not removed.
    const changed = await waitThenTake(`$f=[IO.File]::Open('${lock}','Open','ReadWrite','ReadWrite'); 'held'; Start-Sleep -Milliseconds 1500; $b=[Text.Encoding]::ASCII.GetBytes('${other.pid}'); $f.SetLength(0); $f.Write($b,0,$b.Length); $f.Flush(); Start-Sleep -Milliseconds 500; $f.Close()`);
    check('the lock changed while its removal was tried again: left alone, refused', changed.got === false && changed.left === String(other.pid));

    // Stopped for longer than a turn lasts (the computer slept): the turn may be another's now.
    writeFileSync(lock, '999999');
    const before = new Date(Date.now() - 30_000);
    utimesSync(lock, before, before);
    const { statSync: stat } = fs;
    const { now } = Date;
    let slept = 0;
    Date.now = () => now() + slept;
    fs.statSync = (file, ...rest) => {
      if (file === lock && existsSync(`${lock}.claim`)) slept = 10_000;
      return stat(file, ...rest);
    };
    syncBuiltinESMExports();
    const late = take();
    fs.statSync = stat;
    Date.now = now;
    syncBuiltinESMExports();
    check('stopped past its turn: nothing is changed, an error', typeof late === 'string' && readFileSync(lock, 'utf8') === '999999');
    rmSync(`${lock}.claim`, { force: true });
  }

  // The clock was set back a little: the turn file seems to be from 2 seconds ahead.
  rmSync(lock, { force: true });
  writeFileSync(`${lock}.claim`, '');
  const ahead = new Date(Date.now() + 2000);
  utimesSync(`${lock}.claim`, ahead, ahead);
  check('a turn file from 2 seconds ahead: waited out, then taken', createGateway({}).takeLock(lock) === true);
  rmSync(`${lock}.claim`, { force: true });

  // How long to go on waiting is not told by the clock, which can be set back again and again.
  if (process.platform === 'win32') {
    writeFileSync(lock, '999999');
    const before = new Date(Date.now() - 30_000);
    utimesSync(lock, before, before);
    const holder = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `$f=[IO.File]::Open('${lock}','Open','Read','Read'); 'held'; Start-Sleep -Milliseconds 8000; $f.Close()`], { stdio: ['ignore', 'pipe', 'ignore'] });
    await new Promise((r) => holder.stdout.once('data', r));
    const { now } = Date;
    const stopped = now();
    Date.now = () => stopped;
    let got;
    try {
      got = createGateway({}).takeLock(lock);
    } catch (e) {
      got = e.code;
    }
    Date.now = now;
    check('the clock does not move: the wait for a held file still ends', typeof got === 'string');
    holder.kill();
    await new Promise((r) => holder.once('exit', r));
    rmSync(`${lock}.claim`, { force: true });
  }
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
