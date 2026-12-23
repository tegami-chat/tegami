// After the line dropped and came back, there stays one connection per relay (takes 25 seconds).
//   node test/one-line.test.mjs  (port 7652, or RELAY_PORT)
const PORT = Number(process.env.RELAY_PORT ?? 7652);
process.env.TEGAMI_RELAYS = `ws://127.0.0.1:${PORT}`;
const { check, fakeRelay, finish, newAgent, outcome, owner, sleep } = await import('./line-kit.mjs');

const R = await fakeRelay(PORT);
const agent = newAgent('a');
await agent.connect();
await R.stop();
await sleep(200);
await R.start();
// The library would let go of a relay with nothing to do 20 seconds after the old line died.
await sleep(23_000);
check('the pool still knows the new connection', agent.pool.relays.size === 1, `${agent.pool.relays.size}`);
check('sends', (await outcome(agent.send(owner, 'x'))) === 'sent');
check('over that one connection', R.live.size === 1, `${R.live.size}`);
agent.close();
await sleep(1000);
check('nothing stays open after close()', R.live.size === 0, `${R.live.size}`);
await R.stop();
finish();
