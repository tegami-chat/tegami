// Groups the AI may read: only ones its owner is in and everyone said yes to; what strangers can
// pile up is capped, and a word dated ahead counts from when it came.
// Run: node test/groups.test.mjs (no relay, no AI).
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const HOME = mkdtempSync(join(tmpdir(), 'tegami-groups-'));
Object.assign(process.env, { TEGAMI_AGENTS_ROOT: HOME, TEGAMI_AGENT_HOME: join(HOME, 'x'), TEGAMI_SECRET_STORE: 'plain' });
const { Agent, AI_GROUP_KIND } = await import('../lib.mjs');

let failures = 0;
const check = (name, ok) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`);
  if (!ok) failures++;
};
const now = () => Math.floor(Date.now() / 1000);
const key = () => randomBytes(32).toString('hex');
const roomOf = (members) => [...members].sort().join(',');

try {
  const ai = new Agent('x');
  ai.init({ name: 'テストAI' });
  const word = (from, members, body, at = now()) => ({ kind: AI_GROUP_KIND, id: key(), pubkey: from, created_at: at, content: JSON.stringify({ ai: ai.pubkey, members, ...body }) });
  const invite = (from, members, at) => word(from, members, { t: 'invite' }, at);
  const answer = (from, members, yes, at) => word(from, members, { t: 'answer', yes }, at);

  const [owner, friend, s1, s2] = [key(), key(), key(), key()];
  ai.applyGroup(invite(s1, [s1, owner]));
  check('before there is an owner, no group is taken', !Object.keys(ai.state.groups).length);
  ai.addContact({ pubkey: owner, name: 'テストA', trusted: true });
  ai.setOwner(owner);

  ai.applyGroup(invite(s1, [s1, s2]));
  ai.applyGroup(answer(s2, [s1, s2], true));
  check('a group without the owner is not taken', !ai.groupApproved(roomOf([s1, s2])) && !ai.state.groups[roomOf([s1, s2])]);
  ai.state.groups[roomOf([s1, s2])] = { at: now(), answers: { [s1]: { yes: true, at: now() }, [s2]: { yes: true, at: now() } } };
  ai.saveState();
  check('a saved group without the owner is not approved', !ai.groupApproved(roomOf([s1, s2])) && !ai.known(roomOf([s1, s2])));

  const real = [owner, friend];
  const first = invite(friend, real, now() - 20);
  ai.applyGroup(first);
  ai.applyGroup(answer(owner, real, true, now() - 10));
  check('a group with the owner that everyone said yes to is approved', ai.groupApproved(roomOf(real)));
  ai.applyGroup(first);
  check('the same invitation again changes nothing', ai.groupApproved(roomOf(real)));

  // Strangers can name the owner: what waits for a yes is capped.
  const bad = key();
  for (let i = 0; i < 40; i++) ai.applyGroup(invite(bad, [bad, owner, key()], now() - 100 + i));
  const pending = () => Object.entries(ai.state.groups).filter(([room]) => !ai.groupApproved(room));
  check('one inviter cannot keep more than 10 groups waiting', pending().filter(([, g]) => g.by === bad).length === 10);
  for (let i = 0; i < 200; i++) {
    const k = key();
    ai.applyGroup(invite(k, [k, owner], now() - 50 + Math.floor(i / 10)));
  }
  check('no more than 50 groups wait in all', pending().length <= 50);
  check('an approved group is never dropped for them', ai.groupApproved(roomOf(real)));

  // Dated ahead: counts from when it came, and does not come back over a later word.
  const ahead = [owner, key()];
  const inv = invite(ahead[1], ahead, now() + 100_000);
  ai.applyGroup(inv);
  check('an invitation dated ahead is kept as from now', ai.state.groups[roomOf(ahead)]?.at <= now());
  const yes = answer(owner, ahead, true, now() + 100_000);
  ai.applyGroup(yes);
  check('a yes dated ahead counts', ai.groupApproved(roomOf(ahead)));
  ai.applyGroup(answer(owner, ahead, false));
  check('a later no is not overruled by it', !ai.groupApproved(roomOf(ahead)));
  ai.applyGroup(yes);
  ai.applyGroup(inv);
  check('nor when the earlier words arrive again', !ai.groupApproved(roomOf(ahead)));

  // What the owner answered, or a contact invited to, is not pushed out by strangers.
  const [pal, third] = [key(), key()];
  ai.addContact({ pubkey: pal, name: 'テストB' });
  const byPal = [owner, pal];
  const byOwner = [owner, third];
  const said = [owner, key()];
  ai.applyGroup(invite(pal, byPal, now() - 500));
  ai.applyGroup(invite(owner, byOwner, now() - 500));
  ai.applyGroup(invite(said[1], said, now() - 500));
  ai.applyGroup(answer(owner, said, false, now() - 400));
  for (let i = 0; i < 60; i++) {
    const k = key();
    ai.applyGroup(invite(k, [k, owner]));
  }
  for (const [what, members] of [['a contact invited to', byPal], ['the owner invited to', byOwner], ['the owner answered', said]])
    check(`a group ${what} stays after 60 invitations from strangers`, !!ai.state.groups[roomOf(members)]);

  // An invitation without a time cannot be put in order.
  for (const bad of ['soon', null, -1, 1.5]) {
    const members = [owner, key()];
    ai.applyGroup({ ...invite(members[1], members), created_at: bad });
    check(`an invitation dated ${JSON.stringify(bad)} is dropped`, !ai.state.groups[roomOf(members)]);
  }

  // Two programs of this AI (the gateway and its MCP tools) both hear the app.
  const two = [owner, key()];
  ai.applyGroup(invite(two[1], two, now() - 30));
  ai.applyGroup(answer(owner, two, true, now() - 20));
  const other = new Agent('x');
  ai.applyGroup(answer(owner, two, false, now() - 10));
  other.applyGroup(invite(owner, [owner, key()]));
  check('a no is not undone by another program saving what it had read before', !new Agent('x').groupApproved(roomOf(two)));
} finally {
  rmSync(HOME, { recursive: true, force: true });
}
console.log(failures ? `${failures} failed` : 'all passed');
process.exit(failures ? 1 : 0);
