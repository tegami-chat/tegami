// A new subscription brings the last 3 days again: what was opened is not opened twice.
//   node test/opened.test.mjs  (port 7652, or RELAY_PORT)
const PORT = Number(process.env.RELAY_PORT ?? 7652);
process.env.TEGAMI_RELAYS = `ws://127.0.0.1:${PORT}`;
const { check, fakeRelay, finish, fromOwner, newAgent, owner, sleep } = await import('./line-kit.mjs');
const { AI_GROUP_KIND, ALLOW_KIND, PEER_RESULT_KIND, STOP_KIND } = await import('../lib.mjs');
const nip59 = await import('nostr-tools/nip59');
const { generateSecretKey, getPublicKey } = await import('nostr-tools/pure');

const R = await fakeRelay(PORT);
const agent = newAgent('a');
const calls = new Map();
const receive = agent.receive.bind(agent);
let failing;
agent.receive = (wrap) => {
  calls.set(wrap.id, (calls.get(wrap.id) ?? 0) + 1);
  if (wrap.id === failing && calls.get(wrap.id) === 1) throw new Error('disk full');
  return receive(wrap);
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

// What could not be used as things stood is not marked opened: it is taken again.
const now = Math.floor(Date.now() / 1000);
const from = (sk, to, kind, content, tags = [['p', to.pubkey]]) =>
  nip59.createWrap(nip59.createSeal(nip59.createRumor({ kind, content, tags, created_at: Math.floor(Date.now() / 1000) }, sk), sk, to.pubkey), to.pubkey);
{
  // A member's answer that comes before the invitation.
  const G = await fakeRelay(PORT);
  const other = generateSecretKey();
  const members = [owner, getPublicKey(other)].sort();
  const ai = newAgent('a');
  const tags = [['p', ai.pubkey]];
  // Made first: an answer dated before its invitation would be no answer to it.
  const invite = fromOwner(ai, JSON.stringify({ t: 'invite', ai: ai.pubkey, members }), AI_GROUP_KIND);
  G.events.push(from(other, ai, AI_GROUP_KIND, JSON.stringify({ t: 'answer', ai: ai.pubkey, members, yes: true }), tags));
  G.events.push(invite);
  await ai.connect();
  G.cut();
  await sleep(2500);
  await ai.connect();
  const room = members.join(',');
  check('an answer that came before its invitation counts after a reconnect', ai.known(room), JSON.stringify(ai.state.groups[room]));
  ai.close();
  await G.stop();
}
{
  const ai = newAgent('a');
  const stranger = generateSecretKey();
  const sk = generateSecretKey();
  const words = () => [
    from(sk, ai, STOP_KIND, JSON.stringify({ v: 1, stop: true, at: now })),
    from(sk, ai, ALLOW_KIND, JSON.stringify({ v: 1, people: [], at: now })),
    from(sk, ai, PEER_RESULT_KIND, JSON.stringify({ peer: '*', until: 0 })),
  ];
  check('the owner words of someone else are done with', words().every((w) => ai.receive(w) !== false));
  ai.startPairing();
  check('while pairing they may yet be the owner: taken again', words().every((w) => ai.receive(w) === false));
  ai.stopPairing();
  // A code left behind that has run out is no pairing.
  ai.startPairing(-3600);
  check('a pairing code that has run out does not keep them', words().every((w) => ai.receive(w) !== false));
  ai.stopPairing();

  // Another AI waiting to be allowed: the first 20 wait in memory, the rest are taken again.
  const peer = getPublicKey(stranger);
  const say = (i) => from(stranger, ai, 14, `m${i}`, [['p', ai.pubkey], ['ai', peer]]);
  ai.askAboutPeer = () => {};
  const got = Array.from({ length: 22 }, (_, i) => say(i)).map((w) => ai.receive(w) !== false);
  check('over the 20 that wait: taken again', got.filter(Boolean).length === 20, `${got.filter(Boolean).length}`);
  ai.state.peerAis[peer] = { until: now + 3600, limit: 1 };
  ai.saveState();
  check('over the day limit: taken again', ai.receive(say('a')) !== false && ai.receive(say('b')) === false);
}
finish();
