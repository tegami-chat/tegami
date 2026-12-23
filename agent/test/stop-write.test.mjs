// A stop that cannot be written still stops, and a message that fails midway is not passed over.
//   node test/stop-write.test.mjs  (port 7652, or RELAY_PORT)
const PORT = Number(process.env.RELAY_PORT ?? 7652);
process.env.TEGAMI_RELAYS = `ws://127.0.0.1:${PORT}`;
const { check, fakeRelay, finish, fromOwner, newAgent, outcome, owner, sleep, stopFromOwner } = await import('./line-kit.mjs');
const nip59 = await import('nostr-tools/nip59');
const { generateSecretKey } = await import('nostr-tools/pure');
console.error = () => {};

/** An AI on a relay holding `wraps(agent)`; `failing` ids throw every time they are taken in. */
async function on(wraps, setup = () => {}) {
  const R = await fakeRelay(PORT);
  const agent = newAgent('a');
  const calls = new Map();
  const failing = new Set();
  const receive = agent.receive.bind(agent);
  agent.receive = (wrap) => {
    calls.set(wrap.id, (calls.get(wrap.id) ?? 0) + 1);
    if (failing.has(wrap.id)) throw new Error('disk full');
    return receive(wrap);
  };
  const sent = wraps(agent);
  setup(agent, sent, failing);
  R.events.push(...sent);
  await agent.connect();
  const end = async () => {
    agent.close();
    await R.stop();
  };
  return { R, agent, sent, end, times: (w) => calls.get(w.id) ?? 0 };
}

{
  const word = (agent) => [fromOwner(agent, 'hello')];
  const { agent, sent, end, times } = await on(word, (a, [w], failing) => failing.add(w.id));
  check('the owner\'s message that fails is taken again, without waiting for a dropped line', times(sent[0]) === 2, `${times(sent[0])}`);
  const out = await outcome(agent.send(owner, 'after it'));
  check('one that always fails does not keep this AI from speaking', out === 'sent', out);
  await end();
}
{
  const sk = generateSecretKey();
  const theirs = (a) => [nip59.createWrap(nip59.createSeal(nip59.createRumor({ kind: 14, content: 'x', tags: [['p', a.pubkey]] }, sk), sk, a.pubkey), a.pubkey)];
  const { agent, sent, end, times } = await on(theirs, (a, [w], failing) => failing.add(w.id));
  const out = await outcome(agent.send(owner, 'at once'));
  check('a stranger\'s message that fails holds nothing up', out === 'sent' && times(sent[0]) === 1, `${out} ${times(sent[0])}`);
  await end();
}
{
  let broken = true;
  const told = [];
  const { agent, end } = await on(
    (a) => [stopFromOwner(a)],
    (a) => {
      const set = a.setStopped.bind(a);
      a.setStopped = (...args) => {
        if (broken) throw new Error('ENOSPC');
        return set(...args);
      };
      a.stopListeners.add((s) => told.push(s));
    },
  );
  check('a stop that cannot be written still stops', agent.stopped && agent.stoppedByApp);
  const out = await outcome(agent.send(owner, 'after the stop'));
  check('and nothing is sent', /Stopped by your owner/.test(out), out);
  check('the listeners are told', told.join() === 'true', told.join());
  broken = false;
  await sleep(2500);
  check('it is written once it can be', agent.stopRecord().app.stopped === true);
  await end();
}
finish();
