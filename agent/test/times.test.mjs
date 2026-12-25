// A sender chooses the time on a message: one dated ahead (or not a usable time at all) must not
// break the inbox or keep later messages from being shown, also when such a record is already saved.
// Run: node test/times.test.mjs (starts the dev relay on RELAY_PORT, default 7640).
import { harness, now, sleep } from './mcp-harness.mjs';

let failures = 0;
const check = (name, ok) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`);
  if (!ok) failures++;
};

const h = await harness();
try {
  const call = await h.mcp('--include-contacts');
  const inbox = async (args) => {
    const text = await call('tegami_inbox', args);
    try {
      return JSON.parse(text).messages.map((m) => m.text);
    } catch {
      console.log(`  inbox answered: ${text}`);
      return [];
    }
  };
  await h.friend.say('ずっと先の時刻', { at: 1e15 });
  await h.friend.say('少し先の時刻', { at: now() + 86400 });
  await h.friend.say('整数でない時刻', { at: now() - 0.5 });
  await h.friend.say('負の時刻', { at: -5 });
  await sleep(1500);
  const first = await inbox({});
  check('the inbox shows messages whatever time they carry', ['ずっと先の時刻', '少し先の時刻', '整数でない時刻', '負の時刻'].every((t) => first.includes(t)));
  await sleep(1100);
  await h.friend.say('後から届いた文');
  await sleep(1500);
  const second = await inbox({});
  check('a message that comes later is still shown as new', second.includes('後から届いた文') && !second.includes('少し先の時刻'));

  // Records saved by an earlier version, with times ahead, and a "read up to" that is ahead too.
  const { Agent } = await import('../lib.mjs');
  const a = new Agent('x');
  const friend = h.friend.pk;
  const old = (id, at, text) => ({ id, from: friend, peer: friend, at, text });
  a.vault.write('messages.json', [old('1', now() - 60, '前の文'), old('2', now() + 86400, '先の文'), old('3', 1e15, 'ずっと先の文')]);
  a.vault.write('state.json', { lastRead: 1e15, replied: ['1'] });
  const b = new Agent('x');
  check('saved times ahead are brought back to now', b.messages.length === 3 && b.messages.every((m) => m.at <= now()));
  check('the saved order follows', b.messages[0].id === '1');
  check('a saved "read up to" ahead of now is brought back', b.state.lastRead < now() && b.state.replied.includes('1'));
  check('and both are written down', new Agent('x').messages.every((m) => m.at <= now()) && new Agent('x').state.lastRead < now());
} finally {
  await h.close();
}
console.log(failures ? `${failures} failed` : 'all passed');
process.exit(failures ? 1 : 0);
