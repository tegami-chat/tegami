// Ending the app (quit.js) with stand-ins: the gateways stop before the app quits or the installer
// starts, a second quit waits too, "restart to update" installs once, and a failed install leaves
// the app as it was.
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';

const { makeQuit } = createRequire(import.meta.url)('../quit.js');

let failures = 0;
const check = (name, ok) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`);
  if (!ok) failures++;
};
const settle = () => new Promise((r) => setImmediate(r));

/** A quit with stand-ins. finish() ends the running stop of the gateways. */
function setup({ withGateways = true, install, ...limits } = {}) {
  const calls = [];
  let done = () => {};
  const gateways = {
    wanted: () => [],
    stopAll: () => {
      calls.push('stopAll');
      return new Promise((r) => (done = r));
    },
  };
  const state = { quitting: false };
  const q = makeQuit({
    gateways: () => (withGateways ? gateways : null),
    quit: () => calls.push('quit'),
    install: () => {
      calls.push('install');
      install?.(q);
    },
    setQuitting: (v) => (state.quitting = v),
    resume: () => calls.push('resume'),
    ...limits,
  });
  const ask = () => {
    let held = false;
    q.beforeQuit({ preventDefault: () => (held = true) });
    return held;
  };
  return { q, calls, state, ask, finish: async () => (done(), await settle()) };
}
const is = (calls, ...want) => calls.join() === want.join();
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

{
  const t = setup();
  check('a quit is held while the gateways stop', t.ask() === true);
  check('a second quit is held too', t.ask() === true && is(t.calls, 'stopAll'));
  await t.finish();
  check('then the app quits once, after the stop', is(t.calls, 'stopAll', 'quit'));
  check('and that quit goes through', t.ask() === false);
}
{
  const t = setup();
  void t.q.restart();
  void t.q.restart();
  await settle();
  check('restart to update: the installer waits for the gateways', is(t.calls, 'stopAll') && t.state.quitting);
  check('a quit meanwhile is held', t.ask() === true);
  await t.finish();
  check('clicked twice, it installs once, after the stop', is(t.calls, 'stopAll', 'install', 'quit'));
  check("the installer's own quit goes through", t.ask() === false);
}
for (const [how, install] of [
  ['reports an error', (q) => q.installFailed()],
  [
    'throws',
    () => {
      throw new Error('no installer');
    },
  ],
]) {
  const t = setup({ install });
  void t.q.restart();
  await t.finish();
  check(`an installer that ${how}: the app is not quitting and the AI friends start again`, t.state.quitting === false && is(t.calls, 'stopAll', 'install', 'resume'));
  check(`an installer that ${how}: a later quit stops the gateways again`, t.ask() === true && is(t.calls, 'stopAll', 'install', 'resume', 'stopAll'));
  await t.finish();
  check(`an installer that ${how}: and then quits`, t.calls.at(-1) === 'quit');
}
{
  const t = setup();
  t.q.installFailed();
  check('an update error with no install running changes nothing', is(t.calls));
}
{
  const t = setup({ withGateways: false });
  check('no gateways: a quit goes through at once', t.ask() === false);
  await t.q.restart();
  check('no gateways: restart to update installs', is(t.calls, 'install'));
}

{
  // The real gateway manager: what runs again after a failed install is what was running, not what
  // starts with the PC.
  const { Gateways } = createRequire(import.meta.url)('../gateways.js');
  const fork = () => {
    const p = new EventEmitter();
    p.postMessage = () => setImmediate(() => p.emit('exit', 0));
    p.kill = () => p.emit('exit', 1);
    return p;
  };
  const g = new Gateways({ script: 'agent.mjs', fork, env: () => ({}) });
  g.start('starts-with-pc');
  await g.stop('starts-with-pc'); // the person stopped it
  g.start('started-by-hand'); // does not start with the PC
  g.start('removed-meanwhile');
  const q = makeQuit({
    gateways: () => g,
    quit: () => {},
    install: () => {
      throw new Error('no installer');
    },
    setQuitting: () => {},
    resume: (ids) => g.resume(ids, ['starts-with-pc', 'started-by-hand']),
  });
  await q.restart();
  await settle();
  check('a failed install: the one the person had stopped stays stopped', g.statusOf('starts-with-pc') === 'stopped');
  check('a failed install: the one that was running runs again', g.statusOf('started-by-hand') === 'running');
  check('a failed install: one that is no longer listed is not started', g.statusOf('removed-meanwhile') === 'stopped');
  await g.stopAll();
}

{
  // The installer says nothing and the app is never asked to quit.
  const t = setup({ installLimit: 50 });
  void t.q.restart();
  await t.finish();
  await wait(120);
  check('no quit after the install began: the app stays, and the AI friends run again', t.state.quitting === false && is(t.calls, 'stopAll', 'install', 'resume'));
  void t.q.restart();
  await t.finish();
  check('and "restart to update" can be pressed again', is(t.calls, 'stopAll', 'install', 'resume', 'stopAll', 'install'));
}
{
  // electron-updater on Windows: the installer's error comes after install() returned, and it asks the app to quit anyway.
  const t = setup({ refuseFor: 50 });
  void t.q.restart();
  await t.finish();
  t.q.installFailed();
  t.state.quitting = false;
  check('the quit that follows a failed installer is turned down, and nothing is stopped', t.ask() === true && is(t.calls, 'stopAll', 'install', 'resume'));
  await settle();
  check('so the app stays', !t.calls.includes('quit'));
  check('only that one: the next quit stops the gateways', t.ask() === true && t.calls.at(-1) === 'stopAll');
  await t.finish();
  check('and quits', t.calls.at(-1) === 'quit');
}
{
  const t = setup({ refuseFor: 50 });
  void t.q.restart();
  await t.finish();
  t.q.installFailed();
  await wait(120);
  check('a failed installer with no quit after it: a later quit is not turned down', t.ask() === true && t.calls.at(-1) === 'stopAll');
  await t.finish();
  check('and it quits', t.calls.at(-1) === 'quit');
}

{
  // The installer asked the app to quit and the quit went through: ending may take longer than installLimit.
  const t = setup({ installLimit: 50 });
  void t.q.restart();
  await t.finish();
  t.ask();
  await wait(120);
  check('once the quit goes through, nothing is started again however long ending takes', !t.calls.includes('resume') && t.state.quitting === true);
}

process.exit(failures ? 1 : 0);
