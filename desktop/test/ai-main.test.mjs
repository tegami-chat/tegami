// The AI screen's side (ai-main.js) with stand-ins, without Electron.
// Run: node test/ai-main.test.mjs
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, statSync } from 'node:fs';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const { setupAi } = require('../ai-main.js');

/** ai-main.js set up on stand-ins: `call(channel, arg)` is the AI screen calling. */
function screen({ friends = {}, discover = {}, backends = {}, about, vault, gateways = {}, deps = {} } = {}) {
  const handlers = new Map();
  const webContents = { loadFile() {} };
  const api = setupAi({
    app: { getLocale: () => 'ja' },
    ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
    view: { webContents },
    parent: () => null,
    gateways: { snapshot: () => ({}), statusOf: () => 'stopped', start() {}, stop: async () => {}, drop() {}, ...gateways },
    agent: async () => ({ friends: { listFriends: () => [], ...friends }, discover: { discoverAis: async () => [], ...discover }, qr: {}, backends, about, vault }),
    seen: {},
    ...deps,
  });
  const from = { sender: webContents, senderFrame: { url: 'file:///app/ai/index.html' } };
  return { call: (name, arg) => handlers.get(name)(from, arg), railInfo: api.railInfo };
}

const tick = () => new Promise((r) => setImmediate(r));

test('the AIs of this PC are looked for once at a time, however often the screen asks', async () => {
  let looks = 0;
  let finish;
  const s = screen({ discover: { discoverAis: () => (looks++, new Promise((r) => (finish = r))) } });
  for (let i = 0; i < 5; i++) await s.call('ai:friends'); // the screen asks every 2 seconds
  await tick();
  const asked = s.call('ai:discover'); // and "search again" while one look runs
  await tick();
  assert.equal(looks, 1, `looked ${looks} times at once`);
  finish([{ id: 'codex', found: true }]);
  assert.deepEqual((await asked).list, [{ id: 'codex', found: true }]);
});

test('a look that failed, or one from before a sign-in, is not shared', async () => {
  let looks = 0;
  let fail;
  const s = screen({
    discover: {
      discoverAis: () => (++looks === 1 ? new Promise((_, r) => (fail = r)) : Promise.resolve([])),
      startLogin: () => true,
    },
  });
  const first = s.call('ai:discover');
  await tick();
  fail(new Error('no'));
  assert.equal((await first).ok, false);
  assert.equal((await s.call('ai:discover')).ok, true);
  assert.equal(looks, 2);

  let held = 0;
  const t = screen({ discover: { discoverAis: () => (held++, new Promise(() => {})), startLogin: () => true } });
  void t.call('ai:discover');
  await tick();
  await t.call('ai:login', { kind: 'codex' });
  void t.call('ai:discover');
  await tick();
  assert.equal(held, 2, 'the look from before the sign-in was used again');
});

// Lines as agent/gateway.mjs writes them.
const line = (text) => `[2026/12/23 12:00:00] ${text}\n`;
const EXPIRED = line('could not reply to abcd1234: Not logged in - Please run /login');

