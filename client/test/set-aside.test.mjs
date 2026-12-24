// Unit tests for putting aside what a new account finds under its own names (src/lib/storage.ts).
// Run:  node test/set-aside.test.mjs   (Node 24 strips the TypeScript types)
// The same cases run on the two places the records are kept: localStorage (the phone apps) and
// IndexedDB (the browser), the latter as a small stand-in.

import assert from 'node:assert/strict';
import { register } from 'node:module';

register(
  'data:text/javascript,' +
    encodeURIComponent(`
export async function resolve(spec, ctx, next) {
  if (spec.startsWith('.') && !/\\.[a-z]+$/.test(spec)) {
    try { return await next(spec + '.ts', ctx); } catch {}
  }
  return next(spec, ctx);
}`),
);

const store = new Map();
const records = new Map();
/** The largest record the device takes (characters or bytes): a full storage refuses the large ones. */
let room = Infinity;
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => {
    if (String(v).length > room) throw new Error('quota');
    store.set(k, String(v));
  },
  removeItem: (k) => store.delete(k),
};

const later = (f) => setTimeout(f, 0);
const fakeIdb = {
  open() {
    const req = {};
    req.result = {
      createObjectStore() {},
      close() {},
      transaction() {
        const tx = {};
        const writes = [];
        const objectStore = () => ({
          get: (key) => ({ result: records.get(key) }),
          put: (value, key) => void writes.push([key, value]),
          delete: (key) => void writes.push([key, null]),
        });
        later(() => {
          // All or nothing, as a transaction is.
          if (writes.some(([, v]) => v && v.ct.byteLength > room)) {
            tx.error = new Error('quota');
            return tx.onabort?.();
          }
          for (const [key, v] of writes) v ? records.set(key, v) : records.delete(key);
          tx.oncomplete?.();
        });
        return Object.assign(tx, { objectStore });
      },
    };
    later(() => req.onsuccess?.());
    return req;
  },
};

const A = await import('../src/lib/at-rest.ts');
const S = await import('../src/lib/storage.ts');
const { k, load, save } = S;

const SECRET = new Uint8Array(32).fill(7);
const BIG = 'x'.repeat(5000);
let n = 0;

for (const place of ['localStorage', 'IndexedDB']) {
  if (place === 'IndexedDB') globalThis.indexedDB = fakeIdb;
  const kept = (name) => (place === 'IndexedDB' ? records.has(`tegami.${name}`) : store.has(`tegami-store:tegami.${name}`));
  const fresh = async () => {
    A.closeAtRest(true);
    room = Infinity;
    store.clear();
    records.clear();
    await A.openAtRest('main', SECRET);
  };
  const reopen = async () => {
    await A.flushAtRest();
    A.closeAtRest();
    await A.openAtRest('main', SECRET);
  };
  const ok = (name) => console.log(`ok ${++n} ${place}: ${name}`);

  await fresh();
  save(k('messages'), [{ id: '1', text: BIG }]);
  save(k('contacts'), ['friend']);
  await A.flushAtRest();
  room = 2000;
  await S.setAside(S.openScope(), ['messages', 'contacts']);
  assert.deepEqual([load(k('contacts'), []), load(k('messages'), [])], [[], []], 'nothing of the earlier one is read');
  save(k('outbox'), ['mine']);
  await A.flushAtRest();
  assert.ok(kept('outbox'), 'what is saved afterwards is written');
  assert.ok(kept('messages'), 'what could not be put aside is still stored');
  assert.ok(!kept('contacts'), 'what was put aside is not kept twice');
  room = Infinity;
  await reopen();
  assert.deepEqual(load(k('aside'), {}), { contacts: ['friend'] });
  assert.equal(load(k('messages'), [])[0]?.text, BIG);
  ok('a record too large to put aside stays, and does not stop the ones after it');

  await fresh();
  save(k('contacts'), ['friend']);
  await A.flushAtRest();
  const done = S.setAside(S.openScope(), ['contacts']);
  save(k('contacts'), ['new friend']);
  await done;
  await reopen();
  assert.deepEqual(load(k('contacts'), []), ['new friend']);
  assert.deepEqual(load(k('aside'), {}), { contacts: ['friend'] });
  ok('what is written to a name in the meantime stays');
}
A.closeAtRest(true);
