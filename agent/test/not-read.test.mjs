// While the relay has not been read (a "stop" may be waiting there), nothing goes to anyone.
//   node test/not-read.test.mjs  (port 7652, or RELAY_PORT)
const PORT = Number(process.env.RELAY_PORT ?? 7652);
process.env.TEGAMI_RELAYS = `ws://127.0.0.1:${PORT}`;
const { check, fakeRelay, finish, newAgent, outcome, owner, sleep } = await import('./line-kit.mjs');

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
finish();
