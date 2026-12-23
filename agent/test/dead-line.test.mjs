// A line that dies without a word is noticed and subscribed again, so a "stop" still arrives;
// a line that is only slow, or a busy program, is left alone.
//   node test/dead-line.test.mjs  (ports 7652 and 7653, or RELAY_PORT and RELAY_PORT + 1)
// The relay runs in its own process, so that it answers while this one is busy.
import { fork } from 'node:child_process';
import net from 'node:net';

const PORT = Number(process.env.RELAY_PORT ?? 7652);
process.env.TEGAMI_RELAYS = `ws://127.0.0.1:${PORT + 1}`;
const { check, fakeRelay, finish, fromOwner, lineCheck, newAgent, sleep, stopFromOwner } = await import('./line-kit.mjs');
const EVERY = 1500;

if (process.argv[2] === 'relay') {
  const R = await fakeRelay(PORT);
  // Between the two: a `dead` line lets nothing through and closes nothing; `lag` holds everything back.
  const lines = [];
  let lag = 0;
  const proxy = net.createServer((near) => {
    const far = net.connect(PORT, '127.0.0.1');
    const line = { dead: false };
    lines.push(line);
    const pass = (to) => (data) => {
      const write = () => !line.dead && !to.destroyed && to.write(data);
      if (lag) setTimeout(write, lag);
      else write();
    };
    near.on('data', pass(far));
    far.on('data', pass(near));
    for (const s of [near, far]) s.on('error', () => {});
    near.on('close', () => far.destroy());
    far.on('close', () => near.destroy());
  });
  await new Promise((r) => proxy.listen(PORT + 1, '127.0.0.1', r));
  process.on('message', (m) => {
    if (m.lag !== undefined) lag = m.lag;
    if (m.onPing) R.onping = () => ((R.onping = null), process.send({ pinged: true }));
    if (m.push) {
      R.events.push(...m.push);
      for (const ws of R.live) for (const w of m.push) ws.send(JSON.stringify(['EVENT', 'sub:1', w]));
    }
    if (m.die) {
      for (const line of lines) line.dead = true;
      R.events.push(m.die);
    }
    if (m.count) process.send({ count: { lines: lines.length, reqs: R.reqs, live: R.live.size } });
  });
  process.on('disconnect', () => process.exit(0));
  process.send({ ready: true });
  await new Promise(() => {});
}

if (lineCheck) lineCheck.everyMs = EVERY;
const relay = fork(new URL(import.meta.url), ['relay']);
const next = (key) => new Promise((r) => relay.on('message', function on(m) { if (m[key] !== undefined) (relay.off('message', on), r(m[key])); }));
await next('ready');
const count = () => (relay.send({ count: true }), next('count'));
const agent = newAgent('a');
const receive = agent.receive.bind(agent);
let busyMs = 0;
const busy = (ms) => {
  const until = Date.now() + ms;
  while (Date.now() < until);
};
agent.receive = (wrap) => (busy(busyMs), receive(wrap));
await agent.connect();
const same = async (name) => {
  const c = await count();
  check(name, c.lines === 1 && c.reqs === 1, `${c.lines} lines, ${c.reqs} REQ`);
};

await sleep(4 * EVERY);
await same('a quiet line that answers is kept');
relay.send({ lag: EVERY / 3 });
await sleep(4 * EVERY);
await same('a slow one too');
// Busy from just after a ping until well past the next round: the pong is waiting by then.
relay.send({ onPing: true });
// Without the check no ping ever comes.
await Promise.race([next('pinged'), sleep(3 * EVERY)]);
busy(3 * EVERY);
await sleep(EVERY);
await same('a program busy while the pong comes keeps its line');
relay.send({ lag: 0 });
await sleep(EVERY);
busyMs = 400;
relay.send({ push: Array.from({ length: 12 }, (_, i) => fromOwner(agent, `m${i}`)) });
await sleep(3 * EVERY);
busyMs = 0;
await same('and one whose envelopes take long to open');
check('all of them opened', agent.messages.length === 12, `${agent.messages.length}`);

relay.send({ die: stopFromOwner(agent) });
for (let i = 0; i < 40 && !agent.stopped; i++) await sleep(250);
const after = await count();
check('a dead line is dropped and the stop arrives', agent.stopped && after.lines === 2, `stopped ${!!agent.stopped}, ${after.lines} lines`);

agent.close();
await sleep(500);
const left = (await count()).live;
check('no connection stays after close()', left === 0, `${left}`);
relay.disconnect();
// Nothing of the check keeps the program running.
setTimeout(() => {
  check('the program ends by itself', false);
  finish();
}, 5000).unref();
process.once('beforeExit', finish);
