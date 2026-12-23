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
  await sleep(200);
  assert.deepEqual([idbOf(B), namesOf(B)], [[], []]);
  assert.equal(p.reloads, 0);
});

test('F3 an old list written over a newer one removes nothing', async () => {
  const p = await page('f3b', 'main');
  storeList('main', [entry('main', 'aa')]);
  p.fire();
  await sleep(200);
  assert.ok(idbOf(B).length && namesOf(B).length);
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

await chain;
console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
