// AI friends as functions (friends.mjs): make two, list them, make the connecting link, ask one
// once, remove one. A stand-in command writes the replies; nothing reaches a real AI.
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const HOME = mkdtempSync(join(tmpdir(), 'tegami-friends-'));
process.env.TEGAMI_AGENTS_ROOT = HOME;
delete process.env.TEGAMI_AGENT_HOME;
const { createFriend, friendId, listFriends, loadShell, pairLink, removeFriend, saveShell, tryFriend } = await import('../friends.mjs');
const { parseInvite } = await import('../lib.mjs');

let failures = 0;
const check = (name, ok) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`);
  if (!ok) failures++;
};
const throws = async (fn) => {
  try {
    await fn();
    return '';
  } catch (e) {
    return e.message;
  }
};

const echo = { type: 'command', run: `node "${join(ROOT, 'test', 'echo.mjs')}"` };
try {
  check('no AI friends at first', listFriends().length === 0);
  check('a name with no letters still gets a folder name', friendId('クロード') === 'ai');

  const a = createFriend({ name: 'Claude', backend: echo });
  const b = createFriend({ name: 'Claude', backend: { ...echo, label: 'Stand-in' } });
  check('two AI friends with the same name get two folders', a.id === 'claude' && b.id === 'claude-2');
  check('the model shown follows the label', b.model === 'Stand-in');
  const list = listFriends();
  check('both are listed, with their name and backend', list.length === 2 && list.every((f) => f.name === 'Claude' && f.backend === 'command'));
  check('an AI friend starts with the app by default, and can be told not to', loadShell('claude').autostart === true && saveShell('claude', { autostart: false }).autostart === false && listFriends().find((f) => f.id === 'claude').autostart === false && listFriends().find((f) => f.id === 'claude-2').autostart === true);

  const p = pairLink('claude');
  const parsed = parseInvite(p.link);
  check('the connecting link has the AI friend, its name and a one-time code', !!parsed?.pubkey && parsed.name === 'Claude' && !!parsed.pair && p.expires > Date.now() / 1000);
  check('each AI friend has its own key', parseInvite(pairLink('claude-2').link).pubkey !== parsed.pubkey);

  const reply = await tryFriend('claude', 'おはよう');
  check('asking once gives the stand-in AI\'s reply', reply.includes('おはよう'));

  check('an API backend needs a model', (await throws(() => createFriend({ name: 'X', backend: { type: 'anthropic' } }))).includes('model'));
  check('a failed make leaves no folder behind', listFriends().length === 2 && !existsSync(join(HOME, 'x')));
  check('Antigravity is not offered by name', (await throws(() => createFriend({ name: 'Y', backend: { type: 'antigravity' } }))).includes('not supported'));
  check('an API key is saved for an API backend only', (() => { createFriend({ name: 'Keyed', backend: { type: 'openai', model: 'm' }, apiKey: 'sk-test-ABCDEFGH1234' }); return existsSync(join(HOME, 'keyed', 'keys.json')); })());
  check('a name with a path in it is refused', (await throws(() => removeFriend('../x'))).includes('Unknown'));

  check('removing deletes the folder, and only that AI friend', removeFriend('claude') === true && !existsSync(join(HOME, 'claude')) && existsSync(join(HOME, 'claude-2')) && listFriends().length === 2);
  check('removing again says there was nothing', removeFriend('claude') === false);
} finally {
  rmSync(HOME, { recursive: true, force: true });
}
console.log(failures ? `${failures} failed` : 'all passed');
process.exit(failures ? 1 : 0);