/** A screen with two Claude Code friends and their logs in a temporary folder. */
function signIns(t) {
  const root = mkdtempSync(join(tmpdir(), 'tegami-signin-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const logFor = (id) => join(root, id, 'watch.log');
  for (const id of ['ichi', 'ni']) {
    mkdirSync(join(root, id));
    writeFileSync(logFor(id), line('Ichi is listening.') + EXPIRED);
  }
  const make = () =>
    screen({
      friends: { listFriends: () => ['ichi', 'ni'].map((id) => ({ id, backend: 'claude-code' })), tryFriend: async () => 'こんにちは' },
      discover: { discoverAis: async () => [], startLogin: () => true },
      deps: { logFor },
    });
  const shown = async (s) => (await s.call('ai:friends')).list.map((f) => f.login).join();
  return { logFor, make, shown, add: (id, text) => appendFileSync(logFor(id), text) };
}

test('signed out: shown from the log, and no longer once a reply went out after it', async (t) => {
  const x = signIns(t);
  const s = x.make();
  assert.equal(await x.shown(s), 'out,out');
  x.add('ichi', line('replied to abcd1234'));
  x.add('ni', line('made a reply draft for abcd1234'));
  assert.equal(await x.shown(s), 'ok,ok');
  x.add('ni', EXPIRED);
  assert.equal(await x.shown(s), 'ok,out');
});

test('signed out: pressing "sign in" alone clears nothing', async (t) => {
  const x = signIns(t);
  const s = x.make();
  await s.call('ai:login', { kind: 'claude-code' });
  assert.equal(await x.shown(s), 'out,out');
});

test('signed out: cleared by a "try a reply" that worked, also after the app starts again; a later error shows again', async (t) => {
  const x = signIns(t);
  const s = x.make();
  await s.call('ai:try', { id: 'ichi' });
  assert.equal(await x.shown(s), 'ok,ok');
  x.add('ichi', line('Ichi is listening.'));
  assert.equal(await x.shown(x.make()), 'ok,ok', 'after the app started again');
  x.add('ichi', EXPIRED);
  assert.equal(await x.shown(s), 'out,ok');
});

test('signed out: cleared by a "try a reply" that worked (the sign-in is the same for every friend of that AI)', async (t) => {
  const x = signIns(t);
  const s = x.make();
  assert.equal((await s.call('ai:try', { id: 'ichi' })).ok, true);
  assert.equal(await x.shown(s), 'ok,ok');
});

test('"try a reply" looks for the AI with the PATH of now, as the gateways do', async (t) => {
  const before = process.env.PATH;
  t.after(() => (process.env.PATH = before));
  let used;
  const s = screen({
    friends: { listFriends: () => [], tryFriend: async () => ((used = process.env.PATH), 'ok') },
    discover: { discoverAis: async () => [], freshEnv: () => ({ Path: 'installed-since' }) },
  });
  assert.equal((await s.call('ai:try', { id: 'ichi' })).ok, true);
  assert.equal(used, 'installed-since');
});

test('friends with a command of their own: a reply tried clears only those with the same command', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'tegami-command-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const commands = { ichi: 'one --ask', ni: 'two --ask', san: 'one --ask' };
  const logFor = (id) => join(root, id, 'watch.log');
  for (const [id, run] of Object.entries(commands)) {
    mkdirSync(join(root, id));
    writeFileSync(join(root, id, 'backend.json'), JSON.stringify({ type: 'command', run }));
    writeFileSync(logFor(id), EXPIRED);
  }
  const s = screen({
    friends: { listFriends: () => Object.keys(commands).map((id) => ({ id, backend: 'command' })), tryFriend: async () => 'ok' },
    deps: { logFor, agentsRoot: () => root },
  });
  await s.call('ai:try', { id: 'ichi' });
  assert.equal((await s.call('ai:friends')).list.map((f) => f.login).join(), 'ok,out,ok');
});

test('a friend whose setting cannot be read (no kind of AI) says so, not "signed out", and marks the rail', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'tegami-broken-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const logFor = (id) => join(root, `${id}.log`);
  writeFileSync(logFor('ichi'), EXPIRED); // from before the file broke
  const s = screen({ friends: { listFriends: () => [{ id: 'ichi', backend: '' }] }, deps: { logFor } });
  const got = await s.call('ai:friends');
  assert.equal(got.ok, true);
  assert.equal(got.list[0].login, 'broken');
  assert.equal((await s.railInfo()).trouble, true);
});

// ---------- the AI chosen again, for a friend whose setting cannot be read ----------

// The agent's own writing; reading says what the friend-AI branch's loadBackend says of a file it cannot use.
const agentBackends = await import('../../agent/backends.mjs');
const agentAbout = await import('../../agent/about.mjs');
const agentVault = await import('../../agent/vault.mjs');
const KEPT = ['key.json', 'owner-card.json', 'contacts.json', 'messages.json', 'history.json', 'state.json', 'instructions.md', 'settings.json'];
const KEY = 'sk-test-0123456789abcdef';

