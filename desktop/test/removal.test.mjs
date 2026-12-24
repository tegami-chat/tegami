// Removing an AI friend (ai-main.js with the real agent/friends.mjs, on a temporary agents folder) while
// something still works in its folder. Run: node test/removal.test.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

const ROOT = mkdtempSync(join(tmpdir(), 'tegami-removal-'));
process.env.TEGAMI_AGENTS_ROOT = ROOT;
const friends = await import('../../agent/friends.mjs');
const { setupAi } = createRequire(import.meta.url)('../ai-main.js');
const removal = createRequire(import.meta.url)('../removal.js');
const { Gateways } = createRequire(import.meta.url)('../gateways.js');

const holders = [];
after(async () => {
  for (const p of holders) if (p.exitCode === null && p.signalCode === null) await new Promise((r) => (p.once('exit', r), p.kill()));
  rmSync(ROOT, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

function makeFriend(id) {
  const dir = join(ROOT, id);
  mkdirSync(join(dir, 'command-work'), { recursive: true });
  writeFileSync(join(dir, 'key.json'), JSON.stringify({ pubkey: '0'.repeat(64) }));
  writeFileSync(join(dir, 'history.json'), '[]'); // what was said
  return dir;
}

/** A program working in the folder (as the AI that writes a reply does), for `ms`. */
async function hold(dir, ms) {
  const p = spawn(process.execPath, ['-e', `console.log('here'); setTimeout(() => {}, ${ms})`], { cwd: join(dir, 'command-work'), stdio: ['ignore', 'pipe', 'ignore'] });
  holders.push(p);
  await new Promise((r) => p.stdout.once('data', r));
  return p;
}

function screen(real) {
  const handlers = new Map();
  const webContents = { loadFile() {} };
  const dropped = [];
  setupAi({
    app: { getLocale: () => 'ja' },
    ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
    view: { webContents },
    parent: () => null,
    gateways: real ?? { snapshot: () => ({}), start() {}, stop: async () => {}, hold() {}, release() {}, drop: (id) => dropped.push(id) },
    agent: async () => ({ friends, discover: { discoverAis: async () => [] } }),
    agentsRoot: () => ROOT,
    seen: { confirm: true },
  });
  const from = { sender: webContents, senderFrame: { url: 'file:///app/ai/index.html' } };
  return { dropped, call: (name, arg) => handlers.get(name)(from, arg) };
}

const until = async (cond) => {
  for (let i = 0; i < 100 && !cond(); i++) await new Promise((r) => setTimeout(r, 100));
  return cond();
};

test('while a reply is still being made, nothing is removed and the screen says so', { skip: process.platform !== 'win32' }, async () => {
  const dir = makeFriend('ichi');
  const holder = await hold(dir, 60_000);
  const s = screen();
  const out = await s.call('ai:remove', { id: 'ichi' });
  assert.equal(out.ok, false);
  assert.match(out.error, /ほかのプログラムがフォルダを使っているので、外せませんでした/);
  assert(existsSync(join(dir, 'key.json')) && existsSync(join(dir, 'history.json')), 'something was removed');
  assert.deepEqual(s.dropped, []);
  assert.deepEqual((await s.call('ai:friends')).list.map((f) => f.id), ['ichi']);
  holder.kill();
});

test('a program that leaves within the wait: the friend and its records are removed', async () => {
  const dir = makeFriend('ni');
  await hold(dir, 1500);
  const s = screen();
  const out = await s.call('ai:remove', { id: 'ni' });
  assert.equal(out.ok, true, out.error);
  assert.equal(out.removed, true);
  assert.deepEqual(readdirSync(ROOT).filter((n) => n.includes('ni') && n !== 'ichi'), []);
  assert(!existsSync(dir));
});

test('a folder a removal left behind is deleted at the next start, and is never listed', async () => {
  const left = makeFriend('removing--san-abc123');
  makeFriend('removing-old-photos'); // an AI friend whose name starts with "Removing"
  const s = screen();
  const ids = (await s.call('ai:friends')).list.map((f) => f.id);
  assert(!ids.includes('removing--san-abc123'), `listed: ${ids}`);
  assert(ids.includes('removing-old-photos'), `a friend is missing: ${ids}`);
  assert(await until(() => !existsSync(left)), 'the folder is still there');
  assert(existsSync(join(ROOT, 'removing-old-photos', 'key.json')), 'a friend was deleted');
});

/** Stands in for friends.removeFriend: notes the secrets it would make the system forget, then deletes. */
function forgetting(root, forgotten) {
  return {
    removeFriend(id) {
      for (const file of ['key.json', 'keys.json', 'vault.json']) {
        try {
          const { account } = JSON.parse(readFileSync(join(root, id, file), 'utf8'));
          if (account) forgotten.push(account);
        } catch {
          // no such file
        }
      }
      fs.rmSync(join(root, id), { recursive: true, force: true });
    },
  };
}

test('a deletion that stops half way has deleted the files of the keys first', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'tegami-half-'));
  const real = fs.rmSync;
  t.after(() => ((fs.rmSync = real), real(root, { recursive: true, force: true })));
  const dir = join(root, 'removing--go-abc');
  mkdirSync(dir);
  for (const file of ['key.json', 'keys.json', 'vault.json', 'history.json']) writeFileSync(join(dir, file), '{}');
  fs.rmSync = (path, options) => {
    if (path === dir) throw Object.assign(new Error('busy'), { code: 'EPERM' });
    return real(path, options);
  };
  assert.equal(removal.erase(forgetting(root, []), root, 'removing--go-abc'), false);
  assert.deepEqual(readdirSync(dir), ['history.json']);
});

