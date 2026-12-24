// One gateway process per AI friend. A gateway is `agent.mjs watch --agent <id>` (the agent folder):
// it answers the messages of one AI friend. Here each runs as its own process, so one that falls
// does not stop the others, and none of them stops the window.
//
// A gateway that stops by itself starts again after `delay` (10 seconds, like `keep`). One that
// stops again and again within `quick` of its start, `limit` times in a row, is in trouble: it is
// still started again, but the status says so (the tray shows it).
//
// This file does not need Electron: `fork(script, args, options)` is given by the caller (main.js
// passes utilityProcess.fork), so it is tested with a stand-in.

const { EventEmitter } = require('node:events');

/** What a person sees: running, waiting (starts again soon), trouble, stopped (by the person), other (another one runs). */
const STATUS = ['running', 'waiting', 'trouble', 'stopped', 'other'];

class Gateways extends EventEmitter {
  /**
   * script: the agent.mjs to run. fork: (script, args, { env, ... }) -> a process with
   * on('spawn' | 'exit'), postMessage and kill. env: () -> the environment for a start (read each
   * time, so a PATH changed since is picked up). logFor: id -> the log file of that AI friend.
   */
  constructor({ script, fork, env = () => process.env, logFor, delay = 10_000, quick = 60_000, limit = 3, grace = 6_000 }) {
    super();
    this.script = script;
    this.fork = fork;
    this.env = env;
    this.logFor = logFor;
    this.delay = delay;
    this.quick = quick;
    this.limit = limit;
    this.grace = grace;
    this.items = new Map();
    this.held = new Set(); // being removed: not started
  }

  item(id) {
    let it = this.items.get(id);
    if (!it) {
      it = { id, proc: null, status: 'stopped', failures: 0, startedAt: 0, timer: null, want: false };
      this.items.set(id, it);
    }
    return it;
  }

  statusOf(id) {
    return this.items.get(id)?.status ?? 'stopped';
  }

  snapshot() {
    return Object.fromEntries([...this.items.values()].map((it) => [it.id, it.status]));
  }

  set(it, status) {
    if (it.status === status) return;
    it.status = status;
    this.emit('change', it.id, status);
  }

  /** Starts the gateway of one AI friend (nothing happens when it already runs). */
  start(id) {
    if (this.held.has(id)) return;
    const it = this.item(id);
    it.want = true;
    clearTimeout(it.timer);
    it.timer = null;
    if (it.proc) return;
    it.failures = it.status === 'trouble' ? it.failures : 0;
    this.spawn(it);
  }

  spawn(it) {
    const args = ['watch', '--agent', it.id];
    const log = this.logFor?.(it.id);
    if (log) args.push('--log', log);
    let proc;
    try {
      proc = this.fork(this.script, args, { env: this.env(), serviceName: `Tegami AI ${it.id}`, stdio: 'ignore' });
    } catch {
      return this.ended(it, null, -1);
    }
    it.proc = proc;
    it.startedAt = Date.now();
    this.set(it, it.failures >= this.limit ? 'trouble' : 'running');
    proc.on('exit', (code) => this.ended(it, proc, code));
  }

  ended(it, proc, code) {
    if (proc && it.proc !== proc) return;
    it.proc = null;
    if (!it.want) return this.set(it, 'stopped');
    // Exit code 3: another watcher already runs for this AI friend (the old Task Scheduler one, say).
    if (code === 3) {
      it.want = false;
      return this.set(it, 'other');
    }
    it.failures = Date.now() - it.startedAt < this.quick ? it.failures + 1 : 1;
    this.set(it, it.failures >= this.limit ? 'trouble' : 'waiting');
    it.timer = setTimeout(() => {
      it.timer = null;
      if (it.want && !it.proc) this.spawn(it);
    }, this.delay);
  }

  /** Stops it and keeps it stopped. The process is asked to leave (so it lets go of its lock); after `grace` it is killed. */
  async stop(id) {
    const it = this.items.get(id);
    if (!it) return;
    it.want = false;
    clearTimeout(it.timer);
    it.timer = null;
    const proc = it.proc;
    if (!proc) return this.set(it, 'stopped');
    await new Promise((resolve) => {
      const kill = setTimeout(() => {
        try {
          proc.kill();
        } catch {
          // gone already
        }
      }, this.grace);
      proc.on('exit', () => {
        clearTimeout(kill);
        resolve();
      });
      try {
        proc.postMessage({ type: 'stop' });
      } catch {
        proc.kill();
      }
    });
    this.set(it, 'stopped');
  }

  /** The AI friends that are meant to run right now (running, waiting to start again, or in trouble). */
  wanted() {
    return [...this.items.values()].filter((it) => it.want).map((it) => it.id);
  }

  /** Starts again the ones wanted() gave before they were stopped, those that are still in `listed`. */
  resume(ids, listed) {
    for (const id of ids) if (listed.includes(id)) this.start(id);
  }

  async stopAll() {
    await Promise.all([...this.items.keys()].map((id) => this.stop(id)));
  }

  /** Until release(id) or drop(id), it is not started: its folder is being removed. */
  hold(id) {
    this.held.add(id);
  }

  release(id) {
    this.held.delete(id);
  }

  /** Forgets an AI friend that was removed: what was to start it again is cancelled, and a process that runs is stopped. */
  drop(id) {
    void this.stop(id); // asks the process to leave, and kills it if it does not
    this.held.delete(id);
    this.items.delete(id);
    this.emit('change', id, 'removed');
  }
}

module.exports = { Gateways, STATUS };