function chooser(t, setting = '{ broken', hooks = {}) {
  const root = mkdtempSync(join(tmpdir(), 'tegami-choose-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'ichi');
  mkdirSync(dir);
  for (const f of KEPT) writeFileSync(join(dir, f), `{"the":"${f}"}\r\n`);
  writeFileSync(join(dir, 'profile.json'), '{"name":"Ichi","model":"OpenAI Codex","about":{"app":"Codex"}}');
  writeFileSync(join(dir, 'backend.json'), setting);
  const turned = [];
  const made = [];
  const s = screen({
    friends: { listFriends: () => [{ id: 'ichi', backend: '' }], createFriend: (a) => (made.push(a), { id: 'new' }), saveShell() {} },
    backends: {
      saveBackend: (d, b) => (hooks.saveBackend?.(d), agentBackends.saveBackend(d, b)),
      saveKey: (d, type, key) => (hooks.beforeKey?.(d), agentBackends.saveKey(d, type, key), hooks.afterKey?.(d)),
      backendLabel: agentBackends.backendLabel,
      loadBackend: (d) => {
        hooks.load?.(d);
        const text = readFileSync(join(d, 'backend.json'), 'utf8');
        try {
          return JSON.parse(text);
        } catch {
          throw Object.assign(new Error('cannot be read'), { code: 'BACKEND' });
        }
      },
    },
    about: agentAbout,
    vault: { ...agentVault, replaceFile: (...a) => (hooks.write?.(...a), agentVault.replaceFile(...a), hooks.wrote?.(...a)) },
    gateways: { statusOf: () => 'running', start: (id) => turned.push(['start', id]), stop: async (id) => turned.push(['stop', id]), drop: (id) => turned.push(['drop', id]) },
    deps: { agentsRoot: () => root, logFor: (id) => join(root, `${id}.log`) },
  });
  const files = () => Object.fromEntries(readdirSync(dir).sort().map((f) => [f, readFileSync(join(dir, f), 'base64')]));
  return { s, dir, files, turned, made };
}

test('the AI chosen again: backend.json is written, every other file keeps its bytes, the gateway is left as it is', async (t) => {
  const x = chooser(t);
  const before = x.files();
  const r = await x.s.call('ai:choose', { id: 'ichi', backend: { type: 'command', run: ' node ai.mjs ', promptArg: false } });
  assert.deepEqual(r, { ok: true, saved: true });
  assert.deepEqual(JSON.parse(readFileSync(join(x.dir, 'backend.json'), 'utf8')), { type: 'command', run: 'node ai.mjs' });
  const after = x.files();
  for (const f of ['backend.json', 'profile.json']) (delete before[f], delete after[f]);
  assert.deepEqual(after, before);
  assert.deepEqual(x.turned, []);
});

test('the AI chosen again with an API key: the key is saved, and is in no answer and in no other file', async (t) => {
  const x = chooser(t);
  const before = x.files();
  const r = await x.s.call('ai:choose', { id: 'ichi', backend: { type: 'openai', model: 'm-1' }, apiKey: ` ${KEY} ` });
  assert.deepEqual(r, { ok: true, saved: true });
  assert.equal(agentBackends.loadKeys(x.dir).openai, KEY);
  const after = x.files();
  for (const f of KEPT) assert.equal(after[f], before[f], f);
  assert.ok(!readFileSync(join(x.dir, 'backend.json'), 'utf8').includes(KEY));
});

test('the AI chosen again: a wrong kind, an empty command, no API key or no model saves nothing', async (t) => {
  const x = chooser(t);
  const before = x.files();
  for (const arg of [
    { backend: { type: 'local', model: 'm' } },
    { backend: { type: 'nope' } },
    {},
    { backend: { type: 'command', run: '   ' } },
    { backend: { type: 'openai', model: 'm' } },
    { backend: { type: 'anthropic', model: 'm' }, apiKey: '   ' },
    { backend: { type: 'gemini', model: '' }, apiKey: KEY },
    { backend: { type: 'ollama' } },
  ]) {
    const r = await x.s.call('ai:choose', { id: 'ichi', ...arg });
    assert.equal(r.ok, false, JSON.stringify(arg.backend));
    assert.ok(!r.error.includes(KEY));
    assert.deepEqual(x.files(), before, JSON.stringify(arg.backend));
  }
  assert.equal((await x.s.call('ai:choose', { id: '../ichi', backend: { type: 'codex' } })).ok, false);
  assert.deepEqual(await x.s.call('ai:choose', { id: 'ni', backend: { type: 'codex' } }), { ok: true, saved: false });
  assert.deepEqual(x.files(), before);
  assert.deepEqual(x.turned, []);
});

test('the AI chosen again: "not logged in" from the AI used before is not said of the new one', async (t) => {
  const x = chooser(t);
  writeFileSync(join(x.dir, '..', 'ichi.log'), line('Ichi is listening.') + EXPIRED);
  await x.s.call('ai:choose', { id: 'ichi', backend: { type: 'codex' } });
  assert.equal((await x.s.call('ai:friends')).list[0].login, 'broken'); // the stand-in list still says so
  const t2 = screen({ friends: { listFriends: () => [{ id: 'ichi', backend: 'codex' }] }, deps: { logFor: () => join(x.dir, '..', 'ichi.log') } });
  assert.equal((await t2.call('ai:friends')).list[0].login, 'ok');
});

// The real agent's list, connecting link and mark on messages. Only the reading of the broken setting is a stand-in
// (as above).
test('the AI chosen again: the list, the link and the mark say nothing of the AI used before', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'tegami-about-'));
  const had = process.env.TEGAMI_AGENTS_ROOT;
  process.env.TEGAMI_AGENTS_ROOT = root;
  t.after(() => {
    if (had === undefined) delete process.env.TEGAMI_AGENTS_ROOT;
    else process.env.TEGAMI_AGENTS_ROOT = had;
    rmSync(root, { recursive: true, force: true });
  });
  const friends = await import('../../agent/friends.mjs');
  const { Agent } = await import('../../agent/lib.mjs');
  for (const [name, chosen, apiKey, model, about] of [
    ['cc', { type: 'claude-code' }, undefined, 'Anthropic Claude', { app: 'Claude Code', company: 'Anthropic', kind: 'Claude' }],
    ['an', { type: 'anthropic', model: 'claude-opus-5-5' }, KEY, 'Anthropic claude-opus-5-5', { model: 'claude-opus-5-5', company: 'Anthropic', kind: 'Claude' }],
    ['cm', { type: 'command', run: 'node ai.mjs' }, undefined, '', {}], // no name to show: none is kept either
  ]) {
    const { id } = friends.createFriend({ name, backend: { type: 'codex' } });
    const dir = join(root, id);
    const json = (f) => JSON.parse(readFileSync(join(dir, f), 'utf8'));
    writeFileSync(join(dir, 'model.json'), '{"model":"gpt-6-codex","at":1}');
    for (const f of ['history.json', 'owner-card.json', 'instructions.md', 'avatar.png']) writeFileSync(join(dir, f), `{"the":"${f}"}\r\n`);
    writeFileSync(join(dir, 'backend.json'), '{ broken');
    const files = () => Object.fromEntries(readdirSync(dir).filter((f) => !['backend.json', 'keys.json', 'profile.json', 'model.json'].includes(f)).sort().map((f) => [f, readFileSync(join(dir, f), 'base64')]));
    const before = files();
    const was = json('profile.json');
    const s = screen({
      friends,
      backends: {
        ...agentBackends,
        loadBackend: () => {
          throw Object.assign(new Error('cannot be read'), { code: 'BACKEND' });
        },
      },
      about: agentAbout,
      vault: agentVault,
      deps: { agentsRoot: () => root },
    });
    assert.deepEqual(await s.call('ai:choose', { id, backend: chosen, apiKey }), { ok: true, saved: true });
    assert.deepEqual(files(), before, name);
    assert.deepEqual(json('profile.json'), { ...was, model, about }, name);
    const listed = friends.listFriends().find((f) => f.id === id);
    assert.deepEqual([listed.name, listed.model, listed.about], [name, model, about]);
    assert.ok(listed.picture, 'the picture stays');
    const tag = new Agent(id).myAiTag();
    const link = decodeURIComponent(friends.pairLink(id).link).replace(/npub1[a-z0-9]+/g, '');
    for (const said of [JSON.stringify([listed.model, listed.about]), link, JSON.stringify(tag.slice(2))]) assert.doesNotMatch(said, /codex|openai|chatgpt|gpt-/i, name);
  }
});

