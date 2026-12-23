// AI friends as functions (friends.mjs): make two, list them, make the connecting link, ask one
// once, remove one. A stand-in command writes the replies; nothing reaches a real AI.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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

  // The four facts (about.mjs): decided by what was chosen, carried by the link and the tag.
  const cc = createFriend({ name: 'Code', backend: { type: 'claude-code' } });
  const ccRow = listFriends().find((f) => f.id === cc.id);
  check('Claude Code: app, company and kind are decided, the model is left out', JSON.stringify(ccRow.about) === JSON.stringify({ app: 'Claude Code', company: 'Anthropic', kind: 'Claude' }));
  const ccLink = pairLink(cc.id).link;
  check('the connecting link carries the four facts and keeps the old model parameter', ccLink.includes('aa=Claude%20Code') && ccLink.includes('ac=Anthropic') && ccLink.includes('ak=Claude') && !ccLink.includes('am=') && ccLink.includes('m=Anthropic%20Claude'));
  check('an old reader of the link still finds the key, name and model', parseInvite(ccLink).name === 'Code' && parseInvite(ccLink).model === 'Anthropic Claude');
  const cx = createFriend({ name: 'Cx', backend: { type: 'codex' } });
  check('Codex: OpenAI and ChatGPT', JSON.stringify(listFriends().find((f) => f.id === cx.id).about) === JSON.stringify({ app: 'Codex', company: 'OpenAI', kind: 'ChatGPT' }));
  const ol = createFriend({ name: 'Ol', backend: { type: 'ollama', model: 'llama3.2' } });
  check('Ollama: the model and what its name says', JSON.stringify(listFriends().find((f) => f.id === ol.id).about) === JSON.stringify({ model: 'llama3.2', app: 'Ollama', company: 'Meta', kind: 'Llama' }));
  const raw = createFriend({ name: 'Raw', backend: echo });
  check('a command with no model has no facts', Object.keys(listFriends().find((f) => f.id === raw.id).about).length === 0 && !pairLink(raw.id).link.includes('aa='));
  const { aiTag } = await import('../lib.mjs');
  const tag = aiTag('a'.repeat(64), { name: 'Code', model: 'Anthropic Claude', about: ccRow.about }, null, '');
  check('the tag keeps its first six items and adds the facts as a seventh', tag.length === 7 && tag[2] === 'Anthropic Claude' && JSON.parse(tag[6]).k === 'Claude');
  check('a tag with no facts has an empty seventh item', aiTag('a'.repeat(64), { name: 'x', model: '' }).length === 7 && aiTag('a'.repeat(64), { name: 'x', model: '' })[6] === '');
  check('removing deletes the folder, and only that AI friend', removeFriend('claude') === true && !existsSync(join(HOME, 'claude')) && existsSync(join(HOME, 'claude-2')) && listFriends().length === 6);
  check('removing again says there was nothing', removeFriend('claude') === false);

  // Removing while something still runs.
  const sleeper = (cwd) => spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { cwd, stdio: 'ignore' });
  const gone = (p) => new Promise((r) => (p.exitCode !== null || p.signalCode !== null ? r(true) : (p.once('exit', () => r(true)), setTimeout(() => r(false), 3000))));
  const made = (name) => {
    const dir = join(HOME, createFriend({ name, backend: echo }).id);
    mkdirSync(join(dir, 'command-work'), { recursive: true });
    writeFileSync(join(dir, 'history.json'), '{}');
    return dir;
  };
  const busy = made('Busy');
  const watcher = sleeper(tmpdir());
  await new Promise((r) => setTimeout(r, 500));
  writeFileSync(join(busy, 'watch.pid'), String(watcher.pid));
  check('a friend whose watcher runs is not removed', (await throws(() => removeFriend('busy'))).includes('still running') && existsSync(join(busy, 'history.json')));
  watcher.kill();
  await gone(watcher);

  mkdirSync(join(busy, 'command-work'), { recursive: true });
  const left = sleeper(join(busy, 'command-work'));
  writeFileSync(join(busy, `running.${left.pid}.pid`), '1');
  let removed = false;
  try {
    removed = removeFriend('busy');
  } catch (e) {
    console.log(e.message);
  }
  check('the program a reply left running is stopped, and nothing stays', removed === true && !existsSync(busy) && (await gone(left)));
  left.kill();

  const broke = made('Broke');
  writeFileSync(join(broke, 'stop.json'), '{');
  check('a stop.json that cannot be read: listed as stopped', listFriends().find((f) => f.id === 'broke').stopped === true);
  writeFileSync(join(broke, 'stop.json'), JSON.stringify({ app: { stopped: true, at: 1 } }));
  check("the app's stop: listed as stopped", listFriends().find((f) => f.id === 'broke').stopped === true);
  writeFileSync(join(broke, 'stop.json'), JSON.stringify({ stopped: false, at: 1, by: 'owner' }));
  check('resumed: listed as not stopped', listFriends().find((f) => f.id === 'broke').stopped === false);
  removeFriend('broke');

  // Windows does not delete the folder a program runs in: the removal can be asked again.
  if (process.platform === 'win32') {
    const held = made('Held');
    const other = sleeper(join(held, 'command-work'));
    await new Promise((r) => setTimeout(r, 500));
    const why = await throws(() => removeFriend('held'));
    check('what cannot be deleted is said', why.includes('remove it again'));
    check('the records are gone first and the friend is still listed', !existsSync(join(held, 'history.json')) && listFriends().some((f) => f.id === 'held'));
    check('and it does not start with the app while it is half removed', loadShell('held').autostart === false && listFriends().find((f) => f.id === 'held').autostart === false);
    other.kill();
    await gone(other);
    check('asked again, it is removed', removeFriend('held') === true && !existsSync(held));
  }
} finally {
  rmSync(HOME, { recursive: true, force: true });
}
console.log(failures ? `${failures} failed` : 'all passed');
process.exit(failures ? 1 : 0);
