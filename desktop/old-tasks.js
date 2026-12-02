// Old Task Scheduler registrations (Windows). Earlier versions of tegami-agent registered one
// task per AI friend, "Tegami agent <id>" (agent/agent.mjs `autostart on`), which ran the gateway
// at sign-in. The desktop app runs the gateways now; while such a task stays, the gateway of the
// app finds the old watcher and gives up (exit code 3, status "other").
//
// Nothing here runs by itself: the AI screen asks `list`, and `remove` runs only when the person
// presses the button. `run(file, args)` -> { ok, out } is given by the caller (tests use a stand-in).

const { execFile } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const NAME = /^[a-z0-9][a-z0-9-]*$/;
const taskName = (id) => `Tegami agent ${id}`;

/** The real runner. Output is read as latin1: the task names are ASCII, other columns may be in the system codepage. */
function realRun(file, args) {
  return new Promise((resolve) => {
    execFile(file, args, { encoding: 'buffer', windowsHide: true, timeout: 20_000 }, (err, out) => resolve({ ok: !err, out: Buffer.from(out ?? '').toString('latin1') }));
  });
}

/** The AI friend ids of the old tasks in `schtasks /query /fo csv /nh` output (first column: "\Tegami agent <id>"). */
function parseTasks(csv) {
  const ids = [];
  for (const line of String(csv).split(/\r?\n/)) {
    const id = /^"\\Tegami agent ([^"]+)"/.exec(line)?.[1];
    if (id && NAME.test(id) && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/**
 * agentsRoot: the folder of the AI friends. isOurs(id): the app's own gateway of that friend runs
 * (its watch.pid is then not an old watcher). platform: tests may say 'win32'.
 */
function makeOldTasks({ run = realRun, agentsRoot, isOurs = () => false, platform = process.platform, isAlive = alive, wait = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  async function list() {
    if (platform !== 'win32') return [];
    const r = await run('schtasks', ['/query', '/fo', 'csv', '/nh']);
    return r.ok ? parseTasks(r.out) : [];
  }

  const pidOf = (id, file) => {
    try {
      const n = Number(fs.readFileSync(path.join(agentsRoot, id, file), 'utf8'));
      return Number.isInteger(n) && n > 0 && n !== process.pid ? n : 0;
    } catch {
      return 0;
    }
  };

  /** Ends the old watcher of one friend (keep.pid: the old runner; watch.pid unless it is the app's own). Returns the pids asked to end. */
  async function endWatchers(id) {
    const pids = [pidOf(id, 'keep.pid'), isOurs(id) ? 0 : pidOf(id, 'watch.pid')].filter((p) => p && isAlive(p));
    const ended = [];
    for (const pid of pids) {
      // A number left in a file may belong to another program by now: only an agent.mjs process is ended.
      const cmd = await run('powershell', ['-NoProfile', '-NonInteractive', '-Command', `(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CommandLine`]);
      if (!cmd.ok || !/agent\.mjs/.test(cmd.out)) continue;
      if ((await run('taskkill', ['/PID', String(pid), '/T', '/F'])).ok) ended.push(pid);
    }
    return ended;
  }

  /** Ends and deletes the old tasks (those found now), ends their watchers, and waits for them to go. Returns { removed, failed } (ids). */
  async function remove() {
    const ids = await list();
    const removed = [];
    const failed = [];
    const pids = [];
    for (const id of ids) {
      await run('schtasks', ['/end', '/tn', taskName(id)]); // may fail: not running now
      const r = await run('schtasks', ['/delete', '/tn', taskName(id), '/f']);
      (r.ok ? removed : failed).push(id);
      if (r.ok) pids.push(...(await endWatchers(id)));
    }
    for (let i = 0; i < 25 && pids.some(isAlive); i++) await wait(200);
    return { removed, failed };
  }

  return { list, remove };
}

module.exports = { makeOldTasks, parseTasks, taskName, realRun };
