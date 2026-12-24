// Unit tests for what keeps a device's records and keys when a read fails, or an account is removed in another tab
// (src/lib/device-vault.ts, at-rest.ts, accounts.ts).
// Run:  node test/device-loss.test.mjs   (Node 24 strips the TypeScript types)
// TEGAMI_SRC=<folder> runs them against another copy of src (to see them fail on an older one).
// IndexedDB and localStorage are small stand-ins; each "tab" is its own copy of the modules (?t=...).

import assert from 'node:assert/strict';
import { register } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

register(
  'data:text/javascript,' +
    encodeURIComponent(`
const CLIENT = ${JSON.stringify(pathToFileURL(resolve(import.meta.dirname, '..') + '/').href)};
export async function resolve(spec, ctx, next) {
  const tab = (ctx.parentURL || '').split('?')[1];
  if (spec.startsWith('.')) {
    let s = /\\.(ts|mjs|js)$/.test(spec.split('?')[0]) ? spec : spec + '.ts';
    if (tab && !s.includes('?')) s += '?' + tab;
    return next(s, ctx);
  }
  if (spec === 'react-native') return { url: 'data:text/javascript,export const Platform={OS:"web"}', shortCircuit: true };
  if (spec.startsWith('node:') || spec.startsWith('file:') || spec.startsWith('data:')) return next(spec, ctx);
  // A copy of src outside client/ finds its packages in client/node_modules.
  const outside = ctx.parentURL?.startsWith('file:') && !ctx.parentURL.startsWith(CLIENT);
  return next(spec, outside ? { ...ctx, parentURL: CLIENT + 'package.json' } : ctx);
}`),
);
const SRC = pathToFileURL(resolve(process.env.TEGAMI_SRC || resolve(import.meta.dirname, '../src')) + '/').href;
const load = (path, tab) => import(`${SRC}${path}.ts${tab ? `?t=${tab}` : ''}`);

// ---------- the stand-ins ----------

const ls = new Map();
const fault = { idb: null, ls: null };
globalThis.localStorage = {
  getItem: (k) => {
    if (fault.ls?.(k)) throw new Error('read failed');
    return ls.has(k) ? ls.get(k) : null;
  },
  setItem: (k, v) => ls.set(k, String(v)),
  removeItem: (k) => ls.delete(k),
  key: (i) => [...ls.keys()][i] ?? null,
  get length() {
    return ls.size;
  },
};

// Web Locks, shared by all "tabs". Node has its own, but a test must start with none held.
const holders = [];
Object.defineProperty(globalThis.navigator, 'locks', {
  configurable: true,
  value: {
    async request(name, options, callback) {
      if (typeof options === 'function') [callback, options] = [options, {}];
      const mode = options.mode ?? 'exclusive';
      const taken = () => holders.some((h) => h.name === name && (mode === 'exclusive' || h.mode === 'exclusive'));
      await null;
      while (taken()) {
        if (options.ifAvailable) return callback(null);
        await new Promise((r) => setTimeout(r, 10));
      }
      const lock = { name, mode };
      holders.push(lock);
      try {
        return await callback(lock);
      } finally {
        const i = holders.indexOf(lock);
        if (i >= 0) holders.splice(i, 1);
      }
    },
  },
});