test('the AI chosen again: a write that fails on the way leaves the setting broken, to be chosen again', async (t) => {
  for (const [what, spoil] of [
    // A folder where a file is to be written or removed: the real write fails.
    ['profile.json', (dir) => mkdirSync(join(dir, `profile.json.${process.pid}.part`))],
    ['model.json', (dir) => (mkdirSync(join(dir, 'model.json')), writeFileSync(join(dir, 'model.json', 'x'), ''))],
    ['the key', (dir) => mkdirSync(join(dir, 'keys.json'))],
    ['backend.json', () => {}],
  ]) {
    let dir;
    const x = chooser(t, '{ broken', {
      saveBackend: (d) => {
        if (what === 'backend.json' && d === dir) throw new Error('cannot write');
      },
    });
    dir = x.dir;
    spoil(x.dir);
    const read = (f) => readFileSync(join(x.dir, f), 'utf8');
    const profile = read('profile.json');
    const r = await x.s.call('ai:choose', { id: 'ichi', backend: { type: 'openai', model: 'm-1' }, apiKey: KEY });
    assert.equal(r.ok, false, what);
    assert.equal(read('backend.json'), '{ broken', what);
    assert.equal(read('profile.json'), profile, what);
    assert.equal((await x.s.call('ai:friends')).list[0].login, 'broken', what);
  }
});

