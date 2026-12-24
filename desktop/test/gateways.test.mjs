// The gateway manager (gateways.js) with stand-in processes: it starts one process per AI
// friend, starts again 10 seconds later (here 30 ms), says "trouble" after three quick stops,
// leaves one that exits with code 3 alone, and stops one for good when asked.
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';

const { Gateways } = createRequire(import.meta.url)('../gateways.js');

let failures = 0;
const check = (name, ok) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`);
  if (!ok) failures++;
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const procs = [];
class Fake extends EventEmitter {
  constructor(args, options) {
    super();
    this.args = args;
    this.options = options;
    this.messages = [];
    this.killed = false;
    this.obeys = true;
  }
  postMessage(m) {
    this.messages.push(m);
    if (m.type === 'stop' && this.obeys) setTimeout(() => this.emit('exit', 0), 5);
  }
  kill() {
    this.killed = true;
    this.emit('exit', 1);
  }
}
const fork = (script, args, options) => {
  const p = new Fake(args, { script, ...options });
  procs.push(p);
  return p;
};
let pathNow = 'one';
const make = () => new Gateways({ script: '/agent/agent.mjs', fork, env: () => ({ PATH: pathNow }), logFor: (id) => `/log/${id}.log`, delay: 30, quick: 200, limit: 3, grace: 60 });

{
  const g = make();
  const changes = [];
  g.on('change', (id, s) => changes.push(`${id}:${s}`));
  g.start('a');
  g.start('b');
  g.start('a');
  check('one process per AI friend, and a second start does nothing', procs.length === 2 && g.statusOf('a') === 'running' && g.statusOf('b') === 'running');
  check('each gets its own name, the log file and the environment', procs[0].args.join(' ') === 'watch --agent a --log /log/a.log' && procs[1].args[2] === 'b' && procs[0].options.env.PATH === 'one');

  // One falls; the other is not touched; it starts again after the delay, with the PATH read again.
  pathNow = 'two';
  procs[0].emit('exit', 1);
  check('one that falls waits, and the other keeps running', g.statusOf('a') === 'waiting' && g.statusOf('b') === 'running');
  await wait(80);
  check('it starts again by itself, with the environment read again', procs.length === 3 && procs[2].args[2] === 'a' && procs[2].options.env.PATH === 'two' && g.statusOf('a') === 'running');

  // Stopping one: asked by a message, and kept stopped.
  await g.stop('b');
  check('stop asks the process to leave and keeps it stopped (no start again)', procs[1].messages[0]?.type === 'stop' && g.statusOf('b') === 'stopped');
  await wait(80);
  check('a stopped one is not started again', procs.length === 3 && g.statusOf('b') === 'stopped');
  g.start('b');
  check('start runs it again', procs.length === 4 && g.statusOf('b') === 'running');

  // A process that does not leave when asked is killed after the grace time.
  procs[3].obeys = false;
  await g.stop('b');
  check('one that does not leave is killed after the grace time', procs[3].killed && g.statusOf('b') === 'stopped');

  // Three quick stops in a row: trouble (and still tried again).
  const before = procs.length;
  procs[2].emit('exit', 1);
  await wait(50);
  procs.at(-1).emit('exit', 1);
  await wait(50);
  procs.at(-1).emit('exit', 1);
  check('three quick stops in a row are trouble', g.statusOf('a') === 'trouble');
  await wait(50);
  check('trouble is still tried again', procs.length > before + 2 && g.statusOf('a') === 'trouble');
  await g.stopAll();
  check('stopAll stops them all', g.statusOf('a') === 'stopped' && g.statusOf('b') === 'stopped');
  check('changes were told', changes.includes('a:waiting') && changes.includes('a:trouble') && changes.includes('b:stopped'));
}

{
  const g = make();
  g.start('c');
  procs.at(-1).emit('exit', 3);
  await wait(60);
  check('exit code 3 (another watcher runs) is left alone, not started again', g.statusOf('c') === 'other' && procs.filter((p) => p.args[2] === 'c').length === 1);
}

{
  // A process that ran for a good while before it fell counts as one stop, not as trouble.
  const g = new Gateways({ script: 's', fork, delay: 10, quick: 20, limit: 2, grace: 30 });
  g.start('d');
  await wait(40);
  procs.at(-1).emit('exit', 1);
  check('a gateway that ran a while before it fell is only waiting', g.statusOf('d') === 'waiting');
  await wait(30);
  await wait(40);
  procs.at(-1).emit('exit', 1);
  check('and still only waiting the next time', g.statusOf('d') === 'waiting');
  await g.stopAll();
}

{
  const g = make();
  g.start('h');
  const before = procs.length;
  g.hold?.('h'); // its removal began
  await g.stop('h');
  g.start('h');
  g.resume(['h'], ['h']);
  check('one that is being removed is not started', procs.length === before && g.statusOf('h') === 'stopped');
  g.release?.('h'); // the removal failed
  g.start('h');
  check('and can be started again when the removal failed', procs.length === before + 1 && g.statusOf('h') === 'running');
  await g.stopAll();
}
{
  const g = make();
  g.start('i');
  procs.at(-1).emit('exit', 1); // waiting to start again
  g.start('j');
  const running = procs.at(-1);
  const before = procs.length;
  g.drop('i');
  g.drop('j');
  await wait(80);
  check('dropping one cancels its next start', procs.length === before);
  check('and stops its running process', running.messages.some((m) => m.type === 'stop'));
  check('and forgets both', !('i' in g.snapshot()) && !('j' in g.snapshot()) && g.wanted().length === 0);
}

console.log(failures ? `${failures} failed` : 'all passed');
process.exit(failures ? 1 : 0);
