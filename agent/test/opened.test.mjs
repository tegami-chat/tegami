// A new subscription brings the last 3 days again: what was opened is not opened twice.
//   node test/opened.test.mjs  (port 7652, or RELAY_PORT)
const PORT = Number(process.env.RELAY_PORT ?? 7652);
process.env.TEGAMI_RELAYS = `ws://127.0.0.1:${PORT}`;
const { check, fakeRelay, finish, fromOwner, newAgent, sleep } = await import('./line-kit.mjs');

const R = await fakeRelay(PORT);
const agent = newAgent('a');
const calls = new Map();
const receive = agent.receive.bind(agent);
let failing;
agent.receive = (wrap) => {
  calls.set(wrap.id, (calls.get(wrap.id) ?? 0) + 1);
  if (wrap.id === failing && calls.get(wrap.id) === 1) throw new Error('disk full');
  receive(wrap);
};
const wraps = ['one', 'two', 'three'].map((t) => fromOwner(agent, t));
failing = wraps[1].id;
R.events.push(...wraps);
await agent.connect();
await R.stop();
await sleep(200);
const late = fromOwner(agent, 'four');
R.events.push(late);
await R.start();
await sleep(2500);
await agent.connect();
const times = (w) => calls.get(w.id) ?? 0;
check('opened once', times(wraps[0]) === 1 && times(wraps[2]) === 1, `${times(wraps[0])} ${times(wraps[2])}`);
check('one that failed midway is taken again', times(wraps[1]) === 2, `${times(wraps[1])}`);
check('a new one is opened', times(late) === 1, `${times(late)}`);
agent.close();
await R.stop();
finish();