const dbs = {};
const records = (db, store) => dbs[db]?.stores.get(store) ?? new Map();
globalThis.IDBKeyRange = { bound: (a, b) => ({ bound: [a, b] }) };
globalThis.indexedDB = {
  open(name) {
    const req = {};
    setTimeout(() => {
      const fresh = !dbs[name];
      const d = (dbs[name] ??= { stores: new Map(), queue: Promise.resolve() });
      req.result = {
        createObjectStore: (s) => d.stores.set(s, new Map()),
        close() {},
        transaction(store) {
          // One transaction at a time, in the order they were made.
          const tx = {};
          const ops = [];
          const m = d.stores.get(store);
          const op = (run) => {
            const r = {};
            ops.push([run, r]);
            return r;
          };
          tx.objectStore = () => ({
            get: (k) =>
              op(() => {
                if (fault.idb?.(name, k)) throw new Error('UnknownError');
                return m.get(k);
              }),
            put: (v, k) => op(() => void m.set(k, v)),
            delete: (k) =>
              op(() => {
                if (!k?.bound) return void m.delete(k);
                for (const x of [...m.keys()]) if (x >= k.bound[0] && x <= k.bound[1]) m.delete(x);
              }),
          });
          d.queue = d.queue.then(async () => {
            for (let i = 0; i < ops.length; i++) {
              await new Promise((r) => setTimeout(r, 0));
              const [run, r] = ops[i];
              try {
                r.result = run();
              } catch (e) {
                r.error = tx.error = e;
                r.onerror?.();
                tx.onerror?.();
                return;
              }
              r.onsuccess?.();
            }
            tx.oncomplete?.();
          });
          return tx;
        },
      };
      if (fresh) req.onupgradeneeded?.();
      req.onsuccess?.();
    }, 0);
    return req;
  },
};