test('the sweep does not forget a secret that an AI friend of the same name uses now', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'tegami-same-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (name, files) => {
    mkdirSync(join(root, name));
    for (const [file, account] of Object.entries(files)) writeFileSync(join(root, name, file), JSON.stringify({ store: 'libsecret', account }));
  };
  // The keys are kept under a name made from the folder: a new "go" uses the same as the old one.
  put('removing--go-abc', { 'key.json': 'go-key', 'keys.json': 'go-keys' });
  put('go', { 'key.json': 'go-key' });
  put('removing--old-abc', { 'key.json': 'old-key' });
  const forgotten = [];
  removal.sweep(forgetting(root, forgotten), root);
  assert.deepEqual(forgotten.sort(), ['go-keys', 'old-key']);
  assert.deepEqual(readdirSync(root), ['go']);
  assert(existsSync(join(root, 'go', 'key.json')));
});

test('a folder that is already gone counts as removed, at once', async () => {
  const before = Date.now();
  const name = await removal.setAside(ROOT, 'not-there', { tries: 6, ms: 500 });
  assert(name, 'it was taken for a folder in use');
  assert(Date.now() - before < 1000, 'it waited');
  assert.equal(removal.erase(forgetting(ROOT, []), ROOT, name), true);
});

test('"start" pressed while a friend is being removed starts nothing; after a removal that failed it does', { skip: process.platform !== 'win32' }, async () => {
  const dir = makeFriend('san');
  const holder = await hold(dir, 60_000);
  let started = 0;
  const gateways = new Gateways({ script: 's', fork: () => (started++, { on() {}, postMessage() {}, kill() {} }), delay: 10 });
  const s = screen(gateways);
  const removing = s.call('ai:remove', { id: 'san' });
  await new Promise((r) => setTimeout(r, 1500));
  await s.call('ai:start', { id: 'san' });
  assert.equal(started, 0);
  assert.equal((await removing).ok, false);
  await s.call('ai:start', { id: 'san' });
  assert.equal(started, 1);
  holder.kill();
});

test('a key file of the present friend that cannot be read: the leftover stays for the next start, its secret not forgotten', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'tegami-unread-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (name, text) => (mkdirSync(join(root, name)), writeFileSync(join(root, name, 'key.json'), text));
  const record = JSON.stringify({ store: 'libsecret', account: 'go-key' });
  put('removing--go-abc', record);
  put('go', '{"store":'); // half written
  const forgotten = [];
  removal.sweep(forgetting(root, forgotten), root);
  assert.deepEqual(forgotten, []);
  assert(existsSync(join(root, 'removing--go-abc', 'key.json')), 'the leftover went');
  writeFileSync(join(root, 'go', 'key.json'), record);
  removal.sweep(forgetting(root, forgotten), root);
  assert.deepEqual(forgotten, []);
  assert.deepEqual(readdirSync(root), ['go']);
});