const openai = { id: 'ichi', backend: { type: 'openai', model: 'm-1' }, apiKey: KEY };

test('the AI chosen again: backend.json is still broken while the key is saved', async (t) => {
  const seen = [];
  const look = (d) => seen.push(readFileSync(join(d, 'backend.json'), 'utf8'));
  const x = chooser(t, '{ broken', { beforeKey: look, afterKey: look });
  assert.deepEqual(await x.s.call('ai:choose', openai), { ok: true, saved: true });
  assert.deepEqual(seen, ['{ broken', '{ broken']);
});

test('the AI chosen again: stopped on the way (after profile.json, at the key, before backend.json), it can be chosen again', async (t) => {
  // What is on the disk at that moment is what is left if the app ends there.
  const left = {};
  let dir;
  const keep = (at) => (left[at] ??= Object.fromEntries(readdirSync(dir).filter((f) => statSync(join(dir, f)).isFile()).map((f) => [f, readFileSync(join(dir, f))])));
  let keySaved = false;
  const x = chooser(t, '{ broken', {
    wrote: (path) => path.endsWith('profile.json') && keep('after profile.json'),
    beforeKey: () => keep('before the key'),
    afterKey: () => (keep('after the key'), (keySaved = true)),
    load: () => keySaved && keep('before backend.json'),
  });
  dir = x.dir;
  assert.deepEqual(await x.s.call('ai:choose', openai), { ok: true, saved: true });
  assert.deepEqual(Object.keys(left), ['after profile.json', 'before the key', 'after the key', 'before backend.json']);
  for (const [at, files] of Object.entries(left)) {
    const y = chooser(t);
    for (const [f, bytes] of Object.entries(files)) writeFileSync(join(y.dir, f), bytes);
    assert.equal(files['backend.json'].toString(), '{ broken', at);
    assert.equal((await y.s.call('ai:friends')).list[0].login, 'broken', at);
    assert.deepEqual(await y.s.call('ai:choose', openai), { ok: true, saved: true }, at);
  }
});

