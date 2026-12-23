// Ending the app (quit.js) with stand-ins: the gateways stop before the app quits or the installer
// starts, a second quit waits too, "restart to update" installs once, and a failed install leaves
// the app as it was.
import { createRequire } from 'node:module';

const { makeQuit } = createRequire(import.meta.url)('../quit.js');

let failures = 0;
const check = (name, ok) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`);
  if (!ok) failures++;
};
const settle = () => new Promise((r) => setImmediate(r));

/** A quit with stand-ins. finish() ends the running stop of the gateways. */
function setup({ withGateways = true, install } = {}) {
  const calls = [];
  let done = () => {};
  const gateways = {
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
  });
  const ask = () => {
    let held = false;
    q.beforeQuit({ preventDefault: () => (held = true) });
    return held;
  };
  return { q, calls, state, ask, finish: async () => (done(), await settle()) };
}
const is = (calls, ...want) => calls.join() === want.join();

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

process.exit(failures ? 1 : 0);
