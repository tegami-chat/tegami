// With mcpGroups on, an outside AI reads only groups the owner is in where everyone said yes.
// Run: node test/unapproved-group.test.mjs (starts the dev relay on RELAY_PORT, default 7640).
import { harness, sleep } from './mcp-harness.mjs';

let failures = 0;
const check = (name, ok) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`);
  if (!ok) failures++;
};

const h = await harness();
try {
  const call = await h.mcp('--include-contacts', '--include-groups');
  const { owner, friend, ai } = h;
  const both = (from, other) => [ai, other.pk];
  // The owner and a friend write in a group nobody agreed to include the AI in.
  await friend.say('同意していないグループの文', { to: both(friend, owner) });
  await sleep(2000);
  const before = await call('tegami_inbox', { all: true });
  check('a group of contacts that did not say yes is not shown', !before.includes('同意していないグループの文'));
  // Both say yes (what the app sends for a group).
  const members = [owner.pk, friend.pk].sort();
  await friend.say(JSON.stringify({ ai, members, t: 'invite' }), { kind: 10104 });
  await sleep(1100);
  await owner.say(JSON.stringify({ ai, members, t: 'answer', yes: true }), { kind: 10104 });
  await sleep(1200);
  await friend.say('同意した後の文', { to: both(friend, owner) });
  await sleep(1500);
  check('once everyone said yes, the group is shown', (await call('tegami_inbox', { all: true })).includes('同意した後の文'));
  const sent = await call('tegami_send', { to: members.join(','), text: 'x' });
  check('and it can be named as a place to hand a draft about', !sent.startsWith('Unknown contact'));
} finally {
  await h.close();
}
console.log(failures ? `${failures} failed` : 'all passed');
process.exit(failures ? 1 : 0);
