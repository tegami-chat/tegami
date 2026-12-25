// While the relay has not been read (a "stop" may be waiting there), nothing goes to anyone.
//   node test/not-read.test.mjs  (port 7652, or RELAY_PORT)
const PORT = Number(process.env.RELAY_PORT ?? 7652);
process.env.TEGAMI_RELAYS = `ws://127.0.0.1:${PORT}`;
const { check, fakeRelay, finish, newAgent, outcome, owner, sleep, stopFromOwner } = await import('./line-kit.mjs');

// Every subscription is refused while publishing works.
const R = await fakeRelay(PORT, { closed: 'error: not now' });
const agent = newAgent('a');
await agent.connect();
const results = await Promise.all(
  [
    agent.send(owner, 'a message'),
    agent.sendDraft(owner, 'b'.repeat(64), 'a draft'),
    agent.askOwner(1234, {}, 100),
    agent.askOwnerToSend(owner, 'a reply to approve', 'CHECK'),
  ].map(outcome),
);
for (const [i, name] of ['send', 'sendDraft', 'askOwner', 'askOwnerToSend'].entries()) check(`${name} fails while unread`, results[i] === 'NOT_READ', results[i]);
// Not "a group": whoever asked would go on to tell the owner, and that could not go out either.
const forGroup = await outcome(agent.askOwnerToSend('group-1', 'words for a group', 'CHECK'));
check('a group fails the same way', forGroup === 'NOT_READ', forGroup);
check('no profile card either', (await agent.shareProfile()) === 0);
check('nothing reached the relay', R.got.length === 0, `${R.got.length}`);
check('the day count is untouched', !agent.state.sendCount[owner]);
// Not words to anyone: the owner's app must hear offline right after a stop.
check('announceAlive still goes', (await agent.announceAlive(false)) === true && R.got.length === 1);
// "Online" waits for the read (a "stop" may be there), past the 8 seconds connect() waits.
const online = agent.announceAlive(true);
await sleep(9000);
check('announceAlive does not say online while unread', R.got.length === 1, `${R.got.length}`);
R.opt.closed = undefined;
await sleep(2500);
check('once read, it says online', (await online) === true && R.got.length === 2, `${R.got.length}`);
check('once read, it sends', (await outcome(agent.send(owner, 'now'))) === 'sent');
agent.close();
await R.stop();
agent.close();
await R.stop();
// A "stop" read while connect() was still waiting: not "online" after it. Closed meanwhile: nothing.
{
  const R2 = await fakeRelay(PORT, { delay: 500 });
  const b = newAgent('b2');
  R2.events.push(stopFromOwner(b));
  const said = await b.announceAlive(true);
  check('a stop read during the connect: online is not said', b.stopped && said === false && R2.got.length === 0, `${said} ${R2.got.length}`);
  b.close();
  await R2.stop();
}
{
  const { rmSync } = await import('node:fs');
  const R2 = await fakeRelay(PORT, { delay: 500 });
  const c = newAgent('c2');
  rmSync(`${c.dir}/stop.json`, { force: true });
  const said = c.announceAlive(true).then(String, (e) => e.constructor.name);
  await sleep(100);
  c.close();
  const out = await said;
  check('closed during the connect: nothing is said and nothing throws', out === 'false', out);
  await R2.stop();
}
finish();
