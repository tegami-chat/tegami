// A stop that cannot be written still stops, and a message that fails midway is not passed over.
//   node test/stop-write.test.mjs  (port 7652, or RELAY_PORT)
const { rmSync } = await import('node:fs');
const { join } = await import('node:path');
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
  // Two failures in one run (the disk stays full for a while): the next subscription takes it again,
  // and one that goes on failing does not start subscriptions by itself.
  const word = (agent) => [fromOwner(agent, 'hello again')];
  const { R, agent, sent, end, times } = await on(word, (a, [w], failing) => failing.add(w.id));
  await sleep(2500);
  const asked = R.filters.length;
  await sleep(2500);
  check('one that goes on failing is left until the line is asked again', times(sent[0]) === 2 && R.filters.length === asked, `${times(sent[0])}, ${R.filters.length - asked} more subscriptions`);
  R.cut();
  await sleep(3000);
  check('and taken again then, once', times(sent[0]) === 3, `${times(sent[0])}`);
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
{
  // messages.json cannot be written once: the message is not taken as already there.
  const agent = newAgent('m');
  const told = [];
  agent.listeners.add((m) => told.push(m.text));
  const write = agent.vault.write.bind(agent.vault);
  let broken = true;
  agent.vault.write = (name, data) => {
    if (name === 'messages.json' && broken) {
      broken = false;
      throw new Error('ENOSPC');
    }
    return write(name, data);
  };
  const wrap = fromOwner(agent, 'kept');
  let threw = false;
  try {
    agent.receive(wrap);
  } catch {
    threw = true;
  }
  agent.receive(wrap);
  agent.receive(wrap);
  check('a message that could not be written is told when it is taken again, once', threw && told.join() === 'kept', `${threw} ${told.join()}`);
  check('and is written once', agent.vault.read('messages.json', []).filter((m) => m.text === 'kept').length === 1);
}
// A new subscription looks 3 days back only where the relay was read through: before that, an older
// "stop" may not have come yet.
/** A stop said 10 days ago. */
const oldStop = (a) => {
  const real = Date.now;
  Date.now = () => real() - 10 * 86400_000;
  try {
    return stopFromOwner(a);
  } finally {
    Date.now = real;
  }
};
/** The agents here share one directory: what an earlier block stopped is forgotten. */
const forget = (a) => rmSync(join(a.dir, 'stop.json'), { force: true });
{
  const R = await fakeRelay(PORT, { noEose: true });
  const agent = newAgent('b');
  forget(agent);
  const receive = agent.receive.bind(agent);
  const first = fromOwner(agent, 'hello');
  let once = true;
  agent.receive = (wrap) => {
    if (wrap.id === first.id && once) {
      once = false;
      // The old stop comes after it: only the next subscription gets it.
      R.events.push(oldStop(agent));
      R.opt.noEose = false;
      throw new Error('disk full');
    }
    return receive(wrap);
  };
  R.events.push(first);
  await agent.connect();
  await sleep(1000);
  check('taken again after a failure in the first read: the old stop behind it is still read', agent.stopped);
  agent.close();
  await R.stop();
}
{
  const R = await fakeRelay(PORT, { noEose: true });
  const agent = newAgent('c');
  forget(agent);
  const connected = agent.connect();
  await sleep(500);
  R.events.push(oldStop(agent));
  R.opt.noEose = false;
  R.cut();
  await connected;
  await sleep(1000);
  check('a line that drops in the first read: the old stop is still read', agent.stopped);
  R.cut();
  await sleep(3000);
  check('once read through, a new subscription looks 3 days back', R.filters.at(-1).since > 0, JSON.stringify(R.filters.at(-1)));
  agent.close();
  await R.stop();
}
{
  // The line was gone for days (a sleeping computer): a "stop" said early in that time is read.
  const R = await fakeRelay(PORT);
  const agent = newAgent('d');
  forget(agent);
  await agent.connect();
  const real = Date.now;
  let ahead = 1;
  Date.now = () => real() + ahead * 86400_000;
  // Said a day after the line was read, noticed gone four days later.
  R.events.push(stopFromOwner(agent));
  ahead = 5;
  R.cut();
  await sleep(3000);
  await agent.connect();
  check('a stop said days before the line was back is read', agent.stopped, JSON.stringify(R.filters.at(-1)));
  const out = await outcome(agent.send(owner, 'after it'));
  check('and nothing is sent', /Stopped by your owner/.test(out), out);
  Date.now = real;
  agent.close();
  await R.stop();
}
{
  // This PC's clock was ahead while the relay was read, then put right; then the line is gone for days.
  const R = await fakeRelay(PORT);
  const agent = newAgent('e');
  forget(agent);
  const real = Date.now;
  let ahead = 10;
  Date.now = () => real() + ahead * 86400_000;
  await agent.connect();
  ahead = 0;
  await R.stop();
  await sleep(3000);
  // Said a day after the line went, and it is back four days later.
  ahead = 1;
  R.events.push(stopFromOwner(agent));
  ahead = 5;
  await R.start();
  await sleep(4000);
  await agent.connect();
  check('after a clock that was ahead, a stop said early in a long drop is still read', agent.stopped, JSON.stringify(R.filters.at(-1)));
  Date.now = real;
  agent.close();
  await R.stop();
}
finish();
