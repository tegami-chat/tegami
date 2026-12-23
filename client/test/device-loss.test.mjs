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

await chain;
console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
