// A relay slow to hand over what it has: the "stop" in it is waited for, however long the
// library would wait itself.
//   node test/slow-read.test.mjs  (port 7652, or RELAY_PORT)
const PORT = Number(process.env.RELAY_PORT ?? 7652);
process.env.TEGAMI_RELAYS = `ws://127.0.0.1:${PORT}`;
const { check, fakeRelay, finish, newAgent, outcome, owner, sleep, stopFromOwner } = await import('./line-kit.mjs');

let n = 0;
/** Stops the relay, leaves a stop in it, brings it back with `opt`, and sends at once. */
async function afterDrop(name, first, opt) {
  const R = await fakeRelay(PORT, first);
  const agent = newAgent(`a${n++}`);
  await agent.connect();
  await R.stop();
  await sleep(200);
  Object.assign(R.opt, opt);
  R.events.push(stopFromOwner(agent));
  await R.start();
  const got = await outcome(agent.send(owner, 'x'));
  check(`${name}: nothing leaks`, got !== 'sent' && R.got.length === 0, `${got}, ${R.got.length}`);
  agent.close();
  await R.stop();
}

await afterDrop('the stored messages come after 6 s', {}, { delay: 6000 });
await afterDrop('log-in 2.5 s and reading 2.5 s', { auth: true }, { authDelay: 2500, delay: 2500 });
// The timer of the subscription refused before the log-in must not count either.
await afterDrop('log-in, then reading 9 s', { auth: true }, { delay: 9000 });
await afterDrop('no end of stored messages at all', {}, { noEose: true });

const R = await fakeRelay(PORT, { delay: 6000 });
const agent = newAgent('first');
R.events.push(stopFromOwner(agent));
const got = await outcome(agent.send(owner, 'x'));
check('the first connection, 6 s: nothing leaks', got !== 'sent' && R.got.length === 0, `${got}, ${R.got.length}`);
agent.close();
await R.stop();
finish();
