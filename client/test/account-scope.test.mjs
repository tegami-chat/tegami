// Unit tests for what keeps work that waited from landing in another account: the storage scope
// (src/lib/storage.ts), the recovery records (recovery.ts) and the order of opening and closing
// the encrypted records (at-rest.ts).
// Run:  node test/account-scope.test.mjs   (Node 24 strips the TypeScript types)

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
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
};

const A = await import('../src/lib/at-rest.ts');
const S = await import('../src/lib/storage.ts');
const R = await import('../src/lib/recovery.ts');
const { k, load, save, setStorageAccount, openScope, watchKeySlot, isScopeClosed } = S;

const SECRET = new Uint8Array(32).fill(7);
const OTHER = new Uint8Array(32).fill(8);

let n = 0;
let chain = Promise.resolve();
function test(name, fn) {
  chain = chain.then(async () => {
    await fn();
    n++;
    console.log(`ok ${n} ${name}`);
  });
}

/** Switches the way lib/accounts.ts does: close what is open, then point the names elsewhere. */
function switchTo(id) {
  A.closeAtRest();
  setStorageAccount(id);
}

test('a scope keeps the names of its account and stops writing after a switch', () => {
  switchTo('main');
  const scope = openScope();
  scope.save(scope.k('myName'), 'a');
  assert.equal(load(k('myName'), null), 'a');
  switchTo('bb000001');
  assert.equal(scope.id, 'main');
  assert.equal(scope.alive(), false);
  assert.throws(() => scope.check(), isScopeClosed);
  scope.save(scope.k('myName'), 'late');
  scope.save(k('myName'), 'late'); // the open account's name, by mistake: still nothing
  scope.remove(scope.k('myName'));
  assert.equal(load(k('myName'), null), null);
  assert.equal(load(scope.k('myName'), null), 'a');
});

test('coming back to the same account does not revive an earlier scope', () => {
  switchTo('main');
  const first = openScope();
  switchTo('bb000001');
  switchTo('main');
  assert.equal(first.alive(), false);
  assert.equal(openScope().alive(), true);
});

test('the key slot refuses when something else wrote there meanwhile', () => {
  switchTo('cc000001');
  const scope = openScope();
  const slot = watchKeySlot(scope);
  slot.check();
  save(k('vault'), { from: 'another tab' });
  assert.throws(() => slot.check(), /changed while waiting/);
  slot.refresh(); // as after a write of this screen's own
  slot.check();
  switchTo('main');
  assert.throws(() => slot.check(), isScopeClosed);
});

test('a key record that was already there does not block making a new one', () => {
  switchTo('dd000001');
  save(k('device'), { broken: true });
  watchKeySlot(openScope()).check();
});

test('restored keys are handed only to the account they were restored for', () => {
  const keys = { id: 'x' };
  switchTo('main');
  R.setRestoredKeys(keys, 'pa');
  switchTo('bb000001');
  assert.equal(R.takeRestoredKeys('pa'), null);
  switchTo('main');
  R.setRestoredKeys(keys, 'pa');
  assert.equal(R.takeRestoredKeys('pa', 'main'), keys);
  assert.equal(R.takeRestoredKeys('pa', 'main'), null);
});

test('restored keys are handed only to the key they were restored with', () => {
  switchTo('main');
  R.setRestoredKeys({ id: 'x' }, 'pa');
  // Another account received on the same screen.
  assert.equal(R.takeRestoredKeys('pc'), null);
  // And they are gone: not waiting for the first one either.
  assert.equal(R.takeRestoredKeys('pa'), null);
});

test('keys put back late for one account leave those waiting for another', () => {
  const other = { id: 'b' };
  R.setRestoredKeys(other, 'pb', 'bb000001');
  R.setRestoredKeys({ id: 'a' }, 'pa', 'main');
  assert.equal(R.takeRestoredKeys('pb', 'bb000001'), other);
});

test('the recovery record is neither written nor read after a switch', async () => {
  switchTo('main');
  const scope = openScope();
  const keys = await R.deriveKeys(R.makeCode());
  await R.saveLocal(SECRET, { keys, stale: [] }, scope);
  const kept = store.get(scope.k('recovery'));
  assert.ok(kept);
  // Switched while the record was being encrypted.
  const writing = R.saveLocal(SECRET, { keys, stale: [keys] }, scope);
  switchTo('bb000001');
  await assert.rejects(writing, isScopeClosed);
  await assert.rejects(R.loadLocal(SECRET, scope), isScopeClosed);
  R.clearLocal(scope);
  assert.equal(store.get(scope.k('recovery')), kept);
  assert.equal(store.get(k('recovery')), undefined);
});

test('an open that a later one overtook fails and leaves the later one in place', async () => {
  switchTo('main');
  const early = A.openAtRest('main', SECRET);
  switchTo('bb000001');
  const late = A.openAtRest('bb000001', OTHER);
  await assert.rejects(early, isScopeClosed);
  await late;
  assert.equal(A.atRestAccount(), 'bb000001');
});

test('opening an account again reads what its closing was still writing', async () => {
  switchTo('ee000001');
  await A.openAtRest('ee000001', SECRET);
  save(k('messages'), [{ id: '1' }]);
  A.closeAtRest(); // the write is on its way
  await A.openAtRest('ee000001', SECRET);
  assert.deepEqual(load(k('messages'), []), [{ id: '1' }]);
});

await chain;
console.log(`${n} tests passed`);
process.exit(0);