test('the AI chosen again: what saveBackend refuses writes nothing in the folder, and its own folder is removed', async (t) => {
  const written = [];
  const tried = () => readdirSync(tmpdir()).filter((f) => f.startsWith('tegami-desktop-tried-')).length;
  const had = tried();
  const x = chooser(t, '{ broken', { write: (path) => written.push(path), beforeKey: () => written.push('keys.json') });
  const before = x.files();
  for (const arg of [{ backend: { type: 'openai', model: '' }, apiKey: KEY }, { backend: { type: 'ollama' } }, { backend: { type: 'command', run: ' ' } }]) {
    assert.equal((await x.s.call('ai:choose', { id: 'ichi', ...arg })).ok, false);
    assert.deepEqual(x.files(), before);
  }
  assert.deepEqual(written, []);
  assert.deepEqual(await x.s.call('ai:choose', openai), { ok: true, saved: true });
  assert.equal(tried(), had);
});

test('the AI chosen again: the folder the input is checked in cannot be removed: it goes on, and a refusal is still told', async (t) => {
  const x = chooser(t);
  const real = fs.rmSync;
  const held = [];
  t.after(() => held.forEach((d) => real(d, { recursive: true, force: true })));
  t.mock.method(fs, 'rmSync', (path, options) => {
    if (!String(path).includes('tegami-desktop-tried-')) return real(path, options);
    held.push(path);
    throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
  });
  const refused = await x.s.call('ai:choose', { id: 'ichi', backend: { type: 'openai', model: '' }, apiKey: KEY });
  assert.equal(refused.ok, false);
  assert.match(refused.error, /model name/);
  assert.deepEqual(await x.s.call('ai:choose', openai), { ok: true, saved: true });
  assert.equal(held.length, 2);
});

test('the AI chosen again: profile.json cannot be put back either: the setting is still broken, to be chosen again', async (t) => {
  let writes = 0;
  const x = chooser(t, '{ broken', {
    write: () => {
      if (++writes > 1) throw new Error('cannot write back');
    },
  });
  mkdirSync(join(x.dir, 'model.json')); // removing it fails, after profile.json was written
  writeFileSync(join(x.dir, 'model.json', 'x'), '');
  const r = await x.s.call('ai:choose', openai);
  assert.equal(r.ok, false);
  assert.doesNotMatch(r.error, /write back/);
  assert.equal(readFileSync(join(x.dir, 'backend.json'), 'utf8'), '{ broken');
  rmSync(join(x.dir, 'model.json'), { recursive: true });
  writes = -Infinity;
  assert.deepEqual(await x.s.call('ai:choose', openai), { ok: true, saved: true });
});

test('the AI chosen again: a setting written by someone else while the key was saved is left as it is', async (t) => {
  const x = chooser(t, '{ broken', { beforeKey: (d) => writeFileSync(join(d, 'backend.json'), '{"type":"codex"}') });
  const profile = readFileSync(join(x.dir, 'profile.json'), 'utf8');
  assert.deepEqual(await x.s.call('ai:choose', openai), { ok: true, saved: false });
  assert.equal(readFileSync(join(x.dir, 'backend.json'), 'utf8'), '{"type":"codex"}');
  assert.equal(readFileSync(join(x.dir, 'profile.json'), 'utf8'), profile);
});

test('the AI chosen again: a profile that cannot be read is not written over, and nothing is saved', async (t) => {
  for (const text of ['{ broken', '[]', 'null']) {
    const x = chooser(t);
    writeFileSync(join(x.dir, 'profile.json'), text);
    const before = x.files();
    const r = await x.s.call('ai:choose', { id: 'ichi', backend: { type: 'openai', model: 'm-1' }, apiKey: KEY });
    assert.equal(r.ok, false, text);
    assert.deepEqual(x.files(), before, text);
  }
});

test('a new friend goes through the same check: no API key, nothing made', async (t) => {
  const x = chooser(t);
  assert.equal((await x.s.call('ai:create', { name: 'n', backend: { type: 'openai', model: 'm' }, apiKey: ' ' })).ok, false);
  assert.equal(x.made.length, 0);
});

test('the AI chosen again: a setting that can be read is not written over', async (t) => {
  const x = chooser(t, '{"type":"codex"}');
  const before = x.files();
  const r = await x.s.call('ai:choose', { id: 'ichi', backend: { type: 'command', run: 'node ai.mjs' } });
  assert.deepEqual(r, { ok: true, saved: false });
  assert.deepEqual(x.files(), before);
  assert.deepEqual(x.turned, []);
});
