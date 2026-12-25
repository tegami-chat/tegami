// Two relays, one of which never says it has handed over everything: the other one is enough.
//   node test/two-relays.test.mjs  (ports 7652 and 7653, or RELAY_PORT and RELAY_PORT + 1)
const PORT = Number(process.env.RELAY_PORT ?? 7652);
process.env.TEGAMI_RELAYS = `ws://127.0.0.1:${PORT},ws://127.0.0.1:${PORT + 1}`;
const { check, fakeRelay, finish, newAgent, outcome, owner, sleep, stopFromOwner } = await import('./line-kit.mjs');

const good = await fakeRelay(PORT);
const mute = await fakeRelay(PORT + 1, { noEose: true });
const agent = newAgent('a');
check('sends with one relay silent', (await outcome(agent.send(owner, 'one'))) === 'sent');
let from = Date.now();
await agent.send(owner, 'two');
check('and does not wait each time', Date.now() - from < 1000, `${Date.now() - from} ms`);
// The relay that was being read drops; what it gets meanwhile is not on the silent one.
await good.stop();
await sleep(200);
good.events.push(stopFromOwner(agent));
good.opt.delay = 500;
await good.start();
const sent = good.got.length + mute.got.length;
const got = await outcome(agent.send(owner, 'three'));
check('the silent one does not count as read', got !== 'sent' && good.got.length + mute.got.length === sent, got);
agent.close();
await good.stop();
await mute.stop();
finish();