function reset() {
  ls.clear();
  for (const n of Object.keys(dbs)) delete dbs[n];
  fault.idb = fault.ls = null;
  holders.length = 0;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Makes the first `times` reads of `key` in the database fail. */
function breakIdb(db, key, times) {
  const seen = { tries: 0 };
  fault.idb = (d, k) => d === db && k === key && ++seen.tries <= times;
  return seen;
}

const only = process.argv.find((a) => a.startsWith('--only='))?.slice(7);
let passed = 0;
let failed = 0;
let chain = Promise.resolve();
function test(name, fn) {
  if (only && !name.startsWith(only)) return;
  chain = chain.then(async () => {
    reset();
    try {
      await fn();
      passed++;
      console.log(`ok   ${name}`);
    } catch (e) {
      failed++;
      console.log(`FAIL ${name}\n     ${String(e?.message ?? e).split('\n').slice(0, 6).join('\n     ')}`);
    }
  });
}

const SECRET = new Uint8Array(32).fill(7);
const same = (a, b) => assert.deepEqual([...a], [...b]);

// ---------- F1: the device key ----------

test('F1 a device key read that fails once is tried again', async () => {
  const D = await load('lib/device-vault', 'f1a');
  const vault = await D.createDeviceVault(SECRET);
  const seen = breakIdb('tegami', 'device', 1);
  same(await D.openDeviceVault(vault), SECRET);
  assert.equal(seen.tries, 2);
});

test('F1 a device key that cannot be read is not "no key", and is not made again', async () => {
  const D = await load('lib/device-vault', 'f1b');
  const vault = await D.createDeviceVault(SECRET);
  const key = records('tegami', 'keys').get('device');
  const seen = breakIdb('tegami', 'device', 3);
  await assert.rejects(D.openDeviceVault(vault), { name: 'DeviceKeyUnreadable' });
  assert.equal(seen.tries, 3, 'three tries');
  breakIdb('tegami', 'device', 3);
  await assert.rejects(D.createDeviceVault(new Uint8Array(32).fill(9)), { name: 'DeviceKeyUnreadable' });
  assert.equal(records('tegami', 'keys').get('device'), key, 'the key is the one that was there');
  fault.idb = null;
  same(await D.openDeviceVault(vault), SECRET);
});

test('F1 two tabs that make the device key at once can both open what they made', async () => {
  const one = await load('lib/device-vault', 'f1c1');
  const two = await load('lib/device-vault', 'f1c2');
  const [a, b] = await Promise.all([one.createDeviceVault(SECRET), two.createDeviceVault(new Uint8Array(32).fill(9))]);
  same(await one.openDeviceVault(a), SECRET);
  same(await two.openDeviceVault(b), new Uint8Array(32).fill(9));
});

// ---------- F3 / F4: an account removed in another tab or view ----------

const B = 'bbbb1111';
const INDEX = 'tegami.accounts';
const entry = (id, pubkey) => (pubkey ? { id, pubkey, name: id } : { id });
const storedList = () => JSON.parse(ls.get(INDEX)).list.map((a) => a.id);
const storeList = (current, list) => ls.set(INDEX, JSON.stringify({ v: 1, current, list }));
const namesOf = (id) => [...ls.keys()].filter((k) => k.startsWith(`tegami@${id}.`));
const idbOf = (id) => [...records('tegami-store', 'records').keys()].filter((k) => k.startsWith(`tegami@${id}.`));

/** One page on the two accounts, with a record of B's kept. */
async function page(tab, current, { listed = entry(B, 'bb'), keys = true, desktop = false } = {}) {
  storeList(current, [entry('main', 'aa'), listed]);
  ls.set('tegami.vault', '{"x":1}');
  if (keys) ls.set(`tegami@${B}.vault`, '{"x":1}');
  const seen = { reloads: 0, fire: () => {} };
  globalThis.window = {
    location: { search: desktop ? `?view=${current}` : '', pathname: '/', hash: '', reload: () => seen.reloads++ },
    history: { state: null, replaceState() {} },
    addEventListener: (name, fn) => {
      if (name === 'storage') seen.fire = () => fn({ key: INDEX });
    },
    ...(desktop ? { tegamiDesktop: { desktop: true } } : {}),
  };
  seen.acc = await load('lib/accounts', tab);
  seen.S = await load('lib/storage', tab);
  seen.A = await load('lib/at-rest', tab);
  await seen.A.openAtRest(B, SECRET);
  seen.S.save(`tegami@${B}.messages`, [{ id: '1', at: 1 }]);
  await seen.A.flushAtRest();
  assert.ok(idbOf(B).length, 'setup: B has records');
  return seen;
}
/** What the other tab's "remove from this device" leaves of B's names. */
const removeKeys = () => namesOf(B).forEach((k) => ls.delete(k));

test('F3 records of a removed account that is not open are not left behind', async () => {
  const p = await page('f3a', 'main');
  p.A.closeAtRest();
  removeKeys();
  ls.set(`tegami@${B}.drafts`, '{}'); // written back by this page
  storeList('main', [entry('main', 'aa')]);
  p.fire();
  await sleep(1300);
  assert.deepEqual([idbOf(B), namesOf(B)], [[], []]);
  assert.equal(p.reloads, 0);
});

test('F3 an old list written over a newer one removes nothing', async () => {
  const p = await page('f3b', 'main');
  storeList('main', [entry('main', 'aa')]);
  p.fire();
  await sleep(1300);
  assert.ok(idbOf(B).length && namesOf(B).length);
});

// ---------- an account removed by another tab while this one still holds it ----------

/** What the other tab's removal leaves: no records, then no names. This page hears nothing of it. */
async function removedByAnother() {
  await new Promise((r) => {
    const q = indexedDB.open('tegami-store');
    q.onsuccess = () => {
      const tx = q.result.transaction('records');
      tx.objectStore('records').delete(IDBKeyRange.bound(`tegami@${B}.`, `tegami@${B}.\uffff`));
      tx.oncomplete = r;
    };
  });
  removeKeys();
}

test('nothing this tab saves is written for an account another tab removed', async () => {
  const p = await page('gone1', B);
  await removedByAnother();
  assert.deepEqual(idbOf(B), []);
  p.S.save(`tegami@${B}.messages`, [{ id: '1', at: 1 }]);
  await p.A.flushAtRest();
  assert.deepEqual(idbOf(B), []);
  assert.equal(await p.A.written(`tegami@${B}.messages`), false);
});

test('a send ending after another tab removed its account writes nothing back', async () => {
  const p = await page('gone2', B);
  const held = p.A.holdAtRest(B);
  p.A.closeAtRest();
  await removedByAnother();
  assert.equal(await p.A.changeClosed(held, [['outbox', () => '[]']]), 'gone');
  assert.deepEqual(idbOf(B), []);
  assert.equal(await p.A.changeLeft(held, [['outbox', () => '[]']]), 'gone');
  assert.deepEqual(idbOf(B), []);
});

test('a key that cannot be read does not count as removed', async () => {
  const p = await page('gone3', B);
  fault.ls = (k) => k.endsWith('.vault') || k.endsWith('.device') || k.endsWith('.account');
  p.S.save(`tegami@${B}.outbox`, []);
  await p.A.flushAtRest();
  fault.ls = null;
  assert.equal(idbOf(B).includes(`tegami@${B}.outbox`), true);
});

test('records of an account whose keys are not saved yet are written', async () => {
  const p = await page('gone4', B, { keys: false });
  p.S.save(`tegami@${B}.outbox`, []);
  await p.A.flushAtRest();
  assert.equal(idbOf(B).includes(`tegami@${B}.outbox`), true);
});

test('F4 the open account is removed even with no public key in its line', async () => {
  const p = await page('f4a', B, { listed: entry(B) });
  removeKeys();
  storeList('main', [entry('main', 'aa')]);
  p.fire();
  await sleep(1300);
  assert.equal(p.reloads, 1);
  assert.deepEqual(idbOf(B), []);
});

test('F4 the open account is removed even when this page wrote its line back', async () => {
  const p = await page('f4b', B);
  removeKeys();
  storeList(B, [entry('main', 'aa'), entry(B, 'bb')]);
  p.fire();
  await sleep(1300);
  assert.equal(p.reloads, 1);
  assert.deepEqual([idbOf(B), namesOf(B), storedList()], [[], [], ['main']]);
});

test('F4 nothing is stored in the list during the second look', async () => {
  const p = await page('f4c', B);
  removeKeys();
  storeList('main', [entry('main', 'aa')]);
  p.fire();
  p.acc.describeAccount('bb', 'B2');
  assert.deepEqual(storedList(), ['main']);
  await sleep(1300);
  assert.deepEqual(storedList(), ['main']);
});

test('F4 a key that is back a second later removes nothing', async () => {
  const p = await page('f4d', B);
  removeKeys();
  storeList('main', [entry('main', 'aa')]);
  p.fire();
  await sleep(300);
  ls.set(`tegami@${B}.device`, '{"x":1}');
  await sleep(1100);
  assert.equal(p.reloads, 0);
  assert.ok(idbOf(B).length);
});

test('F4 a key that cannot be read is not a removed one', async () => {
  const p = await page('f4e', B);
  fault.ls = (k) => k.startsWith(`tegami@${B}.`);
  storeList('main', [entry('main', 'aa')]);
  p.fire();
  await sleep(1300);
  assert.equal(p.reloads, 0);
  assert.ok(idbOf(B).length);
});

test('F4 an account being added, with no key yet, is not closed', async () => {
  const p = await page('f4f', B, { listed: entry(B), keys: false });
  storeList('main', [entry('main', 'aa')]);
  p.fire();
  await sleep(1300);
  assert.equal(p.reloads, 0);
  assert.equal(p.acc.accounts().current, B);
});

test('F4 a desktop view removes the records of its removed account without reloading', async () => {
  const p = await page('f4g', B, { desktop: true });
  removeKeys();
  storeList('main', [entry('main', 'aa')]);
  p.fire();
  await sleep(1300);
  assert.equal(p.reloads, 0);
  assert.deepEqual([idbOf(B), storedList()], [[], ['main']]);
});

// ---------- H1: only a key that reads as "not there" lets data be deleted ----------

const Y = 'cccc2222';
const two = () => [entry('main', 'aa'), entry(B, 'bb')];

test('H1 an account being added in another tab keeps the key it saves while this tab clears', async () => {
  const p = await page('h1a', 'main');
  storeList(Y, [...two(), entry(Y)]);
  p.fire();
  storeList('main', two()); // another tab wrote an older list: Y is off it, with no key yet
  p.fire();
  records('tegami-store', 'records').set(`tegami@${Y}.contacts`, 'sealed');
  ls.set(`tegami@${Y}.vault`, '{"x":1}');
  await sleep(1300);
  assert.ok(ls.has(`tegami@${Y}.vault`), 'the new key was removed');
  assert.equal(idbOf(Y).length, 1);
});

test('H1 records of an account still being made are not removed', async () => {
  const p = await page('h1b', 'main');
  storeList(Y, [...two(), entry(Y)]);
  p.fire();
  records('tegami-store', 'records').set(`tegami@${Y}.contacts`, 'sealed');
  storeList('main', two());
  p.fire();
  await sleep(200);
  ls.set(`tegami@${Y}.vault`, '{"x":1}');
  await sleep(1100);
  assert.equal(idbOf(Y).length, 1, 'records of the account being made were removed');
});

test('H1 switching away while the key of the open account cannot be read deletes nothing', async () => {
  const p = await page('h1c', B);
  p.A.closeAtRest();
  fault.ls = (k) => k.startsWith(`tegami@${B}.`);
  p.acc.switchAccount('main');
  await sleep(200);
  fault.ls = null;
  assert.ok(ls.has(`tegami@${B}.vault`), 'the vault was removed');
  assert.ok(idbOf(B).length);
  assert.ok(storedList().includes(B));
});

test('H1 a key that is back within a second keeps the records of an account that is not open', async () => {
  const p = await page('h1d', 'main');
  p.A.closeAtRest();
  removeKeys();
  storeList('main', [entry('main', 'aa')]);
  p.fire();
  await sleep(300);
  ls.set(`tegami@${B}.vault`, '{"x":1}');
  await sleep(1100);
  assert.ok(idbOf(B).length);
});

test('H1 clearing unused accounts leaves one that another tab has open', async () => {
  let release;
  void navigator.locks.request(`tegami-open:${Y}`, { mode: 'shared' }, () => new Promise((r) => (release = r)));
  storeList('main', [entry('main', 'aa'), entry(Y)]);
  ls.set('tegami.vault', '{"x":1}');
  ls.set(`tegami@${Y}.myName`, '"y"');
  globalThis.window = undefined;
  await load('lib/accounts', 'h1e');
  await sleep(200);
  assert.ok(ls.has(`tegami@${Y}.myName`), 'storage of an account open in another tab was removed');
  release();
});

test('H1 clearing unused accounts still removes one that nothing has open', async () => {
  storeList('main', [entry('main', 'aa'), entry(Y)]);
  ls.set('tegami.vault', '{"x":1}');
  ls.set(`tegami@${Y}.myName`, '"y"');
  globalThis.window = undefined;
  await load('lib/accounts', 'h1f');
  await sleep(200);
  assert.ok(!ls.has(`tegami@${Y}.myName`));
  assert.deepEqual(storedList(), ['main']);
});

// ---------- H2 / H3: the second look and what happens during it ----------

test('H2 an account switched to (still locked) and removed in another tab is noticed', async () => {
  const p = await page('h2a', 'main');
  p.A.closeAtRest();
  storeList('main', [...two(), entry(Y)]); // being added in another tab: no key yet
  p.fire();
  ls.set(`tegami@${Y}.vault`, '{"x":1}');
  p.acc.switchAccount(Y);
  ls.delete(`tegami@${Y}.vault`);
  storeList('main', two());
  p.fire();
  await sleep(1300);
  p.acc.describeAccount('yy', 'Y');
  assert.equal(p.reloads, 1);
  assert.deepEqual(storedList(), ['main', B]);
});

test('H2 the same for a key that was there when the page loaded', async () => {
  const p = await page('h2b', 'main');
  p.A.closeAtRest();
  p.acc.switchAccount(B);
  removeKeys();
  storeList('main', [entry('main', 'aa')]);
  p.fire();
  await sleep(1300);
  assert.equal(p.reloads, 1);
  assert.deepEqual(storedList(), ['main']);
});

test('H3 an account logged out during the second look stays out when the look comes to nothing', async () => {
  const p = await page('h3a', 'main');
  const vault = ls.get('tegami.vault');
  ls.delete('tegami.vault');
  storeList('main', two());
  p.fire();
  await sleep(200);
  await p.acc.removeAccountHere(B);
  ls.set('tegami.vault', vault);
  await sleep(1300);
  assert.deepEqual([storedList(), p.acc.accounts().list.map((a) => a.id), p.reloads], [['main'], ['main'], 0]);
});

test('H3 an account added during the second look is stored, and the removed one is not', async () => {
  const p = await page('h3b', B);
  removeKeys();
  storeList('main', [entry('main', 'aa')]);
  p.fire();
  await sleep(100);
  p.acc.addAccount(Y);
  await sleep(1400);
  assert.deepEqual([storedList(), JSON.parse(ls.get(INDEX)).current, p.acc.accounts().current], [['main', Y], Y, Y]);
  assert.deepEqual(idbOf(B), []);
});

test('H3 the account switched to during the second look is looked at too, and it ends', async () => {
  const p = await page('h3c', B);
  removeKeys();
  storeList('main', [entry('main', 'aa')]);
  p.fire();
  await sleep(100);
  p.acc.switchAccount('main');
  await sleep(100);
  ls.delete('tegami.vault');
  ls.set(`tegami@${Y}.vault`, '{"x":1}');
  storeList(Y, [entry(Y, 'yy')]);
  p.fire();
  await sleep(2600);
  assert.equal(p.reloads, 1);
  assert.deepEqual(storedList(), [Y]);
  await sleep(1300);
  assert.equal(p.reloads, 1);
});

// ---------- H5: a secret key counts as kept only once it reads back ----------

/** Runs `fn` with storage full for one name. */
async function full(name, fn) {
  const set = localStorage.setItem;
  localStorage.setItem = (k, v) => {
    if (k === name) throw new Error('QuotaExceededError');
    return set(k, v);
  };
  try {
    return await fn();
  } finally {
    localStorage.setItem = set;
  }
}

test('H5 a key that storage did not take is reported', async () => {
  const S = await load('lib/storage', 'h5a');
  const K = await load('lib/key-record', 'h5a');
  const scope = S.openScope();
  await full('tegami.vault', () => assert.throws(() => K.saveKeyRecord(scope, 'vault', { v: 1 }), { name: 'KeyNotSaved' }));
  K.saveKeyRecord(scope, 'vault', { v: 1 });
  assert.equal(ls.get('tegami.vault'), '{"v":1}');
});

test('H5 an old key stays when the device record could not be stored', async () => {
  const S = await load('lib/storage', 'h5b');
  const K = await load('lib/key-record', 'h5b');
  ls.set('tegami.account', JSON.stringify({ secretHex: '07'.repeat(32) }));
  assert.equal(await full('tegami.device', () => K.moveToDeviceVault(S.openScope(), SECRET)), false);
  assert.deepEqual([ls.has('tegami.account'), ls.has('tegami.device')], [true, false]);
  assert.equal(await K.moveToDeviceVault(S.openScope(), SECRET), true);
  assert.deepEqual([ls.has('tegami.account'), ls.has('tegami.device')], [false, true]);
});

test('H5 an old key stays when the stored record does not open to it', async () => {
  const S = await load('lib/storage', 'h5c');
  const K = await load('lib/key-record', 'h5c');
  const D = await load('lib/device-vault', 'h5c-other');
  const other = JSON.stringify(await D.createDeviceVault(new Uint8Array(32).fill(9)));
  ls.set('tegami.account', JSON.stringify({ secretHex: '07'.repeat(32) }));
  const set = localStorage.setItem;
  localStorage.setItem = (k, v) => set(k, k === 'tegami.device' ? other : v);
  try {
    assert.equal(await K.moveToDeviceVault(S.openScope(), SECRET), false);
  } finally {
    localStorage.setItem = set;
  }
  // What is stored is not what was written here, so it is not this call's to remove.
  assert.deepEqual([ls.has('tegami.account'), ls.has('tegami.device')], [true, true]);
});

test('H5 a vault rewrite that does not take puts the old vault back', async () => {
  const S = await load('lib/storage', 'h5d');
  const K = await load('lib/key-record', 'h5d');
  const scope = S.openScope();
  ls.set('tegami.vault', '{"v":1}');
  const set = localStorage.setItem;
  localStorage.setItem = (k, v) => set(k, v === '{"v":2}' ? '{"v"' : v);
  try {
    assert.equal(K.rewriteVault(scope, { v: 2 }, { v: 1 }), false);
  } finally {
    localStorage.setItem = set;
  }
  assert.equal(ls.get('tegami.vault'), '{"v":1}');
  assert.equal(K.rewriteVault(scope, { v: 2 }, { v: 1 }), true);
  assert.equal(ls.get('tegami.vault'), '{"v":2}');
});

test('P4 a vault another tab wrote while the passkey was asked is not written over', async () => {
  const S = await load('lib/storage', 'p4');
  const K = await load('lib/key-record', 'p4');
  const scope = S.openScope();
  const mine = { credentialId: 'a', v: 1 };
  const rewrite = K.rewriteVaultIfUnchanged ?? ((sc, _slot, next, prev) => K.rewriteVault(sc, next, prev));
  ls.set('tegami.vault', JSON.stringify(mine));
  const slot = S.watchKeySlot(scope);
  // The same key, rewritten by another tab: left as that tab wrote it.
  const theirs = JSON.stringify({ ...mine, userId: 'u' });
  ls.set('tegami.vault', theirs);
  assert.equal(rewrite(scope, slot, { ...mine, attachment: 'x' }, mine), false);
  assert.equal(ls.get('tegami.vault'), theirs);
  // Another key, or none: the unlock that asked must not go on.
  const other = JSON.stringify({ credentialId: 'b' });
  ls.set('tegami.vault', other);
  assert.throws(() => rewrite(scope, slot, { ...mine, attachment: 'x' }, mine), /changed while waiting/);
  assert.equal(ls.get('tegami.vault'), other);
  ls.delete('tegami.vault');
  assert.throws(() => rewrite(scope, slot, { ...mine, attachment: 'x' }, mine), /changed while waiting/);
  assert.equal(ls.has('tegami.vault'), false);
});

test('closing to discard waits for the writes under way, then the records are removed', async () => {
  const S = await load('lib/storage', 'cl');
  const A = await load('lib/at-rest', 'cl');
  await A.openAtRest(B, SECRET);
  for (const n of ['messages', 'contacts', 'profiles']) S.save(`tegami@${B}.${n}`, [{ id: n }]);
  const writing = A.flushAtRest();
  A.closeAtRest(true);
  await A.forgetAccountRecords(B);
  await writing;
  await sleep(100);
  assert.deepEqual(idbOf(B), []);
});

// ---------- F5: plain records ----------

/** Plain data from before encryption, with reads of it failing the first `times`. */
function plainMessages(times) {
  const seen = { tries: 0 };
  ls.set('tegami.messages', JSON.stringify([{ id: 'plain-old' }]));
  fault.ls = (k) => k === 'tegami.messages' && ++seen.tries <= times;
  return seen;
}

test('F5 a plain record read that fails once is tried again', async () => {
  const S = await load('lib/storage', 'f5a');
  const A = await load('lib/at-rest', 'f5a');
  plainMessages(1);
  await A.openAtRest('main', SECRET);
  assert.deepEqual(S.load('tegami.messages', null), [{ id: 'plain-old' }]);
  A.closeAtRest();
});

test('F5 a plain record that cannot be read fails the opening and nothing is written', async () => {
  const A = await load('lib/at-rest', 'f5b');
  ls.set('tegami.contacts', '["c"]');
  const seen = plainMessages(3);
  await assert.rejects(A.openAtRest('main', SECRET), { name: 'StorageUnreadable' });
  assert.equal(seen.tries, 3);
  assert.deepEqual([ls.has('tegami.messages'), ls.has('tegami.contacts'), records('tegami-store', 'records').size], [true, true, 0]);
});

// ---------- P1: two tabs move the same old key ----------

const HEX = '07'.repeat(32);
/** Whether some record left on this device still opens the key. */
async function openable() {
  if (ls.has('tegami.account')) return true;
  const D = await load('lib/device-vault', 'p1-look');
  try {
    same(await D.openDeviceVault(JSON.parse(ls.get('tegami.device'))), SECRET);
    return true;
  } catch {
    return false;
  }
}
/** Two tabs move the key, the second starting later by 0 to 38 ms, or once the first is done. `arrange` breaks something for that round. */
async function twoMoves(arrange) {
  const tabs = [];
  for (const t of ['p1a', 'p1b']) tabs.push([await load('lib/storage', t), await load('lib/key-record', t)]);
  const lost = [];
  for (const d of [...Array.from({ length: 20 }, (_, i) => i * 2), 'after']) {
    reset();
    ls.set('tegami.account', JSON.stringify({ secretHex: HEX }));
    const move = ([S, K]) => K.moveToDeviceVault(S.openScope(), SECRET);
    const set = localStorage.setItem;
    let saves = 0;
    localStorage.setItem = (k, v) => {
      if (k === 'tegami.device') arrange(++saves, () => set(k, v));
      else set(k, v);
    };
    try {
      const first = move(tabs[0]);
      await Promise.all([first, (d === 'after' ? first : sleep(d)).then(() => move(tabs[1]))]);
    } finally {
      localStorage.setItem = set;
      fault.idb = null;
    }
    if (!(await openable())) lost.push(d);
  }
  assert.deepEqual(lost, [], 'delays (ms) after which no key is left');
}
const secondIsFull = (n, write) => {
  if (n === 2) throw new Error('QuotaExceededError');
  write();
};
const secondCannotCheck = (n, write) => {
  write();
  if (n === 2) fault.idb = (db) => db === 'tegami';
};
/** Runs `fn` as in a browser without Web Locks. */
async function lockless(fn) {
  const locks = navigator.locks;
  Object.defineProperty(navigator, 'locks', { configurable: true, value: undefined });
  try {
    await fn();
  } finally {
    Object.defineProperty(navigator, 'locks', { configurable: true, value: locks });
  }
}

test('P1 a key is left when storage is full for the second of two tabs', () => twoMoves(secondIsFull));
test('P1 a key is left when the second tab cannot check what it stored', () => twoMoves(secondCannotCheck));
test('P1 a key is left without Web Locks, storage full', () => lockless(() => twoMoves(secondIsFull)));
test('P1 a key is left without Web Locks, the check failing', () => lockless(() => twoMoves(secondCannotCheck)));

test('P1 nothing is written for a key that is no longer kept here', async () => {
  const S = await load('lib/storage', 'p1c');
  const K = await load('lib/key-record', 'p1c');
  assert.equal(await K.moveToDeviceVault(S.openScope(), SECRET), false);
  ls.set('tegami.account', JSON.stringify({ secretHex: '09'.repeat(32) }));
  assert.equal(await K.moveToDeviceVault(S.openScope(), SECRET), false);
  assert.ok(!ls.has('tegami.device'));
});

test('P1 a device record that is there is not replaced', async () => {
  const S = await load('lib/storage', 'p1d');
  const K = await load('lib/key-record', 'p1d');
  const D = await load('lib/device-vault', 'p1d');
  const other = JSON.stringify(await D.createDeviceVault(new Uint8Array(32).fill(9)));
  ls.set('tegami.account', JSON.stringify({ secretHex: HEX }));
  ls.set('tegami.device', other);
  assert.equal(await K.moveToDeviceVault(S.openScope(), SECRET), false);
  assert.equal(ls.get('tegami.device'), other);
  assert.ok(ls.has('tegami.account'));
  // One left by an earlier move that opens to the same key: the old record can go.
  ls.set('tegami.device', JSON.stringify(await D.createDeviceVault(SECRET)));
  assert.equal(await K.moveToDeviceVault(S.openScope(), SECRET), true);
  assert.ok(!ls.has('tegami.account'));
});

await chain;
console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
